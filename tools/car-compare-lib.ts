/**
 * The car comparison (M2): the same job list run through the VM agent and then natively, one
 * JSON line per job, compared here. The CLI is car-compare.ts.
 */
import type { SpawnFn } from "../server/src/nativeClient.ts";
import { FLASH_CHECK } from "../server/src/errors.ts";

/** One job as the job lists (tools/sessions/*.json) give it. */
export interface JobSpec {
  ecu: string;
  job: string;
  args?: string;
  results?: string;
  timeoutSeconds?: number;
}

/** One job's outcome as a run writes it. */
export type Response = { ok: true; result: unknown } | { ok: false; code: string; message: string };

export interface RunLine {
  ecu: string;
  job: string;
  /** The job's args and results, written when the job list gives them (trip E). */
  args?: string;
  results?: string;
  response: Response;
  at?: string;
}

export interface Difference {
  path: string;
  vm: unknown;
  native: unknown;
}

export interface Comparison {
  kind: "match" | "differ" | "vm_error" | "native_error" | "both_error";
  differences: Difference[];
  /** A known cause of the difference, when there is one. */
  note?: string;
}

const JOB_KEYS = new Set(["ecu", "job", "args", "results", "timeoutSeconds"]);

/** Parses and checks a job list: a non-empty array of {ecu, job, args?, results?, timeoutSeconds?}. */
export function readJobList(text: string): JobSpec[] {
  const v: unknown = JSON.parse(text);
  if (!Array.isArray(v)) throw new Error("a job list must be a JSON array");
  if (v.length === 0) throw new Error("a job list must hold at least one job");
  return v.map((e: unknown, i) => {
    const o = e as Record<string, unknown>;
    if (typeof e !== "object" || e === null || Array.isArray(e)) throw new Error(`job list [${i}] must be an object`);
    for (const k of Object.keys(o)) if (!JOB_KEYS.has(k)) throw new Error(`job list [${i}] has an unknown key "${k}"`);
    if (typeof o.ecu !== "string" || !o.ecu.trim() || typeof o.job !== "string" || !o.job.trim()) throw new Error(`job list [${i}] needs a non-empty "ecu" and "job"`);
    if (o.args !== undefined && typeof o.args !== "string") throw new Error(`job list [${i}] args must be a string`);
    if (o.results !== undefined && typeof o.results !== "string") throw new Error(`job list [${i}] results must be a string`);
    if (o.timeoutSeconds !== undefined && !(Number.isInteger(o.timeoutSeconds) && (o.timeoutSeconds as number) >= 1 && (o.timeoutSeconds as number) <= 60)) {
      throw new Error(`job list [${i}] timeoutSeconds must be a whole number from 1 to 60`);
    }
    return o as unknown as JobSpec;
  });
}

// EdiabasLib's results carry these where real EDIABAS 7.3 does not (M1 results, section 4).
const IGNORED_FIELDS = new Set(["GRUPPE", "FAMILIE"]);

// EdiabasLib emulates EDIABAS 7.7.3; the VM runs 7.3 (M1 results, sections 4 and 5).
const EMULATION_NOTE = "EdiabasLib emulates EDIABAS 7.7.3 and the VM runs 7.3: a BIP-0007/BIP-0011 natively is that difference, not a transport fault (m1-results section 4).";

interface ResultShape {
  variant?: unknown;
  jobStatus?: unknown;
  sets?: unknown;
}

function asResponse(x: unknown): Response {
  const r = x as Response;
  if (typeof x === "object" && x !== null && typeof r.ok === "boolean") return r;
  return { ok: false, code: "no_response", message: "the run wrote no response for this job" };
}

function sameValue(a: unknown, b: unknown): boolean {
  return typeof a === typeof b && JSON.stringify(a) === JSON.stringify(b);
}

/**
 * One job's two outcomes: result sets compared per set by field name (type and value).
 * `exact`: both sides are EdiabasLib's, so GRUPPE and FAMILIE are compared like any field, no
 * emulation note is added, and a both_error whose messages differ has a `message` difference.
 */
export function compareJobResults(vmIn: unknown, nativeIn: unknown, opts: { exact?: boolean } = {}): Comparison {
  const exact = opts.exact === true;
  const vm = asResponse(vmIn);
  const native = asResponse(nativeIn);
  if (!vm.ok || !native.ok) {
    const kind = !vm.ok && !native.ok ? "both_error" : !vm.ok ? "vm_error" : "native_error";
    const differences: Difference[] = [];
    if (!vm.ok && !native.ok) {
      if (vm.code !== native.code) differences.push({ path: "code", vm: vm.code, native: native.code });
      if (exact && vm.message !== native.message) differences.push({ path: "message", vm: vm.message, native: native.message });
    }
    const out: Comparison = { kind, differences };
    if (!exact && !native.ok && /BIP[-_]00(07|11)/.test(native.message) && (vm.ok || !/BIP[-_]00(07|11)/.test(vm.message))) out.note = EMULATION_NOTE;
    return out;
  }

  const a = vm.result as ResultShape;
  const b = native.result as ResultShape;
  const differences: Difference[] = [];
  for (const key of ["variant", "jobStatus"] as const) {
    if (!sameValue(a[key] ?? null, b[key] ?? null)) differences.push({ path: key, vm: a[key], native: b[key] });
  }
  const setsA = Array.isArray(a.sets) ? (a.sets as Record<string, unknown>[]) : [];
  const setsB = Array.isArray(b.sets) ? (b.sets as Record<string, unknown>[]) : [];
  if (setsA.length !== setsB.length) differences.push({ path: "sets.length", vm: setsA.length, native: setsB.length });
  for (let i = 0; i < Math.min(setsA.length, setsB.length); i++) {
    const sa = setsA[i] ?? {};
    const sb = setsB[i] ?? {};
    const names = [...new Set([...Object.keys(sa), ...Object.keys(sb)])].filter((n) => exact || !IGNORED_FIELDS.has(n.toUpperCase()));
    for (const name of names) {
      if (!sameValue(sa[name], sb[name])) differences.push({ path: `sets[${i}].${name}`, vm: sa[name], native: sb[name] });
    }
  }
  return { kind: differences.length ? "differ" : "match", differences };
}

/**
 * Codes that end a run: a telegram was refused (by the agent's check, or natively by libkline's
 * frame gate), or the agent's check could not run. The agent then refuses every later request
 * until it restarts, and a refusal is never followed by more reads (M2 plan, amendment 10).
 */
export const STOP_CODES: ReadonlySet<string> = new Set(["telegram_not_allowed", "telegram_check_unavailable", "frame_refused"]);

/**
 * Native codes that mean the request got no answer from the engine the check saw (ruling P6-R4).
 * After one of these the next request may reach a new `ediabasd serve` that no check has seen
 * (NativeClient drops a child that timed out or exited, and its next request spawns another), so
 * a native run stops at once, exit 4, whatever the flags and the reference.
 */
export const ENGINE_LOST_CODES: ReadonlySet<string> = new Set([
  // A job's request timed out, or the child exited before answering: NativeClient SIGKILLs and
  // drops the child (server/src/nativeClient.ts, send, engineRequestLost).
  "ediabas_request_lost",
  // The child could not be spawned, or exited or timed out on a request that runs no job
  // (ensureChild, send: engineUnavailable).
  "engine_unavailable",
  // The engine answered something that is not the contract's shape: not the engine the client
  // expects (send: engineBadResponse; runJobs: an item count that differs).
  "bad_response",
  // An earlier request still holds the engine and this one waited too long and was never sent
  // (request: ediabasBusy): the engine is stuck on something the run did not see.
  "ediabas_busy",
  // The client has no usable engine config and never starts one (ensureChild: configError).
  "config_error",
]);

/** Whether a run stops after this response. */
export function stopsRun(r: Response): r is Extract<Response, { ok: false }> {
  return !r.ok && STOP_CODES.has(r.code);
}

/** How many jobs in a run failed with IFH-0003 (no valid answer on the line). */
export function countIfh0003(lines: RunLine[]): number {
  return lines.filter((l) => !l.response.ok && /IFH[-_]0003/.test(l.response.message)).length;
}

/** One read the gate screen (M2 task 7b, reference/harness/gate-screen) found refused natively. */
export interface GateRefusal {
  ecu: string;
  job: string;
  /** The refused frame's service byte, hex. */
  service?: string;
}

export interface GateRefusedFile {
  refused: GateRefusal[];
  /** SGBDs the screen could not run (they need the module to initialise). */
  unscreened?: { ecu: string; reason: string }[];
}

/** Parses tools/sessions/gate-refused.json. */
export function readGateRefused(text: string): GateRefusedFile {
  const v = JSON.parse(text) as Partial<GateRefusedFile>;
  if (!Array.isArray(v.refused)) throw new Error('gate-refused.json needs a "refused" array');
  for (const [i, r] of v.refused.entries()) {
    if (typeof r?.ecu !== "string" || typeof r.job !== "string") throw new Error(`gate-refused.json refused[${i}] needs "ecu" and "job"`);
  }
  return v as GateRefusedFile;
}

/** The job-list entries the gate screen refused, as "ECU JOB" in the list's own spelling. */
export function gateRefusedIn(jobs: JobSpec[], file: GateRefusedFile): string[] {
  const key = (ecu: string, job: string) => `${ecu.toUpperCase()} ${job.toUpperCase()}`;
  const refused = new Set(file.refused.map((r) => key(r.ecu, r.job)));
  return jobs.filter((j) => refused.has(key(j.ecu, j.job))).map((j) => `${j.ecu} ${j.job}`);
}

/**
 * Throws unless `expected` is a run of exactly this job list, in order: "the reference run has N jobs and the
 * job list M", or "reference [i] is ECU JOB, the job list has ECU JOB".
 */
export function checkExpected(jobs: JobSpec[], expected: RunLine[]): void {
  if (expected.length !== jobs.length) throw new Error(`the reference run has ${expected.length} jobs and the job list ${jobs.length}`);
  jobs.forEach((j, i) => {
    const r = expected[i]!;
    if (r.ecu !== j.ecu || r.job !== j.job) throw new Error(`reference [${i}] is ${r.ecu} ${r.job}, the job list has ${j.ecu} ${j.job}`);
    for (const key of ["args", "results"] as const) {
      if (r[key] !== j[key]) throw new Error(`reference [${i}] has ${key} ${named(r[key])}, the job list ${named(j[key])}`);
    }
    // A line without a response must not read as "the reference failed here too".
    if (typeof r.response !== "object" || r.response === null || typeof r.response.ok !== "boolean") throw new Error(`reference [${i}] has no response`);
  });
}

function named(v: string | undefined): string {
  return v === undefined ? "(none)" : JSON.stringify(v);
}

/** Whether a run stops after `got`: it is an error, and the reference's was not (`expected` null: any error stops). */
export function unexpectedFailure(expected: Response | null, got: Response): boolean {
  return !got.ok && (expected === null || expected.ok);
}

/** What the native side's check reads of the engine's health (the MCP server's NativeHealthSchema). */
export interface NativeHealth {
  engine: string;
  version: string;
  kline: string;
  cable: { state: string; port?: string | null | undefined };
  policyVersion?: number | null | undefined;
  /** What the frame gate refused, once latched; null or absent when not. */
  latch?: { at: string; what: string; reason: string } | null | undefined;
  /** libkline's frame gate; `matches` is whether it is the engine's own. */
  gate?: { matches: boolean } | null | undefined;
}

/** What `run` asks of the native engine: `--engine NAME` and `--rehearsal`. */
export interface NativeWant {
  engine?: string | undefined;
  rehearsal: boolean;
}

/**
 * Why this engine must not be sent a job, or null. In this order: another engine than the one
 * named; a rehearsal on anything but a replay build; a replay build outside a rehearsal; a real
 * cable that is not free. `replay` is the cable state of a replay build (plan 5).
 */
export function nativeReady(h: { engine: string; cable: { state: string; port?: string | null | undefined } }, want: NativeWant): string | null {
  if (want.engine !== undefined && h.engine !== want.engine) return `the engine is ${h.engine}, not ${want.engine}`;
  const state = h.cable.state;
  if (want.rehearsal && state !== "replay") return `--rehearsal needs a replay build, and this engine's cable is ${state}`;
  if (!want.rehearsal && state === "replay") return "this is a replay build: it never runs at the car";
  if (!want.rehearsal && state !== "free") return `the cable is ${state}${h.cable.port ? ` (${h.cable.port})` : ""}, not free. ${FLASH_CHECK} Only then, if the VM has it, untick it in UTM's USB menu`;
  return null;
}

/**
 * The native side's check line, engine name first. Throws nativeReady's refusal, then a latch,
 * then a frame gate that is not the engine's own (ruling P6-R4), each saying nothing was sent.
 */
export function nativeCheckLine(h: NativeHealth, want: NativeWant): string {
  const refusal =
    nativeReady(h, want) ??
    (h.latch ? `the engine is latched since ${h.latch.at} (${h.latch.what}, ${h.latch.reason})` : null) ??
    (h.gate?.matches !== true ? `the engine's frame gate is not its own (gate.matches is ${h.gate ? String(h.gate.matches) : "absent"})` : null);
  if (refusal !== null) throw new Error(`${refusal}; nothing was sent`);
  return `${h.engine} ${h.version}, libkline ${h.kline}, cable ${h.cable.state} at ${h.cable.port ?? "?"}, policy version ${h.policyVersion ?? "?"}`;
}

/** A comparison's kind with the two sides' names in place of vm and native. */
export function kindLabel(kind: Comparison["kind"], labels: readonly [string, string]): string {
  if (kind === "vm_error") return `${labels[0]}_error`;
  if (kind === "native_error") return `${labels[1]}_error`;
  return kind;
}

/** One side of a run: its check before any job, and one job sent (a bridge error comes back as a response). */
export interface RunSide {
  /** The engine on this machine (the VM side was removed after 0.15.0); an engine-lost code (ENGINE_LOST_CODES) stops the run. */
  name: "native";
  /** Throws if the side must not be sent a job; else the line to print. */
  check(): Promise<string>;
  send(job: JobSpec): Promise<Response>;
  /** Native: the run's one engine process (oneEngineProcess). Read before each send and after a failed one. */
  engineState?(): EngineState;
}

export interface EngineState {
  /** Why the run's one engine process is gone, or null while it runs (or before it starts). */
  ended: string | null;
  /** The client asked for a second process and was refused: the request that asked was never written to any engine. */
  restartRefused: boolean;
}

export interface OneEngineProcess {
  /** For NativeClient's `spawn`: starts the engine once and refuses every later start. */
  spawn: SpawnFn;
  state(): EngineState;
  /** How many engine processes were started (0 or 1). */
  starts(): number;
}

/**
 * One engine process per run (ruling P6-R5): the check runs on the process the health request
 * started, so a later start would be an engine no check has seen. NativeClient starts a new child
 * when its child exited (a stuck job: the engine answers job_timeout, then exits 3) or was killed
 * (a request that timed out); this spawn refuses that start, and NativeClient answers the request
 * engine_unavailable without writing it anywhere.
 */
export function oneEngineProcess(spawn: SpawnFn): OneEngineProcess {
  let started = 0;
  let ended: string | null = null;
  let restartRefused = false;
  return {
    spawn: (command, args, options) => {
      if (started > 0) {
        restartRefused = true;
        ended ??= "a second engine process was asked for";
        throw new Error("one engine process per run: a second start was refused");
      }
      started++;
      const proc = spawn(command, args, options);
      proc.once("exit", (code, signal) => {
        ended ??= signal ? `ediabasd was stopped (${signal})` : `ediabasd exited with code ${code}`;
      });
      proc.once("error", (e) => {
        ended ??= `ediabasd failed: ${e.message}`;
      });
      return proc;
    },
    state: () => ({ ended, restartRefused }),
    starts: () => started,
  };
}

/** One job through a backend: its result, or a bridge error as the job's response; anything else is thrown. */
export function bridgeSend(
  backend: { runJob(body: { ecu: string; job: string; args?: string | undefined; results?: string | undefined; timeoutSeconds?: number | undefined }): Promise<unknown> },
  isBridgeError: (e: unknown) => e is { code: string; message: string },
): (j: JobSpec) => Promise<Response> {
  return async (j) => {
    try {
      return { ok: true, result: await backend.runJob({ ecu: j.ecu, job: j.job, args: j.args, results: j.results, timeoutSeconds: j.timeoutSeconds }) };
    } catch (e) {
      if (!isBridgeError(e)) throw e;
      return { ok: false, code: e.code, message: e.message };
    }
  };
}

/** The native side: a NativeClient built with `guard.spawn`, checked by nativeCheckLine, its process watched by `guard`. */
export function nativeRunSide(
  client: { health(): Promise<NativeHealth>; runJob(body: { ecu: string; job: string; args?: string | undefined; results?: string | undefined; timeoutSeconds?: number | undefined }): Promise<unknown> },
  guard: OneEngineProcess,
  want: NativeWant,
  isBridgeError: (e: unknown) => e is { code: string; message: string },
): RunSide {
  return {
    name: "native",
    check: async () => nativeCheckLine(await client.health(), want),
    send: bridgeSend(client, isBridgeError),
    engineState: () => guard.state(),
  };
}

export interface RunOptions {
  /** Where the lines go, for the messages. */
  out: string;
  append(text: string): void;
  log(line: string): void;
  /** `--expect`: a run of this job list; a failure where its line at the same index was a result stops the run. */
  reference?: RunLine[] | undefined;
  /** `--must-pass`: any failure stops the run. */
  mustPass?: boolean | undefined;
}

/**
 * Sends each job once, in order, after the side's check; one line per job, appended before the
 * next is sent. Exit 3: a refusal (STOP_CODES) stopped the run. Exit 4: on the native side the
 * engine was lost (ENGINE_LOST_CODES), whatever the flags; or, with `mustPass` or a `reference`,
 * a failure the reference did not have. Exit 1: the send threw (its line says send_failed), or a
 * job's line could not be written (it is printed instead, and the run stops after that job).
 * Nothing is sent after a stop, and nothing is ever sent again.
 */
export async function runJobs(side: RunSide, jobs: JobSpec[], opts: RunOptions): Promise<number> {
  const { reference, mustPass = false, out, log } = opts;
  if (reference !== undefined && mustPass) throw new Error("--must-pass or --expect, not both");
  if (reference !== undefined) checkExpected(jobs, reference);
  // Before any job: the backend answers and the cable is where this side needs it.
  log(`${side.name}: ${await side.check()}`);
  const started = Date.now();
  // The run's one engine process has ended, or a start was refused: nothing more is sent.
  const engineEnded = (i: number): number => {
    log(`STOPPED before job ${i + 1} of ${jobs.length}: the engine ended after the job before it.`);
    log(`The engine ended (${side.engineState?.().ended ?? "?"}) and was not started again (one engine process per run); nothing more was sent. ${jobs.length - i} jobs not sent. Do not run them again. Written to ${out}`);
    return 4;
  };
  // A job's line, appended; if that fails, printed instead, so the job's only record is not lost.
  const write = (line: RunLine, n: number): boolean => {
    const text = JSON.stringify(line);
    try {
      opts.append(`${text}\n`);
      return true;
    } catch (e) {
      log(text);
      log(`The line above was not written to ${out} (${e instanceof Error ? e.message : String(e)}): it is the only record of job ${n}.`);
      return false;
    }
  };
  for (const [i, j] of jobs.entries()) {
    if (side.engineState?.().ended) return engineEnded(i);
    const t0 = Date.now();
    const done = i + 1;
    const lineOf = (response: Response): RunLine => ({
      ecu: j.ecu,
      job: j.job,
      ...(j.args !== undefined ? { args: j.args } : {}),
      ...(j.results !== undefined ? { results: j.results } : {}),
      response,
      at: new Date().toISOString(),
    });
    let response: Response;
    try {
      response = await side.send(j);
    } catch (e) {
      // The job may have reached the engine: its line says so, and nothing more is sent.
      const message = e instanceof Error ? e.message : String(e);
      write(lineOf({ ok: false, code: "send_failed", message }), done);
      log(`STOPPED after job ${done} of ${jobs.length}: the send failed: ${message}`);
      log(`${jobs.length - done} jobs not sent. Do not run them again. Written to ${out}`);
      return 1;
    }
    // A request the guard refused to start an engine for was written nowhere: not a job sent, no line.
    if (!response.ok && side.engineState?.().restartRefused) return engineEnded(i);
    const written = write(lineOf(response), done);
    log(`${j.ecu} ${j.job}: ${response.ok ? "ok" : `[${response.code}]`} (${Date.now() - t0} ms)`);
    // stopsRun narrows `response` to a result when false; `failed` keeps the error for the next check.
    const failed = response.ok ? null : response;
    if (stopsRun(response)) {
      log(`STOPPED after job ${done} of ${jobs.length}: [${response.code}] ${response.message}`);
      log(`${jobs.length - done} jobs not sent. Do not run them again; tell Ryan what was refused (above). Written to ${out}`);
      return 3;
    }
    if (failed !== null && ENGINE_LOST_CODES.has(failed.code)) {
      log(`STOPPED after job ${done} of ${jobs.length}: [${failed.code}] ${failed.message}`);
      log(`The engine was lost (no answer from the engine that was checked); nothing more was sent. ${jobs.length - done} jobs not sent. Do not run them again. Written to ${out}`);
      return 4;
    }
    if ((mustPass || reference !== undefined) && failed !== null && unexpectedFailure(reference ? reference[i]!.response : null, failed)) {
      log(`STOPPED after job ${done} of ${jobs.length}: [${failed.code}] ${failed.message}`);
      // With no reference there is none to name (ruling P6-R10).
      const why = reference !== undefined ? "This read failed where the reference did not." : "This job failed, and --must-pass stops at the first failure.";
      log(`${why} ${jobs.length - done} jobs not sent. Do not run them again. Written to ${out}`);
      return 4;
    }
    if (!written) {
      log(`STOPPED after job ${done} of ${jobs.length}: its line could not be written.`);
      log(`${jobs.length - done} jobs not sent. Do not run them again.`);
      return 1;
    }
  }
  log(`${jobs.length} jobs in ${Math.round((Date.now() - started) / 1000)} s; written to ${out}`);
  return 0;
}

function show(v: unknown): string {
  const s = JSON.stringify(v);
  return s === undefined ? "(absent)" : s.length > 120 ? `${s.slice(0, 119)}…` : s;
}

/**
 * Pairs two runs job by job and prints each job's kind, the side errors and the differences, the
 * tally and the IFH-0003 counts, with `labels` (default VM, native) naming the sides. Exit 0 only
 * when both runs have jobs, the same number, and every job is `match`.
 */
export function compareRuns(a: RunLine[], b: RunLine[], opts: { labels?: readonly [string, string] | undefined; exact?: boolean | undefined; log(line: string): void }): number {
  const [la, lb] = opts.labels ?? (["VM", "native"] as const);
  // With no labels the kinds print as before trip E: vm_error, native_error.
  const kindNames = opts.labels ?? (["vm", "native"] as const);
  const log = opts.log;
  const n = Math.min(a.length, b.length);
  if (a.length !== b.length) log(`The runs differ in length: ${la} ${a.length} jobs, ${lb} ${b.length}; comparing the first ${n}.`);
  if (n === 0) log("Nothing was compared: both runs must have jobs.");
  const tally = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.ecu !== y.ecu || x.job !== y.job) throw new Error(`job ${i} is ${x.ecu} ${x.job} in the ${la} run but ${y.ecu} ${y.job} in the ${lb} run: not the same job list`);
    for (const key of ["args", "results"] as const) {
      if (x[key] !== y[key]) throw new Error(`job ${i} is ${x.ecu} ${x.job} with ${key} ${named(x[key])} in the ${la} run but ${key} ${named(y[key])} in the ${lb} run: not the same job list`);
    }
    const c = compareJobResults(x.response, y.response, { exact: opts.exact === true });
    const kind = kindLabel(c.kind, kindNames);
    tally.set(kind, (tally.get(kind) ?? 0) + 1);
    log(`${x.ecu} ${x.job}: ${kind}`);
    if (!x.response.ok) log(`  ${la}: [${x.response.code}] ${x.response.message}`);
    if (!y.response.ok) log(`  ${lb}: [${y.response.code}] ${y.response.message}`);
    for (const d of c.differences) log(`  ${d.path}: ${la} ${show(d.vm)}, ${lb} ${show(d.native)}`);
    if (c.note) log(`  note: ${c.note}`);
  }
  log([...tally].map(([k, count]) => `${k} ${count}`).join(", "));
  log(`IFH-0003: ${la} ${countIfh0003(a)}, ${lb} ${countIfh0003(b)}`);
  return a.length === b.length && n > 0 && [...tally.keys()].every((k) => k === "match") ? 0 : 1;
}
