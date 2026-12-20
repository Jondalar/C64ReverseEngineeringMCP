// Spec 923 P1 — the ONE runtime WebSocket to a C64 Ultimate (trx64u), held by the process that selected it.
//
// The device serves exactly one RPC connection (a second is refused with -32001 naming the holder, and
// close 1013). The URL carries the token and the client name: `ws://<host>:<port>/?av=0&t=<token>&client=<name>`.
// Every refusal code of the device's contract has its own sentence (`describeRpcFailure`); the link
// never retries around a refusal.

import { hostname as osHostname } from "node:os";
import { WebSocket } from "ws";

export type RpcNotification = { method: string; params?: unknown };

/** The connection could not be had. `kind` says which story it is; `code` is the device's, when it gave one. */
export class RpcLinkError extends Error {
  constructor(message: string, readonly kind: "gone" | "refused" | "unreachable" | "timeout" | "closed", readonly code?: number) { super(message); this.name = "RpcLinkError"; }
}

/** A JSON-RPC error answer, code kept: -32601 is how an older build says "not served". */
export class RpcError extends Error {
  constructor(message: string, readonly code: number) { super(message); this.name = "RpcError"; }
}

/** The device cuts a `client=` name at 31 characters. */
export const CLIENT_NAME_MAX = 31;

/** `c64re-mcp-<pid>@<hostname>` (or `c64re-ui-…` for the workbench), cut to what the device keeps. */
export function clientName(role: "mcp" | "ui", pid: number = process.pid, host: string = osHostname()): string {
  return `c64re-${role}-${pid}@${host}`.slice(0, CLIENT_NAME_MAX);
}

/** The runtime socket's URL. No token configured → no `t=`. */
export function rpcUrl(host: string, port: number, token: string | undefined, client: string): string {
  const q = ["av=0"];
  if (token) q.push(`t=${encodeURIComponent(token)}`);
  q.push(`client=${encodeURIComponent(client.slice(0, CLIENT_NAME_MAX))}`);
  return `ws://${host}:${port}/?${q.join("&")}`;
}

const TOKEN_SOURCE = "the token is the one of the device's UI service (its settings page); pass it as token= with runtime_backend select";

/** One readable sentence for a device refusal. `method` is absent for a handshake refusal. -32601 and codes the contract does not name keep the device's own words. */
export function describeRpcFailure(host: string, code: number, message: string, method?: string): string {
  const who = `C64 Ultimate ${host}`;
  const m = method ? `${method}: ` : "";
  switch (code) {
    case -32001: return `${who} is held by another client — the device says: ${message}`;
    case -32010: return `${who} needs its token and none was given — ${TOKEN_SOURCE} (the device says: ${message})`;
    case -32011: return `${who} refused the token — ${TOKEN_SOURCE} (the device says: ${message})`;
    case -32012: return `${m}the device needs the token for this method and this connection holds none it accepts — select again with token= (${message})`;
    case -32013: return `${m}the device refused it: ${message}`;
    case -32014: return `${m}the device has no memory for it: ${message}`;
    case -32015: return `${m}not possible right now on the device: ${message}`;
    default: return message;
  }
}

export interface RpcLinkOptions {
  /** The device's token; kept in this object's memory, put in the URL, never logged or written. */
  token?: string;
  /** The `client=` name; default `c64re-mcp-<pid>@<hostname>`. */
  client?: string;
}

export class RpcLink {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly handlers = new Set<(n: RpcNotification) => void>();
  private readonly dropHandlers = new Set<(reason: string, code?: number) => void>();
  /** Set when the device refused us (held board, token) or told us why it closed. */
  private refusal: RpcLinkError | undefined;
  private closedLocally = false;

  readonly client: string;
  private readonly token: string | undefined;

  constructor(readonly host: string, readonly port: number, opts: RpcLinkOptions = {}) {
    this.token = opts.token || undefined;
    this.client = (opts.client ?? clientName("mcp")).slice(0, CLIENT_NAME_MAX);
  }

  /** This host's address of the connection to the board: what the board can reach (the `ip` of stream/start). */
  get localAddress(): string | undefined {
    const a = (this.ws as unknown as { _socket?: { localAddress?: string } } | null)?._socket?.localAddress;
    return a ? a.replace(/^::ffff:/, "") : undefined;
  }

  get isOpen(): boolean { return !!this.ws && this.ws.readyState === WebSocket.OPEN; }

  onNotification(h: (n: RpcNotification) => void): () => void {
    this.handlers.add(h);
    return () => { this.handlers.delete(h); };
  }

  /** Called once when the device ends a connection this side did not close (gate, keep-alive timeout, power off): `reason` is said in the device's words. */
  onDropped(h: (reason: string, code?: number) => void): () => void {
    this.dropHandlers.add(h);
    return () => { this.dropHandlers.delete(h); };
  }

  /** Open the connection. Rejects with RpcLinkError naming what the device answered. */
  async open(timeoutMs = 4000): Promise<void> {
    if (this.isOpen) return;
    this.refusal = undefined;
    this.closedLocally = false;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(rpcUrl(this.host, this.port, this.token, this.client), { handshakeTimeout: timeoutMs });
      const timer = setTimeout(() => { ws.terminate(); reject(new RpcLinkError(`C64 Ultimate ${this.host}: no answer on the app port ${this.port} within ${timeoutMs} ms`, "timeout")); }, timeoutMs + 500);
      ws.once("unexpected-response", (_req, res) => {
        clearTimeout(timer);
        let body = "";
        res.on("data", (c: Buffer) => { body += c.toString("utf8"); });
        res.on("end", () => reject(new RpcLinkError(
          `C64 Ultimate ${this.host}: port ${this.port} answered HTTP ${res.statusCode}${body.trim() ? `: ${body.trim()}` : ""}`, "refused")));
        res.on("error", () => reject(new RpcLinkError(`C64 Ultimate ${this.host}: port ${this.port} answered HTTP ${res.statusCode}`, "refused")));
      });
      ws.once("error", (e: Error & { code?: string }) => {
        clearTimeout(timer);
        const refused = e.code === "ECONNREFUSED";
        reject(new RpcLinkError(
          refused ? this.goneMessage() : `C64 Ultimate ${this.host} unreachable on the app port ${this.port}: ${e.message}`,
          refused ? "gone" : "unreachable"));
      });
      ws.once("open", () => {
        clearTimeout(timer);
        ws.removeAllListeners("error");
        ws.on("message", (data) => this.onMessage(data.toString()));
        ws.on("close", (code, reason) => this.onClose(code, reason.toString()));
        ws.on("error", () => { /* surfaced through close / pending */ });
        this.ws = ws;
        resolve();
      });
    });
  }

  goneMessage(): string {
    return `C64 Ultimate ${this.host}: nothing answers on the runtime port ${this.port} — is the board on and its core running?`;
  }

  private onMessage(raw: string): void {
    let m: { id?: number | null; result?: unknown; error?: { code?: number; message?: string }; method?: string; params?: unknown };
    try { m = JSON.parse(raw); } catch { return; }
    if (m.id == null) {
      if (m.error) { // an unsolicited error is the device refusing the connection (held board, token)
        const code = m.error.code ?? -32603;
        this.refusal = new RpcLinkError(describeRpcFailure(this.host, code, m.error.message ?? JSON.stringify(m.error)), "refused", code);
        return;
      }
      if (typeof m.method === "string") for (const h of this.handlers) { try { h({ method: m.method, params: m.params }); } catch { /* a listener must not break the link */ } }
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (m.error) {
      const code = m.error.code ?? -32603;
      p.reject(new RpcError(describeRpcFailure(this.host, code, m.error.message ?? JSON.stringify(m.error), p.method), code));
    }
    else p.resolve(m.result);
  }

  private onClose(code: number, reason_: string): void {
    this.ws = null;
    if (!this.refusal && (code === 1013 || code === 1008) && reason_) {
      this.refusal = new RpcLinkError(describeRpcFailure(this.host, code === 1013 ? -32001 : -32010, reason_), "refused", code === 1013 ? -32001 : undefined);
    }
    const err = this.closedLocally
      ? new RpcLinkError("the connection to the C64 Ultimate was closed here", "closed")
      : this.refusal ?? new RpcLinkError(this.goneMessage(), "gone");
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
    if (!this.closedLocally) {
      let reason: string;
      if (this.refusal?.code === -32012) reason = `C64 Ultimate ${this.host}: the board now wants its token — select again with the token from the device's UI service`;
      else reason = this.refusal?.message ?? `C64 Ultimate ${this.host}: the device closed the connection (${code}${reason_ ? `: ${reason_}` : ""})`;
      for (const h of this.dropHandlers) { try { h(reason, this.refusal?.code); } catch { /* a listener must not break the link */ } }
    }
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 60000): Promise<T> {
    if (!this.isOpen) throw this.refusal ?? new RpcLinkError(this.goneMessage(), "gone");
    const ws = this.ws!;
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcLinkError(`C64 Ultimate ${this.host}: ${method} did not answer within ${timeoutMs} ms (a pending run carries a deadline; debug/pause ends it)`, "timeout"));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v as T); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try { ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); }
      catch (e) { this.pending.delete(id); clearTimeout(timer); reject(new RpcLinkError(`${this.goneMessage()} (${e instanceof Error ? e.message : String(e)})`, "gone")); }
    });
  }

  /** Destroy the socket now, without a close frame and without waiting (a process that is ending). */
  terminate(): void {
    this.closedLocally = true;
    try { this.ws?.terminate(); } catch { /* going away */ }
    this.ws = null;
  }

  close(): void { void this.closeAndWait(0); }

  /**
   * Close the connection and wait until the device has answered the close (its close frame, or the socket
   * ending), bounded by `timeoutMs`: the device frees its one slot only once it has processed the close, so
   * an immediate re-select would be refused with our own name. Returns true when the device's end was seen.
   */
  closeAndWait(timeoutMs = 2000): Promise<boolean> {
    this.closedLocally = true;
    const ws = this.ws;
    this.ws = null;
    for (const { reject } of this.pending.values()) reject(new RpcLinkError("the connection to the C64 Ultimate was closed here", "closed"));
    this.pending.clear();
    if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (seen: boolean) => { if (timer) clearTimeout(timer); resolve(seen); };
      ws.once("close", () => done(true));
      try { ws.close(1000); } catch { done(false); return; }
      if (timeoutMs <= 0) { done(false); return; }
      timer = setTimeout(() => { try { ws.terminate(); } catch { /* going away */ } done(false); }, timeoutMs);
    });
  }
}
