// Spec 724B — REST helper for the One-UI shell. The v3 workbench reaches the
// HTTP knowledge/trace API same-origin (vite proxies /api → the workspace-ui
// server; in prod the server serves the UI). This is the READ side of the same
// project the LLM writes through MCP — never a second knowledge store, never a
// raw-SQL or repo-samples path.

export interface ProjectConfig {
  defaultProjectDir: string;
  apiOnly: boolean;
  hasUiDist: boolean;
  runtimeWsUrl?: string;
}

/** Who holds the selected C64 Ultimate: this workbench, another C64RE process (since when), or nobody — then the selector offers "take". */
export interface HolderView {
  host?: string;
  rpcPort?: number;
  state: "this" | "other" | "none";
  heldBy?: { client: string; pid: number; since: string };
  text?: string;
  canTake: boolean;
}

/** Which runtime the page reaches, and what the workbench knows of it. */
export interface BackendView {
  kind: "emulator" | "c64u";
  /** What the page connects to: the emulator daemon's WS, or — with a C64 Ultimate this workbench holds — this workbench's own door to it. Empty when another process holds the board. */
  runtimeWsUrl: string;
  emulatorWsUrl: string;
  identity?: { kind: "emulator" | "c64u"; label: string; device?: { host: string; rpcPort?: number; product?: string; core?: string; firmwareVersion?: string; heldBy?: { client: string; pid: number; since: string } } };
  /** The machine-wide selection: `key` changes with every switch (by the page, the assistant or anyone), `by` says who made it. */
  selection?: { key: string; seq?: number; by?: string };
  holder?: HolderView;
  streams?: { running: boolean; trouble?: string };
  envError?: string;
  notes?: string[];
}

export interface DeviceRowView {
  host: string;
  rpcPort: number;
  product?: string;
  core?: string;
  firmware?: string;
  outcome: "offered" | "not-offered" | "held" | "token" | "unreachable";
  reason: string;
  selectable: boolean;
}

export interface DevicesView {
  active?: { kind: "emulator" | "c64u"; label: string; host?: string };
  emulator: { label: string; selectable: boolean; reason: string };
  devices: DeviceRowView[];
}

export interface SelectOutcome {
  ok: boolean;
  status: number;
  /** The switch needs the human's yes (the server answered 409). */
  needsConfirm?: boolean;
  from?: string;
  to?: string;
  error?: string;
  notes?: string[];
  view?: BackendView;
}

export interface RuntimeStatus {
  wsUrl: string;
  reachable: boolean;
  projectDir: string;
  hint?: string;
}

export interface WorkspaceSnapshot {
  project?: { name?: string; rootPath?: string; status?: string };
  counts?: Record<string, number>;
  findings?: Array<{ id: string; title: string; kind: string; status: string; summary?: string; updatedAt?: string }>;
  entities?: Array<{ id: string; name: string; kind: string; summary?: string }>;
  artifacts?: Array<{ id: string; title: string; kind: string; path?: string; relativePath?: string; role?: string; status?: string; internal?: boolean }>;
  flows?: Array<{ id: string; name?: string; title?: string; summary?: string }>;
  openQuestions?: Array<{ id: string; question?: string; title?: string; status?: string; kind?: string }>;
  views?: {
    projectDashboard?: unknown;
    memoryMap?: MemoryMapView;
    diskLayout?: DiskLayoutView;
    cartridgeLayout?: CartridgeLayoutView;
    mediumLayout?: unknown;
    annotatedListing?: AnnotatedListingView;
    loadSequence?: unknown;
    flowGraph?: FlowGraphView;
  };
}

// Typed shapes of the view models the backend builders emit (subset the UI needs).
export interface MemoryMapRegion { id: string; title: string; kind: string; start: number; end: number; bank?: number; status: string; confidence: number; summary?: string }
export interface MemoryMapView { title: string; regions: MemoryMapRegion[]; cells?: unknown[] }
export interface DiskLayoutFile { id: string; title: string; type: string; origin: string; sizeBytes?: number; sizeSectors?: number; track?: number; sector?: number; loadAddress?: number; relativePath?: string; notes?: string[] }
export interface DiskLayoutDisk { artifactId: string; title: string; format: string; diskName?: string; imageFileName?: string; trackCount: number; fileCount: number; files: DiskLayoutFile[] }
export interface DiskLayoutView { title: string; disks: DiskLayoutDisk[] }
export interface CartChip { [k: string]: unknown }
export interface CartBank { [k: string]: unknown }
export interface CartCartridge { id: string; title: string; cart?: string; role?: "source" | "target" | "other"; cartridgeName?: string; hardwareType?: number; exrom?: number; game?: number; chips: CartChip[]; banks: CartBank[] }
export interface CartridgeLayoutView { title: string; cartridges: CartCartridge[] }
export interface AnnotatedListingEntry { id?: string; start: number; end: number; title: string; kind: string; status: string; comment?: string }
export interface AnnotatedListingView { title: string; entries: AnnotatedListingEntry[] }
export interface FlowNode { id: string; kind: string; title: string; summary?: string; status: string; confidence: number }
export interface FlowEdge { id?: string; kind: string; title: string; from: string; to: string; summary?: string; status: string }
export interface FlowGraphView { title: string; nodes: FlowNode[]; edges: FlowEdge[] }

export interface DocEntry { groupId?: string; relativePath?: string; path?: string; title?: string }
export interface GraphicsItem { id?: string; label?: string; title?: string; kind?: string; start?: number; end?: number; confirmed?: boolean; [k: string]: unknown }

export interface TraceMark { label: string; cycle: number }
export interface TraceArtifact {
  name: string; path: string; sizeBytes: number;
  runId?: string; events?: number; marks?: TraceMark[]; error?: string;
}
export interface TraceInfo {
  path: string;
  meta: Record<string, string>;
  tableCounts: Record<string, number>;
  masterClockRange?: { min: number; max: number };
}
export interface PcCount { pc: number; count: number }
export interface TraceEventRow { [k: string]: unknown }

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: "application/json" } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error || `HTTP ${res.status} ${path}`);
  return body as T;
}

/**
 * Spec 885 D5 — the workspace snapshot is large (tens of MB on a big project) and
 * several tabs want it. One request at a time; the last one is kept with its ETag,
 * and a later call asks the server "changed since?" — an unchanged snapshot comes
 * back as 304 with no body, so it is neither sent nor parsed again.
 */
let workspaceLast: { etag: string; value: unknown } | undefined;
let workspaceInFlight: Promise<unknown> | undefined;
function getWorkspaceSnapshot<T>(): Promise<T> {
  workspaceInFlight ??= (async () => {
    try {
      const headers: Record<string, string> = { accept: "application/json" };
      if (workspaceLast) headers["if-none-match"] = workspaceLast.etag;
      const res = await fetch("/api/workspace", { headers, cache: "no-store" });
      if (res.status === 304 && workspaceLast) return workspaceLast.value;
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((body as { error?: string }).error || `HTTP ${res.status} /api/workspace`);
      const etag = res.headers.get("etag");
      workspaceLast = etag ? { etag, value: body } : undefined;
      return body;
    } finally {
      workspaceInFlight = undefined;
    }
  })();
  return workspaceInFlight as Promise<T>;
}

async function postJson<T>(path: string, payload: unknown): Promise<T> {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error || `HTTP ${res.status} ${path}`);
  return body as T;
}

export interface ArtifactItem { id: string; title: string; kind: string; path?: string; relativePath?: string; role?: string; status?: string; internal?: boolean }

/** Spec 831 — where the next `.c64re` dump goes. Absolute, because the daemon's
 *  working directory is not the project's. */
export interface DumpTarget {
  projectDir: string;
  path: string;
  relativePath: string;
  dir: string;
  name: string;
  note?: string;
}

/** Spec 804 — a resolved name, as C64RE shows it next to a runtime address. */
export interface MonitorName { name: string; origin: "user" | "build" | "derived"; tag: string; kind: string; address: number; offset: number; payload: string | null }
/** One address the runtime printed, with the name C64RE resolved for it (if any). */
export interface MonitorNamedSpan {
  line: number; start: number; end: number; addr: number; space: string; role: string; lens?: string; len?: number;
  name?: MonitorName; inside?: MonitorName[]; ambiguous?: Array<{ name: string; origin: string; payload: string | null }>;
}
/** Spec 804 — the workbench monitor's reply: the runtime's text + C64RE's names at its spans. */
export interface MonitorExecResult {
  sent: string;
  substitutions: Array<{ token: string; address: number; origin: string; payload: string | null }>;
  refused: Array<{ token: string; reason: string }>;
  output?: string;
  error?: string;
  prompt?: string;
  text: string;
  names: MonitorNamedSpan[];
  /** where each name sits in `text`, with its origin (the colour) */
  marks: MonitorNameMark[];
}
/** Spec 804 — a name's place in the laid-out reply. */
export interface MonitorNameMark { line: number; start: number; end: number; origin: "user" | "build" | "derived" }

async function postJsonRaw(path: string, payload: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

export const api = {
  /** The runtime backend: which one, who holds it, probe a named host, choose. The device's token goes to the server's memory, never to disk. */
  runtimeBackend: () => getJson<BackendView>("/api/runtime/backend"),
  runtimeDevices: (body: { host?: string; rpcPort?: number; token?: string } = {}) => postJson<DevicesView>("/api/runtime/devices", body),
  selectRuntimeBackend: async (body: { backend: "emulator" | "c64u"; host?: string; rpcPort?: number; token?: string; streamHost?: string; confirmed?: boolean }): Promise<SelectOutcome> => {
    const r = await postJsonRaw("/api/runtime/backend/select", body);
    if (r.status === 409 && r.body?.needsConfirm) return { ok: false, status: 409, needsConfirm: true, from: r.body.from, to: r.body.to, error: r.body.error };
    if (r.status >= 400) return { ok: false, status: r.status, error: r.body?.error ?? `HTTP ${r.status}` };
    return { ok: true, status: r.status, notes: r.body.notes, view: r.body as BackendView };
  },

  /** Spec 804 — run a monitor command through C64RE (names in, names out). */
  monitorExec: (sessionId: string, command: string) => postJson<MonitorExecResult>("/api/monitor/exec", { sessionId, command }),
  config: () => getJson<ProjectConfig>("/api/config"),
  dumpTarget: (label: string) => getJson<DumpTarget>(`/api/runtime/dump-target?label=${encodeURIComponent(label)}`),
  runtimeStatus: () => getJson<RuntimeStatus>("/api/runtime-status"),
  workspace: () => getWorkspaceSnapshot<WorkspaceSnapshot>(),
  docs: () => getJson<{ projectDir: string; docs: DocEntry[] }>("/api/docs"),
  document: async (relativePath: string): Promise<string> => {
    const res = await fetch(`/api/document?path=${encodeURIComponent(relativePath)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status} /api/document`);
    return res.text();
  },
  graphics: () => getJson<{ projectDir: string; items?: GraphicsItem[] }>("/api/graphics"),
  // Scrub: fetch a raw byte slice of an artifact (projectDir from the resolved
  // workspace; the UI passes the project root it got from /api/config).
  artifactRaw: async (projectDir: string, relativePath: string, offset: number, length: number): Promise<Uint8Array> => {
    const p = new URLSearchParams({ projectDir, path: relativePath, offset: String(offset), length: String(length) });
    const res = await fetch(`/api/artifact/raw?${p.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status} /api/artifact/raw`);
    return new Uint8Array(await res.arrayBuffer());
  },
  // Reclassify (authoring): persist a graphics segment into <prg>_annotations.json
  // (picked up by the next disasm). Same endpoint the v1 Scrub panel used.
  annotateSegment: (payload: { projectDir: string; prgPath: string; start: string; end: string; kind: string; label?: string; comment?: string }) =>
    postJson<{ annotationsPath: string; totalSegments: number }>("/api/scrub/annotate-segment", payload),
  // Confirm / reject a heuristic segment.
  confirmSegment: (payload: { projectDir: string; artifactId: string; address: number; length: number; kind: string }) =>
    postJson<unknown>("/api/segment/confirm", payload),
  rejectSegment: (payload: { projectDir: string; artifactId: string; address: number; length: number; kind: string; reason: string }) =>
    postJson<unknown>("/api/segment/reject", payload),
  traces: () => getJson<{ projectDir: string; tracesDir: string; count: number; traces: TraceArtifact[] }>("/api/traces"),
  traceInfo: (tracePath: string) => getJson<TraceInfo>(`/api/trace/info?path=${encodeURIComponent(tracePath)}`),
  traceTopPcs: (tracePath: string, cpu: "c64" | "drive8" = "c64", limit = 20) =>
    getJson<{ path: string; cpu: string; pcs: PcCount[] }>(`/api/trace/top-pcs?path=${encodeURIComponent(tracePath)}&cpu=${cpu}&limit=${limit}`),
  traceEvents: (tracePath: string, runId: string, opts: { family?: string; limit?: number; pcStart?: number; pcEnd?: number; cycleStart?: number; cycleEnd?: number; addrStart?: number; addrEnd?: number } = {}) => {
    const p = new URLSearchParams();
    p.set("path", tracePath); p.set("run_id", runId);
    p.set("family", opts.family ?? "cpu_step"); p.set("limit", String(opts.limit ?? 200));
    if (opts.pcStart !== undefined && opts.pcEnd !== undefined) { p.set("pc_start", String(opts.pcStart)); p.set("pc_end", String(opts.pcEnd)); }
    if (opts.cycleStart !== undefined && opts.cycleEnd !== undefined) { p.set("cycle_start", String(opts.cycleStart)); p.set("cycle_end", String(opts.cycleEnd)); }
    if (opts.addrStart !== undefined && opts.addrEnd !== undefined) { p.set("addr_start", String(opts.addrStart)); p.set("addr_end", String(opts.addrEnd)); }
    return getJson<{ path: string; runId: string; family: string; count: number; rows: TraceEventRow[] }>(`/api/trace/events?${p.toString()}`);
  },
};
