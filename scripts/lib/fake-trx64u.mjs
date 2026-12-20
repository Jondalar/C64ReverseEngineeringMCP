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
//   uploads (§3.10)    upload/begin|chunk|end|abort: one open upload, chunks in order and within max_chunk, size within
//                      max_upload, sha256 checked at the end; the finished file is `state.files.get(path)`.
//   media (§3.3)       media/mount answers by the content of an uploaded file (type), run_prg / load_prg (`reset: true`).
//   streams (§3.7)     stream/start sends REAL UDP datagrams in the Ultimate stream format (780-byte video packets, 770-byte
//                      audio packets, `streamPacing` ms apart) to the ip:port it was told — or to `deliverTo`, when the
//                      test says the told address is not one this machine can send to (10.0.2.2) — until stream/stop,
//                      the holder's end or close().
//
// The table is data: `rows` below, overridable per test (`rows: { "session/type": (p) => … }`).

import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { WebSocketServer } from "ws";

export const fail = (code, message) => Object.assign(new Error(message), { rpcCode: code });

/** The stream's pixel pattern: what a frame `no` shows at (y, x). */
export const streamColour = (frame, y, x) => (y * 7 + x + frame) & 15;

/** One video frame as the Ultimate sends it: 4 lines per 780-byte datagram, the last one flagged. `seq` is the running packet counter. */
export function videoFrameDatagrams(frame, height, seq0 = 0) {
  const out = [];
  let seq = seq0;
  for (let line = 0; line < height; line += 4) {
    const b = Buffer.alloc(780);
    b.writeUInt16LE(seq++ & 0xffff, 0);
    b.writeUInt16LE(frame & 0xffff, 2);
    b.writeUInt16LE(line | (line + 4 >= height ? 0x8000 : 0), 4);
    b.writeUInt16LE(384, 6); b[8] = 4; b[9] = 4; b.writeUInt16LE(0, 10);
    for (let l = 0; l < 4; l++) for (let i = 0; i < 192; i++) {
      b[12 + l * 192 + i] = streamColour(frame, line + l, 2 * i) | (streamColour(frame, line + l, 2 * i + 1) << 4);
    }
    out.push(b);
  }
  return out;
}

/** One audio datagram: seq u16le, 192 stereo s16le frames. */
export function audioDatagram(seq) {
  const b = Buffer.alloc(770);
  b.writeUInt16LE(seq & 0xffff, 0);
  for (let i = 0; i < 192; i++) { b.writeInt16LE(((seq * 192 + i) % 200) * 50 - 5000, 2 + i * 4); b.writeInt16LE(0, 4 + i * 4); }
  return b;
}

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
    "media/mount": { gated: true, run: (p) => {
      const f = state.files.get(p.path);
      const head = f ? f.subarray(0, 16).toString("latin1") : "";
      const type = head === "C64 CARTRIDGE   " ? "crt" : head.startsWith("GCR-1541") ? "g64" : "d64";
      if (f && f.length < 1024 && type === "d64") throw fail(-32602, "media/mount: not a medium (a PRG goes to runtime/run_prg)");
      state.mounted[type === "crt" ? "cartridge" : (p.unit ?? 8)] = p.path;
      return withPc({ mountedPath: p.path, type, slot: type === "crt" ? "cartridge" : (p.unit ?? 8), sha256: f ? createHash("sha256").update(f).digest("hex") : "0".repeat(64), write_protected: p.write_protected ?? false });
    } },
    "media/unmount": { gated: true, run: (p) => { if (p.role === "cartridge") delete state.mounted.cartridge; else delete state.mounted[p.unit ?? 8]; return withPc({ ok: true }); } },
    "runtime/run_prg": { gated: true, run: (p) => {
      if (typeof p.bytes_b64 === "string") throw fail(-32602, "bytes_b64: upload it first (upload/begin, upload/chunk, upload/end)");
      const f = state.files.get(p.prg_path);
      const la = f ? f[0] | (f[1] << 8) : 0x0801;
      return { loadAddress: la, action: p.run !== undefined ? `g $${Number(p.run).toString(16).padStart(4, "0")}` : (la === 0x0801 ? "BASIC RUN" : `g $${la.toString(16).padStart(4, "0")} (default = load address)`) };
    } },
    "session/load_prg": { gated: true, run: (p) => {
      if (p.run !== undefined) throw fail(-32602, "session/load_prg: runtime/run_prg does it");
      const f = state.files.get(p.prg_path);
      const la = f ? f[0] | (f[1] << 8) : 0x0801, n = f ? f.length - 2 : 256;
      return { loadAddress: la, endAddress: (la + n - 1) & 0xffff, bytesLoaded: n, reset: true, prg_path: p.prg_path };
    } },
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
      if (p.kind !== "video" && p.kind !== "audio") throw fail(-32602, "stream/start: kind is video or audio");
      state.streams[p.kind] = `${p.ip}:${p.port}`;
      state.startStreamSender(p.kind, p.deliverTo ?? p.ip, p.port);
      return { kind: p.kind, dest: `${p.ip}:${p.port}`, message: "started" };
    } },
    "stream/stop": { gated: true, run: (p) => { delete state.streams[p.kind]; state.stopStreamSender(p.kind); return { kind: p.kind, stopped: true }; } },
    // uploads (§3.10)
    "upload/begin": { gated: true, run: (p) => {
      if (state.upload) throw fail(-32013, `an upload is open already: end or abort ${state.upload.id}`);
      if (!p.name) throw fail(-32602, "upload/begin: name is required");
      if (typeof p.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(p.sha256)) throw fail(-32602, "upload/begin: sha256 is 64 hex characters");
      if (!(p.size > 0) || p.size > state.limits.max_upload) throw fail(-32013, `upload/begin: size ${p.size} is 0 or over the maximum ${state.limits.max_upload}`);
      const n = ++state.uploads;
      const id = `u${n}`; // the device's id is a string ("u1"), as trx64u answers; the file is named <n>-<name>
      state.upload = { id, n, name: p.name, size: p.size, sha256: p.sha256, got: [], received: 0 };
      return { id, max_chunk: state.limits.max_chunk };
    } },
    "upload/chunk": { gated: true, run: (p) => {
      const u = state.upload;
      if (!u || u.id !== p.id) throw fail(-32602, "upload/chunk: unknown id");
      if (p.offset !== u.received) throw fail(-32602, `upload/chunk: offset ${p.offset} is not the ${u.received} bytes received so far`);
      const buf = Buffer.from(String(p.data_b64), "base64");
      if (buf.length > state.limits.max_chunk) throw fail(-32602, "upload/chunk: more than max_chunk");
      if (u.received + buf.length > u.size) throw fail(-32602, "upload/chunk: past size");
      if (state.failChunkAt !== undefined && u.got.length === state.failChunkAt) throw fail(-32013, "upload/chunk: a write failed (the file is removed, the upload is ended)");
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
      const head = all.subarray(0, 16).toString("latin1");
      const ext = head === "C64 CARTRIDGE   " ? "crt" : head.startsWith("GCR-1541") ? "g64" : all.length === 174848 ? "d64" : null;
      const base = String(u.name).replace(/\.[^.]*$/, "").slice(-48).replace(/[^A-Za-z0-9._-]/g, "_");
      const path = `/SD/cores/trx64u/c64re/${u.n}-${ext ? `${base}.${ext}` : String(u.name).slice(-48).replace(/[^A-Za-z0-9._-]/g, "_")}`;
      state.files.set(path, all);
      return { path, size: all.length, sha256: sha };
    } },
    "upload/abort": { gated: true, run: (p) => { if (!state.upload || state.upload.id !== p.id) throw fail(-32602, "upload/abort: unknown id"); state.upload = null; return { ok: true }; } },
  };
}

/**
 * @param {object} [o]
 * @param {string}   [o.token]            configured → the gate is on: a connection needs `t=<token>`
 * @param {boolean}  [o.grant]            also serve the UI service's `POST /v1/ui/grant` on its own port (`grantPort`): the first call creates the token
 *                                        (when `o.token` is not set) and answers 200 {token}; every later one is refused with the device's sentence until
 *                                        `deleteToken()`. The gate is on from the start: no token on the device → every connection is -32010 / -32011.
 * @param {string[]} [o.omit]             method names left out of the table (and so of `ping`)
 * @param {Record<string, any>} [o.rows]  extra / replacement table rows ({ run, gated })
 * @param {object}   [o.device]           ping.device
 * @param {object}   [o.limits]           ping.limits
 * @param {object}   [o.pingOverride]     fields merged over the ping answer (a wrong epoch, a wrong backend…)
 * @param {boolean}  [o.paused]           the machine starts paused (the monitor does)
 * @param {string}   [o.deliverTo]        send the stream datagrams here whatever ip stream/start was told
 * @param {number}   [o.streamPacing]     ms between video frames / audio packets (default 25)
 * @param {boolean}  [o.streamsWhilePaused] keep sending while the machine is paused (the real stream is quiet then)
 * @param {number}   [o.failChunkAt]      the upload/chunk with this index (0-based) fails with -32013
 * @param {boolean}  [o.gateAfterConnect] a gated method answers -32012 on every connection (the gate came on after its upgrade)
 */
export async function startFakeTrx64u(o = {}) {
  const state = {
    paused: o.paused ?? true, pc: 0xe5cd, streams: {}, uploads: 0, upload: null, files: new Map(), mounted: {}, failChunkAt: o.failChunkAt,
    limits: { max_upload: 8454144, max_chunk: 11904, ...(o.limits ?? {}) },
  };
  // the UDP side of stream/start: real datagrams, one timer per kind
  const senders = {};
  const udp = createSocket("udp4");
  udp.on("error", () => { /* a closed port is the receiver's business */ });
  const pacing = o.streamPacing ?? 25;
  state.startStreamSender = (kind, ip, port) => {
    state.stopStreamSender(kind);
    const dest = o.deliverTo ?? ip;
    let n = 0, seq = 0;
    senders[kind] = setInterval(() => {
      if (state.paused && o.streamsWhilePaused !== true) return;
      if (kind === "video") { for (const d of videoFrameDatagrams(++n, 272, seq)) udp.send(d, port, dest); seq += 68; state.framesSent = n; }
      else { udp.send(audioDatagram(seq++), port, dest); state.audioSent = seq; }
    }, pacing);
  };
  state.stopStreamSender = (kind) => { if (senders[kind]) { clearInterval(senders[kind]); delete senders[kind]; } };
  state.stopAllStreams = () => { for (const k of Object.keys(senders)) state.stopStreamSender(k); };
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

  let token = o.token;
  const gateOn = o.token !== undefined || o.grant === true;
  const grantCalls = [];
  let grantServer = null, grantPort = 0;
  if (o.grant) {
    grantServer = createServer((req, res) => {
      const say = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
      req.resume();
      if (req.method !== "POST" || req.url !== "/v1/ui/grant") { grantCalls.push({ method: req.method, url: req.url, status: 404 }); return say(404, { error: "not found" }); }
      if (token !== undefined) { grantCalls.push({ method: "POST", url: req.url, status: 403 }); return say(403, { error: "a token exists; delete the token file to hand out a new one" }); }
      token = randomBytes(16).toString("hex");
      grantCalls.push({ method: "POST", url: req.url, status: 200 });
      say(200, { token });
    });
    await new Promise((r) => grantServer.listen(0, "127.0.0.1", r));
    grantPort = grantServer.address().port;
  }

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

    if (gateOn) {
      if (!t) { conn.outcome = "-32010"; return refuse(ws, -32010, "token missing: connect with t=<token> (the UI service's token)", 1008); }
      if (t !== token) { conn.outcome = "-32011"; return refuse(ws, -32011, "token refused: t= is not the UI service's token", 1008); }
    }
    if (holder) {
      conn.outcome = "-32001";
      const reason = `port 4312 is held by ${holder.client || holder.peer}${holder.client ? ` (${holder.peer})` : ""} (trxmon serves one RPC connection at a time)`;
      return refuse(ws, -32001, reason, 1013, { data: { port: 4312 } });
    }
    conn.outcome = "held";
    holder = { ws, client, peer };
    ws.on("close", () => {
      // The slot frees once the device has processed the close; `slotFreeDelayMs` models a device that is slow to (the real one was).
      const free = () => { if (holder?.ws === ws) { holder = null; state.streams = {}; state.stopAllStreams(); state.upload = null; conn.closedAt = Date.now(); } };
      if (o.slotFreeDelayMs) setTimeout(free, o.slotFreeDelayMs); else free();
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
    port, state, rows, connections, calls, grantPort, grantCalls,
    /** the token the device holds now (the test's eyes only) */
    get token() { return token; },
    /** the device's token changes (a re-flash, a new core) */
    rotateToken(t = randomBytes(16).toString("hex")) { token = t; return t; },
    /** the person deletes ui.token on the device: the next grant hands out a new one */
    deleteToken() { token = undefined; },
    /** the connections that were refused with this code, or all that held the board */
    count: (outcome) => connections.filter((c) => c.outcome === outcome).length,
    get holder() { return holder ? { client: holder.client, peer: holder.peer } : null; },
    /** drop the holder's connection from the device's side */
    dropHolder() { try { holder?.ws.terminate(); } catch { /* gone */ } },
    /** the device's gate comes on: an unsolicited id-null -32012, then close 1008 */
    gateDropHolder() { if (holder) refuse(holder.ws, -32012, "the gate is on: this connection holds no token", 1008); },
    callsOf: (method) => calls.filter((c) => c.method === method),
    async close() {
      state.stopAllStreams();
      try { udp.close(); } catch { /* closed */ }
      if (grantServer) await new Promise((r) => grantServer.close(() => r()));
      for (const c of wss.clients) { try { c.terminate(); } catch { /* gone */ } }
      await new Promise((r) => wss.close(() => r()));
    },
  };
}
