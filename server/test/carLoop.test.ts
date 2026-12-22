import { describe, expect, it } from "vitest";
import type { BatchItem, JobResult } from "../src/apiTypes.js";
import { BridgeError, engineAnswerUnreadable, engineError } from "../src/errors.js";
import {
  createCarLoop as createCarLoopOf,
  errorStop,
  guardedCarSend,
  modulesToRetry,
  runModules as runModulesOf,
  startWithinSeconds,
  SWEEP_WORDS,
  type CarLoopOptions,
  type ModuleRunSpec,
} from "../src/carLoop.js";
import { StoppedAtWrite } from "../src/backend.js";
import type { SweepState } from "../src/sweepState.js";
import { batchFrom, loopDeps, withFinalCode, type FakePreflight as CarLoopPreflight, type LoopFakes as CarLoopDeps, type RunFakes as ModuleRunDeps } from "./fakeBatch.js";

const createCarLoop = (d: CarLoopDeps, ...rest: Parameters<typeof createCarLoopOf> extends [unknown, ...infer R] ? R : never) => {
  const deps = loopDeps(d);
  return { ...createCarLoopOf(deps, ...rest), car: deps.car };
};
const runModules = (d: ModuleRunDeps, ...rest: Parameters<typeof runModulesOf> extends [unknown, ...infer R] ? R : never) => withFinalCode(loopDeps(d), (deps) => runModulesOf(deps, ...rest));

const T0 = Date.parse("2026-12-02T12:00:00Z");
const VOLT_KEY = "N62_TUE:STATUS_IBS_MESSWERTE";
const volts = (v: number): JobResult => ({ ecu: "N62_TUE", job: "STATUS_IBS_MESSWERTE", variant: null, jobStatus: "OKAY", sets: [{ STAT_UBATT_IBS_WERT: v, JOB_STATUS: "OKAY" }] });
const clear = async (): Promise<CarLoopPreflight> => ({ verdict: "clear", detail: "", variant: "" });

/** A fake car: the voltage answers `volt(n)`, anything else OKAY; each job advances the clock 1 s. `events` records pre-flights and sends in order. */
function rig(over: Partial<CarLoopDeps> & { volt?: (n: number) => JobResult | BridgeError; sessionAgoMs?: number } = {}, opts: Partial<CarLoopOptions> = {}) {
  const clock = { t: T0 };
  const events: string[] = [];
  const requests: string[][] = [];
  let voltN = 0;
  const runJob: CarLoopDeps["runJob"] = async (req) => {
      const key = `${req.ecu}:${req.job}`;
      events.push(`send ${key}`);
      clock.t += 1000;
      if (key === VOLT_KEY) {
        const a = (over.volt ?? (() => volts(12.5)))(++voltN);
        if (a instanceof BridgeError) throw a;
        return a;
      }
      return { ecu: req.ecu, job: req.job, variant: null, jobStatus: "OKAY", sets: [{ JOB_STATUS: "OKAY" }] };
  };
  const deps: CarLoopDeps = {
    runJob,
    runJobs: batchFrom(runJob, () => clock.t, requests),
    allowed: () => null,
    preflight: async (q) => {
      events.push(`preflight ${q.ecu}:${q.job}`);
      return clear();
    },
    now: () => clock.t,
    sessionStartedAt: () => T0 - (over.sessionAgoMs ?? 60_000),
    stopBelowVolts: 11.8,
    ...over,
  };
  const loop = createCarLoop(deps, { budgetSeconds: 30, startedAt: T0, jobTimeoutSeconds: 10, sessionLimitMs: 10 * 60_000, ...opts });
  return { loop, clock, events, requests, deps };
}

describe("createCarLoop", () => {
  it("stops on the time budget before a request that would cross it", async () => {
    const r = rig();
    expect(r.loop.check()).toBeNull();
    r.clock.t = T0 + 21_000; // 21 s + 10 s worst case > 30 s
    const out = await r.loop.send({ ecu: "M1", job: "FS_LESEN" });
    expect(out).toMatchObject({ stop: { reason: "time budget", final: false, label: "budget" } });
    expect(r.events.filter((e) => e.startsWith("send"))).toEqual([]);
  });

  it("stops at the car-session limit", async () => {
    const r = rig({ sessionAgoMs: 9 * 60_000 + 51_000 });
    const out = await r.loop.send({ ecu: "M1", job: "FS_LESEN" });
    expect(out).toMatchObject({ stop: { reason: "car session at 10 min", final: false, label: "car session limit" } });
    expect(r.events.filter((e) => e.startsWith("send"))).toEqual([]);
  });

  it("counts the engine's break and ENDE graces against the car-session limit: 20 s left does not send a 10 s job", async () => {
    const r = rig({ sessionAgoMs: 9 * 60_000 + 40_000 });
    const out = await r.loop.send({ ecu: "M1", job: "FS_LESEN" });
    expect(out).toMatchObject({ stop: { reason: "car session at 10 min", final: false, label: "car session limit" } });
    expect(r.events.filter((e) => e.startsWith("send"))).toEqual([]);
  });

  it("runs the pre-flight before every send, and a would-latch job is not sent", async () => {
    const r = rig();
    await r.loop.send({ ecu: "M1", job: "FS_LESEN" });
    await r.loop.send({ ecu: "M1", job: "FS_LESEN_DETAIL", args: "1" });
    expect(await r.loop.gate(true, () => {})).toBeNull();
    expect(r.events).toEqual([
      "preflight M1:FS_LESEN",
      "send M1:FS_LESEN",
      "preflight M1:FS_LESEN_DETAIL",
      "send M1:FS_LESEN_DETAIL",
      `preflight ${VOLT_KEY}`,
      `send ${VOLT_KEY}`,
    ]);

    const latched = rig({ preflight: async (q) => (q.job === "FS_LESEN" ? { verdict: "would_latch", detail: "sends $31 30", variant: "M1" } : clear()) });
    expect(await latched.loop.send({ ecu: "M1", job: "FS_LESEN" })).toEqual({ latched: "sends $31 30" });
    expect(latched.events).toEqual([]);
    expect(latched.loop.reads).toEqual([]);
  });

  it("prints a pre-flight warning once per job", async () => {
    const r = rig({ preflight: async () => ({ verdict: "not_checked", detail: "x", variant: "M1", warning: "WARNING: pre-flight: M1 FS_LESEN_DETAIL" }) });
    await r.loop.send({ ecu: "M1", job: "FS_LESEN_DETAIL", args: "1" });
    await r.loop.send({ ecu: "m1", job: "fs_lesen_detail", args: "2" });
    expect(r.loop.lines).toEqual(["WARNING: pre-flight: M1 FS_LESEN_DETAIL"]);
    expect(r.loop.reads).toHaveLength(2);
  });

  it("the first gate throws when the voltage read fails; a final-class failure calls onFinal first", async () => {
    const r = rig({ volt: () => new BridgeError("cable_in_use", "INPA holds the cable") });
    const finals: string[] = [];
    await expect(r.loop.gate(true, (reason) => finals.push(reason))).rejects.toMatchObject({ code: "cable_in_use" });
    expect(finals).toHaveLength(1);
    expect(finals[0]).toContain("N62_TUE STATUS_IBS_MESSWERTE");
  });

  it("a later gate stops (does not throw) when the voltage read fails", async () => {
    const r = rig({ volt: () => new BridgeError("ediabas_error", "something") });
    const s = await r.loop.gate(false, () => {});
    expect(s).toMatchObject({ final: false, label: "stopped" });
    expect(s?.reason).toContain("failed");
  });

  it("the first gate below the stop voltage returns a non-final stop, as the sweep does today", async () => {
    const r = rig({ volt: () => volts(11.7) });
    const s = await r.loop.gate(true, () => {});
    expect(s).toMatchObject({ final: false, advice: "ignition off; resume another day or after charging." });
    expect(s?.reason).toContain("11.7 V is below 11.8 V");
    expect(r.loop.lines[0]).toMatch(/^Battery \(STAT_UBATT_IBS_WERT\): 11\.7 V at /);
  });

  it("a later gate below the stop voltage stops", async () => {
    const r = rig({ volt: (n) => volts(n === 1 ? 12.4 : 11.5) });
    expect(await r.loop.gate(true, () => {})).toBeNull();
    const s = await r.loop.gate(false, () => {});
    expect(s).toMatchObject({ final: false, label: "stopped" });
    expect(s?.reason).toContain("11.5 V");
    expect(r.loop.reads).toHaveLength(2);
  });

  it("the first gate throws job_would_latch when the voltage job would latch; nothing is sent", async () => {
    const r = rig({ preflight: async () => ({ verdict: "would_latch", detail: "sends $31", variant: "N62_TUE" }) });
    await expect(r.loop.gate(true, () => {})).rejects.toMatchObject({ code: "job_would_latch" });
    expect(r.events).toEqual([]);
  });
});

describe("guardedCarSend: one sequence for every car request (B18)", () => {
  /** The loop's own deps, kept for a direct guarded send beside the loop (as readOrderFirst's). */
  function twin(preflight: CarLoopDeps["preflight"]) {
    const clock = { t: T0 };
    const events: string[] = [];
    const deps: CarLoopDeps = {
      runJob: async (req) => {
        events.push(`send ${req.ecu}:${req.job}`);
        clock.t += 1000;
        return { ecu: req.ecu, job: req.job, variant: null, jobStatus: "OKAY", sets: [{ JOB_STATUS: "OKAY" }] };
      },
      runJobs: async () => {
        throw new Error("not used");
      },
      allowed: () => null,
      preflight: async (q) => {
        events.push(`preflight ${q.ecu}:${q.job}`);
        return preflight(q);
      },
      now: () => clock.t,
      sessionStartedAt: () => T0 - 60_000,
      stopBelowVolts: 11.8,
    };
    const loop = createCarLoop(deps, { budgetSeconds: 30, startedAt: T0, jobTimeoutSeconds: 10, sessionLimitMs: 10 * 60_000 });
    const direct = (req: { ecu: string; job: string }) => guardedCarSend({ car: loopDeps(deps).car, check: loop.check, warn: () => {}, timeoutSeconds: 10 }, req);
    return { loop, direct, clock, events };
  }

  it("a guard that changes mid-run stops both the loop's send and a direct guarded send; nothing more is sent", async () => {
    let latch = false;
    const r = twin(async (q) => (latch ? { verdict: "would_latch", detail: "sends $31 30", variant: q.ecu } : clear()));
    expect(await r.loop.send({ ecu: "M1", job: "FS_LESEN" })).toHaveProperty("result");
    expect(await r.direct({ ecu: "CAS", job: "C_FA_LESEN" })).toHaveProperty("result");
    latch = true;
    expect(await r.loop.send({ ecu: "M2", job: "FS_LESEN" })).toEqual({ latched: "sends $31 30" });
    expect(await r.direct({ ecu: "CAS", job: "C_FA_LESEN" })).toEqual({ latched: "sends $31 30" });
    expect(r.events).toEqual(["preflight M1:FS_LESEN", "send M1:FS_LESEN", "preflight CAS:C_FA_LESEN", "send CAS:C_FA_LESEN", "preflight M2:FS_LESEN", "preflight CAS:C_FA_LESEN"]);
  });

  it("the loop's check comes after the pre-flight and before the job, for both paths", async () => {
    const r = twin(clear);
    r.clock.t = T0 + 21_000;
    expect(await r.direct({ ecu: "CAS", job: "C_FA_LESEN" })).toMatchObject({ stop: { reason: "time budget" } });
    expect(await r.loop.send({ ecu: "M1", job: "FS_LESEN" })).toMatchObject({ stop: { reason: "time budget" } });
    expect(r.events).toEqual(["preflight CAS:C_FA_LESEN", "preflight M1:FS_LESEN"]);
  });
});

describe("errorStop on the native backend's codes", () => {
  const req = { ecu: "KGM_60", job: "FS_LESEN" };
  it("frame_refused is a final stop: the engine has latched, so nothing more can run", () => {
    expect(errorStop(new BridgeError("frame_refused", "refused"), req)).toMatchObject({ final: true });
  });
  it("an answer the Mac could not read is a final stop: the job ran and its result is lost", () => {
    for (const e of [engineAnswerUnreadable("job KGM_60 FS_LESEN"), engineAnswerUnreadable("jobs")]) {
      expect(errorStop(e, req)).toMatchObject({ final: true });
    }
  });
  for (const code of ["engine_unavailable", "gate_mismatch", "cable_unsupported", "cable_permission", "variant_changed"]) {
    it(`${code} stops without being final and leaves the module to do`, () => {
      const stop = errorStop(new BridgeError(code, "m"), req);
      expect(stop).toMatchObject({ final: false });
      expect(stop!.reason).toContain("it did not reach the car");
      expect(stop!.advice).toBe("deal with the cause (bridge_health), then call ediabas_sweep again.");
    });
  }
});

describe("modulesToRetry", () => {
  it("returns the silent modules owed a second try, each once, in list order", () => {
    const list = ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "m2"].map((ecu) => ({ ecu, why: ["always"] }));
    const state: SweepState = {
      startedAt: new Date(T0).toISOString(),
      list,
      sessions: [],
      previousSilent: ["m4"],
      done: {
        M1: { at: "x", outcome: "read" },
        M2: { at: "x", outcome: "silent", code: "ediabas_error" },
        M3: { at: "x", outcome: "silent", tries: 2 },
        M4: { at: "x", outcome: "silent" },
        M5: { at: "x", outcome: "silent" },
        M6: { at: "x", outcome: "error", code: "ediabas_error" },
        M7: { at: "x", outcome: "silent" },
      },
    };
    expect(modulesToRetry(state, [{ ecu: "m5" }]).map((m) => m.ecu)).toEqual(["M2", "M7"]);
    expect(modulesToRetry(state, [])).toEqual([list[1], list[4], list[6]]);
  });
});

describe("the car loop when the client cancels the call (B20)", () => {
  it("a cancel stops the loop before its next request, after the pre-flight; nothing is sent", async () => {
    const ac = new AbortController();
    const r = rig({ signal: ac.signal });
    expect(await r.loop.send({ ecu: "M1", job: "FS_LESEN" })).toHaveProperty("result");
    ac.abort();
    expect(await r.loop.send({ ecu: "M2", job: "FS_LESEN" })).toEqual({ stop: { reason: "the client cancelled this call", final: false, advice: "call ediabas_sweep again.", label: "cancelled" } });
    expect(r.events.filter((e) => e.startsWith("send"))).toEqual(["send M1:FS_LESEN"]);
  });
});

describe("startWithinSeconds (D3)", () => {
  const base = { startedAt: T0, budgetMs: 25_000, jobMs: 10_000, sessionStartedAt: T0 - 60_000, sessionLimitMs: 10 * 60_000, sessionJobMs: 30_000 };
  it("is the budget left before the last job's worst case: budget 25 s, 2 s used, job 10 s gives 13", () => {
    expect(startWithinSeconds(T0 + 2000, base)).toBe(13);
  });
  it("the car-session bound wins when it is smaller", () => {
    // 600 s - (555.5 s + 2 s) - 30 s = 12.5 s left under the session limit, against 13 s under the budget.
    expect(startWithinSeconds(T0 + 2000, { ...base, sessionStartedAt: T0 - 555_500 })).toBe(12);
  });
  it("is never under 1", () => {
    expect(startWithinSeconds(T0 + 20_000, base)).toBe(1);
    expect(startWithinSeconds(T0 + 15_500, base)).toBe(1);
  });
});

/** The start limit a request is written with. */
const within = (o: Parameters<CarLoopDeps["runJobs"]>[1]): number => {
  const a = o.atWrite();
  if ("stop" in a) throw new StoppedAtWrite(a.stop);
  return a.startWithinSeconds!;
};

describe("a request that waited behind another tool's is judged again as it is written", () => {
  const WAIT = 60_000;
  const budget = { stop: { reason: "time budget", final: false, advice: "call ediabas_sweep again.", label: "budget" } };

  it("a batch: past the budget it is not run, and the stop is the budget's; nothing is recorded as final", async () => {
    const r = rig();
    const inner = r.deps.runJobs;
    r.deps.runJobs = async (reqs, o) => ((r.clock.t += WAIT), inner(reqs, o));
    expect(await r.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }])).toEqual(budget);
    expect(r.requests).toEqual([]);
    expect(r.loop.car.finalCode()).toBeNull();
  });

  it("a single job: the same; the voltage gate gives the stop, first or later", async () => {
    const r = rig();
    const inner = r.deps.runJob;
    r.deps.runJob = async (req, atWrite) => {
      r.clock.t += WAIT;
      const a = atWrite();
      if ("stop" in a) throw new StoppedAtWrite(a.stop);
      return inner(req, atWrite);
    };
    expect(await r.loop.send({ ecu: "M1", job: "FS_LESEN" })).toEqual(budget);
    r.clock.t = T0;
    expect(await r.loop.gate(true, () => expect.unreachable())).toEqual(budget.stop);
    expect(r.events.filter((e) => e.startsWith("send"))).toEqual([]);
  });

  it("the car-session limit and a lapsed session stop it too", async () => {
    let start: number | null = T0 - 540_000;
    const r = rig({ sessionStartedAt: () => start }, { budgetSeconds: 300 });
    const inner = r.deps.runJobs;
    r.deps.runJobs = async (reqs, o) => ((r.clock.t += WAIT), inner(reqs, o));
    expect(await r.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }])).toMatchObject({ stop: { label: "car session limit" } });
    r.clock.t = T0;
    r.deps.runJobs = async (reqs, o) => ((start = null), inner(reqs, o));
    expect(await r.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }])).toMatchObject({ stop: { label: "no car session" } });
    expect(r.requests).toEqual([]);
  });

  it("a wait the budget still allows shortens the start limit", async () => {
    const seen: number[] = [];
    const r = rig();
    r.deps.runJobs = async (_reqs, o) => ((r.clock.t += 5000), seen.push(within(o)), [{ ok: true, result: volts(12), error: null }]);
    await r.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }]);
    expect(seen).toEqual([15]);
  });
});

describe("CarLoop.sendBatch", () => {
  const item = (code: string, message: string, details: unknown = null, text?: string): BatchItem => ({ ok: false, result: null, error: { code, message, details, ...(text === undefined ? {} : { text }) } });
  const okItem = (ecu: string): BatchItem => ({ ok: true, result: { ecu, job: "FS_LESEN", variant: null, jobStatus: "OKAY", sets: [] }, error: null });

  it("runs every item's pre-flight first, leaves a would-latch item out of the request, and passes D3's start limit", async () => {
    const seen: { reqs: string[]; within: number }[] = [];
    const r = rig({
      preflight: async (q) => (q.ecu === "M2" ? { verdict: "would_latch", detail: "sends $31 30", variant: "M2" } : clear()),
      runJobs: async (reqs, o) => {
        seen.push({ reqs: reqs.map((q) => q.ecu), within: within(o) });
        return reqs.map((q) => okItem(q.ecu));
      },
    });
    r.clock.t = T0 + 2000;
    const out = await r.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }, { ecu: "M2", job: "FS_LESEN" }, { ecu: "M3", job: "FS_LESEN" }]);
    // Budget 30 s, 2 s used, job 10 s: 18 s; the car session (60 s of 600 s, 30 s a job) leaves more.
    expect(seen).toEqual([{ reqs: ["M1", "M3"], within: 18 }]);
    expect(out).toMatchObject({ items: [{ result: { ecu: "M1" } }, { latched: "sends $31 30" }, { result: { ecu: "M3" } }] });
    expect(r.loop.reads.map((x) => x.ecu)).toEqual(["M1", "M3"]);
  });

  it("with every item latched, sends nothing and returns the items", async () => {
    let sent = 0;
    const r = rig({ preflight: async () => ({ verdict: "would_latch", detail: "x", variant: "" }), runJobs: async () => (sent++, []) });
    r.clock.t = T0 + 29_000; // past the budget: the check is not reached either
    expect(await r.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }])).toEqual({ items: [{ latched: "x" }] });
    expect(sent).toBe(0);
  });

  it("reads the car session's start once as it is written: a session that lapses just after still gives the request a start limit", async () => {
    const seen: number[] = [];
    let n = 0;
    const r = rig({
      // The check before the request and the one as it is written get the session's start, any later read none (it lapsed).
      sessionStartedAt: () => (++n <= 2 ? T0 - 60_000 : null),
      runJobs: async (reqs, o) => (seen.push(within(o)), reqs.map((q) => okItem(q.ecu))),
    });
    r.clock.t = T0 + 2000;
    const out = await r.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }]);
    expect(seen).toEqual([18]);
    expect(out).toMatchObject({ items: [{ result: { ecu: "M1" } }] });
  });

  it("a session that has lapsed when the batch is due is check()'s no-session stop; nothing is sent", async () => {
    let sent = 0;
    const r = rig({ sessionStartedAt: () => null, runJobs: async () => (sent++, []) });
    expect(await r.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }])).toMatchObject({ stop: { label: "no car session", final: false } });
    expect(sent).toBe(0);
  });

  it("check()'s stop sends nothing", async () => {
    const r = rig();
    r.clock.t = T0 + 21_000;
    expect(await r.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }])).toMatchObject({ stop: { reason: "time budget", final: false } });
    expect(r.requests).toEqual([]);
    expect(r.events).toEqual(["preflight M1:FS_LESEN"]);
  });

  it("a thrown cancelled is the cancel stop; another whole-request failure is its error, a final one recorded", async () => {
    const cancelled = rig({ runJobs: async () => Promise.reject(new BridgeError("cancelled", "the client cancelled")) });
    expect(await cancelled.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }])).toEqual({ stop: { reason: "the client cancelled this call", final: false, advice: "call ediabas_sweep again.", label: "cancelled" } });
    expect(cancelled.loop.car.finalCode()).toBeNull();

    const refused = rig({ runJobs: async () => Promise.reject(new BridgeError("frame_refused", "refused")) });
    expect(await refused.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }])).toMatchObject({ error: { code: "frame_refused" } });
    expect(refused.loop.car.finalCode()).toBe("frame_refused");
  });

  it("an item error becomes a BridgeError with its code, message (the worded text when there is one) and details; not_run becomes notRun", async () => {
    const details = { errorCode: 16, errorText: "IFH-0006" };
    const r = rig({ runJobs: async () => [item("ediabas_error", "m", details), item("cable_not_found", "raw", null, "worded"), item("not_run", "the start limit passed"), item("job_timeout", "timed out")] });
    const out = await r.loop.sendBatch(["M1", "M2", "M3", "M4"].map((ecu) => ({ ecu, job: "FS_LESEN" })));
    if (!("items" in out)) throw new Error("expected items");
    const [a, b, c, d] = out.items;
    expect(a).toHaveProperty("error");
    if (!a || !("error" in a)) throw new Error("expected an error");
    expect(a.error).toBeInstanceOf(BridgeError);
    expect(a.error).toMatchObject({ code: "ediabas_error", message: "m", details });
    expect(b).toMatchObject({ error: { code: "cable_not_found", message: "worded" } });
    expect(c).toEqual({ notRun: "the start limit passed" });
    expect(d).toMatchObject({ error: { code: "job_timeout" } });
    expect(r.loop.car.finalCode()).toBe("job_timeout");
  });

  it("an item error carries the rule a single job's error has", async () => {
    const r = rig({ runJobs: async () => [item("job_not_allowed", "refused", { rule: "deny.x" })] });
    const out = await r.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }]);
    if (!("items" in out)) throw new Error("expected items");
    const a = out.items[0];
    if (!a || !("error" in a)) throw new Error("expected an error");
    expect(a.error.rule).toBe(engineError("job_not_allowed", "refused", { rule: "deny.x" }, true).rule);
    expect(a.error.rule).toBe("deny.x");
  });

  it("an answer with a different number of items is ediabas_request_lost, final", async () => {
    const r = rig({ runJobs: async () => [okItem("M1")] });
    expect(await r.loop.sendBatch([{ ecu: "M1", job: "FS_LESEN" }, { ecu: "M2", job: "FS_LESEN" }])).toMatchObject({ error: { code: "ediabas_request_lost" } });
    expect(r.loop.car.finalCode()).toBe("ediabas_request_lost");
  });
});

describe("runModules sends each group as one jobs request (D1, D2, D4, D5)", () => {
  type Answer = JobResult | BridgeError;
  const read = (ecu: string): JobResult => ({ ecu, job: "FS_LESEN", variant: null, jobStatus: "OKAY", sets: [{ JOB_STATUS: "OKAY" }] });
  const noAnswer = () => {
    const e = new BridgeError("ediabas_error", "EDIABAS reported error 19");
    e.details = { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" };
    return e;
  };
  const mods = (n: number) => Array.from({ length: n }, (_, i) => ({ ecu: `M${i + 1}`, why: ["always"] }));
  const fresh = (n: number, over: Partial<SweepState> = {}): SweepState => ({ startedAt: new Date(T0).toISOString(), list: mods(n), sessions: [], done: {}, previousSilent: [], ...over });
  const ms = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `M${from + i}:FS_LESEN`);

  /** A fake car as sweep.test.ts's: `answers` by `ECU:JOB` (a function gets the call count); each job takes 1 s. `singles`: the requests of their own. */
  function modRig(answers: Record<string, Answer | ((n: number) => Answer)> = {}, over: Partial<ModuleRunDeps> = {}) {
    const clock = { t: T0 };
    const calls: string[] = [];
    const singles: string[] = [];
    const requests: string[][] = [];
    const runJob = async (req: { ecu: string; job: string }): Promise<JobResult> => {
      const key = `${req.ecu}:${req.job}`;
      calls.push(key);
      clock.t += 1000;
      const a = answers[key];
      const ans = typeof a === "function" ? a(calls.filter((c) => c === key).length) : a;
      if (ans instanceof BridgeError) throw ans;
      if (ans) return ans;
      return key === VOLT_KEY ? volts(12.5) : read(req.ecu);
    };
    const deps: ModuleRunDeps = {
      runJob: async (req) => (singles.push(`${req.ecu}:${req.job}`), runJob(req)),
      runJobs: batchFrom(runJob, () => clock.t, requests),
      allowed: () => null,
      preflight: async () => clear(),
      now: () => clock.t,
      sessionStartedAt: () => T0 - 60_000,
      sessionStart: () => new Date(T0 - 60_000).toISOString(),
      store: { save: () => true },
      expectedSilent: [],
      stopBelowVolts: 11.8,
      ...over,
    };
    return { deps, calls, singles, requests, clock };
  }
  /** A sweep-like spec whose read sends one more job (EXTRA) through the loop, as the sweep's IS_LESEN does. */
  const spec = (over: Partial<ModuleRunSpec> = {}): ModuleRunSpec => ({
    words: SWEEP_WORDS,
    job: "FS_LESEN",
    budgetSeconds: 30,
    jobTimeoutSeconds: 10,
    sessionLimitMs: 10 * 60_000,
    noAnswerText: "silent (no answer)",
    noJobText: "no FS_LESEN job",
    onRead: async () => ({ text: "read", mark: {} }),
    progress: (done, total) => `Swept ${done} of ${total} (${total - done} left).`,
    finishedLine: "Sweep finished: every module on the list is done.",
    ...over,
  });
  const extraRead: ModuleRunSpec["onRead"] = async (ecu, _r, ctx) => {
    const out = await ctx.loop.send({ ecu, job: "EXTRA" });
    if ("stop" in out) ctx.stop = out.stop;
    return { text: "stop" in out ? `read; extra not read (${out.stop.label})` : "read; extra read", mark: {} };
  };

  it("(a) 14 modules: the first gate alone, then requests of 6, 6 and 2 modules, the first two ending with the voltage item", async () => {
    const r = modRig();
    const out = await runModules(r.deps, fresh(14), spec());
    expect(r.singles).toEqual([VOLT_KEY]);
    expect(r.requests).toEqual([[...ms(1, 6), VOLT_KEY], [...ms(7, 12), VOLT_KEY], ms(13, 14)]);
    expect(out.finished).toBe(true);
    expect(Object.keys(out.state.done)).toHaveLength(14);
    expect(out.lines.filter((l) => l.startsWith("Battery (STAT_UBATT_IBS_WERT): 12.5 V at "))).toHaveLength(3);
    expect(out.lines.slice(-2)).toEqual(["Swept 14 of 14 (0 left).", "Sweep finished: every module on the list is done."]);
  });

  it("(b) a silent group whose items past the start limit are not run: those stay to do, the stop is the time budget, not final", async () => {
    const r = modRig({}, {
      runJobs: async (reqs) => {
        r.requests.push(reqs.map((q) => `${q.ecu}:${q.job}`));
        return reqs.map((_q, i): BatchItem =>
          i < 2
            ? { ok: false, result: null, error: { code: "ediabas_error", message: "EDIABAS reported error 19", details: { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" } } }
            : { ok: false, result: null, error: { code: "not_run", message: "not started before the request's start limit", details: null } },
        );
      },
    });
    const out = await runModules(r.deps, fresh(6), spec());
    expect(r.requests).toEqual([ms(1, 6)]);
    expect(out.state.done.M1).toMatchObject({ outcome: "silent" });
    expect(out.state.done.M2).toMatchObject({ outcome: "silent" });
    for (const m of ["M3", "M4", "M5", "M6"]) expect(out.state.done[m]).toBeUndefined();
    expect(out.stop).toEqual({ reason: "time budget", final: false });
    expect(out.state.stopped).toMatchObject({ reason: "time budget", final: false });
    expect(out.lines).toContain("M1: silent (no answer)");
    expect(out.lines.slice(-3)).toEqual(["Swept 2 of 6 (4 left).", "Second try owed: M1, M2.", "Stopped: time budget — call ediabas_sweep again."]);
  });

  it("(b) items past the start limit, by the engine's clock: the modules started are kept", async () => {
    // 5 s a job, budget 25 s: the gate ends at 5 s, so items may start before 5 + 10 s (25 - 5 - 10;
    // the engine turns an item down once the limit is reached, >=).
    const slow = modRig();
    const step5 = async (req: { ecu: string; job: string }): Promise<JobResult> => {
      slow.clock.t += 5000;
      slow.calls.push(`${req.ecu}:${req.job}`);
      return req.job === "STATUS_IBS_MESSWERTE" ? volts(12.5) : read(req.ecu);
    };
    slow.deps.runJob = step5;
    slow.deps.runJobs = batchFrom(step5, () => slow.clock.t, slow.requests);
    const out = await runModules(slow.deps, fresh(8), spec({ budgetSeconds: 25 }));
    expect(slow.requests).toEqual([[...ms(1, 6), VOLT_KEY]]);
    expect(slow.calls).toEqual([VOLT_KEY, ...ms(1, 2)]);
    expect(Object.keys(out.state.done)).toEqual(["M1", "M2"]);
    expect(out.stop).toEqual({ reason: "time budget", final: false });
  });

  it("(c) a low reading in a batch's voltage item: modules whose reads want more stay to do, nothing more is sent", async () => {
    const r = modRig({ [VOLT_KEY]: (n) => volts(n === 1 ? 12.4 : 11.5) });
    const out = await runModules(r.deps, fresh(8), spec({ onRead: extraRead }));
    expect(r.singles).toEqual([VOLT_KEY]);
    expect(r.requests).toEqual([[...ms(1, 6), VOLT_KEY]]);
    expect(r.calls.filter((c) => c.endsWith(":EXTRA"))).toEqual([]);
    expect(out.state.done).toEqual({});
    expect(out.lines.some((l) => /^M\d:/.test(l))).toBe(false);
    expect(out.stop?.reason).toContain("battery.sweepStopBelowVolts");
  });

  it("(c) a low reading in a batch's voltage item: the group's six modules, needing nothing more, are marked; the stop names battery.sweepStopBelowVolts", async () => {
    const r = modRig({ [VOLT_KEY]: (n) => volts(n === 1 ? 12.4 : 11.5) });
    const out = await runModules(r.deps, fresh(8), spec());
    expect(r.singles).toEqual([VOLT_KEY]);
    expect(r.requests).toEqual([[...ms(1, 6), VOLT_KEY]]);
    expect(Object.keys(out.state.done)).toEqual(["M1", "M2", "M3", "M4", "M5", "M6"]);
    expect(out.lines).toContain("M1: read");
    expect(out.stop?.final).toBe(false);
    expect(out.stop?.reason).toContain("battery.sweepStopBelowVolts");
    expect(out.lines.at(-1)).toBe("Stopped: battery 11.5 V is below 11.8 V (battery.sweepStopBelowVolts) — ignition off; resume another day or after charging.");
  });

  it("(c) a voltage item that fails or has no reading stops the same way: modules marked, nothing more sent", async () => {
    const failing = modRig({ [VOLT_KEY]: (n) => (n === 1 ? volts(12.4) : new BridgeError("ediabas_error", "boom")) });
    const a = await runModules(failing.deps, fresh(8), spec());
    expect(failing.requests).toHaveLength(1);
    expect(Object.keys(a.state.done)).toHaveLength(6);
    expect(a.stop).toMatchObject({ final: false });
    expect(a.stop?.reason).toContain("failed");

    const empty = modRig({ [VOLT_KEY]: (n) => (n === 1 ? volts(12.4) : { ecu: "N62_TUE", job: "STATUS_IBS_MESSWERTE", variant: null, jobStatus: "OKAY", sets: [{}] }) });
    const b = await runModules(empty.deps, fresh(8), spec());
    expect(empty.requests).toHaveLength(1);
    expect(Object.keys(b.state.done)).toHaveLength(6);
    expect(b.stop?.reason).toContain("gave no STAT_UBATT_IBS_WERT");
    expect([...failing.calls, ...empty.calls].filter((c) => c.endsWith(":EXTRA"))).toEqual([]);
  });

  it("(c) a voltage read the policy refuses is left out of the request and stops after it, as the later gate does", async () => {
    let gates = 0;
    const r = modRig({}, { allowed: (q) => (q.job === "STATUS_IBS_MESSWERTE" && ++gates > 1 ? "R9" : null) });
    const out = await runModules(r.deps, fresh(8), spec());
    expect(r.requests).toEqual([ms(1, 6)]);
    expect(Object.keys(out.state.done)).toHaveLength(6);
    expect(out.stop).toMatchObject({ final: false });
    expect(out.stop?.reason).toContain("R9");
  });

  it("(d) a batch refused whole by the frame gate: final stop, no module of the group marked, the final code set", async () => {
    let sent = 0;
    const r = modRig({}, { runJobs: async () => (sent++, Promise.reject(new BridgeError("frame_refused", "the engine's frame gate refused a telegram"))) });
    const out = await runModules(r.deps, fresh(8), spec());
    expect(sent).toBe(1);
    expect(out.state.done).toEqual({});
    expect(out.stop?.final).toBe(true);
    expect(out.stop?.reason).toContain("(M1, M2, M3, M4, M5, M6 FS_LESEN)");
    expect(out.state.stopped).toMatchObject({ final: true });
    expect(out.finalCode).toBe("frame_refused");
    expect(out.lines.at(-1)).toContain("final: the sweep must be restarted (restart: true) once the cause is dealt with.");
  });

  it("(d) a lost batch is final the same way; a not-sent one stops, not final, nothing marked", async () => {
    const lost = modRig({}, { runJobs: async () => Promise.reject(new BridgeError("ediabas_request_lost", "lost")) });
    const a = await runModules(lost.deps, fresh(3), spec());
    expect(a.state.done).toEqual({});
    expect(a.stop?.final).toBe(true);
    expect(a.finalCode).toBe("ediabas_request_lost");

    const busy = modRig({}, { runJobs: async () => Promise.reject(new BridgeError("ediabas_busy", "busy")) });
    const b = await runModules(busy.deps, fresh(3), spec());
    expect(b.state.done).toEqual({});
    expect(b.stop?.final).toBe(false);
    expect(b.stop?.reason).toContain("it did not reach the car");
    expect(b.finalCode).toBeNull();
  });

  it("(e) an engine that does not know startWithinSeconds answers bad_request: one request, no module marked, a final stop that names the parameter", async () => {
    let sent = 0;
    // What the client makes of the engine's answer (ediabasd/src/service/request.zig, an unknown key of a jobs body).
    const old = () => engineError("bad_request", "Unknown property 'startWithinSeconds'.", { parameter: "startWithinSeconds" });
    const r = modRig({}, { runJobs: async () => (sent++, Promise.reject(old())) });
    const out = await runModules(r.deps, fresh(8), spec());
    expect(sent).toBe(1);
    expect(r.singles).toEqual([VOLT_KEY]);
    expect(out.state.done).toEqual({});
    const reason = `[bad_request] The engine rejected the request as malformed (parameter startWithinSeconds). The engine said: "Unknown property 'startWithinSeconds'.". Check the arguments. (M1, M2, M3, M4, M5, M6 FS_LESEN)`;
    expect(out.stop).toEqual({ reason, final: true });
    expect(out.state.stopped).toMatchObject({ reason, final: true });
    expect(out.lines.at(-1)).toBe(`Stopped: ${reason} — final: the engine may be older than this server: update both together, then call ediabas_sweep with restart: true.`);
    expect(out.finalCode).toBe("bad_request");
    expect(out.finished).toBe(false);
  });

  it("a held read that only asks check() counts as asking to send: it is set aside", async () => {
    const checking: ModuleRunSpec["onRead"] = async (_ecu, _r, ctx) => {
      const s = ctx.loop.check();
      return { text: s === null ? "read; checked" : `read; not checked (${s.label})`, mark: {} };
    };
    // M2's item forces a not-sent stop: M1 and M3 are handled held.
    const r = modRig({ "M2:FS_LESEN": new BridgeError("cable_not_found", "no cable") });
    const out = await runModules(r.deps, fresh(3), spec({ onRead: checking }));
    expect(out.state.done).toEqual({});
    expect(out.lines.some((l) => /^M\d:/.test(l))).toBe(false);
  });

  it("(e) one item's own bad_request is unchanged: that module is marked error and the loop goes on", async () => {
    const r = modRig({ "M2:FS_LESEN": new BridgeError("bad_request", "bad argument") });
    const out = await runModules(r.deps, fresh(3), spec());
    expect(out.state.done.M2).toMatchObject({ outcome: "error", code: "bad_request" });
    expect(out.finished).toBe(true);
    expect(out.finalCode).toBeNull();
  });

  it("(f) a module silent in its group gets its second try in a later request; one silent in the run this one replaced gets none", async () => {
    const r = modRig({ "M2:FS_LESEN": (n) => (n === 1 ? noAnswer() : read("M2")) });
    const out = await runModules(r.deps, fresh(3), spec());
    expect(r.requests).toEqual([ms(1, 3), ["M2:FS_LESEN"]]);
    expect(out.lines).toContain("M2: silent (no answer)");
    expect(out.lines).toContain("M2: second try: read");
    expect(out.state.done.M2).toMatchObject({ outcome: "read", tries: 2 });

    const replaced = modRig({ "M2:FS_LESEN": noAnswer() });
    const res = await runModules(replaced.deps, fresh(3, { previousSilent: ["M2"] }), spec());
    expect(replaced.requests).toEqual([["M1:FS_LESEN", "M3:FS_LESEN", "M2:FS_LESEN"]]);
    expect(res.state.done.M2!.tries).toBeUndefined();
    expect(res.finished).toBe(true);
  });

  it("(f) a second try already owed when a group is composed puts the voltage item on that group", async () => {
    const state = fresh(3, { done: { M3: { at: "x", outcome: "silent", code: "ediabas_error" } } });
    const r = modRig();
    await runModules(r.deps, state, spec());
    expect(r.requests).toEqual([[...ms(1, 2), VOLT_KEY], ["M3:FS_LESEN"]]);
  });

  it("(g) an item job_timeout: that module error, the stop final; a module after it already read is kept", async () => {
    // Built by hand: the engine answers a later item after a job_timeout when the timed-out job
    // stopped after its break (the fake, batchFrom, takes every job_timeout as one that did not, and
    // answers the rest not_run).
    const r = modRig();
    const runJobs: ModuleRunDeps["runJobs"] = async (reqs) => (
      r.requests.push(reqs.map((q) => `${q.ecu}:${q.job}`)),
      reqs.map((q) => (q.ecu === "M2" ? { ok: false, result: null, error: { code: "job_timeout", message: "timed out", details: null } } : { ok: true, result: read(q.ecu), error: null }))
    );
    const out = await runModules({ ...r.deps, runJobs }, fresh(3), spec());
    expect(r.requests).toEqual([ms(1, 3)]);
    expect(out.state.done.M1).toMatchObject({ outcome: "read" });
    expect(out.state.done.M2).toMatchObject({ outcome: "error", code: "job_timeout" });
    expect(out.state.done.M3).toMatchObject({ outcome: "read" });
    expect(out.stop?.final).toBe(true);
    expect(out.finalCode).toBe("job_timeout");
  });

  it("(g) an item job_timeout as from a job that did not stop: the items after it come back not_run and stay to do", async () => {
    const r = modRig({ "M2:FS_LESEN": new BridgeError("job_timeout", "timed out") });
    const out = await runModules(r.deps, fresh(3), spec());
    expect(r.requests).toEqual([ms(1, 3)]);
    expect(r.calls).toEqual([VOLT_KEY, "M1:FS_LESEN", "M2:FS_LESEN"]);
    expect(out.state.done.M1).toMatchObject({ outcome: "read" });
    expect(out.state.done.M2).toMatchObject({ outcome: "error", code: "job_timeout" });
    expect(out.state.done.M3).toBeUndefined();
    expect(out.stop?.final).toBe(true);
  });

  it("(g) a final item later in the request makes the stop final even after an earlier not-sent one", async () => {
    const r = modRig({ "M1:FS_LESEN": new BridgeError("cable_not_found", "no cable"), "M3:FS_LESEN": new BridgeError("job_timeout", "timed out") });
    const out = await runModules(r.deps, fresh(3), spec());
    expect(out.stop?.final).toBe(true);
    expect(out.stop?.reason).toContain("job_timeout");
    expect(out.state.done.M1).toBeUndefined();
    expect(out.finalCode).toBe("job_timeout");
  });

  it("after a stop, a later module whose read asks to send in any way (send, sendBatch, gate) is left to do; one that asks nothing is kept", async () => {
    const r = modRig({ "M1:FS_LESEN": new BridgeError("cable_not_found", "no cable") });
    const asks: Record<string, (ctx: Parameters<ModuleRunSpec["onRead"]>[2]) => Promise<unknown>> = {
      M2: (ctx) => ctx.loop.send({ ecu: "M2", job: "EXTRA" }),
      M3: (ctx) => ctx.loop.sendBatch([{ ecu: "M3", job: "EXTRA" }]),
      M4: (ctx) => ctx.loop.gate(false, () => {}),
    };
    const out = await runModules(
      r.deps,
      fresh(5),
      spec({
        onRead: async (ecu, _r, ctx) => {
          await asks[ecu]?.(ctx);
          // A stop set while held is not the request's stop.
          ctx.stop = { reason: "ignored", final: true, advice: "x", label: "x" };
          return { text: "read", mark: {} };
        },
      }),
    );
    expect(r.requests).toEqual([ms(1, 5)]);
    expect(r.calls.filter((c) => c.endsWith(":EXTRA"))).toEqual([]);
    expect(r.singles).toEqual([VOLT_KEY]);
    for (const m of ["M1", "M2", "M3", "M4"]) expect(out.state.done[m]).toBeUndefined();
    expect(out.lines.some((l) => /^M[234]:/.test(l))).toBe(false);
    expect(out.state.done.M5).toMatchObject({ outcome: "read" });
    expect(out.lines).toContain("M5: read");
    expect(out.stop?.final).toBe(false);
    expect(out.stop?.reason).toContain("cable_not_found");
  });

  it("(e) a module left out of a batch that fails whole (an engine error) as would-latch keeps its own job_would_latch mark and line", async () => {
    const r = modRig({}, {
      preflight: async (q) => (q.ecu === "M2" ? { verdict: "would_latch", detail: "sends $31 30", variant: "M2" } : clear()),
      runJobs: async () => Promise.reject(new BridgeError("ediabas_error", "EDIABAS reported error 16")),
    });
    const out = await runModules(r.deps, fresh(3), spec());
    expect(out.state.done.M2).toMatchObject({ outcome: "error", code: "job_would_latch" });
    expect(out.lines).toContain("M2: [job_would_latch] sends $31 30");
    expect(out.lines).toContain("M1, M3: [ediabas_error] EDIABAS reported error 16");
    expect(out.state.done.M1).toMatchObject({ outcome: "error", code: "ediabas_error" });
    expect(out.state.done.M3).toMatchObject({ outcome: "error", code: "ediabas_error" });
  });

  it("(h) a cancel between two requests: the second is not sent", async () => {
    const ac = new AbortController();
    const requests: string[][] = [];
    const r = modRig({}, { signal: ac.signal });
    const inner = r.deps.runJobs;
    r.deps.runJobs = async (reqs, o) => {
      requests.push(reqs.map((q) => q.ecu));
      const items = await inner(reqs, o);
      ac.abort();
      return items;
    };
    const out = await runModules(r.deps, fresh(8), spec());
    expect(requests).toEqual([["M1", "M2", "M3", "M4", "M5", "M6", "N62_TUE"]]);
    expect(Object.keys(out.state.done)).toHaveLength(6);
    expect(out.stop).toEqual({ reason: "the client cancelled this call", final: false });
  });
});
