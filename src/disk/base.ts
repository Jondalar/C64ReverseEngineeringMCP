/**
 * Base interfaces and utilities for disk image parsers.
 */

export interface DiskFileEntry {
  name: string;
  type: "PRG" | "SEQ" | "DEL" | "USR" | "REL" | "CBM";
  size: number;
  track: number;
  sector: number;
  /** Set ONLY when the file's first two bytes can actually be a load address for a
   *  file of this length — see `loadAddressRejection`. Absent means "not asserted",
   *  not "zero". */
  loadAddress?: number;
  /** Why `loadAddress` is absent although the entry is a PRG: the first two bytes
   *  and the reason they cannot be an address. Spec 832 D2. */
  loadAddressNote?: string;
}

export interface DiskDirectory {
  name: string;
  id: string;
  files: DiskFileEntry[];
  /** Set when the disk carries no DOS directory: what 18/0 holds instead. The blocks stay readable. */
  noDos?: string;
  /** The DOS version bytes of the header ("3D" on a 1581). Absent on a 1541 image: the
   *  parser reads none there. */
  dosType?: string;
  /** Free blocks the way the DOS counts them (its BAM free counts, the directory track and a
   *  1571's track 53 left out). Read only where the image has a layout that says so: a D71/G71. */
  blocksFree?: number;
}

/** A sector the DOS itself owns (header, BAM, directory), with who owns it. */
export interface DiskSystemSector {
  track: number;
  sector: number;
  owner: string;
  detail?: string;
}

export interface DiskImage {
  getDirectory(): DiskDirectory;
  extractFile(entry: DiskFileEntry, stripLoadAddress?: boolean): Uint8Array | null;
  getSector(track: number, sector: number): Uint8Array | null;
  /** Physical number of (full) tracks in the image — 35/40 for D64, up to 42
   *  for extended/protected G64. Used so the UI shows every track, not just the
   *  ones referenced by directory files (BUG-017). */
  getTrackCount(): number;
  /** Sectors on `track` — the image's own geometry, not a global table (Spec 921 D1). */
  sectorsPerTrack(track: number): number;
  /** Tracks the sector allocation accounts for: the standard disk (35 on a 1541, 70 on a 1571, 80 on a
   *  1581), not the extended tracks a protected image may add. */
  allocationTracks(): number;
  /** The sectors DOS itself claims on this image: header, BAM, directory. */
  systemSectors(): DiskSystemSector[];
  /** The blocks a directory entry occupies, with how the walk ended. A chain on every image
   *  but a 1581 CBM partition, which is a contiguous range. */
  walkFile(entry: DiskFileEntry): SectorChainWalk;
}

/** The 1541 answer to `DiskImage.systemSectors`: the BAM at 18/0, the rest of track 18 is directory. */
export function d64SystemSectors(sectorsPerTrack: (track: number) => number): DiskSystemSector[] {
  const out: DiskSystemSector[] = [];
  for (let sector = 0; sector < sectorsPerTrack(18); sector += 1) {
    out.push(sector === 0
      ? { track: 18, sector, owner: "BAM" }
      : { track: 18, sector, owner: "DOS directory", detail: `T18/S${sector}` });
  }
  return out;
}

export interface DiskFileSectorLink {
  index: number;
  track: number;
  sector: number;
  nextTrack: number;
  nextSector: number;
  bytesUsed: number;
  isLast: boolean;
}

/**
 * How a file's block chain ENDED — the difference between "these are the sectors the
 * file occupies" and "these are the sectors we could reach before the walk gave up".
 *
 * Only `complete` licenses a caller to present the walked links as the file's extent.
 * Everything else is a PREFIX, and a manifest row built from a prefix without saying so
 * is the Pawn 168/1329 bug: a payload declared as one sector that occupies 254.
 */
export type SectorChainStatus =
  | "complete"              // link track 0 with a byte-count byte a real last sector carries
  | "empty"                 // nothing of the chain could be read — no extent measured
  | "cyclic"                // the links closed a loop back into the chain
  | "unreadable"            // a link pointed at a sector the image cannot deliver
  | "malformed-terminator"; // link track 0, but byte 1 is $00 — never a CBM last sector

export interface SectorChainWalk {
  /** The links actually walked, in chain order. A PREFIX unless `status` is "complete". */
  links: DiskFileSectorLink[];
  status: SectorChainStatus;
  /** What went wrong, for every status but "complete". Present so the caller can put it
   *  on the record instead of publishing a truncated chain in silence. */
  note?: string;
}

export const SECTORS_PER_TRACK: Record<number, number> = {
  1: 21, 2: 21, 3: 21, 4: 21, 5: 21, 6: 21, 7: 21, 8: 21, 9: 21,
  10: 21, 11: 21, 12: 21, 13: 21, 14: 21, 15: 21, 16: 21, 17: 21,
  18: 19, 19: 19, 20: 19, 21: 19, 22: 19, 23: 19, 24: 19,
  25: 18, 26: 18, 27: 18, 28: 18, 29: 18, 30: 18,
  31: 17, 32: 17, 33: 17, 34: 17, 35: 17,
  36: 17, 37: 17, 38: 17, 39: 17, 40: 17,
  41: 17, 42: 17,
};

export const TRACK_SPEED_ZONE: Record<number, number> = {
  ...Object.fromEntries(Array.from({ length: 17 }, (_, i) => [i + 1, 3])),
  ...Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i + 18, 2])),
  ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [i + 25, 1])),
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 31, 0])),
};

export function petToAscii(pet: number): string {
  if (pet >= 0x41 && pet <= 0x5a) return String.fromCharCode(pet + 0x20);
  if (pet >= 0xc1 && pet <= 0xda) return String.fromCharCode(pet - 0x80);
  if (pet >= 0x20 && pet <= 0x7e) return String.fromCharCode(pet);
  return " ";
}

export function extractFilename(bytes: Uint8Array): string {
  let name = "";
  for (let i = 0; i < 16 && i < bytes.length; i++) {
    if (bytes[i] === 0xa0) break;
    name += petToAscii(bytes[i]);
  }
  return name.trim();
}

// Spec 832 D2 — a load address is a HYPOTHESIS about two bytes, not a fact about
// the file. Ultima VI's data files are records that begin $FF,<record id>, so
// reading them as a little-endian address produced $01FF…$CAFF for t001…t202 —
// the record header announced as an address, and with it an end < start range the
// knowledge graph rejects outright.
//
// This predicate does not guess what IS an address; it names what CANNOT be one,
// from what the bytes and the machine can support. Everything it cannot disprove
// stays a load address — a whitelist of "known good" addresses would be exactly
// the invention this defect is about.
export const MIN_C64_LOAD_ADDRESS = 0x0200;
export const TOP_OF_C64_MEMORY = 0xffff;

/**
 * Why the first two bytes of `totalBytes`-long CBM file cannot be its load
 * address — `undefined` when nothing rules them out.
 *
 * @param load       the little-endian value of the first two bytes
 * @param totalBytes the whole extracted file, header bytes included
 */
export function loadAddressRejection(load: number, totalBytes: number): string | undefined {
  // (1) There must be something to load. Two bytes are a header and nothing else;
  //     an address for zero bytes of payload places nothing anywhere, and the
  //     range it produces (start..start-1) is empty by construction.
  const body = totalBytes - 2;
  if (body < 1) {
    return "the file is only the two bytes themselves — no payload to place at any address";
  }
  // (2) The load must fit under the top of memory. The KERNAL LOAD stores through
  //     ($AE) upward one byte at a time and ends at $FFFF; there is no wrap. A file
  //     whose body would run past the top of the address space was never loaded
  //     there — and this is the condition the record files fail hardest, because
  //     $CAFF plus a multi-kilobyte record wraps and yields end < start.
  if (load + body - 1 > TOP_OF_C64_MEMORY) {
    return `$${hex4(load)} + ${body} bytes runs past $FFFF — a load cannot wrap the address space`;
  }
  // (3) Nothing below $0200 is a load target. Zero page holds LOAD's own working
  //     pointers ($AE/$AF is the store pointer it walks, $C3/$C4 the requested
  //     address) and $0000/$0001 is the CPU's port register, not RAM to fill; the
  //     stack page holds the return chain the routine itself needs. A file landing
  //     there would destroy the routine loading it, so no CBM file claims it.
  if (load < MIN_C64_LOAD_ADDRESS) {
    return `$${hex4(load)} is in the zero page / stack page — LOAD's own pointers and return chain live there`;
  }
  return undefined;
}

function hex4(value: number): string {
  return value.toString(16).toUpperCase().padStart(4, "0");
}

/** `maxType` is the highest type the drive's DOS knows: 4 on a 1541 (type 5 is not a 1541 file type
 *  and stays DEL, as before), 5 on a 1581, whose type 5 is a CBM partition. */
export function getFileType(typeByte: number, maxType = 4): DiskFileEntry["type"] {
  const type = typeByte & 0x07;
  switch (type) {
    case 0x01:
      return "SEQ";
    case 0x02:
      return "PRG";
    case 0x03:
      return "USR";
    case 0x04:
      return "REL";
    case 0x05:
      return maxType >= 5 ? "CBM" : "DEL";
    default:
      return "DEL";
  }
}

/**
 * Where a disk keeps its header and directory. The 32-byte directory entry is the same on a
 * 1541 and a 1581; only the places differ (Spec 921 D2).
 */
export interface DirectoryLayout {
  /** Track/sector of the header (disk name, id). */
  header: [number, number];
  /** Where the directory starts when the header's link does not say. */
  firstDir: [number, number];
  /** True: the header's own link bytes are the first directory sector (1581). False: DOS reads
   *  `firstDir` whatever the header says (1541, 18/1). */
  dirFromHeaderLink: boolean;
  /** The track the header's link must name for the disk to count as DOS-formatted; undefined
   *  accepts any valid directory track (a partition's header). */
  expectedLinkTrack?: number;
  /** Header byte that must be `D` (1581 DOS format byte); undefined: not required. */
  dosFormatOffset?: number;
  nameOffset: number;
  idOffset: number;
  dosOffset?: number;
  /** Highest file type an unlinked directory entry may carry and still be believed. */
  maxType: number;
  maxTrack: number;
  sectorsPerTrack: (track: number) => number;
}

export const D64_LAYOUT: DirectoryLayout = {
  header: [18, 0],
  firstDir: [18, 1],
  dirFromHeaderLink: false,
  expectedLinkTrack: 18,
  nameOffset: 0x90,
  idOffset: 0xa2,
  maxType: 4,
  maxTrack: 42,
  sectorsPerTrack: (t) => SECTORS_PER_TRACK[t] ?? 17,
};

/** Tracks of a 1571 image: side 1 is 1-35, side 2 is 36-70. */
export const D71_TRACKS = 70;

/** Sectors on `track` of a 1571 image (0 outside 1-70): side 2 repeats the 1541 zone table, track 36 = track 1. */
export function d71SectorsPerTrack(track: number): number {
  if (track < 1 || track > D71_TRACKS) return 0;
  return SECTORS_PER_TRACK[track > 35 ? track - 35 : track] ?? 0;
}

/** The 1541 layout, with the second side's tracks believed too. The directory is still 18/1. */
export const D71_LAYOUT: DirectoryLayout = {
  ...D64_LAYOUT,
  maxTrack: D71_TRACKS,
  sectorsPerTrack: d71SectorsPerTrack,
};

/** A 1571's "blocks free": the BAM's free counts (18/0 $04+4n for side 1, $DD+(n-36) for side 2), without
 *  tracks 18 and 53. A BAM that does not read gives undefined. */
export function d71BlocksFree(getSector: (t: number, s: number) => Uint8Array | null): number | undefined {
  const bam = getSector(18, 0);
  if (!bam) return undefined;
  let free = 0;
  for (let track = 1; track <= D71_TRACKS; track += 1) {
    if (track === 18 || track === 53) continue;
    free += track <= 35 ? bam[0x04 + (track - 1) * 4]! : bam[0xdd + (track - 36)]!;
  }
  return free;
}

/** Track 53 holds the second side's bitmaps at 53/0 (35 tracks of 3 bytes from byte 0). */
export const D71_BAM2: readonly [number, number] = [53, 0];

/** The 1571 answer to `DiskImage.systemSectors`: a 1541's, plus the second side's BAM at 53/0. */
export function d71SystemSectors(): DiskSystemSector[] {
  return [
    ...d64SystemSectors(d71SectorsPerTrack),
    { track: D71_BAM2[0], sector: D71_BAM2[1], owner: "BAM", detail: "side 2 bitmaps" },
  ];
}

/**
 * Free sectors per track of a 1571 image, from its BAM, as a set of free sector numbers.
 * Side 1: bitmaps at 18/0 $04+4n (track n, count byte then 3 bitmap bytes). Side 2: bitmaps at
 * 53/0, 3 bytes per track from byte 0 (the free counts sit at 18/0 $DD-$FF). A set bit is free.
 */
export function d71FreeSectors(getSector: (t: number, s: number) => Uint8Array | null): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  const bam1 = getSector(18, 0);
  const bam2 = getSector(D71_BAM2[0], D71_BAM2[1]);
  for (let track = 1; track <= D71_TRACKS; track += 1) {
    const bytes = track <= 35
      ? bam1?.subarray(0x04 + (track - 1) * 4 + 1, 0x04 + (track - 1) * 4 + 4)
      : bam2?.subarray((track - 36) * 3, (track - 36) * 3 + 3);
    if (!bytes || bytes.length < 3) continue;
    const bitmap = bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16);
    const free = new Set<number>();
    for (let sector = 0; sector < d71SectorsPerTrack(track); sector += 1) {
      if (bitmap & (1 << sector)) free.add(sector);
    }
    out.set(track, free);
  }
  return out;
}

export function parseDirectory(
  getSector: (t: number, s: number) => Uint8Array | null,
  layout: DirectoryLayout = D64_LAYOUT,
): DiskDirectory {
  const files: DiskFileEntry[] = [];
  const [headerTrack, headerSector] = layout.header;
  const bamSector = getSector(headerTrack, headerSector);
  const where = `${headerTrack}/${headerSector}`;
  if (!bamSector) {
    // Fail-soft: the DOS directory is ONE resolver (KERNAL/1541-DOS/BAM), not the
    // substrate. A non-DOS / custom-framed disk (custom-GCR, own catalog) has no
    // standard BAM at 18/0 — return an EMPTY directory instead of crashing the read.
    // The raw blocks stay readable via getSector; the custom loader (per-project
    // extractor / loader-lens) resolves payloads on top. NEVER throw here.
    return { name: "UNTITLED", id: "", files: [], noDos: `${where} does not decode` };
  }
  // DOS reads the directory from 18/1 whatever 18/0 says, so a bent BAM link does not end the
  // walk. But without the link, 18/1 may be plain data: then only an entry DOS could load
  // counts (a file type, a track and sector that exist), and none at all means a data disk.
  const linkTrackOk = layout.expectedLinkTrack !== undefined
    ? bamSector[0] === layout.expectedLinkTrack
    : bamSector[0] >= 1 && bamSector[0] <= layout.maxTrack;
  const formatOk = layout.dosFormatOffset === undefined || bamSector[layout.dosFormatOffset] === 0x44;
  const noBamLink = !(linkTrackOk && formatOk);
  const plausible = (type: number, t: number, sec: number): boolean =>
    (type & 0x0f) <= layout.maxType && t >= 1 && t <= layout.maxTrack && sec < layout.sectorsPerTrack(t);

  let diskName = "";
  for (let i = 0; i < 16; i++) {
    const byte = bamSector[layout.nameOffset + i];
    if (byte === 0xa0) break;
    diskName += petToAscii(byte);
  }

  const diskId = String.fromCharCode(bamSector[layout.idOffset]) + String.fromCharCode(bamSector[layout.idOffset + 1]);
  const dosType = layout.dosOffset === undefined
    ? undefined
    : String.fromCharCode(bamSector[layout.dosOffset]) + String.fromCharCode(bamSector[layout.dosOffset + 1]);

  let [dirTrack, dirSector] = layout.dirFromHeaderLink && !noBamLink
    ? [bamSector[0], bamSector[1]]
    : layout.firstDir;
  // Cycle guard — MUST match extractFileFromChain / traceFileSectorChain. A
  // protected/custom disk (e.g. Hewson Cybernoid) can have a self-referencing or
  // looping directory T/S chain (sector[0]/[1] points back into the chain).
  // Without this the while-loop follows it forever and files.push() grows the
  // heap until the process OOM-ABORTS — an uncatchable crash. inspect_disk reads
  // this via getDirectory, so a single bad G64 tore down the whole MCP stdio
  // server (all tools "Connection closed"). Break on a revisited sector.
  const visited = new Set<string>();

  while (dirTrack !== 0) {
    const key = `${dirTrack}:${dirSector}`;
    if (visited.has(key)) break;
    visited.add(key);

    const sector = getSector(dirTrack, dirSector);
    if (!sector) break;

    for (let i = 0; i < 8; i++) {
      const offset = i * 32;
      const typeByte = sector[offset + 2];
      if ((typeByte & 0x80) === 0) continue;

      const fileTrack = sector[offset + 3];
      const fileSector = sector[offset + 4];
      if (fileTrack === 0) continue;
      if (noBamLink && !plausible(typeByte, fileTrack, fileSector)) continue;

      const nameBytes = sector.slice(offset + 5, offset + 21);
      const filename = extractFilename(nameBytes);
      const sizeLow = sector[offset + 0x1e];
      const sizeHigh = sector[offset + 0x1f];
      const sizeSectors = sizeLow | (sizeHigh << 8);

      files.push({
        name: filename,
        type: getFileType(typeByte, layout.maxType),
        size: sizeSectors,
        track: fileTrack,
        sector: fileSector,
      });
    }

    dirTrack = sector[0];
    dirSector = sector[1];
  }

  const dos = dosType === undefined ? {} : { dosType };
  if (noBamLink) {
    const hex = (v: number) => `$${v.toString(16).toUpperCase().padStart(2, "0")}`;
    const link = layout.dosFormatOffset !== undefined && linkTrackOk
      ? `${where} byte $${layout.dosFormatOffset.toString(16).padStart(2, "0")} is not the DOS format byte 'D'`
      : `${where} links ${hex(bamSector[0]!)}/${hex(bamSector[1]!)}, not the directory track`;
    if (files.length === 0) return { name: "UNTITLED", id: "", files: [], noDos: link };
    return { name: diskName || "UNTITLED", id: diskId, files, ...dos, noDos: `${link}; DOS reads ${layout.firstDir[0]}/${layout.firstDir[1]} regardless, and ${files.length} loadable entr${files.length === 1 ? "y is" : "ies are"} there` };
  }
  return {
    name: diskName || "UNTITLED",
    id: diskId,
    files,
    ...dos,
  };
}

/**
 * A CBM partition (type 5): `size` sectors from its T/S, contiguous in track-then-sector
 * order. Not a link chain — the sectors carry data from byte 0. Stops at the image's end.
 */
export function partitionSectors(
  entry: DiskFileEntry,
  geometry: { sectorsPerTrack: (track: number) => number; trackCount: number },
): Array<{ track: number; sector: number }> {
  const out: Array<{ track: number; sector: number }> = [];
  let track = entry.track;
  let sector = entry.sector;
  while (out.length < entry.size && track >= 1 && track <= geometry.trackCount && sector < geometry.sectorsPerTrack(track)) {
    out.push({ track, sector });
    sector += 1;
    if (sector >= geometry.sectorsPerTrack(track)) {
      sector = 0;
      track += 1;
    }
  }
  return out;
}

/** The walk of a partition in the shape of a chain walk: complete when every declared sector exists. */
export function walkPartition(
  getSector: (t: number, s: number) => Uint8Array | null,
  entry: DiskFileEntry,
  geometry: { sectorsPerTrack: (track: number) => number; trackCount: number },
): SectorChainWalk {
  const cells = partitionSectors(entry, geometry);
  const links: DiskFileSectorLink[] = [];
  for (const [index, cell] of cells.entries()) {
    if (!getSector(cell.track, cell.sector)) break;
    const next = cells[index + 1];
    links.push({
      index,
      track: cell.track,
      sector: cell.sector,
      nextTrack: next?.track ?? 0,
      nextSector: next?.sector ?? 0,
      bytesUsed: 256,
      isLast: index === cells.length - 1,
    });
  }
  if (links.length === entry.size && entry.size > 0) return { links, status: "complete" };
  return {
    links,
    status: links.length === 0 ? "empty" : "unreadable",
    note: `partition declares ${entry.size} sector(s) from ${entry.track}/${entry.sector}; ${links.length} lie inside the image — the span is the reachable prefix`,
  };
}

export function extractPartition(
  getSector: (t: number, s: number) => Uint8Array | null,
  entry: DiskFileEntry,
  geometry: { sectorsPerTrack: (track: number) => number; trackCount: number },
): Uint8Array | null {
  const walk = walkPartition(getSector, entry, geometry);
  if (walk.links.length === 0) return null;
  const out = new Uint8Array(walk.links.length * 256);
  walk.links.forEach((link, i) => out.set(getSector(link.track, link.sector)!, i * 256));
  return out;
}

export function extractFileFromChain(
  getSector: (t: number, s: number) => Uint8Array | null,
  entry: DiskFileEntry,
  stripLoadAddress = false,
): Uint8Array | null {
  const chunks: Uint8Array[] = [];
  let track = entry.track;
  let sector = entry.sector;
  let totalBytes = 0;
  // Cycle guard — a malformed or deliberately self-referencing T/S chain
  // (observed on decorative "art" directory entries that point at already-used
  // blocks) must not send us into an infinite loop.
  const visited = new Set<string>();

  while (track !== 0) {
    const key = `${track}:${sector}`;
    if (visited.has(key)) break;
    visited.add(key);

    const sectorData = getSector(track, sector);
    if (!sectorData) break;

    const nextTrack = sectorData[0];
    const nextSector = sectorData[1];

    if (nextTrack === 0) {
      const bytesUsed = nextSector > 0 ? nextSector - 1 : 254;
      chunks.push(sectorData.slice(2, 2 + bytesUsed));
      totalBytes += bytesUsed;
    } else {
      chunks.push(sectorData.slice(2));
      totalBytes += 254;
    }

    track = nextTrack;
    sector = nextSector;
  }

  if (chunks.length === 0) return null;

  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }

  if (entry.type === "PRG" && result.length >= 2) {
    // Spec 832 D2: record the address only when these two bytes can BE one. A
    // record file keeps its bytes and says so in loadAddressNote; the caller sees
    // "no load address", which is the honest answer, instead of $CAFF.
    const load = result[0] | (result[1] << 8);
    const rejection = loadAddressRejection(load, result.length);
    if (rejection === undefined) {
      entry.loadAddress = load;
      entry.loadAddressNote = undefined;
    } else {
      entry.loadAddress = undefined;
      entry.loadAddressNote = `first two bytes $${hex4(load)} are not a load address: ${rejection}`;
    }
    // `stripLoadAddress` stays the CALLER's assertion ("drop the PRG header for
    // me"), not ours — it is unchanged by the verdict above, so no existing
    // caller silently gets different bytes out of this function.
    if (stripLoadAddress) {
      return result.slice(2);
    }
  }

  return result;
}

/**
 * Walk a file's block chain link by link and report HOW it ended.
 *
 * Byte 0/1 of every 256-byte sector are the link to the next one. The last sector of a
 * file links to track 0, and its byte 1 is the offset of the last used byte inside the
 * sector — data starts at offset 2, so that byte is at least 2 and the sector holds
 * `byte1 - 1` data bytes. A link of 00/00 therefore is NOT a terminator, it is an
 * unwritten or mis-decoded sector; the two junk directory entries on Neuromancer side 2
 * end exactly like that, and the old walker reported them as clean 254-byte one-sector
 * files.
 *
 * The walk stops on a revisited sector or an unreadable one rather than looping forever
 * — but it stops LOUDLY: the returned status/note is what a manifest row has to carry so
 * a reachable prefix is never published as a measured extent.
 */
export function walkFileSectorChain(
  getSector: (t: number, s: number) => Uint8Array | null,
  entry: DiskFileEntry,
): SectorChainWalk {
  const links: DiskFileSectorLink[] = [];
  let track = entry.track;
  let sector = entry.sector;
  const visited = new Set<string>();

  const extent = (): string => {
    const declared = Number.isFinite(entry.size) ? `, directory declares ${entry.size} block(s)` : "";
    return `${links.length} sector(s) walked${declared}`;
  };
  const prefixWarning = "the declared spans are the reachable PREFIX, not the file's full extent";

  while (track !== 0) {
    const key = `${track}/${sector}`;
    if (visited.has(key)) {
      return {
        links,
        status: "cyclic",
        note: `block chain does not terminate: the link returns to ${key}, a sector already in this chain (cycle) — ${extent()}; ${prefixWarning}`,
      };
    }
    visited.add(key);

    const sectorData = getSector(track, sector);
    if (!sectorData) {
      return {
        links,
        status: links.length === 0 ? "empty" : "unreadable",
        note: links.length === 0
          ? `block chain could not be walked: its first sector ${key} could not be read from the image — no extent was measured`
          : `block chain does not terminate: sector ${key} could not be read from the image — ${extent()}; ${prefixWarning}`,
      };
    }

    const nextTrack = sectorData[0];
    const nextSector = sectorData[1];
    const isLast = nextTrack === 0;
    const bytesUsed = isLast
      ? (nextSector > 0 ? nextSector - 1 : 254)
      : 254;

    links.push({
      index: links.length,
      track,
      sector,
      nextTrack,
      nextSector,
      bytesUsed,
      isLast,
    });

    if (isLast) {
      if (nextSector === 0) {
        return {
          links,
          status: "malformed-terminator",
          note: `block chain does not end cleanly: sector ${key} links to track 0 but its byte-count byte is $00, which no CBM last sector carries (it holds the offset of the last used byte, >= 2) — the final span's 254 bytes are the sector's full capacity, assumed, not read from a valid terminator (${extent()})`,
        };
      }
      return { links, status: "complete" };
    }

    track = nextTrack;
    sector = nextSector;
  }

  return {
    links,
    status: "empty",
    note: `directory entry has no block chain to walk: it starts at track 0`,
  };
}

/** The walked links only. Prefer `walkFileSectorChain` where the termination verdict
 *  matters — a bare link list cannot tell a complete chain from a truncated one. */
export function traceFileSectorChain(
  getSector: (t: number, s: number) => Uint8Array | null,
  entry: DiskFileEntry,
): DiskFileSectorLink[] {
  return walkFileSectorChain(getSector, entry).links;
}
