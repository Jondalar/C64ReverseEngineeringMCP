// Who may ask the workbench server, and for what.
//
// The server has no login: it is one person's workbench on their own machine. So it listens on the
// loopback interface only, answers only requests a browser on this machine makes for the workbench's
// own page, and reads and writes only inside the project it was started for.

import { realpathSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const UI_BIND_HOST = "127.0.0.1";

/** A request the server will not carry out; answered as 403. */
export class RequestRefused extends Error {}

export function isLoopbackHost(host: string): boolean {
  return /^(127\.\d+\.\d+\.\d+|localhost|\[?::1\]?|::ffff:127\.\d+\.\d+\.\d+)$/i.test(host);
}

function isLoopbackOrigin(origin: string): boolean {
  try { return isLoopbackHost(new URL(origin).hostname); } catch { return false; }
}

/**
 * Why a request is refused, or undefined. The Host check stops a foreign name that resolves to this
 * machine (DNS rebinding), the Origin check a foreign page's fetch or form, and Sec-Fetch-Site the
 * requests that carry no Origin (an <img> or <script> pointing at an API route).
 */
export function refuseForeignRequest(req: IncomingMessage): string | undefined {
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  if (!isLoopbackHost(host)) return "the workbench answers only on this machine (127.0.0.1 or localhost)";
  const origin = req.headers.origin;
  if (origin !== undefined && !isLoopbackOrigin(origin)) return "a page of another origin may not use the workbench";
  if (req.headers["sec-fetch-site"] === "cross-site" && (req.url ?? "").startsWith("/api/")) return "a page of another site may not use the workbench";
  return undefined;
}

/** `path` (relative to `root`, or absolute) as an absolute path, or undefined when it lies outside `root`. */
export function pathInside(root: string, path: string): string | undefined {
  const base = resolve(root);
  const full = resolve(base, path);
  const rel = relative(base, full);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return full;
}

export function requireInside(root: string, path: string): string {
  const full = pathInside(root, path);
  if (!full) throw new RequestRefused(`outside the project: ${path}`);
  return full;
}

function real(path: string): string {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

/**
 * The project a request works on: always the one the server was started for. A request may name it —
 * by its folder, or by the root its project record carries, which is the old one after a move.
 */
export function servedProject(served: string, requested: unknown, recordedRoot: () => string | undefined): string {
  if (requested === undefined || requested === null) return served;
  if (typeof requested !== "string") throw new RequestRefused("projectDir must be a path");
  const asked = requested.trim();
  if (!asked || real(asked) === real(served)) return served;
  if (asked === recordedRoot()) return served;
  throw new RequestRefused("this workbench serves another project — start one for that folder with `c64re ui --project <dir>`");
}
