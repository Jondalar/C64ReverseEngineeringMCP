# Spec 923 — C64RE drives trx64u natively: one connection, held by the process that selects it

**Status:** BUILT on branch `spec/923-c64u-native-rpc` (2026-12-20): P1 link, P2 holding, P3 routing, P4 media, P5 streams, P6 workbench, P7 `runtime_backend`, P8 removal. S8 on the real firmware under ue2emu (trx64u 0.4.3-dev+118e3958, U46 P1-P7): 28/0 — token codes, held-by, typing (`PRINT 6*7` → 42), joystick port 2 fire ($DC00 bit 4), key down/up, upload + mount D64, upload + run PRG ($D020 written), load_prg `reset: true`, stream frame 384×272, release/re-select, and since the token is kept per board: release → re-select with no token 18 ms. S9 on the board (2026-12-20, trx64u 118e3958 at 192.168.242.189, held by the workbench): steps 1–7 green. Open: release → re-select at once on the board (it needs the token kept, built after the board run).
**Repo:** C64RE. The device half is TRX64-Ultimate **U46** (`../../TRX64-Ultimate-u46/docs/specs/U46-c64re-native-rpc.md`,
branch `u46-c64re-rpc`), agreed with the firmware session on 2026-12-20; its contract (§3 there) is what this spec drives.
**Number:** 923 (registry: `specs/README.md`). Replaces **922** (the device token over REST, branch `spec/922-c64u-token`,
never merged): dropped.
**Supersedes:** Spec 889's bridge (§11/§12), its REST mapping (§5) and its discovery (§3) for a C64 Ultimate. 889's routing
idea, refusals by name, the emulator-pass gate (§4b) and the stream receiver (§4c) stay and move.
**Origin:** the owner, 2026-12-20 (relayed by the firmware session, then asked here): no Gideon REST, no bridge daemon,
"C64RE RPC nativ … mit Handshake / Token"; one client — *"Wenn eine C64RE session connected ist, ist das Board ja belegt ..
ist ja nur 1 runtime."* Asked here: **the process that selects the board holds it** ("Wer wählt, hält"), and the selection
stays **machine-wide**.

---

## §1 The problem

C64RE's `c64u` backend reaches a C64 Ultimate through three doors: the device's REST on port 80 (input, media, drives,
machine, streams, the ident), the UDP ident on port 64, and one WebSocket to trxmon on 4312. A bridge daemon
(`src/runtime/c64u-bridge/`) holds that one WebSocket and fans it out to the MCP servers and the workbench.

Against trx64u (measured by the firmware session, 2026-12-20): `/v1/info` answers 401, UDP 64 answers nothing, so
`runtime_backend list` finds nothing; trx64u has no `/Temp`, so REST uploads cannot work there; trxmon refuses input,
media and machine methods as "the Ultimate's REST API". U46 moves all of it onto the 4312 socket with the emulator
daemon's method names and shapes. C64RE has to speak that, and nothing else.

Parts:
- **P1 Link.** The URL carries the token and a client name; every refusal code of U46 §3.8 is told apart.
- **P2 Holding.** One connection, held by the C64RE process that selected the board; every other C64RE process on the
  machine sees who holds it.
- **P3 Routing.** By the device's `ping` capabilities; the REST mapping goes.
- **P4 Media.** Upload in chunks, then mount / run / load by the device path; the emulator-pass gate in-process.
- **P5 Picture and sound.** The holder starts the device's UDP streams over RPC to itself and receives them in-process.
- **P6 Workbench.** Select, token, "held by", and the board's picture when the workbench is the holder.
- **P7 `runtime_backend`.** Named hosts only; select with a token; release.
- **P8 Removal.** REST, ident, trxmon start, the bridge, spec 922; their smokes and docs.

## §2 Scenarios

```gherkin
Scenario: an MCP session selects the board and holds it
  Given trx64u at 192.168.1.64 with its token
  When  runtime_backend select backend=c64u host=192.168.1.64 token=<token>
  Then  the device is reached on 4312 with t=<token>&client=c64re-mcp-<pid>@<host>
  And   ping says trx64-runtime/2, backend c64u, and its device identity
  And   runtime-selection.json names the board and c64u-holder.json names this process
  And   the video and audio streams run to this process

Scenario: everyone else on the machine sees who holds it
  Given an MCP session holds the board
  When  the workbench opens, or another session calls runtime_render_screen
  Then  both answer "C64 Ultimate 192.168.1.64 is held by c64re-mcp-<pid>@<host> since <time>"
  And   neither opens a connection to the board

Scenario: the holder ends
  Given the holding process exits
  Then  the board is "selected, not held"; a runtime_* call names the ended holder and the select that takes it
  And   nothing takes the board by itself

Scenario: a PRG reaches the board through an upload
  Given a PRG whose bytes passed in the emulator
  When  runtime_run_prg path=game.prg on the shared session
  Then  upload/begin, upload/chunk …, upload/end send it in max_chunk pieces with its sha256
  And   runtime/run_prg runs the device path upload/end returned
```

| # | Solves | Scenario | Test | Where |
|---|---|---|---|---|
| S1 | P1 | token and client in the URL; -32001 / -32010 / -32011 / -32012 / -32013 / -32014 / -32015 each reported by name | `scripts/smoke-923-native.mjs` against a fake trx64u | by hand / `npm run smoke:923` |
| S2 | P2 | select writes selection + holder; a second process reads "held by"; holder gone → "selected, not held"; no implicit take | same | same |
| S3 | P3 | a method the device lists goes to it; one it does not list is refused by name; host-side methods answered here | same | same |
| S4 | P4 | upload in order, max_chunk from the device, sha256; ingress/open/mount/run/load map to it; a gate refusal sends nothing | same | same |
| S5 | P5 | stream/start to this host's address on the connection, frames re-packed as 0x01/0x02, screenshot from the last frame, stream/stop on release | same (fake UDP sender) | same |
| S6 | P6 | workbench: held-by banner; as holder, its browser gets the board's frames on its runtime WS URL | `scripts/smoke-923-ui.mjs` | by hand |
| S7 | P7, P8 | `runtime_backend` without scan/REST params; no file under `c64u-bridge/`, no REST client; smokes and docs follow | `check:surface`, probe scripts | by hand |
| S8 | P1–P5 | trx64u under ue2emu (the firmware session's CI build, `emu_ops.py` recipe): select with the token, ping, monitor, upload + run a PRG, mount a D64 + `LOAD"$"`, frames | `scripts/e2e-923-ue2emu.mjs` (skips loudly without the emulator) | by hand |
| S9 | all | the board: U46 §5 "Board" list, with C64RE | owner | board |

## §3 Decisions

**D1 — The URL and the handshake.** `ws://<host>:<rpcPort>/?av=0&t=<token>&client=<name>`, `rpcPort` default 4312. `name` is
`c64re-mcp-<pid>@<hostname>` or `c64re-ui-<pid>@<hostname>`, cut to the device's 31 characters. Then `ping`: it must say
`runtime_version` 2 and `backend` "c64u"; its `device` is the identity C64RE shows (product, core, core version, firmware,
video), its `capabilities.methods` the routing table (D3), its `limits` the upload sizes (D4). No token configured → no `t=`.

**D2 — Codes.** -32001 board held (with the holder's name, verbatim); -32010 token missing and -32011 token refused (both at
the handshake; the message says where the token comes from: `ui.token` in the core's folder on the device); -32012 the method needs the token;
-32013 refused on the device (its reason); -32014 no memory on the device; -32015 not now. Each becomes its own sentence,
never "error -320xx". -32601 stays "this build does not serve it".

**D3 — Holding.** The selection stays machine-wide in `runtime-selection.json` (`{backend: "c64u", host, rpcPort}`, no
endpoint). The holder is the process that ran the select: it opens the one connection, keeps it, and writes
`c64u-holder.json` (`{host, rpcPort, pid, client, since}`) in the same state directory; no secret in either file. The token is kept per board
in `c64u-tokens.json` (owner decision 2026-12-20, "Koppeln und merken": the device hands its token out only once, so
memory-only meant FTP after every restart): mode 0600, `{host: {token, at}}`, never in a project, the holder or selection
file, a message or a log. Flow: token to try = given, else stored, else none; a given token the device accepts is stored,
one it refuses throws and touches nothing stored; a stored one it refuses is deleted and the flow goes on as "none"; with
none and the device answering -32010, C64RE does `POST /v1/ui/grant` on the device's UI port itself and stores the answer
(refused → -32010 naming `ui.token` in the core's folder, FTP). Any other C64RE process that is asked to reach the board reads the holder file and
answers "held by …" without connecting. The holder's end (exit, `runtime_backend select backend=emulator`, `c64re down`)
closes the connection — the device lets go of keys and streams (U46 D9) — and removes the holder file. A holder file
whose pid is gone means "selected, not held": a runtime_* call says so, names the select that takes it, and takes nothing
itself. Lost: co-driving the board from the workbench while an MCP session holds it — the human has the board's own
screen, keyboard and joysticks (owner: "ist ja nur 1 runtime").

**D4 — Routing.** One rule: a method in the device's `capabilities.methods` goes over the connection; a host-side method is
answered here (`media/list_paths`, `media/browse`, `media/recent`, `session/screenshot` and `session/frame_indices` from
the stream, `audio/start`/`audio/stop` as acks of the running stream); `media/ingress`, `media/open`, `media/mount`,
`runtime/run_prg`, `session/load_prg` carrying a host path or `bytes_b64` are mapped by D5; everything else is refused by
name with its way out (the emulator-only list of 889 stays). `REST_METHODS`, `API_CALL_VERBS`' REST half and the
`afterRest` re-read go (U46 results carry `paused` and `pc`). Input methods route the same way: until the device lists
them (U46 P7 waits for MultiCore's B1) they are refused by name as "this build does not serve input yet".

**D5 — Media.** A host file or `bytes_b64` reaches the device as `upload/begin {name, size, sha256}` → `upload/chunk {id,
offset, data_b64}` in `max_chunk` pieces, in order → `upload/end` → the device path; then `media/mount {path, unit,
write_protected}`, `runtime/run_prg {prg_path, run}` or `session/load_prg {prg_path}`. A `load_address` other than the
file's is written into the header before the upload (the device refuses it). Over `limits.max_upload` is refused before
any byte is sent. The emulator-pass gate (889 §4b: the sha256 must have a recorded green emulator run in the project)
runs in the holder before `upload/begin` — moved, not changed. `media/swap` and `media/persist` stay refused (no
`download/*` yet; a written disk is lost at the next upload after its unmount, U46 §3.10). `load_prg` resets the machine
on the device; its answer says so (`reset: true`).

**D6 — Picture and sound.** At connect the holder starts both streams to itself: `stream/start {kind, ip, port}` with `ip`
= the local address of its connection to the board (what the board can reach) and two free UDP ports; the existing
receiver, video/audio decoders and relay (`src/runtime/c64u-streams/`) run in-process. `session/screenshot` and
`session/frame_indices` answer from the last complete frame (the device has no frame method; owner, 2026-12-20). No UDP
reaching the host → no picture, said by name with the ports. `stream/stop` on release.

**D7 — Workbench.** The backend selector takes host, port and token; it shows the holder ("held by …, since …") from the
holder file and offers "take" only when the holder is gone. When the workbench selects, the workbench server is the
holder: it serves its browser the board on its runtime WS URL — the TRX64 wire with the 0x01/0x02 frames — in-process,
from the code the bridge server has today (`c64u-bridge/server.ts` minus REST, lifecycle, multi-process and idle).

**D8 — `runtime_backend`.** Actions `list` (the selection, the holder, and a `ping` of each named host — a host held by this
machine's holder is read from the holder file, never connected to twice), `probe` (one host: connect, `ping`, close; a
-32001 names who holds it), `select` (`backend`, `host`, `rpc_port`, `token`), and `select backend=emulator` as the
release. Gone: `scan`, `broadcast`, `ident_port`, `rest_port`, `password`, `start_monitor`, `trxmon_path`, `via` (trx64u's
monitor runs with the core; there is nothing to start).

**D9 — Removal.** `src/runtime/c64u/rest.ts`, `rest-map.ts` (the device takes the daemon's key ids), `discovery.ts`,
`start-monitor.ts`, `c64u-streams/control.ts`'s REST start, `src/runtime/c64u-bridge/` (its server code moves per D7),
the `c64re c64u-bridge` CLI, the bridge parts of `down.ts`, `smoke:889-bridge`, the REST cases of `smoke:889` and
`e2e:889-ue2emu` (replaced by S8). Spec 922's branch is deleted with the owner's OK; its board row says dropped. Docs that
name REST, the ident, trxmon start or the bridge follow in the same commits.

## §4 Not in scope

- `download/*` (a written disk handed back), mDNS, more than one connection to the board.
- A stock Ultimate or Gideon's firmware (trx64g): refused at select, as today.
- The device side: U46.

## §5 As built

**Phase 1 — P1 link, P2 holding, P3 routing (2026-12-20, branch `spec/923-c64u-native-rpc`).**

- **Link** (`src/runtime/c64u/rpc-link.ts`): `rpcUrl` = `ws://<host>:<port>/?av=0[&t=<token>]&client=<name>`; `clientName("mcp"|"ui")` = `c64re-<role>-<pid>@<hostname>` cut to 31. `describeRpcFailure` gives -32001, -32010..-32015 each its own sentence (the device's text kept verbatim inside it; -32010/-32011 say the token is in `ui.token` in the core's folder on the device); a handshake refusal (id-null error + close 1008/1013) becomes the `RpcLinkError` the pending `ping` rejects with. `C64UBackend.connect` checks `runtime_version` 2 and `backend` "c64u", requires `capabilities.methods`, keeps `ping.device` and `ping.limits` (`describe()`), and closes the connection when a select fails.
- **Holding** (`backend.ts`, `state-dir.ts`): `selectBackend` connects from the selecting process (the `C64UBackend` runs in it, no bridge), then writes `c64u-holder.json` `{host, rpcPort, pid, client, since}` and `runtime-selection.json` `{backend:"c64u", host, rpcPort}`; the token is not in either file (`c64u-tokens.json`, below). Any other process answers "C64 Ultimate <host> is held by <client> since <time>" from the holder file without connecting (`UnheldBackend`, `probeHost`, `runtimeHealth`); a record whose pid is gone, or none, answers "selected, not held — runtime_backend select backend=c64u host=… takes it" and nothing takes the board. The holder lets go on exit (`process.on("exit")`, plus the signal when the host handles none), on `select backend=emulator` (here, or by another process: the holder polls the selection each second), and when the selection or holder file is removed (`c64re down` removes both). `runtime_backend` takes `token`, names hosts (`list` probes `hosts`, no scan), and no longer has `start_monitor`, `scan`, `broadcast`, `ident_port`, `rest_port`, `password`, `trxmon_path`, `via`.
- **Token kept per board** (`backend.ts` `withBoardToken`, `state-dir.ts` `c64u-tokens.json`, `rpc-link.ts` sentences): select and probe (MCP and workbench) share one flow — given → stored → none; accepted given token stored, refused given token throws (stored one untouched), refused stored one deleted; with none and -32010, `grantToken` POSTs `http://<host>:<uiPort>/v1/ui/grant` (uiPort = `uiPort` option, else `C64RE_C64U_UI_PORT`, else 80; no proxy, 5 s timeout, 503 retried ≤5 s), stores the 200 answer and connects again; a refused grant throws -32010 with the device's reason and the way out (`ui.token` in the core's folder by FTP; pass it as token=, or delete it and select again). The "UI service's settings page" wording was wrong (trx64u has none) and is gone. `writeJsonAtomic` takes an optional mode (0600 for the tokens file, chmod again after the rename). Proof: `smoke:923-token`; the ue2emu e2e selects with no token after a release (stored token, immediate re-select).
- **Routing** (`routing.ts`): `routeOf(method, served)` — host-side (`HOST_METHODS`: `media/list_paths|browse|recent`, `session/screenshot|frame_indices`, `audio/start|stop`) → answered here; listed in `ping` → over the connection; otherwise the 889 emulator-only refusals, then "this build does not serve input / media and programs / drives and machine yet", else refused by name with the way out. `REST_METHODS`, the REST mapping and `afterRest` are gone from the backend; nothing on the selected-board path calls REST.
- **Stream start** was still the old controller on a new transport in phase 1; phase 2 replaced it (below).
- **Not done in phase 1 (by design, built in phase 2 below):** the media doors and the emulator-pass gate. **Still open:** workbench holder/“held by” banner and the board's picture in the workbench (P6: `runtimeUrlFor` answers the reason instead of an endpoint); `rest.ts`, `rest-map.ts`, `discovery.ts`, `start-monitor.ts`, `c64u-bridge/` (P8: still compiled, unreachable from the tools; the bridge's backend no longer speaks REST).
- **Tests:** `scripts/lib/fake-trx64u.mjs` (U46 §3.1 handshake and one connection, §3.8 codes, §3.9 ping, table-driven §3.2-§3.7, uploads) and `scripts/smoke-923-native.mjs` (`npm run smoke:923`; S1-S3). `e2e-906-sandbox-session` S7 runs against the new fake. The 889 smokes that asserted REST/bridge behaviour are replaced in P8.

**Phase 2 — P4 media, P5 streams (2026-12-20).**

- **Upload** (`src/runtime/c64u/upload.ts`): `uploadBytes` = `upload/begin {name,size,sha256}` → `upload/chunk {id,offset,data_b64}` in `max_chunk` (the begin answer's, else `ping.limits`), strictly in order → `upload/end` → the device path; any failure after begin sends `upload/abort {id}` (its own failure never hides the first). Over `limits.max_upload` is refused before `upload/begin`. `mediumType` = the device's by-content rules (crt / g64 / g71 / d64 / d71 / d81, else PRG); `withLoadAddress` rewrites the 2-byte header on a copy.
- **Doors** (`C64UBackend.mediaDoor`): `media/ingress`, `media/open`, `media/mount`, `runtime/run_prg`, `session/load_prg` with a host path or `bytes_b64` → the §4b gate on the file's own bytes (in-process, before any byte leaves) → `load_address` ≠ header → header rewritten → upload (one at a time: a chain; the device holds one open upload) → `media/mount {path, unit[, write_protected]}` (no `unit` for a cartridge) / `runtime/run_prg {prg_path[, run]}` / `session/load_prg {prg_path}`. A path on the device's own volume (`/SD/…`, `/USB…`, `/Flash/…`, `/Temp/…` that does not exist here) goes to the device method as given, nothing uploaded. `media/ingress`: kind disk|crt → mount, prg mode `inject-run` → run_prg (`entry` → `run`), prg otherwise → load_prg, `eject` → `media/unmount` (`unit` 8 for drive8, `role` for cartridge/auto; nothing uploaded). `media/open`: by content, disk/crt → mount, PRG → run_prg. A PRG handed to a mount or an image to a program method is refused before a byte is sent. Mapped only when the device lists `upload/begin` and the target method; else refused by name ("this build does not serve uploads yet (… do not list …)" / the target's own refusal). The device's answer is returned with an added `upload {path,size,sha256,chunks,chunkBytes}`; `session/load_prg`'s `reset: true` passes through and `runtime_load_prg` says the machine was reset. `media/swap`, `media/persist` stay refused by name.
- **Streams** (`c64u-streams/control.ts` rewritten, no REST remnant: `RestCaller`, `httpRestCaller`, paths, password gone): `StreamController` takes a `StreamCaller` (`stream/start {kind,ip,port}` / `stream/stop {kind}` over the held connection); a device refusal keeps its code in the failure text. At connect the holder starts both streams when the device lists `stream/start` (else a note: no picture). `ip` = `RpcLink.localAddress` (the WebSocket's local address to the board), or `stream_host` (`runtime_backend select`, `SelectOptions.streamHost`), or `C64RE_C64U_STREAM_HOST` (replaces `C64RE_C64U_RECEIVER_HOST`); the UDP ports are free ones (`C64RE_C64U_VIDEO_PORT` / `_AUDIO_PORT` pin them). No frame: "no UDP from the board reached this host", with both ports. `stream/stop` for both on release (kept from phase 1).
- **Tests:** `scripts/lib/fake-trx64u.mjs` gained §3.10 checks (name, sha256 form, max_upload, past-size, in-order), §3.3 answers by the uploaded file's content (`reset: true` on load), and `stream/start` that sends real UDP datagrams (780-byte video, 770-byte audio) to the told ip:port or `deliverTo`; `scripts/smoke-923-media.mjs` (`npm run smoke:923-media`; S4, S5); `smoke:923` removes its temp directories explicitly and checks it; `smoke:889-streams` section 6 runs on the new controller. `scripts/e2e-923-ue2emu.mjs` (`npm run e2e:923-ue2emu`; S8, first half) starts the firmware's CI build (`trx64u.cor` + `.elf`) under ue2emu through `scripts/lib/ue2emu-trx64u-launch.py` (imports the firmware repo's `emu_ops.py` for the start recipe; temp dir, forwarded free ports, ended with the script) and drives it with C64RE's client: (a) no token -32010 / wrong token -32011, nothing held; (b) select, ping `trx64-runtime/2`, `device`, `limits`; (c) a second C64RE process reads "held by" without connecting, a raw second WebSocket gets -32001 naming `c64re-mcp-…`; (d) `session/state`, `monitor/exec`, `session/read_memory` work, `session/type` (not listed by this build) is refused by name; release and re-select. The media and stream sections run when the device lists `upload/begin`… / `stream/start` and print `SKIPPED (device does not list … yet)` otherwise — the P1+P2 build lists neither, so they are not yet proven against the real firmware. Inputs missing → `SKIPPED` loudly, exit 0.

**Phase 3 — P6 workbench, P7 tool, P8 removal, device-side drops (2026-12-20).**

- **Release / re-select race** (`RpcLink.closeAndWait`, `selectBackend`): a release awaits the device's answer to the close (its close frame or the socket ending, bounded 2 s) before the holder file is removed; `select` retries up to 3 s ONLY while its -32001 names a client of this very process (`c64re-<role>-<pid>`, the device may rewrite the `@`); any other holder is refused at once. A probe also gives its slot back before it returns. Tested against the fake with `slotFreeDelayMs` (the slot frees after the close) and a foreign holder (no retry).
- **A connection the device ends** (`RpcLink.onDropped`, `C64UBackend.onLost`, `backend.ts`): a close this side did not start (unsolicited -32012 + 1008 when the gate comes on, keep-alive timeout, power off) is noticed; the reason is said in words (-32012 → "the board now wants its token — select again", else the device's close reason); the holder file is removed, so the board reads "selected, not held (the device ended this process's connection at …: …)"; nothing reconnects (`ensureLink` no longer reopens). Fake: `gateDropHolder()`; `smoke:923`.
- **Workbench** (`src/runtime/c64u/holder-server.ts`, `workspace-ui/runtime-backend-routes.ts`, `ui/src/workbench/components/BackendSelector.tsx`): the selector takes host, port, token (password field, state only, cleared after select, never stored or logged), optional stream host; "Check" probes the named host on the human's click only; `/api/runtime/backend` carries `holder` (`this` / `other` with `heldBy` and `since` / `none` with `canTake`) from the holder file, "Take" is offered only for `none`. When the workbench ran the select it is the holder and `/api/config` names `ws://127.0.0.1:<port>` of a `HolderServer`: the daemon wire (JSON-RPC, notifications, 0x01/0x02 frames, `?av=0`, loopback origins only) answered from the held `C64UBackend` — the reused part of the old bridge server, without REST, process lifecycle, registry, idle clock, `project/set` or multi-process handling; it stops when the backend lets go. Another process holding → no URL, only the reason, no connection. Test: `scripts/smoke-923-ui.mjs` (`npm run smoke:923-ui`).
- **`runtime_backend`**: `list` (selection with holder, named hosts probed — a host held by this process is pinged on its held connection, one held by another process read from the holder file), `probe`, `select` (`backend`, `host`, `rpc_port`, `token`, `stream_host`, `paused`), `select backend=emulator` = release. Test: `scripts/smoke-923-tools.mjs` (`npm run smoke:923-tools`: fallback rules, sandbox graph, the tool over stdio).
- **Removed**: `src/runtime/c64u/rest.ts`, `rest-map.ts` (`DISK_KINDS` stays in the backend), `discovery.ts`, `start-monitor.ts`; all of `src/runtime/c64u-bridge/` (the selection record moved to `src/runtime/selection.ts`, the server logic to `holder-server.ts`); `c64re c64u-bridge`; the bridge group of `c64re down` / `--keep bridge`, the registry, the `bridge` process kind (a record of that kind from an older version is dropped, never signalled); the workbench `start-monitor` route; `scripts/smoke-889-bridge.mjs`, `smoke-889-ui.mjs`, `smoke-889-backend.mjs`, `e2e-889-ue2emu.mjs`, `scripts/lib/bridge-harness.mjs`, `fake-ultimate.mjs`. Spec 922's branch is NOT deleted (owner's OK needed).
- **Ported**: `smoke-889-backend` groups A–D, F–I (routing, discovery, probe, select, capabilities, gone, one connection, gate) are covered by `smoke:923` / `smoke:923-media` on the fake; J (no fallback), K (sandbox graph) and L (the tool over stdio) moved to `smoke:923-tools`. The C64U part of `e2e-902-down` runs on the new holder (the MCP server holds the board; `down` removes selection + holder file and the holder lets go). `e2e-889-pass-recording` → `e2e-923-pass-recording` (`npm run e2e:923-pass`): the gate runs in the holder, the fake sees `upload/begin` only for recorded bytes. `smoke:889-streams` unchanged and green.
- **Open (superseded by the bullets below):** S8 second half (media/streams on the real firmware when it lists `upload/*`, `stream/*`), S9 the board. The ue2emu launcher (`scripts/lib/ue2emu-trx64u-launch.py`) still uses the firmware's REST once to obtain the token under the emulator — that is the test harness acting as the person at the device's UI service, not C64RE.
- **S8, 2026-12-20, real firmware under ue2emu** (`npm run e2e:923-ue2emu` with `C64RE_E2E_TRX64U` = the firmware's CI build 589786b0): 25 pass, 0 fail. Found and fixed on the way: the device's upload id is a string (`"u1"`); C64RE had required a number, and the fake answered numbers, so only the real firmware showed it. The fake now answers `u<n>` and names files `<n>-<name>` as trx64u does. Earlier: the selection cache followed a 250 ms timer, so a process answered a `c64re down` with the old choice (e2e-902 failed 2 of 4); it now follows the file (inode, mtime, size).
- **S8 with input, 2026-12-20** (trx64u 118e3958, U46 P7 on SDK 0.6.8): 28 pass, 0 fail. The e2e gained an input section (run before media, which leaves a program looping): `session/type "PRINT 6*7\r"` → 42 in screen RAM; joystick port 2 fire → $DC00 bit 4 low (applied on the base's next tick, ~200 ms; the check polls), high after clear; SPACE down/up and release_keys. Nothing in C64RE changed for input: the routing picked it up from the device's capabilities.
- **S9, the board, 2026-12-20** (trx64u 0.4.3-dev+118e3958, firmware 0.3.5-dev+4efa895a, PAL 6569, 192.168.242.189:4312; the workbench held it, the steps went through its page socket, synthetic media only):
  1. no `t=` → -32010, close 1008 (42 ms); wrong `t=` → -32011, close 1008 (36 ms); neither holds. With the token: ping shows device and limits.
  2. a raw second socket while held → -32001 naming `c64re-ui-<pid>_<host>`, close 1013 (26 ms); busy is checked before the token.
  3. stream host empty → the socket's local address; 3 s: 172 frames, 0 incomplete/lost, 858 audio packets, 0 lost.
  4. D64 upload 174,848 B in 2.3 s, mount 2.4 s, `LOAD"$",8` + `LIST` show it; PRG run ($D020 = $F5), `load_prg` `reset: true`; 8 KiB CRT runs (pc $800F, $D020 = $F7) and is removed (BASIC again).
  5. drive 8 off → `?DEVICE NOT PRESENT`; on with the disk still in → listed again; drive reset; soft and cold reset (~1 s each, same reset on trx64u).
  6. `PRINT 6*7` → 42 (typed ≥3 s after a reset: the KERNAL clears the keyboard buffer while it starts); SPACE down/up; port 2 fire: $DC00 = $6F at the first read after the answer (0/20/100/200 ms) — the lag seen under ue2emu was the emulator's.
  7. release with SPACE held and both streams running → 0 datagrams on the old ports from 10 ms after; on the next select the cursor stands and `pressed` is empty. Release → re-select at once: not run on the board (the workbench forgot the token at release); under ue2emu with the kept token: 18 ms.
