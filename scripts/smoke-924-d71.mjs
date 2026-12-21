#!/usr/bin/env node
// A D71 and a G71 are read like a D64: inspect, extract, the sector allocation over both sides.
// Two sources: a JS fixture (scripts/lib/d71-fixture.mjs, always runs) and VICE's own c1541
// (cross-check; SKIPPED loudly when c1541 is missing). Synthetic bytes only; temp dirs go at exit.
//
//   node scripts/smoke-924-d71.mjs     (needs `npm run build:mcp`)

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testTmpDir } from "./lib/neutral-tmp.mjs";
import { D71Image, d71Offset, d71WithPrg, g71FromD71, sectorsOf } from "./lib/d71-fixture.mjs";

let pass = 0, fail = 0, skipped = 0;
const check = (ok, what, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}${!ok && detail !== "" ? `  (${String(detail).slice(0, 500)})` : ""}`);
};
const head = (t) => console.log(`\n-- ${t}`);

const { createDiskParser, isDiskImage, D71Parser, D64Parser, G64Parser, d71FreeSectors } = await import("../dist/disk/index.js");
const { readDiskDirectory, extractDiskImage } = await import("../dist/disk-extractor.js");
const { diskSectorAllocation } = await import("../dist/disk-custom-lut.js");

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const bytesOf = (n, seed) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed + (i >> 8)) & 0xff);
const dir = testTmpDir("smoke-924-");
const write = (name, bytes) => { const p = join(dir, name); writeFileSync(p, bytes); return p; };

/** The same checks for a D71 and for a G71 of the same bytes: listing, extract, allocation. */
async function readsBothSides({ path, label, format, files, orphan }) {
  const listing = readDiskDirectory(path);
  check(listing.format === format, `${label}: format ${format}`, listing.format);
  check(listing.diskName === "c64re test" && listing.diskId === "RE", `${label}: disk name and id`, `${listing.diskName}/${listing.diskId}`);
  check(listing.files.length === files.length, `${label}: ${files.length} files listed`, listing.files.length);
  for (const f of files) {
    const e = listing.files.find((x) => x.name === f.name);
    check(e?.type === "PRG" && e.sizeSectors === f.cells.length && e.track === f.cells[0][0] && e.sector === f.cells[0][1], `${label}: ${f.name} PRG, ${f.cells.length} blocks @ ${f.cells[0].join("/")}`, JSON.stringify(e && [e.type, e.sizeSectors, e.track, e.sector]));
    check(e?.chainStatus === "complete" && e.sectorChain.map((c) => `${c.track}/${c.sector}`).join() === f.cells.map((c) => c.join("/")).join(), `${label}: ${f.name} chain walks as written, complete`, e?.chainStatus);
  }
  const out = join(dir, `x-${label.replace(/\W+/g, "_")}`);
  const x = extractDiskImage(path, out);
  for (const f of files) {
    const e = x.files.find((y) => y.name === f.name);
    check(e && same(readFileSync(join(x.outputDir, e.relativePath)), f.bytes), `${label}: ${f.name} extracts byte-exact (${f.bytes.length} bytes)`);
  }
  check(JSON.parse(readFileSync(x.manifestPath, "utf8")).format === format, `${label}: the manifest says ${format}`);
  const alloc = diskSectorAllocation(path, x.manifestPath);
  check(alloc.tracks === 70 && alloc.totalSectors === 1366, `${label}: the allocation covers 70 tracks, 1366 sectors`, `${alloc.tracks}/${alloc.totalSectors}`);
  const at = (t, s) => alloc.ownership.find((c) => c.track === t && c.sector === s);
  check(at(18, 0)?.role === "system" && at(53, 0)?.role === "system" && at(53, 0)?.owner === "BAM", `${label}: 18/0 and 53/0 are the BAM`);
  const claimed = files.every((f) => f.cells.every(([t, s]) => at(t, s)?.role === "kernal_file"));
  check(claimed, `${label}: every file sector, on both sides, is owned by its file`);
  const orphans = alloc.ownership.filter((c) => c.role === "orphan_data").map((c) => `${c.track}/${c.sector}`);
  check(orphans.join() === orphan, `${label}: the unexplained sector is ${orphan} and nothing else`, orphans.join());
  return { listing, alloc, out: x };
}

// ---- S1: the JS fixture -------------------------------------------------------------------------
head("S1  a D71 from the fixture");
const prg = Uint8Array.from([0x00, 0x20, 0xa9, 0x01, 0x60]);
const s1 = d71WithPrg("HELLO", prg);
check(s1.length === 349696, "the fixture is 349 696 bytes");
check(createDiskParser(s1) instanceof D71Parser, "createDiskParser picks D71Parser by size");
check(isDiskImage(s1), "isDiskImage accepts it");
check(createDiskParser(new Uint8Array(174848)) instanceof D64Parser, "a 174 848-byte image is still a D64");
const withErrors = new Uint8Array(351062); withErrors.set(s1);
check(createDiskParser(withErrors) instanceof D71Parser, "351 062 bytes (1 366 error bytes) is a D71 too");
const p1 = join(dir, "s1.d71"); writeFileSync(p1, s1);
const l1 = readDiskDirectory(p1);
check(l1.format === "d71" && l1.files.length === 1 && l1.files[0].name === "hello", "one PRG named hello, format d71", `${l1.format} ${l1.files.map((f) => f.name)}`);
check(l1.blocksFree === 1366 - 19 - 19 - 1, "blocks free is read from the BAM: 1366 less track 18, track 53 and the file", String(l1.blocksFree));

head("S2  files on both sides, one across the side boundary, one unexplained sector");
const im = new D71Image();
const fA = { name: "side1", bytes: bytesOf(700, 1), cells: null };
fA.cells = im.addFile("SIDE1", fA.bytes, 3, 0);
const fX = { name: "cross", bytes: bytesOf(254 * 4 - 10, 2), cells: null };
fX.cells = im.addFile("CROSS", fX.bytes, 35, 15); // 35/15, 35/16, 36/0, 36/1
const fB = { name: "side2", bytes: bytesOf(254 * 30 + 77, 3), cells: null };
fB.cells = im.addFile("SIDE2", fB.bytes, 40, 0);
const fT = { name: "tail", bytes: bytesOf(254 * 2 + 5, 4), cells: null };
fT.cells = im.addFile("TAIL", fT.bytes, 68, 12);
im.img.set(bytesOf(256, 99), d71Offset(60, 3)); // unexplained: free in the BAM, holds bytes
const s2 = im.finish();
check(fX.cells.map((c) => c.join("/")).join() === "35/15,35/16,36/0,36/1", "the fixture's CROSS file runs from track 35 into 36", fX.cells.map((c) => c.join("/")).join());
const p2 = write("s2.d71", s2);
const r2 = await readsBothSides({ path: p2, label: "D71", format: "d71", files: [fA, fX, fB, fT], orphan: "60/3" });
const free = d71FreeSectors((t, s) => createDiskParser(s2).getSector(t, s));
let mismatch = [];
for (let t = 1; t <= 70; t++) for (let sec = 0; sec < sectorsOf(t); sec++) if (free.get(t).has(sec) === im.used.has(`${t}/${sec}`)) mismatch.push(`${t}/${sec}`);
check(mismatch.length === 0, "the free map of both sides (18/0 and 53/0) is the fixture's own allocation, sector for sector", mismatch.slice(0, 5).join());
check(!free.get(36).has(0) && !free.get(36).has(1) && free.get(36).has(2), "side 2's bitmaps (53/0) say 36/0 and 36/1 are used, 36/2 free");
check(!free.get(53).has(0) && free.get(53).size === 0, "track 53 is reserved");

head("S3  a G71 of the same bytes");
const g71 = await g71FromD71(s2);
check(createDiskParser(g71) instanceof G64Parser && createDiskParser(g71).isG71(), "createDiskParser picks the G64 reader, which knows it is a G71");
const p3 = write("s3.g71", g71);
await readsBothSides({ path: p3, label: "G71", format: "g71", files: [fA, fX, fB, fT], orphan: "60/3" });
const g71b = await g71FromD71(s2, { sideTwoFromOne: true });
const r3b = readDiskDirectory(write("s3b.g71", g71b));
check(r3b.files.length === 4 && extractDiskImage(join(dir, "s3b.g71"), join(dir, "x3b")).files.every((f) => f.sizeBytes > 0), "a G71 whose side 2 is numbered from 1 again still gives its side-2 files");
const g64 = createDiskParser(g71);
check(g64.getSector(36, 0) !== null && g64.getSector(70, 0) !== null && g64.getSector(71, 0) === null, "tracks 36 and 70 read, 71 does not");

// ---- S4: VICE's c1541 ---------------------------------------------------------------------------
head("S4  cross-check against c1541");
const C1541 = ["/Applications/vice-arm64-gtk3-3.10/bin/c1541", "c1541"].find((p) => { try { return p.startsWith("/") ? existsSync(p) : (execFileSync("which", [p], { stdio: "pipe" }), true); } catch { return false; } });
if (!C1541) {
  skipped++;
  console.log("  SKIPPED  c1541 is not installed: the cross-check against VICE did not run — NOT a pass");
} else {
  const c = (...args) => execFileSync(C1541, args, { encoding: "utf8", cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  const srcs = [["a", 5, 11], ["f1", 100000, 12], ["f2", 100000, 13], ["f3", 40000, 14]];
  const written = srcs.map(([name, n, seed]) => { const b = bytesOf(n, seed); write(`${name}.bin`, b); return { name, bytes: b }; });
  const writes = written.flatMap((f) => ["-write", join(dir, `${f.name}.bin`), f.name]);
  for (const kind of ["d71", "g71"]) {
    const img = join(dir, `c.${kind}`);
    c("-format", "d71 test,71", kind, img, ...writes);
    const list = c("-attach", img, "-list");
    const lines = list.split("\n");
    const header = lines.find((l) => /^0 "/.test(l)) ?? "";
    const rows = lines.map((l) => l.match(/^(\d+)\s+"(.*?)"\s+(\w+)/)).filter((m) => m && m[0][0] !== "0");
    const freeLine = lines.map((l) => l.match(/^(\d+) blocks free/)).find(Boolean);
    const insp = readDiskDirectory(img);
    check(insp.format === kind, `${kind}: format ${kind}`, insp.format);
    check(header.includes(`"${insp.diskName}`) && header.includes(` ${insp.diskId} `), `${kind}: disk name and id as c1541 prints them`, header);
    check(rows.length === 4 && rows.every((m, i) => {
      const e = insp.files[i];
      return e && e.name === m[2] && e.type.toLowerCase() === m[3] && e.sizeSectors === Number(m[1]);
    }), `${kind}: inspect's directory = c1541's -list (names, types, block counts)`, JSON.stringify(rows.map((m) => m.slice(1))));
    check(freeLine && insp.blocksFree === Number(freeLine[1]), `${kind}: blocks free ${insp.blocksFree} = c1541's ${freeLine?.[1]}`);
    const e = extractDiskImage(img, join(dir, `cx-${kind}`));
    check(written.every((f) => { const o = e.files.find((x) => x.name === f.name); return o && same(readFileSync(join(e.outputDir, o.relativePath)), f.bytes); }), `${kind}: extract gives every file byte-exact`);
    const crossers = e.files.filter((f) => f.sectorChain.some((s) => s.track <= 35) && f.sectorChain.some((s) => s.track >= 36));
    const onSide2 = e.files.filter((f) => f.sectorChain.some((s) => s.track >= 36));
    check(crossers.length >= 1 && onSide2.length >= 2, `${kind}: files cross track 35→36 (${crossers.map((f) => f.name)}) and sit on side 2 (${onSide2.map((f) => f.name)})`);
    if (kind === "d71") {
      // c1541's own view of the BAM, both sides: used sectors are exactly the claimed ones.
      const bam = c(img, "-bam").split("\n");
      const used = new Map();
      for (const l of bam) {
        const m = l.match(/^\s*(\d+)\s{2}(.*)$/);
        if (!m) continue;
        const grid = m[2].replace(/ /g, "");
        if (grid.length === sectorsOf(Number(m[1]))) used.set(Number(m[1]), [...grid].map((ch) => ch === "*"));
      }
      check(used.size === 70, "c1541's -bam prints 70 tracks", used.size);
      // plant the unexplained sector on side 2 in a free sector, after c1541 made the image
      const raw = new Uint8Array(readFileSync(img));
      const firstFree = [...used.get(62)].findIndex((u) => !u);
      raw.set(bytesOf(256, 77), d71Offset(62, firstFree));
      const planted = write("planted.d71", raw);
      const x = extractDiskImage(planted, join(dir, "cx-planted"));
      const alloc = diskSectorAllocation(planted, x.manifestPath);
      const owner = (t, s) => alloc.ownership.find((o) => o.track === t && o.sector === s);
      let disagree = [];
      for (const [t, bits] of used) {
        bits.forEach((isUsed, s) => {
          const o = owner(t, s);
          const reservedMirror = t === 53 && s !== 0;
          const ok = isUsed
            ? (o.role === "system" || o.role === "kernal_file" || reservedMirror)
            : (o.role === "unclaimed_padding" || (t === 18 && o.role === "system") || (t === 62 && s === firstFree && o.role === "orphan_data"));
          if (!ok) disagree.push(`${t}/${s} bam=${isUsed ? "used" : "free"} ours=${o.role}`);
        });
      }
      check(disagree.length === 0, "the sector allocation agrees with c1541's BAM on every sector of both sides", disagree.slice(0, 5).join("; "));
      const orphans = alloc.ownership.filter((o) => o.role === "orphan_data").map((o) => `${o.track}/${o.sector}`);
      check(orphans.join() === `62/${firstFree}`, `the planted unexplained sector 62/${firstFree} (side 2) is named, alone`, orphans.join());
      // -block cross-check: sector bytes of a side-2 sector are the ones c1541 reads
      const blk = c(img, "-block", "36", "0").split("\n").map((l) => l.match(/^> [0-9A-F]{2}\s+((?:[0-9A-F]{2} ){16})/)).filter(Boolean).flatMap((m) => m[1].trim().split(" ").map((h) => parseInt(h, 16)));
      const ours = createDiskParser(new Uint8Array(readFileSync(img))).getSector(36, 0);
      check(blk.length === 256 && blk.every((b, i) => b === ours[i]), "sector 36/0 reads the same bytes as c1541's -block", blk.length);
    }
  }
}

// ---- S5: the MCP doors on the static side ------------------------------------------------------
head("S5  inspect_disk, extract_disk and disk_sector_allocation take a D71 and a G71 (MCP, stdio)");
{
  const { startMcp } = await import("./lib/mcp-stdio.mjs");
  const ROOT = join(import.meta.dirname, "..");
  const proj = join(dir, "proj");
  mkdirSync(proj, { recursive: true });
  const m = startMcp({ root: ROOT, cwd: proj, env: { C64RE_PROJECT_DIR: proj, C64RE_FULL_TOOLS: "1" } });
  try {
    await m.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke-924", version: "1" } });
    await m.call("project_init", { project_dir: proj, name: "smoke-924", preferred_assembler: "kickass" });
    await m.call("agent_onboard", { project_dir: proj });
    for (const [img, fmt] of [[p2, "D71"], [p3, "G71"]]) {
      const ins = await m.call("inspect_disk", { project_dir: proj, image_path: img });
      check(ins.includes(`Format: ${fmt}`) && ins.includes("side2 (PRG) - 31 blocks @ 40/0") && /\d+ blocks free\./.test(ins), `inspect_disk: ${fmt}, the side-2 file and the blocks free line`, ins.slice(0, 300));
      const ext = await m.call("extract_disk", { project_dir: proj, image_path: img });
      check(!ext.startsWith("#") && /tail/i.test(ext), `extract_disk takes the ${fmt}`, ext.slice(0, 300));
      const out = await m.call("disk_sector_allocation", { project_dir: proj, image_path: img });
      check(/on 70 tracks/.test(out) && /60\/S3|T60\/S3/.test(out), `disk_sector_allocation names the unexplained sector on side 2 of the ${fmt}`, out.slice(0, 400));
    }
    const all = await m.call("disk_sector_allocation", { project_dir: proj, image_path: p2 });
    check(!/\bfree\b/i.test(all), "the allocation never calls anything free", all.split("\n").filter((l) => /\bfree\b/i.test(l)).join(" | "));
    // registration: kind d71/g71, in input/disk and loose in input/, never moved
    mkdirSync(join(proj, "input", "disk"), { recursive: true });
    writeFileSync(join(proj, "input", "disk", "a.d71"), s2);
    writeFileSync(join(proj, "input", "b.d71"), s2);
    writeFileSync(join(proj, "input", "disk", "c.g71"), g71);
    writeFileSync(join(proj, "input", "d.g71"), g71);
    await m.call("project_inventory_sync", { project_dir: proj });
    const { ProjectKnowledgeService } = await import("../dist/project-knowledge/service.js");
    const svc = new ProjectKnowledgeService(proj);
    const rel = (k) => svc.listArtifacts().filter((x) => x.kind === k).map((x) => x.path.replace(proj + "/", "")).sort().join();
    check(rel("d71") === "input/b.d71,input/disk/a.d71", "input/disk/a.d71 and input/b.d71 register as kind d71", rel("d71"));
    check(rel("g71") === "input/d.g71,input/disk/c.g71", "input/disk/c.g71 and input/d.g71 register as kind g71", rel("g71"));
    check(svc.listArtifacts().filter((x) => x.kind === "d71" || x.kind === "g71").every((x) => x.role === "source-disk" && x.scope === "input") && existsSync(join(proj, "input", "b.d71")), "role source-disk, scope input, the loose image was not moved");
    writeFileSync(join(proj, "loose.d71"), s2);
    svc.sortLooseInputMedia();
    check(existsSync(join(proj, "input", "disk", "loose.d71")) && !existsSync(join(proj, "loose.d71")), "a loose .d71 in the project root is routed to input/disk/");
    const tools = await m.rpc("tools/list", {});
    const byName = new Map((tools.result?.tools ?? []).map((t) => [t.name, t]));
    for (const name of ["runtime_sandbox_run", "runtime_sandbox_start", "runtime_scene_reel"]) {
      const en = byName.get(name)?.inputSchema?.properties?.drive_type?.enum;
      check(Array.isArray(en) && ["1541", "1570", "1571", "1581"].every((b) => en.includes(b)), `${name}: drive_type takes 1541, 1570, 1571, 1581`, JSON.stringify(en));
    }
  } finally {
    m.stop();
  }
}

// ---- S6: the runtime doors, as far as they can be checked without the daemon --------------------
head("S6  the 1570/1571 doors (no daemon: the mapping, the refusal text, the board that is kept)");
{
  const { refuseOneSided, openFittingDrive, explainBoardRefusal, doubleSidedKind, DRIVE_BOARDS } = await import("../dist/reel/drive-board.js");
  check(DRIVE_BOARDS.join() === "1541,1570,1571,1581", "the boards C64RE knows: 1541, 1570, 1571, 1581", DRIVE_BOARDS.join());
  check(doubleSidedKind(s2.subarray(0, 8), s2.length) === "D71" && doubleSidedKind(g71.subarray(0, 8), g71.length) === "G71"
    && doubleSidedKind(new Uint8Array(8), 174848) === undefined && doubleSidedKind(new Uint8Array(8), 819200) === undefined, ".d71 sizes and the GCR-1571 signature are the double-sided media, a D64 and a D81 are not");
  const refused = (board, path) => { try { refuseOneSided(board, path); return undefined; } catch (e) { return e.message; } };
  const t71 = refused("1570", p2), t71g = refused("1570", p3);
  check(/D71 does not fit a 1570/.test(t71 ?? "") && /1571/.test(t71) && /drive_type "1571"/.test(t71), "a D71 for a 1570 is refused, naming the 1571 as the way out", t71);
  check(/G71 does not fit a 1570/.test(t71g ?? "") && /1571/.test(t71g), "a G71 for a 1570 is refused the same way", t71g);
  check(refused("1571", p2) === undefined && refused(undefined, p2) === undefined && refused("1541", p2) === undefined && refused("1570", p1.replace("s1", "gone")) === undefined, "a 1571, no board and a 1541 pass the check; a file that is not there is the daemon's to answer");
  check(refused("1570", write("plain.d64", new Uint8Array(174848))) === undefined && refused("1570", write("big.d81", new Uint8Array(819200))) === undefined, "a D64 or a D81 is not this check's business (the daemon says what fits)");
  // the runtime's refusal as the daemon words it, through the fitting door
  const calls = [];
  const call = async (method, params) => { calls.push(`${method} ${JSON.stringify(params ?? {})}`); return {}; };
  const refuseWith = (msg) => async () => { throw new Error(msg); };
  {
    let n = 0; const log = [];
    await openFittingDrive(call, async () => { if (n++ === 0) throw new Error("a D71 does not fit a 1541: D71 media go into a 1571"); return "ok"; }, log);
    check(calls.some((c) => c.startsWith("session/drive_type") && c.includes('"1571"')) && log.some((l) => /1571/.test(l)), "a D71 refused by the 1541 fits drive 8 with a 1571 and opens again", calls.join(" | "));
  }
  {
    calls.length = 0;
    let msg = "";
    try { await openFittingDrive(call, refuseWith("a D71 does not fit a 1570: D71 media go into a 1571"), [], "1570"); } catch (e) { msg = e.message; }
    check(/single-sided/.test(msg) && /1571/.test(msg) && calls.length === 0, "a 1570 that was asked for stays a 1570: the refusal carries the way out and no board was switched", `${msg} / ${calls.join()}`);
  }
  check(explainBoardRefusal(new Error("a G71 does not fit a 1570: G71 media go into a 1571")).message.includes('drive_type "1571"')
    && explainBoardRefusal(new Error("something else")).message === "something else", "the explaining wrapper rewrites only the 1570 refusal");
  const { bootSandbox } = await import("../dist/reel/session-boot.js");
  const bootCalls = [];
  let bootMsg = "";
  try { await bootSandbox(async (method) => { bootCalls.push(method); return {}; }, { mediaPath: p2, driveType: "1570" }); } catch (e) { bootMsg = e.message; }
  check(/1570/.test(bootMsg) && /1571/.test(bootMsg) && bootCalls.length === 0, "runtime_sandbox_run/_start with drive_type 1570 and a D71 refuses before a single call reaches the daemon", `${bootMsg} / ${bootCalls.join()}`);
}

console.log(`\n${fail === 0 ? "GREEN" : "RED"} smoke-924-d71: ${pass} pass, ${fail} fail${skipped ? `, ${skipped} SKIPPED (c1541 missing)` : ""}.`);
process.exit(fail === 0 ? 0 : 1);
