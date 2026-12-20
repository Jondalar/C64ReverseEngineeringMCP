// Spec 923 — `runtime_backend`: see and choose which runtime the runtime_* tools reach.
//
// The emulator is the default and stays so. A C64 Ultimate is named by its address, never scanned
// for, and becomes active only by `select` (or `C64RE_RUNTIME_BACKEND`): the process that selects it
// HOLDS it. Nothing here ever switches back or across by itself — a selected board nobody holds is an
// error that names the select that takes it.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerToolContext } from "./types.js";
import { safeHandler } from "./safe-handler.js";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

export function registerRuntimeBackendTool(server: McpServer, context: ServerToolContext): void {
  server.tool(
    "runtime_backend",
    "See and choose WHICH RUNTIME the runtime_* tools drive: the emulator (the default) or a C64 Ultimate running the runtime core (trx64u). A board is named by its address — nothing is scanned for: `list` probes the hosts you give, `probe` one host (connect, ping, close: a board that is held says who holds it), `select backend=c64u host=… token=…` makes the board the runtime (the token is optional: C64RE asks the device for it the first time and keeps it per board in its state directory, readable only by the user; pass token= only when the device already gave it out elsewhere — it is in ui.token in the core's folder on the device), `select backend=emulator` releases it. The process that selects a board HOLDS it — the device serves one connection — and every other C64RE process on the machine (another assistant session, the workbench) answers \"held by <client> since <time>\" without connecting; if the holder has ended the board is \"selected, not held\" and only a select takes it. Nothing falls back to the emulator and nothing switches by itself. On a C64 Ultimate the machine is one real machine: a method the device does not serve is refused by name with the way out, and sandboxes, reels and scenario runs always stay on the emulator. Not for starting a machine of your own (use runtime_sandbox_run) and not for a snapshot of the machine you are driving (use runtime_session_status, which names the backend). Inputs: action, backend (emulator|c64u), host, rpc_port, token, stream_host, hosts, paused. Returns: the boards with outcome + reason, or the selected backend's identity and what the select did.",
    {
      action: z.enum(["list", "probe", "select"]).describe("list: probe the named hosts. probe: one host. select: make a backend active (and hold the board)."),
      backend: z.enum(["emulator", "c64u"]).optional().describe("select only: emulator = the default runtime (releases the board), c64u = the board named by `host`."),
      host: z.string().optional().describe("The board's address (probe, select)."),
      rpc_port: z.number().int().min(1).max(65535).optional().describe("The board's runtime port, default 4312."),
      token: z.string().optional().describe("The device's token — optional. Without it C64RE uses the one it kept for this host, else asks the device for it (the device hands it out only once). A token the device accepts is kept per board in the state directory (readable only by the user), never in a project."),
      stream_host: z.string().optional().describe("select: the address the board is told to send its picture and sound to (UDP, to this process). Default: this host's address on the connection to the board; set it when the board reaches this machine under another address (an emulated board on user-mode networking reaches the host as 10.0.2.2)."),
      hosts: z.array(z.string()).optional().describe("list: the boards to probe, `host` or `host:port`."),
      paused: z.boolean().optional().describe("select: leave the machine paused (the monitor starts it paused; select continues it unless this is true)."),
    },
    safeHandler("runtime_backend", async (a) => {
      const be = await import("../runtime/backend.js");
      const rowLine = (r: Awaited<ReturnType<typeof be.probeHost>>) =>
        `  ${r.host}${r.rpcPort !== 4312 ? `:${r.rpcPort}` : ""}  ${r.product ?? ""}${r.core ? ` [core ${r.core}]` : ""}\n` +
        `    ${r.outcome.toUpperCase()}${r.selectable ? " (selectable)" : ""}${r.heldHere ? " (held by this process; answered on its held connection)" : ""}: ${r.reason}`;
      const parseHost = (h: string): { host: string; rpcPort?: number } => {
        const m = /^([^:]+)(?::(\d+))?$/.exec(h.trim());
        return m ? { host: m[1], rpcPort: m[2] ? Number(m[2]) : undefined } : { host: h.trim() };
      };

      if (a.action === "list") {
        const rows = await be.listDevices({ hosts: (a.hosts ?? []).map(parseHost).map((h) => ({ ...h, token: a.token })) });
        const id = await be.activeIdentity();
        const sel = be.currentSelection();
        const holderLine = sel.kind !== "c64u" ? undefined
          : sel.holder === "this" ? `Selection: C64 Ultimate ${sel.host}${sel.rpcPort !== 4312 ? `:${sel.rpcPort}` : ""} — held by this process`
          : sel.holder === "other" && sel.heldBy ? `Selection: ${be.heldText(sel.heldBy)}`
          : `Selection: C64 Ultimate ${sel.host}${sel.rpcPort !== 4312 ? `:${sel.rpcPort}` : ""} — selected, not held (only a select takes it)`;
        return text([
          `Runtimes (active: ${id.label}):`,
          ...(holderLine ? [`  ${holderLine}`] : []),
          `  Emulator — ${id.kind === "emulator" ? "ACTIVE" : "available; runtime_backend action=select backend=emulator"}  (the default; sandboxes, reels and scenario runs always use it)`,
          ...(rows.length ? rows.map(rowLine) : ["  (no C64 Ultimate named: pass hosts to probe boards by address)"]),
        ].join("\n"));
      }

      if (a.action === "probe") {
        if (!a.host) return text("runtime_backend probe: needs host.");
        const h = parseHost(a.host);
        const row = await be.probeHost({ host: h.host, rpcPort: a.rpc_port ?? h.rpcPort, token: a.token });
        return text(`Probe:\n${rowLine(row)}`);
      }

      // select
      // The project the emulator-pass gate looks in: this call's, when one resolves.
      let projectDir: string | undefined;
      try { projectDir = context.projectDir({}, true); } catch { projectDir = undefined; }
      if (!a.backend) return text("runtime_backend select: needs backend (emulator | c64u).");
      if (a.backend === "emulator") {
        const r = await be.selectBackend({ kind: "emulator" });
        return text([`Selected: ${r.identity.label}`, ...r.notes].join("\n"));
      }
      if (!a.host) return text("runtime_backend select backend=c64u: needs host.");
      const h = parseHost(a.host);
      const r = await be.selectBackend(
        { kind: "c64u", host: h.host, rpcPort: a.rpc_port ?? h.rpcPort },
        { token: a.token, paused: a.paused, projectDir, streamHost: a.stream_host },
      );
      const d = r.identity.device;
      return text([
        `Selected: ${r.identity.label}${d?.product ? ` (${d.product})` : ""} — held by this process${d?.client ? ` as ${d.client}` : ""}`,
        d ? `  core ${d.core ?? "?"} ${d.coreVersion ?? ""}, firmware ${d.firmwareVersion ?? "?"}${d.gitCommit ? ` (${d.gitCommit})` : ""}, ${d.runtimeVersion ?? "?"}, runtime port ${d.rpcPort}` : "",
        ...r.notes.map((n) => `  ${n}`),
        `The runtime_* tools now drive the board. Other C64RE processes see "held by" and connect to nothing. A method the device does not serve is refused by name; sandboxes, reels and scenario runs stay on the emulator. runtime_backend action=select backend=emulator releases the board — it never happens by itself.`,
      ].filter(Boolean).join("\n"));
    }),
  );
}
