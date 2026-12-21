import { constants, promises as fsp, writeSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import tty from "node:tty";
import { BridgeError, cleanText } from "../errors.js";
import { judgeLine, type ObdPolicy } from "./policy.js";

/**
 * The byte link to the OBD reader. One implementation here (Bluetooth Classic SPP, a /dev/cu.*
 * serial device) and a scripted fake for tests (test/obd/fakeElm.ts). Every implementation runs
 * `judgeLine` inside `write`, last thing before a byte leaves the Mac: a refused line throws
 * `[obd_line_refused]` and nothing is written (spike §3, docs/history/spikes/2026-12-05-obd-reader-and-transport.md).
 */
export interface Port {
  /** Writes `line` + CR after the gate; throws `[obd_line_refused]` with nothing written. */
  write(line: string): void;
  onData(cb: (chunk: Buffer) => void): void;
  /** Called once, when the port closes: `close()` ("closed") or the link dropping. */
  onClose(cb: (why: string) => void): void;
  close(): void;
  /**
   * Resolves when the port's resources are really released (the Bluetooth LE helper has exited),
   * which can be later than `close()` returns. A port without it is released when `close()` returns.
   */
  readonly released?: Promise<void>;
}

/**
 * macOS `O_EXLOCK` (sys/fcntl.h): an exclusive flock taken by the open itself, on that open file
 * description; another open with it (or with `O_SHLOCK`, or an flock) fails with EAGAIN under
 * `O_NONBLOCK`. Node passes the number through to open(2). A program that takes no lock (screen,
 * a plain `open()`) is not stopped by it.
 */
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
 * Bluetooth device can otherwise block while macOS pages it). On macOS, first a second fd,
 * `O_RDONLY|O_NOCTTY|O_NONBLOCK|O_EXLOCK`, that only holds the device's lock for the port's
 * lifetime: the stream's own fd cannot, since libuv reopens a tty for its non-blocking fd and
 * dup2s that over ours, and the lock lives on the description it replaced. So another program
 * that asks for the lock (O_EXLOCK, flock) is refused while the port is open, and this open fails
 * when one holds it. Programs that take no lock are not refused. Both opens together must settle
 * within `openTimeoutMs`, else `[obd_reader_unavailable]`; a handle that settles later is closed
 * then, and the lock fd is closed on every path that does not return a port.
 */
export async function openSppPort(path: string, policy: ObdPolicy, opts: OpenSppOptions = {}): Promise<Port> {
  const open = opts.open ?? ((p: string, f: number) => fsp.open(p, f));
  const timeoutMs = opts.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
  const flags = constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK;
  const lockFlags = process.platform === "darwin" ? constants.O_RDONLY | constants.O_NOCTTY | constants.O_NONBLOCK | O_EXLOCK : null;

  let timedOut = false;
  const handles: FileHandle[] = [];
  const closeAll = () => {
    for (const h of handles.splice(0)) void h.close().catch(() => {});
  };
  /** One open(2); a handle that arrives after the timeout is closed at once. */
  const openOne = async (f: number): Promise<FileHandle> => {
    const h = await open(path, f);
    if (timedOut) {
      void h.close().catch(() => {});
      throw unavailable(path, `no answer to open within ${timeoutMs} ms`);
    }
    handles.push(h);
    return h;
  };
  const both = (async () => {
    const lock = lockFlags === null ? null : await openOne(lockFlags);
    const fh = await openOne(flags);
    return { lock, fh };
  })();

  const { lock, fh } = await new Promise<{ lock: FileHandle | null; fh: FileHandle }>((resolve, reject) => {
    const timer = setTimeout(() => {
      timedOut = true;
      closeAll();
      reject(unavailable(path, `no answer to open within ${timeoutMs} ms`));
    }, timeoutMs);
    both.then(
      (r) => {
        clearTimeout(timer);
        resolve(r);
      },
      (e: unknown) => {
        clearTimeout(timer);
        closeAll();
        if (!timedOut) reject(e instanceof BridgeError ? e : unavailable(path, errText(e)));
      },
    );
  });

  let stream: tty.ReadStream;
  try {
    stream = new tty.ReadStream(fh.fd);
    stream.setRawMode(true);
  } catch (e) {
    await fh.close().catch(() => {});
    await lock?.close().catch(() => {});
    throw unavailable(path, `not a serial device: ${errText(e)}`);
  }
  return new SppPort(fh, lock, stream, policy, path);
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
  /** macOS: the fd that holds the device's O_EXLOCK until the port closes (null elsewhere). */
  private readonly lock: FileHandle | null;
  private readonly stream: tty.ReadStream;
  private readonly policy: ObdPolicy;
  private readonly path: string;

  constructor(fh: FileHandle, lock: FileHandle | null, stream: tty.ReadStream, policy: ObdPolicy, path: string) {
    this.fh = fh;
    this.lock = lock;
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
    void this.lock?.close().catch(() => {});
    for (const cb of this.closeCbs) cb(why);
  }
}
