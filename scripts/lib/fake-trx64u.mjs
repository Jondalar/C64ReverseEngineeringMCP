// Spec 923 — a fake trx64u: the board's runtime socket (TRX64-Ultimate U46 §3), in this process.
//
// A WebSocket JSON-RPC 2.0 server on 127.0.0.1 and a port the OS chose. Nothing here reaches a real
// board, the LAN, port 4312 or any daemon this script did not start.
//
//   handshake (§3.1)   `?av=0&t=<token>&client=<name>`. A token configured → no `t=` is -32010 and a wrong
//                      one -32011, both id null + close 1008, and the refused client does not hold the board.
//                      ONE connection: a second gets id null -32001 "port N is held by <client> (<addr>) …",
//                      close 1013 with the same reason. `client=` is cut to 31 characters and anything
//                      outside A-Za-z0-9._- becomes `_`, as the device does.
//   codes (§3.8)       -32012 a gated method on a connection without an accepted token (`gateAfterConnect`),
//                      -32013 refused, -32014 no memory, -32015 not now — a row throws `fail(code, message)`.
//   ping (§3.9)        runtime_version, backend, version, build, capabilities {methods, notifications} (the
//                      table's keys, minus `omit`), device, limits.
//   methods (§3.2-3.7) one table row each, answering the documented shape; every call is recorded.
//
// The table is data: `rows` below, overridable per test (`rows: { "session/type": (p) => … }`), and phase 2
// extends it (uploads, streams) without a new server.

import { createHash } from "node:crypto";
import { WebSocketServer } from "ws";

export const fail = (code, message) => Object.assign(new Error(message), { rpcCode: code });

const sanitizeClient = (c) => (c ?? "").slice(0, 31).replace(/[^A-Za-z0-9._-]/g, "_");

/** The device's default method table: name → { gated?, run(params, ctx) }. */
function defaultRows(state) {
  const paused = () => state.paused;
  const withPc = (o) => ({ ...o, paused: paused(), pc: state.pc });
  return {
    // debug / session (the monitor)
    "session/state": { run: () => ({ cpu: { pc: state.pc, a: 0, x: 0, y: 0, sp: 0xff, flags: 0x20 }, runState: state.paused ? "paused" : "running" }) },
    "session/read_memory": { run: (p) => ({ bytes: Array.from({ length: Number(p.length ?? 1) }, (_, i) => (Number(p.addr ?? 0) + i) & 0xff) }) },
    "debug/state": { run: () => ({ runState: state.paused ? "paused" : "running", ...(state.paused ? { stop: { reason: "pause" } } : {}) }) },
    "debug/pause": { gated: true, run: () => { state.paused = true; return { runState: "paused" }; } },
    "debug/continue": { gated: true, run: () => { state.paused = false; return { runState: "running" }; } },
    "debug/step": { gated: true, run: () => ({ runState: "paused", pc: ++state.pc }) },
    "debug/break_add": { gated: true, run: (p) => ({ id: 1, pc: p.pc }) },
    "debug/break_del": { gated: true, run: () => ({ ok: true }) },
    "debug/break_list": { run: () => ({ breakpoints: [] }) },
    "monitor/exec": { gated: true, run: (p) => ({ output: `ok ${p.command ?? ""}` }) },
    "checkpoint/list": { run: () => ({ checkpoints: [] }) },
    // input (§3.2)
    "session/type": { gated: true, run: (p) => ({ c64Cycles: 0, queued: String(p.text ?? "").length }) },
    "session/key_down": { gated: true, run: (p) => ({ ok: true, pressed: [p.key] }) },
    "session/key_up": { gated: true, run: () => ({ ok: true, pressed: [] }) },
    "session/release_keys": { gated: true, run: () => ({ ok: true }) },
    "session/joystick_set": { gated: true, run: () => ({ ok: true }) },
    "session/joystick_clear": { gated: true, run: () => ({ ok: true }) },
    // media and programs (§3.3)
    "media/mount": { gated: true, run: (p) => withPc({ mountedPath: p.path, type: "d64", slot: p.unit ?? 8, sha256: "0".repeat(64) }) },
    "media/unmount": { gated: true, run: () => withPc({ ok: true }) },
    "runtime/run_prg": { gated: true, run: (p) => {
      if (typeof p.bytes_b64 === "string") throw fail(-32602, "bytes_b64: upload it first (upload/begin, upload/chunk, upload/end)");
      return { loadAddress: 0x0801, action: "BASIC RUN" };
    } },
    "session/load_prg": { gated: true, run: (p) => ({ loadAddress: 0x0801, endAddress: 0x0900, bytesLoaded: 256, reset: true, prg_path: p.prg_path }) },
    // drives and machine (§3.4, §3.5)
    "session/drive_status": { run: (p) => withPc({ device: Number(p.unit ?? 8), powered: true, type: "1541", busId: 8, disk: null, kinds: ["d64", "g64"] }) },
    "session/drive_power": { gated: true, run: (p) => ({ device: Number(p.unit ?? 8), powered: p.on !== false }) },
    "session/drive_reset": { gated: true, run: (p) => ({ device: Number(p.unit ?? 8) }) },
    "session/reset": { gated: true, run: (p) => ({ mode: p.mode ?? "cold", c64Cycles: 0, pc: state.pc }) },
    "session/power": { gated: true, run: (p) => {
      if (p.op === "on") throw fail(-32013, "the board cannot switch itself on");
      return { op: p.op, powered: false };
    } },
    // streams (§3.7)
    "stream/start": { gated: true, run: (p) => {
      if (!p.ip) throw fail(-32602, "stream/start: ip is required");
      state.streams[p.kind] = `${p.ip}:${p.port}`;
      return { kind: p.kind, dest: `${p.ip}:${p.port}`, message: "started" };
    } },
    "stream/stop": { gated: true, run: (p) => { delete state.streams[p.kind]; return { kind: p.kind, stopped: true }; } },
    // uploads (§3.10)
    "upload/begin": { gated: true, run: (p) => {
      if (state.upload) throw fail(-32013, `an upload is open already: end or abort u${state.upload.id}`);
      const id = ++state.uploads;
      state.upload = { id, name: p.name, size: p.size, sha256: p.sha256, got: [], received: 0 };
      return { id, max_chunk: state.limits.max_chunk };
    } },
    "upload/chunk": { gated: true, run: (p) => {
      const u = state.upload;
      if (!u || u.id !== p.id) throw fail(-32602, "upload/chunk: unknown id");
      if (p.offset !== u.received) throw fail(-32602, `upload/chunk: offset ${p.offset} is not the ${u.received} bytes received so far`);
      const buf = Buffer.from(String(p.data_b64), "base64");
      if (buf.length > state.limits.max_chunk) throw fail(-32602, "upload/chunk: more than max_chunk");
      u.got.push(buf); u.received += buf.length;
      return { received: u.received };
    } },
    "upload/end": { gated: true, run: (p) => {
      const u = state.upload;
      if (!u || u.id !== p.id) throw fail(-32602, "upload/end: unknown id");
      state.upload = null;
      const all = Buffer.concat(u.got);
      if (all.length !== u.size) throw fail(-32602, "upload/end: fewer bytes than size");
      const sha = createHash("sha256").update(all).digest("hex");
      if (sha !== u.sha256) throw fail(-32013, "upload/end: the hash is not sha256");
      const path = `/SD/cores/trx64u/c64re/${u.id}-${u.name}`;
      state.files.set(path, all);
      return { path, size: all.length, sha256: sha };
    } },
    "upload/abort": { gated: true, run: (p) => { if (!state.upload || state.upload.id !== p.id) throw fail(-32602, "upload/abort: unknown id"); state.upload = null; return { ok: true }; } },
  };
}

/**
 * @param {object} [o]
 * @param {string}   [o.token]            configured → the gate is on: a connection needs `t=<token>`
 * @param {string[]} [o.omit]             method names left out of the table (and so of `ping`)
 * @param {Record<string, any>} [o.rows]  extra / replacement table rows ({ run, gated })
 * @param {object}   [o.device]           ping.device
 * @param {object}   [o.limits]           ping.limits
 * @param {object}   [o.pingOverride]     fields merged over the ping answer (a wrong epoch, a wrong backend…)
 * @param {boolean}  [o.paused]           the machine starts paused (the monitor does)
 * @param {boolean}  [o.gateAfterConnect] a gated method answers -32012 on every connection (the gate came on after its upgrade)
 */
export async function startFakeTrx64u(o = {}) {
  const state = {
    paused: o.paused ?? true, pc: 0xe5cd, streams: {}, uploads: 0, upload: null, files: new Map(),
    limits: { max_upload: 8454144, max_chunk: 11904, ...(o.limits ?? {}) },
  };
  const rows = { ...defaultRows(state), ...(o.rows ?? {}) };
  for (const n of o.omit ?? []) delete rows[n];
  const device = o.device ?? {
    product: "C64 Ultimate", core: "TRX64U", core_version: "0.4.3-dev+fake", firmware_version: "0.3.4-dev+fake", firmware_git: "fake000",
    video: { model: "pal", cyclesPerFrame: 19656, canvas: { width: 384, height: 272 } },
  };

  /** every connection attempt, in order */
  const connections = [];
  /** every method call that reached the table, in order: { method, params, client } */
  const calls = [];
  let holder = null; // { ws, client }
  let nextPeer = 50000;

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => wss.once("listening", r));
  const port = wss.address().port;

  const send = (ws, obj) => { try { ws.send(JSON.stringify(obj)); } catch { /* closing */ } };
  const refuse = (ws, code, message, closeCode, extra = {}) => {
    send(ws, { jsonrpc: "2.0", id: null, error: { code, message, ...extra } });
    try { ws.close(closeCode, message.slice(0, 123)); } catch { /* closing */ }
  };

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url ?? "/", "http://x");
    const t = url.searchParams.get("t") ?? "";
    const client = sanitizeClient(url.searchParams.get("client") ?? "");
    const peer = `127.0.0.1:${nextPeer++}`;
    const conn = { client, rawUrl: req.url, hasToken: !!t, token: t, outcome: "", peer };
    connections.push(conn);

    if (o.token) {
      if (!t) { conn.outcome = "-32010"; return refuse(ws, -32010, "token missing: connect with t=<token> (the UI service's token)", 1008); }
      if (t !== o.token) { conn.outcome = "-32011"; return refuse(ws, -32011, "token refused: t= is not the UI service's token", 1008); }
    }
    if (holder) {
      conn.outcome = "-32001";
      const reason = `port 4312 is held by ${holder.client || holder.peer}${holder.client ? ` (${holder.peer})` : ""} (trxmon serves one RPC connection at a time)`;
      return refuse(ws, -32001, reason, 1013, { data: { port: 4312 } });
    }
    conn.outcome = "held";
    holder = { ws, client, peer };
    ws.on("close", () => {
      if (holder?.ws === ws) { holder = null; state.streams = {}; state.upload = null; conn.closedAt = Date.now(); }
    });
    ws.on("message", (data) => {
      let m;
      try { m = JSON.parse(String(data)); } catch { return send(ws, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
      if (typeof m.method !== "string") return;
      const reply = (r) => send(ws, { jsonrpc: "2.0", id: m.id, ...r });
      const params = m.params && typeof m.params === "object" ? m.params : {};
      if (m.method === "ping") {
        calls.push({ method: "ping", params, client });
        return reply({ result: {
          runtime_version: "trx64-runtime/2", backend: "c64u", version: "trxmon fake", project: null,
          build: { trxmon_git: "fake", firmware_git: "fake000", firmware_version: "0.3.4-dev+fake" },
          capabilities: { methods: ["ping", ...Object.keys(rows)], notifications: ["debug/running", "debug/paused", "debug/stopped", "debug/breakpoint_hit"] },
          device, limits: state.limits, ...(o.pingOverride ?? {}),
        } });
      }
      calls.push({ method: m.method, params, client });
      const row = rows[m.method];
      if (!row) return reply({ error: { code: -32601, message: `unknown method: ${m.method}` } });
      if (row.gated && o.gateAfterConnect) return reply({ error: { code: -32012, message: `${m.method}: needs the token` } });
      try { reply({ result: row.run(params, { client, state }) ?? null }); }
      catch (e) { reply({ error: { code: e.rpcCode ?? -32603, message: e.message } }); }
    });
  });

  return {
    port, state, rows, connections, calls,
    /** the connections that were refused with this code, or all that held the board */
    count: (outcome) => connections.filter((c) => c.outcome === outcome).length,
    get holder() { return holder ? { client: holder.client, peer: holder.peer } : null; },
    /** drop the holder's connection from the device's side */
    dropHolder() { try { holder?.ws.terminate(); } catch { /* gone */ } },
    callsOf: (method) => calls.filter((c) => c.method === method),
    async close() {
      for (const c of wss.clients) { try { c.terminate(); } catch { /* gone */ } }
      await new Promise((r) => wss.close(() => r()));
    },
  };
}
