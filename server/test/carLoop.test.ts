import { describe, expect, it } from "vitest";
import type { JobResult } from "../src/apiTypes.js";
import { BridgeError, engineAnswerUnreadable } from "../src/errors.js";
import { createCarLoop, errorStop, guardedCarSend, modulesToRetry, type CarLoopDeps, type CarLoopOptions, type CarLoopPreflight } from "../src/carLoop.js";
import type { SweepState } from "../src/sweepState.js";

const T0 = Date.parse("2026-12-02T12:00:00Z");
const VOLT_KEY = "N62_TUE:STATUS_IBS_MESSWERTE";
const volts = (v: number): JobResult => ({ ecu: "N62_TUE", job: "STATUS_IBS_MESSWERTE", variant: null, jobStatus: "OKAY", sets: [{ STAT_UBATT_IBS_WERT: v, JOB_STATUS: "OKAY" }] });
const clear = async (): Promise<CarLoopPreflight> => ({ verdict: "clear", detail: "", variant: "" });

/** A fake car: the voltage answers `volt(n)`, anything else OKAY; each job advances the clock 1 s. `events` records pre-flights and sends in order. */
function rig(over: Partial<CarLoopDeps> & { volt?: (n: number) => JobResult | BridgeError; sessionAgoMs?: number } = {}, opts: Partial<CarLoopOptions> = {}) {
  const clock = { t: T0 };
  const events: string[] = [];
  let voltN = 0;
  const deps: CarLoopDeps = {
    runJob: async (req) => {
      const key = `${req.ecu}:${req.job}`;
      events.push(`send ${key}`);
      clock.t += 1000;
      if (key === VOLT_KEY) {
        const a = (over.volt ?? (() => volts(12.5)))(++voltN);
        if (a instanceof BridgeError) throw a;
        return a;
      }
      return { ecu: req.ecu, job: req.job, variant: null, jobStatus: "OKAY", sets: [{ JOB_STATUS: "OKAY" }] };
    },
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
  return { loop, clock, events };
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
    const direct = (req: { ecu: string; job: string }) => guardedCarSend({ preflight: deps.preflight, runJob: deps.runJob, check: loop.check, warn: () => {} }, req);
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
