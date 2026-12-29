import { isC64KeyName, type C64KeyName } from "../input/keymap.js";

/**
 * Spec 810 — scenario goals and acceptance.
 *
 * A scenario says WHAT is checked and what the goal is. Running it is 809's job in
 * TRX64 (a mark, a sandbox, an end state); this module never emulates anything.
 *
 * THE IDEA THAT MAKES THE VERBAL HALF CHEAP (§1): acceptance converts a verbal goal into
 * a byte-exact one. The first time, a human looks at the run and says "yes, that is
 * right", and the resulting state is frozen as a baseline. From then on the same
 * criterion is a diff and needs nobody. So this layer never has to EVALUATE anything —
 * it names the goal, presents the run for acceptance, and freezes the answer. One
 * engine, two entry doors, not two engines.
 *
 * WHERE THEY LIVE (§7, decided in refinement): `.feature` FILES under
 * `<project>/scenarios/`, with the knowledge store holding only the index. That cuts
 * against the usual line here — everything is an entity in the store — and the reason is
 * what a scenario IS: text a human writes and rewrites, several times in a row. A file is
 * the better tool for that than an API, and git supplies history, diffs, blame and
 * conflict resolution for free rather than having them rebuilt inside the store. Sharing
 * one is a paste, not an export.
 *
 * The price is paid on linking, and it is paid explicitly: a scenario names its targets
 * in a header and the indexer resolves them, with an unresolvable target a LINT ERROR
 * rather than a dangling reference found months later. The point of choosing files was
 * that a human maintains them, and a human has to be TOLD when a name has gone stale.
 *
 * SUPERSEDES `RuntimeScenarioSchema` (Spec 030). That spec is gone — no file survives in
 * `specs/` or `specs/_archive/` — while its type, its store and its save tool are still
 * here: define-once-run-many with breakpoints and a stop condition, and no notion of a
 * goal or an acceptance. It is the "inert data" shape Spec 775 describes, and this is the
 * concept that replaces it.
 *
 * The old type is NOT deleted here. Removing it touches the schema, the storage and an
 * MCP tool, and would orphan anything already stored — a decision of its own, not
 * something to smuggle into a new feature. What matters now is that there is one live
 * scenario concept and it is this one; the other is a leftover awaiting a deliberate
 * removal.
 */

/** A single `Then` line: what must hold after the run. */
export interface Criterion {
  /** The line as written, for a human to read in a report. */
  readonly text: string;
  /**
   * `byte-exact` — an address, a range or a component. Machine-checkable from run one.
   * `verbal` — "the intro plays". Checkable by a human ONCE; afterwards by diff against
   * what that human accepted.
   */
  readonly kind: "byte-exact" | "verbal";
  /**
   * What the criterion names, when it names something from C64RE's own vocabulary
   * (§8): a finding, a payload, a routine. Resolution is frozen at acceptance time —
   * see `FrozenTarget`.
   */
  readonly names?: string;
  /** The address it resolved to, when it is a raw address rather than a name. */
  readonly address?: number;
  /** Spec 900 — set when the line is written in the check notation: a runner can decide it. */
  readonly check?: Check;
  /** Spec 900 — the file line, for a report that points at it. */
  readonly line?: number;
  /** Spec 900 — how many steps come before it: it is checked right after that step. */
  readonly afterSteps?: number;
}

/**
 * Spec 900 — a `Then` a runner can decide on its own. The `wait until` predicates said as
 * facts, widened where a check needs more than a wait did: several bytes, "not", "one of",
 * and a lens.
 */
export type Check =
  | {
      readonly kind: "memory";
      readonly address: number;
      readonly lens: "cpu" | "ram" | "io" | "rom" | "cart";
      readonly op: "is" | "isNot" | "oneOf";
      /** `is`: the bytes from `address` on, in order. `isNot`: one byte. `oneOf`: the choices. */
      readonly values: readonly number[];
      /**
       * Spec 899 D3 — set when the line says `throughout the next N frames` (or `at every
       * frame for N frames`): the value must hold at EVERY frame of the window, sampled by
       * the runtime's frame probe, not only where the step before it ended. `line` is the
       * raster line the sample is taken at; absent, the line after the visible area.
       */
      readonly window?: { readonly frames: number; readonly line?: number };
    }
  | { readonly kind: "pc"; readonly address: number }
  | { readonly kind: "screenShows"; readonly needle: string };

export const CHECK_KINDS = ["memory", "pc", "screenShows"] as const;
type _EveryCheckListed = Check["kind"] extends (typeof CHECK_KINDS)[number] ? true : never;
type _NoExtraChecks = (typeof CHECK_KINDS)[number] extends Check["kind"] ? true : never;
const _checksAreExhaustive: [_EveryCheckListed, _NoExtraChecks] = [true, true];
void _checksAreExhaustive;

const CHECK_LENSES = ["cpu", "ram", "io", "rom", "cart"] as const;

/** `$1F` / `0x1F` → 31, `31` → 31. Anything else is not a number here. */
function checkNumber(tok: string): number | undefined {
  const t = tok.trim();
  if (/^\$[0-9a-f]+$/i.test(t)) return parseInt(t.slice(1), 16);
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t.slice(2), 16);
  if (/^\d+$/.test(t)) return Number(t);
  return undefined;
}

/**
 * Spec 900 — read a `Then` as a check. `undefined`: it is not written as one (prose —
 * unchecked, never a failure). `{ error }`: it STARTS like one and does not parse — a
 * typo must not quietly become prose that nobody reads.
 */
export function parseCheck(text: string): { check: Check } | { error: string } | undefined {
  const whole = text.trim();
  // Spec 899 D3 — `… throughout the next 600 frames [at raster line 250]`. Cut off first, so
  // the rest is read as the plain check it always was; the window is added to a memory check
  // and refused on any other, because a CPU position or a screen is not sampled by the probe.
  const win = whole.match(WINDOW_SUFFIX);
  if (win) {
    const frames = Number(win[1].replace(/_/g, ""));
    const line = win[2] === undefined ? undefined : Number(win[2]);
    const base = parseCheck(whole.slice(0, win.index).trim());
    if (base === undefined) return undefined;
    if ("error" in base) return base;
    if (base.check.kind !== "memory") {
      return { error: `"${whole}": a window is for a memory check — "$ADDR is $VV throughout the next N frames". The CPU position and the screen are decided where the step before them ended` };
    }
    if (!Number.isInteger(frames) || frames < 1 || frames > MAX_WINDOW_FRAMES) {
      return { error: `"${whole}": a window is 1 to ${MAX_WINDOW_FRAMES} frames` };
    }
    if (line !== undefined && line > MAX_RASTER_LINE) return { error: `"${whole}": raster line ${line} is not a line of any C64` };
    const bytes = base.check.op === "is" ? base.check.values.length : 1;
    if (bytes > MAX_PROBE_BYTES) return { error: `"${whole}": a window samples at most ${MAX_PROBE_BYTES} bytes per frame` };
    return { check: { ...base.check, window: { frames, ...(line === undefined ? {} : { line }) } } };
  }
  if (/^\$[0-9a-f]/i.test(whole) && /\bthroughout\b|\bat every frame\b/i.test(whole)) {
    return { error: `"${whole}": a window is "$ADDR is $VV throughout the next N frames" or "$ADDR is $VV at every frame for N frames", optionally followed by "at raster line L"` };
  }
  return parseCheckHere(whole);
}

/** Spec 899 — the longest window a probe takes, and the most bytes it samples per frame. */
export const MAX_WINDOW_FRAMES = 50_000;
export const MAX_PROBE_BYTES = 256;
const MAX_RASTER_LINE = 1023;
const WINDOW_SUFFIX = /\s+(?:throughout the next|at every frame for)\s+([\d_]+)\s*frames?(?:\s+at raster line\s+(\d+))?\s*$/i;

function parseCheckHere(t: string): { check: Check } | { error: string } | undefined {
  const pc = t.match(/^the CPU is at\s+(\S+)$/i);
  if (pc) {
    const a = checkNumber(pc[1]);
    if (a === undefined || a > 0xffff) return { error: `"${t}": ${pc[1]} is not an address` };
    return { check: { kind: "pc", address: a } };
  }
  if (/^the CPU is at\b/i.test(t)) return { error: `"${t}": the CPU is at $XXXX` };

  const shows = t.match(/^the screen shows\s+"([^"]*)"$/i);
  if (shows) {
    if (!shows[1].trim()) return { error: `"${t}": nothing to look for` };
    return { check: { kind: "screenShows", needle: shows[1] } };
  }

  if (!/^\$[0-9a-f]/i.test(t)) return undefined;
  const mem = t.match(/^(\$[0-9a-f]+)(?:@([a-z]+))?\s+is\s+(not\s+|one\s+of\s+)?(.+)$/i);
  const form =
    `"${t}": a memory check is "$ADDR is $VV", "$ADDR is $VV $WW …", "$ADDR is not $VV" or ` +
    `"$ADDR is one of $VV, $WW", with an optional @lens after the address (${CHECK_LENSES.join(", ")})`;
  if (!mem) return { error: form };
  const address = checkNumber(mem[1]);
  if (address === undefined || address > 0xffff) return { error: `"${t}": ${mem[1]} is not an address` };
  const lens = (mem[2]?.toLowerCase() ?? "cpu") as (typeof CHECK_LENSES)[number];
  if (!CHECK_LENSES.includes(lens)) return { error: `"${t}": ${mem[2]} is not a lens (${CHECK_LENSES.join(", ")})` };
  const op = !mem[3] ? "is" : /^not/i.test(mem[3]) ? "isNot" : "oneOf";
  const toks = op === "oneOf" ? mem[4].split(",") : mem[4].trim().split(/\s+/);
  // `$DC08 is unchanged` / `$D020 is the accepted baseline` — 810's own criteria, said in
  // words, compared against an accepted state rather than a written byte. No number after
  // `is` means it is not a check; a number that is not a byte is a typo, and that is refused.
  if (!/[$\d]/.test(mem[4])) return undefined;
  const values = toks.map(checkNumber);
  const bad = toks.find((_, i) => values[i] === undefined || values[i]! > 0xff);
  if (bad !== undefined) return { error: `"${t}": ${bad.trim()} is not a byte` };
  if (op === "isNot" && values.length !== 1) return { error: `"${t}": "is not" takes one byte — use "is one of" for a set` };
  if (op === "is" && address + values.length > 0x10000) return { error: `"${t}": runs past $FFFF` };
  return { check: { kind: "memory", address, lens, op, values: values as number[] } };
}

/**
 * Spec 812 — a step in a driven scenario, in the order it is written.
 *
 * The 810 shape (`When branch "x" runs for N frames`) asks the runtime for one
 * sandbox and reads the end state. This shape DRIVES a machine: keys, a stick, a
 * wait, a picture. Same notation, same parser, because it is the same thing said
 * at different lengths — and a scenario that boots a title to its menu is
 * something a human writes and rewrites, which is what `.feature` files are for.
 *
 * Every step that lasts carries its own duration. That is not a style choice: a
 * press with no stated end is held until some later call happens to clear it, and
 * a menu that samples once per frame scrolls through the whole list. It is the
 * defect this notation exists to make unwritable.
 */
export type Step =
  /**
   * Spec 863 — a wait keeps the unit it was written in. `I wait 170 frames` is 170 frames
   * of the machine the scenario runs on — 19 656 cycles each on PAL, 17 095 on NTSC — so it
   * cannot be turned into cycles until that machine is known; the runner does it
   * (`waitCycles`). `I wait N cycles` is cycles on any machine.
   */
  | { readonly kind: "wait"; readonly count: number; readonly unit: "frames" | "cycles"; readonly text: string }
  | { readonly kind: "type"; readonly keys: string; readonly text: string }
  /**
   * Spec 814 — a key HELD for a stated number of frames.
   *
   * `I type` is for text: it stuffs a string through the matrix at the typing pace,
   * which is what a BASIC line or a LOAD wants. It is the wrong tool for a title that
   * polls `$DC01` itself and waits for SPACE — such a poll happens once a frame inside
   * an IRQ, and a keystroke that is not DOWN at that moment is a keystroke the game
   * never sees.
   *
   * So a held key is its own step, shaped exactly like the joystick one, and for the
   * same reason: a press with no stated end is the defect this notation exists to make
   * unwritable.
   */
  | {
      readonly kind: "key";
      readonly keys: readonly C64KeyName[];
      readonly frames: number;
      readonly text: string;
    }
  | {
      readonly kind: "joystick";
      readonly port: 1 | 2;
      readonly directions: readonly JoyDirection[];
      readonly frames: number;
      readonly text: string;
    }
  /**
   * A hold whose END is its own line: `I start holding joystick 2 right` … `I release
   * joystick 2`, and the same for keys.
   *
   * `I hold … for N frames` runs the machine for those frames, so nothing can happen
   * while it is held — and a player presses a key while the stick is held all the time.
   * These say the two halves separately and do not move the clock; the waits between
   * them do. The end is still stated — a start without its release is a parse error
   * (`holdIssues`), because a press with no stated end is the defect this notation
   * exists to make unwritable.
   */
  | { readonly kind: "keyDown"; readonly keys: readonly C64KeyName[]; readonly text: string }
  | { readonly kind: "keyUp"; readonly keys: readonly C64KeyName[]; readonly text: string }
  | {
      readonly kind: "joystickDown";
      readonly port: 1 | 2;
      readonly directions: readonly JoyDirection[];
      readonly text: string;
    }
  | { readonly kind: "joystickUp"; readonly port: 1 | 2; readonly text: string }
  | {
      readonly kind: "waitUntil";
      readonly predicate: Predicate;
      readonly timeoutFrames: number;
      readonly text: string;
    }
  | { readonly kind: "capture"; readonly label: string; readonly text: string }
  /**
   * `I set the anchor "name"` — the machine, as it stands here, is dumped to the project's
   * anchor file of that name, so a later scenario can start from it (`Given the mark "name"`).
   */
  | { readonly kind: "anchor"; readonly name: string; readonly text: string }
  | { readonly kind: "insert"; readonly path: string; readonly text: string }
  /**
   * Spec 863 — `the machine switches to c64-ntsc`: the machine changes model at the next
   * frame boundary, the way the live switch does it — the running program keeps its state.
   * A recording writes it where the switch happened; every frame counted after it is the
   * new model's.
   */
  | { readonly kind: "model"; readonly model: string; readonly text: string }
  /**
   * Spec 899 D4 — a sample series: these addresses, read once per `everyFrames` frames over a
   * window of `frames` frames at one raster line, and only the rows where a value changed are
   * kept. The window is run by the runtime's frame probe, so the machine advances by it.
   */
  | {
      readonly kind: "series";
      readonly reads: readonly SeriesRead[];
      readonly everyFrames: number;
      readonly frames: number;
      readonly line?: number;
      readonly text: string;
    };

/** Spec 899 D4 — one address range of a series: `$D01C:1@io`. */
export interface SeriesRead {
  readonly addr: number;
  readonly len: number;
  readonly lens: "cpu" | "ram" | "io" | "rom" | "cart";
  /** As written, for the table header. */
  readonly label: string;
}

/**
 * `$D01C:1@io`, `$D029@io`, `$C000:16` — an address, an optional length in DECIMAL (a `$`
 * makes it hex), an optional lens. Unlike `read_memory`'s dump spec, whose length is hex: a
 * series is about a few bytes, and `:16` there would be 22.
 */
export function parseSeriesRead(spec: string): { read: SeriesRead } | { error: string } {
  const t = spec.trim();
  const m = t.match(/^(\$[0-9a-f]+|0x[0-9a-f]+)(?::(\$[0-9a-f]+|\d+))?(?:@([a-z]+))?$/i);
  const form = `"${spec}": a series read is ADDRESS[:LENGTH][@lens], e.g. "$D01C:1@io" (length in decimal, or $hex; lens ${CHECK_LENSES.join(", ")})`;
  if (!m) return { error: form };
  const addr = checkNumber(m[1]);
  if (addr === undefined || addr > 0xffff) return { error: `"${spec}": ${m[1]} is not an address` };
  const len = m[2] === undefined ? 1 : checkNumber(m[2]);
  if (len === undefined || len < 1) return { error: `"${spec}": ${m[2]} is not a length` };
  if (len > MAX_PROBE_BYTES) return { error: `"${spec}": ${len} bytes — a series samples at most ${MAX_PROBE_BYTES} bytes per frame` };
  if (addr + len > 0x10000) return { error: `"${spec}": runs past $FFFF` };
  const lens = (m[3]?.toLowerCase() ?? "cpu") as (typeof CHECK_LENSES)[number];
  if (!CHECK_LENSES.includes(lens)) return { error: `"${spec}": ${m[3]} is not a lens (${CHECK_LENSES.join(", ")})` };
  return { read: { addr, len, lens, label: t } };
}

/** Several series reads at once; the total per frame is capped like one. */
export function parseSeriesReads(specs: readonly string[]): { reads: SeriesRead[] } | { error: string } {
  if (specs.length === 0) return { error: "a series names at least one address" };
  const reads: SeriesRead[] = [];
  for (const spec of specs) {
    const r = parseSeriesRead(spec);
    if ("error" in r) return r;
    reads.push(r.read);
  }
  const total = reads.reduce((n, r) => n + r.len, 0);
  if (total > MAX_PROBE_BYTES) return { error: `a series samples ${total} bytes per frame, ${MAX_PROBE_BYTES} is the most` };
  return { reads };
}

/** `fire2` / `fire3` are the second and third fire button of a two- or three-button pad: not on
 *  the CIA port like the rest, but on the port's POT X / POT Y line (`$D419` / `$D41A`). */
export type JoyDirection = "up" | "down" | "left" | "right" | "fire" | "fire2" | "fire3";

/**
 * Spec 814 §9.1 — the step kinds, as DATA.
 *
 * The editor's autocomplete and the recorder's emitter both need to know what this
 * notation understands, and neither may keep its own copy: a client that carries a
 * hand-written verb list becomes a second authority on what a verb is, and a second
 * authority drifts. That is not hypothetical — the cockpit did exactly this and answered
 * `unknown command: /turbo` for a verb the daemon had.
 *
 * The assertions below are the teeth. Add a kind to `Step` or `Predicate` and forget
 * these lists, and the BUILD fails — in both directions, before anything ships.
 */
export const STEP_KINDS = [
  "wait", "type", "key", "joystick", "keyDown", "keyUp", "joystickDown", "joystickUp",
  "waitUntil", "capture", "anchor", "insert", "model", "series",
] as const;
export const PREDICATE_KINDS = [
  "driveIdle",
  "screenStill",
  "pc",
  "screenShows",
  "regionShows",
  "regionChanges",
  "memoryIs",
] as const;

type _EveryStepKindListed = Step["kind"] extends (typeof STEP_KINDS)[number] ? true : never;
type _NoExtraStepKinds = (typeof STEP_KINDS)[number] extends Step["kind"] ? true : never;
type _EveryPredicateListed = Predicate["kind"] extends (typeof PREDICATE_KINDS)[number] ? true : never;
type _NoExtraPredicates = (typeof PREDICATE_KINDS)[number] extends Predicate["kind"] ? true : never;
const _kindsAreExhaustive: [
  _EveryStepKindListed,
  _NoExtraStepKinds,
  _EveryPredicateListed,
  _NoExtraPredicates,
] = [true, true, true, true];
void _kindsAreExhaustive;

/** `Given the region "score" covers 30,1 to 37,1` — or, with no rectangle, a name
 *  the project store is expected to know. */
export interface RegionDef {
  readonly name: string;
  readonly rect?: { readonly col: number; readonly row: number; readonly cols: number; readonly rows: number };
  readonly text: string;
}

export type Predicate =
  | { readonly kind: "driveIdle" }
  | { readonly kind: "screenStill"; readonly frames: number }
  | { readonly kind: "pc"; readonly address: number }
  // Spec 813 §4 — state anchors. A cycle is exact and fails SILENTLY when the
  // runtime changes; these heal themselves and are what a capture should hang on.
  | { readonly kind: "screenShows"; readonly needle: string }
  | { readonly kind: "regionShows"; readonly region: string; readonly needle: string }
  | { readonly kind: "regionChanges"; readonly region: string }
  | { readonly kind: "memoryIs"; readonly address: number; readonly value: number };

/** Where a variant's code goes: RAM, or a window of one cartridge bank. */
export type VariantSpace = "ram" | "roml" | "romh";

/** One `And variant "<name>" assembles "<path>" at … $<addr>` or `… loads "<path>" [at … $<addr>]` line. */
export interface VariantTargetDecl {
  /** `assembles`: a source file assembled here. `loads`: built bytes put in as they are. */
  readonly kind: "assembles" | "loads";
  readonly space: VariantSpace;
  /** Cartridge bank; absent for RAM. */
  readonly bank?: number;
  /** Absent only for a `loads` of a `.prg` without `at`: the file's own load address. */
  readonly address?: number;
  /** The file, as written (resolved beside the .feature file, then in the project). */
  readonly path: string;
  readonly line: number;
}

/** A named fix: one or more source files, each assembled at an address in the machine. */
export interface VariantDecl {
  readonly name: string;
  readonly targets: readonly VariantTargetDecl[];
  readonly line: number;
}

/** The name the run without any fix goes by in a report. */
export const BASELINE = "baseline";

/** Where a scenario starts. A mark is 810's; a medium is 812's. */
export type Origin =
  | { readonly kind: "mark"; readonly name: string }
  | { readonly kind: "medium"; readonly path: string }
  | { readonly kind: "bare" };

export interface Scenario {
  readonly name: string;
  /** `# targets: finding/f-2091, payload/level-loader` — resolved by the indexer. */
  readonly targets: readonly string[];
  /** Where the scenario starts: a mark (810), a medium (812), or a bare machine. */
  readonly origin: Origin;
  /** `Given the mark "before-death"` — 809's object. C64RE names one; it never creates one. Empty for a driven scenario. */
  readonly mark: string;
  /** `When branch "patch-dec" runs for 2 frames`. Empty for a driven scenario. */
  readonly branch: string;
  readonly frames: number;
  /** Spec 812 — the driven steps, in written order. Empty for an 810 branch scenario. */
  readonly steps: readonly Step[];
  /** The fixes to try beside the run without one. Empty: the scenario runs as it always did. */
  readonly variants: readonly VariantDecl[];
  /**
   * Spec 813 §5 — the regions this scenario names. A rectangle makes it LOCAL to the
   * file; a bare name is resolved from the project store. Local wins, and the run
   * says so, or someone edits the entity, nothing changes, and an hour goes missing.
   */
  readonly regions: readonly RegionDef[];
  readonly criteria: readonly Criterion[];
  /**
   * `Then the baseline fails` / `Then the baseline passes`: the scenario is a TEST of the build, not a trial of
   * fixes. Absent: a trial.
   */
  readonly baselineExpect?: "fails" | "passes";
  /**
   * §3 — the exclusion mask belongs to the CRITERION, not the run. Cycle counters move,
   * the raster moves, TOD moves. Per-run masks mean no two tests are comparable and
   * every criterion drifts until nobody trusts a red. Declared with the goal, a mask is
   * reviewable, shareable, and part of what a human accepts.
   */
  readonly mask: readonly string[];
  /**
   * Spec 863 — `# model: c64-pal`: the machine the scenario was RECORDED on. The recorder
   * writes it; a hand-written scenario may leave it out. A recorded scenario is timed in
   * that machine's frames and cycles, so a run on another model is refused, naming both.
   */
  readonly model?: string;
  /** Source file, so a report can point at what to edit. */
  readonly file?: string;
  readonly line?: number;
}

/**
 * Spec 814 §9.1b — split a trailing `# comment` off a line.
 *
 * The recorder marks every step with who made it (`# by: human` / `# by: llm`), and a
 * human annotating a scenario wants the same freedom. Without this the comment would be
 * swallowed into the criterion text or the typed string and the line would parse as
 * something nobody wrote.
 *
 * A `#` INSIDE quotes is not a comment: `I type "LOAD{QUOTE}#1{QUOTE}"` is a real line,
 * and a naive `split("#")` would cut a C64 command in half. So the scan is
 * quote-aware — which is the whole of the cleverness here, and it is worth the six
 * lines because getting it wrong corrupts input rather than rejecting it.
 */
export function stripTrailingComment(line: string): { text: string; comment?: string } {
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === "#" && !inQuote) {
      return { text: line.slice(0, i).trimEnd(), comment: line.slice(i + 1).trim() };
    }
  }
  return { text: line };
}

/** `# by: llm` → `"llm"`. Anything else → undefined; the mark is optional by design. */
export function authorOfComment(comment: string | undefined): "human" | "llm" | undefined {
  const m = comment?.match(/^by:\s*(human|llm)\b/i);
  return m ? (m[1].toLowerCase() as "human" | "llm") : undefined;
}

export interface ParseIssue {
  readonly line: number;
  readonly message: string;
}

export interface ParseResult {
  readonly scenarios: readonly Scenario[];
  readonly issues: readonly ParseIssue[];
}

/** `$DC08`, `$dc08` or `0xDC08` → 0xDC08. */
function parseAddress(text: string): number | undefined {
  const m = text.match(/\$([0-9a-fA-F]{1,4})\b/) ?? text.match(/\b0x([0-9a-fA-F]{1,4})\b/);
  return m ? parseInt(m[1], 16) : undefined;
}

/**
 * Is this `Then` machine-checkable from run one, or does it need a human first?
 *
 * The test is deliberately narrow: a criterion counts as byte-exact only when it names
 * something a machine can point at — an address, or one of the components 794 diffs.
 * Everything else is verbal, which is not a failure state: it just means a human accepts
 * it once and the acceptance turns it into a diff (§1).
 */
const COMPONENTS = ["ram", "cpu", "vic", "sid", "cia", "cia1", "cia2", "drive", "colorram", "floppy"];

export function classifyCriterion(text: string): Criterion {
  const address = parseAddress(text);
  if (address !== undefined) return { text, kind: "byte-exact", address };

  // Spec 813 — a criterion over a REGION is byte-exact by construction: the region
  // is an address set, so the comparison is bytes. This is the conversion 810 §1
  // promised and could not make: "the intro plays" is verbal because the whole
  // screen is noise, and the same sentence about one marked box is not.
  if (/^"[^"]+"\s+(?:is unchanged|changes|shows\s+"[^"]*"|equals the accepted baseline)\s*$/i.test(text.trim())) {
    const region = text.trim().match(/^"([^"]+)"/)![1];
    return { text, kind: "byte-exact", names: region };
  }
  if (/^the screen shows\s+"[^"]*"\s*$/i.test(text.trim())) {
    return { text, kind: "byte-exact" };
  }

  const lower = text.toLowerCase();
  if (COMPONENTS.some((c) => new RegExp(`\\b${c}\\b`).test(lower))) {
    return { text, kind: "byte-exact" };
  }

  // §8 — a criterion may name C64RE's own vocabulary, so a scenario reads like what you
  // mean rather than like a memory map. It is byte-exact once it RESOLVES; until then it
  // is a name, and the acceptance freezes what it resolved to.
  const named = text.match(/\b(?:finding|payload|routine)[\s/"']+([\w.-]+)/i);
  if (named) return { text, kind: "byte-exact", names: named[1] };

  return { text, kind: "verbal" };
}

/**
 * A frame is the unit a C64 samples input in, so it is the unit steps count in — and how
 * many cycles a frame is depends on the machine (Spec 863: 19 656 PAL, 17 095 NTSC, 20 280
 * PAL-N). There is no constant for it here: the runner reads `cyclesPerFrame` from the
 * machine it drives and hands it in.
 */
export function waitCycles(step: Extract<Step, { kind: "wait" }>, cyclesPerFrame: number): number {
  return step.unit === "cycles" ? step.count : step.count * cyclesPerFrame;
}

const JOY_DIRECTIONS: readonly JoyDirection[] = ["up", "down", "left", "right", "fire", "fire2", "fire3"];

/**
 * `{RETURN}`, `{QUOTE}`, `{SPACE}`, `{CLEAR}` inside a typed string.
 *
 * Gherkin puts the text in quotes, and a C64 `LOAD"*",8,1` is mostly quotes — so
 * escaping would be the first thing anyone got wrong. Named tokens keep the line
 * readable, which is the entire reason this is a feature file and not JSON.
 */
export const KEY_TOKENS: Readonly<Record<string, string>> = {
  RETURN: "\r",
  QUOTE: '"',
  SPACE: " ",
  CLEAR: "",
};

export function decodeKeys(text: string): string {
  return text.replace(/\{([A-Z_]+)\}/gi, (whole: string, name: string) => {
    const v = KEY_TOKENS[name.toUpperCase()];
    // An UNKNOWN token is left as written rather than swallowed: `{FOO}` is far more
    // likely a typo the author should see on screen than a literal they meant to type,
    // and silently deleting it would type a different line than the file says.
    return v === undefined ? whole : v;
  });
}

/** `"L_SHIFT+A"` → the matrix names, or the error that names the one that is not a key. */
function keyNames(line: string, list: string): { keys: C64KeyName[] } | { error: string } {
  const names = list.split(/\s*[+,]\s*/).map((k) => k.trim().toUpperCase()).filter(Boolean);
  if (names.length === 0) return { error: `"${line}": no key named` };
  const bad = names.filter((k) => !isC64KeyName(k));
  if (bad.length) {
    return {
      error:
        `"${line}": ${bad.join(", ")} is not a C64 key. Names are the matrix's own — ` +
        `letters and digits as themselves, plus SPACE, RETURN, RUN_STOP, L_SHIFT, ` +
        `R_SHIFT, CTRL, C_EQ, HOME, DEL, F1/F3/F5/F7, CRSR_RT, CRSR_DN, LARROW, ` +
        `UP_ARROW, POUND, RESTORE`,
    };
  }
  return { keys: names as C64KeyName[] };
}

/** `"down and fire"` → the directions, or the error that names the one that is not. */
function joyDirections(line: string, list: string): { directions: JoyDirection[] } | { error: string } {
  const dirs = list
    .toLowerCase()
    .split(/\s*(?:,|and|\+)\s*/)
    .map((d) => d.trim())
    .filter(Boolean);
  if (dirs.length === 0) return { error: `"${line}": no direction named (${JOY_DIRECTIONS.join(", ")})` };
  const bad = dirs.filter((d) => !JOY_DIRECTIONS.includes(d as JoyDirection));
  if (bad.length) {
    return { error: `"${line}": ${bad.join(", ")} is not a direction (${JOY_DIRECTIONS.join(", ")})` };
  }
  return { directions: dirs as JoyDirection[] };
}

/**
 * Every `I start holding …` has its `I release …`, and nothing is started twice.
 *
 * The start/release pair exists so an input can happen while something is held — it is
 * not a way to write a press with no end. So a start that is never released is an error
 * on the start's line, and so is a release of something not held, a second start of
 * something already held, and a `hold … for N frames` of something a start is holding
 * (it would let go before the release does). `index` is the step's position in `steps`.
 */
export function holdIssues(steps: readonly Step[]): { index: number; message: string }[] {
  const out: { index: number; message: string }[] = [];
  const keys = new Map<string, number>();
  const ports = new Map<number, number>();
  const heldBy = (i: number): string => `\`${steps[i].text}\``;
  steps.forEach((s, i) => {
    switch (s.kind) {
      case "keyDown":
        for (const k of s.keys) {
          const at = keys.get(k);
          if (at !== undefined) out.push({ index: i, message: `"${s.text}": the key ${k} is already held since ${heldBy(at)} — release it first` });
          else keys.set(k, i);
        }
        break;
      case "keyUp":
        for (const k of s.keys) {
          if (!keys.delete(k)) out.push({ index: i, message: `"${s.text}": the key ${k} is not held — no \`I start holding the key "${k}"\` comes before it` });
        }
        break;
      case "key":
        for (const k of s.keys) {
          const at = keys.get(k);
          if (at !== undefined) out.push({ index: i, message: `"${s.text}": the key ${k} is already held since ${heldBy(at)} — this would let it go before its release` });
        }
        break;
      case "joystickDown": {
        const at = ports.get(s.port);
        if (at !== undefined) {
          out.push({
            index: i,
            message:
              `"${s.text}": joystick ${s.port} is already held since ${heldBy(at)} — release it first ` +
              `(to move the stick, release it and start holding the new directions)`,
          });
        } else ports.set(s.port, i);
        break;
      }
      case "joystickUp":
        if (!ports.delete(s.port)) out.push({ index: i, message: `"${s.text}": joystick ${s.port} is not held — no \`I start holding joystick ${s.port} …\` comes before it` });
        break;
      case "joystick": {
        const at = ports.get(s.port);
        if (at !== undefined) out.push({ index: i, message: `"${s.text}": joystick ${s.port} is already held since ${heldBy(at)} — this would let it go before its release` });
        break;
      }
      default:
        break;
    }
  });
  for (const [k, i] of keys) {
    out.push({ index: i, message: `"${steps[i].text}": the key ${k} is held and never released — a press states its end: add \`I release the key "${k}"\` where it is let go` });
  }
  for (const [p, i] of ports) {
    out.push({ index: i, message: `"${steps[i].text}": joystick ${p} is held and never released — a press states its end: add \`I release joystick ${p}\` where it is let go` });
  }
  return out.sort((a, b) => a.index - b.index);
}

/**
 * Parse one driven step. Returns `undefined` when the line is not a step at all,
 * so the caller can fall through to the 810 forms; returns a message when it IS a
 * step and is malformed, because "almost a step" must not silently become prose.
 */
export function parseStep(text: string): { step?: Step; error?: string } | undefined {
  const t = text.trim();

  // I wait 170 frames  |  I wait 3000000 cycles
  const wait = t.match(/^I wait\s+([\d_]+)\s*(frames?|cycles?)$/i);
  if (wait) {
    const n = Number(wait[1].replace(/_/g, ""));
    if (!Number.isFinite(n) || n <= 0) return { error: `"${t}": a wait must be positive` };
    return { step: { kind: "wait", count: n, unit: /^cycle/i.test(wait[2]) ? "cycles" : "frames", text: t } };
  }

  // I type "LOAD{QUOTE}*{QUOTE},8,1{RETURN}"
  const type = t.match(/^I type\s+"(.*)"$/i);
  if (type) return { step: { kind: "type", keys: decodeKeys(type[1]), text: t } };

  // I hold the key "SPACE" for 3 frames   |   I hold the keys "L_SHIFT+A" for 2 frames
  const key = t.match(/^I hold the keys?\s+"([^"]*)"\s+for\s+(\d+)\s*frames?$/i);
  if (key) {
    const names = keyNames(t, key[1]);
    if ("error" in names) return names;
    const frames = Number(key[2]);
    if (frames < 1) {
      return {
        error:
          `"${t}": a press must last at least one frame — a title that scans the ` +
          `keyboard itself does it once per frame, so a shorter press is never seen`,
      };
    }
    return { step: { kind: "key", keys: names.keys, frames, text: t } };
  }

  // I start holding the key "SPACE"  …  I release the key "SPACE" — a hold whose end is
  // its own line, so something else can happen while it is held.
  const keyDown = t.match(/^I start holding the keys?\s+"([^"]*)"$/i);
  if (keyDown) {
    const names = keyNames(t, keyDown[1]);
    if ("error" in names) return names;
    return { step: { kind: "keyDown", keys: names.keys, text: t } };
  }
  const keyUp = t.match(/^I release the keys?\s+"([^"]*)"$/i);
  if (keyUp) {
    const names = keyNames(t, keyUp[1]);
    if ("error" in names) return names;
    return { step: { kind: "keyUp", keys: names.keys, text: t } };
  }

  // I start holding joystick 2 right  …  I release joystick 2
  const joyDown = t.match(/^I start holding joystick\s+([12])\s+(.+)$/i);
  if (joyDown && !/\bfor\s+\d+\s*frames?$/i.test(joyDown[2])) {
    const dirs = joyDirections(t, joyDown[2]);
    if ("error" in dirs) return dirs;
    return { step: { kind: "joystickDown", port: Number(joyDown[1]) as 1 | 2, directions: dirs.directions, text: t } };
  }
  const joyUp = t.match(/^I release joystick\s+([12])$/i);
  if (joyUp) return { step: { kind: "joystickUp", port: Number(joyUp[1]) as 1 | 2, text: t } };

  if (/^I start holding\b/i.test(t)) {
    return {
      error:
        `"${t}": a start names what is held and nothing else — its end is its own line. ` +
        `\`I start holding joystick 2 right\` … \`I release joystick 2\`, or ` +
        `\`I start holding the key "SPACE"\` … \`I release the key "SPACE"\`. ` +
        `A press with nothing happening during it is \`I hold … for N frames\``,
    };
  }
  if (/^I release\b/i.test(t)) {
    return {
      error: `"${t}": a release names what it lets go — \`I release joystick 2\` or \`I release the key "SPACE"\``,
    };
  }
  if (/^I hold the keys?\b/i.test(t)) {
    return {
      error:
        `"${t}": a held key states the key and how long it is HELD — ` +
        `e.g. \`I hold the key "SPACE" for 3 frames\``,
    };
  }

  // I hold joystick 2 down and fire for 3 frames
  const joy = t.match(/^I hold joystick\s+([12])\s+(.+?)\s+for\s+(\d+)\s*frames?$/i);
  if (joy) {
    const dirs = joyDirections(t, joy[2]);
    if ("error" in dirs) return dirs;
    const frames = Number(joy[3]);
    if (frames < 1) {
      return {
        error:
          `"${t}": a press must last at least one frame — a C64 samples the stick once ` +
          `per frame, so a shorter press is never seen`,
      };
    }
    return {
      step: {
        kind: "joystick",
        port: Number(joy[1]) as 1 | 2,
        directions: dirs.directions,
        frames,
        text: t,
      },
    };
  }

  // A joystick line that does not match the shape above is almost certainly a
  // press with no duration — the one thing this notation refuses. Say so, rather
  // than letting it fall through and be read as a criterion.
  if (/^I hold joystick\b/i.test(t)) {
    return {
      error:
        `"${t}": a press states its port, its directions and how long it is HELD — ` +
        `e.g. \`I hold joystick 2 down and fire for 3 frames\``,
    };
  }

  // I wait until <predicate> within 8000 frames
  const until = t.match(/^I wait until\s+(.+?)\s+within\s+(\d+)\s*frames?$/i);
  if (until) {
    const timeoutFrames = Number(until[2]);
    if (timeoutFrames < 1) return { error: `"${t}": the timeout must be at least one frame` };
    const what = until[1].trim();

    if (/^the drive is idle$/i.test(what)) {
      return { step: { kind: "waitUntil", predicate: { kind: "driveIdle" }, timeoutFrames, text: t } };
    }
    const still = what.match(/^the screen is still for\s+(\d+)\s*frames?$/i);
    if (still) {
      return {
        step: {
          kind: "waitUntil",
          predicate: { kind: "screenStill", frames: Number(still[1]) },
          timeoutFrames,
          text: t,
        },
      };
    }
    const pc = what.match(/^the CPU reaches\s+(.+)$/i);
    if (pc) {
      const addr = parseAddress(pc[1]);
      if (addr === undefined) return { error: `"${t}": ${pc[1]} is not an address` };
      return { step: { kind: "waitUntil", predicate: { kind: "pc", address: addr }, timeoutFrames, text: t } };
    }

    // Spec 813 §3 — the C64 text screen IS characters, so this is a table lookup
    // and a substring search. No OCR, no image hashing, and a human reads the line
    // and knows exactly what is being waited for.
    const shows = what.match(/^the screen shows\s+"([^"]*)"$/i);
    if (shows) {
      if (!shows[1].trim()) return { error: `"${t}": nothing to look for` };
      return { step: { kind: "waitUntil", predicate: { kind: "screenShows", needle: shows[1] }, timeoutFrames, text: t } };
    }
    const rShows = what.match(/^"([^"]+)"\s+shows\s+"([^"]*)"$/i);
    if (rShows) {
      if (!rShows[2].trim()) return { error: `"${t}": nothing to look for` };
      return {
        step: {
          kind: "waitUntil",
          predicate: { kind: "regionShows", region: rShows[1], needle: rShows[2] },
          timeoutFrames,
          text: t,
        },
      };
    }
    const rChanges = what.match(/^"([^"]+)"\s+changes$/i);
    if (rChanges) {
      return {
        step: { kind: "waitUntil", predicate: { kind: "regionChanges", region: rChanges[1] }, timeoutFrames, text: t },
      };
    }
    const memIs = what.match(/^(\$[0-9a-f]+|\d+)\s+is\s+(\$[0-9a-f]+|\d+)$/i);
    if (memIs) {
      const addr = parseAddress(memIs[1]);
      const val = parseAddress(memIs[2]);
      if (addr === undefined) return { error: `"${t}": ${memIs[1]} is not an address` };
      if (val === undefined || val > 0xff) return { error: `"${t}": ${memIs[2]} is not a byte` };
      return { step: { kind: "waitUntil", predicate: { kind: "memoryIs", address: addr, value: val }, timeoutFrames, text: t } };
    }

    return {
      error:
        `"${t}": understood predicates are "the drive is idle", ` +
        `"the screen is still for N frames", "the CPU reaches $XXXX", ` +
        `"the screen shows \"TEXT\"", "\"region\" shows \"TEXT\"", ` +
        `"\"region\" changes", "$XXXX is $YY"`,
    };
  }

  // A predicate with no timeout is the one mistake worth naming outright: it
  // hangs a capture instead of failing it.
  if (/^I wait until\b/i.test(t)) {
    return { error: `"${t}": needs "within N frames" — a predicate that never fires must fail, not hang` };
  }

  // I insert the disk "side2.d64"  — a two-sided title asks for the other side
  // mid-run, and a recipe that cannot say so is not the recipe.
  const ins = t.match(/^I (?:insert|swap in|turn to)(?:\s+the)?\s+(?:disk|cart|cartridge|image|medium|side)\s+"([^"]+)"$/i);
  if (ins) return { step: { kind: "insert", path: ins[1], text: t } };
  if (/^I (?:insert|swap)\b/i.test(t)) return { error: `"${t}": an insert needs a quoted medium` };

  // the machine switches to c64-ntsc — a model switch, at the next frame boundary.
  const sw = t.match(/^the machine switches to\s+([A-Za-z0-9][A-Za-z0-9-]*)$/i);
  if (sw) return { step: { kind: "model", model: sw[1], text: t } };
  if (/^the machine switches\b/i.test(t)) {
    return { error: `"${t}": a switch names the model — e.g. \`the machine switches to c64-ntsc\`` };
  }

  // I read the series "$D01C:1@io", "$D029@io" every frame for 600 frames [at raster line 250]
  const ser = t.match(/^I read the series\s+(.+?)\s+every\s+(frame|[\d_]+\s*frames?)\s+for\s+([\d_]+)\s*frames?(?:\s+at raster line\s+(\d+))?$/i);
  if (ser) {
    const quoted = [...ser[1].matchAll(/"([^"]*)"/g)].map((q) => q[1]);
    const rest = ser[1].replace(/"[^"]*"/g, "").replace(/\s*(?:,|and)\s*/gi, "").trim();
    if (quoted.length === 0 || rest) {
      return { error: `"${t}": a series names its reads in quotes — I read the series "$D01C:1@io", "$D029@io" every frame for 600 frames` };
    }
    const parsed = parseSeriesReads(quoted);
    if ("error" in parsed) return parsed;
    const every = /^frame$/i.test(ser[2]) ? 1 : Number(ser[2].replace(/[^\d]/g, ""));
    const frames = Number(ser[3].replace(/_/g, ""));
    if (every < 1) return { error: `"${t}": every N frames is at least 1` };
    if (frames < 1 || frames > MAX_WINDOW_FRAMES) return { error: `"${t}": a window is 1 to ${MAX_WINDOW_FRAMES} frames` };
    if (every > frames) return { error: `"${t}": every ${every} frames is longer than the ${frames}-frame window` };
    const line = ser[4] === undefined ? undefined : Number(ser[4]);
    if (line !== undefined && line > MAX_RASTER_LINE) return { error: `"${t}": raster line ${line} is not a line of any C64` };
    return { step: { kind: "series", reads: parsed.reads, everyFrames: every, frames, ...(line === undefined ? {} : { line }), text: t } };
  }
  if (/^I read the series\b/i.test(t)) {
    return { error: `"${t}": a series is I read the series "$D01C:1@io", "$D029@io" every frame for 600 frames — optionally "at raster line 250"` };
  }

  // I set the anchor "before_lift"
  const anc = t.match(/^I set the anchor\s+"([^"]*)"$/i);
  if (anc) {
    if (!/^[\w.-]+$/.test(anc[1])) {
      return { error: `"${t}": an anchor name is letters, digits, "_", "." and "-" — \`Given the mark "name"\` has to be able to say it` };
    }
    return { step: { kind: "anchor", name: anc[1], text: t } };
  }
  if (/^I set the anchor\b/i.test(t)) return { error: `"${t}": an anchor needs a quoted name — \`I set the anchor "before_lift"\`` };

  // I capture "title"
  const cap = t.match(/^I capture\s+"([^"]*)"$/i);
  if (cap) return { step: { kind: "capture", label: cap[1].trim() || "shot", text: t } };
  if (/^I capture\b/i.test(t)) return { error: `"${t}": a capture needs a quoted label` };

  return undefined;
}

/**
 * Parse a `.feature` file. Deliberately small: Gherkin here is a NOTATION over the model
 * that already exists underneath (Given = a mark, When = a branch, Then = a criterion),
 * not a new model, so this understands exactly that shape and reports anything else as an
 * issue rather than guessing.
 *
 * Spec 812 widened it in one direction only: a scenario may start from a MEDIUM instead
 * of a mark, and its `When` may be a list of driven steps instead of a branch. Same
 * parser, because two notations for one idea is how a repo ends up with two of
 * everything — which 810 §4b was already written to stop.
 */
export function parseFeature(source: string, file?: string): ParseResult {
  const scenarios: Scenario[] = [];
  const issues: ParseIssue[] = [];
  const lines = source.split(/\r?\n/);

  let cur: {
    name: string; targets: string[]; mark?: string; branch?: string; frames?: number;
    origin?: Origin; steps: Step[]; stepLines: number[]; variants: VariantDecl[]; regions: RegionDef[];
    baselineExpect?: "fails" | "passes"; baselineLine?: number;
    criteria: Criterion[]; mask: string[]; model?: string; line: number;
  } | null = null;
  let pendingTargets: string[] = [];
  let pendingMask: string[] = [];
  let pendingModel: string | undefined;
  // A header line (`# targets:` / `# mask:` / `# model:`) belongs to the scenario whose
  // `Scenario:` line it sits directly under — before that scenario's first step, as the
  // recorder writes it. Once the steps have begun, it is the head of the next scenario.
  let bodyStarted = false;
  const header = () => cur !== null && !bodyStarted;

  const flush = (at: number) => {
    if (!cur) return;
    // A start without its release, or a release of nothing — on the line that did it.
    const c = cur;
    for (const h of holdIssues(c.steps)) issues.push({ line: c.stepLines[h.index] ?? c.line, message: h.message });
    const origin: Origin | undefined = cur.origin ?? (cur.mark ? { kind: "mark", name: cur.mark } : undefined);
    if (!origin) {
      issues.push({
        line: cur.line,
        message: `scenario "${cur.name}": no Given — every scenario starts from a mark, a medium, or a bare machine`,
      });
    } else if (!cur.branch && cur.steps.length === 0) {
      issues.push({ line: cur.line, message: `scenario "${cur.name}": no When — nothing to run` });
    } else if (cur.baselineExpect && cur.variants.length === 0) {
      issues.push({
        line: cur.baselineLine ?? cur.line,
        message: `scenario "${cur.name}": "the baseline ${cur.baselineExpect === "fails" ? "fails" : "passes"}" makes it a test of a build, and a test with no variant has nothing to compare — add \`And variant "build" loads "<file>"\``,
      });
    } else if (cur.criteria.length === 0) {
      issues.push({ line: cur.line, message: `scenario "${cur.name}": no Then — a scenario without a criterion cannot pass or fail` });
    } else {
      scenarios.push({
        name: cur.name, targets: cur.targets, origin,
        mark: cur.mark ?? "", branch: cur.branch ?? "",
        frames: cur.frames ?? 1, steps: cur.steps, variants: cur.variants, regions: cur.regions,
        criteria: cur.criteria, ...(cur.baselineExpect ? { baselineExpect: cur.baselineExpect } : {}), mask: cur.mask, ...(cur.model ? { model: cur.model } : {}), file, line: cur.line,
      });
    }
    cur = null;
    void at;
  };

  lines.forEach((raw, i) => {
    const n = i + 1;
    const whole = raw.trim();
    if (!whole) return;

    // Spec 814 §9.1b — a trailing comment is not part of the step. A WHOLE-line comment
    // still goes to the header handling below (`# targets:` / `# mask:`), so the two
    // cannot be confused.
    const line = whole.startsWith("#") ? whole : stripTrailingComment(whole).text;
    if (!line) return;

    if (line.startsWith("#")) {
      const t = line.match(/^#\s*targets:\s*(.+)$/i);
      if (t) {
        const list = t[1].split(",").map((x) => x.trim()).filter(Boolean);
        if (header()) cur!.targets.push(...list);
        else pendingTargets.push(...list);
      }
      const m = line.match(/^#\s*mask:\s*(.+)$/i);
      if (m) {
        const list = m[1].split(",").map((x) => x.trim()).filter(Boolean);
        if (header()) cur!.mask.push(...list);
        else pendingMask.push(...list);
      }
      // Spec 863 — `# model: c64-ntsc`: the machine it was recorded on. The word after
      // the colon is the model; anything after it is a comment.
      const mm = line.match(/^#\s*model:\s*([A-Za-z0-9][A-Za-z0-9-]*)/i);
      if (mm) {
        if (header()) cur!.model = mm[1];
        else pendingModel = mm[1];
      }
      return;
    }

    // Spec 900 — `Feature: …` titles the file, as Gherkin writes it. It names no scenario
    // and starts none; a file that has one is otherwise read exactly as without it.
    if (/^Feature:/i.test(line)) { flush(n); return; }

    const sc = line.match(/^Scenario:\s*(.+)$/i);
    if (sc) {
      flush(n);
      cur = {
        name: sc[1].trim(), targets: [...pendingTargets], steps: [], stepLines: [], variants: [], regions: [], criteria: [], mask: [...pendingMask],
        ...(pendingModel ? { model: pendingModel } : {}), line: n,
      };
      pendingTargets = [];
      pendingMask = [];
      pendingModel = undefined;
      bodyStarted = false;
      return;
    }

    if (!cur) {
      issues.push({ line: n, message: `"${line}" is outside any Scenario` });
      return;
    }
    bodyStarted = true;

    // Spec 813 §5 — `Given the region "score" covers 30,1 to 37,1` (local, this file
    // only) or `Given the region "lives"` (resolved from the project store). A region
    // Given is not an origin: a scenario still needs a mark, a medium or a bare
    // machine to start from, and saying otherwise would let one be forgotten.
    const regionRect = line.match(
      /^(?:Given|And)\s+the\s+region\s+"([^"]+)"\s+covers\s+(\d+)\s*,\s*(\d+)\s+to\s+(\d+)\s*,\s*(\d+)\s*$/i,
    );
    if (regionRect) {
      const [, name, c1, r1, c2, r2] = regionRect;
      const col = Math.min(+c1, +c2), row = Math.min(+r1, +r2);
      const cols = Math.abs(+c2 - +c1) + 1, rows = Math.abs(+r2 - +r1) + 1;
      if (col > 39 || row > 24 || col + cols > 40 || row + rows > 25) {
        issues.push({
          line: n,
          message: `"${line}": the text screen is 40x25, so 0,0 to 39,24 is the whole of it`,
        });
        return;
      }
      cur.regions.push({ name, rect: { col, row, cols, rows }, text: line });
      return;
    }
    const regionNamed = line.match(/^(?:Given|And)\s+the\s+region\s+"([^"]+)"\s*$/i);
    if (regionNamed) { cur.regions.push({ name: regionNamed[1], text: line }); return; }
    if (/^(?:Given|And)\s+the\s+region\b/i.test(line)) {
      issues.push({
        line: n,
        message:
          `"${line}": a region is either a rectangle — \`Given the region "score" covers 30,1 to 37,1\` — ` +
          `or a bare name the project store knows`,
      });
      return;
    }

    // `And variant "fix1" assembles "fixes/lift.tas" at [roml bank 3 ]$0A20` — a fix to try;
    // `And variant "build" loads "build/x.prg" [at [roml bank 3 ]$0900]` — built bytes put in as they are.
    // The same name again adds another target to that variant.
    const variantForm =
      '`And variant "fix1" assembles "fixes/fix1.tas" at $0A20`, `And variant "build" loads "build/x.prg"` (a PRG: its own address), ' +
      '`… loads "build/x.bin" at $0900` (raw bytes: the address is required) or, in a cartridge bank, `… at roml bank 3 $9100`';
    const variant = line.match(
      /^(?:Given|And)\s+variant\s+"([^"]+)"\s+(assembles|loads)\s+"([^"]+)"(?:\s+at\s+(?:(roml|romh)\s+bank\s+(\d+)\s+)?(\$[0-9a-f]{1,4}|0x[0-9a-f]{1,4}))?\s*$/i,
    );
    if (variant) {
      const [, vname, verb, path, space, bank, addrText] = variant;
      const kind = verb.toLowerCase() as "assembles" | "loads";
      if (vname.toLowerCase() === BASELINE) {
        issues.push({ line: n, message: `"${line}": "${BASELINE}" is the run without a fix — name the variant something else` });
        return;
      }
      if (kind === "assembles" && addrText === undefined) {
        issues.push({ line: n, message: `"${line}": a variant is ${variantForm}` });
        return;
      }
      if (kind === "loads" && addrText === undefined && !/\.prg$/i.test(path)) {
        issues.push({
          line: n,
          message: `"${line}": "${path}" is not a .prg, so it has no load address of its own and none is guessed from the bytes — write \`at $<address>\` (or \`at roml bank N $<address>\`)`,
        });
        return;
      }
      const target: VariantTargetDecl = {
        kind,
        space: (space?.toLowerCase() ?? "ram") as VariantSpace,
        ...(bank === undefined ? {} : { bank: Number(bank) }),
        ...(addrText === undefined ? {} : { address: checkNumber(addrText)! }),
        path, line: n,
      };
      const at = cur.variants.findIndex((v) => v.name === vname);
      if (at < 0) cur.variants.push({ name: vname, targets: [target], line: n });
      else cur.variants[at] = { ...cur.variants[at], targets: [...cur.variants[at].targets, target] };
      return;
    }
    if (/^(?:Given|And)\s+variant\b/i.test(line)) {
      issues.push({ line: n, message: `"${line}": a variant is ${variantForm}` });
      return;
    }

    // `Then the baseline fails|passes` — this scenario is a test of a build, not a trial of fixes. It is a statement
    // about the run without any fix, never a check in the machine, so it is not a criterion.
    const baselineLine = line.match(/^(?:Then|And)\s+the\s+baseline\s+(fails|passes)\s*$/i);
    if (baselineLine) {
      const expect = baselineLine[1].toLowerCase() === "fails" ? "fails" : "passes";
      if (cur.baselineExpect && cur.baselineExpect !== expect) {
        issues.push({ line: n, message: `"${line}": the baseline cannot both fail and pass — line ${cur.baselineLine} already said "${cur.baselineExpect}"` });
        return;
      }
      cur.baselineExpect = expect;
      cur.baselineLine = n;
      return;
    }
    if (/^(?:Then|And)\s+the\s+baseline\b/i.test(line)) {
      issues.push({ line: n, message: `"${line}": the baseline line is \`Then the baseline fails\` or \`Then the baseline passes\`` });
      return;
    }

    const given = line.match(/^Given\s+the\s+mark\s+["']?([\w.-]+)["']?/i);
    if (given) { cur.mark = given[1]; cur.origin = { kind: "mark", name: given[1] }; return; }

    // Spec 812 — a driven scenario starts from a medium instead. The word is the
    // caller's ("disk", "cart", "image", "medium"); what it means is the same.
    const medium = line.match(/^Given\s+the\s+(?:disk|cart|cartridge|image|medium|snapshot)\s+["']([^"']+)["']/i);
    if (medium) { cur.origin = { kind: "medium", path: medium[1] }; return; }
    if (/^Given\s+a\s+bare\s+machine\b/i.test(line)) { cur.origin = { kind: "bare" }; return; }

    const when = line.match(/^When\s+branch\s+["']?([\w.-]+)["']?\s+runs?\s+for\s+(\d+)\s*frames?/i);
    if (when) { cur.branch = when[1]; cur.frames = Number(when[2]); return; }

    // A `When`/`And` line is a driven step BEFORE it is a criterion — otherwise
    // "And I capture "title"" would quietly become a verbal Then and the capture
    // would never happen. `Then` is never a step: it is the goal, by definition.
    const stepLine = line.match(/^(?:When|And)\s+(.+)$/i);
    if (stepLine) {
      const parsed = parseStep(stepLine[1]);
      if (parsed?.error) { issues.push({ line: n, message: parsed.error }); return; }
      if (parsed?.step) { cur.steps.push(parsed.step); cur.stepLines.push(n); return; }
    }

    const then = line.match(/^(?:Then|And)\s+(.+)$/i);
    if (then) {
      const text = then[1].trim();
      // Spec 900 — a check is decided where it stands: after the steps written above it.
      const parsed = parseCheck(text);
      if (parsed && "error" in parsed) { issues.push({ line: n, message: parsed.error }); return; }
      cur.criteria.push({ ...classifyCriterion(text), ...(parsed ? { check: parsed.check } : {}), line: n, afterSteps: cur.steps.length });
      return;
    }

    if (/^When\b/i.test(line)) {
      issues.push({
        line: n,
        message: `"${line}" is not a branch run and not a driven step — see the step vocabulary (wait / type / hold … for N frames / start holding … and release … / wait until / capture / insert / the machine switches to)`,
      });
      return;
    }

    issues.push({ line: n, message: `"${line}" is not a Given/When/Then — this notation understands exactly those` });
  });
  flush(lines.length);

  return { scenarios, issues };
}

/** What a criterion resolved to when it was accepted, kept beside the name it was written as. */
export interface FrozenTarget {
  readonly name: string;
  readonly address: number;
  readonly frozenAt: string;
}

export interface Acceptance {
  readonly scenario: string;
  readonly by: string;
  readonly at: string;
  /** The `.c64re` that was accepted, so it can be diffed and re-accepted later. */
  readonly baselinePath: string;
  /** §3 — the mask is part of what was accepted, not a knob turned afterwards. */
  readonly mask: readonly string[];
  /** §8 — resolutions frozen with the acceptance. */
  readonly frozen: readonly FrozenTarget[];
}

/**
 * §8 — has a named target MOVED since it was accepted?
 *
 * The hazard this exists for is invisible in exactly the wrong direction. A finding can
 * move: someone annotates further, a segment is reclassified, an analysis is re-run. If a
 * criterion re-resolved its name on EVERY run, it would quietly check a different address
 * tomorrow — and stay GREEN. A criterion that silently changes what it tests is worse
 * than one that fails, because a red gets looked at.
 *
 * So: the name is in the file for the human, the frozen address is in the acceptance for
 * the machine, and a disagreement is reported — never followed. Re-accepting is a
 * deliberate act with a human on it, which is the same rule as §1.
 */
export function divergedTargets(
  acceptance: Acceptance,
  resolveNow: (name: string) => number | undefined,
): Array<{ name: string; frozen: number; now: number | undefined }> {
  const out: Array<{ name: string; frozen: number; now: number | undefined }> = [];
  for (const f of acceptance.frozen) {
    const now = resolveNow(f.name);
    if (now !== f.address) out.push({ name: f.name, frozen: f.address, now });
  }
  return out;
}
