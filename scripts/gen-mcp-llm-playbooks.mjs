// Spec 728 — MCP LLM Playbooks generator.
// One source-of-truth array → docs/mcp-llm-playbooks.{json,md}. Every tool named
// is validated against docs/tool-surface-inventory.json at generation time, so
// the playbooks can never reference a tool that does not exist.
//
// Run: node scripts/gen-mcp-llm-playbooks.mjs
// Gate: node scripts/probe-mcp-llm-playbooks.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const inv = JSON.parse(readFileSync(join(ROOT, "docs/tool-surface-inventory.json"), "utf8"));
const have = new Set(inv.tools.map((t) => t.name));

const GLOBAL_RULES = [
  "Persist important results in project knowledge, not only in chat (save_finding / save_entity / save_open_question).",
  "After each substantive step, call agent_record_step and propose the next action.",
  "There is ONE runtime, reached through the runtime_* tools. It is a separate daemon process; if it is unavailable the tool says so and carries the setup recipe — there is no second machine and no fallback to reach for.",
  "Do not enable C64RE_FULL_TOOLS as a normal solution.",
  "Do not call the V3 WebSocket directly when an MCP tool exists.",
  "Never assume repo-relative samples/ or process cwd for user media; take absolute or project-relative paths from the user.",
  "Prefer bounded evidence queries over dumping raw traces into chat.",
  "Do not use raw SQL (trace_store_query) as a workaround for a broken convenience reader; fix or report the reader.",
  "Report a path-resolution failure clearly with the requested path; do not silently fall back to repo fixtures.",
];

const PLAYBOOKS = [
  {
    id: "new-project-onboarding",
    title: "New Project Onboarding",
    userIntentExamples: ["Make this folder a C64 project.", "Connect to C64RE.", "Start a crack project here."],
    preconditions: ["An MCP session is connected.", "The user has (or will provide) a working directory for the project."],
    steps: [
      { actor: "llm", action: "Onboard: detect new vs resumed project, load persistent memory. For a brand-new directory, initialize it first (knowledge writes are rejected until then). The HUMAN chooses the assembler dialect (kickass .asm or 64tass .tas) — ask; there is no default, and project_init / agent_onboard take the answer.", tools: ["agent_onboard", "project_init", "project_status", "get_project_profile", "project_steering_set"], persist: ["project state"], askHumanWhen: "it is unclear whether to create a new project here, or the project has no assembler dialect yet" },
      { actor: "llm", action: "If the human wants to click to start the UI (or the folder goes to someone on another system), write the starters for that system: .desktop on Linux, .command on macOS, .cmd on Windows.", tools: ["project_launchers"], persist: ["starter files in the project folder"], askHumanWhen: "the target system is not the one this server runs on and was not named" },
      { actor: "llm", action: "If onboarding (or a runtime tool) reports that no runtime daemon is installed, fetch the pinned one; the C64 ROMs stay the user's to supply.", tools: ["runtime_install"], persist: ["runtime binary in the cache"], askHumanWhen: "the ROMs are missing — they are not distributed" },
      { actor: "llm", action: "To run on a C64 Ultimate instead of the emulator: list the devices (each carries its reason), start the monitor app on one that has our core without it, select it — the choice is explicit and never made for you. On the device, media reach the machine only with a recorded green emulator run of the same bytes (runtime_sandbox_run with a Then, or c64re scenario run); sandboxes and reels stay on the emulator.", tools: ["runtime_backend", "runtime_sandbox_run", "runtime_session_status"], persist: ["knowledge/emulator-passes.json (written by the green run)"], askHumanWhen: "a REST password is needed, or the human has not said the device may be driven" },
      { actor: "llm", action: "The runtime C64RE starts ends itself after 10 min idle and the next call starts a fresh machine (the answer says so). Before going quiet on a machine you still need, keep it alive — for minutes, or forever; runtime_session_status shows when it would end.", tools: ["runtime_keep_alive", "runtime_session_status"], persist: ["the runtime's lifetime"], askHumanWhen: "the human wants to watch the machine for longer than the work needs" },
      { actor: "llm", action: "Ask the user's objective (crack / EasyFlash port / analysis / bugfix / routine) and set role + workflow.", tools: ["agent_set_role", "start_re_workflow"], persist: ["role", "workflow profile"], askHumanWhen: "the objective is not stated" },
      { actor: "human", action: "Drop .d64/.g64/.crt/.prg + context into the project folder (or give absolute paths).", tools: [], persist: [] },
      { actor: "llm", action: "For a resumed project, search existing knowledge before re-deriving anything: find where a topic/address/track is already described and pull together the records around a payload. The index notices on its own when the graph, a document or a listing changed and says so in the answer; project_reindex_search forces a rebuild.", tools: ["project_reindex_search", "project_search", "project_find_related"], persist: ["located records", "related groups"], askHumanWhen: "the search returns nothing for a topic you expected to exist" },
      { actor: "llm", action: "Answer a structural question from the graph before opening a listing: resolve a name or address to nodes, read the node card, walk callers / writers / hardware use, find a path, or take the project overview to see entry points, banking sites and the unresolved indirect accesses.", tools: ["graph_find", "graph_node", "graph_edges", "graph_path", "graph_overview"], persist: ["node ids", "the structural picture"], askHumanWhen: "the graph is empty for an artifact you expected to be analyzed (run project_inventory_sync / c64re graph seed)" },
      { actor: "llm", action: "Ask the orchestrator for the single next product step; run the inventory/media-sync step or follow its named tool.", tools: ["agent_next_step", "agent_run_step"], persist: ["next-step suggestion", "branch alternatives"] },
      { actor: "llm", action: "Confirm next action and record the step.", tools: ["c64re_whats_next", "agent_propose_next", "agent_record_step"], persist: ["next-action proposal"] },
    ],
    stopConditions: ["Project is initialized, role + workflow chosen, media location known."],
    nextActions: ["Run Media Inventory."],
    forbiddenShortcuts: ["Do not skip onboarding and start disassembling blind.", "Do not assume repo samples/."],
  },
  {
    id: "media-inventory",
    title: "Media Inventory",
    userIntentExamples: ["What's on this disk?", "Inventory ./game.d64", "List the files in this .crt."],
    preconditions: ["A project exists.", "Media path (absolute or project-relative) is known."],
    steps: [
      { actor: "llm", action: "Inspect the medium directory/layout from the user-supplied path.", tools: ["inspect_disk", "disk_sector_allocation"], persist: ["media identity"] },
      { actor: "llm", action: "Extract files/payloads into project artifacts.", tools: ["extract_disk", "extract_crt", "list_payloads", "read_artifact"], persist: ["artifacts", "payloads"] },
      { actor: "llm", action: "Sync the project store with disk so newly extracted files/manifests are registered, imported, and reflected in every view.", tools: ["project_inventory_sync"], persist: ["registered artifacts", "imported manifests", "rebuilt views"] },
      { actor: "llm", action: "Record initial findings/questions and refresh the dashboard.", tools: ["save_finding", "save_open_question", "build_project_dashboard", "agent_record_step"], persist: ["findings", "dashboard"] },
    ],
    stopConditions: ["Medium inventoried, payloads listed, artifacts registered + views in sync."],
    nextActions: ["Choose Trace-First Runtime Discovery (crack/port), Disassembly-First Static Pass (simple payload), Raw Disk / GCR Inspection (.g64 / protection), or Cartridge Chunk Inspection (.crt banks)."],
    forbiddenShortcuts: ["Do not fall back to repo samples if the path fails — report it.", "Do not treat a CRT as a PRG."],
  },
  {
    id: "raw-disk-gcr-inspection",
    title: "Raw Disk / GCR Inspection",
    userIntentExamples: ["This .g64 has copy protection — inspect the raw tracks.", "The directory is sparse but the disk is full; what's in the raw sectors?"],
    preconditions: ["A project exists.", "A .g64 / raw disk path is known.", "The DOS directory alone is not enough (protection, custom loader, orphan sectors)."],
    steps: [
      { actor: "llm", action: "List the G64 half-track slots and inspect a track's raw GCR/sync/header structure.", tools: ["list_g64_slots", "inspect_g64_track", "inspect_g64_blocks", "inspect_g64_syncs", "scan_g64_headers"], persist: ["raw track structure"] },
      { actor: "llm", action: "Read a candidate sector and detect anomalies (weak bits, long/killer tracks).", tools: ["read_g64_sector_candidate", "analyze_g64_anomalies"], persist: ["protection evidence"] },
      { actor: "llm", action: "Extract raw sectors / a raw track, or a custom-LUT payload when a loader uses a non-DOS layout.", tools: ["extract_g64_sectors", "extract_g64_raw_track", "suggest_disk_lut_sector", "extract_disk_custom_lut"], persist: ["raw sector/track artifacts", "custom-LUT payload"] },
      { actor: "llm", action: "Register a carved code-derived load (custom-loader/DD00 block with no CBM dir or on-disk LUT) as a first-class payload — pass the carved .prg, load address, format and its track/sector spans so it renders on the disk view and memory map like a normal payload.", tools: ["register_payload", "link_payload_to_asm"], persist: ["payload (load/format/source .prg/medium spans)", "asm link"] },
      { actor: "llm", action: "Tag the payload's disk hint, record a finding, and sync so the disk heatmap/views update.", tools: ["set_payload_disk_hint", "save_finding", "project_inventory_sync", "agent_record_step"], persist: ["disk hint", "finding", "views"] },
    ],
    stopConditions: ["Raw track/sector inspected, at least one raw artifact extracted, a hint/finding persisted, views synced."],
    nextActions: ["Disassemble the extracted loader/payload or continue Trace-First Runtime Discovery."],
    forbiddenShortcuts: ["Do not assume a standard DOS layout for a protected disk.", "Do not invent sector contents — extract and cite them."],
  },
  {
    id: "cartridge-chunk-inspection",
    title: "Cartridge Chunk Inspection",
    userIntentExamples: ["Inspect the banks in this .crt.", "Promote the useful cartridge chunks and link them to code."],
    preconditions: ["A project exists.", "A .crt path is known with bank/chunk structure."],
    steps: [
      { actor: "llm", action: "Extract the cartridge, then promote useful bank/slot chunks into payload entities.", tools: ["extract_crt", "bulk_create_cart_chunk_payloads", "list_payloads"], persist: ["cartridge chunk payloads"] },
      { actor: "llm", action: "Link a chunk to its best ASM/TASS artifact (or record that none exists yet) and record packer/format metadata when known.", tools: ["link_cart_chunk_to_asm", "record_cart_chunk_packer", "save_open_question"], persist: ["chunk→ASM link", "packer note"] },
      { actor: "llm", action: "Sync so the cartridge layout view reflects the chunk state, and record the step.", tools: ["project_inventory_sync", "save_finding", "agent_record_step"], persist: ["views", "finding"] },
    ],
    stopConditions: ["Useful chunks promoted, at least one linked/annotated, cartridge views synced."],
    nextActions: ["Disassemble a promoted chunk or continue Trace-First Runtime Discovery on the cartridge."],
    forbiddenShortcuts: ["Do not treat a cartridge chunk as a standalone PRG without checking its bank/load context."],
  },
  {
    id: "trace-first-runtime-discovery",
    title: "Trace-First Runtime Discovery",
    userIntentExamples: ["Run the game first and trace what executes.", "Boot ./game.d64 and capture a trace."],
    preconditions: ["A project exists.", "A bootable .d64/.g64/.crt path is known.", "The live trace sink is available."],
    steps: [
      { actor: "llm", action: "Start the runtime with durable capture (trace_out to a project-relative or absolute .duckdb).", tools: ["runtime_session_start"], persist: ["session", "trace.duckdb"],
        snippet: 'runtime_session_start({ disk_path: "<user/project .d64 or .g64>", trace_out: "traces/<run>.duckdb", trace_domains: ["c64-cpu","drive8-cpu","iec","memory"] })' },
      { actor: "runtime", action: "Run to a stable BASIC READY screen.", tools: ["runtime_session_run", "runtime_until"], persist: [],
        snippet: 'runtime_session_run({ session_id, max_instructions: 2000000, until: { kind: "stable_screen", frames_stable: 3 } })' },
      { actor: "llm", action: "Mark the boot phase. A session already running can start its capture here instead of at session_start.", tools: ["runtime_mark", "runtime_trace_start"], persist: ["mark basic-ready"], snippet: 'runtime_mark({ session_id, label: "basic-ready" })' },
      { actor: "llm", action: "Type the load+run command.", tools: ["runtime_type"], persist: [], snippet: 'runtime_type({ session_id, text: "LOAD\\"*\\",8,1\\rRUN\\r" })' },
      { actor: "runtime", action: "Run to a stable title/loaded screen; the monitor answers a point question — registers, a disassembly, a memory window — without a capture.", tools: ["runtime_session_run", "runtime_render_screen", "runtime_monitor"], persist: ["screen"],
        snippet: 'runtime_session_run({ session_id, max_instructions: 10000000, until: { kind: "stable_screen", frames_stable: 5 } })' },
      { actor: "llm", action: "Mark loaded, finalize the trace.", tools: ["runtime_mark", "runtime_trace_finalize"], persist: ["mark loaded-or-title", "trace.duckdb"],
        snippet: 'runtime_mark({ session_id, label: "loaded-or-title" });\nruntime_trace_finalize({ session_id })' },
      { actor: "tracedb", action: "Query the durable trace with convenience readers (not raw SQL).", tools: ["trace_store_info", "trace_store_top_pcs", "trace_store_bus_find", "trace_memory_map", "runtime_query_events", "runtime_swimlane_slice"], persist: ["executed-PC set", "bus access set"] },
      { actor: "llm", action: "Save findings + choose disasm candidates.", tools: ["save_finding", "disasm", "agent_record_step"], persist: ["findings", "entry points"] },
      { actor: "llm", action: "Close the session when done — stops the run loop (else it pegs a core ~100%) and frees the session.", tools: ["runtime_session_close"], persist: ["session released"],
        snippet: 'runtime_session_close({ session_id })' },
    ],
    stopConditions: ["A trace.duckdb exists with cpu + bus + marks; executed-PC + access sets queried; the session is closed."],
    nextActions: ["Disassembly + Trace Validation on the executed payloads."],
    forbiddenShortcuts: ["Do not use raw trace_store_query because a wrapper looks broken — fix/report it.", "If LOAD\"*\",8,1 is wrong, use LOAD\"$\",8 to read the directory then issue the chosen LOAD."],
  },
  {
    id: "multi-disk-side-swap",
    title: "Multi-Disk Side-Swap (\"Insert side N\")",
    userIntentExamples: ["Wasteland asks me to insert side 3 — drive it past the prompt.", "This multi-disk game wants a disk change mid-run; swap it and continue."],
    preconditions: ["A running Headless session (runtime_session_start) booted into the game.", "The other disk sides are available as project/abs paths.", "You must READ THE SCREEN — the game tells you when and which side to insert."],
    steps: [
      { actor: "llm", action: "Read the live screen and watch for a side-change prompt (e.g. \"INSERT SIDE N (RETURN)\"). The screen is the source of truth for WHEN a swap is needed and WHICH side.", tools: ["runtime_render_screen"], persist: ["screen text/prompt"],
        snippet: 'runtime_render_screen({ session_id, out_path: "/tmp/<sess>-prompt.png" })  // then read the PNG' },
      { actor: "llm", action: "Open the drive door: EJECT the current disk. The running 1541 senses the disk was pulled out (write-protect line) — do NOT use the atomic runtime_media_swap here; a polling game needs the drive to see the removal over real cycles.", tools: ["runtime_media_unmount"], persist: ["disk ejected"],
        snippet: 'runtime_media_unmount({ session_id })' },
      { actor: "llm", action: "When the game asks for a side by name and nothing else is wanted, the one-call answer swaps the disk and continues.", tools: ["runtime_swap_disk_and_continue"], persist: ["side swapped"] },
      { actor: "runtime", action: "Let the drive run so it registers the disk-out (advance the session).", tools: ["runtime_session_run"], persist: ["drive saw removal"],
        snippet: 'runtime_session_run({ session_id, max_instructions: 2000000 })' },
      { actor: "llm", action: "Insert the requested side: MOUNT the new disk image. The running 1541 senses a disk is now present.", tools: ["runtime_media_mount"], persist: ["new side mounted"],
        snippet: 'runtime_media_mount({ session_id, path: "<.../wasteland_sN[...].g64>" })' },
      { actor: "runtime", action: "Run so the drive registers the new disk, then send the RETURN the prompt asked for, then run on.", tools: ["runtime_session_run", "runtime_type"], persist: ["confirm sent"],
        snippet: 'runtime_session_run({ session_id, max_instructions: 2000000 });\nruntime_type({ session_id, text: "\\r" });\nruntime_session_run({ session_id, max_instructions: 5000000, until: { kind: "stable_screen", frames_stable: 5 } })' },
      { actor: "llm", action: "Read the screen again to confirm the prompt is gone and the game advanced (new map/scene). If it still shows the prompt, the drive did not register the change — run more cycles between eject and insert, or report a first-divergence trace.", tools: ["runtime_render_screen", "runtime_mark"], persist: ["advanced past prompt", "mark side-swapped"] },
    ],
    stopConditions: ["The screen advanced past the \"Insert side N\" prompt onto game/map content after the eject → run → mount → run → RETURN sequence."],
    nextActions: ["Continue the run / trace the post-swap load, or repeat for the next requested side."],
    forbiddenShortcuts: ["Do not use the atomic runtime_media_swap to answer a polling \"Insert side N\" prompt — it detaches+attaches with zero drive cycles between, so the running 1541 never senses the removal+insertion. Eject → run → mount → run instead.", "Do not guess WHICH side — read it off the screen.", "Do not assume the swap worked — render the screen and verify the prompt cleared."],
  },
  {
    id: "disassembly-first-static-pass",
    title: "Disassembly-First Static Pass",
    userIntentExamples: ["Just disassemble this PRG.", "Give me the code for ./loader.prg first.", "Disassemble this depacked block — it runs at $C000."],
    preconditions: ["A PRG payload path is known, OR a block of bytes and the address it runs at.", "The payload is simple enough to read before running, or the user asked for code first."],
    steps: [
      { actor: "llm", action: "Heuristic analysis pass. analyze reads bytes by the load address, not the file name — pass load_address for a depacked chunk, an overlay or drive code, leave it out for a file that carries a 2-byte header — so the nine analysers run on either.", tools: ["analyze", "inspect_address_range", "basic_list", "basic_tokenize"], persist: ["analysis report", "BASIC stub facts"] },
      { actor: "llm", action: "Disassemble + resolve ROM/symbol references. One door: pass load_address and the bytes are raw and start there (a depacked chunk, a relocated overlay, a block out of a track, drive code — no PRG header is invented and the listing is registered with the byte range it came from); leave it out and the file must carry a 2-byte header, whose first two bytes are read as the address. Every answer opens with the reading it took.", tools: ["disasm", "disasm_menu", "c64ref_lookup"], persist: ["disasm artifact"] },
      { actor: "llm", action: "Draft annotations, or write them from what you read (segments, labels, routines); when several passes or agents read the same payload, merge their files — contradictions are refused by name and each resolution recorded. Re-run disasm with them (the file is a door into the knowledge graph); record what you concluded.", tools: ["propose_annotations", "write_annotations", "merge_annotations", "disasm", "save_finding", "agent_record_step"], persist: ["annotations", "findings"] },
      { actor: "llm", action: "Clear scratch or preview renders (draft1, l1_prop, …) that distort counts, named % and queries — dry run first. A preview that should never reach the graph is disasm with import_graph=false instead.", tools: ["graph_remove_owner"], persist: ["the graph without that owner's rows"], askHumanWhen: "the owner is not obviously scratch" },
    ],
    stopConditions: ["A readable disassembly + draft annotations exist."],
    nextActions: ["Validate with a targeted trace (Disassembly + Trace Validation)."],
    forbiddenShortcuts: [
      "Do not claim labels/branches are correct without later runtime evidence for non-trivial code.",
      "Do not bolt a 2-byte load header onto a raw block, and do not write your own disassembler or analyser: pass load_address to disasm/analyze and the bytes are read as they lie, with the listing kept in the project under the byte range it came from. A fake header is how a run over four G64 sides ended up with .prg copies of 1541 drive code.",
    ],
  },
  {
    id: "disassembly-trace-validation",
    title: "Disassembly + Trace Validation",
    userIntentExamples: ["Which of these routines actually run?", "Validate my labels against execution."],
    preconditions: ["A disassembly exists.", "The payload can be run in Headless."],
    steps: [
      { actor: "llm", action: "Start a targeted trace (narrow trace_domains) and mark candidate phases.", tools: ["runtime_session_start", "runtime_session_run", "runtime_mark", "runtime_trace_finalize"], persist: ["trace.duckdb", "marks"] },
      { actor: "tracedb", action: "Read executed PCs + memory access sets; resolve PCs to source.", tools: ["trace_store_top_pcs", "trace_store_bus_find", "runtime_query_events", "runtime_resolve_pc"], persist: ["executed-PC set"] },
      { actor: "llm", action: "Update annotations/findings with evidence references.", tools: ["propose_annotations", "save_finding", "link_payload_to_asm", "agent_record_step"], persist: ["evidence-linked annotations"] },
    ],
    stopConditions: ["Annotations cite executed-PC / access evidence; dead labels removed."],
    nextActions: ["Frozen Visual Inspect or Change/Patch iteration."],
    forbiddenShortcuts: ["The runtime trace IS the evidence; do not substitute prose for it."],
  },
  {
    id: "human-assisted-loader-protection",
    title: "Human-Assisted Loader / Protection Investigation",
    userIntentExamples: ["Press fire when I tell you and trace the loader.", "It asks for a password / disk flip."],
    preconditions: ["A session with trace_out is running.", "The human can provide input on request."],
    steps: [
      { actor: "llm", action: "Start the runtime with trace_out.", tools: ["runtime_session_start"], persist: ["trace.duckdb"] },
      { actor: "human", action: "Tell the LLM what to press / when to continue / which disk.", tools: [], persist: [], askHumanWhen: "interaction is required (fire, menu, password, disk swap)" },
      { actor: "llm", action: "Drive input and stamp marks for human-observed phases.", tools: ["runtime_type", "runtime_joystick", "runtime_media_swap", "runtime_mark"], persist: ["marks"] },
      { actor: "tracedb", action: "Query IEC / $DD00 / drive PC / bus around the marks.", tools: ["trace_store_bus_find", "runtime_swimlane_slice", "runtime_profile_loader", "runtime_query_events"], persist: ["loader evidence"] },
      { actor: "llm", action: "Record findings + open questions where human context is missing.", tools: ["save_finding", "save_open_question", "agent_record_step"], persist: ["findings", "questions"] },
    ],
    stopConditions: ["Loader/protection phases marked + evidence captured; open questions recorded."],
    nextActions: ["Change/Patch iteration or deeper disassembly of the loader."],
    forbiddenShortcuts: ["Do not guess protection behaviour — capture it and ask the human for missing context."],
  },
  {
    id: "frozen-visual-inspect",
    title: "Frozen Visual Inspect To Code/Data",
    userIntentExamples: ["This logo — where do the bytes come from?", "What draws this sprite/text?"],
    preconditions: ["A session can be paused at the visible state.", "A trace may exist for write provenance."],
    steps: [
      { actor: "llm", action: "Capture a checkpoint + render the screen, and map the frame the way the video chip drew it — objects, sprites, techniques.", tools: ["runtime_checkpoint_capture", "runtime_render_screen", "runtime_vic_frame_map"], persist: ["checkpoint", "screen"] },
      { actor: "llm", action: "Resolve a pixel/cell to VIC/RAM evidence; read the backing RAM.", tools: ["runtime_vic_inspect_at", "runtime_vic_inspect_region", "runtime_vic_origin", "runtime_vic_line_trace", "runtime_monitor_memory", "runtime_rip_range"], persist: ["VIC/RAM evidence", "ripped bytes"] },
      { actor: "tracedb", action: "Query trace writes around the frame/mark to find the producing code.", tools: ["trace_store_bus_find", "runtime_query_events"], persist: ["write provenance"] },
      { actor: "llm", action: "Link the visual evidence to RAM/file/payload/disassembly.", tools: ["save_entity", "save_finding", "link_entities", "link_payload_to_asm", "agent_record_step"], persist: ["asset→origin link"] },
    ],
    stopConditions: ["Visible asset linked to producing bytes/code with evidence."],
    nextActions: ["Disassembly improvement or Change/Patch iteration."],
    forbiddenShortcuts: ["Do not infer asset origin from prose; cite VIC/RAM/trace evidence."],
  },
  {
    id: "change-patch-crack-port",
    title: "Change / Patch / Crack / Port Iteration",
    userIntentExamples: ["Crack the protection.", "Patch this routine.", "Port to EasyFlash.", "Make this routine faster."],
    preconditions: ["The relevant code/data is understood with evidence.", "A baseline trace/checkpoint exists for before/after comparison."],
    steps: [
      { actor: "llm", action: "Before touching anything, ask what the change reaches and what it costs: who calls it, who reads what it writes, which tables point into it, which claims go stale — and, for a rewrite, whether the new version is equivalent and how many cycles it saves. Where a trace of the routine exists, its measured cost says how often this runs and how much of the frame it owns. Where the goal is speed rather than a specific edit, ask first what is even worth changing: the candidate scan proposes rewrites and drops every one whose verdict is not EQUIVALENT, refuses code whose purpose IS its timing, and ranks what is left by cycles saved per frame.", tools: ["change_impact", "code_cost", "trace_cost", "optimisation_candidates"], persist: ["impact", "cost verdict", "ranked candidates"], askHumanWhen: "the impact names UNKNOWN reachability in the chain — an indirect jump, self-modified code or the drive CPU" },
      { actor: "llm", action: "Record the intended change, assumptions and risk.", tools: ["save_finding", "save_open_question", "agent_record_step"], persist: ["change intent"] },
      { actor: "llm", action: "Apply the change (load patched PRG / re-mount) and run with trace_out.", tools: ["runtime_load_prg", "runtime_media_mount", "runtime_session_start", "runtime_session_run", "runtime_mark", "runtime_trace_finalize"], persist: ["after trace"] },
      { actor: "tracedb", action: "Compare before/after evidence.", tools: ["runtime_swimlane_slice", "runtime_trace_taint", "runtime_follow_path", "runtime_query_events", "runtime_overlay_run", "runtime_inject_range", "runtime_component_diff", "runtime_diff_snapshots"], persist: ["before/after diff", "component verdict"] },
      { actor: "llm", action: "Record success/failure + next branch; verify a rebuild where applicable.", tools: ["assemble_source", "save_finding", "agent_record_step"], persist: ["result", "next branch"] },
    ],
    stopConditions: ["Change applied + result proven by runtime/trace; result recorded."],
    nextActions: ["Iterate on the next branch or validate the full title."],
    forbiddenShortcuts: ["Dedicated code-overlay/branch tooling is not yet exposed; do not claim it exists.", "Do not skip before/after evidence."],
  },
  {
    id: "loader-addressing-and-extraction",
    title: "Loader Addressing and Extraction",
    userIntentExamples: ["Where does each payload live on this disk?", "Extract everything this loader loads.", "What does this table on track 18 mean?"],
    preconditions: ["The medium is inventoried.", "The loader (stub + drive code) has been read and annotated — the tables are meaningless until the indexing code is."],
    steps: [
      { actor: "llm", action: "Record the routine that reads the addressing table — the code side of the load chain — and let the scanner propose the ones that are not a table at all (a position baked into the loader's own code, a computed address).", tools: ["declare_loader_entrypoint", "suggest_loader_entrypoints", "list_loader_entrypoints"], persist: ["loader entry points"] },
      { actor: "llm", action: "Describe the lookup table the loader indexes and resolve its rows against the medium bytes.", tools: ["suggest_lut_descriptor", "declare_lut_descriptor", "resolve_lut_rows", "list_lut_descriptors"], persist: ["LUT descriptor", "resolved rows"], askHumanWhen: "the table's row shape is ambiguous and two readings fit the bytes" },
      { actor: "llm", action: "Bind each payload to the row that claims it, so a guessed span becomes a claimed one, and register the whole extraction.", tools: ["link_payload_to_lut_row", "register_payloads_from_manifest", "list_loader_models"], persist: ["payload claims", "registered payloads"] },
      { actor: "llm", action: "Check the extraction against what the REAL loader read — the capture's read-set is the ground truth — and derive who mutates each payload from the disassembly.", tools: ["validate_extraction", "runtime_loader_lens", "derive_payload_relations", "agent_record_step"], persist: ["validation finding", "mutator edges"] },
    ],
    stopConditions: ["Every payload is claimed by a table row or an entry point, and the extraction agrees with the loader's read-set."],
    nextActions: ["Disassembly-First Static Pass on the extracted payloads."],
    forbiddenShortcuts: ["Do not attribute tracks by blind decode — the loader's own tables say which is which.", "Do not treat 'not seen in this run' as 'unused'."],
  },
  {
    id: "iterate-your-own-code",
    title: "Iterate Your Own Code",
    userIntentExamples: ["Try my fix and tell me if it changed anything.", "Does this patch break the game?", "Freeze the life counter and see if it holds."],
    preconditions: ["A machine you can bring to the instant before the problem (the shared session, or a sandbox you started), or a feature file that gets there from a medium.", "The fixes as source files in the project: each assembles at the address it is tried at, in RAM or in a cartridge bank."],
    steps: [
      { actor: "llm", action: "Find the instant before the interesting thing happens (the graph, the listing, a read-only scrub of the ring) and name it. The anchor is a file in the project, so a script can start from it long after the ring has rolled on.", tools: ["runtime_anchor_set", "runtime_anchor_list", "runtime_anchor_goto", "runtime_anchor_drop"], persist: ["anchor name", "why"] },
      { actor: "llm", action: "Write the fixes as source files, and the scenario that tries them: Given the mark, one variant line per fix (And variant \"fix1\" assembles \"fixes/fix1.tas\" at $0A20), the joystick and keys, a wait until the CPU reaches the address, and the Then lines that say what has to be true. The Then lines decide; nothing else does.", tools: ["assemble_source", "runtime_inject_range"], persist: ["fixes", "the .feature file"] },
      { actor: "llm", action: "Run the file. The script plays it: the baseline and every variant on a machine of its own from the anchor, in parallel, the shared machine untouched. Read the verdict per run and the places each variant changed besides.", tools: ["runtime_feature_run"], persist: ["candidate id", "verdict per variant"] },
      { actor: "llm", action: "For a trainer: find the counters that decreased between two checkpoints, then prove one by freezing it in a variant and running the file.", tools: ["runtime_find_cheat", "runtime_feature_run"], persist: ["cheat candidates", "confirmation"] },
      { actor: "llm", action: "After every build, prove the change with TEST scenarios, not a hand-driven sandbox session: one file per behaviour, started from a snapshot or mark, the build's bytes put in with `And variant \"build\" loads \"build/x.prg\"` (a headerless file needs `at $ADDR`), the facts as Then lines, and `Then the baseline fails` (or `passes`). Run the whole folder; a test is PASS only when every variant passes and the baseline does what the line says.", tools: ["runtime_feature_run"], persist: ["test scenarios in the project"] },
      { actor: "llm", action: "Judge, and write the next fix or choose: the variant that does what was intended becomes a delta, the delta goes into the build, and the build is proved to hold it.", tools: ["runtime_candidate_list", "runtime_candidate_choose", "runtime_candidate_derive_delta", "runtime_candidate_verify_build", "runtime_candidate_delete", "agent_record_step"], persist: ["delta files", "build check"] },
    ],
    stopConditions: ["The chosen variant is what the change intended, and the project's build is verified to contain it."],
    nextActions: ["Change / Patch / Crack / Port for the real build."],
    forbiddenShortcuts: ["Do not prove a change after a build by driving a sandbox by hand: write it as a test scenario and run the whole folder.", "Do not build your own stepper, boot-and-watch loop or trace parser to try a fix: the feature file is that loop, and the script runs it.", "Do not patch the shared session the human co-drives to test an idea (runtime_overlay_run moves it; a feature run does not).", "Do not call a delta done before runtime_candidate_verify_build says the build holds it."],
  },
  {
    id: "map-a-game",
    title: "Map a Game by Its Moves",
    userIntentExamples: ["Which rooms does this game have, and how do I get to the last one?", "Does down in room 2 crash it?", "Walk me through the levels of this game."],
    preconditions: ["The code that picks the room, screen or level has been read: the key is the bytes it indexes with.", "A machine you can bring to the loop where the game waits for input (the shared session, a sandbox you started), or a feature file that gets there from a medium."],
    steps: [
      { actor: "llm", action: "Read the room/level code and write down the key: the addresses it indexes with (\"$02\", \"$0400:2\", \"$D020@io\"). Never a timer, a frame counter or a sprite position.", tools: ["graph_find", "disasm", "inspect_address_range", "project_search"], persist: ["the key and why"] },
      { actor: "llm", action: "Name the instant where the game waits for input as an anchor (a file in the project).", tools: ["runtime_anchor_set", "runtime_anchor_list"], persist: ["anchor name"] },
      { actor: "llm", action: "Ask for the map: the key, the moves (L R U D F N, combinations, key:SPACE), the goal if there is one. One call; the tool restores each state and tries every move on a machine of its own, and says complete, stopped at a cap, or goal reached.", tools: ["runtime_state_map"], persist: ["map name", "crashes", "goal path"] },
      { actor: "llm", action: "Read the map back from the graph, and continue from the goal anchor for the next segment, or from a crash toward a fix.", tools: ["graph_find", "graph_edges", "project_search", "runtime_feature_run"], persist: ["findings about the structure"] },
    ],
    stopConditions: ["The question about the game's structure is answered from the map: the rooms, the way to the last one, the moves that crash."],
    nextActions: ["Iterate Your Own Code from the anchor on the way to a crash."],
    forbiddenShortcuts: ["Do not call one runtime tool per move to walk a game, and do not write an explorer of your own: runtime_state_map is that loop.", "Do not put a timer, frame counter or sprite position in the key.", "Do not report a map that stopped at a cap as the whole game."],
  },
  {
    id: "rewind-and-scrub",
    title: "Rewind and Scrub",
    userIntentExamples: ["Go back to just before it crashed.", "Keep this point, I want to come back to it.", "What branches do I have?"],
    preconditions: ["A running session whose checkpoint ring has keyframes."],
    steps: [
      { actor: "llm", action: "See what the ring and the recorder hold — keyframes with their frame and cycle, anchors with their medium generation — before jumping anywhere.", tools: ["runtime_checkpoint_list", "runtime_recorder_status", "runtime_recorder_list"], persist: ["ring inventory"] },
      { actor: "llm", action: "Jump back and continue from there; the branch tree shows where each jump forked.", tools: ["runtime_rewind", "runtime_checkpoint_restore", "runtime_snapshot_tree"], persist: ["branch point"] },
      { actor: "llm", action: "Keep what must survive the ring's byte budget: pin the keyframe, dump the recorder anchor to a durable file, or promote the branch to a replayable scenario.", tools: ["runtime_checkpoint_pin", "runtime_checkpoint_unpin", "runtime_recorder_dump", "runtime_promote_branch", "agent_record_step"], persist: ["pinned keyframes", "dumped snapshot", "scenario"] },
    ],
    stopConditions: ["The machine is at the wanted point and everything worth keeping is pinned, dumped or promoted."],
    nextActions: ["Frozen Visual Inspect, or Iterate Your Own Code from this anchor."],
    forbiddenShortcuts: ["Do not power-cycle the shared session to get back to a known state — that is what the ring is for.", "Do not rely on an unpinned keyframe surviving a long run."],
  },
  {
    id: "machine-of-your-own",
    title: "A Machine of Your Own",
    userIntentExamples: ["Just run this PRG and show me.", "Make me screenshots of the title and the first level.", "Run this depacker over these bytes."],
    preconditions: ["The shared session must not be disturbed.", "The work is bounded — a test run, a depack, a set of screenshots."],
    steps: [
      { actor: "llm", action: "Run the medium on a private daemon that ends itself on its budget, or load and start a .prg in one shot when a session is already yours.", tools: ["runtime_sandbox_run", "runtime_run_prg"], persist: ["run result", "screens"] },
      { actor: "llm", action: "For an interactive loop of your own — stepping, breakpoints, traces, rewind — start a sandbox session with a stated purpose and a budget, pass its session_id to the runtime_* tools, list what is running, and end it when the answer is in hand.", tools: ["runtime_sandbox_start", "runtime_sandbox_list", "runtime_sandbox_end"], persist: ["session id", "findings from the loop"] },
      { actor: "llm", action: "For documentation screens, play a written scenario and assemble the reel — the same .feature notation the recorder writes.", tools: ["runtime_scene_reel"], persist: ["reel path", "capture cycles"] },
      { actor: "llm", action: "For bytes rather than a machine: run the game's own depacker over the packed payload, or one routine in a flat 64K sandbox.", tools: ["sandbox_depack", "sandbox_6502_run", "agent_record_step"], persist: ["plaintext payload", "routine output"] },
    ],
    stopConditions: ["The answer is in hand and the private machine has ended."],
    nextActions: ["Disassembly-First Static Pass on what came out."],
    forbiddenShortcuts: ["Do not borrow the shared session for a throwaway run.", "Do not leave a sandbox running without a budget."],
  },
  {
    id: "write-it-up",
    title: "Write It Up",
    userIntentExamples: ["Write up what we found.", "Document this loader.", "What is documented so far?"],
    preconditions: ["There is something established enough to write down — findings with evidence, a model, a decoded format."],
    steps: [
      { actor: "llm", action: "Take the frontmatter block for the kind of document being written — a model, a port spec, a budget — before writing a line of it.", tools: ["doc_template"], persist: ["frontmatter"] },
      { actor: "llm", action: "Declare the finished document so it becomes a node in the graph: citable, lintable, and findable by the address range it covers.", tools: ["doc_register"], persist: ["document node", "coverage"] },
      { actor: "llm", action: "Check what is still undeclared or malformed, and read the derived index back.", tools: ["doc_lint", "wiki_index", "agent_record_step"], persist: ["index"] },
    ],
    stopConditions: ["The document is declared, covers what it claims, and the index shows it."],
    nextActions: ["What The Project Owes, to see what is still missing."],
    forbiddenShortcuts: ["Do not hand-maintain the index — it is derived.", "Do not write a document with no frontmatter and register it later."],
  },
  {
    id: "what-the-project-owes",
    title: "What The Project Owes",
    userIntentExamples: ["Are we done?", "What is still missing here?", "Poke holes in what we have."],
    preconditions: ["A project with findings and a model worth judging."],
    steps: [
      { actor: "human", action: "State what the project owes: the goal, the deliverables, and which of the required relationships apply here — a game with no save owes no save-format slot.", tools: ["contract_set", "contract_show"], persist: ["contract"], askHumanWhen: "no contract is set — the questions a kickoff should ask are returned instead" },
      { actor: "llm", action: "Turn what is owed into the plan: work packages in order, each with its own done-when, as the human agreed them. Each step of a package is a card whose done-when C64RE checks itself; the worker reports on its card with agent_record_step, a human gate is judged on the card, and a package closes only when every card of it is kept.", tools: ["plan", "card", "agent_record_step"], persist: ["plan", "cards and their verdicts"], askHumanWhen: "the packages are not agreed, or a card waits for a human's decision" },
      { actor: "llm", action: "Read the model back in one call — boundaries with their citations, what is open, what was already refuted — and assert or remove a boundary where the picture changed.", tools: ["model_read", "model_assert", "model_remove"], persist: ["boundaries"] },
      { actor: "llm", action: "Check completeness against the required relationships and fill the ones you can answer with evidence.", tools: ["project_slots", "slot_record"], persist: ["slot answers"] },
      { actor: "llm", action: "Let the critic argue against the project's own records — claims the graph contradicts, findings without evidence, orphans — and read what a severity actually means before acting on it.", tools: ["project_critique", "critic_checks", "agent_record_step"], persist: ["critique findings"] },
    ],
    stopConditions: ["Every slot the contract demands is answered with evidence, and the critic's verdict is read."],
    nextActions: ["Write It Up."],
    forbiddenShortcuts: ["Do not call a project done on slot count alone — an answer without evidence is not an answer.", "Do not silence a critic finding by deleting the record it stands on."],
  },
  {
    id: "operator-maintenance",
    title: "Operator / Maintenance",
    userIntentExamples: ["The project store has duplicates.", "Backfill missing records."],
    preconditions: ["The project store itself needs repair/backfill/dedupe/import.", "This is NOT a normal analysis question."],
    steps: [
      { actor: "human", action: "Confirm the maintenance operation before any destructive/bulk change.", tools: [], persist: [], askHumanWhen: "always, before destructive or bulk changes" },
      { actor: "llm", action: "Run the specific advanced maintenance tool (requires C64RE_FULL_TOOLS).", tools: [], persist: ["repaired records"] },
      { actor: "llm", action: "Record what was changed.", tools: ["agent_record_step"], persist: ["maintenance log"] },
    ],
    stopConditions: ["Store repaired; change recorded."],
    nextActions: ["Resume normal workflow."],
    forbiddenShortcuts: ["Do not use maintenance tools to answer normal analysis questions.", "Do not run destructive/bulk ops without explicit confirmation."],
    operatorOnly: true,
  },
];

const unknown = [];
for (const pb of PLAYBOOKS) for (const s of pb.steps) for (const t of (s.tools || [])) if (!have.has(t)) unknown.push(`${pb.id}:${t}`);
if (unknown.length) { console.error("ERROR: playbooks reference tools not in inventory:\n  " + unknown.join("\n  ")); process.exit(2); }

const json = { generated: "scripts/gen-mcp-llm-playbooks.mjs", spec: "728", globalRules: GLOBAL_RULES, playbooks: PLAYBOOKS };
writeFileSync(join(ROOT, "docs/mcp-llm-playbooks.json"), JSON.stringify(json, null, 2));

let md = `# MCP LLM Playbooks

Generated by \`scripts/gen-mcp-llm-playbooks.mjs\`. Ordered by intent, not by
namespace. A fresh LLM should be able to run a project from these without
knowing sprint/spec history. Every tool named here exists in the current tool
inventory.

## Global rules (apply to every playbook)

${GLOBAL_RULES.map((r, i) => `${i + 1}. ${r}`).join("\n")}

`;
for (const pb of PLAYBOOKS) {
  md += `## ${pb.title}\n\n`;
  md += `**id:** \`${pb.id}\`${pb.internalOnly ? "  ·  _internal-dev-only_" : ""}${pb.operatorOnly ? "  ·  _operator-only_" : ""}\n\n`;
  md += `**Use when:** ${pb.userIntentExamples.join(" / ")}\n\n`;
  md += `**Preconditions:** ${pb.preconditions.join("; ")}\n\n`;
  md += `**Steps:**\n\n`;
  pb.steps.forEach((s, i) => {
    md += `${i + 1}. _(${s.actor})_ ${s.action}\n`;
    if (s.tools && s.tools.length) md += `   - tools: ${s.tools.map((t) => "`" + t + "`").join(", ")}\n`;
    if (s.persist && s.persist.length) md += `   - persist: ${s.persist.join(", ")}\n`;
    if (s.askHumanWhen) md += `   - ask human when: ${s.askHumanWhen}\n`;
    if (s.snippet) md += "   ```text\n" + s.snippet.split("\n").map((l) => "   " + l).join("\n") + "\n   ```\n";
  });
  md += `\n**Stop when:** ${pb.stopConditions.join("; ")}\n\n`;
  md += `**Next:** ${pb.nextActions.join("; ")}\n\n`;
  md += `**Do not:** ${pb.forbiddenShortcuts.join(" ")}\n\n`;
}
writeFileSync(join(ROOT, "docs/mcp-llm-playbooks.md"), md);

console.log(`728 playbooks: ${PLAYBOOKS.length} playbooks → docs/mcp-llm-playbooks.{json,md}`);
