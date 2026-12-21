// Spec 924 (C64RE half) — a 1570/1571 runs a D71/G71 on a private machine, against a real daemon.
//
// Disks are made here with VICE's c1541 (D71, G71, D64). Each holds PRGs (`10 SYS2061` · LDA #v · STA $C000 ·
// JMP *) with a DIFFERENT v per case, so `Then $C000 is $xx` can only come true when that program was LOADed
// from that drive. Filler files push the programs onto side 2 (track >= 36); CROSS spans track 35 -> 36.
//   1. a .d71 as the medium, no drive_type: the board is fitted to a 1571 by itself; LOAD side 2 + RUN; CROSS too
//   2. drive_type 1571 on a bare machine, the D71 inserted by a step
//   3. a .g71 as the medium
//   4. drive_type 1570 + a D71: refused before the machine runs; an insert into a 1570 sandbox: the same refusal
//   5. a D64 in a 1571 (1541 mode)
//   6. a session: a D71 mounted into a 1541 session is refused (1571 named); into a 1571 session it mounts and the status says 1571
//   7. runtime_scene_reel from the .d71
//   8. the 1571's status channel reads 73,CBM DOS V3.0 1571 after reset (screen)
// The D71 cases type U0>M1 first: the 1571 starts in 1541 mode (spec Tests).
// Needs a TRX64 daemon with the 924 doors, VICE c1541, and the 1570/1571 DOS ROMs in resources/roms.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { daemonOrSkip } from "./lib/daemon-or-skip.mjs";
import { testTmpDir } from "./lib/neutral-tmp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const C1541 = process.env.C1541 || "/Applications/vice-arm64-gtk3-3.10/bin/c1541";
for (const [what, p] of [["c1541", C1541], ["dos1571-310654-05.bin", join(ROOT, "resources/roms/dos1571-310654-05.bin")], ["dos1570-315090-01.bin", join(ROOT, "resources/roms/dos1570-315090-01.bin")]]) {
  if (!existsSync(p)) { console.log(`SKIPPED smoke:924-drive: ${what} missing (${p}) — the 1570/1571 runtime half is NOT passed.`); process.exit(0); }
}
await daemonOrSkip("smoke:924-drive");
const cli = join(ROOT, "dist/cli.js");
if (!existsSync(cli)) { console.error("dist/cli.js missing — run `npm run build:mcp`"); process.exit(2); }

let pass = 0, fail = 0;
const check = (c, m, d = "") => { c ? pass++ : fail++; console.log(`  ${c ? "PASS" : "FAIL"}  ${m}${d ? `  (${String(d).replace(/\s+/g, " ").slice(0, 300)})` : ""}`); };

const dir = testTmpDir("c64re-924-drive-");
const prg = (v, pad = 0) => Uint8Array.from([0x01, 0x08, 0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x31, 0x00, 0x00, 0x00,
  0xa9, v, 0x8d, 0x00, 0xc0, 0x4c, 0x12, 0x08, ...Array.from({ length: pad }, (_, i) => i & 255)]);
const files = { "s2.prg": prg(0x42), "cross.prg": prg(0x43, 1200), "g71.prg": prg(0x44), "d64.prg": prg(0x45), "fill.prg": new Uint8Array(254 * 661).fill(7), "fill664.prg": new Uint8Array(254 * 664).fill(7) };
const c1541 = (...a) => execFileSync(C1541, a, { cwd: dir, stdio: "pipe" });
// The 1571 powers up in 1541 mode; a side-2 LOAD needs native mode (spec Tests: `U0>M1`).
const NATIVE = ['I type "10 OPEN15,8,15,{QUOTE}U0>M1{QUOTE}:CLOSE15{RETURN}"', 'I type "RUN{RETURN}"', "I wait 300 frames"];
const LOAD_AND_RUN = (name) => [`I type "LOAD{QUOTE}${name}{QUOTE},8,1{RETURN}"`, "I wait 900 frames", 'I type "RUN{RETURN}"', "I wait 20 frames"];
const ok = (a, n = 1) => new RegExp(`checks: ${n} passed, 0 failed`).test(a);
const evid = (a) => (/checks:[^\n]*|FAIL[^\n]*/.exec(a) ?? [a.slice(0, 200)])[0];

const server = spawn(process.execPath, [cli], {
  cwd: tmpdir(),
  env: { ...process.env, C64RE_PROJECT_DIR: dir, C64RE_RUNTIME_AUTOSTART: "0", C64RE_FULL_TOOLS: "" },
  stdio: ["pipe", "pipe", "pipe"],
});
let buf = ""; const pending = new Map(); let nextId = 1;
server.stdout.on("data", (d) => {
  buf += d.toString(); let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
const rpc = (method, params) => new Promise((res) => { const id = nextId++; pending.set(id, res); server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
const call = async (name, args) => ((await rpc("tools/call", { name, arguments: args })).result?.content ?? []).map((x) => x.text).join("\n");
let sid;

try {
  console.log("Spec 924 — 1570/1571 on a private machine\n");
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke-924-drive", version: "1" } });
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  await call("project_init", { preferred_assembler: "kickass", project_dir: dir, name: "d71" });
  await call("agent_onboard", { project_dir: dir });
  // after project_init, which sorts media away
  for (const [n, b] of Object.entries(files)) writeFileSync(join(dir, n), b);
  // 661 filler blocks leave 3 free on side 1 (664 fill it, so the G71's program is on side 2): CROSS (5 blocks) runs 35/16 -> 36/16, 36/0; S2 lands on track 36.
  c1541("-format", "t,re", "d71", "hello.d71", "-write", "fill.prg", "fill", "-write", "cross.prg", "cross", "-write", "s2.prg", "s2");
  c1541("-format", "t,re", "g71", "hello.g71", "-write", "fill664.prg", "fill", "-write", "g71.prg", "g71x");
  c1541("-format", "t,re", "d64", "plain.d64", "-write", "d64.prg", "plain");

  // 1
  let a = await call("runtime_sandbox_run", { project_dir: dir, media_path: "hello.d71", steps: [...NATIVE, ...LOAD_AND_RUN("S2"), "Then $C000 is $42"] });
  check(/drive 8 is now a 1571: the medium goes into one/.test(a), "1 a .d71 medium and no drive_type: the board is fitted to a 1571 by itself, and the log says so", (/drive 8[^\n]*/.exec(a) ?? [a.slice(0, 200)])[0]);
  check(ok(a), "1b the side-2 program (track 36) LOADed from the 1571 and ran: $C000 = $42", evid(a));
  a = await call("runtime_sandbox_run", { project_dir: dir, media_path: "hello.d71", steps: [...NATIVE, ...LOAD_AND_RUN("CROSS"), "Then $C000 is $43"] });
  check(ok(a), "1c CROSS (35/16 -> 36/16, 36/0) LOADed across the side boundary and ran: $C000 = $43", evid(a));

  // A 1571 comes out of reset in 1541 mode (1 MHz, side 0): its ROM switches only on the C128's fast-serial handshake or U0>M1,
  // and a C64 never sends the handshake. So without U0>M1 a file on track 36 is out of reach — the ROM's own answer, deterministic.
  a = await call("runtime_sandbox_run", { project_dir: dir, media_path: "hello.d71", screen: true, steps: [...LOAD_AND_RUN("S2"),
    'I type "10 OPEN15,8,15:INPUT#15,A,B$,C,D:PRINT{QUOTE}ST={QUOTE};A;B$;C;D{RETURN}"', 'I type "RUN{RETURN}"', "I wait 300 frames"] });
  const s1d = a.slice(a.indexOf("\nscreen:"));
  check(/\?FILE NOT FOUND/.test(s1d) && /ST=\s*66\s*ILLEGAL TRACK OR SECTOR\s*36\s*1\b/i.test(s1d), "1d without U0>M1 the side-2 LOAD is out of reach: ?FILE NOT FOUND, status 66,ILLEGAL TRACK OR SECTOR,36,01 (1541 mode)", s1d.split("\n").filter((l) => /ERROR|ST=/.test(l)).map((l) => l.replace(/\|/g, "").trim()).join(" / ") || s1d.slice(0, 300));

  // 2
  a = await call("runtime_sandbox_run", { project_dir: dir, drive_type: "1571", steps: ['I insert the disk "hello.d71"', ...NATIVE, ...LOAD_AND_RUN("S2"), "Then $C000 is $42"] });
  check(/drive 8 is a 1571, as asked/.test(a) && !/drive 8 is now a 1571/.test(a), "2 drive_type 1571 on a bare machine: no refit at the insert", (/drive 8[^\n]*/.exec(a) ?? [a.slice(0, 200)])[0]);
  check(ok(a), "2b a D71 inserted by a step LOADs and runs: $C000 = $42", evid(a));

  // 3
  a = await call("runtime_sandbox_run", { project_dir: dir, media_path: "hello.g71", steps: [...NATIVE, ...LOAD_AND_RUN("G71X"), "Then $C000 is $44"] });
  check(/drive 8 is now a 1571: the medium goes into one/.test(a), "3 a .g71 medium fits drive 8 with a 1571", (/drive 8[^\n]*/.exec(a) ?? [a.slice(0, 200)])[0]);
  check(ok(a), "3b the G71 program LOADed (track >= 36 is on side 2) and ran: $C000 = $44", evid(a));

  // 4
  a = await call("runtime_sandbox_run", { project_dir: dir, drive_type: "1570", media_path: "hello.d71", steps: ["I wait 10 frames"] });
  check(/does not fit a 1570/.test(a) && /1571/.test(a) && /Nothing was run|refused/i.test(a) + "", "4 drive_type 1570 + a D71 medium: refused with the 1571 as the way out", a.slice(0, 250));
  a = await call("runtime_sandbox_run", { project_dir: dir, drive_type: "1570", steps: ['I insert the disk "hello.d71"', "I wait 10 frames"] });
  check(/does not fit a 1570/.test(a) && /1571/.test(a), "4b a D71 inserted by a step into a 1570 sandbox: the same refusal", a.slice(0, 250));
  a = await call("runtime_sandbox_start", { project_dir: dir, purpose: "924 smoke: 1570 refuses a D71", budget_minutes: 5, drive_type: "1570", media_path: "hello.d71" });
  check(/does not fit a 1570/.test(a) && !/SANDBOX SESSION/.test(a), "4c runtime_sandbox_start 1570 + D71: refused, no machine started", a.slice(0, 250));

  // 5
  a = await call("runtime_sandbox_run", { project_dir: dir, drive_type: "1571", media_path: "plain.d64", steps: [...LOAD_AND_RUN("plain"), "Then $C000 is $45"] });
  check(/drive 8 is a 1571, as asked/.test(a) && ok(a), "5 a D64 in a 1571 (1541 mode) LOADs and runs: $C000 = $45", evid(a));

  // 6
  const s6 = await call("runtime_sandbox_start", { project_dir: dir, purpose: "924 smoke: mount a D71 in a 1541 session", budget_minutes: 5 });
  sid = /session_id: (\S+)/.exec(s6)?.[1];
  check(!!sid, "6 a sandbox session (default 1541) starts", s6.slice(0, 120));
  if (sid) {
    const m = await call("runtime_media_mount", { session_id: sid, slot: 8, path: join(dir, "hello.d71") });
    check(/does not fit a 1541/.test(m) && /1571/.test(m), "6a a D71 mounted into a 1541 session is refused with the 1571 named (the daemon does not refit a board, as for a D81)", m.slice(0, 200));
    await call("runtime_sandbox_end", { session_id: sid, outcome: "reached", summary: "924 smoke" }); sid = undefined;
  }
  const s6b = await call("runtime_sandbox_start", { project_dir: dir, purpose: "924 smoke: mount a D71 in a 1571 session", budget_minutes: 5, drive_type: "1571" });
  sid = /session_id: (\S+)/.exec(s6b)?.[1];
  if (sid) {
    const m = await call("runtime_media_mount", { session_id: sid, slot: 8, path: join(dir, "hello.d71") });
    const st = await call("runtime_session_status", { session_id: sid });
    const drive8 = /^Drive 8: (.*)$/m.exec(st)?.[1] ?? "";
    check(/"format":"d71"/.test(drive8) && /"type":"1571"/.test(drive8), "6b runtime_media_mount of the .d71 into a 1571 session: Drive 8 reports type 1571 holding a d71", `mount: ${m.slice(0, 80)} | ${drive8.match(/"(?:type|format)":"[^"]*"/g)}`);
    await call("runtime_sandbox_end", { session_id: sid, outcome: "reached", summary: "924 smoke" }); sid = undefined;
  } else check(false, "6b a 1571 sandbox session starts", s6b.slice(0, 200));

  // 7
  const feature = ["Feature: d71 reel", "  Scenario: hello from a 1571", '    Given the disk "hello.d71"',
    ...[...NATIVE, ...LOAD_AND_RUN("S2")].map((x) => `    And ${x}`), '    And I capture "ran"', "    Then the reel has at least 1 screens"].join("\n").replace("    And I type", "    When I type");
  const c = await call("runtime_scene_reel", { project_dir: dir, feature, out_path: join(dir, "reel.gif") });
  check(existsSync(join(dir, "reel.gif")) && !/error|refused|does not fit/i.test(c.split("\n")[0]), "7 runtime_scene_reel runs a .d71 scenario to a reel", c.split("\n").slice(0, 2).join(" | "));

  // 8 — INPUT# is illegal in direct mode: a program reads the status channel
  a = await call("runtime_sandbox_run", { project_dir: dir, drive_type: "1571", screen: true, steps: ["I wait 300 frames",
    'I type "10 OPEN15,8,15:INPUT#15,A,B$,C,D:PRINT{QUOTE}ST={QUOTE};A;B${RETURN}"', 'I type "RUN{RETURN}"', "I wait 300 frames"] });
  const scr = (t) => t.slice(t.indexOf("\nscreen:"));
  check(/ST= ?73 ?CBM DOS V3\.0 1571/i.test(scr(a)), "8 the status channel after the drive's reset: 73,CBM DOS V3.0 1571 (INPUT#15 on screen)", (/[^\n]*ST=[^\n]*/i.exec(scr(a)) ?? [scr(a).replace(/\|\s+\|\n/g, "").slice(0, 200)])[0]);
  a = await call("runtime_sandbox_run", { project_dir: dir, drive_type: "1570", screen: true, steps: ["I wait 300 frames",
    'I type "10 OPEN15,8,15:INPUT#15,A,B$,C,D:PRINT{QUOTE}ST={QUOTE};A;B${RETURN}"', 'I type "RUN{RETURN}"', "I wait 300 frames"] });
  check(/ST= ?73 ?CBM DOS V3\.0 1570/i.test(scr(a)), "8b the 1570's status channel after the drive's reset: 73,CBM DOS V3.0 1570", (/ST=[^|]*/i.exec(scr(a)) ?? ["not on screen"])[0].trim());
} catch (e) {
  check(false, "harness", e.message);
} finally {
  if (sid) await call("runtime_sandbox_end", { session_id: sid, outcome: "failed", summary: "smoke aborted" }).catch(() => {});
  server.stdin.end(); server.kill();
}

console.log(`\n${fail === 0 ? "GREEN" : "RED"} smoke-924-drive: ${pass} pass, ${fail} fail.`);
process.exit(fail === 0 ? 0 : 1);
