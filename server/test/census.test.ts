import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { JobResult } from "../src/apiTypes.js";
import { CensusStore, censusCall as censusCallOf, censusRecord, formatCensus, identFields, sweepCensusRecord, type CensusRecord } from "../src/census.js";
import { BridgeError } from "../src/errors.js";
import { sweepCall as sweepCallOf } from "../src/sweep.js";
import type { SweepState } from "../src/sweepState.js";
import { batchFrom, loopDeps, type RunFakes } from "./fakeBatch.js";

const censusCall = (d: RunFakes, ...rest: Parameters<typeof censusCallOf> extends [unknown, ...infer R] ? R : never) => censusCallOf(loopDeps(d), ...rest);
const sweepCall = (d: RunFakes, ...rest: Parameters<typeof sweepCallOf> extends [unknown, ...infer R] ? R : never) => sweepCallOf(loopDeps(d), ...rest);

const T0 = Date.parse("2026-12-02T12:00:00Z");
const VOLT_KEY = "N62_TUE:STATUS_IBS_MESSWERTE";

type Answer = JobResult | BridgeError;

const result = (ecu: string, job: string, sets: Record<string, unknown>[], jobStatus = "OKAY", variant: string | null = null): JobResult => ({ ecu, job, variant, jobStatus, sets });
const volts = (v: number): JobResult => result("N62_TUE", "STATUS_IBS_MESSWERTE", [{ STAT_UBATT_IBS_WERT: v, JOB_STATUS: "OKAY" }]);
const ident = (ecu: string, f: Record<string, unknown> = {}): JobResult => result(ecu, "IDENT", [{ ID_BMW_NR: "7188110", ID_HW_NR: "01", JOB_STATUS: "OKAY", ...f }], "OKAY", ecu);
function err(code: string, message: string, details?: unknown): BridgeError {
  const e = new BridgeError(code, message);
  e.details = details;
  return e;
}
const noAnswer = () => err("ediabas_error", "EDIABAS reported error 19", { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" });
const mods = (n: number) => Array.from({ length: n }, (_, i) => ({ ecu: `M${i + 1}`, why: ["always"] }));
const fresh = (list = mods(3), over: Partial<SweepState> = {}): SweepState => ({ startedAt: new Date(T0).toISOString(), list, sessions: [], done: {}, previousSilent: [], ...over });

function rig(answers: Record<string, Answer | ((n: number) => Answer)> = {}, over: Partial<RunFakes> & { step?: number; sessionAgoMs?: number | null } = {}) {
  const clock = { t: T0 };
  const calls: string[] = [];
  const requests: string[][] = [];
  const saves: SweepState[] = [];
  const step = over.step ?? 1000;
  const sessionStart = over.sessionAgoMs === null ? null : T0 - (over.sessionAgoMs ?? 60_000);
  const runJob: RunFakes["runJob"] = async (req) => {
      const key = `${req.ecu}:${req.job}`;
      calls.push(key);
      clock.t += step;
      const n = calls.filter((c) => c === key).length;
      const a = answers[key];
      const ans = typeof a === "function" ? a(n) : a;
      if (ans instanceof BridgeError) throw ans;
      if (ans) return ans;
      if (key === VOLT_KEY) return volts(12.5);
      return ident(req.ecu);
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

describe("censusCall", () => {
  it("sends nothing while the car sleeps (no car session)", async () => {
    const r = rig({}, { sessionAgoMs: null });
    const p = censusCall(r.deps, fresh(), { budgetSeconds: 30 });
    await expect(p).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(p).rejects.toThrow(/^The census starts only during a car session.*ediabas_census/);
    expect(r.calls).toEqual([]);
  });

  it("reads the voltage before the first IDENT; a low battery stops before any module is sent", async () => {
    const r = rig({ [VOLT_KEY]: volts(11.6) });
    const out = await censusCall(r.deps, fresh(), { budgetSeconds: 30 });
    expect(r.calls).toEqual([VOLT_KEY]);
    expect(out.finished).toBe(false);
    expect(out.lines.at(-1)).toMatch(/^Stopped: battery 11\.6 V is below 11\.8 V/);
  });

  it("a refused first voltage read names the census, nothing sent", async () => {
    const r = rig({}, { allowed: (q) => (q.job === "STATUS_IBS_MESSWERTE" ? "deny.x" : null) });
    await expect(censusCall(r.deps, fresh(), { budgetSeconds: 30 })).rejects.toThrow(/^The census did not start: /);
    expect(r.calls).toEqual([]);
  });

  it("runs IDENT only, one per module, and keeps every ID_* result as text", async () => {
    const r = rig({ "M2:IDENT": ident("M2", { ID_SW_NR_MCV: 12, OTHER: "x", ID_DATUM_KW: 23 }) });
    const out = await censusCall(r.deps, fresh(), { budgetSeconds: 30 });
    expect(r.calls).toEqual([VOLT_KEY, "M1:IDENT", "M2:IDENT", "M3:IDENT"]);
    expect(out.finished).toBe(true);
    expect(out.state.done.M2).toMatchObject({ outcome: "read", variant: "M2", fields: { ID_BMW_NR: "7188110", ID_HW_NR: "01", ID_SW_NR_MCV: "12", ID_DATUM_KW: "23" } });
    expect(out.state.done.M2!.fields).not.toHaveProperty("OTHER");
    expect(out.lines).toContain("Census: 3 of 3 (0 left).");
    expect(out.lines.at(-1)).toBe("Census finished: every module on the list is done.");
  });

  it("census: a would-latch IDENT is not sent, marks the module error, and the census continues", async () => {
    const r = rig({}, { preflight: async (q) => (q.ecu === "M2" && q.job === "IDENT" ? { verdict: "would_latch", detail: "sends $31 30 (X); the telegram gate refuses it", variant: "M2" } : { verdict: "clear", detail: "", variant: "" }) });
    const out = await censusCall(r.deps, fresh(), { budgetSeconds: 30 });
    expect(r.calls).toEqual([VOLT_KEY, "M1:IDENT", "M3:IDENT"]);
    expect(out.state.done.M2).toMatchObject({ outcome: "error", code: "job_would_latch" });
    expect(out.lines).toContain("M2: [job_would_latch] sends $31 30 (X); the telegram gate refuses it");
    expect(out.finished).toBe(true);
  });

  it("IFH-0009 is no answer, and the census goes on", async () => {
    const r = rig({ "M1:IDENT": noAnswer() });
    const out = await censusCall(r.deps, fresh(), { budgetSeconds: 30 });
    expect(out.lines).toContain("M1: no answer");
    expect(out.state.done.M1).toMatchObject({ outcome: "silent" });
    expect(r.calls).toContain("M3:IDENT");
  });

  it("a module silent on IDENT once, then answering on its second try, ends read with tries 2", async () => {
    const r = rig({ "M2:IDENT": (n) => (n === 1 ? noAnswer() : ident("M2")) });
    const out = await censusCall(r.deps, fresh(), { budgetSeconds: 30 });
    expect(r.calls).toEqual([VOLT_KEY, "M1:IDENT", "M2:IDENT", "M3:IDENT", "M2:IDENT"]);
    expect(out.lines).toContain("M2: no answer");
    expect(out.lines).toContain("M2: second try: answered, ID_BMW_NR 7188110");
    expect(out.state.done.M2).toMatchObject({ outcome: "read", tries: 2, variant: "M2", fields: { ID_BMW_NR: "7188110" } });
    expect(out.finished).toBe(true);
  });

  it("a module whose SGBD has no IDENT is marked no_job, not error, and the census goes on", async () => {
    const r = rig({ "M2:IDENT": err("ediabas_error", "EDIABAS reported error 98", { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" }) });
    const out = await censusCall(r.deps, fresh(), { budgetSeconds: 30 });
    expect(out.lines).toContain("M2: no IDENT job in the SGBD");
    expect(out.state.done.M2).toMatchObject({ outcome: "no_job", code: "ediabas_error" });
    expect(r.calls).toContain("M3:IDENT");
    expect(out.finished).toBe(true);
    expect(censusRecord(out.state).M2).toMatchObject({ error: "no IDENT job in the SGBD" });
  });

  it("skips expectedSilent modules and policy-refused IDENT without sending", async () => {
    const r = rig({}, { expectedSilent: [{ ecu: "M1", reason: "fuse pulled" }], allowed: (q) => (q.ecu === "M2" ? "deny.m2" : null) });
    const out = await censusCall(r.deps, fresh(), { budgetSeconds: 30 });
    expect(r.calls).toEqual([VOLT_KEY, "M3:IDENT"]);
    expect(out.state.done.M1).toMatchObject({ outcome: "skipped" });
    expect(out.state.done.M2).toMatchObject({ outcome: "error", code: "job_not_allowed" });
  });

  it("stops on the budget with census wording; a second call continues and finishes", async () => {
    const r = rig({}, { step: 6000 });
    const state = fresh();
    const a = await censusCall(r.deps, state, { budgetSeconds: 20, startedAt: r.clock.t });
    expect(a.finished).toBe(false);
    expect(a.lines.at(-1)).toBe("Stopped: time budget — call ediabas_census again.");
    const b = await censusCall(r.deps, a.state, { budgetSeconds: 30, startedAt: r.clock.t });
    expect(b.finished).toBe(true);
    expect(r.calls.filter((c) => c.endsWith(":IDENT"))).toEqual(["M1:IDENT", "M2:IDENT", "M3:IDENT"]);
  });

  it("a final error stops with census restart wording", async () => {
    const r = rig({ "M1:IDENT": err("job_timeout", "timed out") });
    const out = await censusCall(r.deps, fresh(), { budgetSeconds: 30 });
    // M1 to M3 went as one jobs request; nothing was sent after it. After M1's job_timeout the
    // engine (a job that did not stop) starts no further item: M2 and M3 are not run.
    expect(r.requests).toEqual([["M1:IDENT", "M2:IDENT", "M3:IDENT"]]);
    expect(r.calls).toEqual([VOLT_KEY, "M1:IDENT"]);
    expect(out.stop?.final).toBe(true);
    expect(out.lines.at(-1)).toMatch(/final: the census must be restarted \(restart: true\)/);
  });
});

describe("identFields", () => {
  it("keeps ID_* results as text, first set that has them wins", () => {
    expect(identFields(result("X", "IDENT", [{ ID_BMW_NR: 7188110, ID_LIEF_TEXT: " Bosch ", JOB_STATUS: "OKAY", FOO: 1 }]))).toEqual({ ID_BMW_NR: "7188110", ID_LIEF_TEXT: "Bosch" });
  });
});

describe("censusRecord", () => {
  it("holds every module on the list: fields, no answer, or the error code", () => {
    const s = fresh(mods(4), {
      done: {
        M1: { at: "a", outcome: "read", variant: "V1", fields: { ID_BMW_NR: "1" } },
        M2: { at: "b", outcome: "silent", code: "ediabas_error" },
        M3: { at: "c", outcome: "error", code: "job_would_latch", variant: null },
        M4: { at: "d", outcome: "skipped" },
      },
    });
    expect(censusRecord(s)).toEqual({
      M1: { at: "a", variant: "V1", fields: { ID_BMW_NR: "1" } },
      M2: { at: "b", variant: null, error: "no answer" },
      M3: { at: "c", variant: null, error: "job_would_latch" },
      M4: { at: "d", variant: null, error: "skipped (expectedSilent)" },
    });
  });
});

describe("sweepCensusRecord", () => {
  it("(f) maps a census sweep's state: silent and skipped by the module's outcome, the rest by its ident", () => {
    const s = fresh(mods(9), {
      census: true,
      done: {
        M1: { at: "a", outcome: "read", variant: "V1", faults: [], ident: { outcome: "read", variant: "I1" }, fields: { ID_BMW_NR: "1" } },
        M2: { at: "b", outcome: "silent", code: "ediabas_error" },
        M3: { at: "c", outcome: "skipped" },
        M4: { at: "d", outcome: "read", variant: null, faults: ["0x0001"], ident: { outcome: "silent", code: "ediabas_error" } },
        M5: { at: "e", outcome: "no_job", code: "ediabas_error", variant: "V5", ident: { outcome: "no_job", code: "ediabas_error" } },
        M6: { at: "f", outcome: "error", code: "job_status", ident: { outcome: "error", code: "job_would_latch" } },
        M9: { at: "i", outcome: "read", variant: "V9", faults: [], ident: { outcome: "error", code: "job_status", variant: "I9" } },
        M7: { at: "g", outcome: "no_job", code: "ediabas_error", ident: { outcome: "read" }, fields: { ID_BMW_NR: "7" } },
        M8: { at: "h", outcome: "read", variant: null, faults: [], ident: { outcome: "error" } },
      },
    });
    expect(sweepCensusRecord(s)).toEqual({
      // The IDENT read's variant, never FS_LESEN's; an ident read from before the field has none.
      M1: { at: "a", variant: "I1", fields: { ID_BMW_NR: "1" } },
      M2: { at: "b", variant: null, error: "no answer" },
      M3: { at: "c", variant: null, error: "skipped (expectedSilent)" },
      M4: { at: "d", variant: null, error: "no answer" },
      M5: { at: "e", variant: null, error: "no IDENT job in the SGBD" },
      M6: { at: "f", variant: null, error: "job_would_latch" },
      M7: { at: "g", variant: null, fields: { ID_BMW_NR: "7" } },
      M8: { at: "h", variant: null, error: "error" },
      M9: { at: "i", variant: "I9", error: "job_status" },
    });
  });

  it("a sweep with the census and ediabas_census give equal records for the same answers (but each module's time)", async () => {
    const noJob = () => err("ediabas_error", "EDIABAS reported error 98", { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" });
    const answers: Record<string, Answer> = {
      "M1:FS_LESEN": result("M1", "FS_LESEN", [{ JOB_STATUS: "OKAY" }], "OKAY", "M1_FS"),
      "M2:FS_LESEN": noJob(),
      "M3:IDENT": noAnswer(),
      "M4:IDENT": noJob(),
      "M5:IDENT": err("ediabas_error", "EDIABAS reported error 16", { errorCode: 16, errorText: "IFH-0006" }),
      "M6:FS_LESEN": noAnswer(),
      "M6:IDENT": noAnswer(),
      "M8:IDENT": result("M8", "IDENT", [{ JOB_STATUS: "ERROR_ECU_X" }], "ERROR_ECU_X", "M8_ID"),
    };
    const expectedSilent = [{ ecu: "M7", reason: "fuse out" }];
    const c = rig(answers, { expectedSilent });
    const census = await censusCall(c.deps, fresh(mods(8)), { budgetSeconds: 30 });
    const s = rig(answers, { expectedSilent });
    const sweep = await sweepCall(s.deps, fresh(mods(8), { census: true }), { details: false, includeInfoMemory: false, budgetSeconds: 30, census: true });
    expect(census.finished && sweep.finished).toBe(true);
    const noTime = (r: CensusRecord) => Object.fromEntries(Object.entries(r).map(([k, { at: _at, ...e }]) => [k, e]));
    const fromSweep = noTime(sweepCensusRecord(sweep.state));
    expect(fromSweep).toEqual(noTime(censusRecord(census.state)));
    // M2 had no FS_LESEN job; its IDENT read's variant is kept, as the census keeps it.
    expect(fromSweep.M2).toEqual({ variant: "M2", fields: { ID_BMW_NR: "7188110", ID_HW_NR: "01" } });
    expect(fromSweep.M1).toMatchObject({ variant: "M1" });
    // An IDENT that ended with a job status other than OKAY keeps its result's variant, as the census does.
    expect(fromSweep.M8).toEqual({ variant: "M8_ID", error: "job_status" });
  });
});

describe("formatCensus", () => {
  const cur: CensusRecord = {
    HKL_65_2: { at: "x", variant: "HKL_65_2", fields: { ID_BMW_NR: "7188111", ID_HW_NR: "02", ID_SW_NR_MCV: "12", ID_SW_NR_FSV: "3", ID_DATUM_KW: "23", ID_DATUM_JAHR: "04", ID_LIEF_NR: "5", ID_COD_INDEX: "01" } },
    CAS: { at: "x", variant: "CAS", fields: { ID_BMW_NR: "6943832" } },
    MPM: { at: "x", variant: null, error: "no answer" },
  };

  it("prints the table with SGBD field names, others under other:, a label, and no earlier census", () => {
    const t = formatCensus(cur, null, { HKL_65_2: "6135 6983205-01 (sticker)" });
    expect(t).toContain("| Module | ID_BMW_NR | ID_HW_NR | ID_SW_NR* | ID_DATUM* | ID_LIEF* | other |");
    expect(t).toContain("| HKL_65_2 | 7188111 | 02 | MCV 12, FSV 3 | KW 23, JAHR 04 | NR 5 | other: ID_COD_INDEX 01; label 6135 6983205-01 (sticker) (config.local.json) |");
    expect(t).toContain("| MPM |  |  |  |  |  | no answer |");
    expect(t).toContain("Answered 2 of 3 expected modules; no answer: MPM.");
    // An installed bridge's settings file (EDIABAS_LOCAL_CONFIG) is named as config.ts names it.
    // The rows name the file; its path is given once, under the table. A census without labels names no file.
    const installed = formatCensus(cur, null, { HKL_65_2: "x", CAS: "y" }, "/u/.config/bimmer-bridge/bridge.json");
    expect(installed).toContain("label x (bridge.json) |");
    expect(installed).toContain("label y (bridge.json) |");
    expect(installed.split("/u/.config/bimmer-bridge/bridge.json")).toHaveLength(2);
    expect(installed).toContain("\n\nLabels from /u/.config/bimmer-bridge/bridge.json.\n");
    expect(formatCensus(cur, null, {}, "/u/.config/bimmer-bridge/bridge.json")).not.toContain("bridge.json");
    expect(t).not.toContain("Labels from");
    expect(t).toContain("no earlier census stored");
    expect(t).not.toMatch(/absent|not fitted/i);
  });

  it("lists field-level changes, appeared and went silent", () => {
    const prev: CensusRecord = {
      HKL_65_2: { at: "p", variant: "HKL_65_2", fields: { ID_BMW_NR: "7188110", ID_HW_NR: "02", ID_SW_NR_MCV: "12", ID_SW_NR_FSV: "3", ID_DATUM_KW: "23", ID_DATUM_JAHR: "04", ID_LIEF_NR: "5", ID_COD_INDEX: "01" } },
      CAS: { at: "p", variant: null, error: "no answer" },
      MPM: { at: "p", variant: "MPM", fields: { ID_BMW_NR: "1" } },
    };
    const t = formatCensus(cur, prev, {});
    expect(t).toContain("HKL_65_2 ID_BMW_NR 7188110 → 7188111");
    expect(t).toContain("appeared: CAS");
    expect(t).toContain("went silent: MPM");
    expect(t).not.toContain("no earlier census stored");
  });

  it("says no changes when the two match", () => {
    expect(formatCensus(cur, structuredClone(cur), {})).toContain("Changes since the previous census: none.");
  });
});

describe("CensusStore", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "census-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("saves under <dir>/<finished-at>.json and gives the latest, or the latest before a time", async () => {
    const s = new CensusStore(dir);
    const a: CensusRecord = { M1: { at: "a", variant: null, fields: { ID_BMW_NR: "1" } } };
    const b: CensusRecord = { M1: { at: "b", variant: null, fields: { ID_BMW_NR: "2" } } };
    expect(s.latest()).toBeNull();
    const pa = s.save("2026-12-01T10:00:00.000Z", a);
    s.save("2026-12-02T10:00:00.000Z", b);
    expect(pa).toBe(join(dir, "2026-12-01T10-00-00Z.json"));
    expect((await readdir(dir)).sort()).toEqual(["2026-12-01T10-00-00Z.json", "2026-12-02T10-00-00Z.json"]);
    expect(JSON.parse(await readFile(pa!, "utf8"))).toEqual(a);
    expect(s.latest()).toEqual(b);
    expect(s.latest("2026-12-02T10:00:00.000Z")).toEqual(a);
    expect(s.latest("2026-12-01T10:00:00.000Z")).toBeNull();
  });

  it("skips a file that is not a census", async () => {
    const logs: string[] = [];
    const s = new CensusStore(dir, (m) => logs.push(m));
    s.save("2026-12-01T10:00:00.000Z", { M1: { at: "a", variant: null, error: "no answer" } });
    await writeFile(join(dir, "2026-12-02T10-00-00Z.json"), "not json");
    expect(s.latest()).toEqual({ M1: { at: "a", variant: null, error: "no answer" } });
    expect(logs.join("\n")).toContain("not a census");
  });
});
