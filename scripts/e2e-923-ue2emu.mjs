#!/usr/bin/env node
// Spec 923 S8 (first half) — the REAL trx64u (the firmware's CI build of the .cor and its app) under ue2emu, headless,
// driven by C64RE's own client.
//
// Everything here is local: the emulator runs on user-mode networking with the guest's TCP 80 and 4312 forwarded to free
// ports of 127.0.0.1, in a temp directory, and is ended on exit (and by its own --max-seconds, and when this script dies).
// Nothing touches port 4312 of this machine, the LAN, the shared session or a real board.
//
//   (a) no token, none stored → C64RE asks the device itself (POST /v1/ui/grant), is refused (the launcher took the one grant), says
//       -32010 with the ui.token sentence and holds nothing; a wrong token → -32011, nothing stored
//   (b) select with the token → ping trx64-runtime/2, backend c64u, `device` and `limits` shown
//   (c) a second C64RE process → "held by" from the holder file, without connecting; a raw second WebSocket (this harness,
//       not C64RE) → -32001 naming the holder's client name
//   (e) after a release, select with NO token: the stored token is used, and the time release → re-select is measured
//   (d) a method the device lists works (session/state, monitor/exec); an input method it does not list is refused by name
//   media / streams: run when the device lists upload/begin + the media methods / stream/start; else
//       "SKIPPED (device does not list X yet)"
//
// The launcher takes the device's one grant (the person at the board's UI service); C64RE's own grant is then refused, which is what (a) shows.
// The token file C64RE keeps lives in this run's temp state directory. The token is never printed or written by this script.
//
// Inputs (SKIPPED loudly, exit 0, when one is missing; override by env):
//   C64RE_E2E_UE2EMU     ~/Development/u64-emulator/target/release/ue2emu
//   C64RE_E2E_ROMS       ~/Development/u64-emulator/firmware/1541ultimate/roms
//   C64RE_E2E_TRX64U     a directory with trx64u.cor and trx64u.elf (the CI build)
//   C64RE_E2E_EMU_OPS    the directory with the firmware repo's emu_ops.py (the recipe the launcher imports)
//
// Exit 0 = pass or skipped, 1 = fail.   npm run e2e:923-ue2emu
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { WebSocket } from "ws";
import { testTmpDir } from "./lib/neutral-tmp.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const HOME = homedir();
let pass = 0, failCount = 0, skipped = 0;
const check = (c, m, d = "") => { c ? pass++ : failCount++; console.log(`  ${c ? "PASS" : "FAIL"}  ${m}${d ? `  (${d})` : ""}`); };
const skip = (m) => { skipped++; console.log(`  SKIPPED  ${m}`); };
const head = (t) => console.log(`\n── ${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rejects = async (p) => { try { await p; return undefined; } catch (e) { return e; } };
const until = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await sleep(100); } return false; };
const dist = (p) => import(pathToFileURL(join(DIST, p)).href);

// ---- inputs
const env = process.env;
const inputs = {
  ue2emu: env.C64RE_E2E_UE2EMU ?? join(HOME, "Development/u64-emulator/target/release/ue2emu"),
  roms: env.C64RE_E2E_ROMS ?? join(HOME, "Development/u64-emulator/firmware/1541ultimate/roms"),
  // The firmware's CI build has no fixed home on this machine: name it every run.
  build: env.C64RE_E2E_TRX64U ?? "(C64RE_E2E_TRX64U not set)",
  emuOps: env.C64RE_E2E_EMU_OPS ?? join(HOME, "Development/TRX64-Ultimate-u46/software/trx64u/tools"),
};
const needs = [
  [inputs.ue2emu, "ue2emu (C64RE_E2E_UE2EMU)"],
  [join(inputs.roms, "kernal.901227-03.bin"), "the ROM folder (C64RE_E2E_ROMS)"],
  [join(inputs.build, "trx64u.cor"), "trx64u.cor of the CI build (C64RE_E2E_TRX64U)"],
  [join(inputs.build, "trx64u.elf"), "trx64u.elf of the CI build (C64RE_E2E_TRX64U)"],
  [join(inputs.emuOps, "emu_ops.py"), "emu_ops.py of the firmware repo (C64RE_E2E_EMU_OPS)"],
];
const missing = needs.filter(([p]) => !existsSync(p));
if (missing.length) {
  console.log("SKIPPED: e2e-923-ue2emu did NOT run — missing input(s):");
  for (const [p, what] of missing) console.log(`  - ${what}: ${p}`);
  process.exit(0);
}
if (!existsSync(join(DIST, "runtime/backend.js"))) { console.log("FAIL  dist is not built (npm run build:mcp)"); process.exit(1); }

// ---- state of this run: a temp state dir (selection + holder file), a project with a recorded pass for the media
const state = testTmpDir("c64re-923e-state-");
process.env.C64RE_STATE_DIR = state;
process.env.C64RE_RUNTIME_AUTOSTART = "0";
process.env.C64RE_RUNTIME_ENDPOINT = "ws://127.0.0.1:1"; // the emulator daemon is never started or reached
delete process.env.C64RE_RUNTIME_BACKEND;
const proj = testTmpDir("c64re-923e-proj-");
mkdirSync(join(proj, "knowledge"), { recursive: true });

// ---- start the real trx64u under ue2emu
head("start: trx64u (the CI .cor and app) under ue2emu, headless");
const launcher = spawn("python3", ["-I", join(ROOT, "scripts/lib/ue2emu-trx64u-launch.py"),
  "--emu-ops-dir", inputs.emuOps, "--cor", join(inputs.build, "trx64u.cor"), "--app", join(inputs.build, "trx64u.elf"),
  "--ue2emu", inputs.ue2emu, "--roms", inputs.roms], { stdio: ["pipe", "pipe", "pipe"] });
let launcherEnded = false;
launcher.once("exit", () => { launcherEnded = true; });
const stop = () => { try { launcher.stdin.write("quit\n"); launcher.stdin.end(); } catch { /* gone */ } setTimeout(() => { try { launcher.kill("SIGKILL"); } catch { /* gone */ } }, 20000).unref(); };
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { stop(); setTimeout(() => process.exit(130), 500); });
process.on("exit", () => { try { launcher.kill("SIGKILL"); } catch { /* gone */ } });
let errTail = "";
launcher.stderr.on("data", (d) => { errTail = (errTail + d).slice(-4000); });
const ready = await new Promise((res) => {
  const rl = createInterface({ input: launcher.stdout });
  const t = setTimeout(() => res({ event: "failed", why: "no READY within 6 minutes" }), 360000);
  rl.on("line", (l) => { try { const j = JSON.parse(l); if (j.event) { clearTimeout(t); res(j); } } catch { /* not ours */ } });
  launcher.once("exit", () => { clearTimeout(t); res({ event: "failed", why: "the launcher ended" }); });
});
if (ready.event !== "ready") {
  console.log(`FAIL  the board did not come up: ${ready.why}`);
  console.log(errTail.split("\n").slice(-15).join("\n"));
  stop();
  process.exit(1);
}
const MON = ready.mon;
const TOKEN = ready.token || undefined; // never printed
process.env.C64RE_C64U_UI_PORT = String(ready.rest);
check(true, `trx64u is up under ue2emu: runtime socket on 127.0.0.1:${MON}, ${TOKEN ? "its UI service asked for a token and the harness handed one over" : "the service asked for no token"}`);

const be = await dist("runtime/backend.js");
const { RpcLinkError } = await dist("runtime/c64u/rpc-link.js");
const { BackendRefusal } = await dist("runtime/c64u/c64u-backend.js");
const { recordEmulatorPass } = await dist("runtime/emulator-pass.js");
const holderFile = join(state, "c64u-holder.json");
const selectionFile = join(state, "runtime-selection.json");
const tokensFile = join(state, "c64u-tokens.json");
const spec = { kind: "c64u", host: "127.0.0.1", rpcPort: MON };

try {
  // ═══ (a) the token ═══════════════════════════════════════════════════════════════════════════════════
  head("(a) the token");
  if (!TOKEN) skip("the device's service did not ask for a token: the gate is off, so -32010 / -32011 cannot be shown");
  else {
    const noTok = await rejects(be.selectBackend(spec, {}));
    check(noTok instanceof RpcLinkError && noTok.code === -32010 && /POST \/v1\/ui\/grant/.test(noTok.message) && /ui\.token/.test(noTok.message), "no token, none stored → C64RE asked the device (its grant is refused), says -32010 and where the token is (ui.token in the core's folder)", noTok?.message?.slice(0, 260));
    check(!existsSync(tokensFile), "…and stored nothing");
    check(!existsSync(holderFile) && !existsSync(selectionFile), "…and it holds nothing: no holder file, no selection");
    const bad = await rejects(be.selectBackend(spec, { token: "0".repeat(TOKEN.length) === TOKEN ? "1".repeat(TOKEN.length) : "0".repeat(TOKEN.length) }));
    check(bad instanceof RpcLinkError && bad.code === -32011 && /refused the token/.test(bad.message), "a wrong token → -32011, the token refused", bad?.message?.slice(0, 160));
    check(!existsSync(holderFile) && !existsSync(selectionFile) && !existsSync(tokensFile), "…and it holds nothing and stored nothing either");
  }

  // ═══ (b) select ═════════════════════════════════════════════════════════════════════════════════════
  head("(b) select with the token");
  const sel = await be.selectBackend(spec, { token: TOKEN, projectDir: proj, streamHost: "10.0.2.2" });
  const d = sel.identity.device;
  check(sel.identity.kind === "c64u" && d.runtimeVersion === "trx64-runtime/2", "ping: trx64-runtime/2, backend c64u", `${sel.identity.kind} ${d.runtimeVersion}`);
  console.log(`        device: ${d.product} / core ${d.core} ${d.coreVersion} / firmware ${d.firmwareVersion} (${d.gitCommit ?? "no git"}) / video ${JSON.stringify(d.video)?.slice(0, 140)}`);
  console.log(`        limits: ${JSON.stringify(d.limits)}   client: ${d.client}`);
  check(!!d.product && !!d.core && !!d.coreVersion && !!d.firmwareVersion, "ping.device is shown: product, core, core version, firmware");
  check(!!d.limits && typeof d.limits.max_upload === "number" && typeof d.limits.max_chunk === "number", "ping.limits is shown: max_upload, max_chunk");
  check(/^c64re-mcp-\d+@/.test(d.client ?? ""), "the device knows C64RE by client=c64re-mcp-<pid>@<host>", d.client);
  check(existsSync(holderFile) && existsSync(selectionFile), "the holder file and the selection exist");
  const holder = JSON.parse(readFileSync(holderFile, "utf8"));
  check(existsSync(tokensFile) && (statSync(tokensFile).mode & 0o777) === 0o600 && JSON.parse(readFileSync(tokensFile, "utf8"))["127.0.0.1"]?.token === TOKEN, "the accepted token is kept for this host, mode 0600");
  check(holder.pid === process.pid && holder.client === d.client && !JSON.stringify(holder).includes(TOKEN ?? "\u0000"), "the holder file names this process, and holds no secret");
  const rd = be.runtimeDaemon;
  console.log(`        capability gaps: ${(d.capabilityGaps ?? []).join(", ") || "none"}`);

  // ═══ (c) held by ════════════════════════════════════════════════════════════════════════════════════
  head("(c) a second client");
  const OTHER = `
    const be = await import(process.env.DIST + "/runtime/backend.js");
    process.env.C64RE_PROCESS_ROLE = "the workbench";
    const out = {};
    try { await be.runtimeDaemon.call("session/state", {}); out.call = "ok"; } catch (e) { out.call = e.message; }
    console.log("RESULT " + JSON.stringify(out));
    process.exit(0);`;
  const other = await new Promise((res) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", OTHER], { env: { ...process.env, DIST, C64RE_STATE_DIR: state }, stdio: ["ignore", "pipe", "pipe"] });
    let o = ""; c.stdout.on("data", (x) => { o += x; }); c.on("exit", () => res(o));
    setTimeout(() => { try { c.kill("SIGKILL"); } catch { /* gone */ } }, 30000).unref();
  });
  const otherRes = JSON.parse((other.match(/RESULT (.*)/) ?? [])[1] ?? "{}");
  check(/is held by c64re-mcp-\d+@\S+ since /.test(otherRes.call ?? "") && !/the device says|port 4312 is held/.test(otherRes.call ?? ""), "a second C64RE process answers \"held by <client> since <time>\" from the holder file — it did not connect (no device text in it)", (otherRes.call ?? other).slice(0, 170));
  const raw = await new Promise((res) => {
    const ws = new WebSocket(`ws://127.0.0.1:${MON}/?av=0${TOKEN ? `&t=${encodeURIComponent(TOKEN)}` : ""}&client=raw-harness`);
    const r = { messages: [], close: undefined };
    ws.on("message", (m) => r.messages.push(JSON.parse(String(m))));
    ws.on("close", (code, reason) => { r.close = { code, reason: String(reason) }; res(r); });
    ws.on("error", () => { /* surfaced through close */ });
    setTimeout(() => res(r), 8000).unref();
  });
  const err = raw.messages.find((m) => m.error);
  check(err?.id === null && err?.error?.code === -32001 && /c64re-mcp-/.test(err?.error?.message ?? "") && raw.close?.code === 1013, "a raw second WebSocket (the harness) → -32001 naming c64re-mcp-…, close 1013", `${err?.error?.message?.slice(0, 120)} / close ${raw.close?.code}`);

  // ═══ (d) methods ════════════════════════════════════════════════════════════════════════════════════
  head("(d) a listed method works, an unlisted input method is refused by name");
  const st = await rd.call("session/state", {});
  check(st && typeof st === "object" && (st.cpu || st.runState !== undefined || st.paused !== undefined), "session/state (listed) answers", JSON.stringify(st).slice(0, 140));
  const mon = await rd.call("monitor/exec", { command: "r" });
  check(mon && JSON.stringify(mon).length > 2, "monitor/exec \"r\" (listed) answers", JSON.stringify(mon).slice(0, 140));
  const mem = await rd.call("session/read_memory", { addr: 0xe000, length: 8, lens: "cpu" });
  check(Array.isArray(mem?.bytes) && mem.bytes.length === 8, "session/read_memory $E000 (the KERNAL) answers 8 bytes", JSON.stringify(mem?.bytes));
  const unlisted = ["session/type", "session/key_down", "session/joystick_set"].find((m) => !(rd.capabilityMethods ?? new Set()).has(m));
  if (!unlisted) skip("the device lists every input method: nothing unlisted to refuse (the fake covers that in smoke:923)");
  else {
    const e = await rejects(rd.call(unlisted, { text: "A", key: "A", port: 2 }));
    check(e instanceof BackendRefusal && /does not serve input yet/.test(e.message), `${unlisted} (not listed by the device) → refused by name, nothing sent`, e?.message?.slice(0, 120));
  }

  // ═══ input (before media: the media section leaves a program looping) ═════════════════════════════
  head("input: typing, keys and joysticks (when the device lists them)");
  const lists = (m) => (rd.capabilityMethods ?? new Set()).has(m);
  if (!lists("session/type")) skip("device does not list session/type yet");
  else {
    const t = await rd.call("session/type", { text: "PRINT 6*7\r" });
    check(t && t.queued !== undefined, "session/type answers {queued}", JSON.stringify(t).slice(0, 120));
    let found = false, screen = [];
    for (let i = 0; i < 25 && !found; i++) {
      await new Promise((r) => setTimeout(r, 200));
      screen = (await rd.call("session/read_memory", { addr: 0x0400, length: 1000, lens: "cpu" }))?.bytes ?? [];
      for (let k = 0; k + 1 < screen.length; k++) if (screen[k] === 0x34 && screen[k + 1] === 0x32) { found = true; break; }
    }
    check(found, "PRINT 6*7 typed through C64RE: BASIC printed 42 (screen codes $34 $32 in screen RAM)");
  }
  if (!lists("session/joystick_set")) skip("device does not list session/joystick_set yet");
  else {
    // $DC00 also carries the keyboard scan's column output; poll, the joystick line is applied on the base's next tick.
    const readDc00 = async () => (await rd.call("session/read_memory", { addr: 0xdc00, length: 1, lens: "cpu" }))?.bytes?.[0];
    const seen = { held: [], free: [] };
    const js = await rd.call("session/joystick_set", { port: 2, fire: true });
    for (let i = 0; i < 15; i++) { await new Promise((r) => setTimeout(r, 100)); const v = await readDc00(); seen.held.push(v); if (v !== undefined && (v & 0x10) === 0) break; }
    await rd.call("session/joystick_clear", { port: 2 });
    for (let i = 0; i < 15; i++) { await new Promise((r) => setTimeout(r, 100)); const v = await readDc00(); seen.free.push(v); if (v !== undefined && (v & 0x10) !== 0) break; }
    const hex = (a) => a.map((v) => `$${v?.toString(16)}`).join(",");
    check(js?.ok === true && seen.held.some((v) => (v & 0x10) === 0) && (seen.free.at(-1) & 0x10) !== 0, "joystick port 2 fire: $DC00 bit 4 low while held, high after clear", `held ${hex(seen.held)} / cleared ${hex(seen.free)} / answer ${JSON.stringify(js)}`);
  }
  if (!lists("session/key_down")) skip("device does not list session/key_down yet");
  else {
    const d = await rd.call("session/key_down", { key: "SPACE" });
    const u = await rd.call("session/key_up", { key: "SPACE" });
    const r = await rd.call("session/release_keys", {});
    check(Array.isArray(d?.pressed) && d.pressed.includes("SPACE") && Array.isArray(u?.pressed) && !u.pressed.includes("SPACE") && r?.ok === true, "key_down/key_up SPACE: pressed lists it, then not; release_keys ok", `${JSON.stringify(d?.pressed)} → ${JSON.stringify(u?.pressed)}`);
  }

  // ═══ media ══════════════════════════════════════════════════════════════════════════════════════════
  head("media: upload + mount / run / load (when the device lists them)");
  const has = (...ms) => ms.every((m) => (rd.capabilityMethods ?? new Set()).has(m));
  // synthetic bytes only: a BASIC stub "10 SYS2061" and `LDA #5 / STA $D020 / JMP *`
  const PRG = Uint8Array.from([0x01, 0x08, 0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x31, 0x00, 0x00, 0x00, 0xa9, 0x05, 0x8d, 0x20, 0xd0, 0x4c, 0x12, 0x08]);
  const D64 = new Uint8Array(174848);
  recordEmulatorPass(proj, { media: [{ name: "border.prg", bytes: PRG }, { name: "empty.d64", bytes: D64 }], steps: ["Given a machine"], checks: [{ text: "ran", afterSteps: 1, actual: "ok", pass: true }] });
  writeFileSync(join(proj, "border.prg"), PRG); writeFileSync(join(proj, "empty.d64"), D64);
  if (!has("upload/begin", "upload/chunk", "upload/end", "upload/abort")) skip("device does not list upload/begin|chunk|end|abort yet");
  else {
    if (!has("media/mount")) skip("device does not list media/mount yet");
    else {
      const r = await rd.call("media/mount", { path: join(proj, "empty.d64"), unit: 8 });
      check(r?.type === "d64" && typeof r.mountedPath === "string" && r.upload?.size === D64.length, "media/mount {host d64}: uploaded, mounted by its device path, type d64", JSON.stringify(r).slice(0, 200));
    }
    if (!has("runtime/run_prg")) skip("device does not list runtime/run_prg yet");
    else {
      const r = await rd.call("runtime/run_prg", { prg_path: join(proj, "border.prg") });
      check(r?.loadAddress === 0x0801 && /BASIC RUN/.test(r.action ?? ""), "runtime/run_prg {host prg}: uploaded and started", JSON.stringify(r).slice(0, 200));
      await sleep(4000);
      const m = await rd.call("session/read_memory", { addr: 0xd020, length: 1, lens: "cpu" });
      check(m?.bytes?.[0] === 5 || ((m?.bytes?.[0] ?? 0) & 15) === 5, "the program ran on the board: $D020 = 5", JSON.stringify(m?.bytes));
    }
    if (!has("session/load_prg")) skip("device does not list session/load_prg yet");
    else {
      const r = await rd.call("session/load_prg", { prg_path: join(proj, "border.prg") });
      check(r?.reset === true && r.loadAddress === 0x0801, "session/load_prg {host prg}: loaded, the device says reset: true", JSON.stringify(r).slice(0, 200));
    }
  }

  // ═══ streams ════════════════════════════════════════════════════════════════════════════════════════
  head("streams: picture and sound to this host (when the device lists stream/start)");
  if (!has("stream/start")) skip("device does not list stream/start yet");
  else {
    await be.runtimeDaemon.streamsSettled?.();
    const got = await until(async () => { try { await rd.call("session/screenshot", {}); return true; } catch { return false; } }, 30000);
    check(got, "a frame of the board's video stream arrived at this process (stream_host 10.0.2.2) and session/screenshot answers");
    if (got) { const s = await rd.call("session/screenshot", {}); check(s.width === 384 && /^data:image\/png/.test(s.dataUrl), "the screenshot is the stream's frame, 384 wide", `${s.width}x${s.height}`); }
  }

  // release
  head("release");
  await be.releaseHeldBoard();
  check(await until(() => !existsSync(holderFile), 4000), "releasing removes the holder file");
  // The device drops a closed connection when its own side sees the close: a select in that window is told -32001 naming this very client.
  head("(e) select again with NO token: the stored one");
  const t0 = Date.now();
  let again, lastErr;
  while (!again && Date.now() - t0 < 15000) {
    try { again = await be.selectBackend(spec, { projectDir: proj, streamHost: "10.0.2.2" }); }
    catch (e) { lastErr = e; if (!(e instanceof RpcLinkError && e.code === -32001)) break; await sleep(250); }
  }
  const reselectMs = Date.now() - t0;
  console.log(`        release → re-select with no token: ${reselectMs} ms`);
  check(again?.identity.kind === "c64u" && existsSync(holderFile), `no token given, the stored one is used: the board is held again (${reselectMs} ms after the release)`, again ? "" : lastErr?.message?.slice(0, 120));
  await be.releaseHeldBoard();
} catch (e) {
  failCount++;
  console.log(`  FAIL  the run threw: ${e instanceof Error ? e.message : String(e)}`);
} finally {
  stop();
  await sleep(1500);
}

console.log(`\n${failCount === 0 ? "PASS" : "FAIL"}: ${pass} checks passed, ${failCount} failed${skipped ? `, ${skipped} SKIPPED (device does not list the methods yet)` : ""}`);
process.exit(failCount === 0 ? 0 : 1);
