import { describe, expect, it } from "vitest";
import { DRAIN_BATCH, DRAIN_MAX_EXTRA, DRAIN_STEP_SECONDS, drainExtras, drainReadsMissing, drainStepsLeft, mayStart } from "../src/drainRead.js";
import type { SessionSnapshot, SnapshotRead } from "../src/snapshotStore.js";

const AT = "2026-12-20T22:29:03.782Z";
const read = (ecu: string, job: string, o: Partial<SnapshotRead> = {}): SnapshotRead => ({ ecu, job, args: "", at: AT, variant: ecu, sets: [{ JOB_STATUS: "OKAY" }], ...o });
/** A session holding these reads, keyed as SnapshotStore keys them. */
const session = (reads: SnapshotRead[]): SessionSnapshot => ({
  start: "2026-12-20T22:28:58Z",
  reads: Object.fromEntries(reads.map((r) => [r.args === "" ? `${r.ecu}:${r.job}` : `${r.ecu}:${r.job}:${r.args}`, r])),
});
const step1 = () => DRAIN_BATCH.map((b) => read(b.ecu, b.job));
const step2 = () => [read("N62_TUE", "FS_LESEN"), read("N62_TUE", "FS_LESEN_DETAIL", { args: "11757" })];
const step3 = () => [read("KGM_60", "FS_LESEN"), read("KGM_60", "IS_LESEN")];

describe("the drain read's constants", () => {
  it("are the brief's", () => {
    expect(DRAIN_STEP_SECONDS).toBe(12);
    expect(DRAIN_MAX_EXTRA).toBe(5);
    expect(DRAIN_BATCH).toEqual([
      { ecu: "KGM_60", job: "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1" },
      { ecu: "KGM_60", job: "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3" },
      { ecu: "N62_TUE", job: "STATUS_SYSTEMCHECK_PM_INFO_1" },
      { ecu: "N62_TUE", job: "STATUS_SYSTEMCHECK_PM_INFO_2" },
      { ecu: "N62_TUE", job: "STATUS_IBS_MESSWERTE" },
    ]);
  });
});

describe("drainStepsLeft", () => {
  it("nothing held: all three steps, in order", () => {
    expect(drainStepsLeft(null, [])).toEqual([1, 2, 3]);
    expect(drainStepsLeft(session([read("NVE_65", "IDENT")]), [])).toEqual([1, 2, 3]);
  });

  it("step 1 held: steps 2 and 3 left", () => {
    expect(drainStepsLeft(session(step1()), [])).toEqual([2, 3]);
  });

  it("one read of step 1 missing: step 1 left, and the missing read is named by its key", () => {
    const s = session([...step1().filter((r) => r.job !== "STATUS_IBS_MESSWERTE"), ...step2(), ...step3()]);
    expect(drainStepsLeft(s, [])).toEqual([1]);
    expect(drainReadsMissing(s, 1, [])).toEqual(["N62_TUE:STATUS_IBS_MESSWERTE"]);
  });

  it("everything held: nothing left", () => {
    expect(drainStepsLeft(session([...step1(), ...step2(), ...step3()]), [])).toEqual([]);
  });

  it("an extra module: step 2 is held only with its fault memory too", () => {
    const s = session([...step1(), ...step2(), ...step3()]);
    expect(drainStepsLeft(s, ["IHKA60"])).toEqual([2]);
    expect(drainReadsMissing(s, 2, ["ihka60"])).toEqual(["IHKA60:FS_LESEN"]);
    expect(drainStepsLeft(session([...step1(), ...step2(), ...step3(), read("IHKA60", "FS_LESEN")]), ["ihka60"])).toEqual([]);
  });

  it("a read stored under the name asked for is found by the variant that answered, and the other way round", () => {
    // ediabas_read_faults on a group name: stored under the group, the variant that answered beside it.
    const s = session([...step1(), ...step2(), ...step3(), read("D_KLIMA", "FS_LESEN", { variant: "IHKA60" })]);
    expect(drainStepsLeft(s, ["IHKA60"])).toEqual([]);
    expect(drainStepsLeft(s, ["D_KLIMA"])).toEqual([]);
  });

  it("a read with arguments does not stand for the read without", () => {
    const s = session([...step1(), read("N62_TUE", "FS_LESEN_DETAIL", { args: "11757" }), ...step3()]);
    expect(drainStepsLeft(s, [])).toEqual([2]);
  });

  it("N62_TUE or KGM_60 among the extras is not read twice, and asks for nothing more", () => {
    expect(drainExtras(["n62_tue", "KGM_60", "IHKA60", "ihka60"])).toEqual(["IHKA60"]);
    expect(drainStepsLeft(session([...step1(), ...step2(), ...step3()]), ["N62_TUE", "kgm_60"])).toEqual([]);
  });
});

describe("mayStart", () => {
  it("the call's first step always may; a later one only when a step's worst case fits the budget", () => {
    expect(mayStart(0, 25, true)).toBe(true);
    expect(mayStart(30_000, 10, true)).toBe(true);
    expect(mayStart(12_000, 25, false)).toBe(true);
    expect(mayStart(13_000, 25, false)).toBe(true);
    expect(mayStart(13_001, 25, false)).toBe(false);
    expect(mayStart(24_000, 25, false)).toBe(false);
  });
});
