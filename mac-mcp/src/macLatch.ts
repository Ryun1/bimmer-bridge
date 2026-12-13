import * as nodeFs from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { cleanText } from "./errors.js";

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

/** A refused frame as latch.json keeps it: spaced upper-case hex of its first 64 bytes. */
export function latchFrame(frame: Uint8Array): string {
  return spacedHex(frame.subarray(0, FRAME_KEPT));
}

/** A concept as latch.json keeps it: four upper-case hex digits, or null. */
export function latchConcept(concept: number | null): string | null {
  return concept === null || !Number.isInteger(concept) || concept < 0 ? null : concept.toString(16).toUpperCase().padStart(4, "0");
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
    concept: latchConcept(e.concept),
    frame: latchFrame(e.frame),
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
  /** The latch file this Mac wrote and what it says, until the engine reports no latch there or the file is gone. */
  private written: { path: string; info: LatchInfo } | null = null;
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
    if (this.written !== null && this.written.path === this.latchPath && (h.latch === null || h.latch === undefined)) {
      this.log(`the engine reports no latch at ${this.written.path}: the latch this Mac wrote was cleared`);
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
      this.written = { path, info };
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

  /**
   * The latch this Mac wrote to a file that is not the one the engine reports now (its state
   * folder changed since), while that file is still there: the engine no longer reads it, so only
   * this Mac keeps the bridge stopped. Forgotten once the file is gone; anything else that stops
   * the check (a folder that cannot be read) keeps it.
   */
  writtenElsewhere(): { path: string; info: LatchInfo } | null {
    const w = this.written;
    if (w === null || w.path === this.latchPath) return null;
    try {
      this.fs.statSync(w.path);
    } catch (err) {
      if (errorCode(err) === "ENOENT") {
        this.log(`the latch this Mac wrote at ${w.path} is gone: it was cleared`);
        this.written = null;
        return null;
      }
    }
    return w;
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

/** A latch as health reports it or as this Mac keeps it: what S3's texts name. */
export interface ShownLatch {
  at: string;
  ecu?: string | null | undefined;
  job?: string | null | undefined;
  what: string;
  reason: string;
  concept?: string | null | undefined;
  frame?: string | null | undefined;
}

/**
 * What an engine's latch says was refused: a send libkline could not record (`not_recorded`,
 * ediabasd/README.md D73) is the cable layer's refusal; anything else is the frame gate's. The
 * engines word it so too (`failure` in ediabasd/src/latch.zig).
 */
export function refusedCause(what: string, reason: string): string {
  if (what === "send" && reason === "not_recorded") return "the cable layer could not record a send, so it refused it (not_recorded)";
  return `the frame gate refused a ${what} (${reason})`;
}

/** S3's `{why}`: what the latch says stopped the cable, in words, from the engines' fields (cleaned and cut). */
export function latchWhy(l: ShownLatch): string {
  const f = (x: string | null | undefined, max = 80) => cleanText(x ?? "", max);
  const what = f(l.what);
  const reason = f(l.reason);
  switch (what) {
    case "send":
    case "concept":
    case "break":
    case "line": {
      const during = l.ecu && l.job ? ` during ${f(l.ecu)} ${f(l.job)}` : "";
      return `${refusedCause(what, reason)}${during}`;
    }
    case "mac":
      switch (reason) {
        case "frame_refused":
          return "the engine's frame gate refused a telegram";
        case "stuck_exit":
          return "the engine did not stop a job and exited";
        case "request_lost":
          return "the engine stopped answering during a job";
        case "no_record":
          return "the engine did not say what it sent for a job";
      }
      break;
    case "mac_check":
      return `this Mac's own telegram check refused a frame the engine sent (${f(l.frame, 200)}, concept ${f(l.concept)}, ${reason})`;
    case "latch":
      if (reason === "latch_file_unreadable") return "the latch file cannot be read";
      break;
  }
  return `${what} (${reason})`;
}

/** S3's sentence for a latch held in memory only: where it could not be written, and that a restart clears it. */
function memorySentence(m: { path: string | null; error: string }): string {
  if (m.path === null) {
    return "The Mac could not write the latch (the engine reported no latch file), so it holds it until the MCP server restarts (restart Claude); the user should check the engine's state folder first.";
  }
  return `The Mac could not write the latch to ${cleanText(m.path, 300)} (${cleanText(m.error, 80)}), so it holds it until the MCP server restarts (restart Claude); the user should check that folder first.`;
}

const LATCHED_TAIL = "Nothing was sent. Do not retry. Tell the user; only they can clear it. bridge_health shows the latch. Do not run it yourself.";

/**
 * S3 "Latched" (frame_refused): the text a car tool is refused with, before anything is sent,
 * while the engine reports a latch, this Mac holds one in memory, or the latch this Mac wrote
 * sits where the engine no longer looks; null when none holds. Checked in that order.
 */
export function latchedRefusal(engineLatch: ShownLatch | null | undefined, mac: MacLatch, unlatch: string): string | null {
  const since = (l: ShownLatch) => `The bridge is latched since ${cleanText(l.at, 40)}: ${latchWhy(l)}.`;
  if (engineLatch) return `${since(engineLatch)} Every job is refused until the owner runs "${unlatch}" in a terminal. ${LATCHED_TAIL}`;
  const m = mac.memoryOnly();
  if (m !== null) return `${since(m.info)} ${memorySentence(m)} ${LATCHED_TAIL}`;
  const w = mac.writtenElsewhere();
  if (w !== null) {
    return (
      `${since(w.info)} This Mac wrote that latch to ${cleanText(w.path, 300)}, which is no longer the engine's latch file (its state folder changed), ` +
      "so every job is refused until the owner removes that file in a terminal. This Mac remembers it only until the MCP server restarts: " +
      `the user should remove the file (or set stateDir back and run unlatch) before restarting Claude. ${LATCHED_TAIL}`
    );
  }
  return null;
}

/**
 * The size of the trial file the folder check writes: the Zig engine's opener check
 * (ediabasd/src/latch.zig, Latch.probe_len) writes the same, more than any latch file, so a
 * full disk or quota that still lets an empty file be made is refused here first.
 */
export const LATCH_PROBE_BYTES = 8192;

/**
 * S3 "No persistent latch" (config_error), or null: the engine reports no latch file, or a
 * latch-sized trial file cannot be made and written in the folder it is in (a missing folder is
 * made first, as the engine and the Mac's own write would). The trial is the engine opener's
 * own check, so the Mac refuses whenever the opener would; it is removed at once.
 */
export function noPersistentLatchRefusal(
  latchPath: string | null | undefined,
  configPath: string | undefined,
  fs: Pick<LatchFs, "mkdirSync" | "writeFileSync" | "unlinkSync"> = nodeFs,
): string | null {
  if (typeof latchPath !== "string" || latchPath === "") {
    return "The engine keeps its refusal latch only in memory (it reported no latch file), so a refusal could not outlast it. Nothing was sent. Tell the user to check the engine's state folder; bridge_health shows it.";
  }
  const dir = dirname(latchPath);
  const writable = (): void => {
    const trial = join(dir, `.latch-probe-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
    try {
      fs.writeFileSync(trial, " ".repeat(LATCH_PROBE_BYTES), { flag: "wx", mode: 0o600 });
    } catch (err) {
      // A partly written trial (a full disk) is still removed; none made is no error.
      try {
        fs.unlinkSync(trial);
      } catch {
        /* not made */
      }
      throw err;
    }
    fs.unlinkSync(trial);
  };
  try {
    try {
      writable();
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      writable();
    }
    return null;
  } catch (err) {
    return (
      `The engine's latch folder ${cleanText(dir, 300)} cannot be written (${cleanText(errorCode(err), 80)}), so a refusal could not outlast the engine. ` +
      `Nothing was sent. Tell the user: it is stateDir in ${configPath ?? "the engine's config"}, and it must be a folder this user can write.`
    );
  }
}

/**
 * S3 "Request lost on native, latched": the sentence engineRequestLost ends with once this Mac
 * has latched for a job request it lost; the memory form when the latch could not be written.
 */
export function requestLostLatchedSentence(mac: MacLatch, unlatch: string): string {
  const m = mac.memoryOnly();
  if (m !== null) return `This Mac has latched the bridge. ${memorySentence(m)}`;
  return `This Mac has latched the bridge: every job is refused until the owner runs "${unlatch}" in a terminal.`;
}

/**
 * S3's "The bridge has stopped" sentence of the second check's errors, once this Mac has latched:
 * the memory form when the latch could not be written.
 */
export function bridgeStoppedSentence(mac: MacLatch, unlatch: string): string {
  const m = mac.memoryOnly();
  if (m !== null) return `The bridge has stopped. ${memorySentence(m)}`;
  return `The bridge has stopped: every job is refused until the owner runs "${unlatch}" in a terminal.`;
}

/** bridge_health's line for a latch this Mac holds in memory only; null when it holds none. */
export function memoryLatchWarning(mac: MacLatch): string | null {
  const m = mac.memoryOnly();
  if (m === null) return null;
  return `WARNING: this Mac holds a latch in memory (${latchWhy(m.info)}); every job is refused until the MCP server restarts.`;
}
