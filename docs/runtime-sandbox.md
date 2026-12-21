# A machine of your own — how to test without touching the live session

**Problem this solves.** You want to try something on a C64 that would disturb the
human's live session (mount a different CRT, cold-boot, poke, run a scenario to the
end) — or you need to step, set a breakpoint, trace or rewind while the shared machine
is the human's, or another project's. The shared session is exactly one machine and it
is never power-cycled for a test, so isolation comes from a **second process** — never
from a second in-process session.

**The answer comes in two shapes of the same private daemon.**

- **`runtime_sandbox_run`** — one call. A private daemon on its own port, born as a child
  of the call, born with a budget, and ending itself when the call is done or the budget
  runs out. You ask for everything you want read back in that one call.
- **`runtime_sandbox_start`** — a machine that stays. Started for a stated purpose, with
  a budget, named by a session id; every `runtime_*` tool that takes a `session_id`
  drives it exactly as it drives the shared session. Ended with `runtime_sandbox_end`, or
  by itself. See [A sandbox session](#a-sandbox-session--a-machine-of-your-own-that-stays).

Either way: nothing is mounted into the shared machine, nothing power-cycles it, nothing
you do reaches the human's UI, and nothing is left running behind you.

Give it the medium, a schedule of steps, and say what you want read back:

```jsonc
runtime_sandbox_run {
  "media_path": "artifacts/crt/spiel.crt",     // .crt/.d64/.g64/.d81/.prg/.c64re — by CONTENT, not extension
  "steps": [
    "I wait 170 frames",
    "I type \"LOAD{QUOTE}*{QUOTE},8,1{RETURN}\"",
    "I wait until the drive is idle within 8000 frames",
    "I wait until the CPU reaches $0810 within 4000 frames",
    "I hold joystick 2 fire for 3 frames"
  ],
  "read_memory": ["$0400:1000", "$d020:2@io", "$a000:16@ram"],
  "frame_path": "analysis/sandbox/after-load.gif",
  "model": "c64-ntsc",                          // omitted: the project's model, else PAL
  "budget_seconds": 120                         // max 600; the machine ends itself at it
}
```

Back comes the private port, which C64 it was, a line per step, every wait with the
cycle it fired on, the end cycle + PC + registers, the 40x25 text screen, and the
memory you asked for as a hex dump. The steps are the capture-scenario notation, one
per line; every step that lasts carries its own duration and the machine is stopped
between steps, so **the same list replays to the same bytes** — also from a fresh start. Every
sandbox is a new daemon, the same one the shared machine is: it runs from the moment it
starts, and the boot takes its clock by stops — a power cycle with a breakpoint on the reset
routine stops it on its first instruction at cycle 0, and every advance after that is a run
with a stop on an exact cycle — so nothing depends on how long the caller took to speak. The
same arguments give the same warm-up (frames to READY), the same press and release cycles,
the same end cycle, registers and RAM, however many times and however busy the host is. (A
daemon left to run on its own and paused by a call started every run at a different cycle:
one case pressed up to 15 frames apart.)

Drive 8 starts as a 1541. A medium that only fits another board — a `.d81` (1581), a
`.d71` or `.g71` (1571) — gets that board: the runtime names the board it needs, and the
sandbox switches drive 8 to it before opening the medium again (the same for
`runtime_scene_reel`, and for a disk a step inserts). `"drive_type"` takes `1541`, `1570`,
`1571` or `1581` and fits it from the start, for an empty drive or a disk that only a later
step inserts. A 1570 is single-sided: a `.d71` / `.g71` for a drive asked to be a 1570 is
refused, in the sandbox and for a disk inserted later, with the 1571 named as the way out
(the board is never changed behind a caller who asked for a 1570). A 1571 comes out of reset
in 1541 mode, as on hardware: on a C64 its second side (tracks 36–70) answers
`66,ILLEGAL TRACK OR SECTOR` until the program or a step sends `U0>M1` on the command
channel (`OPEN15,8,15,"U0>M1":CLOSE15`). The ROMs are
`dos1581-318045-02.bin`, `dos1571-310654-05.bin` and `dos1570-315090-01.bin` among the
C64 ROMs.

A `.prg` is loaded and started. One that loads at `$0801` behind a BASIC line gets
`RUN:` typed for it; machine code without one takes `"run": "$C000"` and starts at that
address. The log says what happened, not what was tried: a program that is still at
the `READY.` prompt afterwards is reported as not started, with the PC it sits at.

A `Then …` entry in `steps` is a **check**, decided where it stands and reported
PASS/FAIL with what the machine had:

```
Then $8EF2 is $01                  Then $40 is $26 $40 $26 $40 $26 $55
Then $B0 is not $00                Then $8EF2 is one of $01, $02
Then $8EF2@ram is $01              Then the CPU is at $0812
Then the screen shows "READY."
```

The same checks in a `.feature` file run with no agent at all:
`c64re scenario run scenarios/ [--json] [--jobs N]` gives one line per scenario — PASS,
FAIL (with the line, what it wanted and what was there), UNCHECKED (its `Then` lines are
prose so far), SKIP (starts from a mark, or asks for a capture), ERROR (the run failed) —
and exits 1 on a FAIL, an ERROR or a line that does not parse. Each scenario gets a fresh
machine, so a file gives the same bytes every time; media resolve beside the file, then
in the project.

## Where in the frame the input lands, and watching every frame

A scripted press used to reach the game at the same beam position on every run, because
every step lasted whole frames. A bug that depends on where the beam is when a key or fire
press arrives (a read-modify-write of `$D011` after arming a raster IRQ, a tick-versus-frame
race) therefore either always showed or never did. Four options move it, in
`runtime_sandbox_run`, `runtime_scene_reel` and `c64re scenario run` alike:

```jsonc
runtime_sandbox_run {
  "media_path": "port/test_d011.prg",
  "steps": [
    "I wait 20 frames",
    "I hold joystick 2 fire for 3 frames",
    "I wait 20 frames",
    "Then $C002 is $01"
  ],
  "sweep": 8                       // or "input_offset_cycles": 2457, or "jitter_seed": 7
}
```

- `input_offset_cycles: N` presses every input step (`I type`, `I hold …`, `I start holding …`,
  `I release …`) N cycles past the point it would have pressed at. A frame is 19656 cycles on
  PAL, 17095 on NTSC.
- `jitter_seed: S` gives each input step its own offset inside the frame, from the seed and the
  step's index: the same seed gives the same offsets.
- `sweep: K` (2 to 64) runs the same steps K times, each on a private machine of its own, with
  the offset spread evenly across one frame of the machine's model. It returns PASS/FAIL per
  offset and the first failing offset. It needs at least one `Then` to decide each run.
  `c64re scenario run … --sweep K` does the same for a `.feature` file (`--input-offset N` and
  `--jitter-seed S` are the single-run forms).
- Every offset a step used is in the result. To replay a failing run exactly, give the same
  `input_offset_cycles` (the sweep names the first failing one) or the same `jitter_seed`.

An offset is counted from the point the step would have pressed at, which is the same on every
run of the same steps but is not necessarily a frame boundary (measured: after a PRG start the
press can land mid-frame): read the press cycle from the result rather than assuming the beam
position. Without any of them nothing changes: the call carries no cycle, and a run replays to the same
bytes as before. A runtime that cannot place input at a cycle is refused by name; the press
is never quietly moved back to a frame boundary.

**A check that holds over a window.** `Then $D01C@io is $04 throughout the next 600 frames`
(also `… at every frame for 600 frames`) is decided by the runtime's frame probe, which samples
the address once per frame inside the daemon. It passes, or fails at the first frame and cycle
where the value was wrong, naming what it was. `is not` and `is one of` work too. The sample is
taken at one raster line per frame; `… at raster line 250` names it, and without it the line
after the visible area is used (288 on PAL), so the check sees the frame that was shown. The
window advances the machine, and the steps after it continue from where it ended. If a
breakpoint or watchpoint armed in the machine stops the probe, the result says so and the
check is neither passed nor failed.

**A sample series.** `read_series: ["$D01C:1@io", "$D029@io"]` (with `series_frames`,
`every_frames`, `series_line`) or, in a `.feature` file, the step
`I read the series "$D01C:1@io", "$D029@io" every frame for 600 frames` returns a table with
only the rows where a sampled value changed, each with its frame, cycle and raster line. A read
is `ADDRESS[:LENGTH][@lens]`; the length is decimal (`$` makes it hex), at most 256 bytes per
frame in all. `every 3 frames` samples every third frame.

All of this needs a runtime with cycle-exact input and the frame probe; `c64re runtime install`
fetches one.

**What `runtime_sandbox_run` does not give you, by design: a machine that is still there
afterwards.** It returns no session id. The machine is gone before you read the answer, so
nothing can attach to it, step it, breakpoint it, open the monitor on it, trace it or read
its memory a second time. Ask for everything you want in THAT call.

For **an interactive loop on a machine that is not the shared one** — stepping,
breakpoints, the monitor REPL, a trace you start and stop, memory you read, then poke,
then read again, each decision made after seeing the last answer — start a sandbox
session, below. If your work is a written scenario that should come back as a reel, use
`runtime_scene_reel`, which is the same private daemon with a `.feature` file in front of
it.

---

## A sandbox session — a machine of your own that stays

```jsonc
runtime_sandbox_start { "purpose": "validate IM II extraction against a drive-mechanism capture",
                        "media_path": "media/im2.g64", "budget_minutes": 30 }
// → session_id "sb-validate-im-ii-1", its port, the machine it booted, the deadline

runtime_trace_start    { "session_id": "sb-validate-im-ii-1", "domains": ["memory", "drive8-cpu", "drive-mechanism"], "hypothesis": "…" }
runtime_type           { "session_id": "sb-validate-im-ii-1", "text": "LOAD\"*\",8,1{RETURN}" }
runtime_until          { "session_id": "sb-validate-im-ii-1", "addr": 2176 }     // $0880
runtime_monitor        { "session_id": "sb-validate-im-ii-1", "command": "m 0880 08ff" }
runtime_trace_finalize { "session_id": "sb-validate-im-ii-1" }                    // a capture in the project's trace root
runtime_sandbox_end    { "session_id": "sb-validate-im-ii-1", "outcome": "reached", "summary": "manifest matches 624/624" }
```

The shared session was never touched; another project's LLM can do the same in its own
sandbox, at the same time, in its own MCP process.

**Started for a purpose.** `purpose` (one sentence) and `budget_minutes` (above 0, at most
240) are required and a call without them is refused by name. The purpose is what
`runtime_sandbox_list` shows, what a refusal names when the limit is hit, and what the
project's step log records when the sandbox ends. `idle_minutes` (default 10) is the other
limit. At most **four** live sandbox sessions per MCP process; the fifth is refused,
naming the four and their purposes.

**What it stands at.** Switched on, warmed to the BASIC prompt, the medium in (`.crt`,
`.d64`, `.g64`, `.d81`, `.prg` or a `.c64re` snapshot, by content; `drive_type`, `model`
and `run` as for the one-call run), and **stopped** at the cycle the answer names: the boot
ends in a run with a stop. From then on it moves when a tool runs it (`runtime_session_run`,
`runtime_until`, `runtime_type` with `settle`) or starts it running (a program started, a
resume); a run you ask for stops on its exact cycle or at an armed breakpoint, which is what
makes the same calls replay to the same bytes. The daemon of a sandbox is started with
`--scratch`: every medium it is handed by a path, at the start or later
(`runtime_media_mount`, `runtime_media_swap`, `runtime_swap_disk_and_continue`, the monitor's
`mount` and `swapcrt`, an `insert` step of a run or a reel, a snapshot's embedded media), is
opened from a **copy** in the sandbox's scratch and only the copy is written — on eject, on
`runtime_media_persist`, and when the machine ends. The same file mounted again gets the
same copy, with what the program wrote to it. The copy goes with the sandbox; the project's
image is byte-identical after a run or a session, however it ends. A runtime that does not
report `noWriteback` after `--scratch` is refused at the start. There is no write-back option.

**A folder on the bus.** `runtime_folder_device` puts a host folder (or an SD2IEC card) on a
session's IEC bus as a device of its own, so `LOAD"*",8,1` reads the folder's files with no
disk image. In a sandbox the folder is copied into the scratch and only the copy is served; a
single `.d64`/`.d81` given to profile `sd2iec` is used read-only in place. A unit a powered
drive answers at is refused unless `power_off_drive` switches that drive off first;
`power_on_drive` on detach gives it back. `action: "list"` shows the devices and the events
they saw (`folderEvents`). Profile `sd2iec` needs a TRX64 runtime newer than the pinned one.

**Every runtime tool, the same.** The routing is by session id: `sb-…` goes to that
sandbox's daemon, anything else to the active backend as before. The verdict per tool lives
in code — `src/runtime/sandbox-parity.ts`:

| Verdict | Tools |
|---|---|
| works, on the session | everything that takes a `session_id` and reads or moves a machine: run control, monitor, breakpoints, trace start/mark/finalize, checkpoints and the recorder, rewind and overlay, the VIC inspection tools, media, `runtime_type` / `runtime_joystick` / `runtime_render_screen`, anchors, the scenario registry |
| works, from files | the tools that read or write files and the project and involve no machine: the trace readers (`trace_store_*`, `runtime_swimlane_slice`, `runtime_query_events`, …), snapshot diffs, the candidate store (`runtime_candidate_*`) |
| works, a machine per call | `runtime_sandbox_run`, `runtime_scene_reel`, `runtime_feature_run` |
| **refused by name** | what serves a human's UI: `runtime_session_start` and `runtime_session_close` (the shared session's lifecycle — a sandbox has its own doors), `runtime_keep_alive`, `runtime_backend`, `runtime_down`, `runtime_input_*` (the keymap of the workbench's keyboard) |

A refused tool answers with the reason and does nothing — also `runtime_down`, which would
otherwise end every sandbox of every project.

**Whose it is.** The MCP process that started it, and no other. Its record lives under the
state directory (`sandbox-sessions/<id>.json`, with the owner's pid) and the process
ledger carries the owner too. Another process calling the id gets *not yours*; the
workbench UI and `session/list` of the shared daemon never see it, because it is another
daemon; and it is always the emulator — also while a C64 Ultimate is the selected backend.

**How it ends.**

| Why | When | Recorded as |
|---|---|---|
| you say so | `runtime_sandbox_end { outcome: reached \| failed, summary }` | `reached` / `failed` |
| the budget | at `deadline`, whether or not anyone is listening | `budget` |
| idle | no call has reached it for the idle limit (a call in flight is activity) | `idle` |
| its owner died | the MCP process was killed or closed; the keeper notices within a second | `owner gone` |

Every end finishes a trace in progress (its `.c64retrace` is kept; the index is built on the
first read), shuts the daemon down, frees the port and removes the scratch. A later call
with the id answers `ended: <reason> at <time>`, never "no such session". Captures and
snapshots written to the project are kept and listed; the outcome — purpose, outcome,
summary, duration, artefacts — goes into the project's step log. When the owner could not
write that entry itself (it died), the next process that looks at the record writes it, once.

**Long runs and captures.** A single call that says nothing for about three minutes makes
the host drop the whole connection. `runtime_session_run`, `runtime_until` and
`runtime_trace_finalize` on a sandbox wait a grace window (100 s, `C64RE_JOB_GRACE_MS`) and
past it answer `job_id`; poll `analysis_job_status { job_id }` for the finished answer. The
machine is single, so another call on that session waits behind the job. The finalize call
sizes its own timeout to the capture, and if the index build still outlasts it the answer
names the intact `.c64retrace` and the lazy index — the capture is never the casualty.

**Reading a capture while a C64 Ultimate is selected.** The device has no trace store, so
it refuses `trace/*`. A store file a sandbox wrote is read by an emulator reader of C64RE's
own, so `trace_store_*` and the other readers work unchanged with the device selected; and
the device's refusal of a live trace names `runtime_sandbox_start` as the way to capture.

---

## From an anchor to the build — a feature file tries the fixes, the winner goes into the project

`runtime_sandbox_run` starts a whole medium on a machine of its own. The other job is
different: there is an interesting instant — just before a crash, a level change, a lift —
and you want to try several fixes from exactly there, none of them on the machine the human
is watching, and then take the one that works into the project's source and build.

The loop is split between you and a script. **You** find the instant (the graph, the listing,
a read-only scrub of the ring), set the anchor, write the fixes as source files, write one
scenario, read the verdicts and decide whether to choose a fix or write the next one. **The
script** — `c64re scenario run` on the command line or `runtime_feature_run` as a tool, the same
code — does everything that has no judgement in it: it starts every machine from the instant,
writes each fix in, plays the inputs, stops on a condition and checks.

```
1  runtime_anchor_set { name: "before_lift", why: "just before the lift at level 3" }
   // knowledge/anchors/before_lift.c64re is written; it outlives the ring and the daemon
2  write fixes/lift-fix1.tas, fixes/lift-fix2.tas … (each: `* = $0A20` and the code)
3  write scenarios/lift.feature:

     Feature: level 3 no longer crashes when the lift is used

     Scenario: the lift at level 3
       Given the mark "before_lift"
       And variant "fix1" assembles "fixes/lift-fix1.tas" at $0A20
       And variant "fix2" assembles "fixes/lift-fix2.tas" at $0A20
       And variant "fix2" assembles "fixes/lift-fix2-table.tas" at roml bank 3 $9100
       When I hold joystick 2 down for 10 frames
       And I wait until the CPU reaches $0B00 within 500 frames
       Then $0310 is $2A throughout the next 50 frames

4  runtime_feature_run { feature_path: "scenarios/lift.feature" }     // or: c64re scenario run scenarios/lift.feature
5  runtime_candidate_choose{ id: "cand-1", variant: "fix1" }
6  runtime_candidate_derive_delta{ id: "cand-1" }      // delta-cand-1/…  + the files registered as artifacts
   … wire the delta into the project's build …
7  runtime_candidate_verify_build{ id: "cand-1" }
```

Step 4 prints one line per machine and exits 0 when a variant passed:

```
FAIL  baseline  wait until the CPU reaches $0B00: not within 500 frames (PC now $0812)
PASS  fix1      1 checked  (also changed: $C000-$C0FF, 256 bytes)
FAIL  fix2      line 10: $0310 is $2A throughout the next 50 frames — got $00
→ candidate cand-7 (scenarios/lift.feature:3)
```

**The anchor.** A name on a checkpoint of the machine (32 at most) *and a file in the project*:
`runtime_anchor_set` captures a fresh checkpoint, names it, and dumps the machine as it stands to
`knowledge/anchors/<name>.c64re` (the media embedded, as in every `.c64re`). It does not move, pause
or change the machine, and neither do `runtime_anchor_list` and `runtime_anchor_drop` (which deletes the
file too). `runtime_anchor_goto` is the one that **moves the shared machine** — it jumps to the
anchor in the ring and pauses there, and the human at the UI sees it. The file is what a scenario
starts from, so the instant survives a daemon restart and the ring rolling past it. A name that
already has a file is refused by `runtime_anchor_set` (drop it first). While the machine stands in
replay (after a goto) an anchor is not set: the runtime would name the older checkpoint under the
transport cursor and replace its name; `runtime_monitor goto <last frame>` returns to the head.
`runtime_mark` writes a label into a trace and names no instant of the machine; it is not an
anchor. A scenario can make an anchor itself, with no session: boot a medium, wait for the instant,
then `And I set the anchor "before_lift"` — the same file, the same graph record. An anchor that
already exists is replaced only when the run says so (`--replace-anchors` / `replace_anchors`).

**The variant line.** `And variant "<name>" assembles "<path>" at [roml|romh bank <n> ]$<addr>`. The source is assembled
with the project's assembler (a `.tas` file with 64tass, a `.asm` with KickAssembler) and its own `* =`
must equal the address. Say the name again for a second place. The path resolves beside the
`.feature` file, then in the project. The bytes are written into the machine after the origin is loaded
and before the first step. A scenario with no variant line runs on one machine, as it always did.

**The run.** The baseline (no fix) and every variant each get a private machine from the same origin and
play the same steps, up to four at once (`--jobs`, default min(4, CPUs)). `I wait until … within N frames`
stops the run on the condition; one that does not happen makes that run FAIL, saying so. The `Then` lines
alone decide PASS, FAIL, ERROR or UNCHECKED per run. At the end of each run the script reads RAM, the I/O
area (colour RAM, the cartridge's I/O windows) and lists the ranges that differ from the baseline's as side
effects; the variant's own bytes and the registers that move by themselves (raster, timers) are left out. A
side effect decides nothing. The exit code is 0 when a variant passed (or, without variants, every scenario
passed), 1 when none did, 2 when a line does not parse or every run failed to run.

**The candidate.** Every run of a scenario with variants is kept in `knowledge/candidates/<id>.json`: the
feature file and scenario, the anchor, per variant its targets with the **assembled bytes**, the source they
came from, the verdict, the checks and the side effects, the history of every run of that scenario (the same
id, a new entry) and the choice. The graph links the candidate to its anchor and to the feature file. A record
written before feature files (an input list and a cycle budget instead) is still listed and can still be
chosen, derived and verified.

**Into the build.** `runtime_candidate_derive_delta` writes the chosen variant as one `.asm` per
target (each with its own org), `delta-manifest.json` and `DELTA.md` beside the project's source —
never into it — and registers the files as artifacts tagged `candidate:<id>`. Wiring them into the
build is the project's. `runtime_candidate_verify_build` then runs the project's own build command
(`profile.build`), reads the image it produced — a PRG with its load address, a cartridge image bank
by bank, or raw bytes from `raw_load_address` — and compares the bytes at every target: GREEN names
each target, RED names the first differing address (or says the target is not in the image).
`skip_build: true` checks an image that is already built.

Anchor names are accepted wherever a checkpoint id is: `runtime_checkpoint_pin`,
`runtime_checkpoint_restore`, `runtime_overlay_run`'s `anchor_id`. `runtime_checkpoint_unpin`
takes the id only — an anchor holds its own pin; `runtime_anchor_drop` releases it.

For a single quick try that you *want* on the shared machine (and the human knows), `runtime_overlay_run`
restores an anchor into it, patches, runs and leaves it stopped there.

## From an anchor to a map — every state of a game, found by one call

The other question asked of a game is not "does this fix work" but "what is in it": which rooms or
levels, how they connect, which moves crash it, the shortest way to the last one. Answering it with
one runtime call per move costs hundreds of calls; the tool that answers it is `runtime_state_map`
(`c64re state map <file.json>` on the command line, the same code).

```
1  read the code that picks the room: the bytes it indexes with are the key ("$02", "$0400:2", "$D020@io")
2  runtime_anchor_set { name: "maze_loop" }                 // at the loop where the game waits for input
3  runtime_state_map  { anchor: "maze_loop", key: ["$02","$03"], actions: ["L","R","U","D","F","N"], goal: "$03 == 1" }
```

It starts one machine of its own from the anchor's file (the shared machine is not touched, and the machine
is ended before the answer goes out), restores each state's checkpoint to try each move (hold `frames`,
release, run `release_frames`, read the key), and answers *complete*, *goal reached* or *stopped: <cap>* with
the states, the moves between them, the crashes (a JAM is a state, named by its PC) and the shortest path to
the goal. Checkpoints live in the machine's ring, pinned; a state that does not fit goes to a file. The map is
saved in the project graph (a `state_map` node, a `game_state` node per state, a `MOVES_TO` edge per move, a
`STARTS_FROM` edge to the anchor); the same call again answers from the graph and starts no machine. The goal
state is written as the anchor `<name>.goal` (`save_states`: every state, `<name>.s<N>`), so a feature file
(`Given the mark "<name>.goal"`) or the next map starts there.

---

## The raw recipe — a daemon you drive over the wire yourself

Only for a wire method no tool exposes, or a daemon you want to outlive a conversation.
An interactive private machine is `runtime_sandbox_start`; anything complete in one call
is `runtime_sandbox_run`.

### 1. Start a sandbox daemon on its own port

```bash
# the sibling TRX64 checkout — ../TRX64/target/release/trx64-daemon
/Users/alex/Development/C64/Tools/TRX64/target/release/trx64-daemon --port 4333 &
```

- **Never `--port 4312`** — that is the human's live session.
- There is one kind of daemon: it free-runs from startup, with or without a client, and
  streams frames + audio to whoever subscribes. For a deterministic clock take it with
  stops, not with a mode: power-cycle with a breakpoint on `$FCE2`
  (`debug/break_add`, `monitor/exec "reset cold"`) and it stops at cycle 0, then run
  with `debug/run {cycles, pace: "warp", wait: true}`, which stops on exactly that cycle.
- Add **`--scratch <dir>`** when the machine only exists to try something: every medium it
  is handed is opened from a copy in that directory and no file of yours is written.
- Add **`--model c64-ntsc`** (or `--video ntsc`) for an NTSC C64 — chosen before the
  machine is switched on, so a release that detects the standard at boot sees NTSC.
  `session/models` lists every model and what an unrunnable one lacks. A frame is then
  17095 cycles, not 19656: read `cyclesPerFrame` from `session/state`, never assume it.

### 2. Drive it over raw WebSocket

```js
// node --input-type=module -e '...'
const ws = new WebSocket("ws://127.0.0.1:4333");
let id = 0; const p = new Map();
ws.addEventListener("message", (e) => {
  if (typeof e.data !== "string") return;          // ← binary A/V frames: skip, don't parse
  let m; try { m = JSON.parse(e.data) } catch { return }
  if (m.id != null && p.has(m.id)) { p.get(m.id).resolve(m); p.delete(m.id); }
});
const call = (method, params = {}) => new Promise((r) => {
  const i = ++id; p.set(i, { resolve: r });
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }));
});
await new Promise((r) => ws.addEventListener("open", r));

await call("debug/break_add", { pc: 0xfce2 });                    // the reset routine
await call("media/mount", { path: "/abs/pfad/zum/spiel.crt" });   // cart → power-cycle; stops at $FCE2, cycle 0
const frame = (await call("session/state", {})).result.cyclesPerFrame;  // 19656 PAL, 17095 NTSC
await call("debug/break_del", {});
await call("session/joystick_set", { port: 2, left: true });
await call("debug/run", { cycles: frame * 60, pace: "warp", wait: true });  // 60 frames, stops on that cycle
await call("session/joystick_clear", { port: 2 });

const shot = (await call("session/screenshot", {})).result.dataUrl;   // base64 PNG data URL
const mem  = await call("monitor/exec", { command: "m 1000 1010" });  // VICE-superset monitor
ws.close();
```

Use a breakpoint (`monitor/exec "bk <addr>"`) to stop ON the instruction. Polling the
PC every N frames answers a different, worse question — where the PC happened to be
when you looked.

### 3. Clean up — always

End the machine you started: send `daemon/shutdown` on its own socket (it answers, closes
the connection and exits; a runtime from TRX64 0.12.10 on also writes back a mounted
cartridge or disk and finishes a recording trace), then wait for the process to go. Do not
look for it by command line and kill it: a sandbox started with `SandboxSession` is in the
process ledger, and `c64re status` lists it with its pid and port.

```js
await call("daemon/shutdown", {});   // → { ok: true, persisted: { cartridge, disks }, trace, exitCode: 0 }
```

`c64re down` (or `runtime_down`, which is the owner's to ask for) ends every sandbox in the
ledger together with the rest of C64RE. A sandbox is not blocked by the hold `down`
leaves — it has a budget and ends itself.

A forgotten sandbox daemon keeps running and pegs a core. That is the whole reason
`runtime_sandbox_run` and `runtime_sandbox_start` carry a budget: they end themselves, so
there is nothing to forget. The budget is held next to the daemon, not in the process that
asked for it: a keeper process between the two ends the daemon when the budget runs out or
when that process is gone — killed, crashed or closed — and removes its scratch directory.
The keeper passes the daemon's log lines on and keeps reading them after its parent is gone:
a daemon whose stderr pipe has lost its reader dies on its next write, with its trace
unflushed.

---

## Useful methods (raw WS)

| method | what |
|---|---|
| `session/create` | build/attach the machine in THIS process |
| `session/state` | `c64Cycles`, `runState`, `cpu.pc`, `controlOwner`, `noWriteback` / `scratchDir` |
| `media/mount` `{path}` | mount `.crt`/`.d64`/`.g64` (a cart power-cycles + boots) |
| `debug/run` `{cycles?, pace?, wait?}` | the one run: with `cycles` it stops on exactly that cycle, a breakpoint or watchpoint stops it earlier, `pace: "warp"` runs it as fast as possible for the run, `wait: true` holds the call until it has stopped and answers `{reason, pc, cycles}` |
| `session/run` `{cycles}` | the old name of `debug/run {cycles, wait: true}` (as fast as possible) |
| `debug/pause` | freeze |
| `session/joystick_set` `{port, up/down/left/right/fire, at_cycle?}` / `session/joystick_clear` `{at_cycle?}` | input; `at_cycle` (absolute `c64Cycles`, not in the past) takes effect at that cycle, also inside one `session/run` |
| `session/key_down` / `session/key_up` `{key, at_cycle?}` | the same for one key |
| `session/frame_probe` `{frames, line, cycle?, addresses:[{addr,len?,lens?}], mode, expect?}` | advances `frames` frames, samples once per frame at a raster line; `series` returns only the changing rows, `assert` stops at the first failing frame |
| `session/type` `{text}` | PETSCII keyboard |
| `session/screenshot` | one PNG (`dataUrl`) |
| `monitor/exec` `{command}` | monitor: `m`/`d`/`wr`/`bk`/`trace`/`undump`… |
| `trace/start_domains` `{output, domains}` | start a trace; `monitor/exec "trace off"` finalizes + reports `eventCount` |

Monitor gotchas: memory **write** is `wr <addr> <bytes>` (not `>`), and `m` output is
row-aligned — parse the `>C:ADDR` prefix rather than assuming your start address. Do
not regex the monitor's text dump back into bytes when all you wanted was memory:
`runtime_sandbox_run`'s `read_memory` hands you the bytes, with a lens.

---

## Gotchas that cost time

- **Binary frames.** The daemon pushes BIN_VIC (`0x01`) / BIN_AUDIO
  (`0x02`) as binary WS messages. A JSON parser without the `typeof e.data !== "string"`
  guard throws on them.
- **Joystick needs a stop first.** Stop the machine BEFORE `session/joystick_set` and give the
  press a run with a stop; on a running machine the input window races the advance and is lost.
- **A bare machine is already running.** Every daemon free-runs from startup: a test that
  counts cycles takes its clock with a stop (a breakpoint on `$FCE2` and a power cycle), then
  runs with `debug/run {cycles, wait: true}`.
- **Monitor writes bypass the cart mapper.** `wr` into `$8000-$9FFF` hits RAM, not the
  cart bank — do not use it to probe banking.
- **One machine per process.** Two sandboxes = two daemons on two ports.

---

## Alternatives

**One-shot, no daemon** — boot, render, dump, exit (no joystick):

```bash
trx64cli boot --disk spiel.crt --warmup 5000000 --cycles 2000000 \
  --render out.png --dump out.c64re
```

**Point the MCP tools at another daemon** — `C64RE_RUNTIME_ENDPOINT=ws://127.0.0.1:4333`.
Possible, but it is an MCP-**server** env: it redirects *all* `runtime_*` tools and needs
an `/mcp` reconnect, so you lose the live session for the rest of the session. Wrong while
co-driving, and unnecessary now that `runtime_sandbox_run` and `runtime_sandbox_start` bring
a machine of their own.

---

## When to use which

| situation | do this |
|---|---|
| Read the human's live machine (memory, registers, render, scrub) | MCP `runtime_*` on `:4312` — reads don't disturb it |
| Human invited you to drive their session | MCP `runtime_*` on `:4312` (doctrine §1.2) |
| Try a different CRT / cold-boot / risky poke / run to the end | **`runtime_sandbox_run`** — one call, its own machine, ends itself |
| Step / breakpoint / monitor / trace / rewind, interactively, NOT on the shared machine | **`runtime_sandbox_start`** — a sandbox session: purpose, budget, a `session_id` for every `runtime_*` tool, `runtime_sandbox_end` |
| Deterministic tool/logic test, no watching | **`runtime_sandbox_run`** with explicit `I wait N frames` steps |
| A written scenario that should come back as a reel | `runtime_scene_reel` (same private daemon, `.feature` in front) |
| Try several fixes from one instant at once, then put the winner into the build | **`runtime_anchor_set`** → a `.feature` file with variant lines → **`runtime_feature_run`** → `runtime_candidate_*` (this doc, "From an anchor to the build") |
| Find every room/level of a game, how they connect, what crashes, the shortest way to a goal | **`runtime_state_map`** from an anchor (this doc, "From an anchor to a map") |
| Run a 6502 routine with no VIC/CIA/drive around it | `sandbox_6502_run`, or `sandbox_depack` for a game's own depacker |
| A wire method no tool exposes | raw WS daemon on your own port (this doc) |
| Just boot something and look at one frame | `runtime_sandbox_run` with `frame_path`, or `trx64cli boot … --render` |

Never power-cycle the shared session to "make room" for a test — the human's state
(game progress, mounted media, checkpoint ring) is lost. Take a machine of your own.

Cross-links: CLAUDE.md "One Machine Per Process (Session Isolation)",
`docs/agent-doctrine.md` §1.2 (live-session control),
`docs/tools/sandbox.md` (the sandbox tools in full),
`docs/_archive/headless-runtime-singleton-audit.md` (why the core is single-machine — its
subject is deleted, its argument is not).
