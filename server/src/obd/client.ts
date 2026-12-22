import { spawn as spawnChild } from "node:child_process";
import { createConnection, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { BridgeError, cleanText } from "../errors.js";
import { daemonLogPath, LineSplitter, PROTOCOL_VERSION, socketPath, type DaemonConfig, type Op, type Response } from "./protocol.js";

/**
 * A client of `obdlogd` (daemon.ts) over its Unix socket. `connect` starts the daemon when none
 * answers (detached, in its own session, so Desktop's process-group kill on quit does not reach it)
 * and replaces an idle daemon of an older protocol version; a recording one is left alone. A daemon of
 * a newer version answers this client `obd_busy` (protocol.ts), which is passed on as it is.
 */

export interface ObdClientOptions {
  dataDir: string;
  /** Start the daemon when nothing answers on the socket. */
  spawnIfMissing: boolean;
  /** The daemon's entry (default: `obdlogd.js` beside this build's `obd/` folder). */
  daemonPath?: string;
  /** The daemon's configuration, passed as its one JSON argument; needed to start one. */
  daemonConfig?: DaemonConfig;
  /** Test seam: starts the daemon (default: `process.execPath daemonPath <json>`, detached, stdio ignored, unref'd). */
  spawn?: (daemonPath: string, configJson: string) => void;
}

const CONNECT_WINDOW_MS = 3000;
const RETRY_MS = 50;
/** Start another recorder when none answers this long after the last start: one that met a closing recorder's lock has exited. A surplus one meets the lock too, and exits. */
const RESPAWN_MS = 1000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
/** Ops that send many lines: dtcs (MIL, 03, 07, a freeze frame of up to 14 PIDs) and health (the PID bitmaps, the VIN). */
const LONG_CALL_TIMEOUT_MS = 120_000;
const LONG_OPS: ReadonlySet<string> = new Set(["dtcs", "health"]);

/** How long `call` waits for the recorder's answer to `op` by default. */
export function callTimeoutMs(op: string): number {
  return LONG_OPS.has(op) ? LONG_CALL_TIMEOUT_MS : DEFAULT_CALL_TIMEOUT_MS;
}
const OLD_DAEMON_EXIT_MS = 3000;

/** `dist/obdlogd.js` from `dist/obd/client.js`. */
export function defaultDaemonPath(): string {
  return fileURLToPath(new URL("../obdlogd.js", import.meta.url));
}

function spawnDetached(daemonPath: string, configJson: string): void {
  const child = spawnChild(process.execPath, [daemonPath, configJson], { detached: true, stdio: "ignore" });
  // A spawn failure (no such file) arrives as an event; connecting then times out with obd_no_daemon.
  child.on("error", () => {});
  child.unref();
}

function noDaemon(dataDir: string, why: string): BridgeError {
  return new BridgeError(
    "obd_no_daemon",
    `The OBD recorder (obdlogd) is not answering (${why}). Its own log is ${cleanText(daemonLogPath(dataDir), 200)}. ` +
      "Ask again once; if it keeps failing, the user needs to restart Claude.",
  );
}

/** The recorder is connected but has not answered `op` yet: it is still working (a slow reader), not gone. */
function stillBusy(op: string, timeoutMs: number): BridgeError {
  return new BridgeError(
    "obd_busy",
    `The OBD recorder is still working on ${cleanText(op, 20)} (no answer within ${Math.round(timeoutMs / 1000)} s): the reader is slow or has stopped answering. ` +
      "It goes on with it, so the reader may still be sent this call's lines, and a log being started may still start (obd_log_status says). Ask again shortly.",
  );
}

/** A recorder of an earlier bridge version is recording: it is left alone. Only a client of its own version can stop it, so a restarted session cannot. */
function earlierVersionRecording(): BridgeError {
  return new BridgeError(
    "obd_busy",
    "An OBD log is still recording in a recorder of an earlier version of the bridge, which this version cannot talk to. Nothing was sent. " +
      "The log ends by itself at its time limit, or when the engine has been off for 10 minutes: ask again after that. " +
      "To stop it sooner, the user can ask for obd_log_stop in a Claude session that was open before the update and has not been restarted.",
  );
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: BridgeError) => void;
  timer: ReturnType<typeof setTimeout>;
}

type Mismatch = { mismatch: true; running: boolean };

export class ObdClient {
  private readonly socket: Socket;
  private readonly dataDir: string;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closedWhy: string | null = null;
  /** The other end closed the connection (not `close()`, not a reply this client could not read). */
  private dropped = false;
  private readonly closed: Promise<void>;

  private constructor(socket: Socket, dataDir: string) {
    this.socket = socket;
    this.dataDir = dataDir;
    const splitter = new LineSplitter(
      (l) => this.onLine(l),
      () => this.fail("a reply line was too long"),
    );
    socket.on("data", (c) => splitter.push(c));
    const drop = (why: string) => {
      if (this.closedWhy === null) this.dropped = true;
      this.fail(why);
    };
    socket.on("error", (e) => drop(e.message));
    this.closed = new Promise((resolve) => socket.on("close", () => resolve()));
    socket.on("close", () => drop("the connection closed"));
  }

  /** Connects, starting a recorder when none answers or the one that did is on its way out (its socket gone or dropped, its lock perhaps still held). */
  static async connect(opts: ObdClientOptions): Promise<ObdClient> {
    const path = socketPath(opts.dataDir);
    const start = () => {
      if (opts.daemonConfig === undefined) throw new BridgeError("internal_error", "ObdClient: spawnIfMissing needs daemonConfig.");
      (opts.spawn ?? spawnDetached)(opts.daemonPath ?? defaultDaemonPath(), JSON.stringify(opts.daemonConfig));
    };
    let firstStart: number | null = null;
    let lastStart = 0;
    const started = () => {
      start();
      lastStart = Date.now();
      firstStart ??= lastStart;
    };
    /** Starts a recorder if one is due, then waits a little; throws once the window is over. */
    const startAndWait = async () => {
      if (firstStart !== null && Date.now() - firstStart > CONNECT_WINDOW_MS) {
        throw noDaemon(opts.dataDir, `it did not start within ${CONNECT_WINDOW_MS / 1000} s`);
      }
      if (firstStart === null || Date.now() - lastStart >= RESPAWN_MS) started();
      await new Promise((r) => setTimeout(r, RETRY_MS));
    };
    let replaced = false;
    for (;;) {
      let socket: Socket;
      try {
        socket = await open(path);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ECONNREFUSED") throw noDaemon(opts.dataDir, cleanText(e instanceof Error ? e.message : String(e), 120));
        if (!opts.spawnIfMissing) throw noDaemon(opts.dataDir, "it is not running");
        await startAndWait();
        continue;
      }
      const client = new ObdClient(socket, opts.dataDir);
      let hello: true | Mismatch;
      try {
        hello = await client.handshake();
      } catch (e) {
        // A failed handshake leaves no connection open: the recorder exits when it has no client.
        client.close();
        if (client.dropped && opts.spawnIfMissing) {
          await startAndWait();
          continue;
        }
        throw e;
      }
      if (hello === true) return client;
      // A daemon of an older protocol version.
      if (hello.running) {
        client.close();
        throw earlierVersionRecording();
      }
      if (!opts.spawnIfMissing || replaced) {
        client.close();
        throw noDaemon(opts.dataDir, "a recorder of an earlier bridge version is running and could not be replaced");
      }
      await client.shutdownOld();
      replaced = true;
      firstStart = null;
      started();
    }
  }

  /**
   * Sends one request; resolves with its result or rejects with the daemon's error as a
   * `BridgeError` (its code and message; a refusal's rule in `rule`).
   */
  call<T>(op: Op | string, args?: object, timeoutMs: number = callTimeoutMs(op)): Promise<T> {
    return this.request(PROTOCOL_VERSION, op, args, timeoutMs, () => stillBusy(op, timeoutMs)).then((r) => {
      if (r.ok) return r.result as T;
      const e = new BridgeError(r.code, r.message);
      if (r.rule !== undefined) e.rule = r.rule;
      throw e;
    });
  }

  close(): void {
    this.fail("closed");
    this.socket.destroy();
  }

  /** `logStatus` as a version check: true when the daemon speaks ours. */
  private async handshake(): Promise<true | Mismatch> {
    const r = await this.request(PROTOCOL_VERSION, "logStatus", undefined, 10_000);
    if (r.ok) return true;
    if (r.code === "obd_version_mismatch") return { mismatch: true, running: r.running === true };
    this.close();
    throw new BridgeError(r.code, r.message);
  }

  /** Asks an idle daemon of an older version to exit and waits until it has (it releases its lock before it drops clients). One that drops this client in place of an answer has gone too: another client asked it first. */
  private async shutdownOld(): Promise<void> {
    let r: Response;
    try {
      r = await this.request(PROTOCOL_VERSION, "shutdown", undefined, OLD_DAEMON_EXIT_MS);
    } catch (e) {
      if (this.dropped) return;
      this.close();
      throw e;
    }
    if (!r.ok) {
      this.close();
      if (r.code === "obd_busy") throw earlierVersionRecording();
      throw new BridgeError(r.code, r.message);
    }
    const timer = new Promise<"late">((resolve) => setTimeout(() => resolve("late"), OLD_DAEMON_EXIT_MS).unref());
    const how = await Promise.race([this.closed.then(() => "closed" as const), timer]);
    this.close();
    if (how === "late") throw noDaemon(this.dataDir, "a recorder of an earlier bridge version did not exit");
  }

  /** `late`: the error when no answer came in time on a connection that is still open (default: not answering). */
  private request(v: number, op: string, args: object | undefined, timeoutMs: number, late?: () => BridgeError): Promise<Response> {
    if (this.closedWhy !== null) return Promise.reject(noDaemon(this.dataDir, this.closedWhy));
    const id = this.nextId++;
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(late !== undefined && this.closedWhy === null ? late() : noDaemon(this.dataDir, `no answer to ${cleanText(op, 20)} within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.socket.write(`${JSON.stringify(args === undefined ? { v, id, op } : { v, id, op, args })}\n`);
    });
  }

  private onLine(l: string): void {
    let r: Response;
    try {
      r = JSON.parse(l) as Response;
    } catch {
      this.fail("a reply was not JSON");
      return;
    }
    const p = typeof r?.id === "number" ? this.pending.get(r.id) : undefined;
    if (!p) return;
    this.pending.delete(r.id);
    clearTimeout(p.timer);
    p.resolve(r);
  }

  /** The connection is unusable (closed, a bad or oversized reply): every waiting call fails, and the socket is closed so the recorder sees its client go. */
  private fail(why: string): void {
    this.closedWhy ??= why;
    if (!this.socket.destroyed) this.socket.destroy();
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) {
      clearTimeout(p.timer);
      p.reject(noDaemon(this.dataDir, why));
    }
  }
}

function open(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = createConnection(path);
    s.once("connect", () => {
      s.off("error", reject);
      resolve(s);
    });
    s.once("error", reject);
  });
}
