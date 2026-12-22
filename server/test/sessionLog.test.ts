import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { JobResult } from "../src/apiTypes.js";
import { faultHistory } from "../src/faultHistory.js";
import { readingIn, timelineOf } from "../src/readings.js";
import { SessionLog } from "../src/sessionLog.js";
import { visitStore } from "../src/sessionReportInputs.js";

let dir: string;
let sessions: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ediabas-log-"));
  sessions = join(dir, "sessions");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const T0 = Date.UTC(2026, 11, 1, 9, 30, 5, 123);
const START = "2026-12-01T09:30:05Z";
const AT = "2026-12-01T09:31:00.000Z";
/** Synthetic, no car's (the one scripts/check-public-tree.sh lets through). */
const VIN = "WBASYNTH0TEST1234";
const jsonl = () => join(sessions, "2026-12-01T09-30-05Z.jsonl");
const json = () => join(sessions, "2026-12-01T09-30-05Z.json");
/** A file the store finds there. */
const put = (path: string, content: unknown): string => {
  mkdirSync(sessions, { recursive: true });
  const text = typeof content === "string" ? content : JSON.stringify(content);
  writeFileSync(path, text);
  return text;
};
const result = (sets: Record<string, unknown>[], o: Partial<JobResult> = {}): JobResult => ({ ecu: "N62_TUE", job: "X", variant: "N62_TUE", jobStatus: "OKAY", systemResults: null, sets, durationMs: 10, ...o });
const line = (o: Record<string, unknown> = {}) => JSON.stringify({ v: 1, at: AT, asked: "N62_TUE", variant: "N62_TUE", job: "A", args: "", sets: [{ A: 1 }], ...o });
/** A read as main's `.json` files hold it. */
const old = (ecu: string, job: string, sets: unknown[] = [{ A: 1 }], o: Record<string, unknown> = {}) => ({ ecu, job, args: "", at: AT, variant: ecu, sets, ...o });

function open(now: () => number = () => T0) {
  const logs: string[] = [];
  const store = new SessionLog(sessions, now, (m) => logs.push(m));
  return { store, logs, jobs: () => store.readings(START)?.map((r) => r.job) ?? null };
}

describe("storing a read", () => {
  it("appends one line per read to the session's file, and never changes a line", () => {
    const { store, logs } = open(() => Date.parse(AT));
    const kept = store.record(T0, { ecu: "d_motor", job: "fs_lesen", args: " 12020 " }, result([{ A: "ä\n1" }]));
    expect(kept).toEqual({ at: Date.parse(AT), session: START, asked: "D_MOTOR", variant: "N62_TUE", module: "N62_TUE", job: "FS_LESEN", args: "12020", sets: [{ A: "ä\n1" }] });
    expect(readdirSync(sessions)).toEqual(["2026-12-01T09-30-05Z.jsonl"]);
    const first = readFileSync(jsonl(), "utf8");
    expect(first).toBe(`${JSON.stringify({ v: 1, at: AT, asked: "D_MOTOR", variant: "N62_TUE", job: "FS_LESEN", args: "12020", sets: [{ A: "ä\n1" }] })}\n`);
    store.record(T0, { ecu: "D_MOTOR", job: "IDENT" }, result([], { variant: null }));
    const both = readFileSync(jsonl(), "utf8");
    expect(both.startsWith(first)).toBe(true);
    expect(both.split("\n")).toHaveLength(3);
    expect(store.readings(START)).toEqual([kept, expect.objectContaining({ job: "IDENT", variant: null, module: "D_MOTOR", sets: [] })]);
    expect(logs).toEqual([]);
  });

  it("keeps the earlier reads of a job in the session; a view shows the last", () => {
    let t = 1_000;
    const { store } = open(() => (t += 1_000));
    for (const A of [1, 2, 3]) store.record(T0, { ecu: "CAS", job: "J" }, result([{ A }], { variant: "CAS" }));
    expect(store.readings(START)!.map((r) => r.sets[0]!.A)).toEqual([1, 2, 3]);
    expect(timelineOf(store).session(START).readings().map((r) => r.sets[0]!.A)).toEqual([3]);
  });

  it("the reads of one millisecond have times that tell their order", () => {
    const { store } = open(() => T0);
    const at = [1, 2, 3].map(() => store.record(T0, { ecu: "CAS", job: "J" }, result([{ A: 1 }]))!.at);
    expect(at).toEqual([T0, T0 + 1, T0 + 2]);
  });

  it("a trimmed read and one not reported OKAY are not stored", () => {
    const { store } = open();
    expect(store.record(T0, { ecu: "N62_TUE", job: "X", results: "A" }, result([{ A: 1 }]))).toBeNull();
    expect(store.record(T0, { ecu: "N62_TUE", job: "X" }, result([{ A: 1 }], { jobStatus: "ERROR_ECU_JOB_NOT_SUPPORTED" }))).toBeNull();
    expect(store.record(T0, { ecu: "N62_TUE", job: "X" }, result([{ A: 1 }], { jobStatus: null }))).toBeNull();
    expect(existsSync(sessions)).toBe(false);
  });

  it("the file is the owner's alone, and so is the folder it makes", () => {
    open().store.record(T0, { ecu: "CAS", job: "J" }, result([]));
    expect(statSync(jsonl()).mode & 0o777).toBe(0o600);
    expect(statSync(sessions).mode & 0o777).toBe(0o700);
  });

  it("a write that fails is logged and throws nothing", () => {
    const logs: string[] = [];
    const bad = new SessionLog("/dev/null/x", Date.now, (m) => logs.push(m));
    expect(bad.record(T0, { ecu: "CAS", job: "C_FG_LESEN" }, result([{ FG_NR: VIN }]))).toBeNull();
    expect(logs).toEqual([expect.stringMatching(/^warning: could not save the read to \/dev\/null\/x\/.*; it is shown without being stored\.$/)]);
    expect(logs[0]).not.toContain(VIN);
  });

  it("two processes appending to one file at once: every line is there, whole", async () => {
    const root = new URL("../..", import.meta.url);
    const script = `
      import { SessionLog } from ${JSON.stringify(new URL("server/src/sessionLog.ts", root).href)};
      const log = new SessionLog(process.argv[1]);
      process.stdin.once("data", () => {
        let stored = 0;
        for (let i = 0; i < 100; i++) if (log.record(${T0}, { ecu: process.argv[2], job: "J" + i }, { ecu: "", job: "", variant: null, jobStatus: "OKAY", sets: [{ A: i }] })) stored++;
        console.log("stored " + stored);
        process.exit();
      });
      console.log("ready");`;
    const children = ["LEFT", "RIGHT"].map((ecu) => {
      const child = spawn(process.execPath, ["--import", new URL("tools/ts-resolve.mjs", root).href, "--input-type=module", "-e", script, sessions, ecu]);
      let out = "";
      child.stdout.on("data", (d) => (out += String(d)));
      return { child, ready: once(child.stdout, "data"), done: once(child, "close").then(() => out) };
    });
    await Promise.all(children.map((c) => c.ready));
    for (const c of children) c.child.stdin.write("go\n");
    expect(await Promise.all(children.map((c) => c.done))).toEqual(["ready\nstored 100\n", "ready\nstored 100\n"]);
    const { store, logs } = open();
    const read = store.readings(START)!;
    for (const ecu of ["LEFT", "RIGHT"]) expect(read.filter((r) => r.asked === ecu).map((r) => r.job)).toEqual(Array.from({ length: 100 }, (_, i) => `J${i}`));
    expect(logs).toEqual([]);
  }, 30_000);

  it("two stores on one folder: both have every line", () => {
    const a = open();
    const b = open();
    for (let i = 0; i < 20; i++) (i % 2 ? a : b).store.record(T0, { ecu: "CAS", job: `J${i}` }, result([{ A: "x".repeat(5_000) }]));
    expect(a.jobs()).toEqual(Array.from({ length: 20 }, (_, i) => `J${i}`));
    expect(b.jobs()).toEqual(a.jobs());
  });
});

describe("a line this server cannot use", () => {
  it("a torn last line is left, logged once without its text, and the next read starts a new line", () => {
    const torn = line({ job: "B", sets: [{ FG_NR: VIN }] }).slice(0, -8);
    const before = put(jsonl(), `${line()}\n${torn}`);
    const { store, logs, jobs } = open();
    expect(jobs()).toEqual(["A"]);
    expect(store.record(T0, { ecu: "CAS", job: "C" }, result([]))).not.toBeNull();
    // Now it is a torn line in the middle.
    expect(jobs()).toEqual(["A", "C"]);
    const text = readFileSync(jsonl(), "utf8");
    expect(text.startsWith(`${before}\n{"v":1,`)).toBe(true);
    expect(text.endsWith("}\n")).toBe(true);
    expect(logs).toEqual([`warning: ${jsonl()} has a line that is not whole (line 2): left in the file, not used.`]);
  });

  it("a line of a newer version, or of another shape, is left, logged once and not used", () => {
    const text = put(jsonl(), [line({ v: 2, job: "NEW" }), line(), line({ sets: [[1]] }), "[]", "null", line({ variant: 5 }), line({ at: 5 }), line({ job: "B" }), ""].join("\n"));
    const { store, logs, jobs } = open();
    expect(jobs()).toEqual(["A", "B"]);
    expect(jobs()).toEqual(["A", "B"]);
    expect(logs).toEqual([`warning: ${jsonl()} holds 6 entries this server does not recognise (line 1, line 3, line 4, line 5, line 6, …): kept in the file, not used.`]);
    store.record(T0, { ecu: "CAS", job: "C" }, result([]));
    expect(readFileSync(jsonl(), "utf8").startsWith(text)).toBe(true);
  });

  it("a file that cannot be read keeps what it holds", () => {
    if (process.getuid?.() === 0) return; // root reads anything
    const text = put(jsonl(), `${line()}\n`);
    chmodSync(jsonl(), 0o000);
    const { store, logs, jobs } = open();
    expect(jobs()).toBeNull();
    expect(store.record(T0, { ecu: "CAS", job: "B" }, result([]))).toBeNull();
    expect(logs).toHaveLength(2);
    chmodSync(jsonl(), 0o600);
    expect(readFileSync(jsonl(), "utf8")).toBe(text);
  });
});

describe("the .json sessions of earlier versions", () => {
  it("are read, and one session can be in both kinds of file: the .json stays as it is", () => {
    const text = put(json(), { version: 2, start: START, reads: { "N62_TUE:A": old("N62_TUE", "A"), "N62_TUE:B:7": old("N62_TUE", "B", [{ B: 1 }], { args: "7" }) } });
    const { store, logs, jobs } = open(() => Date.parse(AT) + 60_000);
    expect(jobs()).toEqual(["A", "B"]);
    store.record(T0, { ecu: "N62_TUE", job: "A" }, result([{ A: 2 }]));
    expect(jobs()).toEqual(["A", "B", "A"]);
    expect(store.sessions()).toEqual([{ start: START }]);
    const v = timelineOf(store).visits()[0]!;
    expect(readingIn(v.latest("N62_TUE", "A"))!.sets).toEqual([{ A: 2 }]);
    expect(readingIn(v.latest("N62_TUE", "B", "7"))!.sets).toEqual([{ B: 1 }]);
    expect(readFileSync(json(), "utf8")).toBe(text);
    expect(logs).toEqual([]);
  });

  it.each([
    ["not JSON", "{nope", "is not valid JSON; it is left as it is and not used"],
    ["empty", "", "is not valid JSON; it is left as it is and not used"],
    ["a list", [1], "is not a session this server knows; it is left as it is and not used"],
    ["reads as a list", { reads: [old("CAS", "A")] }, "is not a session this server knows; it is left as it is and not used"],
    ["another container", { v: 3, sessions: {} }, "is not a session this server knows; it is left as it is and not used"],
  ])("%s: never overwritten, logged once, and a new read is stored beside it", (_what, content, why) => {
    const text = put(json(), content);
    const { store, logs, jobs } = open();
    expect(jobs()).toBeNull();
    expect(store.record(T0, { ecu: "CAS", job: "B" }, result([]))).not.toBeNull();
    expect(jobs()).toEqual(["B"]);
    expect(readFileSync(json(), "utf8")).toBe(text);
    expect(logs).toEqual([`warning: ${json()} ${why}.`]);
  });

  it.each([
    ["no args", { args: undefined }],
    ["a variant that is not text", { variant: { name: "CAS" } }],
    ["a set that is null", { sets: [null] }],
    ["a set that is a list", { sets: [[1]] }],
  ])("a read with %s is not used, stays in the file when the job is read again, and the other modules' still show", (_what, change) => {
    const fault = [{ F_ORT_NR: 0x9317, F_ORT_TEXT: "made up" }];
    const { variant: _absent, ...noVariant } = old("KGM_60", "FS_LESEN", fault);
    const text = put(json(), { start: START, reads: { "CAS:FS_LESEN": old("CAS", "FS_LESEN", fault, change), "X:Y": null, "N62_TUE:FS_LESEN": old("N62_TUE", "FS_LESEN", fault), "KGM_60:FS_LESEN": noVariant } });
    const { store, logs } = open();
    const session = timelineOf(store).session(START);
    expect(["N62_TUE", "KGM_60", "CAS"].map((m) => readingIn(session.latest(m, "FS_LESEN"))?.asked)).toEqual(["N62_TUE", "KGM_60", undefined]);
    const shown = faultHistory({ code: "9317", includeInfoMemory: false }, null, "p", timelineOf(store), {});
    expect(shown).toContain("N62_TUE 9317 — made up");
    expect(shown).toContain("KGM_60 9317 — made up");
    expect(shown).not.toContain("CAS 9317");
    store.record(T0, { ecu: "CAS", job: "FS_LESEN" }, result([{ C: 1 }], { variant: "CAS" }));
    expect(readingIn(timelineOf(store).session(START).latest("CAS", "FS_LESEN"))?.sets).toEqual([{ C: 1 }]);
    expect(readFileSync(json(), "utf8")).toBe(text);
    expect(logs).toEqual([`warning: ${json()} holds 2 entries this server does not recognise (CAS:FS_LESEN, X:Y): kept in the file, not used.`]);
  });
});

describe("across the sessions", () => {
  it("sessions(): both kinds of file, each start once, newest first", () => {
    const { store } = open();
    expect(store.sessions()).toEqual([]);
    put(join(sessions, "2026-12-02T09-30-05Z.json"), { reads: {} });
    put(json(), { reads: {} });
    put(join(sessions, "notes.txt"), "x");
    put(`${jsonl()}.bak`, "x");
    store.record(T0, { ecu: "CAS", job: "A" }, result([]));
    store.record(T0 + 2 * 86_400_000, { ecu: "CAS", job: "A" }, result([]));
    expect(store.sessions().map((s) => s.start)).toEqual(["2026-12-03T09:30:05Z", "2026-12-02T09:30:05Z", START]);
    expect(store.readings("2020-01-01T00:00:00Z")).toBeNull();
    expect(store.readings("2026-12-02T09:30:05Z")).toBeNull();
  });

  it("newestVariant: the variant of the newest read sent to the name, from the newest session that has one", () => {
    let t = T0;
    const { store } = open(() => (t += 1_000));
    expect(store.newestVariant("D_MOTOR")).toBeNull();
    store.record(T0, { ecu: "D_MOTOR", job: "FS_LESEN" }, result([{ A: 1 }], { variant: "ME9N62" }));
    store.record(T0 + 7 * 3_600_000, { ecu: "d_motor", job: "IDENT" }, result([{ A: 1 }], { variant: "N62_TUE" }));
    store.record(T0 + 8 * 3_600_000, { ecu: "D_MOTOR", job: "STATUS_X" }, result([{ A: 1 }], { variant: null }));
    store.record(T0 + 8 * 3_600_000, { ecu: "NVE_65", job: "IDENT" }, result([{ A: 1 }], { variant: "NVE_65" }));
    expect(store.newestVariant("D_Motor")).toBe("N62_TUE");
    expect(store.newestVariant("KGM_60")).toBeNull();
  });

  it("a VIN in either kind of file, also in a read a later one replaced, is taken out of every session", () => {
    put(json(), { reads: { "CAS:C_FG_LESEN": old("CAS", "C_FG_LESEN", [{ FG_NR: VIN }]) } });
    const LATER = "2026-12-05T09:30:05Z";
    const { store } = open();
    const T1 = Date.parse(LATER);
    store.record(T1, { ecu: "CAS", job: "C_FG_LESEN" }, result([{ FG_NR: "EST9876" }], { variant: "CAS" }));
    store.record(T1, { ecu: "CAS", job: "C_FG_LESEN" }, result([{ FG_NR: "" }], { variant: "CAS" }));
    store.record(T1, { ecu: "CAS", job: "NOTE" }, result([{ TEXT: `car ${VIN}, key EST9876` }], { variant: "CAS" }));
    const { store: clean, vins } = visitStore(store, false);
    expect([...vins].sort()).toEqual(["EST9876", VIN]);
    for (const s of clean.sessions()) expect(JSON.stringify(clean.readings(s.start))).not.toMatch(new RegExp(`${VIN}|TEST1234|EST9876`));
    expect(JSON.stringify(visitStore(store, true).store.readings(LATER))).toContain(VIN);
  });
});
