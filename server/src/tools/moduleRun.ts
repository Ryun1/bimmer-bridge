import { join } from "node:path";
import { z } from "zod";
import { lowVoltageWarning } from "../batteryGuard.js";
import { labelLogged } from "../carLogViews.js";
import type { CarCall } from "../carCall.js";
import { createCarLoop, FINAL_CODES, SWEEP_WORDS, type LoopWords, type ModuleRunDeps, type Stop } from "../carLoop.js";
import { sessionStartText } from "../carSession.js";
import { CENSUS_WORDS, CensusStore, censusCall, censusRecord, formatCensus, NO_ANSWER as CENSUS_NO_ANSWER, sweepCensusRecord, type CensusRecord } from "../census.js";
import { BridgeError, cleanText, errorText, refusal, refusedAfter, reworded, toBridgeError } from "../errors.js";
import { expectedList, type ExpectedModule } from "../faTrc.js";
import { storedTime } from "../formatCommon.js";
import { moduleCheck } from "../moduleCheck.js";
import { loadSessions } from "../sessionReportInputs.js";
import { SWEEP_JOB_TIMEOUT_SECONDS, SWEEP_NO_ANSWER, SWEEP_SESSION_LIMIT_MS, sweepCall } from "../sweep.js";
import { decide, isFinalStop, isResumable, stoppedBeforeStart, SweepStore, type SweepState } from "../sweepState.js";
import { tool, type Tool } from "../toolDef.js";
import { DECODER, ORDER_JOB, orderLine, readVehicleOrder } from "../vehicleOrder.js";
import type { ToolDeps } from "./deps.js";

/** `settings` names the settings file in use (Config.settingsName). */
const emptyExpected = (settings: string): BridgeError =>
  refusal("config_error", `expectedModules in ${settings} lists no module: fill "always" (and "byOption" for option codes) on the Mac and restart the MCP server (restart Claude).`);

/** A sweep and a census share the car session and the vehicle order read: one call of either at a time. */
const MODULE_RUN = "module-run";

const Budget = z.number().int().min(10).max(30).optional().describe("Seconds this call may use, 10-30 (default 25).");

/** The sweep and the census: their start (checks, the vehicle order read, resume or new), the module loop, and what a finished one prints. */
export function moduleRunTools(d: ToolDeps): Tool[] {
  const { policy, settingsFile } = d;

  /** The refusal of a run that stopped for good (not done) until restart: true. */
  const finalRefusal = (w: LoopWords, stored: SweepState): BridgeError => {
    const stop = stored.stopped!;
    return refusal(
      "invalid_arguments",
      `The last ${w.noun} stopped for good at ${storedTime(stop.at)}: ${cleanText(stop.reason, 400)}; call ${w.tool} with restart: true once the cause is dealt with.`,
    );
  };

  /**
   * The first part of a sweep or census call, before the health check: the config checks, the
   * stored run, and the refusal of a run that stopped for good. Throws (nothing sent) as the
   * tool's refusals. Every configuration refusal is here, so none comes after the order read.
   */
  const prepareRun = (w: LoopWords, restart: boolean) => {
    policy.require();
    const dataDir = d.dataDir;
    const stopBelowVolts = d.battery.sweepStopBelowVolts;
    if (stopBelowVolts === undefined) {
      throw refusal("config_error", `battery.sweepStopBelowVolts is not set in ${settingsFile}: the ${w.noun} needs it to stop on a low battery. Set it on the Mac and restart the MCP server (restart Claude).`);
    }
    const cfg = d.expectedModules;
    if (!cfg || (cfg.always.length === 0 && Object.keys(cfg.byOption).length === 0)) throw emptyExpected(settingsFile);
    const store = new SweepStore(join(dataDir, `${w.noun}.json`), d.log);
    const now = d.now();
    const stored = store.load();
    if (isFinalStop(stored, restart)) throw finalRefusal(w, stored!);
    return { cfg, store, stored, now, restart, stopBelowVolts, dataDir };
  };
  type PreparedRun = ReturnType<typeof prepareRun>;
  /** What the order read step gives: its lines, whether C_FA_LESEN went out, and the loop's stop when it was skipped by the limits. */
  type OrderFirst = { notes: string[]; sent: boolean; stop?: Stop };

  /**
   * The vehicle order read of a fresh run, after the health check (latch, policy hash, gate):
   * only when vehicleOrder.ecu is set, the run is not resumed and a car session is open (with none,
   * nothing is sent and the module loop refuses). One C_FA_LESEN through the job policy, the
   * pre-flight and the call's CarCall (a car read: it extends the session and is kept in it),
   * then the offline decode (orderCapture.ts); the read goes through the loop's guardedCarSend, as every
   * module job does. Returns the notes and whether the read was sent.
   * Like the module loop's jobs, it is not sent when it would take the car session past its limit
   * or the call past its budget (a note; the loop then stops for the same reason).
   * A failure whose code ends a run for good (FINAL_CODES: a latch, a lost or timed-out job, the
   * cable in use) marks the run stopped for good, as the first voltage read does, and throws:
   * nothing more is sent, and the next call is refused until restart: true. Any other failure,
   * and a would-latch verdict (nothing sent), is one "Vehicle order not refreshed" note and the
   * run goes on with the order readVehicleOrder then gives.
   */
  const readOrderFirst = async (w: LoopWords, p: PreparedRun, car: CarCall, signal: AbortSignal | undefined, budget: { budgetSeconds: number; startedAt: number }): Promise<OrderFirst> => {
    const none = { notes: [], sent: false };
    const orderEcu = d.order.ecu;
    if (orderEcu === undefined) return none;
    const sessionStart = d.session.startedAt();
    if (isResumable(p.stored, p.now, p.restart) || sessionStart === null) return none;
    const req = { ecu: orderEcu, job: ORDER_JOB };
    const name = `${cleanText(req.ecu, 64)} ${req.job}`;
    // PE-R31: an order read from this module in this car session (ediabas_job, or an earlier call) is not read again.
    const held = d.order.store.load();
    const readAt = held === null ? NaN : Date.parse(held.readAt);
    if (held !== null && held.ecu === orderEcu && readAt >= sessionStart) {
      return { notes: [`Vehicle order already read from the car in this car session (${name}, ${storedTime(held.readAt)}): not read again.`], sent: false };
    }
    const notRefreshed = (why: string) => ({ notes: [`Vehicle order not refreshed: ${why}`], sent: false });
    const verdict = policy.evaluate(req);
    if (!verdict.allowed) return notRefreshed(`${errorText("job_not_allowed", `${name} is not allowed by the job policy (rule ${cleanText(verdict.rule, 80)})`)}.`);
    const deps = runDeps(p.store, p.stopBelowVolts, car, signal);
    // A car job of this run: sent as the module loop sends (guardedCarSend: the pre-flight, then the
    // loop's own check of the car-session limit and budget, then the job).
    const loop = createCarLoop(deps, { words: w, ...budget, jobTimeoutSeconds: SWEEP_JOB_TIMEOUT_SECONDS, sessionLimitMs: SWEEP_SESSION_LIMIT_MS });
    const out = await loop.send(req);
    if ("latched" in out) return notRefreshed(`${errorText("job_would_latch", `not sent: ${name} ${out.latched}`)}.`);
    // PE-R30: the call ends here, before a run is made or saved, so the next call is still fresh and reads the order first.
    if ("stop" in out) return { notes: [`Vehicle order not read from the car: ${out.stop.reason}.`], sent: false, stop: out.stop };
    const notes = [...loop.lines];
    /**
     * PE-R28 (the read) and PE-R32 (its decoder): as after a final failure of the first voltage
     * read, the run is stopped for good and the next call is refused until restart: true.
     */
    const finalStop = (err: BridgeError, stopWhat: string, failed: string): BridgeError => {
      if (!p.store.save(stoppedBeforeStart(p.stored, deps.now(), `${errorText(err.code, cleanText(err.message, 300))} (${stopWhat})`))) {
        d.log(`warning: the ${w.noun}'s final stop after the vehicle order read could not be saved to ${join(p.dataDir, `${w.noun}.json`)}; the next call may send the order read again.`);
      }
      return reworded(err, `The ${w.noun} did not start: ${failed} failed: ${cleanText(err.message, 300)} Nothing else was sent.`);
    };
    if ("error" in out) {
      const err = out.error;
      if (FINAL_CODES.has(err.code)) throw finalStop(err, `the vehicle order read, ${name}`, `the vehicle order read (${name})`);
      return { notes: [...notes, `Vehicle order not refreshed: ${errorText(err.code, cleanText(err.message, 300))} (${name}).`], sent: true };
    }
    const read = out.result;
    const decoder = `${DECODER.ecu} ${DECODER.job}`;
    let c;
    try {
      c = await d.order.decode(car, req, read);
    } catch (e) {
      // decode throws only a final-class failure of the decoder's run.
      throw finalStop(toBridgeError(e), `the vehicle order decoder, ${decoder}`, `the vehicle order decoder (${decoder}), run after the vehicle order read (${name}),`);
    }
    if (c === null) return { notes, sent: true };
    const line = c.outcome.stored ? c.outcome.line : `Vehicle order not refreshed: ${c.outcome.why}`;
    return { notes: [...notes, ...c.warnings, line], sent: true };
  };

  /**
   * The last part of a sweep or census start, after the order read: the expected list (the
   * vehicle order + expectedModules) and the resume-or-start decision on `<dataDir>/<w.noun>.json`.
   * Its refusals send nothing more and end "Nothing was sent."; withOrderLines (in beginRun) says
   * so when the order read went out before them.
   */
  const startRun = async (w: LoopWords, p: PreparedRun) => {
    const { cfg, store, stored, now, restart } = p;
    const fa = await readVehicleOrder({ store: d.order.store, ecu: d.order.ecu, file: d.vehicleOrderFile });
    const notes: string[] = [];
    let list: ExpectedModule[] | null;
    if ("order" in fa) list = expectedList(fa.order, cfg);
    else if (isResumable(stored, now, restart)) list = null;
    else {
      list = expectedList(null, cfg);
      notes.push(orderLine(fa, 0, settingsFile));
    }
    if (list !== null && list.length === 0) throw emptyExpected(settingsFile);

    const next = decide(stored, list, now, restart, "order" in fa ? fa.source : null, w.noun);
    if (next.kind === "differs") {
      const changes = [next.added.length ? `added: ${next.added.join(", ")}` : null, next.removed.length ? `removed: ${next.removed.join(", ")}` : null].filter((x) => x !== null).join("; ");
      throw refusal("invalid_arguments", `The expected module list changed since this ${w.noun} started (${changes}). Call with restart: true to start over.`);
    }
    // Unreachable (prepareRun refused a final stop); kept because without it a final decision's state would reach the loop.
    if (next.kind === "final") throw finalRefusal(w, next.state);
    if (next.kind === "resume" && next.note) notes.push(next.note);
    // A fresh start names the order's source (a copied fa.trc can be stale); a missing order was named above.
    if (next.kind === "new" && "order" in fa) notes.push(orderLine(fa, fa.order.options.filter((o) => cfg.byOption[o]).length, settingsFile));
    return { fa, notes, state: next.state, resumed: next.kind === "resume" };
  };

  /**
   * A sweep or census call up to its first module job, in this order: the config checks and the
   * final-stop refusal (prepareRun; nothing sent), the health check (latch, policy hash, gate;
   * nothing sent), the vehicle order read of a fresh run (readOrderFirst), then the expected list
   * and the resume-or-start decision (startRun). The module loop then checks the car session and
   * reads the battery voltage before its first module.
   */
  const beginRun = async (w: LoopWords, restart: boolean, car: CarCall, signal: AbortSignal | undefined, budget: { budgetSeconds: number; startedAt: number }) => {
    const p = prepareRun(w, restart);
    await car.ready();
    const order = await readOrderFirst(w, p, car, signal, budget);
    // PE-R30: the read was skipped by the loop's own limits; the call ends with the loop's stop text and saves nothing.
    if (order.stop !== undefined) return { kind: "stopped" as const, text: [...order.notes, `Stopped: ${order.stop.reason} — ${order.stop.advice}`].join("\n") };
    try {
      const r = await startRun(w, p);
      return { kind: "run" as const, ...p, fa: r.fa, state: r.state, resumed: r.resumed, notes: [...order.notes, ...r.notes], order };
    } catch (e) {
      throw withOrderLines(e, order);
    }
  };

  /**
   * A refusal after the order read step: when the read went out, a "Nothing was sent." becomes
   * "Only the vehicle order read (…) was sent.", and the order's lines (stored, not refreshed,
   * already read) follow the error, so the answer says what happened.
   */
  const withOrderLines = (e: unknown, order: OrderFirst): BridgeError => {
    const err = toBridgeError(e);
    const said = order.sent ? refusedAfter(err, `Only the vehicle order read (${cleanText(d.order.ecu ?? "", 64)} ${ORDER_JOB}) was sent.`) : err;
    return order.notes.length === 0 ? said : reworded(said, `${said.message}\n\n${order.notes.join("\n")}`);
  };

  /** The module loop's dependencies for a sweep or census call. */
  const runDeps = (store: SweepStore, stopBelowVolts: number, car: CarCall, signal: AbortSignal | undefined): ModuleRunDeps => ({
    settingsName: settingsFile,
    car,
    allowed: (req) => {
      const v = policy.evaluate(req);
      return v.allowed ? null : v.rule;
    },
    now: d.now,
    sessionStartedAt: () => d.session.startedAt(),
    sessionStart: () => {
      const start = d.session.startedAt();
      return start === null ? null : sessionStartText(start);
    },
    store,
    expectedSilent: d.expectedSilent,
    stopBelowVolts,
    signal,
  });

  /**
   * A finished census (ediabas_census, or a sweep with the census): the table compared with the
   * newest stored census before it, then stored under `<dataDir>/census`, and the Stored: line.
   */
  const storeCensus = (record: CensusRecord, finishedAt: string, dataDir: string): string[] => {
    const censuses = new CensusStore(join(dataDir, "census"), d.log);
    const prev = censuses.latest(finishedAt);
    const path = censuses.save(finishedAt, record);
    return [formatCensus(record, prev, d.moduleLabels, settingsFile), "", path === null ? "This census could not be stored (see the server log); the next one is compared with an older one." : `Stored: ${path}`];
  };

  /** The answer's lines, a low-battery warning first. */
  const answer = (lines: string[], reads: Parameters<typeof lowVoltageWarning>[0]): string => {
    const warning = lowVoltageWarning(reads, d.battery.warnBelowVolts);
    const text = lines.join("\n");
    return warning ? `${warning}\n\n${text}` : text;
  };

  return [
    tool({
      name: "ediabas_sweep",
      reach: "car",
      exclusive: MODULE_RUN,
      title: "Sweep every expected module's fault memory",
      description:
        "Reads the fault memory (FS_LESEN) of each module in config expectedModules (with the vehicle order's option codes: NCS Expert's fa.trc, the order last read from the car, or the copy vehicleOrder.file names), one module at a time, never the whole-car job; run ediabas_vehicle_status first, as it starts only in a car session. " +
        "When vehicleOrder.ecu is set, a fresh run first reads the vehicle order from that module (C_FA_LESEN, in the car session, through the same checks) and decodes it on this Mac; a failure of that read is a note and the run goes on, but a latch or another final failure ends the call. " +
        "It stops at the time budget (budgetSeconds, default 25, counted from the start of the call), at 10 min of car session, on a low battery (N62_TUE STAT_UBATT_IBS_WERT below battery.sweepStopBelowVolts) or after any latch or refusal of the cable or telegram check. " +
        "Call it again to continue where it stopped; a final stop needs restart: true once its cause is dealt with. " +
        "Prints one line per module and, when every module is done, the expected-module check. " +
        "With census: true it also asks each module that is not silent or skipped for IDENT in the same pass (fixed when the sweep starts; restart: true changes it) and, when every module is done, prints and stores the census as ediabas_census does. " +
        "Full fault tables are in ediabas_session_report. Read-only: it cannot clear faults.",
      input: {
        details: z.boolean().optional().describe("Also run FS_LESEN_DETAIL for each fault found (more reads from the car)."),
        includeInfoMemory: z.boolean().optional().describe("Also read the info memory (IS_LESEN)."),
        census: z.boolean().optional().describe("Also ask each module that is not silent or skipped for IDENT in the same pass and store the census, so ediabas_census is not needed."),
        restart: z.boolean().optional().describe("Start a new sweep instead of continuing the stored one."),
        budgetSeconds: Budget,
      },
      narrow: "Call again to continue; full tables are in ediabas_session_report.",
      audit: () => ({ job: "(sweep)" }),
      run: async (a, { car, signal }) => {
        // The budget runs from here, so the vehicle order read and the checks count.
        const startedAt = d.now();
        const begun = await beginRun(SWEEP_WORDS, a.restart === true, car, signal, { budgetSeconds: a.budgetSeconds ?? 25, startedAt });
        if (begun.kind === "stopped") return begun.text;
        const { cfg, fa, store, notes, state, stopBelowVolts, order, resumed, dataDir } = begun;
        // D7: a new sweep takes the argument; a resumed one keeps its own, and a differing argument is a note.
        const censusNotes: string[] = [];
        if (!resumed) {
          if (a.census === true) state.census = true;
        } else if (a.census !== undefined && a.census !== (state.census === true)) {
          censusNotes.push(`This sweep was started ${state.census === true ? "with" : "without"} the census. Call with restart: true to change that.`);
        }
        const res = await sweepCall(runDeps(store, stopBelowVolts, car, signal), state, {
          details: a.details === true,
          includeInfoMemory: a.includeInfoMemory === true,
          budgetSeconds: a.budgetSeconds ?? 25,
          startedAt,
          census: state.census === true,
        }).catch((e: unknown) => {
          throw withOrderLines(e, order);
        });
        if (res.finalCode !== null) car.noteFinal(res.finalCode);
        const silent = d.silentNow();
        const out = [...notes, ...censusNotes, ...labelLogged(res.lines, silent, SWEEP_NO_ANSWER), "Full fault tables are in ediabas_session_report."];
        if (res.finished) {
          out.push("", moduleCheck({ fa, cfg, snapshots: loadSessions(d.snapshots, res.state.sessions), sweep: res.state, expectedSilent: silent, settingsName: settingsFile }));
          // D6: the census, as ediabas_census ends; nothing is written to census.json.
          if (res.state.census === true) out.push("", ...storeCensus(sweepCensusRecord(res.state), res.state.stopped!.at, dataDir));
        }
        return answer(out, res.reads);
      },
    }),
    tool({
      name: "ediabas_census",
      reach: "car",
      exclusive: MODULE_RUN,
      title: "Ask each expected module for its ident",
      description:
        "Runs IDENT on each module in config expectedModules (with the vehicle order's option codes: NCS Expert's fa.trc, the order last read from the car, or the copy vehicleOrder.file names), one module at a time, to see which answer; run ediabas_vehicle_status first, as it starts only in a car session. " +
        "When vehicleOrder.ecu is set, a fresh run first reads the vehicle order from that module (C_FA_LESEN, in the car session, through the same checks) and decodes it on this Mac; a failure of that read is a note and the run goes on, but a latch or another final failure ends the call. " +
        "Same stops as ediabas_sweep (time budget, 10 min of car session, low battery, latch or refusal); call it again to continue, and a final stop needs restart: true. " +
        "When done: a table of each module's ID_* fields (part, hardware, software, date, supplier), with moduleLabels from config beside them, then what changed since the previous census. " +
        "A module that does not answer is listed as no answer, not as missing. Read-only.",
      input: {
        restart: z.boolean().optional().describe("Start a new census instead of continuing the stored one."),
        budgetSeconds: Budget,
      },
      narrow: "The whole census is in the stored file named on the Stored line.",
      audit: () => ({ job: "(census)" }),
      run: async (a, { car, signal }) => {
        const startedAt = d.now();
        const begun = await beginRun(CENSUS_WORDS, a.restart === true, car, signal, { budgetSeconds: a.budgetSeconds ?? 25, startedAt });
        if (begun.kind === "stopped") return begun.text;
        const { store, notes, state, stopBelowVolts, dataDir, order } = begun;
        const res = await censusCall(runDeps(store, stopBelowVolts, car, signal), state, { budgetSeconds: a.budgetSeconds ?? 25, startedAt }).catch((e: unknown) => {
          throw withOrderLines(e, order);
        });
        if (res.finalCode !== null) car.noteFinal(res.finalCode);
        const out = [...notes, ...labelLogged(res.lines, d.silentNow(), CENSUS_NO_ANSWER)];
        if (res.finished) out.push("", ...storeCensus(censusRecord(res.state), res.state.stopped!.at, dataDir));
        return answer(out, res.reads);
      },
    }),
  ];
}
