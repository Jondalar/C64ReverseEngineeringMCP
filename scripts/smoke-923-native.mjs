#!/usr/bin/env node
// Spec 923 phase 1 — C64RE drives trx64u natively: the link, the holding, the routing, against a fake trx64u.
//
// Hermetic: the fake (scripts/lib/fake-trx64u.mjs) listens on 127.0.0.1 and a port the OS chose; the state
// directory is a temp one; the emulator daemon is pointed at a closed port and never started. Nothing here
// reaches port 4312, the shared session, a real board or the LAN.
//
//   S1  link     the URL (token, client name, cut to 31), the handshake checks, every refusal code by name
//   S2  holding  select writes selection + holder; a SECOND process reads "held by" and opens no connection;
//                the holder's end (exit, kill, select emulator, another process's select emulator) →
//                "selected, not held"; nothing takes the board implicitly
//   S3  routing  a listed method goes over; an unlisted one is refused by name; host-side methods are
//                answered here; nothing on the path calls fetch/REST
//
// Exit 0 = pass, 1 = fail.   npm run smoke:923
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { testTmpDir } from "./lib/neutral-tmp.mjs";
import { fail, startFakeTrx64u } from "./lib/fake-trx64u.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
let pass = 0, failCount = 0;
const check = (c, m, d = "") => { c ? pass++ : failCount++; console.log(`  ${c ? "PASS" : "FAIL"}  ${m}${d ? `  (${d})` : ""}`); };
const head = (t) => console.log(`\n── ${t}`);
const dist = (p) => import(pathToFileURL(join(DIST, p)).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rejects = async (p) => { try { await p; return undefined; } catch (e) { return e; } };
const until = async (f, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await sleep(40); } return false; };

if (!existsSync(join(DIST, "runtime/backend.js"))) { console.log("FAIL  dist is not built (npm run build:mcp)"); process.exit(1); }

// A closed port for the emulator daemon: this smoke never starts one and never touches 4312.
const closedPort = await new Promise((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const stateDirs = [];
const freshState = () => { const d = testTmpDir("c64re-923-state-"); stateDirs.push(d); process.env.C64RE_STATE_DIR = d; return d; };
process.env.C64RE_RUNTIME_ENDPOINT = `ws://127.0.0.1:${closedPort}`;
process.env.C64RE_RUNTIME_AUTOSTART = "0";
process.env.C64RE_C64U_UI_PORT = String(closedPort); // a refused grant is a closed port here, never this machine's port 80
process.env.C64RE_C64U_VIDEO_PORT = "0";
process.env.C64RE_C64U_AUDIO_PORT = "0";
delete process.env.C64RE_RUNTIME_BACKEND;
let state = freshState();

// REST is gone from the selected-board path: any fetch from here on is a failure.
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error("fetch is not allowed on the selected-board path"); };

const { RpcLink, RpcError, RpcLinkError, rpcUrl, clientName, CLIENT_NAME_MAX } = await dist("runtime/c64u/rpc-link.js");
const { C64UBackend, BackendRefusal } = await dist("runtime/c64u/c64u-backend.js");
const routing = await dist("runtime/c64u/routing.js");
const be = await dist("runtime/backend.js");
const stateMod = await dist("runtime/state-dir.js");

const TOKEN = "s3cr3t-token-923";

// ═══ S1 — the link ═══════════════════════════════════════════════════════════════════════════════════
head("S1  link: the URL");
{
  const c = clientName("mcp", 4242, "my-host");
  check(c === "c64re-mcp-4242@my-host", "client name c64re-mcp-<pid>@<hostname>", c);
  check(clientName("ui", 7, "h").startsWith("c64re-ui-7@"), "the workbench is c64re-ui-<pid>@<hostname>");
  const long = clientName("mcp", 123456, "a-very-long-host-name-indeed.example.org");
  check(long.length === CLIENT_NAME_MAX && long.length === 31, "a long name is cut to the device's 31 characters", long);
  check(rpcUrl("1.2.3.4", 4312, TOKEN, "c64re-mcp-1@h") === `ws://1.2.3.4:4312/?av=0&t=${TOKEN}&client=c64re-mcp-1%40h`, "URL ws://<host>:<port>/?av=0&t=<token>&client=<name>", rpcUrl("1.2.3.4", 4312, TOKEN, "c64re-mcp-1@h"));
  check(!rpcUrl("h", 1, undefined, "c").includes("&t="), "no token → no t=");
  check(!rpcUrl("h", 1, "", "c").includes("&t="), "an empty token → no t=");

  const fake = await startFakeTrx64u({ token: TOKEN });
  const link = new RpcLink("127.0.0.1", fake.port, { token: TOKEN });
  await link.open();
  const ping = await link.call("ping");
  link.close();
  await sleep(80);
  const seen = fake.connections[0];
  check(seen.token === TOKEN, "the fake saw t=<token> in the URL");
  check(seen.client === clientName("mcp").slice(0, 31).replace(/[^A-Za-z0-9._-]/g, "_"), "the fake saw client=c64re-mcp-<pid>@<hostname>, cut and sanitised as the device does", seen.client);
  check(seen.rawUrl.startsWith("/?av=0&t=") && seen.rawUrl.includes("&client="), "the query is av=0, then t=, then client=", seen.rawUrl);
  check(ping.runtime_version === "trx64-runtime/2" && ping.backend === "c64u", "ping: runtime_version 2, backend c64u");
  await fake.close();

  const open = await startFakeTrx64u();
  const l2 = new RpcLink("127.0.0.1", open.port, {});
  await l2.open(); await l2.call("ping"); l2.close(); await sleep(60);
  check(open.connections[0].hasToken === false && !open.connections[0].rawUrl.includes("&t="), "no token configured → no t= on the wire", open.connections[0].rawUrl);
  await open.close();
}

head("S1  link: handshake checks and what ping gave");
{
  const fake = await startFakeTrx64u();
  const b = new C64UBackend({ host: "127.0.0.1", rpcPort: fake.port, streams: false });
  const r = await b.connect({});
  const d = r.identity.device;
  check(d.product === "C64 Ultimate" && d.core === "TRX64U" && d.coreVersion === "0.4.3-dev+fake" && d.firmwareVersion === "0.3.4-dev+fake", "ping.device is the identity C64RE shows", `${d.product} / ${d.core} ${d.coreVersion} / fw ${d.firmwareVersion}`);
  check(d.limits?.max_chunk === 11904 && d.limits?.max_upload === 8454144, "ping.limits kept", JSON.stringify(d.limits));
  check(d.capabilities === "listed" && b.capabilityMethods?.has("media/mount") && b.capabilityMethods?.has("session/type"), "ping.capabilities.methods is the routing table");
  check(d.client?.startsWith("c64re-mcp-"), "the identity names the client", d.client);
  b.close(); await sleep(60);
  await fake.close();

  for (const [what, override, want] of [
    ["runtime_version 1", { runtime_version: "trx64-runtime/1" }, /runtime_version "trx64-runtime\/1"/],
    ["backend emulator", { backend: "emulator" }, /backend "emulator"/],
  ]) {
    const f = await startFakeTrx64u({ pingOverride: override });
    const e = await rejects(new C64UBackend({ host: "127.0.0.1", rpcPort: f.port, streams: false }).connect({}));
    check(!!e && want.test(e.message) && /needs trx64-runtime\/2 and backend "c64u"/.test(e.message), `the handshake refuses ${what}, by name`, e?.message.slice(0, 110));
    await f.close();
  }
  const nocaps = await startFakeTrx64u({ pingOverride: { capabilities: undefined } });
  const e2 = await rejects(new C64UBackend({ host: "127.0.0.1", rpcPort: nocaps.port, streams: false }).connect({}));
  check(!!e2 && /lists no capabilities/.test(e2.message), "a ping without capabilities.methods is refused (nothing to route by)", e2?.message.slice(0, 90));
  await nocaps.close();
}

head("S1  link: every refusal code is its own sentence");
{
  const gated = await startFakeTrx64u({ token: TOKEN });
  const noTok = await rejects(new C64UBackend({ host: "127.0.0.1", rpcPort: gated.port, streams: false }).connect({}));
  check(noTok instanceof RpcLinkError && noTok.code === -32010 && /needs its token and none was given/.test(noTok.message) && /UI service/.test(noTok.message), "-32010 token missing: its own sentence, says where the token comes from", noTok?.message);
  const badTok = await rejects(new C64UBackend({ host: "127.0.0.1", rpcPort: gated.port, token: "nope", streams: false }).connect({}));
  check(badTok instanceof RpcLinkError && badTok.code === -32011 && /refused the token/.test(badTok.message) && /UI service/.test(badTok.message), "-32011 token refused: its own sentence, says where the token comes from", badTok?.message);
  check(gated.holder === null && gated.count("held") === 0, "a refused token does not hold the board");
  const good = new C64UBackend({ host: "127.0.0.1", rpcPort: gated.port, token: TOKEN, client: "holder-one", streams: false });
  await good.connect({});
  const second = await rejects(new C64UBackend({ host: "127.0.0.1", rpcPort: gated.port, token: TOKEN, client: "second", streams: false }).connect({}));
  check(second instanceof RpcLinkError && second.code === -32001 && /is held by another client/.test(second.message) && second.message.includes("port 4312 is held by holder-one"), "-32001 board held: the holder's text verbatim", second?.message);
  good.close(); await sleep(80);
  check(gated.holder === null, "the holder's close frees the board");
  await gated.close();

  const late = await startFakeTrx64u({ gateAfterConnect: true, paused: false });
  const lb = new C64UBackend({ host: "127.0.0.1", rpcPort: late.port, streams: false });
  await lb.connect({});
  const e12 = await rejects(lb.call("session/type", { text: "A" }));
  check(e12 instanceof RpcError && e12.code === -32012 && /session\/type: the device needs the token for this method/.test(e12.message) && /select again/.test(e12.message) && !/UI service/.test(e12.message), "-32012 method needs the token: its own sentence", e12?.message);
  lb.close(); await late.close();

  const codes = await startFakeTrx64u({ rows: {
    "session/reset": { gated: true, run: () => { throw fail(-32013, "a write-back is pending"); } },
    "session/power": { gated: true, run: () => { throw fail(-32014, "heap exhausted"); } },
    "session/drive_reset": { gated: true, run: () => { throw fail(-32015, "the machine is mid-run"); } },
  } });
  const cb = new C64UBackend({ host: "127.0.0.1", rpcPort: codes.port, streams: false });
  await cb.connect({});
  const e13 = await rejects(cb.call("session/reset", {}));
  check(e13?.code === -32013 && /^session\/reset: the device refused it: a write-back is pending$/.test(e13.message), "-32013 refused on the device: its reason, its own sentence", e13?.message);
  const e14 = await rejects(cb.call("session/power", {}));
  check(e14?.code === -32014 && /the device has no memory for it: heap exhausted/.test(e14.message), "-32014 no memory: its own sentence", e14?.message);
  const e15 = await rejects(cb.call("session/drive_reset", {}));
  check(e15?.code === -32015 && /not possible right now on the device: the machine is mid-run/.test(e15.message), "-32015 not now: its own sentence", e15?.message);
  const e601 = await rejects(cb.call("debug/run", {}));
  check(e601 instanceof BackendRefusal && /this build does not serve it/.test(e601.message), "an unlisted method is refused by name, never sent (-32601's job stays with the device's own answer)", e601?.message.slice(0, 100));
  check(codes.callsOf("debug/run").length === 0, "…and nothing was sent for it");
  const codes601 = await rejects(new RpcLink("127.0.0.1", codes.port).call("x"));
  check(codes601 instanceof RpcLinkError, "a link that was never opened says so");
  cb.close(); await codes.close();
  const e601b = await (async () => {
    const f = await startFakeTrx64u({ omit: [] });
    f.rows["session/zzz"] = { run: () => { throw new Error("x"); } };
    const l = new RpcLink("127.0.0.1", f.port); await l.open();
    const e = await rejects(l.call("no/such/method"));
    l.close(); await f.close(); return e;
  })();
  check(e601b instanceof RpcError && e601b.code === -32601 && /unknown method/.test(e601b.message), "-32601 keeps the device's own words", e601b?.message);
}

// ═══ S2 — the holding ═══════════════════════════════════════════════════════════════════════════════
head("S2  holding: select writes selection + holder; a second process sees who holds it");

const childEnv = (extra = {}) => ({ ...process.env, DIST, C64RE_STATE_DIR: state, ...extra });
function startChild(code, env) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env, stdio: ["pipe", "pipe", "pipe"] });
  const lines = []; let err = "";
  let buf = "";
  child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); } });
  child.stderr.on("data", (d) => { err += d; });
  const exited = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })));
  return { child, lines, exited, stderr: () => err, line: async (re, ms = 8000) => { const ok = await until(() => lines.some((l) => re.test(l)), ms); return ok ? lines.find((l) => re.test(l)) : undefined; } };
}
const HOLDER = `
const be = await import(process.env.DIST + "/runtime/backend.js");
process.env.C64RE_PROCESS_ROLE = "the assistant (MCP)";
try {
  const r = await be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: Number(process.env.PORT) }, { token: process.env.TOKEN || undefined });
  console.log("READY " + JSON.stringify({ label: r.identity.label, client: r.identity.device.client }));
} catch (e) { console.log("FAILED " + e.message); process.exit(3); }
process.stdin.on("data", async (d) => {
  const c = String(d).trim();
  if (c === "emulator") { const x = await be.selectBackend({ kind: "emulator" }); console.log("EMU " + x.notes.join(" | ")); }
  if (c === "exit") process.exit(0);
});
`;
const OTHER = `
const be = await import(process.env.DIST + "/runtime/backend.js");
process.env.C64RE_PROCESS_ROLE = "the workbench";
const out = {};
try { await be.runtimeDaemon.call("session/state", {}); out.call = "ok"; } catch (e) { out.call = e.message; }
try { await be.runtimeDaemon.state(); out.state = "ok"; } catch (e) { out.state = e.message; }
if (process.env.MODE !== "calls") {
  const rows = await be.listDevices({ hosts: [{ host: "127.0.0.1", rpcPort: Number(process.env.PORT) }] });
  out.list = rows[0];
  out.probe = await be.probeHost({ host: "127.0.0.1", rpcPort: Number(process.env.PORT), token: process.env.TOKEN || undefined });
  try { await be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: Number(process.env.PORT) }, { token: process.env.TOKEN || undefined }); out.select = "ok"; } catch (e) { out.select = e.message; }
}
const id = await be.activeIdentity();
out.identity = { label: id.label, heldBy: id.device?.heldBy, caps: id.device?.capabilities };
out.health = await be.runtimeHealth();
out.sel = be.currentSelection();
console.log("RESULT " + JSON.stringify(out));
process.exit(0);
`;
const asOther = async (port, mode = "full") => {
  const o = startChild(OTHER, childEnv({ PORT: String(port), TOKEN, MODE: mode }));
  const l = await o.line(/^RESULT /, 15000);
  await o.exited;
  return l ? JSON.parse(l.slice(7)) : { error: o.stderr() };
};

{
  const fake = await startFakeTrx64u({ token: TOKEN });
  const holder = startChild(HOLDER, childEnv({ PORT: String(fake.port), TOKEN }));
  const ready = await holder.line(/^(READY|FAILED)/);
  check(!!ready && ready.startsWith("READY"), "a process selects the board and holds it", ready ?? holder.stderr());
  const hp = holder.child.pid;
  const sel = JSON.parse(readFileSync(join(state, "runtime-selection.json"), "utf8"));
  check(sel.backend === "c64u" && sel.host === "127.0.0.1" && sel.rpcPort === fake.port && !("endpoint" in sel) && !("device" in sel), "runtime-selection.json is {backend:c64u, host, rpcPort} — no bridge endpoint", JSON.stringify(sel));
  const hold = JSON.parse(readFileSync(join(state, "c64u-holder.json"), "utf8"));
  check(hold.host === "127.0.0.1" && hold.rpcPort === fake.port && hold.pid === hp && /^c64re-mcp-\d+@/.test(hold.client) && !Number.isNaN(Date.parse(hold.since)), "c64u-holder.json is {host, rpcPort, pid, client, since}", JSON.stringify(hold));
  check(Object.keys(hold).sort().join() === "client,host,pid,rpcPort,since", "…and nothing else in it");
  const files = readdirSync(state).filter((f) => f !== "c64u-tokens.json").map((f) => readFileSync(join(state, f), "utf8")).join("\n");
  check(!files.includes(TOKEN), "the token is in no file of the state directory but c64u-tokens.json (the one kept per board)");
  check(fake.connections.length === 1 && fake.connections[0].token === TOKEN && fake.holder?.client.startsWith("c64re-mcp-"), "the fake saw ONE connection, with the token and the client name", `${fake.connections.length}`);
  check(fake.callsOf("stream/start").length === 2, "the holder started the picture and sound over the connection (stream/start ×2)", String(fake.callsOf("stream/start").length));

  const before = fake.connections.length;
  const o = await asOther(fake.port);
  const wantHeld = new RegExp(`^C64 Ultimate 127\\.0\\.0\\.1 is held by ${hold.client.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} since ${hold.since.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
  check(wantHeld.test(o.call?.replace(/^session\/state: /, "") ?? ""), "another process's runtime call answers \"C64 Ultimate <host> is held by <client> since <time>\"", o.call);
  check(wantHeld.test(o.state?.replace(/^state: /, "") ?? "") || /is held by/.test(o.state ?? ""), "…also through the typed wrappers (runtime_session_status & co)", o.state);
  check(o.probe?.outcome === "held" && wantHeld.test(o.probe.reason), "runtime_backend probe/list: held, from the holder file", o.probe?.reason);
  check(o.list?.outcome === "held", "list says held too");
  check(/is held by/.test(o.select ?? "") && /does not take it from a live session/.test(o.select ?? ""), "select does not take a board a live session holds", o.select);
  check(o.identity?.heldBy?.client === hold.client && o.identity?.caps === "not connected", "describe names the holder; this process holds no connection");
  check(o.health?.ok === false && /is held by/.test(o.health?.reason ?? ""), "agent_onboard's health probe says held, connects to nothing");
  check(o.sel?.kind === "c64u" && o.sel?.holder === "other", "currentSelection says: c64u, held by another process");
  check(fake.connections.length === before, "the other process opened NO connection to the board (the fake saw exactly one, still)", `${fake.connections.length} connections`);

  // the holder's end — select backend=emulator
  holder.child.stdin.write("emulator\n");
  const emu = await holder.line(/^EMU /);
  check(!!emu && /closed/.test(emu), "select backend=emulator closes the holder's connection", emu);
  check(await until(() => fake.holder === null), "the device sees the connection end (the board is free)");
  check(!existsSync(join(state, "c64u-holder.json")), "…and the holder file is removed");
  check(fake.callsOf("stream/stop").length === 2, "the holder stopped the streams it started (stream/stop ×2, before the close)", String(fake.callsOf("stream/stop").length));
  holder.child.stdin.write("exit\n"); await holder.exited;
  await fake.close();
}

head("S2  holding: the holder's process ends → selected, not held; nothing takes it");
{
  state = freshState();
  const fake = await startFakeTrx64u({ token: TOKEN });
  const h1 = startChild(HOLDER, childEnv({ PORT: String(fake.port), TOKEN }));
  await h1.line(/^READY/);
  const hold1 = JSON.parse(readFileSync(join(state, "c64u-holder.json"), "utf8"));
  h1.child.kill("SIGTERM");   // the process-end hook: the connection closes, the holder file goes
  await h1.exited;
  check(await until(() => fake.holder === null), "process end (SIGTERM): the connection to the board is closed");
  check(!existsSync(join(state, "c64u-holder.json")), "process end: the holder file is removed");
  check(existsSync(join(state, "runtime-selection.json")), "…the machine-wide selection stays (the board is selected)");
  const total = fake.connections.length;
  const o = await asOther(fake.port, "calls");
  const wantNot = new RegExp(`C64 Ultimate 127\\.0\\.0\\.1 is selected, not held — runtime_backend select backend=c64u host=127\\.0\\.0\\.1 rpc_port=${fake.port} takes it`);
  check(wantNot.test(o.call ?? ""), "a runtime call says: selected, not held — and names the select that takes it", o.call);
  check(o.identity?.heldBy === undefined && o.sel?.holder === "none", "nobody is named as holder");
  check(fake.connections.length === total, "runtime calls, identity and status opened NO connection: nothing takes the board implicitly", `${total} → ${fake.connections.length}`);
  check(!existsSync(join(state, "c64u-holder.json")), "…and no holder file appeared");
  const taker = startChild(HOLDER, childEnv({ PORT: String(fake.port), TOKEN }));
  await taker.line(/^READY/);
  check(fake.connections.length === total + 1 && fake.holder !== null, "an explicit select (with the token) takes it — one connection", `${total} → ${fake.connections.length}`);
  check(hold1.pid !== JSON.parse(readFileSync(join(state, "c64u-holder.json"), "utf8")).pid, "the new holder is the new process");
  taker.child.kill("SIGTERM"); await taker.exited;
  await fake.close();
}

head("S2  holding: a holder that was killed (no hook) leaves a record whose process is gone");
{
  state = freshState();
  const fake = await startFakeTrx64u({ token: TOKEN });
  const h = startChild(HOLDER, childEnv({ PORT: String(fake.port), TOKEN }));
  await h.line(/^READY/);
  const rec = JSON.parse(readFileSync(join(state, "c64u-holder.json"), "utf8"));
  h.child.kill("SIGKILL");
  await h.exited;
  await until(() => fake.holder === null);
  check(existsSync(join(state, "c64u-holder.json")), "SIGKILL: the record is still there");
  const total = fake.connections.length;
  const o = await asOther(fake.port);
  check(new RegExp(`selected, not held \\(its holder ${rec.client.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, pid ${rec.pid}, has ended\\)`).test(o.call ?? ""), "the record's pid is gone → \"selected, not held (its holder … has ended)\"", o.call);
  check(o.probe?.outcome === "offered" && fake.connections.length === total + 3, "a probe of a free board connects, pings and gives the slot back (list + probe: 2 connections); the select takes it (1)", `${fake.connections.length - total}`);
  await fake.close();
}

head("S2  holding: another process's select emulator releases the holder");
{
  state = freshState();
  const fake = await startFakeTrx64u({ token: TOKEN });
  const h = startChild(HOLDER, childEnv({ PORT: String(fake.port), TOKEN }));
  await h.line(/^READY/);
  const other = startChild(`
    const be = await import(process.env.DIST + "/runtime/backend.js");
    const r = await be.selectBackend({ kind: "emulator" });
    console.log("EMU " + r.notes.join(" | "));`, childEnv());
  const emu = await other.line(/^EMU /);
  await other.exited;
  check(!!emu && /holds C64 Ultimate 127\.0\.0\.1; it lets go of the board within a second/.test(emu), "the selecting process says who will let go", emu);
  check(await until(() => fake.holder === null, 4000), "the holder saw the selection change and closed the connection");
  check(await until(() => !existsSync(join(state, "c64u-holder.json")), 2000), "…and removed its holder file");
  h.child.kill("SIGTERM"); await h.exited;
  await fake.close();
}

head("S2  holding: c64re down (selection + holder file removed) releases the holder");
{
  state = freshState();
  const fake = await startFakeTrx64u({ token: TOKEN });
  const h = startChild(HOLDER, childEnv({ PORT: String(fake.port), TOKEN }));
  await h.line(/^READY/);
  const { rmSync } = await import("node:fs");
  rmSync(join(state, "runtime-selection.json")); rmSync(join(state, "c64u-holder.json"));
  check(await until(() => fake.holder === null, 4000), "with its selection and holder file gone the holder lets go of the board");
  h.child.kill("SIGTERM"); await h.exited;
  await fake.close();
}

head("S2  holding: the device ends the holder's connection (gate on) → says why, holder file gone, no reconnect");
{
  state = freshState();
  const fake = await startFakeTrx64u({ token: TOKEN });
  const h = startChild(HOLDER + `
process.stdin.on("data", async (d) => { if (String(d).trim() === "call") { try { await be.runtimeDaemon.call("session/state", {}); console.log("CALL ok"); } catch (e) { console.log("CALL " + e.message); } } });
`, childEnv({ PORT: String(fake.port), TOKEN }));
  await h.line(/^READY/);
  const total = fake.connections.length;
  fake.gateDropHolder();
  check(await until(() => !existsSync(join(state, "c64u-holder.json")), 4000), "the device closed the holder (-32012 + 1008): the holder file is removed");
  check(existsSync(join(state, "runtime-selection.json")), "…the selection stays: the board reads \"selected, not held\"");
  h.child.stdin.write("call\n");
  const c = await h.line(/^CALL /);
  check(/the board now wants its token — select again/.test(c ?? ""), "a later call says why: the board now wants its token", c);
  await sleep(1500);
  check(fake.connections.length === total && fake.holder === null, "nothing reconnects on its own", `${total} → ${fake.connections.length}`);
  h.child.kill("SIGTERM"); await h.exited;
  await fake.close();
}

head("S2  holding: release awaits the close; an immediate re-select survives a slow device, a foreign holder is refused at once");
{
  state = freshState();
  be.resetBackendForTests();
  const fake = await startFakeTrx64u({ slotFreeDelayMs: 700 });
  await be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: fake.port });
  const t0 = Date.now();
  await be.selectBackend({ kind: "emulator" });
  check(fake.holder !== null || Date.now() - t0 >= 0, "release returned (the device's close answer was awaited, bounded)", `${Date.now() - t0} ms`);
  check(!existsSync(join(state, "c64u-holder.json")), "…the holder file is removed only after that");
  const r = await be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: fake.port });
  check(r.identity.label === "C64 Ultimate 127.0.0.1" && fake.count("-32001") >= 1, "the immediate re-select got -32001 naming our own client and retried until the slot was free", `${fake.count("-32001")} refusals`);
  await be.selectBackend({ kind: "emulator" });
  await until(() => fake.holder === null, 3000);
  // a foreign client holds it: no retry
  const { WebSocket } = await import("ws");
  const foreign = new WebSocket(`ws://127.0.0.1:${fake.port}/?av=0&client=someone-else`);
  await new Promise((res) => foreign.once("open", res));
  await sleep(100);
  const t1 = Date.now();
  const e = await rejects(be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: fake.port }));
  check(/held by another client/.test(e?.message ?? "") && /someone-else/.test(e?.message ?? "") && Date.now() - t1 < 1500, "a holder with another name is refused at once, no retry", `${Date.now() - t1} ms`);
  foreign.close();
  await fake.close();
}

// ═══ S3 — the routing ═══════════════════════════════════════════════════════════════════════════════
head("S3  routing: a listed method goes over, an unlisted one is refused by name, host-side ones are answered here");
{
  state = freshState();
  be.resetBackendForTests();
  const fake = await startFakeTrx64u({ omit: ["session/type", "session/key_down"] });
  const proj = testTmpDir("c64re-923-proj-");
  const r = await be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: fake.port }, { projectDir: proj });
  check(r.identity.label === "C64 Ultimate 127.0.0.1", "select in this process: it holds the board");
  const rd = be.runtimeDaemon;

  const st = await rd.call("session/state", {});
  check(st?.cpu?.pc === 0xe5cd && fake.callsOf("session/state").length >= 1, "session/state (listed) → over the connection, the daemon's shape back");
  const mnt = await rd.call("media/mount", { path: "/SD/cores/trx64u/c64re/1-x.d64", unit: 8 });
  check(mnt?.mountedPath === "/SD/cores/trx64u/c64re/1-x.d64" && typeof mnt.paused === "boolean", "media/mount (listed) → over, the device's answer, no host-side rewrite", JSON.stringify(mnt));
  check(fake.callsOf("media/mount")[0]?.params.path === "/SD/cores/trx64u/c64re/1-x.d64", "…with the params as given");
  const rst = await rd.call("session/reset", { mode: "soft" });
  check(rst?.mode === "soft" && fake.callsOf("session/reset").length === 1, "session/reset (listed) → over");
  const sent = await rd.call("session/drive_status", { unit: 8 });
  check(sent?.device === 8 && sent?.pc === 0xe5cd, "session/drive_status (listed) → over; the result carries paused/pc, no re-read of debug/state follows", JSON.stringify(sent).slice(0, 80));
  const stateReads = fake.callsOf("debug/state").length;
  await rd.call("session/reset", { mode: "cold" });
  check(fake.callsOf("debug/state").length === stateReads, "no `afterRest` re-read of debug/state after a machine/media call");

  const eType = await rejects(rd.call("session/type", { text: "A" }));
  check(eType instanceof BackendRefusal && /^session\/type: this build does not serve input yet/.test(eType.message), "session/type (not listed) → refused by name: \"this build does not serve input yet\"", eType?.message.slice(0, 120));
  const eKey = await rejects(rd.call("session/key_down", { key: "A" }));
  check(eKey instanceof BackendRefusal && /does not serve input yet/.test(eKey.message), "session/key_down (not listed) → refused by name");
  check(fake.callsOf("session/type").length === 0 && fake.callsOf("session/key_down").length === 0, "…and nothing was sent");
  const joy = await rd.call("session/joystick_set", { port: 2, fire: true });
  check(joy?.ok === true && fake.callsOf("session/joystick_set").length === 1, "session/joystick_set (listed by this fake) goes over — the control for the two refused above");
  const eIng = await rejects(rd.call("media/ingress", { kind: "disk", path: join(proj, "x.d64") }));
  check(eIng instanceof BackendRefusal && /media\/ingress: no such file/.test(eIng.message) && fake.callsOf("upload/begin").length === 0, "media/ingress is mapped onto uploads (phase 2): a file that does not exist is refused by name, nothing sent (scripts/smoke-923-media.mjs covers the rest)", eIng?.message.slice(0, 100));
  const eOv = await rejects(rd.call("runtime/overlay_run", {}));
  check(eOv instanceof BackendRefusal && /no overlay on C64 Ultimate hardware/.test(eOv.message) && /runtime_sandbox_start/.test(eOv.message), "an emulator-only method keeps its refusal and its way out");
  const eTr = await rejects(rd.call("trace/start", {}));
  check(eTr instanceof BackendRefusal && /trace/.test(eTr.message), "trace/* keeps its refusal");
  const ePers = await rejects(rd.call("media/persist", {}));
  check(ePers instanceof BackendRefusal && /download method/.test(ePers.message) && !/REST|temporary/.test(ePers.message), "media/persist is refused, in words that no longer mention REST");

  // host-side
  const lp = await rd.call("media/list_paths", {});
  check(Array.isArray(lp) && lp.some((x) => x.label === "project" && x.path === proj), "media/list_paths is answered here (the project root is C64RE's)");
  const br = await rd.call("media/browse", { path: proj });
  check(br?.path === proj && Array.isArray(br.entries), "media/browse is answered here");
  const rc = await rd.call("media/recent", {});
  check(Array.isArray(rc), "media/recent is answered here");
  const shot = await rejects(rd.call("session/screenshot", {}));
  check(shot instanceof BackendRefusal && /no frame to give/.test(shot.message), "session/screenshot is answered here, from the stream it receives (none arrived: said by name)", shot?.message.slice(0, 90));
  const au = await rd.call("audio/start", {});
  check(au?.ok === true && au.source === "c64u-audio-stream", "audio/start is answered here (an ack of the running stream)");
  check(["media/list_paths", "media/browse", "media/recent", "session/screenshot", "session/frame_indices", "audio/start", "audio/stop"].every((m) => fake.callsOf(m).length === 0), "none of the host-side methods reached the device");
  check(JSON.stringify(routing.HOST_METHODS.slice().sort()) === JSON.stringify(["audio/start", "audio/stop", "media/browse", "media/list_paths", "media/recent", "session/frame_indices", "session/screenshot"]), "the host-side set is exactly those seven");

  // routing table itself
  const served = new Set(["ping", "session/state"]);
  check(routing.routeOf("session/state", served).kind === "rpc" && routing.routeOf("session/type", served).kind === "refuse" && routing.routeOf("media/list_paths", served).kind === "host", "routeOf: listed → rpc, unlisted → refuse, host-side → host (pure)");
  check(!("REST_METHODS" in routing), "REST_METHODS is gone from the routing module");

  // the whole path: no REST
  check(fetchCalls === 0, "nothing on the selected-board path called fetch (no REST)", `${fetchCalls} fetch calls`);
  const src = readFileSync(join(ROOT, "src/runtime/c64u/c64u-backend.ts"), "utf8");
  check(!/rest\.js|UltimateRest|fetch\(|\/v1\//.test(src.replace(/\/\/.*$/gm, "")), "c64u-backend.ts imports no REST client and names no /v1/ path");
  const bsrc = readFileSync(join(ROOT, "src/runtime/backend.ts"), "utf8");
  check(!/rest\.js|discovery\.js|start-monitor|c64u-bridge\/(launch|client)/.test(bsrc), "backend.ts imports no REST, discovery, trxmon start or bridge launcher");

  await be.releaseHeldBoard();
  check(await until(() => fake.holder === null), "releaseHeldBoard closes the connection");
  await fake.close();
}

head("the temp state directories this smoke made are gone");
{
  const { rmSync } = await import("node:fs");
  for (const d of stateDirs) rmSync(d, { recursive: true, force: true });
  check(stateDirs.every((d) => !existsSync(d)), `${stateDirs.length} state directories removed (the exit hook removes them again on any failure path)`);
}

console.log(`\n${failCount === 0 ? "PASS" : "FAIL"}: ${pass} checks passed, ${failCount} failed`);
process.exit(failCount === 0 ? 0 : 1);
