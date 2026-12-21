// A jobs request answered from a per-job fake, for the module loop's tests (carLoop, sweep,
// census). Synthetic answers only; nothing is sent anywhere.
import type { BatchItem, JobResult } from "../src/apiTypes.js";
import type { CarLoopDeps, Request } from "../src/carLoop.js";
import { BridgeError } from "../src/errors.js";

/**
 * Answers each item in order from `runJob`, as the engine does (one item's failure does not stop
 * the rest); an item that would start later than `startWithinSeconds` after the request began
 * (by `now`) comes back `not_run` and is not run. Each request's items are pushed to `requests`
 * as `ECU:JOB[:args]`. A thrown error that is not a BridgeError is thrown for the whole request.
 */
export function batchFrom(runJob: (req: Request) => Promise<JobResult>, now: () => number, requests: string[][] = []): CarLoopDeps["runJobs"] {
  return async (reqs, o) => {
    requests.push(reqs.map((r) => `${r.ecu}:${r.job}${r.args === undefined ? "" : `:${r.args}`}`));
    const began = now();
    const items: BatchItem[] = [];
    for (const req of reqs) {
      if (now() - began > o.startWithinSeconds * 1000) {
        items.push({ ok: false, result: null, error: { code: "not_run", message: "the request's start limit passed before this job started", details: null } });
        continue;
      }
      try {
        items.push({ ok: true, result: await runJob(req), error: null });
      } catch (e) {
        if (!(e instanceof BridgeError)) throw e;
        items.push({ ok: false, result: null, error: { code: e.code, message: e.message, details: e.details } });
      }
    }
    return items;
  };
}
