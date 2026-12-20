#!/usr/bin/env node
// A folder (or an SD2IEC card) on a sandbox session's IEC bus, driven through the MCP tool runtime_folder_device.
// Only ever a SANDBOX session of this run's own: never the shared session, never :4312.
//
//   node scripts/smoke-891-folder-device.mjs        (needs `npm run build:mcp`)
//   C64RE_TRX64_BIN=<a newer trx64-daemon> node scripts/smoke-891-folder-device.mjs   (also runs the sd2iec-attaches branch)
//
// Synthetic bytes only, built here.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { d64WithPrg } from "./lib/d64-fixture.mjs";
import { Harness, ROOT, findDaemon, makeChecker } from "./lib/e2e-906-harness.mjs";

if (!existsSync(join(ROOT, "dist/server.js"))) { console.error("dist missing — run `npm run build:mcp`"); process.exit(2); }
const T = makeChecker("smoke-891");
const { check, head } = T;

const DAEMON = process.env.C64RE_TRX64_BIN && existsSync(process.env.C64RE_TRX64_BIN) ? process.env.C64RE_TRX64_BIN : await findDaemon();
if (!DAEMON) {
  if (process.env.C64RE_REQUIRE_RUNTIME === "1") { console.log("FAIL — no trx64-daemon found and C64RE_REQUIRE_RUNTIME=1"); process.exit(1); }
  console.log("SKIPPED — no trx64-daemon binary (set C64RE_TRX64_BIN, or `c64re runtime install`). Skipped, NOT passed.");
  process.exit(0);
}
process.env.C64RE_RUNTIME_BIN = DAEMON;
console.log(`runtime: ${DAEMON}`);

const H = new Harness("c64re-891-");
const proj = await H.project("proj");
// a stand-in for "the shared session" the MCP is pointed at; this smoke never calls anything on it
const shared = await H.daemon(DAEMON, await H.project("shared-proj"));
const mcp = await H.mcp(proj, { endpoint: shared.endpoint, env: { C64RE_FULL_TOOLS: "1", C64RE_RUNTIME_BIN: DAEMON } });

// ── synthetic media: LDA #$42; STA $0400; RTS at $C000 (PRG, load address first) ────────────────
const MARK = [0xa9, 0x42, 0x8d, 0x00, 0x04, 0x60];
const prg = Buffer.from([0x00, 0xc0, ...MARK]);
const folder = join(proj, "card"); mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, "marker"), prg);
const imgDir = join(proj, "img"); mkdirSync(imgDir, { recursive: true });
const d64 = join(imgDir, "t.d64");
writeFileSync(d64, d64WithPrg("INIMAGE", prg, { diskName: "SMOKE891" }));

const json = (t) => { try { return JSON.parse(t); } catch { return undefined; } };
const idOf = (s) => /\bsb-[a-z0-9-]+\b/.exec(s)?.[0];
const hex = async (sid, a, b) => (await mcp.call("runtime_monitor_memory", { session_id: sid, start: a, end: b })).split("\n").pop().trim();
const ascii = (h) => h.split(" ").map((x) => parseInt(x, 16)).map((c) => (c >= 32 && c < 127 ? String.fromCharCode(c) : ".")).join("");
const fd = (sid, args) => mcp.call("runtime_folder_device", { session_id: sid, ...args });

const started = await mcp.call("runtime_sandbox_start", { purpose: "smoke 891 folder device", budget_minutes: 10 });
const sid = idOf(started);
check(!!sid, "a sandbox session starts", started.slice(0, 200));
try {
  head("1  list on a fresh sandbox");
  const l0 = json(await fd(sid, {}));
  check(l0 && Array.isArray(l0.folders) && l0.folders.length === 0, "no folder devices", JSON.stringify(l0?.folders));
  const d8 = l0?.drives?.find((d) => d.unit === 8);
  check(d8?.powered === true, "drive 8 is powered", JSON.stringify(l0?.drives));
  console.log(`      list: ${JSON.stringify(l0)}`);

  head("2  attach at 8: refused with the hint, then with power_off_drive");
  const r1 = await fd(sid, { action: "attach", unit: 8, path: folder });
  check(/Error/.test(r1) && /power_off_drive: true/.test(r1), "refused, naming power_off_drive", r1.slice(0, 500));
  console.log(`      refusal: ${r1.split("\n").find((l) => l.startsWith("Error:"))}`);
  const a1 = json(await fd(sid, { action: "attach", unit: 8, path: folder, profile: "ultimate", power_off_drive: true }));
  check(a1?.unit === 8 && a1.profile === "ultimate" && a1.driveSwitched?.switched === "off", "attached, drive 8 reported switched off", JSON.stringify(a1));
  console.log(`      attach: ${JSON.stringify(a1)}`);

  head("3  list");
  const l1 = json(await fd(sid, { action: "list" }));
  check(l1?.folders?.length === 1 && l1.folders[0].unit === 8 && l1.folders[0].profile === "ultimate", "the folder device at 8, profile ultimate", JSON.stringify(l1?.folders));
  check(l1?.drives?.find((d) => d.unit === 8)?.powered === false, "drive 8 is off", JSON.stringify(l1?.drives));

  head("4  it serves: LOAD\"*\",8,1 and LOAD\"$\",8");
  const MARKHEX = MARK.map((b) => b.toString(16).padStart(2, "0")).join(" ");
  const loadRun = async (cmd) => {
    await mcp.call("runtime_type", { session_id: sid, text: `${cmd}{RETURN}`, settle: true });
    for (let i = 0; i < 12; i++) await mcp.call("runtime_session_run", { session_id: sid, max_instructions: 1_000_000 });
  };
  await loadRun('LOAD"$",8');
  const dir = ascii(await hex(sid, 0x0801, 0x0840));
  console.log(`      directory at $0801: ${dir}`);
  check(/marker/i.test(dir), "LOAD\"$\",8 loads a directory that lists the file", dir);
  const before = await hex(sid, 0xc000, 0xc005);
  check(before !== MARKHEX, "before the load $C000 does not hold the marker", before);
  await loadRun('LOAD"*",8,1');
  const after = await hex(sid, 0xc000, 0xc005);
  console.log(`      $C000 after LOAD"*",8,1: ${after}`);
  check(after === MARKHEX, "$C000-$C005 holds the file's bytes", after);

  head("5  detach with power_on_drive");
  const dt = json(await fd(sid, { action: "detach", unit: 8, power_on_drive: true }));
  check(dt?.detached === true && dt.driveSwitched?.switched === "on", "detached, drive 8 switched on", JSON.stringify(dt));
  const l2 = json(await fd(sid, {}));
  check(l2?.folders?.length === 0 && l2.drives.find((d) => d.unit === 8)?.powered === true, "list empty, drive 8 powered again", JSON.stringify(l2));

  head("6  bad input");
  const b1 = await fd(sid, { action: "attach", path: folder });
  check(/needs `unit`/.test(b1) && /Nothing was changed/.test(b1), "attach without unit: clear refusal", b1.split("\n").find((l) => l.startsWith("Error:")));
  const b2 = await fd(sid, { action: "attach", unit: 9, path: folder, profile: "ultimate", open_us: 100 });
  const b2Refused = /Error/.test(b2) && /open_us/.test(b2) && /sd2iec/.test(b2);
  console.log(`      open_us with ultimate -> ${b2Refused ? b2.split("\n").find((l) => l.startsWith("Error:")) : "ATTACHED (this daemon ignores open_us)"}`);
  if (!b2Refused) await fd(sid, { action: "detach", unit: 9 });
  const b3 = await fd(sid, { action: "attach", unit: 9, path: join(proj, "nope") });
  check(/Error/.test(b3), "a missing path is refused", b3.split("\n").find((l) => l.startsWith("Error:")));
  check(json(await fd(sid, {}))?.folders?.length === 0, "after the refusals nothing is attached");

  head("7  sd2iec");
  const s1 = await fd(sid, { action: "attach", unit: 9, path: d64, profile: "sd2iec" });
  const predates = /predates the SD2IEC device/.test(s1);
  const { REQUIRED_TRX64_VERSION } = await import(join(ROOT, "dist/runtime/setup-recipe.js"));
  if (predates) {
    console.log("      BRANCH: pinned/older daemon (no SD2IEC device)");
    console.log("      (open_us refusal asserted only on the newer-daemon branch: the older daemon ignores it)");
    check(new RegExp(`newer TRX64 release than the pinned ${REQUIRED_TRX64_VERSION.replace(/\./g, "\\.")}`).test(s1), "the refusal says this runtime predates the SD2IEC device and names the pinned version", s1.split("\n").filter((l) => /Error|predates/.test(l)).join(" | "));
  } else {
    console.log("      BRANCH: newer daemon (SD2IEC device present)");
    check(b2Refused, "open_us with profile ultimate: the daemon's refusal passed through (case 6)");
    const j = json(s1);
    check(j?.profile === "sd2iec" && j.read_only === true && j.unit === 9, "attached as sd2iec, read-only", s1.slice(0, 300));
    await loadRun("NEW");
    await loadRun('LOAD"$",9');
    const dir9 = ascii(await hex(sid, 0x0801, 0x0840));
    console.log(`      directory at $0801: ${dir9}`);
    check(/smoke891/i.test(dir9) && /inimage/i.test(dir9), "LOAD\"$\",9 lists the image's directory", dir9);
    console.log(`      list: ${await fd(sid, {})}`.replace(/\n\s*/g, " "));
    await fd(sid, { action: "detach", unit: 9 });
  }
} finally {
  const end = await mcp.call("runtime_sandbox_end", { session_id: sid, outcome: "reached", summary: "smoke 891 done" });
  check(!/Error/.test(end), "sandbox ended", end.slice(0, 200));
}
const code = T.done(DAEMON);
H.cleanup();
process.exit(code);
