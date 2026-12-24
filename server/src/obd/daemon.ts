import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { basename } from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import type { AuditEntry } from "../audit.js";
import { BridgeError, cleanText } from "../errors.js";
import { openBlePort } from "./blePort.js";
import { Dashboard, type DashboardEvent, type DashboardOptions } from "./dashboard.js";
import { dashboardPids } from "./dashboardMeta.js";
import { Logger, STOPPED_BY_USER, type LoggerObserver, type LoggerStatus } from "./logger.js";
import { takeLock, type Lock } from "./lock.js";
import { hex2, line, pidDef, pidLines, readDtcs, readHealth, readPids } from "./ops.js";
import { pidByKey, type PidDef } from "./pids.js";
import type { ObdPolicy } from "./policy.js";
import { openSppPort, type Port } from "./port.js";
import { PRESET_NAMES, PRESETS, type PresetName } from "./presets.js";
import { LineSplitter, lockPath, obdDir, OPS, PROTOCOL_VERSION, sessionsDir, socketPath, type Op, type Response } from "./protocol.js";
import { ReaderOwner, type RunningLog } from "./readerOwner.js";
import { SilentReaderError, type ElmSession } from "./session.js";
import { SessionWriter, type EndLine, type SessionLine } from "./sessionFile.js";
import { readSession, summarise } from "./summary.js";

/**
 * `obdlogd`, the OBD recorder (design §5.3, docs/history/specs/2026-12-15-obd-bluetooth-logging-design.md;
 * logging spike §1, docs/history/spikes/2026-12-05-obd-logging-location-dashboard.md). One per user: it
 * holds an flock on `<dataDir>/obd/obdlogd.lock` for its lifetime: the exclusion between obdlogd
 * processes, taken before any reader is opened (it dies with the process, so a crash leaves no
 * stale lock). The device's own O_EXLOCK (port.ts) keeps out other programs that ask for a lock.
 * The reader has one owner (readerOwner.ts), and never two sessions at once.
 * - While a log runs, one-shot ops (`read`, `dtcs`, `health`) run between two of its requests. With no
 *   log the reader is opened on demand and released (with `ATPC`) after `sessionIdleMs` without an op,
 *   or (nothing written) when it has stopped answering (`ElmSession.lost`), so the next op opens it afresh.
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
  /** Test seam: their timeout for a bus search (default ElmSession's, 12 000 ms). */
  firstTimeoutMs?: number;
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
/** Longer on classic Bluetooth, where a reader that has been closed does not answer again until it is paired anew. */
const DEFAULT_SPP_SESSION_IDLE_MS = 300_000;
/** The live page's start is awaited in logStart with the reader open: past this it counts as failed, so it can never stall a log. */
const DASHBOARD_START_TIMEOUT_MS = 2000;
const VOLTS_EVERY_SEC = 10;
const MAX_PIDS = 12;
const codeOf = (e: unknown) => (e instanceof BridgeError ? e.code : "internal_error");

/**
 * A reader on classic Bluetooth that opened and then said nothing at all. On the one this was built with only the
 * first open after a pairing carries data (2026-12-20, 2026-12-24), so asking again alone does not help.
 */
function sppOpenError(e: unknown): unknown {
  if (!(e instanceof SilentReaderError)) return e;
  return new BridgeError(
    "obd_timeout",
    "The OBD reader's Bluetooth serial port opened, but the reader did not answer ATZ, its reset. Nothing was sent to the car. " +
      "Do not ask again yet: over this kind of connection the Veepeak answers only on the first open after it is paired. " +
      "The user needs to open System Settings > Bluetooth, Forget the reader, connect it again (the Veepeak's PIN is 1234) with the ignition on, and then ask once, within a few seconds.",
  );
}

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

/** What a client of an earlier version is told (protocol.ts says why not `obd_version_mismatch`). It shows this as its own error. */
function olderClient(running: boolean): string {
  return (
    "This Claude session still runs an earlier version of the bridge than the OBD recorder. Nothing was sent. The user needs to restart Claude (Claude Desktop, or this Claude Code session), then ask again." +
    (running ? " An OBD log is running: it goes on, and can be stopped after the restart." : "")
  );
}

interface LogRun extends RunningLog {
  readonly logger: Logger;
  path: string;
  preset: string;
  label: string;
  /** The time limit it was started with. */
  maxMinutes: number | undefined;
  done: Promise<void>;
  /** Holds off the Mac's sleep while it runs. */
  awake: KeepAwakeHold;
  /** `logStop` asked for the end (it writes the audit line, not `runLog`). */
  stopRequested: boolean;
  endReason: string | null;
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
  private readonly idleExitMs: number;
  /** Who holds the reader (readerOwner.ts). */
  private readonly reader: ReaderOwner;
  /** The log being recorded, until it has ended, its session is closed and its reason read. Who has the reader is `reader`'s to say. */
  private log: LogRun | null = null;
  private lastLog: LogRun | null = null;
  private busy = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closing: Promise<void> | null = null;
  /** The live page's listener, once started (at the first `logStart` with `opts.dashboard`); null before, or when its start failed. */
  private dashboard: Dashboard | null = null;

  constructor(opts: DaemonOptions, sock: string, lock: Lock) {
    this.opts = opts;
    this.sock = sock;
    this.lock = lock;
    this.version = opts.protocolVersion ?? PROTOCOL_VERSION;
    this.idleExitMs = opts.idleExitMs ?? DEFAULT_IDLE_EXIT_MS;
    const openPort = opts.openPort ?? ((reader: DaemonReader) => openReader(reader, opts.policy));
    this.reader = new ReaderOwner({
      openPort: () => openPort(opts.reader),
      session: {
        ...(opts.reader.protocol === undefined ? {} : { protocol: opts.reader.protocol }),
        ...(opts.lineTimeoutMs === undefined ? {} : { timeoutMs: opts.lineTimeoutMs }),
        ...(opts.firstTimeoutMs === undefined ? {} : { firstTimeoutMs: opts.firstTimeoutMs }),
      },
      unusedMs: opts.sessionIdleMs ?? (opts.reader.kind === "spp" ? DEFAULT_SPP_SESSION_IDLE_MS : DEFAULT_SESSION_IDLE_MS),
      ...(opts.reader.kind === "spp" ? { openError: sppOpenError } : {}),
    });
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
    this.server.close();
    const run = this.log;
    await this.reader.shutdown("obdlogd stopped");
    await run?.done;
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
    const running = this.log !== null || this.reader.startPending;
    if (typeof req.v === "number" && req.v < this.version && op !== "shutdown") {
      this.reply(s, { v: this.version, id, ok: false, code: "obd_busy", message: olderClient(running) });
      return;
    }
    if (req.v !== this.version && op !== "shutdown") {
      this.reply(s, {
        v: this.version,
        id,
        ok: false,
        code: "obd_version_mismatch",
        message: `This OBD recorder speaks protocol ${this.version}, the request ${cleanText(String(req.v), 20)}.`,
        running,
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
          return this.reader.oneShot((s, info) => readDtcs(this.opts.policy, s, info));
        });
      case "health":
        return this.audited(op, undefined, () => {
          parseArgs(NoArgs, op, args);
          return this.reader.oneShot(async (s, info) => ({
            reader: readerLabel(this.opts.reader),
            ...(await readHealth(this.opts.policy, s, info)),
            log: this.log === null ? { running: false } : { running: true, session: this.log.session },
          }));
        });
      case "shutdown":
        if (this.log !== null) {
          return Promise.reject(new BridgeError("obd_busy", `An OBD log is running (${this.log.session}); stop it before the recorder can exit.`));
        }
        if (this.reader.startPending) return Promise.reject(new BridgeError("obd_busy", "An OBD log is starting; stop it before the recorder can exit."));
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

  // ---- a one-shot read, and the log ----

  private async readOp(rawArgs: unknown): Promise<unknown> {
    const t0 = performance.now();
    let args: z.infer<typeof ReadArgs> | null = null;
    try {
      args = parseArgs(ReadArgs, "read", rawArgs);
      const a = args;
      const service = a.service ?? 0x01;
      const lines = pidLines(this.opts.policy, a.pids, service);
      if (service !== 0x01) throw new BridgeError("invalid_arguments", "read reads service 01 (current data) only.");
      const result = await this.reader.oneShot((session) => readPids(session, lines));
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

    // The live page before the session file: its wait must not fall between the last look for a stop and the log.
    return this.reader.startLog(() => this.ensureDashboard(), (reader) => {
      const dash = this.dashboard;
      const now = new Date();
      const header = {
        started: now.toISOString(),
        label,
        preset,
        reader: readerHeader(this.opts.reader, reader.info.elm),
        protocol: reader.info.protocol,
        dpn: reader.info.dpn,
        pids: defs.map(({ def, weight }) => ({ pid: hex2(def.pid), key: def.key, name: def.name, unit: def.unit, weight })),
        voltageEverySec: VOLTS_EVERY_SEC,
        ...(a.maxMinutes !== undefined ? { maxMinutes: a.maxMinutes } : {}),
      };
      const writer = SessionWriter.create(sessionsDir(this.opts.dataDir), label, header, now);
      const logger = new Logger(
        {
          session: () => this.reader.reopen(),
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
        maxMinutes: a.maxMinutes,
        info: reader.info,
        endReason: null,
        done: Promise.resolve(),
        awake: { stop: () => {} },
        stopRequested: false,
      };
      dash?.beginLog({
        session,
        label,
        preset,
        started: header.started,
        reader: pageReaderLabel(this.opts.reader),
        protocol: reader.info.protocol ?? "",
        voltageEverySec: VOLTS_EVERY_SEC,
        ...(a.maxMinutes !== undefined ? { maxMinutes: a.maxMinutes } : {}),
        pids: dashboardPids(defs, { warnBelowVolts: this.opts.warnBelowVolts }),
      });
      run.awake = (this.opts.keepAwake ?? caffeinate)();
      this.log = run;
      this.clearIdle();
      run.done = this.runLog(run, reader.session);
      const total = defs.reduce((n, d) => n + d.weight, 0);
      const result = {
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
      return { log: run, result };
    });
  }

  /** Runs the logger on `first` to its end, then gives back the reader and the keep-awake. Never rejects. */
  private async runLog(run: LogRun, first: ElmSession): Promise<void> {
    const t0 = performance.now();
    let outcome = "ok";
    try {
      await run.logger.run(first);
    } catch (e) {
      outcome = codeOf(e);
      this.opts.log?.(`log ${run.session} ended with an error: ${e instanceof Error ? e.message : String(e)}`);
    }
    await this.reader.logEnded(run);
    run.awake.stop();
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
    if (run !== null) run.stopRequested = true;
    const { starting } = this.reader.stop(STOPPED_BY_USER);
    if (run === null) {
      if (starting) {
        // Answered at once: the start ends by itself when its open does, and closes what it opened.
        await this.audit({ time: new Date(), tool: "obdlogd:logStop", outcome: "ok", durationMs: performance.now() - t0, job: "(starting)" });
        return { stopped: false, starting: true };
      }
      const last = this.lastLog;
      return last === null ? { stopped: false } : { stopped: false, session: last.session, endReason: last.endReason, summary: this.summary(last) };
    }
    await run.done;
    await this.audit({ time: new Date(), tool: "obdlogd:logStop", outcome: "ok", durationMs: performance.now() - t0, job: starting ? `${run.session} (starting)` : run.session });
    const { elapsedMs } = run.logger.status();
    return {
      stopped: true,
      ...(starting ? { starting } : {}),
      session: run.session,
      endReason: run.endReason,
      elapsedMs: Math.round(elapsedMs),
      ...(run.maxMinutes === undefined ? {} : { maxMinutes: run.maxMinutes }),
      summary: this.summary(run),
    };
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
      ...(run.maxMinutes === undefined ? {} : { maxMinutes: run.maxMinutes }),
      ...(st.running ? {} : { endReason: run.endReason }),
      ...this.dashboardField(),
    };
  }
}
