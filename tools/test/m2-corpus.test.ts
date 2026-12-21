// m2-corpus: M2's recorded sessions paired with the job each ran, written as a coverage job list
// with one recording per run. Synthetic recordings in libkline's format (kline/src/recording.zig),
// with the telegrams policy/cases/golden/link-cases.json already uses; no car data.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, pairSessions } from "../m2-corpus.ts";

const open = (t: number) => `{"t_us":${t},"op":"open","path":"replay","v":2}`;
const close = (t: number) => `{"t_us":${t},"op":"close"}`;
const send = (t: number, hex: string) => `{"t_us":${t},"op":"send","hex":"${hex}"}`;
const file = (lines: string[]) => lines.join("\n") + "\n";

const s1 = [open(0), send(1, "8212F11A801F"), close(2)];
const s2 = [open(0), send(1, "B812F1021A80C3"), close(2)];
const s3 = [open(0), close(1)];

describe("pairSessions", () => {
  it("pairSessions pairs session k with job k", () => {
    const jobs = [
      { ecu: "A", job: "IDENT" },
      { ecu: "B", job: "FS_LESEN" },
      { ecu: "A", job: "FS_LESEN" },
    ];
    expect(pairSessions([s1, s2, s3], jobs, 1)).toEqual([
      { run: "01", ecu: "A", job: "IDENT", lines: s1 },
      { run: "02", ecu: "B", job: "FS_LESEN", lines: s2 },
      { run: "03", ecu: "A", job: "FS_LESEN", lines: s3 },
    ]);
  });

  it("pairSessions refuses a count that does not match", () => {
    const jobs = [
      { ecu: "A", job: "IDENT" },
      { ecu: "B", job: "FS_LESEN" },
    ];
    expect(() => pairSessions([s1, s2, s3], jobs, 1)).toThrow("3 sessions but 2 jobs");
    expect(() => pairSessions([s1], jobs, 1)).toThrow("1 sessions but 2 jobs");
    // The repeat counts: 2 jobs twice over are 4, not 3.
    expect(() => pairSessions([s1, s2, s3], jobs, 2)).toThrow("3 sessions but 4 jobs (2 jobs, 2 times)");
    expect(() => pairSessions([], [], 1)).toThrow("no session");
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => pairSessions([s1], [jobs[0]!], bad)).toThrow("repeat");
  });

  it("pairSessions with repeat 2 runs the list twice", () => {
    const jobs = [
      { ecu: "A", job: "IDENT" },
      { ecu: "B", job: "FS_LESEN" },
    ];
    const s4 = [open(0), send(1, "8212F11A801F"), send(2, "8212F11A801F"), close(3)];
    expect(pairSessions([s1, s2, s3, s4], jobs, 2)).toEqual([
      { run: "01", ecu: "A", job: "IDENT", lines: s1 },
      { run: "02", ecu: "B", job: "FS_LESEN", lines: s2 },
      { run: "03", ecu: "A", job: "IDENT", lines: s3 },
      { run: "04", ecu: "B", job: "FS_LESEN", lines: s4 },
    ]);
  });
});

describe("build", () => {
  let dir: string;
  let log: string[];
  let err: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "m2-corpus-"));
    log = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void log.push(m));
    vi.spyOn(console, "error").mockImplementation((m: string) => void err.push(m));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("build writes a job list coverage run reads", () => {
    const recordings = join(dir, "rec");
    mkdirSync(recordings);
    // Two files, named so that file-name order is time order; the second holds two sessions.
    // A file that is not a recording is not read.
    writeFileSync(join(recordings, "kline-20261204T101500Z-42.jsonl"), file(s1));
    writeFileSync(join(recordings, "kline-20261204T101502Z-42.jsonl"), file([...s2, ...s3]));
    writeFileSync(join(recordings, "notes.txt"), "not a recording\n");
    const jobs = join(dir, "jobs.json");
    writeFileSync(jobs, JSON.stringify([
      { ecu: "UTILITY", job: "STATUS_UBATT" },
      { ecu: "NVE_65", job: "IDENT" },
      { ecu: "CAS", job: "FS_LESEN" },
    ]));
    const out = join(dir, "out");

    expect(main(["build", "--trip", "x", "--recordings", recordings, "--jobs", jobs, "--out", out])).toBe(0);
    expect(err).toEqual([]);
    expect(log.join("\n")).toContain("x: 3 sessions in 2 files, 3 jobs");

    const list: unknown = JSON.parse(readFileSync(join(out, "jobs-x.json"), "utf8"));
    expect(list).toEqual({
      runs: [
        { run: "x-01", sgbd: "UTILITY", jobs: ["STATUS_UBATT"] },
        { run: "x-02", sgbd: "NVE_65", jobs: ["IDENT"] },
        { run: "x-03", sgbd: "CAS", jobs: ["FS_LESEN"] },
      ],
    });
    // coverage run --replay-dir OUT/sessions replays run R from OUT/sessions/R.jsonl.
    expect(readdirSync(join(out, "sessions")).sort()).toEqual(["x-01.jsonl", "x-02.jsonl", "x-03.jsonl"]);
    expect(readFileSync(join(out, "sessions", "x-01.jsonl"), "utf8")).toBe(file(s1));
    expect(readFileSync(join(out, "sessions", "x-02.jsonl"), "utf8")).toBe(file(s2));
    expect(readFileSync(join(out, "sessions", "x-03.jsonl"), "utf8")).toBe(file(s3));

    // --repeat: the one job of the list, run twice.
    const one = join(dir, "one.json");
    writeFileSync(one, JSON.stringify([{ ecu: "NVE_65", job: "IDENT" }]));
    const pair = join(dir, "pair");
    mkdirSync(pair);
    writeFileSync(join(pair, "a.jsonl"), file([...s1, ...s2]));
    expect(main(["build", "--trip", "y", "--recordings", pair, "--jobs", one, "--repeat", "2", "--out", out])).toBe(0);
    expect(JSON.parse(readFileSync(join(out, "jobs-y.json"), "utf8"))).toEqual({
      runs: [
        { run: "y-01", sgbd: "NVE_65", jobs: ["IDENT"] },
        { run: "y-02", sgbd: "NVE_65", jobs: ["IDENT"] },
      ],
    });

    // Counts that do not pair, or an output that exists, write nothing.
    expect(main(["build", "--trip", "z", "--recordings", recordings, "--jobs", one, "--out", out])).toBe(1);
    expect(err.join("\n")).toContain("3 sessions but 1 jobs");
    expect(existsSync(join(out, "jobs-z.json"))).toBe(false);
    expect(main(["build", "--trip", "x", "--recordings", recordings, "--jobs", jobs, "--out", out])).toBe(1);
    expect(err.join("\n")).toContain("exists: nothing written");
    expect(readdirSync(join(out, "sessions"))).toHaveLength(5);

    // Usage: a trip that cannot name a file, a repeat that is not a count, a missing option.
    for (const argv of [
      ["build", "--trip", "../x", "--recordings", recordings, "--jobs", jobs, "--out", out],
      ["build", "--trip", "w", "--recordings", recordings, "--jobs", jobs, "--repeat", "0", "--out", out],
      ["build", "--trip", "w", "--recordings", recordings, "--out", out],
    ]) {
      expect(main(argv)).toBe(2);
    }
  });

  // m3-results section 37, final review C Minor 1: every .jsonl is read, so one that is a folder
  // or a FIFO (whose read would wait for ever) is refused, exit 2 with its path, nothing written.
  it.each([
    ["a folder", (p: string) => mkdirSync(p)],
    ["a FIFO", (p: string) => void execFileSync("mkfifo", [p])],
  ])("a .jsonl that is %s is exit 2 with its path, nothing written", (_, make) => {
    const recordings = join(dir, "rec");
    mkdirSync(recordings);
    writeFileSync(join(recordings, "a.jsonl"), file(s1));
    const bad = join(recordings, "b.jsonl");
    make(bad);
    const jobs = join(dir, "jobs.json");
    writeFileSync(jobs, JSON.stringify([{ ecu: "A", job: "IDENT" }]));
    const out = join(dir, "out");
    expect(main(["build", "--trip", "x", "--recordings", recordings, "--jobs", jobs, "--out", out])).toBe(2);
    expect(err.join("\n")).toContain(`${bad}: not a regular file`);
    expect(existsSync(out)).toBe(false);
  });

  // Round 2 of the review: --jobs is read the same way (a FIFO there would wait for ever too).
  it.each([
    ["a folder", (p: string) => mkdirSync(p)],
    ["a FIFO", (p: string) => void execFileSync("mkfifo", [p])],
  ])("a --jobs that is %s is exit 2 with its path, nothing written", (_, make) => {
    const recordings = join(dir, "rec");
    mkdirSync(recordings);
    writeFileSync(join(recordings, "a.jsonl"), file(s1));
    const jobs = join(dir, "jobs.json");
    make(jobs);
    const out = join(dir, "out");
    expect(main(["build", "--trip", "x", "--recordings", recordings, "--jobs", jobs, "--out", out])).toBe(2);
    expect(err.join("\n")).toContain(`${jobs}: not a regular file`);
    expect(existsSync(out)).toBe(false);
  });

  it("dot-files are skipped, an empty file has no session, lines before the first open join the first session; counts per file", () => {
    const recordings = join(dir, "rec");
    mkdirSync(recordings);
    const before = '{"t_us":0,"op":"purge"}';
    writeFileSync(join(recordings, "a.jsonl"), file([before, ...s1, ...s2]));
    writeFileSync(join(recordings, "b.jsonl"), "");
    // A macOS AppleDouble file beside a recording, and a hidden one: neither is read.
    writeFileSync(join(recordings, "._a.jsonl"), file(s3));
    writeFileSync(join(recordings, ".hidden.jsonl"), file(s3));
    const jobs = join(dir, "jobs.json");
    writeFileSync(jobs, JSON.stringify([{ ecu: "NVE_65", job: "IDENT" }]));
    const out = join(dir, "out");

    expect(main(["build", "--trip", "x", "--recordings", recordings, "--jobs", jobs, "--repeat", "2", "--out", out])).toBe(0);
    expect(log).toContain("  a.jsonl: 2 sessions");
    expect(log).toContain("  b.jsonl: 0 sessions");
    expect(log.join("\n")).not.toContain("._a.jsonl");
    expect(log.join("\n")).toContain("x: 2 sessions in 2 files, 2 jobs");
    expect(readFileSync(join(out, "sessions", "x-01.jsonl"), "utf8")).toBe(file([before, ...s1]));
    expect(readFileSync(join(out, "sessions", "x-02.jsonl"), "utf8")).toBe(file(s2));
  });

  it("one output that exists writes nothing; a write that fails is one error line, exit 1, and no job list", () => {
    const recordings = join(dir, "rec");
    mkdirSync(recordings);
    writeFileSync(join(recordings, "a.jsonl"), file([...s1, ...s2]));
    const jobs = join(dir, "jobs.json");
    writeFileSync(jobs, JSON.stringify([{ ecu: "NVE_65", job: "IDENT" }]));

    // Only the second session's file exists, and no job list.
    const out = join(dir, "out");
    mkdirSync(join(out, "sessions"), { recursive: true });
    writeFileSync(join(out, "sessions", "x-02.jsonl"), "kept\n");
    expect(main(["build", "--trip", "x", "--recordings", recordings, "--jobs", jobs, "--repeat", "2", "--out", out])).toBe(1);
    expect(err.join("\n")).toContain("x-02.jsonl exists: nothing written");
    expect(readdirSync(out)).toEqual(["sessions"]);
    expect(readdirSync(join(out, "sessions"))).toEqual(["x-02.jsonl"]);
    expect(readFileSync(join(out, "sessions", "x-02.jsonl"), "utf8")).toBe("kept\n");

    // --out is a file: the folder cannot be made.
    err.length = 0;
    const notDir = join(dir, "not-a-folder");
    writeFileSync(notDir, "");
    expect(main(["build", "--trip", "x", "--recordings", recordings, "--jobs", jobs, "--repeat", "2", "--out", notDir])).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/^m2-corpus: x: .*: the build is incomplete: no job list was written; 0 session files left$/);
    expect(readFileSync(notDir, "utf8")).toBe("");

    // The session files are written and the job list cannot be: the files this build wrote are
    // removed, so a rerun is not refused on them.
    err.length = 0;
    const locked = join(dir, "locked");
    mkdirSync(join(locked, "sessions"), { recursive: true });
    chmodSync(locked, 0o555);
    try {
      expect(main(["build", "--trip", "x", "--recordings", recordings, "--jobs", jobs, "--repeat", "2", "--out", locked])).toBe(1);
    } finally {
      chmodSync(locked, 0o755);
    }
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/jobs-x\.json.*: the build is incomplete: no job list was written; 0 session files left$/);
    expect(readdirSync(locked)).toEqual(["sessions"]);
    expect(readdirSync(join(locked, "sessions"))).toEqual([]);
  });

  // m3-results section 37, task 11: a failed build left the OUT/sessions folder it made, empty.
  it("a failed build removes the sessions folder it made (one that was there stays: the test above)", () => {
    const recordings = join(dir, "rec");
    mkdirSync(recordings);
    writeFileSync(join(recordings, "a.jsonl"), file([...s1, ...s2]));
    const jobs = join(dir, "jobs.json");
    writeFileSync(jobs, JSON.stringify([{ ecu: "NVE_65", job: "IDENT" }]));
    // The job list's name is a link to nothing: not "exists" to the check, and its write fails
    // after the session files are written.
    const out = join(dir, "out");
    mkdirSync(out);
    symlinkSync(join(dir, "nowhere", "x"), join(out, "jobs-x.json"));
    expect(main(["build", "--trip", "x", "--recordings", recordings, "--jobs", jobs, "--repeat", "2", "--out", out])).toBe(1);
    expect(err[0]).toMatch(/: the build is incomplete: no job list was written; 0 session files left$/);
    expect(readdirSync(out)).toEqual(["jobs-x.json"]);
  });
});
