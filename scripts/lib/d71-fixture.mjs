// A minimal 1571 image and its G71, built here so a test carries no medium it did not make.
// 70 tracks, side 2 (36-70) repeating the 1541 zone table; header + side-1 BAM at 18/0, directory
// from 18/1, side-2 bitmaps at 53/0. Layout read from VICE (vdrive-bam.c, diskconstants.h) and
// checked against `c1541` in scripts/smoke-924-d71.mjs.

import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const sectorsOf = (track) => {
  const t = track > 35 ? track - 35 : track;
  return t <= 17 ? 21 : t <= 24 ? 19 : t <= 30 ? 18 : 17;
};
export const TRACKS = 70;
const off = (track, sector) => {
  let o = 0;
  for (let t = 1; t < track; t++) o += sectorsOf(t) * 256;
  return o + sector * 256;
};
export const d71Offset = (track, sector) => off(track, sector);
export const D71_SIZE = 349696;
const petscii = (s, len) => {
  const out = new Uint8Array(len).fill(0xa0);
  for (let i = 0; i < Math.min(s.length, len); i++) out[i] = s.toUpperCase().charCodeAt(i);
  return out;
};

export class D71Image {
  constructor({ diskName = "C64RE TEST", id = "RE" } = {}) {
    this.img = new Uint8Array(D71_SIZE);
    this.diskName = diskName;
    this.id = id;
    this.used = new Set(); // "t/s"
    this.dirSectors = [[18, 1]];
    this.dirCount = 0;
    this.reserve(18, 0);
    this.reserve(18, 1);
    this.reserve(53, 0);
    for (let s = 0; s < sectorsOf(53); s++) this.reserve(53, s); // side 2 mirrors track 18: reserved
    this.img.set([0, 0xff], off(18, 1));
  }

  reserve(t, s) { this.used.add(`${t}/${s}`); }

  /** Raw bytes into a sector from byte 0, marking it used. */
  put(track, sector, bytes) { this.img.set(bytes, off(track, sector)); this.reserve(track, sector); return this; }

  /**
   * `bytes` as a chain from track/sector, one sector after the other in track order, so it runs on
   * from track 35 into 36 when it is long enough. Returns the cells.
   */
  chain(track, sector, bytes) {
    const cells = [];
    let t = track, s = sector;
    for (let at = 0; ; at += 254) {
      cells.push([t, s]);
      this.reserve(t, s);
      let nt = t, ns = s + 1;
      if (ns >= sectorsOf(t)) { ns = 0; nt += 1; }
      if (nt === 18) { nt = 19; ns = 0; }
      if (nt === 53) { nt = 54; ns = 0; }
      const piece = bytes.subarray(at, at + 254);
      const last = at + 254 >= bytes.length;
      this.img.set(last ? [0, piece.length + 1] : [nt, ns], off(t, s));
      this.img.set(piece, off(t, s) + 2);
      if (last) break;
      t = nt; s = ns;
    }
    return cells;
  }

  /** A directory entry (slot n, 8 per sector from 18/1; more sectors are chained on 18/4, 18/7, …). */
  entry(type, track, sector, name, size) {
    const n = this.dirCount++;
    const sec = Math.floor(n / 8);
    while (this.dirSectors.length <= sec) {
      const prev = this.dirSectors[this.dirSectors.length - 1];
      const next = [18, prev[1] + 3];
      this.img.set([18, next[1]], off(18, prev[1]));
      this.dirSectors.push(next);
      this.img.set([0, 0xff], off(18, next[1]));
      this.reserve(18, next[1]);
    }
    const [dt, ds] = this.dirSectors[sec];
    const o = off(dt, ds) + (n % 8) * 32;
    this.img.set([type, track, sector], o + 2);
    this.img.set(petscii(name, 16), o + 5);
    this.img.set([size & 0xff, size >> 8], o + 30);
  }

  /** A PRG whose chain starts at track/sector, listed in the directory. */
  addFile(name, bytes, track, sector) {
    const cells = this.chain(track, sector, bytes);
    this.entry(0x82, track, sector, name, cells.length);
    return cells;
  }

  /** Header and both BAMs from the sectors used so far; call last. Returns the image. */
  finish() {
    const h = off(18, 0);
    this.img.set([18, 1, 0x41, 0x80], h);
    this.img.set(petscii(this.diskName, 16), h + 0x90);
    this.img.set([0xa0, 0xa0, this.id.charCodeAt(0), this.id.charCodeAt(1), 0xa0, 0x32, 0x41, 0xa0, 0xa0, 0xa0, 0xa0], h + 0x90 + 16);
    const b2 = off(53, 0);
    for (let track = 1; track <= TRACKS; track++) {
      let bits = 0, free = 0;
      for (let s = 0; s < sectorsOf(track); s++) {
        if (!this.used.has(`${track}/${s}`)) { bits |= 1 << s; free++; }
      }
      const three = [bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff];
      if (track <= 35) {
        this.img.set([free, ...three], h + 4 + (track - 1) * 4);
      } else {
        this.img[h + 0xdd + (track - 36)] = free;
        this.img.set(three, b2 + (track - 36) * 3);
      }
    }
    return this.img;
  }
}

/** A D71 with one PRG at 1/0. `prg` at most 254 bytes. */
export function d71WithPrg(name, prg, opts) {
  const im = new D71Image(opts);
  im.addFile(name, prg, 1, 0);
  return im.finish();
}

// ---- G71 ---------------------------------------------------------------------------------------
const MAX_TRACK = 7928;
const CAPACITY = [6250, 6666, 7142, 7692]; // by zone, 17 / 18 / 19 / 21 sectors
const zoneOf = (track) => { const n = sectorsOf(track); return n === 21 ? 3 : n === 19 ? 2 : n === 18 ? 1 : 0; };

/**
 * A G71 from a D71: both sides GCR-encoded into 168 half-track slots, side 1 from slot 0 and
 * side 2 from slot 84 (VICE's DRIVE_HALFTRACKS_1571). Headers carry the track number 1-70, as VICE
 * writes them; `sideTwoFromOne` numbers side 2 from 1 again (a disk formatted one side at a time).
 */
export async function g71FromD71(d71, { id1 = 0x52, id2 = 0x45, sideTwoFromOne = false } = {}) {
  const { encodeSectorGCR } = await import(pathToFileURL(join(ROOT, "dist/disk/gcr-encode.js")).href);
  const SLOTS = 168;
  const headerSize = 12 + SLOTS * 4 * 2;
  const tracks = [];
  for (let track = 1; track <= TRACKS; track++) {
    const cap = CAPACITY[zoneOf(track)];
    const n = sectorsOf(track);
    const tail = Math.max(8, Math.floor(cap / n) - (5 + 10 + 9 + 5 + 325));
    const buf = new Uint8Array(cap).fill(0x55);
    let p = 0;
    for (let s = 0; s < n; s++) {
      const data = d71.subarray(off(track, s), off(track, s) + 256);
      const gcr = encodeSectorGCR(sideTwoFromOne && track > 35 ? track - 35 : track, s, id1, id2, data, tail);
      const room = cap - p;
      buf.set(gcr.length <= room ? gcr : gcr.subarray(0, room), p);
      p += Math.min(gcr.length, room);
    }
    tracks.push({ track, buf });
  }
  const out = new Uint8Array(headerSize + tracks.length * (2 + MAX_TRACK));
  out.set([0x47, 0x43, 0x52, 0x2d, 0x31, 0x35, 0x37, 0x31], 0); // GCR-1571
  out[9] = SLOTS;
  out[10] = MAX_TRACK & 0xff; out[11] = MAX_TRACK >> 8;
  let at = headerSize;
  for (const { track, buf } of tracks) {
    const slot = track <= 35 ? (track - 1) * 2 : 84 + (track - 36) * 2;
    const dv = new DataView(out.buffer);
    dv.setUint32(12 + slot * 4, at, true);
    dv.setUint32(12 + SLOTS * 4 + slot * 4, zoneOf(track), true);
    out[at] = buf.length & 0xff; out[at + 1] = buf.length >> 8;
    out.set(buf, at + 2);
    at += 2 + MAX_TRACK;
  }
  return out;
}
