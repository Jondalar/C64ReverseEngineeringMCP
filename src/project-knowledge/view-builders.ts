import { existsSync, readFileSync } from "node:fs";
import { basename, extname, resolve as resolvePath } from "node:path";
import { createDiskParser, D81Parser, d71FreeSectors, D71Parser, G64Parser, SECTORS_PER_TRACK, type DiskFileEntry } from "../disk/index.js";
import { decodeGCRTrack } from "../disk/gcr.js";
import { classifyArtifactInternal } from "./service.js";
import { deriveCartridgeIdentity } from "./cartridge-identity.js";
import type { CartridgeRecord } from "../knowledge-graph/cartridges.js";
import { loadEffectiveSegments, overlayCovering, type AnnotationSegmentOverlay } from "./effective-segments.js";
import { partitionQuestions } from "./question-triage.js";
import { mapSegmentKindToEntityKind } from "./analysis-import.js";

// Bug 26 / Spec 058 + this-session fix: legacy artifacts whose
// `internal` flag was never set (predates the schema field) need
// heuristic re-classification at view-build time so views like the
// Load Sequence don't surface annotations / manifests as fake stages.
// Uses the same path/role/kind heuristic that `saveArtifact` applies
// for new records.
function isInternalArtifactWithFallback(artifact: ArtifactRecord): boolean {
  if (artifact.internal === true) return true;
  if (artifact.internal === false) return false;
  return classifyArtifactInternal({
    path: artifact.relativePath || artifact.path,
    role: artifact.role,
    kind: artifact.kind,
  });
}

// Entity-side fallback: an entity is internal when its primary linked
// artifact is internal. Mirrors saveEntity's auto-derivation but
// applied at view-build time for legacy entities that pre-date the
// schema field.
function isInternalEntityWithFallback(
  entity: EntityRecord,
  artifactsById: Map<string, ArtifactRecord>,
): boolean {
  if (entity.internal === true) return true;
  if (entity.internal === false) return false;
  const primaryId = entity.payloadSourceArtifactId ?? entity.artifactIds?.[0];
  if (!primaryId) return false;
  const primary = artifactsById.get(primaryId);
  if (!primary) return false;
  return isInternalArtifactWithFallback(primary);
}
import type {
  AnnotatedListingView,
  ArtifactRecord,
  CartridgeLayoutView,
  CartridgeSpanClassSummary,
  DiskLayoutView,
  EntityRecord,
  FindingRecord,
  FlowGraphMode,
  FlowGraphView,
  FlowRecord,
  LoadSequenceView,
  MediumBootEntry,
  MediumEmptyRegion,
  MediumFile,
  MediumFileOrigin,
  MediumLayout,
  MediumLayoutView,
  MediumResidentRegion,
  MediumSpan,
  MemoryMapView,
  OpenQuestionRecord,
  ProjectCheckpoint,
  LutDescriptor,
  ProjectDashboardView,
  ProjectMetadata,
  RelationRecord,
  TaskRecord,
  TimelineEvent,
} from "./types.js";

interface ViewBuildContext {
  project: ProjectMetadata;
  artifacts: ArtifactRecord[];
  entities: EntityRecord[];
  findings: FindingRecord[];
  relations: RelationRecord[];
  flows: FlowRecord[];
  tasks: TaskRecord[];
  openQuestions: OpenQuestionRecord[];
  timeline: TimelineEvent[];
  checkpoints: ProjectCheckpoint[];
  /** Spec 750.2 — the tables this project has described. */
  lutDescriptors?: LutDescriptor[];
  /** Spec 909 — the cartridges of the project graph: the token, type and role each manifest's layout is headed with. */
  cartridges?: CartridgeRecord[];
}

function nowIso(): string {
  return new Date().toISOString();
}

function compareByUpdatedAt<T extends { updatedAt?: string; createdAt?: string; title?: string; name?: string; id: string }>(left: T, right: T): number {
  const leftValue = left.updatedAt ?? left.createdAt ?? "";
  const rightValue = right.updatedAt ?? right.createdAt ?? "";
  if (leftValue !== rightValue) {
    return rightValue.localeCompare(leftValue);
  }
  const leftLabel = left.title ?? left.name ?? left.id;
  const rightLabel = right.title ?? right.name ?? right.id;
  return leftLabel.localeCompare(rightLabel);
}

function compareByTitle<T extends { title?: string; name?: string; id: string }>(left: T, right: T): number {
  const leftLabel = left.title ?? left.name ?? left.id;
  const rightLabel = right.title ?? right.name ?? right.id;
  return leftLabel.localeCompare(rightLabel);
}

// Alphanumeric compare that sorts "disk2" before "disk10" and stays
// deterministic when `title` alone is ambiguous (e.g. multiple disks
// from the same project share a BAM label). Falls back to artifact id
// so the order is fully stable.
function compareByRelativePath<T extends { relativePath?: string; title?: string; name?: string; id: string }>(left: T, right: T): number {
  const leftPath = left.relativePath ?? left.title ?? left.name ?? left.id;
  const rightPath = right.relativePath ?? right.title ?? right.name ?? right.id;
  const primary = leftPath.localeCompare(rightPath, undefined, { numeric: true, sensitivity: "base" });
  if (primary !== 0) return primary;
  return left.id.localeCompare(right.id);
}

function readJsonIfExists(path: string): unknown | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function coerceAddress(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === "string" && /^[0-9a-fA-F]+$/.test(value)) {
    return parseInt(value, 16);
  }
  return undefined;
}

function average(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function uniqueNumbers(values: number[]): number[] {
  return [...new Set(values)].sort((left, right) => left - right);
}

function normalizeSpaces(value: string): string {
  return value.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

function stageStemForArtifact(artifact: ArtifactRecord): string {
  const base = basename(artifact.relativePath, extname(artifact.relativePath));
  return stageStemFromValue(base);
}

function stageStemFromValue(base: string): string {
  return base
    .replace(/(_analysis|_disasm_annotations|_disasm|_final|_rebuilt|_pointer_facts|_ram_facts)$/i, "")
    .replace(/(-analysis|-disasm-annotations|-disasm|-final|-rebuilt|-pointer-facts|-ram-facts)$/i, "");
}

function deriveStageDescriptor(artifact: ArtifactRecord): { key: string; order: number; rawLabel: string; displayTitle: string; shortName: string } | undefined {
  const stem = stageStemForArtifact(artifact);
  const match = stem.match(/^(\d{2})[_-]([a-z0-9]+(?:[_-][a-z0-9]+)*)$/i);
  if (!match) {
    return undefined;
  }
  const order = Number(match[1]);
  const rawLabel = match[2].toLowerCase();
  const rivMatch = rawLabel.match(/^riv(\d+)$/i);
  let displayTitle: string;
  if (rawLabel === "ab") {
    displayTitle = "AB";
  } else if (rivMatch) {
    displayTitle = `River ${rivMatch[1]}`;
  } else if (rawLabel === "love") {
    displayTitle = "Love";
  } else {
    displayTitle = normalizeSpaces(rawLabel)
      .split(" ")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }
  return {
    key: `${match[1]}-${rawLabel.replace(/_/g, "-")}`,
    order,
    rawLabel,
    displayTitle,
    shortName: `${match[1]} ${displayTitle}`,
  };
}

function inferLoadRole(args: {
  order: number;
  rawLabel: string;
  entities: EntityRecord[];
  findings: FindingRecord[];
}): { role: string; purposeSummary: string } {
  const label = args.rawLabel;
  const summaries = [
    ...args.entities.map((entity) => `${entity.name} ${entity.summary ?? ""}`.toLowerCase()),
    ...args.findings.map((finding) => `${finding.title} ${finding.summary ?? ""}`.toLowerCase()),
  ].join(" ");
  const hasVisualHints = /\b(bitmap|sprite|screen|charset|display)\b/.test(summaries);

  if (args.order === 1 || /\b(loader|boot|init|start)\b/.test(label)) {
    return {
      role: "bootstrap",
      purposeSummary: "Initial bootstrap payload that likely establishes runtime state and dispatches later content payloads.",
    };
  }
  if (/\b(title|intro|menu)\b/.test(label)) {
    return {
      role: "presentation-stage",
      purposeSummary: "Presentation-oriented payload, likely responsible for intro, title, or menu flow.",
    };
  }
  if (/^riv\d+$/i.test(label)) {
    return {
      role: "scene-stage",
      purposeSummary: "Likely one step in a chained river/scene sequence, loaded as a content payload for a specific game section.",
    };
  }
  if (/\blove|ending|credits\b/.test(label)) {
    return {
      role: "ending-stage",
      purposeSummary: "Late-game or ending-oriented payload, likely tied to a concluding scene or scripted transition.",
    };
  }
  if (hasVisualHints) {
    return {
      role: "visual-content",
      purposeSummary: "Content payload with strong visual-state hints such as bitmap, sprite, screen, or display setup.",
    };
  }
  return {
    role: "content-payload",
    purposeSummary: "Reusable runtime payload that appears to be loaded as one step in a broader staged content sequence.",
  };
}

function rangeKey(range: { start: number; end: number; bank?: number }): string {
  return `${range.bank ?? -1}:${range.start}:${range.end}`;
}

function readSemanticAnnotationSummary(path: string): { binary?: string; comments: string[] } | undefined {
  const raw = readJsonIfExists(path) as {
    binary?: string;
    segments?: Array<{ comment?: string }>;
    labels?: Array<{ comment?: string }>;
    routines?: Array<{ comment?: string }>;
  } | undefined;
  if (!raw) {
    return undefined;
  }
  const comments = [
    ...(raw.segments ?? []).map((segment) => segment.comment).filter((value): value is string => Boolean(value)),
    ...(raw.labels ?? []).map((label) => label.comment).filter((value): value is string => Boolean(value)),
    ...(raw.routines ?? []).map((routine) => routine.comment).filter((value): value is string => Boolean(value)),
  ];
  return { binary: raw.binary, comments };
}

function traceDirectorySectorChain(
  getSector: (track: number, sector: number) => Uint8Array | null,
  start: { track: number; sector: number } = { track: 18, sector: 1 },
): Array<{ track: number; sector: number }> {
  const sectors: Array<{ track: number; sector: number }> = [];
  let track = start.track;
  let sector = start.sector;
  const visited = new Set<string>();
  while (track !== 0) {
    const key = `${track}:${sector}`;
    if (visited.has(key)) {
      break;
    }
    visited.add(key);
    const data = getSector(track, sector);
    if (!data) {
      break;
    }
    sectors.push({ track, sector });
    track = data[0];
    sector = data[1];
  }
  return sectors;
}

function inferDiskFileLoader(args: {
  relativePath?: string;
  annotationCommentsByStage: Map<string, string[]>;
}): { loadType: "kernal" | "custom-loader" | "unknown"; loaderHint?: string; loaderSource?: string } {
  const stem = args.relativePath ? stageStemFromValue(basename(args.relativePath, extname(args.relativePath))) : undefined;
  if (!stem) {
    return { loadType: "unknown" };
  }
  const descriptor = deriveStageDescriptor({
    id: stem,
    kind: "other",
    scope: "analysis",
    title: stem,
    path: stem,
    relativePath: stem,
    status: "active",
    confidence: 1,
    versions: [],
    loadContexts: [],
    createdAt: "",
    updatedAt: "",
    sourceArtifactIds: [],
    entityIds: [],
    evidence: [],
    tags: [],
  });
  const stageComments = args.annotationCommentsByStage.get(stem) ?? [];
  const stageText = stageComments.join(" ").toLowerCase();
  const bootstrapText = (args.annotationCommentsByStage.get("01_murder") ?? []).join(" ").toLowerCase();
  const stage2Text = (args.annotationCommentsByStage.get("02_ab") ?? []).join(" ").toLowerCase();

  if (descriptor?.key === "01-murder") {
    return {
      loadType: "kernal",
      loaderHint: "Bootstrapped through the disk entry path, equivalent to a KERNAL-style LOAD \"*\",8,1 handoff before the stub loads AB.",
      loaderSource: "disk entry / boot chain",
    };
  }

  if (descriptor?.key === "02-ab" && bootstrapText.includes("kernal load")) {
    return {
      loadType: "kernal",
      loaderHint: "Loaded by the tiny bootstrap via KERNAL LOAD.",
      loaderSource: "01_murder.prg",
    };
  }

  if ((descriptor?.order ?? 0) >= 3 && (stage2Text.includes("custom loader") || stage2Text.includes("cia2") || stage2Text.includes("drive-side"))) {
    return {
      loadType: "custom-loader",
      loaderHint: "Likely transferred by the second-stage custom drive loader.",
      loaderSource: "02_ab.prg",
    };
  }

  if (stageText.includes("kernal load")) {
    return {
      loadType: "kernal",
      loaderHint: stageComments[0],
      loaderSource: "self-described in annotations",
    };
  }
  if (stageText.includes("custom loader") || stageText.includes("cia2") || stageText.includes("drive-side")) {
    return {
      loadType: "custom-loader",
      loaderHint: stageComments[0],
      loaderSource: "self-described in annotations",
    };
  }
  return { loadType: "unknown" };
}

function kindCategory(kind: string): "free" | "code" | "data" | "system" | "other" {
  const normalized = kind.toLowerCase();
  if (normalized.includes("code") || normalized.includes("routine") || normalized.includes("entry")) {
    return "code";
  }
  if (normalized.includes("pointer") || normalized.includes("table") || normalized.includes("sprite") || normalized.includes("bitmap") || normalized.includes("charset") || normalized.includes("screen") || normalized.includes("asset")) {
    return "data";
  }
  if (normalized.includes("memory") || normalized.includes("state") || normalized.includes("io") || normalized.includes("irq") || normalized.includes("symbol")) {
    return "system";
  }
  return "other";
}

function mergedCoverageLength(intervals: Array<{ start: number; end: number }>): number {
  if (intervals.length === 0) {
    return 0;
  }
  const sorted = [...intervals].sort((left, right) => left.start - right.start || left.end - right.end);
  let total = 0;
  let currentStart = sorted[0].start;
  let currentEnd = sorted[0].end;
  for (const interval of sorted.slice(1)) {
    if (interval.start <= currentEnd + 1) {
      currentEnd = Math.max(currentEnd, interval.end);
      continue;
    }
    total += currentEnd - currentStart + 1;
    currentStart = interval.start;
    currentEnd = interval.end;
  }
  total += currentEnd - currentStart + 1;
  return total;
}

function formatByteCount(sizeBytes: number): string {
  if (sizeBytes >= 1024) {
    return `${(sizeBytes / 1024).toFixed(1)} KB`;
  }
  return `${sizeBytes} bytes`;
}

export function buildProjectDashboardView(context: ViewBuildContext): ProjectDashboardView {
  const openTasks = context.tasks.filter((task) => task.status !== "done" && task.status !== "wont_fix").sort(compareByUpdatedAt);
  // Spec 748.2 (BUG-032): split heuristic analyze_prg validation prompts out of
  // the real questions so the dashboard surfaces the human-relevant ones (and
  // counts the noise separately) instead of letting it bury the real question.
  const activeOpenQuestions = context.openQuestions
    .filter((question) => question.status !== "answered" && question.status !== "invalidated" && question.status !== "deferred")
    .sort(compareByUpdatedAt);
  const { real: openQuestions, heuristic: heuristicQuestions } = partitionQuestions(activeOpenQuestions);
  const activeFindings = context.findings
    .filter((finding) => finding.status !== "archived" && finding.status !== "rejected")
    .sort(compareByUpdatedAt);
  const recentArtifacts = [...context.artifacts].sort(compareByUpdatedAt);
  const markdownArtifacts = context.artifacts
    .filter((artifact) => artifact.format === "markdown" || artifact.relativePath.toLowerCase().endsWith(".md"))
    .sort(compareByUpdatedAt);
  const payloadStages = new Set(
    context.artifacts
      .map((artifact) => deriveStageDescriptor(artifact)?.key)
      .filter((value): value is string => value !== undefined),
  );
  const diskArtifacts = context.artifacts.filter((artifact) => artifact.kind === "g64" || artifact.kind === "d64" || artifact.kind === "d81" || artifact.kind === "d71" || artifact.kind === "g71" || artifact.role === "disk-manifest");
  const latestCheckpoint = [...context.checkpoints].sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  const recentTimeline = [...context.timeline].sort((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, 12);
  const overview = [
    {
      id: "overview-project-shape",
      title: "Project Shape",
      body: `${diskArtifacts.length > 0 ? "Disk-based" : "Binary-based"} reverse-engineering workspace with ${payloadStages.size} staged payloads, ${context.artifacts.length} tracked artifacts, and ${markdownArtifacts.length} readable documents.`,
    },
    {
      id: "overview-work-state",
      title: "Work State",
      body: `${activeFindings.length} active findings, ${openTasks.length} open tasks, and ${openQuestions.length} open questions${heuristicQuestions.length > 0 ? ` (+${heuristicQuestions.length} heuristic, untriaged)` : ""}. ${latestCheckpoint ? `Latest checkpoint: ${latestCheckpoint.title}.` : "No checkpoint captured yet."}`,
    },
    {
      id: "overview-current-focus",
      title: "Current Focus",
      body: openTasks[0]?.title
        ? `Primary next action: ${openTasks[0].title}.${openQuestions[0]?.title ? ` Open question: ${openQuestions[0].title}.` : ""}`
        : openQuestions[0]?.title
          ? `Primary ambiguity: ${openQuestions[0].title}.`
          : "No explicit next action captured yet; consult the latest docs and checkpoint summary.",
    },
  ];

  return {
    id: "view-project-dashboard",
    kind: "project-dashboard",
    title: `${context.project.name} Dashboard`,
    projectId: context.project.id,
    generatedAt: nowIso(),
    project: context.project,
    counts: {
      artifacts: context.artifacts.length,
      entities: context.entities.length,
      findings: context.findings.length,
      relations: context.relations.length,
      flows: context.flows.length,
      tasks: context.tasks.length,
      openQuestions: context.openQuestions.length,
      checkpoints: context.checkpoints.length,
    },
    metrics: [
      {
        id: "metric-artifacts",
        title: "Artifacts",
        value: String(context.artifacts.length),
        emphasis: "info",
      },
      {
        id: "metric-findings",
        title: "Active Findings",
        value: String(activeFindings.length),
        emphasis: activeFindings.some((finding) => finding.kind === "hypothesis") ? "warn" : "neutral",
      },
      {
        id: "metric-open-tasks",
        title: "Open Tasks",
        value: String(openTasks.length),
        emphasis: openTasks.some((task) => task.priority === "critical") ? "critical" : "neutral",
      },
      {
        id: "metric-open-questions",
        title: "Open Questions",
        value: String(openQuestions.length),
        emphasis: openQuestions.length > 0 ? "warn" : "neutral",
      },
    ],
    overview,
    keyDocuments: markdownArtifacts.slice(0, 6).map((artifact) => ({
      id: artifact.id,
      kind: artifact.kind,
      title: artifact.title,
      status: artifact.status,
      confidence: artifact.confidence,
      summary: artifact.relativePath,
      updatedAt: artifact.updatedAt,
    })),
    recentArtifacts: recentArtifacts.slice(0, 8).map((artifact) => ({
      id: artifact.id,
      kind: artifact.kind,
      title: artifact.title,
      status: artifact.status,
      confidence: artifact.confidence,
      summary: artifact.relativePath,
      updatedAt: artifact.updatedAt,
    })),
    activeFindings: activeFindings.slice(0, 8).map((finding) => ({
      id: finding.id,
      kind: finding.kind,
      title: finding.title,
      status: finding.status,
      confidence: finding.confidence,
      summary: finding.summary,
      updatedAt: finding.updatedAt,
    })),
    openTasks: openTasks.slice(0, 8).map((task) => ({
      id: task.id,
      kind: task.kind,
      title: task.title,
      status: task.status,
      confidence: task.confidence,
      summary: task.description,
      updatedAt: task.updatedAt,
    })),
    openQuestions: openQuestions.slice(0, 8).map((question) => ({
      id: question.id,
      kind: question.kind,
      title: question.title,
      status: question.status,
      confidence: question.confidence,
      summary: question.description,
      updatedAt: question.updatedAt,
    })),
    recentTimeline,
  };
}

export function buildMemoryMapView(context: ViewBuildContext): MemoryMapView {
  const findingIdsByEntityId = new Map<string, string[]>();
  for (const finding of context.findings) {
    for (const entityId of finding.entityIds) {
      const bucket = findingIdsByEntityId.get(entityId) ?? [];
      bucket.push(finding.id);
      findingIdsByEntityId.set(entityId, bucket);
    }
  }

  // Memory map = RUNTIME view. Filter out entities that live exclusively
  // on a medium (cart bank, disk track) and have no runtime presence.
  // Heuristic:
  //   - kind === cartridge-bank | chip | disk-track → medium-only, exclude
  //   - mediumSpans set AND no payloadLoadAddress AND addressRange falls
  //     within the cart window ($8000-$BFFF, $E000-$FFFF) → medium-only
  //   - everything else (routines, code-segment, payload with load addr,
  //     state vars, etc.) → keep
  // The toggle to view cart-window mapping anyway lives in the UI.
  const MEDIUM_ONLY_KINDS = new Set(["cartridge-bank", "chip", "disk-track"]);
  function isMediumOnlyEntity(entity: typeof context.entities[number]): boolean {
    if (MEDIUM_ONLY_KINDS.has(entity.kind)) return true;
    if (entity.kind === "payload") return false; // payloads are runtime-resident by definition
    const range = entity.addressRange;
    if (!range) return false;
    const inCartWindow = (range.start >= 0x8000 && range.end <= 0xbfff) || (range.start >= 0xe000 && range.end <= 0xffff);
    if (entity.mediumSpans && entity.mediumSpans.length > 0 && inCartWindow && entity.payloadLoadAddress === undefined) {
      return true;
    }
    return false;
  }

  // Spec 751.5 (BUG-034) — view-time annotation overlay. Regions minted from
  // analysis segments carry the stale heuristic kind; if a sibling
  // _annotations.json reclassifies the whole region, show the annotation's
  // (mapped) kind instead. Non-destructive: entity records are untouched, and
  // this reflects annotations added AFTER import without re-minting.
  const overlaysByAnalysisArtifact = new Map<string, AnnotationSegmentOverlay[]>();
  for (const art of context.artifacts) {
    if (art.role !== "analysis-json") continue;
    try {
      const ov = loadEffectiveSegments(art.path).overlays;
      if (ov.length > 0) overlaysByAnalysisArtifact.set(art.id, ov);
    } catch { /* unreadable analysis — skip */ }
  }
  function annotationKindForEntity(entity: typeof context.entities[number]): EntityRecord["kind"] | undefined {
    const range = entity.addressRange;
    if (!range || overlaysByAnalysisArtifact.size === 0) return undefined;
    for (const artId of entity.artifactIds ?? []) {
      const ov = overlaysByAnalysisArtifact.get(artId);
      if (!ov) continue;
      const hit = overlayCovering(ov, range.start);
      // Require the overlay to cover the WHOLE region (a reclassification of
      // this exact span), not merely touch its start.
      if (hit && hit.start <= range.start && hit.end >= range.end) {
        return mapSegmentKindToEntityKind(hit.kind);
      }
    }
    return undefined;
  }

  const regions = context.entities
    .filter((entity) => entity.addressRange)
    .sort((left, right) => {
      const leftRange = left.addressRange!;
      const rightRange = right.addressRange!;
      if (leftRange.start !== rightRange.start) {
        return leftRange.start - rightRange.start;
      }
      if (leftRange.end !== rightRange.end) {
        return leftRange.end - rightRange.end;
      }
      return left.name.localeCompare(right.name);
    })
    .map((entity) => {
      const annKind = annotationKindForEntity(entity);
      return {
        id: entity.id,
        title: entity.name,
        kind: annKind ?? entity.kind,
        start: entity.addressRange!.start,
        end: entity.addressRange!.end,
        bank: entity.addressRange!.bank,
        entityId: entity.id,
        findingIds: [...(findingIdsByEntityId.get(entity.id) ?? [])].sort(),
        status: entity.status,
        confidence: entity.confidence,
        summary: entity.summary,
        // Mark medium-only regions so the UI can hide them by default
        // and surface them via the "show cart-window mapping" toggle.
        mediumOnly: isMediumOnlyEntity(entity),
        // Spec 751 — kind came from an annotation overlay, not the heuristic.
        ...(annKind !== undefined ? { reclassifiedByAnnotation: true } : {}),
      };
    });

  const cellSize = 0x100;
  const rowStride = 0x1000;
  // Runtime view: cell occupancy is computed from non-mediumOnly
  // regions only. Cart-bank / disk-track residents stay in the
  // regions[] list (UI surfaces them via the toggle).
  const runtimeRegions = regions.filter((region) => !region.mediumOnly);
  const cells = Array.from({ length: 0x100 }, (_, index) => {
    const rowBase = Math.floor(index / 16) * rowStride;
    const columnOffset = (index % 16) * cellSize;
    const start = rowBase + columnOffset;
    const end = Math.min(0xffff, start + cellSize - 1);
    const overlappingRegions = runtimeRegions.filter((region) => region.start <= end && region.end >= start);
    const overlapIntervals = overlappingRegions.map((region) => ({
      start: Math.max(start, region.start),
      end: Math.min(end, region.end),
    }));
    const occupancy = mergedCoverageLength(overlapIntervals) / cellSize;
    const dominantRegion = [...overlappingRegions]
      .sort((left, right) => {
        const leftCoverage = Math.min(end, left.end) - Math.max(start, left.start) + 1;
        const rightCoverage = Math.min(end, right.end) - Math.max(start, right.start) + 1;
        return rightCoverage - leftCoverage || right.confidence - left.confidence || left.title.localeCompare(right.title);
      })[0];
    return {
      id: `memory-cell-${start.toString(16).padStart(4, "0")}`,
      start,
      end,
      rowBase,
      columnOffset,
      category: dominantRegion ? kindCategory(dominantRegion.kind) : "free",
      dominantKind: dominantRegion?.kind ?? "free",
      dominantTitle: dominantRegion?.title ?? "Free",
      occupancy,
      regionIds: overlappingRegions.map((region) => region.id),
      entityIds: overlappingRegions.flatMap((region) => (region.entityId ? [region.entityId] : [])),
      dominantEntityId: dominantRegion?.entityId,
      status: dominantRegion?.status ?? "unmapped",
      confidence: dominantRegion?.confidence ?? 1,
    };
  });

  const occupiedRanges = regions
    .map((region) => ({ start: region.start, end: region.end }))
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const mergedOccupied: Array<{ start: number; end: number }> = [];
  for (const range of occupiedRanges) {
    const last = mergedOccupied[mergedOccupied.length - 1];
    if (!last || range.start > last.end + 1) {
      mergedOccupied.push({ ...range });
    } else {
      last.end = Math.max(last.end, range.end);
    }
  }

  const freeRanges: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const range of mergedOccupied) {
    if (cursor < range.start) {
      freeRanges.push({ start: cursor, end: range.start - 1 });
    }
    cursor = Math.max(cursor, range.end + 1);
  }
  if (cursor <= 0xffff) {
    freeRanges.push({ start: cursor, end: 0xffff });
  }

  const largestFree = [...freeRanges].sort((left, right) => (right.end - right.start) - (left.end - left.start))[0];
  const largestCode = [...regions]
    .filter((region) => kindCategory(region.kind) === "code")
    .sort((left, right) => (right.end - right.start) - (left.end - left.start))[0];
  const largestData = [...regions]
    .filter((region) => kindCategory(region.kind) !== "code")
    .sort((left, right) => (right.end - right.start) - (left.end - left.start))[0];
  const largestMapped = [...regions]
    .sort((left, right) => (right.end - right.start) - (left.end - left.start))[0];

  const highlights = [
    largestFree ? {
      id: "memory-highlight-largest-free",
      title: "Largest Free Range",
      kind: "free-space" as const,
      start: largestFree.start,
      end: largestFree.end,
      sizeBytes: largestFree.end - largestFree.start + 1,
      summary: `${formatByteCount(largestFree.end - largestFree.start + 1)} currently unmapped.`,
    } : undefined,
    largestCode ? {
      id: "memory-highlight-largest-code",
      title: "Largest Code Block",
      kind: "code-block" as const,
      start: largestCode.start,
      end: largestCode.end,
      sizeBytes: largestCode.end - largestCode.start + 1,
      entityId: largestCode.entityId,
      summary: `${largestCode.title} (${largestCode.kind})`,
    } : undefined,
    largestData ? {
      id: "memory-highlight-largest-data",
      title: "Largest Non-Code Block",
      kind: "data-block" as const,
      start: largestData.start,
      end: largestData.end,
      sizeBytes: largestData.end - largestData.start + 1,
      entityId: largestData.entityId,
      summary: `${largestData.title} (${largestData.kind})`,
    } : undefined,
    largestMapped ? {
      id: "memory-highlight-largest-mapped",
      title: "Largest Mapped Block",
      kind: "mapped-block" as const,
      start: largestMapped.start,
      end: largestMapped.end,
      sizeBytes: largestMapped.end - largestMapped.start + 1,
      entityId: largestMapped.entityId,
      summary: `${largestMapped.title} (${largestMapped.kind})`,
    } : undefined,
  ].filter((item): item is NonNullable<typeof item> => item !== undefined);

  return {
    id: "view-memory-map",
    kind: "memory-map",
    title: `${context.project.name} Memory Map`,
    projectId: context.project.id,
    generatedAt: nowIso(),
    cellSize,
    rowStride,
    cells,
    highlights,
    regions,
  };
}

export function buildDiskLayoutView(context: ViewBuildContext): DiskLayoutView {
  const diskFileEntities = context.entities.filter((entity) => entity.kind === "disk-file");
  const annotationCommentsByStage = new Map<string, string[]>();
  for (const artifact of context.artifacts.filter((item) => item.role === "semantic-annotations")) {
    const summary = readSemanticAnnotationSummary(artifact.path);
    if (!summary) {
      continue;
    }
    const binaryStem = summary.binary ? stageStemFromValue(basename(summary.binary, extname(summary.binary))) : stageStemForArtifact(artifact);
    annotationCommentsByStage.set(binaryStem, summary.comments);
  }

  // Keystone slice 1 (docs/redesign/keystone-schema.md) — the disk view is
  // MEDIUM-driven, not manifest-driven. Candidate CBM directory manifests are
  // matched TO a disk-image below; a per-track G64 extraction metadata (numeric
  // top-level `track`) is NOT a directory manifest, so it is excluded here and
  // can never be matched to an image (it is also kind=report, not g64/d64, so it
  // is never itself a disk source).
  const manifestCandidates = context.artifacts
    .filter((candidate) => candidate.role === "disk-manifest")
    .map((candidate) => ({
      artifact: candidate,
      manifest: readJsonIfExists(candidate.path) as { track?: unknown; sourceImage?: string; sourceFileName?: string } | undefined,
    }))
    .filter((entry) => !(entry.manifest && typeof entry.manifest.track === "number"));

  // One disk per disk-IMAGE artifact = one disk per medium side (Wasteland → 4
  // sides, The Pawn → 2 sides), medium-agnostic. Never one-per-manifest, never 0
  // for a custom-GCR image with no CBM directory.
  const disks = context.artifacts
    .filter((artifact) => artifact.kind === "g64" || artifact.kind === "d64" || artifact.kind === "d81" || artifact.kind === "d71" || artifact.kind === "g71")
    .sort(compareByRelativePath)
    .map((imageArtifact) => {
      // Match a CBM directory manifest to THIS image: resolved-absolute
      // sourceImage path first, else disk-image basename. Undefined for a
      // custom-GCR image whose extract_disk produced no valid manifest.
      const imageAbs = resolvePath(imageArtifact.path);
      const imageBase = basename(imageArtifact.path).toLowerCase();
      const matchedManifest = manifestCandidates.find(({ manifest: candidateManifest }) => {
        const src = candidateManifest?.sourceImage;
        if (src && resolvePath(src) === imageAbs) return true;
        const srcBase = (src ? basename(src) : candidateManifest?.sourceFileName)?.toLowerCase();
        return srcBase !== undefined && srcBase === imageBase;
      });
      const manifestArtifact = matchedManifest?.artifact;
      // Disk IDENTITY = the disk-IMAGE artifact; the CBM directory files and the
      // registered payloads stay keyed to the manifest artifact id (that is where
      // importManifestArtifact / register_payload linked them), so keep both: the
      // disk shape uses the image id, entity/payload lookups the manifest id.
      const diskArtifactId = imageArtifact.id;
      const manifestArtifactId = manifestArtifact?.id;
      const diskRefIds = new Set<string>([diskArtifactId, ...(manifestArtifactId ? [manifestArtifactId] : [])]);
      const manifest = manifestArtifact ? (readJsonIfExists(manifestArtifact.path) as {
        sourceImage?: string;
        sourceFileName?: string;
        format?: string;
        diskName?: string;
        diskId?: string;
        files?: Array<{
          index?: number;
          name?: string;
          type?: string;
          origin?: "kernal" | "custom";
          sizeSectors?: number;
          sizeBytes?: number;
          track?: number;
          sector?: number;
          loadAddress?: number;
          relativePath?: string;
          md5?: string;
          first16?: string;
          last16?: string;
          kindGuess?: string;
          sectorChain?: Array<{
            index?: number;
            track?: number;
            sector?: number;
            nextTrack?: number;
            nextSector?: number;
            bytesUsed?: number;
            isLast?: boolean;
          }>;
          // Optional packer / format hints written back into the
          // manifest by the LLM after running suggest_depacker /
          // depack tools. The view-builder surfaces them as-is so the
          // UI can show a packer tag + offer the depack view.
          packer?: string;
          format?: string;
          notes?: string[];
        }>;
        // Top-level fallback that applies to every file unless the
        // file overrides it.
        defaultPacker?: string;
        defaultFormat?: string;
      } | undefined) : undefined;
      // Load the parser from the IMAGE itself (not manifest.sourceImage), so it
      // works WITH or WITHOUT a manifest. Guard construction: an unsupported /
      // unreadable image must degrade to geometry-only, never crash the view.
      let parser: ReturnType<typeof createDiskParser> = null;
      try {
        parser = existsSync(imageArtifact.path)
          ? createDiskParser(new Uint8Array(readFileSync(imageArtifact.path)))
          : null;
      } catch {
        parser = null;
      }
      // getDirectory() (and directory sector-chain tracing) parses the CBM
      // directory via the BAM at 18/0. A custom-GCR / copy-protected image (or a
      // non-disk manifest whose sourceImage isn't a standard CBM disk) has no
      // standard BAM and throws "Cannot read BAM sector (18/0)". Degrade to an
      // empty directory for THIS disk instead of throwing — a single bad image
      // must never crash the view build (which would blank the whole workspace
      // snapshot AND fail project_inventory_sync's view rebuild).
      let directoryEntries: ReturnType<NonNullable<typeof parser>["getDirectory"]>["files"] = [];
      // Where the directory starts is the image's own answer (18/1 on a 1541, the header's link on a 1581).
      const directoryStart = parser?.systemSectors().find((cell) => cell.owner === "DOS directory") ?? { track: 18, sector: 1 };
      let directoryChain: ReturnType<typeof traceDirectorySectorChain> = [{ track: directoryStart.track, sector: directoryStart.sector }];
      try {
        directoryEntries = parser?.getDirectory().files ?? [];
        directoryChain = parser
          ? traceDirectorySectorChain((track, sector) => parser!.getSector(track, sector), directoryStart)
          : directoryChain;
      } catch {
        // No standard CBM directory (custom-GCR / copy-protected). The DIRECTORY
        // is gone, but the parser can still GCR-decode raw track/sector content —
        // the CBM directory/BAM is just ONE index, not a prerequisite for reading
        // the disk. Keep the parser alive so content-based sector classification
        // still sees the data (otherwise a whole custom disk reads as "free").
        directoryEntries = [];
        directoryChain = [{ track: directoryStart.track, sector: directoryStart.sector }];
      }
      const manifestFiles = [...(manifest?.files ?? [])]
        .sort((left, right) => (left.index ?? 0) - (right.index ?? 0))
        .map((file, index) => {
          const entity = manifestArtifactId === undefined ? undefined : diskFileEntities.find((candidate) =>
            candidate.artifactIds.includes(manifestArtifactId) &&
            (
              candidate.name === file.name ||
              candidate.name === file.relativePath ||
              (file.relativePath !== undefined && candidate.summary?.includes(file.relativePath)) ||
              (file.name !== undefined && candidate.summary?.includes(file.name))
            ),
          );
          const parserEntry = directoryEntries.find((entry) =>
            entry.track === file.track &&
            entry.sector === file.sector &&
            entry.name.toLowerCase() === (file.name ?? "").toLowerCase(),
          );
          const sectorChain = (file.sectorChain ?? [])
            .map((cell) => ({
              index: cell.index ?? 0,
              track: cell.track ?? 0,
              sector: cell.sector ?? 0,
              nextTrack: cell.nextTrack ?? 0,
              nextSector: cell.nextSector ?? 0,
              bytesUsed: cell.bytesUsed ?? 0,
              isLast: cell.isLast ?? false,
            }))
            .filter((cell) => cell.track > 0);
          const tracedSectorChain = sectorChain.length > 0
            ? sectorChain
            : parser && parserEntry
              ? parser.walkFile(parserEntry).links
              : [];
          const loaderInfo = inferDiskFileLoader({
            relativePath: file.relativePath,
            annotationCommentsByStage,
          });
          // BUG-003/004: a CBM directory label / pseudo-entry can decode to an
          // empty (or whitespace-only) filename. `??` only catches undefined, so
          // an empty string `""` slipped through and broke the DiskLayoutFile /
          // MediumFile `min(1)` title/name schemas — killing the WHOLE disk
          // manifest import + view build. Use a stable fallback label for an
          // empty name; the raw (empty) name is preserved as evidence in notes.
          const rawName = file.name;
          const hasName = typeof rawName === "string" && rawName.trim().length > 0;
          const title = hasName
            ? rawName
            : `<unnamed dir entry ${file.track ?? 0}/${file.sector ?? 0} #${index + 1}>`;
          const origin: "kernal" | "custom" = (file.origin === "custom" ? "custom" : "kernal");
          // Bias the per-file colour so custom-LUT files read as a
          // distinct family in the disk-layout grid: kernal gets the
          // existing hash-derived hue, custom shifts it 180° around the
          // wheel.
          const colorKey: Array<string | number> = [diskArtifactId, index, title, file.track ?? 0, file.sector ?? 0];
          if (origin === "custom") colorKey.push("custom");
          const color = fnvHslColor(colorKey);
          return {
            id: `${diskArtifactId}-file-${index}`,
            title,
            type: file.type ?? "unknown",
            origin,
            unscoped: false as boolean,            // CBM/manifest files are scoped to this image
            mediumRef: diskArtifactId as string | undefined,
            sizeSectors: file.sizeSectors,
            sizeBytes: file.sizeBytes,
            track: file.track,
            sector: file.sector,
            loadAddress: file.loadAddress,
            relativePath: file.relativePath,
            entityId: entity?.id,
            sectorChain: tracedSectorChain,
            loadType: loaderInfo.loadType,
            loaderHint: loaderInfo.loaderHint,
            loaderSource: loaderInfo.loaderSource,
            color,
            packer: file.packer ?? manifest?.defaultPacker,
            format: file.format ?? manifest?.defaultFormat,
            // BUG-003/004: keep the raw (empty/label) CBM name as evidence when
            // we substituted a fallback title, so no directory evidence is lost.
            notes: hasName ? (file.notes ?? []) : [...(file.notes ?? []), `raw CBM directory name was empty (label/pseudo entry)`],
            md5: file.md5,
            first16: file.first16,
            last16: file.last16,
            kindGuess: file.kindGuess,
          };
        });
      // BUG-031 — overlay registered payloads whose mediumSpans are sector-kind
      // onto the disk geometry. Code-derived raw regions (no CBM dir entry — the
      // custom loader reads them by track/sector; the whole world/engine of a game
      // like Wasteland) are registered via register_payload(medium_spans=sector)
      // but were invisible here: `files` came only from the CBM manifest + BAM. Emit
      // them as origin=custom file entries (with a synthesized sector chain) so the
      // reversed cartography colours the disk, not just the 2 dir files. Disk-view
      // analogue of BUG-024.
      const sectorsPerTrack = (t: number) => parser?.sectorsPerTrack(t) || (SECTORS_PER_TRACK[t] ?? 17);
      const synthSectorChain = (startTrack: number, startSector: number, count: number) => {
        const cells: Array<{ index: number; track: number; sector: number; nextTrack: number; nextSector: number; bytesUsed: number; isLast: boolean }> = [];
        let t = startTrack, s = startSector;
        for (let i = 0; i < count && t >= 1 && t <= Math.max(42, parser?.getTrackCount() ?? 0); i += 1) {
          cells.push({ index: i, track: t, sector: s, nextTrack: 0, nextSector: 0, bytesUsed: 254, isLast: i === count - 1 });
          s += 1;
          if (s >= sectorsPerTrack(t)) { s = 0; t += 1; }
        }
        return cells;
      };
      // (track,sector) already represented by a CBM-manifest file → don't double-list
      // a payload registered at the same spot (e.g. 01_prodos is BOTH a dir file AND
      // a registered payload).
      const claimedCells = new Set<string>();
      for (const f of manifestFiles) {
        if (f.track !== undefined && f.sector !== undefined) claimedCells.add(`${f.track}:${f.sector}`);
        for (const c of f.sectorChain) claimedCells.add(`${c.track}:${c.sector}`);
      }
      // register_payload links a payload to its .prg + disasm artifacts, NOT to the
      // disk-manifest artifact — so a sector-span payload is "unlinked" to any disk.
      // Match it to THIS image if it's explicitly on this disk artifact, OR it is not
      // pinned to ANY disk-manifest artifact (a project-global payload → overlay it
      // here). Only exclude a payload explicitly pinned to a DIFFERENT disk. (The old
      // single-disk-only fallback failed real projects with several disk-manifest
      // artifacts — e.g. dup/versioned manifests — so utils_overlay_7E00 @ T8 never showed.)
      // Spec 750.1 — scope PER SPAN by mediumRef (which disk image this span is on):
      //   • span.mediumRef === this disk → SCOPED here.
      //   • span.mediumRef set to a DIFFERENT disk → skip.
      //   • no span.mediumRef → UNSCOPED: shown on every disk image but flagged so the
      //     UI badges it "image not yet attributed" (never silently fanned-as-confirmed).
      // The same artifact on multiple images = multiple spans (each with its mediumRef).
      // ONE region per PAYLOAD per image (a payload is one logical unit whose bytes
      // may be SCATTERED across many sectors — its mediumSpans are that footprint, NOT
      // N separate files). Gather the entity's sector spans applicable to THIS image
      // (scoped-here OR unscoped, minus CBM-claimed cells) into a single file entry
      // whose sectorChain is the union of all those sectors.
      const payloadFiles: typeof manifestFiles = context.entities
        .filter((e) => e.kind !== "disk-file") // disk-file entities ARE the manifest files
        .map((e) => {
          const sectorSpans = (e.mediumSpans ?? []).filter((sp): sp is Extract<typeof sp, { kind: "sector" }> => sp.kind === "sector");
          const applicable = sectorSpans
            .filter((span) => (span.mediumRef ? diskRefIds.has(span.mediumRef) : true)) // scoped here (image id or its manifest id), or unscoped
            .filter((span) => !claimedCells.has(`${span.track}:${span.sector}`));        // CBM-cell dedup
          return { e, applicable };
        })
        .filter((x) => x.applicable.length > 0)
        .map(({ e, applicable }) => {
          // chain = union of every applicable span's sectors, re-indexed into one
          // contiguous chain. Custom loaders read RAW 256-byte sectors (no CBM
          // 2-byte link), so a per-sector span (offsetInSector+length ≤ 256) is
          // exactly ONE cell — ceil(len/254) here minted a phantom second sector
          // per 256-byte span (and 254·n byte totals) on every raw-registered
          // payload. Longer spans still fall back to sequential synthesis, at
          // 256 B/sector; bytesUsed carries the actual payload bytes per cell.
          const merged = applicable.flatMap((span) => {
            const off = span.offsetInSector ?? 0;
            const count = Math.max(1, Math.ceil((off + (span.length || 1)) / 256));
            let remaining = span.length || 0;
            return synthSectorChain(span.track, span.sector, count).map((c, i) => {
              const cap = i === 0 ? 256 - off : 256;
              const used = Math.max(0, Math.min(cap, remaining));
              remaining -= used;
              return { ...c, bytesUsed: used };
            });
          });
          const sectorChain = merged.map((c, i) => ({ ...c, index: i, isLast: i === merged.length - 1 }));
          const first = applicable[0];
          const totalBytes = applicable.reduce((acc, s) => acc + (s.length ?? 0), 0);
          const unscoped = applicable.every((s) => !s.mediumRef); // not explicitly scoped to this image
          const scopedRef = applicable.find((s) => s.mediumRef)?.mediumRef;
          const colorKey: Array<string | number> = [diskArtifactId, "payload", e.id, "custom"];
          return {
            id: `${diskArtifactId}-payload-${e.id}`,
            title: e.name,
            type: e.payloadFormat ?? e.kind ?? "payload",
            origin: "custom" as const,
            unscoped,
            mediumRef: scopedRef,
            sizeSectors: sectorChain.length,
            sizeBytes: totalBytes || undefined,
            track: first.track,
            sector: first.sector,
            loadAddress: e.payloadLoadAddress,
            relativePath: undefined as string | undefined,
            entityId: e.id,
            sectorChain,
            loadType: "custom-loader" as const, // code-derived → read by the custom loader, not KERNAL
            loaderHint: undefined,
            loaderSource: undefined,
            color: fnvHslColor(colorKey),
            packer: e.payloadPacker,
            format: e.payloadFormat,
            ...edgesForPayload(e.id, context.relations, context.entities),
            notes: [
              `registered payload (origin=custom), ${sectorChain.length} sector(s)${unscoped ? " — UNSCOPED: image not yet attributed (no mediumRef)" : ""}`,
              ...(() => {
                const { loadedBy, writtenBy } = edgesForPayload(e.id, context.relations, context.entities);
                const out: string[] = [];
                if (loadedBy.length) out.push(`loaded by ${loadedBy.map((x) => x.name).join(", ")}`);
                if (writtenBy.length) out.push(`MUTATED at runtime by ${writtenBy.map((x) => x.name).join(", ")} — patching the medium alone may not hold`);
                return out;
              })(),
            ],
            md5: undefined as string | undefined,
            first16: undefined as string | undefined,
            last16: undefined as string | undefined,
            kindGuess: e.payloadFormat ?? e.kind,
          };
        });
      const files = [...manifestFiles, ...payloadFiles];

      const fileBySector = new Map<string, { id: string; title: string; color?: string }>();
      for (const file of files) {
        for (const cell of file.sectorChain) {
          fileBySector.set(`${cell.track}:${cell.sector}`, { id: file.id, title: file.title, color: file.color });
        }
      }

      // BAM allocation map: track → Set of free sector numbers. Only
      // populated when we can physically read the image (parser
      // available) and it follows the standard 1541 BAM layout (bytes
      // 0x04..0x8F, 4 bytes per track: free-count + 3-byte bitmap where
      // 1 = free). Everything else falls back to the previous
      // "free vs file vs dir vs bam" classification.
      const bamFreePerTrack = new Map<number, Set<number>>();
      if (parser instanceof D81Parser) {
        // 1581 BAM: 40/1 holds tracks 1-40, 40/2 tracks 41-80; a track is its free count and
        // 5 bitmap bytes at $10 + 6 * n, a set bit = free.
        for (const [bamSectorNo, firstTrack] of [[1, 1], [2, 41]] as const) {
          const bam = parser.getSector(40, bamSectorNo);
          if (!bam) continue;
          for (let n = 0; n < 40; n += 1) {
            const base = 0x10 + n * 6;
            const free = new Set<number>();
            for (let sector = 0; sector < parser.sectorsPerTrack(firstTrack + n); sector += 1) {
              if (((bam[base + 1 + (sector >> 3)] ?? 0) >> (sector & 7)) & 1) free.add(sector);
            }
            bamFreePerTrack.set(firstTrack + n, free);
          }
        }
      } else if (parser instanceof D71Parser || (parser instanceof G64Parser && parser.isG71())) {
        // 1571 BAM: side 1 bitmaps at 18/0, side 2 bitmaps at 53/0.
        for (const [track, free] of d71FreeSectors((t, sec) => parser.getSector(t, sec))) bamFreePerTrack.set(track, free);
      } else if (parser) {
        const bam = parser.getSector(18, 0);
        if (bam) {
          for (let track = 1; track <= 35; track += 1) {
            const base = 0x04 + (track - 1) * 4;
            if (base + 3 >= bam.length) break;
            const bitmap = (bam[base + 1] ?? 0) | ((bam[base + 2] ?? 0) << 8) | ((bam[base + 3] ?? 0) << 16);
            const free = new Set<number>();
            const sectorCount = SECTORS_PER_TRACK[track] ?? 17;
            for (let sector = 0; sector < sectorCount; sector += 1) {
              if (bitmap & (1 << sector)) free.add(sector);
            }
            bamFreePerTrack.set(track, free);
          }
        }
      }

      // Lenient GCR content probe: a custom-GCR image (Pawn et al) has a valid
      // SYNC + header + data-nibble sequence but a non-standard data-block header/
      // CRC, so parser.getSector() returns null. decodeGCRTrack() reads the same
      // payload the extract_g64_sectors MCP tool dumps (as t<tt>s<ss>.bin, with
      // the failed data CRC recorded in track-metadata.json — Spec 833 D4) — that is
      // how the disk's data becomes visible without the CBM directory/BAM. Cached
      // per track (decode is per-track, this function is called per sector).
      const lenient = parser as unknown as { getRawTrackBytes?: (track: number) => Uint8Array | null };
      const decodedZeroCache = new Map<number, Map<number, boolean>>();
      function decodedZeroFor(track: number, sector: number): boolean | undefined {
        if (typeof lenient.getRawTrackBytes !== "function") return undefined;
        let bySector = decodedZeroCache.get(track);
        if (!bySector) {
          bySector = new Map<number, boolean>();
          let raw: Uint8Array | null = null;
          try { raw = lenient.getRawTrackBytes(track); } catch { raw = null; }
          if (raw) {
            let decoded: ReturnType<typeof decodeGCRTrack> = [];
            try { decoded = decodeGCRTrack(raw); } catch { decoded = []; }
            for (const s of decoded) {
              if (!s.data || s.data.length === 0) continue;
              const allZero = s.data.every((byte) => byte === 0);
              // a protected track can list a sector twice — data-present wins.
              if (!bySector.has(s.sector) || bySector.get(s.sector) === true) bySector.set(s.sector, allZero);
            }
          }
          decodedZeroCache.set(track, bySector);
        }
        return bySector.get(sector);
      }

      function sectorAllZero(track: number, sector: number): boolean | undefined {
        if (!parser) return undefined;
        let data: ReturnType<NonNullable<typeof parser>["getSector"]>;
        try {
          data = parser.getSector(track, sector);
        } catch {
          data = null;
        }
        if (data) {
          for (let i = 0; i < data.length; i += 1) if (data[i] !== 0) return false;
          return true;
        }
        // getSector failed (custom-GCR framing) — fall back to the lenient decode.
        return decodedZeroFor(track, sector);
      }
      // BUG-017 — the track count must reflect the PHYSICAL image (so extended/
      // protected 42-track G64s expose tracks 36-42), not just the tracks that
      // directory files happen to reference. The parser derives it from real
      // track data (and tolerates a lying G64 header). Fall back to file-chain
      // max + 35 when no parser is available.
      const trackCount = Math.max(
        35,
        parser?.getTrackCount?.() ?? 0,
        ...files.flatMap((file) => file.sectorChain.map((cell) => cell.track)),
        ...files.map((file) => file.track ?? 0),
      );
      // Spec 037 / Sprint 43 Block A: build (track,sector) → hint
      // map from payload entities whose mediumSpans cover sectors
      // and whose payloadDiskHint is set.
      const hintByCell = new Map<string, "drive-code" | "protected" | "raw-unanalyzed" | "bad-crc" | "gap">();
      for (const entity of context.entities) {
        if (!entity.payloadDiskHint) continue;
        for (const span of entity.mediumSpans ?? []) {
          if (span.kind !== "sector") continue;
          // Map sector chain start cell. Refining to "all touched
          // sectors" requires walking the chain in the manifest
          // which we can do later; for v1 mark just the starting
          // sector — agents typically inspect the start cell.
          hintByCell.set(`${span.track}:${span.sector}`, entity.payloadDiskHint);
        }
      }

      // The sectors DOS keeps its allocation in: 18/0 on a 1541, the header and both BAM sectors on a 1581.
      const bamCells = new Set(
        parser
          ? parser.systemSectors().filter((cell) => cell.owner === "BAM" || cell.owner === "Header").map((cell) => `${cell.track}:${cell.sector}`)
          : ["18:0"],
      );
      const sectors = Array.from({ length: trackCount }, (_, trackIndex) => trackIndex + 1)
        .flatMap((track) => {
          const sectorCount = parser?.sectorsPerTrack(track) || (SECTORS_PER_TRACK[track] ?? 17);
          return Array.from({ length: sectorCount }, (_, sector) => {
            const match = fileBySector.get(`${track}:${sector}`);
            const isBam = bamCells.has(`${track}:${sector}`);
            const isDirectory = directoryChain.some((item) => item.track === track && item.sector === sector);
            const bamTrack = bamFreePerTrack.get(track);
            const bamKnown = bamTrack !== undefined;
            const freeInBam = bamKnown ? bamTrack.has(sector) : undefined;
            let category: "free" | "free_zero" | "free_data" | "orphan_allocated" | "file" | "directory" | "bam" | "unknown";
            if (match) category = "file";
            else if (isBam) category = "bam";
            else if (isDirectory) category = "directory";
            else if (!bamKnown) {
              // No BAM (custom-GCR / no CBM directory). The BAM is just ONE
              // allocation index — read the sector CONTENT directly instead:
              // non-zero = data-bearing but unclaimed, zero = empty,
              // undecodable = unknown. This is what makes the coverage gate see
              // a custom disk's payload data before any loader is decoded.
              const allZero = sectorAllZero(track, sector);
              category = allZero === false ? "free_data" : allZero === true ? "free_zero" : "free";
            } else if (freeInBam) {
              const allZero = sectorAllZero(track, sector);
              category = allZero === false ? "free_data" : "free_zero";
            } else {
              // BAM says allocated but no known file chain touches it.
              category = "orphan_allocated";
            }
            return {
              id: `${diskArtifactId}-track-${track}-sector-${sector}`,
              track,
              sector,
              angleStart: (sector / sectorCount) * Math.PI * 2,
              angleEnd: ((sector + 1) / sectorCount) * Math.PI * 2,
              fileId: match?.id,
              fileTitle: match?.title,
              occupied: Boolean(match) || isBam || isDirectory || category === "orphan_allocated",
              category,
              color: match?.color,
              hint: hintByCell.get(`${track}:${sector}`),
            };
          });
        });
      // Image-driven: filename + project-relative path come from the disk-IMAGE
      // artifact itself (not manifest.sourceImage), so they resolve WITH or
      // WITHOUT a manifest and always address the real medium.
      const imageFileName = basename(imageArtifact.relativePath);
      const imageRelativePath = imageArtifact.relativePath;
      return {
        artifactId: diskArtifactId,
        // Title/format from the manifest when present, else derived from the image.
        title: manifestArtifact?.title ?? imageArtifact.title ?? imageFileName,
        format: manifest?.format ?? imageArtifact.format ?? imageArtifact.kind.toUpperCase(),
        diskName: manifest?.diskName,
        diskId: manifest?.diskId,
        imageFileName,
        imageRelativePath,
        trackCount,
        fileCount: files.length,
        sectors,
        files,
      };
    });

  return {
    id: "view-disk-layout",
    kind: "disk-layout",
    title: `${context.project.name} Disk Layout`,
    projectId: context.project.id,
    generatedAt: nowIso(),
    disks,
  };
}

interface CartTypeProfile {
  hardwareTypeName: string;
  slotsPerBank: 1 | 2;
  bankSize: number;
  hasRomh: boolean;
  hasEeprom: boolean;
  isUltimax: boolean;
  canFlash: boolean;
  eepromKindHint?: string;
}

// CRT hardware-type IDs, for the BANKED-STORAGE families — the ones whose banks
// hold payloads and therefore matter to extraction. Freezers, kernal replacements
// and IEEE interfaces are deliberately absent: their banks are the utility itself,
// and the generic fallback (an 8K/16K/Ultimax decision from the exrom/game lines
// plus the chip load addresses observed in the manifest) describes them correctly.
//
// `canFlash` marks types whose chips are writable flash. It does NOT gate the
// No-Data scan any more (Spec 785 B3 reads $ff/$00 runs off the bytes on every
// cartridge); it survives as a fact about the medium.
//
// PROVENANCE. Every row cites the VICE source it was read from — ids from
// `src/cartridge.h`, geometry from the implementing `src/c64/cart/*.c`. A row
// without a citation is suspect by construction: this table describes what a
// cartridge IS (read direction), never how one is built, and the citation is what
// makes that checkable rather than a matter of trust. Corrected 2026-08-11 — id 71
// was labelled with a wrong name: 71 is BlackBox 9 (`cartridge.h:262`).
//
// PRIVATE IDS above `CARTRIDGE_LAST` (87 in VICE 3.11, `cartridge.h:292`), shared by
// TRX64, TRX_CRT_cli, C64RE and TRX64-Ultimate since 2026-10-03: 88 = C64MegaCart,
// 89 = TwoMegabyter, 90 = EasyFlash 3 (no row here), 91 = GMod4. They collide the day
// upstream allocates them. GMod4 was 87 until VICE 3.11 gave that id to Magic Desk Plus
// (`cartridge.h:291`); `cartTypeProfile` still reads the images made before the move.
// C64MegaCart used to be 61, as in the
// martinpiper fork, but mainline VICE says 61 is MAX Basic (`cartridge.h:252`), and
// no image with 61 existed in the owner's tree when it moved.
const CART_TYPE_PROFILES: Record<number, CartTypeProfile> = {
  // ── read-only banked storage ──────────────────────────────────────────────
  // cartridge.h:? — the plain CRT container, no mapper. Geometry comes from the
  // exrom/game lines and the observed chip load addresses.
  0:  { hardwareTypeName: "Generic",         slotsPerBank: 1, bankSize: 0x2000, hasRomh: false, hasEeprom: false, isUltimax: false, canFlash: false },
  // final3.c:189 CMODE_16KGAME, plus an ULTIMAX freeze mode (final3.c:183).
  3:  { hardwareTypeName: "Final Cartridge III", slotsPerBank: 2, bankSize: 0x2000, hasRomh: true, hasEeprom: false, isUltimax: false, canFlash: false },
  // ocean.c:159 CMODE_16KGAME but ocean.c:106 sets only the ROML bank — the 16K
  // config MIRRORS one 8K bank to $A000. One slot of storage, two windows.
  5:  { hardwareTypeName: "Ocean",           slotsPerBank: 1, bankSize: 0x2000, hasRomh: false, hasEeprom: false, isUltimax: false, canFlash: false },
  // funplay.c:159 CMODE_8KGAME; funplay.c:99 — the bank is a bit permutation of the
  // written value, `((v >> 3) & 7) | ((v & 1) << 3)`, not the value itself.
  7:  { hardwareTypeName: "Funplay",         slotsPerBank: 1, bankSize: 0x2000, hasRomh: false, hasEeprom: false, isUltimax: false, canFlash: false },
  // supergames.c:75-80 — sets the ROMH and ROML bank together, bank = value & 3.
  8:  { hardwareTypeName: "Super Games",     slotsPerBank: 2, bankSize: 0x2000, hasRomh: true,  hasEeprom: false, isUltimax: false, canFlash: false },
  // gs.c:72 — bank = addr & $3f, selected by an IO1 READ as well as a write.
  15: { hardwareTypeName: "C64 Games System", slotsPerBank: 1, bankSize: 0x2000, hasRomh: false, hasEeprom: false, isUltimax: false, canFlash: false },
  // dinamic.c:71-73 — bank = addr & $0f by IO1 READ; CMODE_8KGAME (dinamic.c:118),
  // so only ROML is live although the romh bank is set alongside it.
  17: { hardwareTypeName: "Dinamic",         slotsPerBank: 1, bankSize: 0x2000, hasRomh: false, hasEeprom: false, isUltimax: false, canFlash: false },
  // zaxxon.c:79 CMODE_16KGAME; zaxxon.c:60 — the ROMH bank is chosen by A12 of the
  // ROML READ ADDRESS, not by a register. Reading the cart changes its mapping.
  18: { hardwareTypeName: "Zaxxon",          slotsPerBank: 2, bankSize: 0x2000, hasRomh: true,  hasEeprom: false, isUltimax: false, canFlash: false },
  // magicdesk.c:74 — bit7 = cart off, bits 0..6 = bank & bankmask, and bankmask is
  // DERIVED FROM THE IMAGE SIZE (magicdesk.c:152-162), never a constant.
  19: { hardwareTypeName: "Magic Desk",      slotsPerBank: 1, bankSize: 0x2000, hasRomh: false, hasEeprom: false, isUltimax: false, canFlash: false },
  // silverrock128.c:233,280 — ROML only, 8K game.
  55: { hardwareTypeName: "Silverrock 128",  slotsPerBank: 1, bankSize: 0x2000, hasRomh: false, hasEeprom: false, isUltimax: false, canFlash: false },
  // rgcd.c:92,148 — ROML only, 8K game, bank = value & bankmask.
  57: { hardwareTypeName: "RGCD",            slotsPerBank: 1, bankSize: 0x2000, hasRomh: false, hasEeprom: false, isUltimax: false, canFlash: false },
  // multimax.c:183 CMODE_ULTIMAX; multimax.c:161 — the bank is served at ROMH
  // ($E000) under permanent ultimax, addr & $3f / $7f.
  70: { hardwareTypeName: "MultiMAX",        slotsPerBank: 1, bankSize: 0x2000, hasRomh: true,  hasEeprom: false, isUltimax: true,  canFlash: false },
  // magicdesk16.c:78-79 — sets the ROMH *and* ROML bank; unlike Magic Desk it drives
  // GAME with the enable bit, because a 16K window needs GAME asserted.
  85: { hardwareTypeName: "Magic Desk 16",   slotsPerBank: 2, bankSize: 0x2000, hasRomh: true,  hasEeprom: false, isUltimax: false, canFlash: false },

  // ── writable flash ────────────────────────────────────────────────────────
  // easyflash.c — AM29F040B, $DE00 bank + $DE02 control, 64 × 16K.
  32: { hardwareTypeName: "EasyFlash",       slotsPerBank: 2, bankSize: 0x2000, hasRomh: true,  hasEeprom: false, isUltimax: false, canFlash: true },
  // gmod2.c — AM29F040 flash plus a separate M93C86 serial EEPROM for saves.
  60: { hardwareTypeName: "GMod2",           slotsPerBank: 1, bankSize: 0x2000, hasRomh: false, hasEeprom: true,  isUltimax: false, canFlash: true,  eepromKindHint: "M93C86 (SPI)" },
  // megabyter.c:103 — MX29F800CB, $DE00 bank (A1 clear) / $DE02 mode (A1 set),
  // 128 × 8K ROML. Mode 2 is the kill; flash programs only in mode 3 (ULTIMAX).
  86: { hardwareTypeName: "Protovision MegaByter", slotsPerBank: 1, bankSize: 0x2000, hasRomh: false, hasEeprom: false, isUltimax: false, canFlash: true },
  // PRIVATE id, see the note above. TRX64 `cart.rs` C64MegaCartMapper: $DE00 bank
  // bits 0-7 + $DF00 bits 8-13 and mode; programs only in ultimax via $E000.
  88: { hardwareTypeName: "C64MegaCart",     slotsPerBank: 1, bankSize: 0x2000, hasRomh: true,  hasEeprom: false, isUltimax: true,  canFlash: true },
  // PRIVATE id, see the note above. TRX64 `cart.rs` TwoMegabyterMapper: MX29F016, $DE00 bank
  // (A1 clear) / $DE02 mode (A1 set), 128 banks of 16K = ROML + ROMH, boots in 16K.
  89: { hardwareTypeName: "Protovision TwoMegabyter", slotsPerBank: 2, bankSize: 0x2000, hasRomh: true, hasEeprom: false, isUltimax: false, canFlash: true },
  // PRIVATE id, see the note above. TRX64 `cart.rs` Gmod4Mapper: two banking
  // CONTEXTS × two windows = four bank registers, $E000 permanently bank 0 so the
  // cart owns the IRQ/NMI vectors, fake ultimax, SPI flash with 64 KiB erase blocks.
  91: { hardwareTypeName: "GMod4",           slotsPerBank: 2, bankSize: 0x2000, hasRomh: true,  hasEeprom: false, isUltimax: true,  canFlash: true,  eepromKindHint: "SPI flash" },
};

/** The row for a CRT header. An 87 with EXROM 1 / GAME 0 is a GMod4 made before it moved to 91:
 *  Magic Desk Plus, the 87 of VICE 3.11, has EXROM 0 / GAME 1. */
function cartTypeProfile(hardwareType: number | undefined, exrom: number | undefined, game: number | undefined): CartTypeProfile | undefined {
  if (hardwareType === undefined) return undefined;
  if (hardwareType === 87 && exrom === 1 && game === 0) return CART_TYPE_PROFILES[91];
  return CART_TYPE_PROFILES[hardwareType];
}

function classifyChipSlot(loadAddress: number, isUltimax: boolean): "ROML" | "ROMH" | "ULTIMAX_ROMH" | "OTHER" {
  if (loadAddress === 0x8000 || loadAddress === 0x9000) return "ROML";
  if (loadAddress === 0xa000) return "ROMH";
  if (loadAddress === 0xe000) return isUltimax ? "ULTIMAX_ROMH" : "ROMH";
  return "OTHER";
}

// Per-LUT base hue. Falls back to a hash for unknown LUT names so newly
// added LUTs still render with a stable colour.
const LUT_HUE_TABLE: Record<string, number> = {
  A: 200,  // blue
  B: 150,  // teal
  C: 95,   // green
  D: 35,   // amber
  E: 320,  // magenta
  F: 0,    // red
};

function lutHue(lutName: string): number {
  const fixed = LUT_HUE_TABLE[lutName.toUpperCase()];
  if (fixed !== undefined) return fixed;
  let hash = 0;
  for (const ch of lutName) hash = (hash * 31 + ch.charCodeAt(0)) & 0xffff;
  return hash % 360;
}

function lutChunkColor(lutName: string, idx: number): string {
  const hue = lutHue(lutName);
  // Mild lightness rotation across entries so adjacent chunks stay
  // distinguishable but the LUT is still recognisable as a colour band.
  const lightness = 50 + ((idx * 7) % 18) - 9;
  return `hsl(${hue} 65% ${lightness}%)`;
}

interface RuntimeLutEntry {
  idx?: number;
  ef_bank?: number;
  src_addr?: string | number;
  dest?: string | number;
  length?: number;
  flag?: string | number;
  packer?: string;
  format?: string;
  notes?: string[];
}

interface RuntimeLut {
  base_offset?: string | number;
  entries?: RuntimeLutEntry[];
}

function parseHexishToNumber(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") return value;
  const cleaned = value.trim().replace(/^\$/, "").replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]+$/.test(cleaned)) return undefined;
  return parseInt(cleaned, 16);
}

function findRuntimeLutPath(
  artifacts: ArtifactRecord[],
  manifestArtifact: ArtifactRecord,
  projectRoot: string,
): string | undefined {
  // Prefer a registered artifact with the dedicated role.
  const registered = artifacts.find((artifact) => artifact.role === "crt-runtime-luts");
  if (registered && existsSync(registered.path)) return registered.path;

  // Fallback: look for `runtime_luts/all_luts.json` next to the manifest,
  // then try the canonical project location.
  const manifestDir = manifestArtifact.path.includes("/")
    ? manifestArtifact.path.slice(0, manifestArtifact.path.lastIndexOf("/"))
    : "";
  const candidates = [
    manifestDir ? `${manifestDir}/runtime_luts/all_luts.json` : undefined,
    manifestDir ? `${manifestDir}/../runtime_luts/all_luts.json` : undefined,
    resolvePath(projectRoot, "analysis/crt/runtime_luts/all_luts.json"),
    resolvePath(projectRoot, "analysis/runtime_luts/all_luts.json"),
  ].filter((value): value is string => value !== undefined);
  for (const candidate of candidates) {
    const resolved = resolvePath(candidate);
    if (existsSync(resolved)) return resolved;
  }
  return undefined;
}

interface ResolvedLutChunkSpan {
  bank: number;
  offsetInBank: number;
  length: number;
}

interface ResolvedLutChunk {
  bank: number;
  slot: "ROML" | "ROMH" | "ULTIMAX_ROMH";
  offsetInBank: number;
  length: number;
  lut: string;
  index: number;
  destAddress?: number;
  refs: Array<{ lut: string; index: number; destAddress?: number }>;
  spans: ResolvedLutChunkSpan[];
  label: string;
  color: string;
  packer?: string;
  format?: string;
  notes: string[];
}

function splitChunkAcrossBanks(
  bank: number,
  offsetInBank: number,
  length: number,
  bankSize: number,
): ResolvedLutChunkSpan[] {
  const spans: ResolvedLutChunkSpan[] = [];
  let currentBank = bank;
  let currentOffset = offsetInBank;
  let remaining = length;
  while (remaining > 0) {
    const available = Math.min(remaining, bankSize - currentOffset);
    spans.push({ bank: currentBank, offsetInBank: currentOffset, length: available });
    remaining -= available;
    currentBank += 1;
    currentOffset = 0;
  }
  return spans;
}

// Deterministic colour from arbitrary values via FNV-1a.
function fnvHslColor(parts: ReadonlyArray<string | number>): string {
  let hash = 2166136261 >>> 0;
  for (const part of parts) {
    const str = typeof part === "string" ? part : String(part);
    for (let i = 0; i < str.length; i += 1) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
  }
  const hue = hash % 360;
  const lightness = 48 + (((hash >> 8) & 0x1f) - 16) / 2;
  return `hsl(${hue} 60% ${lightness.toFixed(1)}%)`;
}

// Deterministic colour from the chunk's physical range so adjacent files
// get different hues, regardless of which LUTs reference them.
function chunkRangeColor(bank: number, offsetInBank: number, length: number): string {
  let hash = 2166136261 >>> 0; // FNV-1a seed
  for (const value of [bank, offsetInBank, length]) {
    hash ^= value;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const hue = hash % 360;
  // Keep lightness in a readable band; nudge slightly by length so very
  // small chunks don't blur into neighbours of the same hue.
  const lightness = 50 + ((length % 13) - 6);
  return `hsl(${hue} 60% ${lightness}%)`;
}

function loadChunkPackerSidecar(lutPath: string): Record<string, { packer?: string; format?: string; notes?: string[] }> {
  // record_cart_chunk_packer writes a sidecar next to all_luts.json so the
  // analyzer is free to regenerate its own output without losing user
  // metadata. Keys are "${bank}:${slot}:${offset}:${length}".
  const sidecarPath = resolvePath(lutPath, "..", "chunk_packers.json");
  if (!existsSync(sidecarPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(sidecarPath, "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function loadLutChunks(
  artifacts: ArtifactRecord[],
  manifestArtifact: ArtifactRecord,
  projectRoot: string,
  bankSize: number,
): ResolvedLutChunk[] | undefined {
  const lutPath = findRuntimeLutPath(artifacts, manifestArtifact, projectRoot);
  if (!lutPath) return undefined;

  let parsed: Record<string, RuntimeLut> | undefined;
  try {
    parsed = JSON.parse(readFileSync(lutPath, "utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const packerSidecar = loadChunkPackerSidecar(lutPath);

  // Key each physical file-range by (bank, slot, offsetInBank, length) so
  // multiple LUTs referencing the same bytes collapse into a single
  // visual chunk with a merged refs[] list.
  const rangeKey = (bank: number, slot: string, offset: number, length: number) =>
    `${bank}:${slot}:${offset}:${length}`;
  const ranges = new Map<string, ResolvedLutChunk>();

  for (const [lutName, lut] of Object.entries(parsed)) {
    if (!lut || !Array.isArray(lut.entries)) continue;
    for (const entry of lut.entries) {
      const bank = entry.ef_bank;
      const srcAddr = parseHexishToNumber(entry.src_addr);
      const length = entry.length;
      if (typeof bank !== "number" || srcAddr === undefined || typeof length !== "number") continue;
      // ROML window is $8000-$9FFF, ROMH window is $A000-$BFFF (or
      // $E000-$FFFF on Ultimax). Anything else gets clipped to ROML.
      let slot: "ROML" | "ROMH" | "ULTIMAX_ROMH" = "ROML";
      let offsetInBank = srcAddr - 0x8000;
      if (srcAddr >= 0xa000 && srcAddr < 0xc000) {
        slot = "ROMH";
        offsetInBank = srcAddr - 0xa000;
      } else if (srcAddr >= 0xe000) {
        slot = "ULTIMAX_ROMH";
        offsetInBank = srcAddr - 0xe000;
      }
      if (offsetInBank < 0 || offsetInBank >= bankSize) continue;
      const idx = typeof entry.idx === "number" ? entry.idx : ranges.size;
      const dest = parseHexishToNumber(entry.dest);
      const key = rangeKey(bank, slot, offsetInBank, length);
      const existing = ranges.get(key);
      if (existing) {
        existing.refs.push({ lut: lutName, index: idx, destAddress: dest });
        continue;
      }
      const spans = splitChunkAcrossBanks(bank, offsetInBank, length, bankSize);
      const flagFragment = entry.flag !== undefined ? String(entry.flag).trim() : undefined;
      const notes: string[] = [];
      if (flagFragment && flagFragment !== "$00" && flagFragment !== "0") notes.push(`flag=${flagFragment}`);
      if (entry.notes) notes.push(...entry.notes);
      ranges.set(key, {
        bank,
        slot,
        offsetInBank,
        length,
        lut: lutName,
        index: idx,
        destAddress: dest,
        refs: [{ lut: lutName, index: idx, destAddress: dest }],
        spans,
        label: "",
        color: chunkRangeColor(bank, offsetInBank, length),
        packer: entry.packer,
        format: entry.format,
        notes,
      });
    }
  }

  if (ranges.size === 0) return undefined;

  // Layer the user-controlled sidecar on top of the analyzer-supplied
  // packer/format/notes. The sidecar wins because it represents an
  // explicit "I confirmed this packer" decision that should survive
  // analyzer re-runs.
  for (const [key, chunk] of ranges.entries()) {
    const override = packerSidecar[key];
    if (!override) continue;
    if (override.packer) chunk.packer = override.packer;
    if (override.format) chunk.format = override.format;
    if (override.notes && override.notes.length > 0) {
      chunk.notes = [...chunk.notes, ...override.notes];
    }
  }

  // Finalise labels now that every reference has been merged in.
  const chunks: ResolvedLutChunk[] = [];
  for (const chunk of ranges.values()) {
    // Sort refs by LUT name + index for stable, readable tooltips.
    chunk.refs.sort((a, b) => a.lut.localeCompare(b.lut) || a.index - b.index);
    const refFragments = chunk.refs.map((ref) => {
      const destFragment = ref.destAddress !== undefined
        ? `→$${ref.destAddress.toString(16).toUpperCase().padStart(4, "0")}`
        : "";
      return `${ref.lut}.${String(ref.index).padStart(2, "0")}${destFragment}`;
    });
    const spanFragment = chunk.spans.length > 1
      ? ` · spans banks ${chunk.spans.map((span) => span.bank).join(", ")}`
      : "";
    chunk.label = `Bank ${chunk.bank} ${chunk.slot} ` +
      `off $${chunk.offsetInBank.toString(16).toUpperCase().padStart(4, "0")} ` +
      `(${chunk.length} B${spanFragment}) · refs: ${refFragments.join(", ")}`;
    chunks.push(chunk);
  }
  chunks.sort((a, b) => a.bank - b.bank || a.offsetInBank - b.offsetInBank);
  return chunks;
}

// Minimum fill-byte run length that counts as "No Data".
// Shorter runs are treated as legitimate data padding (e.g. a short
// alignment gap inside a packed stream) and stay coloured with the
// chip's base bar.
const EMPTY_RUN_MIN_LENGTH = 256;

// Spec 785 §3 / B3 — No Data is a property of the BYTES. On flash $ff is
// erased and $00 is never written; on a masked ROM both are padding. Both are
// therefore scanned for, on every cartridge, whether or not the part is
// flashable and whether or not an extractor reported any empty region: one
// proof project reported a single empty region across 520 KB and the other
// none at all, purely because `canFlash` was false.
const EMPTY_FILL_BYTES = [0xff, 0x00] as const;

type EmptyFill = "ff" | "00";

interface EmptyRegion {
  bank: number;
  slot: "ROML" | "ROMH" | "ULTIMAX_ROMH";
  offsetInBank: number;
  length: number;
  fill: EmptyFill;
}

interface LutCoverageSegment {
  offsetInBank: number;
  length: number;
}

function buildLutCoverageMap(
  chunks: ResolvedLutChunk[] | undefined,
): Map<string, LutCoverageSegment[]> {
  const map = new Map<string, LutCoverageSegment[]>();
  if (!chunks) return map;
  for (const chunk of chunks) {
    const slotKey = chunk.slot;
    for (const span of chunk.spans) {
      const key = `${span.bank}:${slotKey}`;
      const bucket = map.get(key) ?? [];
      bucket.push({ offsetInBank: span.offsetInBank, length: span.length });
      map.set(key, bucket);
    }
  }
  // Merge overlapping / touching segments per bank so later subtraction
  // is a simple linear scan.
  for (const [key, segments] of map) {
    segments.sort((a, b) => a.offsetInBank - b.offsetInBank);
    const merged: LutCoverageSegment[] = [];
    for (const segment of segments) {
      const last = merged[merged.length - 1];
      if (last && segment.offsetInBank <= last.offsetInBank + last.length) {
        const end = Math.max(last.offsetInBank + last.length, segment.offsetInBank + segment.length);
        last.length = end - last.offsetInBank;
      } else {
        merged.push({ ...segment });
      }
    }
    map.set(key, merged);
  }
  return map;
}

interface EmptyRun extends LutCoverageSegment {
  fill: EmptyFill;
}

interface ChipBytes {
  chip: { bank: number; slot?: string };
  slot: "ROML" | "ROMH" | "ULTIMAX_ROMH";
  bytes: Buffer;
}

/** Read every chip dump referenced by the manifest ONCE, keyed `bank:slot`.
 *  The Data/No-Data scan and the resident-segment scan both walk the same
 *  bytes, so they must not disagree about what is in them. */
function loadChipBytes(
  chips: Array<{ bank: number; slot?: string; file?: string }>,
  manifestPath: string,
): Map<string, ChipBytes> {
  const manifestDir = manifestPath.includes("/")
    ? manifestPath.slice(0, manifestPath.lastIndexOf("/"))
    : "";
  const map = new Map<string, ChipBytes>();
  for (const chip of chips) {
    if (!chip.file) continue;
    const slot: "ROML" | "ROMH" | "ULTIMAX_ROMH" = chip.slot === "ROMH"
      ? "ROMH"
      : chip.slot === "ULTIMAX_ROMH"
        ? "ULTIMAX_ROMH"
        : "ROML";
    const chipPath = resolvePath(manifestDir, chip.file);
    if (!existsSync(chipPath)) continue;
    try {
      map.set(`${chip.bank}:${slot}`, { chip, slot, bytes: readFileSync(chipPath) });
    } catch {
      continue;
    }
  }
  return map;
}

/** Spec 785 B3 — the No-Data scan: every run of a fill byte ($ff erased, $00
 *  never written) at least `minLength` long. Exact, cheap, and independent of
 *  any extractor having reported an empty region. */
function findEmptyRunsInChip(bytes: Buffer | Uint8Array, minLength: number): EmptyRun[] {
  const runs: EmptyRun[] = [];
  for (const fillByte of EMPTY_FILL_BYTES) {
    const fill: EmptyFill = fillByte === 0xff ? "ff" : "00";
    let runStart = -1;
    for (let i = 0; i <= bytes.length; i += 1) {
      const inRun = i < bytes.length && bytes[i] === fillByte;
      if (inRun && runStart < 0) {
        runStart = i;
      } else if (!inRun && runStart >= 0) {
        const length = i - runStart;
        if (length >= minLength) {
          runs.push({ offsetInBank: runStart, length, fill });
        }
        runStart = -1;
      }
    }
  }
  runs.sort((a, b) => a.offsetInBank - b.offsetInBank);
  return runs;
}

function subtractCoverage(
  source: LutCoverageSegment[],
  coverage: LutCoverageSegment[],
): LutCoverageSegment[] {
  const result: LutCoverageSegment[] = [];
  for (const run of source) {
    let remaining: LutCoverageSegment[] = [{ ...run }];
    for (const cover of coverage) {
      const coverStart = cover.offsetInBank;
      const coverEnd = cover.offsetInBank + cover.length;
      const next: LutCoverageSegment[] = [];
      for (const segment of remaining) {
        const segStart = segment.offsetInBank;
        const segEnd = segment.offsetInBank + segment.length;
        if (coverEnd <= segStart || coverStart >= segEnd) {
          next.push(segment);
          continue;
        }
        if (coverStart > segStart) {
          next.push({ offsetInBank: segStart, length: coverStart - segStart });
        }
        if (coverEnd < segEnd) {
          next.push({ offsetInBank: coverEnd, length: segEnd - coverEnd });
        }
      }
      remaining = next;
      if (remaining.length === 0) break;
    }
    for (const leftover of remaining) {
      if (leftover.length >= EMPTY_RUN_MIN_LENGTH) result.push(leftover);
    }
  }
  return result;
}

/** Spec 785 B3 — the Data / No-Data axis, straight off the bytes.
 *
 *  Deliberately NOT gated on `canFlash` and deliberately NOT reduced by the
 *  loader's index: whether a byte range holds data is a property of the bytes,
 *  and whether the loader fetches it is the separate Used axis. A LUT entry
 *  pointing at an erased range is a real and interesting state (785 §2, the
 *  "model error / padding read" row), not a reason to hide the range. */
function computeEmptyRegions(
  chipBytes: Map<string, { chip: { bank: number; slot?: string }; slot: "ROML" | "ROMH" | "ULTIMAX_ROMH"; bytes: Buffer }>,
): EmptyRegion[] | undefined {
  const regions: EmptyRegion[] = [];
  for (const { chip, slot, bytes } of chipBytes.values()) {
    for (const run of findEmptyRunsInChip(bytes, EMPTY_RUN_MIN_LENGTH)) {
      regions.push({ bank: chip.bank, slot, offsetInBank: run.offsetInBank, length: run.length, fill: run.fill });
    }
  }
  if (regions.length === 0) return undefined;
  regions.sort((a, b) => a.bank - b.bank || a.offsetInBank - b.offsetInBank);
  return regions;
}

interface CartridgeStartupSnapshot {
  hasCbm80Signature: boolean;
  startupBank?: number;
  startupSlot?: "ROML" | "ROMH" | "ULTIMAX_ROMH";
  coldStartVector?: number;
  warmStartVector?: number;
  cbm80Tag?: string;
  notes: string[];
}

interface CartridgeSegment {
  bank: number;
  slot: "ROML" | "ROMH" | "ULTIMAX_ROMH";
  offsetInBank: number;
  length: number;
  kind: string;
  label?: string;
  destAddress?: number;
}

const CBM80_SIGNATURE = [0xc3, 0xc2, 0xcd, 0x38, 0x30]; // "CBM80"
const SEGMENT_MIN_LENGTH = 32;

function detectCartridgeStartup(
  chips: Array<{ bank: number; slot?: string; file?: string; loadAddress: number }>,
  manifestPath: string,
): CartridgeStartupSnapshot {
  const result: CartridgeStartupSnapshot = { hasCbm80Signature: false, notes: [] };
  const manifestDir = manifestPath.includes("/")
    ? manifestPath.slice(0, manifestPath.lastIndexOf("/"))
    : "";
  // Look for the CBM80 signature in any ROML/ROMH chip at offset 4 of
  // the chip dump (which corresponds to $8004 / $A004 once banked in).
  for (const chip of chips) {
    if (!chip.file) continue;
    const slot: "ROML" | "ROMH" | "ULTIMAX_ROMH" = chip.slot === "ROMH"
      ? "ROMH"
      : chip.slot === "ULTIMAX_ROMH"
        ? "ULTIMAX_ROMH"
        : "ROML";
    const chipPath = resolvePath(manifestDir, chip.file);
    if (!existsSync(chipPath)) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(chipPath);
    } catch {
      continue;
    }
    if (bytes.length < 9) continue;
    let matches = true;
    for (let i = 0; i < CBM80_SIGNATURE.length; i += 1) {
      if (bytes[4 + i] !== CBM80_SIGNATURE[i]) { matches = false; break; }
    }
    if (!matches) continue;
    const cold = bytes[0]! | (bytes[1]! << 8);
    const warm = bytes[2]! | (bytes[3]! << 8);
    result.hasCbm80Signature = true;
    result.startupBank = chip.bank;
    result.startupSlot = slot;
    result.coldStartVector = cold;
    result.warmStartVector = warm;
    result.cbm80Tag = "CBM80";
    result.notes.push(`CBM80 found in bank ${chip.bank} ${slot} at chip offset $0004.`);
    result.notes.push(`Cold-start vector → $${cold.toString(16).toUpperCase().padStart(4, "0")}, warm-start → $${warm.toString(16).toUpperCase().padStart(4, "0")}.`);
    return result;
  }
  return result;
}

function computeCartridgeSegments(
  chipBytes: Map<string, ChipBytes>,
  lutChunks: ResolvedLutChunk[] | undefined,
  startup: CartridgeStartupSnapshot,
  hardwareTypeName: string | undefined,
): CartridgeSegment[] | undefined {
  const coverage = buildLutCoverageMap(lutChunks);
  const segments: CartridgeSegment[] = [];
  for (const { chip, slot, bytes } of chipBytes.values()) {
    // Data = the chip minus its No-Data runs, using the SAME scan that feeds
    // the empty regions (785 B3) so the two layers can never contradict each
    // other. What is left after also subtracting the loader's index is the
    // "resident" area — CBM80 startup, EAPI, loader code, anything the index
    // does not address.
    const emptyRuns = findEmptyRunsInChip(bytes, EMPTY_RUN_MIN_LENGTH);
    const dataRuns = subtractCoverage([{ offsetInBank: 0, length: bytes.length }], emptyRuns)
      .filter((run) => run.length >= SEGMENT_MIN_LENGTH);
    // Subtract LUT-covered ranges; what's left is "resident" data.
    const segs = subtractCoverage(dataRuns, coverage.get(`${chip.bank}:${slot}`) ?? []);
    for (const seg of segs) {
      if (seg.length < SEGMENT_MIN_LENGTH) continue;
      const slotBaseAddress = slot === "ROMH" ? 0xa000 : (slot === "ULTIMAX_ROMH" ? 0xe000 : 0x8000);
      const destAddress = (slotBaseAddress + seg.offsetInBank) & 0xffff;
      let kind = "code";
      let label: string | undefined;
      if (chip.bank === startup.startupBank && slot === startup.startupSlot && seg.offsetInBank === 0) {
        kind = "startup";
        label = `Startup vectors + entry (CBM80 head)`;
      }
      // EasyFlash EAPI window is the last $300 bytes of bank 0 ROMH —
      // surface it explicitly so the user can spot the API stub.
      if (
        hardwareTypeName === "EasyFlash" &&
        chip.bank === 0 &&
        slot === "ROMH" &&
        seg.offsetInBank + seg.length >= 0x1d00
      ) {
        kind = "eapi";
        label = "EasyFlash EAPI";
      }
      segments.push({
        bank: chip.bank,
        slot,
        offsetInBank: seg.offsetInBank,
        length: seg.length,
        kind,
        label,
        destAddress,
      });
    }
  }
  if (segments.length === 0) return undefined;
  segments.sort((a, b) => a.bank - b.bank || a.offsetInBank - b.offsetInBank);
  return segments;
}

function deriveSlotLayout(
  hardwareType: number | undefined,
  exrom: number | undefined,
  game: number | undefined,
  chips: Array<{ bank: number; loadAddress: number; size: number; file?: string; slot?: string }>,
): {
  hardwareTypeName?: string;
  slotsPerBank: 1 | 2;
  bankSize: number;
  hasRomh: boolean;
  hasEeprom: boolean;
  isUltimax: boolean;
  canFlash: boolean;
  bankCount: number;
  totalRomBytes: number;
} {
  const ultimaxByLines = exrom === 1 && game === 0;
  const profile = cartTypeProfile(hardwareType, exrom, game);
  const distinctBanks = new Set(chips.map((chip) => chip.bank));
  const totalRomBytes = chips.reduce((sum, chip) => sum + chip.size, 0);
  const isUltimax = profile?.isUltimax ?? ultimaxByLines;
  const observedRomh = chips.some((chip) => chip.loadAddress === 0xa000 || chip.loadAddress === 0xe000);
  const slotsPerBank: 1 | 2 = (profile?.slotsPerBank ?? (observedRomh ? 2 : 1)) as 1 | 2;
  return {
    hardwareTypeName: profile?.hardwareTypeName,
    slotsPerBank,
    bankSize: profile?.bankSize ?? 0x2000,
    hasRomh: profile?.hasRomh ?? observedRomh,
    hasEeprom: profile?.hasEeprom ?? false,
    isUltimax,
    canFlash: profile?.canFlash ?? false,
    bankCount: distinctBanks.size,
    totalRomBytes,
  };
}

/** Spec 785 B4 — one vocabulary over every span on a cartridge. `lutChunks` and
 *  `payloadChunks` are two SOURCES of one class (`payload`: the LoaderModel says
 *  these bytes are a payload), `segments` are `code-island` (disassembly-derived
 *  meaning, never evidence the loader fetched anything) and `emptyRegions` are
 *  `empty` (No Data). Same split block coverage uses. */
function summariseSpanClasses(
  lutChunks: ResolvedLutChunk[] | undefined,
  payloadChunks: Array<{ spans: Array<{ length: number }>; length: number }> | undefined,
  segments: CartridgeSegment[] | undefined,
  emptyRegions: EmptyRegion[] | undefined,
): CartridgeSpanClassSummary[] {
  const spanBytes = (record: { spans?: Array<{ length: number }>; length: number }): number =>
    record.spans && record.spans.length > 0
      ? record.spans.reduce((sum, span) => sum + (span.length ?? 0), 0)
      : record.length;
  const summary = (
    spanClass: CartridgeSpanClassSummary["spanClass"],
    source: CartridgeSpanClassSummary["source"],
    label: string,
    records: Array<{ spans?: Array<{ length: number }>; length: number }> | undefined,
  ): CartridgeSpanClassSummary[] => {
    if (!records || records.length === 0) return [];
    return [{
      spanClass,
      source,
      label,
      count: records.length,
      bytes: records.reduce((sum, record) => sum + spanBytes(record), 0),
    }];
  };
  return [
    ...summary("payload", "lutChunks", "payload (loader index entry)", lutChunks),
    ...summary("payload", "payloadChunks", "payload (registered)", payloadChunks),
    ...summary("code-island", "segments", "code island (disassembly-derived)", segments),
    ...summary("empty", "emptyRegions", "empty (No Data)", emptyRegions),
  ];
}


/** Spec 750.2 — the bytes a TABLE itself occupies.
 *
 *  A table is not only what points at payloads; it takes up space. Until this existed,
 *  an index's own bytes counted as unclaimed — so the map said "not yet understood"
 *  about the one region whose purpose was best known. Drawing the index next to what it
 *  indexes is what turns a list of blobs into a table of contents.
 *
 *  `columns` — one span per column: each is its own parallel array, rowCount cells long.
 *  `packed`  — one span for the record block: rowCount × recordStride from the first cell.
 *  A split 2-byte cell (atLo/atHi) is TWO arrays and therefore two spans. */
function lutTableSpans(
  d: LutDescriptor,
  windowBase: number,
): Array<{ role: string; bank: number; offsetInBank: number; length: number }> {
  const rows = d.rowCount ?? 0;
  if (!rows) return [];
  const out: Array<{ role: string; bank: number; offsetInBank: number; length: number }> = [];
  const rel = (addr: number) => Math.max(0, addr - windowBase);

  if (d.layout === "packed") {
    const stride = d.recordStride ?? 1;
    const first = d.columns.map((c) => c.at ?? c.atLo).filter((a): a is number => a !== undefined);
    if (!first.length) return [];
    const start = Math.min(...first);
    out.push({ role: "records", bank: d.columns[0]?.bank ?? 0, offsetInBank: rel(start), length: rows * stride });
    return out;
  }

  for (const col of d.columns) {
    const bank = col.bank ?? 0;
    const stride = col.stride ?? ((col.atLo !== undefined && col.atHi !== undefined) ? 1 : (col.width ?? 1));
    if (col.atLo !== undefined && col.atHi !== undefined) {
      out.push({ role: `${col.role}.lo`, bank, offsetInBank: rel(col.atLo), length: rows * stride });
      out.push({ role: `${col.role}.hi`, bank, offsetInBank: rel(col.atHi), length: rows * stride });
    } else if (col.at !== undefined) {
      out.push({ role: col.role, bank, offsetInBank: rel(col.at), length: rows * stride });
    }
  }
  return out;
}


/** Spec 750.3 — who LOADS a payload and who WRITES it.
 *
 *  The third overlay of §2, and the one that changes what a span MEANS rather than
 *  where it is. A payload that some routine mutates at runtime is not the same object
 *  as one that stays as loaded: patch it on the medium and the mutation may undo you,
 *  and a byte-identical rebuild will not tell you that. The grid cannot draw an arrow
 *  to a routine that has no place on the medium, so the edge rides ON the span — named,
 *  and marked when it is written. */
function edgesForPayload(
  entityId: string,
  relations: RelationRecord[],
  entities: EntityRecord[],
): { loadedBy: Array<{ entityId: string; name: string }>; writtenBy: Array<{ entityId: string; name: string }> } {
  const nameOf = (id: string) => entities.find((e) => e.id === id)?.name ?? id;
  const pick = (kind: "loads" | "writes") =>
    relations
      .filter((r) => r.kind === kind && r.targetEntityId === entityId && r.status !== "rejected")
      .map((r) => ({ entityId: r.sourceEntityId, name: nameOf(r.sourceEntityId) }));
  return { loadedBy: pick("loads"), writtenBy: pick("writes") };
}

/** Spec 909 D5 — the cartridge a manifest's layout belongs to, with the type and the role it has in this project. */
function cartridgeHeader(context: ViewBuildContext, manifestArtifactId: string): Record<string, unknown> {
  const rec = context.cartridges?.find((c) => c.manifestArtifactIds.includes(manifestArtifactId));
  if (!rec) return {};
  return { cart: rec.cart, role: rec.role, roleDeclared: rec.roleDeclared, cartridgeType: rec.typeName };
}

export function buildCartridgeLayoutView(context: ViewBuildContext): CartridgeLayoutView {
  const cartridges = context.artifacts
    .filter((artifact) => artifact.role === "crt-manifest")
    .sort(compareByTitle)
    .map((artifact) => {
      const manifest = readJsonIfExists(artifact.path) as {
        header?: {
          name?: string;
          hardwareType?: number;
          exrom?: number;
          game?: number;
        };
        chips?: Array<{
          bank?: number;
          load_address?: number;
          size?: number;
          file?: string;
        }>;
        banks?: Record<string, { slots?: string[]; file?: string }>;
        eeprom?: { file?: string; sizeBytes?: number; kindHint?: string };
      } | undefined;
      if (!manifest?.header || !Array.isArray(manifest.chips) || !manifest.banks) {
        return undefined;
      }
      const profile = cartTypeProfile(manifest.header.hardwareType, manifest.header.exrom, manifest.header.game);
      const slotLayoutBase = deriveSlotLayout(manifest.header.hardwareType, manifest.header.exrom, manifest.header.game, manifest.chips.map((chip) => ({
        bank: chip.bank ?? 0,
        loadAddress: chip.load_address ?? 0,
        size: chip.size ?? 0,
        file: chip.file,
      })));
      const chips = manifest.chips
        .map((chip) => {
          const loadAddress = chip.load_address ?? 0;
          return {
            bank: chip.bank ?? 0,
            loadAddress,
            size: chip.size ?? 0,
            file: chip.file,
            slot: classifyChipSlot(loadAddress, slotLayoutBase.isUltimax),
          };
        })
        .sort((left, right) => left.bank - right.bank || left.loadAddress - right.loadAddress);
      const chipKey = (bank: number, slot: string) => `${bank}:${slot}`;
      const chipIndexLookup = new Map<string, number>();
      chips.forEach((chip, index) => {
        chipIndexLookup.set(chipKey(chip.bank, chip.slot), index);
      });
      const banks = Object.entries(manifest.banks)
        .map(([bank, entry]) => {
          const bankNumber = Number(bank);
          const romlChipIndex = chipIndexLookup.get(chipKey(bankNumber, "ROML"));
          const romhCandidate = chipIndexLookup.get(chipKey(bankNumber, "ROMH"))
            ?? chipIndexLookup.get(chipKey(bankNumber, "ULTIMAX_ROMH"));
          return {
            bank: bankNumber,
            file: entry.file,
            slots: [...(entry.slots ?? [])].sort(),
            romlChipIndex,
            romhChipIndex: romhCandidate,
          };
        })
        .sort((left, right) => left.bank - right.bank);
      const eeprom = (manifest.eeprom && (profile?.hasEeprom || slotLayoutBase.hasEeprom)) ? {
        kindHint: manifest.eeprom.kindHint ?? profile?.eepromKindHint,
        sizeBytes: manifest.eeprom.sizeBytes,
        file: manifest.eeprom.file,
      } : (profile?.hasEeprom ? { kindHint: profile.eepromKindHint } : undefined);
      const lutChunks = loadLutChunks(context.artifacts, artifact, context.project.rootPath, slotLayoutBase.bankSize);
      const chipBytes = loadChipBytes(chips, artifact.path);
      const emptyRegions = computeEmptyRegions(chipBytes);
      const startup = detectCartridgeStartup(chips, artifact.path);
      const segments = computeCartridgeSegments(
        chipBytes,
        lutChunks,
        startup,
        slotLayoutBase.hardwareTypeName,
      );
      // Spec 750.1b — overlay registered payloads whose mediumSpans are
      // slot-kind onto the bank/slot grid (the cart twin of the disk
      // origin=custom overlay, BUG-031). Scope PER SPAN by mediumRef (which
      // cart image this span is on): span.mediumRef === this cart → scoped;
      // set to a different cart → skip; none → unscoped (shown on every cart,
      // badged). A payload already represented as a LUT chunk at the same
      // bank/slot/offset is not double-listed. ONE chunk per payload per image;
      // its bytes may cross banks → multi-span. EEPROM/OTHER slots list but do
      // not draw on the ROML/ROMH bars (the grid renders those two slots only).
      const lutClaimed = new Set<string>();
      for (const c of lutChunks ?? []) {
        const spans = c.spans?.length ? c.spans : [{ bank: c.bank, offsetInBank: c.offsetInBank, length: c.length }];
        for (const s of spans) lutClaimed.add(`${s.bank}:${c.slot}:${s.offsetInBank}`);
      }
      // A cart span carries a SLOT (ROML/ROMH/ULTIMAX_ROMH/EEPROM/OTHER) — a
      // dimension the disk sector overlay lacks. A single payload can legitimately
      // straddle slots (a 16K EF bank = 8K ROML + 8K ROMH; a blob with an EEPROM
      // save + a ROML loader). Emit ONE chunk per (payload, slot) group — never
      // merge across slots (that would draw the ROMH half on the ROML bar, or
      // drop a ROML payload whose first span happens to be EEPROM). Multi-BANK
      // within one slot still groups into a single chunk with multiple spans.
      const payloadChunks = context.entities
        .filter((e) => e.kind !== "chip")
        .flatMap((e) => {
          const applicable = (e.mediumSpans ?? [])
            .filter((sp): sp is Extract<typeof sp, { kind: "slot" }> => sp.kind === "slot")
            .filter((span) => (span.mediumRef ? span.mediumRef === artifact.id : true))
            .filter((span) => !lutClaimed.has(`${span.bank}:${span.slot}:${span.offsetInBank}`));
          if (applicable.length === 0) return [];
          const bySlot = new Map<string, typeof applicable>();
          for (const sp of applicable) {
            const bucket = bySlot.get(sp.slot) ?? [];
            bucket.push(sp);
            bySlot.set(sp.slot, bucket);
          }
          return [...bySlot.values()].map((slotSpans) => {
            const spans = slotSpans.map((s) => ({ bank: s.bank, offsetInBank: s.offsetInBank, length: s.length }));
            const first = slotSpans[0];
            const totalBytes = slotSpans.reduce((acc, s) => acc + (s.length ?? 0), 0);
            const unscoped = slotSpans.every((s) => !s.mediumRef);
            const scopedRef = slotSpans.find((s) => s.mediumRef)?.mediumRef;
            return {
              entityId: e.id,
              name: e.name,
              slot: first.slot,
              bank: first.bank,
              offsetInBank: first.offsetInBank,
              length: totalBytes || first.length,
              spans,
              loadAddress: e.payloadLoadAddress,
              format: e.payloadFormat,
              packer: e.payloadPacker,
              color: fnvHslColor([artifact.id, "payload", e.id, first.slot, "custom"]),
              mediumRef: scopedRef,
              unscoped,
              // Spec 750.2 — the claim. A span a table points at and a span someone
              // asserted look identical on a grid; this is what tells them apart.
              claimedByLutId: e.payloadClaimedByLutId,
              claimedByLutName: e.payloadClaimedByLutId
                ? (context.lutDescriptors ?? []).find((d) => d.id === e.payloadClaimedByLutId)?.name
                : undefined,
              claimedByRow: e.payloadClaimedByRow,
              // Spec 750.3 — the loader/mutator edges, on the span itself.
              ...edgesForPayload(e.id, context.relations, context.entities),
              notes: [
                `registered payload (origin=custom), ${first.slot}, ${spans.length} span(s)${unscoped ? " — UNSCOPED: image not yet attributed (no mediumRef)" : ""}`,
                ...(e.payloadClaimedByLutId
                  ? [`claimed by ${(context.lutDescriptors ?? []).find((d) => d.id === e.payloadClaimedByLutId)?.name ?? e.payloadClaimedByLutId} row ${e.payloadClaimedByRow ?? "?"}`]
                  : []),
                ...(() => {
                  const { loadedBy, writtenBy } = edgesForPayload(e.id, context.relations, context.entities);
                  const out: string[] = [];
                  if (loadedBy.length) out.push(`loaded by ${loadedBy.map((x) => x.name).join(", ")}`);
                  // Said as a warning, not a fact: a mutated payload cannot be patched
                  // on the medium alone, and nothing else on this view would say so.
                  if (writtenBy.length) out.push(`MUTATED at runtime by ${writtenBy.map((x) => x.name).join(", ")} — patching the medium alone may not hold`);
                  return out;
                })(),
              ],
            };
          });
        });
      return {
        artifactId: artifact.id,
        title: artifact.title,
        cartridgeName: manifest.header.name,
        hardwareType: manifest.header.hardwareType,
        exrom: manifest.header.exrom,
        game: manifest.header.game,
        chips,
        banks,
        slotLayout: {
          ...slotLayoutBase,
          eeprom,
        },
        lutChunks,
        payloadChunks,
        // Spec 750.2 — the addressing tables on this image, footprint included.
        lutTables: (context.lutDescriptors ?? [])
          .filter((d) => !d.mediumRef || d.mediumRef === artifact.id)
          .map((d) => ({
            id: d.id,
            name: d.name,
            layout: d.layout,
            identityScheme: d.identity.scheme,
            rowCount: d.rowCount,
            spans: lutTableSpans(d, chips[0]?.loadAddress ?? 0x8000),
            claimCount: context.entities.filter((e) => e.payloadClaimedByLutId === d.id).length,
            mediumRef: d.mediumRef,
            unscoped: !d.mediumRef,
          })),
        emptyRegions,
        segments,
        startup,
        spanClasses: summariseSpanClasses(lutChunks, payloadChunks, segments, emptyRegions),
        // Spec 785 A4 — what image this layout actually describes, checked
        // against the cartridge-image artifact it was derived from.
        ...cartridgeHeader(context, artifact.id),
        identity: deriveCartridgeIdentity({
          manifestArtifact: artifact,
          artifacts: context.artifacts,
          header: manifest.header,
          chipCount: chips.length,
          bankCount: banks.length,
          romBytes: chips.reduce((sum, chip) => sum + chip.size, 0),
        }),
      };
    })
    .filter((value): value is NonNullable<typeof value> => value !== undefined);

  return {
    id: "view-cartridge-layout",
    kind: "cartridge-layout",
    title: `${context.project.name} Cartridge Layout`,
    projectId: context.project.id,
    generatedAt: nowIso(),
    cartridges,
  };
}

export function buildLoadSequenceView(context: ViewBuildContext): LoadSequenceView {
  // Bug 26 / Spec 058: skip internal artifacts so annotations files,
  // rebuild-check binaries, manifests, run-event-logs etc. don't show
  // up as separate "payloads" alongside the real ones.
  const groupedArtifacts = new Map<string, { descriptor: NonNullable<ReturnType<typeof deriveStageDescriptor>>; artifacts: ArtifactRecord[] }>();

  for (const artifact of context.artifacts) {
    if (isInternalArtifactWithFallback(artifact)) continue;
    const descriptor = deriveStageDescriptor(artifact);
    if (!descriptor) {
      continue;
    }
    const existing = groupedArtifacts.get(descriptor.key);
    if (existing) {
      existing.artifacts.push(artifact);
    } else {
      groupedArtifacts.set(descriptor.key, {
        descriptor,
        artifacts: [artifact],
      });
    }
  }

  if (groupedArtifacts.size === 0) {
    const genericArtifacts = context.artifacts
      .filter((artifact) => artifact.role === "analysis-json" || artifact.kind === "prg" || artifact.role === "rebuilt-prg")
      .sort(compareByTitle);
    genericArtifacts.forEach((artifact, index) => {
      const stem = normalizeSpaces(basename(artifact.relativePath, extname(artifact.relativePath)));
      groupedArtifacts.set(`generic-${index}-${artifact.id}`, {
        descriptor: {
          key: `generic-${index}-${artifact.id}`,
          order: index + 1,
          rawLabel: stem.toLowerCase().replace(/\s+/g, "-"),
          displayTitle: stem,
          shortName: `${String(index + 1).padStart(2, "0")} ${stem}`,
        },
        artifacts: [artifact],
      });
    });
  }

  const items = [...groupedArtifacts.values()]
    .sort((left, right) => left.descriptor.order - right.descriptor.order || left.descriptor.displayTitle.localeCompare(right.descriptor.displayTitle))
    .map(({ descriptor, artifacts }, index) => {
      const artifactIds = artifacts.map((artifact) => artifact.id);
      const linkedEntities = context.entities
        .filter((entity) => entity.artifactIds.some((artifactId) => artifactIds.includes(artifactId)))
        .sort(compareByTitle);
      const linkedFindings = context.findings
        .filter((finding) => finding.artifactIds.some((artifactId) => artifactIds.includes(artifactId)))
        .sort(compareByUpdatedAt);
      const entryAddresses = uniqueNumbers(linkedEntities
        .filter((entity) => entity.kind === "entry-point")
        .map((entity) => entity.addressRange?.start ?? coerceAddress(entity.name.replace(/^entry_/i, "")))
        .filter((value): value is number => value !== undefined));
      const preferredRangeKinds = ["entry-point", "code-segment", "memory-region", "loader-stage"];
      const rangeEntities = linkedEntities.filter((entity) => entity.addressRange);
      const prioritizedRangeEntities = rangeEntities.some((entity) => preferredRangeKinds.includes(entity.kind))
        ? rangeEntities.filter((entity) => preferredRangeKinds.includes(entity.kind))
        : rangeEntities;
      const payloadRangeEntities = prioritizedRangeEntities.some((entity) => entity.addressRange!.start >= 0x0400)
        ? prioritizedRangeEntities.filter((entity) => entity.addressRange!.start >= 0x0400)
        : prioritizedRangeEntities;
      const targetRanges = [...new Map(payloadRangeEntities
        .sort((left, right) => {
          const leftLength = left.addressRange!.end - left.addressRange!.start;
          const rightLength = right.addressRange!.end - right.addressRange!.start;
          return left.addressRange!.start - right.addressRange!.start || rightLength - leftLength;
        })
        .map((entity) => [rangeKey(entity.addressRange!), entity.addressRange!]))
        .values()]
        .slice(0, 6);
      const inferred = inferLoadRole({
        order: descriptor.order,
        rawLabel: descriptor.rawLabel,
        entities: linkedEntities,
        findings: linkedFindings,
      });
      const primaryEntity = linkedEntities.find((entity) => entity.kind === "entry-point")
        ?? linkedEntities.find((entity) => entity.kind === "code-segment")
        ?? linkedEntities[0];
      const confidence = Math.max(
        0.35,
        Math.min(
          0.98,
          average([
            average(artifacts.map((artifact) => artifact.confidence)),
            average(linkedEntities.map((entity) => entity.confidence)),
            average(linkedFindings.map((finding) => finding.confidence)),
          ].filter((value) => value > 0)),
        ),
      );

      return {
        id: `load-sequence-item-${descriptor.key}`,
        key: descriptor.key,
        order: index,
        title: descriptor.displayTitle,
        shortName: descriptor.shortName,
        role: inferred.role,
        purposeSummary: inferred.purposeSummary,
        status: artifacts.some((artifact) => artifact.status === "confirmed") ? "confirmed" : "active",
        confidence,
        primaryEntityId: primaryEntity?.id,
        entityIds: linkedEntities.map((entity) => entity.id),
        artifactIds,
        artifactLabels: artifacts.map((artifact) => artifact.title).sort().slice(0, 8),
        entryAddresses,
        targetRanges,
        sourceKinds: [...new Set(artifacts.map((artifact) => artifact.role ?? artifact.kind))].sort(),
        evidenceHints: [
          ...linkedFindings.slice(0, 3).map((finding) => finding.title),
          ...linkedEntities
            .filter((entity) => entity.summary)
            .slice(0, 2)
            .map((entity) => entity.summary as string),
        ].slice(0, 5),
      };
    });

  const edges = items.slice(0, -1).map((item, index) => {
    const next = items[index + 1];
    return {
      id: `load-sequence-edge-${item.key}-to-${next.key}`,
      kind: "loads-next",
      title: `${item.shortName} -> ${next.shortName}`,
      fromItemId: item.id,
      toItemId: next.id,
      summary: `Heuristic staged load order inferred from artifact naming, linked analysis artifacts, and imported entry-point knowledge.`,
      confidence: Math.max(0.4, Math.min(item.confidence, next.confidence)),
      evidenceHints: [
        `${item.shortName} precedes ${next.shortName} in the ordered stage set.`,
        ...item.evidenceHints.slice(0, 1),
        ...next.evidenceHints.slice(0, 1),
      ].slice(0, 3),
    };
  });

  return {
    id: "view-load-sequence",
    kind: "load-sequence",
    title: `${context.project.name} Load Sequence`,
    projectId: context.project.id,
    generatedAt: nowIso(),
    items,
    edges,
  };
}

export function buildFlowGraphView(context: ViewBuildContext): FlowGraphView {
  const structureMode = buildStructureFlowMode(context);
  const loadMode = buildLoadFlowMode(context);
  const runtimeMode = buildRuntimeFlowMode(context);

  return {
    id: "view-flow-graph",
    kind: "flow-graph",
    title: `${context.project.name} Flow Graph`,
    projectId: context.project.id,
    generatedAt: nowIso(),
    nodes: structureMode.nodes,
    edges: structureMode.edges,
    modes: {
      structure: structureMode,
      load: loadMode,
      runtime: runtimeMode,
    },
  };
}

function buildStructureFlowMode(context: ViewBuildContext): FlowGraphMode {
  // Bug 26 / Spec 058: drop internal entities from the flow graph so
  // "Murder Annotations" / "Murder Disasm Rebuild Check" don't show up
  // as nodes alongside the real "Murder" payload. Heuristic fallback
  // covers legacy entities whose internal flag was never set.
  const artifactsById = new Map(context.artifacts.map((a) => [a.id, a] as const));
  const visibleEntities = context.entities.filter((e) => !isInternalEntityWithFallback(e, artifactsById));
  const entityById = new Map(visibleEntities.map((entity) => [entity.id, entity]));
  const nodeMap = new Map<string, FlowGraphView["nodes"][number]>();
  const edgeMap = new Map<string, FlowGraphView["edges"][number]>();
  const relationEdgeIds = new Set<string>();

  for (const flow of context.flows) {
    const canonicalNodeIds = new Map<string, string>();
    for (const node of flow.nodes) {
      const canonicalId = node.entityId ? `entity-node-${node.entityId}` : node.id;
      canonicalNodeIds.set(node.id, canonicalId);
      nodeMap.set(canonicalId, {
        id: canonicalId,
        kind: node.kind,
        title: node.title,
        entityId: node.entityId,
        summary: node.addressRange ? `${node.addressRange.start.toString(16).toUpperCase()}-${node.addressRange.end.toString(16).toUpperCase()}` : undefined,
        status: node.status,
        confidence: node.confidence,
      });
    }
    for (const edge of flow.edges) {
      if (edge.relationId) {
        relationEdgeIds.add(edge.relationId);
      }
      edgeMap.set(edge.id, {
        id: edge.id,
        kind: edge.kind,
        title: edge.title,
        from: canonicalNodeIds.get(edge.fromNodeId) ?? edge.fromNodeId,
        to: canonicalNodeIds.get(edge.toNodeId) ?? edge.toNodeId,
        relationId: edge.relationId,
        summary: edge.summary,
        status: edge.status,
        confidence: edge.confidence,
      });
    }
  }

  for (const relation of context.relations) {
    const sourceEntity = entityById.get(relation.sourceEntityId);
    const targetEntity = entityById.get(relation.targetEntityId);
    if (!sourceEntity || !targetEntity) {
      continue;
    }
    const sourceNodeId = `entity-node-${sourceEntity.id}`;
    const targetNodeId = `entity-node-${targetEntity.id}`;
    if (!nodeMap.has(sourceNodeId)) {
      nodeMap.set(sourceNodeId, {
        id: sourceNodeId,
        kind: sourceEntity.kind,
        title: sourceEntity.name,
        entityId: sourceEntity.id,
        summary: sourceEntity.summary,
        status: sourceEntity.status,
        confidence: sourceEntity.confidence,
      });
    }
    if (!nodeMap.has(targetNodeId)) {
      nodeMap.set(targetNodeId, {
        id: targetNodeId,
        kind: targetEntity.kind,
        title: targetEntity.name,
        entityId: targetEntity.id,
        summary: targetEntity.summary,
        status: targetEntity.status,
        confidence: targetEntity.confidence,
      });
    }
    const edgeId = relation.id.startsWith("flow-edge-") ? relation.id : `relation-edge-${relation.id}`;
    if (!edgeMap.has(edgeId) && !relationEdgeIds.has(relation.id)) {
      edgeMap.set(edgeId, {
        id: edgeId,
        kind: relation.kind,
        title: relation.title,
        from: sourceNodeId,
        to: targetNodeId,
        relationId: relation.id,
        summary: relation.summary,
        status: relation.status,
        confidence: relation.confidence,
      });
    }
  }

  const nodes = [...nodeMap.values()].sort(compareByTitle);
  const edges = [...edgeMap.values()].sort(compareByTitle);

  return {
    id: "structure",
    title: "Structure",
    summary: "Entity- and relation-centric graph built from imported control-flow fragments plus stored project relations.",
    nodes,
    edges,
  };
}

function buildLoadFlowMode(context: ViewBuildContext): FlowGraphMode {
  const loadView = buildLoadSequenceView(context);
  return {
    id: "load",
    title: "Load",
    summary: "Payload order graph derived from staged artifacts, imported analysis hints, and linked target ranges.",
    nodes: loadView.items.map((item) => ({
      id: item.id,
      kind: `payload:${item.role}`,
      title: item.shortName,
      entityId: item.primaryEntityId,
      summary: item.purposeSummary ?? item.evidenceHints[0],
      status: item.status,
      confidence: item.confidence,
    })),
    edges: loadView.edges.map((edge) => ({
      id: edge.id,
      kind: edge.kind,
      title: edge.title,
      from: edge.fromItemId,
      to: edge.toItemId,
      summary: edge.summary ?? edge.evidenceHints[0],
      status: "active",
      confidence: edge.confidence,
    })),
  };
}

function sessionIdFromRuntimeArtifact(artifact: ArtifactRecord): string | undefined {
  const match = artifact.relativePath.match(/analysis\/runtime\/([^/]+)\/trace\//i);
  return match?.[1];
}

function findEntityForAddress(entities: EntityRecord[], address: number): EntityRecord | undefined {
  return entities.find((entity) =>
    entity.addressRange !== undefined &&
    entity.addressRange.start <= address &&
    entity.addressRange.end >= address,
  );
}

function findLoadItemForAddress(loadView: LoadSequenceView, address: number) {
  return loadView.items.find((item) =>
    item.entryAddresses.includes(address) ||
    item.targetRanges.some((range) => range.start <= address && range.end >= address),
  );
}

interface RuntimePhaseDescriptor {
  key: string;
  title: string;
  summary: string;
  entityId?: string;
  confidence: number;
}

function describeRuntimePc(address: number, context: ViewBuildContext, loadView: LoadSequenceView): RuntimePhaseDescriptor {
  const loadItem = findLoadItemForAddress(loadView, address);
  const entity = findEntityForAddress(context.entities, address);

  if (address >= 0xe000) {
    return {
      key: "kernal-startup",
      title: "KERNAL / ROM startup",
      summary: `PC ${`$${address.toString(16).toUpperCase().padStart(4, "0")}`} is still in KERNAL ROM, suggesting bootstrapping or OS-mediated load work.`,
      confidence: 0.72,
    };
  }

  if (address < 0x0400) {
    return {
      key: "system-low-ram",
      title: "Low-memory system path",
      summary: `PC ${`$${address.toString(16).toUpperCase().padStart(4, "0")}`} falls in low memory, which often indicates trampolines, vectors, or setup code.`,
      confidence: 0.62,
    };
  }

  if (loadItem) {
    return {
      key: `stage-${loadItem.key}`,
      title: `${loadItem.shortName} runtime`,
      summary: loadItem.purposeSummary ?? `Runtime execution appears to be inside the ${loadItem.shortName} payload window.`,
      entityId: loadItem.primaryEntityId ?? entity?.id,
      confidence: Math.max(loadItem.confidence, entity?.confidence ?? 0.6),
    };
  }

  if (entity) {
    return {
      key: `entity-${entity.id}`,
      title: entity.name,
      summary: entity.summary ?? `Runtime execution appears to cluster in ${entity.name}.`,
      entityId: entity.id,
      confidence: Math.max(entity.confidence, 0.65),
    };
  }

  return {
    key: `pc-${address.toString(16)}`,
    title: `PC ${`$${address.toString(16).toUpperCase().padStart(4, "0")}`}`,
    summary: `No known payload or entity currently claims ${`$${address.toString(16).toUpperCase().padStart(4, "0")}`}.`,
    confidence: 0.45,
  };
}

function deriveRuntimePhases(args: {
  analysis?: {
    topPcs?: Array<{ pc?: number; count?: number }>;
    regionBuckets?: Record<string, number>;
    currentPc?: number;
  };
  summary?: {
    media?: { type?: string; autostart?: boolean };
  };
  context: ViewBuildContext;
  loadView: LoadSequenceView;
}) {
  const phases: Array<RuntimePhaseDescriptor & { sampleCount: number; anchorPc: number }> = [];
  const regionBuckets = args.analysis?.regionBuckets ?? {};

  if (args.summary?.media?.autostart || (regionBuckets.kernal ?? 0) > 0 || (regionBuckets.basic ?? 0) > 0) {
    phases.push({
      key: "boot-autostart",
      title: "Boot / autostart",
      summary: [
        args.summary?.media?.type ? `${args.summary.media.type.toUpperCase()} media autostarted` : undefined,
        (regionBuckets.kernal ?? 0) > 0 ? `${regionBuckets.kernal.toLocaleString("en-US")} KERNAL hits` : undefined,
        (regionBuckets.basic ?? 0) > 0 ? `${regionBuckets.basic.toLocaleString("en-US")} BASIC hits` : undefined,
      ].filter(Boolean).join(" · "),
      confidence: 0.72,
      sampleCount: (regionBuckets.kernal ?? 0) + (regionBuckets.basic ?? 0),
      anchorPc: args.analysis?.currentPc ?? 0xe000,
    });
  }

  const seenKeys = new Set<string>(phases.map((phase) => phase.key));
  for (const hotspot of (args.analysis?.topPcs ?? []).filter((entry) => entry.pc !== undefined && entry.count !== undefined)) {
    const descriptor = describeRuntimePc(hotspot.pc as number, args.context, args.loadView);
    if (seenKeys.has(descriptor.key)) {
      continue;
    }
    seenKeys.add(descriptor.key);
    phases.push({
      ...descriptor,
      summary: `${descriptor.summary} ${(hotspot.count as number).toLocaleString("en-US")} sampled hits.`,
      sampleCount: hotspot.count as number,
      anchorPc: hotspot.pc as number,
    });
    if (phases.length >= 6) {
      break;
    }
  }

  if (phases.length === 0 && typeof args.analysis?.currentPc === "number") {
    const descriptor = describeRuntimePc(args.analysis.currentPc, args.context, args.loadView);
    phases.push({
      ...descriptor,
      sampleCount: 1,
      anchorPc: args.analysis.currentPc,
    });
  }

  return phases;
}

function buildRuntimeFlowMode(context: ViewBuildContext): FlowGraphMode {
  const runtimeArtifacts = context.artifacts.filter((artifact) => (artifact.role ?? "").startsWith("runtime-trace-"));
  const loadView = buildLoadSequenceView(context);
  const grouped = new Map<string, ArtifactRecord[]>();
  for (const artifact of runtimeArtifacts) {
    const sessionId = sessionIdFromRuntimeArtifact(artifact);
    if (!sessionId) {
      continue;
    }
    grouped.set(sessionId, [...(grouped.get(sessionId) ?? []), artifact]);
  }

  const nodeMap = new Map<string, FlowGraphView["nodes"][number]>();
  const edgeMap = new Map<string, FlowGraphView["edges"][number]>();
  const sessions = [...grouped.entries()]
    .map(([sessionId, artifacts]) => ({ sessionId, artifacts }))
    .sort((left, right) => {
      const leftRichness = left.artifacts.filter((artifact) => artifact.role === "runtime-trace-analysis" || artifact.role === "runtime-trace-index").length;
      const rightRichness = right.artifacts.filter((artifact) => artifact.role === "runtime-trace-analysis" || artifact.role === "runtime-trace-index").length;
      if (leftRichness !== rightRichness) {
        return rightRichness - leftRichness;
      }
      const leftTime = left.artifacts.map((artifact) => artifact.updatedAt).sort().at(-1) ?? "";
      const rightTime = right.artifacts.map((artifact) => artifact.updatedAt).sort().at(-1) ?? "";
      return rightTime.localeCompare(leftTime);
    })
    .slice(0, 4);

  for (const session of sessions) {
    const summaryArtifact = session.artifacts.find((artifact) => artifact.role === "runtime-trace-summary");
    const analysisArtifact = session.artifacts.find((artifact) => artifact.role === "runtime-trace-analysis");
    const indexArtifact = session.artifacts.find((artifact) => artifact.role === "runtime-trace-index");
    const summary = summaryArtifact ? readJsonIfExists(summaryArtifact.path) as {
      createdAt?: string;
      durationMs?: number;
      stopReason?: string;
      media?: { type?: string; path?: string; autostart?: boolean };
      state?: string;
    } | undefined : undefined;
    const analysis = analysisArtifact ? readJsonIfExists(analysisArtifact.path) as {
      artifacts?: { runtimeTracePath?: string };
      cpuHistoryItems?: number;
      currentPc?: number;
      eventCounts?: Record<string, number>;
      regionBuckets?: Record<string, number>;
      topPcs?: Array<{ pc?: number; count?: number }>;
    } | undefined : undefined;
    const index = indexArtifact ? readJsonIfExists(indexArtifact.path) as {
      continuity?: { status?: string; sampleCount?: number; maxClockGap?: string };
    } | undefined : undefined;

    const sessionNodeId = `runtime-session-${session.sessionId}`;
    nodeMap.set(sessionNodeId, {
      id: sessionNodeId,
      kind: "runtime-session",
      title: session.sessionId,
      summary: [
        summary?.media?.type ? `${summary.media.type.toUpperCase()} autostart` : undefined,
        summary?.durationMs !== undefined ? `${summary.durationMs} ms` : undefined,
        summary?.stopReason,
      ].filter(Boolean).join(" · "),
      status: "active",
      confidence: 0.9,
    });

    const runtimePhases = deriveRuntimePhases({
      analysis,
      summary,
      context,
      loadView,
    });
    let previousPhaseNodeId: string | undefined;
    runtimePhases.forEach((phase, index) => {
      const phaseNodeId = `runtime-phase-${session.sessionId}-${index + 1}`;
      nodeMap.set(phaseNodeId, {
        id: phaseNodeId,
        kind: "runtime-phase",
        title: phase.title,
        entityId: phase.entityId,
        summary: `${phase.summary} Anchor $${phase.anchorPc.toString(16).toUpperCase().padStart(4, "0")} · ${phase.sampleCount.toLocaleString("en-US")} hits.`,
        status: "active",
        confidence: phase.confidence,
      });
      edgeMap.set(`runtime-edge-${session.sessionId}-phase-start-${index + 1}`, {
        id: `runtime-edge-${session.sessionId}-phase-start-${index + 1}`,
        kind: index === 0 ? "starts-in" : "enters-phase",
        title: index === 0 ? "starts in phase" : "enters next phase",
        from: index === 0 ? sessionNodeId : previousPhaseNodeId ?? sessionNodeId,
        to: phaseNodeId,
        summary: `${phase.sampleCount.toLocaleString("en-US")} sampled hits around ${`$${phase.anchorPc.toString(16).toUpperCase().padStart(4, "0")}`}.`,
        status: "active",
        confidence: phase.confidence,
      });
      previousPhaseNodeId = phaseNodeId;
    });

    if (index?.continuity) {
      const continuityNodeId = `runtime-continuity-${session.sessionId}`;
      nodeMap.set(continuityNodeId, {
        id: continuityNodeId,
        kind: "runtime-continuity",
        title: index.continuity.status ?? "continuity",
        summary: [
          index.continuity.sampleCount !== undefined ? `${index.continuity.sampleCount} samples` : undefined,
          index.continuity.maxClockGap ? `max gap ${index.continuity.maxClockGap}` : undefined,
        ].filter(Boolean).join(" · "),
        status: "active",
        confidence: 0.78,
      });
      edgeMap.set(`runtime-edge-${session.sessionId}-continuity`, {
        id: `runtime-edge-${session.sessionId}-continuity`,
        kind: "runtime-health",
        title: "trace continuity",
        from: sessionNodeId,
        to: continuityNodeId,
        summary: "Sampling continuity and trace health for this runtime session.",
        status: "active",
        confidence: 0.78,
      });
    }

    for (const [regionName, count] of Object.entries(analysis?.regionBuckets ?? {})
      .filter(([, count]) => count > 0)
      .sort((left, right) => right[1] - left[1])
      .slice(0, 4)) {
      const regionNodeId = `runtime-region-${regionName}`;
      if (!nodeMap.has(regionNodeId)) {
        nodeMap.set(regionNodeId, {
          id: regionNodeId,
          kind: "runtime-region",
          title: regionName.replace(/_/g, " "),
          summary: "Coarse execution bucket derived from sampled PC regions.",
          status: "active",
          confidence: 0.72,
        });
      }
      edgeMap.set(`runtime-edge-${session.sessionId}-region-${regionName}`, {
        id: `runtime-edge-${session.sessionId}-region-${regionName}`,
        kind: "executes-in",
        title: `executes in ${regionName.replace(/_/g, " ")}`,
        from: sessionNodeId,
        to: regionNodeId,
        summary: `${count.toLocaleString("en-US")} sampled PCs landed in this bucket.`,
        status: "active",
        confidence: 0.72,
      });
    }

    for (const hotspot of (analysis?.topPcs ?? []).filter((entry) => entry.pc !== undefined && entry.count !== undefined).slice(0, 6)) {
      const entity = findEntityForAddress(context.entities, hotspot.pc as number);
      const hotspotNodeId = entity ? `entity-node-${entity.id}` : `runtime-pc-${(hotspot.pc as number).toString(16)}`;
      if (!nodeMap.has(hotspotNodeId)) {
        nodeMap.set(hotspotNodeId, {
          id: hotspotNodeId,
          kind: entity ? `runtime-hotspot:${entity.kind}` : "runtime-hotspot",
          title: entity?.name ?? `PC ${`$${(hotspot.pc as number).toString(16).toUpperCase().padStart(4, "0")}`}`,
          entityId: entity?.id,
          summary: entity?.summary ?? `Hot sampled PC at $${(hotspot.pc as number).toString(16).toUpperCase().padStart(4, "0")}.`,
          status: entity?.status ?? "active",
          confidence: entity ? Math.max(entity.confidence, 0.7) : 0.68,
        });
      }
      edgeMap.set(`runtime-edge-${session.sessionId}-hot-${(hotspot.pc as number).toString(16)}`, {
        id: `runtime-edge-${session.sessionId}-hot-${(hotspot.pc as number).toString(16)}`,
        kind: "hits-hotspot",
        title: entity ? `hot path touches ${entity.name}` : `hot PC ${`$${(hotspot.pc as number).toString(16).toUpperCase().padStart(4, "0")}`}`,
        from: sessionNodeId,
        to: hotspotNodeId,
        summary: `${(hotspot.count as number).toLocaleString("en-US")} sampled hits in this runtime session.`,
        status: "active",
        confidence: entity ? 0.82 : 0.7,
      });
    }
  }

  return {
    id: "runtime",
    title: "Runtime",
    summary: "Trace-backed runtime graph from sampled sessions, inferred phase transitions, continuity health, coarse region buckets, and hottest PCs.",
    nodes: [...nodeMap.values()].sort(compareByTitle),
    edges: [...edgeMap.values()].sort(compareByTitle),
  };
}

export function buildAnnotatedListingView(context: ViewBuildContext): AnnotatedListingView {
  const findingsByEntityId = new Map<string, FindingRecord[]>();
  for (const finding of context.findings) {
    for (const entityId of finding.entityIds) {
      const bucket = findingsByEntityId.get(entityId) ?? [];
      bucket.push(finding);
      findingsByEntityId.set(entityId, bucket);
    }
  }

  const annotatedListingArtifactsById = new Map(context.artifacts.map((a) => [a.id, a] as const));
  const entityByAddress = [...context.entities]
    .filter((entity) => entity.addressRange && !isInternalEntityWithFallback(entity, annotatedListingArtifactsById))
    .sort((left, right) => left.addressRange!.start - right.addressRange!.start);

  // analysis-json artifacts ARE internal by classification (LLM-only),
  // but THIS view extracts user-facing listing entries FROM them, so
  // we still iterate. Other listing surfaces (Load Sequence, Flow
  // Graph, Scrub picker) enumerate artifacts as files and skip them.
  const entries = context.artifacts
    .filter((artifact) => artifact.role === "analysis-json")
    .flatMap((artifact) => {
      // Spec 751 — effective segments (annotation overlay applied) so a
      // reclassified region shows its annotation kind in the listing, not the
      // stale heuristic kind (BUG-034). Non-destructive (reads the sibling
      // _annotations.json; never writes _analysis.json).
      return loadEffectiveSegments(artifact.path).segments
        .filter((segment) => typeof segment.start === "number" && typeof segment.end === "number")
        .sort((left, right) => left.start - right.start)
        .map((segment) => {
          const entity = entityByAddress.find((candidate) =>
            candidate.addressRange !== undefined &&
            candidate.addressRange.start <= segment.start &&
            candidate.addressRange.end >= segment.end,
          );
          const linkedFindings = entity ? (findingsByEntityId.get(entity.id) ?? []).sort(compareByUpdatedAt) : [];
          const commentParts = [
            entity?.summary,
            segment.score?.reasons?.[0],
            linkedFindings[0]?.summary,
          ].filter(Boolean);
          return {
            id: `${artifact.id}-segment-${segment.start}`,
            start: segment.start,
            end: segment.end,
            title: entity?.name ?? `${segment.kind ?? "segment"}_${segment.start.toString(16).toUpperCase().padStart(4, "0")}`,
            kind: segment.kind ?? entity?.kind ?? "unknown",
            entityId: entity?.id,
            findingIds: linkedFindings.map((finding) => finding.id),
            comment: commentParts.join(" "),
            confidence: entity?.confidence ?? segment.score?.confidence ?? 0.5,
            status: entity?.status ?? "active",
          };
        });
    })
    .sort((left, right) => left.start - right.start || left.end - right.end || left.title.localeCompare(right.title));

  return {
    id: "view-annotated-listing",
    kind: "annotated-listing",
    title: `${context.project.name} Annotated Listing`,
    projectId: context.project.id,
    generatedAt: nowIso(),
    entries,
  };
}

// ---------------------------------------------------------------------------
// Phase-1 medium-layout adapters.
//
// These transform the existing per-medium views into the unified
// MediumLayoutView shape. They are pure projections: no domain detection,
// no manifest re-parsing, no fresh disk/cart inspection. Anything missing
// in the source view (e.g. a disk boot block, a cart-loader span) stays
// missing here too — adding richer information is the job of later
// pipeline phases that emit Entity/Relation/Flow records.
// ---------------------------------------------------------------------------

function entityResidentRegionsForArtifact(
  entities: EntityRecord[],
  artifactId: string,
  spanKind: "sector" | "slot",
  artifactPrefix: string,
): MediumResidentRegion[] {
  const out: MediumResidentRegion[] = [];
  for (const entity of entities) {
    if (!entity.artifactIds.includes(artifactId)) continue;
    const matchingSpans = (entity.mediumSpans ?? []).filter((span) => span.kind === spanKind);
    if (matchingSpans.length === 0) continue;
    out.push({
      id: `${artifactPrefix}-${entity.id}`,
      role: entity.mediumRole ?? "unknown",
      label: entity.name,
      spans: matchingSpans as MediumResidentRegion["spans"],
    });
  }
  return out;
}

function diskLayoutToMediums(view: DiskLayoutView, entities: EntityRecord[]): MediumLayout[] {
  const SECTOR_BYTES = 256;
  return view.disks.map((disk) => {
    const trackRows = Array.from(
      new Map(
        disk.sectors.map((cell) => [
          cell.track,
          { track: cell.track, sectorCount: disk.sectors.reduce((n, other) => (other.track === cell.track ? Math.max(n, other.sector + 1) : n), 0) },
        ]),
      ).values(),
    ).sort((left, right) => left.track - right.track);

    const files: MediumFile[] = disk.files.map((file) => {
      const spans: MediumSpan[] = (file.sectorChain ?? []).map((entry) => ({
        kind: "sector",
        track: entry.track,
        sector: entry.sector,
        offsetInSector: 0,
        length: entry.bytesUsed,
      }));
      const origin: MediumFileOrigin =
        file.loadType === "kernal"
          ? "kernal-dir"
          : file.loadType === "custom-loader"
            ? "custom-lut"
            : "unknown";
      const length =
        file.sizeBytes ??
        spans.reduce((sum, span) => sum + (span.kind === "sector" ? span.length : 0), 0);
      return {
        id: file.id,
        name: file.title,
        color: file.color,
        origin,
        spans,
        loadAddress: file.loadAddress,
        length,
        packer: file.packer,
        format: file.format,
        notes: file.notes ?? [],
        sourceRefs: [file.loaderHint, file.loaderSource]
          .filter((value): value is string => Boolean(value))
          .map((value) => `loader:${value}`),
        sourceId: file.id,
        fileRelativePath: file.relativePath,
      };
    });

    const empty: MediumEmptyRegion[] = disk.sectors
      .filter((cell) => cell.category === "free" || cell.category === "free_zero" || cell.category === "free_data")
      .map((cell) => ({
        id: `empty-${disk.artifactId}-${cell.id}`,
        reason: "free-bam",
        spans: [{
          kind: "sector",
          track: cell.track,
          sector: cell.sector,
          offsetInSector: 0,
          length: SECTOR_BYTES,
        }],
      }));

    const resident: MediumResidentRegion[] = [
      ...disk.sectors
        .filter((cell) => cell.category === "directory" || cell.category === "bam")
        .map((cell) => ({
          id: `resident-${disk.artifactId}-${cell.id}`,
          role: "dos" as const,
          label: cell.category === "bam" ? "BAM" : "Directory",
          spans: [{
            kind: "sector" as const,
            track: cell.track,
            sector: cell.sector,
            offsetInSector: 0,
            length: SECTOR_BYTES,
          }],
        })),
      ...entityResidentRegionsForArtifact(entities, disk.artifactId, "sector", `resident-disk-${disk.artifactId}`),
    ];

    const capacityBytes = disk.sectors.length * SECTOR_BYTES;

    return {
      id: `medium-disk-${disk.artifactId}`,
      mediumKind: "disk",
      mediumLabel: disk.imageFileName ?? disk.title,
      artifactId: disk.artifactId,
      capacityBytes,
      blockSize: SECTOR_BYTES,
      imageRelativePath: disk.imageRelativePath,
      imageFileName: disk.imageFileName,
      grid: {
        kind: "sector-grid",
        tracks: trackRows,
        sectors: disk.sectors,
      },
      files,
      resident,
      empty,
      boot: undefined,
    };
  });
}

function cartridgeLayoutToMediums(view: CartridgeLayoutView, entities: EntityRecord[]): MediumLayout[] {
  return view.cartridges.map((cart) => {
    const slotLayout = cart.slotLayout ?? {
      slotsPerBank: 1,
      bankSize: 8192,
      hasRomh: false,
      hasEeprom: false,
      isUltimax: false,
      canFlash: false,
      bankCount: cart.banks.length,
      totalRomBytes: cart.banks.length * 8192,
    };
    const blockSize = slotLayout.bankSize;
    const capacityBytes = slotLayout.totalRomBytes;

    const banks = cart.banks.map((bank) => ({
      bank: bank.bank,
      romlChipIndex: bank.romlChipIndex,
      romhChipIndex: bank.romhChipIndex,
    }));

    const lutChunkFiles: MediumFile[] = (cart.lutChunks ?? []).map((chunk, index) => {
      const spans: MediumSpan[] = (chunk.spans.length > 0
        ? chunk.spans
        : [{ bank: chunk.bank, offsetInBank: chunk.offsetInBank, length: chunk.length }]
      ).map((span) => ({
        kind: "slot",
        bank: span.bank,
        slot: chunk.slot,
        offsetInBank: span.offsetInBank,
        length: span.length,
      }));
      const refLabels = (chunk.refs.length > 0 ? chunk.refs : [{ lut: chunk.lut, index: chunk.index }])
        .map((ref) => `lut:${ref.lut}#${ref.index}`);
      return {
        id: `cart-chunk-${cart.artifactId}-${index}`,
        name: chunk.label ?? `${chunk.lut}#${chunk.index}`,
        color: chunk.color,
        origin: "lut-chunk",
        spans,
        loadAddress: chunk.destAddress,
        length: chunk.length,
        packer: chunk.packer,
        format: chunk.format,
        notes: chunk.notes ?? [],
        sourceRefs: refLabels,
        sourceId: `${chunk.bank}:${chunk.slot}:${chunk.offsetInBank}:${chunk.length}`,
        fileRelativePath: chunk.fileRelativePath,
      };
    });
    const payloadFiles: MediumFile[] = (cart.payloadChunks ?? []).map((chunk, index) => {
      const spans: MediumSpan[] = (chunk.spans.length > 0
        ? chunk.spans
        : [{ bank: chunk.bank, offsetInBank: chunk.offsetInBank, length: chunk.length }]
      ).map((span) => ({
        kind: "slot",
        bank: span.bank,
        slot: chunk.slot,
        offsetInBank: span.offsetInBank,
        length: span.length,
        mediumRef: chunk.mediumRef,
      }));
      return {
        id: `cart-payload-${cart.artifactId}-${chunk.entityId}-${index}`,
        name: chunk.name,
        color: chunk.color,
        origin: "registered-payload",
        spans,
        loadAddress: chunk.loadAddress,
        length: chunk.length,
        packer: chunk.packer,
        format: chunk.format,
        notes: chunk.notes ?? [],
        sourceRefs: [
          `payload:${chunk.entityId}`,
          chunk.unscoped ? "scope:unscoped" : undefined,
        ].filter((value): value is string => Boolean(value)),
        sourceId: chunk.entityId,
      };
    });
    const files: MediumFile[] = [...lutChunkFiles, ...payloadFiles];

    const empty: MediumEmptyRegion[] = (cart.emptyRegions ?? []).map((region, index) => ({
      id: `cart-empty-${cart.artifactId}-${index}`,
      reason: region.fill === "00" ? "flash-empty-00" : "flash-empty-ff",
      spans: [{
        kind: "slot",
        bank: region.bank,
        slot: region.slot,
        offsetInBank: region.offsetInBank,
        length: region.length,
      }],
    }));

    const segmentResident: MediumResidentRegion[] = (cart.segments ?? []).map((segment, index) => {
      const role = segment.kind === "startup" || segment.kind === "cbm80-vector"
        ? "startup"
        : segment.kind === "eapi"
          ? "eapi"
          : segment.kind === "code"
            ? "code"
            : segment.kind === "data"
              ? "data"
              : segment.kind === "padding"
                ? "padding"
                : "unknown";
      return {
        id: `cart-resident-${cart.artifactId}-${index}`,
        role,
        label: segment.label,
        spans: [{
          kind: "slot",
          bank: segment.bank,
          slot: segment.slot,
          offsetInBank: segment.offsetInBank,
          length: segment.length,
        }],
        destAddress: segment.destAddress,
      };
    });

    const boot: MediumBootEntry | undefined = cart.startup
      ? {
          pc: cart.startup.coldStartVector,
          span:
            cart.startup.startupBank !== undefined && cart.startup.startupSlot
              ? {
                  kind: "slot",
                  bank: cart.startup.startupBank,
                  slot: cart.startup.startupSlot,
                  offsetInBank: 0,
                  length: blockSize,
                }
              : undefined,
          evidence: cart.startup.hasCbm80Signature ? ["CBM80 signature at $8004"] : [],
          notes: cart.startup.notes ?? [],
        }
      : undefined;

    const resident: MediumResidentRegion[] = [
      ...segmentResident,
      ...entityResidentRegionsForArtifact(entities, cart.artifactId, "slot", `resident-cart-${cart.artifactId}`),
    ];

    return {
      id: `medium-cart-${cart.artifactId}`,
      mediumKind: "cartridge",
      mediumLabel: cart.cartridgeName ?? cart.title,
      artifactId: cart.artifactId,
      capacityBytes,
      blockSize,
      imageRelativePath: undefined,
      imageFileName: undefined,
      grid: {
        kind: "bank-grid",
        banks,
        slotLayout,
        chips: cart.chips,
      },
      files,
      resident,
      empty,
      boot,
      identity: cart.identity,
    };
  });
}

export function buildMediumLayoutView(
  context: ViewBuildContext,
  diskView: DiskLayoutView,
  cartridgeView: CartridgeLayoutView,
): MediumLayoutView {
  const mediums = [
    ...diskLayoutToMediums(diskView, context.entities),
    ...cartridgeLayoutToMediums(cartridgeView, context.entities),
  ];
  return {
    id: "view-medium-layout",
    kind: "medium-layout",
    title: `${context.project.name} Medium Layout`,
    projectId: context.project.id,
    generatedAt: nowIso(),
    mediums,
  };
}
