// Spec 889 §11/§12 — the machine-wide state the C64U bridge and its clients share.
//
// `runtime-selection.json` (Spec 923): which runtime this machine's C64RE processes (MCP servers, the
// workbench) reach — the emulator, or `{backend:"c64u", host, rpcPort}`. Who holds the board is the
// holder file (state-dir.ts). The bridge registry below belongs to the retired bridge daemon.
//
// No secret ever goes in a file (the device's token lives in the holder's memory only).

import { join } from "node:path";
// The machine-wide state directory and the small file helpers live in ../state-dir.ts (the sandbox,
// the process ledger and the hold use them without touching any C64U code).
import { pidAlive, readJson, removeFile, stateDir, writeJsonAtomic } from "../state-dir.js";
export { readJson, removeFile, stateDir, writeJsonAtomic };

export function selectionFile(): string { return join(stateDir(), "runtime-selection.json"); }
export function bridgeRegistryDir(): string { return join(stateDir(), "c64u-bridges"); }
export const deviceKey = (host: string, restPort: number): string => `${host}_${restPort}`;
export function bridgeRegistryFile(host: string, restPort: number): string {
  return join(bridgeRegistryDir(), `${deviceKey(host, restPort).replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}
export function bridgeLogFile(host: string, restPort: number): string {
  return join(bridgeRegistryDir(), `${deviceKey(host, restPort).replace(/[^A-Za-z0-9._-]/g, "_")}.log`);
}

export { pidAlive };

// ---- the registry entry of a running bridge -----------------------------------------------------

export interface BridgeRegistryEntry {
  host: string;
  restPort: number;
  port: number;
  endpoint: string;
  pid: number;
  startedAt: string;
}

export function readBridgeEntry(host: string, restPort: number): BridgeRegistryEntry | undefined {
  const e = readJson<BridgeRegistryEntry>(bridgeRegistryFile(host, restPort));
  return e && typeof e.port === "number" && typeof e.pid === "number" ? e : undefined;
}

// ---- the shared selection -------------------------------------------------------------------------

export interface SelectionRecord {
  v: 1;
  /** Strictly increasing: a reader that sees a higher number than its own knows a switch happened. */
  seq: number;
  backend: "emulator" | "c64u";
  at: string;
  /** Who switched: "<role>:<pid>". */
  by: string;
  /** C64U only: the board and the port its runtime socket answers on. */
  host?: string;
  rpcPort?: number;
}

export function readSelection(): SelectionRecord | undefined {
  const r = readJson<SelectionRecord>(selectionFile());
  if (!r || (r.backend !== "emulator" && r.backend !== "c64u")) return undefined;
  if (r.backend === "c64u" && (typeof r.host !== "string" || typeof r.rpcPort !== "number")) return undefined;
  return r;
}

export function writeSelection(rec: Omit<SelectionRecord, "v" | "seq" | "at"> & { seq?: number }): SelectionRecord {
  const prev = readSelection();
  const full: SelectionRecord = { ...rec, v: 1, seq: Math.max(prev?.seq ?? 0, rec.seq ?? 0) + 1, at: new Date().toISOString() };
  writeJsonAtomic(selectionFile(), full);
  return full;
}
