#!/usr/bin/env node
// The board's token, kept per board (owner decision 2026-12-20, "Koppeln und merken"), against the fake trx64u with its UI-service grant.
//
//   T1  nothing stored, none given → C64RE POSTs /v1/ui/grant itself → stored (mode 0600, this host only) → connected
//   T2  release, select again with NO token → the stored one is used, no second grant
//   T3  the device's token changes → the stored one is refused (-32011) → its entry is deleted → the grant is refused → -32010 naming ui.token
//   T4  an explicit wrong token → -32011, the stored entry stays; an explicit right token → stored
//   T5  probe does the same flow
//   T6  no token anywhere: not in the holder file, not in the selection file, not in one printed line or error message
//
// Temp state dir, no port but the fake's. Never touches the real state directory, port 4312 or the LAN.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { testTmpDir } from "./lib/neutral-tmp.mjs";
import { startFakeTrx64u } from "./lib/fake-trx64u.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
let pass = 0, failCount = 0;
const printed = [];
const say = (l) => { printed.push(l); console.log(l); };
const check = (c, m, d = "") => { c ? pass++ : failCount++; say(`  ${c ? "PASS" : "FAIL"}  ${m}${d ? `  (${d})` : ""}`); };
const head = (t) => say(`\n── ${t}`);
const dist = (p) => import(pathToFileURL(join(DIST, p)).href);
const rejects = async (p) => { try { await p; return undefined; } catch (e) { return e; } };

if (!existsSync(join(DIST, "runtime/backend.js"))) { console.log("FAIL  dist is not built (npm run build:mcp)"); process.exit(1); }
const closedPort = await new Promise((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const state = testTmpDir("c64re-923tok-state-");
process.env.C64RE_STATE_DIR = state;
process.env.C64RE_RUNTIME_ENDPOINT = `ws://127.0.0.1:${closedPort}`;
process.env.C64RE_RUNTIME_AUTOSTART = "0";
process.env.C64RE_C64U_VIDEO_PORT = "0";
process.env.C64RE_C64U_AUDIO_PORT = "0";
delete process.env.C64RE_RUNTIME_BACKEND;

const be = await dist("runtime/backend.js");
const { RpcLinkError } = await dist("runtime/c64u/rpc-link.js");
const tokensFile = join(state, "c64u-tokens.json");
const holderFile = join(state, "c64u-holder.json");
const selectionFile = join(state, "runtime-selection.json");
const readTokens = () => (existsSync(tokensFile) ? JSON.parse(readFileSync(tokensFile, "utf8")) : {});
const seenTokens = new Set();

const fake = await startFakeTrx64u({ grant: true });
process.env.C64RE_C64U_UI_PORT = String(fake.grantPort);
const spec = { kind: "c64u", host: "127.0.0.1", rpcPort: fake.port };
const HOST = "127.0.0.1";
const OTHER_HOST = "10.9.9.9";
const note = () => { if (fake.token) seenTokens.add(fake.token); };
const releaseAndWait = async () => { await be.releaseHeldBoard(); };

try {
  head("T1 — nothing stored, none given: C64RE asks the device");
  check(!existsSync(tokensFile) && fake.grantCalls.length === 0, "nothing stored, no grant asked yet");
  const s1 = await be.selectBackend(spec, {});
  note();
  check(s1.identity.kind === "c64u" && !!fake.holder, "connected");
  check(fake.grantCalls.length === 1 && fake.grantCalls[0].status === 200, "C64RE did the grant itself: one POST /v1/ui/grant, 200");
  check(fake.connections[0].outcome === "-32010" && fake.connections[1]?.outcome === "held", "the device first said -32010, then the connection with the granted token held the board");
  check(existsSync(tokensFile) && (statSync(tokensFile).mode & 0o777) === 0o600, "c64u-tokens.json exists, mode 0600");
  const t1 = readTokens();
  check(Object.keys(t1).join() === HOST && t1[HOST].token === fake.token && !!t1[HOST].at, "…it holds this host only: {token, at}");
  check(!readFileSync(holderFile, "utf8").includes(fake.token) && !readFileSync(selectionFile, "utf8").includes(fake.token), "neither the holder file nor the selection file holds the token");

  head("T2 — release, select again with NO token: the stored one");
  await releaseAndWait();
  const before = fake.connections.length;
  const s2 = await be.selectBackend(spec, {});
  check(s2.identity.kind === "c64u" && !!fake.holder, "connected again");
  check(fake.grantCalls.length === 1, "no second grant call was made");
  check(fake.connections.slice(before).every((c) => c.outcome !== "-32010" && c.outcome !== "-32011"), "the stored token went into the first connection (no -32010 / -32011)");
  await releaseAndWait();

  head("T3 — the device's token changes: stored refused → deleted → grant refused");
  note();
  const old = fake.token;
  fake.rotateToken(); note();
  const e3 = await rejects(be.selectBackend(spec, {}));
  check(e3 instanceof RpcLinkError && e3.code === -32010, "-32010", e3?.message?.slice(0, 80));
  check(/POST \/v1\/ui\/grant/.test(e3?.message ?? "") && /a token exists; delete the token file/.test(e3?.message ?? ""), "the sentence says C64RE asked the device and gives the device's reason");
  check(/ui\.token/.test(e3?.message ?? "") && /core's folder/.test(e3?.message ?? "") && /FTP/.test(e3?.message ?? "") && /token=/.test(e3?.message ?? ""), "…names ui.token in the core's folder (FTP) and the way out (token=, or delete it and select again)");
  check(fake.connections.some((c) => c.outcome === "-32011"), "the stored token was tried and the device refused it (-32011)");
  check(!(HOST in readTokens()), "the refused stored entry was deleted");
  check(!existsSync(holderFile) && !fake.holder, "nothing is held");
  check(old !== fake.token, "(the device really rotated)");

  head("T4 — an explicit token");
  fake.deleteToken();
  await be.selectBackend(spec, {}); note(); // the grant hands out a new one
  const stored4 = readTokens()[HOST].token;
  check(stored4 === fake.token, "after delete-the-file the grant hands out a new token and it is stored");
  await releaseAndWait();
  const bad = await rejects(be.selectBackend(spec, { token: "0".repeat(32) === fake.token ? "1".repeat(32) : "0".repeat(32) }));
  check(bad instanceof RpcLinkError && bad.code === -32011 && /ui\.token/.test(bad.message) && /FTP/.test(bad.message), "explicit wrong token → -32011, ui.token sentence", bad?.message?.slice(0, 80));
  check(readTokens()[HOST]?.token === stored4, "…the stored entry is untouched");
  check(!fake.holder, "…and nothing is held");
  const fresh = fake.rotateToken(); note();
  const s4b = await be.selectBackend(spec, { token: fresh });
  check(s4b.identity.kind === "c64u" && readTokens()[HOST].token === fresh, "explicit right token → connected and stored (replaces the stale one)");
  check(fake.grantCalls.length === 3, "…without a new grant call (the 3 so far: 200 first, 403 after the rotation, 200 after delete)", fake.grantCalls.map((c) => c.status).join(","));
  await releaseAndWait();

  head("T5 — probe does the same flow");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(tokensFile, JSON.stringify({ [OTHER_HOST]: { token: "ffffffffffffffffffffffffffffffff", at: "x" } }), { mode: 0o600 });
  fake.deleteToken();
  const grants0 = fake.grantCalls.length;
  const p1 = await be.probeHost({ host: HOST, rpcPort: fake.port }); note();
  check(p1.outcome === "offered" && fake.grantCalls.length === grants0 + 1 && readTokens()[HOST]?.token === fake.token, "probe with nothing stored: grant → stored → offered");
  check(readTokens()[OTHER_HOST]?.token === "ffffffffffffffffffffffffffffffff", "…another host's entry is left alone");
  const p2 = await be.probeHost({ host: HOST, rpcPort: fake.port });
  check(p2.outcome === "offered" && fake.grantCalls.length === grants0 + 1, "probe again: the stored token, no new grant");
  fake.rotateToken(); note();
  const p3 = await be.probeHost({ host: HOST, rpcPort: fake.port });
  check(p3.outcome === "token" && /ui\.token/.test(p3.reason) && !(HOST in readTokens()), "device token changed: stored refused → deleted → grant refused → outcome token, ui.token sentence");
  const rightNow = fake.token;
  const p4 = await be.probeHost({ host: HOST, rpcPort: fake.port, token: rightNow });
  check(p4.outcome === "offered" && readTokens()[HOST]?.token === rightNow, "probe with the right token → offered and stored");
  const p5 = await be.probeHost({ host: HOST, rpcPort: fake.port, token: "1".repeat(32) });
  check(p5.outcome === "token" && readTokens()[HOST]?.token === rightNow, "probe with a wrong token → token, the stored one untouched");

  head("T6 — no token in anything printed");
  note();
  const all = printed.join("\n");
  check(![...seenTokens].some((t) => all.includes(t)), `none of the ${seenTokens.size} tokens the device handed out appears in the ${printed.length} lines this smoke printed`);
} catch (e) {
  failCount++;
  say(`  FAIL  the run threw: ${e instanceof Error ? e.message : String(e)}`);
} finally {
  await be.releaseHeldBoard().catch(() => {});
  await fake.close();
}
console.log(`\n${failCount === 0 ? "PASS" : "FAIL"}: ${pass} checks passed, ${failCount} failed`);
process.exit(failCount === 0 ? 0 : 1);
