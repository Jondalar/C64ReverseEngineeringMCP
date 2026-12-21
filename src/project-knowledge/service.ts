import { DEFAULT_MAX_LABEL_LENGTH } from "./naming.js";
import { listingFor } from "./listing-for.js";
import { rebuildVerdictOf } from "../lib/rebuild-stamp.js";
import { openObligationsFor, formatPhaseRefusal } from "./split-obligations.js";
import type { PlatformTag } from "../platform-kb/schema.js";
import { DEFAULT_PROJECT_MODEL, isModelName } from "./machine-model.js";

/** A model name as the runtime spells its rows. Which rows exist is the runtime's answer,
 *  given when it starts; this only refuses what cannot be a row name at all. */
function checkedModelName(name: string): string {
  const n = name.trim();
  if (!isModelName(n)) {
    throw new Error(`"${name}" is not a model name — a row of the runtime's model table, e.g. c64-pal or c64-ntsc`);
  }
  return n;
}
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { basename, extname, relative, resolve } from "node:path";
import { idDirUnder } from "../lib/id-path.js";
import { withJsonStoreLock } from "../lib/json-store-lock.js";
import { importAnalysisKnowledge, stampImportedKnowledgeWithPayload, type ImportedAnalysisKnowledge } from "./analysis-import.js";
import { seedControlFlowForArtifact } from "../knowledge-graph/producers/artifact.js";
import { KnowledgeRecords } from "../knowledge-graph/records.js";
import { ensureCutover } from "../knowledge-graph/cutover.js";
import { GraphStore, graphPath, readProjectSlug } from "../knowledge-graph/store.js";
import { syncCartridges, type SyncCartridgesOptions } from "./cartridge-registry.js";
import { projectCartridges } from "../knowledge-graph/cartridge-context.js";
import { CART_REDERIVE_META, ensureCartridgeGrammar } from "../knowledge-graph/migrate/cartridge-grammar.js";
import { linkExtractedPayloadFiles } from "../lib/extract-auto-chain.js";
import type { RegisterCartridgeResult } from "../knowledge-graph/cartridges.js";
import { importAnnotationFile, type LegacyInput } from "../knowledge-graph/migrate/migrate.js";
import { normStem } from "../knowledge-graph/migrate/classify.js";
import { describeManifestAttempts, importManifestKnowledge, readManifestKnowledge, type ManifestSkippedRow } from "./manifest-import.js";
import { isHeuristicQuestion } from "./question-triage.js";
import { buildAnnotatedListingView, buildCartridgeLayoutView, buildDiskLayoutView, buildFlowGraphView, buildLoadSequenceView, buildMediumLayoutView, buildMemoryMapView, buildProjectDashboardView } from "./view-builders.js";
import { ProjectKnowledgeStorage, defaultProjectSlug } from "./storage.js";
import { recommendedLifecyclePhase, applyDiscoveryCoverageGate, applyMediaFloor } from "../agent-orchestrator/lifecycle.js";
import { computeDiscoveryCoverage, discoveryCoverageComplete } from "./medium-coverage.js";
import {
  bestCandidate,
  classifyTopRankTie,
  isVersionedSourceArtifact,
  memberFromCandidate,
  migrateSubjectIdentity,
  orderCandidatesBestFirst,
  rankCandidate,
  subjectIdForArtifact,
  subjectStemForArtifact,
  topRankIsTied,
  SUBJECT_IDENTITY_GENERATION,
  type ArtifactLookup,
  type TieContext,
  type TieResolutionRule,
} from "./artifact-versions.js";
import { deriveSubstratePosture, WorkflowStateSchema } from "./types.js";
import { generatedFrontmatter } from "../docs/register.js";
import { isPayloadEntity } from "./payload-kinds.js";
import { insideProject } from "../lib/inside-project.js";
import type {
  AnnotatedListingView,
  AntiPattern,
  ArtifactKind,
  ArtifactRecord,
  ArtifactVersionGroup,
  ArtifactVersionGroupStore,
  ArtifactVersionMember,
  ArtifactScope,
  ConstraintRule,
  ContainerEntry,
  EntityRecord,
  LoadContext,
  LoaderEntryPoint,
  LutDescriptor,
  LoaderEvent,
  LoaderModel,
  Operation,
  PatchRecipe,
  ProjectProfile,
  SubstrateVerdict,
  SubstrateVerdictFile,
  SubstratePosture,
  ResourceRegion,
  RuntimeScenario,
  RuntimeEvent,
  RuntimeEventSummary,
  RuntimeDiff,
  BuildPipeline,
  BuildRun,
  BuildStep,
  BuildRunStepResult,
  EvidenceRef,
  FindingKind,
  FindingRecord,
  FlowRecord,
  OpenQuestionRecord,
  UserLabelOverride,
  ProjectCheckpoint,
  ProjectMetadata,
  PreferredAssembler,
  WorkflowPhase,
  WorkflowPlan,
  WorkflowPhaseState,
  WorkflowState,
  QuestionStatus,
  RelationKind,
  RelationRecord,
  TaskRecord,
  TaskStatus,
  TimelineEvent,
  ToolRunRecord,
  WorkspaceUiSnapshot,
} from "./types.js";

function nowIso(): string {
  return new Date().toISOString();
}

export function sha256OfFile(absPath: string): string | undefined {
  if (!existsSync(absPath)) return undefined;
  try {
    const data = readFileSync(absPath);
    return createHash("sha256").update(data).digest("hex");
  } catch {
    return undefined;
  }
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "item";
}

function createId(prefix: string, title: string): string {
  // Append both ms timestamp and a 4-char random suffix so two ids
  // generated in the same millisecond do not collide. Pre-existing
  // bug surfaced when recordRuntimeEventSummary auto-generated runIds
  // for two consecutive calls in the same tick.
  const stamp = Date.now().toString(36);
  const random = Math.floor(Math.random() * 0x10000).toString(36).padStart(4, "0");
  return `${prefix}-${slugify(title)}-${stamp}${random}`;
}

function uniqueStrings(values: string[] | undefined): string[] {
  return [...new Set((values ?? []).filter(Boolean))].sort();
}

// Spec 822.2 — the importers' drafts, completed to the record shapes the graph
// importer maps (§5). Questions carry source=heuristic-phase1 (Spec 036): the
// mapping folds them into claims.validation instead of minting question rows.
function importDraftsToRecords(imported: Pick<ImportedAnalysisKnowledge, "entities" | "findings" | "relations" | "openQuestions">, now: string): Partial<Omit<LegacyInput, "artifacts">> {
  return {
    entities: imported.entities.map((e) => ({
      relatedEntityIds: [], payloadAsmArtifactIds: [], mediumSpans: [], aliases: [], status: "active" as const, createdAt: now, updatedAt: now,
      ...(e as Partial<EntityRecord>),
    } as EntityRecord)),
    findings: imported.findings.map((f) => ({
      relationIds: [], flowIds: [], createdAt: now, updatedAt: now,
      ...(f as Partial<FindingRecord>),
    } as FindingRecord)),
    relations: imported.relations.map((r) => ({
      createdAt: now, updatedAt: now,
      ...(r as Partial<RelationRecord>),
    } as RelationRecord)),
    questions: imported.openQuestions.map((q) => ({
      source: "heuristic-phase1" as const, createdAt: now, updatedAt: now,
      ...(q as Partial<OpenQuestionRecord>),
    } as OpenQuestionRecord)),
  };
}

function dedupEvidence<T extends { kind?: string; artifactId?: string; address?: number; note?: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = `${item.kind ?? ""}|${item.artifactId ?? ""}|${item.address ?? ""}|${item.note ?? ""}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(item);
    }
  }
  return out;
}

// Spec 060 / Bug 30: tolerant merge of duplicate artifact registrations
// into a survivor record. Union list-fields, prefer survivor scalars but
// fall back to non-empty merged values, keep oldest createdAt + latest
// updatedAt, restore contentHash from disk when survivor is missing it.
function mergeArtifactInto<T extends ArtifactRecord>(
  survivor: T,
  merged: T[],
  hashFromDisk: string | undefined,
): T {
  const all = [survivor, ...merged];
  const evidenceKey = (e: { kind?: string; artifactId?: string; address?: number; note?: string }) =>
    `${e.kind ?? ""}|${e.artifactId ?? ""}|${e.address ?? ""}|${e.note ?? ""}`;
  const dedupedEvidence: typeof survivor.evidence = [];
  const seenEv = new Set<string>();
  for (const a of all) {
    for (const e of a.evidence ?? []) {
      const k = evidenceKey(e as { kind?: string; artifactId?: string; address?: number; note?: string });
      if (!seenEv.has(k)) {
        seenEv.add(k);
        dedupedEvidence.push(e);
      }
    }
  }
  const loadCtxKey = (c: { kind?: string; address?: number; bank?: number | null }) =>
    `${c.kind ?? ""}|${c.address ?? ""}|${c.bank ?? ""}`;
  const dedupedCtx: typeof survivor.loadContexts = [];
  const seenCtx = new Set<string>();
  for (const a of all) {
    for (const c of a.loadContexts ?? []) {
      const k = loadCtxKey(c as { kind?: string; address?: number; bank?: number | null });
      if (!seenCtx.has(k)) {
        seenCtx.add(k);
        dedupedCtx.push(c);
      }
    }
  }
  const versionKey = (v: { contentHash?: string }) => v.contentHash ?? "";
  const dedupedVersions: typeof survivor.versions = [];
  const seenVer = new Set<string>();
  for (const a of all) {
    for (const v of a.versions ?? []) {
      const k = versionKey(v as { contentHash?: string });
      if (!seenVer.has(k)) {
        seenVer.add(k);
        dedupedVersions.push(v);
      }
    }
  }
  const oldestCreatedAt = all.map((a) => a.createdAt).sort()[0]!;
  const latestUpdatedAt = all.map((a) => a.updatedAt).sort().slice(-1)[0]!;
  const pickFirst = <V>(values: (V | undefined)[]): V | undefined => values.find((v) => v !== undefined && v !== null && v !== "" as unknown as V);
  return {
    ...survivor,
    sourceArtifactIds: uniqueStrings(all.flatMap((a) => a.sourceArtifactIds ?? [])),
    entityIds: uniqueStrings(all.flatMap((a) => a.entityIds ?? [])),
    tags: uniqueStrings(all.flatMap((a) => a.tags ?? [])),
    evidence: dedupedEvidence,
    loadContexts: dedupedCtx,
    versions: dedupedVersions,
    contentHash: survivor.contentHash ?? pickFirst(merged.map((m) => m.contentHash)) ?? hashFromDisk,
    role: survivor.role ?? pickFirst(merged.map((m) => m.role)),
    description: survivor.description ?? pickFirst(merged.map((m) => m.description)),
    mimeType: survivor.mimeType ?? pickFirst(merged.map((m) => m.mimeType)),
    format: survivor.format ?? pickFirst(merged.map((m) => m.format)),
    producedByTool: survivor.producedByTool ?? pickFirst(merged.map((m) => m.producedByTool)),
    platform: survivor.platform ?? pickFirst(merged.map((m) => m.platform)),
    symbolTables: survivor.symbolTables ?? pickFirst(merged.map((m) => m.symbolTables)),
    relevance: survivor.relevance ?? pickFirst(merged.map((m) => m.relevance)),
    phase: survivor.phase ?? pickFirst(merged.map((m) => m.phase)),
    internal: survivor.internal ?? pickFirst(merged.map((m) => m.internal)),
    createdAt: oldestCreatedAt,
    updatedAt: latestUpdatedAt,
  };
}

function defaultWorkflowPhases(): WorkflowPhase[] {
  return [
    {
      id: "workspace-init",
      title: "Workspace Init",
      domain: "knowledge",
      description: "Create the project workspace, workflow contract, and baseline knowledge files so later steps write into a durable structure.",
      goals: [
        "Ensure the project folder structure exists.",
        "Create project metadata and the phase/workflow contract.",
        "Persist project-wide tooling preferences such as the preferred assembler dialect.",
        "Make the next valid phases explicit for a fresh LLM session.",
      ],
      prerequisitePhaseIds: [],
      requiredArtifactRoles: [],
      recommendedToolGroups: ["knowledge", "artifacts"],
      outputExpectations: [],
      guidance: [
        "Run project_init before any project-centric reverse-engineering step.",
        "Treat the phase-plan and workflow-state files as the contract for follow-on work.",
      ],
    },
    {
      id: "input-registration",
      title: "Input Registration",
      domain: "media",
      description: "Register source media and raw targets so all later steps refer to tracked artifacts instead of ad-hoc paths.",
      goals: [
        "Persist source inputs as artifacts.",
        "Record whether the project starts from PRG, disk, cartridge, or raw data.",
      ],
      prerequisitePhaseIds: ["workspace-init"],
      requiredArtifactRoles: [],
      recommendedToolGroups: ["artifacts", "media"],
      outputExpectations: [
        { id: "input-analysis-target", title: "Analysis target", description: "A PRG or raw binary prepared for deterministic analysis.", role: "analysis-target", optional: true },
        { id: "input-disk-image", title: "Disk image", description: "Tracked disk image artifact.", role: "disk-image", optional: true },
        { id: "input-cartridge-image", title: "Cartridge image", description: "Tracked cartridge image artifact.", role: "cartridge-image", optional: true },
      ],
      guidance: [
        "Every follow-on step should consume tracked artifacts, not only filesystem paths.",
      ],
    },
    {
      id: "deterministic-extraction",
      title: "Deterministic Extraction",
      domain: "analysis",
      description: "Run deterministic analyzers and extractors that generate reproducible manifests, disassemblies, and reports.",
      goals: [
        "Produce machine-generated manifests and analysis JSON.",
        "Generate baseline source, RAM, and pointer reports.",
        "Every listing is written in ONE dialect: the file's own choice, else the project's (chosen by the human at onboarding).",
      ],
      prerequisitePhaseIds: ["input-registration"],
      requiredArtifactRoles: [],
      recommendedToolGroups: ["media", "analysis", "assembly"],
      outputExpectations: [
        { id: "out-analysis-json", title: "Analysis JSON", role: "analysis-json", optional: true },
        { id: "out-disk-manifest", title: "Disk manifest", role: "disk-manifest", optional: true },
        { id: "out-crt-manifest", title: "CRT manifest", role: "crt-manifest", optional: true },
        { id: "out-kickassembler-source", title: "KickAssembler source", role: "kickassembler-source", optional: true },
        { id: "out-64tass-source", title: "64tass source", role: "64tass-source", optional: true },
        { id: "out-ram-report", title: "RAM report", role: "ram-report", optional: true },
        { id: "out-pointer-report", title: "Pointer report", role: "pointer-report", optional: true },
      ],
      guidance: [
        "This phase should not require semantic interpretation.",
        "Manifests and analysis JSON become the stable contract for later enrichment.",
        "A listing is found with the project's one lookup, never by building a file name; a project that has not chosen a dialect renders nothing.",
      ],
    },
    {
      id: "structural-enrichment",
      title: "Structural Enrichment",
      domain: "knowledge",
      description: "Lift deterministic outputs into entities, relations, medium placement, and reusable structural flows.",
      goals: [
        "Persist entities and relations with addresses and medium spans.",
        "Model resident regions, file/chunk placement, and structural flows.",
        "Establish initial relationships between files, payloads, banks, and resident regions.",
      ],
      prerequisitePhaseIds: ["deterministic-extraction"],
      requiredArtifactRoles: ["analysis-json"],
      recommendedToolGroups: ["knowledge", "media"],
      outputExpectations: [],
      guidance: [
        "Prefer explicit medium placement metadata over UI-side inference.",
        "Use mediumSpans and mediumRole to pin knowledge back to disk/cartridge structure.",
        "Persist payload/file/bank relationships in metadata so later phases can explain how pieces fit together.",
      ],
    },
    {
      id: "semantic-enrichment",
      title: "Semantic Enrichment",
      domain: "knowledge",
      description: "Capture findings, hypotheses, confirmations, tasks, and open questions that explain meaning rather than only structure.",
      goals: [
        "Store semantic findings in structured form.",
        "Track open questions and follow-up work as first-class records.",
        "Explain what routines, handlers, tables, and payloads do and why they exist.",
      ],
      prerequisitePhaseIds: ["structural-enrichment"],
      requiredArtifactRoles: [],
      recommendedToolGroups: ["knowledge", "prompts"],
      outputExpectations: [
        { id: "semantic-annotations", title: "Semantic annotations", role: "semantic-annotations", optional: true },
      ],
      guidance: [
        "Do not hide hypotheses in markdown only; persist them as findings and open questions.",
        "This is the main explanation step: turn structure into intent, responsibility, and scenario-level understanding.",
      ],
    },
    {
      id: "semantic-feedback-refinement",
      title: "Semantic Feedback Refinement",
      domain: "knowledge",
      description: "Use the first semantic pass to improve heuristic structure, reslice ambiguous regions, and strengthen payload relationships across files, banks, and runtime stages.",
      goals: [
        "Upgrade generic detections such as lo/hi tables into meaningful semantic tables.",
        "Split, merge, or reinterpret segments when semantic evidence shows the first cut was too coarse.",
        "Trigger targeted static re-analysis/disassembly for specific ranges when clarification is needed.",
        "Persist stronger relationships between files, payloads, loader stages, banks, and resident code/data.",
      ],
      prerequisitePhaseIds: ["semantic-enrichment"],
      requiredArtifactRoles: [],
      recommendedToolGroups: ["analysis", "knowledge", "media"],
      outputExpectations: [
        { id: "refined-analysis-json", title: "Refined analysis JSON", role: "refined-analysis-json", optional: true },
        { id: "payload-link-map", title: "Payload relationship map", role: "payload-link-map", optional: true },
      ],
      guidance: [
        "Do not treat the first heuristic segmentation as final.",
        "Use semantic evidence to rename tables, refine segments, and request targeted static passes where useful.",
        "Persist payload/file relationships via metadata and relations so the UI does not need project-specific heuristics.",
      ],
    },
    {
      id: "runtime-capture",
      title: "Runtime Capture",
      domain: "runtime",
      description: "Collect raw runtime sessions, monitor traces, hotspots, and snapshots from VICE or headless runs.",
      goals: [
        "Persist runtime trace artifacts.",
        "Capture reproducible execution sessions for later aggregation.",
      ],
      prerequisitePhaseIds: ["semantic-feedback-refinement"],
      requiredArtifactRoles: [],
      recommendedToolGroups: ["vice", "headless"],
      outputExpectations: [
        { id: "runtime-summary", title: "Runtime trace summary", role: "runtime-trace-summary", optional: true },
        { id: "runtime-analysis", title: "Runtime trace analysis", role: "runtime-trace-analysis", optional: true },
        { id: "runtime-index", title: "Runtime trace index", role: "runtime-trace-index", optional: true },
      ],
      guidance: [
        "Treat raw runtime traces as source artifacts, not as direct UI inputs.",
      ],
    },
    {
      id: "runtime-aggregation",
      title: "Runtime Aggregation",
      domain: "runtime",
      description: "Summarize raw runtime sessions into compact artifacts such as phases, scenarios, memory activity, and other reusable runtime facts.",
      goals: [
        "Aggregate multi-gigabyte traces into compact structured summaries.",
        "Produce artifacts that the UI and later LLM sessions can consume cheaply.",
      ],
      prerequisitePhaseIds: ["runtime-capture"],
      requiredArtifactRoles: ["runtime-trace-summary"],
      recommendedToolGroups: ["vice", "knowledge"],
      outputExpectations: [
        { id: "runtime-summary-compact", title: "Runtime summary", role: "runtime-summary", optional: true },
        { id: "runtime-phases", title: "Runtime phases", role: "runtime-phases", optional: true },
        { id: "runtime-scenarios", title: "Runtime scenarios", role: "runtime-scenarios", optional: true },
        { id: "memory-activity", title: "Memory activity", role: "memory-activity", optional: true },
      ],
      guidance: [
        "Do not parse huge runtime traces on every UI snapshot build.",
        "Runtime views should depend on aggregated artifacts, not only on raw trace JSONL.",
      ],
    },
    {
      id: "view-build",
      title: "View Build",
      domain: "views",
      description: "Render stable JSON view-models from persisted knowledge and aggregated runtime artifacts.",
      goals: [
        "Generate reusable JSON views for the UI.",
        "Keep the frontend as a renderer over stable backend facts.",
      ],
      prerequisitePhaseIds: ["structural-enrichment"],
      requiredArtifactRoles: [],
      recommendedToolGroups: ["knowledge"],
      outputExpectations: [
        { id: "view-memory-map", title: "Memory map view", kind: "view-model", optional: true },
        { id: "view-disk-layout", title: "Disk layout view", kind: "view-model", optional: true },
        { id: "view-cartridge-layout", title: "Cartridge layout view", kind: "view-model", optional: true },
        { id: "view-flow-graph", title: "Flow graph view", kind: "view-model", optional: true },
      ],
      guidance: [
        "The UI should consume these views and infer as little as possible itself.",
      ],
    },
  ];
}

function defaultWorkflowPlan(input?: InitializeWorkflowContractInput): WorkflowPlan {
  return {
    schemaVersion: 1,
    updatedAt: nowIso(),
    version: "v1",
    title: "C64 Reverse-Engineering Project Workflow",
    summary: "Phase-based contract for deterministic extraction, knowledge enrichment, runtime aggregation, and view building.",
    canonicalDocPaths: uniqueStrings(input?.canonicalDocPaths),
    canonicalPromptIds: uniqueStrings(input?.canonicalPromptIds),
    phases: defaultWorkflowPhases(),
  };
}

function upsertRecord<T extends { id: string; updatedAt: string }>(items: T[], nextItem: T): T[] {
  const remaining = items.filter((item) => item.id !== nextItem.id);
  return [...remaining, nextItem].sort((left, right) => left.id.localeCompare(right.id));
}

export interface InitProjectInput {
  name: string;
  description?: string;
  tags?: string[];
  preferredAssembler?: PreferredAssembler;
  /** Spec 863 — which C64 the project's runtime starts as (a row of the runtime's model
   *  table). Given: set, on a new or an existing project. Omitted: a new project gets
   *  `c64-pal`, an existing one keeps what it had. */
  machineModel?: string;
  /** Spec 898 D5 — the project's default machine. Given: set, on a new or an existing project.
   *  Omitted: an existing project keeps what it had; a new one has none (= c64). */
  platform?: PlatformTag;
}

// BUG-015 — result of sweeping loose root media into typed input/ folders.
export interface SortedMediaEntry {
  from: string;        // original project-root-relative name
  to: string;          // canonical input/<type>/ path (root-relative)
  kind: ArtifactKind;
  artifactId: string;
}
export interface SortLooseInputMediaResult {
  sorted: SortedMediaEntry[];
  skipped: Array<{ file: string; reason: string }>;
}

export interface InitializeWorkflowContractInput {
  canonicalDocPaths?: string[];
  canonicalPromptIds?: string[];
  overwrite?: boolean;
}

export interface SaveArtifactInput {
  id?: string;
  kind: ArtifactKind;
  scope: ArtifactScope;
  title: string;
  path: string;
  description?: string;
  mimeType?: string;
  format?: string;
  role?: string;
  producedByTool?: string;
  sourceArtifactIds?: string[];
  entityIds?: string[];
  evidence?: EvidenceRef[];
  status?: ArtifactRecord["status"];
  confidence?: number;
  tags?: string[];
  // Spec 025 lineage fields. derivedFrom names the direct parent
  // artifact id; lineageRoot and versionRank are auto-computed when
  // not supplied. versionLabel defaults to "V<rank>" but the caller
  // can supply any free-form string and rename it later via
  // rename_artifact_version.
  derivedFrom?: string;
  versionLabel?: string;
  // Disable snapshotting on same-path overwrite. Default true. Set
  // false for ephemeral one-shot saves or when the caller is
  // certain the file content has not changed.
  enableSnapshot?: boolean;
  // Spec 020: per-artifact platform marker. Default c64 when absent.
  platform?: ArtifactRecord["platform"];
  // "none" sets, "default" clears, absent keeps what the row holds.
  symbolTables?: "none" | "default";
  // Spec 914 D2: the dialect this file's listing is written in. Absent keeps what the row holds.
  assembler?: ArtifactRecord["assembler"];
  // Spec 914 D4: the rebuild proof of a listing. Absent keeps what the row holds; null clears it.
  rebuild?: ArtifactRecord["rebuild"] | null;
  // Bug 26 / Spec 058: explicit override for the auto-classified
  // internal flag. Auto-classification kicks in when this is undefined.
  internal?: boolean;
}

// Bug 26 / Spec 058: heuristic that decides whether an artifact is
// infrastructure (manifest / analysis JSON / annotations / rebuild-check
// / run-event-log / knowledge or session state) versus a user-facing
// artifact (source PRG, ASM listing, hand-written doc, render PNG).
// Order matters: explicit role first, then path patterns, then kind.
export function classifyArtifactInternal(args: {
  path: string;
  role?: string;
  kind?: string;
}): boolean {
  const internalRoles = new Set([
    "annotations",
    "annotations-draft",
    "rebuild-check",
    "manifest",
    "analysis-json",
    "run-event-log",
  ]);
  if (args.role && internalRoles.has(args.role)) return true;
  const lower = args.path.toLowerCase();
  if (lower.endsWith("manifest.json")) return true;
  if (lower.endsWith("_analysis.json")) return true;
  if (lower.endsWith("_annotations.json")) return true;
  if (lower.endsWith("_annotations.draft.json")) return true;
  if (/\/analysis\/runs\/[^/]+\.json$/.test(lower)) return true;
  if (/\/knowledge\/[^/]+\.json$/.test(lower)) return true;
  if (/\/session\/[^/]+\.json$/.test(lower)) return true;
  if (lower.endsWith("_ram_state_facts.md")) return true;
  if (lower.endsWith("_pointer_table_facts.md")) return true;
  if (lower.endsWith("_disasm_rebuild_check.prg")) return true;
  if (args.kind === "analysis-run") return true;
  return false;
}

export interface SnapshotResult {
  artifactId: string;
  contentHash: string;
  snapshotPath: string;
  bytes: number;
}

/**
 * How many genuine version ties a single reconciliation will ask about one by one
 * before it stops and asks about the class instead. Five is the number of decisions a
 * person will actually make in a sitting; 220 is a wall, and a project that had four
 * real open questions ended one sync with 224.
 */
export const VERSION_TIE_QUESTION_CAP = 5;

/** The one title the class question carries, so the next run finds and reuses it. */
export const VERSION_TIE_CLASS_TITLE = "Several subjects have two equally-ranked hand-authored sources — which is current?";

export interface ArtifactVersionReconciliation {
  created: number;
  updated: number;
  /** Ties that survived the rules and still owe a human answer. */
  needsDecision: number;
  /** Ties the rules settled without asking (same bytes / machine output). */
  autoResolved: number;
  /** A few of them, spelled out: which subject, which rule, which file won. */
  autoResolvedSample: string[];
  /** Open questions this pass filed: one per subject, or exactly one for the class. */
  questionsFiled: number;
}

export interface SaveEntityInput {
  id?: string;
  kind: EntityRecord["kind"];
  name: string;
  summary?: string;
  status?: "proposed" | "active" | "confirmed" | "rejected" | "archived";
  confidence?: number;
  evidence?: EvidenceRef[];
  artifactIds?: string[];
  relatedEntityIds?: string[];
  addressRange?: { start: number; end: number; bank?: number; label?: string };
  mediumSpans?: EntityRecord["mediumSpans"];
  mediumRole?: EntityRecord["mediumRole"];
  payloadId?: string;
  payloadLoadAddress?: number;
  /** Spec 867 D1 — the window this payload occupies while it is loaded. */
  payloadWindow?: EntityRecord["payloadWindow"];
  payloadFormat?: EntityRecord["payloadFormat"];
  payloadPacker?: string;
  payloadSourceArtifactId?: string;
  payloadDepackedArtifactId?: string;
  payloadAsmArtifactIds?: string[];
  /** Ids to take OFF the payload's asm links, applied after the union with the existing ones. */
  payloadAsmArtifactIdsRemove?: string[];
  payloadContentHash?: string;
  payloadLoaderModelId?: string;
  /** Spec 750 Decision 7 — which row of which table claims this payload. */
  payloadClaimedByLutId?: string;
  payloadClaimedByRow?: number;
  tags?: string[];
  // Spec 060 / Bug 31: alternate names for the same payload entity.
  // Folded by saveEntity payload-dedup when an existing entity matches
  // by hash or (source, load).
  aliases?: string[];
  // Bug 26 / Spec 058: explicit override for the auto-derived internal
  // flag. Auto-derivation: entity is internal iff its primary linked
  // artifact (payloadSourceArtifactId or first artifactId) is internal.
  internal?: boolean;
}

export interface SaveFindingInput {
  id?: string;
  kind: FindingKind;
  title: string;
  summary?: string;
  status?: FindingRecord["status"];
  confidence?: number;
  evidence?: EvidenceRef[];
  entityIds?: string[];
  artifactIds?: string[];
  relationIds?: string[];
  flowIds?: string[];
  payloadId?: string;
  tags?: string[];
  // Spec 053 Bug 20. `null` removes the stored range on an update; omitted leaves it.
  addressRange?: { start: number; end: number; bank?: number; label?: string } | null;
  archivedBy?: string;
}

export interface LinkEntitiesInput {
  id?: string;
  kind: RelationKind;
  title: string;
  sourceEntityId: string;
  targetEntityId: string;
  summary?: string;
  status?: RelationRecord["status"];
  confidence?: number;
  evidence?: EvidenceRef[];
  artifactIds?: string[];
}

export interface SaveFlowInput {
  id?: string;
  kind: string;
  title: string;
  summary?: string;
  status?: FlowRecord["status"];
  confidence?: number;
  evidence?: EvidenceRef[];
  entityIds?: string[];
  artifactIds?: string[];
  nodes?: FlowRecord["nodes"];
  edges?: FlowRecord["edges"];
}

export interface SaveTaskInput {
  id?: string;
  kind: string;
  title: string;
  description?: string;
  status?: TaskRecord["status"];
  priority?: TaskRecord["priority"];
  confidence?: number;
  evidence?: EvidenceRef[];
  entityIds?: string[];
  artifactIds?: string[];
  questionIds?: string[];
  // Spec 038: NEXT-hint auto-suggested task metadata.
  producedByTool?: string;
  autoSuggested?: boolean;
  autoCloseHint?: TaskRecord["autoCloseHint"];
  // Spec 061 / UX3: distinguishes UI-/automation-triggered tasks
  // from human TODOs.
  agentKind?: "human" | "automation";
}

export interface SaveOpenQuestionInput {
  id?: string;
  kind: string;
  title: string;
  description?: string;
  status?: QuestionStatus;
  priority?: OpenQuestionRecord["priority"];
  confidence?: number;
  evidence?: EvidenceRef[];
  entityIds?: string[];
  artifactIds?: string[];
  findingIds?: string[];
  // Spec 036: provenance tagging.
  source?: OpenQuestionRecord["source"];
  autoResolvable?: boolean;
  autoResolveHint?: string;
  answeredByFindingId?: string;
  answerSummary?: string;
  // Bug 29: optional address range for archive_phase1_noise matching
  // without depending on a `$xxxx` token in the title.
  addressRange?: { start: number; end: number; bank?: number; label?: string };
}

export interface CreateCheckpointInput {
  id?: string;
  title: string;
  summary?: string;
  evidence?: EvidenceRef[];
  artifactIds?: string[];
  entityIds?: string[];
  findingIds?: string[];
  flowIds?: string[];
  taskIds?: string[];
  questionIds?: string[];
}

export interface AppendTimelineEventInput {
  id?: string;
  kind: TimelineEvent["kind"];
  title: string;
  summary?: string;
  artifactId?: string;
  entityId?: string;
  findingId?: string;
  relationId?: string;
  flowId?: string;
  taskId?: string;
  questionId?: string;
  checkpointId?: string;
  payload?: TimelineEvent["payload"];
}

export interface RegisterToolRunInput {
  id?: string;
  toolName: string;
  title: string;
  status?: ToolRunRecord["status"];
  startedAt?: string;
  completedAt?: string;
  inputArtifactIds?: string[];
  outputArtifactIds?: string[];
  parameters?: ToolRunRecord["parameters"];
  notes?: string[];
}

export interface ProjectStatusSummary {
  project: ProjectMetadata;
  counts: {
    artifacts: number;
    entities: number;
    findings: number;
    relations: number;
    flows: number;
    tasks: number;
    openQuestions: number;
    checkpoints: number;
  };
  workflowPlan: WorkflowPlan;
  workflowState: WorkflowState;
  paths: ReturnType<ProjectKnowledgeStorage["ensureProjectStructure"]>;
  recentTimeline: TimelineEvent[];
}

export interface AnalysisImportResult {
  artifact: ArtifactRecord;
  importedEntityCount: number;
  importedFindingCount: number;
  importedRelationCount: number;
  importedFlowCount: number;
  importedOpenQuestionCount: number;
}

export interface ManifestImportResult {
  artifact: ArtifactRecord;
  importedEntityCount: number;
  importedFindingCount: number;
  importedRelationCount: number;
  /** Spec 752 — ids of the imported payload entities (disk-file / cart-chunk /
   *  payload), so the L2 auto-chain can disasm+analyse each extracted PRG. */
  importedPayloadEntityIds: string[];
  /** Spec 832 D3 — which manifest schema actually read the file. */
  schema: string;
  /** Spec 832 D2 (b) — rows that could not be asserted. One bad row costs itself,
   *  never the rest of the import, and it is reported here rather than dropped. */
  skippedRows: ManifestSkippedRow[];
}

export interface BuildAllViewsResult {
  projectDashboard: { path: string; view: ReturnType<typeof buildProjectDashboardView> };
  memoryMap: { path: string; view: ReturnType<typeof buildMemoryMapView> };
  diskLayout: { path: string; view: ReturnType<typeof buildDiskLayoutView> };
  cartridgeLayout: { path: string; view: ReturnType<typeof buildCartridgeLayoutView> };
  mediumLayout: { path: string; view: ReturnType<typeof buildMediumLayoutView> };
  loadSequence: { path: string; view: ReturnType<typeof buildLoadSequenceView> };
  flowGraph: { path: string; view: ReturnType<typeof buildFlowGraphView> };
  annotatedListing: { path: string; view: AnnotatedListingView };
}

/** `saveArtifact` refused a path that is not under the project root. */
export class ArtifactOutsideProjectError extends Error {
  constructor(readonly absPath: string, readonly projectRoot: string) {
    super(`${absPath} lies outside the project (${projectRoot})`);
    this.name = "ArtifactOutsideProjectError";
  }
}

/** A phase move the project refuses by rule — an answer for the caller, not a crash. */
export class PhaseGateRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PhaseGateRefusal";
  }
}

const rederiving = new Set<string>();
const rederiveChecked = new Set<string>();

export class ProjectKnowledgeService {
  readonly storage: ProjectKnowledgeStorage;
  /** Spec 822.2 — the graph is the store for findings, entities, relations, open questions and user labels. */
  readonly records: KnowledgeRecords;

  constructor(projectRoot: string) {
    this.storage = new ProjectKnowledgeStorage(resolve(projectRoot));
    this.storage.ensureProjectStructure();
    this.records = new KnowledgeRecords(this.storage.paths.root);
    // Cut-over: a project that still carries the legacy JSON stores is
    // migrated on open (idempotent by the ledger, logged to the timeline) and the
    // files parked under knowledge/_legacy-json/. A fresh project never had them.
    // Spec 909 D6: a graph written before cartridges had identities moves to crt/<cart>/<bank> first, so the
    // cut-over below (and everything after it) only ever meets the one grammar.
    ensureCartridgeGrammar(this.storage.paths.root);
    ensureCutover(this.storage.paths.root);
    this.rederivePendingCartridges();
  }

  /**
   * Spec 909 D6, the last step: the migration renamed the cartridge nodes; the chips and banks of every cartridge are
   * now read again from that cartridge's OWN manifest, which puts a second image's chips where they belong and points
   * each at its own extracted file. Runs once (the pending list is cleared before it starts).
   */
  private rederivePendingCartridges(): void {
    const root = this.storage.paths.root;
    if (rederiving.has(root) || rederiveChecked.has(root) || !existsSync(graphPath(root))) return;
    rederiveChecked.add(root);
    let pending: string[] = [];
    const store = GraphStore.open(root);
    try {
      const raw = store.getMeta(CART_REDERIVE_META);
      if (!raw) return;
      try { pending = JSON.parse(raw) as string[]; } catch { pending = []; }
      store.setMeta(CART_REDERIVE_META, "[]");
    } finally { store.close(); }
    if (pending.length === 0) return;
    rederiving.add(root);
    try {
      const have = new Set(this.listArtifacts().map((a) => a.id));
      for (const id of pending) {
        if (!have.has(id)) continue;
        const art = this.getArtifactById(id);
        if (!art || !existsSync(art.path)) continue;
        try {
          this.importManifestArtifact(id);
          linkExtractedPayloadFiles(root, id);
        } catch { /* a manifest that no longer reads keeps the nodes the rename gave it */ }
      }
    } finally { rederiving.delete(root); }
  }

  getProjectRoot(): string {
    return this.storage.paths.root;
  }

  /**
   * Spec 909 D2 — mint or refresh the `cartridge` node of every extracted image (or of the manifests named).
   * The first extract of an image's lineage mints its token; every later one finds it again.
   */
  registerCartridges(options: SyncCartridgesOptions = {}): RegisterCartridgeResult[] {
    const root = this.storage.paths.root;
    const store = GraphStore.open(root);
    try {
      return syncCartridges(store, readProjectSlug(root), this.storage.loadArtifacts().items, options);
    } finally {
      store.close();
    }
  }

  initProject(input: InitProjectInput): ProjectMetadata {
    this.storage.ensureProjectStructure();
    const existing = this.storage.loadProject();
    const createdAt = existing?.createdAt ?? nowIso();
    const updatedAt = nowIso();
    const project: ProjectMetadata = {
      schemaVersion: 1,
      id: existing?.id ?? createId("project", input.name),
      name: input.name,
      slug: existing?.slug ?? defaultProjectSlug(input.name),
      description: input.description ?? existing?.description,
      rootPath: this.storage.paths.root,
      status: existing?.status ?? "active",
      preferredAssembler: input.preferredAssembler ?? existing?.preferredAssembler,
      tags: uniqueStrings(input.tags ?? existing?.tags),
      // A project created now gets the naming rule; one that already existed keeps what it
      // had — the rule is for new projects only (naming.ts).
      ...(existing ? (existing.naming ? { naming: existing.naming } : {}) : { naming: { maxLabelLength: DEFAULT_MAX_LABEL_LENGTH } }),
      // Spec 863 — the same rule for the machine: a model given is set; otherwise a project
      // created now starts as PAL and one that already existed keeps what it had.
      ...(input.machineModel
        ? { machine: { model: checkedModelName(input.machineModel) } }
        : existing
          ? (existing.machine ? { machine: existing.machine } : {})
          : { machine: { model: DEFAULT_PROJECT_MODEL } }),
      ...(input.platform ? { platform: input.platform } : existing?.platform ? { platform: existing.platform } : {}),
      createdAt,
      updatedAt,
    };
    this.storage.saveProject(project);
    this.appendTimelineEvent({
      kind: "project.initialized",
      title: "Project initialized",
      summary: `${project.name} initialized at ${project.rootPath}`,
      payload: {
        projectId: project.id,
        projectName: project.name,
        ...(project.preferredAssembler ? { preferredAssembler: project.preferredAssembler } : {}),
        ...(project.machine ? { machineModel: project.machine.model } : {}),
        ...(project.platform ? { platform: project.platform } : {}),
      },
    });
    this.initializeWorkflowContract();
    return project;
  }

  /**
   * Spec 914 D6 — record the project's assembler dialect. The human chooses it at onboarding; there is
   * no default, so a project that has not been asked has none. Returns undefined when there is no project yet.
   */
  setPreferredAssembler(dialect: NonNullable<ProjectMetadata["preferredAssembler"]>): ProjectMetadata | undefined {
    const existing = this.storage.loadProject();
    if (!existing) return undefined;
    if (existing.preferredAssembler === dialect) return existing;
    const project: ProjectMetadata = { ...existing, preferredAssembler: dialect, updatedAt: nowIso() };
    this.storage.saveProject(project);
    this.appendTimelineEvent({
      kind: "project.initialized",
      title: "Assembler dialect chosen",
      summary: `${project.name} works in ${dialect}`,
      payload: { projectId: project.id, projectName: project.name, preferredAssembler: dialect },
    });
    return project;
  }

  // BUG-015 — canonical input layout. After init (or on demand), sweep loose
  // media sitting in the project root or in a folder the user made into the typed input/ subfolders and
  // register each as an artifact pointing at the canonical path. The file is
  // MOVED (root stays clean) but its original root-relative name is preserved
  // as provenance in the artifact description. Idempotent: a second run finds
  // nothing loose. No repo-samples fallback — only the project's own root.
  sortLooseInputMedia(opts: { subfolders?: boolean } = {}): SortLooseInputMediaResult {
    this.storage.ensureProjectStructure();
    const root = this.storage.paths.root;
    const sorted: SortedMediaEntry[] = [];
    const skipped: Array<{ file: string; reason: string }> = [];
    // ext → { dir, kind, scope }. docs land in input/docs as report artifacts.
    const route = (ext: string): { dir: string; kind: ArtifactKind; scope: "input" } | null => {
      switch (ext) {
        case ".d64": return { dir: this.storage.paths.inputDisk, kind: "d64", scope: "input" };
        case ".g64": return { dir: this.storage.paths.inputDisk, kind: "g64", scope: "input" };
        case ".d81": return { dir: this.storage.paths.inputDisk, kind: "d81", scope: "input" };
        case ".d71": return { dir: this.storage.paths.inputDisk, kind: "d71", scope: "input" };
        case ".g71": return { dir: this.storage.paths.inputDisk, kind: "g71", scope: "input" };
        case ".crt": return { dir: this.storage.paths.inputCrt, kind: "crt", scope: "input" };
        case ".prg": return { dir: this.storage.paths.inputPrg, kind: "prg", scope: "input" };
        case ".pdf":
        case ".md":
        case ".txt": return { dir: this.storage.paths.inputDocs, kind: "report", scope: "input" };
        default: return null;
      }
    };
    // Loose files in the root, and media in any folder the user made (a `disk/` holding the
    // images is how a project usually arrives). Folders C64RE writes itself are not entered,
    // and from the user's folders only media are registered, in place — the folder is never touched.
    const MANAGED = new Set(["input", "analysis", "artifacts", "knowledge", "views", "session", "snapshots", "docs", "build", "tools", "src", "node_modules", "dist"]);
    const MEDIA = new Set([".d64", ".g64", ".d81", ".d71", ".g71", ".crt", ".prg"]);
    const candidates: string[] = [];
    const walk = (relDir: string, depth: number): void => {
      let names: string[];
      try { names = readdirSync(resolve(root, relDir)); } catch { return; }
      for (const n of names) {
        if (n.startsWith(".")) continue;                         // dotfiles / markers
        const rel = relDir ? `${relDir}/${n}` : n;
        let st;
        try { st = statSync(resolve(root, rel)); } catch { continue; }
        if (st.isDirectory()) {
          if (depth === 0 && MANAGED.has(n)) continue;
          if (opts.subfolders && depth < 4) walk(rel, depth + 1);
        } else if (st.isFile() && (depth === 0 || MEDIA.has(extname(n).toLowerCase()))) {
          candidates.push(rel);
        }
      }
    };
    walk("", 0);
    for (const name of candidates) {
      const abs = resolve(root, name);
      const ext = extname(name).toLowerCase();
      const dest = route(ext);
      if (!dest) continue;                                       // unknown type — leave in root
      // A file in the user's own folder is registered where it is: moving it breaks every path the
      // user holds into that folder, copying it makes one file two artifacts. A loose root file
      // moves into input/ (the root stays clean).
      if (name.includes("/")) {
        if (this.listArtifacts().some((x) => resolve(root, x.path) === abs)) continue;   // already registered there
        const placed = this.saveArtifact({
          kind: dest.kind, scope: dest.scope, title: basename(name), path: name.replace(/\\/g, "/"), producedByTool: "project_init",
          description: `Registered in place by project_init (a folder of the user's; left where it is).`,
          tags: ["input", "registered-in-place"],
        });
        sorted.push({ from: name, to: name, kind: dest.kind, artifactId: placed.id });
        continue;
      }
      const targetAbs = resolve(dest.dir, basename(name));
      if (existsSync(targetAbs)) {                               // never clobber an existing canonical file
        skipped.push({ file: name, reason: `target already exists at ${relative(root, targetAbs)}` });
        continue;
      }
      mkdirSync(dest.dir, { recursive: true });
      try {
        renameSync(abs, targetAbs);
      } catch (e) {
        skipped.push({ file: name, reason: e instanceof Error ? e.message : String(e) });
        continue;
      }
      const canonicalRel = relative(root, targetAbs).replace(/\\/g, "/");
      const artifact = this.saveArtifact({
        kind: dest.kind,
        scope: dest.scope,
        title: basename(name),
        path: canonicalRel,
        producedByTool: "project_init",
        description: `Sorted into input/ by project_init. Original source: ${name} (relative to the project root).`,
        tags: ["input", "auto-sorted"],
      });
      sorted.push({ from: name, to: canonicalRel, kind: dest.kind, artifactId: artifact.id });
    }
    if (sorted.length > 0) {
      this.appendTimelineEvent({
        kind: "project.media-sorted",
        title: "Input media sorted",
        summary: `Sorted ${sorted.length} file(s) into typed input/ folders`,
        payload: { count: sorted.length, files: sorted.map((s) => ({ from: s.from, to: s.to })) },
      });
    }
    return { sorted, skipped };
  }

  initializeWorkflowContract(input?: InitializeWorkflowContractInput): { plan: WorkflowPlan; state: WorkflowState } {
    const existingPlan = this.storage.loadWorkflowPlan();
    const shouldOverwrite = input?.overwrite === true || existingPlan.phases.length === 0;
    const plan = shouldOverwrite
      ? this.storage.saveWorkflowPlan(defaultWorkflowPlan(input))
      : this.storage.saveWorkflowPlan({
          ...existingPlan,
          updatedAt: nowIso(),
          canonicalDocPaths: uniqueStrings([
            ...existingPlan.canonicalDocPaths,
            ...(input?.canonicalDocPaths ?? []),
          ]),
          canonicalPromptIds: uniqueStrings([
            ...existingPlan.canonicalPromptIds,
            ...(input?.canonicalPromptIds ?? []),
          ]),
        });
    const state = this.syncWorkflowState(plan);
    return { plan, state };
  }

  getWorkflowContract(): { plan: WorkflowPlan; state: WorkflowState } {
    const plan = this.storage.loadWorkflowPlan();
    const state = this.syncWorkflowState(plan);
    return { plan, state };
  }

  getProjectStatus(): ProjectStatusSummary {
    const project = this.requireProject();
    const workflowPlan = this.storage.loadWorkflowPlan();
    const workflowState = this.syncWorkflowState(workflowPlan);
    const graphCounts = this.records.counts();
    return {
      project,
      counts: {
        artifacts: this.storage.loadArtifacts().items.length,
        // Spec 822.2 — the graph's counts for the migrated record types
        entities: graphCounts.entities,
        findings: graphCounts.findings,
        relations: graphCounts.relations,
        flows: this.storage.loadFlows().items.length,
        tasks: this.storage.loadTasks().items.length,
        openQuestions: graphCounts.openQuestions,
        checkpoints: this.storage.listCheckpoints().length,
      },
      workflowPlan,
      workflowState,
      paths: this.storage.paths,
      recentTimeline: this.storage.readTimeline(10).sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
    };
  }

  /**
   * The pipeline runs as its own process and registers into the same
   * `knowledge/artifacts.json`. Writing under a lock is not enough on its own:
   * a registration READS the store, decides what to dedup against and writes
   * the whole file back, so two writers that only serialise the write still
   * lose a row each time they overlap. The whole read-modify-write goes inside
   * one lock — the same lock the pipeline takes, by the same protocol.
   */
  saveArtifact(input: SaveArtifactInput): ArtifactRecord {
    // The one choke point: a row's identity is a path under the project root. A file
    // outside it (a session scratch dir, another drive) would be stored with its
    // ABSOLUTE path as `relativePath` and become a missing record the moment that
    // directory goes away. Callers that register tool outputs catch this and say so.
    const absInput = resolve(this.storage.paths.root, input.path);
    if (!insideProject(this.storage.paths.root, absInput)) {
      throw new ArtifactOutsideProjectError(absInput, this.storage.paths.root);
    }
    return withJsonStoreLock(
      this.storage.paths.knowledgeArtifacts,
      () => this.saveArtifactUnderLock(input),
    );
  }

  private saveArtifactUnderLock(input: SaveArtifactInput): ArtifactRecord {
    const store = this.storage.loadArtifacts();
    const timestamp = nowIso();
    const absPath = resolve(this.storage.paths.root, input.path);
    // Bug 30 / Spec 060: dedup by path even when caller passes a fresh
    // synthetic input.id. Three matchers in priority order:
    //   1. explicit id match (caller intentionally targets that record)
    //   2. same absolute path (Bug 10 family — different ids for same file)
    //   3. same content hash AND the matched row's own file is gone
    //      (the file MOVED between paths — the row follows it)
    // explicitLineageBump (input.derivedFrom set) bypasses path/hash dedup
    // so genuine derivative-mints don't collapse into their parent.
    //
    // Matcher 3 used to fire on the hash alone, and two files that merely hold the
    // SAME BYTES are not one file. A project with the same title screen on two disks
    // registered `CRAZY1/…` and then `CRAZY2/…`; the second save found the first by
    // hash and MOVED that row onto the second path, so CRAZY1's path left
    // artifacts.json and the next inventory sync reported it as unregistered, claimed
    // it back, and evicted CRAZY2 — for ever. That is the "leftovers rotate" report:
    // four runs, each naming a different handful of stragglers, and a
    // "files registered: N" that never reached zero because N was only ever the rows
    // that had been stolen since the last run. Nothing capped registration; this did.
    // It is also the hazard BUG-054 №6 worked around by refusing to register a
    // byte-identical rebuild-check at all.
    const explicitLineageBump = !!input.derivedFrom;
    const newHashEarly = sha256OfFile(absPath);
    let existing: ArtifactRecord | undefined;
    if (input.id) {
      existing = store.items.find((item) => item.id === input.id);
    }
    if (!existing && !explicitLineageBump) {
      existing = store.items.find((item) => item.path === absPath);
    }
    if (!existing && !explicitLineageBump && newHashEarly) {
      existing = store.items.find((item) =>
        item.contentHash === newHashEarly && !existsSync(item.path));
    }
    // existing wins over input.id when found via path/hash — that's the
    // whole point of the fix.
    const artifactId = existing?.id ?? input.id ?? createId("artifact", input.title);
    // Lineage: walk parent chain to compute lineageRoot and versionRank.
    const derivedFrom = input.derivedFrom ?? existing?.derivedFrom;
    let lineageRoot = artifactId;
    let versionRank = 0;
    if (derivedFrom) {
      const parent = store.items.find((item) => item.id === derivedFrom);
      if (parent) {
        lineageRoot = parent.lineageRoot ?? parent.id;
        versionRank = (parent.versionRank ?? 0) + 1;
      }
    } else if (existing) {
      lineageRoot = existing.lineageRoot ?? existing.id;
      versionRank = existing.versionRank ?? 0;
    }
    const versionLabel = input.versionLabel ?? existing?.versionLabel ?? `V${versionRank}`;
    // Same-path content hashing + snapshot bookkeeping. Hash the file as
    // it sits on disk now. If the hash differs from the prior contentHash
    // and the prior bytes were preserved via snapshotArtifactBeforeOverwrite,
    // we will already have an entry in versions[] for the prior hash. If
    // the prior bytes were lost (caller did not snapshot before overwriting),
    // we record the transition in versions[] without a snapshotPath so the
    // history is still visible, even if the bytes are gone.
    const newHash = newHashEarly;
    let versions: ArtifactRecord["versions"] = existing?.versions ?? [];
    const enableSnapshot = input.enableSnapshot ?? true;
    if (existing && existing.contentHash && newHash && existing.contentHash !== newHash) {
      const priorHash = existing.contentHash;
      const alreadyRecorded = versions.some((v) => v.contentHash === priorHash);
      if (!alreadyRecorded) {
        versions = [
          ...versions,
          {
            contentHash: priorHash,
            capturedAt: timestamp,
            snapshotPath: undefined,
            note: enableSnapshot
              ? "prior bytes not snapshotted (caller did not invoke snapshotArtifactBeforeOverwrite)"
              : "snapshot disabled by caller",
          },
        ];
      }
    }
    // Bug 26 / Spec 058: auto-classify internal flag based on
    // path / role / kind. Explicit input.internal wins; explicit
    // existing.internal preserved on update when input doesn't override.
    const internal = input.internal !== undefined
      ? input.internal
      : (existing?.internal !== undefined
        ? existing.internal
        : classifyArtifactInternal({ path: absPath, role: input.role, kind: input.kind }));
    const artifact = this.storage.buildArtifactRecord({
      id: artifactId,
      kind: input.kind,
      scope: input.scope,
      title: input.title,
      path: absPath,
      description: input.description,
      mimeType: input.mimeType,
      format: input.format,
      role: input.role,
      producedByTool: input.producedByTool,
      sourceArtifactIds: uniqueStrings(input.sourceArtifactIds ?? existing?.sourceArtifactIds),
      entityIds: uniqueStrings(input.entityIds ?? existing?.entityIds),
      evidence: input.evidence ?? existing?.evidence ?? [],
      status: input.status ?? existing?.status ?? "active",
      confidence: input.confidence ?? existing?.confidence ?? 1,
      tags: uniqueStrings(input.tags ?? existing?.tags),
      contentHash: newHash ?? existing?.contentHash,
      derivedFrom,
      lineageRoot,
      versionLabel,
      versionRank,
      versions,
      platform: input.platform ?? existing?.platform,
      symbolTables: input.symbolTables === "default" ? undefined : (input.symbolTables ?? existing?.symbolTables),
      assembler: input.assembler ?? existing?.assembler,
      rebuild: input.rebuild === null ? undefined : (input.rebuild ?? existing?.rebuild),
      internal: internal ? true : undefined,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    });
    this.storage.saveArtifacts({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, artifact),
    });
    this.appendTimelineEvent({
      kind: "artifact.registered",
      title: `Artifact saved: ${artifact.title}`,
      artifactId: artifact.id,
      summary: artifact.relativePath,
      payload: {
        artifactKind: artifact.kind,
        scope: artifact.scope,
      },
    });
    return artifact;
  }

  // Spec 060 / Bug 30: canonical "I want this file as artifact, give me
  // existing or create new" entry point. Equivalent to saveArtifact but
  // the name communicates intent for re-discovery callers (analyze_prg,
  // disasm_prg, register_existing_files, extract_disk, extract_crt).
  upsertArtifact(input: SaveArtifactInput): ArtifactRecord {
    return this.saveArtifact(input);
  }

  // Spec 060 / Bug 30: one-shot migration to collapse legacy duplicate
  // artifact registrations (same absolute path, different ids) that
  // pre-date the path-first dedup fix in saveArtifact. Survivor = oldest
  // createdAt; merges union sourceArtifactIds / entityIds / tags / evidence
  // / loadContexts / versions; keeps oldest createdAt + latest updatedAt.
  // References across entities / findings / relations / flows / tasks /
  // open-questions are remapped from deprecated ids to survivor ids.
  dedupeArtifactRegistry(opts?: { dryRun?: boolean }): {
    duplicateGroupCount: number;
    mergedRowCount: number;
    survivorCount: number;
    referenceRemapCounts: Record<string, number>;
    sample: Array<{ path: string; survivorId: string; mergedIds: string[] }>;
  } {
    const dryRun = opts?.dryRun ?? false;
    const store = this.storage.loadArtifacts();
    const byPath = new Map<string, ArtifactRecord[]>();
    for (const item of store.items) {
      const list = byPath.get(item.path) ?? [];
      list.push(item);
      byPath.set(item.path, list);
    }
    const idRemap = new Map<string, string>();
    const survivors: ArtifactRecord[] = [];
    const sample: Array<{ path: string; survivorId: string; mergedIds: string[] }> = [];
    let duplicateGroupCount = 0;
    let mergedRowCount = 0;
    for (const [path, group] of byPath) {
      if (group.length === 1) {
        survivors.push(group[0]!);
        continue;
      }
      duplicateGroupCount += 1;
      const sorted = [...group].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const survivor = sorted[0]!;
      const merged = sorted.slice(1);
      mergedRowCount += merged.length;
      const survivorMerged = mergeArtifactInto(survivor, merged, sha256OfFile(path));
      survivors.push(survivorMerged);
      for (const m of merged) {
        idRemap.set(m.id, survivor.id);
      }
      if (sample.length < 10) {
        sample.push({ path, survivorId: survivor.id, mergedIds: merged.map((m) => m.id) });
      }
    }
    const referenceRemapCounts = this.remapArtifactReferences(idRemap, { dryRun });
    if (!dryRun && duplicateGroupCount > 0) {
      this.storage.saveArtifacts({
        ...store,
        updatedAt: nowIso(),
        items: survivors.sort((a, b) => a.id.localeCompare(b.id)),
      });
      this.appendTimelineEvent({
        kind: "note",
        title: `Artifact registry deduped`,
        summary: `merged ${mergedRowCount} duplicates into ${duplicateGroupCount} survivors`,
        payload: { mergedRowCount, duplicateGroupCount, referenceRemapCounts },
      });
    }
    return {
      duplicateGroupCount,
      mergedRowCount,
      survivorCount: survivors.length,
      referenceRemapCounts,
      sample,
    };
  }

  // Walks each non-artifact store and rewrites references from deprecated
  // artifact ids to survivor ids. Used by dedupeArtifactRegistry.
  private remapArtifactReferences(
    idRemap: Map<string, string>,
    opts: { dryRun: boolean },
  ): Record<string, number> {
    const counts: Record<string, number> = {
      entities: 0,
      findings: 0,
      relations: 0,
      flows: 0,
      tasks: 0,
      openQuestions: 0,
      checkpoints: 0,
    };
    if (idRemap.size === 0) return counts;
    const remap = (id?: string): string | undefined => (id && idRemap.has(id) ? idRemap.get(id)! : id);
    const remapList = (ids?: string[]): string[] => uniqueStrings((ids ?? []).map((id) => idRemap.get(id) ?? id));
    const ts = nowIso();

    const remapEvidence = (ev?: { artifactId?: string; [k: string]: unknown }[]) =>
      (ev ?? []).map((e) => (e.artifactId ? { ...e, artifactId: remap(e.artifactId) } : e));

    // entities / findings / relations / open-questions live in the graph
    // (Spec 822.2): the evidence rows and the attrs / evidence JSON that name
    // an artifact are rewritten there in one transaction.
    if (opts.dryRun) {
      const mentions = (o: unknown) => { const s = JSON.stringify(o); return [...idRemap.keys()].some((k) => s.includes(`"${k}"`)); };
      counts.entities = this.records.listEntities().filter(mentions).length;
      counts.findings = this.records.listFindings().filter(mentions).length;
      counts.relations = this.records.listRelations().filter(mentions).length;
      counts.openQuestions = this.records.listOpenQuestions().filter(mentions).length;
    } else {
      const g = this.records.remapArtifactIds(idRemap);
      counts.entities = g.entities;
      counts.findings = g.findings;
      counts.relations = g.relations;
      counts.openQuestions = g.openQuestions;
    }

    // flows: artifactIds[], nodes[].artifactId, evidence[].artifactId
    {
      const s = this.storage.loadFlows();
      let touched = 0;
      const next = s.items.map((item) => {
        const aids = remapList(item.artifactIds);
        const nodes = (item.nodes ?? []).map((n) => (n.artifactId ? { ...n, artifactId: remap(n.artifactId) } : n));
        const ev = remapEvidence(item.evidence as { artifactId?: string }[] | undefined);
        if (JSON.stringify(aids) !== JSON.stringify(item.artifactIds ?? []) ||
            JSON.stringify(nodes) !== JSON.stringify(item.nodes ?? []) ||
            JSON.stringify(ev) !== JSON.stringify(item.evidence ?? [])) {
          touched += 1;
          return { ...item, artifactIds: aids, nodes, evidence: ev as typeof item.evidence, updatedAt: ts };
        }
        return item;
      });
      counts.flows = touched;
      if (!opts.dryRun && touched > 0) {
        this.storage.saveFlows({ ...s, updatedAt: ts, items: next });
      }
    }

    // tasks: artifactIds[], evidence[].artifactId, autoCloseHint(.artifactId)
    {
      const s = this.storage.loadTasks();
      let touched = 0;
      const next = s.items.map((item) => {
        const aids = remapList(item.artifactIds);
        const ev = remapEvidence(item.evidence as { artifactId?: string }[] | undefined);
        let hint = item.autoCloseHint;
        if (hint && hint.kind === "phase-reached") {
          const r = remap(hint.artifactId);
          if (r !== hint.artifactId) hint = { ...hint, artifactId: r! };
        }
        if (JSON.stringify(aids) !== JSON.stringify(item.artifactIds ?? []) ||
            JSON.stringify(ev) !== JSON.stringify(item.evidence ?? []) ||
            hint !== item.autoCloseHint) {
          touched += 1;
          return { ...item, artifactIds: aids, evidence: ev as typeof item.evidence, autoCloseHint: hint, updatedAt: ts };
        }
        return item;
      });
      counts.tasks = touched;
      if (!opts.dryRun && touched > 0) {
        this.storage.saveTasks({ ...s, updatedAt: ts, items: next });
      }
    }

    // open-questions: in the graph (Spec 822.2) — rewritten with the entities / findings / relations above.

    return counts;
  }

  // Bug 26 / Spec 058 follow-up: backfill `internal` flag on legacy
  // artifacts + entities whose flag was never set. Re-runs the same
  // heuristic that saveArtifact / saveEntity apply for new records.
  // Idempotent: records with flag already set are skipped.
  backfillInternalFlags(opts?: { dryRun?: boolean }): {
    artifactsUpdated: number;
    artifactsAlreadyFlagged: number;
    entitiesUpdated: number;
    entitiesAlreadyFlagged: number;
    sample: Array<{ kind: "artifact" | "entity"; id: string; title: string; internal: boolean }>;
  } {
    const dryRun = opts?.dryRun ?? false;
    const out = {
      artifactsUpdated: 0, artifactsAlreadyFlagged: 0,
      entitiesUpdated: 0, entitiesAlreadyFlagged: 0,
      sample: [] as Array<{ kind: "artifact" | "entity"; id: string; title: string; internal: boolean }>,
    };
    const ts = nowIso();

    // Pass 1: artifacts.
    const artifactStore = this.storage.loadArtifacts();
    const updatedArtifacts = artifactStore.items.map((a) => {
      if (a.internal !== undefined) {
        out.artifactsAlreadyFlagged += 1;
        return a;
      }
      const internal = classifyArtifactInternal({
        path: a.relativePath || a.path,
        role: a.role,
        kind: a.kind,
      });
      if (!internal) return a; // leave undefined for non-internal
      out.artifactsUpdated += 1;
      if (out.sample.length < 10) {
        out.sample.push({ kind: "artifact", id: a.id, title: a.title, internal: true });
      }
      return { ...a, internal: true, updatedAt: ts };
    });
    if (!dryRun && out.artifactsUpdated > 0) {
      this.storage.saveArtifacts({ ...artifactStore, updatedAt: ts, items: updatedArtifacts });
    }

    // Pass 2: entities (the graph, Spec 822.2). Always use the just-updated
    // artifact map (even on dry-run) so entity flag is predicted correctly
    // assuming the artifact pass would have applied.
    const artifactsById = new Map(updatedArtifacts.map((a) => [a.id, a] as const));
    for (const e of this.records.listEntities()) {
      if (e.internal !== undefined) {
        out.entitiesAlreadyFlagged += 1;
        continue;
      }
      const primaryId = e.payloadSourceArtifactId ?? e.artifactIds?.[0];
      if (!primaryId) continue;
      const primary = artifactsById.get(primaryId);
      if (!primary || primary.internal !== true) continue;
      out.entitiesUpdated += 1;
      if (out.sample.length < 20) {
        out.sample.push({ kind: "entity", id: e.id, title: e.name, internal: true });
      }
      if (!dryRun) this.records.patchEntity(e.id, { internal: true });
    }

    return out;
  }

  // Bug 33 Fix A: backfill payloadContentHash on payload-bearing
  // entities whose payloadSourceArtifactId points at a directly-linked
  // file (NOT a manifest/aggregator). Reads file bytes, hashes,
  // updates entity in place. Idempotent: entities with non-null
  // payloadContentHash are skipped. Returns counts + skip reasons.
  backfillPayloadContentHashes(opts?: { dryRun?: boolean }): {
    updated: number;
    skippedAlreadyHashed: number;
    skippedNoSource: number;
    skippedAggregatorSource: number;
    skippedFileMissing: number;
    sample: Array<{ entityId: string; name: string; hash: string }>;
  } {
    const dryRun = opts?.dryRun ?? false;
    const artifacts = this.storage.loadArtifacts();
    const artifactById = new Map(artifacts.items.map((a) => [a.id, a] as const));
    const out: {
      updated: number; skippedAlreadyHashed: number; skippedNoSource: number;
      skippedAggregatorSource: number; skippedFileMissing: number;
      sample: Array<{ entityId: string; name: string; hash: string }>;
    } = {
      updated: 0, skippedAlreadyHashed: 0, skippedNoSource: 0,
      skippedAggregatorSource: 0, skippedFileMissing: 0, sample: [],
    };
    for (const e of this.records.listEntities()) {
      const isPayloadBearing = e.kind === "payload" || e.payloadLoadAddress !== undefined;
      if (!isPayloadBearing) continue;
      if (e.payloadContentHash) { out.skippedAlreadyHashed += 1; continue; }
      const srcId = e.payloadSourceArtifactId;
      if (!srcId) { out.skippedNoSource += 1; continue; }
      const srcArt = artifactById.get(srcId);
      if (!srcArt) { out.skippedNoSource += 1; continue; }
      if (srcArt.kind === "manifest") { out.skippedAggregatorSource += 1; continue; }
      if (!existsSync(srcArt.path)) { out.skippedFileMissing += 1; continue; }
      const hash = sha256OfFile(srcArt.path);
      if (!hash) { out.skippedFileMissing += 1; continue; }
      out.updated += 1;
      if (out.sample.length < 10) {
        out.sample.push({ entityId: e.id, name: e.name, hash });
      }
      if (!dryRun) this.records.patchEntity(e.id, { payloadContentHash: hash });
    }
    return out;
  }

  // Bug 33 Fix A (manifest path): backfill payloadContentHash on
  // entities sourced from a manifest (aggregator). Re-parses each
  // manifest artifact and resolves per-entry file paths to file bytes.
  // Matching strategy: stableId pattern that manifest-import uses
  // (entity-<artifactId>-disk-file-<index>-<rel>). Preferred over
  // name match because manifest-import already used stableId as the
  // entity id contract.
  backfillManifestPayloadHashes(opts?: { dryRun?: boolean }): {
    updated: number;
    skippedAlreadyHashed: number;
    manifestsScanned: number;
    skippedNoMatch: number;
    skippedFileMissing: number;
    sample: Array<{ entityId: string; name: string; hash: string }>;
  } {
    const dryRun = opts?.dryRun ?? false;
    const artifacts = this.storage.loadArtifacts().items;
    const out: {
      updated: number; skippedAlreadyHashed: number; manifestsScanned: number;
      skippedNoMatch: number; skippedFileMissing: number;
      sample: Array<{ entityId: string; name: string; hash: string }>;
    } = {
      updated: 0, skippedAlreadyHashed: 0, manifestsScanned: 0,
      skippedNoMatch: 0, skippedFileMissing: 0, sample: [],
    };
    for (const art of artifacts) {
      if (art.kind !== "manifest") continue;
      out.manifestsScanned += 1;
      const imported = importManifestKnowledge(art);
      if (!imported) continue;
      for (const importedEntity of imported.entities) {
        // the manifest's legacy id resolves through the ledger to the graph node
        const target = this.records.getEntity(importedEntity.id);
        if (!target) { out.skippedNoMatch += 1; continue; }
        if (target.payloadContentHash) { out.skippedAlreadyHashed += 1; continue; }
        const hash = importedEntity.payloadContentHash;
        if (!hash) { out.skippedFileMissing += 1; continue; }
        out.updated += 1;
        if (out.sample.length < 10) {
          out.sample.push({ entityId: target.id, name: target.name, hash });
        }
        if (!dryRun) this.records.patchEntity(target.id, { payloadContentHash: hash });
      }
    }
    return out;
  }

  // Spec 060 / Bug 31: collapse legacy duplicate payload entities (same
  // payloadContentHash, or same (payloadSourceArtifactId,
  // payloadLoadAddress) when hash absent) into one survivor. Survivor
  // selection: prefer kind=="payload" over other kinds; among same kind
  // prefer earliest createdAt. Other entities fold their name into
  // survivor.aliases[]. Manifest-source entities (payloadSourceArtifactId
  // points at an internal artifact) are marked internal=true rather than
  // collapsed away. References to deprecated entity ids remap across
  // findings, relations, flows, tasks, open-questions, checkpoints.
  dedupePayloadEntities(opts?: { dryRun?: boolean }): {
    duplicateGroupCount: number;
    mergedRowCount: number;
    survivorCount: number;
    manifestEntitiesMarkedInternal: number;
    referenceRemapCounts: Record<string, number>;
    sample: Array<{ key: string; survivorId: string; survivorName: string; mergedNames: string[] }>;
  } {
    // Spec 822.2: payload identity is DERIVED in the graph — one node per
    // (owner stem, load address), and saveEntity folds a re-registration by
    // content hash / (source, load) into that node's aliases — and the migration
    // merged the legacy duplicates by derived id. There is nothing left to dedupe
    // after the cut-over; the tool keeps its shape and reports the survivors.
    void opts;
    const payloads = this.records.listEntities().filter((e) => e.kind === "payload" || e.payloadLoadAddress !== undefined);
    return {
      duplicateGroupCount: 0,
      mergedRowCount: 0,
      survivorCount: payloads.length,
      manifestEntitiesMarkedInternal: 0,
      referenceRemapCounts: { entities: 0, findings: 0, relations: 0, flows: 0, tasks: 0, openQuestions: 0, checkpoints: 0, artifacts: 0 },
      sample: [],
    };
  }

  // Spec 025: call before overwriting an artifact's on-disk file so the
  // prior bytes are preserved under <root>/snapshots/<id>/<hash>.bin and
  // appended to artifact.versions[]. The next saveArtifact call will
  // see the new hash on disk and skip duplicating the version entry.
  snapshotArtifactBeforeOverwrite(artifactId: string): SnapshotResult | undefined {
    const store = this.storage.loadArtifacts();
    const artifact = store.items.find((item) => item.id === artifactId);
    if (!artifact) return undefined;
    if (!existsSync(artifact.path)) return undefined;
    const hash = sha256OfFile(artifact.path);
    if (!hash) return undefined;
    // Spec 838 D1 — an artifact id is not a path either. Most are minted by
    // createId() and pass through verbatim; a caller-supplied one need not.
    // A snapshot directory written before Spec 838 is reused where it is.
    const snapshotDir = idDirUnder(this.storage.paths.snapshotsRoot, artifactId).absolute;
    if (!existsSync(snapshotDir)) {
      mkdirSync(snapshotDir, { recursive: true });
    }
    const snapshotPath = resolve(snapshotDir, `${hash}.bin`);
    if (!existsSync(snapshotPath)) {
      writeFileSync(snapshotPath, readFileSync(artifact.path));
    }
    const alreadyRecorded = (artifact.versions ?? []).some((v) => v.contentHash === hash);
    const versions = alreadyRecorded
      ? artifact.versions
      : [
          ...(artifact.versions ?? []),
          { contentHash: hash, capturedAt: nowIso(), snapshotPath },
        ];
    const updated: ArtifactRecord = {
      ...artifact,
      versions,
      contentHash: artifact.contentHash ?? hash,
      updatedAt: nowIso(),
    };
    this.storage.saveArtifacts({
      ...store,
      updatedAt: nowIso(),
      items: store.items.map((item) => (item.id === artifactId ? updated : item)),
    });
    const bytes = statSync(snapshotPath).size;
    return { artifactId, contentHash: hash, snapshotPath, bytes };
  }

  // Spec 025: walk the lineage chain root-down for a given artifact id.
  // Returns artifacts ordered by versionRank ascending. Includes the
  // queried artifact at the end of the chain (or earlier if it has
  // descendants). If the artifact has no lineage info, returns [artifact].
  getLineage(artifactId: string): ArtifactRecord[] {
    const store = this.storage.loadArtifacts();
    const artifact = store.items.find((item) => item.id === artifactId);
    if (!artifact) return [];
    const root = artifact.lineageRoot ?? artifact.id;
    const chain = store.items.filter((item) => (item.lineageRoot ?? item.id) === root);
    return chain.sort((a, b) => (a.versionRank ?? 0) - (b.versionRank ?? 0));
  }

  // Spec 025: rename a version label without touching bytes or hash.
  renameArtifactVersion(artifactId: string, versionLabel: string): ArtifactRecord | undefined {
    const store = this.storage.loadArtifacts();
    const artifact = store.items.find((item) => item.id === artifactId);
    if (!artifact) return undefined;
    const updated: ArtifactRecord = { ...artifact, versionLabel, updatedAt: nowIso() };
    this.storage.saveArtifacts({
      ...store,
      updatedAt: nowIso(),
      items: store.items.map((item) => (item.id === artifactId ? updated : item)),
    });
    return updated;
  }

  // Spec 025 R23: container sub-entry support. A disk file may be a
  // container with named subentries that are not separate BAM/LUT files.
  saveContainerEntry(input: {
    id?: string;
    parentArtifactId: string;
    childArtifactId?: string;
    subKey: string;
    containerOffset: number;
    containerLength: number;
    loadAddress?: number;
    registrationMode?: ContainerEntry["registrationMode"];
    status?: ContainerEntry["status"];
    inheritedFrom?: string;
    evidence?: EvidenceRef[];
    tags?: string[];
  }): ContainerEntry {
    const store = this.storage.loadContainerEntries();
    const timestamp = nowIso();
    const id = input.id ?? createId("container", `${input.parentArtifactId}-${input.subKey}`);
    const existing = store.items.find((item) => item.id === id)
      ?? store.items.find((item) => item.parentArtifactId === input.parentArtifactId && item.subKey === input.subKey);
    const entry: ContainerEntry = {
      id: existing?.id ?? id,
      parentArtifactId: input.parentArtifactId,
      childArtifactId: input.childArtifactId ?? existing?.childArtifactId,
      subKey: input.subKey,
      containerOffset: input.containerOffset,
      containerLength: input.containerLength,
      loadAddress: input.loadAddress ?? existing?.loadAddress,
      registrationMode: input.registrationMode ?? existing?.registrationMode,
      status: input.status ?? existing?.status ?? "physically-present",
      inheritedFrom: input.inheritedFrom ?? existing?.inheritedFrom,
      evidence: input.evidence ?? existing?.evidence ?? [],
      tags: uniqueStrings(input.tags ?? existing?.tags),
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.saveContainerEntries({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, entry),
    });
    return entry;
  }

  listContainerEntries(parentArtifactId?: string): ContainerEntry[] {
    const store = this.storage.loadContainerEntries();
    const items = store.items.slice().sort((a, b) => a.containerOffset - b.containerOffset);
    if (!parentArtifactId) return items;
    return items.filter((item) => item.parentArtifactId === parentArtifactId);
  }

  // Spec 022: per-artifact status checklist. Returns one row per
  // PRG / payload artifact with the six steps: analyze, disasm pass 1,
  // annotations, disasm pass 2, rebuild byte-identical, linked finding.
  // Each step carries requiredForRole so the UI / agent filters by the
  // active role (analyst vs cracker per Spec 033).
  getPerArtifactStatus(): Array<{
    artifactId: string;
    title: string;
    kind: string;
    platform?: string;
    relativePath: string;
    steps: Array<{
      name: string;
      status: "done" | "pending" | "blocked";
      reason?: string;
      requiredForRole: Array<"analyst" | "cracker">;
    }>;
    completionPctAnalyst: number;
    completionPctCracker: number;
  }> {
    const artifacts = this.listArtifacts();
    const findings = this.listFindings();
    const subjectKinds = new Set(["prg", "raw", "extract", "listing"]);
    const subjectsRaw = artifacts.filter((a) => subjectKinds.has(a.kind) || a.role === "source-prg");
    // Bug 24: collapse to latest version per lineage so the per-artifact
    // status table doesn't show V0 / V1 / V2 of the same source PRG as
    // independent rows. Two-stage: lineageRoot first, then same-path
    // dedup to catch Bug 10 family (independent artifacts pointing at
    // the same file with no derivedFrom link).
    const latestByLineage = new Map<string, ArtifactRecord>();
    for (const a of subjectsRaw) {
      const root = a.lineageRoot ?? a.id;
      const current = latestByLineage.get(root);
      if (!current || (a.versionRank ?? 0) > (current.versionRank ?? 0)) {
        latestByLineage.set(root, a);
      }
    }
    const byPath = new Map<string, ArtifactRecord>();
    for (const a of latestByLineage.values()) {
      const key = a.relativePath || a.path || a.id;
      const current = byPath.get(key);
      if (!current) { byPath.set(key, a); continue; }
      const aRank = a.versionRank ?? 0;
      const cRank = current.versionRank ?? 0;
      if (aRank !== cRank) { if (aRank > cRank) byPath.set(key, a); continue; }
      const aTime = Date.parse(a.updatedAt ?? "") || 0;
      const cTime = Date.parse(current.updatedAt ?? "") || 0;
      if (aTime > cTime) byPath.set(key, a);
    }
    const subjects = [...byPath.values()];
    const findingsByArtifact = new Map<string, number>();
    for (const f of findings) {
      for (const aid of f.artifactIds) {
        findingsByArtifact.set(aid, (findingsByArtifact.get(aid) ?? 0) + 1);
      }
    }
    // Spec 914 D3 — the listing of a subject is asked for, not looked up by one kind or built from a name.
    const projectDialect = this.storage.loadProject()?.preferredAssembler;
    const listingOf = (subjectId: string): ArtifactRecord | undefined => {
      const ref = listingFor(this.storage.paths.root, { artifactId: subjectId }, artifacts, projectDialect);
      return ref?.artifact;
    };
    const analysisRunsBySubject = new Map<string, ArtifactRecord>();
    for (const a of artifacts) {
      if (a.kind !== "analysis-run") continue;
      for (const sid of a.sourceArtifactIds ?? []) analysisRunsBySubject.set(sid, a);
    }
    return subjects.map((subject) => {
      const analysisRun = analysisRunsBySubject.get(subject.id);
      const listing = listingOf(subject.id);
      const annotationsPath = subject.relativePath.replace(/\.[^./]+$/, "_annotations.json");
      const annotationsExist = existsSync(resolve(this.storage.paths.root, annotationsPath));
      const rebuildOk = listing
        ? this.checkListingRebuildVerified(listing)
        : false;
      const linkedFindings = findingsByArtifact.get(subject.id) ?? 0;
      const steps = [
        { name: "analyze", status: analysisRun ? "done" as const : "pending" as const, requiredForRole: ["analyst", "cracker"] as Array<"analyst" | "cracker"> },
        { name: "disasm-pass-1", status: listing ? "done" as const : "pending" as const, requiredForRole: ["analyst", "cracker"] as Array<"analyst" | "cracker"> },
        { name: "annotations", status: annotationsExist ? "done" as const : "pending" as const, requiredForRole: ["analyst"] as Array<"analyst" | "cracker"> },
        { name: "disasm-pass-2", status: annotationsExist && listing ? "done" as const : "pending" as const, requiredForRole: ["analyst"] as Array<"analyst" | "cracker"> },
        { name: "rebuild-byte-identical", status: rebuildOk ? "done" as const : "pending" as const, requiredForRole: ["analyst", "cracker"] as Array<"analyst" | "cracker"> },
        { name: "linked-finding", status: linkedFindings > 0 ? "done" as const : "pending" as const, requiredForRole: ["analyst"] as Array<"analyst" | "cracker"> },
      ];
      const analystSteps = steps.filter((s) => s.requiredForRole.includes("analyst"));
      const crackerSteps = steps.filter((s) => s.requiredForRole.includes("cracker"));
      const analystDone = analystSteps.filter((s) => s.status === "done").length;
      const crackerDone = crackerSteps.filter((s) => s.status === "done").length;
      return {
        artifactId: subject.id,
        title: subject.title,
        kind: subject.kind,
        platform: subject.platform,
        phase: subject.phase,
        phaseFrozen: subject.phaseFrozen,
        relativePath: subject.relativePath,
        steps,
        completionPctAnalyst: analystSteps.length === 0 ? 0 : Math.round((analystDone / analystSteps.length) * 100),
        completionPctCracker: crackerSteps.length === 0 ? 0 : Math.round((crackerDone / crackerSteps.length) * 100),
      };
    });
  }

  /**
   * Spec 914 D4 — the verdict belongs to the listing's record, written by the proof that measured it.
   * It counts only for the listing as it was measured: an edit since then reads as "not proven".
   * A listing no proof ever recorded on (a project from before the record existed) is read by the
   * stamp the proof left in its head, in whichever comment syntax its dialect uses.
   */
  private checkListingRebuildVerified(listing: ArtifactRecord): boolean {
    return rebuildVerdictOf(listing).verified;
  }

  /**
   * Spec 914 D2/D4 — set the dialect of a file or the rebuild proof of a listing on its
   * record, and nothing else: `saveArtifact` takes the whole description each time, and these
   * two are stamped by tools that hold only the verdict.
   */
  setArtifactDialectFields(artifactId: string, fields: { assembler?: ArtifactRecord["assembler"]; rebuild?: ArtifactRecord["rebuild"] | null }): ArtifactRecord | undefined {
    return withJsonStoreLock(this.storage.paths.knowledgeArtifacts, () => {
      const store = this.storage.loadArtifacts();
      const artifact = store.items.find((item) => item.id === artifactId);
      if (!artifact) return undefined;
      const next: ArtifactRecord = { ...artifact };
      if (fields.assembler !== undefined) next.assembler = fields.assembler;
      if (fields.rebuild === null) delete next.rebuild;
      else if (fields.rebuild !== undefined) next.rebuild = fields.rebuild;
      if (JSON.stringify(next) === JSON.stringify(artifact)) return artifact;
      next.updatedAt = nowIso();
      this.storage.saveArtifacts({
        ...store,
        updatedAt: nowIso(),
        items: store.items.map((item) => (item.id === artifactId ? next : item)),
      });
      return next;
    });
  }

  // Spec 023: register a runtime / after-decompression load context on
  // an artifact. Idempotent on (artifactId, kind, address).
  registerLoadContext(artifactId: string, ctx: LoadContext): ArtifactRecord | undefined {
    const store = this.storage.loadArtifacts();
    const artifact = store.items.find((item) => item.id === artifactId);
    if (!artifact) return undefined;
    const existing = (artifact.loadContexts ?? []).find((c) =>
      c.kind === ctx.kind && c.address === ctx.address && (c.bank ?? null) === (ctx.bank ?? null),
    );
    let updatedContexts: LoadContext[];
    if (existing) {
      updatedContexts = (artifact.loadContexts ?? []).map((c) => (c === existing ? { ...existing, ...ctx } : c));
    } else {
      updatedContexts = [...(artifact.loadContexts ?? []), ctx];
    }
    const updated: ArtifactRecord = { ...artifact, loadContexts: updatedContexts, updatedAt: nowIso() };
    this.storage.saveArtifacts({
      ...store,
      updatedAt: nowIso(),
      items: store.items.map((item) => (item.id === artifactId ? updated : item)),
    });
    return updated;
  }

  // Spec 028: declare a loader entry point on an artifact.
  // ── Spec 750 Decision 6/7/8 — table descriptors ────────────────────────────

  /** Upsert a table description. Rows are NOT stored (Decision 7); they are derived
   *  from this plus the medium bytes, so a corrected descriptor corrects every row. */
  declareLutDescriptor(input: Omit<LutDescriptor, "id" | "createdAt" | "updatedAt"> & { id?: string }): LutDescriptor {
    const store = this.storage.loadLutDescriptors();
    const timestamp = nowIso();
    const id = input.id ?? createId("lut", `${input.mediumRef ?? input.artifactId ?? "medium"}-${input.name}`);
    const existing = store.items.find((item) => item.id === id)
      ?? store.items.find((item) => item.name === input.name && item.mediumRef === input.mediumRef);
    const entry: LutDescriptor = {
      ...input,
      id: existing?.id ?? id,
      tags: input.tags ?? existing?.tags ?? [],
      evidence: input.evidence ?? existing?.evidence ?? [],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.saveLutDescriptors({ ...store, updatedAt: timestamp, items: upsertRecord(store.items, entry) });
    return entry;
  }

  listLutDescriptors(filter?: { mediumRef?: string; artifactId?: string }): LutDescriptor[] {
    const items = this.storage.loadLutDescriptors().items;
    return items.filter((d) =>
      (!filter?.mediumRef || d.mediumRef === filter.mediumRef) &&
      (!filter?.artifactId || d.artifactId === filter.artifactId));
  }

  getLutDescriptor(id: string): LutDescriptor | undefined {
    return this.storage.loadLutDescriptors().items.find((d) => d.id === id);
  }

  deleteLutDescriptor(id: string): boolean {
    const store = this.storage.loadLutDescriptors();
    const next = store.items.filter((d) => d.id !== id);
    if (next.length === store.items.length) return false;
    this.storage.saveLutDescriptors({ ...store, updatedAt: nowIso(), items: next });
    return true;
  }

  declareLoaderEntryPoint(input: Omit<LoaderEntryPoint, "id" | "createdAt" | "updatedAt"> & { id?: string }): LoaderEntryPoint {
    const store = this.storage.loadLoaderEntryPoints();
    const timestamp = nowIso();
    // Spec 832 D6 — an id identifies; it does not describe. The address used to
    // be baked into this slug, so correcting a typo'd address ($3E73 for $3E83)
    // updated the field and left the id asserting the old one for ever. New ids
    // are derived from the artifact plus a per-artifact ordinal: a stable
    // discriminator that says nothing about the record's contents, so no later
    // field edit can make the id lie. Two entry points on one artifact still get
    // distinct ids (different ordinal, and createId's stamp+random on top).
    // Ids that already exist are NEVER rewritten — an explicit `input.id` is
    // honoured verbatim and a matched record keeps `existing.id` below, because
    // rewriting an id breaks every stored reference to it.
    const ordinal = store.items.filter((item) => item.artifactId === input.artifactId).length + 1;
    const id = input.id ?? createId("loader-ep", `${input.artifactId}-${ordinal}`);
    const existing = store.items.find((item) => item.id === id)
      ?? store.items.find((item) => item.artifactId === input.artifactId && item.address === input.address && item.kind === input.kind);
    const entry: LoaderEntryPoint = {
      ...input,
      id: existing?.id ?? id,
      tags: input.tags ?? existing?.tags ?? [],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.saveLoaderEntryPoints({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, entry),
    });
    return entry;
  }

  listLoaderEntryPoints(artifactId?: string): LoaderEntryPoint[] {
    const store = this.storage.loadLoaderEntryPoints();
    const items = store.items.slice().sort((a, b) => a.address - b.address);
    return artifactId ? items.filter((item) => item.artifactId === artifactId) : items;
  }

  // Spec 784: persist/upsert a recovered LoaderModel (keystone type). Idempotent
  // by id — re-registering the same manifest updates in place.
  saveLoaderModel(input: Omit<LoaderModel, "createdAt" | "updatedAt" | "tags"> & { tags?: string[] }): LoaderModel {
    const store = this.storage.loadLoaderModels();
    const timestamp = nowIso();
    const existing = store.items.find((item) => item.id === input.id);
    const record: LoaderModel = {
      ...input,
      tags: input.tags ?? existing?.tags ?? [],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.saveLoaderModels({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, record),
    });
    return record;
  }

  listLoaderModels(): LoaderModel[] {
    return this.storage.loadLoaderModels().items.slice().sort((a, b) => a.id.localeCompare(b.id));
  }

  // Spec 028: persist one observed loader call (static or trace).
  recordLoaderEvent(input: Omit<LoaderEvent, "id" | "capturedAt"> & { id?: string; capturedAt?: string }): LoaderEvent {
    const store = this.storage.loadLoaderEvents();
    const timestamp = input.capturedAt ?? nowIso();
    const id = input.id ?? createId("loader-event", `${input.source}-${input.fileKey ?? input.callerPc?.toString(16) ?? Math.random().toString(36).slice(2)}`);
    const event: LoaderEvent = {
      ...input,
      id,
      capturedAt: timestamp,
    };
    const items = store.items.some((item) => item.id === event.id)
      ? store.items.map((item) => (item.id === event.id ? event : item))
      : [...store.items, event];
    this.storage.saveLoaderEvents({
      ...store,
      updatedAt: nowIso(),
      items,
    });
    return event;
  }

  listLoaderEvents(filter?: { scenarioId?: string; loaderEntryPointId?: string }): LoaderEvent[] {
    const store = this.storage.loadLoaderEvents();
    let items = store.items.slice().sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
    if (filter?.scenarioId) items = items.filter((item) => item.scenarioId === filter.scenarioId);
    if (filter?.loaderEntryPointId) items = items.filter((item) => item.loaderEntryPointId === filter.loaderEntryPointId);
    return items;
  }

  // Spec 026 project profile.
  getProjectProfile(): ProjectProfile | undefined {
    return this.storage.loadProjectProfile();
  }

  // Tier 2 runtime-discipline substrate verdict (docs/runtime-discipline-gate-plan.md).
  getSubstrateVerdictFile(): SubstrateVerdictFile | undefined {
    return this.storage.loadSubstrateVerdictFile();
  }

  /** PROJECT-level runtime-extraction posture: 'unknown' (not characterized),
   *  'standard-gcr' (payloads are a static depack — lock loader-lens), or 'protected'
   *  (custom-gcr/weak-bits/mixed — runtime may earn it). Read by the substrate gate. */
  getSubstratePosture(): SubstratePosture {
    return deriveSubstratePosture(this.storage.loadSubstrateVerdictFile());
  }

  /** Upsert a per-medium substrate verdict. An 'auto' verdict never clobbers a 'manual'
   *  one (an agent that read the drivecode outranks the BAM-parse heuristic). */
  recordSubstrateVerdict(mediumKey: string, verdict: Omit<SubstrateVerdict, "at">): SubstrateVerdict {
    const file: SubstrateVerdictFile = this.storage.loadSubstrateVerdictFile() ?? { media: {}, updatedAt: nowIso() };
    const existing = file.media[mediumKey];
    if (existing && existing.source === "manual" && verdict.source === "auto") return existing;
    const rec: SubstrateVerdict = { ...verdict, at: nowIso() };
    file.media[mediumKey] = rec;
    file.updatedAt = nowIso();
    this.storage.saveSubstrateVerdictFile(file);
    return rec;
  }

  saveProjectProfile(patch: Partial<Omit<ProjectProfile, "updatedAt">>): ProjectProfile {
    const existing = this.storage.loadProjectProfile() ?? {
      goals: [], nonGoals: [], hardwareConstraints: [], destructiveOperations: [],
      dangerZones: [], glossary: [], antiPatterns: [], crackerOverrides: [],
      assumptions: [], team: [],
      updatedAt: nowIso(),
    };
    const merged: ProjectProfile = {
      goals: patch.goals ?? existing.goals,
      nonGoals: patch.nonGoals ?? existing.nonGoals,
      hardwareConstraints: patch.hardwareConstraints ?? existing.hardwareConstraints,
      loaderModel: patch.loaderModel ?? existing.loaderModel,
      destructiveOperations: patch.destructiveOperations ?? existing.destructiveOperations,
      build: patch.build ?? existing.build,
      test: patch.test ?? existing.test,
      activeWorkspace: patch.activeWorkspace ?? existing.activeWorkspace,
      dangerZones: patch.dangerZones ?? existing.dangerZones,
      glossary: patch.glossary ?? existing.glossary,
      antiPatterns: patch.antiPatterns ?? existing.antiPatterns,
      crackerOverrides: patch.crackerOverrides ?? existing.crackerOverrides,
      // Spec 034 + 035 + 046: phase gates, reminders, role default,
      // workflow.
      phaseGateStrict: patch.phaseGateStrict ?? existing.phaseGateStrict,
      phaseReminders: patch.phaseReminders ?? existing.phaseReminders,
      defaultRole: patch.defaultRole ?? existing.defaultRole,
      workflow: patch.workflow ?? existing.workflow,
      workflowSelectedAt: patch.workflowSelectedAt ?? existing.workflowSelectedAt,
      // Spec 773 Loop 4 — structured goal capture.
      goalType: patch.goalType ?? existing.goalType,
      mission: patch.mission ?? existing.mission,
      strategy: patch.strategy ?? existing.strategy,
      complexity: patch.complexity ?? existing.complexity,
      // Spec 773 Onboarding redirect — kickoff brief extras (assumptions + agent team).
      assumptions: patch.assumptions ?? existing.assumptions ?? [],
      team: patch.team ?? existing.team ?? [],
      // Spec 773 Loop 5 — Build planning fields.
      targetMedium: patch.targetMedium ?? existing.targetMedium,
      transformStrategy: patch.transformStrategy ?? existing.transformStrategy,
      patchPlan: patch.patchPlan ?? existing.patchPlan,
      validationCriteria: patch.validationCriteria ?? existing.validationCriteria,
      buildBlocker: patch.buildBlocker ?? existing.buildBlocker,
      // Spec 773 Loop 6 — Release / QA planning fields.
      qaState: patch.qaState ?? existing.qaState,
      testerFeedback: patch.testerFeedback ?? existing.testerFeedback,
      releaseArtifact: patch.releaseArtifact ?? existing.releaseArtifact,
      knownIssues: patch.knownIssues ?? existing.knownIssues,
      releaseNotes: patch.releaseNotes ?? existing.releaseNotes,
      updatedAt: nowIso(),
    };
    return this.storage.saveProjectProfile(merged);
  }

  // Spec 031 anti-patterns.
  saveAntiPattern(input: Omit<AntiPattern, "id" | "createdAt" | "updatedAt"> & { id?: string }): AntiPattern {
    const store = this.storage.loadAntiPatterns();
    const timestamp = nowIso();
    const id = input.id ?? createId("antipattern", input.title);
    const existing = store.items.find((item) => item.id === id);
    const entry: AntiPattern = {
      ...input,
      id,
      tags: input.tags ?? existing?.tags ?? [],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.saveAntiPatterns({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, entry),
    });
    return entry;
  }

  listAntiPatterns(): AntiPattern[] {
    return this.storage.loadAntiPatterns().items.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // Spec 027 patches.
  savePatchRecipe(input: Omit<PatchRecipe, "id" | "createdAt" | "updatedAt" | "status"> & { id?: string; status?: PatchRecipe["status"] }): PatchRecipe {
    const store = this.storage.loadPatches();
    const timestamp = nowIso();
    const id = input.id ?? createId("patch", input.title);
    const existing = store.items.find((item) => item.id === id);
    const recipe: PatchRecipe = {
      ...input,
      id,
      status: input.status ?? existing?.status ?? "draft",
      tags: input.tags ?? existing?.tags ?? [],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.savePatches({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, recipe),
    });
    return recipe;
  }

  listPatchRecipes(filter?: { status?: PatchRecipe["status"]; targetArtifactId?: string }): PatchRecipe[] {
    let items = this.storage.loadPatches().items.slice();
    if (filter?.status) items = items.filter((p) => p.status === filter.status);
    if (filter?.targetArtifactId) items = items.filter((p) => p.targetArtifactId === filter.targetArtifactId);
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  applyPatchRecipe(recipeId: string, opts?: { allowMismatch?: boolean }): { ok: boolean; reason?: string; appliedHash?: string } {
    const store = this.storage.loadPatches();
    const recipe = store.items.find((item) => item.id === recipeId);
    if (!recipe) return { ok: false, reason: "recipe not found" };
    const artifact = this.listArtifacts().find((a) => a.id === recipe.targetArtifactId);
    if (!artifact) return { ok: false, reason: "target artifact not found" };
    if (!existsSync(artifact.path)) return { ok: false, reason: "target file missing on disk" };
    const offset = recipe.targetFileOffset ?? 0;
    const expected = Buffer.from(recipe.expectedBytes.replace(/\s+/g, ""), "hex");
    const replacement = recipe.replacementBytes
      ? Buffer.from(recipe.replacementBytes.replace(/\s+/g, ""), "hex")
      : recipe.replacementSourcePath
        ? readFileSync(resolve(this.storage.paths.root, recipe.replacementSourcePath))
        : undefined;
    if (!replacement) return { ok: false, reason: "no replacement bytes or source" };
    const data = readFileSync(artifact.path);
    const slice = data.subarray(offset, offset + expected.length);
    if (!slice.equals(expected) && !opts?.allowMismatch) {
      return { ok: false, reason: `expected bytes mismatch at offset ${offset}; saw ${slice.toString("hex")}, expected ${expected.toString("hex")}` };
    }
    // Snapshot prior bytes via Spec 025
    this.snapshotArtifactBeforeOverwrite(artifact.id);
    const out = Buffer.from(data);
    replacement.copy(out, offset);
    writeFileSync(artifact.path, out);
    const appliedHash = sha256OfFile(artifact.path) ?? "";
    const updatedRecipe: PatchRecipe = {
      ...recipe,
      status: "applied",
      appliedAt: nowIso(),
      appliedHash,
      updatedAt: nowIso(),
    };
    this.storage.savePatches({
      ...store,
      updatedAt: nowIso(),
      items: store.items.map((item) => (item.id === recipeId ? updatedRecipe : item)),
    });
    // Re-record artifact so versions[] picks up the new hash
    this.saveArtifact({
      id: artifact.id,
      kind: artifact.kind,
      scope: artifact.scope,
      title: artifact.title,
      path: artifact.path,
      role: artifact.role,
    });
    return { ok: true, appliedHash };
  }

  // Spec 029 constraints.
  registerResourceRegion(input: Omit<ResourceRegion, "id" | "createdAt" | "updatedAt"> & { id?: string }): ResourceRegion {
    const store = this.storage.loadResources();
    const timestamp = nowIso();
    const id = input.id ?? createId("region", input.name);
    const existing = store.items.find((item) => item.id === id);
    const region: ResourceRegion = {
      ...input,
      id,
      tags: input.tags ?? existing?.tags ?? [],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.saveResources({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, region),
    });
    return region;
  }

  listResources(): ResourceRegion[] {
    return this.storage.loadResources().items.slice();
  }

  registerOperation(input: Omit<Operation, "id" | "createdAt" | "updatedAt"> & { id?: string }): Operation {
    const store = this.storage.loadOperations();
    const timestamp = nowIso();
    const id = input.id ?? createId("operation", input.kind);
    const existing = store.items.find((item) => item.id === id);
    const op: Operation = {
      ...input,
      id,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.saveOperations({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, op),
    });
    return op;
  }

  listOperations(): Operation[] {
    return this.storage.loadOperations().items.slice();
  }

  registerConstraintRule(input: Omit<ConstraintRule, "id" | "createdAt" | "updatedAt"> & { id?: string }): ConstraintRule {
    const store = this.storage.loadConstraints();
    const timestamp = nowIso();
    const id = input.id ?? createId("rule", input.title);
    const existing = store.items.find((item) => item.id === id);
    const rule: ConstraintRule = {
      ...input,
      id,
      tags: input.tags ?? existing?.tags ?? [],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.saveConstraints({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, rule),
    });
    return rule;
  }

  listConstraintRules(): ConstraintRule[] {
    return this.storage.loadConstraints().items.slice();
  }

  // Spec 029 v1 verifier: returns rule violations based on simple
  // built-in predicates. Built-in: any operation whose `affects[]`
  // overlaps a region with attribute `protected: true` triggers an
  // error. Custom rules render as informational text only in v1.
  verifyConstraints(): Array<{ ruleId: string; severity: "info" | "warn" | "error"; message: string; affectedIds: string[] }> {
    const violations: Array<{ ruleId: string; severity: "info" | "warn" | "error"; message: string; affectedIds: string[] }> = [];
    const regions = this.listResources();
    const operations = this.listOperations();
    const protectedRegions = regions.filter((r) => r.attributes && r.attributes["protected"] === true);
    for (const op of operations) {
      const conflicts = op.affects.filter((aid) => protectedRegions.some((r) => r.id === aid));
      if (conflicts.length > 0) {
        violations.push({
          ruleId: "builtin.protected-region",
          severity: "error",
          message: `Operation ${op.id} (${op.kind}) affects ${conflicts.length} protected region(s): ${conflicts.join(", ")}`,
          affectedIds: [op.id, ...conflicts],
        });
      }
    }
    // Each user-declared rule is rendered as an info entry so the audit
    // surface them; v1 does not evaluate the rule body.
    for (const rule of this.listConstraintRules()) {
      violations.push({
        ruleId: rule.id,
        severity: rule.severity,
        message: `Declared rule: ${rule.title} — ${rule.rule}`,
        affectedIds: [],
      });
    }
    return violations;
  }

  // Spec 031 doc render. Writes Markdown summaries for findings,
  // entities, open questions, anti-patterns, and the project profile.
  // In-band by default; bulk operations should pass deferRender to skip.
  renderDocs(scope: "all" | "findings" | "entities" | "open-questions" | "anti-patterns" | "project-profile" = "all"): { written: string[] } {
    const written: string[] = [];
    const docsDir = resolve(this.storage.paths.root, "docs");
    if (!existsSync(docsDir)) mkdirSync(docsDir, { recursive: true });
    // Spec 847 D4 — a generated document carries what it was rendered FROM, so its
    // staleness is computable instead of silent. Ultima VI's FINDINGS.md rendered 19 of
    // that project's 41 findings, three days old, and said nothing about either number.
    const counts = {
      findings: this.listFindings().length,
      entities: this.listEntities().length,
      questions: this.listOpenQuestions().length,
    };
    const header = "<!-- generated by c64re render_docs; do not edit by hand -->\n\n";
    const stamp = (title: string): string =>
      generatedFrontmatter(title, counts) + "\n" + header;
    if (scope === "all" || scope === "findings") {
      const items = this.listFindings();
      const lines = ["# Findings", "", `${items.length} findings.`, ""];
      for (const f of items) lines.push(`- **${f.title}** (${f.kind}, ${f.status}, conf ${f.confidence}) — ${f.summary ?? "(no summary)"}`);
      const path = resolve(docsDir, "FINDINGS.md");
      writeFileSync(path, stamp("Findings") + lines.join("\n") + "\n");
      written.push(path);
    }
    if (scope === "all" || scope === "entities") {
      const items = this.listEntities();
      const lines = ["# Entities", "", `${items.length} entities.`, ""];
      for (const e of items) lines.push(`- **${e.name}** (${e.kind}) — ${e.summary ?? "(no summary)"}`);
      const path = resolve(docsDir, "ENTITIES.md");
      writeFileSync(path, stamp("Entities") + lines.join("\n") + "\n");
      written.push(path);
    }
    if (scope === "all" || scope === "open-questions") {
      const items = this.listOpenQuestions();
      const lines = ["# Open Questions", "", `${items.length} questions.`, ""];
      for (const q of items) lines.push(`- **${q.title}** (${q.kind}, ${q.priority}, ${q.status}) — ${q.description ?? "(no description)"}`);
      const path = resolve(docsDir, "OPEN_QUESTIONS.md");
      writeFileSync(path, stamp("Open Questions") + lines.join("\n") + "\n");
      written.push(path);
    }
    if (scope === "all" || scope === "anti-patterns") {
      const items = this.listAntiPatterns();
      const lines = ["# Anti-Patterns", "", `${items.length} anti-pattern(s).`, ""];
      for (const a of items) lines.push(`- **${a.title}** (${a.severity}) — ${a.reason}`);
      const path = resolve(docsDir, "ANTI_PATTERNS.md");
      writeFileSync(path, stamp("Anti-Patterns") + lines.join("\n") + "\n");
      written.push(path);
    }
    if (scope === "all" || scope === "project-profile") {
      const profile = this.getProjectProfile();
      const lines = ["# Project Profile", ""];
      if (!profile) {
        lines.push("(profile not yet scaffolded)");
      } else {
        lines.push(`## Goals`);
        for (const g of profile.goals) lines.push(`- ${g}`);
        lines.push("");
        lines.push(`## Non-Goals`);
        for (const g of profile.nonGoals) lines.push(`- ${g}`);
        lines.push("");
        lines.push(`## Hardware Constraints`);
        for (const c of profile.hardwareConstraints) lines.push(`- **${c.resource}**: ${c.constraint}${c.reason ? ` (${c.reason})` : ""}`);
        lines.push("");
        lines.push(`## Destructive Operations`);
        for (const d of profile.destructiveOperations) lines.push(`- \`${d.commandPattern}\` — ${d.warning}`);
        lines.push("");
        if (profile.build) lines.push(`## Build\n\n\`${profile.build.command}\`${profile.build.cwd ? ` (cwd: ${profile.build.cwd})` : ""}\n`);
        if (profile.test) lines.push(`## Test\n\n\`${profile.test.command}\`${profile.test.cwd ? ` (cwd: ${profile.test.cwd})` : ""}\n`);
        if (profile.activeWorkspace) lines.push(`## Active Workspace\n\n${profile.activeWorkspace}\n`);
      }
      const path = resolve(docsDir, "..", "PROJECT_PROFILE.md");
      writeFileSync(path, header + lines.join("\n") + "\n");
      written.push(path);
    }
    return { written };
  }

  // Spec 032 build pipelines.
  saveBuildPipeline(input: Omit<BuildPipeline, "id" | "createdAt" | "updatedAt"> & { id?: string }): BuildPipeline {
    const store = this.storage.loadBuildPipelines();
    const timestamp = nowIso();
    const id = input.id ?? createId("pipeline", input.title);
    const existing = store.items.find((item) => item.id === id);
    const pipeline: BuildPipeline = {
      ...input,
      id,
      tags: input.tags ?? existing?.tags ?? [],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.saveBuildPipelines({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, pipeline),
    });
    return pipeline;
  }

  listBuildPipelines(): BuildPipeline[] {
    return this.storage.loadBuildPipelines().items.slice();
  }

  // Spec 032: dry-run / orchestration of a pipeline. v1 records the
  // run shell-by-shell; the actual command execution stays the
  // caller's responsibility (no shell sandbox in v1).
  startBuildRun(pipelineId: string, mode: "dry-run" | "record" = "dry-run"): BuildRun {
    const pipeline = this.listBuildPipelines().find((p) => p.id === pipelineId);
    if (!pipeline) throw new Error(`pipeline ${pipelineId} not found`);
    const run: BuildRun = {
      id: createId("build-run", pipelineId),
      pipelineId,
      startedAt: nowIso(),
      steps: pipeline.steps.map((step) => ({ stepId: step.id, status: mode === "dry-run" ? "skipped" : "pending" })),
      status: "running",
    };
    const store = this.storage.loadBuildRuns();
    this.storage.saveBuildRuns({
      ...store,
      updatedAt: nowIso(),
      items: [...store.items, run],
    });
    return run;
  }

  recordBuildStepResult(runId: string, result: BuildRunStepResult): BuildRun | undefined {
    const store = this.storage.loadBuildRuns();
    const run = store.items.find((item) => item.id === runId);
    if (!run) return undefined;
    const updatedSteps = run.steps.map((s) => (s.stepId === result.stepId ? result : s));
    const allOk = updatedSteps.every((s) => s.status === "ok");
    const anyFailed = updatedSteps.some((s) => s.status === "failed");
    const allTerminal = updatedSteps.every((s) => s.status === "ok" || s.status === "failed" || s.status === "skipped");
    const status: BuildRun["status"] = allOk ? "ok" : anyFailed && allTerminal ? "failed" : allTerminal ? "partial" : "running";
    const updated: BuildRun = { ...run, steps: updatedSteps, status, completedAt: allTerminal ? nowIso() : undefined };
    this.storage.saveBuildRuns({
      ...store,
      updatedAt: nowIso(),
      items: store.items.map((item) => (item.id === runId ? updated : item)),
    });
    return updated;
  }

  listBuildRuns(pipelineId?: string): BuildRun[] {
    const items = this.storage.loadBuildRuns().items.slice().sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return pipelineId ? items.filter((item) => item.pipelineId === pipelineId) : items;
  }

  // Spec 032: stale-output detection — compare current input
  // artifact contentHash to the most recent successful run's
  // recorded inputs.
  detectStaleOutputs(): Array<{ pipelineId: string; pipelineTitle: string; reason: string }> {
    const out: Array<{ pipelineId: string; pipelineTitle: string; reason: string }> = [];
    const pipelines = this.listBuildPipelines();
    const artifacts = this.listArtifacts();
    for (const pipeline of pipelines) {
      const runs = this.listBuildRuns(pipeline.id);
      const lastOk = runs.find((r) => r.status === "ok");
      if (!lastOk) {
        out.push({ pipelineId: pipeline.id, pipelineTitle: pipeline.title, reason: "no successful run yet" });
        continue;
      }
      for (const step of pipeline.steps) {
        const sourceHashes = step.inputArtifactIds.map((id) => artifacts.find((a) => a.id === id)?.contentHash).filter(Boolean) as string[];
        const observed = lastOk.steps.find((s) => s.stepId === step.id);
        if (observed?.actualOutputHashes && Object.keys(observed.actualOutputHashes).length > 0 && sourceHashes.length === 0) {
          out.push({ pipelineId: pipeline.id, pipelineTitle: pipeline.title, reason: `step ${step.id}: input artifacts have no contentHash for diff` });
        }
      }
    }
    return out;
  }

  // Spec 055 R25: emit one finding per routine in *_annotations.json
  // and one per segment-reclassification (annotated kind != analysis
  // kind). Clean-slate per binaryStem before emit so re-running with
  // edited annotations doesn't accumulate stale ranges. Returns
  // counts. Idempotent: re-running with same annotations produces the
  // same findings (same ids).
  /**
   * Spec 822 D6 — the annotation-file door. `<stem>_annotations.json` is imported
   * into the human layer (routine / label / segment nodes + their prose) when its
   * hash changed since the last import (`meta.annotations_imported.<stem>`); a row
   * the door renamed since is kept. Replaces Spec 055's `emitAnnotationFindings`:
   * the graph row IS the mirror, no `finding-routine-*` / `finding-segclass-*` is
   * minted and nothing has to be purged by id prefix.
   */
  importAnnotations(args: {
    sourcePrgArtifactId?: string;
    annotationsPath: string;
    force?: boolean;
    /**
     * Spec 842 D4 — the relocations the caller rendered with. With them the graph
     * keys a relocated annotation on its RUNTIME address (what a trace, a checkpoint
     * and `whowrote` all speak) and records the stored address beside it. Without
     * them the two are the same and nothing changes.
     */
    relocations?: Array<{ fileStart: number; fileEnd: number; runtimeAddr: number }>;
    /** Spec 903 D6 — the bytes annotated, so a split table's targets become edges */
    image?: { loadAddress: number; data: Uint8Array };
    /** the address space the nodes are filed under — `disasm`'s `space` / `bank`; see ImportAnnotationFileOptions */
    ctxSpace?: { space: "ram" | "crt" | "drv"; bank?: number; cart?: string };
  }): {
    routines: number;
    labels: number;
    segments: number;
    dropped: number;
    changed: boolean;
    owner: string;
    annotationsArtifactId?: string;
  } {
    if (!existsSync(args.annotationsPath)) {
      return { routines: 0, labels: 0, segments: 0, dropped: 0, changed: false, owner: "" };
    }
    let annotationsArtifactId: string | undefined;
    if (args.sourcePrgArtifactId) {
      const sourcePrg = this.listArtifacts().find((a) => a.id === args.sourcePrgArtifactId);
      if (sourcePrg) {
        // Ensure the annotations file is a registered artifact (as Spec 055 did).
        const binaryStem = sourcePrg.relativePath.replace(/\.[^./]+$/, "").replace(/^.*\//, "");
        let annotationsArtifact = this.listArtifacts().find((a) => a.path === args.annotationsPath);
        if (!annotationsArtifact) {
          const relativeAnnotations = relative(this.storage.paths.root, args.annotationsPath).replace(/\\/g, "/");
          annotationsArtifact = this.saveArtifact({
            kind: "other",
            scope: "knowledge",
            title: `${binaryStem} annotations`,
            path: relativeAnnotations,
            sourceArtifactIds: [args.sourcePrgArtifactId],
            role: "annotations",
          });
        }
        annotationsArtifactId = annotationsArtifact.id;
      }
    }
    const r = importAnnotationFile(args.annotationsPath, { projectDir: this.storage.paths.root, force: args.force, relocations: args.relocations, image: args.image, ctxSpace: args.ctxSpace });
    if (r.changed) {
      this.appendTimelineEvent({
        kind: "note",
        title: `Annotations imported: ${basename(args.annotationsPath)}`,
        artifactId: annotationsArtifactId,
        summary: `${r.routines} routines, ${r.labels} labels, ${r.segments} segments → human layer under ${r.owner}${r.dropped > 0 ? ` (${r.dropped} entries dropped)` : ""}`,
      });
    }
    return { routines: r.routines, labels: r.labels, segments: r.segments, dropped: r.dropped, changed: r.changed, owner: r.owner, annotationsArtifactId };
  }

  // Spec 057 R26: closed-loop sweep helper. With an artifact it runs
  // archivePhase1Noise + sweepQuestionResolutions for THAT artifact only;
  // without one, for the whole project. Soft semantics: exceptions are
  // caught and reported via `error`; the parent op never fails because
  // the closed loop hit a snag.
  //
  // BUG-067: an artifact-scoped sweep used to run both passes a second time
  // over the whole project, only to print their counts — 70 s of a 93 s
  // `disasm` on a real project. The project figures are now what the graph
  // HOLDS (`projectTotals`, two COUNTs), not what a second pass did; the
  // project-wide pass is `archive_phase1_noise` / `auto_resolve_questions`
  // without an artifact.
  runClosedLoopSweep(opts: { artifactId?: string } = {}): {
    scope: "project" | "artifact";
    scopeArtifactId?: string;
    archivedScoped: number;
    questionsAnsweredScoped: number;
    projectTotals: { archived: number; answered: number };
    error?: string;
  } {
    const scope = opts.artifactId ? "artifact" as const : "project" as const;
    try {
      const aRes = this.archivePhase1Noise(opts.artifactId ? { artifactId: opts.artifactId } : {});
      const qRes = this.sweepQuestionResolutions(opts.artifactId ? { artifactId: opts.artifactId } : {});
      return {
        scope,
        scopeArtifactId: opts.artifactId,
        archivedScoped: aRes.findingsArchived,
        questionsAnsweredScoped: aRes.questionsAnswered + qRes.autoResolved,
        projectTotals: this.records.closedLoopTotals(),
      };
    } catch (error) {
      return {
        scope,
        scopeArtifactId: opts.artifactId,
        archivedScoped: 0,
        questionsAnsweredScoped: 0,
        projectTotals: { archived: 0, answered: 0 },
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // Spec 053 (Bug 20): walk hypothesis findings whose addressRange
  // is fully covered by a routine annotation. Mark them archived
  // with archivedBy pointing at the routine finding. Also walk
  // heuristic-phase1 questions in the same range and close them.
  // dryRun=true: returns counts without writing.
  archivePhase1Noise(opts: { dryRun?: boolean; artifactId?: string } = {}): { findingsArchived: number; questionsAnswered: number; routinesScanned: number; preview: Array<{ findingId: string; title: string; supersededBy: string }>; scope: "project" | "artifact"; scopeArtifactId?: string } {
    const allFindings = this.listFindings();
    // Spec 056 R27: artifact-scope filter. When opts.artifactId is set,
    // restrict routines + hypothesis candidates + questions to those
    // explicitly linked via artifactIds. Routines source is also scoped
    // (per the refinement "scope BOTH").
    const inScope = (f: { artifactIds: string[] }) =>
      !opts.artifactId || f.artifactIds.includes(opts.artifactId);
    const routineFindings = allFindings.filter((f) =>
      (f.kind === "classification" || f.kind === "observation")
      && f.addressRange !== undefined
      && (f.tags ?? []).some((t) => t === "routine" || t === "annotation")
      && inScope(f)
    );
    // Also accept any "routine"-tagged finding even without a kind match.
    const routinesWithRange = allFindings.filter((f) =>
      f.addressRange !== undefined
      && ((f.tags ?? []).includes("routine") || (f.tags ?? []).includes("annotation"))
      && inScope(f)
    );
    const routines = routinesWithRange.length > 0 ? routinesWithRange : routineFindings;
    // Spec 822.2: the annotation files' routines are human `routine` nodes in the
    // graph (D6), not mirror findings. They cover like a routine finding did; the
    // artifact scope maps to the owner stem the file was imported under.
    const scopeOwner = opts.artifactId ? this.ownerStemForArtifact(opts.artifactId) : undefined;
    const routineNodes = this.records.listRoutineNodes().filter((r) => !scopeOwner || r.owner === scopeOwner);
    type Coverer = { id: string; range: { start: number; end: number }; artifactId?: string };
    const coverers: Coverer[] = [
      ...routines.map((r) => ({ id: r.id, range: { start: r.addressRange!.start, end: r.addressRange!.end }, artifactId: r.artifactIds?.[0] })),
      ...routineNodes.map((r) => ({ id: r.id, range: { start: r.address, end: r.endAddress ?? r.address } })),
    ];
    // Bug 28: hypothesis findings auto-emitted by analyze_prg only set
    // addressRange on evidence[0], not top-level. Treat evidence[0]
    // addressRange as the effective range fallback so the matcher
    // doesn't reject every auto-emitted candidate.
    const effectiveRangeOf = (f: typeof allFindings[number]) =>
      f.addressRange ?? f.evidence?.find((e) => e.addressRange)?.addressRange;
    const hypothesisCandidates = allFindings.filter((f) =>
      f.kind === "hypothesis"
      && effectiveRangeOf(f) !== undefined
      && f.status !== "archived"
      && !f.archivedBy
      && inScope(f)
    );
    const preview: Array<{ findingId: string; title: string; supersededBy: string }> = [];
    const covered: Array<{ finding: FindingRecord; supersededBy: string }> = [];
    let archived = 0;
    for (const candidate of hypothesisCandidates) {
      // Bug 28: use effective range (top-level OR evidence[0]) so
      // auto-emitted hypothesis findings without top-level addressRange
      // still match against routine coverage.
      const cr = effectiveRangeOf(candidate);
      if (!cr) continue;
      const coverer = coverers.find((r) => r.range.start <= cr.start && r.range.end >= cr.end);
      if (!coverer) continue;
      preview.push({ findingId: candidate.id, title: candidate.title, supersededBy: coverer.id });
      covered.push({ finding: candidate, supersededBy: coverer.id });
    }
    if (!opts.dryRun && covered.length > 0) {
      // BUG-067: one transaction for the sweep, straight onto the claim's status —
      // never a re-save per finding through the importer (records.archiveCovered).
      const byId = new Map(covered.map((c) => [c.finding.id, c]));
      const batch = this.records.archiveCovered(covered.map((c) => ({ id: c.finding.id, supersededBy: c.supersededBy })));
      const done = batch.archived.map((id) => byId.get(id)!.finding);
      // A finding in the human layer keeps going through the human door, as before.
      for (const item of batch.human) {
        const c = byId.get(item.id)!;
        this.saveFinding({ id: c.finding.id, kind: c.finding.kind, title: c.finding.title, status: "archived", archivedBy: c.supersededBy });
      }
      archived = done.length + batch.human.length;
      if (done.length > 0) {
        this.appendTimelineEvent({
          kind: "note",
          title: `Auto-archived ${done.length} finding${done.length === 1 ? "" : "s"} covered by routines`,
          summary: done.slice(0, 5).map((f) => f.title).join("; ") + (done.length > 5 ? `; … ${done.length - 5} more` : ""),
        });
        // What the per-finding save did next (Spec 052): the questions these
        // findings share entities with — asked of ONE question load.
        const ctx = this.questionResolutionContext();
        for (const f of done) this.resolveQuestionsAgainst(f, ctx, {});
      }
    }
    // Now sweep paired questions. Bug 32 extends this beyond
    // heuristic-phase1: static-analysis "Unknown N-byte block at $X-$Y"
    // questions emitted by propose_annotations also carry addressRange
    // and need closing once a routine annotation OR a segment
    // confirmation/rejection covers their range.
    //
    // (a) Range-form parser: questionRange returns {start, end} not
    //     just start. Range-form titles ("$5000-$58FE") parse both ends.
    // (b) Segment-confirmation coverage: walk analysis-json artifacts
    //     for segments[].confirmed===true || rejected===true and treat
    //     as additional coverage entries.
    // (c) Per-artifact scope: when the question links to an artifact AND
    //     the coverer artifactId is known, both must match.
    function questionRange(q: { addressRange?: { start: number; end?: number }; title: string }): { start: number; end: number } | undefined {
      if (q.addressRange?.start !== undefined) {
        return { start: q.addressRange.start, end: q.addressRange.end ?? q.addressRange.start };
      }
      const range = q.title.match(/\$([0-9A-Fa-f]{4})\s*[-–]\s*\$([0-9A-Fa-f]{4})/);
      if (range) {
        return { start: parseInt(range[1]!, 16), end: parseInt(range[2]!, 16) };
      }
      const dollar = q.title.match(/\$([0-9A-Fa-f]{4})\b/);
      if (dollar) {
        const s = parseInt(dollar[1]!, 16);
        return { start: s, end: s };
      }
      const labeled = q.title.match(/\b(?:region|address|at)\s+([0-9A-Fa-f]{4})\b/i);
      if (labeled) {
        const s = parseInt(labeled[1]!, 16);
        return { start: s, end: s };
      }
      return undefined;
    }
    // Build the coverage list. Entry: { artifactId?, range, source }.
    // Routines (findings + human routine nodes) + segment-confirmed/rejected.
    type CoverageEntry = { artifactId?: string; range: { start: number; end: number }; source: string; sourceId: string };
    const coverage: CoverageEntry[] = coverers.map((c) => ({ artifactId: c.artifactId, range: c.range, source: "routine-finding", sourceId: c.id }));
    // Segment-confirmation coverage: read analysis-json artifacts.
    const analysisJsons = this.listArtifacts().filter((a) =>
      a.path.endsWith("_analysis.json")
      && (!opts.artifactId || (a.sourceArtifactIds ?? []).includes(opts.artifactId))
    );
    for (const aj of analysisJsons) {
      if (!existsSync(aj.path)) continue;
      try {
        const raw = JSON.parse(readFileSync(aj.path, "utf8")) as { segments?: Array<{ start: number; end: number; confirmed?: boolean; rejected?: boolean }> };
        const segs = raw.segments;
        if (!Array.isArray(segs)) continue;
        for (const s of segs) {
          if (s.confirmed === true || s.rejected === true) {
            coverage.push({
              artifactId: (aj.sourceArtifactIds ?? [])[0],
              range: { start: s.start, end: s.end },
              source: s.confirmed ? "segment-confirmed" : "segment-rejected",
              sourceId: aj.id,
            });
          }
        }
      } catch {
        // best effort
      }
    }
    let questionsAnswered = 0;
    if (!opts.dryRun) {
      const questions = this.listOpenQuestions();
      for (const q of questions) {
        // Bug 32: cover both heuristic-phase1 and static-analysis sources.
        if (q.source !== "heuristic-phase1" && q.source !== "static-analysis") continue;
        if (q.status !== "open" && q.status !== "researching") continue;
        if (opts.artifactId && !q.artifactIds.includes(opts.artifactId)) continue;
        const qRange = questionRange(q);
        if (!qRange) continue;
        const qArtifact = q.artifactIds?.[0];
        const coverer = coverage.find((c) => {
          if (!(c.range.start <= qRange.start && c.range.end >= qRange.end)) return false;
          // Per-artifact strict intersect: when both sides have an
          // artifact id, they must match.
          if (qArtifact && c.artifactId && qArtifact !== c.artifactId) return false;
          return true;
        });
        if (!coverer) continue;
        this.saveOpenQuestion({
          id: q.id,
          kind: q.kind,
          title: q.title,
          status: "answered",
          answeredByFindingId: coverer.source === "routine-finding" ? coverer.sourceId : undefined,
          answerSummary: `Auto-archived: covered by ${coverer.source} ${coverer.sourceId}.`,
        });
        questionsAnswered += 1;
      }
      // Spec 822.2: the importers' validation prompts are claim validation state
      // (D4). A claim the sweep just archived, or one whose node a routine covers,
      // is validated by that coverer — the same "question answered" the old rows meant.
      questionsAnswered += this.records.validateCoveredClaims(coverers.map((c) => ({ id: c.id, range: c.range })), { scopeArtifactId: opts.artifactId });
    }
    return {
      findingsArchived: opts.dryRun ? preview.length : archived,
      questionsAnswered,
      routinesScanned: routines.length + routineNodes.length,
      preview,
      scope: opts.artifactId ? "artifact" : "project",
      scopeArtifactId: opts.artifactId,
    };
  }

  /** The owner stem (818 D1) an artifact's rows live under: its file stem, normalised like the importers do. */
  private ownerStemForArtifact(artifactId: string): string | undefined {
    const artifact = this.getArtifactById(artifactId);
    if (!artifact) return undefined;
    return normStem(artifact.relativePath || artifact.path || artifact.title);
  }

  // Spec 053 (Bug 20): mark a sprite/charset/bitmap segment as
  // confirmed by a render evidence. Writes back into the matching
  // *_analysis.json segment AND creates a confirmation finding.
  // Auto-match attempts (artifactPath, address, length); if none
  // unique, returns undefined.
  markSegmentConfirmed(args: {
    artifactId: string;
    address: number;
    length: number;
    kind: string;
    evidenceArtifactId?: string;
  }): { findingId: string; analysisPath?: string; segmentMatched: boolean } | undefined {
    const artifact = this.listArtifacts().find((a) => a.id === args.artifactId);
    if (!artifact) return undefined;
    let analysisPath: string | undefined;
    let segmentMatched = false;
    // Find associated analysis-run artifact and try to mutate segment.
    // Bug 22 (REOPEN): match by file shape, not by kind. The
    // analyze_prg RUN-EVENT-LOG also gets kind="analysis-run" but
    // its content is { events: [...] } with no segments[], so the
    // first-found-by-kind heuristic returned the wrong file. The
    // canonical analysis JSON always lives at `*_analysis.json`,
    // so match by path. Post-read shape validation guards against
    // cases where the file exists but isn't the segments dump.
    const analysisArtifact = this.listArtifacts().find((a) =>
      a.path.endsWith("_analysis.json")
      && (a.sourceArtifactIds ?? []).includes(args.artifactId)
    );
    if (analysisArtifact && existsSync(analysisArtifact.path)) {
      try {
        const raw = JSON.parse(readFileSync(analysisArtifact.path, "utf8"));
        if (raw && typeof raw === "object" && Array.isArray((raw as { segments?: unknown[] }).segments)) {
          const segments = (raw as { segments: Array<{ start: number; end: number; kind: string; confirmed?: boolean; confirmedBy?: unknown }> }).segments;
          const match = segments.find((s) =>
            s.start === args.address
            && s.end === args.address + args.length - 1
            && s.kind === args.kind
          );
          if (match) {
            match.confirmed = true;
            match.confirmedBy = {
              kind: "render",
              artifactId: args.evidenceArtifactId,
              capturedAt: nowIso(),
            };
            writeFileSync(analysisArtifact.path, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
            analysisPath = analysisArtifact.path;
            segmentMatched = true;
          }
        }
      } catch {
        // best effort; finding still recorded below
      }
    }
    const finding = this.saveFinding({
      kind: "confirmation",
      title: `Segment confirmed at $${args.address.toString(16).toUpperCase()}-$${(args.address + args.length - 1).toString(16).toUpperCase()} (${args.kind})`,
      summary: `Visual / structural confirmation${args.evidenceArtifactId ? ` via ${args.evidenceArtifactId}` : ""}.`,
      confidence: 0.95,
      status: "confirmed",
      artifactIds: [args.artifactId, ...(args.evidenceArtifactId ? [args.evidenceArtifactId] : [])],
      addressRange: { start: args.address, end: args.address + args.length - 1 },
      tags: ["segment-confirmation"],
    });
    return { findingId: finding.id, analysisPath, segmentMatched };
  }

  // Spec 053 / Bug 21: companion to markSegmentConfirmed. Marks a
  // sprite/charset/bitmap segment as rejected (false-positive
  // analyzer classification). Writes back into *_analysis.json AND
  // creates a refutation finding.
  markSegmentRejected(args: {
    artifactId: string;
    address: number;
    length: number;
    kind: string;
    reason: string;
  }): { findingId: string; analysisPath?: string; segmentMatched: boolean } | undefined {
    const artifact = this.listArtifacts().find((a) => a.id === args.artifactId);
    if (!artifact) return undefined;
    let analysisPath: string | undefined;
    let segmentMatched = false;
    // Bug 22 (REOPEN): match by file shape, not by kind. The
    // analyze_prg RUN-EVENT-LOG also gets kind="analysis-run" but
    // its content is { events: [...] } with no segments[], so the
    // first-found-by-kind heuristic returned the wrong file. The
    // canonical analysis JSON always lives at `*_analysis.json`,
    // so match by path. Post-read shape validation guards against
    // cases where the file exists but isn't the segments dump.
    const analysisArtifact = this.listArtifacts().find((a) =>
      a.path.endsWith("_analysis.json")
      && (a.sourceArtifactIds ?? []).includes(args.artifactId)
    );
    if (analysisArtifact && existsSync(analysisArtifact.path)) {
      try {
        const raw = JSON.parse(readFileSync(analysisArtifact.path, "utf8"));
        if (raw && typeof raw === "object" && Array.isArray((raw as { segments?: unknown[] }).segments)) {
          const segments = (raw as { segments: Array<{ start: number; end: number; kind: string; rejected?: boolean; rejectedReason?: string }> }).segments;
          const match = segments.find((s) =>
            s.start === args.address
            && s.end === args.address + args.length - 1
            && s.kind === args.kind
          );
          if (match) {
            match.rejected = true;
            match.rejectedReason = args.reason;
            writeFileSync(analysisArtifact.path, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
            analysisPath = analysisArtifact.path;
            segmentMatched = true;
          }
        }
      } catch {
        // best effort
      }
    }
    const finding = this.saveFinding({
      kind: "refutation",
      title: `Segment rejected at $${args.address.toString(16).toUpperCase()}-$${(args.address + args.length - 1).toString(16).toUpperCase()} (${args.kind})`,
      summary: args.reason,
      confidence: 0.9,
      status: "rejected",
      artifactIds: [args.artifactId],
      addressRange: { start: args.address, end: args.address + args.length - 1 },
      tags: ["segment-rejection"],
    });
    return { findingId: finding.id, analysisPath, segmentMatched };
  }

  // Bug 23 (Stage 2): clear a previously-set confirmed/rejected mark on a
  // segment. Strips confirmed/confirmedBy/rejected/rejectedReason from the
  // matching segment in *_analysis.json. No finding is created — clearing is
  // a UI affordance, not a knowledge claim. Idempotent: returns
  // segmentMatched=false if no matching segment.
  clearSegmentMark(args: {
    artifactId: string;
    address: number;
    length: number;
    kind: string;
  }): { analysisPath?: string; segmentMatched: boolean } | undefined {
    const artifact = this.listArtifacts().find((a) => a.id === args.artifactId);
    if (!artifact) return undefined;
    let analysisPath: string | undefined;
    let segmentMatched = false;
    const analysisArtifact = this.listArtifacts().find((a) =>
      a.path.endsWith("_analysis.json")
      && (a.sourceArtifactIds ?? []).includes(args.artifactId)
    );
    if (analysisArtifact && existsSync(analysisArtifact.path)) {
      try {
        const raw = JSON.parse(readFileSync(analysisArtifact.path, "utf8"));
        if (raw && typeof raw === "object" && Array.isArray((raw as { segments?: unknown[] }).segments)) {
          const segments = (raw as { segments: Array<Record<string, unknown> & { start: number; end: number; kind: string }> }).segments;
          const match = segments.find((s) =>
            s.start === args.address
            && s.end === args.address + args.length - 1
            && s.kind === args.kind
          );
          if (match) {
            delete match.confirmed;
            delete match.confirmedBy;
            delete match.rejected;
            delete match.rejectedReason;
            writeFileSync(analysisArtifact.path, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
            analysisPath = analysisArtifact.path;
            segmentMatched = true;
          }
        }
      } catch {
        // best effort
      }
    }
    return { analysisPath, segmentMatched };
  }

  // Spec 052: walk open auto-resolvable questions whose entityIds
  // intersect the just-saved finding. High-confidence matches
  // auto-close; low-confidence become resolution-pending.
  // Returns count summary so callers can surface it.
  resolveQuestionsForFinding(findingId: string, opts: { artifactId?: string } = {}): { autoResolved: number; pending: number } {
    const finding = this.records.getFinding(findingId);
    if (!finding) return { autoResolved: 0, pending: 0 };
    return this.resolveQuestionsAgainst(finding, this.questionResolutionContext(), opts);
  }

  /**
   * BUG-067 — what one question sweep needs, read ONCE: the questions a finding can
   * resolve (open / researching / resolution-pending, auto-resolvable, naming an entity)
   * and the project's resolve mode. The sweep used to re-read every question in the
   * project for every finding in it — 1755 × a full read on a real project.
   */
  private questionResolutionContext(): { questions: OpenQuestionRecord[]; proposeOnly: boolean } {
    const questions = this.listOpenQuestions().filter((q) =>
      (q.status === "open" || q.status === "researching" || q.status === "resolution-pending")
      && q.autoResolvable === true
      && q.entityIds.length > 0);
    return { questions, proposeOnly: this.getProjectProfile()?.questionAutoResolveMode === "propose-only" };
  }

  /** Spec 052 for one finding against a sweep's question set. A question it answers or
   *  proposes is updated in the set too, so the next finding sees it as the store would. */
  private resolveQuestionsAgainst(
    finding: FindingRecord,
    ctx: { questions: OpenQuestionRecord[]; proposeOnly: boolean },
    opts: { artifactId?: string },
  ): { autoResolved: number; pending: number } {
    const findingEntityIds = new Set(finding.entityIds);
    let autoResolved = 0;
    let pending = 0;
    for (const q of ctx.questions) {
      if (q.status !== "open" && q.status !== "researching" && q.status !== "resolution-pending") continue;
      // Spec 056 R27: artifact-scope. When set, skip questions not
      // linked to the same artifact.
      if (opts.artifactId && !q.artifactIds.includes(opts.artifactId)) continue;
      const overlaps = q.entityIds.some((id) => findingEntityIds.has(id));
      if (!overlaps) continue;
      const highConfidence =
        !ctx.proposeOnly
        && finding.confidence >= 0.85
        && finding.entityIds.length === 1
        && q.entityIds.length === 1;
      if (highConfidence) {
        this.saveOpenQuestion({
          id: q.id,
          kind: q.kind,
          title: q.title,
          status: "answered",
          answeredByFindingId: finding.id,
          answerSummary: finding.summary,
        });
        q.status = "answered";
        autoResolved += 1;
      } else if (q.status !== "resolution-pending") {
        this.saveOpenQuestion({
          id: q.id,
          kind: q.kind,
          title: q.title,
          status: "resolution-pending",
          answeredByFindingId: finding.id,
          answerSummary: finding.summary ? `Proposed: ${finding.summary}` : `Proposed by finding ${finding.id}`,
        });
        q.status = "resolution-pending";
        pending += 1;
      }
    }
    return { autoResolved, pending };
  }

  // Spec 052: phase-reached resolution. Called from
  // advanceArtifactPhase. Closes any auto-resolvable question whose
  // structured hint is satisfied.
  resolveQuestionsForPhase(artifactId: string, reachedPhase: number, preloaded?: OpenQuestionRecord[]): number {
    // A sweep hands in the one read it made (BUG-067); a question closed here is marked
    // in that list too, so the next artifact does not close it a second time.
    const questions = preloaded ?? this.listOpenQuestions();
    let closed = 0;
    for (const q of questions) {
      if (q.status !== "open" && q.status !== "researching") continue;
      const hint = q.autoResolveHint;
      if (!hint || typeof hint === "string") continue;
      if (hint.kind !== "phase-reached") continue;
      if (hint.artifactId !== artifactId) continue;
      if (reachedPhase < hint.phase) continue;
      this.saveOpenQuestion({
        id: q.id,
        kind: q.kind,
        title: q.title,
        status: "answered",
        answerSummary: `Auto-resolved: artifact ${artifactId} reached phase ${reachedPhase} (>= required ${hint.phase}).`,
      });
      q.status = "answered";
      closed += 1;
    }
    return closed;
  }

  // Spec 052: annotation-applied resolution. Called from the
  // annotation-save endpoint (Spec 051) or as a catch-up sweep.
  resolveQuestionsForAnnotation(artifactId: string, addresses: number[]): number {
    const questions = this.listOpenQuestions();
    let closed = 0;
    for (const q of questions) {
      if (q.status !== "open" && q.status !== "researching") continue;
      const hint = q.autoResolveHint;
      if (!hint || typeof hint === "string") continue;
      if (hint.kind !== "annotation-applied") continue;
      if (hint.artifactId !== artifactId) continue;
      if (hint.address !== undefined && !addresses.includes(hint.address)) continue;
      this.saveOpenQuestion({
        id: q.id,
        kind: q.kind,
        title: q.title,
        status: "answered",
        answerSummary: `Auto-resolved: annotations applied for ${artifactId}${hint.address !== undefined ? ` covering $${hint.address.toString(16).toUpperCase()}` : ""}.`,
      });
      closed += 1;
    }
    return closed;
  }

  // Spec 052: read-only proposal — what would the resolver do?
  proposeQuestionResolutions(): Array<{ questionId: string; questionTitle: string; reason: string; via?: string; confidence?: number }> {
    const out: Array<{ questionId: string; questionTitle: string; reason: string; via?: string; confidence?: number }> = [];
    const questions = this.listOpenQuestions();
    const findings = this.listFindings();
    const artifacts = this.listArtifacts();
    for (const q of questions) {
      if (q.status !== "open" && q.status !== "researching") continue;
      if (q.autoResolvable !== true) continue;
      // Pfad A: any finding whose entityIds overlap?
      const candidate = findings.find((f) => f.entityIds.some((id) => q.entityIds.includes(id)));
      if (candidate) {
        out.push({
          questionId: q.id,
          questionTitle: q.title,
          reason: `Finding "${candidate.title}" references shared entity`,
          via: candidate.id,
          confidence: candidate.confidence,
        });
        continue;
      }
      // Pfad B: phase-reached hint already satisfied?
      const hint = q.autoResolveHint;
      if (hint && typeof hint !== "string" && hint.kind === "phase-reached") {
        const a = artifacts.find((art) => art.id === hint.artifactId);
        if (a && (a.phase ?? 1) >= hint.phase) {
          out.push({
            questionId: q.id,
            questionTitle: q.title,
            reason: `Artifact ${hint.artifactId} already at phase ${a.phase} (>= ${hint.phase})`,
            via: hint.artifactId,
          });
        }
      }
    }
    return out;
  }

  // Spec 052: resolution-pending → answered (accept) or back to
  // open with rejection note (accept=false).
  confirmQuestionResolution(questionId: string, accept: boolean): OpenQuestionRecord | undefined {
    const all = this.listOpenQuestions();
    const q = all.find((item) => item.id === questionId);
    if (!q) return undefined;
    if (q.status !== "resolution-pending") return q; // no-op
    return this.saveOpenQuestion({
      id: q.id,
      kind: q.kind,
      title: q.title,
      status: accept ? "answered" : "open",
      answerSummary: accept ? q.answerSummary : `Auto-resolution rejected by user.`,
    });
  }

  // Spec 052: catch-up sweep. Re-runs Pfad A + B + C across all
  // open auto-resolvable questions. Called from agent_onboard.
  sweepQuestionResolutions(opts: { artifactId?: string } = {}): { autoResolved: number; pending: number; phaseClosed: number; scope: "project" | "artifact"; scopeArtifactId?: string } {
    // Spec 056 R27: artifact-scope. When opts.artifactId is set, only
    // walk findings linked to that artifact, and only resolve questions
    // similarly linked. Routines source is the same finding set, so it
    // also stays scoped — matches "scope BOTH" decision.
    const allFindings = this.listFindings();
    const findings = opts.artifactId
      ? allFindings.filter((f) => f.artifactIds.includes(opts.artifactId!))
      : allFindings;
    let autoResolved = 0;
    let pending = 0;
    // BUG-067: the questions are read once for the sweep, not once per finding; and
    // with none a finding could resolve, there is nothing to walk.
    const ctx = this.questionResolutionContext();
    if (ctx.questions.length > 0) {
      for (const f of findings) {
        const r = this.resolveQuestionsAgainst(f, ctx, { artifactId: opts.artifactId });
        autoResolved += r.autoResolved;
        pending += r.pending;
      }
    }
    let phaseClosed = 0;
    const artifacts = (opts.artifactId
      ? this.listArtifacts().filter((a) => a.id === opts.artifactId)
      : this.listArtifacts()).filter((a) => a.phase !== undefined);
    if (artifacts.length > 0) {
      const questions = this.listOpenQuestions();
      for (const a of artifacts) phaseClosed += this.resolveQuestionsForPhase(a.id, a.phase!, questions);
    }
    return {
      autoResolved,
      pending,
      phaseClosed,
      scope: opts.artifactId ? "artifact" : "project",
      scopeArtifactId: opts.artifactId,
    };
  }

  /**
   * Run the project's own build command (`profile.build`) and report how it ended. The command
   * is the project's — a line a user wrote for their shell — so it runs the way the pipeline's
   * steps do, here, in the one file allowed a shell. Nothing is parsed or rewritten.
   */
  runProfileBuild(): {
    command: string; cwd: string; exitCode: number; stdoutTail: string; stderrTail: string; durationMs: number; outputs: string[];
  } {
    const build = this.getProjectProfile()?.build;
    if (!build) throw new Error("the project profile has no build command (profile.build) — nothing to run");
    const cwd = build.cwd ? resolve(this.storage.paths.root, build.cwd) : this.storage.paths.root;
    const startedAt = Date.now();
    const result = spawnSync(build.command, { cwd, shell: true, encoding: "utf8" });
    return {
      command: build.command,
      cwd,
      exitCode: result.status ?? -1,
      stdoutTail: (result.stdout ?? "").slice(-2048),
      stderrTail: ((result.stderr ?? "") + (result.error ? String(result.error.message) : "")).slice(-2048),
      durationMs: Date.now() - startedAt,
      outputs: build.outputs ?? [],
    };
  }

  // Spec 032 follow-up: run a build pipeline end-to-end, executing
  // each step's command via child_process.spawnSync. Records per-step
  // exit code, stdout/stderr tails, actual output hashes, duration.
  // Returns the BuildRun. Stops at the first failed step unless
  // continueOnError is true.
  runBuildPipeline(pipelineId: string, opts: { continueOnError?: boolean } = {}): BuildRun {
    const pipeline = this.listBuildPipelines().find((p) => p.id === pipelineId);
    if (!pipeline) throw new Error(`pipeline ${pipelineId} not found`);
    const run = this.startBuildRun(pipelineId, "record");
    for (const step of pipeline.steps) {
      const startedAt = Date.now();
      const cwd = step.cwd ? resolve(this.storage.paths.root, step.cwd) : this.storage.paths.root;
      try {
        const result = spawnSync(step.command, { cwd, shell: true, encoding: "utf8" });
        const durationMs = Date.now() - startedAt;
        const stdoutTail = (result.stdout ?? "").slice(-2048);
        const stderrTail = (result.stderr ?? "").slice(-2048);
        const exitCode = result.status ?? -1;
        const actualOutputHashes: Record<string, string> = {};
        for (const outId of step.outputArtifactIds) {
          const out = this.listArtifacts().find((a) => a.id === outId);
          if (out && existsSync(out.path)) {
            const hash = sha256OfFile(out.path);
            if (hash) actualOutputHashes[outId] = hash;
          }
        }
        const status: "ok" | "failed" = exitCode === 0 ? "ok" : "failed";
        this.recordBuildStepResult(run.id, {
          stepId: step.id,
          status,
          exitCode,
          stdoutTail,
          stderrTail,
          actualOutputHashes,
          durationMs,
        });
        if (status === "failed" && !opts.continueOnError) break;
      } catch (error) {
        this.recordBuildStepResult(run.id, {
          stepId: step.id,
          status: "failed",
          stderrTail: error instanceof Error ? error.message : String(error),
          durationMs: Date.now() - startedAt,
        });
        if (!opts.continueOnError) break;
      }
    }
    const updated = this.listBuildRuns(pipelineId).find((r) => r.id === run.id);
    return updated ?? run;
  }

  // Spec 030 runtime scenarios.
  saveRuntimeScenario(input: Omit<RuntimeScenario, "id" | "createdAt" | "updatedAt"> & { id?: string }): RuntimeScenario {
    const store = this.storage.loadRuntimeScenarios();
    const timestamp = nowIso();
    const id = input.id ?? createId("scenario", input.title);
    const existing = store.items.find((item) => item.id === id);
    const scenario: RuntimeScenario = {
      ...input,
      id,
      tags: input.tags ?? existing?.tags ?? [],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.saveRuntimeScenarios({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, scenario),
    });
    return scenario;
  }

  listRuntimeScenarios(): RuntimeScenario[] {
    return this.storage.loadRuntimeScenarios().items.slice();
  }

  recordRuntimeEventSummary(input: Omit<RuntimeEventSummary, "runId" | "capturedAt"> & { runId?: string; capturedAt?: string }): RuntimeEventSummary {
    const store = this.storage.loadRuntimeEvents();
    const runId = input.runId ?? createId("run", input.scenarioId);
    const summary: RuntimeEventSummary = {
      ...input,
      runId,
      capturedAt: input.capturedAt ?? nowIso(),
    };
    const items = store.items.some((item) => item.runId === runId)
      ? store.items.map((item) => (item.runId === runId ? summary : item))
      : [...store.items, summary];
    this.storage.saveRuntimeEvents({
      ...store,
      updatedAt: nowIso(),
      items,
    });
    return summary;
  }

  listRuntimeEventSummaries(scenarioId?: string): RuntimeEventSummary[] {
    const items = this.storage.loadRuntimeEvents().items.slice().sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
    return scenarioId ? items.filter((item) => item.scenarioId === scenarioId) : items;
  }

  // Spec 030: diff two runs of the same scenario. baseline + candidate
  // run ids must exist; emits + persists a RuntimeDiff record.
  diffRuntimeRuns(baselineRunId: string, candidateRunId: string): RuntimeDiff | undefined {
    const events = this.storage.loadRuntimeEvents();
    const baseline = events.items.find((item) => item.runId === baselineRunId);
    const candidate = events.items.find((item) => item.runId === candidateRunId);
    if (!baseline || !candidate) return undefined;
    const keyOf = (e: RuntimeEvent): string => `${e.fileKey ?? "?"}|${e.trackSector?.track ?? ""}|${e.trackSector?.sector ?? ""}`;
    const baseMap = new Map<string, RuntimeEvent>();
    for (const e of baseline.events) baseMap.set(keyOf(e), e);
    const candMap = new Map<string, RuntimeEvent>();
    for (const e of candidate.events) candMap.set(keyOf(e), e);
    const missingLoads: RuntimeEvent[] = [];
    const extraLoads: RuntimeEvent[] = [];
    const diffDestination: RuntimeDiff["diffDestination"] = [];
    for (const [k, e] of baseMap.entries()) {
      const matchingCand = candMap.get(k);
      if (!matchingCand) {
        missingLoads.push(e);
      } else if (e.destinationStart !== undefined && matchingCand.destinationStart !== undefined && e.destinationStart !== matchingCand.destinationStart) {
        diffDestination.push({ key: k, baselineDest: e.destinationStart, candidateDest: matchingCand.destinationStart });
      }
    }
    for (const [k, e] of candMap.entries()) {
      if (!baseMap.has(k)) extraLoads.push(e);
    }
    const diffPayloadHash: RuntimeDiff["diffPayloadHash"] = [];
    for (const [k, baseHash] of Object.entries(baseline.hashes)) {
      const candHash = candidate.hashes[k];
      if (candHash !== undefined && candHash !== baseHash) {
        diffPayloadHash.push({ key: k, baselineHash: baseHash, candidateHash: candHash });
      }
    }
    const divergentPc: RuntimeDiff["divergentPc"] = [];
    const minLen = Math.min(baseline.events.length, candidate.events.length);
    for (let i = 0; i < minLen; i += 1) {
      const a = baseline.events[i];
      const b = candidate.events[i];
      if (a && b && a.pc !== b.pc) {
        divergentPc.push({ index: i, baselinePc: a.pc, candidatePc: b.pc });
        if (divergentPc.length >= 20) break;
      }
    }
    const diff: RuntimeDiff = {
      id: createId("diff", `${baselineRunId}-vs-${candidateRunId}`),
      baselineRunId,
      candidateRunId,
      scenarioId: baseline.scenarioId,
      capturedAt: nowIso(),
      missingLoads,
      extraLoads,
      diffPayloadHash,
      diffDestination,
      divergentPc,
    };
    const store = this.storage.loadRuntimeDiffs();
    const items = store.items.some((item) => item.id === diff.id)
      ? store.items.map((item) => (item.id === diff.id ? diff : item))
      : [...store.items, diff];
    this.storage.saveRuntimeDiffs({
      ...store,
      updatedAt: nowIso(),
      items,
    });
    return diff;
  }

  // Spec 037: set / clear payload-level disk hint.
  setPayloadDiskHint(payloadEntityId: string, hint?: "drive-code" | "protected" | "raw-unanalyzed" | "bad-crc" | "gap"): EntityRecord | undefined {
    const entity = this.records.getEntity(payloadEntityId);
    if (!entity) return undefined;
    return this.records.patchEntity(entity.id, { payloadDiskHint: hint });
  }

  // Spec 041: set artifact relevance tag.
  setArtifactRelevance(artifactId: string, relevance?: "loader" | "protection" | "save" | "kernal" | "asset" | "other"): ArtifactRecord | undefined {
    const store = this.storage.loadArtifacts();
    const artifact = store.items.find((item) => item.id === artifactId);
    if (!artifact) return undefined;
    const updated: ArtifactRecord = { ...artifact, relevance, updatedAt: nowIso() };
    this.storage.saveArtifacts({
      ...store,
      updatedAt: nowIso(),
      items: store.items.map((item) => (item.id === artifactId ? updated : item)),
    });
    return updated;
  }

  // Spec 041: auto-classifier — proposes relevance tags from
  // heuristics. Only suggests; the caller writes the chosen tag via
  // setArtifactRelevance.
  proposeArtifactRelevance(): Array<{ artifactId: string; title: string; current?: string; proposed: ArtifactRecord["relevance"]; reason: string }> {
    const out: Array<{ artifactId: string; title: string; current?: string; proposed: ArtifactRecord["relevance"]; reason: string }> = [];
    const artifacts = this.listArtifacts();
    const loaderEntries = this.listLoaderEntryPoints();
    const antiPatterns = this.listAntiPatterns();
    for (const artifact of artifacts) {
      let proposed: ArtifactRecord["relevance"] | undefined;
      let reason = "";
      const title = artifact.title.toLowerCase();
      if (loaderEntries.some((e) => e.artifactId === artifact.id)) {
        proposed = "loader";
        reason = "has declared loader-entrypoint";
      } else if (/boot|loader|sys|fastload/.test(title)) {
        proposed = "loader";
        reason = "title matches loader pattern";
      } else if (antiPatterns.some((a) => a.appliesTo?.toolName === artifact.id || a.title.toLowerCase().includes(artifact.title.toLowerCase()))) {
        proposed = "protection";
        reason = "anti-pattern referenced";
      } else if (/protect|copy|prot/.test(title)) {
        proposed = "protection";
        reason = "title matches protection pattern";
      } else if (/save|store|hi.?score|scoreboard/.test(title)) {
        proposed = "save";
        reason = "title matches save pattern";
      } else if ((artifact.loadContexts ?? []).some((c) => c.kind === "runtime" && c.address >= 0xe000)) {
        proposed = "kernal";
        reason = "load context targets KERNAL replacement range";
      } else if (/sprite|charset|font|level|map|asset|graphic/.test(title)) {
        proposed = "asset";
        reason = "title matches asset pattern";
      }
      if (proposed) {
        out.push({ artifactId: artifact.id, title: artifact.title, current: artifact.relevance, proposed, reason });
      }
    }
    return out;
  }

  // Spec 040: per-artifact quality metrics computed from
  // *_analysis.json (segment kinds + confidence) and the listing
  // (label naming ratio).
  computeQualityMetrics(analysisJsonPath: string, listingPath?: string): {
    bytesByKind: Record<string, number>;
    avgConfidence: number;
    largeUnknownCount: number;
    namedLabelRatio: number;
    qualityScore: number;
  } | undefined {
    if (!existsSync(analysisJsonPath)) return undefined;
    const profile = this.getProjectProfile();
    const largeUnknownThreshold = (profile as ProjectProfile & { qualityMetrics?: { largeUnknownThreshold?: number } } | undefined)?.qualityMetrics?.largeUnknownThreshold ?? 16;
    interface Seg { kind: string; start: number; end: number; score?: { confidence?: number } }
    let analysis: { segments?: Seg[] };
    try {
      analysis = JSON.parse(readFileSync(analysisJsonPath, "utf8")) as { segments?: Seg[] };
    } catch {
      return undefined;
    }
    const segments = analysis.segments ?? [];
    const bytesByKind: Record<string, number> = {};
    let confidenceSum = 0;
    let confidenceCount = 0;
    let largeUnknownCount = 0;
    for (const seg of segments) {
      const length = Math.max(0, (seg.end ?? 0) - (seg.start ?? 0) + 1);
      bytesByKind[seg.kind] = (bytesByKind[seg.kind] ?? 0) + length;
      const conf = seg.score?.confidence;
      if (typeof conf === "number") {
        confidenceSum += conf;
        confidenceCount += 1;
      }
      if (seg.kind === "unknown" && length > largeUnknownThreshold) {
        largeUnknownCount += 1;
      }
    }
    const avgConfidence = confidenceCount === 0 ? 0 : confidenceSum / confidenceCount;
    let namedLabelRatio = 1;
    if (listingPath && existsSync(listingPath)) {
      try {
        const text = readFileSync(listingPath, "utf8");
        const labelLines = text.split("\n").filter((line) => /^[A-Za-z_][A-Za-z0-9_]*:/.test(line));
        if (labelLines.length > 0) {
          const named = labelLines.filter((line) => !/^W[0-9A-F]{4}:/.test(line)).length;
          namedLabelRatio = named / labelLines.length;
        }
      } catch {
        // best effort
      }
    }
    const totalSegments = Math.max(1, segments.length);
    const qualityScore = avgConfidence * (1 - Math.min(1, (largeUnknownCount / totalSegments) * 5));
    return { bytesByKind, avgConfidence, largeUnknownCount, namedLabelRatio, qualityScore };
  }

  // Spec 034: advance an artifact to a target phase. Evidence string
  // is required when jumping more than one phase forward.
  advanceArtifactPhase(artifactId: string, toPhase: 1 | 2 | 3 | 4 | 5 | 6 | 7, evidence?: string): ArtifactRecord | undefined {
    const store = this.storage.loadArtifacts();
    const artifact = store.items.find((item) => item.id === artifactId);
    if (!artifact) return undefined;
    const current = artifact.phase ?? 1;
    if (toPhase < current) {
      throw new Error(`Cannot move artifact backward from phase ${current} to phase ${toPhase}.`);
    }
    if (toPhase - current > 1 && !evidence) {
      throw new Error(`Skipping more than one phase forward (${current} -> ${toPhase}) requires an evidence string.`);
    }
    // Spec 903 D5 — the one phase rule that always binds (not behind phaseGateStrict): a split
    // table found in confirmed code and never declared or rejected is what phase 5
    // ("annotations written, rebuild byte-identical") leaves unfinished.
    if (toPhase > 5) {
      const open = openObligationsFor(store.items, artifactId);
      if (open.length > 0) throw new PhaseGateRefusal(formatPhaseRefusal(artifact.title, toPhase, open));
    }
    const updated: ArtifactRecord = { ...artifact, phase: toPhase, updatedAt: nowIso() };
    this.storage.saveArtifacts({
      ...store,
      updatedAt: nowIso(),
      items: store.items.map((item) => (item.id === artifactId ? updated : item)),
    });
    this.appendTimelineEvent({
      kind: "artifact.phase-advanced",
      title: `Phase advanced: ${artifact.title} -> ${toPhase}`,
      artifactId,
      summary: evidence,
      payload: { from: current, to: toPhase },
    });
    // Spec 052: phase-reached question resolution.
    try {
      this.resolveQuestionsForPhase(artifactId, toPhase);
    } catch {
      // best effort
    }
    return updated;
  }

  // Spec 034: freeze an artifact at its current phase (cracker mode
  // for asset PRGs). Frozen artifacts skip propose_next and count as
  // "done" for completion math.
  freezeArtifactAtPhase(artifactId: string, reason: string): ArtifactRecord | undefined {
    const store = this.storage.loadArtifacts();
    const artifact = store.items.find((item) => item.id === artifactId);
    if (!artifact) return undefined;
    const updated: ArtifactRecord = {
      ...artifact,
      phaseFrozen: true,
      phaseFrozenReason: reason,
      updatedAt: nowIso(),
    };
    this.storage.saveArtifacts({
      ...store,
      updatedAt: nowIso(),
      items: store.items.map((item) => (item.id === artifactId ? updated : item)),
    });
    return updated;
  }

  // Spec 038: helper called by every NEXT-hint emitter (analyze_prg,
  // disasm_prg, etc.). Idempotent on
  // (producedByTool, artifactId, sha1(title)). Cascade-suppress: if
  // an open auto-task exists for the same producedByTool +
  // artifactId, close it before emitting the new one.
  emitNextStepTask(args: {
    producedByTool: string;
    artifactIds: string[];
    title: string;
    description?: string;
    autoCloseHint?: TaskRecord["autoCloseHint"];
    priority?: TaskRecord["priority"];
  }): TaskRecord {
    const { producedByTool, artifactIds, title } = args;
    const primaryArtifactId = artifactIds[0] ?? "";
    const titleHash = createHash("sha1").update(title).digest("hex").slice(0, 8);
    const id = `auto-task:${producedByTool}:${primaryArtifactId}:${titleHash}`.replace(/[^a-zA-Z0-9_:.-]+/g, "-").toLowerCase();
    // Cascade-suppress earlier auto-tasks from same producedByTool on
    // the same artifact whose hash differs.
    const store = this.storage.loadTasks();
    const cascadeTargets = store.items.filter((item) =>
      item.autoSuggested === true
      && item.producedByTool === producedByTool
      && item.id !== id
      && item.status !== "done"
      && item.status !== "wont_fix"
      && primaryArtifactId
      && item.artifactIds.includes(primaryArtifactId)
    );
    for (const target of cascadeTargets) {
      this.saveTask({
        id: target.id,
        kind: target.kind,
        title: target.title,
        status: "done",
      });
    }
    return this.saveTask({
      id,
      kind: "auto-suggested",
      title,
      description: args.description,
      priority: args.priority,
      artifactIds,
      producedByTool,
      autoSuggested: true,
      autoCloseHint: args.autoCloseHint,
    });
  }

  // Spec 038: walk auto-suggested tasks, evaluate autoCloseHint,
  // close those whose hint is satisfied. Returns counts.
  closeCompletedAutoTasks(): { closed: number; checked: number } {
    const store = this.storage.loadTasks();
    let checked = 0;
    let closed = 0;
    const allArtifacts = this.listArtifacts();
    for (const task of store.items) {
      if (task.autoSuggested !== true) continue;
      if (task.status === "done" || task.status === "wont_fix") continue;
      if (!task.autoCloseHint) continue;
      checked += 1;
      let satisfied = false;
      const hint = task.autoCloseHint;
      switch (hint.kind) {
        case "file-exists": {
          const fullPath = resolve(this.storage.paths.root, hint.path);
          satisfied = existsSync(fullPath);
          // Spec 914 P6 — a hint stored before the listing lookup names `<stem>_disasm.asm`. Whatever
          // dialect the project writes, that task is about the stem's LISTING, not about one spelling.
          if (!satisfied && /_disasm\.(asm|tas|tass)$/i.test(fullPath)) {
            const stem = fullPath.replace(/\.(asm|tas|tass)$/i, "");
            satisfied = ["asm", "tas", "tass"].some((ext) => existsSync(`${stem}.${ext}`));
          }
          break;
        }
        case "listing-exists": {
          // Spec 914 D3 — the task names the bytes, not a file: a project that writes 64tass
          // closes it on the .tas, one that writes KickAssembler on the .asm.
          satisfied = listingFor(this.storage.paths.root, { path: hint.source }, allArtifacts, this.storage.loadProject()?.preferredAssembler) !== undefined;
          break;
        }
        case "artifact-registered": {
          satisfied = allArtifacts.some((a) => a.role === hint.role);
          break;
        }
        case "phase-reached": {
          const target = allArtifacts.find((a) => a.id === hint.artifactId);
          satisfied = !!target && (target.phase ?? 1) >= hint.phase;
          break;
        }
      }
      if (satisfied) {
        this.saveTask({ id: task.id, kind: task.kind, title: task.title, status: "done" });
        closed += 1;
      }
    }
    return { closed, checked };
  }

  // Spec 022 / Bug 16: re-import analysis-run artifacts whose entities
  // are not yet back-linked. Idempotent. Called automatically by
  // agent_onboard so the audit no longer warns about unimported runs.
  autoImportUnimportedAnalysisRuns(): { imported: number; entities: number; findings: number; relations: number; flows: number; questions: number } {
    const candidates = this.listArtifacts().filter((a) => a.kind === "analysis-run" && a.role !== "tool-run-record");
    const linkedArtifactIds = new Set<string>();
    for (const e of this.listEntities()) {
      for (const aid of e.artifactIds ?? []) linkedArtifactIds.add(aid);
    }
    let imported = 0;
    let entities = 0;
    let findings = 0;
    let relations = 0;
    let flows = 0;
    let questions = 0;
    for (const candidate of candidates) {
      if (linkedArtifactIds.has(candidate.id)) continue;
      try {
        const r = this.importAnalysisArtifact(candidate.id);
        imported += 1;
        entities += r.importedEntityCount;
        findings += r.importedFindingCount;
        relations += r.importedRelationCount;
        flows += r.importedFlowCount;
        questions += r.importedOpenQuestionCount;
      } catch {
        // skip failing artifacts; they will surface in the audit
      }
    }
    return { imported, entities, findings, relations, flows, questions };
  }

  listArtifacts(): ArtifactRecord[] {
    return [...this.storage.loadArtifacts().items].sort((left, right) => left.title.localeCompare(right.title));
  }

  getArtifactById(artifactId: string): ArtifactRecord | undefined {
    return this.storage.loadArtifacts().items.find((artifact) => artifact.id === artifactId);
  }

  // ---- Spec 730 §7: artifact version groups (the "current best version" model) ----

  /** An artifact resolver for the subject rule, so a declared lineage can be followed. */
  private artifactLookup(): ArtifactLookup {
    const byId = new Map(this.storage.loadArtifacts().items.map((a) => [a.id, a] as const));
    return (id) => byId.get(id);
  }

  /** The subject an artifact belongs to, with its declared lineage followed. */
  subjectIdOf(artifact: ArtifactRecord): string {
    return subjectIdForArtifact(artifact, this.artifactLookup());
  }

  // The version groups, with a project written under the old subject identity
  // rewritten first. Every reader and writer of the store goes through here:
  // a group read under one key and written back under another is how a project
  // loses its history.
  private versionGroupsMigrated = false;

  private loadVersionGroups(): ArtifactVersionGroupStore {
    const store = this.storage.loadArtifactVersionGroups();
    if (this.versionGroupsMigrated || store.subjectIdentity === SUBJECT_IDENTITY_GENERATION) {
      this.versionGroupsMigrated = true;
      return store;
    }
    const ts = nowIso();
    const result = migrateSubjectIdentity(
      store.items,
      this.storage.loadArtifacts().items,
      ts,
      (subject) => createId("version-group", subject),
    );
    const next = this.storage.saveArtifactVersionGroups({
      ...store,
      subjectIdentity: SUBJECT_IDENTITY_GENERATION,
      updatedAt: ts,
      items: result.groups,
    });
    this.versionGroupsMigrated = true;
    if (result.rekeyed + result.split + result.joined > 0) {
      this.appendTimelineEvent({
        kind: "note",
        title: "Artifact version groups re-keyed to the located subject",
        summary: `${store.items.length} group(s) in, ${result.groups.length} out: ${result.rekeyed} re-keyed, ${result.split} split off a shared filename, ${result.joined} 64tass listing(s) folded in, ${result.unresolved} member(s) kept whose artifact row is gone.`,
      });
    }
    return next;
  }

  listArtifactVersionGroups(): ArtifactVersionGroup[] {
    return [...this.loadVersionGroups().items].sort((a, b) => a.subjectId.localeCompare(b.subjectId));
  }

  /**
   * BUG-060 defect 1 — take artifact rows back out of the store.
   *
   * Registration had no inverse. A caller that registered 2732 per-sector dumps on a
   * recommendation could move the glob to `intentional` afterwards and stop NEW
   * registrations, but the 2732 rows stayed, the next sync said "Files registered: 0",
   * and the project's coverage denominator was permanently two thirds wrong. A door
   * that can only be walked through one way is not a door.
   *
   * This removes ROWS, never files: the bytes on disk are untouched, which is the
   * whole point — they are a tool's output and the tool will read them again. It also
   * drops each removed row from its version group (and the group when it empties), so
   * the next reconciliation does not carry a member whose artifact is gone.
   *
   * It does NOT decide what may be removed. The caller does that (see
   * `unregisterProjectFiles`), because "is anything written about this row" is a
   * knowledge question and this method is the storage half.
   */
  /**
   * Repoint one artifact record at another path. The id never changes, so every
   * citation (findings, entities, relations, flows, questions, graph nodes — all
   * keyed by artifact id) and the lineage stay intact; same-path `versions[]` ride
   * along on the record. The only path-keyed store is a version group's `subjectId`
   * (a path stem); it is rewritten when it was derived from the old path.
   * Checks (file exists, inside the project, hash) are the caller's job.
   */
  moveArtifact(
    artifactId: string,
    newAbsPath: string,
    opts: { bytesChanged?: boolean } = {},
  ): ArtifactRecord {
    return withJsonStoreLock(this.storage.paths.knowledgeArtifacts, () => {
      const store = this.storage.loadArtifacts();
      const existing = store.items.find((item) => item.id === artifactId);
      if (!existing) throw new Error(`No artifact with id ${artifactId}.`);
      const timestamp = nowIso();
      const newHash = sha256OfFile(newAbsPath);
      let versions = existing.versions ?? [];
      if (opts.bytesChanged && existing.contentHash && newHash && existing.contentHash !== newHash
        && !versions.some((v) => v.contentHash === existing.contentHash)) {
        versions = [...versions, {
          contentHash: existing.contentHash,
          capturedAt: timestamp,
          note: "bytes changed while the file moved; prior bytes not snapshotted",
        }];
      }
      const oldStem = existing.relativePath.replace(/\.[^./]+$/, "");
      const moved = this.storage.buildArtifactRecord({
        ...existing,
        path: newAbsPath,
        contentHash: newHash ?? existing.contentHash,
        versions,
        createdAt: existing.createdAt,
        updatedAt: timestamp,
      });
      this.storage.saveArtifacts({ ...store, updatedAt: timestamp, items: upsertRecord(store.items, moved) });
      const newStem = moved.relativePath.replace(/\.[^./]+$/, "");
      const groups = this.storage.loadArtifactVersionGroups();
      if (groups.items.some((g) => g.subjectId === oldStem && g.versions.some((v) => v.artifactId === artifactId))) {
        this.storage.saveArtifactVersionGroups({
          ...groups,
          updatedAt: timestamp,
          items: groups.items.map((g) =>
            g.subjectId === oldStem && g.versions.some((v) => v.artifactId === artifactId)
              ? { ...g, subjectId: newStem, updatedAt: timestamp }
              : g),
        });
      }
      this.appendTimelineEvent({
        kind: "artifact.registered",
        title: `Artifact moved: ${existing.title}`,
        artifactId,
        summary: `${existing.relativePath} -> ${moved.relativePath}`,
      });
      return moved;
    });
  }

  removeArtifacts(artifactIds: string[]): number {
    const wanted = new Set(artifactIds);
    if (wanted.size === 0) return 0;
    return withJsonStoreLock(this.storage.paths.knowledgeArtifacts, () => {
      const store = this.storage.loadArtifacts();
      const keep = store.items.filter((item) => !wanted.has(item.id));
      const removed = store.items.length - keep.length;
      if (removed === 0) return 0;
      const timestamp = nowIso();
      this.storage.saveArtifacts({ ...store, updatedAt: timestamp, items: keep });
      const groups = this.storage.loadArtifactVersionGroups();
      const nextGroups = groups.items
        .map((group) => {
          const versions = group.versions.filter((v) => !wanted.has(v.artifactId));
          // A group whose CURRENT row went with the removal falls back to whatever is
          // left; an empty group is dropped below. `currentArtifactId` is required, so
          // it can never be left pointing at a row that is gone.
          if (!wanted.has(group.currentArtifactId)) return { ...group, versions, currentArtifactId: group.currentArtifactId };
          // The pin went with the row, so it goes too: the survivor is picked by the
          // same rank + tie rules the sync uses (on disk, preferred assembler), never
          // by a manual pin that no longer exists.
          const live = orderCandidatesBestFirst(versions
            .filter((v) => v.status !== "stale" && v.status !== "missing")
            .map((v) => keep.find((item) => item.id === v.artifactId))
            .filter((a): a is ArtifactRecord => a !== undefined)
            .map(rankCandidate));
          const currentArtifactId = bestCandidate(live, this.tieContext())?.artifact.id
            ?? versions[0]?.artifactId ?? group.currentArtifactId;
          return {
            ...group,
            versions: versions.map((v) => ({ ...v, status: v.status === "stale" || v.status === "missing" ? v.status : (v.artifactId === currentArtifactId ? "current" as const : "available" as const) })),
            currentArtifactId,
            currentSource: "auto" as const,
            needsDecision: undefined,
          };
        })
        .filter((group) => group.versions.length > 0);
      if (nextGroups.length !== groups.items.length
        || nextGroups.some((g, i) => g.versions.length !== groups.items[i]?.versions.length)) {
        this.storage.saveArtifactVersionGroups({ ...groups, updatedAt: timestamp, items: nextGroups });
      }
      this.appendTimelineEvent({
        kind: "note",
        title: `Artifact rows unregistered: ${removed}`,
        summary: `${removed} artifact row(s) removed from the store. The files on disk were not touched.`,
      });
      return removed;
    });
  }

  // Targeted read: the version group for ONE subject. Never dumps every group.
  getArtifactVersionGroup(subjectId: string): ArtifactVersionGroup | undefined {
    return this.loadVersionGroups().items.find((g) => g.subjectId === subjectId || g.id === subjectId);
  }

  // A bare filename stem is not a subject any more, and it may name several.
  // Resolving one is therefore an answer with a shape: exactly one subject, or
  // the list of subjects that carry that name — never one of them picked
  // silently, which is how `get_current_artifact("pl0")` used to hand back
  // another disk's listing.
  resolveSubjectRef(input: string): { subjectId: string; candidates: string[] } {
    if (this.getArtifactVersionGroup(input)) return { subjectId: input, candidates: [input] };
    const artifact = this.getArtifactById(input);
    if (artifact) {
      const subject = this.subjectIdOf(artifact);
      return { subjectId: subject, candidates: [subject] };
    }
    // A bare stem, or a subject nothing is grouped under yet: ask the artifacts.
    const lookup = this.artifactLookup();
    const wanted = input.toLowerCase();
    const candidates = new Set<string>();
    for (const a of this.listArtifacts()) {
      if (!isVersionedSourceArtifact(a)) continue;
      const subject = subjectIdForArtifact(a, lookup);
      if (subject === input) return { subjectId: input, candidates: [input] };
      if (subjectStemForArtifact(a).toLowerCase() === wanted) candidates.add(subject);
    }
    const list = [...candidates].sort();
    return { subjectId: list.length === 1 ? list[0]! : input, candidates: list };
  }

  // Targeted read: the current best artifact for one subject. Falls back to the
  // rank logic when no group exists yet (so resolvers always get an answer).
  getCurrentArtifactForSubject(subjectId: string): ArtifactRecord | undefined {
    const group = this.getArtifactVersionGroup(subjectId);
    if (group) {
      const current = this.getArtifactById(group.currentArtifactId);
      if (current) return current;
    }
    // Fallback: rank the source artifacts whose subjectId matches.
    const lookup = this.artifactLookup();
    const ranked = orderCandidatesBestFirst(
      this.listArtifacts()
        .filter((a) => isVersionedSourceArtifact(a) && subjectIdForArtifact(a, lookup) === subjectId)
        .map(rankCandidate),
    );
    return bestCandidate(ranked, this.tieContext())?.artifact;
  }

  private persistArtifactVersionGroup(group: ArtifactVersionGroup): ArtifactVersionGroup {
    const store = this.loadVersionGroups();
    const ts = nowIso();
    const next: ArtifactVersionGroup = { ...group, updatedAt: ts };
    this.storage.saveArtifactVersionGroups({
      ...store,
      updatedAt: ts,
      items: upsertRecord(store.items, next),
    });
    return next;
  }

  // Manual override (§7.2 "make current"): pins currentArtifactId and sets
  // currentSource="manual" so a later project_inventory_sync respects it. The
  // pinned member becomes status "current"; clears needsDecision.
  setCurrentArtifactVersion(subjectIdInput: string, artifactId: string): ArtifactVersionGroup {
    const artifact = this.getArtifactById(artifactId);
    if (!artifact) throw new Error(`Unknown artifact id: ${artifactId}`);
    // The artifact is the authority on which subject it belongs to. A caller
    // holding a bare stem (or a subject id from before the identity change)
    // pins the file it named, in the group that file is actually in.
    const ownSubject = this.subjectIdOf(artifact);
    const subjectId = this.getArtifactVersionGroup(subjectIdInput) === undefined ? ownSubject : subjectIdInput;
    let group = this.getArtifactVersionGroup(subjectId);
    const ts = nowIso();
    if (!group) {
      // Build a fresh group from the subject's source artifacts on the fly.
      group = this.computeArtifactVersionGroup(subjectId);
      if (!group) {
        const c = rankCandidate(artifact);
        group = {
          id: createId("version-group", subjectId),
          subjectId,
          currentArtifactId: artifactId,
          currentSource: "manual",
          versions: [memberFromCandidate(c, true)],
          createdAt: ts,
          updatedAt: ts,
        };
        return this.persistArtifactVersionGroup(group);
      }
    }
    const hasMember = group.versions.some((v) => v.artifactId === artifactId);
    const versions = (hasMember ? group.versions : [...group.versions, memberFromCandidate(rankCandidate(artifact), false)])
      .map((v) => ({ ...v, status: v.status === "stale" || v.status === "missing" ? v.status : (v.artifactId === artifactId ? "current" as const : "available" as const) }));
    // This call IS the answer the question asked for — close it. It stayed open before,
    // so the remedy the tool recommended never removed the item it was recommended for.
    this.closeVersionDecisionQuestion(subjectId, `answered by set_current_artifact_version(${artifactId})`);
    return this.persistArtifactVersionGroup({
      ...group,
      currentArtifactId: artifactId,
      currentSource: "manual",
      needsDecision: undefined,
      versions,
    });
  }

  // §7.2 "mark stale": demote a version. If it was current, re-resolve the best
  // remaining auto candidate UNLESS a manual pin already exists elsewhere.
  markArtifactVersionStatus(subjectId: string, artifactId: string, status: "stale" | "missing"): ArtifactVersionGroup {
    const group = this.getArtifactVersionGroup(subjectId);
    if (!group) throw new Error(`No version group for subject: ${subjectId}`);
    const versions = group.versions.map((v) => (v.artifactId === artifactId ? { ...v, status } : v));
    let currentArtifactId = group.currentArtifactId;
    let currentSource = group.currentSource;
    if (group.currentArtifactId === artifactId) {
      // Pick the best non-stale/non-missing member as the new current (auto).
      const candidates = versions
        .filter((v) => v.status !== "stale" && v.status !== "missing")
        .sort((a, b) => b.rank - a.rank || a.artifactId.localeCompare(b.artifactId));
      if (candidates[0]) {
        currentArtifactId = candidates[0].artifactId;
        currentSource = "auto";
      }
    }
    const withCurrent = versions.map((v) => ({
      ...v,
      status: v.status === "stale" || v.status === "missing" ? v.status : (v.artifactId === currentArtifactId ? "current" as const : "available" as const),
    }));
    return this.persistArtifactVersionGroup({ ...group, currentArtifactId, currentSource, versions: withCurrent });
  }

  // What the tie rules need from the project: which candidates exist on disk and
  // the preferred assembler the project states.
  private tieContext(): TieContext {
    const root = this.storage.paths.root;
    let byId: Map<string, ArtifactRecord> | undefined;
    return {
      onDisk: (c) => existsSync(resolve(root, c.artifact.path)),
      preferredAssembler: this.storage.loadProject()?.preferredAssembler,
      // Spec 914 D2 — per file beats per project: the dialect set on the bytes a listing came from.
      preferredFor: (c) => {
        byId ??= new Map(this.listArtifacts().map((a) => [a.id, a]));
        for (const sid of c.artifact.sourceArtifactIds ?? []) {
          const dialect = byId.get(sid)?.assembler;
          if (dialect) return dialect;
        }
        return undefined;
      },
    };
  }

  // Build (but do NOT persist) the version group a subject WOULD have from the
  // current artifact set. Used by setCurrent (fresh group) and by sync.
  computeArtifactVersionGroup(subjectId: string): ArtifactVersionGroup | undefined {
    const lookup = this.artifactLookup();
    const ranked = orderCandidatesBestFirst(
      this.listArtifacts()
        .filter((a) => isVersionedSourceArtifact(a) && subjectIdForArtifact(a, lookup) === subjectId)
        .map(rankCandidate),
    );
    if (ranked.length === 0) return undefined;
    const ts = nowIso();
    // The same rule the reconciliation uses: a tie the rules settle picks the
    // stated winner, not whatever happened to sort first.
    const tieCtx = this.tieContext();
    const currentId = bestCandidate(ranked, tieCtx)!.artifact.id;
    return {
      id: createId("version-group", subjectId),
      subjectId,
      currentArtifactId: currentId,
      currentSource: "auto",
      // Same rule as the reconciliation: a tie the rules settle is not a decision.
      needsDecision: classifyTopRankTie(ranked, tieCtx).kind === "decision" ? true : undefined,
      versions: ranked.map((c) => memberFromCandidate(c, c.artifact.id === currentId)),
      createdAt: ts,
      updatedAt: ts,
    };
  }

  // §7.3 — conservative version-group reconciliation run by project_inventory_sync.
  // For every subject that has versioned source artifacts:
  //   - create a group when none exists (auto current = top rank);
  //   - refresh the version member list always (new files become visible);
  //   - re-pick the auto current ONLY when currentSource != "manual";
  //   - never overwrite a manual current;
  //   - on a rank tie, apply the rules in `classifyTopRankTie` first; only a tie
  //     that survives them (a hand-authored source against another) is a decision,
  //     and gets needsDecision + a question.
  // Returns counts for the sync report. Never deletes files.
  //
  // The questions are also CAPPED and CLOSED. One run raised 220 of them, and nothing
  // in the repo ever closed one — not even `set_current_artifact_version`, which is the
  // call the question tells you to make. Past VERSION_TIE_QUESTION_CAP genuine ties,
  // the run files ONE question about the class instead of one per subject, because
  // "220 subjects tie" is one fact, not 220; and every subject that stops tying has its
  // question answered in the same pass.
  // Spec 730.3 fix — async + cooperatively scheduled. The per-subject loop does
  // one disk write (persistArtifactVersionGroup) per versioned subject; on a
  // large project that is the single biggest synchronous span (~1.7s) and would
  // block the MCP stdio transport. Yield to the event loop every few subjects so
  // the transport stays serviced. Only caller is project_inventory_sync (async).
  async reconcileArtifactVersionGroups(): Promise<ArtifactVersionReconciliation> {
    const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));
    const lookup = this.artifactLookup();
    const bySubject = new Map<string, ReturnType<typeof rankCandidate>[]>();
    for (const a of this.listArtifacts()) {
      if (!isVersionedSourceArtifact(a)) continue;
      const subject = subjectIdForArtifact(a, lookup);
      const list = bySubject.get(subject) ?? [];
      list.push(rankCandidate(a));
      bySubject.set(subject, list);
    }
    let created = 0;
    let updated = 0;
    let subjectsProcessed = 0;
    // Subjects whose tie the rules settled, and subjects that still owe an answer.
    const autoResolved: Array<{ subject: string; rule: TieResolutionRule; reason: string }> = [];
    const decisions: Array<{ subject: string; ordered: ReturnType<typeof rankCandidate>[] }> = [];
    const settled: string[] = [];
    const tieCtx = this.tieContext();
    for (const [subject, cands] of bySubject) {
      // Yield every 20 subjects (~150ms chunks) so the loop never blocks long.
      if (++subjectsProcessed % 20 === 0) await breathe();
      const ordered = orderCandidatesBestFirst(cands);
      const existing = this.getArtifactVersionGroup(subject);
      const verdict = classifyTopRankTie(ordered, tieCtx);
      const tied = verdict.kind === "decision";
      // A tie the rules settled picks a stated winner rather than whatever sorted first.
      const ruledWinnerId = verdict.kind === "resolved" ? verdict.winner.artifact.id : undefined;
      if (verdict.kind === "resolved") autoResolved.push({ subject, rule: verdict.rule, reason: verdict.reason });
      const ts = nowIso();
      if (!existing) {
        const currentId = ruledWinnerId ?? ordered[0]!.artifact.id;
        this.persistArtifactVersionGroup({
          id: createId("version-group", subject),
          subjectId: subject,
          currentArtifactId: currentId,
          currentSource: "auto",
          needsDecision: tied ? true : undefined,
          versions: ordered.map((c) => memberFromCandidate(c, c.artifact.id === currentId)),
          createdAt: ts,
          updatedAt: ts,
        });
        created += 1;
        if (tied) decisions.push({ subject, ordered });
        continue;
      }
      // Preserve existing per-member stale/missing status across the refresh — BUT
      // (BUG-033) CLEAR it when the file has REAPPEARED on disk (a regenerated /
      // byte-identical rebuild after a clean-restart `mark_artifact_version_stale`):
      // a present file is `available`, not sticky-missing.
      const priorStatus = new Map(existing.versions.map((v) => [v.artifactId, v.status]));
      const vroot = this.storage.paths.root;
      const effPrior = (c: typeof ordered[number]): ArtifactVersionMember["status"] | undefined => {
        const p = priorStatus.get(c.artifact.id);
        if ((p === "stale" || p === "missing") && existsSync(resolve(vroot, c.artifact.path))) return undefined; // reappeared
        return p;
      };
      const isAvail = (c: typeof ordered[number]) => { const p = effPrior(c); return p !== "stale" && p !== "missing"; };
      const isManual = existing.currentSource === "manual";
      // Auto current = best AVAILABLE candidate, PREFERRING a primary listing over a
      // `related` companion (BUG-033: a `.sym` must never auto-win over the `.asm`/
      // `.tas`). Fall to a related one only when no primary is available.
      const ruledWinner = ruledWinnerId !== undefined
        ? ordered.find((c) => c.artifact.id === ruledWinnerId && isAvail(c) && c.role !== "related")
        : undefined;
      const autoTop = ruledWinner
        ?? ordered.find((c) => isAvail(c) && c.role !== "related")
        ?? ordered.find((c) => isAvail(c));
      const currentId = isManual && this.getArtifactById(existing.currentArtifactId)
        ? existing.currentArtifactId
        : (autoTop?.artifact.id ?? existing.currentArtifactId);
      const versions = ordered.map((c) => {
        const prior = effPrior(c);
        const status: ArtifactVersionMember["status"] = prior === "stale" || prior === "missing"
          ? prior
          : (c.artifact.id === currentId ? "current" : "available");
        return { ...memberFromCandidate(c, false), status };
      });
      // needsDecision only when NOT manually pinned and a real tie remains.
      const needsDecision = !isManual && tied ? true : undefined;
      this.persistArtifactVersionGroup({
        ...existing,
        currentArtifactId: currentId,
        currentSource: isManual ? "manual" : "auto",
        needsDecision,
        versions,
      });
      updated += 1;
      if (needsDecision) decisions.push({ subject, ordered });
      else if (existing.needsDecision) settled.push(subject);
    }
    this.fileVersionDecisionQuestions(decisions, settled);
    return {
      created,
      updated,
      needsDecision: decisions.length,
      autoResolved: autoResolved.length,
      autoResolvedSample: autoResolved.slice(0, 3).map((r) => `${r.subject}: ${r.reason}`),
      questionsFiled: decisions.length === 0
        ? 0
        : (decisions.length <= VERSION_TIE_QUESTION_CAP ? decisions.length : 1),
    };
  }

  // File the questions for the ties that survived the rules — and close the ones that
  // no longer apply. Nothing in the repo closed a version-decision question before, so
  // every one ever raised stayed open for the life of the project even after the
  // decision was made.
  private fileVersionDecisionQuestions(
    decisions: Array<{ subject: string; ordered: ReturnType<typeof rankCandidate>[] }>,
    settled: string[],
  ): void {
    for (const subject of settled) this.closeVersionDecisionQuestion(subject, "the tie no longer stands");
    if (decisions.length === 0) {
      this.closeClassVersionDecisionQuestion();
      return;
    }
    if (decisions.length <= VERSION_TIE_QUESTION_CAP) {
      this.closeClassVersionDecisionQuestion();
      for (const d of decisions) this.openVersionDecisionQuestion(d.subject, d.ordered);
      return;
    }
    // Too many to ask one by one. Ask the class once and name the shape, so a project's
    // real open questions are not buried under a list of identical ones.
    for (const d of decisions) this.closeVersionDecisionQuestion(d.subject, "folded into the class question");
    const sample = decisions.slice(0, 5).map((d) => d.subject);
    const existing = this.listOpenQuestions({ status: "open" })
      .find((q) => q.kind === "version-decision" && q.title === VERSION_TIE_CLASS_TITLE);
    this.saveOpenQuestion({
      id: existing?.id ?? createId("question", "version-decision-class"),
      kind: "version-decision",
      title: VERSION_TIE_CLASS_TITLE,
      description: `${decisions.length} subjects have two or more hand-authored sources at the same rank, so the sync will not guess any of them. This is one question about all of them, not one per subject. Settle a subject with set_current_artifact_version(subject_id=…, artifact_id=…); list the candidates with list_artifact_versions(subject_id=…). Subjects (first ${sample.length} of ${decisions.length}): ${sample.join(", ")}.`,
      status: "open",
      priority: "low",
      source: "static-analysis",
      artifactIds: [],
    });
  }

  private closeVersionDecisionQuestion(subject: string, why: string): void {
    for (const q of this.listOpenQuestions({ status: "open" })) {
      if (q.kind !== "version-decision") continue;
      if (!q.title.includes(`"${subject}"`)) continue;
      this.saveOpenQuestion({
        id: q.id,
        kind: q.kind,
        title: q.title,
        description: q.description,
        status: "answered",
        answerSummary: `Closed by project_inventory_sync: ${why}.`,
      });
    }
  }

  private closeClassVersionDecisionQuestion(): void {
    for (const q of this.listOpenQuestions({ status: "open" })) {
      if (q.kind !== "version-decision" || q.title !== VERSION_TIE_CLASS_TITLE) continue;
      this.saveOpenQuestion({
        id: q.id,
        kind: q.kind,
        title: q.title,
        description: q.description,
        status: "answered",
        answerSummary: "Closed by project_inventory_sync: no subject ties on rank any more.",
      });
    }
  }

  private openVersionDecisionQuestion(subject: string, ordered: ReturnType<typeof rankCandidate>[]): void {
    // One question per subject, not one per sync.
    //
    // `createId` appends a timestamp AND a random suffix — deliberately, so two ids made
    // in the same millisecond cannot collide — which means passing it a "deterministic"
    // key here never deduplicated anything. Every inventory sync filed the question again.
    // A real trial project ended with 13 open questions of which 11 were this, "04_i" and
    // "02_a" four times each, burying the two that were actually about the game; the
    // session reading it back called them "Auto-Rauschen" and had to dig for the real ones.
    //
    // An open question already asking this about this subject IS the question. Reuse it.
    const existing = this.listOpenQuestions({ status: "open" })
      .find((q) => q.kind === "version-decision" && q.title.includes(`"${subject}"`));

    const tiedNames = ordered
      .filter((c) => c.rank === ordered[0]!.rank)
      .map((c) => c.artifact.relativePath ?? c.artifact.title)
      .slice(0, 4);
    this.saveOpenQuestion({
      id: existing?.id ?? createId("question", `version-decision-${subject}`),
      kind: "version-decision",
      title: `Which source is the current version for "${subject}"?`,
      description: `Two or more hand-authored sources tie on rank for this subject, so the sync will not guess. Settle it with set_current_artifact_version(subject_id="${subject}", artifact_id=…); list the candidates with list_artifact_versions(subject_id="${subject}"). Candidates: ${tiedNames.join(", ")}.`,
      status: "open",
      priority: "medium",
      source: "static-analysis",
      artifactIds: ordered.filter((c) => c.rank === ordered[0]!.rank).map((c) => c.artifact.id),
    });
  }

  saveEntity(input: SaveEntityInput) {
    // Spec 822.2 — the graph: a record tagged by a deterministic importer lands in
    // the generated layer, everything else is a door write into the human layer.
    // Payload identity (Spec 060 / Bug 31 / Bug 33) and the internal flag (Spec 058)
    // are decided in the record layer.
    const entity = this.records.saveEntity(input);
    this.appendTimelineEvent({
      kind: "entity.saved",
      title: `Entity saved: ${entity.name}`,
      entityId: entity.id,
      summary: entity.kind,
    });
    return entity;
  }

  listEntities(filters?: { kind?: string; status?: string; artifactId?: string }): EntityRecord[] {
    return this.records.listEntities(filters)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  /** One entity by graph id, folded-prose id or legacy / caller alias (Spec 822.2). */
  getEntity(ref: string | undefined): EntityRecord | undefined {
    return this.records.getEntity(ref);
  }

  /** Spec 752 L1 — does this finding cite a backing EXTRACT artifact (the
   *  extracted bytes / its disasm / analysis), directly or via its payload? */
  private findingHasBackingExtract(finding: Pick<FindingRecord, "artifactIds" | "evidence" | "payloadId">): boolean {
    const EXTRACT_KINDS = new Set(["analysis-run", "generated-source", "prg", "listing"]);
    const EXTRACT_ROLES = new Set(["analysis-json", "disasm", "prg-analysis", "kickassembler-source", "64tass-source"]);
    const artifacts = this.storage.loadArtifacts().items;
    const isExtract = (id: string | undefined): boolean => {
      if (id === undefined) return false;
      const a = artifacts.find((x) => x.id === id);
      return a !== undefined && (EXTRACT_KINDS.has(a.kind) || (a.role !== undefined && EXTRACT_ROLES.has(a.role)));
    };
    // Direct: an artifact the finding cites is an extract.
    for (const id of finding.artifactIds) if (isExtract(id)) return true;
    for (const e of finding.evidence) if (isExtract(e.artifactId)) return true;
    // Indirect: the finding's payload entity is itself backed by an extract —
    // its disasm/asm, or an extract-KIND source (a d64/manifest source does NOT
    // count: the disk image is not the payload's extract).
    if (finding.payloadId !== undefined) {
      const ent = this.records.getEntity(finding.payloadId)
        ?? this.records.listEntities().find((e) => e.payloadId === finding.payloadId);
      if (ent) {
        if ((ent.payloadAsmArtifactIds ?? []).some((id) => isExtract(id))) return true;
        if (isExtract(ent.payloadSourceArtifactId) || isExtract(ent.artifactIds?.[0])) return true;
      }
    }
    return false;
  }

  saveFinding(input: SaveFindingInput): FindingRecord {
    const existing = input.id ? this.records.getFinding(input.id) : undefined;
    const merged = {
      evidence: input.evidence ?? existing?.evidence ?? [],
      artifactIds: uniqueStrings(input.artifactIds ?? existing?.artifactIds),
      payloadId: input.payloadId ?? existing?.payloadId,
      addressRange: input.addressRange === null ? undefined : input.addressRange ?? existing?.addressRange,
    };
    let tags = uniqueStrings(input.tags ?? existing?.tags);
    // Spec 752 L1 — extract-backing. A finding about a file/payload MUST cite a
    // backing extract artifact (the extracted bytes / its listing /
    // _analysis.json). Soft: tag `ungrounded` + a timeline event; NEVER throw —
    // auto-producers (importAnalysisKnowledge) already cite the analysis artifact
    // so they pass. A trace runId+cycle or a heuristic does not count.
    const filePayloadScoped = merged.payloadId !== undefined
      || (merged.addressRange !== undefined
        && tags.some((t) => t === "routine" || t === "segment-classification" || t === "annotation"));
    if (filePayloadScoped && !this.findingHasBackingExtract(merged)) {
      if (!tags.includes("ungrounded")) tags = [...tags, "ungrounded"];
    } else if (tags.includes("ungrounded")) {
      tags = tags.filter((t) => t !== "ungrounded"); // re-grounded on re-save
    }
    // Spec 822.2 — the graph: importer-tagged findings become claims / generated
    // prose, a `claim:` id updates that claim's status, everything else is a
    // `finding:<kind>` annotation in the human layer (D3).
    const finding = this.records.saveFinding({ ...input, tags });
    this.appendTimelineEvent({
      kind: "finding.saved",
      title: `Finding saved: ${finding.title}`,
      findingId: finding.id,
      summary: finding.kind,
    });
    if (finding.tags.includes("ungrounded")) {
      this.appendTimelineEvent({
        kind: "note",
        title: `Ungrounded finding (L1): ${finding.title}`,
        findingId: finding.id,
        summary: "No backing extract artifact — cite the listing / _analysis.json via artifact_ids. A trace anchor or heuristic is not grounding.",
      });
    }
    // Spec 052: in-band auto-resolution. Walk auto-resolvable
    // questions sharing entityIds with this finding.
    try {
      this.resolveQuestionsForFinding(finding.id);
    } catch {
      // best effort
    }
    return finding;
  }

  // Bug 29: backfill addressRange on existing open questions. Source
  // priority: linked finding's addressRange first, else evidence[0].
  // Idempotent; after Spec 822.2 a question anchored to a node already
  // answers with the node's address, so this only touches the rest.
  backfillQuestionAddressRanges(): number {
    const findings = this.listFindings();
    const findingsById = new Map(findings.map((f) => [f.id, f]));
    let updated = 0;
    for (const q of this.records.listOpenQuestions()) {
      if (q.addressRange) continue;
      let range: { start: number; end: number; bank?: number; label?: string } | undefined;
      for (const fid of q.findingIds) {
        const f = findingsById.get(fid);
        if (f?.addressRange) { range = f.addressRange; break; }
      }
      if (!range) {
        range = q.evidence?.find((e) => e.addressRange)?.addressRange;
      }
      if (!range) continue;
      updated += 1;
      this.records.saveOpenQuestion({ id: q.id, kind: q.kind, title: q.title, addressRange: range });
    }
    return updated;
  }

  // Bug 28: backfill top-level addressRange on existing findings whose
  // evidence[0] carries one but the top-level slot is empty. Claims answer
  // with their node's address already (Spec 822.2), so only prose findings
  // are touched. Idempotent. Returns count updated.
  backfillFindingAddressRanges(): number {
    let updated = 0;
    for (const f of this.records.listFindings()) {
      if (f.addressRange || f.id.startsWith("claim:")) continue;
      const fromEvidence = f.evidence?.find((e) => e.addressRange)?.addressRange;
      if (!fromEvidence) continue;
      updated += 1;
      this.records.saveFinding({ id: f.id, kind: f.kind, title: f.title, addressRange: fromEvidence });
    }
    return updated;
  }

  // Spec 055: bulk delete by id. Returns count removed.
  removeFindingsById(ids: string[]): number {
    return this.records.removeFindings(ids);
  }

  listFindings(filters?: { kind?: string; status?: string; entityId?: string }): FindingRecord[] {
    return this.records.listFindings(filters)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  linkEntities(input: LinkEntitiesInput): RelationRecord {
    // Spec 822.2 — a human edge (or, importer-tagged, a generated one); both
    // endpoints resolve to graph nodes (a legacy / caller alias through the ledger).
    const relation = this.records.saveRelation(input);
    this.appendTimelineEvent({
      kind: "relation.saved",
      title: `Relation saved: ${relation.title}`,
      relationId: relation.id,
      summary: `${relation.sourceEntityId} -> ${relation.targetEntityId}`,
    });
    return relation;
  }

  listRelations(filters?: { kind?: string; entityId?: string; artifactId?: string }): RelationRecord[] {
    return this.records.listRelations(filters)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  saveFlow(input: SaveFlowInput): FlowRecord {
    const store = this.storage.loadFlows();
    const timestamp = nowIso();
    const existing = input.id ? store.items.find((item) => item.id === input.id) : undefined;
    const flow: FlowRecord = {
      id: input.id ?? existing?.id ?? createId("flow", input.title),
      kind: input.kind,
      title: input.title,
      summary: input.summary,
      status: input.status ?? existing?.status ?? "active",
      confidence: input.confidence ?? existing?.confidence ?? 0.5,
      evidence: input.evidence ?? existing?.evidence ?? [],
      entityIds: uniqueStrings(input.entityIds ?? existing?.entityIds),
      artifactIds: uniqueStrings(input.artifactIds ?? existing?.artifactIds),
      nodes: input.nodes ?? existing?.nodes ?? [],
      edges: input.edges ?? existing?.edges ?? [],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.storage.saveFlows({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, flow),
    });
    this.appendTimelineEvent({
      kind: "flow.saved",
      title: `Flow saved: ${flow.title}`,
      flowId: flow.id,
      summary: `${flow.nodes.length} nodes / ${flow.edges.length} edges`,
    });
    return flow;
  }

  listFlows(filters?: { kind?: string; entityId?: string; artifactId?: string }): FlowRecord[] {
    return this.storage.loadFlows().items
      .filter((flow) => !filters?.kind || flow.kind === filters.kind)
      .filter((flow) => !filters?.entityId || flow.entityIds.includes(filters.entityId))
      .filter((flow) => !filters?.artifactId || flow.artifactIds.includes(filters.artifactId))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  saveTask(input: SaveTaskInput): TaskRecord {
    const store = this.storage.loadTasks();
    const timestamp = nowIso();
    const existing = input.id ? store.items.find((item) => item.id === input.id) : undefined;
    const task: TaskRecord = {
      id: input.id ?? existing?.id ?? createId("task", input.title),
      kind: input.kind,
      title: input.title,
      description: input.description,
      status: input.status ?? existing?.status ?? "open",
      priority: input.priority ?? existing?.priority ?? "medium",
      confidence: input.confidence ?? existing?.confidence ?? 0.5,
      evidence: input.evidence ?? existing?.evidence ?? [],
      entityIds: uniqueStrings(input.entityIds ?? existing?.entityIds),
      artifactIds: uniqueStrings(input.artifactIds ?? existing?.artifactIds),
      questionIds: uniqueStrings(input.questionIds ?? existing?.questionIds),
      producedByTool: input.producedByTool ?? existing?.producedByTool,
      autoSuggested: input.autoSuggested ?? existing?.autoSuggested,
      autoCloseHint: input.autoCloseHint ?? existing?.autoCloseHint,
      agentKind: input.agentKind ?? existing?.agentKind,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
      completedAt: input.status === "done" ? timestamp : existing?.completedAt,
    };
    this.storage.saveTasks({
      ...store,
      updatedAt: timestamp,
      items: upsertRecord(store.items, task),
    });
    this.appendTimelineEvent({
      kind: "task.saved",
      title: `Task saved: ${task.title}`,
      taskId: task.id,
      summary: task.status,
    });
    return task;
  }

  listTasks(filters?: { status?: string; priority?: string; entityId?: string; questionId?: string }): TaskRecord[] {
    return this.storage.loadTasks().items
      .filter((task) => !filters?.status || task.status === filters.status)
      .filter((task) => !filters?.priority || task.priority === filters.priority)
      .filter((task) => !filters?.entityId || task.entityIds.includes(filters.entityId))
      .filter((task) => !filters?.questionId || task.questionIds.includes(filters.questionId))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  updateTaskStatus(taskId: string, status: TaskStatus): TaskRecord {
    const existing = this.storage.loadTasks().items.find((task) => task.id === taskId);
    if (!existing) {
      throw new Error(`Unknown task id: ${taskId}`);
    }
    const task = this.saveTask({
      ...existing,
      status,
    });
    this.appendTimelineEvent({
      kind: "task.status.updated",
      title: `Task status updated: ${task.title}`,
      taskId: task.id,
      summary: status,
    });
    return task;
  }

  saveOpenQuestion(input: SaveOpenQuestionInput): OpenQuestionRecord {
    // Spec 822.2 — the `questions` table through the door. A door write is a
    // human-layer row whatever its `source` says (D3); only the importers'
    // heuristic prompts fold into claims.validation, and they never come here.
    const question = this.records.saveOpenQuestion({
      ...input,
      autoResolveHint: input.autoResolveHint as OpenQuestionRecord["autoResolveHint"],
    });
    this.appendTimelineEvent({
      kind: "question.saved",
      title: `Question saved: ${question.title}`,
      questionId: question.id,
      summary: question.status,
    });
    return question;
  }

  listOpenQuestions(filters?: { status?: string; priority?: string; entityId?: string; findingId?: string; excludeHeuristic?: boolean }): OpenQuestionRecord[] {
    return this.records.listOpenQuestions({ status: filters?.status, priority: filters?.priority, entityId: filters?.entityId, findingId: filters?.findingId })
      // Spec 748.2 (BUG-032): de-rot the default surface — drop heuristic
      // validation prompts so the real questions are visible. (After Spec 822.2 the
      // importers' prompts are claim validation state, not rows; a heuristic-tagged
      // question can only be one saved through the door.)
      .filter((question) => !filters?.excludeHeuristic || !isHeuristicQuestion(question))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  // --- Spec 754 §3.3f (Block F) — user labels (canonical addr→name store) ---
  // Spec 822.2: a user label IS a human node name (attrs.legacy_kind =
  // 'label-override'); the monitor's addr→name resolution reads the graph.

  /** Create/replace a user label. A second label at the same start address
   *  replaces the first (re-labelling): the human row at that address. */
  saveUserLabel(input: {
    id?: string;
    label: string;
    address?: number;
    addressRange?: { start: number; end: number; bank?: number; label?: string };
    note?: string;
    targetKind?: UserLabelOverride["targetKind"];
    targetId?: string;
  }): UserLabelOverride {
    return this.records.saveUserLabel(input);
  }

  /** All user labels, sorted by address. */
  listUserLabels(): UserLabelOverride[] {
    return this.records.listUserLabels()
      .slice()
      .sort((a, b) => (a.addressRange?.start ?? 0) - (b.addressRange?.start ?? 0));
  }

  /** Remove a user label by id, exact name, or `$addr`/`addr` (hex). */
  removeUserLabel(key: string): UserLabelOverride | undefined {
    return this.records.removeUserLabel(key);
  }

  /** addr→name index from user labels only (highest-precedence layer). */
  buildUserLabelIndex(): Map<number, string> {
    const map = new Map<number, string>();
    for (const item of this.records.listUserLabels()) {
      if (item.targetKind === "address" && item.addressRange) {
        map.set(item.addressRange.start & 0xffff, item.label);
      }
    }
    return map;
  }

  importAnalysisArtifact(artifactId: string): AnalysisImportResult {
    const artifact = this.getArtifactById(artifactId);
    if (!artifact) {
      throw new Error(`Unknown artifact id: ${artifactId}`);
    }
    const imported = importAnalysisKnowledge(artifact);
    if (!imported) {
      throw new Error(`Artifact is not a readable analysis report: ${artifact.path}`);
    }
    // Resolve the payload that owns this analysis: a payload entity
    // whose payloadSourceArtifactId points at one of this artifact's
    // sourceArtifactIds (the PRG / chip dump that fed analyze-prg).
    // If found, stamp every imported entity / finding with that
    // payloadId so the routine-to-payload linkage is automatic.
    const sourceArtifactIds = new Set(artifact.sourceArtifactIds ?? []);
    if (sourceArtifactIds.size > 0) {
      const payload = this.listEntities()
        .filter(isPayloadEntity)
        .find((p) => p.payloadSourceArtifactId !== undefined && sourceArtifactIds.has(p.payloadSourceArtifactId));
      if (payload) stampImportedKnowledgeWithPayload(imported, payload.id);
    }
    this.purgeImportedKnowledgeForArtifact(artifactId);
    // Spec 822.2 — the generated layer: entities → nodes, findings → claims (one
    // evidence row per run, D5), relations → edges, low-confidence validation
    // prompts → claims.validation. The artifact's previous contribution is
    // retired first (D2). Flows stay in flows.json (regenerable, 819 owns them).
    const now = nowIso();
    const graphImport = this.records.importGenerated(importDraftsToRecords(imported, now), { artifactId });
    for (const flow of imported.flows) {
      this.saveFlow(flow);
    }
    // Spec 819 D7 — the control-flow producer runs alongside the import.
    // Additive (818 D10): it writes only knowledge/graph.sqlite, and a failure
    // here must never break the import that already happened.
    let graphNote = "";
    try {
      const seeded = seedControlFlowForArtifact(this.getProjectRoot(), artifact);
      if (seeded) graphNote = ` / graph: ${seeded.routines} routines, ${Object.values(seeded.edges).reduce((a, b) => a + b, 0)} edges`;
    } catch (error) {
      graphNote = ` / graph: FAILED (${error instanceof Error ? error.message : String(error)})`;
    }
    this.appendTimelineEvent({
      kind: "note",
      title: `Imported analysis report: ${imported.reportTitle}`,
      artifactId,
      summary: [
        `${imported.entities.length} entities`,
        `${imported.findings.length} findings`,
        `${imported.relations.length} relations`,
        `${imported.flows.length} flows`,
        `${imported.openQuestions.length} open questions`,
      ].join(" / ") + ` → generated layer run ${graphImport.runId} (${Object.entries(graphImport.nodesByKind).map(([k, v]) => `${v} ${k}`).join(", ") || "no nodes"}; purged ${graphImport.purged.nodes} nodes / ${graphImport.purged.claims} claims)` + graphNote,
    });
    return {
      artifact,
      importedEntityCount: imported.entities.length,
      importedFindingCount: imported.findings.length,
      importedRelationCount: imported.relations.length,
      importedFlowCount: imported.flows.length,
      importedOpenQuestionCount: imported.openQuestions.length,
    };
  }

  /**
   * BUG-060 defect 2 — give every manifest row that has a blob on disk its blob.
   *
   * A stock-DOS row is named after the file it was extracted into (`03_p`, not the
   * CBM `p`), and the file it names has to be the artifact it stands on, not the
   * manifest. `linkExtractedPayloadFiles` (Spec 752 L2) did that AFTER the import by
   * matching bytes back to rows by content hash — which two byte-identical files on
   * one disk can get wrong. Here the row simply carries the path it was written from,
   * so no matching is needed and the row is a real, analysable payload from the first
   * save. The Spec 752 door stays as the catch-up path for rows imported before this.
   *
   * Stripping `blobPath` is deliberate: it is transport between the manifest reader
   * and this method, never a persisted field.
   */
  private linkManifestBlobs<T extends { artifactIds: string[]; payloadSourceArtifactId?: string; blobPath?: string }>(
    entities: T[],
  ): Array<Omit<T, "blobPath">> {
    return entities.map((entity) => {
      const { blobPath, ...row } = entity;
      if (!blobPath || !existsSync(blobPath)) return row as Omit<T, "blobPath">;
      try {
        // The row's own format decides when it has one: a PRG-named file the extractor
        // marked raw has no load header to strip.
        const rowFormat = (row as { payloadFormat?: string }).payloadFormat;
        const headed = rowFormat !== undefined ? rowFormat === "prg" : /\.prg$/i.test(blobPath);
        const blob = this.saveArtifact({
          kind: headed ? "prg" : "extract",
          format: headed ? "prg" : "raw",
          scope: "analysis",
          title: basename(blobPath),
          path: blobPath,
          role: "source-prg",
            internal: false,
        });
        return {
          ...row,
          payloadSourceArtifactId: blob.id,
          artifactIds: uniqueStrings([blob.id, ...row.artifactIds]),
        } as Omit<T, "blobPath">;
      } catch {
        // The blob could not be registered — the row still imports, pointing at the
        // manifest as it always did. Soft, like every other step of this import.
        return row as Omit<T, "blobPath">;
      }
    });
  }

  importManifestArtifact(artifactId: string): ManifestImportResult {
    const artifact = this.getArtifactById(artifactId);
    if (!artifact) {
      throw new Error(`Unknown artifact id: ${artifactId}`);
    }
    // Spec 832 D3 — the CONTENT decides. The role only orders the attempts; a
    // refusal names every schema the file was tried against, so the caller learns
    // which shape was expected instead of "not a supported manifest".
    const read = readManifestKnowledge(artifact);
    const imported = read.knowledge;
    if (!imported) {
      throw new Error(
        `No manifest schema reads ${artifact.path}. Tried:\n${describeManifestAttempts(read.attempts)}`,
      );
    }
    // Spec 822.2 — generated / imported layer through the graph importer (D2 purge by artifact).
    const now = nowIso();
    const entities = this.linkManifestBlobs(imported.entities);
    this.records.importGenerated(importDraftsToRecords({ entities, findings: imported.findings, relations: imported.relations, openQuestions: [] }, now), { artifactId });
    // Spec 784 (GAP 2): create the LoaderModel record(s) the imported payloads reference
    // via payloadLoaderModelId, so a disk extraction's DOS files show under
    // list_loader_models with kernal-directory provenance (idempotent by id).
    const seededModels: Record<string, { kind: string; indexLocation?: string; notes?: string }> = {
      "kernal-directory": { kind: "dos", indexLocation: "track 18 (BAM + directory)", notes: "Stock CBM-DOS directory + sector-linked files (KERNAL-loadable)." },
      "custom-lut": { kind: "custom-lut", notes: "On-disk look-up-table entries (non-directory)." },
    };
    const referencedModelIds = new Set(
      imported.entities
        .map((e) => (e as { payloadLoaderModelId?: string }).payloadLoaderModelId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    );
    for (const modelId of referencedModelIds) {
      const seed = seededModels[modelId] ?? { kind: modelId };
      this.saveLoaderModel({ id: modelId, kind: seed.kind, indexLocation: seed.indexLocation, notes: seed.notes });
    }
    this.appendTimelineEvent({
      kind: "note",
      title: `Imported manifest: ${imported.title}`,
      artifactId,
      summary: [
        `${imported.entities.length} entities`,
        `${imported.findings.length} findings`,
        `${imported.relations.length} relations`,
        // Spec 832 D2 (b): a skipped row is part of the record, not a silence.
        ...(imported.skipped.length > 0 ? [`${imported.skipped.length} rows skipped (${imported.skipped.map((row) => `#${row.index} ${row.name}: ${row.reason}`).join("; ")})`] : []),
      ].join(" / "),
    });
    // Spec 752 — payload entities (those carrying a source artifact + load
    // address) are the L2 auto-chain targets. After the cut-over the ids are the
    // graph node ids the legacy ids resolved to.
    const importedPayloadEntityIds = imported.entities
      .filter((e) => (e as { payloadSourceArtifactId?: string }).payloadSourceArtifactId
        || ["payload", "disk-file", "cart-chunk", "chip"].includes((e as { kind?: string }).kind ?? ""))
      .map((e) => this.records.resolveEntityId(e.id) ?? e.id);
    return {
      artifact,
      importedEntityCount: imported.entities.length,
      importedFindingCount: imported.findings.length,
      importedRelationCount: imported.relations.length,
      importedPayloadEntityIds,
      schema: imported.schema,
      skippedRows: imported.skipped,
    };
  }

  createCheckpoint(input: CreateCheckpointInput): ProjectCheckpoint {
    const checkpoint: ProjectCheckpoint = {
      id: input.id ?? createId("checkpoint", input.title),
      kind: "checkpoint",
      title: input.title,
      summary: input.summary,
      createdAt: nowIso(),
      evidence: input.evidence ?? [],
      artifactIds: uniqueStrings(input.artifactIds),
      entityIds: uniqueStrings(input.entityIds),
      findingIds: uniqueStrings(input.findingIds),
      flowIds: uniqueStrings(input.flowIds),
      taskIds: uniqueStrings(input.taskIds),
      questionIds: uniqueStrings(input.questionIds),
    };
    this.storage.saveCheckpoint(checkpoint);
    this.appendTimelineEvent({
      kind: "checkpoint.created",
      title: `Checkpoint created: ${checkpoint.title}`,
      checkpointId: checkpoint.id,
      summary: checkpoint.summary,
    });
    return checkpoint;
  }

  appendTimelineEvent(input: AppendTimelineEventInput): TimelineEvent {
    return this.storage.appendTimelineEvent({
      id: input.id ?? createId("timeline", input.title),
      kind: input.kind,
      title: input.title,
      summary: input.summary,
      createdAt: nowIso(),
      artifactId: input.artifactId,
      entityId: input.entityId,
      findingId: input.findingId,
      relationId: input.relationId,
      flowId: input.flowId,
      taskId: input.taskId,
      questionId: input.questionId,
      checkpointId: input.checkpointId,
      payload: input.payload,
    });
  }

  registerToolRun(input: RegisterToolRunInput): { record: ToolRunRecord; runPath: string } {
    const record: ToolRunRecord = {
      id: input.id ?? createId("run", `${input.toolName}-${input.title}`),
      toolName: input.toolName,
      title: input.title,
      startedAt: input.startedAt ?? nowIso(),
      completedAt: input.completedAt ?? nowIso(),
      status: input.status ?? "completed",
      projectRoot: this.storage.paths.root,
      inputArtifactIds: uniqueStrings(input.inputArtifactIds),
      outputArtifactIds: uniqueStrings(input.outputArtifactIds),
      parameters: input.parameters ?? {},
      notes: [...new Set(input.notes ?? [])],
    };
    const runPath = this.storage.saveToolRun(record);
    const runArtifact = this.saveArtifact({
      kind: "analysis-run",
      scope: "analysis",
      title: record.title,
      path: runPath,
      format: "json",
      role: "tool-run-record",
      producedByTool: input.toolName,
      sourceArtifactIds: record.inputArtifactIds,
      confidence: record.status === "completed" ? 1 : 0,
      tags: [input.toolName],
    });
    this.appendTimelineEvent({
      kind: "artifact.registered",
      title: `Tool run recorded: ${record.toolName}`,
      artifactId: runArtifact.id,
      summary: runPath,
      payload: {
        toolName: record.toolName,
        runId: record.id,
      },
    });
    return { record, runPath };
  }

  buildProjectDashboardView(): { path: string; view: ReturnType<typeof buildProjectDashboardView> } {
    const bundle = this.loadBundle();
    const view = buildProjectDashboardView(bundle);
    return this.persistView("Project dashboard view built", this.storage.saveProjectDashboardView(view), view);
  }

  buildMemoryMapView(): { path: string; view: ReturnType<typeof buildMemoryMapView> } {
    const bundle = this.loadBundle();
    const view = buildMemoryMapView(bundle);
    return this.persistView("Memory map view built", this.storage.saveMemoryMapView(view), view);
  }

  buildDiskLayoutView(): { path: string; view: ReturnType<typeof buildDiskLayoutView> } {
    const bundle = this.loadBundle();
    const view = buildDiskLayoutView(bundle);
    const result = this.persistView("Disk layout view built", this.storage.saveDiskLayoutView(view), view);
    this.persistMediumLayout(bundle, view, buildCartridgeLayoutView(bundle));
    return result;
  }

  buildCartridgeLayoutView(): { path: string; view: ReturnType<typeof buildCartridgeLayoutView> } {
    const bundle = this.loadBundle();
    const view = buildCartridgeLayoutView(bundle);
    const result = this.persistView("Cartridge layout view built", this.storage.saveCartridgeLayoutView(view), view);
    this.persistMediumLayout(bundle, buildDiskLayoutView(bundle), view);
    return result;
  }

  buildMediumLayoutView(): { path: string; view: ReturnType<typeof buildMediumLayoutView> } {
    const bundle = this.loadBundle();
    return this.persistMediumLayout(bundle, buildDiskLayoutView(bundle), buildCartridgeLayoutView(bundle));
  }

  /** Spec 785 B4 — ONE cart view path. `medium-layout.json` is what block
   *  coverage reads, so it must never lag behind a per-medium view rebuild:
   *  the cart-lut proof project had 552 decoded index entries in
   *  `cartridge-layout.json` and no `medium-layout.json` at all, because the
   *  only writer was the all-views build. Every layout build now refreshes it. */
  private persistMediumLayout(
    bundle: ReturnType<ProjectKnowledgeService["loadBundle"]>,
    diskLayout: ReturnType<typeof buildDiskLayoutView>,
    cartridgeLayout: ReturnType<typeof buildCartridgeLayoutView>,
  ): { path: string; view: ReturnType<typeof buildMediumLayoutView> } {
    const view = buildMediumLayoutView(bundle, diskLayout, cartridgeLayout);
    return this.persistView("Medium layout view built", this.storage.saveMediumLayoutView(view), view);
  }

  buildLoadSequenceView(): { path: string; view: ReturnType<typeof buildLoadSequenceView> } {
    const bundle = this.loadBundle();
    const view = buildLoadSequenceView(bundle);
    return this.persistView("Load sequence view built", this.storage.saveLoadSequenceView(view), view);
  }

  buildFlowGraphView(): { path: string; view: ReturnType<typeof buildFlowGraphView> } {
    const bundle = this.loadBundle();
    const view = buildFlowGraphView(bundle);
    return this.persistView("Flow graph view built", this.storage.saveFlowGraphView(view), view);
  }

  buildAnnotatedListingView(): { path: string; view: AnnotatedListingView } {
    const bundle = this.loadBundle();
    const view = buildAnnotatedListingView(bundle);
    return this.persistView("Annotated listing view built", this.storage.saveAnnotatedListingView(view), view);
  }

  buildAllViews(): BuildAllViewsResult {
    // Disk + cart layouts are built ONCE here and handed to the medium layout;
    // the single-view wrappers each refresh the medium layout on their own
    // (Spec 785 B4) and would otherwise rebuild everything three times.
    const bundle = this.loadBundle();
    const diskView = buildDiskLayoutView(bundle);
    const cartridgeView = buildCartridgeLayoutView(bundle);
    return {
      projectDashboard: this.buildProjectDashboardView(),
      memoryMap: this.buildMemoryMapView(),
      diskLayout: this.persistView("Disk layout view built", this.storage.saveDiskLayoutView(diskView), diskView),
      cartridgeLayout: this.persistView("Cartridge layout view built", this.storage.saveCartridgeLayoutView(cartridgeView), cartridgeView),
      mediumLayout: this.persistMediumLayout(bundle, diskView, cartridgeView),
      loadSequence: this.buildLoadSequenceView(),
      flowGraph: this.buildFlowGraphView(),
      annotatedListing: this.buildAnnotatedListingView(),
    };
  }

  /** Spec 730.3 fix — `buildAllViews`, but yielding to the event loop between
   *  each view. The synchronous version blocks the node event loop for several
   *  seconds on a large project (LN3: ~1.5k entities / findings), so an MCP
   *  server can't service its stdio transport during the rebuild and the client
   *  drops the connection as unresponsive. Identical views, same order; only
   *  cooperatively scheduled. Used by the async tool paths
   *  (`project_inventory_sync`, `agent_run_step`). */
  async buildAllViewsCooperative(): Promise<BuildAllViewsResult> {
    const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));
    const bundle = this.loadBundle();
    const diskView = buildDiskLayoutView(bundle);
    const diskLayout = this.persistView("Disk layout view built", this.storage.saveDiskLayoutView(diskView), diskView);
    await breathe();
    const cartridgeView = buildCartridgeLayoutView(bundle);
    const cartridgeLayout = this.persistView("Cartridge layout view built", this.storage.saveCartridgeLayoutView(cartridgeView), cartridgeView);
    await breathe();
    const mediumLayout = this.persistMediumLayout(bundle, diskView, cartridgeView);
    await breathe();
    const projectDashboard = this.buildProjectDashboardView(); await breathe();
    const memoryMap = this.buildMemoryMapView(); await breathe();
    const loadSequence = this.buildLoadSequenceView(); await breathe();
    const flowGraph = this.buildFlowGraphView(); await breathe();
    const annotatedListing = this.buildAnnotatedListingView();
    return { projectDashboard, memoryMap, diskLayout, cartridgeLayout, mediumLayout, loadSequence, flowGraph, annotatedListing };
  }

  buildWorkspaceUiSnapshot(): WorkspaceUiSnapshot {
    const bundle = this.loadBundle();
    const views = this.composeViews(bundle);
    const workflowPlan = this.storage.loadWorkflowPlan();
    const workflowState = this.syncWorkflowState(workflowPlan, bundle);
    // Discovery→RE content gate: hold the lifecycle in Discovery until every
    // data-bearing block on every medium is claimed (uniform block-coverage
    // over the substrate — no disk/cart branch here). Spec 773 §Discovery.
    const mediumCoverage = computeDiscoveryCoverage(views.mediumLayout);
    // A project with registered media is at least in Discovery even when the
    // workflow state has no explicit phase yet (else a media-loaded project reads
    // as "onboarding"). Floor raises onboarding→discovery; the coverage gate then
    // caps from above (holds Discovery while data-bearing blocks are unclaimed).
    const hasMedia =
      (views.mediumLayout?.mediums?.length ?? 0) > 0 ||
      bundle.artifacts.some((artifact) => artifact.kind === "prg");
    const lifecyclePhase = applyDiscoveryCoverageGate(
      applyMediaFloor(recommendedLifecyclePhase(workflowState?.currentPhaseId), hasMedia),
      discoveryCoverageComplete(mediumCoverage),
    );
    return {
      generatedAt: nowIso(),
      project: bundle.project,
      counts: {
        artifacts: bundle.artifacts.length,
        entities: bundle.entities.length,
        findings: bundle.findings.length,
        relations: bundle.relations.length,
        flows: bundle.flows.length,
        tasks: bundle.tasks.length,
        openQuestions: bundle.openQuestions.length,
        checkpoints: bundle.checkpoints.length,
      },
      workflowPlan,
      workflowState,
      lifecyclePhase,
      mediumCoverage,
      projectProfile: this.getProjectProfile(),
      loaderModels: this.listLoaderModels(),
      recentTimeline: [...bundle.timeline].sort((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, 24),
      artifacts: [...bundle.artifacts].sort((left, right) => left.title.localeCompare(right.title)),
      entities: [...bundle.entities].sort((left, right) => left.name.localeCompare(right.name)),
      findings: [...bundle.findings].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
      relations: [...bundle.relations].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
      flows: [...bundle.flows].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
      tasks: [...bundle.tasks].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
      openQuestions: [...bundle.openQuestions].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
      checkpoints: [...bundle.checkpoints].sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
      artifactVersionGroups: this.listArtifactVersionGroups(),
      views: {
        projectDashboard: views.projectDashboard,
        memoryMap: views.memoryMap,
        diskLayout: views.diskLayout,
        cartridgeLayout: views.cartridgeLayout,
        mediumLayout: views.mediumLayout,
        annotatedListing: views.annotatedListing,
        loadSequence: views.loadSequence,
        flowGraph: views.flowGraph,
      },
    };
  }

  private requireProject(): ProjectMetadata {
    const project = this.storage.loadProject();
    if (!project) {
      throw new Error(`Project metadata missing in ${this.storage.paths.knowledgeProject}. Run initProject() first.`);
    }
    return project;
  }

  private loadBundle() {
    return {
      project: this.requireProject(),
      artifacts: this.storage.loadArtifacts().items,
      // Spec 822.2 — the graph, projected into the record shapes the views read
      entities: this.records.listEntities(),
      findings: this.records.listFindings(),
      relations: this.records.listRelations(),
      flows: this.storage.loadFlows().items,
      tasks: this.storage.loadTasks().items,
      openQuestions: this.records.listOpenQuestions(),
      timeline: this.storage.readTimeline(50),
      checkpoints: this.storage.listCheckpoints(),
      // Spec 750.2 — the addressing tables, so the views can draw the index as well
      // as what it indexes.
      lutDescriptors: this.storage.loadLutDescriptors().items,
      // Spec 909 — the cartridges the graph holds, so a view can head each with its type and role
      cartridges: projectCartridges(this.storage.paths.root),
    };
  }

  /**
   * Spec 885 D2 — what the phase gates read, as counts. The record projections
   * (`listEntities` / `listFindings`, seconds on a big graph) are not needed to
   * count: the graph answers in SQL, and a caller that already holds a bundle
   * passes it so nothing is read twice.
   */
  private workflowSignals(bundle?: ReturnType<ProjectKnowledgeService["loadBundle"]>): WorkflowSignals {
    if (bundle) {
      return {
        artifacts: bundle.artifacts,
        entities: bundle.entities.length,
        relations: bundle.relations.length,
        flows: bundle.flows.length,
        findings: bundle.findings.length,
        groundedFindings: bundle.findings.filter((f) => Boolean(f.addressRange)).length,
      };
    }
    const counts = this.records.counts();
    return {
      artifacts: this.storage.loadArtifacts().items,
      entities: counts.entities,
      relations: counts.relations,
      flows: this.storage.loadFlows().items.length,
      findings: counts.findings,
      groundedFindings: this.records.groundedFindingCount(),
    };
  }

  private syncWorkflowState(plan: WorkflowPlan, bundle?: ReturnType<ProjectKnowledgeService["loadBundle"]>): WorkflowState {
    const signals = this.workflowSignals(bundle);
    const artifacts = signals.artifacts;
    const artifactRoles = new Set(artifacts.map((artifact) => artifact.role).filter((role): role is string => Boolean(role)));
    const viewFiles = [
      this.storage.paths.viewProjectDashboard,
      this.storage.paths.viewMemoryMap,
      this.storage.paths.viewDiskLayout,
      this.storage.paths.viewCartridgeLayout,
      this.storage.paths.viewMediumLayout,
      this.storage.paths.viewAnnotatedListing,
      this.storage.paths.viewLoadSequence,
      this.storage.paths.viewFlowGraph,
    ];
    const completedPhaseIds = new Set<string>();
    const phaseStates: WorkflowPhaseState[] = [];

    for (const phase of plan.phases) {
      const blockingPhaseIds = phase.prerequisitePhaseIds.filter((phaseId) => !completedPhaseIds.has(phaseId));
      const satisfiedArtifactRoles = phase.requiredArtifactRoles.filter((role) => artifactRoles.has(role));
      const missingArtifactRoles = phase.requiredArtifactRoles.filter((role) => !artifactRoles.has(role));

      let completed = false;
      let progressSignals = 0;
      let summary = phase.description;

      switch (phase.id) {
        case "workspace-init":
          completed = true;
          summary = "Project metadata and workflow contract exist.";
          break;
        case "input-registration":
          progressSignals = artifacts.filter((artifact) => artifact.scope === "input" || ["analysis-target", "disk-image", "cartridge-image"].includes(artifact.role ?? "")).length;
          completed = progressSignals > 0;
          summary = completed ? "Tracked source inputs are registered as project artifacts." : "No source media or analysis targets are registered yet.";
          break;
        case "deterministic-extraction":
          progressSignals = artifacts.filter((artifact) => ["analysis-json", "disk-manifest", "g64-extraction", "crt-manifest", "kickassembler-source", "64tass-source", "ram-report", "pointer-report"].includes(artifact.role ?? "")).length;
          completed = progressSignals > 0;
          summary = completed ? "Deterministic manifests/reports exist." : "No deterministic analysis/manifests have been recorded yet.";
          break;
        case "structural-enrichment":
          progressSignals = signals.entities + signals.relations + signals.flows;
          completed = signals.entities > 0 || signals.relations > 0;
          summary = completed ? `${signals.entities} entities and ${signals.relations} relations are persisted.` : "No structural entities/relations persisted yet.";
          break;
        case "semantic-enrichment": {
          // NOT count-of-any-record. "semantic-enrichment" = actual interpretation
          // of code/data at a location → require a finding grounded to an
          // addressRange. Kickoff/meta prose (no address), open questions (the
          // opposite of done), and format/medium observations (evidence but no code
          // address — those belong to Discovery) do NOT complete it.
          progressSignals = signals.groundedFindings;
          completed = signals.groundedFindings > 0;
          summary = completed
            ? `${signals.groundedFindings} address-grounded semantic findings (of ${signals.findings} total).`
            : signals.findings > 0
              ? `${signals.findings} findings exist but none are grounded to a code/data address — no semantic classification done yet.`
              : "No semantic findings saved yet.";
          break;
        }
        case "semantic-feedback-refinement": {
          // Same gate: refinement needs address-grounded semantic findings, not any record.
          progressSignals = signals.groundedFindings + signals.relations + signals.flows + artifacts.filter((artifact) =>
            ["semantic-annotations", "refined-analysis-json", "payload-link-map"].includes(artifact.role ?? ""),
          ).length;
          completed = signals.groundedFindings > 0 && (signals.relations > 0 || signals.flows > 0);
          summary = completed
            ? "Grounded semantic feedback has strengthened structure/relationships beyond the first heuristic cut."
            : "No grounded semantically-driven refinement pass has been captured yet.";
          break;
        }
        case "runtime-capture":
          progressSignals = artifacts.filter((artifact) =>
            artifact.kind === "trace" || (artifact.role ?? "").startsWith("runtime-trace-"),
          ).length;
          completed = artifactRoles.has("runtime-trace-summary") || artifacts.some((artifact) => artifact.kind === "trace");
          summary = completed ? "Raw runtime capture artifacts are available for later aggregation." : "No runtime capture artifacts recorded yet.";
          break;
        case "runtime-aggregation":
          progressSignals = artifacts.filter((artifact) => ["runtime-summary", "runtime-phases", "runtime-scenarios", "memory-activity"].includes(artifact.role ?? "")).length;
          completed = progressSignals > 0;
          summary = completed ? "Aggregated runtime artifacts are available for cheap reuse." : "Raw runtime traces have not yet been condensed into compact artifacts.";
          break;
        case "view-build":
          progressSignals = viewFiles.filter((path) => existsSync(path)).length;
          completed = progressSignals > 0;
          summary = completed ? `${progressSignals} persisted JSON view-model(s) exist under views/.` : "No persisted view-models have been built yet.";
          break;
        default:
          progressSignals = satisfiedArtifactRoles.length;
          completed = missingArtifactRoles.length === 0 && blockingPhaseIds.length === 0 && progressSignals > 0;
          break;
      }

      const status: WorkflowPhaseState["status"] = completed
        ? "completed"
        : blockingPhaseIds.length > 0 || missingArtifactRoles.length > 0
          ? "blocked"
          : progressSignals > 0
            ? "in_progress"
            : "ready";

      const phaseState: WorkflowPhaseState = {
        phaseId: phase.id,
        status,
        summary,
        satisfiedArtifactRoles: uniqueStrings(satisfiedArtifactRoles),
        missingArtifactRoles: uniqueStrings(missingArtifactRoles),
        blockingPhaseIds,
        lastUpdatedAt: nowIso(),
      };
      phaseStates.push(phaseState);
      if (completed) {
        completedPhaseIds.add(phase.id);
      }
    }

    const currentPhase = phaseStates.find((phase) => phase.status === "in_progress");
    const nextPhase = phaseStates.find((phase) => phase.status === "ready");
    const summary = currentPhase
      ? `Current phase: ${currentPhase.phaseId}.`
      : nextPhase
        ? `Next recommended phase: ${nextPhase.phaseId}.`
        : "All configured workflow phases are either completed or blocked.";

    const state: WorkflowState = {
      schemaVersion: 1,
      updatedAt: nowIso(),
      currentPhaseId: currentPhase?.phaseId,
      nextRecommendedPhaseId: nextPhase?.phaseId,
      summary,
      phases: phaseStates,
    };
    // Spec 885 D1 — a read is not a change. This runs on every status / onboard /
    // snapshot; rewriting the file each time only to move its timestamps changed
    // workflow-state.json's mtime, which is part of the project-audit fingerprint,
    // so the audit cache never hit. Unchanged phases keep their timestamps.
    let previous: WorkflowState | undefined;
    try { previous = existsSync(this.storage.paths.knowledgeWorkflowState) ? this.storage.loadWorkflowState() : undefined; } catch { previous = undefined; }
    if (previous) {
      const before = new Map(previous.phases.map((p) => [p.phaseId, p]));
      const strip = (p: WorkflowPhaseState) => stableJson({ ...p, lastUpdatedAt: undefined });
      for (const p of state.phases) {
        const old = before.get(p.phaseId);
        if (old && strip(old) === strip(p)) p.lastUpdatedAt = old.lastUpdatedAt;
      }
      const same = stableJson({ ...previous, updatedAt: undefined }) === stableJson({ ...WorkflowStateSchema.parse(state), updatedAt: undefined });
      if (same) return previous;
    }
    return this.storage.saveWorkflowState(state);
  }

  private composeViews(bundle: ReturnType<ProjectKnowledgeService["loadBundle"]>) {
    // A single view-builder crashing (e.g. a custom-GCR disk with no standard BAM
    // at 18/0) must NEVER blank the whole workbench snapshot. Each view degrades
    // independently to an empty-but-valid view (built from an empty-artifact bundle)
    // on failure, and the error is logged rather than propagated.
    const emptyBundle = { ...bundle, artifacts: [] };
    const safe = <T>(label: string, build: (b: typeof bundle) => T): T => {
      try {
        return build(bundle);
      } catch (error) {
        console.error(`[composeViews] ${label} failed, degrading to empty view: ${error instanceof Error ? error.message : String(error)}`);
        return build(emptyBundle);
      }
    };
    const diskLayout = safe("diskLayout", buildDiskLayoutView);
    const cartridgeLayout = safe("cartridgeLayout", buildCartridgeLayoutView);
    return {
      projectDashboard: safe("projectDashboard", buildProjectDashboardView),
      memoryMap: safe("memoryMap", buildMemoryMapView),
      diskLayout,
      cartridgeLayout,
      mediumLayout: safe("mediumLayout", (b) => buildMediumLayoutView(b, diskLayout, cartridgeLayout)),
      loadSequence: safe("loadSequence", buildLoadSequenceView),
      flowGraph: safe("flowGraph", buildFlowGraphView),
      annotatedListing: safe("annotatedListing", buildAnnotatedListingView),
    };
  }

  private persistView<T>(title: string, path: string, view: T): { path: string; view: T } {
    this.appendTimelineEvent({
      kind: "view.built",
      title,
      summary: path,
    });
    return { path, view };
  }

  // Spec 822.2: entities / findings / relations / open-questions of an import are
  // retired inside the graph importer (D2 purge by artifact); only the flows
  // store — still JSON, regenerable — is purged here.
  private purgeImportedKnowledgeForArtifact(artifactId: string): void {
    const timestamp = nowIso();
    const flowStore = this.storage.loadFlows();
    const nextFlows = flowStore.items.filter((flow) => !flow.id.startsWith(`flow-${artifactId}-`));
    if (nextFlows.length !== flowStore.items.length) {
      this.storage.saveFlows({
        ...flowStore,
        updatedAt: timestamp,
        items: nextFlows,
      });
    }
  }
}

/** Spec 885 D2 — the counts the workflow phase gates read. */
interface WorkflowSignals {
  artifacts: ArtifactRecord[];
  entities: number;
  relations: number;
  flows: number;
  findings: number;
  groundedFindings: number;
}

/** JSON with object keys sorted and undefined members dropped — for comparing two records. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)))
    : v));
}
