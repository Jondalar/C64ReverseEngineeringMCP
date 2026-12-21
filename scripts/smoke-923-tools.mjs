#!/usr/bin/env node
// Spec 923 — the backend choice as the tools see it, against the fake trx64u.
//
// Hermetic: the fake listens on 127.0.0.1 on a port the OS chose, the state directory is a temp one, the
// emulator daemon is pointed at a closed port. Nothing here reaches port 4312, the LAN or a real board.
//
//   J  no silent fallback; the emulator is the default; a select that fails leaves the old choice; select back releases
//   K  sandboxes, reels and scenario runs stay on the emulator (the module graph, and the board seeing nothing)
//   L  the MCP tool over stdio: runtime_backend list / probe / select / release, status names the backend, the gate
//      refuses in the tool's answer, an unlisted method is refused by name
//
// Exit 0 = pass, 1 = fail.   npm run smoke:923-tools
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFakeTrx64u } from "./lib/fake-trx64u.mjs";
import { startMcp } from "./lib/mcp-stdio.mjs";
import { testTmpDir } from "./lib/neutral-tmp.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, failCount = 0;
const check = (c, m, d = "") => { c ? pass++ : failCount++; console.log(`  ${c ? "PASS" : "FAIL"}  ${m}${!c && d ? `  (${String(d).slice(0, 300)})` : ""}`); };
const head = (t) => console.log(`\n── ${t}`);
const dist = (p) => import(pathToFileURL(join(ROOT, "dist", p)).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await sleep(30); } return !!(await f()); };
const rejects = async (p) => { try { await p; return undefined; } catch (e) { return e instanceof Error ? e.message : String(e); } };

if (!existsSync(join(ROOT, "dist/runtime/backend.js"))) { console.log("FAIL  dist is not built (npm run build:mcp)"); process.exit(1); }

const closedPort = await new Promise((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const stateDirs = [];
const freshState = () => { const d = testTmpDir("c64re-923t-state-"); stateDirs.push(d); process.env.C64RE_STATE_DIR = d; return d; };
process.env.C64RE_RUNTIME_ENDPOINT = `ws://127.0.0.1:${closedPort}`;
process.env.C64RE_RUNTIME_AUTOSTART = "0";
process.env.C64RE_C64U_UI_PORT = String(closedPort); // a refused grant is a closed port here, never this machine's port 80
process.env.C64RE_C64U_VIDEO_PORT = "0";
process.env.C64RE_C64U_AUDIO_PORT = "0";
delete process.env.C64RE_RUNTIME_BACKEND;
freshState();

const be = await dist("runtime/backend.js");
const { emulatorDaemon } = await dist("runtime/daemon-client.js");
const { ProjectKnowledgeService } = await dist("project-knowledge/service.js");
const proj = testTmpDir("c64re-923t-proj-");
new ProjectKnowledgeService(proj).initProject({ name: "923t" });
mkdirSync(join(proj, "media"), { recursive: true });
const PRG = Buffer.from([0x01, 0x08, 0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x31, 0x00, 0x00, 0x00, 0x60]);
const prgPath = join(proj, "media", "game.prg");
writeFileSync(prgPath, PRG);

const fakes = [];
const fake = async (o = {}) => { const f = await startFakeTrx64u(o); fakes.push(f); return f; };
const TOKEN = "tools-token-923";

try {
  head("J  no silent fallback; the emulator is the default");
  {
    be.resetBackendForTests();
    check(be.activeBackend() === emulatorDaemon && be.activeBackend().kind === "emulator", "with nothing chosen the active backend is the emulator client");
    check(be.runtimeDaemon.kind === "emulator", "the tools' facade reaches it");
    const p = be.parseBackendSpec("c64u:127.0.0.1:4400");
    check(be.parseBackendSpec("emulator").kind === "emulator" && p.host === "127.0.0.1" && p.rpcPort === 4400, "C64RE_RUNTIME_BACKEND=emulator|c64u:<host>[:<runtime port>] parses");
    check(/is not a backend/.test(await rejects((async () => be.parseBackendSpec("c64u"))()) ?? ""), "anything else is an error, not a default");
    process.env.C64RE_RUNTIME_BACKEND = "ultimate-please";
    be.resetBackendForTests();
    const e2 = await rejects((async () => be.runtimeDaemon.state("shared"))());
    check(/is not a backend/.test(e2 ?? "") && /Nothing falls back/.test(e2 ?? ""), "an invalid environment value is an error on every call — never the emulator", e2?.slice(0, 80));
    delete process.env.C64RE_RUNTIME_BACKEND;
    be.resetBackendForTests();

    // a select that fails leaves the old choice
    const tok = await fake({ token: TOKEN });
    const e3 = await rejects(be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: tok.port }, { token: "wrong" }));
    check(/refused the token/.test(e3 ?? "") && be.activeBackend() === emulatorDaemon && !existsSync(join(process.env.C64RE_STATE_DIR, "c64u-holder.json")), "a refused token: named, the emulator stays selected, nothing held", e3?.slice(0, 100));
    const dead = await rejects(be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: closedPort }));
    check(/nothing answers/.test(dead ?? "") && be.activeBackend() === emulatorDaemon, "an unreachable board: named, choice unchanged", dead?.slice(0, 100));
    const live = await fake({});
    await be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: live.port });
    check(be.activeBackend().kind === "c64u" && live.holder !== null, "select by hand makes the board active and holds it");
    // a board that stops answering: an error naming it, the choice stays, no quiet switch
    live.dropHolder();
    await until(() => live.holder === null);
    const e4 = await rejects(be.runtimeDaemon.state("shared"));
    check(/C64 Ultimate 127\.0\.0\.1/.test(e4 ?? "") && be.activeBackend().kind === "c64u" && be.activeBackend() !== emulatorDaemon, "a board that went away: an error naming it, the choice stays — no quiet switch to the emulator", e4?.slice(0, 120));
    check(live.connections.length === 1, "…and nothing reconnected by itself", `${live.connections.length} connections`);
    const back = await be.selectBackend({ kind: "emulator" });
    check(back.identity.kind === "emulator" && be.activeBackend() === emulatorDaemon && !existsSync(join(process.env.C64RE_STATE_DIR, "c64u-holder.json")), "select emulator returns to the emulator and removes the holder file");
    check(emulatorDaemon.screenshot !== undefined && typeof emulatorDaemon.call === "function", "the emulator client keeps its whole typed surface");
  }

  head("K  sandboxes, reels and scenario runs stay on the emulator");
  {
    const SRC = join(ROOT, "src");
    const seen = new Set();
    const bad = [];
    const importRe = /(?:from\s+|import\s*\(\s*)["'](\.[^"']+)["']/g;
    const walk = (file) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(importRe)) {
        const target = resolve(dirname(file), m[1]).replace(/\.js$/, ".ts");
        if (!existsSync(target)) continue;
        if (/runtime\/(backend|daemon-client|c64u\/|c64u-streams\/)/.test(target) || /runtime-methods/.test(target)) bad.push(`${file.replace(SRC + "/", "")} → ${target.replace(SRC + "/", "")}`);
        else walk(target);
      }
    };
    for (const r of ["reel/run-sandbox.ts", "reel/sandbox-session.ts", "reel/run-scenario.ts", "reel/record-scenario.ts", "scenario/cli.ts", "cost/capture.ts", "server-tools/runtime-sandbox.ts", "server-tools/scene-reel.ts", "sandbox/trx64cli.ts"]) walk(join(SRC, r));
    check(bad.length === 0, "no module of the sandbox / reel / scenario-run graph imports the backend, the daemon client or the C64U code", bad.join("; "));
    check(seen.size > 15, "…and the walk really covered the graph", `${seen.size} modules`);
    const direct = [];
    const scan = (dir) => { for (const f of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, f.name); if (f.isDirectory()) scan(p); else if (f.name.endsWith(".ts")) { const src = readFileSync(p, "utf8"); if (/emulatorDaemon|runtimeDaemon\b[^;]*daemon-client/.test(src) || /import\([^)]*daemon-client[^)]*\)[\s\S]{0,40}runtimeDaemon/.test(src)) direct.push(p.replace(SRC + "/", "")); } } };
    scan(SRC);
    check(direct.every((p) => p === "runtime/daemon-client.ts" || p === "runtime/backend.ts"), "no tool imports the emulator client directly — every runtimeDaemon comes from backend.ts", direct.join(", "));
    const sim = await fake({});
    await be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: sim.port });
    const n0 = sim.calls.length;
    const sb = await dist("reel/run-sandbox.js");
    check(typeof sb.runSandbox === "function" && sb.sharedRuntimePort({}) === 4312, "with a C64U selected the sandbox module is unchanged: it still names the shared emulator port only to refuse it");
    check(sim.calls.length === n0, "…and the board saw nothing of it");
    await be.selectBackend({ kind: "emulator" });
  }
} finally {
  be.resetBackendForTests();
}

head("L  the MCP tool over stdio");
{
  const sim = await fake({ token: TOKEN, omit: ["session/key_down"] });
  const lState = freshState();
  const mcp = startMcp({ root: ROOT, cwd: proj, env: { C64RE_PROJECT_DIR: proj, C64RE_RUNTIME_AUTOSTART: "0", C64RE_STATE_DIR: lState, C64RE_C64U_VIDEO_PORT: "0", C64RE_C64U_AUDIO_PORT: "0", C64RE_C64U_UI_PORT: String(closedPort) } });
  const { call, rpc } = mcp;
  try {
    const onboarded = await call("agent_onboard", { project_dir: proj });
    check(onboarded.length > 0 && !/# tool error/.test(onboarded), "agent_onboard runs with the emulator down (the health probe is the active backend's)");
    const list = await rpc("tools/list", {});
    const tool = (list.result?.tools ?? []).find((t) => t.name === "runtime_backend");
    check(!!tool, "runtime_backend is on the default surface");
    check(/^See and choose WHICH RUNTIME/.test(tool?.description ?? "") && /Not for starting a machine of your own/.test(tool.description), "its description says what it is for and what it is not for");
    check(!/\bREST\b|\bident\b|trxmon|broadcast|Spec \d/.test(tool?.description ?? "") && !/rest_port|ident_port|start_monitor|password/.test(JSON.stringify(tool?.inputSchema ?? {})), "…names no REST, ident, trxmon start or spec number, and takes no scan/REST parameters", `${(tool?.description ?? "").match(/\bREST\b|\bident\b|trxmon|broadcast|Spec \d/)} ${Object.keys(tool?.inputSchema?.properties ?? {})}`);
    const hostArg = `127.0.0.1:${sim.port}`;
    const ls = await call("runtime_backend", { action: "list", hosts: [hostArg], token: TOKEN });
    check(/Emulator — ACTIVE/.test(ls) && /OFFERED \(selectable\)/.test(ls), "list: the emulator is ACTIVE; the named board is probed and offered", ls.replace(/\n/g, " | ").slice(0, 200));
    check(JSON.parse(readFileSync(join(lState, "c64u-tokens.json"), "utf8"))["127.0.0.1"]?.token === TOKEN, "the token the device accepted is kept for the host");
    rmSync(join(lState, "c64u-tokens.json"));
    const n0 = sim.connections.length;
    const probe = await call("runtime_backend", { action: "probe", host: hostArg });
    check(/NEEDS ITS TOKEN|TOKEN/i.test(probe) && /ui\.token/.test(probe), "probe without a token (none kept, the device's UI port closed): the board wants one, the sentence says where it comes from", probe.replace(/\n/g, " | ").slice(0, 200));
    check(sim.holder === null && sim.connections.length === n0 + 1, "…a probe gives the slot back (connect, ping, close)");
    const sel0 = await call("runtime_backend", { action: "select", backend: "c64u", host: hostArg });
    check(/needs its token/.test(sel0) && sim.holder === null, "select without the token: refused with the way out, nothing held", sel0.slice(0, 160));
    const sel = await call("runtime_backend", { action: "select", backend: "c64u", host: hostArg, token: TOKEN });
    check(/^Selected: C64 Ultimate 127\.0\.0\.1/.test(sel) && /held by this process/.test(sel) && sim.holder?.client.startsWith("c64re-mcp-"), "select: names the board, says this process holds it", sel.split("\n")[0]);
    check(!sel.includes(TOKEN) && !readdirSync(lState).filter((f) => f !== "c64u-tokens.json").some((f) => readFileSync(join(lState, f), "utf8").includes(TOKEN)), "the token is in no answer and no state file");
    const lst2 = await call("runtime_backend", { action: "list", hosts: [hostArg] });
    check(/held by this process/.test(lst2) && /heldHere|held by this process; answered on its held connection/.test(lst2) && sim.connections.length === n0 + 3, "list: the selection says held by this process; the held board is pinged on its held connection, never connected twice", lst2.replace(/\n/g, " | ").slice(0, 240));
    const status = await call("runtime_session_status", { session_id: "shared" });
    check(/^Runtime session status \(C64 Ultimate\)/.test(status) && /Backend: C64 Ultimate 127\.0\.0\.1 — real hardware/.test(status), "runtime_session_status names the backend and the device", status.split("\n").slice(0, 2).join(" | "));
    check(new RegExp(`Project: ${realpathSync(proj).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(status) || new RegExp(`Project: ${proj.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(status), "…its project line names the project the emulator-pass gate looks in", status.split("\n").filter((l) => /Project/.test(l)).join(" | "));
    const typed = await call("runtime_type", { session_id: "shared", text: "run\\r" });
    check(!/# tool error/.test(typed) && sim.callsOf("session/type").length === 1, "runtime_type reaches the board over the held connection", typed.slice(0, 120));
    const gate = await call("runtime_load_prg", { session_id: "shared", prg_path: prgPath });
    check(/has no green emulator run in this project/.test(gate) && /game\.prg \(sha256/.test(gate) && sim.callsOf("upload/begin").length === 0, "runtime_load_prg: refused by the gate, in the tool's answer, nothing uploaded");
    const refused = await call("runtime_trace_start", { session_id: "shared", hypothesis: "$C000 is written by the loader at $0810 I read", domains: ["c64-cpu"] });
    check(/trace\/start_domains/.test(refused) && /trace on/.test(refused), "a trace tool: the refusal names the method and the way out", refused.slice(0, 160));
    const backEmu = await call("runtime_backend", { action: "select", backend: "emulator" });
    check(/Selected: Emulator/.test(backEmu) && await until(() => sim.holder === null), "select emulator: back to the emulator, board released");
    check(!existsSync(join(lState, "c64u-holder.json")), "…the holder file is gone");
  } finally {
    mcp.stop();
  }
}

for (const f of fakes) { try { await f.close(); } catch { /* closed */ } }
for (const d of stateDirs) rmSync(d, { recursive: true, force: true });
rmSync(proj, { recursive: true, force: true });
console.log(`\n${failCount ? "FAIL" : "PASS"}: ${pass} checks passed, ${failCount} failed`);
process.exit(failCount ? 1 : 0);
