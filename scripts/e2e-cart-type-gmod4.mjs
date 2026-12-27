// GMod4 is CRT type 91. It was 87 until VICE 3.11 was released with 87 = Magic Desk Plus.
//   • type 91                         → GMod4.
//   • type 87 with the GMod4 lines    → an image from before the move, still a GMod4.
//   • type 87 with EXROM 0 / GAME 1   → Magic Desk Plus: never shown as a GMod4.
import { writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { testTmpDir } from "./lib/neutral-tmp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m, d = "") => { (c ? pass++ : fail++); console.log(`  ${c ? "PASS" : "FAIL"}  ${m}${d ? "  (" + d + ")" : ""}`); };

const projectDir = testTmpDir("c64re-gmod4-type-");
const { ProjectKnowledgeService } = await import(pathToFileURL(`${ROOT}/dist/project-knowledge/service.js`).href);
const svc = new ProjectKnowledgeService(projectDir);
svc.initProject({ name: "gmod4-type" });

const mkCart = (stem, hardwareType, exrom, game) => {
  writeFileSync(join(projectDir, `${stem}.json`), JSON.stringify({
    header: { name: stem, hardwareType, exrom, game },
    chips: [{ bank: 0, load_address: 0x8000, size: 0x2000, file: `${stem}_b0.bin` }],
    banks: { 0: { slots: ["ROML"], file: `${stem}_b0.bin` } },
  }, null, 2));
  svc.saveArtifact({ kind: "manifest", scope: "analysis", title: `${stem}.json`, path: `${stem}.json`, role: "crt-manifest" });
};
mkCart("gmod4new", 91, 1, 0);
mkCart("gmod4old", 87, 1, 0);
mkCart("mdplus", 87, 0, 1);

const carts = svc.buildWorkspaceUiSnapshot().views?.cartridgeLayout?.cartridges ?? [];
const layout = (stem) => carts.find((c) => c.title?.includes(stem))?.slotLayout;
const show = (l) => `name=${l?.hardwareTypeName} ultimax=${l?.isUltimax} slots=${l?.slotsPerBank}`;

const fresh = layout("gmod4new"), old = layout("gmod4old"), mdp = layout("mdplus");
ok(fresh?.hardwareTypeName === "GMod4" && fresh.isUltimax && fresh.canFlash, "type 91 is a GMod4", show(fresh));
ok(old?.hardwareTypeName === "GMod4" && old.isUltimax && old.canFlash, "type 87 with EXROM 1 / GAME 0 is an old GMod4", show(old));
ok(!!mdp && mdp.hardwareTypeName !== "GMod4" && !mdp.isUltimax, "type 87 with EXROM 0 / GAME 1 is not a GMod4", show(mdp));

console.log(`\n${fail ? "RED" : "GREEN"}  ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
