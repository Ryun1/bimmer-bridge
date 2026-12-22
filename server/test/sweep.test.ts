import { describe, expect, it } from "vitest";
import type { JobResult } from "../src/apiTypes.js";
import { BridgeError, engineError } from "../src/errors.js";
import { isNoAnswer, sweepCall as sweepCallOf, VOLTAGE_EVERY, type SweepOptions } from "../src/sweep.js";
import type { SweepState } from "../src/sweepState.js";
import { batchFrom, loopDeps, withFinalCode, type RunFakes } from "./fakeBatch.js";

const sweepCall = (d: RunFakes, ...rest: Parameters<typeof sweepCallOf> extends [unknown, ...infer R] ? R : never) => withFinalCode(loopDeps(d), (deps) => sweepCallOf(deps, ...rest));

const T0 = Date.parse("2026-12-02T12:00:00Z");
const VOLT_KEY = "N62_TUE:STATUS_IBS_MESSWERTE";

type Answer = JobResult | BridgeError;

function result(ecu: string, job: string, sets: Record<string, unknown>[], jobStatus = "OKAY", variant: string | null = null): JobResult {
  return { ecu, job, variant, jobStatus, sets };
}
const volts = (v: number): JobResult => result("N62_TUE", "STATUS_IBS_MESSWERTE", [{ STAT_UBATT_IBS_WERT: v, JOB_STATUS: "OKAY" }]);
const noFaults = (ecu: string): JobResult => result(ecu, "FS_LESEN", [{ JOB_STATUS: "OKAY" }]);
const fault = (code: number, presence = "Fehler momentan vorhanden und bereits gespeichert") => ({ F_ORT_NR: code, F_ORT_TEXT: "text", F_VORHANDEN_TEXT: presence });
const faults = (ecu: string, ...sets: Record<string, unknown>[]): JobResult => result(ecu, "FS_LESEN", [...sets, { JOB_STATUS: "OKAY" }]);
function err(code: string, message: string, details?: unknown): BridgeError {
  const e = new BridgeError(code, message);
  e.details = details;
  return e;
}
const noAnswer = () => err("ediabas_error", "EDIABAS reported error 19", { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" });

/** What the client makes of an engine without jobs' startWithinSeconds (ediabasd/src/service/request.zig: an unknown key of a jobs body). */
const oldEngine = () => engineError("bad_request", "Unknown property 'startWithinSeconds'.", { parameter: "startWithinSeconds" });
const OLD_ENGINE_TEXT = `The engine rejected the request as malformed (parameter startWithinSeconds). The engine said: "Unknown property 'startWithinSeconds'.". Check the arguments.`;
const mods = (n: number) => Array.from({ length: n }, (_, i) => ({ ecu: `M${i + 1}`, why: ["always"] }));
const fresh = (list = mods(3), over: Partial<SweepState> = {}): SweepState => ({ startedAt: new Date(T0).toISOString(), list, sessions: [], done: {}, previousSilent: [], ...over });
const opts = (over: Partial<SweepOptions> = {}): SweepOptions => ({ details: false, includeInfoMemory: false, budgetSeconds: 30, census: false, ...over });

interface Rig {
  deps: RunFakes;
  /** Every job that ran, in order: the single requests and each batch item that was started. */
  calls: string[];
  /** Each jobs request's items, as sent. */
  requests: string[][];
  saves: SweepState[];
  clock: { t: number };
}

/**
 * A fake car: `answers` keyed by `ECU:JOB[:args]` (a function gets the call count); anything not
 * listed answers "no faults" (FS_LESEN) or 12.5 V (voltage). Each call advances the clock by `step` ms.
 */
function rig(answers: Record<string, Answer | ((n: number) => Answer)> = {}, over: Partial<RunFakes> & { step?: number; sessionAgoMs?: number | null } = {}): Rig {
  const clock = { t: T0 };
  const calls: string[] = [];
  const requests: string[][] = [];
  const saves: SweepState[] = [];
  const step = over.step ?? 1000;
  const sessionStart = over.sessionAgoMs === null ? null : T0 - (over.sessionAgoMs ?? 60_000);
  const runJob: RunFakes["runJob"] = async (req) => {
      const key = `${req.ecu}:${req.job}${req.args === undefined ? "" : `:${req.args}`}`;
      calls.push(key);
      clock.t += step;
      const n = calls.filter((c) => c === key).length;
      const a = answers[key];
      const ans = typeof a === "function" ? a(n) : a;
      if (ans instanceof BridgeError) throw ans;
      if (ans) return ans;
      if (key === VOLT_KEY) return volts(12.5);
      if (req.job === "FS_LESEN") return noFaults(req.ecu);
      if (req.job === "IS_LESEN") return result(req.ecu, "IS_LESEN", [{ JOB_STATUS: "OKAY" }]);
      return result(req.ecu, req.job, [{ JOB_STATUS: "OKAY" }]);
  };
  const deps: RunFakes = {
    runJob,
    runJobs: batchFrom(runJob, () => clock.t, requests),
    allowed: () => null,
    preflight: async () => ({ verdict: "clear", detail: "", variant: "" }),
    now: () => clock.t,
    sessionStartedAt: () => sessionStart,
    sessionStart: () => (sessionStart === null ? null : new Date(sessionStart).toISOString()),
    store: { save: (s) => (saves.push(structuredClone(s)), true) },
    expectedSilent: [],
    stopBelowVolts: 11.8,
    ...over,
  };
  return { deps, calls, requests, saves, clock };
}

describe("sweepCall", () => {
  it("refuses with no car session", async () => {
    const r = rig({}, { sessionAgoMs: null });
    const p = sweepCall(r.deps, fresh(), opts());
    await expect(p).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(p).rejects.toThrow(/ediabas_vehicle_status/);
    expect(r.calls).toEqual([]);
  });

  it("reads the voltage first, then modules, then the voltage after every 6", async () => {
    expect(VOLTAGE_EVERY).toBe(6);
    const r = rig();
    const out = await sweepCall(r.deps, fresh(mods(13)), opts());
    const fs = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `M${from + i}:FS_LESEN`);
    expect(r.calls).toEqual([VOLT_KEY, ...fs(1, 6), VOLT_KEY, ...fs(7, 12), VOLT_KEY, ...fs(13, 13)]);
    expect(out.lines.filter((l) => l.startsWith("Battery (STAT_UBATT_IBS_WERT): 12.5 V at "))).toHaveLength(3);
    expect(out.reads).toHaveLength(16);
  });

  it("does not count skipped modules towards the voltage gate", async () => {
    const r = rig({}, { expectedSilent: [{ ecu: "M3", reason: "fuse pulled" }] });
    await sweepCall(r.deps, fresh(mods(8)), opts());
    expect(r.calls.filter((c) => c === VOLT_KEY)).toHaveLength(2);
    expect(r.calls.indexOf(VOLT_KEY, 1)).toBe(7); // after M1 M2 M4 M5 M6 M7
  });

  it("stops below sweepStopBelowVolts, not final", async () => {
    const r = rig({ [VOLT_KEY]: volts(11.7) });
    const out = await sweepCall(r.deps, fresh(), opts());
    expect(r.calls).toEqual([VOLT_KEY]);
    expect(out.stop?.final).toBe(false);
    expect(out.finished).toBe(false);
    expect(out.lines.join("\n")).toContain("11.7 V");
    expect(out.lines.join("\n")).toContain("ignition off; resume another day or after charging.");
    expect(out.state.stopped).toMatchObject({ final: false });
    expect(r.saves.at(-1)?.stopped).toMatchObject({ final: false });
  });

  it("stops below sweepStopBelowVolts at a later gate", async () => {
    const r = rig({ [VOLT_KEY]: (n) => volts(n === 1 ? 12.4 : 11.5) });
    const out = await sweepCall(r.deps, fresh(mods(10)), opts());
    expect(r.calls).toHaveLength(8);
    expect(out.stop?.final).toBe(false);
    expect(Object.keys(out.state.done)).toHaveLength(6);
    expect(out.lines).toContain("Swept 6 of 10 (4 left).");
  });

  it("refuses when the first voltage read fails or lacks STAT_UBATT_IBS_WERT", async () => {
    const a = rig({ [VOLT_KEY]: err("ediabas_error", "EDIABAS reported error 19") });
    await expect(sweepCall(a.deps, fresh(), opts())).rejects.toThrow(/STATUS_IBS_MESSWERTE/);
    expect(a.calls).toEqual([VOLT_KEY]);
    const b = rig({ [VOLT_KEY]: result("N62_TUE", "STATUS_IBS_MESSWERTE", [{ OTHER: 1 }]) });
    await expect(sweepCall(b.deps, fresh(), opts())).rejects.toThrow(/STAT_UBATT_IBS_WERT/);
    expect(b.calls).toEqual([VOLT_KEY]);
    expect(b.saves).toEqual([]);
  });

  for (const budgetSeconds of [Number.NaN, undefined as unknown as number, 9, 31, 40, Infinity]) {
    it(`refuses budgetSeconds ${String(budgetSeconds)}, sending nothing`, async () => {
      const r = rig();
      await expect(sweepCall(r.deps, fresh(), opts({ budgetSeconds }))).rejects.toMatchObject({ code: "invalid_arguments" });
      expect(r.calls).toEqual([]);
    });
  }

  it("marks the sweep final and saves when the first voltage read fails with a final code", async () => {
    const r = rig({ [VOLT_KEY]: err("cable_in_use", "INPA holds the cable") });
    const state = fresh();
    await expect(sweepCall(r.deps, state, opts())).rejects.toMatchObject({ code: "cable_in_use" });
    expect(r.calls).toEqual([VOLT_KEY]);
    expect(state.stopped).toMatchObject({ final: true });
    expect(r.saves.at(-1)?.stopped).toMatchObject({ final: true });
    expect(r.saves.at(-1)?.done).toEqual({});
  });

  it("leaves sessions unchanged when the first gate throws", async () => {
    const r = rig({ [VOLT_KEY]: err("ediabas_error", "EDIABAS reported error 16") });
    const state = fresh(mods(3), { sessions: ["2026-12-01T09:00:00.000Z"] });
    await expect(sweepCall(r.deps, state, opts())).rejects.toThrow();
    expect(state.sessions).toEqual(["2026-12-01T09:00:00.000Z"]);
    expect(r.saves).toEqual([]);
  });

  for (const code of ["ediabas_busy", "policy_mismatch", "policy_unavailable", "config_error", "cable_not_found"]) {
    it(`stops (not final) when a request did not reach the car: ${code}`, async () => {
      const r = rig({ "M2:FS_LESEN": err(code, "not sent") });
      const out = await sweepCall(r.deps, fresh(mods(4)), opts());
      // M1 to M4 went as one jobs request: M3's and M4's answers, already read, are kept (they need no further send).
      expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN", "M3:FS_LESEN", "M4:FS_LESEN"]);
      expect(r.requests).toHaveLength(1);
      expect(out.state.done.M4).toMatchObject({ outcome: "read" });
      expect(out.state.done.M2).toBeUndefined();
      expect(out.stop?.final).toBe(false);
      expect(out.stop?.reason).toContain(code);
      expect(out.state.stopped).toMatchObject({ final: false });
      expect(out.lines).toContain("Swept 3 of 4 (1 left).");
    });
  }

  it("refuses when the voltage job is not allowed, sending nothing", async () => {
    const r = rig({}, { allowed: (q) => (q.job === "STATUS_IBS_MESSWERTE" ? "R7" : null) });
    const p = sweepCall(r.deps, fresh(), opts());
    await expect(p).rejects.toMatchObject({ code: "job_not_allowed", rule: "R7" });
    await expect(p).rejects.toThrow(/R7/);
    expect(r.calls).toEqual([]);
  });

  it("stops (not final) when a later voltage read fails, lacks the field or is refused", async () => {
    const failing = rig({ [VOLT_KEY]: (n) => (n === 1 ? volts(12.4) : err("ediabas_error", "boom")) });
    const a = await sweepCall(failing.deps, fresh(mods(8)), opts());
    expect(failing.calls).toHaveLength(8);
    expect(a.stop?.final).toBe(false);

    const empty = rig({ [VOLT_KEY]: (n) => (n === 1 ? volts(12.4) : result("N62_TUE", "STATUS_IBS_MESSWERTE", [{}])) });
    const b = await sweepCall(empty.deps, fresh(mods(8)), opts());
    expect(empty.calls).toHaveLength(8);
    expect(b.stop?.final).toBe(false);

    let gates = 0;
    const refused = rig({}, { allowed: (q) => (q.job === "STATUS_IBS_MESSWERTE" && ++gates > 1 ? "R9" : null) });
    const c = await sweepCall(refused.deps, fresh(mods(8)), opts());
    expect(refused.calls).toHaveLength(7);
    expect(c.stop).toMatchObject({ final: false });
    expect(c.stop?.reason).toContain("R9");
  });

  it("stops before a request that would cross the budget", async () => {
    const r = rig({}, { step: 5000 });
    const out = await sweepCall(r.deps, fresh(mods(10)), opts({ budgetSeconds: 25 }));
    // 0 s voltage; at 5 s M1 to M6 as one request, items starting before 5 + 10 s (25 - 5 - 10): M1
    // at 5 s, M2 at 10 s; M3 would start at 15 s, at the limit, so it and the rest are not run.
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN"]);
    expect(out.stop).toEqual({ reason: "time budget", final: false });
    expect(out.lines).toContain("Stopped: time budget — call ediabas_sweep again.");
    expect(out.lines).toContain("Swept 2 of 10 (8 left).");
  });

  it("measures the budget from startedAt (the handler's start), not from sweepCall", async () => {
    const r = rig({}, { step: 5000 });
    // The handler started 10 s ago (fa.trc, preflight): 0+10 s voltage, 5+10 s M1; at 10+10 s the next would cross 25 s.
    const out = await sweepCall(r.deps, fresh(mods(10)), opts({ budgetSeconds: 25, startedAt: T0 - 10_000 }));
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN"]);
    expect(out.stop).toEqual({ reason: "time budget", final: false });

    const late = rig();
    const none = await sweepCall(late.deps, fresh(), opts({ budgetSeconds: 25, startedAt: T0 - 20_000 }));
    expect(late.calls).toEqual([]);
    expect(none.stop).toEqual({ reason: "time budget", final: false });
  });

  it("stops at 10 min of car session", async () => {
    const r = rig({}, { sessionAgoMs: 9 * 60_000 + 55_000 });
    const out = await sweepCall(r.deps, fresh(), opts());
    expect(r.calls).toEqual([]);
    expect(out.stop?.final).toBe(false);
    expect(out.lines.join("\n")).toContain("ignition off; resume another day or after charging.");

    // Each request counts 10 s plus the engine's 20 s of break and ENDE graces against the limit.
    const later = rig({}, { sessionAgoMs: 9 * 60_000 + 15_000, step: 10_000 });
    await sweepCall(later.deps, fresh(), opts());
    expect(later.calls).toEqual([VOLT_KEY, "M1:FS_LESEN"]);
  });

  it("IFH-0009 marks silent and continues", async () => {
    const r = rig({ "M2:FS_LESEN": noAnswer() });
    const out = await sweepCall(r.deps, fresh(), opts());
    // M2's second try comes after the rest of the list.
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN", "M3:FS_LESEN", "M2:FS_LESEN"]);
    expect(out.state.done.M2).toMatchObject({ outcome: "silent" });
    expect(out.lines).toContain("M2: silent (no answer)");
    expect(out.finished).toBe(true);
  });

  const noJob = () => err("ediabas_error", "EDIABAS reported error 98", { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" });

  it("a module whose SGBD has no FS_LESEN is marked no_job, not error, and the sweep goes on", async () => {
    const r = rig({ "M2:FS_LESEN": noJob() });
    const res = await sweepCall(r.deps, fresh(), opts());
    expect(res.lines).toContain("M2: no fault memory read: the SGBD has no FS_LESEN job");
    expect(res.state.done.M2).toMatchObject({ outcome: "no_job", code: "ediabas_error" });
    expect(r.calls.filter((c) => c === "M3:FS_LESEN")).toHaveLength(1);
    expect(res.finished).toBe(true);
  });

  it("a module whose FS_LESEN is not found (job_not_found) is marked no_job too, and the sweep goes on", async () => {
    const r = rig({ "M2:FS_LESEN": err("job_not_found", "M2 has no job FS_LESEN.") });
    const res = await sweepCall(r.deps, fresh(), opts());
    expect(res.lines).toContain("M2: no fault memory read: the SGBD has no FS_LESEN job");
    expect(res.state.done.M2).toMatchObject({ outcome: "no_job", code: "job_not_found" });
    expect(r.calls.filter((c) => c === "M3:FS_LESEN")).toHaveLength(1);
    expect(res.finished).toBe(true);
  });

  it("tries a silent module once more after the rest of the list", async () => {
    const r = rig({ "M2:FS_LESEN": (n) => (n === 1 ? noAnswer() : noFaults("M2")) });
    const res = await sweepCall(r.deps, fresh(), opts());
    expect(r.calls.filter((c) => c.endsWith(":FS_LESEN"))).toEqual(["M1:FS_LESEN", "M2:FS_LESEN", "M3:FS_LESEN", "M2:FS_LESEN"]);
    expect(res.lines).toContain("M2: silent (no answer)");
    expect(res.lines).toContain("M2: second try: no faults");
    expect(res.state.done.M2).toMatchObject({ outcome: "read", tries: 2 });
    expect(res.finished).toBe(true);
  });

  it("a module silent on both tries stays silent and is not tried a third time", async () => {
    const r = rig({ "M2:FS_LESEN": noAnswer() });
    const res = await sweepCall(r.deps, fresh(), opts());
    expect(res.lines).toContain("M2: second try: silent (no answer)");
    expect(res.state.done.M2).toMatchObject({ outcome: "silent", tries: 2 });
    expect(r.calls.filter((c) => c === "M2:FS_LESEN")).toHaveLength(2);
    expect(res.finished).toBe(true);
  });

  it("gives no second try to a module that was silent in the run this one replaced", async () => {
    const r = rig({ "M2:FS_LESEN": noAnswer() });
    const res = await sweepCall(r.deps, fresh(mods(3), { previousSilent: ["M2"] }), opts());
    expect(r.calls.filter((c) => c === "M2:FS_LESEN")).toHaveLength(1);
    expect(res.state.done.M2!.tries).toBeUndefined();
    expect(res.finished).toBe(true);
  });

  it("a stop before the second try leaves the module silent without tries; the next call tries it, after a voltage read", async () => {
    // 0 s voltage, 5 s M1, 10 s M2 (silent), 15 s M3 (start limit 5 + 11 s); at 20 s the second try's 10 s would cross 26 s.
    const a = rig({ "M2:FS_LESEN": noAnswer() }, { step: 5000 });
    const first = await sweepCall(a.deps, fresh(), opts({ budgetSeconds: 26 }));
    expect(a.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN", "M3:FS_LESEN"]);
    expect(first.finished).toBe(false);
    expect(first.stop).toEqual({ reason: "time budget", final: false });
    expect(first.state.done.M2).toMatchObject({ outcome: "silent" });
    expect(first.state.done.M2).not.toHaveProperty("tries");
    expect(first.state.stopped).toMatchObject({ final: false });
    expect(first.lines.slice(-3)).toEqual(["Swept 3 of 3 (0 left).", "Second try owed: M2.", "Stopped: time budget — call ediabas_sweep again."]);

    // As a state file from before this change holds it: no `tries` anywhere, every module done, not final.
    const old: SweepState = fresh(mods(3), {
      done: {
        M1: { at: "x", outcome: "read", variant: null, faults: [] },
        M2: { at: "x", outcome: "silent", code: "ediabas_error" },
        M3: { at: "x", outcome: "read", variant: null, faults: [] },
      },
      stopped: { at: "x", reason: "time budget", final: false },
    });
    const b = rig();
    const second = await sweepCall(b.deps, old, opts());
    expect(b.calls).toEqual([VOLT_KEY, "M2:FS_LESEN"]);
    expect(second.lines).toContain("M2: second try: no faults");
    expect(second.state.done.M2).toMatchObject({ outcome: "read", tries: 2 });
    expect(second.finished).toBe(true);
    expect(second.state.stopped).toMatchObject({ reason: "done", final: true });
    expect(second.lines.some((l) => l.startsWith("Second try owed:"))).toBe(false);
  });

  it("a second try that did not reach the car stops (not final) and leaves the module silent, still owed", async () => {
    const r = rig({ "M2:FS_LESEN": (n) => (n === 1 ? noAnswer() : err("ediabas_busy", "not sent")) });
    const res = await sweepCall(r.deps, fresh(), opts());
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN", "M3:FS_LESEN", "M2:FS_LESEN"]);
    expect(res.finished).toBe(false);
    expect(res.stop?.final).toBe(false);
    expect(res.state.done.M2).toMatchObject({ outcome: "silent" });
    expect(res.state.done.M2).not.toHaveProperty("tries");
    expect(res.lines).toContain("Second try owed: M2.");
  });

  it("names no second try as owed after a final stop (only restart: true goes on)", async () => {
    const r = rig({ "M1:FS_LESEN": noAnswer(), "M2:FS_LESEN": err("job_timeout", "timed out") });
    const res = await sweepCall(r.deps, fresh(), opts());
    // After M2's job_timeout the engine (a job that did not stop) starts no further item: M3 is not run.
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN"]);
    expect(r.requests).toHaveLength(1);
    expect(res.stop?.final).toBe(true);
    expect(res.state.done.M1).toMatchObject({ outcome: "silent" });
    expect(res.lines.some((l) => l.startsWith("Second try owed:"))).toBe(false);
  });

  it("a second try whose SGBD has no FS_LESEN is marked no_job with tries 2", async () => {
    const r = rig({ "M2:FS_LESEN": (n) => (n === 1 ? noAnswer() : noJob()) });
    const res = await sweepCall(r.deps, fresh(), opts());
    expect(res.lines).toContain("M2: second try: no fault memory read: the SGBD has no FS_LESEN job");
    expect(res.state.done.M2).toMatchObject({ outcome: "no_job", tries: 2 });
    expect(res.finished).toBe(true);
  });

  it("reads the voltage again before a second try when 6 modules were sent since the last read", async () => {
    const r = rig({ "M1:FS_LESEN": (n) => (n === 1 ? noAnswer() : noFaults("M1")) });
    await sweepCall(r.deps, fresh(mods(6)), opts());
    const fs = Array.from({ length: 6 }, (_, i) => `M${i + 1}:FS_LESEN`);
    expect(r.calls).toEqual([VOLT_KEY, ...fs, VOLT_KEY, "M1:FS_LESEN"]);
  });

  for (const code of ["telegram_not_allowed", "telegram_check_unavailable", "ediabas_unavailable", "cable_in_use", "ediabas_request_lost", "job_timeout"]) {
    it(`each final error stops for good: ${code}`, async () => {
      const r = rig({ "M2:FS_LESEN": err(code, "bad") });
      const out = await sweepCall(r.deps, fresh(mods(5)), opts());
      // M1 to M5 went as one jobs request: nothing was sent after it; the answers after M2, already
      // read, are kept. After a job_timeout (a job that did not stop) the engine runs no later item.
      const ran = code === "job_timeout" ? 2 : 5;
      expect(r.calls).toEqual([VOLT_KEY, ...Array.from({ length: ran }, (_, i) => `M${i + 1}:FS_LESEN`)]);
      expect(r.requests).toHaveLength(1);
      if (code === "job_timeout") expect(out.state.done.M3).toBeUndefined();
      else expect(out.state.done.M3).toMatchObject({ outcome: "read" });
      expect(out.stop?.final).toBe(true);
      expect(out.state.stopped?.final).toBe(true);
      expect(out.state.done.M2).toMatchObject({ outcome: "error", code });
      expect(out.lines.join("\n")).toContain("final: the sweep must be restarted (restart: true) once the cause is dealt with.");
    });
  }

  it("a final error at a later voltage gate stops for good; nothing more is sent", async () => {
    const r = rig({ [VOLT_KEY]: (n) => (n === 1 ? volts(12.4) : err("job_timeout", "timed out", { timeoutSeconds: 10 })) });
    const out = await sweepCall(r.deps, fresh(mods(10)), opts());
    expect(r.calls).toEqual([VOLT_KEY, ...Array.from({ length: 6 }, (_, i) => `M${i + 1}:FS_LESEN`), VOLT_KEY]);
    expect(out.stop?.final).toBe(true);
    expect(out.state.stopped).toMatchObject({ final: true });
    expect(r.saves.at(-1)?.stopped).toMatchObject({ final: true });
    expect(Object.keys(out.state.done)).toHaveLength(6);
    expect(out.lines.join("\n")).toContain("final: the sweep must be restarted (restart: true) once the cause is dealt with.");
  });

  it("a final error on IS_LESEN stops for good after recording the module; nothing more is sent", async () => {
    const r = rig({ "M1:IS_LESEN": err("telegram_not_allowed", "latched") });
    const out = await sweepCall(r.deps, fresh(mods(3)), opts({ includeInfoMemory: true, details: true }));
    // M1 to M3's FS_LESEN went as one jobs request before M1's IS_LESEN; nothing was sent after IS_LESEN.
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN", "M3:FS_LESEN", "M1:IS_LESEN"]);
    expect(out.stop?.final).toBe(true);
    expect(out.state.stopped).toMatchObject({ final: true });
    expect(out.state.done.M1).toMatchObject({ outcome: "read" });
    expect(out.state.done.M2).toBeUndefined();
    expect(out.lines.find((l) => l.startsWith("M1:"))).toContain("info memory: [telegram_not_allowed] latched");
  });

  it("a final error in a detail read stops for good after recording the module", async () => {
    const r = rig({ "M1:FS_LESEN": faults("M1", fault(0xa0b4), fault(0xa0c1)), "M1:FS_LESEN_DETAIL:41140": err("cable_in_use", "busy") });
    const out = await sweepCall(r.deps, fresh(), opts({ details: true }));
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN", "M3:FS_LESEN", "M1:FS_LESEN_DETAIL:41140"]);
    expect(out.state.done.M1).toMatchObject({ outcome: "read", faults: ["0xA0B4", "0xA0C1"] });
    expect(out.stop?.final).toBe(true);
  });

  // An item not_run is no longer marked error: it was not started, so its module stays to do (D4; the batch tests in carLoop.test.ts).
  it("other errors mark error and continue", async () => {
    const r = rig({ "M2:FS_LESEN": err("job_not_allowed", "refused by the agent"), "M3:FS_LESEN": err("ediabas_error", "EDIABAS reported error 16", { errorCode: 16, errorText: "IFH-0006" }) });
    const out = await sweepCall(r.deps, fresh(mods(4)), opts());
    expect(r.calls).toHaveLength(5);
    expect(out.state.done.M2).toMatchObject({ outcome: "error", code: "job_not_allowed" });
    expect(out.state.done.M3).toMatchObject({ outcome: "error", code: "ediabas_error" });
    expect(out.lines).toContain("M2: [job_not_allowed] refused by the agent");
    expect(out.finished).toBe(true);
  });

  it("marks a module error when FS_LESEN is refused by the policy, sending nothing for it", async () => {
    const r = rig({}, { allowed: (q) => (q.ecu === "M2" && q.job === "FS_LESEN" ? "R3" : null) });
    const out = await sweepCall(r.deps, fresh(), opts());
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M3:FS_LESEN"]);
    expect(out.state.done.M2).toMatchObject({ outcome: "error", code: "job_not_allowed" });
    expect(out.lines.find((l) => l.startsWith("M2: [job_not_allowed]"))).toMatch(/\(rule R3\)$/);
  });

  it("sweep: a would-latch FS_LESEN marks the module error and continues", async () => {
    const r = rig({}, { preflight: async (q) => (q.ecu === "M2" && q.job === "FS_LESEN" ? { verdict: "would_latch", detail: "sends $31 30 (StartRoutineByLocalIdentifier); the telegram gate refuses it", variant: "M2" } : { verdict: "clear", detail: "", variant: "" }) });
    const out = await sweepCall(r.deps, fresh(), opts());
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M3:FS_LESEN"]);
    expect(out.state.done.M2).toMatchObject({ outcome: "error", code: "job_would_latch" });
    expect(out.lines).toContain("M2: [job_would_latch] sends $31 30 (StartRoutineByLocalIdentifier); the telegram gate refuses it");
    expect(out.finished).toBe(true);
  });

  it("sweep: a would-latch job the config lets run prints its warning before the module line", async () => {
    const r = rig({}, { preflight: async (q) => (q.ecu === "M2" && q.job === "FS_LESEN" ? { verdict: "not_checked", detail: "x", variant: "M2", warning: "WARNING: pre-flight: M2 FS_LESEN sends $31" } : { verdict: "clear", detail: "", variant: "" }) });
    const out = await sweepCall(r.deps, fresh(), opts());
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN", "M3:FS_LESEN"]);
    const at = out.lines.indexOf("WARNING: pre-flight: M2 FS_LESEN sends $31");
    expect(at).toBeGreaterThan(0);
    // The group's pre-flights run before its request: the warning comes before the group's module lines.
    expect(at).toBeLessThan(out.lines.indexOf("M2: no faults"));
    expect(out.lines.filter((l) => l.startsWith("WARNING:"))).toHaveLength(1);
  });

  it("sweep: a would-latch IS_LESEN or detail job is not sent; the module is still read", async () => {
    const r = rig({ "M1:FS_LESEN": faults("M1", fault(0x2f)) }, { preflight: async (q) => (q.job !== "FS_LESEN" && q.job !== "STATUS_IBS_MESSWERTE" ? { verdict: "would_latch", detail: "sends $31 30 (X); the telegram gate refuses it", variant: "M1" } : { verdict: "clear", detail: "", variant: "" }) });
    const out = await sweepCall(r.deps, fresh(mods(1)), opts({ includeInfoMemory: true, details: true }));
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN"]);
    expect(out.state.done.M1).toMatchObject({ outcome: "read" });
    const line = out.lines.find((l) => l.startsWith("M1: 1 fault"))!;
    expect(line).toContain("info memory not read ([job_would_latch] sends $31 30 (X); the telegram gate refuses it)");
    expect(line).toContain("not detailed (FS_LESEN_DETAIL: [job_would_latch]): 0x002F");
  });

  it("sweep: a would-latch voltage job stops the sweep before anything is sent", async () => {
    const r = rig({}, { preflight: async (q) => (q.job === "STATUS_IBS_MESSWERTE" ? { verdict: "would_latch", detail: "sends $31", variant: "N62_TUE" } : { verdict: "clear", detail: "", variant: "" }) });
    await expect(sweepCall(r.deps, fresh(), opts())).rejects.toMatchObject({ code: "job_would_latch" });
    expect(r.calls).toEqual([]);
  });

  it("skips expectedSilent modules without sending", async () => {
    const r = rig({}, { expectedSilent: [{ ecu: "m2", reason: "F36 pulled" }] });
    const out = await sweepCall(r.deps, fresh(), opts());
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M3:FS_LESEN"]);
    expect(out.state.done.M2).toMatchObject({ outcome: "skipped" });
    expect(out.lines).toContain("M2: skipped: F36 pulled (expectedSilent in config.local.json)");
  });

  it("sends nothing when every module left is skipped", async () => {
    const r = rig({}, { expectedSilent: [{ ecu: "M1", reason: "x" }] });
    const out = await sweepCall(r.deps, fresh(mods(1)), opts());
    expect(r.calls).toEqual([]);
    expect(out.finished).toBe(true);
  });

  it("moves previousSilent modules last", async () => {
    const r = rig();
    await sweepCall(r.deps, fresh(mods(4), { previousSilent: ["m1", "M3"] }), opts());
    expect(r.calls).toEqual([VOLT_KEY, "M2:FS_LESEN", "M4:FS_LESEN", "M1:FS_LESEN", "M3:FS_LESEN"]);
  });

  it("resumes: modules already in done are not sent again", async () => {
    const r = rig();
    const state = fresh(mods(3), { done: { M1: { at: "x", outcome: "read" } }, stopped: { at: "x", reason: "time budget", final: false } });
    const out = await sweepCall(r.deps, state, opts());
    expect(r.calls).toEqual([VOLT_KEY, "M2:FS_LESEN", "M3:FS_LESEN"]);
    expect(out.lines).toContain("Swept 3 of 3 (0 left).");
  });

  it("records the car session start once in state.sessions", async () => {
    const r = rig();
    const start = new Date(T0 - 60_000).toISOString();
    const out = await sweepCall(r.deps, fresh(mods(3), { sessions: ["2026-12-01T09:00:00.000Z"] }), opts());
    expect(out.state.sessions).toEqual(["2026-12-01T09:00:00.000Z", start]);
    const again = await sweepCall(r.deps, fresh(mods(3), { sessions: [start] }), opts());
    expect(again.state.sessions).toEqual([start]);
  });

  it("saves the state after every module", async () => {
    const r = rig({ "M2:FS_LESEN": noAnswer() }, { expectedSilent: [{ ecu: "M4", reason: "x" }] });
    await sweepCall(r.deps, fresh(mods(5)), opts());
    const doneCounts = r.saves.map((s) => Object.keys(s.done).length);
    for (let n = 1; n <= 5; n++) expect(doneCounts).toContain(n);
  });

  it("formats faults with their state and stores the codes", async () => {
    const r = rig({ "M1:FS_LESEN": faults("M1", fault(0xa0b4), fault(0xa0c1, "Fehler momentan nicht vorhanden, aber bereits gespeichert")) });
    const out = await sweepCall(r.deps, fresh(mods(2)), opts());
    expect(out.lines).toContain("M1: 2 faults (0xA0B4 present now, 0xA0C1 stored)");
    expect(out.lines).toContain("M2: no faults");
    expect(out.state.done.M1).toMatchObject({ outcome: "read", faults: ["0xA0B4", "0xA0C1"] });
    expect(out.state.done.M2).toMatchObject({ outcome: "read", faults: [] });
  });

  it("lists an entry that has not occurred apart from the faults", async () => {
    const none = "Fehler bisher nicht aufgetreten";
    const r = rig({
      "M1:FS_LESEN": faults("M1", fault(0x1111), fault(0x2222, none)),
      "M2:FS_LESEN": faults("M2", fault(0x3333, none), fault(0x4444, none)),
    });
    const res = await sweepCall(r.deps, fresh(), opts());
    expect(res.lines).toContain("M1: 1 fault (0x1111 present now); 1 entry that has not occurred (0x2222)");
    expect(res.lines).toContain("M2: no faults; 2 entries that have not occurred (0x3333, 0x4444)");
    expect(res.state.done.M1!.faults).toEqual(["0x1111", "0x2222"]);
  });

  it("with details, budget-checks each detail and lists the rest as not detailed (budget)", async () => {
    const r = rig({ "M1:FS_LESEN": faults("M1", fault(1), fault(2), fault(3)) }, { step: 5000 });
    // 0 voltage; at 5 M1 and M2's FS_LESEN as one request (5 s each); 15 detail 1; at 20 the next would cross 25.
    const out = await sweepCall(r.deps, fresh(mods(2)), opts({ details: true, budgetSeconds: 25 }));
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN", "M1:FS_LESEN_DETAIL:1"]);
    expect(out.lines.find((l) => l.startsWith("M1:"))).toContain("not detailed (budget): 0x0002, 0x0003");
    expect(out.state.done.M1).toMatchObject({ outcome: "read" });
    // M2, read in the same request with no faults, wants no further read: it is kept.
    expect(out.state.done.M2).toMatchObject({ outcome: "read", faults: [] });
    expect(out.lines).toContain("M2: no faults");
    expect(out.stop?.reason).toBe("time budget");
  });

  it("with details, caps them at MAX_DETAILS per module", async () => {
    const many = Array.from({ length: 22 }, (_, i) => fault(i + 1));
    const r = rig({ "M1:FS_LESEN": faults("M1", ...many) }, { step: 100 });
    const out = await sweepCall(r.deps, fresh(mods(1)), opts({ details: true }));
    expect(r.calls.filter((c) => c.startsWith("M1:FS_LESEN_DETAIL"))).toHaveLength(20);
    expect(out.lines.find((l) => l.startsWith("M1:"))).toContain("not detailed (more than 20): 0x0015, 0x0016");
  });

  it("with includeInfoMemory, reads IS_LESEN; no answer (IFH-0009) there is no info memory, not an error", async () => {
    const r = rig({ "M1:IS_LESEN": noAnswer() });
    const out = await sweepCall(r.deps, fresh(mods(2)), opts({ includeInfoMemory: true }));
    // The group's FS_LESEN as one jobs request, then each module's IS_LESEN on its own.
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN", "M1:IS_LESEN", "M2:IS_LESEN"]);
    expect(out.state.done.M1).toMatchObject({ outcome: "read" });
    expect(out.lines.find((l) => l.startsWith("M1:"))).toBe("M1: no faults; no info memory (IS_LESEN not answered)");
  });

  it("with includeInfoMemory, any other ediabas_error from IS_LESEN prints its real text", async () => {
    const r = rig({ "M1:IS_LESEN": err("ediabas_error", "EDIABAS reported error 30", { errorCode: 30, errorText: "SYS-0005: OBJECT NOT FOUND" }) });
    const out = await sweepCall(r.deps, fresh(mods(2)), opts({ includeInfoMemory: true }));
    // The group's FS_LESEN as one jobs request, then each module's IS_LESEN on its own.
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN", "M1:IS_LESEN", "M2:IS_LESEN"]);
    expect(out.state.done.M1).toMatchObject({ outcome: "read" });
    const line = out.lines.find((l) => l.startsWith("M1:"));
    expect(line).not.toContain("no info memory");
    expect(line).toContain("info memory: [ediabas_error] EDIABAS reported error 30");
  });

  it("a not-sent item stops the run; the answers after it, already read and wanting nothing more, are kept", async () => {
    const r = rig({ "M2:FS_LESEN": err("cable_not_found", "no cable") });
    const out = await sweepCall(r.deps, fresh(mods(6)), opts());
    expect(r.requests).toEqual([Array.from({ length: 6 }, (_, i) => `M${i + 1}:FS_LESEN`)]);
    expect(r.calls).toHaveLength(7);
    expect(out.state.done.M2).toBeUndefined();
    for (const m of ["M1", "M3", "M4", "M5", "M6"]) expect(out.state.done[m]).toMatchObject({ outcome: "read", faults: [] });
    expect(out.stop?.final).toBe(false);
    expect(out.stop?.reason).toContain("cable_not_found");
    expect(out.stop?.reason).toContain("(M2 FS_LESEN; it did not reach the car)");
    expect(out.lines).toContain("Swept 5 of 6 (1 left).");
  });

  it("after M1's details hit the budget, M2 (faults, wants details) stays to do with no line, M3 (none) is kept", async () => {
    const r = rig({ "M1:FS_LESEN": faults("M1", fault(1), fault(2), fault(3)), "M2:FS_LESEN": faults("M2", fault(7)) }, { step: 3000 });
    // 0 voltage; at 3 M1 to M3 as one request (3 s each, start limit 12 s): to 12; details 1 and 2 at 12 and 15; at 18 the next would cross 25.
    const out = await sweepCall(r.deps, fresh(mods(3)), opts({ details: true, budgetSeconds: 25 }));
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN", "M3:FS_LESEN", "M1:FS_LESEN_DETAIL:1", "M1:FS_LESEN_DETAIL:2"]);
    expect(out.lines.find((l) => l.startsWith("M1:"))).toBe("M1: 3 faults (0x0001 present now, 0x0002 present now, 0x0003 present now); not detailed (budget): 0x0003");
    expect(out.state.done.M1).toMatchObject({ outcome: "read", faults: ["0x0001", "0x0002", "0x0003"] });
    expect(out.state.done.M2).toBeUndefined();
    expect(out.lines.some((l) => l.startsWith("M2:"))).toBe(false);
    expect(out.state.done.M3).toMatchObject({ outcome: "read", faults: [] });
    expect(out.stop).toEqual({ reason: "time budget", final: false });
    expect(out.lines).toContain("Swept 2 of 3 (1 left).");
  });

  it("a details run whose batch voltage item is low: six modules with faults stay to do, no lines for them, nothing more is sent", async () => {
    const answers: Record<string, Answer | ((n: number) => Answer)> = { [VOLT_KEY]: (n) => volts(n === 1 ? 12.4 : 11.5) };
    for (let i = 1; i <= 6; i++) answers[`M${i}:FS_LESEN`] = faults(`M${i}`, fault(i));
    const r = rig(answers);
    const out = await sweepCall(r.deps, fresh(mods(8)), opts({ details: true }));
    expect(r.calls).toEqual([VOLT_KEY, ...Array.from({ length: 6 }, (_, i) => `M${i + 1}:FS_LESEN`), VOLT_KEY]);
    expect(out.state.done).toEqual({});
    expect(out.lines.some((l) => /^M\d:/.test(l))).toBe(false);
    expect(out.stop).toEqual({ reason: "battery 11.5 V is below 11.8 V (battery.sweepStopBelowVolts)", final: false });
    expect(out.lines).toContain("Swept 0 of 8 (8 left).");
  });

  it("a details run where M5 is cable_not_found: M1 (faults) stays to do, M2 (none) is marked, M5 to do, the stop is M5's", async () => {
    const r = rig({ "M1:FS_LESEN": faults("M1", fault(1)), "M5:FS_LESEN": err("cable_not_found", "no cable") });
    const out = await sweepCall(r.deps, fresh(mods(6)), opts({ details: true }));
    expect(r.requests).toEqual([Array.from({ length: 6 }, (_, i) => `M${i + 1}:FS_LESEN`)]);
    expect(r.calls.filter((c) => c.includes("DETAIL"))).toEqual([]);
    expect(out.state.done.M1).toBeUndefined();
    expect(out.lines.some((l) => l.startsWith("M1:"))).toBe(false);
    expect(out.state.done.M2).toMatchObject({ outcome: "read", faults: [] });
    expect(out.state.done.M5).toBeUndefined();
    expect(out.stop?.final).toBe(false);
    expect(out.stop?.reason).toContain("(M5 FS_LESEN; it did not reach the car)");
  });

  it("finishes: final, reason done, finished true", async () => {
    const r = rig();
    const out = await sweepCall(r.deps, fresh(), opts());
    expect(out.finished).toBe(true);
    expect(out.state.stopped).toMatchObject({ reason: "done", final: true });
    expect(r.saves.at(-1)?.stopped).toMatchObject({ reason: "done", final: true });
    expect(out.lines).toContain("Swept 3 of 3 (0 left).");
  });
});

describe("sweepCall with census: true (IDENT in the same pass)", () => {
  const identOf = (ecu: string, nr: string): JobResult => result(ecu, "IDENT", [{ ID_BMW_NR: nr, ID_HW_NR: "01", JOB_STATUS: "OKAY" }], "OKAY", ecu);
  const fs = (...ecus: string[]) => ecus.map((e) => `${e}:FS_LESEN`);
  const ids = (...ecus: string[]) => ecus.map((e) => `${e}:IDENT`);

  it("(a) six modules, one silent: the second request holds five IDENT items (the voltage last) and not the silent one", async () => {
    const r = rig({ "M3:FS_LESEN": noAnswer(), "M2:IDENT": identOf("M2", "7188110") });
    const out = await sweepCall(r.deps, fresh(mods(6)), opts({ census: true }));
    expect(r.requests[0]).toEqual(fs("M1", "M2", "M3", "M4", "M5", "M6"));
    // M3's second try is owed after it: more will be sent, so the voltage read goes last on the IDENT request.
    expect(r.requests[1]).toEqual([...ids("M1", "M2", "M4", "M5", "M6"), VOLT_KEY]);
    expect(r.requests[1]!.some((q) => q.startsWith("M3:"))).toBe(false);
    expect(r.requests[2]).toEqual(fs("M3"));
    expect(r.requests).toHaveLength(3);
    expect(out.lines).toContain("M1: no faults; IDENT: answered");
    expect(out.lines).toContain("M2: no faults; IDENT: answered, ID_BMW_NR 7188110");
    expect(out.lines).toContain("M3: silent (no answer)");
    expect(out.lines).toContain("M3: second try: silent (no answer)");
    expect(out.state.done.M2).toMatchObject({ outcome: "read", faults: [], ident: { outcome: "read" }, fields: { ID_BMW_NR: "7188110", ID_HW_NR: "01" } });
    expect(out.state.done.M3).not.toHaveProperty("ident");
    expect(out.finished).toBe(true);
  });

  it("(a) one line per module, in today's order, each with its IDENT text", async () => {
    const r = rig({ "M2:IDENT": noAnswer(), "M3:IDENT": err("ediabas_error", "EDIABAS reported error 98", { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" }), "M4:IDENT": err("ediabas_error", "EDIABAS reported error 16", { errorCode: 16, errorText: "IFH-0006" }), "M5:IDENT": result("M5", "IDENT", [{}], "ERROR_X") });
    const out = await sweepCall(r.deps, fresh(mods(5)), opts({ census: true }));
    expect(out.lines.filter((l) => /^M\d:/.test(l))).toEqual([
      "M1: no faults; IDENT: answered",
      "M2: no faults; IDENT: no answer",
      "M3: no faults; IDENT: no IDENT job in the SGBD",
      "M4: no faults; IDENT: [ediabas_error] EDIABAS reported error 16",
      "M5: no faults; IDENT: IDENT ended with job status ERROR_X",
    ]);
    expect(out.state.done.M2!.ident).toEqual({ outcome: "silent", code: "ediabas_error" });
    expect(out.state.done.M3!.ident).toEqual({ outcome: "no_job", code: "ediabas_error" });
    expect(out.state.done.M4!.ident).toEqual({ outcome: "error", code: "ediabas_error" });
    expect(out.state.done.M5!.ident).toEqual({ outcome: "error", code: "job_status" });
    // Nothing more is owed after the IDENT request: no voltage item on it.
    expect(r.requests).toEqual([fs("M1", "M2", "M3", "M4", "M5"), ids("M1", "M2", "M3", "M4", "M5")]);
    expect(out.finished).toBe(true);
  });

  it("(b) a call that stops on the budget after the FS_LESEN request owes the IDENTs; the next call asks them first and reads no FS_LESEN", async () => {
    // 0 s voltage; at 5 s M1 to M3 as one request (5 s each, start limit 5 + 11 s) to 20 s; the IDENT request's 10 s would cross 26 s.
    const a = rig({}, { step: 5000 });
    const state = fresh(mods(3));
    const first = await sweepCall(a.deps, state, opts({ census: true, budgetSeconds: 26 }));
    expect(a.requests).toEqual([fs("M1", "M2", "M3")]);
    expect(first.stop).toEqual({ reason: "time budget", final: false });
    expect(first.finished).toBe(false);
    expect(first.lines).toContain("M1: no faults; IDENT: not asked (budget)");
    expect(first.state.done.M1).not.toHaveProperty("ident");
    expect(first.lines.slice(-3)).toEqual(["Swept 3 of 3 (0 left).", "IDENT owed: M1, M2, M3.", "Stopped: time budget — call ediabas_sweep again."]);

    const b = rig({ "M2:IDENT": identOf("M2", "42") });
    const second = await sweepCall(b.deps, first.state, opts({ census: true }));
    expect(b.calls[0]).toBe(VOLT_KEY);
    expect(b.requests).toEqual([ids("M1", "M2", "M3")]);
    expect(b.calls.some((c) => c.endsWith(":FS_LESEN"))).toBe(false);
    expect(second.lines).toContain("M1: IDENT: answered");
    expect(second.lines).toContain("M2: IDENT: answered, ID_BMW_NR 42");
    expect(second.state.done.M2).toMatchObject({ outcome: "read", faults: [], ident: { outcome: "read" }, fields: { ID_BMW_NR: "42" } });
    expect(second.finished).toBe(true);
  });

  it("(b) a low voltage item on the IDENT request keeps the IDENT answers and stops; nothing more is sent", async () => {
    const r = rig({ [VOLT_KEY]: (n) => volts(n === 1 ? 12.4 : 11.5) });
    const out = await sweepCall(r.deps, fresh(mods(8)), opts({ census: true }));
    expect(r.requests).toEqual([fs("M1", "M2", "M3", "M4", "M5", "M6"), [...ids("M1", "M2", "M3", "M4", "M5", "M6"), VOLT_KEY]]);
    expect(out.state.done.M6).toMatchObject({ ident: { outcome: "read" } });
    expect(out.stop?.reason).toContain("battery 11.5 V");
    expect(Object.keys(out.state.done)).toHaveLength(6);
  });

  it("(b) a cancel before the IDENT request leaves the IDENTs owed with a not-asked note", async () => {
    const ctl = new AbortController();
    const r = rig({ "M2:FS_LESEN": () => (ctl.abort(), noFaults("M2")) });
    const out = await sweepCall({ ...r.deps, signal: ctl.signal }, fresh(mods(2)), opts({ census: true }));
    expect(r.requests).toEqual([fs("M1", "M2")]);
    expect(out.lines).toContain("M1: no faults; IDENT: not asked (cancelled)");
    expect(out.lines).toContain("IDENT owed: M1, M2.");
    expect(out.finished).toBe(false);
  });

  it("(c) a module whose SGBD has no FS_LESEN is still asked for IDENT", async () => {
    const r = rig({ "M2:FS_LESEN": err("ediabas_error", "EDIABAS reported error 98", { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" }) });
    const out = await sweepCall(r.deps, fresh(mods(3)), opts({ census: true }));
    expect(r.requests[1]).toEqual(ids("M1", "M2", "M3"));
    expect(out.lines).toContain("M2: no fault memory read: the SGBD has no FS_LESEN job; IDENT: answered");
    expect(out.state.done.M2).toMatchObject({ outcome: "no_job", ident: { outcome: "read" } });
  });

  it("an IDENT the policy refuses is marked error job_not_allowed and not sent; a skipped module is not asked", async () => {
    const r = rig({}, { allowed: (q) => (q.ecu === "M2" && q.job === "IDENT" ? "R5" : null), expectedSilent: [{ ecu: "M3", reason: "fuse out" }] });
    const out = await sweepCall(r.deps, fresh(mods(3)), opts({ census: true }));
    expect(r.requests).toEqual([fs("M1", "M2"), ids("M1")]);
    expect(out.lines).toContain("M2: no faults; IDENT: [job_not_allowed] IDENT is not allowed by the job policy (rule R5)");
    expect(out.lines).toContain("M3: skipped: fuse out (expectedSilent in config.local.json)");
    expect(out.state.done.M2!.ident).toEqual({ outcome: "error", code: "job_not_allowed" });
    expect(out.state.done.M3).not.toHaveProperty("ident");
    expect(out.finished).toBe(true);
  });

  it("a final error on an IDENT item stops for good; the module keeps the error", async () => {
    const r = rig({ "M1:IDENT": err("job_timeout", "timed out") });
    const out = await sweepCall(r.deps, fresh(mods(7)), opts({ census: true }));
    expect(r.requests).toHaveLength(2);
    expect(out.state.done.M1!.ident).toEqual({ outcome: "error", code: "job_timeout" });
    expect(out.stop?.final).toBe(true);
    expect(out.lines.some((l) => l.startsWith("IDENT owed:"))).toBe(false);
  });

  it("a whole-request failure of the IDENT request: an engine error marks each module's ident error; a not-sent one leaves them owed", async () => {
    for (const [code, owed] of [["ediabas_error", false], ["ediabas_busy", true]] as const) {
      const r = rig();
      const inner = r.deps.runJobs;
      const runJobs: RunFakes["runJobs"] = async (reqs, o) => {
        if (reqs.some((q) => q.job === "IDENT")) {
          r.requests.push(reqs.map((q) => `${q.ecu}:${q.job}`));
          throw err(code, "whole request failed");
        }
        return inner(reqs, o);
      };
      const out = await sweepCall({ ...r.deps, runJobs }, fresh(mods(2)), opts({ census: true }));
      expect(r.requests).toEqual([fs("M1", "M2"), ids("M1", "M2")]);
      if (owed) {
        expect(out.state.done.M1).not.toHaveProperty("ident");
        expect(out.lines).toContain("M1: no faults; IDENT: not asked (stopped)");
        expect(out.lines).toContain("IDENT owed: M1, M2.");
        expect(out.stop?.final).toBe(false);
      } else {
        expect(out.state.done.M1!.ident).toEqual({ outcome: "error", code });
        expect(out.lines).toContain("M1: no faults; IDENT: [ediabas_error] whole request failed");
        expect(out.finished).toBe(true);
      }
    }
  });

  it("a whole-request engine error of the FS_LESEN request prints one line per module, each ending with its IDENT text", async () => {
    const r = rig();
    const inner = r.deps.runJobs;
    const runJobs: RunFakes["runJobs"] = async (reqs, o) => {
      if (reqs.some((q) => q.job === "FS_LESEN")) {
        r.requests.push(reqs.map((q) => `${q.ecu}:${q.job}`));
        throw err("ediabas_error", "whole request failed");
      }
      return inner(reqs, o);
    };
    const out = await sweepCall({ ...r.deps, runJobs }, fresh(mods(2)), opts({ census: true }));
    expect(out.lines.filter((l) => /^M\d/.test(l))).toEqual(["M1: [ediabas_error] whole request failed; IDENT: answered", "M2: [ediabas_error] whole request failed; IDENT: answered"]);
  });

  it("eight IDENTs owed from an earlier call go in requests of six, each with the voltage last while more is to send, then the first tries", async () => {
    const done: SweepState["done"] = {};
    for (let i = 1; i <= 8; i++) done[`M${i}`] = { at: "x", outcome: "read", variant: null, faults: [] };
    const r = rig();
    const out = await sweepCall(r.deps, fresh(mods(9), { census: true, done, stopped: { at: "x", reason: "time budget", final: false } }), opts({ census: true }));
    expect(r.requests).toEqual([[...ids("M1", "M2", "M3", "M4", "M5", "M6"), VOLT_KEY], [...ids("M7", "M8"), VOLT_KEY], fs("M9"), ids("M9")]);
    expect(out.lines).toContain("M7: IDENT: answered");
    expect(out.lines).toContain("M9: no faults; IDENT: answered");
    expect(out.finished).toBe(true);
  });

  it("an IDENT read keeps its own variant on the ident", async () => {
    const r = rig({ "M1:FS_LESEN": result("M1", "FS_LESEN", [{ JOB_STATUS: "OKAY" }], "OKAY", "M1_FS") });
    const out = await sweepCall(r.deps, fresh(mods(1)), opts({ census: true }));
    expect(out.state.done.M1).toMatchObject({ variant: "M1_FS", ident: { outcome: "read" } });
    expect(out.state.done.M1!.ident).not.toHaveProperty("variant");
    const v = rig({ "M1:IDENT": result("M1", "IDENT", [{ JOB_STATUS: "OKAY" }], "OKAY", "M1_ID") });
    const again = await sweepCall(v.deps, fresh(mods(1)), opts({ census: true }));
    expect(again.state.done.M1!.ident).toEqual({ outcome: "read", variant: "M1_ID" });
  });

  it("a group's six plus two modules whose FS_LESEN is refused: IDENT requests of six (the voltage last) and two, never eight, in line order", async () => {
    const r = rig({}, { allowed: (q) => ((q.ecu === "M2" || q.ecu === "M5") && q.job === "FS_LESEN" ? "R1" : null) });
    const out = await sweepCall(r.deps, fresh(mods(8)), opts({ census: true }));
    expect(r.requests).toEqual([fs("M1", "M3", "M4", "M6", "M7", "M8"), [...ids("M2", "M5", "M1", "M3", "M4", "M6"), VOLT_KEY], ids("M7", "M8")]);
    for (const q of r.requests) expect(q.filter((x) => x !== VOLT_KEY).length).toBeLessThanOrEqual(VOLTAGE_EVERY);
    expect(out.lines).toContain("M2: [job_not_allowed] FS_LESEN is not allowed by the job policy (rule R1); IDENT: answered");
    expect(out.finished).toBe(true);
  });

  it("the last group's IDENT request carries the voltage read when the IDENT of a refused module is sent after it", async () => {
    const r = rig({}, { allowed: (q) => (q.ecu === "M7" && q.job === "FS_LESEN" ? "R1" : null) });
    const out = await sweepCall(r.deps, fresh(mods(7)), opts({ census: true }));
    expect(r.requests).toEqual([fs("M1", "M2", "M3", "M4", "M5", "M6"), [...ids("M1", "M2", "M3", "M4", "M5", "M6"), VOLT_KEY], ids("M7")]);
    // The voltage was read on the IDENT request: no gate of its own before M7's.
    expect(r.calls.filter((c) => c === VOLT_KEY)).toHaveLength(2);
    expect(out.lines).toContain("M7: [job_not_allowed] FS_LESEN is not allowed by the job policy (rule R1); IDENT: answered");
  });

  it("a final error on a group's FS_LESEN item: every marked module's line ends not asked, no IDENT owed line, nothing more sent", async () => {
    const r = rig({ "M2:FS_LESEN": err("telegram_not_allowed", "refused") });
    const out = await sweepCall(r.deps, fresh(mods(3)), opts({ census: true }));
    expect(r.requests).toEqual([fs("M1", "M2", "M3")]);
    expect(r.calls).toEqual([VOLT_KEY, ...fs("M1", "M2", "M3")]);
    expect(out.lines.filter((l) => /^M\d/.test(l))).toEqual([
      "M1: no faults; IDENT: not asked (stopped)",
      "M2: [telegram_not_allowed] refused; IDENT: not asked (stopped)",
      "M3: no faults; IDENT: not asked (stopped)",
    ]);
    expect(out.lines.some((l) => l.startsWith("IDENT owed:"))).toBe(false);
    expect(out.stop?.final).toBe(true);
  });

  it("a bad_request on the IDENT request stops for good: the FS_LESEN marks stay, no ident, nothing more sent", async () => {
    const r = rig();
    const inner = r.deps.runJobs;
    const runJobs: RunFakes["runJobs"] = async (reqs, o) => {
      if (reqs.some((q) => q.job === "IDENT")) {
        r.requests.push(reqs.map((q) => `${q.ecu}:${q.job}`));
        throw oldEngine();
      }
      return inner(reqs, o);
    };
    const out = await sweepCall({ ...r.deps, runJobs }, fresh(mods(7)), opts({ census: true }));
    expect(r.requests).toEqual([fs("M1", "M2", "M3", "M4", "M5", "M6"), [...ids("M1", "M2", "M3", "M4", "M5", "M6"), VOLT_KEY]]);
    for (let i = 1; i <= 6; i++) {
      expect(out.state.done[`M${i}`]).toMatchObject({ outcome: "read", faults: [] });
      expect(out.state.done[`M${i}`]).not.toHaveProperty("ident");
    }
    expect(out.lines).toContain("M1: no faults; IDENT: not asked (stopped)");
    expect(out.stop).toEqual({ reason: `[bad_request] ${OLD_ENGINE_TEXT} (M1, M2, M3, M4, M5, M6 IDENT)`, final: true });
    expect(out.finalCode).toBe("bad_request");
    expect(out.finished).toBe(false);
    expect(out.lines.some((l) => l.startsWith("IDENT owed:"))).toBe(false);
  });

  it("a plan whose only work is the IDENT of modules whose FS_LESEN the policy refuses runs the first gate first", async () => {
    const allowed = (q: { ecu: string; job: string }) => (q.job === "FS_LESEN" ? "R1" : null);
    const r = rig({}, { allowed });
    const out = await sweepCall(r.deps, fresh(mods(2)), opts({ census: true }));
    expect(r.calls).toEqual([VOLT_KEY, "M1:IDENT", "M2:IDENT"]);
    expect(r.requests).toEqual([ids("M1", "M2")]);
    expect(out.state.sessions).toHaveLength(1);
    expect(out.lines).toContain("M1: [job_not_allowed] FS_LESEN is not allowed by the job policy (rule R1); IDENT: answered");
    expect(out.finished).toBe(true);

    const low = rig({ [VOLT_KEY]: volts(11.5) }, { allowed });
    const stopped = await sweepCall(low.deps, fresh(mods(2)), opts({ census: true }));
    expect(low.calls).toEqual([VOLT_KEY]);
    expect(low.requests).toEqual([]);
    expect(stopped.state.done).toEqual({});
    expect(stopped.stop?.reason).toContain("battery 11.5 V");
  });

  it("a whole-request bad_request on an owed-read request: final stop, the owed reads stay owed, nothing marked", async () => {
    const done: SweepState["done"] = { M1: { at: "x", outcome: "read", variant: null, faults: [] }, M2: { at: "x", outcome: "read", variant: null, faults: [] } };
    const r = rig();
    const runJobs: RunFakes["runJobs"] = async (reqs) => {
      r.requests.push(reqs.map((q) => `${q.ecu}:${q.job}`));
      throw oldEngine();
    };
    const out = await sweepCall({ ...r.deps, runJobs }, fresh(mods(3), { census: true, done, stopped: { at: "x", reason: "time budget", final: false } }), opts({ census: true }));
    expect(r.requests).toEqual([[...ids("M1", "M2"), VOLT_KEY]]);
    expect(out.state.done.M1).not.toHaveProperty("ident");
    expect(out.state.done.M3).toBeUndefined();
    expect(out.lines).toContain("M1: IDENT: not asked (stopped)");
    expect(out.stop).toEqual({ reason: `[bad_request] ${OLD_ENGINE_TEXT} (M1, M2 IDENT)`, final: true });
    expect(out.finalCode).toBe("bad_request");
  });

  it("a whole-request bad_request on a later IDENT request: the first request's idents are kept, the rest owed, final stop", async () => {
    // A group of six plus two modules whose FS_LESEN is refused: IDENT requests of six and two; the second is rejected.
    const r = rig({}, { allowed: (q) => ((q.ecu === "M2" || q.ecu === "M5") && q.job === "FS_LESEN" ? "R1" : null) });
    const inner = r.deps.runJobs;
    let identRequests = 0;
    const runJobs: RunFakes["runJobs"] = async (reqs, o) => {
      if (reqs.some((q) => q.job === "IDENT") && ++identRequests === 2) {
        r.requests.push(reqs.map((q) => `${q.ecu}:${q.job}`));
        throw oldEngine();
      }
      return inner(reqs, o);
    };
    const out = await sweepCall({ ...r.deps, runJobs }, fresh(mods(8)), opts({ census: true }));
    expect(r.requests).toEqual([fs("M1", "M3", "M4", "M6", "M7", "M8"), [...ids("M2", "M5", "M1", "M3", "M4", "M6"), VOLT_KEY], ids("M7", "M8")]);
    for (const m of ["M1", "M2", "M3", "M4", "M5", "M6"]) expect(out.state.done[m]!.ident).toEqual({ outcome: "read" });
    for (const m of ["M7", "M8"]) expect(out.state.done[m]).not.toHaveProperty("ident");
    expect(out.lines).toContain("M7: no faults; IDENT: not asked (stopped)");
    expect(out.stop).toEqual({ reason: `[bad_request] ${OLD_ENGINE_TEXT} (M7, M8 IDENT)`, final: true });
    expect(out.lines.some((l) => l.startsWith("IDENT owed:"))).toBe(false);
  });

  it("(g) without census: the requests, lines and saved state are Task 3's", async () => {
    const answers = { "M3:FS_LESEN": noAnswer(), "M2:FS_LESEN": faults("M2", fault(0x2f)) };
    const a = rig(answers);
    const out = await sweepCall(a.deps, fresh(mods(7)), opts());
    expect(a.requests).toEqual([[...fs("M1", "M2", "M3", "M4", "M5", "M6"), VOLT_KEY], [...fs("M7"), VOLT_KEY], fs("M3")]);
    expect(out.lines.filter((l) => !l.startsWith("Battery"))).toEqual([
      "M1: no faults",
      "M2: 1 fault (0x002F present now)",
      "M3: silent (no answer)",
      "M4: no faults",
      "M5: no faults",
      "M6: no faults",
      "M7: no faults",
      "M3: second try: silent (no answer)",
      "Swept 7 of 7 (0 left).",
      "Sweep finished: every module on the list is done.",
    ]);
    for (const s of a.saves) {
      expect(s).not.toHaveProperty("census");
      for (const d of Object.values(s.done)) expect(d).not.toHaveProperty("ident");
    }
    // The option absent reads as false.
    const b = rig(answers);
    const { census: _drop, ...noCensus } = opts();
    const again = await sweepCall(b.deps, fresh(mods(7)), noCensus as SweepOptions);
    expect(b.requests).toEqual(a.requests);
    expect(again.lines.filter((l) => !l.startsWith("Battery"))).toEqual(out.lines.filter((l) => !l.startsWith("Battery")));
  });
});

describe("progress across calls: under a budget-only stop with nothing marked, the first held module that asks to send is kept", () => {
  const fsOf = (...ecus: string[]) => ecus.map((e) => `${e}:FS_LESEN`);

  it("(a) items 1 and 2 answer, item 3 on are not run: M1 is marked with its note, M2 stays to do; the next call starts with M2", async () => {
    // 0 s voltage; at 5 s M1 to M4 as one request (5 s each), the start limit 5 + 10 s: M1 at 5 s, M2 at 10 s; M3 at 15 s is not run.
    const a = rig({}, { step: 5000 });
    const first = await sweepCall(a.deps, fresh(mods(4)), opts({ includeInfoMemory: true, budgetSeconds: 25 }));
    expect(a.requests).toEqual([fsOf("M1", "M2", "M3", "M4")]);
    expect(a.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN"]);
    expect(first.lines).toContain("M1: no faults; info memory not read (budget)");
    expect(first.state.done.M1).toMatchObject({ outcome: "read", faults: [] });
    expect(first.state.done.M2).toBeUndefined();
    expect(first.lines.some((l) => l.startsWith("M2:"))).toBe(false);
    expect(first.stop).toEqual({ reason: "time budget", final: false });

    const b = rig();
    await sweepCall(b.deps, first.state, opts({ includeInfoMemory: true }));
    expect(b.requests[0]).toEqual(fsOf("M2", "M3", "M4"));
  });

  it("(b) only the voltage item is not run: M1 is kept with its note, M2 to M6 stay to do", async () => {
    // 1 s a job, budget 17 s: the gate ends at 1 s, so items start before 1 + 6 s: the six modules, not the voltage item.
    const r = rig({}, { step: 1000 });
    const out = await sweepCall(r.deps, fresh(mods(7)), opts({ includeInfoMemory: true, budgetSeconds: 17 }));
    expect(r.requests).toEqual([[...fsOf("M1", "M2", "M3", "M4", "M5", "M6"), VOLT_KEY]]);
    expect(r.calls).toEqual([VOLT_KEY, ...fsOf("M1", "M2", "M3", "M4", "M5", "M6")]);
    expect(Object.keys(out.state.done)).toEqual(["M1"]);
    expect(out.lines).toContain("M1: no faults; info memory not read (budget)");
    expect(out.stop).toEqual({ reason: "time budget", final: false });
  });

  it("(c) when an earlier group of the call marked a module, no held module is kept (the rule as before)", async () => {
    // 2 s a job, budget 30 s: group 1 (M1 to M6, no faults, nothing more to read) and its voltage
    // item run and are marked; group 2 at 16 s has a start limit of 4 s: M7 and M8 (faults, details
    // wanted) answer, M9 is not run.
    const answers: Record<string, Answer> = { "M7:FS_LESEN": faults("M7", fault(7)), "M8:FS_LESEN": faults("M8", fault(8)) };
    const r = rig(answers, { step: 2000 });
    const out = await sweepCall(r.deps, fresh(mods(9)), opts({ details: true, budgetSeconds: 30 }));
    expect(r.requests).toEqual([[...fsOf("M1", "M2", "M3", "M4", "M5", "M6"), VOLT_KEY], fsOf("M7", "M8", "M9")]);
    expect(r.calls.filter((c) => c.includes("DETAIL"))).toEqual([]);
    expect(Object.keys(out.state.done)).toEqual(["M1", "M2", "M3", "M4", "M5", "M6"]);
    expect(out.lines.some((l) => /^M[789]:/.test(l))).toBe(false);
    expect(out.stop).toEqual({ reason: "time budget", final: false });
  });

  it("(d) under a low-voltage stop or a not-sent stop nothing is kept (the rule as before)", async () => {
    const low = rig({ [VOLT_KEY]: (n) => volts(n === 1 ? 12.4 : 11.5) });
    const a = await sweepCall(low.deps, fresh(mods(7)), opts({ includeInfoMemory: true }));
    expect(a.state.done).toEqual({});
    const notSent = rig({ "M3:FS_LESEN": err("cable_not_found", "no cable") });
    const b = await sweepCall(notSent.deps, fresh(mods(3)), opts({ includeInfoMemory: true }));
    expect(b.state.done).toEqual({});
    expect(b.stop?.reason).toContain("cable_not_found");
  });
});

describe("isNoAnswer", () => {
  it("is true for IFH-0009 only", () => {
    expect(isNoAnswer(noAnswer())).toBe(true);
    expect(isNoAnswer(err("ediabas_error", "EDIABAS reported error 19"))).toBe(true);
    expect(isNoAnswer(err("ediabas_error", "EDIABAS reported error 16"))).toBe(false);
    expect(isNoAnswer(err("ediabas_error", "x", { errorCode: 19, errorText: "IFH-0009", resultsUnread: true }))).toBe(false);
    expect(isNoAnswer(err("job_timeout", "IFH-0009"))).toBe(false);
  });
});
