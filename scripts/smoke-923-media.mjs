#!/usr/bin/env node
// Spec 923 phase 2 — media and picture/sound against a fake trx64u.
//
// Hermetic: the fake (scripts/lib/fake-trx64u.mjs) listens on 127.0.0.1 and a port the OS chose, sends its
// stream datagrams as real UDP to this process, and the state/project directories are temp ones. Nothing
// here reaches port 4312, the shared session, a real board or the LAN.
//
//   S4  media    upload in max_chunk pieces, in order, sha256; abort on failure; over max_upload refused before
//                a byte; the gate refuses first; each media method maps; load_address rewritten; uploads one at a time
//   S5  streams  stream/start to the address told (override or the connection's local address) with this
//                process's free UDP ports; frames re-packed as 0x01/0x02; screenshot / frame_indices from the last
//                frame; "no UDP reached this host" named with the ports; stream/stop on release
//
// Exit 0 = pass, 1 = fail.   npm run smoke:923-media
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { testTmpDir } from "./lib/neutral-tmp.mjs";
import { startFakeTrx64u, streamColour } from "./lib/fake-trx64u.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
let pass = 0, failCount = 0;
const check = (c, m, d = "") => { c ? pass++ : failCount++; console.log(`  ${c ? "PASS" : "FAIL"}  ${m}${d ? `  (${d})` : ""}`); };
const head = (t) => console.log(`\n── ${t}`);
const dist = (p) => import(pathToFileURL(join(DIST, p)).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rejects = async (p) => { try { await p; return undefined; } catch (e) { return e; } };
const until = async (f, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await sleep(30); } return false; };
const sha = (b) => createHash("sha256").update(b).digest("hex");

if (!existsSync(join(DIST, "runtime/backend.js"))) { console.log("FAIL  dist is not built (npm run build:mcp)"); process.exit(1); }

const state = testTmpDir("c64re-923m-state-");
process.env.C64RE_STATE_DIR = state;
process.env.C64RE_RUNTIME_AUTOSTART = "0";
delete process.env.C64RE_C64U_STREAM_HOST;
delete process.env.C64RE_C64U_VIDEO_PORT;
delete process.env.C64RE_C64U_AUDIO_PORT;
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error("fetch is not allowed on the selected-board path"); };

const { C64UBackend, BackendRefusal } = await dist("runtime/c64u/c64u-backend.js");
const { recordEmulatorPass } = await dist("runtime/emulator-pass.js");
const be = await dist("runtime/backend.js");

// ---- synthetic media (no game data): bytes made here
const prgBytes = (loadAddr, n, seed) => { const b = new Uint8Array(2 + n); b[0] = loadAddr & 255; b[1] = loadAddr >> 8; for (let i = 0; i < n; i++) b[2 + i] = (i * 31 + seed) & 255; return b; };
const PRG = prgBytes(0x0801, 30000, 1);          // 3 chunks of 11,904
const PRG_C000 = prgBytes(0xc000, 500, 2);
const D64 = new Uint8Array(174848).map((_, i) => (i * 7 + 3) & 255);
const CRT = new Uint8Array(3000); CRT.set(Buffer.from("C64 CARTRIDGE   ", "latin1"), 0);
const UNPASSED = prgBytes(0x0801, 100, 99);

const proj = testTmpDir("c64re-923m-proj-");
mkdirSync(join(proj, "knowledge"), { recursive: true });
const put = (name, bytes) => { const p = join(proj, name); writeFileSync(p, bytes); return p; };
const files = { prg: put("game.prg", PRG), prg2: put("loader.prg", PRG_C000), d64: put("disk.d64", D64), crt: put("cart.crt", CRT), unpassed: put("unpassed.prg", UNPASSED) };
const rec = recordEmulatorPass(proj, {
  media: [{ name: "game.prg", bytes: PRG }, { name: "loader.prg", bytes: PRG_C000 }, { name: "disk.d64", bytes: D64 }, { name: "cart.crt", bytes: CRT }],
  steps: ["Given a machine"], checks: [{ text: "it ran", afterSteps: 1, actual: "ok", pass: true }],
});
check(rec.length === 4, "setup: four synthetic media have a recorded green emulator pass; unpassed.prg has none");

async function connect(fakeOpts = {}, beOpts = {}) {
  const fake = await startFakeTrx64u(fakeOpts);
  const b = new C64UBackend({ host: "127.0.0.1", rpcPort: fake.port, projectDir: proj, streams: false, ...beOpts });
  await b.connect({});
  return { fake, b, done: async () => { await b.closeAndWait(); await fake.close(); } };
}
const names = (fake) => fake.calls.map((c) => c.method).filter((m) => m !== "ping" && m !== "debug/state" && m !== "debug/continue");

// ═══ S4 — media ═════════════════════════════════════════════════════════════════════════════════════
head("S4  media: runtime/run_prg with a host path");
{
  const { fake, b, done } = await connect();
  const r = await b.call("runtime/run_prg", { session_id: "shared", prg_path: files.prg });
  const order = names(fake);
  check(JSON.stringify(order) === JSON.stringify(["upload/begin", "upload/chunk", "upload/chunk", "upload/chunk", "upload/end", "runtime/run_prg"]), "gate → upload/begin → 3 × upload/chunk → upload/end → runtime/run_prg, in that order", order.join(" "));
  const begin = fake.callsOf("upload/begin")[0].params;
  check(begin.name === "game.prg" && begin.size === PRG.length && begin.sha256 === sha(PRG), "upload/begin carries name, size and the sha256 of the bytes", JSON.stringify(begin).slice(0, 120));
  const chunks = fake.callsOf("upload/chunk").map((c) => c.params);
  check(chunks.map((c) => c.offset).join() === "0,11904,23808", "chunks go at offsets 0, 11904, 23808 — strictly in order, max_chunk from the device", chunks.map((c) => c.offset).join());
  check(chunks.every((c) => Buffer.from(c.data_b64, "base64").length <= 11904) && chunks.every((c) => c.id === "u1"), "no chunk is over max_chunk, and each carries the id the device gave (u1)");
  const path = fake.callsOf("upload/end")[0] && [...fake.state.files.keys()][0];
  check(path && Buffer.compare(fake.state.files.get(path), Buffer.from(PRG)) === 0, "the device holds exactly the bytes of the file", path);
  check(fake.callsOf("runtime/run_prg")[0].params.prg_path === path && !("session_id" in fake.callsOf("runtime/run_prg")[0].params), "runtime/run_prg takes the device path upload/end returned (and nothing of the host's session)", JSON.stringify(fake.callsOf("runtime/run_prg")[0].params));
  check(r.loadAddress === 0x0801 && r.action === "BASIC RUN" && r.upload?.path === path && r.upload?.chunks === 3, "the answer is the device's, plus what was uploaded", JSON.stringify(r).slice(0, 160));
  const r2 = await b.call("runtime/run_prg", { prg_path: files.prg2, run: 0xc000 });
  check(fake.callsOf("runtime/run_prg")[1].params.run === 0xc000 && /^g \$c000/.test(r2.action), "run is passed on", r2.action);
  await done();
}

head("S4  media: max_chunk comes from upload/begin's answer, else ping.limits");
{
  const { fake, b, done } = await connect({ rows: { "upload/begin": { gated: true, run: (p) => ({ id: 77, max_chunk: 4096 }) }, "upload/chunk": { gated: true, run: (p) => ({ received: p.offset + Buffer.from(p.data_b64, "base64").length }) }, "upload/end": { gated: true, run: () => ({ path: "/SD/cores/trx64u/c64re/77-game.prg" }) } } });
  await b.call("runtime/run_prg", { prg_path: files.prg });
  const sizes = fake.callsOf("upload/chunk").map((c) => Buffer.from(c.params.data_b64, "base64").length);
  check(Math.max(...sizes) === 4096 && sizes.length === Math.ceil(PRG.length / 4096), "the begin answer's max_chunk (4096) wins over ping.limits (11904)", `${sizes.length} chunks, max ${Math.max(...sizes)}`);
  await done();
  const p2 = await connect({ rows: { "upload/begin": { gated: true, run: () => ({ id: 5 }) }, "upload/chunk": { gated: true, run: (p) => ({ received: 0 }) }, "upload/end": { gated: true, run: () => ({ path: "/SD/x/5-a.prg" }) } }, limits: { max_chunk: 8000 } });
  await p2.b.call("runtime/run_prg", { prg_path: files.prg });
  const s2 = p2.fake.callsOf("upload/chunk").map((c) => Buffer.from(c.params.data_b64, "base64").length);
  check(Math.max(...s2) === 8000, "begin without max_chunk → ping.limits.max_chunk (8000)", String(Math.max(...s2)));
  await p2.done();
}

head("S4  media: over max_upload is refused before any byte; the gate sends nothing");
{
  const { fake, b, done } = await connect({ limits: { max_upload: 20000 } });
  const e = await rejects(b.call("runtime/run_prg", { prg_path: files.prg }));
  check(e instanceof BackendRefusal && /over the device's upload maximum of 20000/.test(e.message) && /nothing was sent/.test(e.message), "30,002 bytes over max_upload 20000: refused, by name", e?.message.slice(0, 150));
  check(fake.callsOf("upload/begin").length === 0, "…and upload/begin was never called");
  const g = await rejects(b.call("runtime/run_prg", { prg_path: files.unpassed }));
  check(g instanceof BackendRefusal && /has no green emulator run/.test(g.message), "a medium without a green emulator pass is refused by the gate", g?.message.slice(0, 120));
  check(fake.callsOf("upload/begin").length === 0 && fake.callsOf("runtime/run_prg").length === 0, "…and nothing at all reached the device");
  const nf = await rejects(b.call("runtime/run_prg", { prg_path: join(proj, "nope.prg") }));
  check(nf instanceof BackendRefusal && /no such file/.test(nf.message), "a missing file is refused, nothing sent");
  await done();
}

head("S4  media: a failure after upload/begin ends with upload/abort");
{
  const { fake, b, done } = await connect({ failChunkAt: 1 });
  const e = await rejects(b.call("runtime/run_prg", { prg_path: files.prg }));
  check(e?.code === -32013 && /upload\/chunk: the device refused it/.test(e.message), "the device's refusal of a chunk is the call's error, in its own sentence", e?.message);
  const ab = fake.callsOf("upload/abort");
  const id = fake.callsOf("upload/begin").length && `u${fake.state.uploads}`;
  check(ab.length === 1 && ab[0].params.id === id && fake.state.upload === null, "upload/abort {id} followed, the device holds no open upload", JSON.stringify(ab.map((a) => a.params)));
  check(fake.callsOf("runtime/run_prg").length === 0, "runtime/run_prg was not sent");
  const ok = await b.call("runtime/run_prg", { prg_path: files.prg2 });
  check(ok.loadAddress === 0xc000, "the next upload works (nothing left open)");
  await done();
  const bad = await connect({ rows: { "upload/end": { gated: true, run: () => { throw Object.assign(new Error("the hash is not sha256"), { rpcCode: -32013 }); } } } });
  const e2 = await rejects(bad.b.call("session/load_prg", { prg_path: files.prg2 }));
  check(e2?.code === -32013 && bad.fake.callsOf("upload/abort").length === 1, "a refusal at upload/end aborts too");
  await bad.done();
}

head("S4  media: every media method maps onto upload + the device method");
{
  const { fake, b, done } = await connect();
  const last = (m) => fake.callsOf(m).at(-1)?.params;
  const up = () => fake.callsOf("upload/begin").length;

  let r = await b.call("media/mount", { path: files.d64, unit: 8, write_protected: true });
  check(last("media/mount")?.unit === 8 && last("media/mount")?.write_protected === true && /^\/SD\/cores\/trx64u\/c64re\/\d+-disk\.d64$/.test(last("media/mount").path) && r.type === "d64", "media/mount {host d64} → upload (the device names it .d64 by content) → media/mount {path, unit, write_protected}", JSON.stringify(last("media/mount")));
  const n0 = up();
  r = await b.call("media/mount", { bytes_b64: Buffer.from(D64).toString("base64"), name: "x.d64", slot: 8 });
  check(up() === n0 + 1 && last("upload/begin").name === "x.d64", "media/mount {bytes_b64} uploads them too (the gate sees the bytes: this one has a pass)");
  const eb = await rejects(b.call("media/mount", { bytes_b64: Buffer.from(UNPASSED).toString("base64") }));
  check(eb instanceof BackendRefusal, "bytes_b64 without a pass: refused by the gate");
  r = await b.call("media/ingress", { kind: "disk", path: files.d64, role: "drive8", source: "llm", session_id: "shared" });
  check(last("media/mount")?.unit === 8 && /disk\.d64$/.test(last("media/mount").path), "media/ingress kind=disk → media/mount unit 8");
  r = await b.call("media/ingress", { kind: "crt", path: files.crt, role: "cartridge" });
  check(last("media/mount")?.unit === undefined && /\.crt$/.test(last("media/mount").path) && r.type === "crt", "media/ingress kind=crt → media/mount without a unit (the device types it as a cartridge)", JSON.stringify(last("media/mount")));
  r = await b.call("media/ingress", { kind: "prg", path: files.prg2, mode: "load" });
  check(fake.callsOf("session/load_prg").length === 1 && r.reset === true, "media/ingress kind=prg mode=load → session/load_prg, answer says reset: true", JSON.stringify(r).slice(0, 120));
  r = await b.call("media/ingress", { kind: "prg", path: files.prg2, mode: "inject-run", entry: 0xc000 });
  check(last("runtime/run_prg")?.run === 0xc000, "media/ingress kind=prg mode=inject-run entry → runtime/run_prg {run}");
  const u0 = up();
  await b.call("media/ingress", { kind: "eject", role: "drive8" });
  check(last("media/unmount")?.unit === 8 && up() === u0, "media/ingress kind=eject → media/unmount unit 8 (nothing uploaded)");
  await b.call("media/ingress", { kind: "eject", role: "cartridge" });
  check(last("media/unmount")?.role === "cartridge", "…role=cartridge → media/unmount role=cartridge");
  r = await b.call("media/open", { path: files.d64 });
  check(/disk\.d64$/.test(last("media/mount").path) && r.type === "d64", "media/open of a disk → mount (type by content)");
  r = await b.call("media/open", { path: files.prg });
  check(fake.callsOf("runtime/run_prg").at(-1).params.prg_path.endsWith("-game.prg"), "media/open of a PRG → runtime/run_prg");
  r = await b.call("session/load_prg", { session_id: "shared", prg_path: files.prg2 });
  check(r.reset === true && r.upload && last("session/load_prg").prg_path === r.upload.path, "session/load_prg {host path} → upload → session/load_prg {prg_path}; the answer carries reset: true");
  const mismatch = await rejects(b.call("media/mount", { path: files.prg }));
  check(mismatch instanceof BackendRefusal && /is a PRG by content/.test(mismatch.message), "a PRG handed to media/mount is refused before a byte is sent", mismatch?.message.slice(0, 100));

  // device path: no upload
  const u1 = up();
  r = await b.call("media/mount", { path: "/SD/cores/trx64u/c64re/1-x.d64", unit: 8 });
  check(up() === u1 && last("media/mount").path === "/SD/cores/trx64u/c64re/1-x.d64", "a path on the device's own volume goes to media/mount as it is — nothing uploaded");

  // by name
  const pe = await rejects(b.call("media/persist", {}));
  const sw = await rejects(b.call("media/swap", { path: files.d64 }));
  check(pe instanceof BackendRefusal && sw instanceof BackendRefusal && /no download|download method/.test(pe.message), "media/persist and media/swap are refused by name", pe?.message.slice(0, 80));
  await done();
}

head("S4  media: load_address is written into the header before the upload");
{
  const { fake, b, done } = await connect();
  const before = readFileSync(files.prg2);
  await b.call("session/load_prg", { prg_path: files.prg2, load_address: 0x1000 });
  const path = [...fake.state.files.keys()].at(-1);
  const stored = fake.state.files.get(path);
  check(stored[0] === 0x00 && stored[1] === 0x10 && Buffer.compare(stored.subarray(2), Buffer.from(PRG_C000.subarray(2))) === 0, "load_address $1000 ≠ the file's $C000: the header on the device says $1000, the body is untouched");
  check(Buffer.compare(readFileSync(files.prg2), before) === 0, "the file on this machine is not touched");
  check(fake.callsOf("upload/begin").at(-1).params.sha256 === sha(stored), "upload/begin's sha256 is of the rewritten bytes");
  const o = fake.state.files.size;
  await b.call("session/load_prg", { prg_path: files.prg2, load_address: "$C000" });
  const same = fake.state.files.get([...fake.state.files.keys()].at(-1));
  check(Buffer.compare(same, Buffer.from(PRG_C000)) === 0, "load_address equal to the header: bytes as they are");
  await done();
}

head("S4  media: uploads go one at a time");
{
  const { fake, b, done } = await connect();
  await Promise.all([b.call("runtime/run_prg", { prg_path: files.prg }), b.call("session/load_prg", { prg_path: files.prg2 }), b.call("media/mount", { path: files.d64 })]);
  const seq = names(fake);
  const begins = seq.flatMap((m, i) => (m === "upload/begin" ? [i] : []));
  const ends = seq.flatMap((m, i) => (m === "upload/end" ? [i] : []));
  check(begins.length === 3 && ends.length === 3 && begins.every((bi, k) => k === 0 || ends[k - 1] < bi), "three concurrent calls: each upload/end comes before the next upload/begin", seq.filter((m) => m.startsWith("upload/")).map((m) => m.slice(7, 8)).join(""));
  await done();
}

head("S4  media: only mapped when the device lists it, else refused by name");
{
  const noUp = await connect({ omit: ["upload/begin", "upload/chunk", "upload/end", "upload/abort"] });
  for (const [m, p] of [["media/mount", { path: files.d64 }], ["runtime/run_prg", { prg_path: files.prg }], ["session/load_prg", { prg_path: files.prg2 }], ["media/ingress", { kind: "disk", path: files.d64 }], ["media/open", { path: files.d64 }]]) {
    const e = await rejects(noUp.b.call(m, p));
    check(e instanceof BackendRefusal && /^[a-z/_]+: this build does not serve uploads yet/.test(e.message), `${m} without upload/begin in the capabilities → "this build does not serve uploads yet"`, e?.message.slice(0, 90));
  }
  check(noUp.fake.calls.every((c) => !/^(upload|media|runtime\/run_prg|session\/load_prg)/.test(c.method)), "…and nothing was sent");
  await noUp.done();
  const noTarget = await connect({ omit: ["session/load_prg"] });
  const e = await rejects(noTarget.b.call("session/load_prg", { prg_path: files.prg2 }));
  check(e instanceof BackendRefusal && /this build does not serve media and programs yet/.test(e.message) && noTarget.fake.callsOf("upload/begin").length === 0, "uploads listed but the target method not: refused by name, nothing uploaded", e?.message.slice(0, 100));
  await noTarget.done();
}

// ═══ S5 — streams ═══════════════════════════════════════════════════════════════════════════════════
head("S5  streams: stream/start to this process, frames re-packed, screenshot from the last frame");
{
  const fake = await startFakeTrx64u({ deliverTo: "127.0.0.1", streamsWhilePaused: true });
  const b = new C64UBackend({ host: "127.0.0.1", rpcPort: fake.port, projectDir: proj, streams: { receiverHost: "10.0.2.2" } });
  const got = { video: [], audio: [] };
  b.onBinary((m) => got[m.kind].push(m.data));
  const rep = await b.connect({});
  await b.streamsSettled();
  const starts = fake.callsOf("stream/start").map((c) => c.params);
  const ports = b.streamStatus().status.ports;
  check(starts.length === 2 && starts.some((s) => s.kind === "video") && starts.some((s) => s.kind === "audio"), "after select the holder sends stream/start for video and audio", JSON.stringify(starts));
  check(starts.every((s) => s.ip === "10.0.2.2"), "ip = the override (an emulated board reaches the host as 10.0.2.2)", JSON.stringify(starts));
  const sv = starts.find((s) => s.kind === "video"), sa = starts.find((s) => s.kind === "audio");
  check(sv.port === ports.video && sa.port === ports.audio && sv.port > 0 && sa.port > 0 && sv.port !== sa.port, "the ports told are the free UDP ports this process listens on", `${sv.port}/${sa.port}`);
  check(await until(() => got.video.length >= 2 && got.audio.length >= 2), "datagrams from the fake arrive and are re-packed as relay messages", `${got.video.length} video, ${got.audio.length} audio`);
  check(got.video[0][0] === 0x01 && got.audio[0][0] === 0x02, "video messages are type 0x01, audio messages type 0x02");
  const shot = await b.call("session/screenshot", {});
  check(/^data:image\/png;base64,/.test(shot.dataUrl) && shot.width === 384 && shot.height === 272 && shot.source === "c64u-video-stream", "session/screenshot answers from the last complete frame", `${shot.width}x${shot.height} frame ${shot.frame}`);
  const fi = await b.call("session/frame_indices", {});
  const idx = Buffer.from(fi.indices, "base64");
  let ok = idx.length === 384 * 272;
  for (const [y, x] of [[0, 0], [10, 5], [100, 200], [271, 383]]) ok = ok && idx[y * 384 + x] === streamColour(fi.frame, y, x);
  check(ok && fi.height === 272, "session/frame_indices: the pixels are the pattern the fake sent for that frame number");
  const au = await b.call("audio/start", {});
  check(au.ok === true && Math.abs(au.sampleRate - 48003.07) < 0.01, "audio/start answers the running stream's rate", JSON.stringify(au));
  check(fake.callsOf("session/screenshot").length === 0 && fake.callsOf("session/frame_indices").length === 0, "the device was not asked for a frame method");
  check(rep.notes.some((n) => /picture and sound/.test(n)), "select reports the streams", rep.notes.at(-1)?.slice(0, 80));
  await b.closeAndWait();
  const stops = fake.callsOf("stream/stop").map((c) => c.params.kind).sort();
  check(stops.join() === "audio,video", "release sends stream/stop for both before the connection closes", stops.join());
  check(Object.keys(fake.state.streams).length === 0, "…the device sends to nobody afterwards");
  await fake.close();
}

head("S5  streams: the address told is the connection's local address, or an override, or the env");
{
  const f1 = await startFakeTrx64u({ deliverTo: "127.0.0.1" });
  const b1 = new C64UBackend({ host: "127.0.0.1", rpcPort: f1.port, projectDir: proj });
  await b1.connect({}); await b1.streamsSettled();
  check(f1.callsOf("stream/start").every((c) => c.params.ip === "127.0.0.1"), "no override: ip = the local address of the WebSocket's socket to the board", f1.callsOf("stream/start").map((c) => c.params.ip).join());
  await b1.closeAndWait(); await f1.close();

  process.env.C64RE_C64U_STREAM_HOST = "10.0.2.2";
  const f2 = await startFakeTrx64u({ deliverTo: "127.0.0.1" });
  const b2 = new C64UBackend({ host: "127.0.0.1", rpcPort: f2.port, projectDir: proj });
  await b2.connect({}); await b2.streamsSettled();
  check(f2.callsOf("stream/start").every((c) => c.params.ip === "10.0.2.2"), "C64RE_C64U_STREAM_HOST is used", f2.callsOf("stream/start").map((c) => c.params.ip).join());
  await b2.closeAndWait(); await f2.close();
  delete process.env.C64RE_C64U_STREAM_HOST;

  const f3 = await startFakeTrx64u({ deliverTo: "127.0.0.1" });
  await be.selectBackend({ kind: "c64u", host: "127.0.0.1", rpcPort: f3.port }, { projectDir: proj, streamHost: "10.0.2.2" });
  await be.runtimeDaemon.streamsSettled?.();
  await until(() => f3.callsOf("stream/start").length === 2);
  check(f3.callsOf("stream/start").every((c) => c.params.ip === "10.0.2.2"), "runtime_backend select stream_host= reaches the holder (selectBackend streamHost)", f3.callsOf("stream/start").map((c) => c.params.ip).join());
  await be.releaseHeldBoard();
  check(await until(() => f3.state.streams.video === undefined && f3.holder === null), "selecting away stops both streams and frees the board");
  await f3.close();
  const tool = readFileSync(join(ROOT, "src/server-tools/runtime-backend.ts"), "utf8");
  check(/stream_host: z\.string\(\)/.test(tool) && /streamHost: a\.stream_host/.test(tool), "the runtime_backend tool takes stream_host and hands it to select");
}

head("S5  streams: nothing arrives → a refusal that names the ports; the device not listing stream/start");
{
  const fake = await startFakeTrx64u({ deliverTo: "127.0.0.1", streamPacing: 3_600_000 });
  const b = new C64UBackend({ host: "127.0.0.1", rpcPort: fake.port, projectDir: proj });
  await b.connect({}); await b.streamsSettled();
  const ports = b.streamStatus().status.ports;
  const e = await rejects(b.call("session/screenshot", {}));
  check(e instanceof BackendRefusal && /no UDP from the board reached this host/.test(e.message) && e.message.includes(String(ports.video)) && e.message.includes(String(ports.audio)), "no frame: refused, naming both ports and \"no UDP from the board reached this host\"", e?.message.slice(0, 200));
  const e2 = await rejects(b.call("session/frame_indices", {}));
  check(e2 instanceof BackendRefusal || e2 instanceof Error, "session/frame_indices has no frame either");
  await b.closeAndWait(); await fake.close();

  const f2 = await startFakeTrx64u({ omit: ["stream/start", "stream/stop"] });
  const b2 = new C64UBackend({ host: "127.0.0.1", rpcPort: f2.port, projectDir: proj });
  const r = await b2.connect({});
  check(r.notes.some((n) => /picture and sound unavailable.*do not list stream\/start/.test(n)), "a device without stream/start: select works, the note says there is no picture", r.notes.at(-1)?.slice(0, 120));
  const e3 = await rejects(b2.call("session/screenshot", {}));
  check(e3 instanceof BackendRefusal && /stream\/start/.test(e3.message), "…and the screenshot refusal says why");
  await b2.closeAndWait(); await f2.close();
}

head("S5  streams: no REST remnant");
{
  const src = readFileSync(join(ROOT, "src/runtime/c64u-streams/control.ts"), "utf8");
  check(!/\/v1\/|RestCaller|httpRestCaller|fetch\(|X-Password/.test(src), "control.ts has no REST path, caller or password");
  check(fetchCalls === 0, "nothing called fetch", `${fetchCalls}`);
}

console.log(`\n${failCount === 0 ? "PASS" : "FAIL"}: ${pass} checks passed, ${failCount} failed`);
process.exit(failCount === 0 ? 0 : 1);
