/**
 * D71 (1571) disk image parser — Spec 924 D8.
 *
 * 70 tracks: side 1 is tracks 1-35, side 2 is tracks 36-70 with the 1541 zone table repeated
 * (track 36 = 21 sectors like track 1). Sectors lie in track order, so a file may run on from
 * track 35 into 36. The directory is the 1541's (18/1), the header and side 1's BAM are 18/0,
 * side 2's bitmaps are 53/0 (its free counts sit in 18/0 at $DD-$FF).
 */

import {
  D71_LAYOUT,
  D71_TRACKS,
  d71BlocksFree,
  type DiskDirectory,
  type DiskFileEntry,
  type DiskImage,
  type DiskSystemSector,
  type SectorChainWalk,
  d71SectorsPerTrack,
  d71SystemSectors,
  extractFileFromChain,
  parseDirectory,
  walkFileSectorChain,
} from "./base.js";

const D71_SECTORS = 1366;
const D71_SIZE = D71_SECTORS * 256; // 349696
const D71_SIZE_ERRORS = D71_SIZE + D71_SECTORS; // 351062

export class D71Parser implements DiskImage {
  private readonly data: Uint8Array;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  /** A D71 is its size; the BAM only decides whether a DOS directory is read. */
  static isD71(data: Uint8Array): boolean {
    return data.length === D71_SIZE || data.length === D71_SIZE_ERRORS;
  }

  private static getOffset(track: number, sector: number): number {
    const per = d71SectorsPerTrack(track);
    if (per === 0 || sector < 0 || sector >= per) return -1;
    let offset = 0;
    for (let t = 1; t < track; t += 1) offset += d71SectorsPerTrack(t) * 256;
    return offset + sector * 256;
  }

  getSector(track: number, sector: number): Uint8Array | null {
    const offset = D71Parser.getOffset(track, sector);
    if (offset < 0 || offset + 256 > this.data.length) return null;
    return this.data.slice(offset, offset + 256);
  }

  getDirectory(): DiskDirectory {
    const read = (t: number, s: number) => this.getSector(t, s);
    const blocksFree = d71BlocksFree(read);
    return { ...parseDirectory(read, D71_LAYOUT), ...(blocksFree === undefined ? {} : { blocksFree }) };
  }

  extractFile(entry: DiskFileEntry, stripLoadAddress = false): Uint8Array | null {
    return extractFileFromChain((t, s) => this.getSector(t, s), entry, stripLoadAddress);
  }

  walkFile(entry: DiskFileEntry): SectorChainWalk {
    return walkFileSectorChain((t, s) => this.getSector(t, s), entry);
  }

  getTrackCount(): number {
    return D71_TRACKS;
  }

  sectorsPerTrack(track: number): number {
    return d71SectorsPerTrack(track);
  }

  allocationTracks(): number {
    return D71_TRACKS;
  }

  systemSectors(): DiskSystemSector[] {
    return d71SystemSectors();
  }
}
