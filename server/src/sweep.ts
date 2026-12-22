import type { JobResult } from "./apiTypes.js";
import { IDENT_ALSO } from "./census.js";
import { isNoAnswer, runModules, SWEEP_JOB_TIMEOUT_SECONDS, SWEEP_SESSION_LIMIT_MS, SWEEP_WORDS, type ModuleRunDeps, type ModuleRunResult } from "./carLoop.js";
import { cleanText, errorText } from "./errors.js";
import { faultStatus, NOT_OCCURRED } from "./faultStatus.js";
import { cleanName, jobStatusText, plural, type ResultSet } from "./formatCommon.js";
import { detailCodes, faultCode, faultCodeOf, findKey, isFaultSet, MAX_DETAILS } from "./formatEdiabas.js";
import type { SweepState } from "./sweepState.js";

/**
 * One call of the whole-car fault sweep (spec "#4 ediabas_sweep"): reads FS_LESEN module by
 * module, with a battery voltage gate before the first and after every VOLTAGE_EVERY modules,
 * until the list is done or a stop rule fires. This sends to the car without per-read approval,
 * so it runs on the module loop it shares with the census (carLoop.ts `runModules`): every
 * request goes through the car loop's `send`, which runs the pre-flight and checks the
 * car-session limit and the time budget first; after any stop nothing more is sent.
 */

/** The voltage is read again after this many modules sent; each request's worst case and the car-session limit (the shared module loop's). */
export { isNoAnswer, SWEEP_JOB_TIMEOUT_SECONDS, SWEEP_SESSION_LIMIT_MS, VOLTAGE_EVERY } from "./carLoop.js";

/** What a sweep or census call needs: the shared module loop's own (carLoop.ts); its store holds sweep.json or census.json. */
export type SweepDeps = ModuleRunDeps;

export interface SweepOptions {
  details: boolean;
  includeInfoMemory: boolean;
  /** Seconds this call may use, 10–30. */
  budgetSeconds: number;
  /** When the ediabas_sweep handler started (ms); the budget runs from here (default: now). */
  startedAt?: number;
  /** Also ask each module that is not silent or skipped for IDENT in the same pass (SweepState.census; D6). */
  census: boolean;
}

/** One sweep call's outcome; `stop` is null when the sweep finished (state.stopped then says "done"). */
export type SweepCallResult = ModuleRunResult;

/** The present/stored word for a fault in the module line: "present now", "stored", or the phrase as faultStatus gives it. */
function shortPresence(set: ResultSet): string | undefined {
  const p = faultStatus(set).presence;
  if (p === undefined) return undefined;
  if (p.startsWith("present now")) return "present now";
  if (p.startsWith("not present now") && p.includes("stored")) return "stored";
  return p;
}

/** The fault sets of an FS_LESEN read: each code once, in order, with its state. */
function faultList(r: JobResult): { code: string; state?: string }[] {
  const out: { code: string; state?: string }[] = [];
  for (const set of r.sets) {
    if (!isFaultSet(set)) continue;
    const num = faultCodeOf(set);
    const key = findKey(set, "F_ORT_NR");
    const code = num !== undefined ? faultCode(num) : key !== undefined ? faultCode(set[key]) : "(no code)";
    if (out.some((f) => f.code === code)) continue;
    const state = shortPresence(set);
    out.push(state === undefined ? { code } : { code, state });
  }
  return out;
}

/** The sweep's line for a module that gives no answer. */
export const SWEEP_NO_ANSWER = "silent (no answer)";

/**
 * Runs the sweep in `state` (already chosen by `decide`) on the shared module loop (carLoop.ts
 * `runModules`): FS_LESEN per module, then, for a module that answered, IS_LESEN and the detail
 * jobs when asked; with `census`, after each group IDENT for its modules that answered (the
 * census's own texts and fields, IDENT_ALSO). Throws as runModules does (nothing sent).
 */
export async function sweepCall(deps: SweepDeps, state: SweepState, o: SweepOptions): Promise<SweepCallResult> {
  return runModules(deps, state, {
    words: SWEEP_WORDS,
    job: "FS_LESEN",
    budgetSeconds: o.budgetSeconds,
    ...(o.startedAt === undefined ? {} : { startedAt: o.startedAt }),
    jobTimeoutSeconds: SWEEP_JOB_TIMEOUT_SECONDS,
    sessionLimitMs: SWEEP_SESSION_LIMIT_MS,
    noAnswerText: SWEEP_NO_ANSWER,
    noJobText: "no fault memory read: the SGBD has no FS_LESEN job",
    progress: (done, total) => `Swept ${done} of ${total} (${total - done} left).`,
    finishedLine: "Sweep finished: every module on the list is done.",
    ...(o.census ? { also: IDENT_ALSO } : {}),
    onRead: async (ecu, r, ctx) => {
      const { send } = ctx.loop;
      const found = faultList(r);
      const notes: string[] = [];
      let info: JobResult | null = null;

      if (o.includeInfoMemory) {
        const isReq = { ecu, job: "IS_LESEN" };
        const rule = deps.allowed(isReq);
        if (rule !== null) notes.push(`info memory not read (IS_LESEN not allowed, rule ${cleanName(rule)})`);
        else {
          const out = await send(isReq);
          if ("latched" in out) notes.push(`info memory not read (${errorText("job_would_latch", out.latched)})`);
          else if ("stop" in out) {
            ctx.stop = out.stop;
            notes.push(`info memory not read (${out.stop.label})`);
          } else if ("error" in out) {
            const e = out.error;
            const forced = ctx.loop.errorStop(e, isReq);
            if (forced) {
              ctx.stop = forced;
              notes.push(`info memory: ${errorText(e.code, cleanText(e.message, 200))}`);
            } else if (isNoAnswer(e)) notes.push("no info memory (IS_LESEN not answered)");
            else notes.push(`info memory: ${errorText(e.code, cleanText(e.message, 200))}`);
          } else if (out.result.jobStatus !== "OKAY") notes.push(`info memory: IS_LESEN ended with ${jobStatusText(out.result.jobStatus)}`);
          else {
            info = out.result;
            const entries = faultList(info);
            notes.push(entries.length ? `info memory: ${plural(entries.length, "entry", "entries")} (${entries.map((f) => f.code).join(", ")})` : "info memory: none");
          }
        }
      }

      if (o.details) {
        const wanted = [
          ...detailCodes({ ok: true, result: r }).map((code) => ({ job: "FS_LESEN_DETAIL", code })),
          ...(info ? detailCodes({ ok: true, result: info }).map((code) => ({ job: "IS_LESEN_DETAIL", code })) : []),
        ];
        const left = new Map<string, number[]>();
        const leave = (label: string, code: number) => left.set(label, [...(left.get(label) ?? []), code]);
        for (const { code } of wanted.slice(MAX_DETAILS)) leave(`more than ${MAX_DETAILS}`, code);
        for (const { job, code } of wanted.slice(0, MAX_DETAILS)) {
          if (ctx.stop) {
            leave(ctx.stop.label, code);
            continue;
          }
          const req = { ecu, job, args: String(code) };
          const rule = deps.allowed(req);
          if (rule !== null) {
            leave(`${job} not allowed, rule ${cleanName(rule)}`, code);
            continue;
          }
          const out = await send(req);
          if ("latched" in out) leave(`${job}: [job_would_latch]`, code);
          else if ("stop" in out) {
            ctx.stop = out.stop;
            leave(out.stop.label, code);
          } else if ("error" in out) {
            notes.push(`detail ${faultCode(code)}: ${errorText(out.error.code, cleanText(out.error.message, 200))}`);
            ctx.stop = ctx.loop.errorStop(out.error, req);
          }
        }
        for (const [label, codes] of left) notes.push(`not detailed (${label}): ${codes.map(faultCode).join(", ")}`);
      }

      // An entry the module says has not occurred is listed apart from the faults; mark.faults keeps every code.
      const real = found.filter((f) => f.state !== NOT_OCCURRED);
      const quiet = found.filter((f) => f.state === NOT_OCCURRED);
      let summary = real.length ? `${plural(real.length, "fault")} (${real.map((f) => (f.state ? `${f.code} ${f.state}` : f.code)).join(", ")})` : "no faults";
      if (quiet.length) summary += `; ${plural(quiet.length, "entry", "entries")} that ${quiet.length === 1 ? "has" : "have"} not occurred (${quiet.map((f) => f.code).join(", ")})`;
      return { text: `${summary}${notes.map((n) => `; ${n}`).join("")}`, mark: { faults: found.map((f) => f.code) } };
    },
  });
}
