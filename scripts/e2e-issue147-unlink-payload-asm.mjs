#!/usr/bin/env node
// Issue #147 - link_payload_to_asm remove=true takes one asm link off a payload, so unregister_files can
// take a superseded listing out. Synthetic payload, two listings, no game bytes.
//   1  both listings linked                       payload links 2; unregister_files dry run keeps both
//   2  link_payload_to_asm remove=true on one     "now links 1"; the row is still registered
//   3  remove=true on a not-linked id             nothing changes, the text says so
//   4  unregister_files dry run                   removed listing: 1 taken out; linked listing: kept
// Hermetic: temp project, stdio MCP server, no daemon.   npm run e2e:issue147-unlink-payload-asm
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { testTmpDir } from "./lib/neutral-tmp.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
execFileSync(process.execPath, [join(root, "scripts", "ensure-built.mjs"), "mcp"], { stdio: "inherit" });
let failures = 0, passes = 0;
const check = (name, cond, detail) => {
  if (cond) passes++; else failures++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail ? `\n        ${detail}` : ""}`);
};

const { ProjectKnowledgeService } = await import(pathToFileURL(join(root, "dist/project-knowledge/service.js")).href);
const dir = testTmpDir("c64re-147-");
let client;
try {
  mkdirSync(join(dir, "knowledge"), { recursive: true });
  const svc = new ProjectKnowledgeService(dir);
  svc.initProject({ name: "unlink147" });
  const rels = { cur: "analysis/data/p_current.tas", old: "analysis/raw-disasm/p_superseded_disasm.tas" };
  for (const rel of Object.values(rels)) {
    mkdirSync(join(dir, dirname(rel)), { recursive: true });
    writeFileSync(join(dir, rel), "; synthetic listing\n rts\n");
  }
  const art = (rel) => svc.saveArtifact({ kind: "generated-source", scope: "analysis", title: rel, path: rel, format: "64tass", role: "disasm-tass" });
  const cur = art(rels.cur), old = art(rels.old);
  svc.saveEntity({ kind: "loader-stage", name: "synthetic_boot", tags: ["slot:boot-chain"] });
  const pay = svc.saveEntity({ kind: "payload", name: "synthetic_payload", payloadLoadAddress: 0x4000, payloadAsmArtifactIds: [cur.id, old.id] });

  client = new Client({ name: "e2e147", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(root, "dist", "cli.js")],
    env: { ...process.env, C64RE_PROJECT_DIR: dir, C64RE_RUNTIME_AUTOSTART: "0" }, stderr: "ignore",
  }));
  const call = async (name, args) => (await client.callTool({ name, arguments: { project_dir: dir, ...args } })).content.map((c) => c.text).join("\n");
  await call("agent_onboard", {});
  const links = () => new ProjectKnowledgeService(dir).listEntities().find((e) => e.id === pay.id)?.payloadAsmArtifactIds ?? [];
  const unreg = (rel) => call("unregister_files", { glob: rel, dry_run: true });

  check("1 payload links 2 listings", links().length === 2, JSON.stringify(links()));
  const before = await unreg(rels.old);
  check("1 superseded listing is kept while linked", /it is a payload's disassembly/.test(before), before);

  const rm = await call("link_payload_to_asm", { payload_id: pay.id, asm_artifact_id: old.id, remove: true });
  check("2 remove=true answers 'now links 1 asm artifact(s)'", /now links 1 asm artifact\(s\)/.test(rm), rm);
  check("2 payload links only the current listing", links().length === 1 && links()[0] === cur.id, JSON.stringify(links()));
  check("2 the removed listing is still registered", new ProjectKnowledgeService(dir).listArtifacts().some((a) => a.id === old.id));

  const again = await call("link_payload_to_asm", { payload_id: pay.id, asm_artifact_id: old.id, remove: true });
  check("3 remove=true on a not-linked id says so", /does not link/.test(again), again);
  check("3 ...and changes nothing", links().length === 1, JSON.stringify(links()));

  const gone = await unreg(rels.old);
  check("4 removed listing: 1 row taken out", /Rows that would be taken out: 1\b/.test(gone), gone);
  const kept = await unreg(rels.cur);
  check("4 still-linked listing: 0 taken out, kept", /Rows that would be taken out: 0\b/.test(kept) && /it is a payload's disassembly/.test(kept), kept);

  const add = await call("link_payload_to_asm", { payload_id: pay.id, asm_artifact_id: old.id });
  check("5 without remove the link is added again", /now links 2 asm artifact\(s\)/.test(add) && links().length === 2, add);
} finally {
  try { await client?.close(); } catch {}
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${failures ? "RED" : "GREEN"} issue 147: ${passes} pass, ${failures} fail`);
process.exit(failures ? 1 : 0);
