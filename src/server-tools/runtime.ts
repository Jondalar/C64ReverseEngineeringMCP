// Spec 238 — V2 MCP tool layer.
//
// Wraps AgentQueryApi (Spec 237) into agent-shaped MCP tools.
// Tools accept session_id + scenario context, return structured
// JSON suitable for save_finding / save_open_question pipeline.
//
// Runtime-only framing (2026-07-09): the c64re runtime is the ONLY runtime a
// tool description may name. External emulators are not an option for RE work
// and must not appear on this surface. The single exception is the `.vsf`
// interchange format, which is labelled LEGACY / DEPRECATED where it appears.

import { isAbsolute, resolve as resolvePath } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { safeHandler } from "./safe-handler.js";
import { explainBoardRefusal } from "../reel/drive-board.js";
import type { ServerToolContext } from "./types.js";

/**
 * Spec 744.4c slice 2b — the ABSTRACT media operation. The client (this MCP)
 * brings the MEDIUM (a host `path`, resolved ABSOLUTE against the caller's
 * project) + the ACTION (`kind`); the runtime's media authority (Spec 709)
 * applies it and returns ONE shape (MediaIngressResult). It routes to the
 * runtime's `media/ingress` — the SAME op the UI uses, broadcasting
 * media/changed so the human sees the LLM's mount live. No legacy
 * mountMedia/swapDisk fork (those returned a different MountResult shape).
 *
 * Spec 806 step 2 — one path. The in-process second implementation is gone.
 *
 * `path` is resolved absolute HERE because the runtime is project-agnostic: a
 * relative path sent raw would resolve against its cwd (wrong project).
 */
function resolveCallerMediaPath(path: string): string {
  if (isAbsolute(path)) return path;
  return resolvePath(process.env.C64RE_PROJECT_DIR ?? process.cwd(), path);
}

async function mediaIngress(
  session_id: string,
  req: { kind: "disk" | "prg" | "crt" | "eject"; path?: string; name?: string; mode?: "load" | "inject-run"; entry?: number; resetPolicy?: "reset" | "power-cycle"; role?: "drive8" | "cartridge" | "auto" },
): Promise<unknown> {
  const { runtimeDaemon } = await import("../runtime/backend.js");
  return runtimeDaemon.mediaIngress(session_id, req);
}

/**
 * Spec 744.4c slice 2 — call an AgentQueryApi method against the active session.
 * It lands on the SAME live machine the human watches; TypedArrays come back
 * normalized to plain arrays. The runtime allowlists which methods are reachable
 * over the narrow `api/call` verb (monitor/step/breakpoint/until/status).
 */
/** The daemon's `until` answer (api/call): cycles and instructions are the machine's own counts. */
interface UntilReply { halted: boolean; budgetExhausted: boolean; cyclesElapsed: number; instructionsElapsed: number; finalPc: number }
const DEFAULT_UNTIL_BUDGET = 10_000_000;

async function callApi<T = unknown>(session_id: string, method: string, ...args: unknown[]): Promise<T> {
  const { runtimeDaemon } = await import("../runtime/backend.js");
  return runtimeDaemon.apiCall<T>(session_id, method, args);
}

/**
 * The WIDE facade verb — every AgentQueryApi method the runtime backs, not just
 * the narrow `api/call` allowlist. Used by the handlers whose method is outside
 * it (`diffSnapshots`, `formatDiff`). `resolvePc` is gone (Spec 804): names are
 * C64RE's, and `runtime_resolve_pc` answers from the graph.
 */
async function callApiFull<T = unknown>(session_id: string, op: string, args: unknown[] = []): Promise<T> {
  const { runtimeDaemon } = await import("../runtime/backend.js");
  return runtimeDaemon.call<T>("runtime/call", { session_id, op, args });
}

/**
 * Spec 802 — read a trace store THROUGH the runtime, always. One path.
 *
 * BUG-029 originally routed reads into the daemon because it is the only process
 * that can open a store the live runtime holds a lock on; the `localFn` escape
 * hatch behind it was a second, independent reader for the same bytes. It is gone:
 * the runtime reads its own format natively and C64RE carries no reader at all.
 * A missing/unreachable runtime now fails with the setup recipe (see
 * `./trace-read.js`) instead of silently answering from other code.
 */
async function daemonTraceRead<T>(
  op: string,
  duckdbPath: string,
  args: Record<string, unknown>,
): Promise<T> {
  const { traceRead } = await import("./trace-read.js");
  return traceRead<T>(op, duckdbPath, args);
}

/** The session a registry tool names, as call params: only when one is named (a sandbox session's own daemon). */
const sid = (session_id: string | undefined): Record<string, unknown> => (session_id ? { session_id } : {});

export function registerRuntimeTools(server: McpServer, context: ServerToolContext): void {
  // ---- Getting a machine at all (Spec 716.3) ----
  //
  // Everything below this needs a daemon. Until this door existed the only answer an
  // installed C64RE could give was a recipe whose first step was `cargo build` in a
  // sibling checkout that does not exist outside a clone.
  server.tool(
    "runtime_install",
    "Fetch the TRX64 runtime daemon this C64RE is pinned to and put it where C64RE looks for it. "
    + "Use when a runtime tool reports no daemon and you have none installed. Downloads the release build "
    + "for this platform, verifies the checksum published beside it, and unpacks it into a per-version cache "
    + "directory — nothing is installed into the system and no existing daemon is touched. Needs network "
    + "access. Not for a daemon you already have (set C64RE_TRX64_BIN) and not for one already running "
    + "(set C64RE_RUNTIME_ENDPOINT). Inputs: force. Returns: the path, the version, and whether it was already there.",
    {
      force: z.boolean().optional().describe("Re-download and replace even when the pinned version is already in the cache."),
    },
    safeHandler("runtime_install", async ({ force }) => {
      const { installDaemon } = await import("../runtime/install-daemon.js");
      const r = await installDaemon({ force: force === true });
      return { content: [{ type: "text", text: r.alreadyPresent
        ? `trx64-daemon ${r.version} is already here.\n\nPath: ${r.path}\n\nPass force=true to re-download it.`
        : `trx64-daemon ${r.version} installed.\n\nPath: ${r.path}\nSize: ${(r.bytes / 1024 / 1024).toFixed(1)} MB\nsha256: ${r.sha256} (matches the checksum published with the release)\n\nRuntime tools will find it from now on; ROMs are separate and are yours to supply.` }] };
    }),
  );

  // ---- Monitor (Spec 248) ----
  server.tool(
    "runtime_monitor_registers",
    "Read a session's CPU registers (PC/A/X/Y/SP/flags) + cycle count. Use to inspect live CPU state. Not for memory (use runtime_monitor_memory). Inputs: session_id. Returns: register dump.",
    {
      session_id: z.string(),
      memspace: z.enum(["c64", "drive"]).optional(),
    },
    safeHandler("runtime_monitor_registers", async ({ session_id, memspace }) => {
      const r = await callApi(session_id, "monitorRegisters", memspace ?? "c64");
      return { content: [{ type: "text", text: JSON.stringify(r, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_monitor_memory",
    "Read a memory range from a session as hex/bytes. Use to inspect live RAM/IO. Not for disassembly (use runtime_monitor_disasm) or static artifacts (use read_artifact). Inputs: session_id, address, length. Returns: bytes.",
    {
      session_id: z.string(),
      start: z.number(),
      end: z.number(),
    },
    safeHandler("runtime_monitor_memory", async ({ session_id, start, end }) => {
      const bytes = await callApi<number[]>(session_id, "monitorMemory", start, end);
      const hex = Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join(" ");
      return { content: [{ type: "text", text: `${bytes.length} bytes from $${start.toString(16)}-$${end.toString(16)}:\n${hex}` }] };
    }),
  );

  // Spike — runtime memory-access / region-liveness map. Runs the session for
  // `cycles` with a per-page read/write observer, classifies every region:
  // unused / read-only / dead (written, never read after) / live. Answers
  // "which RAM is free / dead / reclaimable" — for loader homes, save buffers,
  // overlay scratch, dead-data archaeology. Attach AT the phase of interest
  // (e.g. after boot, in gameplay) so the window reflects that phase.
  server.tool(
    "runtime_memory_access_map",
    "Spike — per-region read/write liveness map over a runtime window. Classes: unused | read-only | dead (written, never read after) | live. Finds free/dead/reclaimable RAM. Run AT the phase you care about (e.g. in-game).",
    {
      session_id: z.string(),
      cycles: z.number().default(2_000_000).describe("CPU cycles to observe (the workload window)"),
      classes: z.array(z.enum(["unused", "read-only", "dead", "live"])).default(["dead", "unused"]).describe("region classes to report"),
      min_bytes: z.number().default(256).describe("minimum region size to report"),
      hypothesis: z.string().optional().describe("REQUIRED (read-before-runtime gate): a concrete $address you are investigating + what you READ that points there. The liveness map CONFIRMS a free/dead-RAM hypothesis; it is not how you discover structure. Fishing (no address / no rationale) is refused — read first (disasm / inspect_address_range / project_search)."),
    },
    safeHandler("runtime_memory_access_map", async ({ session_id, cycles, classes, min_bytes, hypothesis }) => {
      const { checkRuntimeDiscipline } = await import("./discipline-gate.js");
      const gate = await checkRuntimeDiscipline(hypothesis, { tool: "runtime_memory_access_map", act: "mapping live RAM read/write liveness", projectDir: undefined });
      if (!gate.allowed) return { content: [{ type: "text" as const, text: gate.refusal! }] };
      const hx = (n: number) => "$" + (n & 0xffff).toString(16).padStart(4, "0");
      const renderMap = (tally: Record<string, number>, regions: Array<{ start: number; end: number; cls: string; reads: number; writes: number }>) => {
        const rows = regions.map(r => `  ${hx(r.start)}-${hx(r.end)}  ${r.cls.padEnd(9)} r=${r.reads} w=${r.writes}`);
        const text = `memory-access map over ${cycles} cyc — regions by class: ${JSON.stringify(tally)}\n` +
          `${classes.join("/")} regions ≥${min_bytes}B:\n${rows.join("\n") || "  (none)"}`;
        // Text only — a structuredContent summary would hide the map itself (see model.ts).
        return { content: [{ type: "text" as const, text }] };
      };
      // Spec 744.4c slice 2c — run the liveness window on the SHARED session.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const r = await runtimeDaemon.memoryAccessMap<{ tally: Record<string, number>; regions: any[] }>(session_id, cycles, classes, min_bytes);
      return renderMap(r.tally, r.regions);
    }),
  );

  server.tool(
    "runtime_monitor_disasm",
    "Disassemble live memory at an address in a session. Use to read code at the current PC or a target. Not for a static PRG (use disasm). Each line's own address, branch/JSR/JMP target and operand address are named from the project (`; $c000=main[u]`, origin [u] user / [b] build / [?] derived) when — and only when — that payload's code bytes are in memory now. Inputs: session_id, address, count. Returns: disassembly lines.",
    {
      session_id: z.string(),
      addr: z.number(),
      count: z.number().default(10),
    },
    safeHandler("runtime_monitor_disasm", async ({ session_id, addr, count }) => {
      const lines = await callApi<Array<{ text: string; addr: number; target?: number; operandAddr?: number } & Record<string, unknown>>>(session_id, "monitorDisasm", addr, count);
      // Spec 804 — the runtime's line carries its addresses as numbers; they are named
      // here from the graph, without touching the runtime's text.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const { SymbolResolver } = await import("../symbols/resolver.js");
      const { liveByteSource } = await import("../symbols/live-bytes.js");
      const { nameRows } = await import("../symbols/structured.js");
      const resolver = SymbolResolver.forProject(process.env.C64RE_PROJECT_DIR?.trim() || undefined);
      const call = (m: string, p: Record<string, unknown>) => runtimeDaemon.call(m, p);
      const bytes = liveByteSource(call, session_id);
      let machine;
      try {
        const { machineFromReply } = await import("../symbols/monitor-names.js");
        machine = machineFromReply(await call("monitor/state", { session_id }));
      } catch { machine = undefined; }
      const named = await nameRows(lines, [
        { key: "addr", role: "pc" }, { key: "target", role: "target" }, { key: "operandAddr", role: "operand" },
      ], { resolver, spaceOf: () => "c64", bytesFor: () => bytes, machine });
      const hex = (n: number) => `$${n.toString(16).padStart(4, "0")}`;
      const text = named.map((l) => {
        const tags: string[] = [];
        for (const key of ["addr", "target", "operandAddr"]) {
          const n = l[`${key}Name`] as { text: string } | undefined;
          if (n && typeof l[key] === "number") tags.push(`${hex(l[key] as number)}=${n.text}`);
        }
        return tags.length > 0 ? `${l.text}   ; ${tags.join("  ")}` : l.text;
      }).join("\n");
      return { content: [{ type: "text", text }] };
    }),
  );

  server.tool(
    "runtime_step_into",
    "Execute one instruction in a session, stepping INTO subroutines. Use for fine-grained single-step debugging. Not for stepping over a JSR (use runtime_step_over). Inputs: session_id. Returns: new PC + registers.",
    { session_id: z.string() },
    safeHandler("runtime_step_into", async ({ session_id }) => {
      await callApi(session_id, "stepInto");
      const r = await callApi<{ pc: number }>(session_id, "monitorRegisters", "c64");
      return { content: [{ type: "text", text: `stepped to PC=$${r.pc.toString(16)}` }] };
    }),
  );

  server.tool(
    "runtime_step_over",
    "Execute one instruction in a session, stepping OVER JSR (runs the subroutine to its return). Use to skip into-call detail. Not for entering the call (use runtime_step_into). Inputs: session_id, budget (cycles the subroutine may run, default 100000). Returns: halted, haltReason (next_pc | breakpoint | budget_exhausted), cyclesElapsed, instructionsElapsed, finalPc.",
    {
      session_id: z.string(),
      budget: z.number().int().positive().optional().describe("Cycle budget for the step (C64 cycles). Default 100000."),
    },
    safeHandler("runtime_step_over", async ({ session_id, budget }) => {
      const r = await callApi(session_id, "stepOver", ...(budget !== undefined ? [{ budget }] : []));
      return { content: [{ type: "text", text: JSON.stringify(r, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_until",
    "Run a session until the PC reaches a target address or the cycle budget is exhausted. Use to reach a known code point. The run stops on the first arrival at the target (or at a breakpoint you set); the budget counts C64 cycles (default 10000000) and the run ends at the first instruction boundary at or past it, so it can overshoot by one instruction. A PC that already stands on addr halts at once (0 cycles). Not for N-instruction stepping (use runtime_session_run). Inputs: session_id, addr (target PC), budget (cycles). Returns: halted, budgetExhausted, cyclesElapsed (C64 cycles that passed), instructionsElapsed (instructions retired), finalPc.",
    {
      session_id: z.string(),
      addr: z.number(),
      budget: z.number().int().positive().optional().describe("Cycle budget (C64 cycles). Default 10000000."),
    },
    safeHandler("runtime_until", async ({ session_id, addr, budget }) => {
      // Spec 906 D6 — a run to a far address on a sandbox session may outlive the host's patience: past the
      // grace window the call answers a job id and `analysis_job_status` hands over this answer.
      const { jobOnSandbox } = await import("./long-call.js");
      return jobOnSandbox("runtime_until", session_id, "the run", async () => {
        const r = await callApi<UntilReply>(session_id, "until", addr, { budget: budget ?? DEFAULT_UNTIL_BUDGET });
        return { content: [{ type: "text" as const, text: JSON.stringify(r, null, 2) }] };
      });
    }),
  );

  // ---- Breakpoints (Spec 241) ----
  server.tool(
    "runtime_breakpoint_add",
    "Add PC breakpoint with an action (halt/log/snapshot/trace_burst).",
    {
      session_id: z.string(),
      id: z.string(),
      pc: z.number(),
      action: z.enum(["halt", "log", "snapshot", "trace_burst"]).default("halt"),
    },
    safeHandler("runtime_breakpoint_add", async ({ session_id, id, pc, action }) => {
      await callApi(session_id, "addPcBreakpoint", id, pc, action);
      return { content: [{ type: "text", text: `breakpoint ${id} added at PC=$${pc.toString(16)} action=${action}` }] };
    }),
  );

  server.tool(
    "runtime_breakpoint_list",
    "List all registered breakpoints.",
    { session_id: z.string() },
    safeHandler("runtime_breakpoint_list", async ({ session_id }) => {
      const list = await callApi(session_id, "listBreakpoints");
      return { content: [{ type: "text", text: JSON.stringify(list, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_breakpoint_remove",
    "Remove breakpoint by id.",
    { session_id: z.string(), id: z.string() },
    safeHandler("runtime_breakpoint_remove", async ({ session_id, id }) => {
      const ok = await callApi<boolean>(session_id, "removeBreakpoint", id);
      return { content: [{ type: "text", text: ok ? `removed ${id}` : `${id} not found` }] };
    }),
  );

  // ---- Snapshot diff (Spec 246) ----
  server.tool(
    "runtime_save_vsf",
    "Save full session state as .vsf bytes (VICE Snapshot Format — LEGACY, DEPRECATED; kept only for interchange with external emulators). For a durable .c64re snapshot use the runtime's snapshot dump.",
    {
      session_id: z.string(),
      output_path: z.string(),
    },
    safeHandler("runtime_save_vsf", async ({ session_id, output_path }) => {
      // Spec 744.4c slice 2c — snapshot the shared session to a host VSF file. The
      // path is resolved absolute against the caller's project; the daemon
      // (localhost) writes that same file — bytes never cross the wire.
      const abs = resolveCallerMediaPath(output_path);
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const r = await runtimeDaemon.vsfSave<{ savedPath: string; bytes: number }>(session_id, abs);
      return { content: [{ type: "text", text: `saved ${r.bytes} bytes to ${r.savedPath}` }] };
    }),
  );

  server.tool(
    "runtime_load_vsf",
    "Restore full session state from a .vsf file (VICE Snapshot Format — LEGACY, DEPRECATED; interchange only). Auto-detects a foreign x64sc-written .vsf (VIC-IISC module → full 64K RAM + MAINCPU + VIC-IISC pipeline + CIA1/2 injected) vs a c64re-own .vsf, and dispatches to the right loader.",
    {
      session_id: z.string(),
      input_path: z.string(),
    },
    safeHandler("runtime_load_vsf", async ({ session_id, input_path }) => {
      // Spec 744.4c slice 2c — restore the shared session from a host VSF file. The
      // daemon (localhost) reads the caller-resolved abs path; bytes never cross.
      const abs = resolveCallerMediaPath(input_path);
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const r = await runtimeDaemon.vsfLoad<{ loadedPath: string; bytes: number; source?: string; loadedModules?: string[] }>(session_id, abs);
      const origin = r.source === "vice-x64sc" ? "foreign .vsf (legacy VICE Snapshot Format)" : "c64re snapshot";
      return { content: [{ type: "text", text: `loaded ${r.bytes} bytes from ${r.loadedPath} (${origin}${r.loadedModules ? `; modules: ${r.loadedModules.join(", ")}` : ""})` }] };
    }),
  );

  // ---- Resolve PC (Spec 235) ----
  server.tool(
    "runtime_resolve_pc",
    "Resolve a live PC/address to its name from the project's knowledge: the one name shown (origin user/build/derived, `name+$off` inside a routine), the payload it belongs to, every candidate at or around the address, and the RESIDENCY evidence — which payload's code bytes are in memory right now. A name whose payload is not in memory is not given (no match → no name). Use to label an address while debugging. Not for raw bytes (use runtime_monitor_memory). Inputs: session_id, pc, optional space (c64 | drive8), optional artifact_id (only that payload's names). Returns: resolution JSON.",
    {
      session_id: z.string(),
      pc: z.number(),
      space: z.enum(["c64", "drive8"]).optional().describe("Which CPU the address belongs to (default c64)."),
      artifact_id: z.string().optional().describe("Restrict to one payload (its artifact id or analysis stem)."),
    },
    safeHandler("runtime_resolve_pc", async ({ session_id, artifact_id, pc, space }) => {
      // Spec 804 — answered from the graph, not the runtime: TRX64 holds no symbols.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const { SymbolResolver } = await import("../symbols/resolver.js");
      const { liveByteSource } = await import("../symbols/live-bytes.js");
      const { machineFromReply } = await import("../symbols/monitor-names.js");
      const { explainPc } = await import("../symbols/resolve-pc.js");
      const call = (m: string, p: Record<string, unknown>) => runtimeDaemon.call(m, p);
      let machine;
      try { machine = machineFromReply(await call("monitor/state", { session_id })); } catch { machine = undefined; }
      const projectDir = process.env.C64RE_PROJECT_DIR?.trim() || undefined;
      const resolver = SymbolResolver.forProject(projectDir);
      const bytes = liveByteSource(call, session_id);
      const r: Record<string, unknown> = { ...await explainPc(resolver, { pc: pc & 0xffff, space: space ?? "c64", payload: artifact_id }, { bytes, machine }) };
      // Spec 867 D2/D3 — the layer above the name: which payloads' WINDOW covers
      // this address, and which of them the bytes in memory say is there. A name
      // needs a payload to be resident; this says who the candidates were.
      if (projectDir) {
        try {
          const { Graph } = await import("../knowledge-graph/query.js");
          const { windowResidency, mediaFromEntities } = await import("../symbols/window-residency.js");
          const { ProjectKnowledgeService } = await import("../project-knowledge/service.js");
          const graph = Graph.open(projectDir);
          try {
            const entities = new ProjectKnowledgeService(projectDir).listEntities().filter((e) => e.kind === "payload" || e.payloadLoadAddress !== undefined);
            r.window = await windowResidency({
              projectDir, store: graph.store, address: pc & 0xffff,
              space: (space ?? "c64") === "drive8" ? "drv" : "ram",
              bytes, media: mediaFromEntities(entities),
            });
          } finally { graph.close(); }
        } catch (error) {
          r.window = { note: `the window context could not be read: ${error instanceof Error ? error.message : String(error)}` };
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(r, null, 2) }] };
    }),
  );

  // ---- Status ----
  server.tool(
    "runtime_status",
    "AgentQueryApi facade introspection. Reports what V2 surface is available + session cycle counts.",
    { session_id: z.string() },
    safeHandler("runtime_status", async ({ session_id }) => {
      const s = await callApi(session_id, "status");
      return { content: [{ type: "text", text: JSON.stringify(s, null, 2) }] };
    }),
  );

  // ---- Snapshot diff between two VSF files ----
  server.tool(
    "runtime_diff_snapshots",
    "Use to see exactly what changed between two VSF snapshot files — RAM changedRanges plus CPU/CIA/VIC/SID/PLA chip diffs. Not for a live memory read (use runtime_monitor_memory) or capturing a snapshot (use runtime_checkpoint_capture).",
    {
      a_path: z.string(),
      b_path: z.string(),
      enrich: z.boolean().default(false),
      hypothesis: z.string().optional().describe("REQUIRED (read-before-runtime gate): a concrete $address + what you READ that points there. The snapshot delta CONFIRMS a hypothesis about what a step changed; it is not how you discover the payload. Fishing (no address / no rationale) is refused — read first (disasm / inspect_address_range / project_search)."),
    },
    safeHandler("runtime_diff_snapshots", async ({ a_path, b_path, hypothesis }) => {
      const { checkRuntimeDiscipline } = await import("./discipline-gate.js");
      const gate = await checkRuntimeDiscipline(hypothesis, { tool: "runtime_diff_snapshots", act: "diffing two machine snapshots", projectDir: undefined });
      if (!gate.allowed) return { content: [{ type: "text" as const, text: gate.refusal! }] };
      // Spec 806 step 2 — the diff runs in the runtime (`diffSnapshots` + `formatDiff`
      // on the wide facade verb). The FILES are still read here, because the paths are
      // the caller's: the buffers travel as the same number-array transport `saveVsf`
      // uses. `enrich` stays in the input schema and stays inert — the diff was always
      // a pure state-diff and never consumed the flag.
      const { readFileSync } = await import("node:fs");
      const a = Array.from(readFileSync(a_path));
      const b = Array.from(readFileSync(b_path));
      // No session_id: this tool diffs two FILES, not a live machine (the facade
      // verb accepts the field and ignores it — there is one machine per process).
      const diff = await callApiFull("", "diffSnapshots", [a, b]);
      const text = await callApiFull<string>("", "formatDiff", [diff]);
      return { content: [{ type: "text", text }] };
    }),
  );

  // ---- Whitebox component-diff of two .c64re snapshots (Spec 794) ----
  server.tool(
    "runtime_component_diff",
    "Whitebox component-diff of two .c64re snapshots: a per-component equivalence VERDICT (cpu/ram/colorram/cia/vic/sid/drive incl. Floppy RAM + internal chip state) with a caller exclusion mask. Use to SCORE a candidate snapshot against a baseline — the sandbox fan-out eval step, a refactor-equivalence check, or which component a change actually moved. Not a live memory read (use runtime_monitor_memory), not the VSF-file diff (use runtime_diff_snapshots).",
    {
      a_path: z.string().describe("Baseline .c64re snapshot"),
      b_path: z.string().describe("Candidate .c64re snapshot"),
      exclude: z
        .object({
          components: z.array(z.string()).optional().describe("Whole components to exclude, e.g. sid, drive.ram, vic"),
          lanes: z.array(z.string()).optional().describe("Volatile lanes: cycles|raster|sid_noise|open_bus|framebuffer"),
          presets: z.array(z.string()).optional().describe("Named presets: equivalence (mask all volatile lanes)"),
          ranges: z
            .array(z.object({ space: z.string(), from: z.string(), to: z.string() }))
            .optional()
            .describe("Address windows to exclude; space = c64ram|colorram|driveram|drivezp (Floppy RAM = driveram $0000-$07FF)"),
        })
        .optional(),
      hypothesis: z
        .string()
        .optional()
        .describe("REQUIRED (read-before-runtime gate): a concrete $address + what you READ that points there. The diff CONFIRMS what a change moved; it is not how you discover the payload."),
    },
    safeHandler("runtime_component_diff", async ({ a_path, b_path, exclude, hypothesis }) => {
      const { checkRuntimeDiscipline } = await import("./discipline-gate.js");
      const gate = await checkRuntimeDiscipline(hypothesis, {
        tool: "runtime_component_diff",
        act: "diffing two machine snapshots at component granularity",
        projectDir: undefined,
      });
      if (!gate.allowed) return { content: [{ type: "text" as const, text: gate.refusal! }] };

      const { resolveTrx64Cli, runTrx64CliJson } = await import("../sandbox/trx64cli.js");
      const cli = resolveTrx64Cli();
      const ex = exclude ?? {};
      const args: string[] = ["diff", a_path, b_path, "--json"];
      for (const c of ex.components ?? []) args.push("--component", c);
      for (const l of ex.lanes ?? []) args.push("--lane", l);
      for (const p of ex.presets ?? []) args.push("--preset", p);
      for (const r of ex.ranges ?? []) args.push("--exclude", `${r.space}:${r.from}-${r.to}`);

      let diff: any;
      try {
        diff = runTrx64CliJson(cli, args);
      } catch (e) {
        return { content: [{ type: "text" as const, text: `runtime_component_diff: ${(e as Error).message}` }] };
      }
      const v = diff?.verdict ?? {};
      const head = [
        `VERDICT: ${v.identical ? "IDENTICAL" : "DIFFERS"}`,
        v.differing?.length ? `differing: ${v.differing.join(", ")}` : "",
        v.excluded?.length ? `excluded: ${v.excluded.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return { content: [{ type: "text" as const, text: `${head}\n\n${JSON.stringify(diff, null, 2)}` }] };
    }),
  );

  // ---- Candidates live in candidate-tools.ts (the project's memory of an iteration) ----

  // ── Spec 843 D9/D10 — rip a screen element out, and put a different one back ──
  //
  // The chain the owner asked for: point at something on the frozen screen, find out
  // what it is, take the bytes, and later swap them. The identification half is the
  // Inspect overlay; these two are the ends.
  //
  // Both speak the same unit — an address range — which is why they compose with the
  // graph (a finding carries `addressRange`) and with the candidate model (a variant's
  // target is an address). Neither invents machinery: a rip is a read of frozen RAM, an
  // inject is a target of a candidate variant.

  server.tool(
    "runtime_rip_range",
    "Extract a byte range out of the machine as a .bin file — a charset, a bitmap, a sprite block, a screen or colour map. Use it after identifying an element on the frozen screen (the Live tab's Inspect overlay reports the source ranges) to get the bytes out for editing or reuse. Reads a CHECKPOINT when given one, so a frozen screen yields exactly the bytes that drew it; otherwise the live machine. Not for a whole snapshot (runtime_monitor with `dump \"<path.c64re>\"`) and not for writing bytes back (use runtime_inject_range). Inputs: session_id, addr, length, out_path, optional checkpoint_id and kind. Returns: { path, bytes, sha256 }.",
    {
      session_id: z.string().describe("Session to read from — \"shared\" is the live machine the human is watching"),
      addr: z.number().int().describe("Start address in CPU space, e.g. 0xE000 for a bitmap under a VIC bank"),
      length: z.number().int().describe("How many bytes: 8 for one char, 2048 for a charset, 8000 for a bitmap, 64 per sprite"),
      out_path: z.string().describe("Where to write the .bin, absolute or relative to the project"),
      checkpoint_id: z.string().optional().describe("Read this retained checkpoint instead of the live machine — what the Inspect overlay froze, so the bytes are the ones that drew the picture"),
      kind: z.string().optional().describe("What the bytes ARE (charset, bitmap, sprite, screen, colour) — recorded in the result so a later re-import knows how to read them"),
    },
    safeHandler("runtime_rip_range", async ({ session_id, addr, length, out_path, checkpoint_id, kind }) => {
      if (length <= 0 || length > 0x10000) throw new Error(`length must be 1..65536, got ${length}`);
      const { runtimeDaemon } = await import("../runtime/backend.js");
      // The monitor's own memory read, so the bytes come through the same bank view
      // the VIC used — not a flat RAM peek that would miss a cart or an I/O window.
      const lens = checkpoint_id ? `checkpoint ${checkpoint_id}` : "live";
      const r = checkpoint_id
        ? await runtimeDaemon.checkpointReadMemory(session_id, checkpoint_id, addr, length)
        : await runtimeDaemon.readMemoryRange(session_id, addr, length);
      const bytes = (r as { bytes?: number[]; data?: number[] })?.bytes ?? (r as { data?: number[] })?.data ?? [];
      if (bytes.length !== length) {
        throw new Error(`read ${bytes.length} of ${length} bytes from ${lens} — refusing to write a short file`);
      }
      const { writeFileSync, mkdirSync } = await import("node:fs");
      const { dirname, isAbsolute, resolve: resolvePath } = await import("node:path");
      const abs = isAbsolute(out_path) ? out_path : resolvePath(process.env.C64RE_PROJECT_DIR ?? process.cwd(), out_path);
      mkdirSync(dirname(abs), { recursive: true });
      const buf = Buffer.from(bytes);
      writeFileSync(abs, buf);
      const { createHash } = await import("node:crypto");
      const sha = createHash("sha256").update(buf).digest("hex");
      return { content: [{ type: "text" as const, text: JSON.stringify({
        path: abs, bytes: buf.length, sha256: sha, addr, length, kind: kind ?? null, source: lens,
      }, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_inject_range",
    "Turn a .bin file's bytes into a fix a .feature file can try: writes a source file (`* = $addr` and the bytes) and returns the variant line that assembles it — swap a logo, a charset, a sprite, without rebuilding anything. "
    + "The bytes are an OVERLAY, applied when the feature runs (runtime_feature_run) on machines of its own and never written to the medium or the shared machine: every run starts fresh. "
    + "Use it with runtime_rip_range to close the loop: rip, edit, inject, run. Not for source code you wrote (name that file in the variant line yourself) and not for a permanent change to a .d64/.crt (there is none — on a packed game the bytes do not lie in the image the way they appear on screen). "
    + "Inputs: addr, bin_path, variant? (default \"inject\"), out_path? (default fixes/<variant>-<addr>.tas), optional space and bank, project_dir?. Returns: the file written and the line to add to the scenario.",
    {
      session_id: z.string().optional().describe("Unused; kept so earlier callers still work"),
      addr: z.number().int().describe("CPU-space address the bytes go to — the same range the rip came from, unless you mean to move it"),
      bin_path: z.string().describe("The .bin to write, absolute or relative to the project"),
      variant: z.string().optional().describe("The variant's name in the feature file; default \"inject\""),
      out_path: z.string().optional().describe("Where to write the source, relative to the project; default fixes/<variant>-<addr>.tas"),
      space: z.enum(["ram", "roml", "romh"]).default("ram").describe("Which space the target is: ram, or a cartridge window (roml/romh)"),
      bank: z.number().int().optional().describe("Cartridge bank, when space is roml or romh"),
      project_dir: z.string().optional().describe("Project root; default: the session's project"),
    },
    safeHandler("runtime_inject_range", async ({ addr, bin_path, variant, out_path, space, bank, project_dir }) => {
      const { readFileSync, writeFileSync, mkdirSync } = await import("node:fs");
      const { dirname, isAbsolute, resolve: resolvePath } = await import("node:path");
      const projectDir = context.projectDir(project_dir ? { projectDir: project_dir } : undefined, true);
      const abs = isAbsolute(bin_path) ? bin_path : resolvePath(projectDir, bin_path);
      const buf = readFileSync(abs);
      if (buf.length === 0) throw new Error(`${abs} is empty`);
      if (buf.length > 0x10000) throw new Error(`${abs} is ${buf.length} bytes — larger than the address space`);
      const name = variant ?? "inject";
      const sp = space ?? "ram";
      const at = addr & 0xffff;
      const hex4 = at.toString(16).padStart(4, "0");
      const rel = out_path ?? `fixes/${name}-${hex4}.tas`;
      const lines = [`* = $${hex4}`];
      for (let i = 0; i < buf.length; i += 16) lines.push(`.byte ${[...buf.subarray(i, i + 16)].map((b) => `$${b.toString(16).padStart(2, "0")}`).join(",")}`);
      const out = resolvePath(projectDir, rel);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, `${lines.join("\n")}\n`);
      const where = sp === "ram" ? "" : `${sp} bank ${bank ?? 0} `;
      return { content: [{ type: "text" as const, text: `Wrote ${rel} (${buf.length} bytes at $${hex4}).\nAdd to the scenario:\n  And variant "${name}" assembles "${rel}" at ${where}$${hex4.toUpperCase()}\nthen run it with runtime_feature_run.` }] };
    }),
  );

  server.tool(
    "runtime_find_cheat",
    "Cheat-candidate finder: diff two checkpoint anchors' full RAM to find addresses that DECREASED (candidate life/health/ammo counters), ranked smallest-delta first. Use after capturing two anchors around a loss. Not for a general diff of two checkpoints (use runtime_diff_snapshots). The FINDER half of the cheat loop; verify a candidate by freezing an address (a variant whose source puts the original value back at that addr, tried in a .feature file with runtime_feature_run) to confirm it holds across the scenario. Inputs: session_id, before (anchor before the loss), after (anchor after), max?. Returns: ranked candidates {addr, before, after, delta}.",
    { session_id: z.string(), before: z.string(), after: z.string(), max: z.number().optional() },
    safeHandler("runtime_find_cheat", async ({ session_id, before, after, max }) => {
      const { runtimeDaemon: d } = await import("../runtime/backend.js");
      const r = (await d.call("runtime/find_cheat_candidates", { session_id, before, after, max: max ?? 32 })) as {
        count: number;
        candidates: { addr: number; before: number; after: number; delta: number }[];
      };
      const top = (r.candidates ?? [])
        .slice(0, 8)
        .map((c) => `  $${(c.addr & 0xffff).toString(16).padStart(4, "0")}: ${c.before} → ${c.after} (−${c.delta})`)
        .join("\n");
      const hint = r.count
        ? `\n\nNext: freeze the likeliest counter — write a variant whose source puts the original value back (a .tas file with an origin and a .byte line), add it to a .feature file, and run it with runtime_feature_run to confirm it holds across the scenario.`
        : `\n\nNo RAM decreased between the two anchors — check they bracket the life-loss.`;
      return { content: [{ type: "text" as const, text: `${r.count} cheat candidate(s):\n${top}${hint}\n\n${JSON.stringify(r, null, 2)}` }] };
    }),
  );

  // ---- Trace store query (Spec 232) ----
  server.tool(
    "runtime_query_events",
    "Query captured runtime trace events (cpu/mem/irq/drive/vic/cia) for a session or run. Use to find what happened during a run. Not for live registers (use runtime_monitor_registers). Each row's `pc`/`addr` is named per ROW (`pcName`/`addrName`, origin user/build/derived): residency is decided from the trace itself — the writes it recorded and the bytes it executed — so a payload loaded over another mid-trace names its own rows. Inputs: session/run id, filters. Returns: matching events.",
    {
      run_id: z.string(),
      family: z.string(),
      duckdb_path: z.string(),
      cycle_start: z.number().optional(),
      cycle_end: z.number().optional(),
      pc_start: z.number().optional(),
      pc_end: z.number().optional(),
      addr_start: z.number().optional(),
      addr_end: z.number().optional(),
      limit: z.number().default(1000),
    },
    safeHandler("runtime_query_events", async (args) => {
      const q: any = { runId: args.run_id, family: args.family, limit: args.limit };
      if (args.cycle_start !== undefined && args.cycle_end !== undefined) q.cycleRange = [args.cycle_start, args.cycle_end];
      if (args.pc_start !== undefined && args.pc_end !== undefined) q.pcRange = [args.pc_start, args.pc_end];
      if (args.addr_start !== undefined && args.addr_end !== undefined) q.addrRange = [args.addr_start, args.addr_end];
      // Spec 802 — the runtime reads its own store; C64RE has no local reader.
      const rows = await daemonTraceRead<any[]>("query_events", args.duckdb_path, q);
      // Spec 804 — names per row, residency from the trace's own writes and executions.
      const { nameTraceRows } = await import("../symbols/trace-rows.js");
      const { SymbolResolver } = await import("../symbols/resolver.js");
      const { traceStoreFn } = await import("./trace-read.js");
      const shown = rows.slice(0, 200);
      const named = await nameTraceRows(shown, {
        resolver: SymbolResolver.forProject(process.env.C64RE_PROJECT_DIR?.trim() || undefined),
        query: (sql, limit) => traceStoreFn<unknown[][]>("safeQuery", args.duckdb_path, { sql, limit }),
      });
      return { content: [{ type: "text", text: `${rows.length} rows\n${JSON.stringify(named, null, 2)}` }] };
    }),
  );

  // ---- Follow-a-path (Spec 233) ----
  server.tool(
    "runtime_follow_path",
    "Follow the execution path from a PC through a trace (call/branch chain). Use to reconstruct the control flow of a run. Not for static flow (use build_flow_graph_view, advanced). Inputs: run id, start PC. Returns: ordered path.",
    {
      run_id: z.string(),
      duckdb_path: z.string(),
      end_event_cycle: z.number(),
      end_event_family: z.string(),
      end_event_key: z.string().describe("JSON-encoded event key"),
      max_depth: z.number().default(50),
      cycle_window: z.number().default(100_000),
      cross_domain: z.boolean().default(true),
      hypothesis: z.string().optional().describe("REQUIRED (read-before-runtime gate): a concrete $address + what you READ that points there. Following a path CONFIRMS a control-flow hypothesis you formed by reading; it is not how you discover it. Fishing (no address / no rationale) is refused — read first (disasm / inspect_address_range / project_search)."),
    },
    safeHandler("runtime_follow_path", async (args) => {
      const { checkRuntimeDiscipline } = await import("./discipline-gate.js");
      const gate = await checkRuntimeDiscipline(args.hypothesis, { tool: "runtime_follow_path", act: "reconstructing the call/branch chain to an event", projectDir: undefined });
      if (!gate.allowed) return { content: [{ type: "text" as const, text: gate.refusal! }] };
      const q = {
        runId: args.run_id,
        endEventCycle: args.end_event_cycle,
        endEventFamily: args.end_event_family as any,
        endEventKey: JSON.parse(args.end_event_key),
        maxDepth: args.max_depth,
        cycleWindow: args.cycle_window,
        crossDomain: args.cross_domain,
      };
      const chain = await daemonTraceRead<any>("follow_path", args.duckdb_path, q);
      return { content: [{ type: "text", text: JSON.stringify(chain, null, 2) }] };
    }),
  );

  // ---- Swimlane (Spec 234) ----
  server.tool(
    "runtime_swimlane_slice",
    "Return a per-lane (C64 PC / drive PC / IEC / VIA) slice of the trace around a cycle window. Use to compare lanes at a moment of interest. Not for a single-PC search (use trace_store_query). Each C64 step carries a derived `flow` lane (main|irq|nmi); pass `focus` to keep only one (e.g. focus='irq' to see just the interrupt handler). Inputs: run id, cycle window, optional focus. Returns: per-lane events.",
    {
      run_id: z.string(),
      duckdb_path: z.string(),
      cycle_start: z.number(),
      cycle_end: z.number(),
      compact: z.boolean().default(true),
      focus: z.enum(["main", "irq", "nmi"]).optional().describe("keep only rows in this execution-context lane."),
      nmi_vector: z.number().optional().describe("Optional $FFFA target to sharpen NMI-vs-IRQ for an NMI taken from main flow."),
    },
    safeHandler("runtime_swimlane_slice", async (args) => {
      // Spec 802 — the SLICE comes from the runtime (structured); the markdown
      // rendering stays here. Formatting a remote result is not a second reader.
      const { renderMarkdown } = await import("../monitor/swimlane-render.js");
      const slice = await daemonTraceRead<any>(
        "swimlane", args.duckdb_path,
        { run_id: args.run_id, cycle_start: args.cycle_start, cycle_end: args.cycle_end, compact: args.compact, focus: args.focus, nmi_vector: args.nmi_vector },
      );
      const md = renderMarkdown(slice, { maxRows: 200 });
      return { content: [{ type: "text", text: md }] };
    }),
  );

  // ---- Taint (Spec 244) ----
  server.tool(
    "runtime_trace_taint",
    "Follow data-flow taint from a source byte/address through a trace. Use to find where a value came from or went. Not for plain event listing (use runtime_query_events). Inputs: run id, source. Returns: taint chain.",
    {
      run_id: z.string(),
      duckdb_path: z.string(),
      start_cycle: z.number(),
      start_addr: z.number(),
      max_depth: z.number().default(100),
      cycle_window: z.number().default(1_000_000),
      hypothesis: z.string().optional().describe("REQUIRED (read-before-runtime gate): a concrete $address + what you READ that points there. Taint CONFIRMS a data-flow hypothesis you formed by reading; it is not how you discover where a value comes from. Fishing (no address / no rationale) is refused — read first (disasm / inspect_address_range / project_search)."),
    },
    safeHandler("runtime_trace_taint", async (args) => {
      const { checkRuntimeDiscipline } = await import("./discipline-gate.js");
      const gate = await checkRuntimeDiscipline(args.hypothesis, { tool: "runtime_trace_taint", act: "following data-flow taint", projectDir: undefined });
      if (!gate.allowed) return { content: [{ type: "text" as const, text: gate.refusal! }] };
      const q = { runId: args.run_id, startCycle: args.start_cycle, startAddr: args.start_addr, maxDepth: args.max_depth, cycleWindow: args.cycle_window };
      const graph = await daemonTraceRead<any>("taint", args.duckdb_path, q);
      return { content: [{ type: "text", text: JSON.stringify(graph, null, 2) }] };
    }),
  );

  // ---- Loader profile (Spec 245) ----
  server.tool(
    "runtime_profile_loader",
    "Profile a loader run — time/cycles per phase + hotspots. Use to understand loader performance/structure. Not for byte-level events (use runtime_query_events). Inputs: run id. Returns: loader profile.",
    {
      duckdb_path: z.string(),
      scenario_id: z.string(),
      cycle_start: z.number(),
      cycle_end: z.number(),
      hypothesis: z.string().optional().describe("REQUIRED (read-before-runtime gate): a concrete $address + what you READ that points there. A loader profile CONFIRMS a hypothesis about a phase you already located by reading; it is not how you discover the loader's structure. Fishing (no address / no rationale) is refused — read first (disasm / inspect_address_range / project_search)."),
    },
    safeHandler("runtime_profile_loader", async (args) => {
      const { checkRuntimeDiscipline } = await import("./discipline-gate.js");
      const gate = await checkRuntimeDiscipline(args.hypothesis, { tool: "runtime_profile_loader", act: "profiling loader phases/hotspots", projectDir: undefined });
      if (!gate.allowed) return { content: [{ type: "text" as const, text: gate.refusal! }] };
      const profile = await daemonTraceRead<any>(
        "profile_loader", args.duckdb_path,
        { scenario_id: args.scenario_id, cycle_start: args.cycle_start, cycle_end: args.cycle_end },
      );
      return { content: [{ type: "text", text: JSON.stringify(profile, null, 2) }] };
    }),
  );

  // ---- Fingerprint scan (Spec 247) ----
  server.tool(
    "runtime_scan_fingerprints",
    "Match routine bytes against bundled/TREX/local fingerprint libraries. Lookup chain via C64RE_FINGERPRINT_LIBS env.",
    {
      artifact_id: z.string(),
      bytes_hex: z.string().describe("Hex-encoded artifact bytes (no 0x prefix, no spaces)"),
      base_addr: z.number(),
      report_all: z.boolean().default(false),
      min_confidence: z.number().default(0.5),
    },
    safeHandler("runtime_scan_fingerprints", async (args) => {
      const { scanFingerprints } = await import("../analysis/fingerprint.js");
      const cleanHex = args.bytes_hex.replace(/[^0-9a-fA-F]/g, "");
      const bytes = new Uint8Array(cleanHex.length / 2);
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(cleanHex.slice(i * 2, i * 2 + 2), 16);
      }
      const matches = scanFingerprints(args.artifact_id, bytes, args.base_addr, {
        reportAll: args.report_all, threshold: args.min_confidence,
      });
      return { content: [{ type: "text", text: JSON.stringify(matches, null, 2) }] };
    }),
  );

  // ---- Spec 263 — SID audio export ----
  server.tool(
    "runtime_session_export_audio",
    "Render N seconds of a session's SID audio (reSID) to a stereo s16le 44.1kHz WAV, offline: the daemon runs the machine for those N seconds (a run with a stop, breakpoints live) and renders what the SID played — on the shared session and on a sandbox session alike, with no A/V client needed. The machine is left stopped where the N seconds ended. Exports the session's own machine; there is no scenario-export tool. Inputs: session_id, out_path, duration_sec. Returns: WAV path + stats.",
    {
      session_id: z.string(),
      out_path: z.string(),
      duration_sec: z.number(),
    },
    safeHandler("runtime_session_export_audio", async ({ session_id, out_path, duration_sec }) => {
      // The session's own machine (the shared one, or the sandbox the id names).
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const r = await runtimeDaemon.call("audio/export", { session_id, out_path, duration_sec });
      return { content: [{ type: "text", text: JSON.stringify(r, null, 2) }] };
    }),
  );

  // ---- Media browser + mount (Spec 265) ----
  server.tool(
    "runtime_media_list_paths",
    "List configured fs roots for media browser (samples/, $C64RE_PROJECT_DIR, ~/Downloads, user-added).",
    {},
    safeHandler("runtime_media_list_paths", async () => {
      const { listFsRoots } = await import("../media-format/fs-browser.js");
      const roots = listFsRoots();
      return { content: [{ type: "text", text: JSON.stringify(roots, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_media_browse",
    "Browse mountable media (disks/carts) from the project + configured roots. Use to find a disk/cart to mount. Not for mounting it (use runtime_media_mount). Inputs: optional path filter. Returns: media entries.",
    {
      path: z.string().describe("Absolute or relative directory path to browse"),
    },
    safeHandler("runtime_media_browse", async ({ path }) => {
      const { browseDir } = await import("../media-format/fs-browser.js");
      const result = browseDir(path);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_media_mount",
    "Mount a disk/cart image into a session's drive (no drive reset — like inserting media on real hardware; the running drive senses a disk is now present). The drive must hold the image: a .d81 needs a 1581 and a .d71/.g71 a 1571 (a sandbox started with drive_type, or a medium_path at start, gets that board); the daemon refuses a mount into the wrong board and names the one that fits. A 1570 is single-sided and refuses a .d71/.g71 (the error names the 1571 as the way out). Use to insert media before LOAD, or as STEP 2 of a hardware-style side-swap (after runtime_media_unmount + runtime_session_run); then runtime_session_run and runtime_type the RETURN to answer an \"Insert side N\" prompt. Not for removing media (use runtime_media_unmount). Inputs: session_id, path. Returns: mount result.",
    {
      session_id: z.string(),
      slot: z.number().int().default(8).describe("Drive slot: 8 (primary) or 9"),
      path: z.string().describe("Absolute path to the media file"),
    },
    safeHandler("runtime_media_mount", async ({ session_id, slot, path }) => {
      if (slot !== 8 && slot !== 9) throw new Error(`slot must be 8 or 9, got ${slot}`);
      if (slot === 9) throw new Error("drive 9 not supported in v1 (drive8-only)");
      // Spec 744.4c slice 2b — one abstract media op against the shared session.
      const kind = path.toLowerCase().endsWith(".crt") ? "crt" : path.toLowerCase().endsWith(".prg") ? "prg" : "disk";
      const result = await mediaIngress(session_id, { kind, path: resolveCallerMediaPath(path) }).catch((e: unknown) => { throw explainBoardRefusal(e); });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_media_unmount",
    "Take media OUT of the machine. role=drive8 (default): eject the disk — open the drive door. The running 1541 senses the disk was removed (write-protect line), so this is STEP 1 of answering a game's \"Insert side N\" prompt: unmount, then runtime_session_run a bit to let the drive register the removal, then runtime_media_mount the new side and runtime_session_run again, then runtime_type the RETURN. Dirty sectors are written back first; the drive keeps running. role=cartridge: PULL THE CARTRIDGE. Programmed flash/EEPROM is written back to the host .crt first, then the cart comes out, and pulling a cart COLD-RESETS the machine — that is what it does on real hardware, so RAM is gone and the C64 boots to BASIC. To save the flash and keep playing, use runtime_media_persist role=cartridge instead. role=auto: whatever is actually in the machine (cartridge first, else the disk). Use to remove media or to begin a hardware-style side-swap. Not for the first mount (use runtime_media_mount). Inputs: session_id, role. Returns: eject result.",
    {
      session_id: z.string().describe("Session to take the media out of — \"shared\" is the live machine the human is watching"),
      slot: z.number().int().default(8).describe("Drive slot for role=drive8: 8 (primary) or 9. Meaningless for a cartridge, which has no drive number."),
      role: z.enum(["drive8", "cartridge", "auto"]).default("drive8").describe("What to take out: drive8 = the disk (drive keeps running), cartridge = pull the cart (persists flash, then COLD-RESETS the machine), auto = whatever is in there (cartridge first, else the disk)."),
    },
    safeHandler("runtime_media_unmount", async ({ session_id, slot, role }) => {
      // Spec 839 / issue #18 — the slot guard is about a DRIVE. A cartridge has no
      // drive number, so demanding 8-or-9 for one refused the only op that pulls it:
      // the daemon has taken role "cartridge" (and slot 0, and "auto") since the UI
      // needed it, and this tool was the single door that said no.
      if (role === "drive8") {
        if (slot !== 8 && slot !== 9) throw new Error(`slot must be 8 or 9, got ${slot}`);
        if (slot === 9) throw new Error("drive 9 not supported in v1 (drive8-only)");
      }
      // Spec 744.4c slice 2b — eject via the one abstract media op.
      const result = await mediaIngress(session_id, { kind: "eject", role });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    }),
  );

  server.tool(
    "runtime_media_persist",
    "Write mounted media's in-RAM state back to its host backing file WITHOUT ejecting. role=drive8 (default): flushes drive-side GCR writes → the .d64/.g64 on disk, atomically; host mtime changes. role=cartridge: re-packs the programmed cartridge flash/EEPROM → the host .crt (EasyFlash etc.) — the only way to save flash AND keep playing, since unmounting a cartridge pulls it (cold reset). Use to save a game's disk writes (format/copy/save) or EAPI flash writes while keeping the media mounted. Not for ejecting (use runtime_media_unmount, which persists then ejects) or for a session snapshot (use runtime_checkpoint_capture). Read-only / non-dirty media is never overwritten. Inputs: session_id, role. Returns: { written, role, path (the absolute file written), bytes }, or { written: false, role, reason } — e.g. clean, no backing file, read-only.",
    {
      session_id: z.string(),
      slot: z.number().int().default(8),
      role: z.enum(["drive8", "cartridge"]).default("drive8"),
    },
    safeHandler("runtime_media_persist", async ({ session_id, slot, role }) => {
      if (role === "drive8" && slot !== 8 && slot !== 9) throw new Error(`slot must be 8 or 9, got ${slot}`);
      // Spec 744.4c slice 2c — persist the shared session's disk to its host file.
      // Write-through (Spec 742) is preserved: the backing path was set absolute at
      // mount time, so the daemon (localhost) writes the CALLER's .d64/.g64.
      // role=cartridge runs the same cartridge persist as the eject path
      // (BUG-023-cart) — flash → host .crt, cart stays attached.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const result = await runtimeDaemon.mediaPersist(session_id, slot, role);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    }),
  );

  server.tool(
    "runtime_media_swap",
    "Swap the mounted disk for another in ONE atomic step (detach+attach with no drive cycles between). Use for a quick change when nothing is polling the drive (e.g. before a fresh LOAD). NOT for a game that prompts \"Insert side N\" and waits: a real 1541 senses the disk being pulled out and a new one pushed in over many drive cycles, which an atomic swap gives no time for — instead drive it like hardware (runtime_media_unmount → runtime_session_run → runtime_media_mount → runtime_session_run, then runtime_type the RETURN). Read the screen with runtime_render_screen to know when a side-change is being asked for. Inputs: session_id, path. Returns: swap result.",
    {
      session_id: z.string(),
      slot: z.number().int().default(8),
      path: z.string().describe("Absolute path to the new disk image"),
    },
    safeHandler("runtime_media_swap", async ({ session_id, slot, path }) => {
      if (slot !== 8 && slot !== 9) throw new Error(`slot must be 8 or 9, got ${slot}`);
      if (slot === 9) throw new Error("drive 9 not supported in v1 (drive8-only)");
      // Spec 744.4c slice 2b — swap = ingest a new disk (the authority detaches the
      // old + attaches the new). Same single op + shape as mount.
      const result = await mediaIngress(session_id, { kind: "disk", path: resolveCallerMediaPath(path) }).catch((e: unknown) => { throw explainBoardRefusal(e); });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_folder_device",
    "Put a host folder (or an SD2IEC card) on a session's IEC bus as a device of its own, take it off again, or list what is attached. A folder device serves the files of a host folder to LOAD/SAVE/directory like a drive would, without a disk image. profile ultimate (default) and vice differ only in timing; profile sd2iec is an SD2IEC: its own line behaviour, path is a folder (the card; .d64/.d81 inside open with CD:name) or ONE .d64/.d81 image mounted at the root, read-only; open_us/sector_us set how long its card takes to open a file and to read on (sd2iec only). Attaching on the SHARED session changes the human's machine; a sandbox session works on a COPY of a folder, and an image is used read-only in place. A unit that a powered drive answers to is refused: pass power_off_drive to switch that drive off first (only done if it is powered; the answer says what was switched); power_on_drive on detach switches it back on. Events the device saw (e.g. a JiffyDOS probe an SD2IEC answered) show in action=list as folderEvents. There is no JiffyDOS and no fast loader yet. Use to serve a folder of PRGs/files to a program, or to test an SD2IEC-style card. Not for disk images in a drive (use runtime_media_mount). Inputs: session_id (\"shared\" = the human's live machine, sb-… = a sandbox), action attach|detach|list (default list), unit 8-11 (attach/detach), path (attach; absolute or project-relative), profile, read_only, boot (the file LOAD\"*\" loads), open_us, sector_us, power_off_drive (attach), power_on_drive (detach). Returns: JSON — attach: the daemon's answer {unit,path,read_only,boot,profile} + driveSwitched; detach: {unit,detached} + driveSwitched; list: { folders, folderEvents, drives }.",
    {
      session_id: z.string().describe("Session to act on — \"shared\" is the live machine the human is watching, sb-… a sandbox"),
      action: z.enum(["attach", "detach", "list"]).default("list"),
      unit: z.number().int().min(8).max(11).optional().describe("IEC unit 8-11; required for attach and detach"),
      path: z.string().optional().describe("attach: host folder, or with profile sd2iec one .d64/.d81 image. Absolute or project-relative."),
      profile: z.enum(["ultimate", "vice", "sd2iec"]).optional().describe("Default ultimate. sd2iec needs a TRX64 runtime that has the SD2IEC device."),
      read_only: z.boolean().optional().describe("Answer 26 to every write"),
      boot: z.string().optional().describe("The host path (below the folder) that LOAD\"*\" loads"),
      open_us: z.number().int().min(0).optional().describe("sd2iec only: microseconds the card takes to open a file"),
      sector_us: z.number().int().min(0).optional().describe("sd2iec only: microseconds the card takes to read on"),
      power_off_drive: z.boolean().optional().describe("attach: switch off the powered drive that answers at `unit` first (the folder device cannot share a unit with it)"),
      power_on_drive: z.boolean().optional().describe("detach: switch the drive at `unit` back on afterwards"),
    },
    safeHandler("runtime_folder_device", async ({ session_id, action, unit, path, profile, read_only, boot, open_us, sector_us, power_off_drive, power_on_drive }) => {
      // Spec 891 — the daemon's device/folder_* methods; session_id routes to the shared session or the sandbox.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const { REQUIRED_TRX64_VERSION } = await import("../runtime/setup-recipe.js");
      const out = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });
      type Drive = { unit: number; powered: boolean; type?: string; disk?: unknown };
      type State = { drives?: Drive[]; folders?: unknown; folderEvents?: unknown };
      const state = async () => (await runtimeDaemon.call("session/state", { session_id })) as State;
      const driveAt = (st: State, u: number): Drive | undefined => (st.drives ?? []).find((d) => d.unit === u);
      const power = (u: number, on: boolean) => runtimeDaemon.call("session/drive_power", { session_id, unit: u, on });

      if (action === "list") {
        const st = await state();
        const folders = st.folders ?? (await runtimeDaemon.call("device/folders", { session_id }));
        return out({ folders, folderEvents: st.folderEvents ?? [], drives: st.drives ?? [] });
      }
      if (unit === undefined) throw new Error(`runtime_folder_device: action ${action} needs \`unit\` (8-11). Nothing was changed.`);

      if (action === "detach") {
        const detached = (await runtimeDaemon.call("device/folder_detach", { session_id, unit })) as Record<string, unknown>;
        let driveSwitched: unknown = null;
        if (power_on_drive) {
          const d = driveAt(await state(), unit);
          if (!d) driveSwitched = { unit, switched: "none", reason: "no drive position answers at this unit" };
          else if (d.powered) driveSwitched = { unit, switched: "none", reason: "the drive is already on" };
          else { await power(unit, true); driveSwitched = { unit, switched: "on" }; }
        }
        return out({ ...detached, driveSwitched });
      }

      if (!path) throw new Error("runtime_folder_device: action attach needs `path`. Nothing was changed.");
      const params: Record<string, unknown> = { session_id, unit, path: resolveCallerMediaPath(path) };
      for (const [k, v] of Object.entries({ profile, read_only, boot, open_us, sector_us })) if (v !== undefined) params[k] = v;
      // Ask for the folder devices before any drive is switched: a backend without folder
      // devices (the C64 Ultimate refuses device/* by name) refuses here, with nothing changed.
      await runtimeDaemon.call("device/folders", { session_id });
      const poweredHere = driveAt(await state(), unit)?.powered === true;
      let driveSwitched: unknown = null;
      if (power_off_drive && poweredHere) {
        await power(unit, false);
        driveSwitched = { unit, switched: "off" };
      }
      try {
        const attached = (await runtimeDaemon.call("device/folder_attach", params)) as Record<string, unknown>;
        return out({ ...attached, driveSwitched });
      } catch (e) {
        let message = e instanceof Error ? e.message : String(e);
        if (driveSwitched) {
          try { await power(unit, true); message += `\nThe drive at unit ${unit} that was switched off for this attach is switched back on.`; }
          catch (pe) { message += `\nThe drive at unit ${unit} was switched off for this attach and could NOT be switched back on: ${pe instanceof Error ? pe.message : String(pe)}`; }
        }
        if (poweredHere && !power_off_drive) message += `\nA powered drive answers at unit ${unit}: pass power_off_drive: true to switch it off first (action detach with power_on_drive: true gives it back).`;
        if (profile === "sd2iec" && /profile[^\n]*`ultimate` or `vice`/.test(message)) {
          message += `\nThis runtime predates the SD2IEC device: profile sd2iec needs a newer TRX64 release than the pinned ${REQUIRED_TRX64_VERSION}.`;
        }
        throw new Error(message);
      }
    }),
  );

  server.tool(
    "runtime_swap_disk_and_continue",
    "Answer a game's \"Insert side N. (RETURN)\" prompt in ONE call, the hardware way: eject the old disk → run so the 1541 senses the removal → insert the new disk → run so it senses the insertion → press RETURN → run on so the prompt advances. Use this for a multi-disk title that WAITS for a side-swap. Not for a title that isn't waiting (use runtime_media_swap for the atomic path, which gives the drive no cycles to sense the change). Read the screen first (runtime_render_screen) to know which side is asked for. Inputs: session_id, path (new image), optional confirm_input (default RETURN), confirm_hold_cycles (default 400000), settle_cycles, post_cycles, unit (8-11, default 8). Returns: { ok, mounted, screenBefore, screenAfter, promptLine:{row,before,after}|null, promptCleared (the lowest non-blank row before the swap reads differently after), advanced (the 40x25 text screen changed), stopped:{step,reason,pc}|null (a breakpoint, observer or JAM stopped a step), c64Cycles, detail:{ eject, insert, ejectCycle, insertCycle, confirmCycle, settleCycles:{afterEject,afterInsert}, postCycles, confirmInput, confirmHoldCycles, diskPersisted? } }. Screens are the text-matrix decode: a bitmap screen reads as noise, so judge a bitmap title by rendering it.",
    {
      session_id: z.string(),
      path: z.string().describe("Absolute path to the new disk image (the side to insert)"),
      confirm_input: z.string().optional().describe("Key(s) to answer the prompt; default RETURN (\\r). Empty = no key."),
      settle_cycles: z.number().int().optional().describe("Cycles to run after eject AND after insert so the drive senses the change (default 1.5M)"),
      post_cycles: z.number().int().optional().describe("Cycles to run after the confirm key (default 4M)"),
      confirm_hold_cycles: z.number().int().optional().describe("Cycles each confirm key is held, and released before the next (default 400000 — games that poll the keyboard every few frames, e.g. Ultima VI every 8 IRQ ticks, miss a short press)"),
      unit: z.number().int().min(8).max(11).optional().describe("Drive unit to swap (default 8)"),
    },
    safeHandler("runtime_swap_disk_and_continue", async ({ session_id, path, confirm_input, settle_cycles, post_cycles, confirm_hold_cycles, unit }) => {
      const abs = resolveCallerMediaPath(path);
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const result = await runtimeDaemon.swapDiskAndContinue(session_id, abs, { confirm_input, settle_cycles, post_cycles, confirm_hold_cycles, unit });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }),
  );

  // ---- Spec 264 — Input (keyboard + joystick) tools ----

  server.tool(
    "runtime_input_load_vicerc",
    "ADVANCED. Use to parse a legacy `vicerc` emulator config and read its joystick keyset bindings (KeySet2*, JoyDevice2), to bootstrap a c64re config from pre-existing settings. Not for the c64re config file (use runtime_input_load_config) or saving (use runtime_input_save_config).",
    { vicerc_path: z.string().optional() },
    safeHandler("runtime_input_load_vicerc", async ({ vicerc_path }) => {
      const { loadVicerc } = await import("../input/vicerc-loader.js");
      const cfg = loadVicerc(vicerc_path);
      return { content: [{ type: "text", text: JSON.stringify(cfg, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_input_load_config",
    "Read the resolved host-key → C64-action map for a project: which key on the HUMAN's keyboard drives which joystick direction or C64 key, merged from three levels (built-in default → the human's global ~/.config/c64re/input.json → <project>/runtime/input.json) with the SOURCE of each binding reported, so \"why is fire on M here\" is answerable without opening two files. Use it before driving input, or to explain a mapping. Note the runtime itself has no keyset — it takes actions (session/key_down, session/joystick_set), and the mapping belongs to each client; this is C64RE's. Not for changing one (use runtime_input_save_config). Inputs: optional project_dir. Returns: { bindings: [{action, code, source}], conflicts, swallowedByJoystick, paths }.",
    {
      project_dir: z.string().optional().describe("Project whose overrides to apply. Omitted: C64RE_PROJECT_DIR, i.e. the project this server was started for; with no project at all, the map has no project level and paths.project is null."),
      vicerc_path: z.string().optional().describe("ADVANCED. Seed the global level from a legacy VICE `vicerc` keyset when no global file exists yet."),
    },
    safeHandler("runtime_input_load_config", async ({ project_dir, vicerc_path }) => {
      const { resolveKeyset, conflicts, swallowedByJoystick, globalKeysetPath, projectKeysetPath } =
        await import("../input/keyset.js");
      // A named project is honoured or refused. With none named and none found, the map is read
      // without a project level: the cwd is not a project.
      let projectDir: string | undefined;
      try { projectDir = context.projectDir({ projectDir: project_dir }); }
      catch (e) { if (project_dir) throw e; }
      const bindings = resolveKeyset({ projectDir });
      const { loadInputConfig } = await import("../input/input-config.js");
      // The gamepad + keyboard-mode halves are still the Spec 264 config's, and stay
      // global on purpose: they are properties of the human's hardware, not the game.
      const legacy = loadInputConfig({ vicercPath: vicerc_path });
      return { content: [{ type: "text", text: JSON.stringify({
        bindings,
        conflicts: conflicts(bindings),
        swallowedByJoystick: swallowedByJoystick(bindings),
        paths: { global: globalKeysetPath(), project: projectDir ? projectKeysetPath(projectDir) : null },
        keyboardMode: legacy.keyboardMode,
        gamepad: legacy.gamepad,
      }, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_input_save_config",
    "Bind ONE C64 action to ONE host key, or clear that binding so it falls back a level. Writes only the override — a level never stores a copy of the whole map, because a copy drifts the moment the level below changes. scope=project (default) writes <project>/runtime/input.json, the game's own mapping; scope=global writes ~/.config/c64re/input.json, the human's preference across projects. Use it to move a joystick direction off a letter the game needs to type (the Ultima VI case: keyboard AND stick at once). Not for reading the map (use runtime_input_load_config). Never touches vicerc. Inputs: action, code (omit to clear), scope, project_dir. Returns: the level's bindings after the write.",
    {
      action: z.object({
        kind: z.enum(["joystick", "key"]).describe("joystick = a direction or fire on a port; key = a C64 matrix key"),
        port: z.union([z.literal(1), z.literal(2)]).optional().describe("joystick only: control port 1 or 2"),
        bit: z.enum(["up", "down", "left", "right", "fire"]).optional().describe("joystick only: which direction, or fire"),
        matrix: z.string().optional().describe("key only: the C64 matrix name — \"A\", \"F1\", \"RUN_STOP\", the same vocabulary session/key_down takes"),
      }).describe("What the C64 should do — the binding is action ← key, so you start from what the GAME needs"),
      code: z.string().optional().describe("The host key, as a browser KeyboardEvent.code: \"KeyW\", \"Space\", \"Numpad8\", \"ArrowUp\". OMIT to clear this level's override so the action falls back to the level below."),
      scope: z.enum(["global", "project"]).default("project").describe("Where the binding lands: project = this game's mapping (default), global = the human's own across all projects"),
      project_dir: z.string().optional().describe("Project to write to when scope=project. Omitted: C64RE_PROJECT_DIR. With no project, scope=project is refused and nothing is written."),
    },
    safeHandler("runtime_input_save_config", async ({ action, code, scope, project_dir }) => {
      const { setBinding, clearBinding, globalKeysetPath, projectKeysetPath, actionLabel } =
        await import("../input/keyset.js");
      const a = action.kind === "joystick"
        ? { kind: "joystick" as const, port: (action.port ?? 2) as 1 | 2, bit: action.bit ?? "up" }
        : { kind: "key" as const, matrix: action.matrix ?? "" };
      if (a.kind === "joystick" && !action.bit) throw new Error("action.bit required for a joystick binding (up|down|left|right|fire)");
      if (a.kind === "key" && !a.matrix) throw new Error("action.matrix required for a key binding (e.g. \"RUN_STOP\")");
      // scope=project writes into a project, so it needs one: named, from C64RE_PROJECT_DIR, or
      // the project the cwd lies in. None of those → refused; the cwd is never made one.
      const path = scope === "global" ? globalKeysetPath() : projectKeysetPath(context.projectDir({ projectDir: project_dir }, true));
      const bindings = code ? setBinding(path, a, code) : clearBinding(path, a);
      const verb = code ? `${actionLabel(a)} <- ${code}` : `cleared ${actionLabel(a)}`;
      return { content: [{ type: "text", text: `${verb}\n${path}\n${JSON.stringify(bindings, null, 2)}` }] };
    }),
  );

  // ---- Spec 268 — Scenario registry ----

  server.tool(
    "runtime_scenario_list",
    "List scenarios from samples/scenarios/ and $C64RE_PROJECT_DIR/scenarios/. Returns summaries sorted by date.",
    { session_id: z.string().optional().describe("A sandbox session (sb-…) whose own daemon holds this registry; omitted: the shared runtime's"), },
    safeHandler("runtime_scenario_list", async ({ session_id }) => {
      // Spec 806 step 2 — the scenario registry lives in the runtime: it owns the
      // project `scenarios/` dir and merges its in-memory copies over the disk scan.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const scenarios = await runtimeDaemon.call("runtime/scenario_list", sid(session_id));
      return { content: [{ type: "text", text: JSON.stringify(scenarios, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_scenario_save",
    "Save a scenario JSON to project dir (or samples if no project dir). Returns file path.",
    {
      session_id: z.string().optional().describe("A sandbox session (sb-…) whose own daemon holds this registry; omitted: the shared runtime's"),
      id: z.string(),
      diskPath: z.string(),
      mode: z.enum(["true-drive"]),  // Spec 723.3: fast-trap / real-kernal removed
      cycleBudget: z.number(),
      inputs: z.array(z.object({
        atCycle: z.number(),
        kind: z.enum(["keyboard", "joystick1", "joystick2"]),
        payload: z.unknown(),
      })).default([]),
      startSnapshot: z.string().optional().describe("VSF file path or omit for empty (scenario is a plan only)."),
    },
    safeHandler("runtime_scenario_save", async ({ session_id, id, diskPath, mode, cycleBudget, inputs, startSnapshot }) => {
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const scenario: any = { id, diskPath, mode, cycleBudget, inputs, startSnapshot: startSnapshot ?? "" };
      const r = await runtimeDaemon.call<{ id: string; filePath?: string }>("runtime/scenario_save", { scenario, ...sid(session_id) });
      // The runtime writes into ITS project's `scenarios/` dir (the MCP starts it
      // with --project, so that is the caller's). A runtime started without one
      // keeps the scenario in memory and returns no path — say so rather than
      // printing "saved to undefined".
      return { content: [{ type: "text", text: r.filePath ? `saved to ${r.filePath}` : `saved ${r.id} (in memory — the runtime has no project scenarios dir)` }] };
    }),
  );

  server.tool(
    "runtime_scenario_load",
    "Load a single scenario by id. Checks project dir first, then samples.",
    { session_id: z.string().optional().describe("A sandbox session (sb-…) whose own daemon holds this registry; omitted: the shared runtime's"), id: z.string() },
    safeHandler("runtime_scenario_load", async ({ session_id, id }) => {
      // The runtime raises `scenario '<id>' not found` itself — same message.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const s = await runtimeDaemon.call("runtime/scenario_load", { id, ...sid(session_id) });
      return { content: [{ type: "text", text: JSON.stringify(s, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_scenario_delete",
    "Delete a scenario JSON by id. Returns true if found and removed.",
    { session_id: z.string().optional().describe("A sandbox session (sb-…) whose own daemon holds this registry; omitted: the shared runtime's"), id: z.string() },
    safeHandler("runtime_scenario_delete", async ({ session_id, id }) => {
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const { deleted } = await runtimeDaemon.call<{ deleted: boolean }>("runtime/scenario_delete", { id, ...sid(session_id) });
      return { content: [{ type: "text", text: deleted ? `deleted ${id}` : `${id} not found` }] };
    }),
  );

  server.tool(
    "runtime_snapshot_tree",
    "Use to see the full branch tree of a rewind session — which checkpoints branch where. Not for capturing a checkpoint (use runtime_checkpoint_capture) or seeking/restoring one (use runtime_rewind). Requires a session with an active RewindManager.",
    { session_id: z.string() },
    safeHandler("runtime_snapshot_tree", async ({ session_id }) => {
      // Spec 744.4c slice 2c — runtime/snapshot_tree sets scenarioId+diskPath+mode
      // for beginRewindSession (the facade verb does NOT, and throws). Same shared
      // session as the UI.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const tree = await runtimeDaemon.snapshotTree(session_id);
      return { content: [{ type: "text", text: JSON.stringify(tree, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_promote_branch",
    "Use to keep a transient rewind branch as a persistent, replayable Scenario record. Not for a durable machine-state file (the runtime's .c64re dump) or capturing a checkpoint (use runtime_checkpoint_capture).",
    { session_id: z.string(), branch_id: z.string() },
    safeHandler("runtime_promote_branch", async ({ session_id, branch_id }) => {
      // Spec 744.4c slice 2c — runtime/promote_branch on the shared session.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const r = await runtimeDaemon.promoteBranch(session_id, branch_id);
      return { content: [{ type: "text", text: JSON.stringify(r, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_run_scenario",
    "Replay a saved scenario by id, returns ReplayResult hashes.",
    { session_id: z.string().optional().describe("A sandbox session (sb-…) whose own daemon holds this registry; omitted: the shared runtime's"), id: z.string() },
    safeHandler("runtime_run_scenario", async ({ session_id, id }) => {
      // Spec 806 step 2 — deterministic replay in the runtime: it looks the id up in
      // its own registry and returns the ReplayResult. The load + startSnapshot
      // decoding that used to happen here is the runtime's, on the far side of the id.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const result = await runtimeDaemon.call("runtime/scenario_run", { id, ...sid(session_id) });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }),
  );

  // ---- Spec 271 — Parallel batch scenario runner ----

  server.tool(
    "runtime_run_scenarios_parallel",
    "Replay several scenarios as one batch. Returns batchId + progress for polling.",
    {
      session_id: z.string().optional().describe("A sandbox session (sb-…) whose own daemon holds this registry; omitted: the shared runtime's"),
      scenario_ids: z.array(z.string()).min(1),
      worker_count: z.number().int().min(1).optional(),
    },
    safeHandler("runtime_run_scenarios_parallel", async ({ session_id, scenario_ids, worker_count }) => {
      // Spec 806 step 2 — the batch runner is the runtime's (`batch/start`), which
      // owns the scenario registry the ids resolve against and pushes the same
      // batch/progress notifications. Poll it with runtime_batch_status.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const entry = await runtimeDaemon.call("batch/start", {
        scenarioIds: scenario_ids,
        workerCount: worker_count,
        ...sid(session_id),
      });
      return { content: [{ type: "text", text: JSON.stringify(entry, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_batch_status",
    "Poll progress of a parallel batch. Returns completed / total and status.",
    { session_id: z.string().optional().describe("A sandbox session (sb-…) whose own daemon holds this registry; omitted: the shared runtime's"), batch_id: z.string() },
    safeHandler("runtime_batch_status", async ({ session_id, batch_id }) => {
      // The runtime raises `batch '<id>' not found` itself — same message.
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const entry = await runtimeDaemon.call("batch/status", { batchId: batch_id, ...sid(session_id) });
      return { content: [{ type: "text", text: JSON.stringify(entry, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_batch_results",
    "Collect ReplayResult per scenario once batch is done. Errors per-scenario included.",
    { session_id: z.string().optional().describe("A sandbox session (sb-…) whose own daemon holds this registry; omitted: the shared runtime's"), batch_id: z.string() },
    safeHandler("runtime_batch_results", async ({ session_id, batch_id }) => {
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const r = await runtimeDaemon.call<{ batch: { status?: string; completed?: number; total?: number } }>(
        "batch/results", { batchId: batch_id, ...sid(session_id) },
      );
      if (r.batch?.status === "running") throw new Error(`batch '${batch_id}' still running (${r.batch.completed}/${r.batch.total})`);
      return { content: [{ type: "text", text: JSON.stringify(r, null, 2) }] };
    }),
  );

  // ---- Spec 269 — export: RETIRED (Spec 806 step 3) ----
  //
  // `runtime_export_{screenshot,video,audio}` replayed a saved SCENARIO from its
  // start to a cycle in an in-process TS machine and wrote a PNG / MP4 / WAV.
  // There is no `export/*` method group on the daemon: `session/screenshot` +
  // `runtime/render_screen` give the LIVE frame (no scenario, no cycle, no scale)
  // and `audio/export` renders the LIVE session's SID (that is
  // `runtime_session_export_audio`, which stays). Composing scenario_run +
  // render_screen would be a new feature wearing an old tool's name, so the three
  // retire with the emulator. All three were ADVANCED-only. (Spec 806 §7.2)

  // ---- Spec 710 — frozen-VIC inspect (checkpoint-bound, no execution advance) ----
  server.tool(
    "runtime_vic_inspect_at",
    "Resolve a frozen display pixel to its exact VIC/RAM provenance (screen/color/charset/bitmap/sprite refs) on a retained checkpoint, without advancing execution. Use to explain what produces a given pixel. Not for live rendering (use runtime_render_screen). Inputs: checkpoint, x in 0..319, y in 0..199. Returns: provenance refs.",
    {
      session_id: z.string(),
      x: z.number(),
      y: z.number(),
      checkpoint_id: z.string().optional(),
    },
    safeHandler("runtime_vic_inspect_at", async ({ session_id, x, y, checkpoint_id }) => {
      // Spec 744.4c slice 2c — resolve a frozen pixel on the SHARED session's
      // checkpoint ring (the same frames the human inspects).
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const r = await runtimeDaemon.vicInspectAt(session_id, x, y, checkpoint_id);
      return { content: [{ type: "text", text: JSON.stringify(r, null, 2) }] };
    }),
  );

  // ── Spec 839 — the rest of the Visual-Origin Join (Spec 721) ────────────────
  //
  // `runtime_vic_inspect_at` resolves ONE pixel. The human's UI has had the other
  // two halves since Spec 710/721 — a region, and the join from a visible thing to
  // where it CAME FROM — and the LLM had neither, so "what draws this?" was a
  // question only a human could ask of a running machine.
  //
  // Both stay MCP tools rather than monitor verbs: they answer with a node list and
  // an asset match, and rendering that as monitor text would flatten exactly the
  // structure a caller needs.
  //
  // `vic/inspect/promote` and `/evidence` are deliberately NOT exposed. Promote
  // stores evidence in the DAEMON's session, which dies with it; C64RE's half of the
  // Leitregel is meaning and memory, and that door is `save_finding` into the graph.
  // Two evidence stores in front of one LLM is how findings get lost.

  /** Region and origin both need a retained checkpoint, and `at_capture` is the one
   *  place that captures + pins one. A caller without an id gets it from there, so
   *  the capture policy stays in the daemon and does not fork. */
  const checkpointFor = async (session_id: string, x: number, y: number, given?: string): Promise<string> => {
    if (given) return given;
    const { runtimeDaemon } = await import("../runtime/backend.js");
    const r = await runtimeDaemon.vicInspectAt<{ checkpointId?: string }>(session_id, x, y);
    if (!r?.checkpointId) throw new Error("could not capture a checkpoint to inspect (is the session running?)");
    return r.checkpointId;
  };

  server.tool(
    "runtime_vic_inspect_region",
    "Resolve a RECTANGLE of the frozen display to the distinct sources drawing it — the screen/colour/charset/bitmap/sprite refs behind every pixel in the box, deduplicated to a node list. Use it to ask what an on-screen OBJECT is made of (a sprite, a status panel, a tile) instead of probing pixel by pixel. Not for one pixel (use runtime_vic_inspect_at) and not for where the bytes came FROM (use runtime_vic_origin). Coordinates are VISIBLE-frame pixels with the border included — the machine's canvas, 0..384 x 0..272 on PAL and 0..384 x 0..247 on NTSC (runtime_session_status says which) — NOT the 0..319 x 0..199 display frame runtime_vic_inspect_at uses. Inputs: session_id, x, y, width, height, optional checkpoint_id. Returns: { nodes }.",
    {
      session_id: z.string().describe("Session to inspect — \"shared\" is the live machine the human is watching"),
      x: z.number().describe("Left edge, VISIBLE-frame pixels (0..384, border included)"),
      y: z.number().describe("Top edge, VISIBLE-frame pixels (0..272 PAL, 0..247 NTSC, border included)"),
      width: z.number().describe("Box width in visible-frame pixels"),
      height: z.number().describe("Box height in visible-frame pixels"),
      checkpoint_id: z.string().optional().describe("Inspect this retained checkpoint. Omitted: capture and pin a fresh one from the live machine (which pauses it), the same way runtime_vic_inspect_at does."),
    },
    safeHandler("runtime_vic_inspect_region", async ({ session_id, x, y, width, height, checkpoint_id }) => {
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const cp = await checkpointFor(session_id, x, y, checkpoint_id);
      const r = await runtimeDaemon.vicInspectRegion(session_id, cp, { x, y, width, height });
      return { content: [{ type: "text", text: JSON.stringify({ checkpointId: cp, ...(r as object) }, null, 2) }] };
    }),
  );

  server.tool(
    "runtime_vic_origin",
    "The Visual-Origin Join: take a pixel of the frozen picture and answer where the bytes behind it CAME FROM — the VIC/RAM node, then an exact byte-hash match against the mounted medium (sprite / charset / bitmap blocks), plus what the project already knows about that asset. Use it to tie something visible on screen back to a file, a sector and a disassembly. Not for what a pixel IS right now (use runtime_vic_inspect_at) and not for a whole object's composition (use runtime_vic_inspect_region). With nothing mounted the match set is empty and the answer says runtime_generated — that is an honest answer, not a failure. Coordinates are VISIBLE-frame pixels with the border included — 0..384 x 0..272 on PAL, 0..384 x 0..247 on NTSC — NOT the display frame runtime_vic_inspect_at uses. Inputs: session_id, x, y, optional checkpoint_id. Returns: { node, classification, result, knowledge, medium }.",
    {
      session_id: z.string().describe("Session to inspect — \"shared\" is the live machine the human is watching"),
      x: z.number().describe("Pixel x, VISIBLE-frame (0..384, border included)"),
      y: z.number().describe("Pixel y, VISIBLE-frame (0..272 PAL, 0..247 NTSC, border included)"),
      checkpoint_id: z.string().optional().describe("Inspect this retained checkpoint. Omitted: capture and pin a fresh one from the live machine (which pauses it)."),
    },
    safeHandler("runtime_vic_origin", async ({ session_id, x, y, checkpoint_id }) => {
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const cp = await checkpointFor(session_id, x, y, checkpoint_id);
      const r = await runtimeDaemon.vicOrigin(session_id, cp, x, y);
      return { content: [{ type: "text", text: JSON.stringify({ checkpointId: cp, ...(r as object) }, null, 2) }] };
    }),
  );

  // ── Spec 860 — the frozen frame as a view ─────────────────────────────────────
  //
  // The human's VIC view: the objects on the screen with their bytes, every store that
  // reached the VIC and where it landed, and the techniques the frame shows — each a rule
  // over what the chip did (split, FLI, FLD, linecrunch, DMA delay, open borders,
  // multiplexer, sprite crunch/stretch, mid-line changes). The lines × cycles cell grid (312×63 PAL, 263×65 NTSC) is left out
  // unless asked for; the per-line summary carries the same counts.
  server.tool(
    "runtime_vic_frame_map",
    "Map the frozen frame the way the VIC drew it: the objects on the screen (text blocks, multicolour-char logos, bitmap areas, each sprite appearance) with the memory they come from (screen, charset or bitmap, colour, sprite block, bank), every store that reached a VIC register with the line, cycle and pixel where it landed, and the raster techniques the frame uses — split, FLI, FLD, linecrunch, DMA delay, open borders, sprite multiplexer, sprite crunch or stretch, mid-line changes — each named from what the chip actually did, with its lines and evidence. Use it to find what is on the screen and where its bytes are, or to see how a raster effect is built. Not for one line cycle by cycle (use runtime_vic_line_trace) and not for a single pixel (use runtime_vic_inspect_at). The live machine is not moved. Inputs: session_id, optional checkpoint_id (captured if omitted), include_cells. Returns: { frame, objects, writes, techniques, lines[, cells] }.",
    {
      session_id: z.string().describe("Session — \"shared\" is the live machine the human is watching"),
      checkpoint_id: z.string().optional().describe("The frozen checkpoint to map — the one the VIC view opened. Omitted: one is captured from the current picture"),
      include_cells: z.boolean().optional().describe("Also return the cell grid — one bit field per raster line and cycle, indexed by raster line (312×63 on PAL, 263×65 on NTSC). Large; off by default"),
    },
    safeHandler("runtime_vic_frame_map", async ({ session_id, checkpoint_id, include_cells }) => {
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const cp = await checkpointFor(session_id, 0, 0, checkpoint_id);
      const r = await runtimeDaemon.vicFrameMap(session_id, cp, include_cells ?? false);
      return { content: [{ type: "text" as const, text: JSON.stringify(r) }] };
    }),
  );

  // ── Spec 859 — the raster line as the VIC saw it ──────────────────────────────
  //
  // The human's Inspect overlay shows the line under the clicked pixel cycle by cycle;
  // this is the same record for the LLM. Measured, never modelled: the daemon replays
  // the frame on screen in a clone with the chip's own recorder armed, and says whether
  // the replay reproduced the picture (`verified`).
  server.tool(
    "runtime_vic_line_trace",
    "Show one or more raster lines of the frozen frame cycle by cycle, as the emulated VIC-II and CPU actually did them: per cycle the VIC's Phi1 access (g/c/p/s/refresh/idle, address, byte), its Phi2 access (c-access on a bad line, sprite s-access), BA and AEC, whether the CPU read, wrote or stalled, the instruction running, and the VIC counters (VC, RC, VMLI, sprite DMA, border flip-flops). Use it to check raster timing: where a $D011/$D016/$D018 write lands, whether a split or an FLI/FLD/border trick hits its cycle, how many cycles a bad line or sprite DMA stole. Not a model or a planner — only what the machine did; not for the picture itself (use runtime_render_screen). The live machine is not moved. Inputs: session_id, line (0..311 on PAL, 0..262 on NTSC), optional to (up to 32 lines), checkpoint_id (what the Inspect overlay froze; one is captured if omitted). Returns: { frame: {which, verified, startClk, model, cyclesPerLine, linesPerFrame, fbOrigin, displayWindow}, lines: [{line, badLine, cycles[cyclesPerLine — 63 PAL, 65 NTSC], instructions}] }.",
    {
      session_id: z.string().describe("Session — \"shared\" is the live machine the human is watching"),
      line: z.number().int().min(0).max(311).describe("First raster line — 0..311 on PAL, 0..262 on NTSC (linesPerFrame in the frame header). The 25 text rows are lines 51..250 on both"),
      to: z.number().int().min(0).max(311).optional().describe("Last raster line, inclusive — at most 32 lines per call"),
      checkpoint_id: z.string().optional().describe("The frozen checkpoint to answer for — the one the Inspect overlay opened. Omitted: one is captured from the current picture"),
    },
    safeHandler("runtime_vic_line_trace", async ({ session_id, line, to, checkpoint_id }) => {
      const { runtimeDaemon } = await import("../runtime/backend.js");
      const cp = await checkpointFor(session_id, 0, 0, checkpoint_id);
      const r = await runtimeDaemon.vicLineTrace(session_id, cp, line, to ?? line);
      return { content: [{ type: "text" as const, text: JSON.stringify(r) }] };
    }),
  );
}
