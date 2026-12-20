// Spec 923 — the C64 Ultimate backend (trx64u): the ONE connection to the board, held IN the process that selected it.
//
// There is no bridge and no REST. `RpcLink` is the connection to the board's runtime socket (token and
// client name in its URL); `call(method, params)` is the tools' door and keeps the daemon's method names
// and answer shapes. What a name means here is `routing.ts`: a method the device lists in its `ping`
// capabilities goes over the connection, a host-side method (files of this machine, the picture this
// process receives) is answered here, everything else is refused BY NAME with the reason and the way out.
// Nothing here ever reaches an emulator and nothing falls back to one.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { gateRefusal } from "../emulator-pass.js";
import { EXPECTED_RUNTIME_PROTOCOL, parseRuntimeProtocol } from "../setup-recipe.js";
import { RuntimeMethods, type BackendIdentity, type BackendNotification } from "../runtime-methods.js";
import { NoFrameSource, type FrameSource } from "./frame-source.js";
import { StreamsFrameSource } from "./streams-frame-source.js";
import { C64UStreams, localAddressTowards, type RestCaller } from "../c64u-streams/index.js";
import { RpcError, RpcLink, RpcLinkError, clientName } from "./rpc-link.js";
import { DISK_KINDS } from "./rest-map.js";
import { APP_NOTIFICATIONS, API_CALL_VERBS, capabilityGaps, parseCapabilities, refusalText, routeOf } from "./routing.js";

/** The runtime port of trx64u. */
export const DEFAULT_RPC_PORT = 4312;

/** Where the device is told to send its video and audio, as this process listens. */
export interface StreamsConfig {
  /** This host as the device reaches it. Default: `C64RE_C64U_RECEIVER_HOST`, else the local address towards the device. */
  receiverHost?: string;
  /** UDP port for video. Default `C64RE_C64U_VIDEO_PORT`, else 11000; 0 = a free port. */
  videoPort?: number;
  /** UDP port for audio. Default `C64RE_C64U_AUDIO_PORT`, else 11001; 0 = a free port. */
  audioPort?: number;
  bindAddress?: string;
  /** Only datagrams from this address count. Default: the device's address (`C64RE_C64U_STREAM_SOURCE` overrides; `any` = no filter). */
  sourceAddress?: string | "any";
  pausedAfterMs?: number;
  startTimeoutMs?: number;
  stopTimeoutMs?: number;
}

/** The ports are fixed by default so a restart of this process keeps receiving what the device was told. */
export const DEFAULT_VIDEO_PORT = 11000;
export const DEFAULT_AUDIO_PORT = 11001;

function envPort(name: string, dflt: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`${name}=${JSON.stringify(raw)} is not a UDP port (0..65535)`);
  return n;
}

/** A binary message of the device's streams, for whoever relays them to a browser. */
export type StreamMessage = { kind: "video" | "audio"; data: Uint8Array };

/** A call the backend refused by name. Distinct from a device error so a caller can tell the two. */
export class BackendRefusal extends Error {
  constructor(message: string) { super(message); this.name = "BackendRefusal"; }
}

export interface C64UOptions {
  host: string;
  /** The device's runtime port (default 4312). */
  rpcPort?: number;
  /** The device's token; kept in memory for as long as this backend holds the board, never written. */
  token?: string;
  /** The `client=` name the device knows this holder by. Default `c64re-mcp-<pid>@<hostname>`. */
  client?: string;
  frameSource?: FrameSource;
  /** The project the gate looks in. None = media and PRG doors refuse by name. */
  projectDir?: string;
  /** `false`: this backend never starts the device's video/audio streams. */
  streams?: false | StreamsConfig;
}

export interface ConnectOptions {
  /** Leave the machine paused after select instead of sending debug/continue. */
  paused?: boolean;
  /** Do not start the streams in `connect`; the caller starts them with `beginStreams()` (a switch from another device frees the fixed ports first). */
  deferStreams?: boolean;
}

export interface ConnectReport {
  identity: BackendIdentity;
  /** What happened, in order, for the tool to say. */
  notes: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export class C64UBackend extends RuntimeMethods {
  readonly kind = "c64u" as const;
  readonly host: string;
  readonly rpcPort: number;
  readonly client: string;
  private link: RpcLink | null = null;
  private pingReply: Record<string, unknown> | undefined;
  private served: Set<string> | undefined;
  private gaps: string[] = [];
  private runState: string | undefined;
  private projectDir: string | undefined;
  private frameSource: FrameSource;
  private readonly token: string | undefined;
  private readonly noteHandlers = new Set<(n: BackendNotification) => void>();
  private connected = false;
  // the streams this backend owns while it holds the board
  private streams: C64UStreams | null = null;
  private streamsStarting: Promise<string[]> | undefined;
  private streamTicket: Promise<unknown> | undefined;
  private streamTrouble: string | undefined;
  private closing: Promise<void> | undefined;
  private closed = false;
  private lastVideoMessage: Uint8Array | undefined;
  private readonly binaryHandlers = new Set<(m: StreamMessage) => void>();
  /** Media this backend started from a host path, newest first (the picker's "recent"). */
  private readonly recentMedia: Array<{ path: string; type: string; mountedAt: string }> = [];

  constructor(private readonly opts: C64UOptions) {
    super();
    this.host = opts.host;
    this.rpcPort = opts.rpcPort ?? DEFAULT_RPC_PORT;
    this.token = opts.token || undefined;
    this.client = opts.client ?? clientName("mcp");
    this.frameSource = opts.frameSource ?? (opts.streams === false
      ? new NoFrameSource()
      : new StreamsFrameSource(() => this.streams, () => this.streamTrouble));
    this.projectDir = opts.projectDir;
  }

  setProjectDir(dir: string | undefined): void { this.projectDir = dir || undefined; }
  get project(): string | undefined { return this.projectDir; }
  setFrameSource(s: FrameSource): void { this.frameSource = s; }
  get isConnected(): boolean { return this.connected && !!this.link?.isOpen; }
  /** The method names the device listed in its `ping`. */
  get capabilityMethods(): ReadonlySet<string> | undefined { return this.served; }
  /** The `limits` the device's `ping` gave (upload sizes). */
  get limits(): Record<string, unknown> | undefined { return isObj(this.pingReply?.limits) ? this.pingReply!.limits as Record<string, unknown> : undefined; }

  onNotification(handler: (n: BackendNotification) => void): () => void {
    this.noteHandlers.add(handler);
    return () => { this.noteHandlers.delete(handler); };
  }

  /** Subscribe to the device's picture and sound as the binary messages the UI plays (relay.ts). */
  onBinary(handler: (m: StreamMessage) => void): () => void {
    this.binaryHandlers.add(handler);
    return () => { this.binaryHandlers.delete(handler); };
  }

  /** The newest video message, for a browser that connects while the machine is paused (no video arrives then). */
  lastVideo(): Uint8Array | undefined { return this.lastVideoMessage; }

  /** `stream/paused` as it stands now (the notification's payload). */
  pausedState(): { paused: boolean; ageMs: number } | undefined {
    if (!this.streams) return undefined;
    const st = this.streams.status();
    return { paused: st.paused, ageMs: st.lastFrameAgeMs ?? 0 };
  }

  private emit(n: BackendNotification): void {
    for (const h of this.noteHandlers) { try { h(n); } catch { /* a listener must not break the link */ } }
  }

  // ---- identity ---------------------------------------------------------------------

  async describe(): Promise<BackendIdentity> {
    const p = this.pingReply;
    const d = isObj(p?.device) ? p!.device as Record<string, unknown> : {};
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    return {
      kind: "c64u",
      label: `C64 Ultimate ${this.host}`,
      endpoint: `ws://${this.host}:${this.rpcPort}/`,
      version: str(p?.version),
      device: {
        host: this.host,
        rpcPort: this.rpcPort,
        client: this.client,
        product: str(d.product),
        core: str(d.core),
        coreVersion: str(d.core_version),
        firmwareVersion: str(d.firmware_version),
        gitCommit: str(d.firmware_git),
        video: d.video,
        limits: this.limits,
        runtimeVersion: str(p?.runtime_version),
        trxmonVersion: str(p?.version),
        build: p?.build,
        capabilities: this.served ? "listed" : "not connected",
        capabilityGaps: this.gaps,
        runState: this.runState,
        streams: this.streams ? { ...this.streams.status(), trouble: this.streamTrouble } : { running: false, trouble: this.streamTrouble },
      },
    };
  }

  // ---- connect / select ----------------------------------------------------------------

  /**
   * Select-time connect (D1): open the ONE connection with the token and the client name, `ping`, check
   * the epoch and the backend, take the capability list and the limits, and bring the machine out of
   * the monitor's start pause unless the caller asked for it paused. Every refusal of the device
   * (held, token) is this call's error, in its own words.
   */
  async connect(opts: ConnectOptions = {}): Promise<ConnectReport> {
    try { return await this.connectOnce(opts); }
    catch (e) {
      // A select that fails holds nothing: the one connection goes back to the device.
      this.connected = false;
      this.link?.close();
      this.link = null;
      throw e;
    }
  }

  private async connectOnce(opts: ConnectOptions): Promise<ConnectReport> {
    const notes: string[] = [];
    await this.openLink();
    let ping: Record<string, unknown>;
    try { ping = await this.link!.call<Record<string, unknown>>("ping", {}, 5000); }
    catch (e) { this.link?.close(); this.link = null; throw e; }
    const got = parseRuntimeProtocol(typeof ping.runtime_version === "string" ? ping.runtime_version : undefined);
    if (got !== EXPECTED_RUNTIME_PROTOCOL || ping.backend !== "c64u") {
      this.link!.close();
      this.link = null;
      throw new Error(
        `C64 Ultimate ${this.host}: the device answered runtime_version ${JSON.stringify(ping.runtime_version ?? null)}, backend ${JSON.stringify(ping.backend ?? null)} — ` +
        `C64RE needs trx64-runtime/${EXPECTED_RUNTIME_PROTOCOL} and backend "c64u". Refused by name; there is no epoch negotiation.`);
    }
    const caps = parseCapabilities(ping.capabilities);
    if (!caps || caps.methods.size === 0) {
      this.link!.close();
      this.link = null;
      throw new Error(`C64 Ultimate ${this.host}: its ping lists no capabilities.methods — C64RE routes by that list and has nothing to route by`);
    }
    this.pingReply = ping;
    this.served = caps.methods;
    this.gaps = capabilityGaps(caps.methods);
    notes.push(this.gaps.length
      ? `capability gaps (expected by C64RE, not served by this device): ${this.gaps.join(", ")}`
      : "capabilities: every debug method C64RE expects is served");
    this.connected = true;
    // The monitor starts PAUSED: continue it unless asked not to — but never over a stop a person or a
    // breakpoint made (a person at the machine wins).
    if (caps.methods.has("debug/state")) {
      let st: Record<string, unknown> | undefined;
      try { st = await this.link!.call<Record<string, unknown>>("debug/state", {}, 5000); this.noteState(st); } catch { /* reported below by the next call */ }
      if (st && st.runState === "paused") {
        const stop = isObj(st.stop) ? st.stop : undefined;
        const reason = typeof stop?.reason === "string" ? stop.reason : undefined;
        const ours = !stop || reason === "pause";
        if (opts.paused) notes.push("left PAUSED, as asked");
        else if (!ours) notes.push(`left paused: the machine is stopped at ${JSON.stringify(reason)} — a stop someone made at the machine is not undone by a select`);
        else if (caps.methods.has("debug/continue")) {
          const r = await this.link!.call<Record<string, unknown>>("debug/continue", { source: "llm" }, 10000);
          this.noteState(r);
          notes.push("the monitor starts the machine PAUSED: sent debug/continue");
        }
      }
    }
    if (!opts.deferStreams) notes.push(...await this.beginStreams());
    return { identity: await this.describe(), notes };
  }

  // ---- the device's picture and sound -------------------------------------------------------

  /**
   * The stream controller's transport, over the connection: `stream/start` / `stream/stop` with the
   * address and port the receiver listens on.
   */
  private streamRpc(): RestCaller {
    return async (req) => {
      const m = /^\/v1\/streams\/(video|audio):(start|stop)(?:\?ip=(.+))?$/.exec(req.path);
      if (!m) return { status: 400, body: `not a stream request: ${req.path}` };
      const link = this.link;
      if (!link || !link.isOpen) throw new RpcLinkError(`C64 Ultimate ${this.host}: the connection is closed`, "closed");
      const params: Record<string, unknown> = { kind: m[1] };
      if (m[2] === "start") {
        const dest = decodeURIComponent(m[3] ?? "");
        const cut = dest.lastIndexOf(":");
        params.ip = dest.slice(0, cut);
        params.port = Number(dest.slice(cut + 1));
      }
      try {
        await link.call(`stream/${m[2]}`, params, req.timeoutMs);
        return { status: 200, body: "{}" };
      } catch (e) {
        if (e instanceof RpcError) return { status: 409, body: e.message };
        throw e;
      }
    };
  }

  /**
   * Open the UDP sockets and ask the device to send here (non-blocking: the starts run behind a ticket,
   * a unicast start can take seconds). Idempotent while the streams are up. A failure to bind or to
   * resolve is not a failure to select: the picture is then unavailable, and the notes and
   * `describe()` say why.
   */
  beginStreams(): Promise<string[]> {
    if (this.opts.streams === false || this.closed) return Promise.resolve([]);
    if (this.streams) { const p = this.streams.status().ports; return Promise.resolve([`streams already running (UDP ${p.video}/${p.audio})`]); }
    this.streamsStarting ??= this.openStreams().finally(() => { this.streamsStarting = undefined; });
    return this.streamsStarting;
  }

  private async openStreams(): Promise<string[]> {
    const cfg = this.opts.streams || {};
    try {
      const receiverHost = cfg.receiverHost ?? (process.env.C64RE_C64U_RECEIVER_HOST?.trim() || await localAddressTowards(this.host));
      const videoPort = cfg.videoPort ?? envPort("C64RE_C64U_VIDEO_PORT", DEFAULT_VIDEO_PORT);
      const audioPort = cfg.audioPort ?? envPort("C64RE_C64U_AUDIO_PORT", DEFAULT_AUDIO_PORT);
      const srcSetting = cfg.sourceAddress ?? (process.env.C64RE_C64U_STREAM_SOURCE?.trim() || undefined);
      let sourceAddress: string | undefined;
      if (srcSetting === "any") sourceAddress = undefined;
      else if (srcSetting) sourceAddress = srcSetting;
      else if (isIP(this.host)) sourceAddress = this.host;
      else { try { sourceAddress = (await lookup(this.host, { family: 4 })).address; } catch { sourceAddress = undefined; } }
      const streams = new C64UStreams({
        rest: this.streamRpc(),
        receiverHost,
        deviceHost: sourceAddress,
        bindAddress: cfg.bindAddress,
        videoPort, audioPort,
        pausedAfterMs: cfg.pausedAfterMs,
        startTimeoutMs: cfg.startTimeoutMs,
        stopTimeoutMs: cfg.stopTimeoutMs ?? 3000,
        relay: {
          video: (m) => { this.lastVideoMessage = m; this.fanBinary({ kind: "video", data: m }); },
          audio: (m) => this.fanBinary({ kind: "audio", data: m }),
          paused: (p) => this.emit({ method: "stream/paused", params: { paused: p, ageMs: p ? (this.streams?.status().lastFrameAgeMs ?? 0) : 0 } }),
        },
      });
      const ticket = streams.startStreams();
      // The bind is quick and rejects here; the device's answers come later through the ticket.
      await Promise.race([ticket.settled.then(() => undefined), new Promise<void>((r) => setTimeout(r, 50))]);
      if (this.closed) { void streams.stopStreams().catch(() => undefined); return []; }
      this.streams = streams;
      this.streamTrouble = undefined;
      this.streamTicket = ticket.settled.then((st) => {
        const bad = (["video", "audio"] as const).filter((k) => st[k].failure).map((k) => st[k].failure!.message);
        this.streamTrouble = bad.length ? bad.join("; ") : undefined;
        return st;
      }).catch((e) => { this.streamTrouble = e instanceof Error ? e.message : String(e); });
      const p = streams.status().ports;
      return [`picture and sound: listening on UDP ${p.video} (video) / ${p.audio} (audio), the device is asked to send to ${receiverHost} (not waited for — a unicast start can take seconds; its outcome is in the streams status)`];
    } catch (e) {
      this.streams = null;
      this.streamTrouble = e instanceof Error ? e.message : String(e);
      return [`picture and sound unavailable: ${this.streamTrouble}`];
    }
  }

  private fanBinary(m: StreamMessage): void {
    for (const h of this.binaryHandlers) { try { h(m); } catch { /* a listener must not break the receiver */ } }
  }

  /** Stream state for a status line / the UI. */
  streamStatus(): { running: boolean; trouble?: string; status?: ReturnType<C64UStreams["status"]> } {
    return this.streams ? { running: true, trouble: this.streamTrouble, status: this.streams.status() } : { running: false, trouble: this.streamTrouble };
  }

  /** Resolves when the device has answered both stream starts (tests, and a caller that wants the outcome). */
  streamsSettled(): Promise<unknown> { return this.streamTicket ?? Promise.resolve(); }

  private async openLink(): Promise<void> {
    if (this.link?.isOpen) return;
    this.link = new RpcLink(this.host, this.rpcPort, { token: this.token, client: this.client });
    this.link.onNotification((n) => this.onAppNotification(n));
    await this.link.open();
  }

  /** The held connection, reopened once if it dropped (the token is this holder's memory); a refusal says so in the device's words. */
  private async ensureLink(): Promise<RpcLink> {
    if (this.closed) throw new RpcLinkError(`C64 Ultimate ${this.host}: this process no longer holds the board`, "closed");
    if (!this.link || !this.link.isOpen) {
      this.connected = false;
      await this.openLink();
      this.connected = true;
    }
    return this.link!;
  }

  private onAppNotification(n: { method: string; params?: unknown }): void {
    // A state change we did not cause is the person's action at the machine: take it as truth.
    if (n.method === "debug/running") this.runState = "running";
    else if (APP_NOTIFICATIONS.includes(n.method)) this.runState = "paused";
    this.emit({ method: n.method, params: n.params });
  }

  private noteState(s: unknown): void {
    if (isObj(s) && typeof s.runState === "string") this.runState = s.runState;
    else if (isObj(s) && typeof s.paused === "boolean") this.runState = s.paused ? "paused" : "running";
  }

  /**
   * Let go of the board: stop the streams while the connection still stands, then close it (the
   * device then lets go of keys and streams it has). Returns at once; `closeAndWait` awaits it.
   */
  close(): void { void this.closeAndWait(); }

  closeAndWait(): Promise<void> {
    this.closed = true;
    this.connected = false;
    this.closing ??= (async () => {
      const pending = this.streamsStarting;
      if (pending) await pending.catch(() => undefined);
      const s = this.streams;
      this.streams = null;
      if (s) { try { await s.stopStreams(); } catch { /* the device is gone: the sockets are closed regardless */ } }
      this.link?.close();
      this.link = null;
      this.binaryHandlers.clear();
    })();
    return this.closing;
  }

  /** The process is ending: drop the socket now (synchronous) — the device lets go of keys and streams when it sees the connection end. */
  dropNow(): void {
    this.closed = true;
    this.connected = false;
    this.link?.terminate();
    this.link = null;
  }

  // ---- the tools' door ---------------------------------------------------------------------

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 60000): Promise<T> {
    if (!this.served) throw new BackendRefusal(`${method}: C64 Ultimate ${this.host} is not connected — select it with runtime_backend`);
    const route = routeOf(method, this.served);
    if (route.kind === "refuse") throw new BackendRefusal(refusalText(method, route));
    if (route.kind === "rpc") return (await this.rpc(method, params, timeoutMs)) as T;
    if (route.kind === "api") return (await this.doApiCall(params, timeoutMs)) as T;
    return (await this.hostMethod(method, params)) as T;
  }

  private async rpc(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    // Two verbs do something drastic when a parameter is missing.
    if (method === "debug/break_add" && !(typeof params.pc === "number" || typeof params.pc === "string")) {
      throw new BackendRefusal("debug/break_add: needs `pc` — without it the device adds a breakpoint at $0000. Nothing was sent.");
    }
    if (method === "debug/break_del") {
      const hasId = params.id !== undefined && params.id !== null;
      if (!hasId && params.all !== true) {
        throw new BackendRefusal("debug/break_del: needs `id` — the device deletes ALL breakpoints when it gets none. Pass all:true to mean exactly that. Nothing was sent.");
      }
      if (params.all !== undefined) { const { all: _all, ...rest } = params; params = rest; }
    }
    const link = await this.ensureLink();
    try {
      const r = await link.call(method, params, timeoutMs);
      if (method === "session/state" || method.startsWith("debug/") || (isObj(r) && typeof r.paused === "boolean")) this.noteState(r);
      // A system reset clears the device's stream enable: start again what was wanted (not waited for).
      if (method === "session/reset") this.streams?.rearm();
      return r;
    } catch (e) {
      if (e instanceof RpcError && e.code === -32601) throw new RpcError(`${e.message} (the device's own answer: this build does not serve it)`, e.code);
      throw e;
    }
  }

  /** The methods this host answers itself. */
  private async hostMethod(method: string, p: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "session/screenshot": return this.doScreenshot();
      case "session/frame_indices": return this.doFrameIndices();
      case "audio/start": return this.doAudioStart();
      case "audio/stop": return this.doAudioStop();
      case "media/list_paths": return this.doListPaths();
      case "media/browse": return this.doBrowse(p);
      case "media/recent": return this.doRecent();
      default: throw new BackendRefusal(`${method}: listed as a host-side method but has no handler — this is a bug in the routing table`);
    }
  }

  // ---- api/call: the verbs the device can express -----------------------------------------------

  private async doApiCall(params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const verb = String(params.method ?? "");
    const args = Array.isArray(params.args) ? params.args : [];
    if (!API_CALL_VERBS.includes(verb)) {
      throw new BackendRefusal(
        `api/call ${verb || "(no method)"}: not expressible on a C64 Ultimate — the device has no such verb. ` +
        `runtime_monitor speaks its monitor verbs (bk, n, z, ret, until, d, m …) instead`);
    }
    const sid = params.session_id;
    if (verb === "monitorRegisters") {
      const st = await this.rpc("session/state", { session_id: sid }, timeoutMs) as { cpu?: unknown };
      return st.cpu;
    }
    if (verb === "monitorMemory") {
      const start = Number(args[0]), end = Number(args[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || end < start || start < 0 || end > 0xffff) {
        throw new BackendRefusal(`api/call monitorMemory: needs start <= end within $0000-$FFFF, got ${JSON.stringify(args)}`);
      }
      const out: number[] = [];
      for (let a = start; a <= end; a += 32768) {
        const len = Math.min(32768, end - a + 1);
        const r = await this.rpc("session/read_memory", { session_id: sid, addr: a, length: len, lens: "cpu" }, timeoutMs) as { bytes?: number[] };
        out.push(...(r.bytes ?? []));
      }
      return out;
    }
    if (verb === "stepInto") {
      await this.rpc("debug/step", { session_id: sid, source: "llm" }, timeoutMs);
      return undefined;
    }
    return this.rpc("debug/state", { session_id: sid }, timeoutMs); // status
  }

  private resolvePath(p: string): string {
    return isAbsolute(p) ? p : resolve(this.projectDir ?? process.cwd(), p);
  }

  private readMedium(path: string): { abs: string; name: string; bytes: Uint8Array } {
    const abs = this.resolvePath(path);
    if (!existsSync(abs)) throw new BackendRefusal(`no such file: ${abs} — nothing was sent to the device`);
    return { abs, name: basename(abs), bytes: new Uint8Array(readFileSync(abs)) };
  }

  /** §4b — bytes reach the device only with a recorded green emulator pass. */
  private gate(name: string, bytes: Uint8Array, _path?: string): void {
    const refusal = gateRefusal({ name, bytes, projectDir: this.projectDir });
    if (refusal) throw new BackendRefusal(refusal);
  }

  private mediaFrom(p: Record<string, unknown>, what: string): { abs?: string; name: string; bytes: Uint8Array } {
    if (typeof p.bytes_b64 === "string") {
      return { name: typeof p.name === "string" && p.name ? p.name : "(uploaded bytes)", bytes: new Uint8Array(Buffer.from(p.bytes_b64, "base64")) };
    }
    const path = typeof p.path === "string" ? p.path : typeof p.prg_path === "string" ? p.prg_path : undefined;
    if (!path) throw new BackendRefusal(`${what}: needs a path (or bytes_b64)`);
    return this.readMedium(path);
  }

  private async doScreenshot(): Promise<unknown> {
    const frame = await this.frameSource.latest();
    if (!frame) {
      throw new BackendRefusal(
        `session/screenshot: no frame to give — ${this.frameSource.describe()}. The device serves no frame method; ` +
        `the picture of a C64 Ultimate is its UDP video stream, and a paused machine sends none.`);
    }
    const ageMs = Math.max(0, Date.now() - frame.receivedAt);
    const streamPaused = frame.extra?.streamPaused === true;
    const paused = this.runState === "paused" || streamPaused;
    return {
      dataUrl: `data:image/png;base64,${Buffer.from(frame.png).toString("base64")}`,
      width: frame.width,
      height: frame.height,
      ageMs,
      complete: frame.complete,
      ...(frame.extra ?? {}),
      ...(paused ? { note: `the machine is paused: this is the last complete frame received, ${ageMs} ms old` } : {}),
    };
  }

  private async doFrameIndices(): Promise<unknown> {
    if (!this.streams) {
      throw new BackendRefusal(`session/frame_indices: the device's video stream is not running here${this.streamTrouble ? ` (${this.streamTrouble})` : ""} — there is no frame to give`);
    }
    try { return this.streams.frameIndices(); }
    catch (e) { throw new BackendRefusal(`session/frame_indices: ${e instanceof Error ? e.message : String(e)}`); }
  }

  /** `audio/start`: the stream is the device's; the reply carries ITS rate so the player resamples from it. */
  private async doAudioStart(): Promise<unknown> {
    if (!this.streams) {
      throw new BackendRefusal(`audio/start: the device's audio stream is not running here${this.streamTrouble ? ` (${this.streamTrouble})` : ""} — it arrives over UDP, started when this process took the board`);
    }
    return { ok: true, ...this.streams.audioFormat(), source: "c64u-audio-stream" };
  }

  /** `audio/stop` ends the listener's playback; the device's stream stays owned by this backend for as long as it holds the board. */
  private async doAudioStop(): Promise<unknown> {
    return { ok: true };
  }

  // ---- host-side media lists (the picker's tree and "recent"): files of THIS machine, the device is not asked ----

  private doListPaths(): unknown {
    const project = this.projectDir ?? "";
    const root = process.env.C64RE_ROOT ?? "";
    const downloads = join(homedir(), "Downloads");
    const rows = [
      ...(root ? [{ label: "samples", path: join(root, "samples") }] : []),
      { label: "project", path: project },
      { label: "Downloads", path: downloads },
    ];
    return rows.map((r) => ({ ...r, exists: !!r.path && existsSync(r.path) }));
  }

  private doBrowse(p: Record<string, unknown>): unknown {
    const dir = typeof p.path === "string" ? p.path : "";
    if (!dir) throw new BackendRefusal("media/browse: missing path");
    let names: string[];
    try { names = readdirSync(dir); } catch (e) { throw new BackendRefusal(`media/browse: read_dir error: ${e instanceof Error ? e.message : String(e)}`); }
    const known = new Set([...DISK_KINDS, "crt", "prg"]);
    const entries: Array<Record<string, unknown>> = [];
    for (const name of names.sort((a, b) => a.localeCompare(b))) {
      if (name.startsWith(".")) continue;
      const abs = join(dir, name);
      let st; try { st = statSync(abs); } catch { continue; }
      if (st.isDirectory()) { entries.push({ name, path: abs, type: "dir", deferred: false }); continue; }
      const ext = extname(name).slice(1).toLowerCase();
      if (!known.has(ext)) continue;
      entries.push({ name, path: abs, type: ext, deferred: false, sizeBytes: st.size });
    }
    return { path: dir, entries };
  }

  private doRecent(): unknown {
    const out: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const r of this.recentMedia) {
      if (!existsSync(r.path) || seen.has(r.path)) continue;
      seen.add(r.path);
      out.push({ path: r.path, name: basename(r.path), type: r.type, mountedAt: r.mountedAt });
    }
    const known = new Set([...DISK_KINDS, "crt"]);
    const walk = (dir: string, depth: number) => {
      if (depth > 3 || out.length >= 100) return;
      let names: string[];
      try { names = readdirSync(dir).sort(); } catch { return; }
      for (const name of names) {
        if (name.startsWith(".") || name === "node_modules" || name === "knowledge") continue;
        const abs = join(dir, name);
        let st; try { st = statSync(abs); } catch { continue; }
        if (st.isDirectory()) { walk(abs, depth + 1); continue; }
        const ext = extname(name).slice(1).toLowerCase();
        if (!known.has(ext) || seen.has(abs)) continue;
        seen.add(abs);
        out.push({ path: abs, name: `${basename(dir)}/${name}`, type: ext });
      }
    };
    if (this.projectDir && existsSync(this.projectDir)) walk(this.projectDir, 0);
    return out.slice(0, 100);
  }
}
