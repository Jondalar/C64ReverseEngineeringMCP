#!/usr/bin/env node
// `new URL(..., import.meta.url).pathname` is not a file path.
//
// On Windows it is "/D:/repo/src", which node:path turns into "D:\D:\repo\src"; on every
// platform a space in the folder name stays "%20". `fileURLToPath()` is the correct form.
//
//   1. no source or script builds a path that way;
//   2. the media browser's samples root, which did, is the repository's own folder.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let fail = 0;
const ok = (c, m, d = "") => { if (!c) fail++; console.log(`  ${c ? "PASS" : "FAIL"}  ${m}${d ? `  (${d})` : ""}`); };

const offenders = [];
for (const top of ["src", "scripts", "pipeline/src"]) {
  for (const e of readdirSync(join(ROOT, top), { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !/\.(ts|mjs|js|cjs)$/.test(e.name)) continue;
    const file = join(e.parentPath, e.name);
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      if (/new URL\([^)]*import\.meta\.url\)\.pathname/.test(line)) offenders.push(`${relative(ROOT, file).replaceAll("\\", "/")}:${i + 1}`);
    });
  }
}
ok(offenders.length === 0, "no file path is taken from URL.pathname", offenders.join(", "));

const { listFsRoots } = await import(pathToFileURL(join(ROOT, "dist/media-format/fs-browser.js")).href);
const samples = listFsRoots().find((r) => r.label === "samples")?.path;
ok(samples === join(ROOT, "samples"), "the samples root is the repository's samples folder", relative(ROOT, samples ?? "") || "missing");

console.log(`\n${fail ? "RED" : "GREEN"}  file url paths: ${fail} fail`);
process.exit(fail ? 1 : 0);
