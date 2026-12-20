// Spec 923 D4 — what the C64U backend does with each method name the tools call.
//
// One rule, three answers and nothing else: a method in the device's `ping` capabilities goes over the
// connection (the daemon's own params and shapes — trx64u speaks the TRX64 wire); a host-side method is
// answered here (it concerns files of THIS machine, or the picture this process receives); everything
// else is refused BY NAME with the reason and the way out. An unlisted method is never guessed at and
// never quietly sent.

/** The debug methods C64RE expects an app to serve; what `ping` leaves out of this list is reported as a capability gap. */
export const APP_RPC_METHODS: readonly string[] = [
  "ping",
  "session/create", "session/list", "session/close", "session/state", "session/run", "session/read_memory",
  "debug/state", "debug/pause", "debug/continue", "debug/run", "debug/step",
  "debug/break_add", "debug/break_del", "debug/break_list",
  "monitor/exec", "monitor/state",
  "trxmon/quit",
  "checkpoint/list", "checkpoint/capture", "checkpoint/restore", "checkpoint/pin", "checkpoint/unpin",
  "mark/set", "mark/list", "mark/drop", "mark/goto",
  "transport/status", "transport/frame", "transport/goto", "transport/pause", "transport/play", "transport/toggle",
  "runtime/reverse_step", "runtime/who_wrote", "runtime/crash_triage", "runtime/set_reverse_depth",
];

/** Notifications the device sends. */
export const APP_NOTIFICATIONS: readonly string[] = [
  "debug/running", "debug/paused", "debug/stopped", "debug/breakpoint_hit", "debug/observer_hit",
];

/** Methods this host answers itself: files of this machine, and the picture/sound this process receives. */
export const HOST_METHODS: readonly string[] = [
  "media/list_paths", "media/browse", "media/recent",
  "session/screenshot", "session/frame_indices",
  "audio/start", "audio/stop",
];

/** `api/call` verbs the backend can express on the device (the rest are refused by name). */
export const API_CALL_VERBS: readonly string[] = ["monitorRegisters", "monitorMemory", "stepInto", "status"];

export type Route =
  | { kind: "rpc" }
  | { kind: "host" }
  | { kind: "api" }
  | { kind: "refuse"; reason: string; wayOut: string };

const startsWithAny = (m: string, prefixes: readonly string[]) => prefixes.some((p) => m.startsWith(p));

const SANDBOX_WAY_OUT = "use a machine of your own (runtime_sandbox_start for an interactive session, runtime_sandbox_run for one call, runtime_scene_reel, `c64re scenario run`), which is always the emulator";

interface RefusalRule { match: (m: string) => boolean; reason: string; wayOut: string }

/** Ordered: the first rule that matches names the refusal. */
const REFUSALS: readonly RefusalRule[] = [
  {
    match: (m) => m === "trace/build_from_ring",
    reason: "trace export from the ring was removed from the app (its M1); no .c64retrace file is made on a C64 Ultimate",
    wayOut: "trace on hardware is monitor/exec \"trace on|off|status\", `chis`, `whowrote`, `sd`; a captured .c64retrace comes from the emulator — start a machine of your own with runtime_sandbox_start and capture there",
  },
  {
    match: (m) => m === "trace/read",
    reason: "a trace store is a file, and the device does not read files of the emulator's format",
    wayOut: "the tools never ask the device for it: with a C64 Ultimate selected, a store read goes to an emulator reader of C64RE's own (trace_store_*, runtime_swimlane_slice and the rest of the trace readers work unchanged)",
  },
  {
    match: (m) => m.startsWith("trace/") || m === "debug/memory_access_map",
    reason: "the trace store and its analyses are not in the app (trace over RPC is not offered on a C64 Ultimate)",
    wayOut: "ask the device's own monitor through runtime_monitor: `trace on|off|status`, `sd`, `chis`, `whowrote <addr>`; for a trace store capture start a machine of your own with runtime_sandbox_start (always the emulator: runtime_trace_start takes its session_id, and the store file it writes reads fine while the C64 Ultimate stays selected), or runtime_sandbox_run for one call",
  },
  {
    match: (m) => startsWithAny(m, ["snapshot/", "ringbuffer/"]),
    reason: "no .c64re / .c64rering snapshot or ring files exist on a C64 Ultimate (removed in the app's M1)",
    wayOut: "the device keeps its own checkpoint ring: checkpoint/list|capture|restore|pin|unpin; a snapshot file is made on the emulator",
  },
  {
    match: (m) => m === "debug/observer_log",
    reason: "the app never sends the observer log",
    wayOut: "observers report through the debug/observer_hit notification; read hits with monitor/exec",
  },
  {
    match: (m) => m === "runtime/overlay_run",
    reason: "no overlay on C64 Ultimate hardware",
    wayOut: SANDBOX_WAY_OUT,
  },
  {
    match: (m) => startsWithAny(m, ["sandbox/", "runtime/scenario_", "runtime/promote_branch",
      "runtime/snapshot_tree", "runtime/find_cheat", "runtime/component_diff", "runtime/diff_checkpoints",
      "batch/", "recorder/", "vic/", "vsf/", "audio/", "session/model", "session/set_pacing", "session/turbo",
      "session/warp", "session/tick", "session/advance_to_frame"]),
    reason: "an emulator-only method: the machine on a C64 Ultimate is real hardware",
    wayOut: SANDBOX_WAY_OUT,
  },
  {
    match: (m) => m === "runtime/render_screen",
    reason: "the picture of a C64 Ultimate is its video stream, not a render of emulator state",
    wayOut: "session/screenshot answers with the last complete frame of the device's video stream",
  },
  {
    match: (m) => m === "runtime/mark",
    reason: "runtime/mark stamps a trace, and there is no trace store on a C64 Ultimate",
    wayOut: "mark/set marks the device's checkpoint ring (not a trace)",
  },
  {
    match: (m) => m === "runtime/swap_disk_and_continue",
    reason: "the side-swap macro is composed from emulator state the device does not report",
    wayOut: "do it in steps: runtime_media_unmount, let the machine run, runtime_media_mount, then runtime_type RETURN",
  },
  {
    match: (m) => m === "media/persist" || m === "media/swap",
    reason: "a disk mounted on the device is an uploaded file of the device's own; it serves no download method that hands the changed image back and none that swaps in place",
    wayOut: "mount again with media/mount; to keep a disk's writes, work the disk on the emulator",
  },
  {
    match: (m) => m === "session/cart_status",
    reason: "the device serves no cartridge status method",
    wayOut: "the monitor's `cart` verb: runtime_monitor command \"cart\"",
  },
  {
    match: (m) => startsWithAny(m, ["session/pot_", "session/input_"]),
    reason: "the device serves no pot/paddle events (keyboard and joystick only)",
    wayOut: "session/key_down|key_up press single keys, session/type types text, session/joystick_set drives a joystick",
  },
  {
    match: (m) => m === "runtime/call",
    reason: "the wide AgentQueryApi facade is an emulator surface",
    wayOut: "runtime_monitor (monitor/exec) speaks the device's own monitor verbs",
  },
  {
    match: (m) => m === "checkpoint/read_memory" || m === "checkpoint/clear" || m === "checkpoint/thumbnails",
    reason: "the app's checkpoint ring has no read-back of a frozen checkpoint's memory",
    wayOut: "checkpoint/restore the anchor, then session/read_memory",
  },
  {
    match: (m) => m.startsWith("device/folder"),
    reason: "a folder device is a bus device of the emulator: the IEC bus of a C64 Ultimate is the device's own, and it has no method that puts a host folder on it",
    wayOut: "start a machine of your own with runtime_sandbox_start (always the emulator, whatever backend is selected) and call runtime_folder_device with that session_id",
  },
  {
    match: (m) => startsWithAny(m, ["device/", "fs/", "asm/", "cart/", "media/events"]),
    reason: "a host-side (emulator workbench) method with no counterpart on a C64 Ultimate",
    wayOut: "media come from the host through media/mount, media/open or media/ingress",
  },
];

/** What the device does not serve YET, by name: a build that does not list it says so in these words. */
const NOT_LISTED: ReadonlyArray<{ match: (m: string) => boolean; reason: string; wayOut: string }> = [
  {
    match: (m) => startsWithAny(m, ["session/type", "session/key_", "session/release_keys", "session/joystick_"]),
    reason: "this build does not serve input yet (its ping capabilities do not list it)",
    wayOut: "update the core on the device; runtime_monitor speaks the device's own monitor verbs meanwhile, and a sandbox (runtime_sandbox_start) types on a machine of your own",
  },
  {
    match: (m) => m === "media/ingress" || m === "media/open",
    reason: "the device has no such method, and this version of C64RE has no upload path that maps it onto media/mount",
    wayOut: "media/mount with a path that is already on the device",
  },
  {
    match: (m) => startsWithAny(m, ["media/", "runtime/run_prg", "session/load_prg"]),
    reason: "this build does not serve media and programs yet (its ping capabilities do not list it)",
    wayOut: "update the core on the device",
  },
  {
    match: (m) => startsWithAny(m, ["session/drive_", "session/reset", "session/power"]),
    reason: "this build does not serve drives and machine control yet (its ping capabilities do not list it)",
    wayOut: "update the core on the device",
  },
];

/**
 * Classify a method name. `served` is the device's own capability list from its `ping`: a method on
 * it goes to the device. (Spec 923 D4: that list is the routing table; nothing is routed by C64RE's
 * idea of what a device ought to serve.)
 */
export function routeOf(method: string, served: ReadonlySet<string>): Route {
  if (method === "api/call") return { kind: "api" };
  if (HOST_METHODS.includes(method)) return { kind: "host" };
  if (served.has(method)) return { kind: "rpc" };
  const rule = REFUSALS.find((r) => r.match(method));
  if (rule) return { kind: "refuse", reason: rule.reason, wayOut: rule.wayOut };
  const nl = NOT_LISTED.find((r) => r.match(method));
  if (nl) return { kind: "refuse", reason: nl.reason, wayOut: nl.wayOut };
  if (APP_RPC_METHODS.includes(method) || startsWithAny(method, ["mark/", "transport/"])) {
    return {
      kind: "refuse",
      reason: "this build does not serve it (its ping capabilities do not list it)",
      wayOut: "update the core on the device, or use runtime_monitor for the same thing as a monitor verb",
    };
  }
  return {
    kind: "refuse",
    reason: "not routed to a C64 Ultimate by this backend (the device does not list it and it is not a host-side method)",
    wayOut: SANDBOX_WAY_OUT,
  };
}

/** The refusal text: `<method>: <reason> — <way out>`. */
export function refusalText(method: string, r: Extract<Route, { kind: "refuse" }>): string {
  return `${method}: ${r.reason} — ${r.wayOut}`;
}

/** Accept `capabilities` in both shapes the app has documented: an array of names, or
 *  `{methods:[…], notifications:[…]}`. Returns undefined when ping carried none. */
export function parseCapabilities(raw: unknown): { methods: Set<string>; notifications: Set<string> } | undefined {
  if (Array.isArray(raw)) {
    const names = raw.filter((x): x is string => typeof x === "string");
    return { methods: new Set(names), notifications: new Set(names.filter((n) => APP_NOTIFICATIONS.includes(n))) };
  }
  if (raw && typeof raw === "object") {
    const o = raw as { methods?: unknown; notifications?: unknown };
    const m = Array.isArray(o.methods) ? o.methods.filter((x): x is string => typeof x === "string") : [];
    const n = Array.isArray(o.notifications) ? o.notifications.filter((x): x is string => typeof x === "string") : [];
    return { methods: new Set(m), notifications: new Set(n) };
  }
  return undefined;
}

/** Methods this backend routes to the app that the device's capability list does not serve. */
export function capabilityGaps(served: ReadonlySet<string>): string[] {
  return APP_RPC_METHODS.filter((m) => m !== "ping" && !served.has(m));
}
