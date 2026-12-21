// C64RE #33 — the drive a private machine needs is the one its medium asks for.
//
// A daemon starts with a 1541 at drive 8, and a D81 does not fit one: the runtime refuses
// it with "a D81 does not fit a 1541: D81 media go into a 1581". That sentence is the
// runtime's own content identification, so it is what decides here — C64RE does not keep
// a second opinion about what a medium is (a D71/G71 goes into a 1571 the same way). The one
// exception is a board the caller ASKED for: a 1570 is single-sided and refuses a D71/G71, and
// the runtime's "go into a 1571" must not quietly turn the asked-for 1570 into a 1571. On a private machine (the sandbox, the reel),
// whose drive nobody else is using, the runner fits the board the refusal names and opens
// the medium again. The SHARED session never goes through this: changing a board switches
// the drive off and on, and that is not a runner's call to make on the human's machine.

import { closeSync, openSync, readSync, statSync } from "node:fs";

export type DriveBoard = "1541" | "1570" | "1571" | "1581";
export const DRIVE_BOARDS: readonly DriveBoard[] = ["1541", "1570", "1571", "1581"];

type Call = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

/** The runtime's refusal of a medium the drive cannot hold — the board it names. */
const NEEDS_BOARD = /media go into a (1541|1570|1571|1581)\b/i;

/** The runtime's refusal of a double-sided image by a 1570: "a D71 does not fit a 1570: D71 media go into a 1571". */
const ONE_SIDED_REFUSAL = /a (D71|G71) does not fit a 1570\b/i;

/** The way out, in the words of the refusal: the 1570 is single-sided, a D71/G71 needs the 1571. */
export function oneSidedRefusal(kind: string): Error {
  const k = kind.toUpperCase();
  return new Error(
    `a ${k} does not fit a 1570: the 1570 is single-sided and refuses a ${k}. Put it in a 1571 instead — drive_type "1571" ` +
    `(left out, the board is fitted by itself from the medium).`);
}

/**
 * Where a runtime refusal says a D71/G71 went into a 1570, the same refusal with the way out; any other
 * error comes back as it was.
 */
export function explainBoardRefusal(e: unknown): unknown {
  const m = ONE_SIDED_REFUSAL.exec(e instanceof Error ? e.message : String(e));
  return m ? oneSidedRefusal(m[1]!) : e;
}

const D71_SIZES = new Set([349696, 351062]);

/**
 * Which double-sided image `head` (the file's first bytes) and `size` make, if any: a D71 by its size, a G71 by its
 * GCR-1571 signature. Only the 1570 refusal uses this — every other medium is identified by the runtime.
 */
export function doubleSidedKind(head: Uint8Array, size: number): "D71" | "G71" | undefined {
  if (size >= 8 && Buffer.from(head.subarray(0, 8)).toString("latin1") === "GCR-1571") return "G71";
  return D71_SIZES.has(size) ? "D71" : undefined;
}

/** Refuse, before anything is switched, a D71/G71 for a drive the caller asked to be a 1570. */
export function refuseOneSided(board: DriveBoard | undefined, mediaPath: string | undefined): void {
  if (board !== "1570" || !mediaPath || /\.(c64re|crt|prg)$/i.test(mediaPath)) return;
  let kind: "D71" | "G71" | undefined;
  try {
    const size = statSync(mediaPath).size;
    const fd = openSync(mediaPath, "r");
    try {
      const head = Buffer.alloc(8);
      readSync(fd, head, 0, 8, 0);
      kind = doubleSidedKind(head, size);
    } finally { closeSync(fd); }
  } catch { return; }
  if (kind) throw oneSidedRefusal(kind);
}

/**
 * Make drive 8 a `board`. The runtime refuses a type change on a powered drive, so it is
 * switched off around the change; a medium that does not fit the new board is written
 * back to its file and ejected by the runtime itself.
 */
export async function setDriveBoard(call: Call, board: DriveBoard): Promise<void> {
  await call("session/drive_power", { unit: 8, on: false });
  await call("session/drive_type", { unit: 8, type: board });
  await call("session/drive_power", { unit: 8, on: true });
}

/**
 * Open a medium; when the runtime answers that it goes into the other board, fit that
 * board and open it once more. Any other refusal is the caller's, unchanged.
 */
export async function openFittingDrive<T>(call: Call, open: () => Promise<T>, log: string[], asked?: DriveBoard): Promise<T> {
  try {
    return await open();
  } catch (e) {
    const m = NEEDS_BOARD.exec(e instanceof Error ? e.message : String(e));
    if (!m) throw e;
    const board = m[1] as DriveBoard;
    // A 1570 the caller asked for stays one: its refusal is the answer, with the way out.
    if (asked === "1570") throw explainBoardRefusal(e);
    await setDriveBoard(call, board);
    log.push(`drive 8 is now a ${board}: the medium goes into one`);
    return await open();
  }
}
