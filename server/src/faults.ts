import type { Meaning } from "./valueMeanings.js";
import { lowVoltageWarning } from "./batteryGuard.js";
import type { BatchItem, JobResult, JobsResponse } from "./apiTypes.js";
import type { EdiabasBackend } from "./backend.js";
import { FINAL_CODES } from "./carLoop.js";
import { BridgeError, cleanText, engineAnswerUnreadable, errorText, toBridgeError } from "./errors.js";
import { detailCodes, formatFaultReport, formatJobRaw, formatJobResult, itemErrorText, MAX_DETAILS, silentText, type FaultReport, type SilentEcu } from "./formatEdiabas.js";
import { comparesWithLastRead, historyKey, NOT_COMPARED_EMPTY, NOT_COMPARED_FIRST, NOT_COMPARED_NONE, NOT_COMPARED_STATUS, NOT_COMPARED_TRIMMED, NOT_COMPARED_UNSTORED, type HistoryStore, type StoredRead, type ViewContext } from "./historyStore.js";
import { measuredOffsetLine, type OdometerOffsets } from "./mileage.js";
import { jobNotAllowed, type JobRequest, type PolicyGuard } from "./policy.js";
import type { CarEvent } from "./carLog.js";

/**
 * The tools that send POST /ediabas/jobs: ediabas_read_faults, ediabas_jobs and
 * ediabas_vehicle_status. Each checks every item against the policy before anything is sent,
 * and any refusal stops the whole call.
 */

/** The most items one /ediabas/jobs request may carry (docs/api.md). */
export const BATCH_MAX = 20;

/** The most FS_LESEN_DETAIL and IS_LESEN_DETAIL items together one ediabas_read_faults call sends. */
export { MAX_DETAILS };

export interface BatchDeps {
  client: Pick<EdiabasBackend, "runJobs">;
  policy: PolicyGuard;
  /** Called with the ECU of each item that ran. */
  onOk?: ((ecu: string) => void) | undefined;
  /** Called with each item that ran (after `onOk`, so a first read's car session is already open). */
  onResult?: ((req: JobRequest, r: JobResult) => void) | undefined;
  /** Awaited once the policy has passed every item, before the first request. */
  beforeSend?: (() => Promise<void>) | undefined;
  /**
   * The pre-flight telegram check of every job the call would send, awaited after `beforeSend`
   * and before the first request: it throws `job_would_latch` (nothing sent) or returns the
   * warning lines printed first. Default none.
   */
  preflight?: ((items: { ecu: string; job: string }[]) => Promise<string[]>) | undefined;
  /** The previous-read store and the current car session's start (null when none). */
  history?: History | undefined;
  /** Modules that are meant to give no answer (config.local.json expectedSilent); default none. */
  expectedSilent?: readonly SilentEcu[] | undefined;
  /** Module odometer offsets (config.local.json odometerOffsets); default none. */
  odometerOffsets?: OdometerOffsets | undefined;
  /** What the SGBD says each result's values mean (valueMeanings.ts meaningsFor); never throws. Default none. */
  meanings?: ((ecu: string, job: string) => Promise<Map<string, Meaning>>) | undefined;
  /** Battery voltage under which a read carries a warning (config.local.json battery.warnBelowVolts); default none. */
  warnBelowVolts?: number | undefined;
  /**
   * The MCP client's cancel of this call (ediabas_read_faults): once aborted, no further request is
   * sent; a request already written finishes and its answer is kept. Default none.
   */
  signal?: AbortSignal | undefined;
  /**
   * Called with the code of every error that ended an item or a whole request of
   * ediabas_read_faults, in the order they came, the call's text unchanged (for the audit line's
   * outcome). Default none.
   */
  onError?: ((code: string) => void) | undefined;
}

/** An item of ediabas_read_faults not sent because the client cancelled the call before its request. */
const CANCELLED_ITEM = "not read: the client cancelled this call before this request; it was not sent.";

/**
 * The first final-class code (FINAL_CODES) among a request's items, else null: after one the call
 * sends nothing more, as the sweep does (carLoop.ts): the cause must be dealt with first.
 */
const finalCodeOf = (items: BatchItem[]): string | null => items.find((it) => !it.ok && it.error && FINAL_CODES.has(it.error.code))?.error?.code ?? null;

const KGM_BLOCK_1 = "KGM_60:STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1";
const KGM_BLOCK_3 = "KGM_60:STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";

export interface History {
  store: HistoryStore;
  sessionStart: () => number | null;
  /** The clock (ms since the epoch), for the read's time; default Date.now. */
  now?: () => number;
  /** The car log's live events, for the fuses out at a dated wake-up row; default none. */
  carLog?: () => CarEvent[];
}

/**
 * The text for one job result (ediabas_job, and each item of ediabas_jobs), with the history jobs
 * (historyStore.ts) recorded and compared. A read trimmed with `results` is neither recorded nor
 * compared; a raw read is recorded but printed raw; only job status OKAY with result sets is
 * recorded. `previous` is the stored read the view was given.
 */
export function historyView(
  history: History | undefined,
  requestedEcu: string,
  results: string | undefined,
  r: JobResult,
  raw: boolean | undefined,
  batch?: JobResult[],
  offsets?: OdometerOffsets,
  meanings?: Map<string, Meaning>,
): { text: string; previous?: StoredRead } {
  const key = history ? historyKey(r, requestedEcu) : null;
  const session = history?.sessionStart() ?? null;
  const ctx: ViewContext = batch ? { batch } : {};
  // The view is built as the answer arrives: now is the read's time.
  ctx.readAt = (history?.now ?? Date.now)();
  if (offsets) ctx.offsets = offsets;
  if (meanings?.size) ctx.meanings = meanings;
  const events = history?.carLog?.() ?? [];
  if (events.length) ctx.carLog = events;
  let previous: StoredRead | undefined;
  if (history && key && session !== null) {
    if (results?.trim()) ctx.notCompared = NOT_COMPARED_TRIMMED;
    else if (r.jobStatus !== "OKAY") ctx.notCompared = NOT_COMPARED_STATUS;
    else if (!r.sets.length) ctx.notCompared = NOT_COMPARED_EMPTY;
    else {
      // Looked up before recording: the comparison point is from an earlier session either way.
      if (!raw) previous = comparesWithLastRead(key) ? history.store.latest(key) : history.store.baseline(key, session);
      const stored = history.store.record(key, session, r.sets);
      if (previous) ctx.previous = previous;
      else ctx.notCompared = !stored ? NOT_COMPARED_UNSTORED : comparesWithLastRead(key) ? NOT_COMPARED_NONE : NOT_COMPARED_FIRST;
      // Block 1 is dated from block 3's anchor: block 3's earlier read checks the counter for both.
      if (!raw && key === KGM_BLOCK_1) {
        const b3 = history.store.baseline(KGM_BLOCK_3, session);
        if (b3) ctx.block3Previous = b3;
      }
    }
  }
  if (raw) return { text: formatJobRaw(r) };
  const text = formatJobResult(r, ctx);
  return previous ? { text, previous } : { text };
}

/** An item's outcome, or a whole-request error that stands in for it. */
export type ItemOutcome = BatchItem | { error: string };

/** Throws `job_not_allowed` naming every refused item; nothing is sent then. */
export function checkAll(policy: PolicyGuard, items: JobRequest[]): void {
  const refused: { ecu: string; job: string; rule: string; reason?: string | undefined }[] = [];
  for (const item of items) {
    const v = policy.evaluate(item);
    if (!v.allowed) refused.push({ ecu: item.ecu, job: item.job, rule: v.rule, reason: v.reason });
  }
  if (refused.length === 1) throw jobNotAllowed(refused[0]!.ecu, refused[0]!.job, refused[0]!.rule, refused[0]!.reason);
  if (refused.length > 1) {
    const list = refused.map((r) => `${cleanText(r.ecu, 80) || "(empty)"} ${cleanText(r.job, 80) || "(empty)"} (rule ${r.rule}${r.reason ? `: ${cleanText(r.reason, 300)}` : ""})`).join("; ");
    const e = new BridgeError(
      "job_not_allowed",
      `Refused by the job policy: ${list}. Nothing was sent. The bridge is read-only; do not look for another job, ECU or tool to do the same thing. Tell the user it was refused.`,
    );
    e.rule = refused[0]!.rule;
    throw e;
  }
}

/** One request; the agent must answer one item per item sent. */
async function runChunk(deps: BatchDeps, chunk: JobRequest[], timeoutSeconds?: number): Promise<JobsResponse> {
  const r = await deps.client.runJobs(chunk, timeoutSeconds);
  // NativeClient checks the count itself; this keeps any other backend to the same rule.
  if (r.items.length !== chunk.length) throw engineAnswerUnreadable("jobs");
  r.items.forEach((it, i) => {
    if (it.ok && it.result) {
      deps.onOk?.(chunk[i]!.ecu);
      deps.onResult?.(chunk[i]!, it.result);
    }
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
  // With details, a probe per ECU is checked (never sent) so a refusal of FS_LESEN_DETAIL or IS_LESEN_DETAIL stops
  // the call before anything is sent, not after the faults were read.
  const probes = details ? ecus.flatMap((ecu) => (includeInfo ? ["FS_LESEN_DETAIL", "IS_LESEN_DETAIL"] : ["FS_LESEN_DETAIL"]).map((job) => ({ ecu, job, args: "0" }))) : [];
  checkAll(deps.policy, [...items, ...probes]);
  await deps.beforeSend?.();
  // The probes stand for every detail job a later request may send (one verdict per ECU:JOB).
  const warnings = (await deps.preflight?.([...items, ...probes])) ?? [];

  const results: ItemOutcome[] = [];
  let failure: BridgeError | null = null;
  // The client's cancel is looked at before each request (the first included), never during one.
  const cancelled = () => deps.signal?.aborted === true;
  let stoppedByCancel = false;
  /** The final-class code an item of a request ended with. */
  let finalCode: string | null = null;
  for (let start = 0; start < items.length; start += BATCH_MAX) {
    const chunk = items.slice(start, start + BATCH_MAX);
    if (finalCode !== null) {
      for (let i = 0; i < chunk.length; i++) results.push({ error: `not read: an earlier request of this call ended with [${finalCode}]; this one was not sent.` });
      continue;
    }
    if (!failure && (stoppedByCancel || cancelled())) {
      stoppedByCancel = true;
      for (let i = 0; i < chunk.length; i++) results.push({ error: CANCELLED_ITEM });
      continue;
    }
    if (!failure) {
      try {
        const got = (await runChunk(deps, chunk)).items;
        for (const it of got) if (!it.ok && it.error) deps.onError?.(it.error.code);
        results.push(...got);
        finalCode = finalCodeOf(got);
        continue;
      } catch (e) {
        const err = toBridgeError(e);
        // The client cancelled while this request waited to be written (NativeClient beforeJobWrite):
        // nothing of it was sent, the same as the check above.
        if (err.code === "cancelled") {
          stoppedByCancel = true;
          for (let i = 0; i < chunk.length; i++) results.push({ error: CANCELLED_ITEM });
          continue;
        }
        if (start === 0) throw err;
        deps.onError?.(err.code);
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

  // A request of this call failed as a whole (the engine may have been replaced, the bridge may be
  // latched, the cable taken), or one of its items ended with a final-class error: nothing more is
  // sent, as the sweep stops (carLoop.ts errorStop).
  if (details && !failure && finalCode === null && cancelled()) stoppedByCancel = true;
  const rowsShown = reports.some((r) => detailCodes(r.faults).length > 0 || (r.info !== undefined && detailCodes(r.info).length > 0));
  let notSent = details && failure
    ? `Details not read: a request of this call failed as a whole ([${failure.code}]; its ECUs show the error above), so nothing more was sent and the fault rows above have no details.`
    : details && finalCode !== null
      ? `Details not read: a request of this call ended with [${finalCode}] (shown above), so nothing more was sent${rowsShown ? " and the fault rows above have no details" : ""}.`
      : details && stoppedByCancel
        ? results.some((r) => !("error" in r && r.error === CANCELLED_ITEM))
          ? "Details not read: the client cancelled this call, so nothing more was sent and the fault rows above have no details."
          : "Details not read: the client cancelled this call, so nothing was sent."
        : null;
  if (details && !failure && finalCode === null && !stoppedByCancel) {
    // The codes of every FS_LESEN (then IS_LESEN) that read OKAY, each once per ECU, in report order:
    // all fault details first, then the info details, under one cap.
    const kinds = [
      { job: "FS_LESEN_DETAIL", codes: reports.map((r) => detailCodes(r.faults)) },
      ...(includeInfo ? [{ job: "IS_LESEN_DETAIL", codes: reports.map((r) => (r.info ? detailCodes(r.info) : [])) }] : []),
    ];
    const items: JobRequest[] = [];
    for (const k of kinds) {
      reports.forEach((r, i) => {
        for (const code of k.codes[i]!) if (items.length < MAX_DETAILS) items.push({ ecu: r.ecu, job: k.job, args: String(code) });
      });
    }
    for (const k of kinds) {
      reports.forEach((r, i) => {
        const n = items.filter((it) => it.ecu === r.ecu && it.job === k.job).length;
        const rest = k.codes[i]!.slice(n);
        if (!rest.length) return;
        if (k.job === "FS_LESEN_DETAIL") r.notDetailed = rest;
        else r.infoNotDetailed = rest;
      });
    }
    if (items.length) {
      checkAll(deps.policy, items);
      let outcomes: ItemOutcome[] | null;
      try {
        const got = (await runChunk(deps, items)).items;
        for (const it of got) if (!it.ok && it.error) deps.onError?.(it.error.code);
        outcomes = got;
      } catch (e) {
        const err = toBridgeError(e);
        if (err.code === "cancelled") {
          // The client cancelled while the details request waited to be written: as the check above.
          outcomes = null;
          notSent = "Details not read: the client cancelled this call, so nothing more was sent and the fault rows above have no details.";
        } else {
          deps.onError?.(err.code);
          outcomes = items.map(() => ({ error: errorText(err.code, err.message) }));
        }
      }
      if (outcomes !== null) {
        const outcomeOf = new Map<JobRequest, ItemOutcome>(items.map((it, i) => [it, outcomes[i]!]));
        for (const r of reports) {
          const pick = (job: string) => items.filter((it) => it.ecu === r.ecu && it.job === job).map((it) => ({ code: Number(it.args), outcome: outcomeOf.get(it)! }));
          const mine = pick("FS_LESEN_DETAIL");
          if (mine.length) r.details = mine;
          const info = pick("IS_LESEN_DETAIL");
          if (info.length) r.infoDetails = info;
        }
      }
    }
  }
  const text = formatFaultReport(reports, includeInfo, deps.expectedSilent, { offsets: deps.odometerOffsets });
  return [...warnings, text, ...(notSent ? [notSent] : [])].join("\n\n");
}

/**
 * 1 to BATCH_MAX items in one request: the policy on every item, then `beforeSend`, then the
 * pre-flight, then the request. `warnings` are the pre-flight's lines, printed first.
 */
export async function runBatch(deps: BatchDeps, items: JobRequest[], timeoutSeconds?: number): Promise<JobsResponse & { warnings: string[] }> {
  checkAll(deps.policy, items);
  await deps.beforeSend?.();
  const warnings = (await deps.preflight?.(items)) ?? [];
  return { ...(await runChunk(deps, items, timeoutSeconds)), warnings };
}

/** ediabas_jobs: 1 to BATCH_MAX items in one request, printed in request order. */
export async function runJobBatch(
  deps: BatchDeps,
  items: JobRequest[],
  opts: { raw?: boolean | undefined; timeoutSeconds?: number | undefined } = {},
): Promise<{ text: string; items: BatchItem[]; baselines: (StoredRead | undefined)[] }> {
  const r = await runBatch(deps, items, opts.timeoutSeconds);
  const ran = r.items.filter((it) => it.ok && it.result).length;
  const batch = r.items.flatMap((it) => (it.ok && it.result ? [it.result] : []));
  const baselines: (StoredRead | undefined)[] = r.items.map(() => undefined);
  const blocks = await Promise.all(r.items.map(async (it, i) => {
    if (it.ok && it.result) {
      const meanings = deps.meanings && !opts.raw ? await deps.meanings(items[i]!.ecu, items[i]!.job).catch(() => undefined) : undefined;
      const v = historyView(deps.history, items[i]!.ecu, items[i]!.results, it.result, opts.raw, batch, deps.odometerOffsets, meanings);
      baselines[i] = v.previous;
      return v.text;
    }
    const name = `${cleanText(items[i]!.ecu, 80)} ${cleanText(items[i]!.job, 80)}`;
    return `${name}: ${it.ok ? "no result returned" : (silentText(items[i]!.ecu, it.error, deps.expectedSilent ?? []) ?? itemErrorText(it.error))}`;
  }));
  const measured = measuredOffsetLine(batch, deps.odometerOffsets ?? {});
  const warning = lowVoltageWarning(batch, deps.warnBelowVolts);
  return { text: [...r.warnings, ...(warning ? [warning] : []), `${ran} of ${items.length} ran.`, ...blocks, ...(measured ? [measured] : [])].join("\n\n"), items: r.items, baselines };
}

/**
 * ediabas_vehicle_status on the native backend: the fixed readings (ignition, battery, the
 * cable's KL30 and KL15) in one request, then the voltage sources in a second. The engine's
 * frame gate fails a whole request, so a refused source must not take the fixed readings with
 * it; a whole-request failure of the second request stands in for each source, and after a fixed
 * reading that ended with a final-class error the second is not sent (each source says so). Answers in
 * vehicleBatch's order, as formatVehicle reads it.
 */
export async function runVehicleSplit(deps: BatchDeps, sources: JobRequest[]): Promise<Pick<JobsResponse, "items"> & { warnings: string[] }> {
  const fixed: JobRequest[] = [
    { ecu: "UTILITY", job: "STATUS_ZUENDUNG" },
    { ecu: "UTILITY", job: "STATUS_UBATT" },
    { ecu: "TMODE", job: "LESE_SPANNUNG_KL30" },
    { ecu: "TMODE", job: "LESE_SPANNUNG_KL15" },
  ];
  checkAll(deps.policy, [...fixed, ...sources]);
  await deps.beforeSend?.();
  // Every job of both requests, before the first is sent: a would-latch source stops the call.
  const warnings = (await deps.preflight?.([...fixed, ...sources])) ?? [];
  const f = (await runChunk(deps, fixed)).items;
  let s: BatchItem[] = [];
  const final = finalCodeOf(f);
  if (sources.length && final !== null) {
    const text = `Not sent: a reading of this call's first request ended with [${final}], so nothing more was sent.`;
    s = sources.map(() => ({ ok: false, result: null, error: { code: "not_run", message: text, text } }));
  } else if (sources.length) {
    try {
      s = (await runChunk(deps, sources)).items;
    } catch (e) {
      // The message is already the finished text for this backend: shown as it is, not described again.
      const err = toBridgeError(e);
      s = sources.map(() => ({ ok: false, result: null, error: { code: err.code, message: err.message, text: err.message } }));
    }
  }
  return { items: [f[0]!, f[1]!, ...s, f[2]!, f[3]!], warnings };
}
