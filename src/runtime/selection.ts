// The machine-wide runtime selection: which runtime this machine's C64RE processes (MCP servers, the
// workbench) reach — the emulator, or `{backend:"c64u", host, rpcPort}`. Who holds the board is the
// holder file (state-dir.ts). No secret ever goes in a file (the device's token lives in the holder's
// memory only).

import { join } from "node:path";
import { readJson, stateDir, writeJsonAtomic } from "./state-dir.js";

export function selectionFile(): string { return join(stateDir(), "runtime-selection.json"); }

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
