// Spec 727 — MCP Tool Use-Case Inventory generator.
// Reads docs/tool-surface-inventory.json + the live tier registry
// (dist/server-tools/tier-tools.js) and emits one classified row PER registered
// tool into docs/mcp-tool-usecase-matrix.{json,md}.
//
// Data-driven: tier is resolved at runtime (never hard-coded). Role / swimlane /
// pathMode / keepDecision come from ordered pattern rules; per-tool text comes
// from a curated map where we are confident, otherwise from a safe per-role
// template that still yields non-empty useWhen / notFor + (for default tools) at
// least one e2eUseCase. So the matrix stays correct even if the inventory grows.
//
// Run: node scripts/gen-mcp-tool-usecase-matrix.mjs
// Gate: node scripts/probe-mcp-tool-usecase-matrix.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const inv = JSON.parse(readFileSync(join(ROOT, "docs/tool-surface-inventory.json"), "utf8"));
const tier = await import(pathToFileURL(`${ROOT}/dist/server-tools/tier-tools.js`).href);
const { tierForTool } = tier;

// Trace reader/writer schema contract (Spec 726 §6a). Convenience readers MUST
// consume the live-writer schema, never the old Spec-217 meta/instructions tables.
const TRACE_SCHEMA = "trace_run + trace_event(run_id,seq,cycle,channel,trigger_kind,capture_kind,data_json) + trace_mark(run_id,cycle,label)";
const TRACE_READERS = new Set([
  "trace_store_info", "trace_store_query", "trace_store_top_pcs", "trace_store_bus_find",
  "trace_store_anchor_list", "trace_store_anchor_find",
  "runtime_query_events", "runtime_swimlane_slice", "runtime_trace_taint",
  "runtime_follow_path", "runtime_profile_loader",
]);
const TRACE_WRITERS = new Set([
  "runtime_session_start", "runtime_mark", "runtime_trace_finalize", "runtime_trace_status",
]);

// Tools that accept a media/trace/source path from the LLM. These resolve through
// the project/path resolver (absolute OR project-relative), never repo cwd.
const PATH_TOOLS = new Set([
  "inspect_disk", "extract_disk", "extract_crt", "disk_sector_allocation",
  // retired-name-ok: the matrix documents the aliases so the old name resolves to the new one
  "disasm", "analyze", "analyze_prg", "disasm_prg", "disasm_raw", "disasm_menu", "assemble_source",
  "write_annotations", "merge_annotations",
  "runtime_session_start", "runtime_media_mount", "runtime_media_swap", "runtime_load_prg",
  "runtime_media_browse", "runtime_sandbox_run",
  "trace_store_info", "trace_store_query", "trace_store_top_pcs", "trace_store_bus_find",
  "trace_store_anchor_list", "trace_store_anchor_find",
  "runtime_query_events", "runtime_swimlane_slice", "runtime_trace_taint",
  "runtime_follow_path", "runtime_profile_loader",
]);

// Dev/scenario-fixture tools that legitimately bind to the repo corpus. Allowed
// ONLY because they are advanced; never default.
const REPO_DEV_TOOLS = new Set([
  "runtime_run_scenario", "runtime_run_scenarios_parallel", "runtime_scenario_list",
  "runtime_scenario_load", "runtime_scenario_save", "runtime_scenario_delete",
  "define_runtime_scenario", "list_runtime_scenarios", "diff_scenario_runs",
]);

// Legacy pre-facade runtime/trace variants → superseded by the Spec 725/726
// default facade. keepDecision = merge, with the successor named.
const LEGACY_SUCCESSOR = {
  runtime_status: "runtime_session_status",
  runtime_save_vsf: "runtime_checkpoint_capture",
  runtime_load_vsf: "runtime_checkpoint_restore",
  runtime_memory_access_map: "runtime_query_events / trace_store_bus_find",
};

// Curated rows for the default surface (Spec 725 §3).
const CURATED = {
  agent_onboard: { role: "workflow", swimlane: "entry-project-baseline", useWhen: "First call in any session: detect a new vs resumed project and load persistent project memory.", notFor: "Mid-task knowledge writes — use save_finding / agent_record_step.", adjacent: ["project_status", "c64re_whats_next", "start_re_workflow"], e2e: ["E2E-A", "E2E-H"] },
  c64re_whats_next: { role: "workflow", swimlane: "entry-project-baseline", useWhen: "Ask the server for the next sensible action when unsure where to continue.", notFor: "Recording a completed step — use agent_record_step.", adjacent: ["agent_propose_next", "project_status"], e2e: ["E2E-A"] },
  agent_propose_next: { role: "workflow", swimlane: "entry-project-baseline", useWhen: "Get a ranked next-action proposal from current project + phase state.", notFor: "Per-artifact phase moves — use the advanced phase tools.", adjacent: ["c64re_whats_next", "agent_record_step"], e2e: ["E2E-A"] },
  agent_record_step: { role: "workflow", swimlane: "validation", useWhen: "After every substantive step, persist what was done + propose the next branch.", notFor: "Storing analysis facts — use save_finding.", adjacent: ["agent_propose_next", "save_finding"], e2e: ["E2E-A", "E2E-C", "E2E-E"] },
  agent_set_role: { role: "workflow", swimlane: "entry-project-baseline", useWhen: "Mark whether you operate as analyst, cartographer or implementer for this work.", notFor: "Choosing a workflow profile — use start_re_workflow.", adjacent: ["start_re_workflow", "agent_onboard"], e2e: ["E2E-A"] },
  start_re_workflow: { role: "workflow", swimlane: "entry-project-baseline", useWhen: "Select the workflow/profile (crack, port, analysis, bugfix) for the project objective.", notFor: "Per-PRG static disassembly — use run_prg_reverse_workflow / disasm.", adjacent: ["agent_set_role", "agent_onboard"], e2e: ["E2E-A"] },
  project_init: { role: "workflow", swimlane: "entry-project-baseline", useWhen: "Initialize a fresh directory as a C64RE project before any knowledge write — the product entry step for a new project.", notFor: "Resuming an existing project — use agent_onboard; choosing a workflow — use start_re_workflow.", adjacent: ["agent_onboard", "start_re_workflow", "project_status"], e2e: ["E2E-A", "E2E-H"] },
  project_launchers: { role: "workflow", swimlane: "entry-project-baseline", useWhen: "The human wants to click to start, stop or restart the workbench UI, or a project folder goes to someone on another system: write the starters for that platform (.desktop / .command / .cmd).", notFor: "Starting the UI yourself — run ./ui.sh start; creating a project — use project_init.", adjacent: ["project_init", "project_status"], e2e: ["E2E-A"] },
  project_inventory_sync: { role: "workflow", swimlane: "entry-project-baseline", useWhen: "Sync the project store with disk: register present-but-untracked files (media, payloads, sidecars, generated + hand-written source), import manifests, and rebuild every view. Run after extraction/disassembly/import or when onboarding/audit reports unregistered files or stale views.", notFor: "Creating a project — use project_init; extracting bytes from media — use extract_disk / extract_crt.", adjacent: ["project_init", "build_all_views", "agent_onboard"], e2e: ["E2E-A", "E2E-B"] },
  unregister_files: { role: "workflow", swimlane: "entry-project-baseline", useWhen: "Take artifact rows back out of the store after a bulk of machine output was registered by mistake — those rows add their bytes to the coverage denominator and nothing to what is understood, and declaring the glob `intentional` afterwards only stops NEW registrations. Also retires a row whose file is gone, and with `move_to` repoints a moved file's row (id, lineage and citations kept).", notFor: "Deleting a file — this never touches disk; hiding infrastructure from the UI — that is the internal flag; removing a row somebody has written about — it refuses those and says why.", adjacent: ["project_inventory_sync", "register_existing_files", "scan_registration_delta"], e2e: ["E2E-A"] },
  agent_next_step: { role: "workflow", swimlane: "entry-project-baseline", useWhen: "Ask the server for the single next product step (+ branch alternatives) derived from real project state — the orchestrated 'what do I do now?'.", notFor: "Running the step — use agent_run_step or the named product tool; recording progress — use agent_record_step.", adjacent: ["agent_run_step", "project_inventory_sync", "agent_onboard"], e2e: ["E2E-A", "E2E-B"] },
  agent_run_step: { role: "workflow", swimlane: "entry-project-baseline", useWhen: "Run a workflow step from agent_next_step: executes the inventory/media-sync step in-process and points at the product tool for every other step.", notFor: "Choosing the step — use agent_next_step; calling internal maintenance helpers — they are wrapped behind product facades.", adjacent: ["agent_next_step", "project_inventory_sync"], e2e: ["E2E-A", "E2E-B"] },
  project_status: { role: "knowledge-read", swimlane: "entry-project-baseline", useWhen: "Report whether the directory is a project and summarise its state.", notFor: "Listing individual artifacts — use list_artifacts.", adjacent: ["get_project_profile", "agent_onboard"], e2e: ["E2E-A", "E2E-H"] },
  get_project_profile: { role: "knowledge-read", swimlane: "entry-project-baseline", useWhen: "Read the active project's profile / objective / workflow selection.", notFor: "Mutating the profile — use start_re_workflow.", adjacent: ["project_status"], e2e: ["E2E-A"] },
  list_artifacts: { role: "knowledge-read", swimlane: "entry-project-baseline", useWhen: "List tracked artifacts (media, payloads, disasm, views).", notFor: "Reading one artifact's content — use read_artifact.", adjacent: ["read_artifact", "list_payloads"], e2e: ["E2E-A"] },
  list_payloads: { role: "knowledge-read", swimlane: "entry-project-baseline", useWhen: "List executable payloads discovered in media.", notFor: "Disassembling one payload — use disasm.", adjacent: ["list_artifacts", "disasm"], e2e: ["E2E-A"] },
  list_findings: { role: "knowledge-read", swimlane: "validation", useWhen: "Review recorded findings for the project.", notFor: "Creating a finding — use save_finding.", adjacent: ["save_finding", "list_open_questions"], e2e: ["E2E-A"] },
  list_open_questions: { role: "knowledge-read", swimlane: "validation", useWhen: "Review unresolved open questions.", notFor: "Asking a new question — use save_open_question.", adjacent: ["save_open_question"], e2e: ["E2E-A"] },
  list_entities: { role: "knowledge-read", swimlane: "asset-linking", useWhen: "List project entities (routines, assets, structures).", notFor: "Creating an entity — use save_entity.", adjacent: ["save_entity", "link_entities"], e2e: ["E2E-D"] },
  list_flows: { role: "knowledge-read", swimlane: "disassembly-improve", useWhen: "List recorded control/loader flows.", notFor: "Building a memory map — use build_memory_map.", adjacent: ["build_memory_map"], e2e: ["E2E-C"] },
  read_artifact: { role: "knowledge-read", swimlane: "entry-project-baseline", useWhen: "Read the content of a tracked artifact by id/path.", notFor: "Raw disk/CRT inspection — use inspect_disk / extract_crt.", adjacent: ["list_artifacts"], e2e: ["E2E-A"] },
  get_artifact_lineage: { role: "knowledge-read", swimlane: "validation", useWhen: "Trace an artifact's version lineage / derivation.", notFor: "Listing all artifacts — use list_artifacts.", adjacent: ["list_artifacts"], e2e: ["E2E-A"] },
  ram_report: { role: "knowledge-read", swimlane: "disassembly-improve", useWhen: "Read the project's RAM-usage hypotheses report.", notFor: "Live memory reads — use runtime_monitor_memory.", adjacent: ["build_memory_map", "runtime_monitor_memory"], e2e: ["E2E-C"] },
  save_finding: { role: "knowledge-write", swimlane: "validation", useWhen: "Persist an evidence-backed conclusion (routine, protection, asset origin).", notFor: "Transient chat notes — persist only durable conclusions.", adjacent: ["save_open_question", "link_entities", "agent_record_step"], e2e: ["E2E-A", "E2E-B", "E2E-C", "E2E-D"] },
  save_entity: { role: "knowledge-write", swimlane: "asset-linking", useWhen: "Record a named entity (routine/asset/struct) to link evidence to.", notFor: "Free-text conclusions — use save_finding.", adjacent: ["link_entities", "save_finding"], e2e: ["E2E-D"] },
  save_open_question: { role: "knowledge-write", swimlane: "validation", useWhen: "Record an unresolved question needing human input or later evidence.", notFor: "A settled conclusion — use save_finding.", adjacent: ["list_open_questions"], e2e: ["E2E-A"] },
  propose_annotations: { role: "disassembly", swimlane: "disassembly-improve", useWhen: "Write a draft annotation set (labels/segments/routine docs) for review.", notFor: "Applying + rebuilding — use disasm with annotations.", adjacent: ["disasm", "save_finding"], e2e: ["E2E-C"] },
  write_annotations: { role: "disassembly", swimlane: "disassembly-improve", useWhen: "Write the annotations file for a payload from structured segments/labels/routines — the door that turns a reading of the listing into <stem>_annotations.json, refusing a bad entry before the file exists.", notFor: "A first guess to review by hand — use propose_annotations; combining several sessions' fragments — use merge_annotations.", adjacent: ["disasm", "propose_annotations", "save_finding"], e2e: ["E2E-C"] },
  merge_annotations: { role: "disassembly", swimlane: "disassembly-improve", useWhen: "Fold several readings of one payload into one annotations file — every contradiction refused by naming both sides, every resolution recorded in the project as a finding saying who claimed what, which one won and why.", notFor: "One reading — use write_annotations; a draft to review by hand — use propose_annotations.", adjacent: ["write_annotations", "disasm", "read_finding"], e2e: ["E2E-C"] },
  link_payload_to_asm: { role: "knowledge-write", swimlane: "asset-linking", useWhen: "Link a payload/byte range to its disassembly + evidence.", notFor: "Linking two entities — use link_entities.", adjacent: ["link_entities", "save_finding"], e2e: ["E2E-D"] },
  register_payload: { role: "knowledge-write", swimlane: "asset-linking", useWhen: "Register a carved code-derived/custom-loader load (no CBM dir / no on-disk LUT) as a first-class payload — pass source_prg_path, load_address, format and medium_spans (track/sector) so it renders on the disk view at its T/S, in the memory map at its load address, and in list_payloads with load/fmt/src/asm.", notFor: "Thin name-only records — never use save_entity kind=payload; ASM-only links — use link_payload_to_asm.", adjacent: ["link_payload_to_asm", "list_payloads", "disasm"], e2e: ["E2E-D"] },
  link_entities: { role: "knowledge-write", swimlane: "asset-linking", useWhen: "Relate two project entities (e.g. asset → producing routine).", notFor: "Linking a payload to code — use link_payload_to_asm.", adjacent: ["save_entity", "link_payload_to_asm"], e2e: ["E2E-D"] },
  inspect_disk: { role: "media-ingress", swimlane: "entry-project-baseline", useWhen: "Inspect a .d64/.g64 directory + layout from any absolute/project path.", notFor: "Extracting payloads — use extract_disk.", adjacent: ["extract_disk", "disk_sector_allocation"], e2e: ["E2E-A", "E2E-H"] },
  extract_disk: { role: "media-ingress", swimlane: "entry-project-baseline", useWhen: "Extract files/payloads from a disk image into project artifacts.", notFor: "Just listing the directory — use inspect_disk.", adjacent: ["inspect_disk", "list_payloads"], e2e: ["E2E-A", "E2E-H"] },
  extract_crt: { role: "media-ingress", swimlane: "entry-project-baseline", useWhen: "Extract banks/chips from a .crt cartridge into project artifacts.", notFor: "Live cartridge boot — use runtime_session_start / runtime_media_mount.", adjacent: ["runtime_media_mount"], e2e: ["E2E-A", "E2E-H"] },
  // The useWhen here said "Map BAM/sector allocation" until issue #24. It never read the
  // BAM — ownership comes from the extraction manifest — and the wrong half of that
  // sentence is the half that cost someone a disk: on a track/sector-addressed medium the
  // BAM does not describe occupancy, so a tool description that offers it as the free-list
  // is an invitation to overwrite a live chain.
  disk_sector_allocation: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Map per-track/sector ownership of an extracted disk from its MANIFEST — who owns each sector, what is unclaimed, where owners overlap. The BAM is not read.", notFor: "File extraction — use extract_disk. Deciding where it is safe to WRITE: the BAM's free list does not describe occupancy on a track/sector-addressed disk — walk the chains and answer writable-space.", adjacent: ["inspect_disk"], e2e: ["E2E-A"] },
  analyze: { role: "static-analysis", swimlane: "disassembly-improve", useWhen: "Run the 9-analyzer heuristic pass over bytes — headed or not — to find code/data/assets; pass load_address and they are raw and start there, leave it out and the file's first two bytes are read as one.", notFor: "Producing assembly text — use disasm.", adjacent: ["disasm", "inspect_address_range"], e2e: ["E2E-C"] },
  disasm: { role: "disassembly", swimlane: "disassembly-improve", useWhen: "Disassemble bytes to ASM with a rebuild proof; the load address decides how they are read, never the file name. Pass 2 consumes annotations and an analysis, which it finds by asking the project store when none is named.", notFor: "Heuristic-only scan — use analyze.", adjacent: ["analyze", "propose_annotations", "runtime_resolve_pc"], e2e: ["E2E-C"] },
  analyze_prg: { role: "static-analysis", swimlane: "disassembly-improve", useWhen: "The old name for analyze, kept for one release; it renders identically and says so in its answer.", notFor: "New work — use analyze, which takes headerless bytes too.", adjacent: ["analyze", "disasm"], e2e: ["E2E-C"] },
  disasm_prg: { role: "disassembly", swimlane: "disassembly-improve", useWhen: "The old name for disasm on a file that carries a 2-byte load header, kept for one release; it renders identically and says so in its answer.", notFor: "New work — use disasm, which takes either reading.", adjacent: ["disasm", "propose_annotations", "runtime_resolve_pc"], e2e: ["E2E-C"] },
  disasm_raw: { role: "disassembly", swimlane: "disassembly-improve", useWhen: "The old name for disasm on bytes with no load header, kept for one release; it renders identically and says so in its answer.", notFor: "New work — use disasm with a load_address.", adjacent: ["disasm", "analyze"], e2e: ["E2E-C"] },
  disasm_menu: { role: "disassembly", swimlane: "disassembly-improve", useWhen: "Disassemble a specific menu/region with chosen entry points.", notFor: "Whole-PRG disasm — use disasm.", adjacent: ["disasm"], e2e: ["E2E-C"] },
  inspect_address_range: { role: "static-analysis", swimlane: "disassembly-improve", useWhen: "Inspect a byte/address range of a payload statically.", notFor: "Live memory — use runtime_monitor_memory.", adjacent: ["analyze", "runtime_monitor_memory"], e2e: ["E2E-C"] },
  // Spec 823 — the knowledge graph's five doors (thin over src/knowledge-graph).
  graph_find: { role: "knowledge-read", swimlane: "disassembly-improve", useWhen: "Resolve a name, address, register or ROM entry to graph nodes with stable ids — the start of any structural question.", notFor: "Where a topic is described in prose — use project_search.", adjacent: ["graph_node", "graph_edges", "project_search"], e2e: ["E2E-C"] },
  graph_node: { role: "knowledge-read", swimlane: "disassembly-improve", useWhen: "The card for one node: label vs human name, edge counts, hardware/ROM/ZP touched, runtime observation.", notFor: "Walking the neighbourhood — use graph_edges.", adjacent: ["graph_find", "graph_edges"], e2e: ["E2E-C"] },
  graph_edges: { role: "knowledge-read", swimlane: "disassembly-improve", useWhen: "Callers, callees, readers, writers, references, ROM/ZP/hardware use, indirect accesses — direction × kind × origin.", notFor: "A route between two nodes — use graph_path.", adjacent: ["graph_node", "graph_path", "inspect_address_range"], e2e: ["E2E-C"] },
  graph_path: { role: "knowledge-read", swimlane: "disassembly-improve", useWhen: "Shortest control-flow path between two nodes with per-hop evidence.", notFor: "A node's direct edges — use graph_edges.", adjacent: ["graph_edges", "graph_find"], e2e: ["E2E-C"] },
  graph_overview: { role: "knowledge-read", swimlane: "entry-project-baseline", useWhen: "The structural map of a project: entries, IRQ handlers, banking sites, hot hardware/ROM/ZP, unresolved indirect accesses.", notFor: "One node — use graph_node.", adjacent: ["graph_find", "project_status"], e2e: ["E2E-C"] },
  graph_remove_owner: { role: "knowledge-write", swimlane: "disassembly-improve", useWhen: "Drop one owner (a scratch or preview render) from the graph: its generated rows and the rows its annotations file imported; without owner it lists the owners; dry_run counts first.", notFor: "Knowledge written through a door (findings, entities, questions, labels) — it never touches those; a trace run — use remove-run; the files on disk.", adjacent: ["disasm", "graph_overview"], e2e: ["E2E-C"] },
  assemble_source: { role: "disassembly", swimlane: "validation", useWhen: "Assemble ASM (KickAss/64tass) to verify a byte-identical rebuild.", notFor: "Disassembly — use disasm.", adjacent: ["disasm"], e2e: ["E2E-C"] },
  // Spec 829 — a BASIC PRG is not 6502; disasm renders its token bytes as garbage.
  basic_list: { role: "static-analysis", swimlane: "disassembly-improve", useWhen: "Read a BASIC V2 PRG: walk its line records, detokenise, name the PETSCII control codes, and report the SYS targets that hand control to machine code.", notFor: "A machine-code payload — use analyze then disasm.", adjacent: ["disasm", "analyze", "basic_tokenize"], e2e: ["E2E-C"] },
  basic_tokenize: { role: "static-analysis", swimlane: "disassembly-improve", useWhen: "Turn BASIC V2 source text back into a .prg — a loader stub, or an edited listing. The round trip with basic_list is byte-identical.", notFor: "Assembling 6502 source — use assemble_source.", adjacent: ["basic_list", "assemble_source"], e2e: ["E2E-C"] },
  c64ref_lookup: { role: "static-analysis", swimlane: "disassembly-improve", useWhen: "Look up a KERNAL/BASIC/hardware address or symbol meaning.", notFor: "Resolving a runtime PC to source — use runtime_resolve_pc.", adjacent: ["runtime_resolve_pc", "disasm"], e2e: ["E2E-C"] },
  build_all_views: { role: "view-docs", swimlane: "validation", useWhen: "Regenerate every human view model for the project.", notFor: "One specific view — use the targeted build_* tool.", adjacent: ["build_project_dashboard", "render_docs"], e2e: ["E2E-A"] },
  build_project_dashboard: { role: "view-docs", swimlane: "validation", useWhen: "Build/refresh the project dashboard view after inventory or findings change.", notFor: "Memory map — use build_memory_map.", adjacent: ["build_all_views"], e2e: ["E2E-A"] },
  build_memory_map: { role: "view-docs", swimlane: "disassembly-improve", useWhen: "Build the project memory-map view.", notFor: "Annotated listing — use build_annotated_listing_view.", adjacent: ["ram_report", "build_annotated_listing_view"], e2e: ["E2E-C"] },
  build_annotated_listing_view: { role: "view-docs", swimlane: "disassembly-improve", useWhen: "Render the annotated disassembly listing view.", notFor: "Raw disasm text — use disasm.", adjacent: ["disasm", "build_memory_map"], e2e: ["E2E-C"] },
  render_docs: { role: "view-docs", swimlane: "validation", useWhen: "Render project documentation/report outputs.", notFor: "Building interactive views — use build_all_views.", adjacent: ["build_all_views"], e2e: ["E2E-A"] },
  suggest_depacker: { role: "static-analysis", swimlane: "disassembly-improve", useWhen: "Identify the likely packer/cruncher of a payload.", notFor: "Actually unpacking — use try_depack.", adjacent: ["try_depack"], e2e: ["E2E-C"] },
  // The sandbox_* pair and the manifest bulk-register are NOT maintenance: the
  // name-prefix fallback below reads them that way, which hid them from every
  // playbook. Running a game's own depacker over its packed bytes IS the static
  // path, and registering a manifest's payloads is media ingress.
  sandbox_depack: { role: "static-analysis", swimlane: "disassembly-improve", useWhen: "Run the game's OWN 6502 depacker over packed bytes and get the plaintext back — the static path when the packer is custom.", notFor: "A known packer format — use try_depack; discovering structure by running the game — read the loader first.", adjacent: ["try_depack", "suggest_depacker", "sandbox_6502_run"], e2e: ["E2E-C"] },
  sandbox_6502_run: { role: "static-analysis", swimlane: "disassembly-improve", useWhen: "Run a 6502 routine in an isolated flat-64K sandbox to see what it produces — a decoder, a table builder, a checksum.", notFor: "Anything that needs a real machine (VIC, CIA, the drive) — use a sandbox run of the medium instead.", adjacent: ["sandbox_depack", "runtime_sandbox_run"], e2e: ["E2E-C"] },
  register_payloads_from_manifest: { role: "media-ingress", swimlane: "entry-project-baseline", useWhen: "Bulk-register every payload a loader-extraction manifest describes — the medium-agnostic path from an extraction to project payloads.", notFor: "One payload by hand — use register_payload; checking the extraction against what the loader really read — use validate_extraction.", adjacent: ["register_payload", "validate_extraction", "project_inventory_sync"], e2e: ["E2E-B"] },
  runtime_diff_snapshots: { role: "runtime-inspect", swimlane: "change-intervention", useWhen: "See exactly what changed between two snapshot FILES — RAM changed ranges plus CPU/CIA/VIC/SID state.", notFor: "A per-component equivalence verdict — use runtime_component_diff; what changed over TIME in one run — use runtime_swimlane_slice.", adjacent: ["runtime_component_diff", "runtime_checkpoint_capture"], e2e: ["E2E-D"] },
  try_depack: { role: "static-analysis", swimlane: "disassembly-improve", useWhen: "Attempt to unpack a packed payload into a usable image.", notFor: "Identifying the packer only — use suggest_depacker.", adjacent: ["suggest_depacker"], e2e: ["E2E-C"] },
  run_prg_reverse_workflow: { role: "workflow", swimlane: "disassembly-improve", useWhen: "Run the end-to-end per-PRG analyze→disasm→verify workflow.", notFor: "Project-level workflow selection — use start_re_workflow.", adjacent: ["analyze", "disasm"], e2e: ["E2E-C"] },
  runtime_session_start: { role: "runtime-control", swimlane: "runtime-explore", useWhen: "Start the Headless product runtime; pass disk_path/crt_path/prg_path + optional trace_out + trace_domains for durable capture. Disk-boot trace sequence: start(disk_path,trace_out) → session_run to BASIC READY → mark('basic-ready') → type('LOAD\"*\",8,1\\rRUN\\r') → session_run to stable screen → mark('loaded-or-title') → trace_finalize.", notFor: "Scenario fixtures — those are advanced internal-dev paths.", adjacent: ["runtime_session_run", "runtime_mark", "runtime_trace_finalize", "runtime_media_mount"], e2e: ["E2E-B", "E2E-C", "E2E-H"] },
  runtime_session_status: { role: "runtime-control", swimlane: "runtime-explore", useWhen: "Read the live session's run state / cycle / media.", notFor: "Register dump — use runtime_monitor_registers.", adjacent: ["runtime_session_run", "runtime_monitor_registers"], e2e: ["E2E-B"] },
  runtime_session_run: { role: "runtime-control", swimlane: "runtime-explore", useWhen: "Advance the live session (instruction budget or until a stable-screen/PC condition).", notFor: "Single-step — use runtime_step_into / runtime_step_over.", adjacent: ["runtime_until", "runtime_mark"], e2e: ["E2E-B", "E2E-C"] },
  runtime_session_close: { role: "runtime-control", swimlane: "runtime-explore", useWhen: "Close a session when finished — stops the run loop (else it pegs a core ~100%), finalizes an active trace, frees the session. The clean alternative to killing the process.", notFor: "Pausing to inspect then resuming — keep the session and use runtime_session_run; finalizing only a trace — use runtime_trace_finalize.", adjacent: ["runtime_session_start", "runtime_trace_finalize"], e2e: ["E2E-B"] },
  runtime_media_browse: { role: "runtime-control", swimlane: "runtime-explore", useWhen: "List media available to mount in the active project.", notFor: "Mounting — use runtime_media_mount.", adjacent: ["runtime_media_mount"], e2e: ["E2E-B"] },
  runtime_media_mount: { role: "media-ingress", swimlane: "runtime-explore", useWhen: "Mount a .d64/.g64 to drive 8 (or .crt) in the live session via the 709 ingress service.", notFor: "Swapping a mounted disk — use runtime_media_swap.", adjacent: ["runtime_media_swap", "runtime_media_unmount"], e2e: ["E2E-B", "E2E-H"] },
  runtime_media_unmount: { role: "media-ingress", swimlane: "runtime-explore", useWhen: "Eject media from a drive/cartridge slot.", notFor: "Mounting — use runtime_media_mount.", adjacent: ["runtime_media_mount"], e2e: ["E2E-B"] },
  runtime_media_swap: { role: "media-ingress", swimlane: "runtime-explore", useWhen: "Swap the drive-8 disk mid-session (checkpointed branch event).", notFor: "Initial mount — use runtime_media_mount.", adjacent: ["runtime_media_mount"], e2e: ["E2E-B"] },
  runtime_folder_device: { role: "media-ingress", swimlane: "runtime-explore", useWhen: "Put a host folder or an SD2IEC card on a session's IEC bus (attach), take it off (detach) or list what is attached and its events.", notFor: "A disk image in a drive — use runtime_media_mount.", adjacent: ["runtime_media_mount", "runtime_sandbox_start"], e2e: ["E2E-B"] },
  runtime_type: { role: "runtime-control", swimlane: "runtime-explore", useWhen: "Type text/commands and press non-printing keys ({F1}-{F8}, {RUN/STOP}, {CRSR DOWN}, {SHIFT+RETURN}) in the live machine, e.g. LOAD\"*\",8,1\\rRUN\\r.", notFor: "Joystick/fire — use runtime_joystick.", adjacent: ["runtime_joystick", "runtime_session_run"], e2e: ["E2E-B"] },
  runtime_joystick: { role: "runtime-control", swimlane: "runtime-explore", useWhen: "Send joystick direction/fire into the live machine.", notFor: "Keyboard — use runtime_type.", adjacent: ["runtime_type"], e2e: ["E2E-B"] },
  runtime_load_prg: { role: "media-ingress", swimlane: "runtime-explore", useWhen: "Load a .prg into RAM (load) or load+run (inject-run) in the live session.", notFor: "Disk mount — use runtime_media_mount.", adjacent: ["runtime_session_start", "runtime_type"], e2e: ["E2E-H"] },
  runtime_render_screen: { role: "runtime-inspect", swimlane: "freeze-inspect", useWhen: "Render the current C64 screen as evidence of a visible state.", notFor: "Pixel→RAM resolution — use runtime_vic_inspect_at.", adjacent: ["runtime_checkpoint_capture", "runtime_vic_inspect_at"], e2e: ["E2E-B", "E2E-D"] },
  runtime_monitor_registers: { role: "runtime-monitor", swimlane: "freeze-inspect", useWhen: "Read CPU registers/flags at a paused state.", notFor: "Memory bytes — use runtime_monitor_memory.", adjacent: ["runtime_monitor_memory", "runtime_monitor_disasm"], e2e: ["E2E-D"] },
  runtime_monitor_memory: { role: "runtime-monitor", swimlane: "freeze-inspect", useWhen: "Read live RAM/IO bytes at a paused state.", notFor: "Static payload bytes — use inspect_address_range.", adjacent: ["runtime_monitor_registers", "inspect_address_range"], e2e: ["E2E-D"] },
  // Spec 716.3 — the door that gets you a machine at all. Named here rather than left
  // to the namespace default, because "part of the headless runtime facade" is exactly
  // wrong for it: it is what you reach for when there is no runtime to have a facade over.
  runtime_keep_alive: { role: "runtime-control", swimlane: "entry-project-baseline", useWhen: "You still need the machine but are about to go quiet — a long think, a human checking the screen, a trace to come back to. The runtime C64RE starts ends itself after 10 min with no request, no A/V viewer and no recording trace; minutes holds it that long, forever until it is stopped.", notFor: "A machine of your own (runtime_sandbox_run ends with its call), or a runtime started by hand (it has no idle exit).", adjacent: ["runtime_session_status", "runtime_session_start"], e2e: ["E2E-B"] },
  runtime_backend: { role: "runtime-control", swimlane: "entry-project-baseline", useWhen: "The work has to run on a C64 Ultimate instead of the emulator, or you need to know which one the runtime_* tools are driving. Lists the Ultimates that answer (each with its reason: stock core, our core without the monitor app, offered), probes one, starts the monitor app over REST, and selects the device or the emulator again. The choice is explicit; nothing falls back or switches by itself.", notFor: "A machine of your own (runtime_sandbox_run, runtime_scene_reel — always the emulator), or the state of the machine you are driving (runtime_session_status names the backend).", adjacent: ["runtime_session_status", "runtime_sandbox_run", "runtime_session_start"], e2e: ["E2E-B"] },
  runtime_install: { role: "runtime-control", swimlane: "entry-project-baseline", useWhen: "No runtime daemon is installed and a runtime tool just said so. Fetches the pinned TRX64 build for this platform, checksum-verified, into a per-version cache.", notFor: "A daemon you already have (set C64RE_TRX64_BIN) or one already running (set C64RE_RUNTIME_ENDPOINT); and it does not supply ROMs, which are yours.", adjacent: ["runtime_session_start", "runtime_session_status"], e2e: ["E2E-B"] },
  runtime_monitor_disasm: { role: "runtime-monitor", swimlane: "freeze-inspect", useWhen: "Disassemble around the live PC at a paused state.", notFor: "Static PRG disasm — use disasm.", adjacent: ["runtime_monitor_registers", "runtime_resolve_pc"], e2e: ["E2E-D"] },
  runtime_step_into: { role: "runtime-monitor", swimlane: "freeze-inspect", useWhen: "Single-step one instruction, entering subroutines.", notFor: "Stepping over a JSR — use runtime_step_over.", adjacent: ["runtime_step_over", "runtime_until"], e2e: ["E2E-D"] },
  runtime_step_over: { role: "runtime-monitor", swimlane: "freeze-inspect", useWhen: "Single-step over a JSR without entering it.", notFor: "Entering the call — use runtime_step_into.", adjacent: ["runtime_step_into"], e2e: ["E2E-D"] },
  runtime_until: { role: "runtime-control", swimlane: "runtime-explore", useWhen: "Run until a PC/condition (e.g. stable screen) is reached.", notFor: "Fixed instruction budget — use runtime_session_run.", adjacent: ["runtime_session_run"], e2e: ["E2E-B", "E2E-C"] },
  runtime_resolve_pc: { role: "runtime-monitor", swimlane: "disassembly-improve", useWhen: "Resolve a runtime PC to a payload/source location for annotation evidence.", notFor: "Symbol/ROM lookup — use c64ref_lookup.", adjacent: ["disasm", "c64ref_lookup"], e2e: ["E2E-C"] },
  runtime_vic_inspect_at: { role: "runtime-inspect", swimlane: "freeze-inspect", useWhen: "Resolve a screen pixel/cell to VIC/RAM evidence on a paused checkpoint.", notFor: "Whole-screen capture — use runtime_render_screen.", adjacent: ["runtime_render_screen", "runtime_monitor_memory"], e2e: ["E2E-D"] },
  // These two had curated text in the OUTPUT and no entry here, so the committed
  // matrix was hand-edited and the next regeneration silently demoted both to the
  // per-role template ("Part of the Headless runtime facade."). Restored verbatim from
  // the committed rows: the generator is the source, the docs are the artifact.
  runtime_vic_inspect_region: { role: "runtime-inspect", swimlane: "freeze-inspect", useWhen: "Ask what an on-screen OBJECT is made of: a rectangle of the frozen picture resolved to the distinct VIC/RAM sources drawing it.", notFor: "One pixel — use runtime_vic_inspect_at. Where the bytes came FROM — use runtime_vic_origin.", adjacent: ["runtime_vic_inspect_at", "runtime_vic_origin", "runtime_render_screen"], e2e: ["E2E-D"] },
  runtime_vic_origin: { role: "runtime-inspect", swimlane: "freeze-inspect", useWhen: "Tie something visible on screen back to where its bytes came from — an exact byte-hash match against the mounted medium, plus what the project already knows about that asset.", notFor: "What a pixel IS right now — use runtime_vic_inspect_at. A whole object's composition — use runtime_vic_inspect_region.", adjacent: ["runtime_vic_inspect_at", "runtime_vic_inspect_region", "save_finding"], e2e: ["E2E-D"] },
  runtime_mark: { role: "trace-capture", swimlane: "trace-capture", useWhen: "Stamp a phase mark (boot/title/loader/gameplay) into the active trace.", notFor: "Querying marks — use trace_store_anchor_list.", adjacent: ["runtime_session_start", "runtime_trace_finalize", "trace_store_anchor_list"], e2e: ["E2E-B"] },
  runtime_trace_finalize: { role: "trace-capture", swimlane: "trace-capture", useWhen: "Drain + close the live trace into a durable trace.duckdb.", notFor: "Starting a trace — use runtime_session_start(trace_out).", adjacent: ["runtime_session_start", "runtime_mark"], e2e: ["E2E-B"] },
  runtime_trace_status: { role: "trace-capture", swimlane: "trace-capture", useWhen: "Check whether a live trace is active + its queue/row counts.", notFor: "Reading rows — use runtime_query_events / trace_store_*.", adjacent: ["runtime_trace_finalize"], e2e: ["E2E-B"] },
  runtime_query_events: { role: "trace-query", swimlane: "trace-analysis", useWhen: "Query trace events by family/cycle/pc/addr against a trace.duckdb.", notFor: "Custom SQL — use trace_store_query only for one-off questions.", adjacent: ["trace_store_top_pcs", "trace_store_bus_find"], e2e: ["E2E-B", "E2E-I"] },
  runtime_swimlane_slice: { role: "trace-query", swimlane: "trace-analysis", useWhen: "Get a bounded multi-lane (c64/drive/iec/$dd00) slice around a cycle window.", notFor: "Single-family event list — use runtime_query_events.", adjacent: ["runtime_query_events", "trace_store_bus_find"], e2e: ["E2E-B"] },
  runtime_trace_taint: { role: "trace-query", swimlane: "trace-analysis", useWhen: "Track how a value/address propagates through the trace.", notFor: "Top PCs — use trace_store_top_pcs.", adjacent: ["runtime_follow_path"], e2e: ["E2E-B"] },
  runtime_follow_path: { role: "trace-query", swimlane: "trace-analysis", useWhen: "Follow a pointer/path of accesses through the trace.", notFor: "Taint propagation — use runtime_trace_taint.", adjacent: ["runtime_trace_taint"], e2e: ["E2E-B"] },
  runtime_profile_loader: { role: "trace-query", swimlane: "trace-analysis", useWhen: "Profile loader phases / hot PCs / IEC activity from a trace.", notFor: "Generic event query — use runtime_query_events.", adjacent: ["runtime_query_events", "trace_store_top_pcs"], e2e: ["E2E-B"] },
  trace_store_info: { role: "trace-query", swimlane: "trace-analysis", useWhen: "Summarise a trace.duckdb: run, event/channel/mark counts.", notFor: "Per-event rows — use runtime_query_events.", adjacent: ["trace_store_top_pcs", "runtime_query_events"], e2e: ["E2E-B", "E2E-I"] },
  trace_store_query: { role: "trace-query", swimlane: "trace-analysis", useWhen: "Escape hatch for one-off custom SQL after the convenience readers cover the shape.", notFor: "Normal workflow — prefer trace_store_info/top_pcs/bus_find + runtime_query_events.", adjacent: ["runtime_query_events", "trace_store_info"], e2e: ["E2E-I"] },
  trace_store_top_pcs: { role: "trace-query", swimlane: "trace-analysis", useWhen: "Get the most-executed PCs (executed-code set) for a cpu lane.", notFor: "Bus addresses — use trace_store_bus_find.", adjacent: ["trace_store_bus_find", "runtime_query_events"], e2e: ["E2E-B", "E2E-I"] },
  trace_store_bus_find: { role: "trace-query", swimlane: "trace-analysis", useWhen: "Find bus reads/writes to an address/range (e.g. $dd00, IEC).", notFor: "Top PCs — use trace_store_top_pcs.", adjacent: ["trace_store_top_pcs"], e2e: ["E2E-B"] },
  trace_store_anchor_list: { role: "trace-query", swimlane: "trace-analysis", useWhen: "List phase marks/anchors recorded in a trace.", notFor: "Stamping a mark — use runtime_mark.", adjacent: ["trace_store_anchor_find", "runtime_mark"], e2e: ["E2E-B"] },
  trace_store_anchor_find: { role: "trace-query", swimlane: "trace-analysis", useWhen: "Find a mark/anchor by label/cycle in a trace.", notFor: "Listing all marks — use trace_store_anchor_list.", adjacent: ["trace_store_anchor_list"], e2e: ["E2E-B"] },
  // Spec 730.1/730.2 — promoted Disk/G64 raw-inspection + cartridge-chunk RE
  // tools. Curated so they land in product swimlanes (not the format-forensics /
  // maintenance catch-alls) and carry e2e tags for the disk-raw / cart-chunk
  // product gates.
  list_g64_slots: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "List the half-track slots present in a .g64 image before deeper raw inspection.", notFor: "Decoded DOS directory — use inspect_disk.", adjacent: ["inspect_g64_track", "inspect_disk"], e2e: ["E2E-E"] },
  inspect_g64_track: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Inspect one raw G64 (half-)track's GCR/sync structure.", notFor: "DOS file listing — use inspect_disk.", adjacent: ["inspect_g64_blocks", "scan_g64_headers"], e2e: ["E2E-E"] },
  inspect_g64_blocks: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Decode the GCR block layout of a raw G64 track.", notFor: "Sync gaps only — use inspect_g64_syncs.", adjacent: ["inspect_g64_syncs", "inspect_g64_track"], e2e: ["E2E-E"] },
  inspect_g64_syncs: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Inspect sync marks / gaps in a raw G64 track.", notFor: "Block decode — use inspect_g64_blocks.", adjacent: ["inspect_g64_blocks"], e2e: ["E2E-E"] },
  scan_g64_headers: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Scan a G64 track for sector headers (incl. non-standard ones).", notFor: "Reading a candidate sector's bytes — use read_g64_sector_candidate.", adjacent: ["read_g64_sector_candidate", "inspect_g64_track"], e2e: ["E2E-E"] },
  read_g64_sector_candidate: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Read the decoded bytes of one candidate sector found by a header scan.", notFor: "Bulk raw extraction — use extract_g64_sectors.", adjacent: ["scan_g64_headers", "extract_g64_sectors"], e2e: ["E2E-E"] },
  extract_g64_sectors: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Extract decoded raw sectors from a G64 track into project artifacts.", notFor: "A whole raw track image — use extract_g64_raw_track.", adjacent: ["extract_g64_raw_track", "read_g64_sector_candidate"], e2e: ["E2E-E"] },
  extract_g64_raw_track: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Extract a whole raw GCR track image for custom-loader / protection analysis.", notFor: "Per-sector decode — use extract_g64_sectors.", adjacent: ["extract_g64_sectors", "analyze_g64_anomalies"], e2e: ["E2E-E"] },
  analyze_g64_anomalies: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Detect raw-track anomalies (weak bits, long tracks, killer tracks) signalling copy protection.", notFor: "Normal directory read — use inspect_disk.", adjacent: ["inspect_g64_track", "set_payload_disk_hint"], e2e: ["E2E-E"] },
  suggest_disk_lut_sector: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Suggest the sector LUT a custom loader likely uses, to drive a custom-LUT extraction.", notFor: "Standard DOS extraction — use extract_disk.", adjacent: ["extract_disk_custom_lut"], e2e: ["E2E-E"] },
  extract_disk_custom_lut: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Extract a payload using a custom sector LUT (non-DOS loader layout).", notFor: "Standard DOS files — use extract_disk.", adjacent: ["suggest_disk_lut_sector"], e2e: ["E2E-E"] },
  set_payload_disk_hint: { role: "format-forensics", swimlane: "entry-project-baseline", useWhen: "Tag a payload with a disk-structure hint (drive-code/protected/raw/bad-crc/gap) so the disk heatmap colours it.", notFor: "Sector extraction — use extract_disk / extract_disk_custom_lut.", adjacent: ["analyze_g64_anomalies", "set_payload_disk_hint"], e2e: ["E2E-E"] },
  bulk_create_cart_chunk_payloads: { role: "media-ingress", swimlane: "entry-project-baseline", useWhen: "After extract_crt, promote useful cartridge bank/slot chunks into payload entities for analysis.", notFor: "Single-chunk linking — use link_cart_chunk_to_asm.", adjacent: ["extract_crt", "link_cart_chunk_to_asm"], e2e: ["E2E-F"] },
  link_cart_chunk_to_asm: { role: "knowledge-write", swimlane: "asset-linking", useWhen: "Link a cartridge chunk payload to its best ASM/TASS artifact.", notFor: "Promoting chunks to payloads — use bulk_create_cart_chunk_payloads.", adjacent: ["bulk_create_cart_chunk_payloads", "record_cart_chunk_packer"], e2e: ["E2E-F"] },
  record_cart_chunk_packer: { role: "knowledge-write", swimlane: "asset-linking", useWhen: "Record packer/format metadata for a cartridge chunk.", notFor: "Linking ASM — use link_cart_chunk_to_asm.", adjacent: ["link_cart_chunk_to_asm"], e2e: ["E2E-F"] },
};

function classify(name, ns) {
  const t = tierForTool(name);
  if (CURATED[name]) return { tier: t, ...CURATED[name] };
  // Spec 806: the vice_* namespace is retired — no classifier branch is needed.
  // Spec 806: the standalone-drive runtime_drive_* family is retired.
  if (LEGACY_SUCCESSOR[name]) {
    return { tier: t, role: name.includes("snapshot") || name.includes("vsf") ? "runtime-inspect" : (name.includes("iec") || name.includes("access") || name.includes("diff") ? "trace-query" : "runtime-monitor"),
      swimlane: "internal-dev-only",
      useWhen: "Legacy pre-facade variant; retained only for backward-compat tooling.",
      notFor: "New work — the default facade supersedes it.",
      useInstead: LEGACY_SUCCESSOR[name], adjacent: [], e2e: [], keep: "merge" };
  }
  if (REPO_DEV_TOOLS.has(name) || /^runtime_(scenario|load_scenario|run_scenario)/.test(name)) {
    return { tier: t, role: "internal-dev-oracle", swimlane: "internal-dev-only",
      useWhen: "Internal dev: run/manage a built-in repo scenario fixture for regression/debug.",
      notFor: "External-LLM project work — start from user media via runtime_session_start.",
      useInstead: "runtime_session_start", adjacent: [], e2e: [] };
  }
  if (/export_audio|capture_frame/.test(name)) {
    return { tier: t, role: "view-docs", swimlane: "operator-maintenance",
      useWhen: "Advanced: export audio from a live session.",
      notFor: "Normal screen evidence — use runtime_render_screen.",
      useInstead: "runtime_render_screen", adjacent: ["runtime_render_screen"], e2e: [] };
  }
  if (/input_(load|save)_(config|vicerc)/.test(name)) {
    return { tier: t, role: "maintenance", swimlane: "operator-maintenance",
      useWhen: "Advanced: configure input/keymap for a session.",
      notFor: "Sending input — use runtime_type / runtime_joystick.",
      useInstead: "runtime_type", adjacent: ["runtime_type"], e2e: [] };
  }
  if (name.startsWith("runtime_")) {
    const def = t === "default";
    return { tier: t, role: "runtime-control",
      swimlane: def ? "runtime-explore" : "internal-dev-only",
      useWhen: def ? "Part of the Headless runtime facade." : "Advanced runtime-control variant (lifecycle/dump/breakpoint/watch/batch/regression) for debugging.",
      notFor: def ? "Internal-dev variants — those are advanced." : "Normal workflow — the default runtime facade covers session start/run/render.",
      useInstead: def ? undefined : "runtime_session_start / runtime_session_run / runtime_render_screen",
      adjacent: ["runtime_session_start"], e2e: def ? ["E2E-B"] : [] };
  }
  if (/^(backfill_|dedupe_|repair_|register_|bulk_|sandbox_|reconstruct_)/.test(name) || ns === "maintenance") {
    return { tier: t, role: "maintenance", swimlane: "operator-maintenance",
      useWhen: "Operator/maintenance: repair/backfill/dedupe/register project-store records.",
      notFor: "Normal analysis — never use maintenance tools to answer RE questions.",
      adjacent: [], e2e: ["E2E-G"] };
  }
  if (/g64|gcr|_lut|_sector|_bam/i.test(name) || ns === "scan") {
    return { tier: t, role: "format-forensics", swimlane: t === "default" ? "entry-project-baseline" : "operator-maintenance",
      useWhen: "Low-level disk-format / GCR forensics on an image.",
      notFor: "Normal file extraction — use extract_disk.",
      useInstead: "extract_disk", adjacent: ["extract_disk", "inspect_disk"], e2e: t === "default" ? ["E2E-A"] : [] };
  }
  if (/^(pack_|depack_|compare_exomizer)/.test(name) || ns === "pack" || ns === "depack") {
    return { tier: t, role: "static-analysis", swimlane: "operator-maintenance",
      useWhen: "Advanced packer/depacker codec helper for a specific compression format.",
      notFor: "Normal depack workflow — use suggest_depacker + try_depack.",
      useInstead: "try_depack", adjacent: ["try_depack", "suggest_depacker"], e2e: [] };
  }
  if (/patch_recipe|apply_patch|^declare_loader|loader_event|loader_entrypoint/.test(name)) {
    return { tier: t, role: "change-intervention", swimlane: t === "default" ? "change-intervention" : "operator-maintenance",
      useWhen: "Advanced change/patch-recipe + loader-event bookkeeping.",
      notFor: "Normal analysis — record conclusions via save_finding.",
      adjacent: ["save_finding"], e2e: t === "default" ? ["E2E-E"] : [] };
  }
  if (ns === "agent") {
    return { tier: t, role: "workflow", swimlane: t === "default" ? "entry-project-baseline" : "operator-maintenance",
      useWhen: t === "default" ? "Core agent workflow step." : "Advanced agent/phase orchestration used inside a real RE project workspace.",
      notFor: t === "default" ? "Knowledge writes — use save_*." : "Casual use outside a C64RE project workspace.",
      adjacent: ["agent_onboard"], e2e: t === "default" ? ["E2E-A"] : [] };
  }
  if (ns === "project") {
    return { tier: t, role: "workflow", swimlane: t === "default" ? "entry-project-baseline" : "operator-maintenance",
      useWhen: t === "default" ? "Project lifecycle operation." : "Advanced project init/maintenance operation.",
      notFor: "Per-artifact analysis — use the analysis/disasm tools.",
      adjacent: ["project_status"], e2e: t === "default" ? ["E2E-A"] : [] };
  }
  if (ns === "trace") {
    return { tier: t, role: "trace-query", swimlane: t === "default" ? "trace-analysis" : "internal-dev-only",
      useWhen: t === "default" ? "Trace evidence query." : "Advanced/auxiliary trace tooling.",
      notFor: "Raw SQL by default — prefer the convenience readers.",
      adjacent: ["trace_store_info"], e2e: t === "default" ? ["E2E-B"] : [] };
  }
  // generic catch-all → advanced auxiliary.
  return { tier: t, role: t === "default" ? "static-analysis" : "maintenance",
    swimlane: t === "default" ? "disassembly-improve" : "operator-maintenance",
    useWhen: t === "default" ? "General project analysis helper." : "Advanced/auxiliary tool; not part of the normal workflow.",
    notFor: t === "default" ? "Runtime work — use the runtime facade." : "Normal workflow — covered by the default facade.",
    adjacent: [], e2e: t === "default" ? ["E2E-A"] : [] };
}

function keepDecisionFor(name, tier, cls) {
  if (cls.keep) return cls.keep;
  return tier === "default" ? "keep-default" : "keep-advanced";
}
function pathModeFor(name) {
  if (PATH_TOOLS.has(name)) return "project-or-absolute-ok";
  if (REPO_DEV_TOOLS.has(name) || /^runtime_(scenario|load_scenario|run_scenario)/.test(name)) return "repo-dev-only";
  return "no-path";
}

const rows = inv.tools.map((t) => {
  const cls = classify(t.name, t.ns);
  const tierR = cls.tier;
  const adjacent = (cls.adjacent || []).filter(Boolean);
  const e2e = (cls.e2e || []).slice();
  if (tierR === "default" && e2e.length === 0) e2e.push("E2E-A");
  const row = {
    name: t.name, namespace: t.ns, sourceFile: t.file, tier: tierR,
    role: cls.role, swimlane: cls.swimlane, useWhen: cls.useWhen, notFor: cls.notFor,
    adjacentTools: adjacent, e2eUseCases: e2e,
    keepDecision: keepDecisionFor(t.name, tierR, cls), pathMode: pathModeFor(t.name),
  };
  if (cls.useInstead) row.useInstead = cls.useInstead;
  if (TRACE_READERS.has(t.name)) {
    row.schemaContract = TRACE_SCHEMA;
    row.notes = `Trace reader: consumes the live-writer schema (${TRACE_SCHEMA}). MUST NOT query legacy meta/instructions tables.`;
  } else if (TRACE_WRITERS.has(t.name)) {
    row.schemaContract = TRACE_SCHEMA;
    row.notes = `Trace writer: produces ${TRACE_SCHEMA}.`;
  }
  return row;
});

const json = {
  generated: "scripts/gen-mcp-tool-usecase-matrix.mjs", spec: "727",
  total: rows.length,
  defaultCount: rows.filter((r) => r.tier === "default").length,
  advancedCount: rows.filter((r) => r.tier === "advanced").length,
  swimlaneLegend: {
    "entry-project-baseline": "onboard, status, media inventory, knowledge",
    "runtime-explore": "start/run Headless, mount, input, render",
    "freeze-inspect": "paused monitor + VIC inspect",
    "trace-capture": "durable trace_out + marks + finalize",
    "trace-analysis": "DuckDB evidence queries",
    "disassembly-improve": "static analysis + disasm + annotation",
    "asset-linking": "visible asset → RAM/file/code",
    "change-intervention": "patch/crack/port (future tooling)",
    "validation": "record step, build views, verify",
    "internal-dev-only": "scenario fixtures, legacy variants, advanced runtime plumbing",
    "operator-maintenance": "store repair/backfill/dedupe/export",
    none: "unclassified",
  },
  e2eLegend: {
    "E2E-A": "New project + media inventory", "E2E-B": "Trace-first runtime discovery",
    "E2E-C": "Disassembly-first + trace validation", "E2E-D": "Frozen visual inspect → knowledge",
    "E2E-E": "Change / validation loop", "E2E-F": "Cartridge chunk → ASM linking",
    "E2E-G": "Operator tools are not workflow tools", "E2E-H": "Path portability",
    "E2E-I": "Trace writer/reader schema contract",
  },
  rows,
};
writeFileSync(join(ROOT, "docs/mcp-tool-usecase-matrix.json"), JSON.stringify(json, null, 2));

const bySwim = {};
for (const r of rows) (bySwim[r.swimlane] = bySwim[r.swimlane] || []).push(r);
const esc = (s) => String(s || "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const rowMd = (r) => `| \`${r.name}\` | ${r.tier} | ${r.role} | ${esc(r.useWhen)} | ${esc(r.notFor)} | ${r.useInstead ? esc(r.useInstead) : (r.adjacentTools.join(", ") || "—")} | ${r.e2eUseCases.join(" ") || "—"} | ${r.keepDecision} | ${r.pathMode} |`;
const HEAD = "| tool | tier | role | useWhen | notFor | useInstead / adjacent | e2e | keep | pathMode |\n|---|---|---|---|---|---|---|---|---|";

let md = `# MCP Tool Use-Case Matrix

Generated by \`scripts/gen-mcp-tool-usecase-matrix.mjs\` from
\`docs/tool-surface-inventory.json\` + the live tier registry. One row per
registered MCP tool (${rows.length} total: ${json.defaultCount} default, ${json.advancedCount} advanced).

**Path-portability rule:** no default tool may be \`repo-dev-only\` or
\`broken-cwd-coupled\`. Path-taking tools resolve absolute OR project-relative
paths through the project resolver — never the MCP install dir or process cwd.

**Trace readers:** every trace-query tool consumes the live-writer schema
\`${TRACE_SCHEMA}\` and must not query legacy \`meta\`/\`instructions\` tables.

## 1. Quick answers (acceptance)

- Start a project → \`agent_onboard\` then \`start_re_workflow\`.
- Start Headless → \`runtime_session_start\`.
- Write a durable trace → \`runtime_session_start(trace_out=…)\` + \`runtime_mark\` + \`runtime_trace_finalize\`.
- Query a trace → \`trace_store_info\` / \`trace_store_top_pcs\` / \`runtime_query_events\`.
- Disassemble a payload → \`disasm\` (after \`analyze\`).
- Record a finding → \`save_finding\`.
- Not for normal workflow → maintenance/*, legacy runtime/trace variants.

## 2. Default surface

${HEAD}
${rows.filter((r) => r.tier === "default").sort((a, b) => a.swimlane.localeCompare(b.swimlane) || a.name.localeCompare(b.name)).map(rowMd).join("\n")}

## 3. Advanced surface

${HEAD}
${rows.filter((r) => r.tier === "advanced").sort((a, b) => a.swimlane.localeCompare(b.swimlane) || a.name.localeCompare(b.name)).map(rowMd).join("\n")}

## 4. Retire / merge / rename candidates

${HEAD}
${rows.filter((r) => ["merge", "retire", "rename"].includes(r.keepDecision)).sort((a, b) => a.name.localeCompare(b.name)).map(rowMd).join("\n") || "_(none)_"}

## 5. Full table by swimlane

`;
for (const sw of Object.keys(bySwim).sort()) {
  md += `### ${sw}\n\n${HEAD}\n${bySwim[sw].sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name)).map(rowMd).join("\n")}\n\n`;
}
writeFileSync(join(ROOT, "docs/mcp-tool-usecase-matrix.md"), md);

console.log(`727 matrix: ${rows.length} rows (${json.defaultCount} default, ${json.advancedCount} advanced) → docs/mcp-tool-usecase-matrix.{json,md}`);
