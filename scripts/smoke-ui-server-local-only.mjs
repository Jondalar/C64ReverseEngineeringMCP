// The workbench server is reachable from this machine only, refuses other sites' pages, and reads and
// writes only inside the project it serves.
//   node scripts/smoke-ui-server-local-only.mjs [<dist dir>]   (another build, to see what this catches)
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection, createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = resolve(process.argv[2] ?? join(ROOT, "dist"));
let pass = 0, fail = 0;
const check = (c, m, d = "") => { c ? pass++ : fail++; console.log(`  ${c ? "PASS" : "FAIL"}  ${m}${!c && d ? `  (${d})` : ""}`); };

const box = realpathSync(mkdtempSync(join(tmpdir(), "c64re-ui-local-")));
const proj = join(box, "proj"), sibling = join(box, "proj-other");
for (const d of [join(proj, "knowledge"), sibling]) mkdirSync(d, { recursive: true });
writeFileSync(join(proj, "note.md"), "inside");
writeFileSync(join(proj, "a.draft.json"), "{}");
writeFileSync(join(sibling, "secret.txt"), "SECRET");
writeFileSync(join(sibling, "secret.json"), '{"s":"SECRET"}');
writeFileSync(join(proj, "knowledge", "project.json"), JSON.stringify({ rootPath: "/old/place/proj" }));

const port = await new Promise((r) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const child = spawn(process.execPath, [join(DIST, "workspace-ui/server.js"), "--port", String(port), "--project", proj],
  { stdio: "ignore", env: { ...process.env, C64RE_STATE_DIR: join(box, "state"), HOME: box } });

const ask = (path, { method = "GET", headers = {}, body } = {}) => new Promise((ok, no) => {
  const r = request({ host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
    let t = ""; res.on("data", (c) => { t += c; }); res.on("end", () => ok({ status: res.statusCode, text: t, headers: res.headers }));
  });
  r.on("error", no); r.end(body);
});
const post = (path, body, headers = {}) => ask(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const q = encodeURIComponent;

try {
  for (let i = 0; i < 100; i++) { try { await ask("/api/health"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }

  console.log("listening");
  const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address;
  if (lan) {
    const open = await new Promise((r) => { const s = createConnection({ host: lan, port }); s.setTimeout(1500, () => { s.destroy(); r(false); }); s.on("connect", () => { s.destroy(); r(true); }); s.on("error", () => r(false)); });
    check(!open, "not reachable on this machine's network address");
  } else console.log("  SKIP  no network address on this machine");

  console.log("the page itself");
  check((await ask("/api/health")).status === 200, "a local request is answered");
  check((await ask("/api/health", { headers: { Host: `localhost:${port}` } })).status === 200, "so is one to localhost");
  check((await ask("/api/health", { headers: { Origin: "http://localhost:5173", "Sec-Fetch-Site": "same-site" } })).status === 200, "and one from the Vite page");
  check((await ask(`/api/document?projectDir=${q(proj)}&path=note.md`)).text === "inside", "a document of the project is read");
  check((await ask(`/api/document?projectDir=${q("/old/place/proj")}&path=note.md`)).text === "inside", "also when the project was moved and its record names the old folder");
  const saved = await post("/api/annotations/save", { projectDir: proj, finalPath: "a_annotations.json", payload: { a: 1 } });
  check(saved.status === 200 && existsSync(join(proj, "a_annotations.json")), "annotations are saved in the project", saved.text);

  console.log("other sites");
  check((await ask("/api/health", { headers: { Host: `evil.example:${port}` } })).status === 403, "a foreign Host is refused (DNS rebinding)");
  check((await ask("/api/health", { headers: { Origin: "http://evil.example" } })).status === 403, "a foreign Origin is refused");
  check((await ask("/api/health", { headers: { Origin: "null" } })).status === 403, "so is an opaque one");
  check((await ask("/api/health", { headers: { "Sec-Fetch-Site": "cross-site" } })).status === 403, "a cross-site request without an Origin is refused");
  const x = await post("/api/annotations/save", { finalPath: "x.json", payload: {} }, { Origin: "http://evil.example", "Content-Type": "text/plain" });
  check(x.status === 403 && !existsSync(join(proj, "x.json")), "a foreign page cannot save");
  const h = await ask("/api/health"), o = await ask("/api/health", { method: "OPTIONS" });
  check(!h.headers["access-control-allow-origin"] && !o.headers["access-control-allow-origin"], "no answer opens itself to other origins");

  console.log("outside the project");
  for (const route of ["document", "artifact/raw"]) {
    check(!(await ask(`/api/${route}?projectDir=/&path=${q(join(sibling, "secret.txt"))}`)).text.includes("SECRET"), `${route}: projectDir=/ reads nothing`);
    check(!(await ask(`/api/${route}?projectDir=${q(sibling)}&path=secret.txt`)).text.includes("SECRET"), `${route}: another folder as project reads nothing`);
    check(!(await ask(`/api/${route}?path=${q(join(sibling, "secret.txt"))}`)).text.includes("SECRET"), `${route}: a folder whose name starts like the project's is outside`);
  }
  for (const path of ["../proj-other/secret.json", join(sibling, "secret.json")])
    check(!(await ask(`/api/annotations/draft?path=${q(path)}`)).text.includes("SECRET"), `annotations/draft: ${path.startsWith("/") ? "absolute" : "../"} path reads nothing`);
  check((await ask(`/api/trace/info?path=${q(join(sibling, "secret.txt"))}`)).status === 403, "trace/info: a store outside is refused");
  for (const [name, body] of [
    ["projectDir=/", { projectDir: "/", finalPath: join(sibling, "w.json") }],
    ["another project", { projectDir: sibling, finalPath: "w.json" }],
    ["../", { finalPath: "../proj-other/w.json" }],
    ["absolute", { finalPath: join(sibling, "w.json") }],
  ]) {
    const r = await post("/api/annotations/save", { ...body, payload: { x: 1 } });
    check(r.status === 403 && !existsSync(join(sibling, "w.json")), `annotations/save: ${name} writes nothing`, `${r.status}`);
    rmSync(join(sibling, "w.json"), { force: true });
  }
  await post("/api/annotations/save", { finalPath: "note.md", payload: {} });
  check(readFileSync(join(proj, "note.md"), "utf8") === "inside", "annotations/save does not replace a file that is not .json");
  // every other route takes the project from the same place
  const F = readFileSync(join(ROOT, "src/workspace-ui/server.ts"), "utf8");
  check(!/payload\.projectDir (\?\?|\?\.)|searchParams\.get\("projectDir"\)(\?\.|!| \?\?)/.test(F), "no route takes a projectDir without the check");
  const kb = await post("/api/open-question", { projectDir: sibling, title: "t" });
  check(kb.status === 403 && !existsSync(join(sibling, "knowledge")), "a knowledge write to another folder is refused", `${kb.status}`);
  const wf = await post("/api/run-prg-workflow", { prgPath: join(sibling, "secret.txt") });
  check(wf.status === 403, "a workflow on a file outside is refused", `${wf.status} ${wf.text.slice(0, 80)}`);
  const wo = await post("/api/run-prg-workflow", { prgPath: "note.md", outputDir: sibling });
  check(wo.status === 403, "and one writing outside", `${wo.status}`);
} finally {
  child.kill();
  rmSync(box, { recursive: true, force: true });
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
