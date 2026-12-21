// Spec 844 D2 — an empty required slot is a QUERY RESULT, not an assertion.
//
// This is the half of the spec that replaces the owner as the project's memory. He
// currently has to remember, every session, which relationships were never named; here
// that is computed from what the project holds.
//
// Two ways a slot fills, and both count:
//
//   EXPLICIT — a finding or entity tagged `slot:boot-chain`. Always available, for every slot.
//   DERIVED  — the project's own records already answer it (medium from registered media,
//              boot-chain from ordered loader-stage entities, coverage from address coverage). A
//              derived fill needs no ceremony: doing the work IS filling the slot.
//
// free-ram is the one slot with a third state on purpose. A claim without a run behind it
// fills it only as `hypothesis` — enough to be visible, not enough to open the doors that
// allocate. A run never proves "unused": it shows what was written, and read-only data
// survives a canary. "Free" is established by reading (no reader, no writer in the
// listing); the run is the second witness for the writes.

import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { SlotDef, SlotId } from "./schema.js";
import { SLOTS, slotOfTag } from "./schema.js";
import { formatScope, identityOf } from "../contract/scope.js";
import { payloadBodySize } from "../project-knowledge/artifact-header.js";

export type SlotStatus =
  /** Answered, by a record or by the project's own data. */
  | "filled"
  /** Claimed, but not by an instrument that settles it (free-ram read-derived). */
  | "hypothesis"
  /** Required here and unanswered. */
  | "empty"
  /** Its condition does not hold — e.g. runtime-linkage in a one-runtime game. */
  | "n/a";

export interface SlotState {
  slot: SlotDef;
  status: SlotStatus;
  /** How it was filled, or what was looked for and not found. Always populated. */
  detail: string;
}

export interface SlotReport {
  states: SlotState[];
  /** 848 — named-ness, which coverage alone cannot see. */
  naming: NamedReport;
  /** Knowledge records of any kind. Below, "has this project begun?" is asked of it. */
  records: number;
  /** Required slots that are empty. The answer to "what is still unmapped". */
  missing: SlotState[];
  coverage: CoverageReport;
  /**
   * Spec 897 — present only when the contract states a scope. Coverage and naming above
   * then count the in-scope owners alone; what was set aside is here, per owner.
   */
  scope?: import("../contract/scope.js").ScopeReport;
}

/**
 * Spec 848 — is this name a NAME, or is it an address wearing one?
 *
 * The first unattended run produced 273 entities and zero routine nodes. Its names were
 * `unknown_3E00_41D8`, `addr_0006`, `entry_0300` — machine output from the analyser — plus
 * the disk directory's own filenames. Coverage said 100 % and the orphan count said
 * 220-of-229 placed, because both measure bytes inside a RANGE and a machine-named region
 * is a range like any other. Both metrics were blind to the thing that actually matters.
 */
const MACHINE_NAME = /^(unknown|addr|code|data|seg|sub|block|chunk|entry|loc|w)[_-]?[0-9a-fA-F]{2,}(_[0-9a-fA-F]{2,})?$/i;

/**
 * Kinds where a name MEANS something.
 *
 * `payload` is excluded deliberately, and the first measurement is why: a payload node is
 * named after its disk directory entry — `a`, `i`, `01_neuromancer` — and spans the whole
 * file, so one of them painted an entire project "100 % named" while 176 of its 208 nodes
 * carried machine names. A filename is not an understanding. `segment` is a machine split
 * and `entry` is an address with a prefix; neither is either.
 */
const NAMED_KINDS = new Set(["routine", "data_block", "lookup_table", "pointer_table"]);

export function isMachineName(name: string | null | undefined): boolean {
  const n = (name ?? "").trim();
  return n.length === 0 || MACHINE_NAME.test(n);
}

/**
 * The human-layer names that sit at a START address: `label` nodes and `segment` nodes
 * (a segment `label` in the annotation file) whose name is not a machine name, keyed by
 * owner, space, bank and address.
 *
 * An annotation can name an address without naming the routine node there: the routine
 * lives in the generated layer as `W236D`, the human layer holds `label:236d` =
 * `sound_channel` as a separate id, and the listing renders `sound_channel:`. Grouping by
 * id alone never joins the two, so the routine counted as machine-named.
 */
export function humanNamedStarts(db: { prepare(sql: string): { all(...p: unknown[]): unknown[] } }): Set<string> {
  const rows = db.prepare(
    `SELECT owner, space, bank, address, name FROM nodes
     WHERE layer = 'human' AND kind IN ('label','segment') AND owner IS NOT NULL`,
  ).all() as Array<{ owner: string; space: string; bank: number | null; address: number; name: string | null }>;
  const out = new Set<string>();
  for (const r of rows) if (!isMachineName(r.name)) out.add(startKey(r));
  return out;
}

const startKey = (r: { owner: string | null; space: string | null; bank: number | null; address: number }): string =>
  `${r.owner}|${r.space}|${r.bank ?? ""}|${r.address}`;

/**
 * Does a meaning-bearing node count as named? Its own name decides first; failing that, a
 * human label or segment name at exactly its start address (same owner, space, bank) does.
 * One definition for every counter, so they cannot disagree.
 */
export function isNodeNamed(
  r: { human_name: string | null; any_name: string | null; owner: string | null; space: string | null; bank: number | null; address: number },
  starts: Set<string>,
): boolean {
  return !isMachineName(r.human_name ?? r.any_name) || starts.has(startKey(r));
}

/**
 * Named-ness is counted per NODE, not per byte — and the reason is structural, not a
 * preference. An annotation gives a name and a start address; it does not give an
 * extent. All 978 named routines in Ultima VI carry `end_address = null`, so "named
 * bytes" cannot be computed from the layer where names live. The first cut measured
 * bytes because coverage measures bytes, and reported 0 % for a project with 978 named
 * routines.
 */
export interface NamedReport {
  /** Meaning-bearing nodes carrying a human name. */
  named: number;
  /** Meaning-bearing nodes altogether. */
  members: number;
  ratio: number;
  /** Of `members`, how many carry only a machine name. */
  machineNamed: number;
  /** The contract's `deliver.namedRatio` when it states one — the number this is read against. */
  asked?: number;
}

export interface CoverageReport {
  /** Bytes inside at least one range that CLAIMS something about them. */
  covered: number;
  /** Bytes in ranges classified `unknown` — declared, honestly, and not coverage — that no counted range covers. */
  declaredUnknown: number;
  /** Bytes in ranges carrying only a machine name and no classification, that no counted range and no `unknown` range covers. */
  machineOnly: number;
  /** Bytes in the artifacts that could be measured, each distinct payload counted ONCE. */
  total: number;
  ratio: number;
  /** Artifacts with neither an addressRange nor a fileSize — named, never silently dropped. */
  unmeasured: string[];
  threshold: number;
  /** Registered loadable files that are not on disk. Named, never counted as bytes present. */
  missing: string[];
  /** How many distinct loadable artifacts the denominator is made of. */
  artifacts: number;
  /** How many were left out as another copy of content already counted. */
  duplicates: number;
}


/** What COUNTS as bytes of the game. A generated .asm is an output, not a payload;
 *  counting it would both double-count and measure text. */
const MEASURABLE_KINDS = new Set(["prg", "raw", "extract"]);

export { payloadBodySize };

/** The file's size on disk now, or undefined when it is not there. */
function sizeOnDisk(projectDir: string, a: { relativePath?: string; path?: string }): number | undefined {
  for (const p of [a.relativePath ? resolve(projectDir, a.relativePath) : undefined, a.path]) {
    if (!p) continue;
    try { const st = statSync(p); if (st.isFile()) return st.size; } catch { /* try the next spelling */ }
  }
  return undefined;
}

/** "analysis/disk/game/07_game.prg" -> "07_game", which is what the graph calls its owner. */
function stemOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

function coverageThreshold(contractRatio?: number): number {
  // Spec 848 — the contract decides. The env var stays as an override for a one-off run,
  // and the hardcoded 0.6 is only what a project with neither says: it was picked blind
  // and Ultima VI showed it wrong on first contact.
  if (contractRatio !== undefined && contractRatio > 0 && contractRatio <= 1) return contractRatio;
  const raw = process.env.C64RE_COVERAGE_THRESHOLD?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : 0.6;
}

/**
 * Does this node's extent ACCOUNT for its bytes?
 *
 * coverage asks how many bytes are accounted for. It used to count every range the
 * graph held, and an autonomous run found what that rewards: it emitted
 * `unknown` segments named `unnamed_XXXX` over ranges it had ALREADY named as
 * routines — the loader among them — because a placeholder with an extent moved
 * the number and a named routine did not. It reverted all 47 by hand and left
 * coverage at 89.0 %. A metric that scores a blanket above a name is the defect,
 * not the run.
 *
 * So a range counts when something is claimed about those bytes:
 *
 *   `segment_kind: "unknown"`  — never. That is the word for "I have not
 *                                established this", and declaring it is honest
 *                                work that is worth nothing as coverage. It is
 *                                counted and reported separately.
 *   any other classification   — counts. Somebody or something said what these
 *                                bytes ARE: code, a charset, a pointer table.
 *                                A wrong one is a checkable claim (the rebuild
 *                                renders it, the critic reads it); a blanket
 *                                `unknown` is not a claim at all.
 *   no classification          — counts only with a HUMAN name on it. A machine
 *                                name over an extent (`unknown_3E00_41D8`,
 *                                `W0801`) is a range the analyser walked, not an
 *                                account of what is in it. Naming it is the work,
 *                                and now it is the work that moves the number.
 */
function claimsItsBytes(kind: string | null, segmentKind: string | null, name: string | null): "counts" | "unknown" | "machine" {
  if ((segmentKind ?? "") === "unknown") return "unknown";
  if (segmentKind) return "counts";
  return isMachineName(name) ? "machine" : "counts";
}

/** Union of [start,end] ranges, in bytes. Overlaps counted once. */
function unionSize(ranges: Array<{ start: number; end: number }>): number {
  if (ranges.length === 0) return 0;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let total = 0, curStart = sorted[0].start, curEnd = sorted[0].end;
  for (const r of sorted.slice(1)) {
    if (r.start <= curEnd + 1) curEnd = Math.max(curEnd, r.end);
    else { total += curEnd - curStart + 1; curStart = r.start; curEnd = r.end; }
  }
  return total + (curEnd - curStart + 1);
}

/** Bytes of the union of `ranges` that the union of `minus` does not cover. */
function differenceSize(ranges: Array<{ start: number; end: number }>, minus: Array<{ start: number; end: number }>): number {
  const merge = (list: Array<{ start: number; end: number }>) => {
    const out: Array<{ start: number; end: number }> = [];
    for (const r of [...list].sort((a, b) => a.start - b.start)) {
      const last = out[out.length - 1];
      if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
      else out.push({ start: r.start, end: r.end });
    }
    return out;
  };
  const cut = merge(minus);
  let total = 0;
  for (const r of merge(ranges)) {
    let left = r.end - r.start + 1;
    for (const c of cut) {
      const lo = Math.max(r.start, c.start), hi = Math.min(r.end, c.end);
      if (hi >= lo) left -= hi - lo + 1;
    }
    total += left;
  }
  return total;
}

export async function slotReport(projectDir: string): Promise<SlotReport> {
  const { loadContract } = await import("../contract/contract.js");
  const { contract, contractPresent } = ((): { contract: import("../contract/contract.js").ProjectContract; contractPresent: boolean } => {
    const r = loadContract(projectDir);
    return { contract: r.contract, contractPresent: r.present };
  })();
  /** Slots this project owes. The contract may demand FEWER — 844 is a template. */
  const owed = contractPresent ? contract.deliver?.slots : undefined;
  // Spec 897 D1 — the owners the contract's measures are about; undefined = every one.
  const { activeScope } = await import("../contract/scope.js");
  const { normStem } = await import("../knowledge-graph/migrate/classify.js");
  const scope = contractPresent ? await activeScope(projectDir, contract.deliver?.scope) : undefined;
  const inScope = (owner: string): boolean => !scope || scope.owners.has(normStem(owner));
  // D2 — what the scope sets aside, per owner, with its own numbers.
  const setAside = new Map<string, import("../contract/scope.js").OutOfScopeOwner>();
  const asideOf = (owner: string, label?: string) => {
    let o = setAside.get(owner);
    if (!o) { o = { owner, label: label ?? owner, bytes: 0, covered: 0, members: 0, named: 0 }; setAside.set(owner, o); }
    else if (label) o.label = label;
    return o;
  };
  const { KnowledgeRecords } = await import("../knowledge-graph/records.js");
  const rec = new KnowledgeRecords(projectDir);

  const findings = rec.listFindings();
  const entities = rec.listEntities();
  const relations = rec.listRelations();
  const routines = rec.listRoutineNodes();

  // ---- explicit fills -------------------------------------------------------
  const tagged = new Map<SlotId, string[]>();
  const note = (id: SlotId, what: string) => tagged.set(id, [...(tagged.get(id) ?? []), what]);
  for (const f of findings) {
    for (const t of f.tags ?? []) {
      const id = slotOfTag(t);
      if (id) note(id, `finding "${f.title}"`);
    }
  }
  for (const e of entities) {
    for (const t of e.tags ?? []) {
      const id = slotOfTag(t);
      if (id) note(id, `entity "${e.name}"`);
    }
  }

  // ---- coverage -------------------------------------------------------
  //
  // The first cut of this was wrong in two ways and a run against Ultima VI's real
  // project showed both inside a second. It summed the fileSize of ALL 321 registered
  // artifacts — 27 MB of generated .asm text and 23 MB of internal files included — and
  // it unioned address ranges across every artifact at once, as though $2000 in one
  // overlay were the same byte as $2000 in another. That capped the ratio at a few
  // percent structurally, no matter how well anyone worked, and reported 0.1 %.
  //
  // So: coverage is computed PER OWNER, the way the bytes actually lie. An owner is a
  // loadable file's stem, which is exactly what the graph already carries on its nodes.
  // The denominator is every non-internal loadable artifact, INCLUDING the ones nobody
  // has looked at yet — coverage asks how many of the bytes present are accounted for, and an
  // unanalysed file is present.
  // Two lists, deliberately. COVERAGE may only count what can be measured, but the
  // MEDIUM questions (medium's derived fill, save-model's and writable-space's applicability) ask whether a
  // disk exists at all — and a .d64 is not a measurable kind. Deriving both from the
  // measurable list meant `media` could only ever hold prg/raw: on a disk-only project
  // medium never filled from its own registered images and save-model was permanently n/a, i.e.
  // the save model went unasked on every game that has one. Found by writable-space's gate case,
  // which is the first one whose fixture registers a d64 rather than a prg.
  const visible = rec.listArtifacts().filter((a) => !a.internal);
  const artifacts = visible.filter((a) => MEASURABLE_KINDS.has(a.kind));

  const rangesByOwner = new Map<string, Array<{ start: number; end: number }>>();
  // The same, minus the payload nodes' own extents: a payload scoped on its own is
  // measured against its bytes, and its own node must not count itself as covered.
  const bodyByOwner = new Map<string, Array<{ start: number; end: number }>>();
  const payloadExtent = new Map<string, { start: number; end: number }>();
  // The same union, for the two buckets a range can fall into instead. They are
  // reported, never counted: a reader who sees 41 % must be able to see where the
  // other 59 % is and what would move it.
  const unknownByOwner = new Map<string, Array<{ start: number; end: number }>>();
  const machineByOwner = new Map<string, Array<{ start: number; end: number }>>();
  // 848 — named-ness, counted over the nodes where a name means something.
  let machineNamed = 0, memberNodes = 0;
  try {
    const { GraphStore } = await import("../knowledge-graph/store.js");
    const store = GraphStore.open(projectDir, { readOnly: true });
    try {
      // The layers must be MERGED BY ID before anything is counted.
      //
      // The graph stores one id in up to two rows — PRIMARY KEY (id, layer). The
      // machine layer carries `owner` and `end_address`; the human layer carries the
      // NAME an annotation gave it. Ultima VI holds 1853 routine nodes: 799 with
      // owner+extent, 978 with a real name, and ZERO with both. A query joining on
      // owner can therefore never see a name, and the first cut of this measure
      // reported 0 % named for a project with 978 named routines.
      const rows = store.db.prepare(
        `SELECT id,
                MAX(CASE WHEN layer = 'human' THEN name END) AS human_name,
                MAX(name)        AS any_name,
                MAX(owner)       AS owner,
                MAX(space)       AS space,
                MAX(bank)        AS bank,
                MAX(kind)        AS kind,
                MIN(address)     AS address,
                MAX(end_address) AS end_address,
                -- The human layer shadows the generated one (as for the name): MAX() over both
                -- would let a generated 'unknown' outrank a human 'code' by spelling alone.
                COALESCE(MAX(CASE WHEN layer = 'human' THEN json_extract(attrs, '$.segment_kind') END),
                         MAX(json_extract(attrs, '$.segment_kind'))) AS segment_kind
         FROM nodes
         WHERE kind IN ('routine','segment','payload','data_block','entry','lookup_table','pointer_table')
         GROUP BY id
         HAVING owner IS NOT NULL`,
      ).all() as Array<{ human_name: string | null; any_name: string | null; owner: string; space: string; bank: number | null; kind: string; address: number; end_address: number | null; segment_kind: string | null }>;
      const starts = humanNamedStarts(store.db);
      for (const r of rows) {
        if (r.end_address !== null) {
          const verdict = claimsItsBytes(r.kind, r.segment_kind, r.human_name ?? r.any_name);
          const into = verdict === "counts" ? rangesByOwner : verdict === "unknown" ? unknownByOwner : machineByOwner;
          const list = into.get(r.owner) ?? [];
          list.push({ start: r.address, end: r.end_address });
          into.set(r.owner, list);
          if (r.kind === "payload") payloadExtent.set(r.owner, { start: r.address, end: r.end_address });
          else if (verdict === "counts") {
            const body = bodyByOwner.get(r.owner) ?? [];
            body.push({ start: r.address, end: r.end_address });
            bodyByOwner.set(r.owner, body);
          }
        }
        if (!NAMED_KINDS.has(r.kind)) continue;
        if (!inScope(r.owner)) {
          const o = asideOf(r.owner);
          o.members++;
          if (isNodeNamed(r, starts)) o.named++;
          continue;
        }
        memberNodes++;
        if (!isNodeNamed(r, starts)) machineNamed++;
      }
    } finally { store.close(); }
  } catch { /* no graph yet — every artifact is simply uncovered */ }

  // The denominator must be reachable, and it was not.
  //
  // A real project registered three .d64s, 252 extracts, 271 cartridge chunks and 504
  // generated listings, and the measurable set still held the same bytes five and six
  // times over: the extract of a file, the depacked copy of that extract, and the
  // cart chunk carrying the same content each counted in full, while the numerator is
  // a per-owner address union in a 64 KB space. 13 514 / 1 184 478 = 1.1 %, and no
  // amount of work could move it — the number was structurally unreachable, which is
  // worse than no number.
  //
  // So each distinct piece of CONTENT is counted once. Identity, in order: the content
  // hash the store already records; else the lineage root, which is how Spec 025 says
  // a derived copy points at its origin; else the path. Same rule the UI applies when
  // it shows one artifact per lineage.
  // `identityOf` lives in scope.ts: a scope entry takes the owners of byte-identical files
  // by the very same rule (Spec 897 D6), so the denominator and the scope cannot disagree.
  // Byte-identical counted files are one piece of content seen under several owners
  // (annotations carry their own `binary`, so the names sit under another stem than the
  // file the tools read). The kept copy is measured against the ranges of every owner in
  // its class, or whichever stem came first would decide the ratio — 0 % for a fully
  // named image, issue #39. With or without a scope: the same bytes, the same answer.
  const classOwners = new Map<string, string[]>();
  for (const a of artifacts) {
    // The graph keys its nodes under normStem (lower case): so must every lookup here, or a
    // file whose name has capitals is measured against no ranges at all.
    const stem = stemOf(a.relativePath ?? a.path ?? a.title);
    if (!inScope(stem)) continue;
    const own = normStem(stem);
    const id = identityOf(a);
    const list = classOwners.get(id) ?? [];
    if (!list.includes(own)) list.push(own);
    classOwners.set(id, list);
  }
  const rangesOf = (m: Map<string, Array<{ start: number; end: number }>>, own: string, id: string) =>
    (classOwners.get(id) ?? [own]).flatMap((o) => m.get(o) ?? []);
  // A payload recorded as stored in a counted file: its segments are bytes of that file
  // (the graph keys them under the payload's own owner, not the file's stem).
  const { payloadsStoredIn } = await import("../contract/scope.js");
  const storedIn = await payloadsStoredIn(projectDir);
  const hostedByIdentity = new Map<string, string[]>();
  for (const a of artifacts) {
    const owners = storedIn.get(a.id);
    if (!owners) continue;
    const key = identityOf(a);
    hostedByIdentity.set(key, [...new Set([...(hostedByIdentity.get(key) ?? []), ...owners])]);
  }
  const fileOwners = new Set(artifacts.map((a) => normStem(stemOf(a.relativePath ?? a.path ?? a.title))));
  const hostedOwners = (own: string, id: string): string[] =>
    (hostedByIdentity.get(id) ?? []).filter((o) => inScope(o) && !fileOwners.has(o) && o !== own);
  const countedHosted = new Set<string>();
  const seen = new Set<string>();
  let total = 0;
  let covered = 0;
  let declaredUnknown = 0;
  let machineOnly = 0;
  let counted = 0;
  let duplicates = 0;
  const unmeasured: string[] = [];
  const missing: string[] = [];
  for (const a of artifacts) {
    const stem = stemOf(a.relativePath ?? a.path ?? a.title);
    const own = normStem(stem);
    const aside = !inScope(stem);
    // The bytes are the file's as it sits on disk NOW; the stored fileSize is only what it
    // was at registration. A file that is gone has no bytes to count.
    const live = sizeOnDisk(projectDir, a);
    if (live === undefined) { if (!aside) missing.push(a.relativePath ?? a.path ?? a.title); continue; }
    // Identity is judged inside its class: a set-aside copy of an in-scope file must not
    // turn the in-scope one into a "duplicate", nor the other way round.
    const id = (aside ? "aside:" : "") + identityOf(a);
    if (seen.has(id)) { if (!aside) duplicates += 1; continue; }
    seen.add(id);
    const size = payloadBodySize({ ...a, fileSize: live });
    if (aside) {
      if (size <= 0) continue;
      const o = asideOf(own, a.title);
      const clipAside = (list: Array<{ start: number; end: number }> | undefined) =>
        list ? Math.min(unionSize(list), size) : 0;
      o.bytes += size;
      o.covered += clipAside(rangesByOwner.get(own));
      continue;
    }
    if (size <= 0) { unmeasured.push(a.title); continue; }
    total += size;
    counted += 1;
    // Clipped to the file: ranges live in load-address space and a union can otherwise
    // exceed the artifact it describes. The cap is a cap, not a measurement, and it is
    // better than a ratio above 1.
    const clip = (list: Array<{ start: number; end: number }> | undefined) =>
      list ? Math.min(unionSize(list), size) : 0;
    const cls = identityOf(a);
    const hosted = hostedOwners(own, cls);
    for (const h of hosted) countedHosted.add(h);
    // A payload that sits at the file's own addresses is the same bytes seen twice: union
    // it with the file's ranges. One loaded elsewhere is a different address space: add it.
    const ownRanges = rangesOf(rangesByOwner, own, cls) ?? [];
    const fileSpan = a.addressRange;
    const sameSpace: Array<{ start: number; end: number }> = [];
    const elsewhere: Array<{ start: number; end: number }> = [];
    for (const h of hosted) {
      const ext = payloadExtent.get(h);
      const inFile = !!fileSpan && !!ext && ext.start >= fileSpan.start && ext.end <= fileSpan.end;
      (inFile ? sameSpace : elsewhere).push(...(rangesByOwner.get(h) ?? []));
    }
    covered += Math.min(unionSize([...ownRanges, ...sameSpace]) + unionSize(elsewhere), size);
    // "Not counted" names only bytes no counted range covers (issue #46). A byte both
    // declared unknown and machine-named is reported once, as unknown: the declaration
    // is a deliberate statement, the machine name is only the absence of one.
    const countedRanges = rangesOf(rangesByOwner, own, cls);
    const unknownRanges = rangesOf(unknownByOwner, own, cls);
    declaredUnknown += Math.min(differenceSize(unknownRanges, countedRanges), size);
    machineOnly += Math.min(differenceSize(rangesOf(machineByOwner, own, cls), [...countedRanges, ...unknownRanges]), size);
  }

  // A payload named as a scope target has no file of its own to measure: its bytes are
  // the denominator (its recorded extent, else the file it is stored in), its segments and
  // routines the numerator. Payloads already counted through their file are not repeated.
  if (scope) {
    const byId = new Map(rec.listArtifacts().map((x) => [x.id, x]));
    const sourceOf = new Map<string, string>();
    for (const [srcId, owners] of storedIn) for (const o of owners) sourceOf.set(o, srcId);
    for (const o of scope.owners) {
      if (fileOwners.has(o) || countedHosted.has(o) || (!payloadExtent.has(o) && !sourceOf.has(o))) continue;
      const ext = payloadExtent.get(o);
      let size = ext ? ext.end - ext.start + 1 : 0;
      if (size <= 1) {
        const src = byId.get(sourceOf.get(o) ?? "");
        const srcLive = src ? sizeOnDisk(projectDir, src) : undefined;
        size = src && srcLive !== undefined ? payloadBodySize({ ...src, fileSize: srcLive }) || size : size;
      }
      if (size <= 0) { unmeasured.push(o); continue; }
      total += size;
      counted += 1;
      covered += Math.min(unionSize(bodyByOwner.get(o) ?? []), size);
    }
  }

  const threshold = coverageThreshold(contractPresent ? contract.deliver?.coverageRatio : undefined);
  const coverage: CoverageReport = {
    covered, declaredUnknown, machineOnly, total,
    ratio: total === 0 ? 0 : covered / total,
    unmeasured,
    missing,
    threshold,
    artifacts: counted,
    duplicates,
  };

  // ---- derived fills --------------------------------------------------------
  const mediaKinds = new Set(["d64", "g64", "d81", "d71", "g71", "crt", "prg", "raw"]);
  const media = visible.filter((a) => mediaKinds.has(a.kind));
  const loaderStages = entities.filter((e) => e.kind === "loader-stage");
  const payloads = entities.filter((e) => e.kind === "payload");
  const refutations = findings.filter((f) => f.kind === "refutation");
  // Every runtime-count claim, newest first (listFindings orders by updated_at DESC), and a
  // claim that carries the count as a FIELD wins over one that only says it in
  // prose — re-recording runtime-count with a number must settle it, which was the second
  // half of the reported defect.
  const runtimeClaims = findings.filter((f) => (f.tags ?? []).some((t) => slotOfTag(t) === "runtime-count"));
  const runtimeClaim = runtimeClaims.find((f) => taggedRuntimeCount(f.tags) !== undefined) ?? runtimeClaims[0];
  const runtimeCount = runtimeClaim
    ? taggedRuntimeCount(runtimeClaim.tags)
      ?? parseRuntimeCount(`${runtimeClaim.title} ${runtimeClaim.summary ?? ""}`)
    : undefined;

  const derived = new Map<SlotId, string>();
  if (media.length > 0) derived.set("medium", `${media.length} media artifact(s) registered`);
  if (loaderStages.length >= 2) derived.set("boot-chain", `${loaderStages.length} loader-stage entities`);
  // data-geometry is deliberately NOT derived from the payload entities that exist. It gates
  // `register_payload`, and deriving it from the payloads that call produces would let
  // the door feed itself: first registration fills the slot that was meant to precede
  // it. The geometry — where payloads sit, how they are addressed, how each is packed —
  // is read off the directory / LUT BEFORE anything is registered, so it is an explicit
  // claim or it is nothing.
  if (refutations.length > 0) derived.set("refutations", `${refutations.length} refutation finding(s) kept`);
  if (coverage.total > 0 && coverage.ratio >= threshold) {
    derived.set("coverage", `${(coverage.ratio * 100).toFixed(1)} % of ${coverage.total} bytes covered`);
  }
  // runtime-linkage is answered by a relation that names the handover, as well as by a tagged claim.
  // RelationRecord carries no tags, so the link is made the other way round: a finding
  // tagged slot:runtime-linkage references the relation, which is the explicit path below.
  void relations;

  // ---- conditions -----------------------------------------------------------
  // A conditional slot is n/a until its trigger is ANSWERED. That ordering matters:
  // an unanswered runtime-count must not make runtime-linkage look satisfied.
  const applies = (s: SlotDef): { applies: boolean; why: string } => {
    if (s.required === "always") return { applies: true, why: "" };
    switch (s.id) {
      case "runtime-linkage":
        // Two different states, and printing one message for both made the report
        // contradict itself: "✓ runtime-count Runtime count" three lines above "runtime-count has not stated
        // a runtime count yet". runtime-count WAS answered — "One resident image per phase, five
        // in all" — and the answer simply carries no parseable number, which is a
        // different problem with a different fix.
        if (runtimeCount === undefined) {
          return {
            applies: false,
            why: runtimeClaim
              ? `runtime-count is answered but no count can be read from its wording ("${runtimeClaim.title.slice(0, 60)}${runtimeClaim.title.length > 60 ? "…" : ""}") — record the number as a FIELD rather than a sentence: slot_record(slot="runtime-count", count=N, …). runtime-linkage then becomes required or n/a by arithmetic instead of by regex`
              : "runtime-count has not stated a runtime count yet",
          };
        }
        return runtimeCount > 1
          ? { applies: true, why: `runtime-count states ${runtimeCount} runtimes` }
          : { applies: false, why: `runtime-count states ${runtimeCount} runtime` };
      case "engine-presence":
        return payloads.length > 1
          ? { applies: true, why: `${payloads.length} payloads reload structurally` }
          : { applies: false, why: "no structured reloading claimed yet (data-geometry)" };
      case "engine-architecture":
      case "modules": {
        const engine = tagged.has("engine-presence");
        return engine
          ? { applies: true, why: "engine-presence claims an engine" }
          : { applies: false, why: "engine-presence has not claimed an engine" };
      }
      case "save-model":
        return media.length > 0
          ? { applies: true, why: "a medium exists to save to" }
          : { applies: false, why: "no medium registered (medium)" };
      case "writable-space":
        // Same trigger as save-model and a different reason: save-model asks where the GAME writes,
        // writable-space where WE may. It applies from the moment a medium is registered rather
        // than from the moment someone patches one, because by then the answer is
        // needed and finding it means walking every chain on the disk (issue #24).
        return media.length > 0
          ? { applies: true, why: "a medium exists that something could write to" }
          : { applies: false, why: "no medium registered (medium)" };
      default:
        return { applies: true, why: "" };
    }
  };

  // ---- assemble -------------------------------------------------------------
  const states: SlotState[] = SLOTS.map((slot) => {
    if (owed && !owed.includes(slot.id)) {
      return { slot, status: "n/a" as const, detail: "the project contract does not ask for this one" };
    }
    const cond = applies(slot);
    if (!cond.applies) return { slot, status: "n/a" as const, detail: cond.why };

    const explicit = tagged.get(slot.id);
    if (explicit && explicit.length > 0) {
      // free-ram's method marker is the one place where a claim is not automatically an answer.
      if (slot.id === "free-ram") {
        const byRun = findings.some((f) =>
          (f.tags ?? []).some((t) => slotOfTag(t) === "free-ram") && (f.tags ?? []).some((t) => /^method:run$/i.test(t)));
        return byRun
          ? { slot, status: "filled", detail: `${explicit[0]}, a run saw no write (reads are not checked by a run)` }
          : { slot, status: "hypothesis", detail: `${explicit[0]}, read-derived — no run has watched the range for writes` };
      }
      // writable-space is free-ram's twin one level out, and for the same reason: the claim is only
      // worth as much as the instrument behind it. A free list read off the BAM is a
      // hypothesis on any medium and a falsehood on a track/sector-addressed one, so
      // only a walk of the chains settles it.
      if (slot.id === "writable-space") {
        const byChains = findings.some((f) =>
          (f.tags ?? []).some((t) => slotOfTag(t) === "writable-space") && (f.tags ?? []).some((t) => /^method:chains$/i.test(t)));
        return byChains
          ? { slot, status: "filled", detail: `${explicit[0]}, established by walking the chains` }
          : { slot, status: "hypothesis", detail: `${explicit[0]} — not established by walking the chains; a BAM free list does not describe occupancy` };
      }
      // runtime-count says what the list actually READ out of it. The count decides whether
      // four other slots apply, and it used to be invisible: a claim that parsed
      // as nothing looked identical to one that parsed as five.
      if (slot.id === "runtime-count") {
        const how = runtimeCount === undefined
          ? "no count could be read — pass count=N to slot_record so runtime-linkage is decided by arithmetic"
          : taggedRuntimeCount(runtimeClaim?.tags) !== undefined
            ? `count ${runtimeCount} (recorded as a field)`
            : `count ${runtimeCount} (read from the wording)`;
        return { slot, status: "filled", detail: `${explicit.join(", ")} — ${how}` };
      }
      return { slot, status: "filled", detail: explicit.join(", ") };
    }

    const d = derived.get(slot.id);
    if (d) return { slot, status: "filled", detail: d };

    if (slot.id === "coverage") {
      return {
        slot, status: "empty",
        detail: coverage.total === 0
          ? "nothing measurable is registered yet"
          : `${(coverage.ratio * 100).toFixed(1)} % of ${coverage.total} bytes covered, threshold ${(threshold * 100).toFixed(0)} %`,
      };
    }
    return { slot, status: "empty", detail: `no record tagged slot:${slot.id}` };
  });

  const naming: NamedReport = {
    named: memberNodes - machineNamed,
    members: memberNodes,
    ratio: memberNodes === 0 ? 0 : (memberNodes - machineNamed) / memberNodes,
    machineNamed,
    ...(contractPresent && contract.deliver?.namedRatio !== undefined ? { asked: contract.deliver.namedRatio } : {}),
  };

  return {
    states,
    naming,
    records: findings.length + entities.length + routines.length,
    missing: states.filter((s) => s.status === "empty" || s.status === "hypothesis"),
    coverage,
    ...(scope
      ? { scope: {
          entries: scope.entries,
          pulledIn: scope.pulledIn,
          unresolved: scope.unresolved,
          outOfScope: [...setAside.values()].sort((x, y) => x.owner.localeCompare(y.owner)),
        } }
      : {}),
  };
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

/**
 * The count runtime-count states, taken from the RECORD when it is there.
 *
 * `slot_record(slot: "runtime-count", count: N)` writes `count:N`. That is the answer to
 * "parse the answer properly or stop gating on prose": the number stops being a
 * thing a regex has to find in a sentence.
 */
function taggedRuntimeCount(tags: readonly string[] | undefined): number | undefined {
  for (const t of tags ?? []) {
    const m = /^count:(\d+)$/i.exec(t);
    if (m) return Number(m[1]);
  }
  return undefined;
}

/**
 * The count a sentence states, when no field carries one.
 *
 * The first cut demanded the number IMMEDIATELY before the word "runtime", so
 * both of these were unreadable and runtime-linkage through modules stayed permanently n/a:
 *
 *   "Two permanently resident images and twelve swappable windows"
 *   "4 resident runtimes and 14 swappable windows"
 *
 * — the first says nothing about "runtimes" at all and the second puts a word
 * between the number and the noun. A resident IMAGE is what runtime-count asks about; it
 * says so in its own question. So the noun set is the question's and up to three
 * words may sit in between.
 *
 * It refuses rather than guesses when the sentence carries two different counts
 * on the same noun ("one resident image per phase, five in all"), because a
 * wrong number here silently decides whether four other slots apply.
 */
function parseRuntimeCount(text: string): number | undefined {
  const noun = "(?:runtime(?:\\s+image)?s?|resident\\s+images?|resident\\s+programs?|images?|residents?)";
  const num = "(\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)";
  const re = new RegExp(`\\b${num}\\b((?:\\s+[A-Za-z-]+){0,3}?)\\s+${noun}\\b`, "gi");
  const seen: number[] = [];
  for (const m of text.matchAll(re)) {
    const raw = m[1]!.toLowerCase();
    const n = /^\d+$/.test(raw) ? Number(raw) : NUMBER_WORDS[raw];
    if (n !== undefined && !seen.includes(n)) seen.push(n);
  }
  if (seen.length === 1) return seen[0];
  return undefined;   // none found, or the sentence states two different ones
}

/** The measured coverage, one line. `project_slots` and `contract_show` both print this one. */
export function formatCoverageLine(r: SlotReport): string {
  return `Coverage: ${r.coverage.covered} / ${r.coverage.total} bytes = ${(r.coverage.ratio * 100).toFixed(1)} % (threshold ${(r.coverage.threshold * 100).toFixed(0)} %)`;
}

/**
 * The measured named ratio over the same owners the `namedRatio` promise counts (both read
 * `slotReport().naming`, which is already the in-scope set when the contract states a
 * scope). Printed whether or not the promise holds; nothing when there is nothing to name.
 */
export function formatNamed(r: SlotReport): string[] {
  const n = r.naming;
  if (n.members === 0) return [];
  return [
    `Named: ${n.named} / ${n.members} meaning-bearing nodes = ${(n.ratio * 100).toFixed(1)} % carry a human name`
      + (n.asked !== undefined ? ` (contract asks >= ${(n.asked * 100).toFixed(0)} %)` : ""),
    ...(n.machineNamed > 0 ? [`  not counted: ${n.machineNamed} carry only a machine name`] : []),
  ];
}

export function formatSlotReport(r: SlotReport): string {
  const mark = (s: SlotStatus) => s === "filled" ? "✓" : s === "hypothesis" ? "~" : s === "n/a" ? "·" : "✗";
  const lines = r.states.map((s) =>
    `${mark(s.status)} ${s.slot.id.padEnd(19)} ${s.detail}`);
  const req = r.states.filter((s) => s.status !== "n/a").length;
  const done = r.states.filter((s) => s.status === "filled").length;
  const na = r.states.length - req;
  // The header states its own arithmetic. "1/12 filled, 11 open" on one run and
  // "10/14 filled, 4 open" on the next, over the same list of 15, read as a
  // contradiction: the denominator MOVES as conditional slots become applicable, and
  // nothing said so.
  const header = `Slots: ${done}/${req} filled, ${r.missing.length} open`
    + (na > 0 ? `, ${na} not applicable (· below) — ${r.states.length} defined in all` : ` — ${r.states.length} defined in all`);
  return [
    header,
    "",
    ...lines,
    "",
    r.coverage.total > 0
      ? formatCoverageLine(r)
        + `\n  counted: bytes in a range that says what they ARE — a classification, or a human name`
        + (r.coverage.declaredUnknown > 0 ? `\n  not counted: ${r.coverage.declaredUnknown} byte(s) in ranges declared \`unknown\` — honest, and worth nothing here; classify them or name them` : "")
        + (r.coverage.machineOnly > 0 ? `\n  not counted: ${r.coverage.machineOnly} byte(s) in ranges carrying only a machine name (unknown_3E00, W0801) and no classification — naming them is what moves this number` : "")
        + `\n  denominator: ${r.coverage.artifacts} distinct loadable artifact(s)`
        + (r.coverage.duplicates > 0 ? `, ${r.coverage.duplicates} further cop${r.coverage.duplicates === 1 ? "y" : "ies"} of content already counted left out` : "")
      : "Coverage: nothing measurable registered yet",
    ...formatNamed(r),
    ...formatScope(r.scope),
    ...(r.coverage.missing?.length ? [`  missing on disk (registered, no file, not counted): ${r.coverage.missing.join(", ")}`] : []),
    ...(r.coverage.unmeasured.length ? [`  unmeasured (no addressRange, no fileSize): ${r.coverage.unmeasured.join(", ")}`] : []),
  ].join("\n");
}
