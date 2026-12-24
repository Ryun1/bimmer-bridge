import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ObdReaderSettings } from "../config.js";
import { BridgeError, cleanText, configError, invalidArguments } from "../errors.js";
import { saveNew } from "../sessionReport.js";
import { ObdClient } from "./client.js";
import { compareSessions } from "./compare.js";
import { sessionCsv } from "./export.js";
import {
  formatDtcs,
  formatHealth,
  formatLogList,
  formatLogStart,
  formatLogStatus,
  formatLogStop,
  formatRead,
  type DtcResult,
  type HealthResult,
  type LogStartResult,
  type LogStatusResult,
  type LogStopResult,
  type ReadResult,
} from "./format.js";
import { DEFAULT_ENGINE_OFF_STOP_MS } from "./logger.js";
import { defaultObdPolicyPath } from "./policy.js";
import { COLDSTART_MAX_MINUTES, PRESET_NAMES, type PresetName } from "./presets.js";
import { sessionsDir, type DaemonConfig } from "./protocol.js";
import { MAX_SERIES_PIDS, seriesText } from "./series.js";
import { listSessions, readSession, summarise, type Session, type SessionListing } from "./summary.js";

/**
 * The obd_* tools (registered only when config.local.json sets `obdReader`) and the same actions
 * for the bimmer-bridge-obdlog CLI. Every call opens its own connection to obdlogd (client.ts),
 * which owns the reader; the tools that talk to the car start the recorder when none answers. The
 * file-only tools (obd_log_list, obd_log_read) and obd_log_status / obd_log_stop never start one:
 * with no recorder there is no log running.
 */

export interface ObdToolDeps {
  /** Config.dataDir: sessions in `<dataDir>/obd-logs`, the socket in `<dataDir>/obd`. */
  dataDir: string;
  /** Config.capturesDir: where the CLI's `export` saves a CSV. */
  capturesDir: string;
  /** config.obdReader: a Bluetooth serial device (spp) or a Bluetooth LE reader (ble). */
  reader: ObdReaderSettings;
  /** config.obdBleHelperPath: the obd-ble helper a ble reader is reached through (required, so OBD_BLE_PATH is never dropped). */
  bleHelperPath: string;
  /** battery.warnBelowVolts: the port-voltage warning, the logger's low-voltage rule and the summary's voltsLow. */
  warnBelowVolts?: number | undefined;
  /** Config.auditLogPath: obdlogd writes its own lines to the same audit log. */
  auditLogPath?: string | undefined;
  /** policy/obd.json (default the repo's / the install's copy). */
  policyPath?: string | undefined;
  /** obdlogd's entry (default dist/obdlogd.js). */
  daemonPath?: string | undefined;
  /** Test seam: starts the recorder (default a detached `node obdlogd.js <json>`). */
  spawn?: ((daemonPath: string, configJson: string) => void) | undefined;
}

const MAX_PIDS = 12;
const PidName = z.string().regex(/^[A-Za-z0-9_]{1,16}$/, "must be a PID key (rpm, coolant, …) or its hex (0C)");

export const LogStartInput = {
  preset: z
    .enum(PRESET_NAMES)
    .optional()
    .describe(`A PID set: drive (default), warmup, trims, coldstart (key-on idle and warm-up; stops after ${COLDSTART_MAX_MINUTES} minutes unless maxMinutes says otherwise) or warmidle (a warm engine at idle). Not with pids.`),
  pids: z.array(PidName).min(1).max(MAX_PIDS).optional().describe("Your own PID list (1-12 keys or hex), weight 1 each. Not with preset."),
  label: z.string().max(40).optional().describe("A label for the session file name (at most 40 characters; default the preset)."),
  maxMinutes: z.number().int().min(1).max(600).optional().describe("Stop the log after this many minutes (1-600)."),
};
export type LogStartArgs = { preset?: PresetName | undefined; pids?: string[] | undefined; label?: string | undefined; maxMinutes?: number | undefined };

export const LogReadInput = {
  session: z.string().min(1).max(200).describe("A session name exactly as obd_log_list gives it."),
  from: z.string().max(40).optional().describe("Window start: an offset from the log's start (+06:30, 1:02:00) or an ISO time."),
  to: z.string().max(40).optional().describe("Window end, as from."),
  bucketSec: z.number().int().min(1).max(86_400).optional().describe("Bucket width in seconds (default about 20 buckets; with pids about 60)."),
  pids: z
    .array(PidName)
    .min(1)
    .max(MAX_SERIES_PIDS)
    .optional()
    .describe(`To chart a log: 1-${MAX_SERIES_PIDS} PIDs (keys, volts, or hex); the answer is then a CSV table of their mean per bucket in place of the summary.`),
};
export type LogReadArgs = { session: string; pids?: string[] | undefined; from?: string | undefined; to?: string | undefined; bucketSec?: number | undefined };

export const LogCompareInput = {
  a: z.string().min(1).max(200).describe("The first session (the earlier or baseline log), a name exactly as obd_log_list gives it."),
  b: z.string().min(1).max(200).describe("The second session, as a. The difference given is b minus a."),
};
export type LogCompareArgs = { a: string; b: string };

/** The actions behind the tools and the CLI; each returns the text both print. */
export class ObdActions {
  private readonly deps: ObdToolDeps;

  constructor(deps: ObdToolDeps) {
    this.deps = deps;
  }

  /** The recorder's argument: the server's settings. */
  daemonConfig(): DaemonConfig {
    const d = this.deps;
    const r = d.reader;
    const protocol = r.protocol === undefined ? {} : { protocol: r.protocol };
    return {
      dataDir: d.dataDir,
      reader:
        r.kind === "spp"
          ? { kind: "spp", path: r.path, ...protocol }
          : { kind: "ble", name: r.name, service: r.service, helperPath: d.bleHelperPath, ...protocol },
      policyPath: d.policyPath ?? defaultObdPolicyPath(),
      ...(d.warnBelowVolts === undefined ? {} : { warnBelowVolts: d.warnBelowVolts }),
      ...(d.auditLogPath === undefined ? {} : { auditLogPath: d.auditLogPath }),
      ...(r.dashboard === false ? {} : { dashboard: r.dashboardPort === undefined ? {} : { port: r.dashboardPort } }),
    };
  }

  /** One call on a fresh connection; starts the recorder when none answers. */
  private async call<T>(op: string, args?: object): Promise<T> {
    const c = await ObdClient.connect({
      dataDir: this.deps.dataDir,
      spawnIfMissing: true,
      daemonConfig: this.daemonConfig(),
      ...(this.deps.daemonPath === undefined ? {} : { daemonPath: this.deps.daemonPath }),
      ...(this.deps.spawn === undefined ? {} : { spawn: this.deps.spawn }),
    });
    try {
      return await c.call<T>(op, args);
    } finally {
      c.close();
    }
  }

  /** One call when a recorder answers; null when none is running (none is started). */
  private async callIfRunning<T>(op: string, args?: object): Promise<T | null> {
    let c: ObdClient;
    try {
      c = await ObdClient.connect({ dataDir: this.deps.dataDir, spawnIfMissing: false });
    } catch (e) {
      if (e instanceof BridgeError && e.code === "obd_no_daemon") return null;
      throw e;
    }
    try {
      return await c.call<T>(op, args);
    } finally {
      c.close();
    }
  }

  async health(fullVin = false, how?: string): Promise<string> {
    return formatHealth(await this.call<HealthResult>("health"), this.deps.warnBelowVolts, fullVin, how);
  }

  async read(pids: string[]): Promise<string> {
    return formatRead(await this.call<ReadResult>("read", { pids }), this.deps.warnBelowVolts);
  }

  async dtcs(): Promise<string> {
    return formatDtcs(await this.call<DtcResult>("dtcs"), this.deps.warnBelowVolts);
  }

  async logStart(a: LogStartArgs): Promise<string> {
    if (a.preset !== undefined && a.pids !== undefined) throw invalidArguments("Give a preset or a PID list (pids), not both.");
    // A cold-start log stops by itself after its ten minutes; an explicit maxMinutes wins.
    const withLimit = a.preset === "coldstart" && a.maxMinutes === undefined ? { ...a, maxMinutes: COLDSTART_MAX_MINUTES } : a;
    const args = Object.fromEntries(Object.entries(withLimit).filter(([, v]) => v !== undefined));
    return formatLogStart(await this.call<LogStartResult>("logStart", args), DEFAULT_ENGINE_OFF_STOP_MS / 60_000);
  }

  async logStatus(): Promise<string> {
    return formatLogStatus(await this.callIfRunning<LogStatusResult>("logStatus"));
  }

  async logStop(): Promise<string> {
    return formatLogStop(await this.callIfRunning<LogStopResult>("logStop"));
  }

  /** The session the recorder is writing now (null: none); `known` false when it could not be asked. */
  private async recording(): Promise<{ running: string | null; known: boolean }> {
    try {
      const s = await this.callIfRunning<LogStatusResult>("logStatus");
      return { running: s?.running === true && s.session !== undefined ? s.session : null, known: true };
    } catch {
      return { running: null, known: false };
    }
  }

  async logList(limit: number): Promise<string> {
    const dir = sessionsDir(this.deps.dataDir);
    const all = listSessions(dir);
    const { running, known } = all.some((s) => !s.ended) ? await this.recording() : { running: null, known: true };
    return formatLogList(all, limit, dir, running, known);
  }

  /** A session by the name the listing gives it, never a path: the listing's entry and the parsed file. */
  private listedSession(name: string): { listed: SessionListing; session: Session } {
    const dir = sessionsDir(this.deps.dataDir);
    const listed = listSessions(dir).find((s) => s.name === name);
    if (listed === undefined) throw invalidArguments(`No OBD log named "${cleanText(name, 80)}". Use a session name exactly as obd_log_list gives it.`);
    return { listed, session: readSession(join(dir, `${listed.name}.jsonl`)) };
  }

  async logRead(a: LogReadArgs): Promise<string> {
    const { listed, session } = this.listedSession(a.session);
    const window = {
      ...(a.from === undefined ? {} : { from: a.from }),
      ...(a.to === undefined ? {} : { to: a.to }),
      ...(a.bucketSec === undefined ? {} : { bucketSec: a.bucketSec }),
    };
    if (a.pids !== undefined) return seriesText(session, { pids: a.pids, ...window });
    const text = summarise(session, {
      ...window,
      ...(this.deps.warnBelowVolts === undefined ? {} : { thresholds: { voltsLow: this.deps.warnBelowVolts } }),
    });
    if (listed.ended) return text;
    const { running } = await this.recording();
    return running === listed.name ? `This log is still recording; the summary covers it up to now.\n\n${text}` : text;
  }

  /**
   * The CLI's `export`: a listed session as CSV (export.ts), in the captures folder or at `out`; an
   * existing file is never overwritten. Not a tool: a file is for a person at a terminal.
   */
  async logExport(a: { session: string; out?: string | undefined }): Promise<string> {
    const { listed, session } = this.listedSession(a.session);
    const csv = sessionCsv(session);
    const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
    let path: string;
    if (a.out === undefined) {
      const dir = this.deps.capturesDir;
      try {
        path = saveNew(dir, listed.name, "csv", csv.text);
      } catch (e) {
        throw configError(`The CSV could not be saved in the captures folder ${dir} (capturesDir): ${cleanText((e as Error).message, 300)}. Fix the folder, or give --out.`);
      }
    } else {
      path = resolve(a.out);
      try {
        writeFileSync(path, csv.text, { encoding: "utf8", flag: "wx" });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") throw invalidArguments(`${path} exists already; it was left as it is. Give another --out.`);
        throw invalidArguments(`The CSV could not be written: ${cleanText((e as Error).message, 300)}.`);
      }
    }
    const saved = `Saved to ${path} (${count(csv.readings, "reading")}, ${count(csv.gaps, "gap")}).`;
    if (listed.ended) return saved;
    const { running } = await this.recording();
    return `${saved}\n${running === listed.name ? "This log is still recording; the file covers it up to now." : "This log has no end line: it may have been cut off."}`;
  }

  /** The fuel trims of two listed sessions by operating cell (compare.ts). Reads the two files; the recorder is asked only whether it is writing one that has no end line. */
  async logCompare(args: LogCompareArgs): Promise<string> {
    const a = this.listedSession(args.a);
    const b = this.listedSession(args.b);
    if (a.listed.name === b.listed.name) throw invalidArguments("Give two different OBD logs: a and b name the same session.");
    const text = compareSessions(a.session, b.session);
    if (a.listed.ended && b.listed.ended) return text;
    const { running } = await this.recording();
    const live = [a, b].find((x) => !x.listed.ended && x.listed.name === running);
    return live === undefined ? text : `Log ${live.listed.name} is still recording; it is compared up to now.\n\n${text}`;
  }
}

/** The closing line of a result cut to the text budget: how to narrow that tool's call (toolDef.ts `narrow`). */
export const OBD_NARROW: Record<string, string> = {
  obd_log_read: "Use from and to for a shorter window, or a larger bucketSec.",
  obd_log_list: "Use a smaller limit.",
  obd_read: "Ask for fewer PIDs.",
};

/** The call pipeline (callPipeline.ts): the text budget, the error text and the audit line. */
export type ObdRun = (tool: string, body: () => Promise<string>, info?: { job?: string }) => Promise<CallToolResult>;

const TALKS_TO_CAR = " It talks to the car through the Bluetooth OBD reader (obdlogd owns it); read-only: every line is checked against policy/obd.json, and nothing can clear codes or change the car.";

export function registerObdTools(server: McpServer, run: ObdRun, actions: ObdActions, readOnly: ToolAnnotations): void {
  const toCar: ToolAnnotations = { ...readOnly, idempotentHint: false };

  server.registerTool(
    "obd_health",
    {
      title: "Bluetooth OBD reader health",
      description:
        "Check the Bluetooth OBD-II reader: its device and ELM version, the protocol it settled on, the voltage at the OBD port (ATRV), the modules answering 0100, " +
        "the PIDs the car supports, the VIN's last characters (09 02) and whether an OBD log is running. Call it first in an OBD session." +
        TALKS_TO_CAR,
      inputSchema: { fullVin: z.boolean().optional().describe("Print the whole VIN: only when the user asks for it.") },
      annotations: { title: "Bluetooth OBD reader health", ...toCar },
    },
    async (a) => run("obd_health", () => actions.health(a.fullVin === true)),
  );

  server.registerTool(
    "obd_read",
    {
      title: "Read OBD current data",
      description:
        "Read 1-12 service 01 PIDs once, by key (rpm, coolant, load, stft_b1, …) or hex (0C): one line per PID with its name, value and unit, or NO DATA. " +
        "obd_health lists the PIDs the car supports. Read fuel_status with any fuel trim: in open loop a trim says little. While a log runs, the read goes between the log's own requests." +
        TALKS_TO_CAR,
      inputSchema: { pids: z.array(PidName).min(1).max(MAX_PIDS).describe("1-12 PID keys (rpm, coolant, …) or hex (0C).") },
      annotations: { title: "Read OBD current data", ...toCar },
    },
    async (a) => run("obd_read", () => actions.read(a.pids), { job: a.pids.map((p) => cleanText(p, 16)).join(",") }),
  );

  server.registerTool(
    "obd_read_dtcs",
    {
      title: "Read OBD fault codes",
      description:
        "Read the OBD fault codes: the MIL (check engine light) and stored-code count (01 01), in all and per module, the stored (03) and pending (07) codes per module, " +
        "and the freeze frame (02, frame 00) for the PIDs it holds, with the module it is from. Codes only: no code text is given. Nothing is cleared." +
        TALKS_TO_CAR,
      annotations: { title: "Read OBD fault codes", ...toCar },
    },
    async () => run("obd_read_dtcs", () => actions.dtcs()),
  );

  server.registerTool(
    "obd_log_start",
    {
      title: "Start an OBD log",
      description:
        "Start recording OBD data to a session file in the background (obdlogd keeps recording when this call returns): a preset (drive, warmup, trims, coldstart, warmidle) " +
        "or your own PIDs, an optional label and time limit. Returns the session name, the PIDs with their weights and an estimated rate per PID, " +
        "and, when the live page is on, its address (a page on this Mac that shows the log as it records). " +
        `The log ends with obd_log_stop, at its time limit (coldstart: ${COLDSTART_MAX_MINUTES} minutes unless maxMinutes is given), or by itself when the engine has been off for 10 minutes.` +
        TALKS_TO_CAR,
      inputSchema: LogStartInput,
      annotations: { title: "Start an OBD log", ...toCar },
    },
    async (a) => run("obd_log_start", () => actions.logStart(a), { job: a.pids?.map((p) => cleanText(p, 16)).join(",") ?? a.preset ?? "drive" }),
  );

  server.registerTool(
    "obd_log_status",
    {
      title: "OBD log status",
      description:
        "Whether an OBD log is running: its session, time so far and left before its time limit, samples, gaps, and each PID's rate and last value; or how the last one ended; " +
        "and the live page's address while the recorder serves it. " +
        "Asks the recorder only; nothing is sent to the car, and no recorder is started. Read-only.",
      annotations: { title: "OBD log status", ...readOnly },
    },
    async () => run("obd_log_status", () => actions.logStatus()),
  );

  server.registerTool(
    "obd_log_stop",
    {
      title: "Stop the OBD log",
      description:
        "Stop the running OBD log and return its summary (per-PID table, events, time buckets). A log with a time limit ends by itself: check obd_log_status before stopping it early. " +
        "The reader stays open for a few minutes for a next call. With no log running it says so, with the last log's summary " +
        "if the recorder ran one. Sends nothing to the car. Read-only.",
      annotations: { title: "Stop the OBD log", ...toCar },
    },
    async () => run("obd_log_stop", () => actions.logStop()),
  );

  server.registerTool(
    "obd_log_list",
    {
      title: "List OBD logs",
      description:
        "List the OBD log sessions on this Mac, newest first: name, label, preset, start, length, size, and whether it ended, is recording now, " +
        "or ended without an end line. Reads files only; nothing is sent to the car. Read-only.",
      inputSchema: { limit: z.number().int().min(1).max(100).optional().describe("At most this many sessions (1-100, default 20).") },
      annotations: { title: "List OBD logs", ...readOnly },
    },
    async (a) => run("obd_log_list", () => actions.logList(a.limit ?? 20)),
  );

  server.registerTool(
    "obd_log_read",
    {
      title: "Summarise an OBD log",
      description:
        "Summarise one OBD log session by name (as obd_log_list gives it): a per-PID table, events (thresholds, steps, gaps, the end) and min/mean/max per time bucket, " +
        "optionally for a window (from, to) and a bucket width. With pids, a CSV table of those PIDs over time to draw a chart from, in place of the summary: " +
        "a time column, a column per PID, and a row with no values wherever there was a gap. Reads files only; nothing is sent to the car. Read-only.",
      inputSchema: LogReadInput,
      annotations: { title: "Summarise an OBD log", ...readOnly },
    },
    async (a) => run("obd_log_read", () => actions.logRead(a), { job: cleanText(a.session, 80) }),
  );

  server.registerTool(
    "obd_log_compare",
    {
      title: "Compare two OBD logs",
      description:
        "Compare the fuel trims of two OBD log sessions (names as obd_log_list gives them) by operating condition, since two drives never line up by time: " +
        "per bank and per cell of engine speed and load, the samples and the mean short-term, long-term and total trim in each log, and the difference b minus a. " +
        "Warm (coolant 80 °C and above) and closed-loop samples only, where the log holds those PIDs; the answer says which filters applied to each log, " +
        "and gives 'too few' in place of a difference for a cell with under 10 samples. Readings only, no verdict. Reads files only; nothing is sent to the car. Read-only.",
      inputSchema: LogCompareInput,
      annotations: { title: "Compare two OBD logs", ...readOnly },
    },
    async (a) => run("obd_log_compare", () => actions.logCompare(a), { job: `${cleanText(a.a, 80)} vs ${cleanText(a.b, 80)}` }),
  );
}
