// A scripted stand-in for `ediabasd serve`, made in the test's own process, for driving the
// ediabas_* tools through createAppServer and NativeClient. It speaks the stdio contract
// (docs/api.md, "Transport: `ediabasd` stdio") and hands each request to a Responder table keyed by the HTTP
// method and path the VM agent used for it (its `/ediabas/*` routes, removed with the VM backend after
// release 0.15.0: that release's docs/api.md has them; ROUTES below maps each stdio method), so the
// tools' tests read as they did on the VM agent's stub. Every
// response here is synthetic test data, not a recording of a real ECU.
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { NativeHealth, SpawnFn } from "../src/nativeClient.js";
import { PolicyGuard, fileSha256 } from "../src/policy.js";

export interface StubRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

/** Base64 of a job that moves a request into S1d and sends it (`move S1d, "<bytes>"`, `xsend S21, S1d`, `eoj`). */
export function sendingCode(bytes: number[]): string {
  const move = [0x00, 0x18, 0x1d, bytes.length & 0xff, bytes.length >> 8, ...bytes];
  return Buffer.from([...move, 0x2a, 0x11, 0x21, 0x1d, 0x1d, 0x00]).toString("base64");
}

/**
 * `sent`: for a job or jobs request, the answer's top-level `sent` (S5) in place of the default
 * (allowedSent for an answer, a request that never opened the cable for an error); present but
 * undefined, the answer has none.
 */
export type Reply =
  | { status: number; body: unknown; headers?: Record<string, string>; sent?: unknown }
  | { status: number; raw: Buffer; headers: Record<string, string>; sent?: unknown };

/** An allowed $1A frame under BMW-FAST (0x010F), as a real engine lists it. */
export const ALLOWED_FRAME = { concept: 0x010f, hex: "82 12 F1 1A 80", status: "sent" } as const;

/** A whole record of a live request that sent `n` allowed frames. */
export function allowedSent(n: number): { live: boolean; complete: boolean; frames: { concept: number; hex: string; status: string }[] } {
  return { live: true, complete: true, frames: Array.from({ length: n }, () => ({ ...ALLOWED_FRAME })) };
}

/**
 * SGBDs whose jobs read the cable's own lines (ignition, KL30 and KL15 from DSR) and write no
 * frame, as on a real engine: such a job opens the cable, so its request is live, and lists none.
 */
const CABLE_ONLY_SGBDS = new Set(["UTILITY", "TMODE"]);

function sendsFrame(item: unknown): boolean {
  const ecu = (item as { ecu?: unknown } | null)?.ecu;
  return !(typeof ecu === "string" && CABLE_ONLY_SGBDS.has(ecu.toUpperCase()));
}

/**
 * What the engine says it sent for a job or jobs request, by default: one allowed frame per job
 * when it answered, none for a job that only reads the cable (so a request of only those is live
 * with no frame, as ediabas_vehicle_status's fixed readings are), and none when it refused.
 */
function defaultSent(method: string, params: Record<string, unknown>, ok: boolean): unknown {
  if (!ok) return { live: false, complete: true, frames: [] };
  const items = method === "jobs" && Array.isArray(params.items) ? params.items : [params];
  return allowedSent(items.filter(sendsFrame).length);
}

export type Responder = (r: StubRequest) => Reply;

export function agentErr(status: number, code: string, message: string, details?: unknown): Reply {
  const error: Record<string, unknown> = { code, message };
  if (details !== undefined) error.details = details;
  return { status, body: { error } };
}

/**
 * The health answer the "GET /health" responder gives, in the 0.15.0 agent's /health shape (that release's docs/api.md),
 * which the stub engine turns into the engine's: synthetic values only.
 */
export function phase2Health(o: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agent: "ediabas-bridge-agent",
    version: "0.1.0",
    startedAt: "2026-11-21T15:04:05Z",
    uptimeSeconds: 512,
    os: { description: "Microsoft Windows 10.0.26100", osArchitecture: "Arm64", processArchitecture: "X86" },
    user: "user",
    elevated: false,
    sessionId: 1,
    bindAddress: "192.168.64.3",
    port: 8765,
    gateway: "192.168.64.1",
    ediabas: { dllPath: "C:\\EDIABAS\\BIN\\api32.dll", dllFound: true },
    lastCableUseAt: null,
    policyVersion: 8,
    capabilities: ["ediabas", "capture", "logs"],
    conflictingProcesses: [],
    ...o,
  };
}

export function jobResult(ecu: string, job: string, sets: Record<string, unknown>[], o: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ecu: ecu.toUpperCase(),
    job: job.toUpperCase(),
    variant: ecu.toUpperCase(),
    jobStatus: "OKAY",
    systemResults: { VARIANTE: ecu.toUpperCase(), SAETZE: sets.length },
    sets,
    durationMs: 300,
    ...o,
  };
}

/** Two synthetic FS_LESEN fault sets with standard field names, then the status set. */
export function faultSets(): Record<string, unknown>[] {
  return [
    {
      F_VERSION: 2,
      F_ORT_NR: 42834,
      F_ORT_TEXT: "Synthetic fault A",
      F_SYMPTOM_NR: 2,
      F_SYMPTOM_TEXT: "Signal too low",
      F_VORHANDEN_NR: 1,
      F_VORHANDEN_TEXT: "Fault currently present",
      F_HFK: 3,
      F_UW_KM: 160935,
      F_UW_ANZ: 2,
      F_UW1_NR: 1,
      F_UW1_TEXT: "Engine speed",
      F_UW1_WERT: 820,
      F_UW1_EINH: "1/min",
      F_Uw2_WERT: 90,
      F_UW2_TEXT: "Coolant temperature",
      F_UW2_EINH: "degC",
      JOB_STATUS: "OKAY",
    },
    { F_ORT_NR: 0x2f, F_ORT_TEXT: "Synthetic fault B", F_VORHANDEN_TEXT: "Fault stored", F_HFK: -1, MYSTERY_FIELD: "kept" },
  ];
}

/** A FS_LESEN_DETAIL answer: one fault set for `code` with a closed-circuit-current condition. */
export function detailSets(code: number): Record<string, unknown>[] {
  return [
    {
      F_ORT_NR: code,
      F_ORT_TEXT: `Synthetic detail ${code}`,
      F_HFK: 4,
      F_UW_KM: 160935,
      F_UW1_TEXT: "Verweildauer des Ruhestroms innerhalb 80-200mA",
      F_UW1_WERT: 45,
      F_UW1_EINH: "min",
      JOB_STATUS: "OKAY",
    },
    { JOB_STATUS: "OKAY" },
  ];
}

/**
 * The /ediabas/jobs responder. `faults` sets the F_ORT_NR codes FS_LESEN returns per ECU (default:
 * the two synthetic faults); `info` the same for IS_LESEN (default: none); `detailFails` makes FS_LESEN_DETAIL for those codes an item error.
 */
export function jobsResponder(o: { faults?: Record<string, number[]>; info?: Record<string, number[]>; detailFails?: number[] } = {}): Responder {
  return (r) => {
    const items = (r.body as { items: { ecu: string; job: string; args?: string }[] }).items;
    return {
      status: 200,
      body: {
        items: items.map((it) => {
          const known = VEHICLE_READINGS[`${it.ecu} ${it.job}`];
          if (known) return known;
          const ok = (sets: Record<string, unknown>[]) => ({ ok: true, result: jobResult(it.ecu, it.job, sets), error: null });
          if (it.job === "FS_LESEN") {
            const codes = o.faults?.[it.ecu];
            return ok(codes ? codes.map((c) => ({ F_ORT_NR: c, F_ORT_TEXT: `Fault ${c}`, JOB_STATUS: "OKAY" })) : faultSets());
          }
          if (it.job === "IS_LESEN") {
            const codes = o.info?.[it.ecu];
            return ok(codes ? codes.map((c) => ({ F_ORT_NR: c, F_ORT_TEXT: `Info ${c}`, JOB_STATUS: "OKAY" })) : [{ JOB_STATUS: "OKAY" }]);
          }
          if (it.job === "FS_LESEN_DETAIL" || it.job === "IS_LESEN_DETAIL") {
            const code = Number(it.args);
            if (o.detailFails?.includes(code)) {
              return { ok: false, result: null, error: { code: "ediabas_error", message: "failed", details: { errorCode: 98, errorText: "SYS-0098: bad argument" } } };
            }
            return ok(detailSets(code));
          }
          return ok([{ JOB_STATUS: "OKAY" }]);
        }),
        durationMs: 1290,
      },
    };
  };
}

/**
 * A jobs request of the sweep's or census's module loop (it carries `startWithinSeconds`), unless
 * the test set its own jobs responder: each item answered by the job responder as the engine runs
 * each item as a job (with the request's timeoutSeconds), an error reply an item error. With a
 * clock (StubEngine.useClock), an item turned to once startWithinSeconds have passed is not_run
 * (`>=`, as the engine compares). After an item that timed out (job_timeout, taken as a job that
 * did not stop after its break) every later item is not_run, as the engine answers a poisoned
 * request (ediabasd/src/service/service.zig); a timed-out job whose break settled is not modelled.
 */
function jobsByItem(job: Responder | undefined, params: Record<string, unknown>, now: (() => number) | undefined): Responder | undefined {
  if (!job) return undefined;
  return (r) => {
    const items = (params.items ?? []) as Record<string, unknown>[];
    const began = now?.();
    const limitMs = Number(params.startWithinSeconds) * 1000;
    let poisoned = false;
    return {
      status: 200,
      body: {
        items: items.map((it) => {
          // After a job that timed out (taken as one that did not stop after its break) the engine starts nothing more.
          if (poisoned) return { ok: false, result: null, error: { code: "not_run", message: "An earlier job did not stop after its break; no further jobs are started.", details: null } };
          // With the test's clock: an item turned to once the request's start limit is reached is not run (>=, as the engine compares).
          if (now && began !== undefined && now() - began >= limitMs) return { ok: false, result: null, error: { code: "not_run", message: "not started before the request's start limit", details: null } };
          const reply = job({ ...r, path: "/ediabas/job", body: { ...it, ...(params.timeoutSeconds === undefined ? {} : { timeoutSeconds: params.timeoutSeconds }) } });
          const b = "body" in reply ? reply.body : null;
          if (reply.status < 400) return { ok: true, result: b, error: null };
          const error = (b as { error?: { code?: unknown } } | null)?.error ?? { code: "bad_response", message: `status ${reply.status}` };
          if (error.code === "job_timeout") poisoned = true;
          return { ok: false, result: null, error };
        }),
      },
    };
  };
}

export function ecuOf(body: unknown): string {
  return String((body as { ecu?: unknown }).ecu ?? "");
}

export function defaultResponders(): Record<string, Responder> {
  return {
    "GET /health": () => ({ status: 200, body: phase2Health() }),
    "GET /ediabas/ecus": () => ({
      status: 200,
      body: {
        ecuPath: "C:\\EDIABAS\\ECU",
        count: 3,
        truncated: false,
        files: [
          { name: "D_MOTOR", type: "grp" },
          { name: "MS450DS0", type: "prg" },
          { name: "NVE_65", type: "prg" },
        ],
      },
    }),
    "GET /ediabas/describe": (r) => {
      const ecu = (r.query.get("ecu") ?? "").toUpperCase();
      const job = r.query.get("job");
      if (job) {
        return {
          status: 200,
          body: {
            ecu,
            variant: ecu,
            job: job.toUpperCase(),
            comment: "Fehlerspeicher lesen",
            verdict: { allowed: true, rule: "allow.global", review: "not_required" },
            arguments: [],
            results: [
              { name: "F_ORT_NR", type: "long", comment: "Index des Fehlerorts" },
              { name: "F_ORT_TEXT", type: "string", comment: null },
            ],
            durationMs: 95,
          },
        };
      }
      return {
        status: 200,
        body: {
          ecu,
          variant: ecu,
          jobCount: 4,
          jobs: [
            { name: "FS_LESEN", comment: "Fehlerspeicher lesen", verdict: { allowed: true, rule: "allow.global", review: "not_required" } },
            { name: "STEUERN_X", comment: "Stellglied ansteuern", verdict: { allowed: false, rule: "deny.substring:STEUER", review: "not_required" } },
            { name: "STATUS_RUN", comment: "Run something\u0007", verdict: { allowed: true, rule: "allow.pattern", review: "needs_review" } },
            { name: "STATUS_OK", comment: null, verdict: { allowed: true, rule: "allow.pattern", review: "passed" } },
          ],
          durationMs: 412,
        },
      };
    },
    "GET /ediabas/describe-file": (r) => {
      const ecu = (r.query.get("ecu") ?? "").toUpperCase();
      const job = r.query.get("job");
      const table = r.query.get("table");
      const file = { file: `${ecu}.prg`, source: "file" };
      if (table) {
        return {
          status: 200,
          body: {
            ecu,
            ...file,
            table: table.toUpperCase(),
            columns: ["ORT", "ORTTEXT"],
            rowCount: 316,
            matched: 1,
            rows: [["0x2DED", "CDKPMRUHV - Powermanagement, Ruhestrom\u00fcberwachung"]],
            truncated: false,
            durationMs: 3,
          },
        };
      }
      if (job) {
        return {
          status: 200,
          body: {
            ecu,
            variant: ecu,
            ...file,
            job: job.toUpperCase(),
            comment: "Fehlerspeicher lesen (ein Fehler / alle Details)",
            descriptionHash: null,
            verdict: { allowed: true, rule: "allow.global", review: "not_required" },
            arguments: [{ name: "F_CODE", type: "int", comment: "gewaehlter Fehlercode" }],
            results: [{ name: "F_UW_ANZ", type: "int", comment: "Anzahl der Umweltbedingungen" }],
            code: sendingCode([0x83, 0x12, 0xf1, 0x22, 0xf1, 0x90]),
            durationMs: 4,
          },
        };
      }
      return {
        status: 200,
        body: {
          ecu,
          variant: ecu,
          ...file,
          info: { ECU: "ME9.2.2 TUE fuer NG-Motoren", REVISION: "5.003", AUTHOR: "x" },
          jobCount: 2,
          jobs: [
            { name: "STATUS_IBS_MESSWERTE", comment: "Auslesen von Temperatur, Spannung und Strom der Batterie", verdict: { allowed: true, rule: "allow.pattern", review: "passed" }, code: sendingCode([0x83, 0x12, 0xf1, 0x22, 0xf1, 0x90]) },
            { name: "STEUERN_BATTERIETAUSCH_REGISTRIEREN", comment: "KWP 2000 $31 30 00 10 00 Bit setzen Batterietausch registrieren", verdict: { allowed: false, rule: "deny.substring:STEUER", review: "not_required" }, code: sendingCode([0x84, 0x12, 0xf1, 0x31, 0x30, 0x00, 0x10]) },
          ],
          tables: ["FORTTEXTE", "FUMWELTTEXTE"],
          durationMs: 12,
          commentsCutOff: null,
        },
      };
    },
    "POST /ediabas/job": (r) => {
      const b = r.body as { ecu: string; job: string };
      return { status: 200, body: jobResult(b.ecu, b.job, [{ ID_BMW_NR: "1234567", KM_STAND: 160935, JOB_STATUS: "OKAY" }]) };
    },
    "POST /ediabas/jobs": jobsResponder(),
  };
}

/** What the stub's /ediabas/jobs answers for the items ediabas_vehicle_status sends. */
const VEHICLE_READINGS: Record<string, unknown> = {
  "UTILITY STATUS_ZUENDUNG": { ok: true, result: jobResult("UTILITY", "STATUS_ZUENDUNG", [{ STAT_ZUENDUNG: 1, JOB_STATUS: "OKAY" }]), error: null },
  "UTILITY STATUS_UBATT": { ok: true, result: jobResult("UTILITY", "STATUS_UBATT", [{ STAT_UBATT: 12480 }]), error: null },
  "NVE_65 STATUS_BORDNETZSPANNUNG": { ok: true, result: jobResult("NVE_65", "STATUS_BORDNETZSPANNUNG", [{ STAT_SPANNUNG_WERT: 12.4 }]), error: null },
  "TMODE LESE_SPANNUNG_KL30": { ok: true, result: jobResult("TMODE", "LESE_SPANNUNG_KL30", [{ SPANNUNG_KL30: 12510 }]), error: null },
  "TMODE LESE_SPANNUNG_KL15": {
    ok: false,
    result: null,
    error: { code: "ediabas_error", message: "failed", details: { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" } },
  },
};

/** The agent's request for each stdio method: its HTTP method and path. */
const ROUTES: Record<string, { method: "GET" | "POST"; path: string }> = {
  health: { method: "GET", path: "/health" },
  ecus: { method: "GET", path: "/ediabas/ecus" },
  describe: { method: "GET", path: "/ediabas/describe" },
  describeFile: { method: "GET", path: "/ediabas/describe-file" },
  job: { method: "POST", path: "/ediabas/job" },
  jobs: { method: "POST", path: "/ediabas/jobs" },
};

export interface StubEngine {
  /** Starts a stub child; give it to createAppServer as `spawnEdiabasd`. */
  spawn: SpawnFn;
  /** Every request any child was sent, in the agent's shape: `path` with its query for a GET, `body` the JSON for a POST. */
  requests: { method: string; path: string; body: string }[];
  /** The default responders with these over them (replacing what an earlier call set). */
  setResponders(o: Record<string, Responder>): void;
  /**
   * Runs before each request is answered (health included), and the answer waits for it: to hold a
   * request while the test looks, or to move the test's clock. Replaces an earlier one.
   */
  beforeAnswer(fn: ((r: StubRequest) => void | Promise<void>) | undefined): void;
  /**
   * The next job or jobs request (not health, not a describe the pre-flight sends first) is not
   * answered: the child exits after reading it (code 1, or 3 for "stuck"), or never answers. A hang lasts until NativeClient's
   * request timeout, 75 s, as createAppServer does not pass ediabasTimeoutMs on to the engine.
   */
  failNext(how: "exit" | "hang" | "stuck"): void;
  /** The test's clock, by which a module-loop group's items past its startWithinSeconds come back not_run (the test's jobs move it). */
  useClock(now: () => number): void;
  /** The engine's state folder: its health's stateDir, holding latchPath (latch.json), which its health reads as the engines do. */
  stateDir: string;
  latchPath: string;
}

/**
 * The engine's health: `health` over a healthy Zig engine whose policy and frame gate are this
 * checkout's and whose Ecu folder is `ecuPath`, then `version`, `policyVersion`, `policySha256`
 * and `approvals` from what the "GET /health" responder answers, when it has them.
 */
function engineHealth(agent: Record<string, unknown>, health: Partial<NativeHealth>, ecuPath: string, stateDir: string): NativeHealth {
  const policy = PolicyGuard.load();
  const telegrams = fileSha256();
  const h: NativeHealth = {
    engine: "ediabasd-zig",
    version: "0.1.0",
    kline: "0.1.0",
    ecuPath,
    cable: { state: "free", port: "/dev/cu.usbserial-X", latency: "1ms", holders: [] },
    policyVersion: policy.version,
    policySha256: policy.sha256,
    gate: { ruleVersion: 2, list: telegrams ? telegrams.slice(0, 12) : null, matches: true },
    latch: null,
    approvals: { pinned: 0, ignored: 0, entries: [], hash: "h0" },
    stateDir,
    stateDirFrom: "config",
    latchPath: join(stateDir, "latch.json"),
    sentLog: 1,
    ...health,
  };
  for (const k of ["version", "policyVersion", "policySha256", "approvals"] as const) {
    if (agent[k] !== undefined) (h as Record<string, unknown>)[k] = agent[k];
  }
  // As the engines: the latch is what latch.json at latchPath says, read for every health.
  if (health.latch === undefined && typeof h.latchPath === "string" && existsSync(h.latchPath)) {
    try {
      h.latch = JSON.parse(readFileSync(h.latchPath, "utf8")) as NativeHealth["latch"];
    } catch {
      h.latch = { at: "1970-01-01T00:00:00Z", ecu: null, job: null, what: "latch", reason: "latch_file_unreadable", concept: null, frame: "", frameLength: 0 };
    }
  }
  return h;
}

/**
 * Writes the SGBD file a describe-file answer names (its `file`) into `folder`, as the engine's Ecu
 * folder holds the file it read: the Mac hashes it to keep a pre-flight verdict (sgbdFile.ts).
 * The bytes are made up, the same for the same name, never SGBD content.
 */
function placeSgbd(folder: string, body: unknown): void {
  const file = (body as { file?: unknown } | null)?.file;
  if (typeof file !== "string" || file === "" || basename(file) !== file) return;
  writeFileSync(join(folder, file), `synthetic stand-in for ${file}, not an SGBD\n`);
}

/**
 * `o.ecuFolder`: a real folder the engine reports as its health's `ecuPath` (made if missing),
 * into which each describe-file answer's `file` is written (placeSgbd). Without it the engine
 * reports "/Users/test/ediabas-ecu/Ecu", which is no folder, and the Mac keeps no pre-flight verdict.
 */
export function startStubEngine(overrides: Record<string, Responder> = {}, health: Partial<NativeHealth> = {}, o: { ecuFolder?: string; stateDir?: string } = {}): StubEngine {
  if (o.ecuFolder !== undefined) mkdirSync(o.ecuFolder, { recursive: true });
  // A writable state folder of its own, as the Mac requires one for a car tool.
  const stateDir = o.stateDir ?? mkdtempSync(join(tmpdir(), "stub-engine-state-"));
  mkdirSync(stateDir, { recursive: true });
  const ecuPath = o.ecuFolder ?? "/Users/test/ediabas-ecu/Ecu";
  let responders: Record<string, Responder> = { ...defaultResponders(), ...overrides };
  // Whether the test set its own jobs responder: if not, a module-loop group is answered job by job (jobsByItem).
  let ownJobs = "POST /ediabas/jobs" in overrides;
  let clock: (() => number) | undefined;
  let failing: "exit" | "hang" | "stuck" | null = null;
  let before: ((r: StubRequest) => void | Promise<void>) | undefined;
  const requests: StubEngine["requests"] = [];

  const spawn: SpawnFn = () => {
    const proc = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: (signal?: string) => boolean };
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    let exited = false;
    const exit = (code: number | null, signal: string | null) => {
      if (exited) return;
      exited = true;
      proc.stdout.end();
      proc.stderr.end();
      proc.emit("exit", code, signal);
    };
    proc.kill = (signal = "SIGTERM") => {
      setImmediate(() => exit(null, signal));
      return true;
    };
    const write = (o: unknown) => {
      if (!exited) proc.stdout.write(`${JSON.stringify(o)}\n`);
    };
    createInterface({ input: proc.stdin }).on("line", (line) => {
      if (exited) return;
      const { id, method, params } = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
      const route = ROUTES[method];
      if (!route) return write({ id, ok: false, error: { code: "bad_request", message: `unknown method ${method}` } });
      const query = new URLSearchParams();
      if (route.method === "GET") for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) query.set(k, String(v));
      const qs = query.toString();
      const body = route.method === "POST" ? JSON.stringify(params) : "";
      requests.push({ method: route.method, path: qs ? `${route.path}?${qs}` : route.path, body });
      if ((method === "job" || method === "jobs") && failing) {
        const how = failing;
        failing = null;
        if (how !== "hang") setImmediate(() => exit(how === "stuck" ? 3 : 1, null));
        return;
      }
      const responder = method === "jobs" && !ownJobs && params?.startWithinSeconds !== undefined ? jobsByItem(responders["POST /ediabas/job"], params, clock) : responders[`${route.method} ${route.path}`];
      const request: StubRequest = { method: route.method, path: route.path, query, body: route.method === "POST" ? params : null };
      void Promise.resolve(before?.(request)).then(() => {
        if (!responder) return write({ id, ok: false, error: { code: "not_found", message: "No such path." } });
        const reply = responder(request);
        const replyBody = "body" in reply ? reply.body : null;
        const ok = reply.status < 400;
        // S5: every job and jobs answer, ok or not, carries what the engine sent.
        const runsJob = method === "job" || method === "jobs";
        const sent = runsJob ? ("sent" in reply ? reply.sent : defaultSent(method, params ?? {}, ok)) : undefined;
        const withSent = sent === undefined ? {} : { sent };
        if (ok) {
          if (method === "describeFile" && o.ecuFolder !== undefined) placeSgbd(o.ecuFolder, replyBody);
          const result = method === "health" ? engineHealth((replyBody ?? {}) as Record<string, unknown>, health, ecuPath, stateDir) : replyBody;
          return write({ id, ok: true, result, ...withSent });
        }
        write({ id, ok: false, error: (replyBody as { error?: unknown } | null)?.error ?? { code: "bad_response", message: `status ${reply.status}` }, ...withSent });
      });
    });
    setImmediate(() => proc.emit("spawn"));
    return proc as unknown as ChildProcess;
  };

  return {
    spawn,
    requests,
    stateDir,
    latchPath: join(stateDir, "latch.json"),
    setResponders: (o) => {
      responders = { ...defaultResponders(), ...o };
      ownJobs = "POST /ediabas/jobs" in o;
    },
    beforeAnswer: (fn) => {
      before = fn;
    },
    failNext: (how) => {
      failing = how;
    },
    useClock: (now) => {
      clock = now;
    },
  };
}
