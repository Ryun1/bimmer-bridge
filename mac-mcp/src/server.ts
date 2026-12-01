import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AgentClient, type DescribeList, type Health } from "./agentClient.js";
import type { EdiabasBackend } from "./backend.js";
import { ApprovalWatch } from "./approvalWatch.js";
import { AuditLog, type AuditSink } from "./audit.js";
import { type Config, type VoltageSource, voltageSourceErrors } from "./config.js";
import { BridgeError, DESCRIBE_ENGINE_UNAVAILABLE_HINT, configError, describePolicyMismatch, errorText, gateMismatch, policyMismatch, toBridgeError } from "./errors.js";
import { BATCH_MAX, historyView, readFaults, runBatch, runJobBatch, runVehicleSplit, type History } from "./faults.js";
import { HistoryStore } from "./historyStore.js";
import { type DescribeEngineStatus, describeApprovalsWarning, formatBridgeHealth, formatCaptureCaption, formatHealth, formatLogList, formatLogRead, formatWindows } from "./format.js";
import { NativeClient, gateMatches, type NativeHealth, type SpawnFn } from "./nativeClient.js";
import { formatDescribeFileJob, formatDescribeFileList, formatDescribeJob, formatDescribeList, formatEcus, formatFileTable, formatVehicle, vehicleBatch } from "./formatEdiabas.js";
import { PolicyGuard, fileSha256 } from "./policy.js";
import { SplitBackend } from "./splitBackend.js";
import { CarSession } from "./carSession.js";
import type { KeepAwake } from "./keepAwake.js";
import { TEXT_BUDGET, fitText } from "./textBudget.js";
import { TokenProvider } from "./token.js";
import type { DiscoverySources } from "./vmAddress.js";

export const SERVER_NAME = "bimmer-bridge";

/** Version from package.json (one level above both src/ and dist/). */
export const SERVER_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

export const INSTRUCTIONS = [
  "bimmer-bridge reads BMW diagnostics through EDIABAS in a Windows VM (UTM) on this Mac, cabled to the user's car.",
  "Call vm_health first and on its own; read its answer before any other tool: it says whether the VM is reachable and a BMW tool holds the cable.",
  "vm_list_windows and vm_screenshot show what is open in the VM; vm_logs_list and vm_logs_read read EDIABAS and tool logs.",
  "ediabas_list_ecus and ediabas_describe find ECU and job names: use them, never guess names.",
  "ediabas_read_faults reads fault memory, ediabas_job runs one allowed read job and ediabas_jobs several, ediabas_vehicle_status reads ignition and voltages; battery/KL30 are cable readings.",
  "Everything is read-only: you cannot click, type, clear faults, code or flash anything in the VM or car.",
  "Errors start with a code in brackets. Never retry a refusal ([job_not_allowed], [job_needs_review]) or look for another way to do it.",
  "[agent_outdated]: that tool is not installed in the VM yet; say so.",
  "[ediabas_request_lost]: the job may have run; do not repeat it unless the user asks.",
  "If the VM or agent is unreachable, relay the message's fix rather than retrying.",
].join(" ");

/** The instructions on the native backend (EDIABAS_BACKEND=native): no VM. */
export const NATIVE_INSTRUCTIONS = [
  "bimmer-bridge reads BMW diagnostics through its own EDIABAS engine (ediabasd) on this Mac, over the K+DCAN cable to the user's car.",
  "Call bridge_health first and on its own; read its answer before any other tool: it says whether the engine runs and whether the cable is on this Mac and free.",
  "Any WARNING line in it means no read until the user has dealt with it. [frame_refused] ends the session: the bridge is latched until the user clears it.",
  "ediabas_list_ecus and ediabas_describe find ECU and job names: use them, never guess names.",
  "ediabas_read_faults reads fault memory, ediabas_job runs one allowed read job and ediabas_jobs several, ediabas_vehicle_status reads ignition and voltages; battery/KL30 are cable readings.",
  "Everything is read-only: you cannot clear faults, code or flash anything in the car.",
  "Errors start with a code in brackets. Never retry a refusal ([job_not_allowed], [job_needs_review], [frame_refused]) or look for another way to do it.",
  "[ediabas_request_lost]: the job may have run; do not repeat it unless the user asks.",
  "If the engine or the cable is unavailable, relay the message's fix rather than retrying.",
].join(" ");

const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** The only logger: stderr. stdout carries MCP protocol messages and nothing else. */
export function stderrLog(message: string): void {
  process.stderr.write(`[bimmer-bridge] ${message}\n`);
}

export const MAX_FAULT_ECUS = 20;
/** vm_logs_read: the largest range, and the tail read when no range is given. */
const LOG_READ_MAX = 65_536;

/** Further describe requests after one cut off by the agent's time limit (each up to ~75 s). */
const DESCRIBE_FOLLOW_UPS = 2;

const commentCount = (d: DescribeList): number => d.jobs.filter((j) => j.comment).length;
const LOG_TAIL_DEFAULT = 16_384;

type Client = Pick<
  AgentClient,
  | "health"
  | "listWindows"
  | "capture"
  | "listLogs"
  | "readLog"
  | "listEcus"
  | "describeJobs"
  | "describeJob"
  | "describeFileJobs"
  | "describeFileJob"
  | "describeFileTable"
  | "runJob"
  | "runJobs"
>;

export interface ServerParts {
  /** The VM agent: present on the VM backend only, and with it the vm_* tools. */
  client?: Client | undefined;
  /** Where the ediabas_* tools go: the VM agent or the native engine. */
  ediabas: EdiabasBackend;
  /** The native engine's health: present on the native backend only, and with it bridge_health. */
  nativeHealth?: (() => Promise<NativeHealth>) | undefined;
  /**
   * Native with describeEnginePath: the describe engine's health. Its policy must be this Mac's
   * before any ediabas_* tool sends anything, and bridge_health shows it on a line of its own.
   */
  describeHealth?: (() => Promise<NativeHealth>) | undefined;
  /** An unknown EDIABAS_BACKEND: every ediabas_* tool reports it as config_error before sending anything. */
  backendError?: string | undefined;
  policy: PolicyGuard;
  audit: AuditSink;
  /** Remove secrets from text before it leaves a tool handler. */
  redact: (text: string) => string;
  log: (message: string) => void;
  /** The clock (ms since the epoch); default Date.now. */
  now?: (() => number) | undefined;
  /** Extra voltage readings for ediabas_vehicle_status (config.local.json); default none. */
  voltageSources?: VoltageSource[] | undefined;
  /**
   * SHA-256 of this Mac's policy/telegrams.json, compared with the agent's in vm_health, and on
   * native with the engine's frame gate before every ediabas_* tool; null when unreadable.
   */
  telegramsSha256?: string | null | undefined;
  /** Native: the command that clears the engine's latch, with the server's own ediabasd and config; default "ediabasd unlatch". */
  unlatchCommand?: string | undefined;
  /** Held awake while a car session is open; default none. */
  keepAwake?: KeepAwake | undefined;
  /** The previous-read store for the history jobs; default none (nothing stored or compared). */
  history?: HistoryStore | undefined;
}

/** Per call: what run() adds to the result besides the tool's own text. */
interface CallContext {
  /** The approvals watch's message: first in a result, after the text of an error. */
  notice: string | null;
}

type ToolOutput = string | { text: string; image: { data: string; mimeType: string } };

/** What the audit line records about an ediabas_* call. */
interface AuditInfo {
  ecu?: string;
  job?: string;
}

/** The closing line of a result cut to the text budget: how to narrow that tool's call. */
const NARROW_HINT: Record<string, string> = {
  vm_logs_read: "Read a smaller range (a smaller tailBytes, or offset and length) or use grep.",
  vm_logs_list: "Narrow with root, glob, since or limit.",
  ediabas_list_ecus: "Use filter.",
  ediabas_describe: "Use filter, or job to describe one job.",
  ediabas_job: "Use results to ask for fewer result fields.",
  ediabas_jobs: "Use results on the items, or ask for fewer items.",
  ediabas_read_faults: "Ask for fewer ECUs, or without details.",
};
const DEFAULT_HINT = "Ask for less.";

/** Tools whose results end with the car-session line. */
const CAR_TOOLS = new Set(["ediabas_job", "ediabas_jobs", "ediabas_read_faults", "ediabas_vehicle_status"]);

function invalidArguments(message: string): BridgeError {
  return new BridgeError("invalid_arguments", message);
}

// Argument shapes. Names are only length-limited here: the job policy decides, so that a bad
// name gets the policy's refusal and an audit line.
const Name = z.string().max(256);
const Filter = z.string().min(1).max(64);
/** Per job; the agent clamps it to its own maximum. */
const JobTimeout = z.number().int().min(1).max(60).optional().describe("Seconds each job may run, 1-60 (default: the agent's setting).");
const ISO_8601 = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,7})?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Builds the McpServer and registers the tools. No transport is attached. */
export function buildServer(parts: ServerParts): McpServer {
  const native = parts.nativeHealth !== undefined;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: native ? NATIVE_INSTRUCTIONS : INSTRUCTIONS });
  const { client, policy, ediabas } = parts;
  const voltageSources = parts.voltageSources ?? [];
  const car = new CarSession(parts.now);
  const mac = { version: SERVER_VERSION, startedAt: new Date((parts.now ?? Date.now)()) };
  const onOk = (ecu: string) => {
    car.record(ecu);
    // An interface read (TMODE/UTILITY) does not open or extend a session.
    if (car.isCarEcu(ecu)) parts.keepAwake?.touch();
  };
  const history: History | undefined = parts.history && { store: parts.history, sessionStart: () => car.startedAt() };
  const watch = new ApprovalWatch(native ? "in ediabasd's config on this Mac" : undefined);
  /** The describe engine's last failure the job tools went on without, so each is logged once. */
  let describeFailure: string | null = null;

  const noticeOf = (h: Health): string | null => {
    const a = h.approvals;
    return watch.observe(a && "entries" in a && a.entries !== undefined && a.hash !== undefined ? { hash: a.hash, entries: a.entries } : undefined);
  };

  /**
   * Called by the ediabas_* handlers before their own request: one /health round trip (it never
   * loads the DLL) that feeds the approvals watch. A /health failure throws, as the tool's own
   * request would have: the VM is unreachable either way. On native the engine's frame gate must
   * also be built from this Mac's policy/telegrams.json, or nothing is sent. With a describe engine,
   * its policy must be this Mac's too; when it cannot be asked, only the tools it answers
   * (`describes`: ediabas_list_ecus and ediabas_describe) fail. For those tools `describeWarning`
   * is the line their output starts with when its approved jobs are not the job engine's, or it
   * could not re-read them: a warning, not a refusal, as the engines re-read at different moments.
   */
  async function preflight(describes = false): Promise<{ notice: string | null; describeWarning: string | null }> {
    if (parts.backendError !== undefined) throw configError(parts.backendError);
    // Compared whole, not by version: two files with the same version can still differ.
    const macSha = policy.sha256;
    const check = (sha: string | null | undefined) => {
      if (sha && macSha && sha.toLowerCase() !== macSha) throw policyMismatch(sha.toLowerCase(), macSha);
    };
    if (parts.nativeHealth) {
      let describeWarning: string | null = null;
      const h = await parts.nativeHealth();
      check(h.policySha256);
      const macTelegrams = parts.telegramsSha256 ?? null;
      if (!gateMatches(h.gate, macTelegrams)) throw gateMismatch(h.gate?.list ?? null, macTelegrams ? macTelegrams.slice(0, 12).toLowerCase() : null);
      if (parts.describeHealth) {
        let d: NativeHealth | undefined;
        try {
          d = await parts.describeHealth();
          describeFailure = null;
        } catch (e) {
          // The job tools never reach the describe engine, so they go on without it.
          if (describes) throw e;
          const why = toBridgeError(e).message;
          if (why !== describeFailure) parts.log(parts.redact(`describe engine not available; the job tools go on without it: ${why}`));
          describeFailure = why;
        }
        // A describe engine whose policy did not load gives verdicts by no file: a mismatch.
        if (d && macSha && (!d.policySha256 || d.policySha256.toLowerCase() !== macSha)) {
          throw describePolicyMismatch(d.engine, d.policySha256 ? d.policySha256.toLowerCase() : null, macSha);
        }
        describeWarning = describes && d ? describeApprovalsWarning(h, d) : null;
      }
      // ediabasd re-reads reviewedJobs for every request, so a change is announced as on the VM.
      return { notice: watch.observe(h.approvals), describeWarning };
    }
    if (!client) throw new BridgeError("internal_error", "Internal error: no backend to check before sending.");
    const h = await client.health();
    check(h.policySha256);
    return { notice: noticeOf(h), describeWarning: null };
  }

  async function run(tool: string, body: (ctx: CallContext) => Promise<ToolOutput>, info?: AuditInfo): Promise<CallToolResult> {
    const started = performance.now();
    let outcome = "ok";
    let rule: string | undefined;
    let result: CallToolResult;
    let footer: string | null = null;
    const ctx: CallContext = { notice: null };
    // The car-session line is added after the cut, so it is always the last line. The approvals
    // notice goes first, except on an error: the model keys on an error's leading [code], so there
    // the notice follows the error text.
    const fit = (text: string, isError = false) => {
      const notice = ctx.notice ? parts.redact(ctx.notice) : null;
      // The notice is capped (approvalWatch NOTICE_MAX), so this stays well above 0; the floor is a backstop.
      const budget = Math.max(0, TEXT_BUDGET - (footer ? footer.length + 2 : 0) - (notice ? notice.length + 2 : 0));
      const t = fitText(parts.redact(text), NARROW_HINT[tool] ?? DEFAULT_HINT, budget);
      return (isError ? [t, notice, footer] : [notice, t, footer]).filter((x) => x !== null).join("\n\n");
    };
    try {
      const out = await body(ctx);
      if (CAR_TOOLS.has(tool)) footer = car.line();
      if (typeof out === "string") {
        result = { content: [{ type: "text", text: fit(out) }] };
      } else {
        result = {
          content: [
            { type: "image", data: out.image.data, mimeType: out.image.mimeType },
            { type: "text", text: fit(out.text) },
          ],
        };
      }
    } catch (e) {
      const err = toBridgeError(e);
      outcome = err.code;
      rule = err.rule;
      if (err.code === "internal_error") parts.log(parts.redact(`${tool}: ${err.message}`));
      if (CAR_TOOLS.has(tool)) footer = car.line();
      result = { isError: true, content: [{ type: "text", text: fit(errorText(err.code, err.message), true) }] };
    }
    try {
      await parts.audit.record({ time: new Date(), tool, outcome, durationMs: performance.now() - started, ...info, rule, approvalsChanged: ctx.notice !== null });
    } catch (e) {
      parts.log(`warning: audit failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // VM tools: on the VM backend only
  // -------------------------------------------------------------------------

  if (client) {
    server.registerTool(
      "vm_health",
      {
        title: "VM agent health",
        description:
          "Check this Mac server's version and start time and the Windows VM's bimmer-bridge agent: agent version and uptime, Windows version, whether it runs in an " +
          "interactive session, elevation, bind address, which BMW tools (INPA, Tool32, NCS Expert, " +
          "WinKFP, ...) are running and therefore hold the diagnostic cable, whether the EDIABAS DLL was found and is loaded now, last cable use (the bridge's own requests only), " +
          "which features the agent has, its job policy version against this Mac's, and its telegram check (whether it has latched shut). " +
          "Call this first in a session, and again when another tool fails. Read-only.",
        annotations: { title: "VM agent health", ...READ_ONLY },
      },
      async () =>
        run("vm_health", async (ctx) => {
          const h = await client.health();
          ctx.notice = noticeOf(h);
          return formatHealth(h, policy.version, mac, policy.sha256, parts.telegramsSha256 ?? null, policy.revision);
        }),
    );

    server.registerTool(
      "vm_list_windows",
      {
        title: "List VM windows",
        description:
          "List the visible top-level windows in the Windows VM as a table (title, process, pid, size, minimised), " +
          "front-most first. Use it to see what the user has open there, e.g. which INPA or Tool32 screen is showing. " +
          "Read-only: it cannot click, type or change anything.",
        annotations: { title: "List VM windows", ...READ_ONLY },
      },
      async () => run("vm_list_windows", async () => formatWindows(await client.listWindows())),
    );

    server.registerTool(
      "vm_screenshot",
      {
        title: "Screenshot of the VM",
        description:
          "Capture the VM's screen, or one window, as an image, followed by one line naming the window, its size and the capture method. " +
          "`window` is a handle from vm_list_windows (0x...), part of a window title, or `desktop` (default). " +
          "A minimised window cannot be captured: the bridge never restores, focuses or moves windows. Read-only.",
        inputSchema: {
          window: z.string().min(1).max(256).optional().describe("Window handle (0x...), title substring, or 'desktop' (default)."),
          maxEdge: z.number().int().min(200).max(4000).optional().describe("Longest image edge in pixels, 200-4000 (default 1600)."),
        },
        annotations: { title: "Screenshot of the VM", ...READ_ONLY },
      },
      async (a) =>
        run("vm_screenshot", async () => {
          const c = await client.capture({ window: a.window ?? "desktop", maxEdge: a.maxEdge ?? 1600 });
          return { text: formatCaptureCaption(c), image: { data: Buffer.from(c.data).toString("base64"), mimeType: c.mimeType } };
        }),
    );

    server.registerTool(
      "vm_logs_list",
      {
        title: "List VM log files",
        description:
          "List log files in the VM's allowed log folders (EDIABAS traces and similar): first the folders with their index, " +
          "then path, size and modified time, newest first. Filter by folder index (`root`), file-name pattern (`glob`, * and ?), " +
          "modified since (`since`, ISO 8601) and `limit` (1-200). Read-only.",
        inputSchema: {
          root: z.number().int().min(0).max(1000).optional().describe("Index of one log folder, from an earlier listing."),
          glob: z.string().min(1).max(200).optional().describe("File-name pattern with * and ?, case-insensitive."),
          since: z.string().max(40).regex(ISO_8601, "an ISO 8601 date or time").optional().describe("Only files modified at or after this ISO 8601 time."),
          limit: z.number().int().min(1).max(200).optional().describe("Most files to list, 1-200."),
        },
        annotations: { title: "List VM log files", ...READ_ONLY },
      },
      async (a) => run("vm_logs_list", async () => formatLogList(await client.listLogs(a))),
    );

    server.registerTool(
      "vm_logs_read",
      {
        title: "Read a VM log file",
        description:
          "Read part of a log file in the VM's allowed log folders (absolute Windows path from vm_logs_list). Give either " +
          "`tailBytes` (the end of the file; default 16384) or `offset` and `length`; at most 65536 bytes. `grep` (a regular " +
          "expression, up to 200 characters) keeps only matching lines. Returns a header line (path, byte range, encoding, " +
          "whether more exists) and the text. Read-only.",
        inputSchema: {
          path: z.string().min(1).max(1024).describe("Absolute path of the log file in the VM."),
          tailBytes: z.number().int().min(1).max(LOG_READ_MAX).optional().describe("Read this many bytes from the end."),
          offset: z.number().int().min(0).optional().describe("Start of the range in bytes (with length)."),
          length: z.number().int().min(1).max(LOG_READ_MAX).optional().describe("Length of the range in bytes (with offset)."),
          grep: z.string().min(1).max(200).optional().describe("Regular expression; only matching lines are returned."),
        },
        annotations: { title: "Read a VM log file", ...READ_ONLY },
      },
      async (a) =>
        run("vm_logs_read", async () => {
          const ranged = a.offset !== undefined || a.length !== undefined;
          if (ranged && a.tailBytes !== undefined) throw invalidArguments("Give either tailBytes, or offset and length, not both.");
          if (ranged && (a.offset === undefined || a.length === undefined)) throw invalidArguments("offset and length go together: give both.");
          return formatLogRead(await client.readLog(ranged || a.tailBytes !== undefined ? a : { ...a, tailBytes: LOG_TAIL_DEFAULT }));
        }),
    );
  }

  // -------------------------------------------------------------------------
  // Native engine health: on the native backend only
  // -------------------------------------------------------------------------

  const nativeHealth = parts.nativeHealth;
  if (nativeHealth) {
    server.registerTool(
      "bridge_health",
      {
        title: "Native engine health",
        description:
          "Check this Mac server's version and start time and the native EDIABAS engine (ediabasd): its version, libkline's, the Ecu folder it reads, " +
          "the cable (absent, free, or locked by another session; and the latency the last session applied, without opening the cable) " +
          "and any other program that has it open, the frame gate's list against this Mac's and whether it has latched, " +
          "its job policy version against this Mac's, and the approved jobs. Call this first in a session, and again when another tool fails. Read-only.",
        annotations: { title: "Native engine health", ...READ_ONLY },
      },
      async () =>
        run("bridge_health", async (ctx) => {
          const h = await nativeHealth();
          // As vm_health: a reviewedJobs change is announced at the next call of any tool.
          ctx.notice = watch.observe(h.approvals);
          const describeEngine = parts.describeHealth ? await describeEngineStatus(parts.describeHealth) : undefined;
          return formatBridgeHealth(h, policy.version, mac, policy.sha256, parts.telegramsSha256 ?? null, parts.unlatchCommand, policy.revision, describeEngine);
        }),
    );
  }

  // -------------------------------------------------------------------------
  // EDIABAS tools. Policy first: a refusal never leaves the Mac.
  // -------------------------------------------------------------------------

  server.registerTool(
    "ediabas_list_ecus",
    {
      title: "List EDIABAS ECU files",
      description:
        "List the SGBD (.prg) and group (.grp) names in the EDIABAS Ecu folder, optionally filtered by a " +
        "case-insensitive name substring. Use it to find the exact ECU name before describing or reading it; never guess " +
        "names. Reads files only; does not talk to the car.",
      inputSchema: { filter: Filter.optional().describe("Case-insensitive substring of the name.") },
      annotations: { title: "List EDIABAS ECU files", ...READ_ONLY },
    },
    async (a) =>
      run("ediabas_list_ecus", async (ctx) => {
        policy.require();
        const pre = await preflight(true);
        ctx.notice = pre.notice;
        return withWarning(pre.describeWarning, formatEcus(await ediabas.listEcus(a.filter), a.filter));
      }),
  );

  server.registerTool(
    "ediabas_describe",
    {
      title: "Describe an SGBD's jobs",
      description: native
        ? "Without `job`: list an ECU's (SGBD's) jobs with their descriptions and whether each is runnable through the " +
          "bridge (optionally filtered by name substring). With `job`: that job's description, arguments and results. " +
          "`filter` is ignored when `job` is given. `namesOnly` lists names without reading descriptions: faster, but " +
          "nothing is screened, so verdicts go by name only. Use it to find job names and arguments; never guess them. Read-only. " +
          "On the native backend it always reads the SGBD file offline (no cable, nothing sent); fromFile and table are for the VM backend."
        : "Reads the SGBD's .prg file by default (the agent reads it: no EDIABAS, no cable, no car and nothing sent; works at the desk while a BMW tool is open). " +
          "Without `job`: list an ECU's (SGBD's) jobs with their descriptions, what each job's code sends, and whether each is runnable through the " +
          "bridge (optionally filtered by name substring). With `job`: that job's description, arguments, results and what it sends. " +
          "`filter` is ignored when `job` is given. It also lists the file's tables, and `table` reads one, `filter` matching any cell: " +
          "fault-location texts (FORTTEXTE), environment conditions with units (FUMWELTMATRIX, FUMWELTTEXTE). " +
          "`fromFile: false` asks EDIABAS instead: it needs the cable attached to the VM, sends the SGBD's start-up telegrams, " +
          "and can take tens of seconds on a large SGBD (a few minutes with no module answering, when it asks the agent again to finish the descriptions); " +
          "use it only at the car with the module answering, or for a group file (.grp), which the file read cannot do. " +
          "`namesOnly` (only with `fromFile: false`) lists names without reading descriptions: faster, but nothing is screened, so verdicts go by name only. " +
          "Use it to find job names and arguments; never guess them. Read-only.",
      inputSchema: {
        ecu: Name.describe("SGBD or group name, e.g. from ediabas_list_ecus."),
        job: Name.optional().describe("One job to describe."),
        filter: Filter.optional().describe("Case-insensitive substring of job names (job list only)."),
        // On native the engine reads the file offline whatever fromFile says, and has no tables.
        namesOnly: z
          .boolean()
          .optional()
          .describe(
            native
              ? "Job list only: names without descriptions (faster; not screened)."
              : "Only with fromFile: false; job list only: names without descriptions (faster; not screened). Ignored otherwise.",
          ),
        fromFile: z
          .boolean()
          .optional()
          .describe(
            native
              ? "Ignored on the native backend: the engine always reads the SGBD file offline."
              : "Default true: read the SGBD file; false asks EDIABAS (needs the cable; sends the SGBD's start-up telegrams).",
          ),
        table: Name.optional().describe(
          native ? "Not available on the native backend (VM backend only)." : "One table of the file (needs fromFile, the default; rows filtered by `filter`, any cell).",
        ),
      },
      annotations: { title: "Describe an SGBD's jobs", ...READ_ONLY },
    },
    async (a) =>
      run(
        "ediabas_describe",
        async (ctx) => {
          policy.checkShape(a.ecu, a.job);
          if (native && a.table !== undefined) {
            throw new BridgeError("invalid_arguments", "`table` reads the SGBD file through the VM agent; it needs the VM backend. Nothing was asked of the engine.");
          }
          if (a.table !== undefined && (a.fromFile === false || a.job !== undefined)) {
            throw new BridgeError("invalid_arguments", "`table` reads the SGBD file: it needs fromFile (the default) and no `job`. Nothing was sent to the VM.");
          }
          const pre = await preflight(true);
          ctx.notice = pre.notice;
          // On native, ediabasd reads the SGBD file offline whatever fromFile says: the describe below.
          if (!native && a.fromFile !== false) {
            if (!client) throw new BridgeError("internal_error", "Internal error: no VM agent to read the SGBD file.");
            if (a.table !== undefined) return formatFileTable(await client.describeFileTable({ ecu: a.ecu, table: a.table, filter: a.filter }), a.filter);
            if (a.job !== undefined) {
              const d = await client.describeFileJob({ ecu: a.ecu, job: a.job });
              return formatDescribeFileJob(d, policy.evaluate({ ecu: a.ecu, job: a.job }));
            }
            const d = await client.describeFileJobs({ ecu: a.ecu, filter: a.filter });
            const text = formatDescribeFileList(d, a.filter, (job) => policy.evaluate({ ecu: a.ecu, job }));
            if (a.namesOnly !== true) return text;
            const [head, ...rest] = text.split("\n");
            return [head, "(namesOnly applies only with fromFile: false)", ...rest].join("\n");
          }
          if (a.job !== undefined) {
            const d = await ediabas.describeJob({ ecu: a.ecu, job: a.job });
            return withWarning(pre.describeWarning, formatDescribeJob(d, policy.evaluate({ ecu: a.ecu, job: a.job }), { native }));
          }
          const namesOnly = a.namesOnly === true;
          const ask = () => ediabas.describeJobs({ ecu: a.ecu, filter: a.filter, comments: namesOnly ? false : undefined });
          let d = await ask();
          // Cut off by time: the agent keeps every description it read, so asking again goes on
          // from there. Only while each answer reads more than the one before.
          for (let i = 0; i < DESCRIBE_FOLLOW_UPS && !namesOnly && d.commentsCutOff === "time_limit"; i++) {
            const next = await ask();
            const gained = commentCount(next) > commentCount(d);
            d = next;
            if (!gained) break;
          }
          const text = formatDescribeList(d, a.filter, (job) => policy.evaluate({ ecu: a.ecu, job }));
          if (!namesOnly) return withWarning(pre.describeWarning, text);
          const [head, ...rest] = text.split("\n");
          return withWarning(pre.describeWarning, [head, "(names only: not screened, verdicts by name)", ...rest].join("\n"));
        },
        { ecu: a.ecu, job: a.table !== undefined ? `(table ${a.table})` : (a.job ?? "(job list)") },
      ),
  );

  server.registerTool(
    "ediabas_vehicle_status",
    {
      title: "Vehicle status",
      description:
        "Read ignition (UTILITY STATUS_ZUENDUNG), the cable's supply (UTILITY STATUS_UBATT), the interface's KL30/KL15 voltages (TMODE) and any voltage sources configured on the Mac. " +
        "Each reading's result fields are shown as returned. The cable supply (STATUS_UBATT) and KL30 readings come from the cable's own lines and read the same with no car connected; " +
          "only a configured voltage source (a module) shows the car is awake. Read-only.",
      annotations: { title: "Vehicle status", ...READ_ONLY },
    },
    async () => {
      const items = vehicleBatch(voltageSources);
      return run(
        "ediabas_vehicle_status",
        async (ctx) => {
          policy.require();
          const bad = voltageSourceErrors(voltageSources, policy);
          if (bad.length) {
            const e = new BridgeError(
              "job_not_allowed",
              `${bad.join(" ")} Nothing was sent. Tell the user to fix voltageSources in config.local.json on the Mac and restart the MCP server (restart Claude).`,
            );
            e.rule = voltageSources.map((s) => policy.evaluate(s)).find((v) => !v.allowed)?.rule;
            throw e;
          }
          const beforeSend = async () => void (ctx.notice = (await preflight()).notice);
          // TMODE and UTILITY read the cable; only a voltage source starts the car session.
          const deps = { client: ediabas, policy, onOk, beforeSend };
          // Native: sources in a request of their own, so a gate refusal cannot take the fixed readings with it.
          return formatVehicle(native ? await runVehicleSplit(deps, voltageSources) : await runBatch(deps, items), voltageSources);
        },
        { ecu: items.map((i) => i.ecu).join(","), job: items.map((i) => i.job).join(",") },
      );
    },
  );

  server.registerTool(
    "ediabas_job",
    {
      title: "Run one EDIABAS read job",
      description:
        "Run one read-only EDIABAS job on an ECU and return its result sets as text (or the raw JSON with raw: true). " +
        "Only jobs the job policy allows run; anything that could write, clear, activate or code is refused, and a refusal " +
        "is final. Find names and arguments with ediabas_describe first. `args` and `results` are EDIABAS's " +
        "semicolon-separated strings.",
      inputSchema: {
        ecu: Name.describe("SGBD or group name."),
        job: Name.describe("Job name, from ediabas_describe."),
        args: z.string().max(1000).optional().describe("Job arguments, semicolon-separated."),
        results: z.string().max(1000).optional().describe("Result names to return, semicolon-separated."),
        raw: z.boolean().optional().describe("Return the raw JSON instead of formatted text."),
        timeoutSeconds: JobTimeout,
      },
      annotations: { title: "Run one EDIABAS read job", ...READ_ONLY },
    },
    async (a) =>
      run(
        "ediabas_job",
        async (ctx) => {
          const req = { ecu: a.ecu, job: a.job, args: a.args, results: a.results };
          policy.check(req);
          ctx.notice = (await preflight()).notice;
          const r = await ediabas.runJob({ ...req, timeoutSeconds: a.timeoutSeconds });
          onOk(a.ecu);
          return historyView(history, a.ecu, a.results, r, a.raw).text;
        },
        { ecu: a.ecu, job: a.job },
      ),
  );

  server.registerTool(
    "ediabas_jobs",
    {
      title: "Run several EDIABAS read jobs",
      description:
        "Run 1-20 read-only EDIABAS jobs in one request, each `{ecu, job, args?, results?}` as for ediabas_job, and " +
        "show one block per job in the order given, a failed job as its [code] line, under a header saying how many ran. " +
        "Every job is checked against the job policy first: if one is refused, nothing is sent. Find names and arguments " +
        "with ediabas_describe first. Read-only.",
      inputSchema: {
        jobs: z
          .array(
            z.object({
              ecu: Name.describe("SGBD or group name."),
              job: Name.describe("Job name, from ediabas_describe."),
              args: z.string().max(1000).optional().describe("Job arguments, semicolon-separated."),
              results: z.string().max(1000).optional().describe("Result names to return, semicolon-separated."),
            }),
          )
          .min(1)
          .max(BATCH_MAX)
          .describe("The jobs to run, 1-20."),
        raw: z.boolean().optional().describe("Return the raw JSON for each job instead of formatted text."),
        timeoutSeconds: JobTimeout,
      },
      annotations: { title: "Run several EDIABAS read jobs", ...READ_ONLY },
    },
    async (a) =>
      run(
        "ediabas_jobs",
        async (ctx) => {
          const beforeSend = async () => void (ctx.notice = (await preflight()).notice);
          const items = a.jobs.map((j) => ({ ecu: j.ecu, job: j.job, args: j.args, results: j.results }));
          return (await runJobBatch({ client: ediabas, policy, onOk, beforeSend, history }, items, { raw: a.raw, timeoutSeconds: a.timeoutSeconds })).text;
        },
        { ecu: a.jobs.map((j) => j.ecu).join(","), job: a.jobs.map((j) => j.job).join(",") },
      ),
  );

  server.registerTool(
    "ediabas_read_faults",
    {
      title: "Read fault memory",
      description:
        "Read the fault memory (FS_LESEN) of 1-20 ECUs, plus the info memory (IS_LESEN) with includeInfoMemory, and show " +
        "one fault table per ECU: code, text, present or stored, frequency, logged conditions, mileage in miles and km. " +
        "An error for one ECU is shown in its place. With details, it also runs FS_LESEN_DETAIL for each fault found, and IS_LESEN_DETAIL for each info code with includeInfoMemory " +
        "(up to 20 in all, faults first, one extra request), and shows each under its row. Read-only: it cannot clear faults.",
      inputSchema: {
        ecus: z.array(Name).min(1).max(MAX_FAULT_ECUS).describe("ECU (SGBD or group) names, 1-20."),
        includeInfoMemory: z.boolean().optional().describe("Also read the info memory (IS_LESEN)."),
        details: z.boolean().optional().describe("Run FS_LESEN_DETAIL for each fault found, and IS_LESEN_DETAIL for each info code with includeInfoMemory (up to 20 in all, one extra request; more reads from the car) and show it under its row."),
      },
      annotations: { title: "Read fault memory", ...READ_ONLY },
    },
    async (a) => {
      const includeInfo = a.includeInfoMemory === true;
      const jobs = includeInfo ? "FS_LESEN,IS_LESEN" : "FS_LESEN";
      return run(
        "ediabas_read_faults",
        (ctx) => {
          const beforeSend = async () => void (ctx.notice = (await preflight()).notice);
          return readFaults({ client: ediabas, policy, onOk, beforeSend }, a.ecus, includeInfo, a.details === true);
        },
        { ecu: a.ecus.join(","), job: jobs },
      );
    },
  );

  return server;
}

/** `text` with `warning` as its first line, when there is one. */
function withWarning(warning: string | null, text: string): string {
  return warning ? `${warning}\n${text}` : text;
}

/**
 * The describe engine for bridge_health: its health, or why it could not be asked. The why is the
 * error's message up to its advice, which is for a tool call, not for this line.
 */
async function describeEngineStatus(describeHealth: () => Promise<NativeHealth>): Promise<DescribeEngineStatus> {
  try {
    return { health: await describeHealth() };
  } catch (e) {
    return { unavailable: toBridgeError(e).message.split(" Nothing reached the car.")[0]! };
  }
}

/**
 * How long the describe engine may take over one request. It only reads files, and every job tool
 * reads its health first, so one that has stopped answering must not hold a job for long.
 */
export const DESCRIBE_ENGINE_TIMEOUT_MS = 10_000;

export interface AppDeps extends DiscoverySources {
  log: (message: string) => void;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  ediabasTimeoutMs?: number;
  probeTimeoutMs?: number;
  /** SHA-256 of policy/telegrams.json; default the repo's file (null: unreadable). */
  telegramsSha256?: string | null;
  /** The job policy; default policy/policy.json at the repo root. */
  policy?: PolicyGuard;
  /** The clock (ms since the epoch); default Date.now. */
  now?: () => number;
  /** For tests: how the native backend starts ediabasd. */
  spawnEdiabasd?: SpawnFn;
  /** For tests: the describe engine's request timeout; default DESCRIBE_ENGINE_TIMEOUT_MS. */
  describeEngineTimeoutMs?: number;
  /** Keeps the Mac awake during a car session; default none. */
  keepAwake?: KeepAwake;
}

/** A word as a POSIX shell reads it back: as it is when it is safe, else in single quotes. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_./@%+=:,-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

/** Wires config + system access into a ready server. */
export function createAppServer(config: Config, deps: AppDeps): McpServer {
  const tokens = new TokenProvider({
    execFile: deps.execFile,
    envToken: config.envToken,
    // An overridden agent URL gets EDIABAS_AGENT_TOKEN only, never the Keychain's token.
    envOnly: config.agentUrl !== undefined,
    warn: deps.log,
    service: config.keychainService,
    account: config.keychainAccount,
  });
  const log = (m: string) => deps.log(tokens.redact(m));
  const policy = deps.policy ?? PolicyGuard.load();
  if (policy.error) log(`warning: job policy not loaded (${policy.error}); every ediabas_* tool will refuse with policy_unavailable.`);
  for (const e of voltageSourceErrors(config.voltageSources, policy)) log(`config error: ${e} ediabas_vehicle_status refuses until it is fixed.`);
  const audit = new AuditLog(config.auditLogPath, { warn: log });
  const telegramsSha256 = deps.telegramsSha256 !== undefined ? deps.telegramsSha256 : fileSha256();
  const common = { policy, audit, redact: (t: string) => tokens.redact(t), log, now: deps.now, voltageSources: config.voltageSources, telegramsSha256, keepAwake: deps.keepAwake, history: config.historyPath === undefined ? undefined : new HistoryStore(config.historyPath, deps.now, log) };

  if (config.backend === "native" && config.backendError === undefined) {
    const engine = new NativeClient({
      binary: config.ediabasdPath,
      configPath: config.ediabasdConfig,
      env: config.dotnetRoot ? { DOTNET_ROOT: config.dotnetRoot } : undefined,
      spawn: deps.spawnEdiabasd,
      log,
    });
    log(`backend: native (ediabasd at ${config.ediabasdPath})`);
    // Opt-in: ecus and describe go to a second engine (the Zig ediabasd), with the same config so
    // both read one reviewedJobs, and without DOTNET_ROOT, which it does not need.
    const describeEngine = config.describeEnginePath
      ? new NativeClient({
          binary: config.describeEnginePath,
          configPath: config.ediabasdConfig,
          spawn: deps.spawnEdiabasd,
          requestTimeoutMs: deps.describeEngineTimeoutMs ?? DESCRIBE_ENGINE_TIMEOUT_MS,
          unavailableHint: DESCRIBE_ENGINE_UNAVAILABLE_HINT,
          log,
        })
      : undefined;
    if (describeEngine) log(`describe engine: ${config.describeEnginePath} (ediabas_list_ecus and ediabas_describe)`);
    // The same binary and config as the child, or unlatch would clear another state directory's latch.
    const unlatchCommand = config.ediabasdConfig
      ? `${shellQuote(config.ediabasdPath)} --config ${shellQuote(config.ediabasdConfig)} unlatch`
      : `${shellQuote(config.ediabasdPath)} unlatch`;
    const mcp = buildServer({
      ...common,
      ediabas: describeEngine ? new SplitBackend(engine, describeEngine) : engine,
      nativeHealth: () => engine.health(),
      describeHealth: describeEngine ? () => describeEngine.health() : undefined,
      unlatchCommand,
    });
    // The child would otherwise outlive the server and hold the cable until its own timeout. A
    // refusal is written to its latch file when the gate refuses, so the file survives the kill;
    // if that write failed, the latch lived only in the killed process.
    const before = mcp.server.onclose;
    mcp.server.onclose = () => {
      // A throwing earlier callback must not leave the engine running.
      try {
        before?.();
      } finally {
        try {
          engine.close();
        } finally {
          describeEngine?.close();
        }
      }
    };
    return mcp;
  }

  const client = new AgentClient({
    config,
    tokens,
    sources: { readFile: deps.readFile, execFile: deps.execFile, networkInterfaces: deps.networkInterfaces },
    fetch: deps.fetch,
    requestTimeoutMs: deps.requestTimeoutMs,
    ediabasTimeoutMs: deps.ediabasTimeoutMs,
    probeTimeoutMs: deps.probeTimeoutMs,
    log,
  });
  // An unknown backend: the VM tools still work; the ediabas_* tools report the config error
  // rather than quietly using the VM in place of what was asked for.
  return buildServer({ ...common, client, ediabas: client, backendError: config.backendError });
}
