import { z } from "zod";
import type { JobResult } from "../apiTypes.js";
import { lowVoltageWarning } from "../batteryGuard.js";
import { voltageSourceErrors } from "../config.js";
import type { LiveMeanings } from "../engineGuard.js";
import { BridgeError, invalidArguments, toBridgeError } from "../errors.js";
import { BATCH_MAX, historyView, readFaults, runJobBatch, runVehicleSplit } from "../faults.js";
import { formatJobResult, formatVehicle, silentText, vehicleBatch } from "../formatEdiabas.js";
import { isHistoryJobName } from "../historyStore.js";
import { tool, type Tool } from "../toolDef.js";
import { WATCH_MAX_RUNS, WATCH_MAX_SECONDS, WATCH_RUN_TIMEOUT_SECONDS, watchJob } from "../watch.js";
import { Name, withWarnings, type ToolDeps } from "./deps.js";

/** Per job; the engine clamps it to its own maximum. */
const JobTimeout = z.number().int().min(1).max(60).optional().describe("Seconds each job may run, 1-60 (default: the engine's setting).");
const MAX_FAULT_ECUS = 20;

/** One read job as ediabas_job, ediabas_jobs and ediabas_watch take it. */
const names = (ecuWords: string) => ({
  ecu: Name.describe(ecuWords),
  job: Name.describe("Job name, from ediabas_describe."),
  args: z.string().max(1000).optional().describe("Job arguments, semicolon-separated."),
  results: z.string().max(1000).optional().describe("Result names to return, semicolon-separated."),
});

/** The tools that send the jobs their caller names, the vehicle status and the fault reads. `meanings`: what the SGBD says the values mean. */
export function carTools(d: ToolDeps, meanings: LiveMeanings): Tool[] {
  const { policy, odometerOffsets, settingsFile, voltageSources } = d;
  const { warnBelowVolts } = d.battery;
  return [
    tool({
      name: "ediabas_vehicle_status",
      reach: "car",
      title: "Vehicle status",
      description:
        "Read ignition (UTILITY STATUS_ZUENDUNG), the cable's supply (UTILITY STATUS_UBATT), the interface's KL30/KL15 voltages (TMODE) and any voltage sources configured on the Mac. " +
        "Each reading's result fields are shown as returned. The cable supply (STATUS_UBATT) and KL30 readings come from the cable's own lines and read the same with no car connected; " +
          "only a configured voltage source (a module) shows the car is awake. Read-only.",
      audit: () => {
        const items = vehicleBatch(voltageSources);
        return { ecu: items.map((i) => i.ecu).join(","), job: items.map((i) => i.job).join(",") };
      },
      run: async (_a, { car }) => {
        policy.require();
        const bad = voltageSourceErrors(voltageSources, policy, settingsFile);
        if (bad.length) {
          const e = new BridgeError(
            "job_not_allowed",
            `${bad.join(" ")} Nothing was sent. Tell the user to fix voltageSources in ${settingsFile} on the Mac and restart the MCP server (restart Claude).`,
          );
          e.rule = voltageSources.map((s) => policy.evaluate(s)).find((v) => !v.allowed)?.rule;
          throw e;
        }
        // TMODE and UTILITY read the cable; only a voltage source starts the car session.
        const silent = d.silentNow();
        // The sources in a request of their own, so a gate refusal cannot take the fixed readings with it.
        const r = await runVehicleSplit({ car }, voltageSources);
        return withWarnings(r.warnings, formatVehicle(r, voltageSources, silent, warnBelowVolts, settingsFile));
      },
    }),
    tool({
      name: "ediabas_job",
      reach: "car",
      title: "Run one EDIABAS read job",
      description:
        "Run one read-only EDIABAS job on an ECU and return its result sets as text (or the raw JSON with raw: true). " +
        "Only jobs the job policy allows run; anything that could write, clear, activate or code is refused, and a refusal " +
        "is final. Find names and arguments with ediabas_describe first. `args` and `results` are EDIABAS's " +
        "semicolon-separated strings. With raw: true, warnings and notes can precede or follow the JSON.",
      input: {
        ...names("SGBD or group name."),
        raw: z.boolean().optional().describe("Return the raw JSON instead of formatted text."),
        timeoutSeconds: JobTimeout,
      },
      narrow: "Use results to ask for fewer result fields.",
      audit: (a) => ({ ecu: a.ecu, job: a.job }),
      run: async (a, { car }) => {
        const req = { ecu: a.ecu, job: a.job, args: a.args, results: a.results };
        const { jobs, warnings } = await car.admit([req]);
        let r;
        try {
          r = await car.runJob(jobs[0]!, { timeoutSeconds: a.timeoutSeconds });
        } catch (e) {
          // A listed module that does not answer is an expected result, not a failed call.
          const err = toBridgeError(e);
          const quiet = silentText(a.ecu, { code: err.code, message: err.message, details: err.details }, d.silentNow());
          if (quiet) return withWarnings(warnings, quiet);
          throw e;
        }
        const warning = lowVoltageWarning([r], warnBelowVolts);
        const known = a.raw ? undefined : await meanings(a.ecu, a.job);
        const text = historyView(d.history, r, { ecu: a.ecu, results: a.results, raw: a.raw, kept: car.kept(r), offsets: odometerOffsets, meanings: known }).text;
        const order = await d.order.textAfter(car, req, r);
        const out = withWarnings(warnings, warning ? `${warning}\n\n${text}` : text);
        return order === null ? out : `${out}\n\n${order}`;
      },
    }),
    tool({
      name: "ediabas_watch",
      reach: "car",
      title: "Watch one EDIABAS status job",
      description:
        "Run one allowed read job again and again, every `intervalSeconds` (1-10, default 2) for `durationSeconds` (1-45, default 30), for watching a status while the user presses a key or a button at the car. " +
        "Prints the first read whole, then only the fields that changed, each stamped +mm:ss, and `Ran N times in S s.`. " +
        `At most ${WATCH_MAX_SECONDS} s and ${WATCH_MAX_RUNS} runs, one at a time; every run counts toward the ignition-on time. ` +
        "The first error or a job status other than OKAY stops it (`Stopped at +mm:ss: [code] …` or `… job status X`); never run it again after a refusal or a telegram-check latch. " +
        "Stored-history jobs (KGM_60 history blocks, PM_INFO_1/2: they change only between car sessions) and TMODE/UTILITY are refused. Read-only.",
      input: {
        ...names("SGBD name of a module in the car."),
        intervalSeconds: z.number().int().min(1).max(10).optional().describe("Seconds from one run's start to the next, 1-10 (default 2)."),
        durationSeconds: z.number().int().min(1).max(WATCH_MAX_SECONDS).optional().describe(`How long to watch, 1-${WATCH_MAX_SECONDS} s (default 30).`),
      },
      narrow: "Use results to watch fewer result fields.",
      audit: (a) => ({ ecu: a.ecu, job: a.job }),
      run: async (a, { car, signal }) => {
        const req = { ecu: a.ecu, job: a.job, args: a.args, results: a.results };
        // Before the watch's own refusals, so a job the policy refuses says that first.
        policy.check(req);
        if (isHistoryJobName(a.job)) {
          throw invalidArguments(`${a.ecu} ${a.job} is a stored-history job: it changes only between car sessions, so it is not watched. Read it once with ediabas_job. Nothing was sent.`);
        }
        if (d.session.isOfflineDecoder(a.ecu)) {
          throw invalidArguments(`${a.ecu} is BMW's vehicle-order decoder, run on this Mac's engine, not a module in the car, so it is not watched. Nothing was sent.`);
        }
        if (!d.session.isCarEcu(a.ecu)) throw invalidArguments(`${a.ecu} reads the diagnostic interface (the cable), not a module in the car, so it is not watched. Nothing was sent.`);
        // Once, before the first run: every run sends the same job.
        const { jobs, warnings } = await car.admit([req]);
        const job = jobs[0]!;
        const reads: JobResult[] = [];
        // Before the first run (file reads only): the pre-flight above already holds the descriptions.
        const known = await meanings(a.ecu, a.job);
        const w = await watchJob(
          {
            runOnce: async (atWrite) => {
              const r = await car.runJob(job, { timeoutSeconds: WATCH_RUN_TIMEOUT_SECONDS, atWrite, store: false });
              reads.push(r);
              return r;
            },
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            now: d.now,
            cancelled: () => signal?.aborted === true,
            format: (r) => formatJobResult(r, known.size ? { offsets: odometerOffsets, meanings: known } : { offsets: odometerOffsets }),
          },
          { intervalSeconds: a.intervalSeconds ?? 2, durationSeconds: a.durationSeconds ?? 30 },
        );
        // One stored read per watch: the last one stands for the session.
        const last = reads.at(-1);
        if (last) car.keep(job, last);
        const warning = lowVoltageWarning(reads, warnBelowVolts);
        const text = w.lines.join("\n");
        return withWarnings(warnings, warning ? `${warning}\n\n${text}` : text);
      },
    }),
    tool({
      name: "ediabas_jobs",
      reach: "car",
      title: "Run several EDIABAS read jobs",
      description:
        "Run 1-20 read-only EDIABAS jobs in one request, each `{ecu, job, args?, results?}` as for ediabas_job, and " +
        "show one block per job in the order given, a failed job as its [code] line, under a header saying how many ran. " +
        "Every job is checked against the job policy first: if one is refused, nothing is sent. Find names and arguments " +
        "with ediabas_describe first. With raw: true, warnings and notes can precede or follow the JSON. Read-only.",
      input: {
        jobs: z.array(z.object(names("SGBD or group name."))).min(1).max(BATCH_MAX).describe("The jobs to run, 1-20."),
        raw: z.boolean().optional().describe("Return the raw JSON for each job instead of formatted text."),
        timeoutSeconds: JobTimeout,
      },
      narrow: "Use results on the items, or ask for fewer items.",
      audit: (a) => ({ ecu: a.jobs.map((j) => j.ecu).join(","), job: a.jobs.map((j) => j.job).join(",") }),
      run: async (a, { car }) => {
        const items = a.jobs.map((j) => ({ ecu: j.ecu, job: j.job, args: j.args, results: j.results }));
        const r = await runJobBatch({ car, history: d.history, expectedSilent: d.silentNow(), odometerOffsets, warnBelowVolts, meanings }, items, { raw: a.raw, timeoutSeconds: a.timeoutSeconds });
        // Once per call: the last C_FA_LESEN on vehicleOrder.ecu that came back with a result.
        const last = r.items.findLastIndex((it, i) => it.ok && it.result && d.order.readsOrder(items[i]!));
        const order = last < 0 ? null : await d.order.textAfter(car, items[last]!, r.items[last]!.result!);
        return order === null ? r.text : `${r.text}\n\n${order}`;
      },
    }),
    tool({
      name: "ediabas_read_faults",
      reach: "car",
      title: "Read fault memory",
      description:
        "Read the fault memory (FS_LESEN) of 1-20 ECUs, plus the info memory (IS_LESEN) with includeInfoMemory, and show " +
        "one fault table per ECU: code, text, state from the module's own fields (present now or stored, test conditions met, warning lamp), frequency, logged conditions, mileage in miles and km. " +
        "An error for one ECU is shown in its place. With details, it also runs FS_LESEN_DETAIL for each fault found, and IS_LESEN_DETAIL for each info code with includeInfoMemory " +
        "(up to 20 in all, faults first, one extra request), and shows each under its row. Read-only: it cannot clear faults.",
      input: {
        ecus: z.array(Name).min(1).max(MAX_FAULT_ECUS).describe("ECU (SGBD or group) names, 1-20."),
        includeInfoMemory: z.boolean().optional().describe("Also read the info memory (IS_LESEN)."),
        details: z.boolean().optional().describe("Run FS_LESEN_DETAIL for each fault found, and IS_LESEN_DETAIL for each info code with includeInfoMemory (up to 20 in all, one extra request; more reads from the car) and show it under its row."),
      },
      narrow: "Ask for fewer ECUs, or without details.",
      audit: (a) => ({ ecu: a.ecus.join(","), job: a.includeInfoMemory === true ? "FS_LESEN,IS_LESEN" : "FS_LESEN" }),
      run: (a, { car, signal }) => readFaults({ car, expectedSilent: d.silentNow(), odometerOffsets, signal }, a.ecus, a.includeInfoMemory === true, a.details === true),
    }),
  ];
}
