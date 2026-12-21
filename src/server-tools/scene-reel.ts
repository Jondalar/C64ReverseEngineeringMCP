// Spec 812 — `runtime_scene_reel`: a written capture scenario, run on a private
// machine, assembled into a release reel.
//
// The split this file sits on: the machine emulates; a human or C64RE drives it.
// So the schedule, the notation, the frame assembly and the decision about which
// screens tell the story all live on this side. The runtime is asked only for
// things a machine can answer — run N cycles, present these keys, hold this stick,
// what is on the screen, where is the raster.
//
// The notation is Gherkin, in the same `.feature` files and the same parser as
// scenario goals (Spec 810). Not a second dialect: a scenario that boots a title
// to its menu and a scenario that checks a byte are the same kind of document said
// at different lengths, and a repo with two notations for one idea ends up with
// two of everything.
//
// Every step that lasts carries its own duration, and that is the whole point. A
// press with no stated end is held until some later call happens to clear it, and
// a menu that samples once per frame scrolls through the entire list — which is
// how "the same recipe" produced three different outcomes.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, resolve as resolvePath } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerToolContext } from "./types.js";
import { safeHandler } from "./safe-handler.js";

const EXAMPLE = [
  "Scenario: the release reel",
  '  Given the disk "side1.g64"',
  "  When I wait 170 frames",
  '  And I type "LOAD{QUOTE}*{QUOTE},8,1{RETURN}"',
  "  And I wait until the drive is idle within 8000 frames",
  "  And I wait 60 frames",
  '  And I capture "title"',
  "  And I hold joystick 2 down for 3 frames",
  "  And I wait 20 frames",
  "  And I hold joystick 2 fire for 3 frames",
  "  And I wait until the screen is still for 90 frames within 2000 frames",
  '  And I capture "menu"',
  "  Then the reel has at least 5 screens",
].join("\n");

export function registerSceneReelTool(server: McpServer, context: ServerToolContext): void {
  server.tool(
    "runtime_scene_reel",
    "Run a written capture scenario on a MACHINE OF YOUR OWN — a private daemon on its own port, born with a budget and ending itself when it runs out, so the shared session the human co-drives is never touched (a disk or cartridge the scenario mounts or inserts is a COPY in the machine's scratch: your file is byte-identical afterwards). Assembles an animated release reel (animated GIF: GIF89a, the machine's picture including border — 384x272 PAL, 384x247 NTSC — hard cuts, uniform delay, <=512000 bytes). The machine is the C64 model the scenario was recorded on (its `# model:` line), else the project's; a recorded scenario asked to run on another model is refused, naming both. Use it when a release, a crack or a trainer needs documentation screenshots in playthrough order — title, menu, in-game — produced the same way twice. The scenario is Gherkin, the same notation and the same .feature files as scenario goals: `Given the disk \"x.g64\"`, then `When I wait 170 frames` / `And I type \"LOAD{QUOTE}*{QUOTE},8,1{RETURN}\"` / `And I hold joystick 2 down for 3 frames` / `And I wait until the drive is idle within 8000 frames` / `And I capture \"title\"`, then `Then the reel has at least 5 screens`. Every step that lasts states its own duration, and the machine is stopped between steps, so the same text replays to the same bytes. Frames come straight from the video chip's 16-colour indices, so nothing is re-quantized. Not for driving the session you are debugging in, and not for one picture of the machine you are already looking at — use runtime_render_screen instead. Inputs: feature (text) or feature_path, out_path, input_offset_cycles, jitter_seed. Returns: the reel's path, frame count, byte size, and the cycle each capture landed on.",
    {
      project_dir: z
        .string()
        .optional()
        .describe("Project root directory. When omitted, resolved by walking up from feature_path — else media_path, else out_path — to knowledge/phase-plan.json."),
      feature: z
        .string()
        .optional()
        .describe(`The scenario, as Gherkin. Example:\n${EXAMPLE}`),
      feature_path: z
        .string()
        .optional()
        .describe("A .feature file to read instead of passing the text. Give one of feature / feature_path."),
      scenario: z
        .string()
        .optional()
        .describe("Which Scenario in the file to run, by name. Defaults to the first one that has driven steps."),
      out_path: z.string().describe("Where to write the GIF (absolute, or relative to the project dir)."),
      media_path: z
        .string()
        .optional()
        .describe("Resolve the medium named in `Given the disk \"...\"` to this path. Use when the feature names a file rather than a full path."),
      delay_ms: z
        .number()
        .optional()
        .describe("Frame delay in milliseconds, uniform across the reel (default 700). At least 10 — a zero GIF delay leaves the rate to whatever the viewer decides."),
      max_bytes: z
        .number()
        .optional()
        .describe("Hard byte ceiling (default 512000). Over budget, whole frames are dropped from the middle outwards and named in the report — never a silent re-encode."),
      save_feature_to: z
        .string()
        .optional()
        .describe("Also keep the scenario as a .feature file here. Recommended when the text was passed inline: the scenario is the only reproducible record of how those screens were reached."),
      budget_seconds: z
        .number()
        .optional()
        .describe("How long the private machine may live before it ends itself (default 600)."),
      model: z
        .string()
        .optional()
        .describe("Which C64 to run it on — c64-pal, c64-ntsc, c64-paln (runtime_monitor `model` lists them). Omitted: the model the scenario was recorded on (`# model:`), else the project's. A recorded scenario on another model is refused: its frames and cycles are the other machine's."),
      input_offset_cycles: z
        .number()
        .optional()
        .describe("Press every input step (`I type`, `I hold …`, `I start holding …`, `I release …`) this many cycles past the point it would have pressed at, so a press can land anywhere in the frame instead of on its boundary. One frame is 19656 cycles on PAL, 17095 on NTSC. Omitted: nothing changes and the reel replays to the same bytes. Needs a runtime with cycle-exact input; refused by name without it. The offsets used are in the report."),
      jitter_seed: z
        .number()
        .optional()
        .describe("Give each input step its own offset inside the frame, derived from this seed and the step's index — the same seed gives the same reel. Not together with input_offset_cycles."),
      drive_type: z
        .enum(["1541", "1570", "1571", "1581"])
        .optional()
        .describe("Drive 8's board: \"1541\", \"1570\", \"1571\" or \"1581\". Omitted: a 1541 — and a medium that only fits another board (a .d81 → 1581, a .d71/.g71 → 1571) gets that one by itself, the runtime naming it. Set it when no medium says: an empty drive, or a disk inserted by a later step. A 1570 is single-sided and refuses a .d71/.g71 (the error says so; the way out is \"1571\")."),
    },
    safeHandler("runtime_scene_reel", async (args) => {
      const {
        project_dir, feature, feature_path, scenario: wanted, out_path, media_path,
        delay_ms, max_bytes, save_feature_to, budget_seconds, model, drive_type, input_offset_cycles, jitter_seed,
      } = args;

      if (!feature && !feature_path) return text("runtime_scene_reel: give `feature` (the Gherkin text) or `feature_path`.");
      if (feature && feature_path) return text("runtime_scene_reel: give `feature` OR `feature_path`, not both.");

      // Spec 834 §4/D1 — the project hint. This resolved with `context.projectDir()`,
      // no hint at all, while three usable paths sat in the arguments: the resolver
      // then had nothing to walk up from and fell back to C64RE_PROJECT_DIR or to the
      // process cwd happening to sit inside a project — the cwd coupling no DEFAULT
      // tool may have. Outside a project it failed outright, which is loud but still
      // wrong: the caller had already said where they were.
      //
      // The order is by what each path IS, not by where it sits in the schema:
      //   feature_path  — an INPUT that must already exist (the handler refuses a
      //                   missing one two lines down), and the anchor this tool
      //                   already trusts: `resolveMedium` looks beside the feature
      //                   file before it looks in the project dir. The scenario is
      //                   the document the run belongs to, so it names the project.
      //   media_path    — also an existing INPUT, the medium the run starts from.
      //                   Second because a feature may be passed inline, and then
      //                   this is the only path that points at something real.
      //   out_path      — last, and only because it is the one argument that is
      //                   always present. It is an OUTPUT: it need not exist yet,
      //                   nor need its directory, so walking up from it climbs
      //                   through directories nobody has created; and its own
      //                   contract is "absolute, or relative to the project dir",
      //                   which makes deriving that same project dir from a
      //                   relative one circular. It covers exactly one shape —
      //                   an inline feature with no media_path — and there it
      //                   still beats no hint at all.
      // Since `out_path` is required, the hint is never `undefined`: the defect's
      // own signature cannot come back through this call.
      const projectDir = context.projectDir({ projectDir: project_dir, fileHint: feature_path ?? media_path ?? out_path });
      const abs = (p: string): string => (isAbsolute(p) ? p : resolvePath(projectDir, p));

      let source: string;
      let sourceFile: string | undefined;
      if (feature_path) {
        sourceFile = abs(feature_path);
        if (!existsSync(sourceFile)) return text(`runtime_scene_reel: no such feature file: ${sourceFile}`);
        source = readFileSync(sourceFile, "utf8");
      } else {
        source = feature!;
      }

      const { parseFeature } = await import("../project-knowledge/scenario-gherkin.js");
      const parsed = parseFeature(source, sourceFile);
      if (parsed.issues.length) {
        return text(
          `runtime_scene_reel: the scenario does not parse.\n\n` +
            parsed.issues.map((i) => `  line ${i.line}: ${i.message}`).join("\n") +
            `\n\nThe vocabulary is:\n${EXAMPLE}`,
        );
      }

      const driven = parsed.scenarios.filter((s) => s.steps.length > 0);
      if (driven.length === 0) {
        return text(
          "runtime_scene_reel: no scenario here drives a machine. A capture scenario starts " +
            "`Given the disk \"...\"` and its When/And lines are steps, not a branch run.",
        );
      }
      const chosen = wanted ? driven.find((s) => s.name === wanted) : driven[0];
      if (!chosen) {
        return text(
          `runtime_scene_reel: no scenario named "${wanted}". Present: ${driven.map((s) => s.name).join(", ")}`,
        );
      }

      const delayMs = delay_ms ?? 700;
      const delayCentis = Math.floor(delayMs / 10);
      if (delayCentis < 1) {
        return text(
          `runtime_scene_reel: delay_ms must be at least 10 (got ${delayMs}) — a zero GIF delay ` +
            `leaves the frame rate to whatever the viewer decides.`,
        );
      }
      const maxBytes = max_bytes ?? 512_000;

      const gifPath = abs(out_path);
      mkdirSync(dirname(gifPath), { recursive: true });

      const { runScenario, framesOf } = await import("../reel/run-scenario.js");
      const { encodeWithin, parseStructure } = await import("../reel/gif89a.js");
      const { projectMachineModel } = await import("../project-knowledge/machine-model.js");
      const { describeMachine } = await import("../runtime/machine-model.js");

      let run;
      try {
        run = await runScenario(chosen, {
          budgetMs: (budget_seconds ?? 600) * 1000,
          model,
          driveType: drive_type,
          inputOffsetCycles: input_offset_cycles,
          jitterSeed: jitter_seed,
          defaultModel: projectMachineModel(projectDir),
          // `media_path` names the medium the scenario STARTS from, and only
          // that one. It used to override every medium, so a mid-run
          // `I insert the disk "side2.d64"` re-inserted side ONE: the game kept
          // asking to turn the disk and every capture after the swap was a copy
          // of the prompt. A name in the feature resolves next to the feature
          // file first, then in the project dir.
          resolveMedium: (named, role) => {
            if (role === "origin" && media_path) return abs(media_path);
            if (isAbsolute(named)) return named;
            if (sourceFile) {
              const beside = resolvePath(dirname(sourceFile), named);
              if (existsSync(beside)) return beside;
            }
            const inProject = resolvePath(projectDir, named);
            if (!existsSync(inProject) && role === "insert") {
              throw new Error(
                `the scenario inserts "${named}", which is not next to the feature file ` +
                  `nor in the project dir. Mounting the wrong side leaves the game asking ` +
                  `to turn the disk, and every capture after it is the same prompt.`,
              );
            }
            return inProject;
          },
        });
      } catch (e) {
        return text(
          `runtime_scene_reel: ${(e as Error).message}\n\n` +
            `The scenario is unchanged — edit the step it stopped on and run it again.`,
        );
      }

      const encoded = encodeWithin(run.width, run.height, run.palette, framesOf(run), delayCentis, maxBytes);
      writeFileSync(gifPath, encoded.bytes);
      // Walk what was written as BLOCKS. Scanning for the `21 F9` marker
      // false-positives inside LZW pixel data, so it is not a frame count.
      const structure = parseStructure(encoded.bytes);

      const featureFile = save_feature_to ? abs(save_feature_to) : sourceFile;
      if (save_feature_to) {
        mkdirSync(dirname(featureFile!), { recursive: true });
        writeFileSync(featureFile!, source.endsWith("\n") ? source : `${source}\n`, "utf8");
      }

      const lines: string[] = [];
      lines.push(`REEL ${chosen.name} → ${gifPath}`);
      // Say which machine this ran on. A caller watching their own session while
      // a reel runs is watching a machine the reel never touched — that confusion
      // has already cost someone an evening.
      lines.push(
        `ran on a private machine (port ${run.port}), started and ended by this call. ` +
          `Your own session was not touched, and nothing you do to it — pause, warp, keys — ` +
          `reaches or disturbs this run.`,
      );
      lines.push(`machine: ${describeMachine(run.machine)}`);
      lines.push(
        `${structure.frames} frames · ${structure.width}x${structure.height} · ` +
          `${encoded.bytes.length} bytes of ${maxBytes} · ${delayCentis} cs per frame · ` +
          `${structure.paletteEntries} colours`,
      );
      // Spec 813 §5 — where each region's definition came from. A local definition
      // shadowing a store entity is the failure nobody can see otherwise.
      if (run.regions.length) {
        lines.push("");
        lines.push("regions:");
        lines.push(...run.regions);
      }

      if (run.inputs.length) {
        const { formatInputs } = await import("../reel/probe-report.js");
        lines.push("");
        lines.push(...formatInputs(run.inputs));
      }

      lines.push("");
      lines.push("captures (the cycle each one landed on — a reel is re-derivable from these):");
      for (const s of run.shots) lines.push(`  ${s.label.padEnd(24)} cycle ${s.cycle}`);

      // Spec 813 §6 — a state anchor absorbs drift; printing the cycle it fired on is
      // what makes that drift visible. Run this again after a runtime change and the
      // frame count moves while the reel stays right.
      if (run.waits.length) {
        lines.push("");
        lines.push("waits (each one fired on its own state, at this cycle):");
        for (const w of run.waits) {
          lines.push(`  cycle ${String(w.cycle).padEnd(12)} ${w.text} — after ${w.frames} of ${w.budget} frames`);
        }
      }

      // Say when two captures show the SAME picture. A repeated frame is almost
      // always the machine waiting for something — a prompt, a key, the other
      // side of the disk — and the reel is right to show it twice. Left unsaid,
      // it reads as a broken encoder: three bug reports came in about exactly
      // this, one of them with an independent decoder confirming the duplicate
      // and a theory about the LZW stream.
      const seenAt = new Map<string, number[]>();
      run.shots.forEach((shot, i) => {
        const h = createHash("sha256").update(shot.indices).digest("hex");
        const at = seenAt.get(h);
        if (at) at.push(i);
        else seenAt.set(h, [i]);
      });
      const repeats = [...seenAt.values()].filter((g) => g.length > 1);
      if (repeats.length) {
        lines.push("");
        for (const group of repeats) {
          const names = group.map((i) => `${i + 1} "${run.shots[i].label}"`).join(", ");
          lines.push(`same picture in captures ${names}`);
        }
        lines.push(
          `A repeated frame means the machine showed the same thing at both cycles — ` +
            `usually because it is waiting for input, a disk, or a load. Check that screen ` +
            `before assuming the capture is broken.`,
        );
      }

      if (encoded.dropped.length) {
        lines.push("");
        lines.push(
          `DROPPED to fit the byte ceiling: ${encoded.dropped.map((i) => run.shots[i].label).join(", ")}. ` +
            `Nothing was re-encoded — whole frames went. Raise max_bytes or capture fewer screens.`,
        );
      }

      // The `Then` lines this layer can check itself. The rest stay verbal, which
      // is not a failure: a human accepts them once and the acceptance turns them
      // into a diff.
      const verdicts: string[] = [];
      for (const c of chosen.criteria) {
        const atLeast = c.text.match(/reel has at least\s+(\d+)\s+(?:screens?|frames?)/i);
        if (atLeast) {
          const want = Number(atLeast[1]);
          verdicts.push(
            `  ${structure.frames >= want ? "PASS" : "FAIL"}  ${c.text}  (${structure.frames} captured)`,
          );
          continue;
        }
        const atMost = c.text.match(/reel is at most\s+([\d_]+)\s*bytes/i);
        if (atMost) {
          const want = Number(atMost[1].replace(/_/g, ""));
          verdicts.push(
            `  ${encoded.bytes.length <= want ? "PASS" : "FAIL"}  ${c.text}  (${encoded.bytes.length} bytes)`,
          );
          continue;
        }
        verdicts.push(`  ----  ${c.text}  (verbal — needs a human once)`);
      }
      if (verdicts.length) {
        lines.push("");
        lines.push("criteria:");
        lines.push(...verdicts);
      }

      if (featureFile) {
        lines.push("");
        lines.push(`scenario: ${featureFile}`);
      }
      lines.push("");
      lines.push("Run the same scenario again to rebuild it byte-for-byte.");

      try {
        const reg = context.tryRegisterKnowledgeArtifacts(projectDir, {
          toolName: "runtime_scene_reel",
          title: `Release reel: ${chosen.name}`,
          parameters: {
            frames: structure.frames,
            bytes: encoded.bytes.length,
            delayMs,
            captures: run.shots.map((s) => s.label),
          },
          outputs: [
            { path: gifPath, kind: "preview", scope: "generated", format: "gif", role: "release-reel", producedByTool: "runtime_scene_reel" },
            ...(featureFile
              ? [{ path: featureFile, kind: "manifest" as const, scope: "generated" as const, format: "feature", role: "capture-scenario", producedByTool: "runtime_scene_reel" }]
              : []),
          ],
        });
        if (reg.message) lines.push(reg.message);
      } catch {
        /* registration is a convenience; the reel exists either way */
      }

      return text(lines.join("\n"));
    }),
  );
}

function text(s: string): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text" as const, text: s }] };
}
