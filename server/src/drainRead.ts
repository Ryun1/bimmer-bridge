import { lowVoltageWarning } from "./batteryGuard.js";
import { StoppedAtWrite, type AtWrite } from "./backend.js";
import type { CarCall } from "./carCall.js";
import { sessionStartText } from "./carSession.js";
import { cleanText, refusal } from "./errors.js";
import { readFaults, runJobBatch, type BatchDeps, type History } from "./faults.js";
import { localTime } from "./formatCommon.js";
import { detailCodes, MAX_DETAILS, type SilentEcu } from "./formatEdiabas.js";
import type { OdometerOffsets } from "./mileage.js";
import { asResult, isReading, readingIn, type Reading, type Visit } from "./readings.js";

/**
 * ediabas_drain_read: the standard drain read's three steps, which of them the car session's stored
 * reads already hold, whether a step may start within a call's budget, and the run itself
 * (runDrain), each step through the functions ediabas_jobs and ediabas_read_faults call.
 */

/** A step's worst case, from the read of 2026-11-30. */
export const DRAIN_STEP_SECONDS = 12;

const KGM = "KGM_60";
const DME = "N62_TUE";

/** Step 1, one request: KGM_60 history blocks 1 and 3; N62_TUE PM_INFO_1, PM_INFO_2, STATUS_IBS_MESSWERTE. */
export const DRAIN_BATCH: readonly { ecu: string; job: string }[] = [
  { ecu: KGM, job: "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1" },
  { ecu: KGM, job: "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3" },
  { ecu: DME, job: "STATUS_SYSTEMCHECK_PM_INFO_1" },
  { ecu: DME, job: "STATUS_SYSTEMCHECK_PM_INFO_2" },
  { ecu: DME, job: "STATUS_IBS_MESSWERTE" },
];

/** The most modules `ecus` adds to step 2's fault read. */
export const DRAIN_MAX_EXTRA = 5;

export type DrainStep = 1 | 2 | 3;

/** The modules whose fault memory step 2 reads (N62_TUE first) and step 3's (KGM_60, with its info memory). */
export const DRAIN_STEP2_ECU = DME;
export const DRAIN_STEP3_ECU = KGM;

/**
 * The extra modules of step 2, each once (any case), as given: without N62_TUE (step 2 reads it
 * anyway) and KGM_60 (step 3 reads its fault memory).
 */
export function drainExtras(ecus: string[]): string[] {
  const seen = new Set([DME, KGM]);
  return ecus.filter((e) => {
    const k = e.toUpperCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The fault reads of step 2 or 3: the modules, as readFaults is asked for them, and whether the info memory is read too. */
function listStep(step: 2 | 3, extras: string[]): { ecus: string[]; info: boolean } {
  return step === 2 ? { ecus: [DME, ...drainExtras(extras)], info: false } : { ecus: [KGM], info: true };
}

/** The codes readFaults asks the details of from a stored FS_LESEN or IS_LESEN read (detailCodes; stored reads are all job status OKAY). */
function storedDetailCodes(r: Reading | undefined): number[] {
  return r ? detailCodes({ ok: true, result: asResult(r) }) : [];
}

/**
 * The reads of `step` the session does not hold, as `ECU:JOB` or `ECU:JOB:<code>` (upper case), in
 * the order the step sends them. A read counts when it is stored under the name asked for or the
 * variant that answered (Visit.latest, as the views find it). A fault list of step 2 or 3
 * counts only with the detail read of every code readFaults with details would ask for from the
 * stored list: all fault details first, then the info details, at most MAX_DETAILS, as it does.
 * `session` null holds nothing.
 */
export function drainReadsMissing(session: Pick<Visit, "latest"> | null, step: DrainStep, extraEcus: string[]): string[] {
  const get = (ecu: string, job: string, args = "") => session?.latest(ecu, job, args);
  const find = (ecu: string, job: string, args = "") => readingIn(get(ecu, job, args));
  const asked = new Set(extraEcus.map((e) => e.toUpperCase()));
  /** The read as it is named when it is missing, with the reason when it is not that nobody read it. */
  const named = (ecu: string, job: string, args = "") => {
    const f = get(ecu, job, args);
    return `${ecu}:${job}${args === "" ? "" : `:${args}`}${f && !isReading(f) ? ` (${asked.has(ecu) ? f.why : f.what})` : ""}`;
  };
  if (step === 1) return DRAIN_BATCH.filter((b) => find(b.ecu, b.job) === undefined).map((b) => named(b.ecu, b.job));
  const { ecus, info } = listStep(step, extraEcus);
  const lists = ecus.map((e) => {
    const ecu = e.toUpperCase();
    return { ecu, fs: find(ecu, "FS_LESEN"), is: info ? find(ecu, "IS_LESEN") : undefined };
  });
  const missing: string[] = [];
  for (const l of lists) {
    if (!l.fs) missing.push(named(l.ecu, "FS_LESEN"));
    if (info && !l.is) missing.push(named(l.ecu, "IS_LESEN"));
  }
  const wanted = [
    ...lists.flatMap((l) => storedDetailCodes(l.fs).map((code) => ({ ecu: l.ecu, job: "FS_LESEN_DETAIL", code }))),
    ...lists.flatMap((l) => storedDetailCodes(l.is).map((code) => ({ ecu: l.ecu, job: "IS_LESEN_DETAIL", code }))),
  ].slice(0, MAX_DETAILS);
  for (const w of wanted) if (find(w.ecu, w.job, String(w.code)) === undefined) missing.push(named(w.ecu, w.job, String(w.code)));
  return missing;
}

/** The steps the car session's stored reads do not cover yet, in order. `session` null = nothing held. */
export function drainStepsLeft(session: Pick<Visit, "latest"> | null, extraEcus: string[]): DrainStep[] {
  return ([1, 2, 3] as const).filter((s) => drainReadsMissing(session, s, extraEcus).length > 0);
}

/**
 * True when `step` already ran to its end in this car session. `ranExtras` is the extra modules it
 * read then (upper case; undefined: not run). Only step 2 reads `extras`: it counts as run only when
 * it read every extra module asked for now. Steps 1 and 3 read no extra module, so `extras` does not
 * matter for them.
 */
export function drainStepRan(step: DrainStep, ranExtras: readonly string[] | undefined, extras: string[]): boolean {
  if (ranExtras === undefined) return false;
  return step !== 2 || extras.every((e) => ranExtras.includes(e.toUpperCase()));
}

/** True when a step may start `elapsedMs` into a call with this budget; the call's first step always may. */
export function mayStart(elapsedMs: number, budgetSeconds: number, first: boolean): boolean {
  return first || elapsedMs + DRAIN_STEP_SECONDS * 1000 <= budgetSeconds * 1000;
}

/** `A`, `A and B`, `A, B and C`. */
function andList(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** What a step read, for its line; `read` is how many of step 1's jobs came back. `extras` (step 2) as drainExtras gives them. */
export function drainStepText(step: DrainStep, extras: string[] = [], read = 0): string {
  if (step === 1) return `KGM_60 history blocks 1 and 3; N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1, STATUS_SYSTEMCHECK_PM_INFO_2 and STATUS_IBS_MESSWERTE (${read} of ${DRAIN_BATCH.length} read)`;
  if (step === 2) return `fault memory of ${andList([DME, ...extras])}, with details`;
  return `fault and info memory of ${KGM}, with details`;
}

/**
 * The steps that ran to their end (no throw) in the car session starting at `session`, each with
 * the extra modules it read (step 2) and its "Not stored in step N: …" line (null when it stored
 * everything). Such a step is not run again in that car session.
 */
export interface DrainMemory {
  ran: { session: string; steps: Map<DrainStep, { extras: string[]; notStored: string | null }> } | null;
}

export interface DrainDeps {
  car: CarCall;
  /** The MCP client's cancel, looked at before each step. */
  signal?: AbortSignal | undefined;
  now: () => number;
  /** Start of the car session that is running, ms; null when none is. */
  sessionStart: () => number | null;
  /** The stored reads of the car session with this start. */
  stored: (session: string) => Pick<Visit, "latest">;
  history?: History | undefined;
  expectedSilent: SilentEcu[];
  odometerOffsets: OdometerOffsets;
  warnBelowVolts?: number | undefined;
  /** ediabas_changes' text for the session with this start. */
  changes: (session: string) => string;
}

/** One ediabas_drain_read call; `startedAt` is when its budget began. Throws the refusal, or the error a step ended with. */
export async function runDrain(d: DrainDeps, memory: DrainMemory, o: { ecus: string[]; budgetSeconds: number; startedAt: number }): Promise<string> {
  const start = d.sessionStart();
  if (start === null) {
    throw refusal(
      "invalid_arguments",
      "The drain read starts only during a car session (a read from the car in the last 5 min). Switch the ignition on and run ediabas_vehicle_status first, then call ediabas_drain_read.",
    );
  }
  const extras = drainExtras(o.ecus);
  const session = sessionStartText(start);
  if (memory.ran?.session !== session) memory.ran = { session, steps: new Map() };
  const ran = memory.ran.steps;
  // Step 2 counts as run only when it read every extra module asked for now (drainStepRan).
  const toRun = (held: Pick<Visit, "latest">) => drainStepsLeft(held, extras).filter((st) => !drainStepRan(st, ran.get(st)?.extras, extras));
  const todo = toRun(d.stored(session));
  // The pre-flight's warning lines, printed first, as the two tools print them.
  const warnings: string[] = [];
  const car: BatchDeps["car"] = {
    admit: async (items) => {
      const r = await d.car.admit(items);
      warnings.push(...r.warnings);
      return r;
    },
    withArgs: (items) => d.car.withArgs(items),
    runJobs: (jobs, so) => d.car.runJobs(jobs, so),
    finalCode: () => d.car.finalCode(),
    kept: (r) => d.car.kept(r),
  };
  const done: { step: DrainStep; text: string }[] = [];
  const cancelled = () => d.signal?.aborted === true;
  /** The Not stored line of a step of this call that did not run to its end (null: nothing missing). */
  const unfinished = new Map<DrainStep, string | null>();
  for (const [i, step] of todo.entries()) {
    const inTime = () => mayStart(d.now() - o.startedAt, o.budgetSeconds, i === 0);
    if (cancelled() || !inTime()) break;
    // Judged again as the step's first request is written: it may have waited behind another tool's.
    const atWrite = (): ReturnType<AtWrite> => (inTime() ? {} : { stop: "time budget" });
    const deps = { car, expectedSilent: d.expectedSilent, odometerOffsets: d.odometerOffsets, atWrite };
    const codes: string[] = [];
    const onError = (code: string) => void codes.push(code);
    const warned = warnings.length;
    try {
      if (step === 1) {
        const r = await runJobBatch({ ...deps, history: d.history, warnBelowVolts: d.warnBelowVolts }, DRAIN_BATCH.map((b) => ({ ecu: b.ecu, job: b.job })));
        for (const it of r.items) if (!it.ok && it.error) onError(it.error.code);
        const reads = r.items.flatMap((it) => (it.ok && it.result ? [it.result] : []));
        const low = lowVoltageWarning(reads, d.warnBelowVolts);
        if (low) warnings.push(low);
        done.push({ step, text: drainStepText(1, extras, reads.length) });
      } else if (step === 2) {
        await readFaults({ ...deps, signal: d.signal, onError }, [DRAIN_STEP2_ECU, ...extras], false, true);
        done.push({ step, text: drainStepText(2, extras.map((e) => cleanText(e, 64))) });
      } else {
        await readFaults({ ...deps, signal: d.signal, onError }, [DRAIN_STEP3_ECU], true, true);
        done.push({ step, text: drainStepText(3) });
      }
    } catch (e) {
      if (!(e instanceof StoppedAtWrite)) throw e;
      // Nothing of the step was sent: it is a step left, and its warnings come when it runs.
      warnings.length = warned;
      break;
    }
    // What the step did not store. The extras are the caller's names: printed cleaned, as
    // the other tools print a name.
    const missing = drainReadsMissing(d.stored(session), step, extras).map((k) => cleanText(k, 300));
    const errors = [...new Set(codes)].map((c) => `[${c}]`).join(", ");
    const notStored = (then: string | null) => (missing.length ? `Not stored in step ${step}: ${missing.join(", ")}${errors ? ` (${errors})` : ""}${then ? `; ${then}` : ""}.` : null);
    // A step the client cancelled (readFaults returns, with its unsent requests as items)
    // or that ended with a latch or a refusal of the cable or telegram check did not run
    // to its end: not remembered, so the next call runs it again; no further step starts.
    // After a final-class code the Stopped line says not to call again, so its Not stored
    // line does not invite the next call.
    if (cancelled() || d.car.finalCode() !== null) {
      unfinished.set(step, notStored(d.car.finalCode() === null ? "the next call runs this step again" : null));
      break;
    }
    // Run to its end: remembered for this car session, with what it did not store.
    ran.set(step, { extras: step === 2 ? extras.map((e) => e.toUpperCase()) : [], notStored: notStored("it is not run again in this car session") });
  }
  const held = d.stored(session);
  const head = warnings.length ? `${warnings.join("\n\n")}\n\n` : "";
  const notStoredOf = (st: DrainStep) => (unfinished.has(st) ? unfinished.get(st)! : (ran.get(st)?.notStored ?? null));
  const withNotStored = done.flatMap((s) => [`Step ${s.step} done: ${s.text}.`, ...(notStoredOf(s.step) !== null ? [notStoredOf(s.step)!] : [])]);
  const final = d.car.finalCode();
  if (final !== null) {
    withNotStored.push(`Stopped: step ${done.at(-1)!.step} ended with [${final}]. Do not call ediabas_drain_read again until the cause is dealt with (run bridge_health on its own and follow what it says).`);
    return head + withNotStored.join("\n");
  }
  const left = toRun(held);
  if (left.length) return head + [...withNotStored, `Steps left: ${left.join(", ")}. Call ediabas_drain_read again.`].join("\n");
  // Every step held or run: the reads a run step did not store, every time, while they are still not held.
  const missingLines = ([1, 2, 3] as const).flatMap((st) => {
    const line = notStoredOf(st);
    return line !== null && drainReadsMissing(held, st, extras).length > 0 ? [line] : [];
  });
  const when = localTime(new Date(start)).slice(0, 16);
  const first = missingLines.length ? `Drain read done, with reads missing (car session of ${when}).` : `Drain read complete (car session of ${when}).`;
  // The first line first; then this call's steps and warnings, then the reads missing.
  const complete = [first, ...done.map((s) => `Step ${s.step} done: ${s.text}.`), ...warnings, ...missingLines].join("\n");
  return `${complete}\n\n${d.changes(session)}\n\nFull views: ediabas_session_report.`;
}
