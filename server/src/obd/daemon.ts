import { spawn } from "node:child_process";
import { chmodSync, closeSync, constants, ftruncateSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { basename } from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import type { AuditEntry } from "../audit.js";
import { BridgeError, cleanText } from "../errors.js";
import { openBlePort } from "./blePort.js";
import { Dashboard, type DashboardEvent, type DashboardOptions } from "./dashboard.js";
import { dashboardPids } from "./dashboardMeta.js";
import { decodeDtcs, decodeVin, supportedPids } from "./decode.js";
import { LogEndedError, Logger, type LoggerObserver, type LoggerStatus } from "./logger.js";
import { PIDS, pidByKey, type PidDef } from "./pids.js";
import { buildRequest, type ObdPolicy, type ObdRequest } from "./policy.js";
import { lineRefused, openSppPort, O_EXLOCK, type Port } from "./port.js";
import { PRESET_NAMES, PRESETS, type PresetName } from "./presets.js";
import { LineSplitter, lockPath, obdDir, OPS, PROTOCOL_VERSION, sessionsDir, socketPath, type Op, type Response } from "./protocol.js";
import type { Reply } from "./reply.js";
import { ElmSession, type ElmInfo } from "./session.js";
import { SessionWriter, type EndLine, type SessionLine } from "./sessionFile.js";
import { readSession, summarise } from "./summary.js";

/**
 * `obdlogd`, the OBD recorder (design §5.3, docs/history/specs/2026-12-15-obd-bluetooth-logging-design.md;
 * logging spike §1, docs/history/spikes/2026-12-05-obd-logging-location-dashboard.md). One per user: it
 * holds an flock on `<dataDir>/obd/obdlogd.lock` for its lifetime: the exclusion between obdlogd
 * processes, taken before any reader is opened (it dies with the process, so a crash leaves no
 * stale lock). The device's own O_EXLOCK (port.ts) keeps out other programs that ask for a lock.
 * It owns the reader: never two sessions on the port at once.
 * - While a log runs, one-shot ops (`read`, `dtcs`, `health`) go through `Logger.runOneShot`,
 *   between two logger requests. With no log, they run on the daemon's own session, opened on
 *   demand and closed (with `ATPC`) after `sessionIdleMs` without an op or before a log starts.
 * - Lines are built from numbers by `buildRequest`; the socket never carries a line.
 * - `caffeinate -i -w <pid>` while recording; exits after `idleExitMs` with no log and no client.
 * - Audit: one line per log start, stop and end, one-shot op and refusal (`tool: "obdlogd:<op>"`).
 * - The live page (`dashboard`, spec 4.5 of docs/history/specs/2026-12-21-obd-live-dashboard-design.md):
 *   a listener on 127.0.0.1 started at the first `logStart` and kept until the recorder exits, fed
 *   by the logger's observer. It can neither fail nor delay a log, and it does not keep the recorder up.
 */

export interface KeepAwakeHold {
  stop(): void;
}

/** The reader the daemon owns: a Bluetooth serial device, or a Bluetooth LE one reached through the obd-ble helper. */
export type DaemonReader =
  | { kind: "spp"; path: string; protocol?: string | undefined }
  | { kind: "ble"; name: string; service: string; helperPath: string; protocol?: string | undefined };

/** What output calls the reader: the device path for spp, `<name> (Bluetooth LE)` for ble. */
export function readerLabel(reader: DaemonReader): string {
  return reader.kind === "spp" ? reader.path : `${reader.name} (Bluetooth LE)`;
}

/**
 * The reader as the live page names it: an spp device's file name only (`cu.VEEPEAK`), never its
 * folder, since any local user can read the page and a `~/…` path holds the user's name; a ble
 * reader by its label. `readerLabel` and the session header keep the full path.
 */
function pageReaderLabel(reader: DaemonReader): string {
  return reader.kind === "spp" ? basename(reader.path) : readerLabel(reader);
}

/** The default opener: `openSppPort` for spp, `openBlePort` (the obd-ble helper) for ble. Either judges every line by `policy`. */
function openReader(reader: DaemonReader, policy: ObdPolicy): Promise<Port> {
  return reader.kind === "spp"
    ? openSppPort(reader.path, policy)
    : openBlePort(policy, { helperPath: reader.helperPath, name: reader.name, service: reader.service });
}

export interface DaemonOptions {
  dataDir: string;
  reader: DaemonReader;
  policy: ObdPolicy;
  warnBelowVolts?: number | undefined;
  /** Default 300 000 (5 min). */
  idleExitMs?: number | undefined;
  /** The daemon's own session (no log running) closes after this long without an op (default 60 000). */
  sessionIdleMs?: number | undefined;
  /** Test seam: opens the reader (default `openSppPort(reader.path, policy)` for spp, `openBlePort(policy, …)` for ble). */
  openPort?: (reader: DaemonReader) => Promise<Port>;
  audit?: (e: AuditEntry) => Promise<void>;
  /** Test seam: holds off idle sleep while recording (default `caffeinate -i -w <pid>` on macOS). */
  keepAwake?: () => KeepAwakeHold;
  /** Diagnostics (default: none). */
  log?: (message: string) => void;
  /** Test seam: the protocol version this daemon speaks (default `PROTOCOL_VERSION`). */
  protocolVersion?: number;
  /** Test seam: the per-line reply timeout of the daemon's sessions (default ElmSession's, 3000 ms). */
  lineTimeoutMs?: number;
  /** The live page: absent, no listener (the Unix socket alone); `port`, the one to try first (else a free one). */
  dashboard?: { port?: number | undefined } | undefined;
  /** Test seam: starts the live page's listener (default `Dashboard.start`). */
  startDashboard?: ((opts: DashboardOptions) => Promise<Dashboard>) | undefined;
  /** Test seam: how long the live page's start may take before it counts as failed (default 2000 ms). */
  dashboardStartTimeoutMs?: number | undefined;
}

export interface DaemonHandle {
  /** False when another daemon holds the lock: nothing was started. */
  readonly listening: boolean;
  /** Settles when the daemon has closed (idle exit, `shutdown`, `close()`). */
  readonly done: Promise<void>;
  close(): Promise<void>;
}

const DEFAULT_IDLE_EXIT_MS = 300_000;
const DEFAULT_SESSION_IDLE_MS = 60_000;
/** The live page's start is awaited in logStart with the reader open: past this it counts as failed, so it can never stall a log. */
const DASHBOARD_START_TIMEOUT_MS = 2000;
const VOLTS_EVERY_SEC = 10;
const ATPC_TIMEOUT_MS = 1000;
const MAX_PIDS = 12;
/** The freeze-frame PIDs `dtcs` asks for after the DTC that stored the frame. */
const FREEZE_KEYS = ["fuel_status", "load", "coolant", "stft_b1", "ltft_b1", "stft_b2", "ltft_b2", "map", "rpm", "speed", "timing", "iat", "maf", "throttle"];

const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const codeOf = (e: unknown) => (e instanceof BridgeError ? e.code : "internal_error");

/** A session file's line as the live page's event: an `error` line is `readfail` (never `error`); the `type` is dropped; the header is not sent. */
function lineEvent(l: SessionLine): { event: DashboardEvent; data: object } | null {
  if (!("type" in l)) return { event: "sample", data: l };
  if (l.type === "header") return null;
  const { type, ...data } = l;
  return { event: type === "error" ? "readfail" : type, data };
}

/** The observer that feeds the live page: each line the logger writes and each link change. Never throws (`publish` does not). */
function dashboardObserver(dash: Dashboard): LoggerObserver {
  return {
    line: (l) => {
      const ev = lineEvent(l);
      if (ev !== null) dash.publish(ev.event, ev.data);
    },
    link: (up, reason) => dash.publish("link", { up, t: new Date().toISOString(), ...(reason === undefined ? {} : { reason }) }),
  };
}

/** The log header's `reader`: the device path for spp (as before ble existed), the name and service for ble; never the helper's path. */
function readerHeader(reader: DaemonReader, elm: string): Record<string, string> {
  return reader.kind === "spp" ? { path: reader.path, elm, transport: "bt-spp" } : { name: reader.name, service: reader.service, elm, transport: "bt-le" };
}

/**
 * An ElmSession that closes the protocol (`ATPC`, so the ELM stops its keep-alives on the K-line
 * and the DME can sleep) before it closes the port, unless its last line timed out: after a
 * timeout nothing is written "to unstick" the reader (Review Focus 2). Its closing (tracked) ends
 * when the port is released (`Port.released`: the Bluetooth LE helper has exited), so the next
 * session never meets the last one's helper on the reader.
 */
class GentleSession extends ElmSession {
  private lastTimedOut = false;
  private closing: Promise<void> | null = null;
  private readonly track: (p: Promise<void>) => void;
  private readonly link: Port;

  constructor(port: Port, protocol: string | undefined, track: (p: Promise<void>) => void, timeoutMs?: number) {
    super(port, { ...(protocol === undefined ? {} : { protocol }), ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    this.track = track;
    this.link = port;
  }

  /** Settles when the session's close has finished, the port released (at once if it was never closed). */
  whenClosed(): Promise<void> {
    return this.closing ?? Promise.resolve();
  }

  override send(line: string, timeoutMs?: number): Promise<Reply> {
    const p = timeoutMs === undefined ? super.send(line) : super.send(line, timeoutMs);
    p.then(
      () => {
        this.lastTimedOut = false;
      },
      (e: unknown) => {
        this.lastTimedOut = e instanceof BridgeError && e.code === "obd_timeout";
      },
    );
    return p;
  }

  override close(): void {
    if (this.closing !== null) return;
    const released = () => this.link.released ?? Promise.resolve();
    if (this.lastTimedOut) {
      super.close();
      this.closing = released();
    } else {
      this.closing = super
        .send("ATPC", ATPC_TIMEOUT_MS)
        .then(
          () => super.close(),
          () => super.close(),
        )
        .then(released);
    }
    this.track(this.closing);
  }
}

interface Own {
  session: GentleSession;
  info: ElmInfo;
  port: Port;
}

interface LogRun {
  logger: Logger;
  session: string;
  path: string;
  preset: string;
  label: string;
  defs: { def: PidDef; weight: number }[];
  info: ElmInfo;
  done: Promise<void>;
  /** `logStop` asked for the end (it writes the audit line, not `runLog`). */
  stopRequested: boolean;
  /** A reconnect's open the logger is waiting for, or null. */
  opening: Promise<Own> | null;
  endReason: string | null;
}

/** A `logStart` that has been asked for and is not a log yet: waiting its turn, or opening the reader. */
interface LogStart {
  /** `logStop` ended it: it must not become a log. */
  cancelled: boolean;
}

/** The lock: an flock taken by the open itself (macOS), or a pid file elsewhere (Linux CI; plan 9 dropped Linux as a target). */
interface Lock {
  release(): void;
}

function takeLock(path: string): Lock | null {
  if (process.platform === "darwin") {
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDWR | constants.O_CREAT | O_EXLOCK | constants.O_NONBLOCK, 0o600);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EAGAIN" || code === "EWOULDBLOCK") return null;
      throw e;
    }
    try {
      ftruncateSync(fd, 0);
      writeSync(fd, `${process.pid}\n`, 0);
    } catch {
      // Information only.
    }
    return { release: () => closeSync(fd) };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return {
        release: () => {
          try {
            unlinkSync(path);
          } catch {
            // Gone already.
          }
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number.parseInt(readFileSync(path, "utf8"), 10);
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) return null;
      try {
        unlinkSync(path); // A crashed daemon's.
      } catch {
        // Someone else removed it.
      }
    }
  }
  return null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function caffeinate(): KeepAwakeHold {
  if (process.platform !== "darwin") return { stop: () => {} };
  const child = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
  child.on("error", () => {});
  return {
    stop: () => {
      try {
        child.kill();
      } catch {
        // Gone already.
      }
    },
  };
}

/** A PID key (`rpm`) or hex (`0C`, `0x0c`): looked up in the PID table, never sent as text. */
const PidName = z.string().regex(/^[A-Za-z0-9_]{1,16}$/, "must be a PID key or hex");
const ReadArgs = z.strictObject({
  pids: z.array(PidName).min(1).max(MAX_PIDS),
  /** Only 01 is read; any other is built (so a refused one is refused as such) and then turned down. */
  service: z.number().int().optional(),
});
const LogStartArgs = z.strictObject({
  preset: z.enum(PRESET_NAMES).optional(),
  pids: z.array(PidName).min(1).max(MAX_PIDS).optional(),
  label: z.string().max(40).optional(),
  maxMinutes: z.number().int().min(1).max(600).optional(),
});
const NoArgs = z.strictObject({});

function parseArgs<T>(schema: z.ZodType<T>, op: string, args: unknown): T {
  const r = schema.safeParse(args ?? {});
  if (!r.success) {
    const first = r.error.issues[0];
    throw new BridgeError("invalid_arguments", `Bad arguments for ${op}: ${first ? `${first.path.join(".") || "(root)"}: ${first.message}` : "invalid"}.`);
  }
  return r.data;
}

function pidDef(keyOrHex: string): PidDef {
  const def = pidByKey(keyOrHex);
  if (!def) throw new BridgeError("invalid_arguments", `Unknown OBD PID "${cleanText(keyOrHex, 20)}": use a key from the PID table (rpm, coolant, …) or its hex.`);
  return def;
}

/** Builds a line from numbers; a refusal is `[obd_line_refused]` with its rule, nothing sent. */
function line(policy: ObdPolicy, r: ObdRequest): string {
  const built = buildRequest(policy, r);
  if ("refused" in built) throw lineRefused(describe(r), built.refused);
  return built.line;
}

function describe(r: ObdRequest): string {
  const s = Number.isInteger(r.service) && r.service >= 0 && r.service <= 0xff ? hex2(r.service) : "??";
  return `service ${s}${r.pid === undefined ? "" : ` PID ${Number.isInteger(r.pid) ? hex2(r.pid) : "??"}`}`;
}

/** A PID value from a `4x <pid> [frame] data…` reply, or why there is none. */
function pidValue(def: PidDef, reply: Reply, service: number, frame?: number): { value: number } | { status: string } {
  if (reply.kind === "status") return { status: reply.status };
  if (reply.kind !== "frames") return { status: "mismatch" };
  if (reply.frames.length === 0) return { status: "no_data" };
  const skip = frame === undefined ? 2 : 3;
  const f = reply.frames.find(
    (fr) => fr.bytes[0] === 0x40 + service && fr.bytes[1] === def.pid && (frame === undefined || fr.bytes[2] === frame) && fr.bytes.length >= skip + def.bytes,
  );
  if (!f) return { status: "mismatch" };
  return { value: round3(def.decode(f.bytes.slice(skip, skip + def.bytes))) };
}

/** `ATRV` at the start of an op (design §5.9): the port voltage, or null when the reader gave none in time. */
async function opVolts(s: ElmSession): Promise<number | null> {
  try {
    return await s.volts();
  } catch (e) {
    if (e instanceof BridgeError && e.code === "obd_timeout") return null;
    throw e;
  }
}

const sourceHex = (n: number) => n.toString(16).toUpperCase().padStart(n > 0xff ? 3 : 2, "0");

export async function startDaemon(opts: DaemonOptions): Promise<DaemonHandle> {
  const sock = socketPath(opts.dataDir);
  const dir = obdDir(opts.dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const lock = takeLock(lockPath(opts.dataDir));
  if (lock === null) {
    opts.log?.("another obdlogd holds the lock; exiting");
    return { listening: false, done: Promise.resolve(), close: async () => {} };
  }
  try {
    const d = new Daemon(opts, sock, lock);
    await d.listen();
    return d;
  } catch (e) {
    lock.release();
    throw e;
  }
}

class Daemon implements DaemonHandle {
  readonly listening = true;
  readonly done: Promise<void>;
  private resolveDone: () => void = () => {};
  private readonly opts: DaemonOptions;
  private readonly sock: string;
  private readonly lock: Lock;
  private readonly server: Server;
  private readonly version: number;
  private readonly clients = new Set<Socket>();
  private readonly openPort: (reader: DaemonReader) => Promise<Port>;
  private readonly idleExitMs: number;
  private readonly sessionIdleMs: number;
  private own: Own | null = null;
  private log: LogRun | null = null;
  private lastLog: LogRun | null = null;
  /** The starts in flight: `logStop`, `shutdown` and a second bridge version see a log here before `log` is set. */
  private readonly starts = new Set<LogStart>();
  private awake: KeepAwakeHold | null = null;
  private readonly closings = new Set<Promise<void>>();
  /** Reconnect opens of a log stopped while they were pending: each ends once its session (if any) has closed. */
  private readonly orphans = new Set<Promise<void>>();
  private queue: Promise<unknown> = Promise.resolve();
  private busy = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionTimer: ReturnType<typeof setTimeout> | null = null;
  private closing: Promise<void> | null = null;
  /** The live page's listener, once started (at the first `logStart` with `opts.dashboard`); null before, or when its start failed. */
  private dashboard: Dashboard | null = null;

  constructor(opts: DaemonOptions, sock: string, lock: Lock) {
    this.opts = opts;
    this.sock = sock;
    this.lock = lock;
    this.version = opts.protocolVersion ?? PROTOCOL_VERSION;
    this.idleExitMs = opts.idleExitMs ?? DEFAULT_IDLE_EXIT_MS;
    this.sessionIdleMs = opts.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS;
    this.openPort = opts.openPort ?? ((reader) => openReader(reader, opts.policy));
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });
    this.server = createServer((s) => this.onClient(s));
  }

  async listen(): Promise<void> {
    // We hold the lock, so a socket file here is a dead daemon's.
    try {
      unlinkSync(this.sock);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.sock, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    // The folder is 0700 already; the socket itself 0600 as well.
    chmodSync(this.sock, 0o600);
    this.opts.log?.(`listening on ${this.sock} (pid ${process.pid})`);
    this.armIdle();
  }

  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown(): Promise<void> {
    this.clearIdle();
    if (this.sessionTimer !== null) clearTimeout(this.sessionTimer);
    this.server.close();
    const run = this.log;
    if (run !== null) {
      this.stopLog(run, "obdlogd stopped");
      await run.done;
    }
    await this.queue.catch(() => {});
    this.closeOwn();
    await Promise.all([...this.orphans]);
    await this.settle();
    // After the log's end went out on it; it ends every viewer's connection, so it never waits for a browser.
    const dash = this.dashboard;
    this.dashboard = null;
    if (dash !== null) {
      try {
        await dash.close();
      } catch (e) {
        this.opts.log?.(`dashboard: close failed (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    try {
      unlinkSync(this.sock);
    } catch {
      // Gone already.
    }
    // The lock goes before the clients do: a client that saw its connection close can start the next daemon.
    this.lock.release();
    for (const c of this.clients) c.destroy();
    this.opts.log?.("closed");
    this.resolveDone();
  }

  // ---- connections ----

  private onClient(s: Socket): void {
    if (this.closing !== null) {
      s.destroy();
      return;
    }
    this.clients.add(s);
    this.clearIdle();
    const splitter = new LineSplitter(
      (l) => void this.onLine(s, l),
      () => {
        this.reply(s, { v: this.version, id: 0, ok: false, code: "invalid_arguments", message: "Request line too long." });
        s.end();
      },
    );
    s.on("data", (c) => splitter.push(c));
    s.on("error", () => {});
    s.on("close", () => {
      this.clients.delete(s);
      this.armIdle();
    });
  }

  private reply(s: Socket, r: Response): void {
    if (!s.destroyed) s.write(`${JSON.stringify(r)}\n`);
  }

  private async onLine(s: Socket, text: string): Promise<void> {
    let req: { v?: unknown; id?: unknown; op?: unknown; args?: unknown };
    try {
      const v: unknown = JSON.parse(text);
      if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
      req = v as typeof req;
    } catch {
      this.reply(s, { v: this.version, id: 0, ok: false, code: "invalid_arguments", message: "A request is one JSON object per line." });
      return;
    }
    const id = typeof req.id === "number" && Number.isSafeInteger(req.id) ? req.id : 0;
    const op = typeof req.op === "string" && (OPS as readonly string[]).includes(req.op) ? (req.op as Op) : null;
    if (req.v !== this.version && op !== "shutdown") {
      this.reply(s, {
        v: this.version,
        id,
        ok: false,
        code: "obd_version_mismatch",
        message: `This OBD recorder speaks protocol ${this.version}, the request ${cleanText(String(req.v), 20)}.`,
        running: this.log !== null || this.startPending(),
      });
      return;
    }
    if (op === null) {
      this.reply(s, { v: this.version, id, ok: false, code: "invalid_arguments", message: `Unknown op "${cleanText(String(req.op), 40)}".` });
      return;
    }
    this.busy++;
    try {
      const result = await this.dispatch(op, req.args);
      this.reply(s, { v: this.version, id, ok: true, result });
      if (op === "shutdown") void this.close();
    } catch (e) {
      const err = e instanceof BridgeError ? e : new BridgeError("internal_error", e instanceof Error ? e.message : String(e));
      if (!(e instanceof BridgeError)) this.opts.log?.(`internal error in ${op}: ${err.message}`);
      const r: Response = { v: this.version, id, ok: false, code: err.code, message: err.message };
      if (err.rule !== undefined) r.rule = err.rule;
      this.reply(s, r);
    } finally {
      this.busy--;
      this.armIdle();
    }
  }

  private dispatch(op: Op, args: unknown): Promise<unknown> {
    switch (op) {
      case "logStatus":
        parseArgs(NoArgs, op, args);
        return Promise.resolve(this.status());
      case "logStart":
        return this.audited(op, undefined, () => this.logStart(parseArgs(LogStartArgs, op, args)));
      case "logStop":
        parseArgs(NoArgs, op, args);
        return this.logStop();
      case "read":
        return this.readOp(args);
      case "dtcs":
        return this.audited(op, undefined, () => {
          parseArgs(NoArgs, op, args);
          return this.withReader((s, info) => this.dtcs(s, info));
        });
      case "health":
        return this.audited(op, undefined, () => {
          parseArgs(NoArgs, op, args);
          return this.withReader((s, info) => this.health(s, info));
        });
      case "shutdown":
        if (this.log !== null) {
          return Promise.reject(new BridgeError("obd_busy", `An OBD log is running (${this.log.session}); stop it before the recorder can exit.`));
        }
        if (this.startPending()) return Promise.reject(new BridgeError("obd_busy", "An OBD log is starting; stop it before the recorder can exit."));
        return Promise.resolve({ exiting: true });
    }
  }

  private async audited<T>(op: string, job: string | undefined, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    let outcome = "ok";
    let rule: string | undefined;
    try {
      return await fn();
    } catch (e) {
      outcome = codeOf(e);
      if (e instanceof BridgeError) rule = e.rule;
      throw e;
    } finally {
      await this.audit({ time: new Date(), tool: `obdlogd:${op}`, outcome, durationMs: performance.now() - t0, job, rule });
    }
  }

  private async audit(e: AuditEntry): Promise<void> {
    try {
      await this.opts.audit?.(e);
    } catch (err) {
      this.opts.log?.(`audit failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---- the live page ----

  /**
   * Starts the live page's listener when the options ask for one and it is not up: inside
   * `logStart`'s serial section, so never for a one-shot op. A failure, or a start that has not come
   * within DASHBOARD_START_TIMEOUT_MS, is logged and audited with its code, and the log starts
   * without it; the next `logStart` tries again. A start that comes after the limit is closed. Never rejects.
   */
  private async ensureDashboard(): Promise<void> {
    const want = this.opts.dashboard;
    if (want === undefined || this.dashboard !== null || this.closing !== null) return;
    const t0 = performance.now();
    const start = this.opts.startDashboard ?? ((o: DashboardOptions) => Dashboard.start(o));
    const limitMs = this.opts.dashboardStartTimeoutMs ?? DASHBOARD_START_TIMEOUT_MS;
    try {
      const starting = start({ port: want.port, log: (m) => this.opts.log?.(m) });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Too late to be used: a listener that comes after all is closed, never kept or leaked.
          starting.then(
            (late) => late.close().catch(() => {}),
            () => {},
          );
          reject(new Error(`the live page did not start within ${limitMs} ms`));
        }, limitMs);
      });
      let dash: Dashboard;
      try {
        dash = await Promise.race([starting, limit]);
      } finally {
        clearTimeout(timer);
      }
      if (this.closing !== null) {
        await dash.close();
        return;
      }
      this.dashboard = dash;
      this.opts.log?.(`dashboard: live page on ${dash.url}`);
      await this.audit({ time: new Date(), tool: "obdlogd:dashboard", outcome: "ok", durationMs: performance.now() - t0, job: `127.0.0.1:${dash.port}` });
    } catch (e) {
      this.opts.log?.(`dashboard: not started (${e instanceof Error ? e.message : String(e)}); the log starts without it`);
      await this.audit({
        time: new Date(),
        tool: "obdlogd:dashboard",
        outcome: codeOf(e),
        durationMs: performance.now() - t0,
        job: want.port === undefined ? undefined : `127.0.0.1:${want.port}`,
      });
    }
  }

  /** `dashboardUrl` for a result, while the listener is up. */
  private dashboardField(): { dashboardUrl?: string } {
    return this.dashboard === null ? {} : { dashboardUrl: this.dashboard.url };
  }

  // ---- idle ----

  private clearIdle(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private idle(): boolean {
    return this.clients.size === 0 && this.log === null && this.busy === 0 && this.closing === null;
  }

  private armIdle(): void {
    this.clearIdle();
    if (!this.idle()) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.idle()) {
        this.opts.log?.(`idle for ${this.idleExitMs} ms; exiting`);
        void this.close();
      }
    }, this.idleExitMs);
  }

  // ---- the reader ----

  /** One op at a time on the reader (the log's start included), in arrival order. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Whether a log is on its way (a start that `logStop` has already ended is not). */
  private startPending(): boolean {
    return [...this.starts].some((s) => !s.cancelled);
  }

  /** Refuses reader work once the recorder is closing: what it opened or started would outlive the close. */
  private refuseIfClosing(): void {
    if (this.closing !== null) throw new BridgeError("obd_no_daemon", "The OBD recorder (obdlogd) is closing, so this was not done. Ask again once: the next call starts a new recorder.");
  }

  private async settle(): Promise<void> {
    while (this.closings.size > 0) await Promise.all([...this.closings]);
  }

  private track = (p: Promise<void>): void => {
    this.closings.add(p);
    void p.finally(() => this.closings.delete(p));
  };

  /** Opens the reader and runs `init()`; waits for an earlier session's close (and a stopped log's pending open) first. */
  private async openSession(): Promise<Own> {
    // The orphans there are now: never this open itself, which an orphan may later become.
    await Promise.all([...this.orphans]);
    await this.settle();
    const port = await this.openPort(this.opts.reader);
    const session = new GentleSession(port, this.opts.reader.protocol, this.track, this.opts.lineTimeoutMs);
    try {
      const info = await session.init();
      return { session, info, port };
    } catch (e) {
      session.close();
      await this.settle();
      throw e;
    }
  }

  private closeOwn(): void {
    const own = this.own;
    this.own = null;
    if (this.sessionTimer !== null) clearTimeout(this.sessionTimer);
    this.sessionTimer = null;
    own?.session.close();
  }

  /**
   * Runs a one-shot op: through the logger while a log runs, else on the daemon's own session. A
   * log that has ended (its logger is done, `runLog` not yet) is no log: the op runs on the
   * daemon's own session, which opens once the log's session has closed. Refused once the recorder is closing.
   */
  private withReader<T>(fn: (s: ElmSession, info: ElmInfo) => Promise<T>): Promise<T> {
    return this.serial(async () => {
      const run = this.log;
      if (run !== null) {
        const info = run.info;
        try {
          return await run.logger.runOneShot((s) => fn(s, info));
        } catch (e) {
          if (!(e instanceof LogEndedError)) throw e;
        }
      }
      this.refuseIfClosing();
      if (this.own === null) {
        const own = await this.openSession();
        own.port.onClose(() => {
          if (this.own === own) this.closeOwn();
        });
        this.own = own;
      }
      const own = this.own;
      try {
        return await fn(own.session, own.info);
      } finally {
        if (this.own === own) {
          if (this.sessionTimer !== null) clearTimeout(this.sessionTimer);
          this.sessionTimer = setTimeout(() => {
            this.sessionTimer = null;
            void this.serial(async () => {
              if (this.own === own) this.closeOwn();
              await this.settle();
            });
          }, this.sessionIdleMs);
        }
      }
    });
  }

  // ---- ops ----

  private async readOp(rawArgs: unknown): Promise<unknown> {
    const t0 = performance.now();
    let args: z.infer<typeof ReadArgs> | null = null;
    try {
      args = parseArgs(ReadArgs, "read", rawArgs);
      const a = args;
      const service = a.service ?? 0x01;
      const defs = a.pids.map(pidDef);
      // Every line is built (and judged) before anything is sent: a refusal sends nothing.
      const reqs = defs.map((def) => ({ def, line: line(this.opts.policy, { service, pid: def.pid }) }));
      if (service !== 0x01) throw new BridgeError("invalid_arguments", "read reads service 01 (current data) only.");
      const result = await this.withReader(async (s) => {
        const volts = await opVolts(s);
        const values = [];
        for (const r of reqs) {
          let v: { value: number } | { status: string };
          try {
            v = pidValue(r.def, await s.send(r.line), 0x01);
          } catch (e) {
            if (e instanceof BridgeError && e.code === "obd_timeout") v = { status: "timeout" };
            else throw e;
          }
          values.push({
            pid: hex2(r.def.pid),
            key: r.def.key,
            name: r.def.name,
            unit: r.def.unit,
            value: "value" in v ? v.value : null,
            ...("status" in v ? { status: v.status } : {}),
          });
        }
        return { volts, values };
      });
      await this.auditRead(t0, "ok", a.pids, undefined);
      return result;
    } catch (e) {
      await this.auditRead(t0, codeOf(e), args?.pids, e instanceof BridgeError ? e.rule : undefined);
      throw e;
    }
  }

  private auditRead(t0: number, outcome: string, pids: string[] | undefined, rule: string | undefined): Promise<void> {
    return this.audit({
      time: new Date(),
      tool: "obdlogd:read",
      outcome,
      durationMs: performance.now() - t0,
      job: pids?.map((p) => cleanText(p, 16)).join(","),
      rule,
    });
  }

  private async dtcs(s: ElmSession, info: ElmInfo): Promise<unknown> {
    const p = this.opts.policy;
    const protocol = info.protocol ?? "kwp";
    const frames = async (l: string) => {
      const r = await s.send(l);
      return r.kind === "frames" ? r.frames : [];
    };
    const perSource = (list: { source: number; codes: string[] }[]) => list.map((x) => ({ source: sourceHex(x.source), codes: x.codes }));

    const volts = await opVolts(s);
    const milDef = pidDef("dtc_count");
    const milFrames = await frames(line(p, { service: 0x01, pid: milDef.pid }));
    const milFrame = milFrames.find((f) => f.bytes[0] === 0x41 && f.bytes[1] === 0x01 && f.bytes.length >= 3);
    const a = milFrame?.bytes[2];
    const stored = perSource(decodeDtcs(await frames(line(p, { service: 0x03 })), protocol));
    const pending = perSource(decodeDtcs(await frames(line(p, { service: 0x07 })), protocol));

    // The freeze frame: PID 02 is the DTC that stored it; 0000 means there is none.
    const ffFrames = await frames(line(p, { service: 0x02, pid: 0x02, frame: 0x00 }));
    const ff = ffFrames.find((f) => f.bytes[0] === 0x42 && f.bytes[1] === 0x02 && f.bytes[2] === 0x00 && f.bytes.length >= 5);
    let dtc: string | null = null;
    const values: { pid: string; key: string; name: string; unit: string; value: number | null; status?: string }[] = [];
    let incomplete = false;
    if (ff && (ff.bytes[3] !== 0 || ff.bytes[4] !== 0)) {
      dtc = decodeDtcs([{ source: ff.source, bytes: [0x43, ff.bytes[3] ?? 0, ff.bytes[4] ?? 0] }], "kwp")[0]?.codes[0] ?? null;
      for (const key of FREEZE_KEYS) {
        const def = pidDef(key);
        let reply: Reply;
        try {
          reply = await s.send(line(p, { service: 0x02, pid: def.pid, frame: 0x00 }));
        } catch (e) {
          // A reader that stopped answering is not asked the other PIDs: each would wait a timeout, and the call would outlast the client.
          if (e instanceof BridgeError && e.code === "obd_timeout") {
            incomplete = true;
            break;
          }
          throw e;
        }
        const v = pidValue(def, reply, 0x02, 0x00);
        if ("value" in v) values.push({ pid: hex2(def.pid), key: def.key, name: def.name, unit: def.unit, value: v.value });
      }
    }
    return {
      volts,
      mil: a === undefined ? null : (a & 0x80) !== 0,
      count: a === undefined ? null : a & 0x7f,
      stored,
      pending,
      freezeFrame: { dtc, values, ...(incomplete ? { incomplete: true } : {}) },
    };
  }

  private async health(s: ElmSession, info: ElmInfo): Promise<unknown> {
    const p = this.opts.policy;
    const volts = await s.volts();
    const sources = new Set<number>();
    const supported = new Set<number>();
    // 0100, then 0120, 0140, … while the last PID of a bitmap says the next one is there.
    for (let base = 0x00; base <= 0x40; base += 0x20) {
      const r = await s.send(line(p, { service: 0x01, pid: base }));
      if (r.kind !== "frames") break;
      let next = false;
      for (const f of r.frames) {
        if (f.bytes[0] !== 0x41 || f.bytes[1] !== base || f.bytes.length < 6) continue;
        sources.add(f.source);
        for (const pid of supportedPids(base, f.bytes.slice(2, 6))) {
          if (pid === base + 0x20) next = true;
          else supported.add(pid);
        }
      }
      if (!next) break;
    }
    let vin: string | null = null;
    try {
      const r = await s.send(line(p, { service: 0x09, pid: 0x02 }));
      vin = r.kind === "frames" ? decodeVin(r.frames) : null;
    } catch (e) {
      if (!(e instanceof BridgeError && e.code === "obd_timeout")) throw e;
    }
    return {
      reader: readerLabel(this.opts.reader),
      elm: info.elm,
      protocol: info.protocol,
      dpn: info.dpn,
      volts,
      sources: [...sources].map(sourceHex),
      supported: [...supported]
        .sort((x, y) => x - y)
        .map((pid) => {
          const def = PIDS.find((d) => d.pid === pid);
          return { pid: hex2(pid), key: def?.key ?? null, name: def?.name ?? null };
        }),
      vin,
      log: this.log === null ? { running: false } : { running: true, session: this.log.session },
    };
  }

  /**
   * Starts a log. Until it is one it is in `starts`, so a stop or a close that comes while the
   * reader opens (seconds; a Bluetooth LE scan up to ~20) is not missed: `check` refuses it
   * before and after each wait, and from the last `check` to `this.log = run` nothing is awaited.
   */
  private async logStart(a: z.infer<typeof LogStartArgs>): Promise<unknown> {
    if (a.preset !== undefined && a.pids !== undefined) throw new BridgeError("invalid_arguments", "Give a preset or a PID list, not both.");
    const preset: PresetName | "custom" = a.pids !== undefined ? "custom" : (a.preset ?? "drive");
    const defs: { def: PidDef; weight: number }[] = [];
    if (a.pids !== undefined) {
      for (const k of a.pids) {
        const def = pidDef(k);
        if (!defs.some((d) => d.def.pid === def.pid)) defs.push({ def, weight: 1 });
      }
    } else {
      for (const { key, weight } of PRESETS[preset as PresetName]) defs.push({ def: pidDef(key), weight });
    }
    // Built (and judged) before the reader is opened: a refusal opens nothing.
    for (const { def } of defs) line(this.opts.policy, { service: 0x01, pid: def.pid });
    const label = a.label ?? preset;

    const start: LogStart = { cancelled: false };
    const check = () => {
      this.refuseIfClosing();
      if (start.cancelled) throw new BridgeError("cancelled", "The log was stopped (obd_log_stop) before it had started: nothing was recorded.");
    };
    this.starts.add(start);
    return this.serial(async () => {
      check();
      if (this.log !== null) {
        throw new BridgeError("obd_busy", `An OBD log is already running (${this.log.session}). Stop it first (obd_log_stop).`);
      }
      // Never two sessions on the port: the daemon's own one closes (ATPC) first.
      this.closeOwn();
      const first = await this.openSession().catch((e: unknown) => {
        // A start the user stopped says so, whether or not the reader would have opened.
        if (start.cancelled) check();
        throw e;
      });
      try {
        check();
        // Before the session file: its wait must not fall between the last check and the log.
        await this.ensureDashboard();
        check();
      } catch (e) {
        first.session.close();
        throw e;
      }
      const dash = this.dashboard;
      const now = new Date();
      const header = {
        started: now.toISOString(),
        label,
        preset,
        reader: readerHeader(this.opts.reader, first.info.elm),
        protocol: first.info.protocol,
        dpn: first.info.dpn,
        pids: defs.map(({ def, weight }) => ({ pid: hex2(def.pid), key: def.key, name: def.name, unit: def.unit, weight })),
        voltageEverySec: VOLTS_EVERY_SEC,
        ...(a.maxMinutes !== undefined ? { maxMinutes: a.maxMinutes } : {}),
      };
      let writer: SessionWriter;
      try {
        writer = SessionWriter.create(sessionsDir(this.opts.dataDir), label, header, now);
      } catch (e) {
        first.session.close();
        throw e;
      }
      let pending: GentleSession | null = first.session;
      const logger = new Logger(
        {
          session: async () => {
            if (pending !== null) {
              const s = pending;
              pending = null;
              return s;
            }
            const opening = this.openSession();
            run.opening = opening;
            try {
              return (await opening).session;
            } finally {
              if (run.opening === opening) run.opening = null;
            }
          },
          writer,
          clock: { now: () => new Date(), mono: () => performance.now() },
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          policy: this.opts.policy,
          observer: dash === null ? undefined : dashboardObserver(dash),
        },
        {
          weights: Object.fromEntries(defs.map(({ def, weight }) => [def.key, weight])),
          voltsEverySec: VOLTS_EVERY_SEC,
          ...(a.maxMinutes !== undefined ? { maxDurationMs: a.maxMinutes * 60_000 } : {}),
          ...(this.opts.warnBelowVolts !== undefined ? { warnBelowVolts: this.opts.warnBelowVolts } : {}),
        },
      );
      const session = writer.name.slice(0, -".jsonl".length);
      const run: LogRun = {
        logger,
        session,
        path: writer.path,
        preset,
        label,
        defs,
        info: first.info,
        endReason: null,
        done: Promise.resolve(),
        stopRequested: false,
        opening: null,
      };
      dash?.beginLog({
        session,
        label,
        preset,
        started: header.started,
        reader: pageReaderLabel(this.opts.reader),
        protocol: first.info.protocol ?? "",
        voltageEverySec: VOLTS_EVERY_SEC,
        ...(a.maxMinutes !== undefined ? { maxMinutes: a.maxMinutes } : {}),
        pids: dashboardPids(defs, { warnBelowVolts: this.opts.warnBelowVolts }),
      });
      this.awake = (this.opts.keepAwake ?? caffeinate)();
      this.log = run;
      this.clearIdle();
      run.done = this.runLog(run);
      const total = defs.reduce((n, d) => n + d.weight, 0);
      return {
        session,
        preset,
        label,
        pids: header.pids,
        voltageEverySec: VOLTS_EVERY_SEC,
        ...(a.maxMinutes !== undefined ? { maxMinutes: a.maxMinutes } : {}),
        /** An estimate from 5 requests/s until stage 2 measures the reader. */
        estimatedRatePerSec: Object.fromEntries(defs.map(({ def, weight }) => [def.key, Math.round(((5 * weight) / total) * 100) / 100])),
        ...this.dashboardField(),
      };
    }).finally(() => this.starts.delete(start));
  }

  /** Runs the logger to its end, then releases the reader and the keep-awake. Never rejects. */
  private async runLog(run: LogRun): Promise<void> {
    const t0 = performance.now();
    let outcome = "ok";
    try {
      await run.logger.run();
    } catch (e) {
      outcome = codeOf(e);
      this.opts.log?.(`log ${run.session} ended with an error: ${e instanceof Error ? e.message : String(e)}`);
    }
    await this.settle();
    this.awake?.stop();
    this.awake = null;
    try {
      const end = readSession(run.path).lines.find((l): l is EndLine => "type" in l && l.type === "end");
      run.endReason = end?.reason ?? null;
    } catch {
      run.endReason = null;
    }
    if (this.log === run) this.log = null;
    this.lastLog = run;
    if (!run.stopRequested || outcome !== "ok") await this.audit({ time: new Date(), tool: "obdlogd:logEnd", outcome, durationMs: performance.now() - t0, job: run.endReason ?? undefined });
    this.armIdle();
  }

  private async logStop(): Promise<unknown> {
    const run = this.log;
    const t0 = performance.now();
    const starting = this.startPending();
    for (const s of this.starts) s.cancelled = true;
    if (run === null) {
      if (starting) {
        // Answered at once: the start ends by itself when its open does, and closes what it opened.
        await this.audit({ time: new Date(), tool: "obdlogd:logStop", outcome: "ok", durationMs: performance.now() - t0, job: "(starting)" });
        return { stopped: false, starting: true };
      }
      const last = this.lastLog;
      return last === null ? { stopped: false } : { stopped: false, session: last.session, endReason: last.endReason, summary: this.summary(last) };
    }
    run.stopRequested = true;
    this.stopLog(run, "stopped by the user");
    await run.done;
    await this.audit({ time: new Date(), tool: "obdlogd:logStop", outcome: "ok", durationMs: performance.now() - t0, job: run.session });
    return { stopped: true, session: run.session, endReason: run.endReason, summary: this.summary(run) };
  }

  /**
   * Stops a log at once, even while its reconnect's open is pending (a Bluetooth LE scan can take
   * ~20 s). That open becomes an orphan: when it brings a session, the session is closed (ATPC,
   * the helper gone), and the next session waits for that (`openSession`), not the stop.
   */
  private stopLog(run: LogRun, reason: string): void {
    run.logger.stop(reason);
    const late = run.opening;
    if (late === null) return;
    run.opening = null;
    const orphan = late.then(
      (own) => {
        own.session.close();
        return own.session.whenClosed();
      },
      () => undefined,
    );
    this.orphans.add(orphan);
    void orphan.finally(() => this.orphans.delete(orphan));
  }

  private summary(run: LogRun): string {
    return summarise(readSession(run.path), this.opts.warnBelowVolts !== undefined ? { thresholds: { voltsLow: this.opts.warnBelowVolts } } : {});
  }

  private status(): unknown {
    const run = this.log ?? this.lastLog;
    if (run === null) return { running: false, samples: 0, gaps: 0, pids: [], ...this.dashboardField() };
    const st: LoggerStatus = run.logger.status();
    const pids = Object.keys({ ...st.ratePerPid, ...st.last }).map((pid) => {
      const def = pid === "ATRV" ? undefined : pidByKey(pid);
      return {
        pid,
        key: def?.key ?? (pid === "ATRV" ? "volts" : pid),
        name: def?.name ?? (pid === "ATRV" ? "Voltage at the OBD port (ATRV)" : pid),
        unit: def?.unit ?? (pid === "ATRV" ? "V" : ""),
        ratePerSec: st.ratePerPid[pid] ?? 0,
        ...(st.last[pid] !== undefined ? { last: st.last[pid] } : {}),
      };
    });
    return {
      running: st.running,
      session: run.session,
      label: run.label,
      preset: run.preset,
      startedAt: st.startedAt,
      elapsedMs: Math.round(st.elapsedMs),
      samples: st.samples,
      gaps: st.gaps,
      pids,
      ...(st.running ? {} : { endReason: run.endReason }),
      ...this.dashboardField(),
    };
  }
}
