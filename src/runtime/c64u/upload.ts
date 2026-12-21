// Spec 923 D5 — bytes of this machine to the device: `upload/begin` → `upload/chunk` … → `upload/end`.
//
// The device keeps one upload open at a time and wants the chunks in order (its SHA-256 runs over them).
// This module only knows that protocol and the facts about a medium that C64RE must know before the
// first byte leaves (what it is by content, the PRG header). The gate (§4b) and the mapping onto
// media/mount, runtime/run_prg and session/load_prg live in the backend.

import { createHash } from "node:crypto";

/** One RPC call over the held connection. */
export type RpcCall = (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;

export interface UploadResult {
  /** The device path `upload/end` returned: what media/mount and the program methods take. */
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly chunks: number;
  readonly chunkBytes: number;
}

export interface UploadLimits { readonly maxUpload?: number; readonly maxChunk?: number }

/** A refusal that happened on this side, before any byte was sent (or while sending): the text says what. */
export class UploadRefusal extends Error {
  constructor(message: string) { super(message); this.name = "UploadRefusal"; }
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

export function limitsOf(raw: unknown): UploadLimits {
  const o = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  return { maxUpload: num(o.max_upload), maxChunk: num(o.max_chunk) };
}

/**
 * Upload `bytes` as `name`. Over `limits.maxUpload` is refused before `upload/begin`. After a successful
 * `upload/begin` any failure ends with `upload/abort` (its own failure is not allowed to hide the first).
 */
export async function uploadBytes(call: RpcCall, name: string, bytes: Uint8Array, limits: UploadLimits, onChunk?: (sent: number, total: number) => void): Promise<UploadResult> {
  if (bytes.length === 0) throw new UploadRefusal(`${name}: the file is empty — nothing was sent to the device`);
  if (limits.maxUpload !== undefined && bytes.length > limits.maxUpload) {
    throw new UploadRefusal(`${name}: ${bytes.length} bytes is over the device's upload maximum of ${limits.maxUpload} bytes (its ping limits.max_upload) — nothing was sent to the device`);
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  // The id is the device's token for this upload ("u1" on trx64u): passed back as it came, never parsed.
  const begin = await call("upload/begin", { name, size: bytes.length, sha256 }, 15000) as { id?: string | number; max_chunk?: number };
  if (typeof begin?.id !== "string" && typeof begin?.id !== "number") throw new UploadRefusal(`${name}: upload/begin answered no id (${JSON.stringify(begin)})`);
  const id = begin.id;
  const chunk = num(begin.max_chunk) ?? limits.maxChunk;
  try {
    if (!chunk) throw new UploadRefusal(`${name}: neither upload/begin nor the ping limits say a max_chunk — nothing can be sent in pieces the device accepts`);
    let offset = 0, chunks = 0;
    while (offset < bytes.length) {
      const piece = bytes.subarray(offset, Math.min(offset + chunk, bytes.length));
      await call("upload/chunk", { id, offset, data_b64: Buffer.from(piece).toString("base64") }, 20000);
      offset += piece.length; chunks++;
      onChunk?.(offset, bytes.length);
    }
    const end = await call("upload/end", { id }, 30000) as { path?: string; size?: number; sha256?: string };
    if (typeof end?.path !== "string" || !end.path) throw new UploadRefusal(`${name}: upload/end answered no path (${JSON.stringify(end)})`);
    return { path: end.path, size: bytes.length, sha256, chunks, chunkBytes: chunk };
  } catch (e) {
    try { await call("upload/abort", { id }, 5000); } catch { /* the first failure is the one to report */ }
    throw e;
  }
}

/** What a file is, by content (the device decides the same way: §3.3). */
export type MediumType = "crt" | "g64" | "g71" | "d64" | "d71" | "d81" | "prg";

const D64_SIZES = new Set([174848, 175531, 196608, 197376]);
const D71_SIZES = new Set([349696, 351062]);
const D81_SIZES = new Set([819200, 822400]);

export function mediumType(bytes: Uint8Array): MediumType {
  const head = Buffer.from(bytes.subarray(0, 16)).toString("latin1");
  if (head === "C64 CARTRIDGE   ") return "crt";
  if (head.startsWith("GCR-1541")) return "g64";
  if (head.startsWith("GCR-1571")) return "g71";
  if (D64_SIZES.has(bytes.length)) return "d64";
  if (D71_SIZES.has(bytes.length)) return "d71";
  if (D81_SIZES.has(bytes.length)) return "d81";
  return "prg";
}

/** A PRG with its load address (first two bytes, little-endian) set to `address`: a copy; the file is not touched. */
export function withLoadAddress(prg: Uint8Array, address: number): Uint8Array {
  const out = new Uint8Array(prg);
  out[0] = address & 0xff;
  out[1] = (address >> 8) & 0xff;
  return out;
}

export const prgLoadAddress = (prg: Uint8Array): number => (prg[0] ?? 0) | ((prg[1] ?? 0) << 8);
