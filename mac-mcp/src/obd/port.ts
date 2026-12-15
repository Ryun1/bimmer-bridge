import { constants, promises as fsp, writeSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import tty from "node:tty";
import { BridgeError, cleanText } from "../errors.js";
import { judgeLine, type ObdPolicy } from "./policy.js";

/**
 * The byte link to the OBD reader. One implementation here (Bluetooth Classic SPP, a /dev/cu.*
 * serial device) and a scripted fake for tests (test/obd/fakeElm.ts). Every implementation runs
 * `judgeLine` inside `write`, last thing before a byte leaves the Mac: a refused line throws
 * `[obd_line_refused]` and nothing is written (spike §3, docs/spikes/2026-12-05-obd-reader-and-transport.md).
 */
export interface Port {
  /** Writes `line` + CR after the gate; throws `[obd_line_refused]` with nothing written. */
  write(line: string): void;
  onData(cb: (chunk: Buffer) => void): void;
  /** Called once, when the port closes: `close()` ("closed") or the link dropping. */
  onClose(cb: (why: string) => void): void;
  close(): void;
}

/** macOS `O_EXLOCK` (sys/fcntl.h): an exclusive flock taken by the open itself; a second open with it fails with EAGAIN. Node passes the number through to open(2). */
export const O_EXLOCK = 0x20;

export interface OpenSppOptions {
  /** How long `open` may take before the reader counts as unavailable (default 5000 ms). */
  openTimeoutMs?: number;
  /** Test seam: the open(2) call (default `fs.promises.open`). */
  open?: (path: string, flags: number) => Promise<FileHandle>;
}

const DEFAULT_OPEN_TIMEOUT_MS = 5000;

function unavailable(path: string, why: string): BridgeError {
  return new BridgeError(
    "obd_reader_unavailable",
    `The OBD reader at ${cleanText(path, 120)} could not be used (${cleanText(why, 200)}). ` +
      "It is paired but switched off, out of range or asleep (the car's ignition is off), or another program has it open. " +
      "The user needs to turn the ignition on, keep the Mac near the car and close any other OBD app, then ask again.",
  );
}

/** A line the policy refuses. Never retried: the same line is refused again. */
export function lineRefused(line: string, reason: string): BridgeError {
  const e = new BridgeError(
    "obd_line_refused",
    `The line ${cleanText(line, 40)} was not sent to the OBD reader: the read-only policy refuses it (${reason}). Do not retry it or look for another way to send it.`,
  );
  e.rule = reason;
  return e;
}

/**
 * Opens the reader's serial device: `O_RDWR|O_NOCTTY|O_NONBLOCK` (an open of a paired but absent
 * Bluetooth device can otherwise block while macOS pages it) plus `O_EXLOCK` on macOS, so another
 * program holding the device makes this open fail rather than share it. An open that has not
 * settled after `openTimeoutMs` is `[obd_reader_unavailable]`; if it settles later the handle is
 * closed then, so no fd is left behind.
 */
export async function openSppPort(path: string, policy: ObdPolicy, opts: OpenSppOptions = {}): Promise<Port> {
  const open = opts.open ?? ((p: string, f: number) => fsp.open(p, f));
  const timeoutMs = opts.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
  const flags = constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK | (process.platform === "darwin" ? O_EXLOCK : 0);

  const fh = await new Promise<FileHandle>((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(unavailable(path, `no answer to open within ${timeoutMs} ms`));
    }, timeoutMs);
    let pending: Promise<FileHandle>;
    try {
      pending = open(path, flags);
    } catch (e) {
      clearTimeout(timer);
      reject(unavailable(path, errText(e)));
      return;
    }
    pending.then(
      (h) => {
        clearTimeout(timer);
        if (timedOut) void h.close().catch(() => {});
        else resolve(h);
      },
      (e: unknown) => {
        clearTimeout(timer);
        if (!timedOut) reject(unavailable(path, errText(e)));
      },
    );
  });

  let stream: tty.ReadStream;
  try {
    stream = new tty.ReadStream(fh.fd);
    stream.setRawMode(true);
  } catch (e) {
    await fh.close().catch(() => {});
    throw unavailable(path, `not a serial device: ${errText(e)}`);
  }
  return new SppPort(fh, stream, policy, path);
}

function errText(e: unknown): string {
  if (e && typeof e === "object" && "code" in e && typeof e.code === "string") {
    if (e.code === "EAGAIN" || e.code === "EWOULDBLOCK") return "another program has the reader open";
    if (e.code === "ENOENT") return "no such device: the reader is not paired with this Mac";
    if (e.code === "EBUSY") return "the device is busy";
    return e instanceof Error ? e.message : e.code;
  }
  return e instanceof Error ? e.message : String(e);
}

class SppPort implements Port {
  private closed = false;
  private readonly closeCbs: ((why: string) => void)[] = [];
  /** libuv reopens a tty for its own non-blocking fd and dup2s it over ours; when it did, both fds are closed. */
  private readonly ownFdSeparate: boolean;
  private readonly fh: FileHandle;
  private readonly stream: tty.ReadStream;
  private readonly policy: ObdPolicy;
  private readonly path: string;

  constructor(fh: FileHandle, stream: tty.ReadStream, policy: ObdPolicy, path: string) {
    this.fh = fh;
    this.stream = stream;
    this.policy = policy;
    this.path = path;
    const handleFd = (stream as unknown as { _handle?: { fd?: number } })._handle?.fd;
    this.ownFdSeparate = typeof handleFd === "number" && handleFd !== fh.fd;
    stream.on("error", (e: Error) => this.finish(`read error: ${e.message}`));
    stream.on("end", () => this.finish("the reader closed the link"));
    stream.on("close", () => this.finish("the reader closed the link"));
  }

  write(line: string): void {
    const v = judgeLine(this.policy, line);
    if (!v.allowed) throw lineRefused(line, v.reason);
    if (this.closed) throw unavailable(this.path, "the link is closed");
    try {
      writeSync(this.fh.fd, `${line}\r`, null, "latin1");
    } catch (e) {
      const err = unavailable(this.path, `write failed: ${errText(e)}`);
      this.close();
      throw err;
    }
  }

  onData(cb: (chunk: Buffer) => void): void {
    this.stream.on("data", (c: Buffer | string) => cb(typeof c === "string" ? Buffer.from(c, "latin1") : c));
  }

  onClose(cb: (why: string) => void): void {
    this.closeCbs.push(cb);
  }

  close(): void {
    this.finish("closed");
  }

  private finish(why: string): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.stream.setRawMode(false);
    } catch {
      // The link may already be gone.
    }
    this.stream.destroy();
    if (this.ownFdSeparate) void this.fh.close().catch(() => {});
    for (const cb of this.closeCbs) cb(why);
  }
}
