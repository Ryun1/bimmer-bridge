import type { BatchItem, JobsResponse } from "./agentClient.js";
import type { EdiabasBackend } from "./backend.js";
import { BridgeError, badResponse, cleanText, errorText, toBridgeError } from "./errors.js";
import { detailCodes, formatFaultReport, formatJobRaw, formatJobResult, itemErrorText, MAX_DETAILS, type FaultReport } from "./formatEdiabas.js";
import { jobNotAllowed, type JobRequest, type PolicyGuard } from "./policy.js";

/**
 * The tools that send POST /ediabas/jobs: ediabas_read_faults, ediabas_jobs and
 * ediabas_vehicle_status. Each checks every item against the policy before anything is sent,
 * and any refusal stops the whole call.
 */

/** The most items one /ediabas/jobs request may carry (docs/api.md). */
export const BATCH_MAX = 20;

/** The most FS_LESEN_DETAIL items one ediabas_read_faults call sends. */
export { MAX_DETAILS };

export interface BatchDeps {
  client: Pick<EdiabasBackend, "runJobs">;
  policy: PolicyGuard;
  /** Called with the ECU of each item that ran. */
  onOk?: ((ecu: string) => void) | undefined;
  /** Awaited once the policy has passed every item, before the first request. */
  beforeSend?: (() => Promise<void>) | undefined;
}

/** An item's outcome, or a whole-request error that stands in for it. */
export type ItemOutcome = BatchItem | { error: string };

/** Throws `job_not_allowed` naming every refused item; nothing is sent then. */
export function checkAll(policy: PolicyGuard, items: JobRequest[]): void {
  const refused: { ecu: string; job: string; rule: string }[] = [];
  for (const item of items) {
    const v = policy.evaluate(item);
    if (!v.allowed) refused.push({ ecu: item.ecu, job: item.job, rule: v.rule });
  }
  if (refused.length === 1) throw jobNotAllowed(refused[0]!.ecu, refused[0]!.job, refused[0]!.rule);
  if (refused.length > 1) {
    const list = refused.map((r) => `${cleanText(r.ecu, 80) || "(empty)"} ${cleanText(r.job, 80) || "(empty)"} (rule ${r.rule})`).join("; ");
    const e = new BridgeError(
      "job_not_allowed",
      `Refused by the job policy: ${list}. Nothing was sent to the VM. The bridge is read-only; do not look for another job, ECU or tool to do the same thing. Tell the user it was refused.`,
    );
    e.rule = refused[0]!.rule;
    throw e;
  }
}

/** One request; the agent must answer one item per item sent. */
async function runChunk(deps: BatchDeps, chunk: JobRequest[], timeoutSeconds?: number): Promise<JobsResponse> {
  const r = await deps.client.runJobs(chunk, timeoutSeconds);
  if (r.items.length !== chunk.length) throw badResponse("POST /ediabas/jobs");
  r.items.forEach((it, i) => {
    if (it.ok && it.result) deps.onOk?.(chunk[i]!.ecu);
  });
  return r;
}

export async function readFaults(deps: BatchDeps, ecusIn: string[], includeInfo: boolean, details = false): Promise<string> {
  const jobs = includeInfo ? ["FS_LESEN", "IS_LESEN"] : ["FS_LESEN"];
  // The same ECU twice (any case) is read once.
  const seen = new Set<string>();
  const ecus = ecusIn.filter((e) => {
    const k = e.toUpperCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const items = ecus.flatMap((ecu) => jobs.map((job) => ({ ecu, job })));
  // With details, a probe per ECU is checked (never sent) so a refusal of FS_LESEN_DETAIL stops
  // the call before anything is sent, not after the faults were read.
  const probes = details ? ecus.map((ecu) => ({ ecu, job: "FS_LESEN_DETAIL", args: "0" })) : [];
  checkAll(deps.policy, [...items, ...probes]);
  await deps.beforeSend?.();

  const results: ItemOutcome[] = [];
  let failure: BridgeError | null = null;
  for (let start = 0; start < items.length; start += BATCH_MAX) {
    const chunk = items.slice(start, start + BATCH_MAX);
    if (!failure) {
      try {
        results.push(...(await runChunk(deps, chunk)).items);
        continue;
      } catch (e) {
        const err = toBridgeError(e);
        if (start === 0) throw err;
        failure = err;
      }
    }
    // A whole-request failure (cable in use, EDIABAS down, VM gone) stands in for the rest.
    for (let i = 0; i < chunk.length; i++) results.push({ error: errorText(failure.code, failure.message) });
  }

  const reports: FaultReport[] = ecus.map((ecu, i) => {
    const at = i * jobs.length;
    return { ecu, faults: results[at]!, info: includeInfo ? results[at + 1] : undefined };
  });

  if (details) {
    // The codes of every FS_LESEN that read OKAY, each once per ECU, in report order, capped.
    const wanted = reports.map((r) => detailCodes(r.faults));
    const items: JobRequest[] = [];
    reports.forEach((r, i) => {
      for (const code of wanted[i]!) if (items.length < MAX_DETAILS) items.push({ ecu: r.ecu, job: "FS_LESEN_DETAIL", args: String(code) });
    });
    reports.forEach((r, i) => {
      const n = items.filter((it) => it.ecu === r.ecu).length;
      const rest = wanted[i]!.slice(n);
      if (rest.length) r.notDetailed = rest;
    });
    if (items.length) {
      checkAll(deps.policy, items);
      let outcomes: ItemOutcome[];
      try {
        outcomes = (await runChunk(deps, items)).items;
      } catch (e) {
        const err = toBridgeError(e);
        outcomes = items.map(() => ({ error: errorText(err.code, err.message) }));
      }
      let at = 0;
      for (const r of reports) {
        const mine = items.filter((it) => it.ecu === r.ecu);
        if (!mine.length) continue;
        r.details = mine.map((it) => ({ code: Number(it.args), outcome: outcomes[at++]! }));
      }
    }
  }
  return formatFaultReport(reports, includeInfo);
}

/** 1 to BATCH_MAX items in one request: the policy on every item, then `beforeSend`, then the request. */
export async function runBatch(deps: BatchDeps, items: JobRequest[], timeoutSeconds?: number): Promise<JobsResponse> {
  checkAll(deps.policy, items);
  await deps.beforeSend?.();
  return runChunk(deps, items, timeoutSeconds);
}

/** ediabas_jobs: 1 to BATCH_MAX items in one request, printed in request order. */
export async function runJobBatch(
  deps: BatchDeps,
  items: JobRequest[],
  opts: { raw?: boolean | undefined; timeoutSeconds?: number | undefined } = {},
): Promise<{ text: string; items: BatchItem[] }> {
  const r = await runBatch(deps, items, opts.timeoutSeconds);
  const ran = r.items.filter((it) => it.ok && it.result).length;
  const blocks = r.items.map((it, i) => {
    if (it.ok && it.result) return opts.raw ? formatJobRaw(it.result) : formatJobResult(it.result);
    const name = `${cleanText(items[i]!.ecu, 80)} ${cleanText(items[i]!.job, 80)}`;
    return `${name}: ${it.ok ? "no result returned" : itemErrorText(it.error)}`;
  });
  return { text: [`${ran} of ${items.length} ran.`, ...blocks].join("\n\n"), items: r.items };
}

/**
 * ediabas_vehicle_status on the native backend: the fixed readings (ignition, battery, the
 * cable's KL30 and KL15) in one request, then the voltage sources in a second. The engine's
 * frame gate fails a whole request, so a refused source must not take the fixed readings with
 * it; a whole-request failure of the second request stands in for each source. Answers in
 * vehicleBatch's order, as formatVehicle reads it.
 */
export async function runVehicleSplit(deps: BatchDeps, sources: JobRequest[]): Promise<Pick<JobsResponse, "items">> {
  const fixed: JobRequest[] = [
    { ecu: "UTILITY", job: "STATUS_ZUENDUNG" },
    { ecu: "UTILITY", job: "STATUS_UBATT" },
    { ecu: "TMODE", job: "LESE_SPANNUNG_KL30" },
    { ecu: "TMODE", job: "LESE_SPANNUNG_KL15" },
  ];
  checkAll(deps.policy, [...fixed, ...sources]);
  await deps.beforeSend?.();
  const f = (await runChunk(deps, fixed)).items;
  let s: BatchItem[] = [];
  if (sources.length) {
    try {
      s = (await runChunk(deps, sources)).items;
    } catch (e) {
      const err = toBridgeError(e);
      s = sources.map(() => ({ ok: false, result: null, error: { code: err.code, message: err.message } }));
    }
  }
  return { items: [f[0]!, f[1]!, ...s, f[2]!, f[3]!] };
}
