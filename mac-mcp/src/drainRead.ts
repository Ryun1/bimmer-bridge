import { findRead } from "./sessionDiff.js";
import type { SessionSnapshot } from "./snapshotStore.js";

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

/** The reads a step leaves in the session when it is done. */
function stepReads(step: DrainStep, extras: string[]): { ecu: string; job: string }[] {
  if (step === 1) return [...DRAIN_BATCH];
  if (step === 2) return [DME, ...drainExtras(extras)].map((ecu) => ({ ecu, job: "FS_LESEN" }));
  return [
    { ecu: KGM, job: "FS_LESEN" },
    { ecu: KGM, job: "IS_LESEN" },
  ];
}

/**
 * The reads of `step` the session does not hold, as `ECU:JOB` (upper case). A read counts when it
 * is stored under the name asked for or the variant that answered (sessionDiff findRead, as the
 * views find it), without arguments.
 */
export function drainReadsMissing(session: SessionSnapshot | null, step: DrainStep, extraEcus: string[]): string[] {
  return stepReads(step, extraEcus)
    .map((r) => ({ ecu: r.ecu.toUpperCase(), job: r.job }))
    .filter((r) => session === null || findRead(session, r.ecu, r.job) === undefined)
    .map((r) => `${r.ecu}:${r.job}`);
}

/** The steps the car session's stored reads do not cover yet, in order. `session` null = nothing held. */
export function drainStepsLeft(session: SessionSnapshot | null, extraEcus: string[]): DrainStep[] {
  return ([1, 2, 3] as const).filter((s) => drainReadsMissing(session, s, extraEcus).length > 0);
}

/** True when a step may start `elapsedMs` into a call with this budget; the call's first step always may. */
export function mayStart(elapsedMs: number, budgetSeconds: number, first: boolean): boolean {
  return first || elapsedMs + DRAIN_STEP_SECONDS * 1000 <= budgetSeconds * 1000;
}

/** `A`, `A and B`, `A, B and C`. */
function andList(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** What a step read, for its line; `read` is how many of step 1's jobs came back. `extras` as drainExtras gives them. */
export function drainStepText(step: DrainStep, extras: string[], read = 0): string {
  if (step === 1) return `KGM_60 history blocks 1 and 3; N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1, STATUS_SYSTEMCHECK_PM_INFO_2 and STATUS_IBS_MESSWERTE (${read} of ${DRAIN_BATCH.length} read)`;
  if (step === 2) return `fault memory of ${andList([DME, ...extras])}, with details`;
  return `fault and info memory of ${KGM}, with details`;
}
