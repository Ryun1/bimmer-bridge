import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { BridgeError, cleanText } from "../errors.js";
import { BLE_SERVICE, isBleName } from "./bleRules.js";

/**
 * The socket protocol between `obdlogd` (daemon.ts) and its clients (client.ts): one JSON object
 * per line each way. A request is `{v, id, op, args?}`; its response carries the same `id` and
 * either `ok: true` with a `result` or `ok: false` with a bracket-free `code` and a `message`.
 * The newer side wins (design §7). A request of a newer `v` than the daemon's own is answered
 * `obd_version_mismatch` with `running` (whether a log is running), and `shutdown` is taken from every
 * version, so a client of a newer bridge can replace an idle daemon of an older one. A request of an
 * older `v` is answered `obd_busy` with words for the user: a 0.17.0 client replaces an idle daemon on
 * `obd_version_mismatch`, so two open sessions of two versions would replace each other's recorder at
 * every call, and it shows any other code's message as it is. Clients never send a line
 * for the reader: `read` takes PID keys or hex, and the daemon builds the line with `buildRequest`.
 */

/**
 * Raise it when the meaning of a recorder's answer changes, or a safety rule of its session with the
 * reader does, not only when the messages change shape: a recorder outlives the server that started
 * it, and one of the same version is used as it is after an update. 1 was 0.17.0's; since 2 the
 * warning light and freeze frame are per module, and no request goes to a reader that is out of step.
 */
export const PROTOCOL_VERSION = 2;

export const OPS = ["health", "read", "dtcs", "logStart", "logStop", "logStatus", "shutdown"] as const;
export type Op = (typeof OPS)[number];

export interface Request {
  v: number;
  id: number;
  op: Op;
  args?: object;
}

export type Response =
  | { v: number; id: number; ok: true; result: unknown }
  | {
      v: number;
      id: number;
      ok: false;
      code: string;
      message: string;
      /** A policy refusal's rule. */
      rule?: string;
      /** With `obd_version_mismatch`: whether the daemon has a log running. */
      running?: boolean;
    };

/** A request line longer than this is refused and the connection closed. */
export const MAX_LINE_BYTES = 64 * 1024;

/** macOS `sockaddr_un.sun_path` is 104 bytes with its NUL. */
export const MAX_SOCKET_PATH_BYTES = 103;

/** `<dataDir>/obd`: the socket, the lock and the daemon's own log. */
export function obdDir(dataDir: string): string {
  return join(dataDir, "obd");
}

/** Session files: `<dataDir>/obd-logs`. */
export function sessionsDir(dataDir: string): string {
  return join(dataDir, "obd-logs");
}

export function lockPath(dataDir: string): string {
  return join(obdDir(dataDir), "obdlogd.lock");
}

/** The daemon's own log (it has no terminal: it runs detached with stdio ignored). */
export function daemonLogPath(dataDir: string): string {
  return join(obdDir(dataDir), "obdlogd.log");
}

/** `<dataDir>/obd/obdlogd.sock`; `[config_error]` when that path is too long for a Unix socket. */
export function socketPath(dataDir: string): string {
  const p = join(obdDir(dataDir), "obdlogd.sock");
  if (Buffer.byteLength(p, "utf8") > MAX_SOCKET_PATH_BYTES) {
    throw new BridgeError(
      "config_error",
      `The OBD recorder's socket path ${cleanText(p, 200)} is ${Buffer.byteLength(p, "utf8")} bytes, more than the ${MAX_SOCKET_PATH_BYTES} a Unix socket allows. ` +
        "The user needs to set EDIABAS_DATA_DIR to a shorter folder and restart Claude.",
    );
  }
  return p;
}

/** Splits a byte stream into lines; a line over `MAX_LINE_BYTES` calls `onOverflow` once and stops. */
export class LineSplitter {
  private buf = "";
  private dead = false;
  private readonly onLine: (line: string) => void;
  private readonly onOverflow: () => void;

  constructor(onLine: (line: string) => void, onOverflow: () => void) {
    this.onLine = onLine;
    this.onOverflow = onOverflow;
  }

  push(chunk: Buffer | string): void {
    if (this.dead) return;
    this.buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (;;) {
      const i = this.buf.indexOf("\n");
      if (i < 0) break;
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (line.trim() !== "") this.onLine(line);
      if (this.dead) return;
    }
    if (this.buf.length > MAX_LINE_BYTES) {
      this.dead = true;
      this.buf = "";
      this.onOverflow();
    }
  }
}

/** The daemon's one command-line argument, JSON, written by the client from the server's `Config`. */
export const DaemonConfigSchema = z.strictObject({
  dataDir: z.string().refine(isAbsolute, "must be an absolute path"),
  reader: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("spp"),
      path: z.string().refine(isAbsolute, "must be an absolute path"),
      protocol: z.enum(["3", "4", "5"]).optional(),
    }),
    // As config.ts reads obdReader for kind "ble", and the helper's absolute path.
    z.strictObject({
      kind: z.literal("ble"),
      name: z.string().refine(isBleName, "must be 1 to 40 characters with no control characters"),
      service: z.string().regex(BLE_SERVICE, "must be 4 or 8 hex digits or a UUID"),
      helperPath: z.string().refine(isAbsolute, "must be an absolute path"),
      protocol: z.enum(["3", "4", "5"]).optional(),
    }),
  ]),
  policyPath: z.string().refine(isAbsolute, "must be an absolute path"),
  warnBelowVolts: z.number().min(10).max(14).optional(),
  auditLogPath: z.string().refine(isAbsolute, "must be an absolute path").optional(),
  idleExitMs: z.number().int().min(1000).optional(),
  /** The live page (dashboard.ts): absent, no listener; a port, the one to try first (else a free one). */
  dashboard: z.strictObject({ port: z.number().int().min(1024).max(65535).optional() }).optional(),
});

export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;

/** Parses the daemon's argument; throws `[config_error]` with the first problem. */
export function parseDaemonConfig(arg: string | undefined): DaemonConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(arg ?? "");
  } catch {
    throw new BridgeError("config_error", "obdlogd takes one argument: its configuration as JSON.");
  }
  const parsed = DaemonConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new BridgeError("config_error", `obdlogd's configuration is not valid: ${first ? `${first.path.join(".") || "(root)"}: ${first.message}` : "invalid"}.`);
  }
  return parsed.data;
}
