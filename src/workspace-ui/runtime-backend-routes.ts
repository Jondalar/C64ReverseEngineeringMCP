// Spec 923 D7 — the workbench's door to the runtime backend.
//
// The browser reaches the runtime DIRECTLY: `/api/config` names the WS endpoint — the emulator daemon's, or,
// when this workbench holds a C64 Ultimate, the WS of this process that serves the board's picture on the
// daemon's wire (holder-server.ts). This server proxies nothing for the page; it knows which endpoint is the
// selection, and offers the selection's API:
//
//   GET  /api/runtime/backend              which backend is active, who holds it, which URL the page connects to
//   GET|POST /api/runtime/devices          probe named hosts (nothing is scanned for; only on the human's ask)
//   POST /api/runtime/backend/select       choose emulator | c64u (asks first: 409 until `confirmed`)
//
// The selection is the MACHINE's (backend.ts: one file every C64RE process follows). A C64 Ultimate is HELD by
// the process that selected it: this server holds it only when it ran the select, and answers "held by …"
// otherwise, without opening a connection. The device's token is optional in the select body: C64RE asks the device for it itself the
// first time and keeps it per board in the state directory (backend.ts) — never in a reply, never in a log.

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  activeBackend, activeIdentity, currentSelection, heldBackend, heldText, listDevices, selectBackend,
  type BackendIdentity, type DeviceRow,
} from "../runtime/backend.js";
import { holderUrlFor, stopHolderServer } from "../runtime/c64u/holder-server.js";

// ---- HTTP routes -----------------------------------------------------------------------------------

export interface RouteContext {
  projectDir: string;
  /** The emulator's WS as `/api/config` has always named it. */
  emulatorWsUrl: string;
}

const MAX_BODY = 64 * 1024;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const type = String(req.headers["content-type"] ?? "");
    if (req.method === "POST" && !type.includes("application/json")) {
      reject(Object.assign(new Error("send application/json"), { status: 415 }));
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (chunks.length === 0) { resolve({}); return; }
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});
      } catch { reject(Object.assign(new Error("body is not JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) ? v : undefined);

/** A device address as the UI types it: a host name or IPv4/IPv6-less address, with no scheme, path or port. */
function validHost(h: string | undefined): h is string { return !!h && /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(h); }

/**
 * The endpoint a page connects to for the runtime: the emulator's, as it always was. A C64 Ultimate is held by
 * one process: when this workbench holds it, its browser gets the board's picture on a WS of this process
 * (the TRX64 wire, answered from the held connection); otherwise the page gets the reason — who holds it, or
 * that nobody does — instead of an address.
 */
export async function runtimeUrlFor(ctx: Pick<RouteContext, "emulatorWsUrl">): Promise<{ kind: "emulator" | "c64u"; runtimeWsUrl: string; key: string; error?: string; seq?: number; by?: string }> {
  const sel = currentSelection();
  if (sel.kind === "emulator") { void stopHolderServer(); return { kind: "emulator", runtimeWsUrl: ctx.emulatorWsUrl, key: sel.key, error: sel.error, seq: sel.seq, by: sel.by }; }
  const backend = sel.holder === "this" ? heldBackend() : undefined;
  if (backend) {
    try { return { kind: "c64u", runtimeWsUrl: await holderUrlFor(backend), key: sel.key, seq: sel.seq, by: sel.by }; }
    catch (e) { return { kind: "c64u", runtimeWsUrl: "", key: sel.key, error: `C64 Ultimate ${sel.host}: this workbench holds it but could not open its browser door: ${e instanceof Error ? e.message : String(e)}`, seq: sel.seq, by: sel.by }; }
  }
  void stopHolderServer();
  const error = sel.holder === "other" && sel.heldBy
    ? heldText(sel.heldBy)
    : `C64 Ultimate ${sel.host} is selected, not held — select it here (host, port, token) to take it`;
  return { kind: "c64u", runtimeWsUrl: "", key: sel.key, error, seq: sel.seq, by: sel.by };
}

/** Who holds the selected board, for the selector: this workbench, another process (with since), nobody (then "take" is offered). */
function holderView(): Record<string, unknown> | undefined {
  const sel = currentSelection();
  if (sel.kind !== "c64u") return undefined;
  const base = { host: sel.host, rpcPort: sel.rpcPort };
  if (sel.holder === "other" && sel.heldBy) return { ...base, state: "other", heldBy: sel.heldBy, text: heldText(sel.heldBy), canTake: false };
  if (sel.holder === "this") return { ...base, state: "this", canTake: false };
  return { ...base, state: "none", text: `C64 Ultimate ${sel.host} is selected, not held`, canTake: true };
}

let viewCache: { key: string; at: number; identity?: BackendIdentity } | undefined;

async function backendView(ctx: RouteContext): Promise<Record<string, unknown>> {
  const u = await runtimeUrlFor(ctx);
  if (!viewCache || viewCache.key !== u.key || Date.now() - viewCache.at > 3000) {
    let identity: BackendIdentity | undefined;
    try { identity = await activeIdentity(); } catch { identity = undefined; }
    viewCache = { key: u.key, at: Date.now(), identity };
  }
  return {
    kind: u.kind,
    runtimeWsUrl: u.runtimeWsUrl,
    emulatorWsUrl: ctx.emulatorWsUrl,
    identity: viewCache.identity,
    selection: { key: u.key, seq: u.seq, by: u.by },
    holder: holderView(),
    ...(u.error ? { envError: u.error } : {}),
  };
}

function sameTarget(spec: { kind: "emulator" } | { kind: "c64u"; host: string; rpcPort: number }): boolean {
  const sel = currentSelection();
  if (spec.kind === "emulator") return sel.kind === "emulator";
  return sel.kind === "c64u" && sel.host === spec.host && sel.rpcPort === spec.rpcPort;
}

async function listRows(body: Record<string, unknown>): Promise<DeviceRow[]> {
  const hosts = (Array.isArray(body.hosts) ? body.hosts : typeof body.hosts === "string" ? body.hosts.split(",") : [])
    .map((h) => String(h).trim()).filter(Boolean)
    .map((h) => { const m = /^([^:]+)(?::(\d+))?$/.exec(h); return m ? { host: m[1]!, rpcPort: m[2] ? Number(m[2]) : undefined } : { host: h }; })
    .filter((h) => validHost(h.host));
  const host = str(body.host);
  if (validHost(host) && !hosts.some((h) => h.host === host)) hosts.push({ host, rpcPort: num(body.rpcPort ?? body.rpc_port) });
  return listDevices({ hosts });
}

/** Handle `/api/runtime/...`. Returns true when the request was one of ours (the response is then in flight). */
export function handleRuntimeBackendRoute(req: IncomingMessage, res: ServerResponse, url: URL, ctx: RouteContext): boolean {
  const p = url.pathname;
  if (!p.startsWith("/api/runtime/backend") && p !== "/api/runtime/devices") return false;

  const fail = (e: unknown, dflt = 502) => {
    const status = (e as { status?: number })?.status ?? dflt;
    sendJson(res, status, { error: e instanceof Error ? e.message : String(e) });
  };

  void (async () => {
    try {
      if (p === "/api/runtime/backend" && req.method === "GET") { sendJson(res, 200, await backendView(ctx)); return; }

      if (p === "/api/runtime/devices" && (req.method === "GET" || req.method === "POST")) {
        const body = req.method === "POST" ? await readJsonBody(req)
          : Object.fromEntries(url.searchParams);
        const active = await activeIdentity().catch(() => undefined);
        sendJson(res, 200, {
          active: active ? { kind: active.kind, label: active.label, host: active.device?.host } : undefined,
          emulator: { label: "TRX64 (emulator)", selectable: true, reason: "the default; sandboxes, reels and scenario runs always use it" },
          devices: await listRows(body),
        });
        return;
      }

      if (p === "/api/runtime/backend/select" && req.method === "POST") {
        const body = await readJsonBody(req);
        const which = str(body.backend);
        if (which !== "emulator" && which !== "c64u") { sendJson(res, 400, { error: "backend must be \"emulator\" or \"c64u\"" }); return; }
        let spec: { kind: "emulator" } | { kind: "c64u"; host: string; rpcPort: number };
        if (which === "emulator") spec = { kind: "emulator" };
        else {
          const host = str(body.host);
          if (!validHost(host)) { sendJson(res, 400, { error: "a C64 Ultimate needs `host` (an address or host name, without scheme or port)" }); return; }
          spec = { kind: "c64u", host, rpcPort: num(body.rpcPort ?? body.rpc_port) ?? 4312 };
        }
        if (!sameTarget(spec) && body.confirmed !== true) {
          const from = await activeIdentity().catch(() => undefined);
          sendJson(res, 409, {
            needsConfirm: true,
            from: from?.label ?? "the current runtime",
            to: spec.kind === "emulator" ? "TRX64 (emulator)" : `C64 Ultimate ${spec.host}`,
            error: "switching changes the machine: what is on screen is another machine's — send confirmed:true to switch",
          });
          return;
        }
        let r;
        try {
          r = await selectBackend(spec.kind === "emulator" ? { kind: "emulator" } : { kind: "c64u", host: spec.host, rpcPort: spec.rpcPort }, {
            token: str(body.token),
            streamHost: validHost(str(body.streamHost ?? body.stream_host)) ? str(body.streamHost ?? body.stream_host) : undefined,
            paused: body.paused === true,
            projectDir: ctx.projectDir,
          });
        } catch (e) { fail(e, 502); return; }
        viewCache = undefined;
        const view = await backendView(ctx);
        sendJson(res, 200, { ok: true, notes: r.notes, ...view });
        return;
      }

      if (p === "/api/runtime/backend/start-monitor") {
        sendJson(res, 410, { error: "there is nothing to start: a C64 Ultimate's monitor runs with its core; select it with its token" });
        return;
      }

      sendJson(res, 405, { error: `${req.method} ${p}: not a runtime backend route` });
    } catch (e) { fail(e, 400); }
  })();
  return true;
}
