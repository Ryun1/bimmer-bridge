// A jobs request answered from a per-job fake, for the module loop's tests (carLoop, sweep,
// census). Synthetic answers only; nothing is sent anywhere.
import { StoppedAtWrite } from "../src/backend.js";
import type { AtWrite } from "../src/backend.js";
import type { BatchItem, JobResult } from "../src/apiTypes.js";
import type { CarLoopDeps, ModuleRunDeps, Request } from "../src/carLoop.js";
import { BridgeError } from "../src/errors.js";
import { fakeCar } from "./fakeCar.js";

export interface FakePreflight {
  verdict: "clear" | "would_latch" | "not_checked";
  detail: string;
  variant: string;
  warning?: string;
}

/** What a loop test fakes of the car: the two sends, and the pre-flight of one job. */
export interface CarFakes {
  runJob: (req: Request, atWrite: AtWrite) => Promise<JobResult>;
  runJobs: (reqs: Request[], o: { atWrite: AtWrite }) => Promise<BatchItem[]>;
  preflight: (req: { ecu: string; job: string }) => Promise<FakePreflight>;
}
export type LoopFakes = Omit<CarLoopDeps, "car"> & CarFakes;
export type RunFakes = Omit<ModuleRunDeps, "car"> & CarFakes;

/** The loop's dependencies from a test's fakes, with a real CarCall over them; a fake replaced later is the one used. */
export function loopDeps<T extends CarFakes>(f: T): T & Pick<CarLoopDeps, "car"> {
  const noLimit: AtWrite = () => ({});
  const car = fakeCar({
    port: {
      runJob: (b, atWrite) => f.runJob(asRequest(b), atWrite ?? noLimit),
      runJobs: async (items, _t, atWrite) => ({ items: await f.runJobs(items.map(asRequest), { atWrite: atWrite ?? noLimit }) }),
    },
    guard: {
      preflightOne: async (q) => {
        const v = await f.preflight(q);
        return v.verdict === "would_latch" ? { wouldLatch: v.detail } : { warning: v.warning ?? null };
      },
    },
  });
  return { ...f, car };
}
/** What a run returned, with the final-class code its CarCall noted. */
export async function withFinalCode<D extends Pick<CarLoopDeps, "car">, R extends object>(deps: D, run: (deps: D) => Promise<R>): Promise<R & { finalCode: string | null }> {
  const out = await run(deps);
  return { ...out, finalCode: deps.car.finalCode() };
}
const asRequest = (b: { ecu: string; job: string; args?: string | undefined }): Request => ({ ecu: b.ecu, job: b.job, ...(b.args === undefined ? {} : { args: b.args }) });

/**
 * Answers each item in order from `runJob`, as the engine does (ediabasd/src/service/service.zig
 * runBatch and runItem): one item's failure does not stop the rest, except a job that timed out
 * (`job_timeout`), which the fake takes as one that did not stop after its break and so poisons
 * the request: every later item is `not_run` ("An earlier job did not stop after its break; no
 * further jobs are started."). An item turned to when `startWithinSeconds` or more have passed
 * since the request began (by `now`, `>=` as the engine compares) comes back `not_run` and is not
 * run. The limits are asked once, as the request begins (NativeClient, just before the write): a stop
 * throws, and nothing of the request ran. Each request's items are pushed to `requests` as `ECU:JOB[:args]`. A thrown error that is
 * not a BridgeError is thrown for the whole request.
 *
 * Not modelled: a timed-out job whose break settled (the engine then goes on with the next item),
 * and a `frame_refused` from a job, which fails the whole request in the engine.
 */
export function batchFrom(runJob: CarFakes["runJob"], now: () => number, requests: string[][] = []): CarFakes["runJobs"] {
  return async (reqs, o) => {
    const limits = o.atWrite();
    if ("stop" in limits) throw new StoppedAtWrite(limits.stop);
    requests.push(reqs.map((r) => `${r.ecu}:${r.job}${r.args === undefined ? "" : `:${r.args}`}`));
    const began = now();
    const items: BatchItem[] = [];
    let poisoned = false;
    for (const req of reqs) {
      if (poisoned) {
        items.push({ ok: false, result: null, error: { code: "not_run", message: EARLIER_JOB, details: null } });
        continue;
      }
      if (now() - began >= (limits.startWithinSeconds ?? Infinity) * 1000) {
        items.push({ ok: false, result: null, error: { code: "not_run", message: "the request's start limit passed before this job started", details: null } });
        continue;
      }
      try {
        items.push({ ok: true, result: await runJob(req, o.atWrite), error: null });
      } catch (e) {
        if (!(e instanceof BridgeError)) throw e;
        items.push({ ok: false, result: null, error: { code: e.code, message: e.message, details: e.details } });
        if (e.code === "job_timeout") poisoned = true;
      }
    }
    return items;
  };
}

/** The engine's not_run text for an item after a job that did not stop (service.zig earlier_job_message). */
export const EARLIER_JOB = "An earlier job did not stop after its break; no further jobs are started.";
