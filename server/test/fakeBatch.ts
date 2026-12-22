// A jobs request answered from a per-job fake, for the module loop's tests (carLoop, sweep,
// census). Synthetic answers only; nothing is sent anywhere.
import { StoppedAtWrite } from "../src/backend.js";
import type { BatchItem, JobResult } from "../src/apiTypes.js";
import type { CarLoopDeps, Request } from "../src/carLoop.js";
import { BridgeError } from "../src/errors.js";

/**
 * Answers each item in order from `runJob`, as the engine does (ediabasd/src/service/service.zig
 * runBatch and runItem): one item's failure does not stop the rest, except a job that timed out
 * (`job_timeout`), which the fake takes as one that did not stop after its break and so poisons
 * the request: every later item is `not_run` ("An earlier job did not stop after apiBreak; no
 * further jobs are started."). An item turned to when `startWithinSeconds` or more have passed
 * since the request began (by `now`, `>=` as the engine compares) comes back `not_run` and is not
 * run. The limits are asked once, as the request begins (NativeClient, just before the write): a stop
 * throws, and nothing of the request ran. Each request's items are pushed to `requests` as `ECU:JOB[:args]`. A thrown error that is
 * not a BridgeError is thrown for the whole request.
 *
 * Not modelled: a timed-out job whose break settled (the engine then goes on with the next item),
 * and a `frame_refused` from a job, which fails the whole request in the engine.
 */
export function batchFrom(runJob: CarLoopDeps["runJob"], now: () => number, requests: string[][] = []): CarLoopDeps["runJobs"] {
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
export const EARLIER_JOB = "An earlier job did not stop after apiBreak; no further jobs are started.";
