// Spec 923 / 889 §2 — which runtime the tools reach.
//
// Tools import `runtimeDaemon` from HERE. It is a thin facade over the ACTIVE backend:
//   - the emulator (the TRX64 daemon client) — the default, always;
//   - a C64 Ultimate (trx64u) — only by an explicit choice: `C64RE_RUNTIME_BACKEND=c64u:<host>` or
//     `runtime_backend action=select`. The process that ran the select HOLDS the board: the
//     `C64UBackend` runs inside it, with the device's one connection, and `c64u-holder.json` says who it
//     is. Every other C64RE process on the machine reads that file and answers "held by …" without
//     connecting; a holder that has ended leaves the board "selected, not held" until a select takes it.
// There is no automatic switch in either direction and nothing takes the board implicitly. A selected
// C64U nobody holds is an error naming the select that takes it; an environment value that does not
// parse is an error on every call until someone chooses — it never quietly becomes the emulator.
//
// ONE selection per machine, shared by every C64RE process (MCP servers, the workbench): a file under the
// state directory (selection.ts). A switch made by any of them is followed by the others on their
// next call and announced to them.
//
// One-shot sandboxes, reels and scenario runs are NOT reached through here: they start their own
// private emulator daemons (`src/reel/sandbox-session.ts`) whichever backend is active. A sandbox
// SESSION (`runtime_sandbox_start`, Spec 906) is: a call carrying its session id (`sb-…`) is routed
// to that sandbox's daemon below, ahead of the active backend, whichever backend that is.

import { emulatorDaemon, runtimeHealth as emulatorHealth } from "./daemon-client.js";
import { RuntimeMethods, type BackendIdentity, type BackendNotification } from "./runtime-methods.js";
import { isSandboxId } from "./sandbox-parity.js";
import { callSandbox, callTraceReader } from "./sandbox-sessions.js";
import { BackendRefusal, C64UBackend, DEFAULT_RPC_PORT } from "./c64u/c64u-backend.js";
import { RpcLink, RpcLinkError, clientName } from "./c64u/rpc-link.js";
import { EXPECTED_RUNTIME_PROTOCOL, parseRuntimeProtocol } from "./setup-recipe.js";
import { noteFreshRuntime } from "./idle-exit.js";
import { clearHold } from "./hold.js";
import { deleteStoredToken, pidAlive, readHolder, removeHolder, storeToken, storedToken, writeHolder, type HolderRecord } from "./state-dir.js";
import { readSelection, selectionFile, writeSelection, type SelectionRecord } from "./selection.js";
import { statSync } from "node:fs";
import { request as httpRequest } from "node:http";

export type { BackendIdentity } from "./runtime-methods.js";

export type BackendSpec = { kind: "emulator" } | { kind: "c64u"; host: string; rpcPort?: number };

/** `emulator` (or the legacy spelling of the same), or `c64u:<host>` / `c64u:<host>:<runtime port>` (the port is for a device behind a forward). */
export function parseBackendSpec(raw: string): BackendSpec {
  const s = raw.trim();
  if (/^(?:emulator|trx64)$/i.test(s)) return { kind: "emulator" };
  const m = /^c64u:([^\s:/]+)(?::(\d{1,5}))?$/.exec(s);
  if (m) return { kind: "c64u", host: m[1], rpcPort: m[2] ? Number(m[2]) : undefined };
  throw new Error(
    `C64RE_RUNTIME_BACKEND=${JSON.stringify(raw)} is not a backend: use "emulator" (the default) or "c64u:<host>". ` +
    `Nothing falls back to the emulator — fix the value, or choose with runtime_backend.`);
}

// ---- the selection this process follows -----------------------------------------------------------------

let envChecked = false;
let envSpec: BackendSpec | undefined;
let envError: Error | undefined;
let recCache: { stamp: string; rec: SelectionRecord | undefined } | undefined;
let lastKey: string | undefined;

/** The selection file's identity: a new write is a new inode (atomic rename), a `down` removes it. */
function selectionStamp(): string {
  const st = statSync(selectionFile(), { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.mtimeMs}:${st.size}` : "none";
}

/** Re-read only when the file changed. A time-based cache answered a `down` or another process's select
 *  with the old choice for its whole lifetime. */
function readSelectionCached(): SelectionRecord | undefined {
  const stamp = selectionStamp();
  if (!recCache || recCache.stamp !== stamp) recCache = { stamp, rec: readSelection() };
  return recCache.rec;
}
const dropSelectionCache = () => { recCache = undefined; };

function readEnv(): void {
  if (envChecked) return;
  envChecked = true;
  const e = process.env.C64RE_RUNTIME_BACKEND?.trim();
  if (!e) return;
  try { envSpec = parseBackendSpec(e); } catch (err) { envError = err instanceof Error ? err : new Error(String(err)); }
}

type Resolved = { kind: "emulator" } | { kind: "c64u"; host: string; rpcPort: number };

/** What this process reaches right now. The shared record wins; the environment is only the initial choice. */
function resolveSelection(): Resolved {
  readEnv();
  const rec = readSelectionCached();
  if (rec?.backend === "emulator") return { kind: "emulator" };
  if (rec?.backend === "c64u" && rec.host && rec.rpcPort) return { kind: "c64u", host: rec.host, rpcPort: rec.rpcPort };
  if (envError) throw envError;
  if (envSpec?.kind === "c64u") return { kind: "c64u", host: envSpec.host, rpcPort: envSpec.rpcPort ?? DEFAULT_RPC_PORT };
  return { kind: "emulator" };
}

const selKey = (r: Resolved) => (r.kind === "emulator" ? "emulator" : `c64u:${r.host}:${r.rpcPort}`);

// ---- holding the board (Spec 923 D3) --------------------------------------------------------------------

interface Held { backend: C64UBackend; host: string; rpcPort: number; record: HolderRecord; watch: ReturnType<typeof setInterval> }
let held: Held | undefined;
let exitHookInstalled = false;
/** The last time the device ended the connection this process held: shown by the "selected, not held" answer. */
let lastLost: { host: string; rpcPort: number; reason: string; at: string } | undefined;
const OWN_SLOT_RETRY_MS = 3000;
/** Does a -32001 text name a client of THIS process (`c64re-<role>-<pid>@…`; the device may rewrite the `@`)? */
const ownClientNamed = (text: string): boolean => new RegExp(`c64re-(mcp|ui)-${process.pid}(?![0-9])`).test(text);

const roleOf = (): "mcp" | "ui" => (process.env.C64RE_PROCESS_ROLE === "the workbench" ? "ui" : "mcp");

/** The board this process holds, for the one door that serves it on (the workbench's browser URL). */
export function heldBackend(): C64UBackend | undefined { return held?.backend; }

/** "C64 Ultimate <host> is held by <client> since <time>" — the sentence every other process answers with. */
export function heldText(h: HolderRecord): string { return `C64 Ultimate ${h.host} is held by ${h.client} since ${h.since}`; }

/** Who holds the board, as this process can tell without connecting: itself, another live process, or nobody (a record whose process ended is "nobody"). */
export function holderOf(): { who: "this" | "other" | "none"; record?: HolderRecord; ended?: HolderRecord } {
  if (held) return { who: "this", record: held.record };
  const r = readHolder();
  if (!r) return { who: "none" };
  if (r.pid === process.pid) return { who: "none", ended: r };
  return pidAlive(r.pid) ? { who: "other", record: r } : { who: "none", ended: r };
}

function selectCommand(host: string, rpcPort: number): string {
  return `runtime_backend select backend=c64u host=${host}${rpcPort !== DEFAULT_RPC_PORT ? ` rpc_port=${rpcPort}` : ""}`;
}

/** What a call says when this process does not hold the selected board. */
function unheldMessage(host: string, rpcPort: number): string {
  const h = holderOf();
  if (h.who === "other" && h.record) return `${heldText(h.record)} — a board has one holder; ask that session, or select the emulator`;
  const lost = lastLost && lastLost.host === host && lastLost.rpcPort === rpcPort ? ` (the device ended this process's connection at ${lastLost.at}: ${lastLost.reason})` : "";
  const ended = lost || (h.ended ? ` (its holder ${h.ended.client}, pid ${h.ended.pid}, has ended)` : "");
  return `C64 Ultimate ${host} is selected, not held${ended} — ${selectCommand(host, rpcPort)} takes it`;
}

/** The selected board as a process that does not hold it sees it: it can say who does, and it connects to nothing. */
class UnheldBackend extends RuntimeMethods {
  readonly kind = "c64u" as const;
  constructor(private readonly host: string, private readonly rpcPort: number) { super(); }
  setProjectDir(): void { /* nothing to bind: this process holds no connection */ }
  onNotification(): () => void { return () => undefined; }
  async describe(): Promise<BackendIdentity> {
    const h = holderOf();
    return {
      kind: "c64u",
      label: `C64 Ultimate ${this.host}`,
      endpoint: `ws://${this.host}:${this.rpcPort}/`,
      device: {
        host: this.host, rpcPort: this.rpcPort,
        capabilities: "not connected", capabilityGaps: [],
        ...(h.who === "other" && h.record ? { heldBy: { client: h.record.client, pid: h.record.pid, since: h.record.since } } : {}),
      },
    };
  }
  call<T = unknown>(method: string): Promise<T> {
    return Promise.reject(new BackendRefusal(`${method}: ${unheldMessage(this.host, this.rpcPort)}`));
  }
}
const unheldCache = new Map<string, UnheldBackend>();

function unheldFor(r: Extract<Resolved, { kind: "c64u" }>): UnheldBackend {
  const k = selKey(r);
  let u = unheldCache.get(k);
  if (!u) { u = new UnheldBackend(r.host, r.rpcPort); unheldCache.set(k, u); }
  return u;
}

/** Let go of the board this process holds: streams stop, the connection closes (the device then lets go of keys and streams), the holder file goes. */
export async function releaseHeldBoard(): Promise<{ released: boolean; host?: string }> {
  const h = held;
  if (!h) return { released: false };
  held = undefined;
  clearInterval(h.watch);
  try { await h.backend.closeAndWait(); } catch { /* the device is gone: the socket is closed regardless */ }
  removeHolder(process.pid);
  return { released: true, host: h.host };
}

/** The process is ending: drop the socket and the holder file now, synchronously. */
function releaseHeldSync(): void {
  const h = held;
  if (!h) return;
  held = undefined;
  clearInterval(h.watch);
  h.backend.dropNow();
  removeHolder(process.pid);
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", releaseHeldSync);
  // A host that handles the signal itself (the MCP server, the workbench) ends through process.exit and so
  // through the hook above. A host that does not would die without it: then the signal lets go of the board
  // first and is raised again, so its default still ends the process.
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    if (process.listenerCount(sig) === 0) process.once(sig, () => { releaseHeldSync(); process.kill(process.pid, sig); });
  }
}

/** The holder lets go on its own when the machine's selection stops naming its board, or the holder file is gone (`c64re down`). */
function watchSelection(h: { host: string; rpcPort: number }): ReturnType<typeof setInterval> {
  const t = setInterval(() => {
    const sel = readSelection();
    const rec = readHolder();
    const stillOurs = sel?.backend === "c64u" && sel.host === h.host && sel.rpcPort === h.rpcPort && rec?.pid === process.pid;
    if (!stillOurs) void releaseHeldBoard();
  }, 1000);
  t.unref?.();
  return t;
}

/** What the selection looks like to a status line or the workbench: the kind, the board, who holds it, a key that changes with a switch. */
export function currentSelection(): { kind: "emulator" | "c64u"; key: string; host?: string; rpcPort?: number; holder?: "this" | "other" | "none"; heldBy?: HolderRecord; seq?: number; by?: string; error?: string } {
  let r: Resolved;
  try { r = resolveSelection(); }
  catch (e) { return { kind: "emulator", key: "emulator", error: e instanceof Error ? e.message : String(e) }; }
  if (r.kind === "emulator") return { kind: "emulator", key: "emulator", seq: readSelectionCached()?.seq, by: readSelectionCached()?.by };
  const h = holderOf();
  return { kind: "c64u", key: selKey(r), host: r.host, rpcPort: r.rpcPort, holder: h.who, heldBy: h.record, seq: readSelectionCached()?.seq, by: readSelectionCached()?.by };
}

/** The backend the tools reach right now. */
export function activeBackend(): RuntimeMethods {
  const r = resolveSelection();
  const key = selKey(r);
  if (lastKey !== undefined && lastKey !== key) {
    noteFreshRuntime(
      `NOTE: the runtime selection changed to ${r.kind === "emulator" ? "the emulator" : `the C64 Ultimate ${r.host}`} ` +
      `(chosen ${readSelectionCached()?.by ? `by ${readSelectionCached()!.by}` : "elsewhere"}; every C64RE process on this machine follows it). ` +
      "What is on screen and in the tool answers from now on is that machine's.");
  }
  lastKey = key;
  if (r.kind === "emulator") return emulatorDaemon;
  if (held && held.host === r.host && held.rpcPort === r.rpcPort) return held.backend;
  return unheldFor(r);
}

/** The identity of the active backend, for status lines. Never starts or connects anything. */
export async function activeIdentity(): Promise<BackendIdentity> {
  return activeBackend().describe();
}

/**
 * Spec 906 D3 — the routing layer between the tools and the backends. A call whose `session_id` is a
 * sandbox session's (`sb-…`) goes to THAT sandbox's own daemon — never to the active backend, whatever
 * it is, a C64 Ultimate included — and the machine it reaches is the sandbox's. Every other call goes
 * to the active backend exactly as before. The session id travels in the call's own params, which is
 * where every typed wrapper on `RuntimeMethods` puts it, so a tool that takes a `session_id` works on
 * a sandbox without knowing there is one.
 *
 * `trace/read` names a FILE, not a session. With a C64 Ultimate selected the device refuses every
 * `trace/*` (it has no store); a store file a sandbox wrote is read by an emulator of its own
 * instead (a private reader daemon), so a capture is not unreadable just because the human chose the
 * hardware for the shared session.
 */
class RoutedRuntime extends RuntimeMethods {
  get kind(): "emulator" | "c64u" { return activeBackend().kind; }
  setProjectDir(dir: string | undefined): void { activeBackend().setProjectDir(dir); }
  onNotification(handler: (n: BackendNotification) => void): () => void { return activeBackend().onNotification(handler); }
  describe(): Promise<BackendIdentity> { return activeBackend().describe(); }
  call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    const sid = params.session_id;
    if (isSandboxId(sid)) return callSandbox<T>(sid, method, params, timeoutMs);
    const b = activeBackend();
    if (method === "trace/read" && b.kind === "c64u") return callTraceReader<T>(method, params, timeoutMs);
    return b.call<T>(method, params, timeoutMs);
  }
}
const routed = new RoutedRuntime();

/**
 * The tools' door: every property is the active backend's, looked up at call time. A tool
 * that imported this before a `select` reaches the new backend on its next call. The typed
 * wrappers every backend inherits from `RuntimeMethods` run on the routing layer, so the `call`
 * they end in is the one that knows about sandbox sessions.
 */
export const runtimeDaemon: RuntimeMethods = new Proxy({} as RuntimeMethods, {
  get(_t, prop) {
    if (prop === "call") return routed.call.bind(routed);
    const inherited = (RuntimeMethods.prototype as unknown as Record<string | symbol, unknown>)[prop];
    let b: Record<string | symbol, unknown>;
    // A selection that cannot be resolved (a broken C64RE_RUNTIME_BACKEND) fails every call that needs
    // the active backend; a sandbox session does not, so the wrapper runs on the routing layer regardless.
    try { b = activeBackend() as unknown as Record<string | symbol, unknown>; }
    catch (e) { if (typeof inherited === "function") return (inherited as (...a: unknown[]) => unknown).bind(routed); throw e; }
    const v = b[prop];
    if (typeof v !== "function") return v;
    return (v as (...a: unknown[]) => unknown).bind(v === inherited ? routed : b);
  },
  has(_t, prop) { return prop in (activeBackend() as object); },
});

// ---- the board's token (Spec 923 D3, "Koppeln und merken") ----------------------------------------------

const UI_GRANT_TIMEOUT_MS = 5000;
const UI_GRANT_BUSY_MS = 5000;

const uiPortOf = (explicit?: number): number => {
  const e = Number(process.env.C64RE_C64U_UI_PORT);
  return explicit ?? (Number.isInteger(e) && e > 0 ? e : 80);
};

/** `POST /v1/ui/grant`: the device's first answer is the token, every later one a refusal with its reason. Never routed through a proxy; 503 (busy) is retried briefly. */
async function grantToken(host: string, uiPort: number): Promise<{ token: string } | { refused: string }> {
  const until = Date.now() + UI_GRANT_BUSY_MS;
  for (;;) {
    const r = await new Promise<{ status: number; body: string } | { error: string }>((resolve) => {
      const req = httpRequest({ host, port: uiPort, path: "/v1/ui/grant", method: "POST", agent: false, timeout: UI_GRANT_TIMEOUT_MS, headers: { "Content-Length": "0" } }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => { if (body.length < 4096) body += c; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        res.on("error", (e) => resolve({ error: e.message }));
      });
      req.on("timeout", () => { req.destroy(); resolve({ error: `no answer on port ${uiPort} within ${UI_GRANT_TIMEOUT_MS} ms` }); });
      req.on("error", (e) => resolve({ error: e.message }));
      req.end();
    });
    if ("error" in r) return { refused: `unreachable: ${r.error}` };
    if (r.status === 503 && Date.now() < until) { await new Promise((x) => setTimeout(x, 250)); continue; }
    if (r.status === 200) {
      try {
        const t = (JSON.parse(r.body) as { token?: unknown }).token;
        if (typeof t === "string" && t) return { token: t };
      } catch { /* answered 200 without a token */ }
      return { refused: "HTTP 200 without a token" };
    }
    const why = r.body.trim().replace(/\s+/g, " ").slice(0, 200);
    return { refused: `HTTP ${r.status}${why ? `: ${why}` : ""}` };
  }
}

/**
 * Run `attempt` with the token this board needs, the one flow every door shares (select, probe):
 * the token to try is the one given, else the one kept for this host, else none. A given token the device
 * accepts is kept; one it refuses throws and touches nothing kept. A kept token the device refuses is
 * dropped, and the flow goes on as "none". With none and the device asking for one (-32010) C64RE asks the
 * device's UI service itself, keeps the answer and tries again. Nothing here ever prints a token.
 */
async function withBoardToken<T>(host: string, explicit: string | undefined, uiPortOpt: number | undefined, attempt: (token: string | undefined) => Promise<T>): Promise<T> {
  let token = explicit || storedToken(host);
  let fromStore = !explicit && !!token;
  let asked = false;
  for (;;) {
    try {
      const v = await attempt(token);
      if (explicit && token === explicit) storeToken(host, explicit);
      return v;
    } catch (e) {
      const code = e instanceof RpcLinkError ? e.code : undefined;
      if (code === -32011 && fromStore) { deleteStoredToken(host); token = undefined; fromStore = false; continue; }
      if (code === -32010 && !token && !asked) {
        asked = true;
        const uiPort = uiPortOf(uiPortOpt);
        const g = await grantToken(host, uiPort);
        if ("token" in g) { storeToken(host, g.token); token = g.token; continue; }
        throw new RpcLinkError(
          `C64 Ultimate ${host} needs its token. C64RE asked the device for it (POST /v1/ui/grant) and the device answered ${JSON.stringify(g.refused)}. ` +
          "The device hands the token out only once; it is in ui.token in the core's folder on the device (reach it by FTP) — pass it as token= " +
          "(runtime_backend select, or the workbench's token field) and C64RE keeps it; or delete that file and select again for a new one.",
          "refused", -32010);
      }
      throw e;
    }
  }
}

export interface SelectOptions {
  /** The device's token, when the person has it: kept per board in the state directory once the device accepts it. Without one C64RE keeps the stored one, else asks the device itself. */
  token?: string;
  /** Port of the device's UI service (default `C64RE_C64U_UI_PORT`, else 80) — where the token is asked for. */
  uiPort?: number;
  rpcPort?: number;
  projectDir?: string;
  /** The address the board is told to send its picture and sound to (default: this host's address on the connection to the board). */
  streamHost?: string;
  /** Leave the machine paused after select. */
  paused?: boolean;
}

/**
 * Choose the backend, for every C64RE process on this machine. The emulator needs nothing. A C64U is
 * connected to FROM THIS PROCESS (token, `client=` name, `ping`, capabilities) BEFORE the choice is
 * written: a board that cannot be selected — held by someone, token refused — leaves the previous choice
 * exactly as it was and says why. Success makes this process the holder: the holder file, then the
 * selection. Leaving a C64U (back to the emulator, or to another board) closes the connection and
 * removes the holder file when it is this process's; another process's holder lets go within a second of
 * seeing the selection change.
 */
export async function selectBackend(spec: BackendSpec, opts: SelectOptions = {}): Promise<{ identity: BackendIdentity; notes: string[] }> {
  envError = undefined;
  envChecked = true;
  dropSelectionCache();

  if (spec.kind === "emulator") {
    const notes = ["the emulator is the active runtime"];
    const other = held ? undefined : holderOf();
    const had = await releaseHeldBoard();
    if (had.released) notes.push(`the connection to C64 Ultimate ${had.host} was closed (streams off, the device's one connection released)`);
    else if (other?.who === "other" && other.record) notes.push(`${other.record.client} (pid ${other.record.pid}) holds C64 Ultimate ${other.record.host}; it lets go of the board within a second of seeing this selection`);
    writeSelection({ backend: "emulator", by: byWho() });
    recCache = undefined;
    lastKey = "emulator";
    return { identity: await emulatorDaemon.describe(), notes };
  }

  // Spec 902 D3 — choosing a C64 Ultimate is an explicit start: it ends a `c64re down`.
  clearHold();
  const rpcPort = spec.rpcPort ?? opts.rpcPort ?? DEFAULT_RPC_PORT;
  const other = holderOf();
  if (other.who === "other" && other.record) throw new Error(`${heldText(other.record)} — a board has one holder; select does not take it from a live session`);
  if (held && held.host === spec.host && held.rpcPort === rpcPort) {
    return { identity: await held.backend.describe(), notes: ["this process already holds that board; the connection is unchanged"] };
  }
  // A switch from another board frees the fixed UDP ports BEFORE the new one binds them — but only once
  // the new one has connected: a board that cannot be selected leaves the old choice (and its streams) as it was.
  const switching = !!held;
  const client = clientName(roleOf());
  // The device frees its one slot only once it has processed our close: a -32001 that names THIS process's own
  // client is our just-closed connection, and is retried for a short while. Any other holder is refused at once.
  const retryUntil = Date.now() + OWN_SLOT_RETRY_MS;
  const { backend, report } = await withBoardToken(spec.host, opts.token, opts.uiPort, async (token) => {
    for (;;) {
      const b = new C64UBackend({ host: spec.host, rpcPort, token, client, projectDir: opts.projectDir, streamHost: opts.streamHost });
      try { return { backend: b, report: await b.connect({ paused: opts.paused, deferStreams: switching }) }; }
      catch (e) {
        const ownSlot = e instanceof RpcLinkError && e.code === -32001 && ownClientNamed(e.message);
        if (!ownSlot || Date.now() >= retryUntil) throw e;
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  });
  const notes = [...report.notes];
  if (switching) {
    await releaseHeldBoard();
    notes.push(...await backend.beginStreams());
  }
  const record: HolderRecord = { host: spec.host, rpcPort, pid: process.pid, client, since: new Date().toISOString() };
  writeHolder(record);
  writeSelection({ backend: "c64u", by: byWho(), host: spec.host, rpcPort });
  recCache = undefined;
  held = { backend, host: spec.host, rpcPort, record, watch: watchSelection({ host: spec.host, rpcPort }) };
  // The device ended the connection (gate, keep-alive timeout, power off): the holder file goes, so the board reads
  // "selected, not held"; the reason stays on the backend and in lastLost. Nothing reconnects.
  backend.onLost((reason) => { if (held?.backend === backend) { lastLost = { host: spec.host, rpcPort, reason, at: new Date().toISOString() }; void releaseHeldBoard(); } });
  installExitHook();
  lastKey = `c64u:${spec.host}:${rpcPort}`;
  return { identity: report.identity, notes };
}

function byWho(): string { return `${process.env.C64RE_PROCESS_ROLE ?? "c64re"}:${process.pid}`; }

// ---- probe and list (§3) -------------------------------------------------------------------

export interface DeviceRow {
  host: string;
  rpcPort: number;
  product?: string;
  core?: string;
  firmware?: string;
  /** held: someone holds the board; token: it wants one; offered / not-offered: it answered; unreachable. */
  outcome: "offered" | "not-offered" | "held" | "token" | "unreachable";
  /** Why, in the words a list shows. */
  reason: string;
  selectable: boolean;
  /** The ping the device answered, when it was asked. */
  ping?: Record<string, unknown>;
  /** Set when this machine's holder file names who holds it (nothing was connected). */
  heldBy?: HolderRecord;
  /** True when this process holds the board (its held connection answered, no second one). */
  heldHere?: boolean;
}

export interface ProbeTarget {
  host: string;
  rpcPort?: number;
  token?: string;
  uiPort?: number;
}

/** Read a ping into "offered / not offered, and why". */
function judgePing(ping: Record<string, unknown>): { offered: boolean; reason: string } {
  const got = parseRuntimeProtocol(typeof ping.runtime_version === "string" ? ping.runtime_version : undefined);
  if (got === EXPECTED_RUNTIME_PROTOCOL && ping.backend === "c64u") {
    return { offered: true, reason: `the device answered: ${ping.runtime_version}, ${typeof ping.version === "string" ? ping.version : "version unknown"}` };
  }
  return { offered: false, reason: `the device answered runtime_version ${JSON.stringify(ping.runtime_version ?? null)}, backend ${JSON.stringify(ping.backend ?? null)} — C64RE needs trx64-runtime/${EXPECTED_RUNTIME_PROTOCOL} and backend "c64u"` };
}

function rowFromPing(base: { host: string; rpcPort: number }, ping: Record<string, unknown>, extra: Partial<DeviceRow> = {}): DeviceRow {
  const d = ping.device && typeof ping.device === "object" ? ping.device as Record<string, unknown> : {};
  const j = judgePing(ping);
  return {
    ...base,
    product: typeof d.product === "string" ? d.product : undefined,
    core: typeof d.core === "string" ? d.core : undefined,
    firmware: typeof d.firmware_version === "string" ? d.firmware_version : undefined,
    outcome: j.offered ? "offered" : "not-offered", reason: j.reason, selectable: j.offered, ping, ...extra,
  };
}

/**
 * Probe ONE board: connect, `ping`, close. A board this machine's holder file says is held by another
 * live process is answered from that file and never connected to; the board this process holds is
 * pinged on its held connection (the device serves one client; a second would be refused, by us,
 * against ourselves). A refusal of the device — held, token — is the outcome, in its words.
 */
export async function probeHost(t: ProbeTarget): Promise<DeviceRow> {
  const rpcPort = t.rpcPort ?? DEFAULT_RPC_PORT;
  const base = { host: t.host, rpcPort } as const;
  const h = holderOf();
  if (h.record && h.record.host === t.host && h.record.rpcPort === rpcPort) {
    if (h.who === "other") return { ...base, outcome: "held", reason: heldText(h.record), selectable: false, heldBy: h.record };
    if (h.who === "this" && held) {
      try { return rowFromPing(base, await held.backend.call<Record<string, unknown>>("ping", {}, 5000), { heldHere: true, heldBy: h.record }); }
      catch (e) { return { ...base, outcome: "not-offered", reason: e instanceof Error ? e.message : String(e), selectable: false, heldHere: true, heldBy: h.record }; }
    }
  }
  try {
    return await withBoardToken(t.host, t.token, t.uiPort, async (token) => {
      const link = new RpcLink(t.host, rpcPort, { token, client: clientName(roleOf()) });
      try {
        await link.open(3000);
        return rowFromPing(base, await link.call<Record<string, unknown>>("ping", {}, 4000));
      } finally { await link.closeAndWait(); } // a probe gives the one slot back before it returns
    });
  } catch (e) {
    const code = e instanceof RpcLinkError ? e.code : undefined;
    const why = e instanceof Error ? e.message : String(e);
    if (code === -32001) return { ...base, outcome: "held", reason: why, selectable: false };
    if (code === -32010 || code === -32011) return { ...base, outcome: "token", reason: why, selectable: false };
    return { ...base, outcome: e instanceof RpcLinkError && e.kind === "refused" ? "not-offered" : "unreachable", reason: why, selectable: false };
  }
}

export interface ListOptions {
  /** Boards to probe by address (named; nothing is scanned for). */
  hosts?: readonly { host: string; rpcPort?: number; token?: string; uiPort?: number }[];
}

/** Every named board, probed, each with its reason. */
export async function listDevices(o: ListOptions): Promise<DeviceRow[]> {
  const seen = new Set<string>();
  const targets: ProbeTarget[] = [];
  for (const h of o.hosts ?? []) {
    const k = `${h.host}:${h.rpcPort ?? DEFAULT_RPC_PORT}`;
    if (!seen.has(k)) { seen.add(k); targets.push(h); }
  }
  return Promise.all(targets.map((t) => probeHost(t)));
}

// ---- health (agent_onboard) ------------------------------------------------------------------

/** The availability probe of whichever backend is active. */
export async function runtimeHealth(): Promise<{ ok: true; build?: string } | { ok: false; reason: string; recipe: string }> {
  let b: RuntimeMethods;
  try { b = activeBackend(); }
  catch (e) { return { ok: false, reason: e instanceof Error ? e.message : String(e), recipe: "Set C64RE_RUNTIME_BACKEND to emulator or c64u:<host>, or unset it for the emulator." }; }
  if (b.kind === "c64u") {
    try {
      const ping = await b.call<Record<string, unknown>>("ping", {}, 10000);
      return { ok: true, build: typeof ping.version === "string" ? ping.version : undefined };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      return { ok: false, reason, recipe: "Take the board with runtime_backend action=select backend=c64u host=<host> token=<token> (only when C64RE does not have it yet), or select the emulator (runtime_backend action=select backend=emulator). C64RE does not switch by itself." };
    }
  }
  return emulatorHealth();
}

/** Test seam: forget what this process followed (not the shared files) and let go of a held board. */
export function resetBackendForTests(): void {
  releaseHeldSync();
  unheldCache.clear();
  recCache = undefined;
  lastKey = undefined;
  envChecked = false;
  envSpec = undefined;
  envError = undefined;
}
