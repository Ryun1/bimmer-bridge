/**
 * The native engine's own files on this machine: its state folder (audit log, variants, latch),
 * its trace folder (EDIABAS traces) and its record folder (cable recordings), as its `health`
 * reports them. This module is the only thing between a tool argument and the file system for
 * bridge_logs_list and bridge_logs_read, so it refuses by default:
 *
 * - a folder counts only when it is reported as an absolute path with no `.` or `..` segment and
 *   is itself a folder, not a link. It is never placed against this server's working folder and
 *   `~` is never expanded: anything else is an absent folder that grants nothing.
 * - a request names a folder and a file name; the file name must be one its folder gives
 *   (ROOT_FILES). The folder is compared as text only, with doubled and trailing slashes dropped,
 *   against each root's reported spelling (cleaned the same way) and against the root's real
 *   path; nothing on disk is consulted for text the caller names. So `/x//trace/ifh.trc` is served
 *   for a root `/x/trace`, and for a root reported as `/var/x` both `/var/x/...` (as listed) and
 *   `/private/var/x/...` (its real path) are served; any other spelling is refused, even one
 *   that leads to the same folder: a subfolder, a link to or in the folder, a link further up,
 *   or an alias the list never gives (`/var/x/...` for a root reported as `/private/var/x`).
 *   The list gives every file under its root's reported spelling, so what it lists can be read.
 *   On disk only the roots (as the engine reported them) and the file `<root's real path>/<name>`
 *   are looked at; the requested spelling is never opened.
 * - the file must be a regular file (not a link, folder or FIFO) with one hard link. It is opened
 *   with O_NOFOLLOW (a link swapped in is not followed) and O_NONBLOCK (a FIFO swapped in cannot
 *   hang the open); the open handle must still be a regular file with one link, and the same file
 *   (device and inode) that was checked before opening, or nothing is read.
 * - at most BRIDGE_LOG_MAX bytes are read per call.
 * - `glob` is matched without a regular expression (globMatches), so no argument can make it slow.
 *
 * Nothing here creates, changes or removes a file. Paths are POSIX (the server runs on macOS and
 * Linux).
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from "node:fs";
import { cleanText, invalidArguments } from "./errors.js";

export interface LogRoots {
  stateDir: string | null;
  traceDir: string | null;
  recordDir: string | null;
}

/** Index 0 state, 1 trace, 2 record: the only file names each folder gives. */
export const ROOT_FILES: readonly RegExp[] = [/^(audit\.log|variants\.json|latch\.json)$/, /^[A-Za-z0-9_-]+\.trc$/i, /^kline-[0-9A-Za-z-]+\.jsonl$/];

/** The agent's /logs shapes (docs/api.md "Logs"), as plain types: they outlive agentClient.ts. */
export interface LogList {
  roots: { index: number; path: string; exists: boolean }[];
  files: { path: string; root?: number | null; sizeBytes: number; modifiedAt: string | null }[];
  truncated: boolean;
}
export interface LogRead {
  path: string;
  sizeBytes: number;
  modifiedAt: string | null;
  offset: number;
  length: number;
  encoding: string | null;
  truncated: boolean;
  grep?: { pattern: string; matchedLines: number } | null;
  text: string;
}

/** The largest range one read returns (bridge_logs_read and vm_logs_read). */
export const BRIDGE_LOG_MAX = 65_536;
/** The tail read when no range is given (bridge_logs_read and vm_logs_read). */
export const BRIDGE_LOG_TAIL = 16_384;
export const VIN_NOTE = "NOTE: this file holds what the car answered, byte for byte, the VIN among it. Keep it in this conversation.";

/** An ISO 8601 date or time, as `since` takes it (vm_logs_list's schema uses the same). */
export const ISO_8601 = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,7})?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

const LIST_DEFAULT = 50;
const LIST_MAX = 200;
const PATTERN_MAX = 200;
const PATH_MAX = 1024;

/** Either the end of the file or a range, as vm_logs_read and bridge_logs_read take it. */
export type LogRange = { tailBytes: number; offset?: undefined; length?: undefined } | { offset: number; length: number; tailBytes?: undefined };

/**
 * The range rule both log readers share: `tailBytes`, or `offset` and `length` together, never
 * both; neither gives the tail of BRIDGE_LOG_TAIL bytes. Caps are the caller's (the tool schema,
 * or readBridgeLog's own).
 */
export function logRange(a: { tailBytes?: number | undefined; offset?: number | undefined; length?: number | undefined }): LogRange {
  const ranged = a.offset !== undefined || a.length !== undefined;
  if (ranged && a.tailBytes !== undefined) throw invalidArguments("Give either tailBytes, or offset and length, not both.");
  if (ranged && (a.offset === undefined || a.length === undefined)) throw invalidArguments("offset and length go together: give both.");
  if (a.tailBytes !== undefined && !(Number.isSafeInteger(a.tailBytes) && a.tailBytes >= 1)) throw invalidArguments("tailBytes must be a whole number, at least 1.");
  if (a.offset !== undefined && !(Number.isSafeInteger(a.offset) && a.offset >= 0)) throw invalidArguments("offset must be a whole number, at least 0.");
  if (a.length !== undefined && !(Number.isSafeInteger(a.length) && a.length >= 1)) throw invalidArguments("length must be a whole number, at least 1.");
  if (a.offset !== undefined && a.length !== undefined) return { offset: a.offset, length: a.length };
  return { tailBytes: a.tailBytes ?? BRIDGE_LOG_TAIL };
}

/** A reported folder this module will use: its spelling without doubled or trailing slashes, and its real path. */
interface Root {
  index: number;
  spelled: string;
  real: string;
}

/**
 * An absolute path with doubled and trailing slashes dropped, or null when the text is not an
 * absolute path, holds a NUL, or has a `.` or `..` segment. Nothing on disk is consulted.
 */
function plainAbsolute(p: unknown): string | null {
  if (typeof p !== "string" || !p.startsWith("/") || p.includes("\u0000") || p.length > PATH_MAX) return null;
  const segments = p.split("/").filter((s) => s !== "");
  if (segments.some((s) => s === "." || s === "..")) return null;
  return `/${segments.join("/")}`;
}

function child(folder: string, name: string): string {
  return folder === "/" ? `/${name}` : `${folder}/${name}`;
}

function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p, { throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

function realOrNull(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

/** A folder that is a folder itself (not a link to one), and its real path; else null. */
function placeFolder(spelled: string): string | null {
  if (lstatOrNull(spelled)?.isDirectory() !== true) return null;
  const real = realOrNull(spelled);
  return real !== null && lstatOrNull(real)?.isDirectory() === true ? real : null;
}

function placeRoots(roots: LogRoots): (Root | null)[] {
  return [roots.stateDir, roots.traceDir, roots.recordDir].map((raw, index) => {
    const spelled = plainAbsolute(raw);
    if (spelled === null) return null;
    const real = placeFolder(spelled);
    return real === null ? null : { index, spelled, real };
  });
}

/** Whether `folder` (already plain) names `root`, as text only: the root's spelling or its real path. No disk call. */
function namesRoot(folder: string, root: Root): boolean {
  return folder === root.spelled || folder === root.real;
}

/** The folder and file name `path` names among the engine's files, or null. Does not look at the file. */
function locate(placed: (Root | null)[], path: unknown): { root: Root; name: string } | null {
  const plain = plainAbsolute(path);
  if (plain === null || plain === "/") return null;
  const cut = plain.lastIndexOf("/");
  const folder = cut === 0 ? "/" : plain.slice(0, cut);
  const name = plain.slice(cut + 1);
  for (const root of placed) {
    if (root !== null && ROOT_FILES[root.index]!.test(name) && namesRoot(folder, root)) return { root, name };
  }
  return null;
}

function notOurs(path: unknown): Error {
  const shown = typeof path === "string" && path !== "" ? `"${cleanText(path, 200)}"` : "That path";
  return invalidArguments(
    `${shown} is not one of the engine's log files. Only audit.log, variants.json and latch.json in its state folder, ` +
      "*.trc in its trace folder and kline-*.jsonl in its record folder are read, directly in that folder, by absolute path " +
      "as bridge_logs_list shows it. Nothing was read.",
  );
}

function isoSeconds(ms: number): string | null {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Whether a file name matches a `glob`: `*` matches any run of characters, none included; `?`
 * exactly one character; every other character only itself (`.` is a dot, `[` a bracket).
 * Case-insensitive, both sides lowercased: as the VM agent's /logs glob is, so one glob means the
 * same on both log tools, and the trace folder's names are themselves taken in either case (.TRC).
 *
 * No regular expression is built from the argument (a regex from `*?*?…x` backtracks for
 * minutes). This is the two-index match with one fall-back point, the last `*`: each step moves
 * the name index on, or moves the glob index on, or goes back to just after the last `*` with the
 * name's fall-back point one further; so it takes at most (name length + 1) × (glob length + 1)
 * steps. `count`, for tests, receives the number of steps.
 */
export function globMatches(glob: string, name: string, count?: { steps: number }): boolean {
  const g = glob.toLowerCase();
  const n = name.toLowerCase();
  let gi = 0;
  let ni = 0;
  let star = -1;
  let mark = 0;
  let steps = 0;
  try {
    while (ni < n.length) {
      steps++;
      if (gi < g.length && (g[gi] === "?" || (g[gi] !== "*" && g[gi] === n[ni]))) {
        gi++;
        ni++;
      } else if (gi < g.length && g[gi] === "*") {
        star = gi++;
        mark = ni;
      } else if (star !== -1) {
        gi = star + 1;
        ni = ++mark;
      } else {
        return false;
      }
    }
    while (gi < g.length && g[gi] === "*") {
      steps++;
      gi++;
    }
    return gi === g.length;
  } finally {
    if (count) count.steps = steps;
  }
}

/** The engine's files directly in its three folders, newest first. */
export function listBridgeLogs(roots: LogRoots, q: { root?: number; glob?: string; since?: string; limit?: number } = {}): LogList {
  if (q.root !== undefined && !(Number.isInteger(q.root) && q.root >= 0 && q.root <= 2)) throw invalidArguments("root must be 0 (state), 1 (trace) or 2 (record).");
  if (q.limit !== undefined && !(Number.isInteger(q.limit) && q.limit >= 1 && q.limit <= LIST_MAX)) throw invalidArguments(`limit must be a whole number from 1 to ${LIST_MAX}.`);
  if (q.glob !== undefined && (typeof q.glob !== "string" || q.glob.length < 1 || q.glob.length > PATTERN_MAX)) throw invalidArguments(`glob must be 1 to ${PATTERN_MAX} characters.`);
  let sinceMs: number | null = null;
  if (q.since !== undefined) {
    sinceMs = typeof q.since === "string" && q.since.length <= 40 && ISO_8601.test(q.since) ? Date.parse(q.since) : Number.NaN;
    if (Number.isNaN(sinceMs)) throw invalidArguments("since must be an ISO 8601 date or time.");
  }
  const glob = q.glob;
  const limit = q.limit ?? LIST_DEFAULT;

  const placed = placeRoots(roots);
  const reported = [roots.stateDir, roots.traceDir, roots.recordDir];
  const found: { path: string; root: number; sizeBytes: number; modifiedAt: string | null; ms: number }[] = [];
  for (const root of placed) {
    if (root === null || (q.root !== undefined && q.root !== root.index)) continue;
    let names: string[];
    try {
      names = readdirSync(root.real);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!ROOT_FILES[root.index]!.test(name) || (glob !== undefined && !globMatches(glob, name))) continue;
      const st = lstatOrNull(child(root.real, name));
      if (st === null || !st.isFile() || st.nlink !== 1) continue;
      if (sinceMs !== null && st.mtimeMs < sinceMs) continue;
      found.push({ path: child(root.spelled, name), root: root.index, sizeBytes: st.size, modifiedAt: isoSeconds(st.mtimeMs), ms: st.mtimeMs });
    }
  }
  found.sort((a, b) => b.ms - a.ms || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    roots: placed.map((root, index) => ({ index, path: reported[index] ?? "", exists: root !== null })),
    files: found.slice(0, limit).map(({ ms: _ms, ...f }) => f),
    truncated: found.length > limit,
  };
}

/**
 * Part of one of the engine's files, decoded as UTF-8 (what is not UTF-8 is replaced), and the
 * index of the folder it was read from (0 state, 1 trace, 2 record), as the read itself placed it:
 * whether the text holds car bytes is decided from this, never by looking at the folders again.
 */
export function readBridgeLog(roots: LogRoots, q: { path: string; tailBytes?: number; offset?: number; length?: number; grep?: string }): LogRead & { root: number } {
  const range = logRange(q);
  if (q.grep !== undefined && (typeof q.grep !== "string" || q.grep.length < 1 || q.grep.length > PATTERN_MAX)) throw invalidArguments(`grep must be 1 to ${PATTERN_MAX} characters.`);
  const at = locate(placeRoots(roots), q.path);
  if (at === null) throw notOurs(q.path);
  const shown = `"${cleanText(q.path, 200)}"`;
  const entry = child(at.root.real, at.name);

  const seen = lstatOrNull(entry);
  if (seen === null) throw invalidArguments(`${shown} does not exist. Nothing was read.`);
  if (seen.isSymbolicLink()) throw invalidArguments(`${shown} is a link; links are not followed. Nothing was read.`);
  if (!seen.isFile()) throw invalidArguments(`${shown} is not a regular file. Nothing was read.`);

  let fd: number;
  try {
    fd = openSync(entry, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EMLINK") throw invalidArguments(`${shown} is a link; links are not followed. Nothing was read.`);
    if (code === "ENOENT") throw invalidArguments(`${shown} does not exist. Nothing was read.`);
    throw invalidArguments(`${shown} could not be opened (${cleanText(code ?? "unknown error", 40)}). Nothing was read.`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw invalidArguments(`${shown} is not a regular file. Nothing was read.`);
    if (st.dev !== seen.dev || st.ino !== seen.ino) throw invalidArguments(`${shown} changed while it was being opened. Nothing was read; ask again.`);
    if (st.nlink !== 1) throw invalidArguments(`${shown} has more than one hard link, so it may be another file too. Nothing was read.`);

    const size = st.size;
    // Truncated: more of the file lies before the tail, or after the range (which includes a range cut to the cap).
    const tail = range.tailBytes !== undefined;
    const want = tail ? Math.min(range.tailBytes, BRIDGE_LOG_MAX, size) : Math.min(range.length, BRIDGE_LOG_MAX, size - Math.min(range.offset, size));
    const start = tail ? size - want : Math.min(range.offset, size);
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const n = readSync(fd, buf, got, want - got, start + got);
      if (n === 0) break;
      got += n;
    }
    let text = buf.subarray(0, got).toString("utf8");
    let grep: LogRead["grep"] = null;
    if (q.grep !== undefined) {
      const needle = q.grep.toLowerCase();
      const kept = text.split(/\r?\n/).filter((line) => line.toLowerCase().includes(needle));
      text = kept.join("\n");
      grep = { pattern: q.grep, matchedLines: kept.length };
    }
    return {
      path: child(at.root.spelled, at.name),
      sizeBytes: size,
      modifiedAt: isoSeconds(st.mtimeMs),
      offset: start,
      length: got,
      encoding: "utf-8",
      // From the sizes at fstat: a file that shrinks while it is read does not make this true.
      truncated: tail ? start > 0 : start + want < size,
      grep,
      text,
      root: at.root.index,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * True for a file of the trace or record folder. It places the folders on disk again: a tool
 * deciding the VIN note for a file it has read uses readBridgeLog's `root` instead.
 */
export function holdsCarBytes(roots: LogRoots, path: string): boolean {
  const at = locate(placeRoots(roots), path);
  return at !== null && at.root.index !== 0;
}
