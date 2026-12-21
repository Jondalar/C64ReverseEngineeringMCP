/**
 * G64 disk image parser.
 */

import { createHash } from "node:crypto";
import {
  type DiskDirectory,
  type DiskFileEntry,
  type DiskImage,
  type DiskSystemSector,
  type SectorChainWalk,
  SECTORS_PER_TRACK,
  D71_LAYOUT,
  d64SystemSectors,
  d71BlocksFree,
  d71SectorsPerTrack,
  d71SystemSectors,
  extractFileFromChain,
  parseDirectory,
  walkFileSectorChain,
} from "./base.js";
import {
  type DecodedSector,
  type GCRBlockPairInspection,
  type GCRDataStatus,
  type GCRHeaderCandidate,
  type GCRHeaderRejection,
  type GCRReadSectorResult,
  type GCRTrackDecode,
  type GCRTrackInspection,
  type SyncMark,
  decodeGCRTrack,
  decodeGCRTrackDetailed,
  findSectorHeaderLikeVice,
  findAllSyncMarks,
  inspectGCRTrack,
  readSectorLikeVice,
  renderGCRTrackAscii,
  scanSectorHeadersLikeVice,
} from "./gcr.js";

const G64_SIGNATURE = "GCR-1541";
const G71_SIGNATURE = "GCR-1571";

/** A G71 holds both sides: side 1 in half-track slots 0-83, side 2 from slot 84 (VICE's
 *  DRIVE_HALFTRACKS_1571). Side 2 carries tracks 36-70. */
const G71_SIDE2_FIRST_SLOT = 84;
const G71_TRACKS = 70;

const HEADER_SIGNATURE = 0x00;
const HEADER_VERSION = 0x08;
const HEADER_TRACK_COUNT = 0x09;
const HEADER_TRACK_SIZE = 0x0a;
const HEADER_TRACK_OFFSETS = 0x0c;

export interface G64TrackSectorInfo {
  track: number;
  sector: number;
  headerValid: boolean;
  dataValid: boolean;
  dataStatus: GCRDataStatus;
  dataLength: number;
}

/**
 * A header/data pair the GCR ring walk refused to call a sector (Spec 832 D4a):
 * its header did not decode, was not a header block, or failed its checksum.
 * Reported so a disagreement between the two readers is visible, never extracted.
 */
export interface G64RejectedHeaderInfo {
  headerStartBit: number;
  claimsTrack: number;
  claimsSector: number;
  headerId: number;
  checksum: number;
  reason: GCRHeaderRejection;
}

function toRejectedHeaderInfo(walk: GCRTrackDecode): G64RejectedHeaderInfo[] {
  return walk.rejected.map((candidate) => ({
    headerStartBit: candidate.headerStartBit,
    claimsTrack: candidate.header.track,
    claimsSector: candidate.header.sector,
    headerId: candidate.header.headerId,
    checksum: candidate.header.checksum,
    reason: candidate.reason,
  }));
}

export interface G64TrackAnalysis {
  track: number;
  halfTrack: number;
  slotIndex: number;
  rawOffset: number;
  rawLength: number;
  expectedSectorCount?: number;
  speedZoneRaw: number;
  speedZoneValue?: number;
  speedZoneTableOffset?: number;
  sectors: G64TrackSectorInfo[];
  duplicateSectors: number[];
  missingSectors: number[];
  unexpectedSectors: number[];
  invalidHeaderCount: number;
  invalidDataCount: number;
  /** Sectors whose header was fine but which carried no data block at all. */
  missingDataBlockCount: number;
  /** Header/data pairs refused as sectors (Spec 832 D4a). */
  rejectedHeaders: G64RejectedHeaderInfo[];
  /** Header count from the firmware-style scan/search loop, for comparison. */
  viceHeaderCount: number;
}

export interface G64SlotInfo {
  track: number;
  halfTrack: number;
  slotIndex: number;
  rawOffset: number;
  rawLength: number;
  hasData: boolean;
  speedZoneRaw: number;
  speedZoneValue?: number;
  speedZoneTableOffset?: number;
}

export interface G64TrackSyncInfo {
  track: number;
  halfTrack: number;
  slotIndex: number;
  rawLength: number;
  syncCount: number;
  syncs: SyncMark[];
}

export interface G64TrackBlockInspection {
  track: number;
  halfTrack: number;
  slotIndex: number;
  rawLength: number;
  chosenParity: 0 | 1;
  chosenParityScore: number;
  alternativeParityScore: number;
  asciiMap: string;
  pairs: GCRBlockPairInspection[];
}

export interface G64ViceStyleSectorRead {
  track: number;
  halfTrack: number;
  slotIndex: number;
  sector: number;
  result: GCRReadSectorResult;
}

export interface G64LutReference {
  track: number;
  sector?: number;
  offset?: number;
  label?: string;
  sourceLine: string;
}

interface G64TrackFingerprint {
  track: number;
  halfTrack: number;
  slotIndex: number;
  rawHash: string;
  decodedHash?: string;
  fillSignature?: string;
  analysis: G64TrackAnalysis;
}

function hashBytes(data: Uint8Array): string {
  return createHash("sha1").update(data).digest("hex");
}

function hashDecodedSectors(sectors: DecodedSector[]): string | undefined {
  if (!sectors.length) {
    return undefined;
  }
  const hash = createHash("sha1");
  const sorted = [...sectors].sort((left, right) => left.sector - right.sector);
  for (const sector of sorted) {
    hash.update(Uint8Array.from([sector.track & 0xff, sector.sector & 0xff, sector.headerValid ? 1 : 0, sector.dataValid ? 1 : 0]));
    hash.update(sector.data);
  }
  return hash.digest("hex");
}

function detectFillSignature(sectors: DecodedSector[]): string | undefined {
  if (!sectors.length) {
    return undefined;
  }
  const valid = sectors.filter((sector) => sector.data.length === 256);
  if (!valid.length) {
    return undefined;
  }
  const previewLength = 4;
  const preview = valid[0]!.data.slice(0, previewLength);
  if (!valid.every((sector) => sector.data.slice(0, previewLength).every((byte, index) => byte === preview[index]!))) {
    return undefined;
  }
  const fillerLike = valid.every((sector) => {
    const distinct = new Set(sector.data);
    if (distinct.size > 4) {
      return false;
    }
    const frequency = new Map<number, number>();
    for (const byte of sector.data) {
      frequency.set(byte, (frequency.get(byte) ?? 0) + 1);
    }
    const dominant = [...frequency.values()].sort((left, right) => right - left)[0] ?? 0;
    return dominant >= 240;
  });
  if (!fillerLike) {
    return undefined;
  }
  const previewText = [...valid[0]!.data.slice(0, 8)]
    .map((byte) => `$${byte.toString(16).toUpperCase().padStart(2, "0")}`)
    .join(" ");
  return `${previewText}${valid[0]!.data.length > previewLength ? " ..." : ""}`;
}

export class G64Parser implements DiskImage {
  private readonly data: Uint8Array;
  private version = 0;
  private g71 = false;
  private trackCount = 0;
  private maxTrackSize = 0;
  private readonly trackOffsets: number[] = [];
  private readonly speedZoneOffsets: number[] = [];
  private readonly sectorCache = new Map<string, Uint8Array | null>();

  constructor(data: Uint8Array) {
    this.data = data;
    this.parseHeader();
  }

  static isG64(data: Uint8Array): boolean {
    if (data.length < 12) return false;
    const sig = String.fromCharCode(...data.slice(0, 8));
    return sig === G64_SIGNATURE || sig === G71_SIGNATURE;
  }

  private parseHeader(): void {
    const sig = String.fromCharCode(...this.data.slice(HEADER_SIGNATURE, HEADER_SIGNATURE + 8));
    if (sig !== G64_SIGNATURE && sig !== G71_SIGNATURE) {
      throw new Error(`Invalid G64 signature: ${sig}`);
    }

    this.g71 = sig === G71_SIGNATURE;
    this.version = this.data[HEADER_VERSION];
    this.trackCount = this.data[HEADER_TRACK_COUNT];
    this.maxTrackSize = this.data[HEADER_TRACK_SIZE] | (this.data[HEADER_TRACK_SIZE + 1] << 8);

    for (let i = 0; i < this.trackCount; i++) {
      const offsetPos = HEADER_TRACK_OFFSETS + i * 4;
      const offset = this.data[offsetPos]
        | (this.data[offsetPos + 1] << 8)
        | (this.data[offsetPos + 2] << 16)
        | (this.data[offsetPos + 3] << 24);
      this.trackOffsets.push(offset >>> 0);
    }

    const speedZoneStart = HEADER_TRACK_OFFSETS + this.trackCount * 4;
    for (let i = 0; i < this.trackCount; i++) {
      const offsetPos = speedZoneStart + i * 4;
      const offset = this.data[offsetPos]
        | (this.data[offsetPos + 1] << 8)
        | (this.data[offsetPos + 2] << 16)
        | (this.data[offsetPos + 3] << 24);
      this.speedZoneOffsets.push(offset >>> 0);
    }
  }

  private trackToSlotIndex(trackNum: number): number {
    // A G71's second side (tracks 36-70) starts at slot 84, not at the half-track after 35.
    const slotIndex = this.g71 && trackNum >= 36 && trackNum < G71_TRACKS + 1
      ? G71_SIDE2_FIRST_SLOT + Math.round((trackNum - 36) * 2)
      : Math.round((trackNum - 1) * 2);
    const normalizedTrack = this.slotIndexToTrack(slotIndex);
    if (Math.abs(normalizedTrack - trackNum) > 0.001) {
      throw new Error(`G64 track must be specified in 0.5 increments (for example 18 or 18.5). Received: ${trackNum}`);
    }
    if (slotIndex < 0 || slotIndex >= this.trackOffsets.length) {
      throw new Error(`Track ${trackNum} is outside the G64 image range.`);
    }
    return slotIndex;
  }

  private slotIndexToTrack(slotIndex: number): number {
    if (this.g71 && slotIndex >= G71_SIDE2_FIRST_SLOT) return 36 + ((slotIndex - G71_SIDE2_FIRST_SLOT) / 2);
    return 1 + (slotIndex / 2);
  }

  private slotIndexToHalfTrack(slotIndex: number): number {
    return slotIndex + 2;
  }

  private resolveSpeedZone(slotIndex: number): {
    raw: number;
    value?: number;
    tableOffset?: number;
  } {
    const raw = this.speedZoneOffsets[slotIndex] ?? 0;
    if (raw <= 3) {
      return { raw, value: raw };
    }
    if (raw + 1 <= this.data.length) {
      return {
        raw,
        value: this.data[raw],
        tableOffset: raw,
      };
    }
    return { raw };
  }

  private getRawTrackBySlotIndex(slotIndex: number): Uint8Array | null {
    const offset = this.trackOffsets[slotIndex];
    if (offset === 0) {
      return null;
    }

    const actualSize = this.data[offset] | (this.data[offset + 1] << 8);
    if (offset + 2 + actualSize > this.data.length) {
      return null;
    }

    return this.data.slice(offset + 2, offset + 2 + actualSize);
  }

  private getRawTrack(trackNum: number): Uint8Array | null {
    return this.getRawTrackBySlotIndex(this.trackToSlotIndex(trackNum));
  }

  // Spec 062 Sprint 62: public accessor for the drive emulator's
  // track-buffer needs the raw GCR byte stream. Returns a copy
  // (callers may mutate without corrupting the parser's internal data).
  getRawTrackBytes(trackNum: number): Uint8Array | null {
    const raw = this.getRawTrack(trackNum);
    return raw ? new Uint8Array(raw) : null;
  }

  // Spec 062 Sprint 62: returns the original underlying file bytes
  // (read-only — used by session-persist.ts to clone the image and
  // splice in modified tracks).
  getRawImageBytes(): Uint8Array {
    return this.data;
  }

  // Spec 062 Sprint 62: writes modified track bytes back into a copy
  // of the image. Caller passes the modified buffer per track. Returns
  // the new image bytes (length unchanged; buffer copied + spliced).
  buildModifiedImage(modifiedTracks: Map<number, Uint8Array>): Uint8Array {
    const out = new Uint8Array(this.data.length);
    out.set(this.data);
    for (const [trackNum, bytes] of modifiedTracks) {
      const slotIndex = this.trackToSlotIndex(trackNum);
      const offset = this.trackOffsets[slotIndex]!;
      if (offset === 0) continue;
      const actualSize = out[offset]! | (out[offset + 1]! << 8);
      const writeLen = Math.min(bytes.length, actualSize);
      out.set(bytes.slice(0, writeLen), offset + 2);
    }
    return out;
  }

  // (track count exposed via existing getTrackCount further down)

  private decodeTrack(trackNum: number): DecodedSector[] {
    const trackData = this.getRawTrack(trackNum);
    return trackData ? decodeGCRTrack(trackData) : [];
  }

  /** Sectors plus the pairs that were refused, plus the other reader's count. */
  private decodeTrackDetailed(trackNum: number): GCRTrackDecode {
    const trackData = this.getRawTrack(trackNum);
    return trackData
      ? decodeGCRTrackDetailed(trackData)
      : { sectors: [], rejected: [], viceHeaderCount: 0 };
  }

  getTrackAnalysis(trackNum: number): G64TrackAnalysis | null {
    const slotIndex = this.trackToSlotIndex(trackNum);
    const rawOffset = this.trackOffsets[slotIndex];
    if (rawOffset === 0) {
      return null;
    }

    const trackData = this.getRawTrack(trackNum);
    if (!trackData) {
      return null;
    }

    const walk = decodeGCRTrackDetailed(trackData);
    const decoded = walk.sectors;
    const expectedSectorCount = Number.isInteger(trackNum)
      ? this.sectorsPerTrack(Math.floor(trackNum))
      : undefined;
    const speedZone = this.resolveSpeedZone(slotIndex);
    const sectorCounts = new Map<number, number>();
    const sectors: G64TrackSectorInfo[] = decoded.map((sector) => {
      sectorCounts.set(sector.sector, (sectorCounts.get(sector.sector) ?? 0) + 1);
      return {
        track: sector.track,
        sector: sector.sector,
        headerValid: sector.headerValid,
        dataValid: sector.dataValid,
        dataStatus: sector.dataStatus,
        dataLength: sector.data.length,
      };
    });

    const duplicateSectors = [...sectorCounts.entries()]
      .filter(([, count]) => count > 1)
      .map(([sector]) => sector)
      .sort((left, right) => left - right);

    const presentSectors = new Set(decoded.map((sector) => sector.sector));
    const missingSectors = expectedSectorCount === undefined
      ? []
      : Array.from({ length: expectedSectorCount }, (_, index) => index)
        .filter((sector) => !presentSectors.has(sector));

    const unexpectedSectors = expectedSectorCount === undefined
      ? []
      : [...presentSectors]
        .filter((sector) => sector < 0 || sector >= expectedSectorCount)
        .sort((left, right) => left - right);

    return {
      track: trackNum,
      halfTrack: this.slotIndexToHalfTrack(slotIndex),
      slotIndex,
      rawOffset,
      rawLength: trackData.length,
      expectedSectorCount,
      speedZoneRaw: speedZone.raw,
      speedZoneValue: speedZone.value,
      speedZoneTableOffset: speedZone.tableOffset,
      sectors,
      duplicateSectors,
      missingSectors,
      unexpectedSectors,
      // Spec 832 D4a: a bad header is no longer smuggled in as a sector, so the
      // "invalid header" count now comes from the pairs that were REFUSED.
      invalidHeaderCount: walk.rejected.length,
      invalidDataCount: decoded.filter((sector) => !sector.dataValid).length,
      missingDataBlockCount: decoded.filter((sector) => sector.dataStatus === "no_data_block").length,
      rejectedHeaders: toRejectedHeaderInfo(walk),
      viceHeaderCount: walk.viceHeaderCount,
    };
  }

  getSlotInfo(trackNum: number): G64SlotInfo | null {
    const slotIndex = this.trackToSlotIndex(trackNum);
    const rawOffset = this.trackOffsets[slotIndex];
    const trackData = this.getRawTrackBySlotIndex(slotIndex);
    const speedZone = this.resolveSpeedZone(slotIndex);
    return {
      track: this.slotIndexToTrack(slotIndex),
      halfTrack: this.slotIndexToHalfTrack(slotIndex),
      slotIndex,
      rawOffset,
      rawLength: trackData?.length ?? 0,
      hasData: rawOffset !== 0 && trackData !== null,
      speedZoneRaw: speedZone.raw,
      speedZoneValue: speedZone.value,
      speedZoneTableOffset: speedZone.tableOffset,
    };
  }

  listSlots(includeEmpty = false): G64SlotInfo[] {
    const slots: G64SlotInfo[] = [];
    for (let slotIndex = 0; slotIndex < this.trackOffsets.length; slotIndex += 1) {
      const track = this.slotIndexToTrack(slotIndex);
      const info = this.getSlotInfo(track);
      if (!info) {
        continue;
      }
      if (!includeEmpty && !info.hasData) {
        continue;
      }
      slots.push(info);
    }
    return slots;
  }

  getTrackSyncInfo(trackNum: number): G64TrackSyncInfo | null {
    const slotIndex = this.trackToSlotIndex(trackNum);
    const trackData = this.getRawTrackBySlotIndex(slotIndex);
    if (!trackData) {
      return null;
    }
    const syncs = findAllSyncMarks(trackData);
    return {
      track: trackNum,
      halfTrack: this.slotIndexToHalfTrack(slotIndex),
      slotIndex,
      rawLength: trackData.length,
      syncCount: syncs.length,
      syncs,
    };
  }

  inspectTrackBlocks(trackNum: number, asciiWidth = 96): G64TrackBlockInspection | null {
    const slotIndex = this.trackToSlotIndex(trackNum);
    const trackData = this.getRawTrackBySlotIndex(slotIndex);
    if (!trackData) {
      return null;
    }
    const inspected: GCRTrackInspection = inspectGCRTrack(trackData);
    return {
      track: trackNum,
      halfTrack: this.slotIndexToHalfTrack(slotIndex),
      slotIndex,
      rawLength: trackData.length,
      chosenParity: inspected.chosenParity,
      chosenParityScore: inspected.chosenParityScore,
      alternativeParityScore: inspected.alternativeParityScore,
      asciiMap: renderGCRTrackAscii(inspected, trackData.length, asciiWidth),
      pairs: inspected.pairs,
    };
  }

  scanTrackHeadersLikeVice(trackNum: number): Array<GCRHeaderCandidate & { track: number; halfTrack: number; slotIndex: number }> {
    const slotIndex = this.trackToSlotIndex(trackNum);
    const trackData = this.getRawTrackBySlotIndex(slotIndex);
    if (!trackData) {
      return [];
    }
    return scanSectorHeadersLikeVice(trackData).map((candidate) => ({
      track: trackNum,
      halfTrack: this.slotIndexToHalfTrack(slotIndex),
      slotIndex,
      ...candidate,
    }));
  }

  findTrackSectorLikeVice(trackNum: number, sector: number): (GCRHeaderCandidate & { track: number; halfTrack: number; slotIndex: number }) | null {
    const slotIndex = this.trackToSlotIndex(trackNum);
    const trackData = this.getRawTrackBySlotIndex(slotIndex);
    if (!trackData) {
      return null;
    }
    const candidate = findSectorHeaderLikeVice(trackData, sector);
    if (!candidate) {
      return null;
    }
    return {
      track: trackNum,
      halfTrack: this.slotIndexToHalfTrack(slotIndex),
      slotIndex,
      ...candidate,
    };
  }

  readTrackSectorLikeVice(trackNum: number, sector: number): G64ViceStyleSectorRead | null {
    const slotIndex = this.trackToSlotIndex(trackNum);
    const trackData = this.getRawTrackBySlotIndex(slotIndex);
    if (!trackData) {
      return null;
    }
    return {
      track: trackNum,
      halfTrack: this.slotIndexToHalfTrack(slotIndex),
      slotIndex,
      sector,
      result: readSectorLikeVice(trackData, sector),
    };
  }

  extractRawTrack(trackNum: number): Uint8Array | null {
    const raw = this.getRawTrack(trackNum);
    return raw ? raw.slice() : null;
  }

  extractTrackSectors(trackNum: number, sectors?: number[]): Array<{
    track: number;
    sector: number;
    data: Uint8Array;
    dataValid: boolean;
    headerValid: boolean;
    dataStatus: GCRDataStatus;
  }> {
    return this.extractTrackSectorsDetailed(trackNum, sectors).sectors;
  }

  /**
   * Spec 832 D4c — extraction with BOTH readers' verdicts attached, so the
   * artifact can record that the GCR ring walk and the firmware-style scanner
   * disagreed instead of leaving it in a human's memory.
   */
  extractTrackSectorsDetailed(trackNum: number, sectors?: number[]): {
    sectors: Array<{
      track: number;
      sector: number;
      data: Uint8Array;
      dataValid: boolean;
      headerValid: boolean;
      dataStatus: GCRDataStatus;
    }>;
    rejectedHeaders: G64RejectedHeaderInfo[];
    decodedSectorCount: number;
    viceHeaderCount: number;
  } {
    const wanted = sectors ? new Set(sectors) : undefined;
    const walk = this.decodeTrackDetailed(trackNum);
    return {
      sectors: walk.sectors
        .filter((sector) => !wanted || wanted.has(sector.sector))
        .sort((left, right) => left.sector - right.sector)
        .map((sector) => ({
          track: sector.track,
          sector: sector.sector,
          data: sector.data,
          dataValid: sector.dataValid,
          headerValid: sector.headerValid,
          dataStatus: sector.dataStatus,
        })),
      rejectedHeaders: toRejectedHeaderInfo(walk),
      decodedSectorCount: walk.sectors.length,
      viceHeaderCount: walk.viceHeaderCount,
    };
  }

  private buildFingerprints(): G64TrackFingerprint[] {
    const fingerprints: G64TrackFingerprint[] = [];
    for (let slotIndex = 0; slotIndex < this.trackOffsets.length; slotIndex += 1) {
      const track = this.slotIndexToTrack(slotIndex);
      const raw = this.getRawTrackBySlotIndex(slotIndex);
      if (!raw) {
        continue;
      }
      const analysis = this.getTrackAnalysis(track);
      if (!analysis) {
        continue;
      }
      const decoded = this.decodeTrack(track);
      fingerprints.push({
        track,
        halfTrack: this.slotIndexToHalfTrack(slotIndex),
        slotIndex,
        rawHash: hashBytes(raw),
        decodedHash: hashDecodedSectors(decoded),
        fillSignature: detectFillSignature(decoded),
        analysis,
      });
    }
    return fingerprints;
  }

  analyzeAnomalies(): {
    version: number;
    trackCount: number;
    halfTrackCount: number;
    tracksWithData: number[];
    slotsWithData: number[];
    anomalies: Array<{
      track: number;
      issue: string;
      details?: string;
    }>;
  } {
    return this.analyzeAnomaliesWithOptions();
  }

  analyzeAnomaliesWithOptions(options?: {
    lutReferences?: G64LutReference[];
  }): {
    version: number;
    trackCount: number;
    halfTrackCount: number;
    tracksWithData: number[];
    slotsWithData: number[];
    anomalies: Array<{
      track: number;
      issue: string;
      details?: string;
    }>;
  } {
    const anomalies: Array<{ track: number; issue: string; details?: string }> = [];
    const tracksWithData: number[] = [];
    const slotsWithData: number[] = [];
    const fingerprints = this.buildFingerprints();
    const fingerprintByTrack = new Map<number, G64TrackFingerprint>();
    const anomalyKeys = new Set<string>();

    const pushAnomaly = (track: number, issue: string, details?: string) => {
      const key = `${track}|${issue}|${details ?? ""}`;
      if (anomalyKeys.has(key)) {
        return;
      }
      anomalyKeys.add(key);
      anomalies.push({ track, issue, details });
    };

    for (const fingerprint of fingerprints) {
      const trackNum = fingerprint.track;
      const analysis = fingerprint.analysis;
      tracksWithData.push(trackNum);
      slotsWithData.push(fingerprint.halfTrack);
      fingerprintByTrack.set(trackNum, fingerprint);
      if (!Number.isInteger(trackNum)) {
        pushAnomaly(trackNum, "halftrack_raw_data", `${analysis.rawLength} bytes`);
      }
      if (analysis.duplicateSectors.length > 0) {
        pushAnomaly(trackNum, "duplicate_sectors", analysis.duplicateSectors.join(", "));
      }
      if (analysis.missingSectors.length > 0) {
        pushAnomaly(trackNum, "missing_sectors", analysis.missingSectors.join(", "));
      }
      if (analysis.unexpectedSectors.length > 0) {
        pushAnomaly(trackNum, "unexpected_sector_ids", analysis.unexpectedSectors.join(", "));
      }
      if (analysis.invalidDataCount > 0) {
        pushAnomaly(trackNum, "invalid_data_blocks", String(analysis.invalidDataCount));
      }
      if (analysis.sectors.some((sector) => sector.track !== Math.floor(trackNum))) {
        pushAnomaly(
          trackNum,
          "off_track_headers",
          analysis.sectors
            .filter((sector) => sector.track !== Math.floor(trackNum))
            .map((sector) => `${sector.track}/${sector.sector}`)
            .join(", "),
        );
      }
      if (fingerprint.fillSignature) {
        pushAnomaly(trackNum, "fill_pattern_track", fingerprint.fillSignature);
      }
    }

    for (let i = 0; i < fingerprints.length; i += 1) {
      const current = fingerprints[i]!;
      for (let j = i + 1; j < fingerprints.length; j += 1) {
        const other = fingerprints[j]!;
        if (current.rawHash === other.rawHash && Math.abs(current.slotIndex - other.slotIndex) === 1) {
          pushAnomaly(current.track, "raw_track_duplicate", `identical raw data to track ${other.track}`);
          pushAnomaly(other.track, "raw_track_duplicate", `identical raw data to track ${current.track}`);
        }
        if (current.decodedHash && current.decodedHash === other.decodedHash && current.rawHash !== other.rawHash) {
          pushAnomaly(current.track, "decoded_track_duplicate", `decoded sectors identical to track ${other.track} despite different raw GCR`);
          pushAnomaly(other.track, "decoded_track_duplicate", `decoded sectors identical to track ${current.track} despite different raw GCR`);
        }
      }
    }

    if (options?.lutReferences?.length) {
      for (const reference of options.lutReferences) {
        const fingerprint = fingerprintByTrack.get(reference.track);
        if (!fingerprint) {
          pushAnomaly(reference.track, "lut_reference_missing_track", reference.sourceLine);
          pushAnomaly(reference.track, "missing_extended_track_data", reference.sourceLine);
          continue;
        }
        const issues = anomalies
          .filter((anomaly) => anomaly.track === reference.track)
          .map((anomaly) => anomaly.issue);
        const suspicious = issues.some((issue) => issue === "raw_track_duplicate"
          || issue === "decoded_track_duplicate"
          || issue === "fill_pattern_track");
        if (suspicious) {
          pushAnomaly(reference.track, "lut_reference_track_is_filler", reference.sourceLine);
        }
        if (reference.sector !== undefined) {
          const matchingSector = fingerprint.analysis.sectors.find((sector) => sector.sector === reference.sector && sector.dataValid);
          if (!matchingSector) {
            pushAnomaly(reference.track, "lut_reference_sector_unavailable", reference.sourceLine);
          }
        }
        if (reference.track > this.getTrackCount() || !fingerprint.analysis.sectors.length) {
          pushAnomaly(reference.track, "missing_extended_track_data", reference.sourceLine);
        }
      }
    }

    return {
      version: this.version,
      trackCount: this.getTrackCount(),
      halfTrackCount: this.trackCount,
      tracksWithData: [...new Set(tracksWithData)].sort((left, right) => left - right),
      slotsWithData: [...new Set(slotsWithData)].sort((left, right) => left - right),
      anomalies,
    };
  }

  getSector(track: number, sector: number): Uint8Array | null {
    const cacheKey = `${track}:${sector}`;
    if (this.sectorCache.has(cacheKey)) {
      return this.sectorCache.get(cacheKey) ?? null;
    }

    const maxSector = this.sectorsPerTrack(track);
    if (!maxSector || sector < 0 || sector >= maxSector) {
      this.sectorCache.set(cacheKey, null);
      return null;
    }

    const sectors = this.decodeTrack(track);
    let result: Uint8Array | null = null;

    // Dumb read (bottom layer): return the decoded plaintext bytes for this sector
    // REGARDLESS of the data-block CRC. The CRC is a 1541-DOS integrity artifact — a
    // don't-care for extraction: a custom-/bad-CRC sector is still the plaintext the
    // loader wrote. Prefer a CRC-valid decode, fall back to an invalid one. (The
    // header must still be GCR-decodable so we know which sector this is.)
    for (const decoded of sectors) {
      if (this.headerNamesTrack(decoded.track, track) && decoded.sector === sector && decoded.data.length > 0) {
        result = decoded.data;
        if (decoded.dataValid) break; // a valid decode wins; else keep as fallback
      }
    }

    // Warm the cache for the whole track — bytes regardless of CRC.
    for (const decoded of sectors) {
      const named = this.g71 && track > 35 && decoded.track === track - 35 ? track : decoded.track;
      const key = `${named}:${decoded.sector}`;
      if (!this.sectorCache.has(key) && decoded.data.length > 0) {
        this.sectorCache.set(key, decoded.data);
      }
    }

    this.sectorCache.set(cacheKey, result);
    return result;
  }

  getDirectory(): DiskDirectory {
    const read = (t: number, s: number) => this.getSector(t, s);
    if (!this.g71) return parseDirectory(read);
    const blocksFree = d71BlocksFree(read);
    return { ...parseDirectory(read, D71_LAYOUT), ...(blocksFree === undefined ? {} : { blocksFree }) };
  }

  extractFile(entry: DiskFileEntry, stripLoadAddress = false): Uint8Array | null {
    return extractFileFromChain((t, s) => this.getSector(t, s), entry, stripLoadAddress);
  }

  getTrackCount(): number {
    // The G64 header track-count byte can be falsified by copy protection, so
    // don't trust it alone. Take the highest WHOLE track that actually has a
    // non-zero track-offset (= real GCR data present), and fall back to the
    // header-derived count. (Half-track index i → whole track floor(i/2)+1.)
    let maxFull = 0;
    for (let i = 0; i < this.trackOffsets.length; i += 1) {
      if ((this.trackOffsets[i] ?? 0) > 0) {
        const fullTrack = Math.floor(this.slotIndexToTrack(i));
        if (fullTrack > maxFull) maxFull = fullTrack;
      }
    }
    return Math.max(maxFull, this.g71 ? 35 : Math.floor(this.trackCount / 2));
  }

  /** A header's track field names the track being read. On a G71's side 2 a disk formatted one
   *  side at a time numbers it from 1 again (VICE's "two single sides"): that counts as well. */
  private headerNamesTrack(headerTrack: number, track: number): boolean {
    return headerTrack === track || (this.g71 && track > 35 && headerTrack === track - 35);
  }

  sectorsPerTrack(track: number): number {
    return this.g71 ? d71SectorsPerTrack(track) : (SECTORS_PER_TRACK[track] ?? 0);
  }

  allocationTracks(): number {
    return this.g71 ? G71_TRACKS : 35;
  }

  /** True for a G71 (GCR-1571): both sides, 70 tracks. */
  isG71(): boolean {
    return this.g71;
  }

  systemSectors(): DiskSystemSector[] {
    return this.g71 ? d71SystemSectors() : d64SystemSectors((t) => this.sectorsPerTrack(t));
  }

  walkFile(entry: DiskFileEntry): SectorChainWalk {
    return walkFileSectorChain((t, s) => this.getSector(t, s), entry);
  }

  getHalfTrackCount(): number {
    return this.trackCount;
  }

  getVersion(): number {
    return this.version;
  }
}
