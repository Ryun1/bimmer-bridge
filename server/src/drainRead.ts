import { detailCodes, MAX_DETAILS } from "./formatEdiabas.js";
import { findRead } from "./sessionDiff.js";
import type { SessionSnapshot, SnapshotRead } from "./snapshotStore.js";

/**
 * ediabas_drain_read's pure parts: the standard drain read's three steps, which of them the car
 * session's stored reads already hold, and whether a step may start within a call's budget. The
 * tool itself (server.ts) runs each step through the functions ediabas_jobs and
 * ediabas_read_faults call.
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
function storedDetailCodes(r: SnapshotRead | undefined): number[] {
  return r ? detailCodes({ ok: true, result: { ecu: r.ecu, job: r.job, variant: r.variant, jobStatus: "OKAY", sets: r.sets } }) : [];
}

/**
 * The reads of `step` the session does not hold, as `ECU:JOB` or `ECU:JOB:<code>` (upper case), in
 * the order the step sends them. A read counts when it is stored under the name asked for or the
 * variant that answered (sessionDiff findRead, as the views find it). A fault list of step 2 or 3
 * counts only with the detail read of every code readFaults with details would ask for from the
 * stored list: all fault details first, then the info details, at most MAX_DETAILS, as it does.
 * `session` null holds nothing.
 */
export function drainReadsMissing(session: SessionSnapshot | null, step: DrainStep, extraEcus: string[]): string[] {
  const find = (ecu: string, job: string, args = "") => (session === null ? undefined : findRead(session, ecu, job, args));
  if (step === 1) return DRAIN_BATCH.filter((b) => find(b.ecu, b.job) === undefined).map((b) => `${b.ecu}:${b.job}`);
  const { ecus, info } = listStep(step, extraEcus);
  const lists = ecus.map((e) => {
    const ecu = e.toUpperCase();
    return { ecu, fs: find(ecu, "FS_LESEN"), is: info ? find(ecu, "IS_LESEN") : undefined };
  });
  const missing: string[] = [];
  for (const l of lists) {
    if (!l.fs) missing.push(`${l.ecu}:FS_LESEN`);
    if (info && !l.is) missing.push(`${l.ecu}:IS_LESEN`);
  }
  const wanted = [
    ...lists.flatMap((l) => storedDetailCodes(l.fs).map((code) => ({ ecu: l.ecu, job: "FS_LESEN_DETAIL", code }))),
    ...lists.flatMap((l) => storedDetailCodes(l.is).map((code) => ({ ecu: l.ecu, job: "IS_LESEN_DETAIL", code }))),
  ].slice(0, MAX_DETAILS);
  for (const w of wanted) if (find(w.ecu, w.job, String(w.code)) === undefined) missing.push(`${w.ecu}:${w.job}:${w.code}`);
  return missing;
}

/** The steps the car session's stored reads do not cover yet, in order. `session` null = nothing held. */
export function drainStepsLeft(session: SessionSnapshot | null, extraEcus: string[]): DrainStep[] {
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
