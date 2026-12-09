import * as nodeFs from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

/**
 * The Mac server's own latch (S2 of docs/superpowers/plans/2026-12-09-native-sweep-hardening.md,
 * README D72 in ediabasd/README.md): when this Mac decides the cable must stop, it writes the
 * engine's own latch file, at the `latchPath` the engine last reported in `health`, in the
 * engines' format. Every engine run then refuses every job, `bridge_health` shows the latch and
 * `ediabasd unlatch` clears it, as for a latch the engine wrote. A latch already there is never
 * replaced (the first refusal is kept). When there is no path or the write fails, the latch is
 * kept in memory and holds until the MCP server restarts.
 */

/** Why this Mac latched: its own reasons (`mac`), or its own telegram check's refusal (`mac_check`). */
export type MacLatchEvent =
  | { what: "mac"; reason: "frame_refused" | "stuck_exit" | "request_lost" | "no_record"; ecu: string | null; job: string | null }
  | { what: "mac_check"; reason: string; ecu: string | null; job: string | null; concept: number | null; frame: Uint8Array };

/** The engines' latch.json (`latch.Info` in ediabasd/src/latch.zig, `LatchInfo` in RefusalLatch.cs). */
export interface LatchInfo {
  at: string;
  ecu: string | null;
  job: string | null;
  what: string;
  reason: string;
  concept: string | null;
  frame: string;
  frameLength: number;
}

/** The file operations the latch uses (node:fs by default; a test may make one fail). */
export interface LatchFs {
  mkdirSync(path: string, options: { recursive: true; mode: number }): unknown;
  writeFileSync(path: string, data: string, options: { flag: string; mode: number }): void;
  linkSync(existingPath: string, newPath: string): void;
  unlinkSync(path: string): void;
  statSync(path: string): { isFile(): boolean };
}

/** The engines keep the first 64 bytes of a refused frame. */
const FRAME_KEPT = 64;

/** The error recorded for a latch kept in memory because the engine reported no latch file. */
const NO_PATH = "no latch file";

/** latch.json exactly as S2 shows it: the keys in the engines' order, two-space indent, no trailing newline. */
export function latchText(info: LatchInfo): string {
  const ordered: LatchInfo = {
    at: info.at,
    ecu: info.ecu,
    job: info.job,
    what: info.what,
    reason: info.reason,
    concept: info.concept,
    frame: info.frame,
    frameLength: info.frameLength,
  };
  return JSON.stringify(ordered, null, 2);
}

/** UTC to the second, `yyyy-MM-ddTHH:mm:ssZ`. */
function utcSecond(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

function spacedHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}

function infoOf(e: MacLatchEvent, ms: number): LatchInfo {
  const at = utcSecond(ms);
  if (e.what === "mac") return { at, ecu: e.ecu, job: e.job, what: "mac", reason: e.reason, concept: null, frame: "", frameLength: 0 };
  return {
    at,
    ecu: e.ecu,
    job: e.job,
    what: "mac_check",
    reason: e.reason,
    concept: e.concept === null || !Number.isInteger(e.concept) || e.concept < 0 ? null : e.concept.toString(16).toUpperCase().padStart(4, "0"),
    frame: spacedHex(e.frame.subarray(0, FRAME_KEPT)),
    frameLength: e.frame.length,
  };
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : String(err);
}

export class MacLatch {
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private readonly fs: LatchFs;
  /** The engine's latch file, as last reported; null before any report or when it has none. */
  private latchPath: string | null = null;
  /** The latch file this Mac wrote, until the engine reports no latch there. */
  private written: string | null = null;
  /** The latch this Mac could not write; it holds until the server restarts. */
  private memory: { info: LatchInfo; path: string | null; error: string } | null = null;

  constructor(o: { now: () => number; log: (m: string) => void; fs?: LatchFs }) {
    this.now = o.now;
    this.log = o.log;
    this.fs = o.fs ?? nodeFs;
  }

  /**
   * The engine's latchPath and latch from a health answer; clears the record of a latch this Mac
   * wrote once the engine reports none at the same path (the owner ran unlatch). A latch held
   * only in memory is never cleared here: the engine never saw it.
   */
  observe(h: { latchPath?: string | null; latch?: unknown }): void {
    this.latchPath = typeof h.latchPath === "string" && h.latchPath !== "" ? h.latchPath : null;
    if (this.written !== null && this.written === this.latchPath && (h.latch === null || h.latch === undefined)) {
      this.log(`the engine reports no latch at ${this.written}: the latch this Mac wrote was cleared`);
      this.written = null;
    }
  }

  /** Writes the latch at the last observed latchPath (S2), never replacing one; keeps it in memory when there is no path or the write fails. */
  set(e: MacLatchEvent): void {
    if (this.memory !== null) return; // the first refusal is kept
    const info = infoOf(e, this.now());
    const path = this.latchPath;
    if (path === null) {
      this.keep(info, null, NO_PATH);
      return;
    }
    const dir = dirname(path);
    const temp = join(dir, `.latch-mac-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
    let linking = false;
    // Whether the temp file may be this Mac's: not when its exclusive create found one there.
    let ours = true;
    try {
      this.fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        this.fs.writeFileSync(temp, latchText(info), { flag: "wx", mode: 0o600 });
      } catch (err) {
        if (errorCode(err) === "EEXIST") ours = false;
        throw err;
      }
      linking = true;
      this.fs.linkSync(temp, path);
      this.written = path;
      this.log(`latched the bridge: wrote ${path} (${info.what}, ${info.reason})`);
    } catch (err) {
      const code = errorCode(err);
      if (linking && code === "EEXIST" && this.latchStands(path)) {
        // A latch is there already: it stands (the first refusal is kept).
        this.log(`a latch is already at ${path}; it stands (this Mac's ${info.what}, ${info.reason} is not written)`);
      } else {
        this.keep(info, path, code);
      }
    } finally {
      // Always, whatever failed: a write that failed part-way may have left it.
      if (ours) {
        try {
          this.fs.unlinkSync(temp);
        } catch (err) {
          if (errorCode(err) !== "ENOENT") this.log(`could not remove ${temp} (${errorCode(err)})`);
        }
      }
    }
  }

  /** The latch held only in memory, if any, with where and why it could not be written. */
  memoryOnly(): { info: LatchInfo; path: string | null; error: string } | null {
    return this.memory;
  }

  /**
   * Whether the name the link found taken holds a latch the engines will read: a regular file,
   * links followed. A dangling symlink (or a link through a missing folder) is no latch to
   * either engine, and anything else this cannot confirm is treated the same: the latch is then
   * kept in memory rather than taken as standing.
   */
  private latchStands(path: string): boolean {
    try {
      return this.fs.statSync(path).isFile();
    } catch {
      return false;
    }
  }

  private keep(info: LatchInfo, path: string | null, error: string): void {
    this.memory = { info, path, error };
    this.log(
      path === null
        ? `latched the bridge in memory only: the engine reported no latch file (${info.what}, ${info.reason}); it holds until the MCP server restarts`
        : `latched the bridge in memory only: cannot write ${path} (${error}) (${info.what}, ${info.reason}); it holds until the MCP server restarts`,
    );
  }
}
