// Spec 923 D7 — the holder serves its own browser: the TRX64 daemon's wire, answered from the board.
//
// Used when the workbench is the process that holds the C64 Ultimate: a WebSocket server on loopback that
// speaks the daemon's protocol — JSON-RPC 2.0 text frames, the same notifications, the binary A/V frames
// (`[type u8][seq u32 LE][payload]`, 0x01 VIC frame, 0x02 audio) — and answers it from the holder's
// `C64UBackend` (its one connection to the device). It serves the page and nothing else: the device is not
// reachable through it by any other process, and it never opens a connection of its own.
//
// Bound to 127.0.0.1; a handshake that carries an Origin must carry a loopback one.

import { createServer, type IncomingMessage, type Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { BackendRefusal, type C64UBackend } from "./c64u-backend.js";
import { RpcError } from "./rpc-link.js";
import type { BackendNotification } from "../runtime-methods.js";

/** The protocol epoch a client hard-checks; the daemon's own. */
export const HOLDER_RUNTIME_VERSION = "trx64-runtime/2";

/** A slow browser must not make the holder buffer without bound: video is latest-frame-wins. */
const VIDEO_BACKLOG_LIMIT = 4 * 1024 * 1024;
const AUDIO_BACKLOG_LIMIT = 1024 * 1024;

interface Client { ws: WebSocket; av: boolean; audio: boolean }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const LOOPBACK_ORIGIN = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** A browser page of another origin must not be able to drive the board: a handshake that carries an Origin must carry a loopback one. */
export function originAllowed(origin: string | undefined): boolean {
  if (!origin) return true; // a non-browser client sends none
  try { return LOOPBACK_ORIGIN.has(new URL(origin).hostname); } catch { return false; }
}

export class HolderServer {
  private http?: Server;
  private wss?: WebSocketServer;
  private readonly clients = new Set<Client>();
  private unsubs: Array<() => void> = [];
  private _port = 0;
  private stopping?: Promise<void>;

  constructor(private readonly backend: C64UBackend) {}

  get port(): number { return this._port; }
  get url(): string { return `ws://127.0.0.1:${this._port}`; }
  get clientCount(): number { return this.clients.size; }

  async start(): Promise<void> {
    this.http = createServer((_req, res) => {
      res.writeHead(426, { "Content-Type": "text/plain" });
      res.end("C64 Ultimate: this port speaks WebSocket JSON-RPC (the TRX64 daemon wire protocol)\n");
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
    this.http.on("upgrade", (req: IncomingMessage, socket, head) => {
      if (!originAllowed(req.headers.origin)) { socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); socket.destroy(); return; }
      this.wss!.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, req));
    });
    await new Promise<void>((resolve, reject) => {
      this.http!.once("error", reject);
      this.http!.listen(0, "127.0.0.1", () => { this._port = (this.http!.address() as { port: number }).port; resolve(); });
    });
    this.unsubs.push(this.backend.onNotification((n) => this.broadcast(n)));
    this.unsubs.push(this.backend.onBinary((m) => this.fanBinary(m.kind, m.data)));
  }

  stop(): Promise<void> {
    this.stopping ??= (async () => {
      for (const u of this.unsubs) { try { u(); } catch { /* */ } }
      this.unsubs = [];
      for (const c of this.clients) { try { c.ws.close(1001, "the C64 Ultimate was released"); } catch { /* */ } }
      this.clients.clear();
      this.wss?.close();
      await new Promise<void>((r) => { if (!this.http) return r(); this.http.close(() => r()); setTimeout(r, 500).unref?.(); });
    })();
    return this.stopping;
  }

  private broadcast(n: BackendNotification): void {
    const text = JSON.stringify({ jsonrpc: "2.0", method: n.method, params: n.params });
    for (const c of this.clients) { try { c.ws.send(text); } catch { /* the socket is closing */ } }
  }

  private fanBinary(kind: "video" | "audio", data: Uint8Array): void {
    for (const c of this.clients) {
      if (!c.av) continue;
      if (kind === "audio" && !c.audio) continue;
      if (c.ws.bufferedAmount > (kind === "video" ? VIDEO_BACKLOG_LIMIT : AUDIO_BACKLOG_LIMIT)) continue;
      try { c.ws.send(data, { binary: true }); } catch { /* the socket is closing */ }
    }
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const avOff = url.searchParams.get("av") === "0" || url.searchParams.get("av") === "false";
    const client: Client = { ws, av: !avOff, audio: false };
    this.clients.add(client);
    ws.on("close", () => { this.clients.delete(client); });
    ws.on("error", () => { this.clients.delete(client); });
    // A page that connects while the machine is paused gets no video (none is sent): give it the last picture and
    // whether the stream is paused, so it shows what there is and says so.
    if (client.av) {
      try {
        const paused = this.backend.pausedState();
        if (paused) ws.send(JSON.stringify({ jsonrpc: "2.0", method: "stream/paused", params: paused }));
        const last = this.backend.lastVideo();
        if (last) ws.send(last, { binary: true });
      } catch { /* the socket is closing */ }
    }
    ws.on("message", (data, isBinary) => { if (!isBinary) void this.onMessage(client, data.toString()); });
  }

  private async onMessage(client: Client, text: string): Promise<void> {
    const reply = (obj: unknown) => { try { client.ws.send(JSON.stringify(obj)); } catch { /* the socket is closing */ } };
    let m: { id?: number | string | null; method?: unknown; params?: unknown };
    try { m = JSON.parse(text); } catch { reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); return; }
    if (!m || typeof m !== "object" || typeof m.method !== "string") {
      reply({ jsonrpc: "2.0", id: (m as { id?: unknown } | null)?.id ?? null, error: { code: -32600, message: "invalid request: a JSON-RPC call needs a string `method`" } });
      return;
    }
    if (m.id === undefined) return; // a notification from the client: nothing to answer
    const params = isObj(m.params) ? m.params : {};
    try {
      const result = m.method === "ping" ? await this.pingResult() : await this.call(client, m.method, params);
      reply({ jsonrpc: "2.0", id: m.id, result: result ?? null });
    } catch (e) {
      const code = e instanceof RpcError ? e.code : e instanceof BackendRefusal ? -32601 : -32603;
      reply({ jsonrpc: "2.0", id: m.id, error: { code, message: e instanceof Error ? e.message : String(e) } });
    }
  }

  private async call(client: Client, method: string, params: Record<string, unknown>): Promise<unknown> {
    const result = await this.backend.call(method, params);
    if (method === "audio/start") client.audio = true;
    else if (method === "audio/stop") client.audio = false;
    return result;
  }

  private async pingResult(): Promise<Record<string, unknown>> {
    const identity = await this.backend.describe();
    return { runtime_version: HOLDER_RUNTIME_VERSION, version: "c64re workbench", backend: "c64u", project: null, device: identity.device ?? {}, label: identity.label };
  }
}

// ---- one server per held backend ------------------------------------------------------------------

let current: { backend: C64UBackend; server: HolderServer; ready: Promise<HolderServer> } | undefined;

/** The WS URL of the browser door for this held backend; started on first ask, stopped when the backend lets go. */
export async function holderUrlFor(backend: C64UBackend): Promise<string> {
  if (!current || current.backend !== backend) {
    void stopHolderServer();
    const server = new HolderServer(backend);
    const ready = server.start().then(() => server);
    current = { backend, server, ready };
    backend.onClosed(() => { if (current?.backend === backend) void stopHolderServer(); });
  }
  return (await current.ready).url;
}

export async function stopHolderServer(): Promise<void> {
  const c = current;
  current = undefined;
  if (c) { try { await (await c.ready).stop(); } catch { /* it never started */ } }
}
