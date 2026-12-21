# Installing C64RE

C64RE is an MCP server. Your harness — Claude Code, Codex, anything that speaks MCP —
starts it, and it gives that session the tools to take a C64 program apart.

**The install has three parts, and the third one is yours.**

1. **C64RE** — this package. One command.
2. **The runtime** — TRX64, a separate daemon process. One command, and C64RE can fetch it
   for you.
3. **ROMs** — the C64 and 1541 ROM images. They are Commodore's property. They are in no
   package, they never will be, and you supply your own.

Nothing here needs Emscripten, a Rust toolchain, or a C++ compiler. Those are for people
rebuilding the runtime from source, which is the last option on the list and not the
expected one.

---

## Quick start, step by step

The shortest path from nothing to a working project with Claude Code. Every step ends with
a check; do not go on until it passes. The sections after this one explain each part in
full.

**1. Node.js 22 LTS or newer.** Install it from <https://nodejs.org/en/download>. Check:

```
node -v
```

**2. Git.** Install it from <https://git-scm.com/downloads> (on Windows, Scoop or winget
work too). Check:

```
git --version
```

**3. C64RE.** Nothing to install; `npx` fetches it. Check:

```
npx -y @trex64/c64re --version
```

**4. The runtime (TRX64).** Fetch the daemon pinned to this C64RE:

```
npx -y @trex64/c64re runtime install
```

**5. ROMs.** Put your own ROM images in `~/.trx64/roms` (Windows:
`C:\Users\<you>\.trx64\roms`). That folder survives runtime upgrades. The names must be
exactly these:

| File | Needed for |
|---|---|
| `kernal-901227-03.bin` | the C64 (required) |
| `basic-901226-01.bin` | the C64 (required) |
| `chargen-901225-01.bin` | the C64 (required) |
| `dos1541-325302-01+901229-05.bin` (or `1541.bin`) | a working 1541 drive |
| `dos1581-318045-02.bin` (or `1581.bin` / `1581.rom`) | a 1581 drive (`.d81`), optional |
| `dos1571-310654-05.bin` | a 1571 drive (`.d71` / `.g71`), optional |
| `dos1570-315090-01.bin` | a 1570 drive (single-sided; refuses `.d71` / `.g71`), optional |

**6. A project folder, connected to Claude Code.** Make an empty folder (put your disk or
cartridge image in it if you have one) and write its `.mcp.json`:

```
npx -y @trex64/c64re mcp-config --project /path/to/your/re-project
```

**7. Initialise the project.** This step is easy to miss, and nothing else works without
it. Start Claude Code in the project folder:

```
cd /path/to/your/re-project
claude
```

Approve the `c64-re` server when Claude Code asks, check with `/mcp` that it shows as
connected, then ask:

```
Run project_init for this project, then project_status.
```

Check: `knowledge/project.json` now exists in the project folder. `project_init` also
creates the git repository; you do not need to run `git init` yourself.

**8. The workbench (optional).**

```
npx -y @trex64/c64re ui --project /path/to/your/re-project
```

Open <http://localhost:4310>. If it shows `Project metadata missing in
…knowledge/project.json. Run initProject() first.`, step 7 has not run for this folder.

---

## 1. C64RE

### Prerequisites

**Node 22 LTS or newer.** The hard requirement is not the version number — it is the
built-in `node:sqlite` module, which carries the knowledge graph and the platform
reference. C64RE checks for it at startup and says so plainly if your Node is too old,
rather than failing somewhere deep in a query.

**Git, always.** A project keeps hand-written state — the contract, findings,
annotations, steering — and one wrong write over it is only recoverable from history.
`project_init` and `agent_onboard` therefore refuse to run when `git` is not on `PATH`
(the answer starts with `PLEASE USE GIT TO AVOID LOSS OF DATA!` and says how to install
it). `project_init` also puts a new project under git itself — `git init`, a
`.gitignore` for regenerable output, a first commit — and leaves a project inside an
existing repository to that repository. If git has no identity on the machine the
repository is still created and the answer gives the two `git config` lines to run.
After a step that changed `knowledge/`, commit the project.

### From the registry

```bash
npx -y @trex64/c64re --help
```

It prints what it can do and exits. That is the whole install: `npx` fetches it on first use and your harness runs the same
command. Nothing is written outside npm's own cache.

### From a source checkout

For contributing, for working on the workbench UI, or for running an unreleased change:

```bash
git clone https://github.com/Jondalar/C64ReverseEngineeringMCP.git
cd C64ReverseEngineeringMCP
npm ci
npm run build
```

`npm ci`, not `npm install` — it installs exactly the lockfile. Use `npm install` only when
you mean to change a dependency.

The build writes `dist/`: the MCP server as ES modules, and the analysis pipeline as
CommonJS beside it in `dist/pipeline/`. To update a checkout later, `git pull && npm ci &&
npm run build`. Skip the build and the server runs the new code through an old
`dist/pipeline`: the build stamps that directory with the package version, and every answer
that runs the pipeline then opens with `WARNING: pipeline build is X, server is Y — run npm
run build` (a missing stamp is reported the same way). An npm install is built from its own
version and never warns. Your RE projects live in their own directories and are never touched
by this.

## 2. The runtime

C64RE analyses bytes on its own. To *run* them — to step code, watch a loader, read live
memory — it needs TRX64, which is a separate process.

```bash
npx @trex64/c64re runtime install
```

This downloads the TRX64 release C64RE is pinned to for your platform, verifies the
checksum published alongside it, and unpacks it into a per-version cache directory. It
installs nothing into your system and touches no daemon you already have. Inside a session
the `runtime_install` tool does the same thing.

The version is pinned rather than "latest" on purpose: client and daemon must agree on the
wire protocol exactly, and a newer daemon is a setup error rather than a lucky guess.

Already have one? Point C64RE at it instead and skip the download:

| | |
|---|---|
| `C64RE_TRX64_BIN` | absolute path to a `trx64-daemon` binary, which C64RE starts itself |
| `C64RE_RUNTIME_ENDPOINT` | `ws://host:4312` for a daemon that is already running |

Without either, C64RE looks in this order: those two variables, a sibling `../TRX64`
release build, its own cache, then `trx64-daemon` on your `PATH`. A `brew install trx64` is
therefore found without configuration.

A daemon C64RE starts by itself ends itself after 10 minutes with no request, nobody
watching its A/V stream and no trace recording; the next tool call starts a fresh one and
says so. `C64RE_RUNTIME_IDLE_EXIT` sets the seconds (`0` = never), and the
`runtime_keep_alive` tool holds one for longer. A daemon you start yourself, or one behind
`C64RE_RUNTIME_ENDPOINT` that C64RE did not start, is left alone.

**A C64 Ultimate instead of the emulator.** The emulator is always the default. To drive a
C64 Ultimate that runs the TRX64 core, choose it by its address: `runtime_backend`
(list, probe, select) with `host` (the token is optional: C64RE asks the device for it the
first time and keeps it per board in its state directory, readable only by you; pass `token`
only if the device already gave it out elsewhere — it is in `ui.token` in the core's folder on
the device), or `C64RE_RUNTIME_BACKEND=c64u:<host>` (`emulator` is the default and the other value). Nothing is
scanned for, nothing is chosen for you and nothing falls back to the emulator: a device that
stops answering is an error naming it. Machines of your own
(`runtime_sandbox_run`, `runtime_sandbox_start`, `runtime_scene_reel`, `c64re scenario run`) are always the emulator,
and media reach the device only if the exact same bytes passed a run there with at least one
`Then` check first. In the workbench the same choice is the runtime selector in the top bar
(host, port, token, optionally the stream host).

The process that selects a device **holds** it: the device serves one connection, which is
that process's, together with its picture and sound. Every other C64RE process on the machine
(another assistant session, the workbench) reads who holds it from `~/.c64re/`
(or `C64RE_STATE_DIR`) and answers "held by <client> since <time>" without connecting. Every
process shares one choice kept there: a switch made in the workbench is followed by the
assistant and the other way round. When the holder ends, or the device ends its connection,
the board reads "selected, not held" and only an explicit select holds it again. The
emulator-pass check runs in the holder, in the project it selected the board with.

The device sends its picture and sound over UDP to free ports of the holding machine
(`C64RE_C64U_VIDEO_PORT`, `C64RE_C64U_AUDIO_PORT`, and
`C64RE_C64U_STREAM_HOST` or `stream_host` for this machine's address when the automatic one
is wrong). The device's runtime port (4312) serves one connection; the holder has it.

Building it from source stays supported and needs the Rust toolchain and a C++ compiler:

```bash
cd ../TRX64 && cargo build --release -p trx64-daemon
```

**Platforms with a prebuilt runtime:** macOS (Apple Silicon and Intel), Linux (x86-64 and
arm64), Windows (x86-64 and arm64). Anything else builds from source.

## 3. ROMs

The daemon needs C64 and 1541 ROM images to boot a machine. They are not distributed here.
Dump them from your own machine or obtain them by whatever route is lawful where you are,
put them in a `resources/roms/` directory, and point C64RE at its parent:

```bash
export C64RE_ROOT=/path/to/that/parent
```

The daemon also looks beside its own executable, so a `roms/` directory next to
`trx64-daemon` works without any variable at all.

A 1581 (for `.d81` media) needs its DOS ROM in the same directory, as
`dos1581-318045-02.bin` (`1581.bin` and `1581.rom` are accepted too). Without it a drive
fitted as a 1581 runs no DOS.

A 1571 (for `.d71` / `.g71` media) needs `dos1571-310654-05.bin` and a 1570 needs
`dos1570-315090-01.bin`, both in the same directory (32 KiB each, as VICE ships them). The
1570 is single-sided and refuses a double-sided image. Without its ROM a drive fitted as
either board runs no DOS.

---

## Configuring your harness

`C64RE_PROJECT_DIR` is the only variable C64RE requires: the directory holding the program
you are reverse-engineering, together with everything C64RE learns about it. Create it,
point at it, and run `project_init` once in your first session. A tool call that names
a `project_dir` always works on that project, whatever `C64RE_PROJECT_DIR` says; the
variable is only the default for calls that name none. A named directory that is not a
project is refused rather than replaced by the default.

### Claude Code

Let C64RE write the `.mcp.json` — do not hand-edit paths. `project_init` writes it into a new
project, and for one that already exists:

```
npx -y @trex64/c64re mcp-config --project /path/to/your/re-project
```

(from a checkout: `node dist/cli.js mcp-config --project …`). It describes how that command
was started, replaces only the `c64-re` entry and keeps every other server in the file; a file
that is not valid JSON is refused and left untouched, with the line and column. `--print`
shows the result and writes nothing. The file holds paths of this machine, so `project_init`
adds it to the project's `.gitignore`.

A single `\` in a JSON string makes Claude Code drop the server silently, with no error. If
you must write a path yourself, use `/` or `\\`.

The file looks like this, at your RE-project root:

```json
{
  "mcpServers": {
    "c64-re": {
      "command": "npx",
      "args": ["-y", "@trex64/c64re"],
      "env": { "C64RE_PROJECT_DIR": "/path/to/your/re-project" }
    }
  }
}
```

From a checkout, replace the command with `node` and the args with the absolute path to
`dist/cli.js`. Running the built server is the supported shape; the TypeScript dev loader
is for working on C64RE itself.

### Codex

```toml
[mcp_servers.c64re]
command = "npx"
args = ["-y", "@trex64/c64re"]
env = { C64RE_PROJECT_DIR = "/path/to/your/re-project" }
```

### Windows, PowerShell

Paths are the only real difference. Quote anything containing a space, and give the
absolute path with its drive letter:

```json
{
  "mcpServers": {
    "c64-re": {
      "command": "npx",
      "args": ["-y", "@trex64/c64re"],
      "env": { "C64RE_PROJECT_DIR": "C:\\Users\\you\\re-projects\\thegame" }
    }
  }
}
```

In `.json` a backslash is an escape character, so Windows paths are written `\\`. Setting a
variable for one shell session is `$env:C64RE_PROJECT_DIR = "C:\Users\you\..."` — the
`export` form in the examples above is for POSIX shells.

### Windows with WSL2

Install Node **inside** the WSL distribution, and prefer keeping the repository and your RE
projects on the Linux filesystem (`/home/you/...`) rather than under `/mnt/c`. Both work —
CI runs the full package check in both places on every change — but the Windows filesystem
is slower across the boundary: the check itself takes about 23 s on the distribution's own
disk against 31 s under `/mnt`, and that check is not a file-heavy workload. A disassembly
listing is, so the gap widens with the work rather than staying at a third.

Otherwise every command and path in this document is the Linux one, and the harness must be
running inside WSL too — a Windows-side harness cannot start a Linux-side process.

### Container

The MCP server speaks over stdin and stdout, so a container must keep them attached:

```bash
docker run --rm -i \
  -v /path/to/your/re-project:/project \
  -e C64RE_PROJECT_DIR=/project \
  <image> npx -y @trex64/c64re
```

`-i` is not optional — without it the protocol has no channel. Mount the project; never
bake it into an image. For the runtime, the TRX64 repository carries its own container
recipe under `docker/`, which mounts ROMs as a volume for the same reason they are not in
any package.

## The workbench UI

The workbench ships with the package — it is part of the product, not a checkout-only
extra. It shows the project the MCP server is working in: the artifacts, the graph, the
live machine.

Inside a session, ask for the UI starters (the `project_launchers` tool) and the project
directory gets the double-click files for your system (`.desktop` on Linux, `.command` on
macOS, `.cmd` on Windows) plus `ui.sh` / `ui.ps1`; start one and the UI opens on
`http://localhost:4310`. `project_init` itself writes none. From
an installed package they invoke `c64re ui`, which needs no build — the bundle ships. You
can also run it directly:

```bash
npx -y @trex64/c64re ui --project /path/to/your/re-project
```

From a source checkout it is `npm run ui:build` once, then `npm run workspace -- --project <dir>`.

It is not required for any RE work — every tool works without it — but you do not have to
build anything to get it.

## Versions

C64RE is pre-1.0 and versioned accordingly:

- **Minor** versions break something that worked: a tool or a parameter removed or
  renamed, an answer a caller reads changed in shape or meaning, a project written by an
  older version needing a migration, `.c64re` snapshot compatibility, how the server is
  invoked, or a pinned runtime that speaks a new wire protocol.
- **Patch** versions add and fix: new tools, new optional parameters, new fields in an
  answer, a newer pinned runtime on the same wire protocol, and every fix. Nothing that
  worked stops working.

`package.json` carries the one authoritative version, and a release is tagged `v<version>`.
The TRX64 release C64RE is pinned to moves with it: client and daemon must agree on the
wire protocol exactly, so upgrading C64RE may mean `runtime install` fetches a newer daemon.

## When it does not work

**"needs a Node with the built-in SQLite module"** — your Node is older than the 22 LTS
line. Install a newer one and make sure your harness starts C64RE with *that* Node; a
harness launched from a desktop icon often has a different `PATH` than your shell.

**The harness cannot find `npx` or `node`** — same cause. Give the absolute path to the
executable in the MCP configuration rather than relying on the harness inheriting your
shell's environment.

**"c64re requires a valid project directory"** — `C64RE_PROJECT_DIR` is unset, points
somewhere that does not exist, or points at a directory where `project_init` has never run.
Run `project_init` once; it creates the scaffold and takes in whatever is already lying
there.

**"PLEASE USE GIT TO AVOID LOSS OF DATA!"** — `git` is not on `PATH` (the tool refused and
wrote nothing), or, from `agent_onboard`, the project is not in a git repository. Install
git, or run the command the answer prints in the project folder.

**A runtime tool says there is no daemon** — run `npx @trex64/c64re runtime install`, or set
`C64RE_TRX64_BIN` / `C64RE_RUNTIME_ENDPOINT`. There is no in-process fallback and there
never will be: the runtime is always a separate process, so this is a setup step rather
than an edge case.

**The daemon starts but nothing boots** — ROMs. See part 3.

**`runtime install` says there is no build for your platform** — you are on something
outside the six prebuilt targets. Build the daemon from source and point `C64RE_TRX64_BIN`
at it.

**Nothing at all happens, and the harness reports a disconnect** — something wrote to
stdout. That channel belongs to the MCP protocol alone. If you are working on C64RE, use
`console.error`; the server reroutes stray `console.log` for exactly this reason, but a
child process writing directly to stdout can still break the frame.
