// The machine-wide state directory (`C64RE_STATE_DIR`, else `~/.c64re`) and the small file helpers
// everything under it uses: the runtime selection (c64u-bridge/state.ts), the C64 Ultimate holder file
// (Spec 923), the process ledger and the hold (Spec 902).

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  const d = env.C64RE_STATE_DIR?.trim();
  return d ? d : join(homedir(), ".c64re");
}

export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

export function readJson<T>(path: string): T | undefined {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as T : undefined; }
  catch { return undefined; }
}

export function removeFile(path: string): void { try { rmSync(path, { force: true }); } catch { /* gone */ } }

/** Is a process with this pid alive on this machine (a signal-0 probe; EPERM = alive, not ours)? */
export function pidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

// ---- Spec 923 D3 — who holds the C64 Ultimate ---------------------------------------------------------
//
// `c64u-holder.json` names the one C64RE process that holds the connection to the board. Written by that
// process after it connected, removed by it when it lets go. No secret: the token lives in the holder's
// memory only.

export interface HolderRecord {
  host: string;
  rpcPort: number;
  pid: number;
  /** The `client=` name the board knows the holder by. */
  client: string;
  /** ISO time the holder took the board. */
  since: string;
}

export function holderFile(env: NodeJS.ProcessEnv = process.env): string { return join(stateDir(env), "c64u-holder.json"); }

export function readHolder(): HolderRecord | undefined {
  const h = readJson<HolderRecord>(holderFile());
  return h && typeof h.host === "string" && typeof h.rpcPort === "number" && typeof h.pid === "number" && typeof h.client === "string" ? h : undefined;
}

export function writeHolder(h: HolderRecord): void { writeJsonAtomic(holderFile(), h); }

/** Remove the holder file, but only when `pid` is the one it names (a process never removes another's claim). */
export function removeHolder(pid: number = process.pid): void {
  const h = readHolder();
  if (!h || h.pid === pid) removeFile(holderFile());
}
