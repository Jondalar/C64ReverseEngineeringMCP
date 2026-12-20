#!/usr/bin/env node
// Spec 923 D7 — the C64 Ultimate in the workbench, against the fake trx64u.
//
// Hermetic: the fake listens on 127.0.0.1 on a port the OS chose, the state directory and the project are
// temp ones, the emulator daemon's endpoint is a closed port. Nothing here reaches port 4312, the LAN or a daemon.
//
//   a  another process holds the board → the workbench API reports "held by …" and opens NO connection;
//      the holder gone → "selected, not held", "take" offered, still no connection; a select against a live
//      holder is refused by the holder's name
//   b  the workbench selects (host, port, token, stream host) → it is the holder; its runtime WS URL serves
//      `ping` and delivers the board's 0x01 frames (the fake's UDP stream) and 0x02 audio after audio/start;
//      calls go over the held connection; the token is in no reply and no file
//   c  select emulator → the holder file is gone, the board is free, the WS door is closed
//   d  the built UI carries the selector's host / port / token fields and the held-by line
//
// Exit 0 = pass, 1 = fail.   npm run smoke:923-ui
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { startFakeTrx64u } from "./lib/fake-trx64u.mjs";
import { testTmpDir } from "./lib/neutral-tmp.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
let pass = 0, failCount = 0;
const check = (c, m, d = "") => { c ? pass++ : failCount++; console.log(`  ${c ? "PASS" : "FAIL"}  ${m}${!c && d !== "" ? `  (${String(d).slice(0, 300)})` : ""}`); };
const head = (t) => console.log(`\n── ${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await sleep(40); } return !!(await f()); };

if (!existsSync(join(DIST, "workspace-ui/server.js"))) { console.log("FAIL  dist is not built (npm run build:mcp)"); process.exit(1); }
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

const SANDBOX = testTmpDir("c64re-923ui-");
for (const d of ["proj", "home", "tmp", "cwd", "state"]) mkdirSync(join(SANDBOX, d), { recursive: true });
const PROJ = join(SANDBOX, "proj");
const STATE = join(SANDBOX, "state");
const TOKEN = "ui-s3cr3t-923";
const EMU_PORT = await freePort();
const HTTP_PORT = await freePort();
const BASE = `http://127.0.0.1:${HTTP_PORT}`;

const baseEnv = { ...process.env, HOME: join(SANDBOX, "home"), TMPDIR: join(SANDBOX, "tmp"), C64RE_STATE_DIR: STATE, C64RE_RUNTIME_ENDPOINT: `ws://127.0.0.1:${EMU_PORT}`, C64RE_RUNTIME_AUTOSTART: "0", C64RE_C64U_VIDEO_PORT: "0", C64RE_C64U_AUDIO_PORT: "0", C64RE_RUNTIME_BACKEND: "" };
delete baseEnv.C64RE_PROCESS_ROLE;

const children = [];
let workbenchLog = "";
function startChild(code, env) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  const lines = []; let buf = ""; let err = "";
  child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); } });
  child.stderr.on("data", (d) => { err += d; });
  const exited = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })));
  return { child, exited, stderr: () => err, line: async (re, ms = 10000) => (await until(() => lines.some((l) => re.test(l)), ms)) ? lines.find((l) => re.test(l)) : undefined };
}
const HOLDER = `
const be = await import(process.env.DIST + "/runtime/backend.js");
process.env.C64RE_PROCESS_ROLE = "the assistant (MCP)";
try { await be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: Number(process.env.PORT) }, { token: process.env.TOKEN }); console.log("READY"); }
catch (e) { console.log("FAILED " + e.message); process.exit(3); }
setInterval(() => {}, 1000);
`;

const http = async (path, init) => {
  const r = await fetch(BASE + path, init);
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: r.status, json, text };
};
const post = (path, body) => http(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const allReplies = [];
const get = async (path) => { const r = await http(path); allReplies.push(r.text); return r; };

async function wsc(url) {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const c = { bins: [], pending: new Map(), nid: 1, ws, closed: false };
  ws.on("message", (d, isBin) => {
    if (isBin) { c.bins.push(new Uint8Array(d)); return; }
    const m = JSON.parse(d.toString());
    if (m.id != null && c.pending.has(m.id)) { const p = c.pending.get(m.id); c.pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
  });
  ws.on("close", () => { c.closed = true; });
  await new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });
  c.call = (method, params = {}) => new Promise((res, rej) => { const id = c.nid++; c.pending.set(id, { res, rej }); ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); });
  return c;
}

const fake = await startFakeTrx64u({ token: TOKEN, omit: ["session/type"] });
let workbench;
try {
  workbench = spawn(process.execPath, [join(DIST, "workspace-ui/server.js"), "--port", String(HTTP_PORT), "--project", PROJ, "--api-only"], { cwd: join(SANDBOX, "cwd"), env: baseEnv, stdio: ["ignore", "pipe", "pipe"] });
  children.push(workbench);
  workbench.stdout.on("data", (d) => { workbenchLog += d; });
  workbench.stderr.on("data", (d) => { workbenchLog += d; });
  check(await until(async () => { try { return (await http("/api/config")).status === 200; } catch { return false; } }, 30000), "the workbench server starts on a free port");

  // ═══ a ═══
  head("a  another process holds the board: the workbench says who, opens nothing");
  const holder = startChild(HOLDER, { ...baseEnv, DIST, PORT: String(fake.port), TOKEN });
  const ready = await holder.line(/^(READY|FAILED)/);
  check(ready === "READY", "an assistant process selects the board and holds it", ready ?? holder.stderr());
  const hrec = JSON.parse(readFileSync(join(STATE, "c64u-holder.json"), "utf8"));
  const before = fake.connections.length;
  // The workbench reads the machine-wide selection with a short cache: it follows another process's select within a moment.
  await until(async () => (await http("/api/runtime/backend")).json?.kind === "c64u", 8000);
  const v1 = await get("/api/runtime/backend");
  check(v1.json?.kind === "c64u" && v1.json.holder?.state === "other" && v1.json.holder.heldBy?.client === hrec.client && v1.json.holder.canTake === false, "/api/runtime/backend: held by the other process, no take", v1.text.slice(0, 300));
  check(new RegExp(`is held by ${hrec.client.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} since ${hrec.since.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(v1.json?.holder?.text ?? ""), "…\"held by <client> since <time>\" from the holder file", v1.json?.holder?.text);
  check(v1.json?.runtimeWsUrl === "" && /is held by/.test(v1.json?.envError ?? ""), "…the page gets no WS URL, only the reason");
  const cfg = await get("/api/config");
  check(cfg.json?.backend === "c64u" && cfg.json.runtimeWsUrl === "", "/api/config names no endpoint while another process holds the board");
  const sel1 = await post("/api/runtime/backend/select", { backend: "c64u", host: "127.0.0.1", rpcPort: fake.port, token: TOKEN, confirmed: true });
  check(sel1.status === 502 && /is held by/.test(sel1.json?.error ?? "") && /does not take it from a live session/.test(sel1.json?.error ?? ""), "a select against a live holder is refused by the holder's name", sel1.text.slice(0, 200));
  check(fake.connections.length === before, "the workbench opened NO connection to the board", `${before} → ${fake.connections.length}`);

  holder.child.kill("SIGKILL"); await holder.exited;
  const v2 = await get("/api/runtime/backend");
  check(v2.json?.holder?.state === "none" && v2.json.holder.canTake === true && /selected, not held/.test(v2.json.holder.text ?? ""), "the holder gone: \"selected, not held\", take is offered", v2.text.slice(0, 300));
  check(fake.connections.length === before, "…and still no connection (nothing takes the board by itself)");

  // ═══ b ═══
  head("b  the workbench selects: it holds the board and serves its browser the board's picture");
  const sel2 = await post("/api/runtime/backend/select", { backend: "c64u", host: "127.0.0.1", rpcPort: fake.port, token: TOKEN, streamHost: "127.0.0.1", confirmed: true });
  allReplies.push(sel2.text);
  check(sel2.status === 200 && sel2.json?.ok === true && sel2.json.holder?.state === "this", "select (host, port, token, stream host) → ok, this workbench holds it", sel2.text.slice(0, 300));
  const rec2 = JSON.parse(readFileSync(join(STATE, "c64u-holder.json"), "utf8"));
  check(rec2.pid === workbench.pid && /^c64re-ui-\d+@/.test(rec2.client), "the holder file names the workbench process, client c64re-ui-…", JSON.stringify(rec2));
  check(fake.holder?.client.startsWith("c64re-ui-") && fake.connections.at(-1).token === TOKEN, "the fake saw the workbench's connection with the token");
  const cfg2 = await get("/api/config");
  const wsUrl = cfg2.json?.runtimeWsUrl;
  check(/^ws:\/\/127\.0\.0\.1:\d+$/.test(wsUrl ?? "") && cfg2.json.backend === "c64u", "/api/config names the workbench's own runtime WS URL", wsUrl);
  const c = await wsc(wsUrl);
  const ping = await c.call("ping");
  check(ping.runtime_version === "trx64-runtime/2" && ping.backend === "c64u" && ping.device?.product === "C64 Ultimate", "the URL serves ping: the daemon's wire, backend c64u, the device's identity", JSON.stringify(ping).slice(0, 200));
  const st = await c.call("session/state");
  check(st?.cpu !== undefined && fake.callsOf("session/state").length >= 1, "a call goes over the held connection (session/state)");
  check(await until(() => c.bins.some((b) => b[0] === 0x01), 6000), "0x01 video frames from the fake's UDP stream arrive on the browser's WS", `${c.bins.length} binary messages`);
  const v = c.bins.find((b) => b[0] === 0x01);
  check(v && v.length > 100, "…a frame carries the picture payload", `${v?.length} bytes`);
  await c.call("audio/start");
  check(await until(() => c.bins.some((b) => b[0] === 0x02), 6000), "0x02 audio frames follow audio/start");
  const refused = await c.call("session/type", { text: "x" }).then(() => "ok", (e) => e.message);
  check(refused !== "ok", "a method the device does not list is refused by name through the same door", refused);
  const refusedOrigin = await new Promise((res) => { const w = new WebSocket(wsUrl, { headers: { Origin: "http://evil.example" } }); w.once("open", () => { w.close(); res("open"); }); w.once("error", () => res("refused")); w.once("unexpected-response", () => res("refused")); });
  check(refusedOrigin === "refused", "a page of another origin is refused");

  const tf = join(STATE, "c64u-tokens.json");
  check(existsSync(tf) && (statSync(tf).mode & 0o777) === 0o600 && JSON.parse(readFileSync(tf, "utf8"))["127.0.0.1"]?.token === TOKEN, "the token the workbench's select was given is kept for the host, mode 0600");
  const files = readdirSync(STATE).filter((f) => f !== "c64u-tokens.json").map((f) => statSync(join(STATE, f)).isFile() ? readFileSync(join(STATE, f), "utf8") : "").join("\n");
  check(!files.includes(TOKEN) && !allReplies.some((t) => t.includes(TOKEN)) && !workbenchLog.includes(TOKEN), "the token is in no state file but c64u-tokens.json, no reply and no log of the workbench");
  const v3 = await get("/api/runtime/backend");
  check(v3.json?.holder?.state === "this" && v3.json.runtimeWsUrl === wsUrl, "/api/runtime/backend: held by this workbench, the same URL");

  // ═══ c ═══
  head("c  select emulator: the board is released, the door closes");
  const sel3 = await post("/api/runtime/backend/select", { backend: "emulator", confirmed: true });
  check(sel3.status === 200 && sel3.json?.kind === "emulator", "select emulator → ok", sel3.text.slice(0, 200));
  check(await until(() => fake.holder === null), "the board is free (the connection ended)");
  check(!existsSync(join(STATE, "c64u-holder.json")), "the holder file is gone");
  check(await until(() => c.closed, 4000), "the browser's WS door is closed");
  const cfg3 = await get("/api/config");
  check(cfg3.json?.backend === "emulator" && cfg3.json.runtimeWsUrl === `ws://127.0.0.1:${EMU_PORT}`, "/api/config names the emulator again");

  // ═══ d ═══
  head("d  the built UI");
  const assets = join(ROOT, "ui/dist/assets");
  const bundle = existsSync(assets) ? readdirSync(assets).filter((f) => f.endsWith(".js")).map((f) => readFileSync(join(assets, f), "utf8")).join("\n") : "";
  check(/stream host \(optional\)/.test(bundle) && /token \(optional\)/.test(bundle) && /be923-holder/.test(bundle), "the bundle carries the host / port / token / stream-host form and the held-by line");
  check(!/REST password|Start monitor/.test(bundle), "…and nothing of the REST password or the monitor start");
} catch (e) {
  check(false, `unexpected: ${e instanceof Error ? e.stack : e}`);
} finally {
  for (const ch of children) { try { ch.kill("SIGTERM"); } catch { /* gone */ } }
  await sleep(300);
  for (const ch of children) { try { ch.kill("SIGKILL"); } catch { /* gone */ } }
  await fake.close();
  const { rmSync } = await import("node:fs");
  rmSync(SANDBOX, { recursive: true, force: true });
  check(!existsSync(SANDBOX), "the sandbox is removed");
}
console.log(`\n${failCount === 0 ? "PASS" : "FAIL"}: ${pass} checks passed, ${failCount} failed`);
process.exit(failCount === 0 ? 0 : 1);
