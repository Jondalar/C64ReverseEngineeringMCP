import { z } from "zod";

export const PROJECT_KNOWLEDGE_SCHEMA_VERSION = 1;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(JsonValueSchema), z.record(JsonValueSchema)]),
);

export const EntityStatusSchema = z.enum(["proposed", "active", "confirmed", "rejected", "archived"]);
export const TaskStatusSchema = z.enum(["open", "in_progress", "blocked", "done", "wont_fix"]);
// Spec 052: resolution-pending added so auto-resolution proposals
// stay visible without committing to "answered" until user confirms.
export const QuestionStatusSchema = z.enum(["open", "researching", "answered", "invalidated", "deferred", "resolution-pending"]);
export const TimelineEventKindSchema = z.enum([
  "project.initialized",
  "project.media-sorted",
  "artifact.registered",
  "finding.saved",
  "entity.saved",
  "relation.saved",
  "flow.saved",
  "task.saved",
  "task.status.updated",
  "question.saved",
  "checkpoint.created",
  "view.built",
  "note",
  "artifact.phase-advanced",
  "artifact.frozen",
  // Spec 877 D2: the human overruled an owed promise. A decision, so it belongs here
  // and not only in knowledge/contract-standing.json.
  "contract.waived",
  "contract.unwaived",
]);

export const ConfidenceSchema = z.number().min(0).max(1);
export const IdSchema = z.string().min(1);
export const TimestampSchema = z.string().min(1);

// Bug 17 / Bug 18 (BUGREPORT): cart banks live at flattened offsets
// >= $10000 (bank 0 = $0000-$1FFF, bank 8 = $10000-$11FFF, etc.).
// AddressRangeSchema is reused across entities, findings, evidence,
// flows, relations, view models, etc. — widening here propagates
// the fix to every consumer in one edit (Bug 17 only widened the
// view schemas). C64 main-CPU addresses still naturally fit 16 bits;
// the wider range only matters for cart-internal offsets.
export const AddressRangeSchema = z.object({
  start: z.number().int().min(0).max(0xffffff),
  end: z.number().int().min(0).max(0xffffff),
  bank: z.number().int().nonnegative().optional(),
  label: z.string().optional(),
});

export const FileLocationSchema = z.object({
  path: z.string().optional(),
  lineStart: z.number().int().positive().optional(),
  lineEnd: z.number().int().positive().optional(),
  offsetStart: z.number().int().nonnegative().optional(),
  offsetEnd: z.number().int().nonnegative().optional(),
});

export const EvidenceKindSchema = z.enum(["artifact", "finding", "entity", "relation", "flow", "task", "question", "note", "external"]);

export const EvidenceRefSchema = z.object({
  kind: EvidenceKindSchema,
  title: z.string().min(1),
  artifactId: IdSchema.optional(),
  entityId: IdSchema.optional(),
  findingId: IdSchema.optional(),
  relationId: IdSchema.optional(),
  flowId: IdSchema.optional(),
  taskId: IdSchema.optional(),
  questionId: IdSchema.optional(),
  excerpt: z.string().optional(),
  note: z.string().optional(),
  addressRange: AddressRangeSchema.optional(),
  fileLocation: FileLocationSchema.optional(),
  capturedAt: TimestampSchema,
});

export const ArtifactScopeSchema = z.enum(["input", "generated", "analysis", "knowledge", "view", "session"]);
export const ArtifactKindSchema = z.enum([
  "prg",
  "crt",
  "d64",
  "g64",
  "d81",
  "d71",
  "g71",
  "raw",
  "analysis-run",
  "report",
  "generated-source",
  "manifest",
  "extract",
  "preview",
  "listing",
  "trace",
  "view-model",
  "checkpoint",
  "other",
]);

export const ArtifactVersionEntrySchema = z.object({
  contentHash: z.string(),
  capturedAt: TimestampSchema,
  snapshotPath: z.string().optional(),
  note: z.string().optional(),
});

// Spec 023 load contexts: an artifact's runtime address is not always
// its on-disk PRG header (custom fastloaders can place the same file
// at a different address). Express alternates as a list. Defined here
// so ArtifactRecordSchema below can reference it.
export const LoadContextSchema = z.object({
  kind: z.enum(["as-stored", "runtime", "after-decompression"]),
  address: z.number().int().nonnegative(),
  bank: z.number().int().nonnegative().optional(),
  evidence: z.array(EvidenceRefSchema).default([]),
  triggeredByPc: z.number().int().nonnegative().optional(),
  sourceTrack: z.number().int().nonnegative().optional(),
  sourceSector: z.number().int().nonnegative().optional(),
  capturedAt: TimestampSchema.optional(),
});

export const ArtifactRecordSchema = z.object({
  id: IdSchema,
  kind: ArtifactKindSchema,
  scope: ArtifactScopeSchema,
  title: z.string().min(1),
  path: z.string().min(1),
  relativePath: z.string().min(1),
  description: z.string().optional(),
  mimeType: z.string().optional(),
  format: z.string().optional(),
  role: z.string().optional(),
  producedByTool: z.string().optional(),
  sourceArtifactIds: z.array(IdSchema).default([]),
  entityIds: z.array(IdSchema).default([]),
  evidence: z.array(EvidenceRefSchema).default([]),
  status: EntityStatusSchema.default("active"),
  confidence: ConfidenceSchema.default(1),
  fileSize: z.number().int().nonnegative().optional(),
  contentHash: z.string().optional(),
  addressRange: AddressRangeSchema.optional(),
  tags: z.array(z.string()).default([]),
  // Lineage chain (Spec 025): derivedFrom names the direct parent;
  // lineageRoot is the V0 of the chain (computed automatically);
  // versionLabel defaults to "V<rank>" but the caller can set any
  // free-form label and rename later via rename_artifact_version.
  derivedFrom: IdSchema.optional(),
  lineageRoot: IdSchema.optional(),
  versionLabel: z.string().optional(),
  versionRank: z.number().int().nonnegative().optional(),
  // Same-path history. The latest entry's snapshot lives at the
  // current path; older entries point to snapshots/<artifact-id>/<hash>.bin.
  versions: z.array(ArtifactVersionEntrySchema).default([]),
  // Spec 020: per-artifact platform marker. Absent = the project default (project.json `platform`), else c64.
  // Drives ZP / I/O register / ROM symbol annotation in the renderer.
  platform: z.enum(["c64", "c1541", "c128", "vic20", "plus4", "other"]).optional(),
  // Which platform name tables a listing of this file may use. "none" = no ROM /
  // zero-page / I/O names or comments (code of a machine without a table); absent =
  // the machine's own tables. Set by disasm `platform: "none"`, honoured by every
  // re-render, cleared by an explicit machine (c64 / c1541 / vic20 / plus4). Not the machine: that is `platform`.
  symbolTables: z.enum(["none"]).optional(),
  // Spec 914 D2: on the file the bytes came from — the assembler dialect its listing is
  // written in. Set by a render that names one (`assembler=`), kept by every later render of
  // the same bytes; it beats the project's `preferredAssembler`.
  assembler: z.enum(["kickass", "64tass"]).optional(),
  // Spec 914 D4: on a LISTING — what the last rebuild proof said. `verified` is true only when
  // the listing assembled and matched the bytes byte for byte; `listingHash` is the sha256 of the
  // listing as it was when that was measured, so an edit made since reads as "not proven".
  rebuild: z.object({
    verified: z.boolean(),
    assembler: z.enum(["kickass", "64tass"]),
    line: z.string(),
    listingHash: z.string().optional(),
    checkedAt: TimestampSchema,
  }).optional(),
  // Spec 023: alternate load contexts beyond the on-disk PRG header.
  loadContexts: z.array(LoadContextSchema).default([]),
  // Spec 034: current phase in the seven-phase RE workflow. Default 1
  // (extraction). Advanced explicitly via agent_advance_phase. A
  // frozen artifact stays at its current phase and counts as "done"
  // there for completion percentages — used by cracker mode for
  // asset PRGs that do not need full annotation.
  phase: z.number().int().min(1).max(7).optional(),
  phaseFrozen: z.boolean().optional(),
  phaseFrozenReason: z.string().optional(),
  // Spec 041: per-artifact relevance tag for cracker / port priority.
  // relevanceRank is derived (manual > load_sequence > load_event >
  // alphabetic) and not persisted; it lives on the per-artifact
  // status response.
  relevance: z.enum(["loader", "protection", "save", "kernal", "asset", "other"]).optional(),
  // Bug 26 / Spec 058: hide-from-user marker. true = infrastructure
  // file used by the LLM and the UI itself (manifests, analysis JSONs,
  // annotations files, run-event-logs, rebuild-check binaries, knowledge
  // store, session state). User-facing UI surfaces filter these out by
  // default. Auto-classified on save based on path / role / kind; can
  // be overridden by explicit set.
  internal: z.boolean().optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

// Container sub-entry (Spec 025 R23 fold-in). A disk file may contain
// named subentries that are not separate BAM/LUT files. Each sub-entry
// is also represented as a normal artifact via derivedFrom = parentId.
// Spec 773 Onboarding redirect — a BMAD-style agent-team member. `source`
// distinguishes a UI rule-based SUGGESTION from a harness/agent-authored
// selection; once the harness persists a team here, the persisted team is the
// source of truth (the UI stops showing its suggestion). Persisted via the
// existing project-profile write path — no parallel store.
export const TeamMemberSchema = z.object({
  role: z.enum([
    "re-lead",
    "runtime-forensics",
    "media-cartographer",
    "loader-packer",
    "semantic-annotator",
    "build-engineer",
    "qa-release",
  ]),
  label: z.string(),
  status: z.enum(["active", "planned", "later", "not-needed"]),
  why: z.string(),
  source: z.enum(["suggested", "agent-authored"]).optional(),
});
export type TeamMember = z.infer<typeof TeamMemberSchema>;

// Spec 026 project profile: structured project-specific bootstrap.
export const ProjectProfileSchema = z.object({
  goals: z.array(z.string()).default([]),
  nonGoals: z.array(z.string()).default([]),
  // Spec 773 Loop 4 — goal capture (Onboarding). Persisted via saveProjectProfile;
  // the agent path (save_project_profile) writes the same fields. `goalType` is a
  // FREE string (the LLM/human can express any RE goal) — the UI only offers common
  // ones (EasyFlash port / cheat-trainer / enhancement / loader-replacement / bugfix /
  // documentation) as suggestions, never as an enforced set.
  goalType: z.string().optional(),
  mission: z.string().optional(),
  strategy: z.string().optional(),
  complexity: z.string().optional(),
  // Spec 773 Onboarding redirect — kickoff brief extras. `assumptions` = working
  // assumptions gathered during the harness kickoff dialogue; `team` = the
  // selected BMAD-style agent team (empty ⇒ the UI shows a rule-based suggestion).
  assumptions: z.array(z.string()).default([]),
  team: z.array(TeamMemberSchema).default([]),
  // Spec 773 Loop 5 — Build PLANNING writes (NOT build execution; the `build` object
  // above stays the execution config). Free strings captured by human or harness via
  // saveProjectProfile; the Build cockpit reads them. All additive + optional.
  targetMedium: z.string().optional(),
  transformStrategy: z.string().optional(),
  patchPlan: z.string().optional(),
  validationCriteria: z.string().optional(),
  buildBlocker: z.string().optional(),
  // Spec 773 Loop 6 — Release / QA planning writes. Same additive-string contract; the
  // Release cockpit reads them. Captured by human or harness via saveProjectProfile.
  qaState: z.string().optional(),
  testerFeedback: z.string().optional(),
  releaseArtifact: z.string().optional(),
  knownIssues: z.string().optional(),
  releaseNotes: z.string().optional(),
  hardwareConstraints: z.array(z.object({
    resource: z.string(),
    constraint: z.string(),
    reason: z.string().optional(),
  })).default([]),
  loaderModel: z.string().optional(),
  destructiveOperations: z.array(z.object({
    commandPattern: z.string(),
    warning: z.string(),
  })).default([]),
  build: z.object({
    command: z.string(),
    cwd: z.string().optional(),
    outputs: z.array(z.string()).default([]),
  }).optional(),
  test: z.object({
    command: z.string(),
    cwd: z.string().optional(),
  }).optional(),
  activeWorkspace: z.string().optional(),
  dangerZones: z.array(z.object({
    pathOrAddress: z.string(),
    reason: z.string(),
  })).default([]),
  glossary: z.array(z.object({
    term: z.string(),
    definition: z.string(),
    aliases: z.array(z.string()).default([]),
  })).default([]),
  antiPatterns: z.array(z.object({
    title: z.string(),
    reason: z.string(),
    refutationEvidence: z.string().optional(),
  })).default([]),
  crackerOverrides: z.array(z.string()).default([]),
  // Spec 034 + 035: optional gates and reminders.
  phaseGateStrict: z.boolean().optional(),
  phaseReminders: z.enum(["every-tool", "phase-transition", "off"]).optional(),
  defaultRole: z.enum(["analyst", "cracker"]).optional(),
  // Spec 046: workflow template the project follows.
  workflow: z.enum(["full-re", "cracker-only", "analyst-deep", "targeted-routine", "bugfix"]).optional(),
  workflowSelectedAt: TimestampSchema.optional(),
  // Spec 052: question-resolution mode. auto = high-confidence
  // matches close immediately; propose-only = every match becomes
  // resolution-pending for explicit user confirmation.
  questionAutoResolveMode: z.enum(["auto", "propose-only"]).optional(),
  updatedAt: TimestampSchema,
});

// Tier 2 runtime-discipline substrate verdict (docs/runtime-discipline-gate-plan.md).
// Records whether a medium is DOS/KERNAL-readable (standard-gcr) or protected
// (custom-gcr / weak-bits / mixed). The runtime payload-extraction doors (loader_lens +
// the drive-mechanism trace arm) read the PROJECT posture derived from these: standard-gcr
// => the payload is a static depack (sandbox_depack) and the door refuses; protected =>
// runtime earns its place. This is the SUBSTANCE check the form gate (discipline-gate.ts)
// cannot do — it would have stopped Cybernoid (standard directory => standard-gcr => refuse).
export const SubstrateKindSchema = z.enum(["standard-gcr", "custom-gcr", "weak-bits", "mixed", "unknown"]);
export type SubstrateKind = z.infer<typeof SubstrateKindSchema>;

export const SubstrateVerdictSchema = z.object({
  substrate: SubstrateKindSchema,
  evidence: z.string(),
  // 'manual' (an agent read the drivecode and recorded the real substrate) always wins over
  // an 'auto' verdict (BAM-parse heuristic) — auto-record must not clobber a manual override.
  source: z.enum(["auto", "manual"]),
  recordedBy: z.string(),
  diskId: z.string().optional(),
  fileCount: z.number().int().optional(),
  at: TimestampSchema,
});
export type SubstrateVerdict = z.infer<typeof SubstrateVerdictSchema>;

export const SubstrateVerdictFileSchema = z.object({
  // keyed by medium key (image basename)
  media: z.record(z.string(), SubstrateVerdictSchema).default({}),
  updatedAt: TimestampSchema,
});
export type SubstrateVerdictFile = z.infer<typeof SubstrateVerdictFileSchema>;

export type SubstratePosture = "unknown" | "standard-gcr" | "protected";

/** Derive the PROJECT-level runtime-extraction posture from the per-medium verdicts.
 *  - no verdicts (or only 'unknown') => 'unknown' — the medium is not characterized yet.
 *  - any protected medium (custom-gcr / weak-bits / mixed) => 'protected' — runtime may earn it.
 *  - every characterized medium is standard-gcr => 'standard-gcr' — payloads are a static depack.
 *  Permissive on 'protected' (one protected medium unlocks): a false-unlock only costs a
 *  hypothesis (the form gate still applies); a false-lock would block legit runtime work. */
export function deriveSubstratePosture(file: SubstrateVerdictFile | undefined): SubstratePosture {
  const verdicts = file ? Object.values(file.media) : [];
  if (verdicts.length === 0) return "unknown";
  if (verdicts.some((v) => v.substrate === "custom-gcr" || v.substrate === "weak-bits" || v.substrate === "mixed")) {
    return "protected";
  }
  if (verdicts.every((v) => v.substrate === "standard-gcr")) return "standard-gcr";
  return "unknown";
}

// Spec 031 negative knowledge: anti-pattern record.
export const AntiPatternSchema = z.object({
  id: IdSchema,
  title: z.string(),
  reason: z.string(),
  severity: z.enum(["info", "warn", "error"]).default("warn"),
  evidence: z.array(EvidenceRefSchema).default([]),
  appliesTo: z.object({
    phase: z.string().optional(),
    toolName: z.string().optional(),
    commandPattern: z.string().optional(),
  }).optional(),
  tags: z.array(z.string()).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

// Spec 027 patch recipes.
export const PatchRecipeSchema = z.object({
  id: IdSchema,
  title: z.string(),
  reason: z.string(),
  evidence: z.array(EvidenceRefSchema).default([]),
  targetArtifactId: IdSchema,
  targetFileOffset: z.number().int().nonnegative().optional(),
  targetRuntimeAddress: z.number().int().nonnegative().optional(),
  expectedBytes: z.string(), // hex
  replacementBytes: z.string().optional(),
  replacementSourcePath: z.string().optional(),
  relocation: z.union([
    z.object({ kind: z.literal("bias"), delta: z.number().int() }),
    z.object({ kind: z.literal("absolute"), baseAddress: z.number().int().nonnegative() }),
  ]).optional(),
  sourceAssembler: z.string().optional(),
  backupArtifactId: IdSchema.optional(),
  verificationCommand: z.string().optional(),
  status: z.enum(["draft", "applied", "verified", "reverted", "failed"]).default("draft"),
  appliedAt: TimestampSchema.optional(),
  appliedHash: z.string().optional(),
  tags: z.array(z.string()).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

// Spec 029 constraint checker: resource regions, operations, rules.
export const ResourceRegionSchema = z.object({
  id: IdSchema,
  kind: z.enum(["ram-range", "zp-byte", "vic-region", "cart-bank", "cart-erase-sector", "eapi-runtime", "io-register"]),
  name: z.string(),
  start: z.number().int().nonnegative().optional(),
  end: z.number().int().nonnegative().optional(),
  bank: z.number().int().nonnegative().optional(),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  notes: z.string().optional(),
  tags: z.array(z.string()).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const OperationSchema = z.object({
  id: IdSchema,
  kind: z.enum(["overlay-copy", "flash-erase", "flash-write", "bank-switch", "decrunch-write", "runtime-patch", "kernal-call"]),
  triggeredBy: z.string(),
  affects: z.array(IdSchema).default([]),
  preconditions: z.array(z.string()).default([]),
  evidence: z.array(EvidenceRefSchema).default([]),
  notes: z.string().optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const ConstraintRuleSchema = z.object({
  id: IdSchema,
  title: z.string(),
  appliesTo: z.object({
    regionKind: z.string().optional(),
    opKind: z.string().optional(),
  }).optional(),
  rule: z.string(),
  severity: z.enum(["info", "warn", "error"]).default("warn"),
  tags: z.array(z.string()).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

// Spec 032 build pipelines: ordered structured steps with explicit
// inputs / outputs / expected hashes / verification. Used by R24
// stale-output detection + run_build_pipeline orchestrator.
export const BuildStepSchema = z.object({
  id: IdSchema,
  title: z.string().min(1),
  command: z.string().min(1),
  cwd: z.string().optional(),
  inputArtifactIds: z.array(IdSchema).default([]),
  outputArtifactIds: z.array(IdSchema).default([]),
  expectedOutputHashes: z.record(z.string(), z.string()).optional(),
  byteIdentityCheck: z.object({ artifactId: IdSchema, against: z.string() }).optional(),
  sideEffects: z.array(z.string()).default([]),
  evidence: z.array(EvidenceRefSchema).default([]),
});

export const BuildPipelineSchema = z.object({
  id: IdSchema,
  title: z.string().min(1),
  description: z.string().optional(),
  steps: z.array(BuildStepSchema).default([]),
  tags: z.array(z.string()).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const BuildRunStepResultSchema = z.object({
  stepId: IdSchema,
  status: z.enum(["pending", "running", "ok", "failed", "skipped"]),
  exitCode: z.number().int().optional(),
  stdoutTail: z.string().optional(),
  stderrTail: z.string().optional(),
  actualOutputHashes: z.record(z.string(), z.string()).optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

export const BuildRunSchema = z.object({
  id: IdSchema,
  pipelineId: IdSchema,
  startedAt: TimestampSchema,
  completedAt: TimestampSchema.optional(),
  steps: z.array(BuildRunStepResultSchema).default([]),
  status: z.enum(["running", "ok", "partial", "failed"]),
});

// Spec 030 runtime scenarios: define-once-run-many. Used by R20
// scenario diffs (original vs port build N).
export const RuntimeScenarioSchema = z.object({
  id: IdSchema,
  title: z.string().min(1),
  description: z.string().optional(),
  target: z.object({
    kind: z.enum(["disk", "crt", "prg"]),
    artifactId: IdSchema,
  }),
  startMedia: z.array(z.string()).default([]),
  breakpoints: z.array(z.object({
    pc: z.number().int().nonnegative(),
    label: z.string().optional(),
    bank: z.number().int().nonnegative().optional(),
  })).default([]),
  stopCondition: z.object({
    kind: z.enum(["frame-count", "pc-hit", "timeout-seconds"]),
    value: z.union([z.number().int(), z.string()]),
  }),
  expectedMilestone: z.string().optional(),
  tags: z.array(z.string()).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const RuntimeEventSchema = z.object({
  capturedAt: TimestampSchema,
  pc: z.number().int().nonnegative(),
  bank: z.number().int().nonnegative().optional(),
  caller: z.number().int().nonnegative().optional(),
  fileKey: z.string().optional(),
  trackSector: z.object({ track: z.number().int(), sector: z.number().int() }).optional(),
  destinationStart: z.number().int().nonnegative().optional(),
  destinationEnd: z.number().int().nonnegative().optional(),
  sideIndex: z.number().int().nonnegative().optional(),
  containerSubKey: z.string().optional(),
  success: z.boolean().default(true),
  notes: z.string().optional(),
});

export const RuntimeEventSummarySchema = z.object({
  scenarioId: IdSchema,
  runId: IdSchema,
  capturedAt: TimestampSchema,
  buildLabel: z.string().optional(),
  target: z.object({ kind: z.string(), artifactId: IdSchema }),
  events: z.array(RuntimeEventSchema).default([]),
  hashes: z.record(z.string(), z.string()).default({}),
  reachedMilestone: z.boolean().default(false),
});

export const RuntimeDiffSchema = z.object({
  id: IdSchema,
  baselineRunId: IdSchema,
  candidateRunId: IdSchema,
  scenarioId: IdSchema,
  capturedAt: TimestampSchema,
  missingLoads: z.array(RuntimeEventSchema).default([]),
  extraLoads: z.array(RuntimeEventSchema).default([]),
  diffPayloadHash: z.array(z.object({ key: z.string(), baselineHash: z.string(), candidateHash: z.string() })).default([]),
  diffDestination: z.array(z.object({ key: z.string(), baselineDest: z.number().int().nonnegative(), candidateDest: z.number().int().nonnegative() })).default([]),
  divergentPc: z.array(z.object({ index: z.number().int().nonnegative(), baselinePc: z.number().int().nonnegative(), candidatePc: z.number().int().nonnegative() })).default([]),
});

// Spec 028 loader ABI: declared loader entry points and recorded loader
// events (static or trace-derived).
export const LoaderEntryPointSchema = z.object({
  id: IdSchema,
  artifactId: IdSchema,
  address: z.number().int().nonnegative(),
  bank: z.number().int().nonnegative().optional(),
  kind: z.enum(["jump-table", "sector-load", "container-decode", "dispatch", "init", "other"]),
  name: z.string().optional(),
  paramBlock: z.object({
    address: z.number().int().nonnegative().optional(),
    layout: z.string().optional(),
  }).optional(),
  /** Spec 750 Decision 6 — the TABLE this entry point reads, as a record of its own
   *  (`LutDescriptor`). Pointed at, never contained: a loader commonly has more than
   *  one table, and two routines may read the same one. `paramBlock.layout` stays as
   *  the free-text field it always was, for a table not yet described structurally. */
  lutDescriptorId: IdSchema.optional(),
  notes: z.string().optional(),
  tags: z.array(z.string()).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

// Spec 784 — a recovered LoaderModel: the loader + its chaining rule that turns
// this medium's blocks into payloads. THE keystone pluggable adapter; `kind` is an
// OPEN string (a new loader family needs no code change). A medium hosts N of these
// (e.g. DOS + a custom fastloader). Each payload's payloadLoaderModelId references one.
export const LoaderModelSchema = z.object({
  id: IdSchema,
  kind: z.string().min(1), // open: dos|custom-fastloader|sector-stream|cart-lut|cross-bank-packer seeded
  indexLocation: z.string().optional(), // where its INDEX lives (e.g. "T01/S02 4-byte records")
  disasmArtifactId: IdSchema.optional(), // backing loader disassembly
  mediumRef: z.string().optional(), // which medium image it operates on (Spec 750)
  notes: z.string().optional(),
  tags: z.array(z.string()).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

// ── Spec 750 §1.1 — what a TABLE is ────────────────────────────────────────────
//
// Reverse-engineering a medium means eventually finding a table: an index that maps
// a number or a name to a payload's position. Recording it is what lets every byte be
// traced to a payload and through it to a purpose — a byte is IDENTIFIED when a row
// claims it, and what no row claims is the list of what is not yet understood.
//
// This is a MODEL, not an adopted format. Its test is that it describes the CBM
// directory (identity=index, layout=packed, columns=track/sector/name) as readily as a
// custom cartridge index; a description that cannot express the BAM is a format.
//
// The parts that cannot be inferred from the bytes are the ones that matter, because
// getting them wrong is silently wrong for EVERY row at once and the numbers still look
// plausible. Hence `deref`, `polarity` and `headerOffset` below: each is a fact about
// the image that has to travel WITH the description or the reading is backwards.

/** Which column of a table this is. The role is the model; where it sits and how wide
 *  it is are the finding. A table may carry any subset — a data-only asset has no
 *  meaningful entry point, and an index-addressed table has no key column. */
export const LutColumnRoleSchema = z.enum([
  "bank",        // which cartridge bank the payload lives in
  "side",        // disk: WHICH DISK/SIDE the row's payload is on — bank's disk twin,
                 //       and not the same column. `bank` is handed back to the reader
                 //       as the bank a deref reads through; a side number there
                 //       addresses a cartridge bank that does not exist. A run with a
                 //       multi-side set had no `side` role and used `bank` for it.
  "offset",      // where in that bank's window it starts
  "length",      // how many bytes are stored
  "destination", // where it goes in RAM — but see `deref`
  "entry",       // what is called after loading
  "codec",       // which depacker, if any — but see `polarity`
  "key",         // what the game asks with
  "track",       // disk: the CBM/BAM pair, modelled as two roles rather than
  "sector",      //       a cartridge `bank`/`offset` in disguise
]);

export const LutColumnSchema = z.object({
  role: LutColumnRoleSchema,
  /** Byte width of one cell: 1 or 2. A 2-byte cell is either contiguous (`at`) or
   *  split across two parallel arrays (`atLo` + `atHi`), which is what a `columns`
   *  table usually does. */
  width: z.union([z.literal(1), z.literal(2)]).default(1),
  /** Address of the column's first cell. For a split 2-byte cell use atLo/atHi. */
  at: z.number().int().nonnegative().optional(),
  atLo: z.number().int().nonnegative().optional(),
  atHi: z.number().int().nonnegative().optional(),
  /** Distance between consecutive rows' cells. `columns` layout: 1 (byte n of the
   *  array). `packed` layout: the record stride. Defaults from the layout. */
  stride: z.number().int().positive().optional(),
  /** Bank the column itself lives in, when the table is not in the mapped-in bank. */
  bank: z.number().int().nonnegative().optional(),
  /** `destination` only. The cell holds a POINTER to the destination, not the
   *  destination: read the 16-bit LE word AT that address (with `bank` mapped in) to
   *  get the real one. Rendering a pointer as a destination is wrong for every row of
   *  such an image, and the wrong value still looks like a plausible address. */
  deref: z.boolean().default(false),
  /** `codec` only, and there is nothing in the byte to infer it from:
   *    value    — 0 means none, then one number per codec
   *    flag     — a single bit; set means packed (`flagBit` says which)
   *    inverted — ZERO means packed, non-zero means raw */
  polarity: z.enum(["value", "flag", "inverted"]).optional(),
  flagBit: z.number().int().min(0).max(7).optional(),
  /** `length` only. The stored figure is already biased (e.g. a runtime that counts
   *  down and tests for rollover), so the true length needs the bias added back. */
  lengthBias: z.number().int().default(0),
  /** `offset` only. The cell points this many bytes PAST the payload's start (a codec
   *  header the loader skips). The payload begins at `offset - headerOffset`. */
  headerOffset: z.number().int().nonnegative().default(0),
  notes: z.string().optional(),
});

export const LutIdentitySchema = z.object({
  /** index    — row n, walked in order; no key
   *  key-bytes— the game passes a short byte string (bytes, not text: a (track,sector)
   *             pair fits the same slot as a two-character name)
   *  nested   — a row names another table; the edge is `nestedInDescriptorId` */
  scheme: z.enum(["index", "key-bytes", "nested"]),
  /** `key-bytes`: fixed key width, when the table does not carry a per-row length. */
  keyWidth: z.number().int().positive().optional(),
  /** `key-bytes`: the column holding each row's key length, when it varies. */
  keyLengthRole: z.literal("key").optional(),
  notes: z.string().optional(),
});

/**
 * Where a table's column addresses are counted FROM.
 *
 * `medium` was the only answer the model had, and for a table that sits on the image
 * it is the right one. It cannot describe a table that lives inside a payload the
 * loader has already pulled into RAM — and on a .g64 there is no usable byte offset to
 * count at all, so for a custom-GCR disk it is not merely awkward, it cannot be true.
 *
 * A run that hit this got correct probes anyway: it pointed `medium_path` at the
 * EXTRACTED .prg and hand-offset every column by two for the CBM load-address word.
 * The numbers were right and the record was a lie — a descriptor asserting "offsets
 * into this medium" about a file that is not a medium, with an off-by-two folded into
 * every address by hand and nothing saying so.
 */
export const LutPayloadFrameSchema = z.object({
  /** The extracted file holding the payload's bytes — project-relative or absolute. */
  path: z.string().optional(),
  /** The payload ARTIFACT this table lives in. */
  artifactId: IdSchema.optional(),
  /** The payload ENTITY (register_payload) this table lives in. */
  entityId: IdSchema.optional(),
  /** Where the payload's first byte RUNS once loaded. The column addresses are then
   *  runtime addresses — the ones the loader's disassembly quotes — and this is what
   *  turns one into an offset into `path`. */
  loadAddress: z.number().int().nonnegative().optional(),
  /** Bytes at the head of `path` that are NOT payload; a CBM file's own 2-byte
   *  load-address word is the usual two. Taken out of the mapping here, once, so
   *  nobody folds it into every column address by hand. */
  headerBytes: z.number().int().nonnegative().default(0),
  /** Where the payload came FROM, in the medium's own words, for a medium that has no
   *  byte offset to give: "T18/S4 of side 1 (a .g64)". Prose, deliberately — the
   *  point is that the provenance is recorded, not that it is machine-addressable. */
  origin: z.string().optional(),
});

/** Spec 750 §1.1 — a table found on a medium, described well enough to resolve its
 *  rows. Rows are NOT stored (Decision 7): they are derived from this plus the bytes,
 *  so correcting a descriptor corrects every row at once. */
export const LutDescriptorSchema = z.object({
  id: IdSchema,
  /** `medium` — column addresses are in the MEDIUM's own terms (the original, and the
   *  default, so every descriptor written before this field means exactly what it did).
   *  `payload` — the table is inside a LOADED payload and the addresses are runtime
   *  addresses; `payload` says which one and where it came from. */
  frame: z.enum(["medium", "payload"]).default("medium"),
  payload: LutPayloadFrameSchema.optional(),
  /** The medium image this table was read off (Spec 721 `mediumRef`). */
  mediumRef: z.string().optional(),
  /** The artifact the table lives IN (the cart/disk manifest, or a payload for a
   *  nested table). */
  artifactId: IdSchema.optional(),
  name: z.string().min(1),
  /** PACKED — a row is a contiguous struct, scanned sequentially, usually terminated.
   *  COLUMNS — each field is its own parallel array; row n is cell n of each.
   *  Not a stylistic variant: under `packed` a row HAS one address, under `columns` it
   *  has one per column, so a model that assumes the former cannot express the latter. */
  layout: z.enum(["packed", "columns"]),
  identity: LutIdentitySchema,
  /** Row count. A table that terminates on a sentinel may leave this open and set
   *  `terminator` instead. */
  rowCount: z.number().int().nonnegative().optional(),
  terminator: z.number().int().min(0).max(255).optional(),
  /** `packed` only: distance between consecutive records. */
  recordStride: z.number().int().positive().optional(),
  columns: z.array(LutColumnSchema).min(1),
  /** `nested`: the table this one's rows point at. */
  nestedInDescriptorId: IdSchema.optional(),
  /** Where the reading came from — the disassembly that proves it. */
  disasmArtifactId: IdSchema.optional(),
  loaderModelId: IdSchema.optional(),
  evidence: z.array(EvidenceRefSchema).default([]),
  notes: z.string().optional(),
  tags: z.array(z.string()).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const LoaderEventSchema = z.object({
  id: IdSchema,
  scenarioId: IdSchema.optional(),
  loaderEntryPointId: IdSchema.optional(),
  source: z.enum(["static", "trace"]),
  fileKey: z.string().optional(),
  trackSector: z.object({ track: z.number().int(), sector: z.number().int() }).optional(),
  destinationStart: z.number().int().nonnegative().optional(),
  destinationEnd: z.number().int().nonnegative().optional(),
  callerPc: z.number().int().nonnegative().optional(),
  containerSubKey: z.string().optional(),
  sideIndex: z.number().int().nonnegative().optional(),
  success: z.boolean().default(true),
  notes: z.string().optional(),
  capturedAt: TimestampSchema,
});

export const ContainerEntrySchema = z.object({
  id: IdSchema,
  parentArtifactId: IdSchema,
  childArtifactId: IdSchema.optional(),
  subKey: z.string().min(1),
  containerOffset: z.number().int().nonnegative(),
  containerLength: z.number().int().nonnegative(),
  loadAddress: z.number().int().nonnegative().optional(),
  registrationMode: z.enum(["resident", "transient", "deduped"]).optional(),
  status: z.enum(["physically-present", "missing", "inherited"]).default("physically-present"),
  inheritedFrom: IdSchema.optional(),
  evidence: z.array(EvidenceRefSchema).default([]),
  tags: z.array(z.string()).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const ProjectStatusSchema = z.enum(["active", "paused", "archived"]);
export const PreferredAssemblerSchema = z.enum(["kickass", "64tass"]);

export const ProjectMetadataSchema = z.object({
  schemaVersion: z.literal(PROJECT_KNOWLEDGE_SCHEMA_VERSION),
  id: IdSchema,
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().optional(),
  rootPath: z.string().min(1),
  status: ProjectStatusSchema.default("active"),
  preferredAssembler: PreferredAssemblerSchema.optional(),
  tags: z.array(z.string()).default([]),
  /** Stamped by project_init on a project it creates (src/project-knowledge/naming.ts). */
  naming: z.object({ maxLabelLength: z.number().int().positive() }).optional(),
  /** Spec 863 — which C64 the project's runtime starts as: a row of the runtime's model
   *  table (`c64-pal`, `c64-ntsc`, …). Stamped by project_init on a project it creates;
   *  absent on older projects (the runtime's default then). machine-model.ts. */
  machine: z.object({ model: z.string().min(1) }).optional(),
  /** Spec 898 D5 — the machine the project's code runs on (c64 | c1541 | vic20 | plus4): what a render,
   *  an analysis or a lookup uses when neither the call nor the file's artifact record names one.
   *  Absent = c64. Set by project_init. platform-default.ts. */
  platform: z.enum(["c64", "c1541", "vic20", "plus4"]).optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const WorkflowPhaseStatusSchema = z.enum([
  "not_started",
  "ready",
  "in_progress",
  "blocked",
  "completed",
]);

export const WorkflowArtifactExpectationSchema = z.object({
  id: IdSchema,
  title: z.string().min(1),
  description: z.string().optional(),
  role: z.string().optional(),
  kind: ArtifactKindSchema.optional(),
  optional: z.boolean().default(false),
});

export const WorkflowPhaseSchema = z.object({
  id: IdSchema,
  title: z.string().min(1),
  domain: z.string().min(1),
  description: z.string().min(1),
  goals: z.array(z.string()).default([]),
  prerequisitePhaseIds: z.array(IdSchema).default([]),
  requiredArtifactRoles: z.array(z.string()).default([]),
  recommendedToolGroups: z.array(z.string()).default([]),
  outputExpectations: z.array(WorkflowArtifactExpectationSchema).default([]),
  guidance: z.array(z.string()).default([]),
});

export const WorkflowPlanSchema = z.object({
  schemaVersion: z.literal(PROJECT_KNOWLEDGE_SCHEMA_VERSION),
  updatedAt: TimestampSchema,
  version: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  canonicalDocPaths: z.array(z.string()).default([]),
  canonicalPromptIds: z.array(z.string()).default([]),
  phases: z.array(WorkflowPhaseSchema).default([]),
});

export const WorkflowPhaseStateSchema = z.object({
  phaseId: IdSchema,
  status: WorkflowPhaseStatusSchema,
  summary: z.string().optional(),
  satisfiedArtifactRoles: z.array(z.string()).default([]),
  missingArtifactRoles: z.array(z.string()).default([]),
  blockingPhaseIds: z.array(IdSchema).default([]),
  lastUpdatedAt: TimestampSchema,
});

export const WorkflowStateSchema = z.object({
  schemaVersion: z.literal(PROJECT_KNOWLEDGE_SCHEMA_VERSION),
  updatedAt: TimestampSchema,
  currentPhaseId: IdSchema.optional(),
  nextRecommendedPhaseId: IdSchema.optional(),
  summary: z.string().min(1),
  phases: z.array(WorkflowPhaseStateSchema).default([]),
});

export const EntityKindSchema = z.enum([
  "routine",
  "memory-region",
  "memory-address",
  "code-segment",
  "data-table",
  "lookup-table",
  "pointer-table",
  "state-variable",
  "disk-file",
  "disk-track",
  "cartridge-bank",
  "chip",
  "loader-stage",
  "irq-handler",
  "asset",
  "symbol",
  "io-register",
  "entry-point",
  // Spec 813 — a named ADDRESS SET, usually marked as a rectangle on the screen.
  // Stored so a scenario can say `Given the region "score"` and so the region hangs
  // off a finding: a run over it is then EVIDENCE at that finding — "this is the
  // score, and this run shows it counting up" — which is the point of keeping it
  // here rather than in the feature file.
  "screen-region",
  // Payload = the working abstraction across mediums. A payload is a
  // byte-blob with identity: a disk file, a LUT-extracted cart chunk, a
  // hand-extracted custom-loader blob, or a PRG. Operations like depack,
  // disasm, repack, build are scoped to the payload, not the medium.
  // Other entity kinds (routine / data-table / etc) hang off a payload
  // via the payloadId field.
  "payload",
  "other",
]);

// Entity-side medium-placement spans. Same shape as MediumSpanSchema but
// declared up here because EntityRecord is parsed before the unified
// medium types. Lets the LLM (or future analyzer) pin a routine /
// resident region to actual sectors/banks instead of only a 16-bit
// addressRange. The disk- and cart-layout adapters surface entries with
// `mediumSpans` set as MediumResidentRegion so the medium UI shows them.
// Which representation/loader derived the block→payload relation this span records
// (keystone provenance). kernal-directory = 1541 DOS/BAM directory; custom-lut = a
// custom on-disk look-up table; cart-lut = cartridge chip/bank map; registered = a
// hand-registered payload (register_payload). Absent ⇒ unknown/legacy. Provenance
// lives on the SPAN because the span IS the derived relation.
export const MediumDerivationSchema = z.enum(["kernal-directory", "custom-lut", "cart-lut", "registered"]);

export const EntityMediumSpanSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("sector"),
    track: z.number().int().positive(),
    sector: z.number().int().nonnegative(),
    offsetInSector: z.number().int().nonnegative().default(0),
    length: z.number().int().nonnegative(),
    // Spec 750 — which medium IMAGE this span is on (disk-/crt-manifest artifact id,
    // = Spec 721 mediumRef / 709 identity). Absent ⇒ unscoped (shown on every image
    // of its kind, badged). The SAME content on multiple images = multiple spans.
    mediumRef: z.string().optional(),
    derivedBy: MediumDerivationSchema.optional(),
  }),
  z.object({
    kind: z.literal("slot"),
    bank: z.number().int().nonnegative(),
    slot: z.enum(["ROML", "ROMH", "ULTIMAX_ROMH", "EEPROM", "OTHER"]),
    offsetInBank: z.number().int().nonnegative(),
    length: z.number().int().nonnegative(),
    mediumRef: z.string().optional(), // Spec 750 — which cart image (crt-manifest artifact id)
    derivedBy: MediumDerivationSchema.optional(),
  }),
]);

export const PayloadFormatSchema = z.enum([
  "raw",
  "prg",
  "exomizer-raw",
  "exomizer-sfx",
  "byteboozer",
  "byteboozer-lykia",
  "rle",
  "bwc-bitstream",
  "bwc-raw",
  "pucrunch",
  "unknown",
]);

export const EntityRecordSchema = z.object({
  id: IdSchema,
  kind: EntityKindSchema,
  name: z.string().min(1),
  summary: z.string().optional(),
  status: EntityStatusSchema.default("active"),
  confidence: ConfidenceSchema.default(0.5),
  evidence: z.array(EvidenceRefSchema).default([]),
  artifactIds: z.array(IdSchema).default([]),
  relatedEntityIds: z.array(IdSchema).default([]),
  // Payload this entity belongs to. Routines, data tables, IRQ handlers
  // etc. hang off a payload via this field — surfaces "show every
  // routine inside chunk X" or "every finding for disk file Y" in O(1).
  payloadId: IdSchema.optional(),
  // Payload-only fields (ignored for other entity kinds): describe the
  // byte-blob's identity, format, and where it lands at runtime.
  payloadLoadAddress: z.number().int().min(0).max(0xffff).optional(),
  // Spec 867 D1 — THE WINDOW this payload occupies while it is loaded: the
  // stretch of the machine it owns, its space, and its bank where one applies.
  // Not new knowledge — the load address plus the byte length is the window, and
  // the loader's own call sites name it too — but recorded so it can be ASKED.
  // On a machine built out of overlays it is the fact that decides whose code an
  // address is: five modules that load at $7400 share ONE window, and an engine
  // resident at $4300-$73FC is a window of its own inside a 50 KB file's span.
  // Derived from the load address and the byte length when it was never recorded
  // (`derivePayloadWindow`), so an older project answers the same question.
  payloadWindow: z.object({
    start: z.number().int().min(0).max(0xffff),
    end: z.number().int().min(0).max(0xffff),
    space: z.enum(["ram", "drv", "crt"]).optional(),
    bank: z.number().int().nonnegative().optional(),
  }).optional(),
  payloadFormat: PayloadFormatSchema.optional(),
  payloadPacker: z.string().optional(),
  payloadSourceArtifactId: IdSchema.optional(),
  payloadDepackedArtifactId: IdSchema.optional(),
  payloadAsmArtifactIds: z.array(IdSchema).default([]),
  payloadContentHash: z.string().optional(),
  // Spec 784 — the LoaderModel (loader-models.json) that produced this payload.
  payloadLoaderModelId: IdSchema.optional(),
  // Spec 750 Decision 7 — THE CLAIM. Which row of which table says this payload is
  // here. Rows themselves are never stored (they are derived from the descriptor plus
  // the bytes); this pair is, because it is the part that must survive without the
  // image and the part a finding hangs off. Under `layout=columns` a row has no single
  // address, so the identity IS the pair — not an address.
  payloadClaimedByLutId: IdSchema.optional(),
  payloadClaimedByRow: z.number().int().nonnegative().optional(),
  // Spec 037: payload-level disk-hint surfaces protection /
  // drive-code / raw-unanalyzed sectors as colour overlay on the
  // disk heatmap. Set automatically by inspect / extract tools or
  // manually via set_payload_disk_hint.
  payloadDiskHint: z.enum(["drive-code", "protected", "raw-unanalyzed", "bad-crc", "gap"]).optional(),
  addressRange: AddressRangeSchema.optional(),
  // Optional physical placement on the medium (disk sectors / cart slots).
  // Drives the MediumResidentRegion overlay in the medium-layout adapter.
  mediumSpans: z.array(EntityMediumSpanSchema).default([]),
  // Optional medium-resident role hint. When unset the adapter falls back
  // to "unknown".
  mediumRole: z
    .enum(["dos", "loader", "eapi", "startup", "code", "data", "padding", "unknown"])
    .optional(),
  tags: z.array(z.string()).default([]),
  // Spec 060 / Bug 31: alternate names for the same payload entity.
  // Disk-extract registers files by base name ("murder"); load-sequence
  // / pipeline-cli registers them by load-order-prefixed name
  // ("01_murder"). Saver-side dedup folds the alternate name into this
  // list instead of spawning a sibling entity.
  aliases: z.array(z.string()).default([]),
  // Bug 26 / Spec 058: hide-from-user marker on entities. Entities
  // derived from internal artifacts (annotations files, rebuild-check
  // binaries, manifest indexes) inherit internal=true and stay out of
  // user-facing payload/load/flow views by default.
  internal: z.boolean().optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const FindingKindSchema = z.enum([
  "observation",
  "classification",
  "hypothesis",
  "confirmation",
  "refutation",
  "memory-map",
  "disk-layout",
  "cartridge-layout",
  "flow",
  "other",
]);

export const FindingRecordSchema = z.object({
  id: IdSchema,
  kind: FindingKindSchema,
  title: z.string().min(1),
  summary: z.string().optional(),
  status: EntityStatusSchema.default("proposed"),
  confidence: ConfidenceSchema.default(0.5),
  evidence: z.array(EvidenceRefSchema).default([]),
  entityIds: z.array(IdSchema).default([]),
  artifactIds: z.array(IdSchema).default([]),
  relationIds: z.array(IdSchema).default([]),
  flowIds: z.array(IdSchema).default([]),
  // Optional: payload this finding scopes to (routine inside chunk X,
  // data table inside disk file Y, etc.).
  payloadId: IdSchema.optional(),
  // Spec 053 Bug 20: optional address range so archive_phase1_noise
  // can match findings to routine annotations covering them.
  addressRange: AddressRangeSchema.optional(),
  // Spec 053: when this finding has been superseded by a later
  // routine annotation, archivedBy points at that newer finding.
  archivedBy: IdSchema.optional(),
  tags: z.array(z.string()).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const RelationKindSchema = z.enum([
  "calls",
  "reads",
  "writes",
  "loads",
  "stores",
  "contains",
  "maps-to",
  "depends-on",
  "derived-from",
  "precedes",
  "follows",
  "references",
  "documents",
  "other",
]);

export const RelationRecordSchema = z.object({
  id: IdSchema,
  kind: RelationKindSchema,
  title: z.string().min(1),
  sourceEntityId: IdSchema,
  targetEntityId: IdSchema,
  summary: z.string().optional(),
  status: EntityStatusSchema.default("active"),
  confidence: ConfidenceSchema.default(0.5),
  evidence: z.array(EvidenceRefSchema).default([]),
  artifactIds: z.array(IdSchema).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const FlowNodeSchema = z.object({
  id: IdSchema,
  kind: z.string().min(1),
  title: z.string().min(1),
  entityId: IdSchema.optional(),
  artifactId: IdSchema.optional(),
  addressRange: AddressRangeSchema.optional(),
  status: EntityStatusSchema.default("active"),
  confidence: ConfidenceSchema.default(0.5),
});

export const FlowEdgeSchema = z.object({
  id: IdSchema,
  kind: z.string().min(1),
  title: z.string().min(1),
  fromNodeId: IdSchema,
  toNodeId: IdSchema,
  relationId: IdSchema.optional(),
  summary: z.string().optional(),
  status: EntityStatusSchema.default("active"),
  confidence: ConfidenceSchema.default(0.5),
  evidence: z.array(EvidenceRefSchema).default([]),
});

export const FlowRecordSchema = z.object({
  id: IdSchema,
  kind: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().optional(),
  status: EntityStatusSchema.default("active"),
  confidence: ConfidenceSchema.default(0.5),
  evidence: z.array(EvidenceRefSchema).default([]),
  entityIds: z.array(IdSchema).default([]),
  artifactIds: z.array(IdSchema).default([]),
  nodes: z.array(FlowNodeSchema).default([]),
  edges: z.array(FlowEdgeSchema).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const TaskPrioritySchema = z.enum(["low", "medium", "high", "critical"]);

// Spec 038: auto-close hints for NEXT-hint generated tasks.
export const TaskAutoCloseHintSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file-exists"), path: z.string() }),
  // Spec 914 D3: closes when the bytes at `source` have a listing, in whichever dialect the project writes
  z.object({ kind: z.literal("listing-exists"), source: z.string() }),
  z.object({ kind: z.literal("artifact-registered"), role: z.string() }),
  z.object({ kind: z.literal("phase-reached"), artifactId: IdSchema, phase: z.number().int().min(1).max(7) }),
]);

export const TaskRecordSchema = z.object({
  id: IdSchema,
  kind: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  status: TaskStatusSchema.default("open"),
  priority: TaskPrioritySchema.default("medium"),
  confidence: ConfidenceSchema.default(0.5),
  evidence: z.array(EvidenceRefSchema).default([]),
  entityIds: z.array(IdSchema).default([]),
  artifactIds: z.array(IdSchema).default([]),
  questionIds: z.array(IdSchema).default([]),
  // Spec 038: auto-suggested NEXT-hint tasks.
  producedByTool: z.string().optional(),
  autoSuggested: z.boolean().optional(),
  autoCloseHint: TaskAutoCloseHintSchema.optional(),
  // Spec 061 / UX3: distinguishes UI-/automation-triggered tasks
  // (bulk re-evaluate, auto-build, etc.) from human TODOs. Defaults
  // to "human" for legacy records. Drives Dashboard task-tile filter
  // + per-question "re-eval pending" badge.
  agentKind: z.enum(["human", "automation"]).optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  completedAt: TimestampSchema.optional(),
});

// Spec 052 structured auto-resolve hint. Free-form string from
// Spec 036 still readable through the legacy `free-form` variant.
export const QuestionAutoResolveHintSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("phase-reached"), artifactId: IdSchema, phase: z.number().int().min(1).max(7) }),
  z.object({ kind: z.literal("finding-with-entity"), entityId: IdSchema }),
  z.object({ kind: z.literal("annotation-applied"), artifactId: IdSchema, address: z.number().int().nonnegative().optional() }),
  z.object({ kind: z.literal("free-form"), note: z.string() }),
]);

// Spec 036 source provenance for open questions. Default "untagged"
// for legacy records; new questions are expected to set source
// explicitly via the producing tool.
export const OpenQuestionSourceSchema = z.enum([
  "heuristic-phase1",
  "human-review",
  "runtime-observation",
  "static-analysis",
  "other",
  "untagged",
]);

export const OpenQuestionRecordSchema = z.object({
  id: IdSchema,
  kind: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  status: QuestionStatusSchema.default("open"),
  priority: TaskPrioritySchema.default("medium"),
  confidence: ConfidenceSchema.default(0.5),
  evidence: z.array(EvidenceRefSchema).default([]),
  entityIds: z.array(IdSchema).default([]),
  artifactIds: z.array(IdSchema).default([]),
  findingIds: z.array(IdSchema).default([]),
  // Spec 036: provenance + auto-resolvable hint.
  source: OpenQuestionSourceSchema.default("untagged"),
  autoResolvable: z.boolean().optional(),
  // Spec 036 + 052: free-form text accepted (legacy) OR structured
  // hint (new). Service layer normalises strings to {kind: "free-form"}.
  autoResolveHint: z.union([z.string(), QuestionAutoResolveHintSchema]).optional(),
  // Bug 29: optional address range so archive_phase1_noise can match
  // questions to routine annotations covering them without depending
  // on a `$xxxx` token in the title.
  addressRange: AddressRangeSchema.optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  answeredByFindingId: IdSchema.optional(),
  answerSummary: z.string().optional(),
  // Spec 846 D6 — the carrier for `settleBy:<instrument>`. The write path already
  // persisted question tags into attrs; only the read path dropped them, which is why
  // Spec 845 recorded this as "no carrier" and deferred it. An open question that does
  // not name the instrument which would settle it is, after a compact, a bad conscience
  // and nothing more.
  tags: z.array(z.string()).default([]),
});

export const UserLabelOverrideSchema = z.object({
  id: IdSchema,
  kind: z.literal("label-override"),
  label: z.string().min(1),
  // Spec 754 §3.3f (Block F): "address" = a raw monitor/disassembler symbol
  // (KickAss .sym style addr→name), the canonical user-label store the monitor
  // reads + writes. entity/artifact/view-item remain for label overrides on
  // existing knowledge records.
  targetKind: z.enum(["entity", "artifact", "view-item", "address"]),
  targetId: IdSchema.optional(),
  addressRange: AddressRangeSchema.optional(),
  note: z.string().optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

// Spec 730 §7.1 — artifact version group. Small METADATA record (never file
// contents) tracking, per subject (a payload / artifact identity), which of its
// source artifacts is the current best version and what other versions exist.
// Closes BUG-019: a hand-made/semantic source on disk must beat a stale
// generated dump as the default artifact for a subject. The UI + every artifact
// resolver share `currentArtifactId` as the single source of truth.
export const ArtifactVersionRoleSchema = z.enum([
  "generated",
  "semantic",
  "manual",
  "curated",
  "final",
  "related",
]);

export const ArtifactVersionFormatSchema = z.enum([
  "kickass",
  "64tass",
  "markdown",
  "json",
  "sym",
  "other",
]);

export const ArtifactVersionMemberSchema = z.object({
  artifactId: IdSchema,
  role: ArtifactVersionRoleSchema,
  format: ArtifactVersionFormatSchema,
  // Higher rank wins. Derived from role (final 500 > curated 400 > semantic 300
  // > manual/unknown 200 > generated 100 > stale 0). mtime is only a tie-break.
  rank: z.number().int(),
  status: z.enum(["current", "available", "stale", "missing"]).default("available"),
});

export const ArtifactVersionGroupSchema = z.object({
  id: IdSchema,
  // The payload / entity / artifact identity this group describes. Usually a
  // base stem like "02_2.0" so generated + semantic + notes for the same
  // subject cluster together.
  subjectId: z.string().min(1),
  currentArtifactId: IdSchema,
  currentSource: z.enum(["auto", "manual"]).default("auto"),
  // Set when two candidates tie on rank and the sync cannot pick safely — the
  // UI surfaces this as "needs decision" and an open question is opened.
  needsDecision: z.boolean().optional(),
  versions: z.array(ArtifactVersionMemberSchema).default([]),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const TimelineEventSchema = z.object({
  id: IdSchema,
  kind: TimelineEventKindSchema,
  title: z.string().min(1),
  summary: z.string().optional(),
  createdAt: TimestampSchema,
  artifactId: IdSchema.optional(),
  entityId: IdSchema.optional(),
  findingId: IdSchema.optional(),
  relationId: IdSchema.optional(),
  flowId: IdSchema.optional(),
  taskId: IdSchema.optional(),
  questionId: IdSchema.optional(),
  checkpointId: IdSchema.optional(),
  payload: z.record(JsonValueSchema).optional(),
});

export const ProjectCheckpointSchema = z.object({
  id: IdSchema,
  kind: z.literal("checkpoint"),
  title: z.string().min(1),
  summary: z.string().optional(),
  createdAt: TimestampSchema,
  evidence: z.array(EvidenceRefSchema).default([]),
  artifactIds: z.array(IdSchema).default([]),
  entityIds: z.array(IdSchema).default([]),
  findingIds: z.array(IdSchema).default([]),
  flowIds: z.array(IdSchema).default([]),
  taskIds: z.array(IdSchema).default([]),
  questionIds: z.array(IdSchema).default([]),
});

export const ToolRunRecordSchema = z.object({
  id: IdSchema,
  toolName: z.string().min(1),
  title: z.string().min(1),
  startedAt: TimestampSchema,
  completedAt: TimestampSchema,
  status: z.enum(["completed", "failed"]),
  projectRoot: z.string().min(1),
  inputArtifactIds: z.array(IdSchema).default([]),
  outputArtifactIds: z.array(IdSchema).default([]),
  parameters: z.record(JsonValueSchema).default({}),
  notes: z.array(z.string()).default([]),
});

export const ProjectCountsSchema = z.object({
  artifacts: z.number().int().nonnegative(),
  entities: z.number().int().nonnegative(),
  findings: z.number().int().nonnegative(),
  relations: z.number().int().nonnegative(),
  flows: z.number().int().nonnegative(),
  tasks: z.number().int().nonnegative(),
  openQuestions: z.number().int().nonnegative(),
  checkpoints: z.number().int().nonnegative(),
});

export const DashboardMetricSchema = z.object({
  id: IdSchema,
  title: z.string().min(1),
  value: z.string().min(1),
  emphasis: z.enum(["neutral", "info", "warn", "critical"]).default("neutral"),
});

export const DashboardRecordRefSchema = z.object({
  id: IdSchema,
  kind: z.string().min(1),
  title: z.string().min(1),
  status: z.string().min(1),
  confidence: ConfidenceSchema.optional(),
  summary: z.string().optional(),
  updatedAt: TimestampSchema,
});

export const DashboardOverviewItemSchema = z.object({
  id: IdSchema,
  title: z.string().min(1),
  body: z.string().min(1),
});

export const ProjectDashboardViewSchema = z.object({
  id: IdSchema,
  kind: z.literal("project-dashboard"),
  title: z.string().min(1),
  projectId: IdSchema,
  generatedAt: TimestampSchema,
  project: ProjectMetadataSchema,
  counts: ProjectCountsSchema,
  metrics: z.array(DashboardMetricSchema),
  overview: z.array(DashboardOverviewItemSchema),
  keyDocuments: z.array(DashboardRecordRefSchema),
  recentArtifacts: z.array(DashboardRecordRefSchema),
  activeFindings: z.array(DashboardRecordRefSchema),
  openTasks: z.array(DashboardRecordRefSchema),
  openQuestions: z.array(DashboardRecordRefSchema),
  recentTimeline: z.array(TimelineEventSchema),
});

// Bug 17 (BUGREPORT): cart banks live at flattened offsets >= $10000
// (bank 0 = $0000-$1FFF, bank 8 = $10000-$11FFF, etc.). Widen the
// region/cell/entry start+end fields to accept up to $FFFFFF (1 MB)
// so multi-bank cart layouts pass schema validation. C64 main-CPU
// addresses are still naturally bounded to $FFFF; the wider range
// only matters for cart-internal offsets.
export const MemoryMapRegionSchema = z.object({
  id: IdSchema,
  title: z.string().min(1),
  kind: z.string().min(1),
  start: z.number().int().min(0).max(0xffffff),
  end: z.number().int().min(0).max(0xffffff),
  bank: z.number().int().nonnegative().optional(),
  entityId: IdSchema.optional(),
  findingIds: z.array(IdSchema).default([]),
  status: z.string().min(1),
  confidence: ConfidenceSchema,
  summary: z.string().optional(),
  // Region lives exclusively on a medium (cart bank, disk track) and
  // has no runtime presence by default. UI hides these unless the
  // "show cart-window mapping" toggle is on.
  mediumOnly: z.boolean().default(false),
  // Spec 751 (BUG-034) — this region's kind comes from an annotation
  // reclassification (effective-segments overlay), not the raw heuristic.
  reclassifiedByAnnotation: z.boolean().optional(),
});

export const MemoryMapCellSchema = z.object({
  id: IdSchema,
  start: z.number().int().min(0).max(0xffffff),
  end: z.number().int().min(0).max(0xffffff),
  rowBase: z.number().int().min(0).max(0xffffff),
  columnOffset: z.number().int().min(0).max(0x0f00),
  category: z.enum(["free", "code", "data", "system", "other"]),
  dominantKind: z.string().min(1),
  dominantTitle: z.string().min(1),
  occupancy: z.number().min(0).max(1),
  regionIds: z.array(IdSchema).default([]),
  entityIds: z.array(IdSchema).default([]),
  dominantEntityId: IdSchema.optional(),
  status: z.string().min(1),
  confidence: ConfidenceSchema,
});

export const MemoryMapHighlightSchema = z.object({
  id: IdSchema,
  title: z.string().min(1),
  kind: z.enum(["free-space", "code-block", "data-block", "mapped-block"]),
  start: z.number().int().min(0).max(0xffffff),
  end: z.number().int().min(0).max(0xffffff),
  sizeBytes: z.number().int().nonnegative(),
  entityId: IdSchema.optional(),
  summary: z.string().optional(),
});

export const MemoryMapViewSchema = z.object({
  id: IdSchema,
  kind: z.literal("memory-map"),
  title: z.string().min(1),
  projectId: IdSchema,
  generatedAt: TimestampSchema,
  cellSize: z.number().int().positive(),
  rowStride: z.number().int().positive(),
  cells: z.array(MemoryMapCellSchema),
  highlights: z.array(MemoryMapHighlightSchema),
  regions: z.array(MemoryMapRegionSchema),
});

export const DiskLayoutFileSchema = z.object({
  id: IdSchema,
  title: z.string().min(1),
  type: z.string().min(1),
  origin: z.enum(["kernal", "custom"]).default("kernal"),
  // Spec 750 — an overlaid custom payload span with NO mediumRef is shown on every
  // disk image but flagged unscoped, so the UI badges it "image not yet attributed".
  unscoped: z.boolean().optional(),
  mediumRef: z.string().optional(), // the disk-manifest artifact id this entry is scoped to (if any)
  sizeSectors: z.number().int().nonnegative().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  track: z.number().int().nonnegative().optional(),
  sector: z.number().int().nonnegative().optional(),
  loadAddress: z.number().int().min(0).max(0xffff).optional(),
  relativePath: z.string().optional(),
  entityId: IdSchema.optional(),
  sectorChain: z.array(z.object({
    index: z.number().int().nonnegative(),
    track: z.number().int().positive(),
    sector: z.number().int().nonnegative(),
    nextTrack: z.number().int().nonnegative(),
    nextSector: z.number().int().nonnegative(),
    bytesUsed: z.number().int().nonnegative(),
    isLast: z.boolean(),
  })).default([]),
  loadType: z.enum(["kernal", "custom-loader", "unknown"]).default("unknown"),
  loaderHint: z.string().optional(),
  loaderSource: z.string().optional(),
  color: z.string().optional(),
  packer: z.string().optional(),
  format: z.string().optional(),
  notes: z.array(z.string()).default([]),
  md5: z.string().optional(),
  first16: z.string().optional(),
  last16: z.string().optional(),
  kindGuess: z.string().optional(),
});

export const DiskLayoutSectorCellSchema = z.object({
  id: IdSchema,
  track: z.number().int().positive(),
  sector: z.number().int().nonnegative(),
  angleStart: z.number(),
  angleEnd: z.number(),
  fileId: IdSchema.optional(),
  fileTitle: z.string().optional(),
  occupied: z.boolean(),
  category: z.enum(["free", "free_zero", "free_data", "orphan_allocated", "file", "directory", "bam", "unknown"]),
  color: z.string().optional(),
  // Spec 037 / Sprint 43 Block A: optional payload-level disk hint.
  // Drives a border-overlay layer in the cylindrical heatmap.
  hint: z.enum(["drive-code", "protected", "raw-unanalyzed", "bad-crc", "gap"]).optional(),
});

export const DiskLayoutDiskSchema = z.object({
  artifactId: IdSchema,
  title: z.string().min(1),
  format: z.string().min(1),
  diskName: z.string().optional(),
  diskId: z.string().optional(),
  // Filename on the host filesystem (e.g. "lykia_disk1.d64"). Preferred
  // for UI labels when multiple disks share the same BAM title.
  imageFileName: z.string().optional(),
  // Project-relative path to the raw disk image, when available. The UI
  // uses this to address /api/artifact/raw for sector-level hex views
  // and full-file extraction.
  imageRelativePath: z.string().optional(),
  trackCount: z.number().int().positive(),
  fileCount: z.number().int().nonnegative(),
  sectors: z.array(DiskLayoutSectorCellSchema),
  files: z.array(DiskLayoutFileSchema),
});

export const DiskLayoutViewSchema = z.object({
  id: IdSchema,
  kind: z.literal("disk-layout"),
  title: z.string().min(1),
  projectId: IdSchema,
  generatedAt: TimestampSchema,
  disks: z.array(DiskLayoutDiskSchema),
});

export const CartridgeChipViewSchema = z.object({
  bank: z.number().int().nonnegative(),
  loadAddress: z.number().int().min(0).max(0xffff),
  size: z.number().int().nonnegative(),
  file: z.string().optional(),
  slot: z.enum(["ROML", "ROMH", "ULTIMAX_ROMH", "EEPROM", "OTHER"]).optional(),
});

export const CartridgeBankViewSchema = z.object({
  bank: z.number().int().nonnegative(),
  file: z.string().optional(),
  slots: z.array(z.string()),
  romlChipIndex: z.number().int().nonnegative().optional(),
  romhChipIndex: z.number().int().nonnegative().optional(),
});

export const CartridgeLutRefSchema = z.object({
  lut: z.string().min(1),
  index: z.number().int().nonnegative(),
  destAddress: z.number().int().min(0).max(0xffff).optional(),
});

export const CartridgeLutChunkSpanSchema = z.object({
  bank: z.number().int().nonnegative(),
  offsetInBank: z.number().int().nonnegative(),
  length: z.number().int().nonnegative(),
});

export const CartridgeLutChunkSchema = z.object({
  // Origin (first span) — flat fields kept for backwards compatibility.
  bank: z.number().int().nonnegative(),
  slot: z.enum(["ROML", "ROMH", "ULTIMAX_ROMH"]).default("ROML"),
  offsetInBank: z.number().int().nonnegative(),
  // Total file length, possibly spanning multiple banks. Use `spans[]`
  // for the per-bank physical placement.
  length: z.number().int().nonnegative(),
  // Primary (first) LUT reference — kept flat for backwards compatibility
  // with older snapshots + for the legend swatch.
  lut: z.string().min(1),
  index: z.number().int().nonnegative(),
  destAddress: z.number().int().min(0).max(0xffff).optional(),
  // All LUT entries pointing at this byte-range (same bank + offset +
  // length). Length 1 when only one LUT references the chunk.
  refs: z.array(CartridgeLutRefSchema).default([]),
  // Per-bank physical placement. Always at least one entry; multi-entry
  // arrays describe a file that spans bank boundaries.
  spans: z.array(CartridgeLutChunkSpanSchema).default([]),
  label: z.string().optional(),
  color: z.string().optional(),
  fileRelativePath: z.string().optional(),
  // Optional packer / format hints — populated when the manifest, an
  // analysis artifact, or an annotation tells us how the bytes are
  // encoded. Examples: packer="byteboozer2", format="prg" or "raw_lz".
  packer: z.string().optional(),
  format: z.string().optional(),
  // Free-form notes pulled from the same source. Can carry decoded
  // header info, depack target, or analyst commentary.
  notes: z.array(z.string()).default([]),
});

export const CartridgeSlotLayoutSchema = z.object({
  hardwareTypeName: z.string().optional(),
  slotsPerBank: z.number().int().min(1).max(2),
  bankSize: z.number().int().positive(),
  hasRomh: z.boolean(),
  hasEeprom: z.boolean(),
  isUltimax: z.boolean(),
  canFlash: z.boolean().default(false),
  bankCount: z.number().int().nonnegative(),
  totalRomBytes: z.number().int().nonnegative(),
  eeprom: z
    .object({
      kindHint: z.string().optional(),
      sizeBytes: z.number().int().nonnegative().optional(),
      file: z.string().optional(),
    })
    .optional(),
});

// Spec 785 B3 — a No-Data run found by scanning the chip bytes. `fill` names
// which byte it is made of: $ff = erased flash, $00 = never written. Derived
// from the bytes on every cartridge, flashable or not — never from whatever an
// extractor happened to report.
export const CartridgeEmptyRegionSchema = z.object({
  bank: z.number().int().nonnegative(),
  slot: z.enum(["ROML", "ROMH", "ULTIMAX_ROMH"]).default("ROML"),
  offsetInBank: z.number().int().nonnegative(),
  length: z.number().int().nonnegative(),
  fill: z.enum(["ff", "00"]).default("ff"),
});

export const CartridgeSegmentSchema = z.object({
  bank: z.number().int().nonnegative(),
  slot: z.enum(["ROML", "ROMH", "ULTIMAX_ROMH"]).default("ROML"),
  offsetInBank: z.number().int().nonnegative(),
  length: z.number().int().nonnegative(),
  // Free-form classification: "startup", "cbm80-vector", "eapi", "code",
  // "data", "padding", "unknown". The view-builder fills the obvious
  // ones (CBM80 head, EF EAPI window). LLM annotations may refine.
  kind: z.string().min(1).default("unknown"),
  label: z.string().optional(),
  destAddress: z.number().int().min(0).max(0xffff).optional(),
});

export const CartridgeStartupInfoSchema = z.object({
  hasCbm80Signature: z.boolean(),
  startupBank: z.number().int().nonnegative().optional(),
  startupSlot: z.enum(["ROML", "ROMH", "ULTIMAX_ROMH"]).optional(),
  coldStartVector: z.number().int().min(0).max(0xffff).optional(),
  warmStartVector: z.number().int().min(0).max(0xffff).optional(),
  cbm80Tag: z.string().optional(),
  notes: z.array(z.string()).default([]),
});

// Spec 750.1b — a registered payload projected onto the cartridge bank/slot
// grid (the cart twin of the disk `origin=custom` file overlay). Built from
// entity `mediumSpans` of kind "slot", scoped per image by `mediumRef` (the
// crt-manifest artifact id). EEPROM/OTHER slots list but do not draw on the
// ROML/ROMH bars. `unscoped` = no mediumRef (shown on every cart image, badged).
export const CartridgePayloadChunkSchema = z.object({
  entityId: IdSchema,
  name: z.string().min(1),
  slot: z.enum(["ROML", "ROMH", "ULTIMAX_ROMH", "EEPROM", "OTHER"]),
  // Origin (first span) — flat fields for the legend + backwards-compat.
  bank: z.number().int().nonnegative(),
  offsetInBank: z.number().int().nonnegative(),
  length: z.number().int().nonnegative(),
  // Per-bank physical placement (multi-entry when the payload crosses banks).
  spans: z.array(CartridgeLutChunkSpanSchema).default([]),
  loadAddress: z.number().int().min(0).max(0xffff).optional(),
  format: z.string().optional(),
  packer: z.string().optional(),
  color: z.string().optional(),
  // Spec 750.1 scoping: which cart IMAGE (crt-manifest artifact id) this chunk
  // is on; absent ⇒ unscoped (shown on every cart, badged).
  mediumRef: z.string().optional(),
  unscoped: z.boolean().optional(),
  // Spec 750.2 — WHAT SAYS SO. A chunk with a claim is a span some table points at;
  // one without is a span someone asserted. The view can finally tell them apart.
  claimedByLutId: IdSchema.optional(),
  claimedByLutName: z.string().optional(),
  claimedByRow: z.number().int().nonnegative().optional(),
  // Spec 750.3 — who loads this payload, and who MUTATES it. The second one changes
  // what the span means: a payload some routine writes at runtime is not the object
  // that sits on the medium, and patching the medium alone may not hold.
  loadedBy: z.array(z.object({ entityId: IdSchema, name: z.string() })).default([]),
  writtenBy: z.array(z.object({ entityId: IdSchema, name: z.string() })).default([]),
  notes: z.array(z.string()).default([]),
});

// Spec 750.2 — the TABLE's own footprint. A table is not only what points at payloads;
// it occupies bytes itself, and until now those bytes counted as unclaimed. Drawing the
// index alongside what it indexes is what makes the map a table of contents rather than
// a list of blobs — and it closes a real hole in coverage, because an index nobody
// marked reads as "not yet understood" forever.
export const CartridgeLutTableSchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  layout: z.enum(["packed", "columns"]),
  identityScheme: z.enum(["index", "key-bytes", "nested"]),
  rowCount: z.number().int().nonnegative().optional(),
  /** One span per COLUMN (`columns` layout) or one for the whole record block
   *  (`packed`) — the bytes the table itself takes up. */
  spans: z.array(z.object({
    role: z.string(),
    bank: z.number().int().nonnegative(),
    offsetInBank: z.number().int().nonnegative(),
    length: z.number().int().nonnegative(),
  })).default([]),
  /** How many payloads currently name a row of this table. */
  claimCount: z.number().int().nonnegative().default(0),
  mediumRef: z.string().optional(),
  unscoped: z.boolean().optional(),
});

// Spec 785 B4 — ONE vocabulary for every span drawn on a cartridge. `lutChunks`
// and `payloadChunks` were two names for one idea (a range the LoaderModel says
// is a payload); they are two SOURCES of the same class, not two classes. The
// summary lets the Cartridge view label what a span IS — payload / code island /
// empty — instead of leaving the reader to infer it from which array it came out
// of, and it is the same split block coverage uses (medium-coverage.ts).
// Spec 785 A4 — what the image IS, persisted with the layout, plus the
// mismatches against the cartridge-image artifact the manifest was derived
// from. Without it, two manifests describing two different cartridges in one
// project read as two identical-looking entries.
export const CartridgeIdentitySchema = z.object({
  manifestArtifactId: z.string(),
  hardwareType: z.number().int().nonnegative().optional(),
  bankCount: z.number().int().nonnegative(),
  chipCount: z.number().int().nonnegative(),
  romBytes: z.number().int().nonnegative(),
  imageSizeBytes: z.number().int().nonnegative().optional(),
  imageArtifactId: z.string().optional(),
  imageFileName: z.string().optional(),
  imageBytes: z.number().int().nonnegative().optional(),
  imageSha256: z.string().optional(),
  imageHardwareType: z.number().int().nonnegative().optional(),
  imageName: z.string().optional(),
  mismatches: z.array(z.string()).default([]),
});

export const CartridgeSpanClassSchema = z.enum(["payload", "code-island", "empty"]);

export const CartridgeSpanClassSummarySchema = z.object({
  spanClass: CartridgeSpanClassSchema,
  source: z.enum(["lutChunks", "payloadChunks", "segments", "emptyRegions"]),
  label: z.string().min(1),
  count: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});

export const CartridgeLayoutCartridgeSchema = z.object({
  artifactId: IdSchema,
  title: z.string().min(1),
  /** Spec 909 — the cartridge token (graph ids are `crt/<cart>/<bank>`), the role the owner gave it, and its type by name */
  cart: z.string().optional(),
  role: z.enum(["source", "target", "other"]).optional(),
  roleDeclared: z.boolean().optional(),
  cartridgeType: z.string().optional(),
  cartridgeName: z.string().optional(),
  hardwareType: z.number().int().nonnegative().optional(),
  exrom: z.number().int().nonnegative().optional(),
  game: z.number().int().nonnegative().optional(),
  chips: z.array(CartridgeChipViewSchema),
  banks: z.array(CartridgeBankViewSchema),
  slotLayout: CartridgeSlotLayoutSchema.optional(),
  lutChunks: z.array(CartridgeLutChunkSchema).optional(),
  /** Spec 750.2 — the addressing tables on this image, with their own footprints. */
  lutTables: z.array(CartridgeLutTableSchema).optional(),
  payloadChunks: z.array(CartridgePayloadChunkSchema).optional(),
  emptyRegions: z.array(CartridgeEmptyRegionSchema).optional(),
  segments: z.array(CartridgeSegmentSchema).optional(),
  startup: CartridgeStartupInfoSchema.optional(),
  spanClasses: z.array(CartridgeSpanClassSummarySchema).default([]),
  identity: CartridgeIdentitySchema.optional(),
});

export const CartridgeLayoutViewSchema = z.object({
  id: IdSchema,
  kind: z.literal("cartridge-layout"),
  title: z.string().min(1),
  projectId: IdSchema,
  generatedAt: TimestampSchema,
  cartridges: z.array(CartridgeLayoutCartridgeSchema),
});

// ---------------------------------------------------------------------------
// MediumLayoutView — unified cart/disk abstraction.
//
// A medium has capacity X, a primary index (BAM+dir / cart-LUT), an optional
// secondary index (fastloader-LUT / breadcrumb chain), a boot entry, files,
// resident regions, and empty regions. Disk and cartridge differ only in
// the grid renderer + span shape; everything else maps 1:1.
//
// Phase-1 scope: schema + adapters. The existing DiskLayoutView /
// CartridgeLayoutView types stay untouched and remain the source of truth
// for the current UI panels — adapters convert each one into a normalised
// MediumLayout. Later phases collapse the two UI panels onto this view.
// ---------------------------------------------------------------------------

export const MediumKindSchema = z.enum(["disk", "cartridge"]);

export const MediumSpanSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("sector"),
    track: z.number().int().positive(),
    sector: z.number().int().nonnegative(),
    offsetInSector: z.number().int().nonnegative().default(0),
    length: z.number().int().nonnegative(),
    mediumRef: z.string().optional(), // Spec 750 — which disk image (disk-manifest artifact id)
  }),
  z.object({
    kind: z.literal("slot"),
    bank: z.number().int().nonnegative(),
    slot: z.enum(["ROML", "ROMH", "ULTIMAX_ROMH", "EEPROM", "OTHER"]),
    offsetInBank: z.number().int().nonnegative(),
    length: z.number().int().nonnegative(),
    mediumRef: z.string().optional(), // Spec 750 — which cart image (crt-manifest artifact id)
  }),
]);

export const MediumFileOriginSchema = z.enum([
  "kernal-dir",
  "custom-lut",
  "breadcrumb",
  "lut-chunk",
  "registered-payload",
  "static",
  "unknown",
]);

export const MediumFileSchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  color: z.string().optional(),
  origin: MediumFileOriginSchema.default("unknown"),
  spans: z.array(MediumSpanSchema).default([]),
  loadAddress: z.number().int().min(0).max(0xffff).optional(),
  length: z.number().int().nonnegative(),
  packer: z.string().optional(),
  format: z.string().optional(),
  notes: z.array(z.string()).default([]),
  // Free-form provenance / cross-ref labels surfaced by the adapter
  // (e.g. "lut:tracks", "lut:sprites"). Kept stringly typed so adapters
  // do not need to coordinate on a richer schema yet.
  sourceRefs: z.array(z.string()).default([]),
  // Pointer back to the originating record (disk file id, cart chunk
  // dedup key, …). Lets the UI round-trip from a MediumFile into the
  // existing per-medium inspectors.
  sourceId: z.string().optional(),
  fileRelativePath: z.string().optional(),
});

export const MediumResidentRoleSchema = z.enum([
  "dos",
  "loader",
  "eapi",
  "startup",
  "code",
  "data",
  "padding",
  "unknown",
]);

export const MediumResidentRegionSchema = z.object({
  id: IdSchema,
  role: MediumResidentRoleSchema.default("unknown"),
  label: z.string().optional(),
  spans: z.array(MediumSpanSchema).default([]),
  destAddress: z.number().int().min(0).max(0xffff).optional(),
});

export const MediumEmptyReasonSchema = z.enum([
  "free-bam",
  "flash-empty-ff",
  // Spec 785 B3 — $00 runs are No Data too ("never written"), the cart twin of
  // the disk `free_zero` sector.
  "flash-empty-00",
  "unknown",
]);

export const MediumEmptyRegionSchema = z.object({
  id: IdSchema,
  reason: MediumEmptyReasonSchema.default("unknown"),
  spans: z.array(MediumSpanSchema).default([]),
});

export const MediumBootEntrySchema = z.object({
  pc: z.number().int().min(0).max(0xffff).optional(),
  // Cart: bank/slot of the cold-start vector. Disk: track/sector of the
  // boot block (typically 1/0) or the first dir entry.
  span: MediumSpanSchema.optional(),
  evidence: z.array(z.string()).default([]),
  notes: z.array(z.string()).default([]),
});

export const MediumGridSectorRowSchema = z.object({
  track: z.number().int().positive(),
  sectorCount: z.number().int().positive(),
});

export const MediumGridBankRowSchema = z.object({
  bank: z.number().int().nonnegative(),
  romlChipIndex: z.number().int().nonnegative().optional(),
  romhChipIndex: z.number().int().nonnegative().optional(),
});

export const MediumGridSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("sector-grid"),
    tracks: z.array(MediumGridSectorRowSchema),
    sectors: z.array(DiskLayoutSectorCellSchema),
  }),
  z.object({
    kind: z.literal("bank-grid"),
    banks: z.array(MediumGridBankRowSchema),
    slotLayout: CartridgeSlotLayoutSchema,
    chips: z.array(CartridgeChipViewSchema),
  }),
]);

export const MediumLayoutSchema = z.object({
  id: IdSchema,
  mediumKind: MediumKindSchema,
  mediumLabel: z.string().min(1),
  artifactId: IdSchema,
  capacityBytes: z.number().int().nonnegative(),
  blockSize: z.number().int().positive(),
  imageRelativePath: z.string().optional(),
  imageFileName: z.string().optional(),
  grid: MediumGridSchema,
  files: z.array(MediumFileSchema).default([]),
  resident: z.array(MediumResidentRegionSchema).default([]),
  empty: z.array(MediumEmptyRegionSchema).default([]),
  boot: MediumBootEntrySchema.optional(),
  // Spec 785 A4 — cartridge only for now: hash / hardware type / bank count /
  // image size of the image this layout describes, and any mismatch against the
  // artifact it was derived from.
  identity: CartridgeIdentitySchema.optional(),
});

export const MediumLayoutViewSchema = z.object({
  id: IdSchema,
  kind: z.literal("medium-layout"),
  title: z.string().min(1),
  projectId: IdSchema,
  generatedAt: TimestampSchema,
  mediums: z.array(MediumLayoutSchema),
});

export const AnnotatedListingEntrySchema = z.object({
  id: IdSchema,
  start: z.number().int().min(0).max(0xffffff),
  end: z.number().int().min(0).max(0xffffff),
  title: z.string().min(1),
  kind: z.string().min(1),
  entityId: IdSchema.optional(),
  findingIds: z.array(IdSchema).default([]),
  comment: z.string().optional(),
  confidence: ConfidenceSchema,
  status: z.string().min(1),
});

export const AnnotatedListingViewSchema = z.object({
  id: IdSchema,
  kind: z.literal("annotated-listing"),
  title: z.string().min(1),
  projectId: IdSchema,
  generatedAt: TimestampSchema,
  entries: z.array(AnnotatedListingEntrySchema),
});

export const FlowGraphNodeSchema = z.object({
  id: IdSchema,
  kind: z.string().min(1),
  title: z.string().min(1),
  entityId: IdSchema.optional(),
  summary: z.string().optional(),
  status: z.string().min(1),
  confidence: ConfidenceSchema,
});

export const FlowGraphEdgeSchema = z.object({
  id: IdSchema,
  kind: z.string().min(1),
  title: z.string().min(1),
  from: IdSchema,
  to: IdSchema,
  relationId: IdSchema.optional(),
  summary: z.string().optional(),
  status: z.string().min(1),
  confidence: ConfidenceSchema,
});

export const FlowGraphModeSchema = z.object({
  id: z.enum(["structure", "load", "runtime"]),
  title: z.string().min(1),
  summary: z.string().optional(),
  nodes: z.array(FlowGraphNodeSchema),
  edges: z.array(FlowGraphEdgeSchema),
});

export const FlowGraphViewSchema = z.object({
  id: IdSchema,
  kind: z.literal("flow-graph"),
  title: z.string().min(1),
  projectId: IdSchema,
  generatedAt: TimestampSchema,
  nodes: z.array(FlowGraphNodeSchema),
  edges: z.array(FlowGraphEdgeSchema),
  modes: z.object({
    structure: FlowGraphModeSchema,
    load: FlowGraphModeSchema,
    runtime: FlowGraphModeSchema,
  }).optional(),
});

export const LoadSequenceItemSchema = z.object({
  id: IdSchema,
  key: z.string().min(1),
  order: z.number().int().nonnegative(),
  title: z.string().min(1),
  shortName: z.string().min(1),
  role: z.string().min(1),
  purposeSummary: z.string().optional(),
  status: z.string().min(1),
  confidence: ConfidenceSchema,
  primaryEntityId: IdSchema.optional(),
  entityIds: z.array(IdSchema).default([]),
  artifactIds: z.array(IdSchema).default([]),
  artifactLabels: z.array(z.string()).default([]),
  entryAddresses: z.array(z.number().int().min(0).max(0xffff)).default([]),
  targetRanges: z.array(AddressRangeSchema).default([]),
  sourceKinds: z.array(z.string()).default([]),
  evidenceHints: z.array(z.string()).default([]),
});

export const LoadSequenceEdgeSchema = z.object({
  id: IdSchema,
  kind: z.string().min(1),
  title: z.string().min(1),
  fromItemId: IdSchema,
  toItemId: IdSchema,
  summary: z.string().optional(),
  confidence: ConfidenceSchema,
  evidenceHints: z.array(z.string()).default([]),
});

export const LoadSequenceViewSchema = z.object({
  id: IdSchema,
  kind: z.literal("load-sequence"),
  title: z.string().min(1),
  projectId: IdSchema,
  generatedAt: TimestampSchema,
  items: z.array(LoadSequenceItemSchema),
  edges: z.array(LoadSequenceEdgeSchema),
});

export const WorkspaceUiSnapshotSchema = z.object({
  generatedAt: TimestampSchema,
  project: ProjectMetadataSchema,
  counts: ProjectCountsSchema,
  workflowPlan: WorkflowPlanSchema.optional(),
  workflowState: WorkflowStateSchema.optional(),
  // Spec 773 — the recommended 5-phase lifecycle stage, derived from
  // workflowState.currentPhaseId via the crosswalk (agent-orchestrator/lifecycle.ts).
  // The UI phase-strip reads this for its "recommended/current" badge.
  lifecyclePhase: z.enum(["onboarding", "discovery", "re", "build", "release"]).optional(),
  // Spec 773 — uniform block-coverage per medium (disk + cart, one shape), the
  // signal behind the Discovery→RE gate. unclaimedBlocks>0 = data-bearing blocks
  // no payload has claimed yet → the Discovery cockpit surfaces
  // "disassemble to attribute". Derived (medium-coverage.ts); UI never writes it.
  // Spec 785 B1/B2 — the same three axes byte-exact: Data (dataBytes /
  // emptyBytes), Used (usedBytes / unclaimedBytes, payload claims only) and
  // Identified (identifiedBytes / unidentifiedBytes, disassembly-derived).
  mediumCoverage: z
    .array(
      z.object({
        mediumRef: z.string(),
        mediumKind: z.enum(["disk", "cartridge"]),
        mediumLabel: z.string(),
        dataBlocks: z.number().int().nonnegative(),
        attributedBlocks: z.number().int().nonnegative(),
        unclaimedBlocks: z.number().int().nonnegative(),
        dataBytes: z.number().int().nonnegative().default(0),
        emptyBytes: z.number().int().nonnegative().default(0),
        usedBytes: z.number().int().nonnegative().default(0),
        unclaimedBytes: z.number().int().nonnegative().default(0),
        identifiedBytes: z.number().int().nonnegative().default(0),
        unidentifiedBytes: z.number().int().nonnegative().default(0),
      }),
    )
    .optional(),
  // Spec 773 — read-only project profile (goals/workflow/loader/build/test) so the
  // Onboarding/Build phase-home surfaces can DISPLAY the captured goal + strategy.
  // Mutations stay agent-led (save_project_profile); the UI never writes it.
  projectProfile: ProjectProfileSchema.optional(),
  // Spec 785 §6 — the RECOVERED loaders (the Spec 784 B3 store), so a surface can
  // answer "which loader model?" from the record every payload's derivedBy resolves
  // to, rather than from the free-text `projectProfile.loaderModel` sitting beside
  // it. Those were two records of one fact with nothing reconciling them: the store
  // could hold a fully recovered loader while the profile string — unset, and not
  // writable from the default tool surface — reported "not identified".
  loaderModels: z.array(LoaderModelSchema).default([]),
  recentTimeline: z.array(TimelineEventSchema),
  artifacts: z.array(ArtifactRecordSchema),
  entities: z.array(EntityRecordSchema),
  findings: z.array(FindingRecordSchema),
  relations: z.array(RelationRecordSchema),
  flows: z.array(FlowRecordSchema),
  tasks: z.array(TaskRecordSchema),
  openQuestions: z.array(OpenQuestionRecordSchema),
  checkpoints: z.array(ProjectCheckpointSchema),
  // Spec 730 §7 — artifact version groups so the UI resolver can prefer the
  // current best version (manual or auto) of a payload's source.
  artifactVersionGroups: z.array(ArtifactVersionGroupSchema).default([]),
  views: z.object({
    projectDashboard: ProjectDashboardViewSchema,
    memoryMap: MemoryMapViewSchema,
    diskLayout: DiskLayoutViewSchema,
    cartridgeLayout: CartridgeLayoutViewSchema,
    mediumLayout: MediumLayoutViewSchema.optional(),
    annotatedListing: AnnotatedListingViewSchema,
    loadSequence: LoadSequenceViewSchema,
    flowGraph: FlowGraphViewSchema,
  }),
});

export const RecordListMetaSchema = z.object({
  schemaVersion: z.literal(PROJECT_KNOWLEDGE_SCHEMA_VERSION),
  updatedAt: TimestampSchema,
});

export function createRecordListSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return RecordListMetaSchema.extend({
    items: z.array(itemSchema).default([]),
  });
}

export const ArtifactStoreSchema = createRecordListSchema(ArtifactRecordSchema);
export const ContainerEntryStoreSchema = createRecordListSchema(ContainerEntrySchema);
export const LoaderEntryPointStoreSchema = createRecordListSchema(LoaderEntryPointSchema);
export const LoaderEventStoreSchema = createRecordListSchema(LoaderEventSchema);
export const LutDescriptorStoreSchema = createRecordListSchema(LutDescriptorSchema);
export type LutColumnRole = z.infer<typeof LutColumnRoleSchema>;
export type LutColumn = z.infer<typeof LutColumnSchema>;
export type LutIdentity = z.infer<typeof LutIdentitySchema>;
export type LutDescriptor = z.infer<typeof LutDescriptorSchema>;
export type LutDescriptorStore = z.infer<typeof LutDescriptorStoreSchema>;
export const LoaderModelStoreSchema = createRecordListSchema(LoaderModelSchema);
export type LoaderModel = z.infer<typeof LoaderModelSchema>;
export type LoaderModelStore = z.infer<typeof LoaderModelStoreSchema>;
export const AntiPatternStoreSchema = createRecordListSchema(AntiPatternSchema);
export const PatchRecipeStoreSchema = createRecordListSchema(PatchRecipeSchema);
export const ResourceRegionStoreSchema = createRecordListSchema(ResourceRegionSchema);
export const OperationStoreSchema = createRecordListSchema(OperationSchema);
export const ConstraintRuleStoreSchema = createRecordListSchema(ConstraintRuleSchema);
export const RuntimeScenarioStoreSchema = createRecordListSchema(RuntimeScenarioSchema);
export const RuntimeEventSummaryStoreSchema = createRecordListSchema(RuntimeEventSummarySchema);
export const RuntimeDiffStoreSchema = createRecordListSchema(RuntimeDiffSchema);
export const BuildPipelineStoreSchema = createRecordListSchema(BuildPipelineSchema);
export const BuildRunStoreSchema = createRecordListSchema(BuildRunSchema);
// Spec 822.2: no store schema for entities / findings / relations / open-questions /
// user labels — those records are projected from knowledge/graph.sqlite (records.ts).
export const FlowStoreSchema = createRecordListSchema(FlowRecordSchema);
export const TaskStoreSchema = createRecordListSchema(TaskRecordSchema);
export const ArtifactVersionGroupStoreSchema = createRecordListSchema(ArtifactVersionGroupSchema).extend({
  // Which generation of subject identity the rows are keyed by. Absent means
  // the basename-only one, where two listings with the same filename under
  // different directories were one subject; "located" means the directory is
  // part of the key. A store without the marker is rewritten once, on open.
  subjectIdentity: z.string().optional(),
});

export type ProjectMetadata = z.infer<typeof ProjectMetadataSchema>;
export type PreferredAssembler = z.infer<typeof PreferredAssemblerSchema>;
export type WorkflowPhaseStatus = z.infer<typeof WorkflowPhaseStatusSchema>;
export type WorkflowArtifactExpectation = z.infer<typeof WorkflowArtifactExpectationSchema>;
export type WorkflowPhase = z.infer<typeof WorkflowPhaseSchema>;
export type WorkflowPlan = z.infer<typeof WorkflowPlanSchema>;
export type WorkflowPhaseState = z.infer<typeof WorkflowPhaseStateSchema>;
export type WorkflowState = z.infer<typeof WorkflowStateSchema>;
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;
export type ArtifactVersionEntry = z.infer<typeof ArtifactVersionEntrySchema>;
export type ContainerEntry = z.infer<typeof ContainerEntrySchema>;
export type ContainerEntryStore = z.infer<typeof ContainerEntryStoreSchema>;
export type LoadContext = z.infer<typeof LoadContextSchema>;
export type LoaderEntryPoint = z.infer<typeof LoaderEntryPointSchema>;
export type LoaderEntryPointStore = z.infer<typeof LoaderEntryPointStoreSchema>;
export type LoaderEvent = z.infer<typeof LoaderEventSchema>;
export type LoaderEventStore = z.infer<typeof LoaderEventStoreSchema>;
export type ProjectProfile = z.infer<typeof ProjectProfileSchema>;
export type AntiPattern = z.infer<typeof AntiPatternSchema>;
export type AntiPatternStore = z.infer<typeof AntiPatternStoreSchema>;
export type PatchRecipe = z.infer<typeof PatchRecipeSchema>;
export type PatchRecipeStore = z.infer<typeof PatchRecipeStoreSchema>;
export type ResourceRegion = z.infer<typeof ResourceRegionSchema>;
export type ResourceRegionStore = z.infer<typeof ResourceRegionStoreSchema>;
export type Operation = z.infer<typeof OperationSchema>;
export type OperationStore = z.infer<typeof OperationStoreSchema>;
export type ConstraintRule = z.infer<typeof ConstraintRuleSchema>;
export type ConstraintRuleStore = z.infer<typeof ConstraintRuleStoreSchema>;
export type RuntimeScenario = z.infer<typeof RuntimeScenarioSchema>;
export type RuntimeScenarioStore = z.infer<typeof RuntimeScenarioStoreSchema>;
export type RuntimeEvent = z.infer<typeof RuntimeEventSchema>;
export type RuntimeEventSummary = z.infer<typeof RuntimeEventSummarySchema>;
export type RuntimeEventSummaryStore = z.infer<typeof RuntimeEventSummaryStoreSchema>;
export type RuntimeDiff = z.infer<typeof RuntimeDiffSchema>;
export type RuntimeDiffStore = z.infer<typeof RuntimeDiffStoreSchema>;
export type BuildPipeline = z.infer<typeof BuildPipelineSchema>;
export type BuildPipelineStore = z.infer<typeof BuildPipelineStoreSchema>;
export type BuildStep = z.infer<typeof BuildStepSchema>;
export type BuildRun = z.infer<typeof BuildRunSchema>;
export type BuildRunStore = z.infer<typeof BuildRunStoreSchema>;
export type BuildRunStepResult = z.infer<typeof BuildRunStepResultSchema>;
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;
export type ArtifactScope = z.infer<typeof ArtifactScopeSchema>;
export type EntityRecord = z.infer<typeof EntityRecordSchema>;
export type PayloadFormat = z.infer<typeof PayloadFormatSchema>;
export type FindingRecord = z.infer<typeof FindingRecordSchema>;
export type FindingKind = z.infer<typeof FindingKindSchema>;
export type RelationRecord = z.infer<typeof RelationRecordSchema>;
export type RelationKind = z.infer<typeof RelationKindSchema>;
export type FlowRecord = z.infer<typeof FlowRecordSchema>;
export type TaskRecord = z.infer<typeof TaskRecordSchema>;
export type TaskStatus = z.infer<typeof TaskStatusSchema>;
export type OpenQuestionRecord = z.infer<typeof OpenQuestionRecordSchema>;
export type QuestionStatus = z.infer<typeof QuestionStatusSchema>;
export type UserLabelOverride = z.infer<typeof UserLabelOverrideSchema>;
export type ProjectCheckpoint = z.infer<typeof ProjectCheckpointSchema>;
export type TimelineEvent = z.infer<typeof TimelineEventSchema>;
export type ToolRunRecord = z.infer<typeof ToolRunRecordSchema>;
export type ProjectDashboardView = z.infer<typeof ProjectDashboardViewSchema>;
export type MemoryMapView = z.infer<typeof MemoryMapViewSchema>;
export type DiskLayoutView = z.infer<typeof DiskLayoutViewSchema>;
export type CartridgeLayoutView = z.infer<typeof CartridgeLayoutViewSchema>;
export type CartridgeSpanClass = z.infer<typeof CartridgeSpanClassSchema>;
export type CartridgeIdentityView = z.infer<typeof CartridgeIdentitySchema>;
export type CartridgeSpanClassSummary = z.infer<typeof CartridgeSpanClassSummarySchema>;
export type MediumKind = z.infer<typeof MediumKindSchema>;
export type MediumSpan = z.infer<typeof MediumSpanSchema>;
export type MediumFileOrigin = z.infer<typeof MediumFileOriginSchema>;
export type MediumFile = z.infer<typeof MediumFileSchema>;
export type MediumResidentRole = z.infer<typeof MediumResidentRoleSchema>;
export type MediumResidentRegion = z.infer<typeof MediumResidentRegionSchema>;
export type MediumEmptyReason = z.infer<typeof MediumEmptyReasonSchema>;
export type MediumEmptyRegion = z.infer<typeof MediumEmptyRegionSchema>;
export type MediumBootEntry = z.infer<typeof MediumBootEntrySchema>;
export type MediumGrid = z.infer<typeof MediumGridSchema>;
export type MediumLayout = z.infer<typeof MediumLayoutSchema>;
export type MediumLayoutView = z.infer<typeof MediumLayoutViewSchema>;
export type AnnotatedListingView = z.infer<typeof AnnotatedListingViewSchema>;
export type FlowGraphView = z.infer<typeof FlowGraphViewSchema>;
export type FlowGraphMode = z.infer<typeof FlowGraphModeSchema>;
export type LoadSequenceView = z.infer<typeof LoadSequenceViewSchema>;
export type WorkspaceUiSnapshot = z.infer<typeof WorkspaceUiSnapshotSchema>;
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;
export type ArtifactStore = z.infer<typeof ArtifactStoreSchema>;
export type FlowStore = z.infer<typeof FlowStoreSchema>;
export type TaskStore = z.infer<typeof TaskStoreSchema>;
export type ArtifactVersionRole = z.infer<typeof ArtifactVersionRoleSchema>;
export type ArtifactVersionFormat = z.infer<typeof ArtifactVersionFormatSchema>;
export type ArtifactVersionMember = z.infer<typeof ArtifactVersionMemberSchema>;
export type ArtifactVersionGroup = z.infer<typeof ArtifactVersionGroupSchema>;
export type ArtifactVersionGroupStore = z.infer<typeof ArtifactVersionGroupStoreSchema>;
