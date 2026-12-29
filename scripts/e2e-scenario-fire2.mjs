#!/usr/bin/env node
// `I hold joystick 2 fire2 for N frames` — the second / third fire button of a pad, on real private machines.
//
// The buttons sit on the port's POT lines ($D419 / $D41A), not on the CIA port. The program below selects a
// control port through CIA 1, waits past two POT samples and stores what it reads: $C100 = POT X, $C101 = POT Y,
// $C102 = the CIA port 2 bits. POT X also goes to the border, so the reel has something to show.
//
//   C64RE_RUNTIME_BIN=<trx64-daemon> npm run e2e:scenario-fire2
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prgWithStub } from "./lib/asm6502-mini.mjs";
import { d64WithPrg } from "./lib/d64-fixture.mjs";
import { ROOT, findDaemon, load, makeChecker } from "./lib/e2e-906-harness.mjs";
import { testTmpDir } from "./lib/neutral-tmp.mjs";

if (!existsSync(join(ROOT, "dist/server.js"))) { console.error("dist missing — run `npm run build:mcp`"); process.exit(2); }
const { parseStep, parseCheck, parseFeature } = await load("project-knowledge/scenario-gherkin.js");
const { runSandbox } = await load("reel/run-sandbox.js");
const { runScenario } = await load("reel/run-scenario.js");
const T = makeChecker("e2e-scenario-fire2");
const { check, head } = T;

head("the notation");
const parsed = parseStep("I hold joystick 2 right and fire2 for 10 frames");
check(parsed?.step?.directions?.join() === "right,fire2", "fire2 parses beside a direction", parsed?.error);
check(parseStep("I start holding joystick 1 fire3")?.step?.kind === "joystickDown", "fire3 parses in a two-half hold");
check(/fire4 is not a direction/.test(parseStep("I hold joystick 2 fire4 for 3 frames")?.error ?? ""), "fire4 is still refused");
if (!parsed?.step) process.exit(T.done("no fire2 step: the machine half cannot run"));

const DAEMON = await findDaemon();
if (!DAEMON) {
  if (process.env.C64RE_REQUIRE_RUNTIME === "1") { console.log("FAIL — C64RE_REQUIRE_RUNTIME=1 and no trx64-daemon was found: this run must not skip."); process.exit(1); }
  console.log("SKIPPED the machine half — no trx64-daemon binary (set C64RE_RUNTIME_BIN, or `c64re runtime install`). Skipped, NOT passed.");
  process.exit(T.done("notation only"));
}
process.env.C64RE_RUNTIME_BIN = DAEMON;
console.log(`runtime: ${DAEMON}`);

/** Port A to output, then for ever: select, wait 1280 cycles, store POT X / POT Y / port A. */
const reader = (select) => prgWithStub([
  "SEI", "LDA #$FF", "STA $DC02", "LDA #$00", "STA $C103",
  "loop:", `LDA #$${select}`, "STA $DC00",
  "LDX #$00", "wait:", "INX", "BNE wait",
  "LDA $D419", "STA $C100", "STA $D020",
  "BNE open", "LDA #$01", "STA $C103", "open:",   // $C103: POT X was low at least once
  "LDA $D41A", "STA $C101",
  "LDA $DC00", "AND #$1F", "STA $C102",
  "JMP loop",
]);
const dir = testTmpDir("c64re-fire2-");
const file = (name, bytes) => { const p = join(dir, name); writeFileSync(p, bytes); return p; };
const port2 = file("port2.prg", reader("BF"));
const port1 = file("port1.prg", reader("7F"));

const step = (t) => { const r = parseStep(t); if (!r?.step) throw new Error(`${t}: ${r?.error}`); return r.step; };
const fact = (afterSteps, text) => ({ check: parseCheck(text).check, afterSteps, text });
const facts = (afterSteps, x, y, stick) =>
  [["$C100", x], ["$C101", y], ["$C102", stick]].filter(([, v]) => v).map(([a, v]) => fact(afterSteps, `${a} is ${v}`));
// Every schedule starts with a wait that lets RUN reach the program.
const run = (mediaPath, steps, checks, more = {}) =>
  runSandbox({ budgetMs: 60_000, mediaPath, steps: ["I wait 60 frames", ...steps].map(step), checks, screen: false, ...more });
const all = (r, msg) => check(r.checks.length > 0 && r.checks.every((c) => c.pass), msg, r.checks.map((c) => `${c.text}: ${c.actual}`).join("; "));

head("the buttons on the machine");
all(await run(port2, [], facts(1, "$FF", "$FF", "$1F")), "nothing held: both lines open");
all(await run(port2, ["I start holding joystick 2 right and fire2", "I wait 5 frames", "I release joystick 2", "I wait 5 frames"],
  [...facts(3, "$00", "$FF", "$17"), ...facts(5, "$FF", "$FF", "$1F")]), "right + fire2: POT X low and the stick right, both let go by the release");
all(await run(port2, ["I start holding joystick 2 fire3", "I wait 5 frames", "I release joystick 2"], facts(3, "$FF", "$00", "$1F")), "fire3: POT Y low, plain fire not pressed");
all(await run(port2, ["I hold joystick 2 fire2 for 5 frames", "I wait 5 frames"],
  [fact(1, "$C103 is $00"), fact(3, "$C103 is $01"), ...facts(3, "$FF", "$FF", "$1F")]), "hold … for N frames: the program saw the button, and it is let go after");
all(await run(port1, ["I start holding joystick 1 fire2", "I wait 5 frames", "I release joystick 1"], facts(3, "$00", "$FF")), "port 1 has its own line");
all(await run(port2, ["I start holding joystick 1 fire2", "I wait 5 frames", "I release joystick 1"], facts(3, "$FF", "$FF")), "a button on port 1 is not seen while port 2 is selected");

head("an input offset");
let refused = "";
try { await run(port2, ["I hold joystick 2 fire2 for 5 frames"], [], { inputOffsetCycles: 1000 }); } catch (e) { refused = e.message; }
check(/fire2 \/ fire3 cannot take an input offset/.test(refused), "fire2 with an offset is refused, not placed at a wrong cycle", refused);

head("the reel");
file("fire2.d64", d64WithPrg("FIRE2", reader("BF"), { diskName: "FIRE2" }));
const feature = parseFeature([
  "Scenario: the button in a reel", '  Given the disk "fire2.d64"',
  "  When I wait 170 frames", '  And I type "LOAD{QUOTE}*{QUOTE},8{RETURN}"', "  And I wait 60 frames",
  "  And I wait until the drive is idle within 1500 frames", '  And I type "RUN{RETURN}"', "  And I wait 60 frames",
  '  And I capture "open"', "  And I start holding joystick 2 fire2", "  And I wait 5 frames",
  '  And I capture "held"', "  And I release joystick 2", "  Then it works", ""].join("\n"), "fire2.feature");
check(feature.issues.length === 0, "the feature parses", JSON.stringify(feature.issues));
const reel = await runScenario(feature.scenarios[0], { budgetMs: 120_000, resolveMedium: (named) => join(dir, named) });
const [open, held] = reel.shots;
check(!Buffer.from(open.indices).equals(Buffer.from(held.indices)), "the picture shows the button held (the border takes POT X)");

process.exit(T.done());
