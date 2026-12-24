import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeError } from "../../src/errors.js";
import { Logger, type LoggerObserver, type LoggerOptions } from "../../src/obd/logger.js";
import { pidByKey, type PidDef } from "../../src/obd/pids.js";
import { defaultObdPolicyPath, loadObdPolicy } from "../../src/obd/policy.js";
import { presetWeights, PRESETS } from "../../src/obd/presets.js";
import { ElmSession } from "../../src/obd/session.js";
import { SessionWriter, slugLabel, type SessionLine } from "../../src/obd/sessionFile.js";
import { FakeElm, type FakeElmOptions, type FakeReply } from "./fakeElm.js";

const POLICY = loadObdPolicy(defaultObdPolicyPath());
const START = Date.parse("2026-12-15T09:00:00.000Z");

/** An ISO 14230-4 frame from the engine module (0x12), spaces on, checksum right. */
function kwp(data: number[]): string {
  const bytes = [0x80 | data.length, 0xf1, 0x12, ...data];
  return [...bytes, bytes.reduce((a, b) => a + b, 0) & 0xff].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}
const rpmReply = (rpm: number) => kwp([0x41, 0x0c, (rpm * 4) >> 8, (rpm * 4) & 0xff]);
const coolantReply = (c: number) => kwp([0x41, 0x05, c + 40]);

/** Wall clock and monotonic clock, moved only by the test (and by the injected sleep). */
class FakeClock {
  wall = START;
  m = 0;
  now(): Date {
    return new Date(this.wall);
  }
  mono(): number {
    return this.m;
  }
  advance(ms: number): void {
    this.wall += ms;
    this.m += ms;
  }
}

/** A reply that costs `ms` of fake time (the bus round trip), then answers `text`. */
const costs =
  (clock: FakeClock, ms: number, text: string | ((n: number) => string)): FakeReply =>
  (n) => {
    clock.advance(ms);
    return typeof text === "string" ? text : text(n);
  };

interface Rig {
  logger: Logger;
  clock: FakeClock;
  elms: FakeElm[];
  sleeps: number[];
  lines: () => Record<string, unknown>[];
  writer: SessionWriter;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "obdlog-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** `scripts[i]` is the i-th reader connection's script (the last one repeats); a script may be a function of the clock. */
function rig(
  scripts: ((clock: FakeClock, elmIndex: number) => Record<string, FakeReply>)[],
  opts: LoggerOptions,
  elmOpts: (i: number) => FakeElmOptions = () => ({}),
  failConnects = 0,
  failMessage = "fake: no link",
  observer?: LoggerObserver,
  /** A line's timeout, in real ms: longer where a busy Mac's delay must not pass for one. */
  timeoutMs = 20,
): Rig {
  const clock = new FakeClock();
  const elms: FakeElm[] = [];
  const sleeps: number[] = [];
  let connects = 0;
  const writer = SessionWriter.create(dir, "test run", { label: "test run", preset: "custom" }, clock.now());
  const logger = new Logger(
    {
      policy: POLICY,
      writer,
      clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.advance(ms);
        await new Promise((r) => setImmediate(r));
      },
      session: async () => {
        connects++;
        if (connects > 1 && connects <= 1 + failConnects) throw new BridgeError("obd_reader_unavailable", failMessage);
        const i = elms.length;
        const script = scripts[Math.min(i, scripts.length - 1)];
        if (!script) throw new Error("no script");
        const elm = new FakeElm(script(clock, i), elmOpts(i));
        elms.push(elm);
        const s = new ElmSession(elm, { timeoutMs, firstTimeoutMs: 10 * timeoutMs });
        await s.init();
        return s;
      },
      ...(observer === undefined ? {} : { observer }),
    },
    opts,
  );
  const lines = () =>
    readFileSync(join(dir, writer.name), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { logger, clock, elms, sleeps, lines, writer };
}

const samplesOf = (lines: Record<string, unknown>[], pid?: string) =>
  lines.filter((l) => l.type === undefined && (pid === undefined || l.pid === pid));
const ofType = (lines: Record<string, unknown>[], type: string) => lines.filter((l) => l.type === type);
const lastLine = (lines: Record<string, unknown>[]) => lines[lines.length - 1] ?? {};

describe("SessionWriter", () => {
  it("names the file YYYY-MM-DDTHHMM-<slug>.jsonl (UTC) and writes the header first", () => {
    const w = SessionWriter.create(dir, "Cold Start! (A9 run)", { label: "Cold Start! (A9 run)", preset: "warmup" }, new Date(START));
    expect(w.name).toBe("2026-12-15T0900-cold-start-a9-run.jsonl");
    w.append({ t: "2026-12-15T09:00:00.080Z", m: 80, pid: "0C", v: 750, lat: 160 });
    w.close();
    const lines = readFileSync(join(dir, w.name), "utf8").split("\n");
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      type: "header",
      format: "bimmer-bridge-obdlog",
      version: 1,
      session: "2026-12-15T0900-cold-start-a9-run",
      label: "Cold Start! (A9 run)",
      preset: "warmup",
    });
    expect(JSON.parse(lines[1] ?? "")).toEqual({ t: "2026-12-15T09:00:00.080Z", m: 80, pid: "0C", v: 750, lat: 160 });
    expect(lines[2]).toBe("");
    expect(() => w.append({ t: "x", m: 0, pid: "0C", v: 1, lat: 1 })).toThrow();
  });

  it("slugs labels to [a-z0-9-], at most 40, 'session' when nothing is left", () => {
    expect(slugLabel("  ../../etc/passwd ")).toBe("etc-passwd");
    expect(slugLabel("x".repeat(60))).toHaveLength(40);
    expect(slugLabel("a".repeat(39) + " b")).toBe("a".repeat(39));
    expect(slugLabel("ÄÖÜ !!")).toBe("session");
  });

  it("never overwrites: a second session in the same minute with the same label gets -2", () => {
    writeFileSync(join(dir, "2026-12-15T0900-drive.jsonl"), "keep\n");
    const w = SessionWriter.create(dir, "drive", {}, new Date(START));
    expect(w.name).toBe("2026-12-15T0900-drive-2.jsonl");
    expect(readFileSync(join(dir, "2026-12-15T0900-drive.jsonl"), "utf8")).toBe("keep\n");
    expect(readdirSync(dir).sort()).toEqual(["2026-12-15T0900-drive-2.jsonl", "2026-12-15T0900-drive.jsonl"]);
  });
});

describe("Logger", () => {
  it("writes samples with t at the middle of the request, m and lat, and ATRV every 10 s, then ends at maxDurationMs", async () => {
    const r = rig(
      [
        (c) => ({
          "010C": costs(c, 160, rpmReply(750)),
          "0105": costs(c, 160, coolantReply(80)),
          ATRV: costs(c, 20, "13.9V"),
        }),
      ],
      { weights: { rpm: 1, coolant: 1 }, maxDurationMs: 25_000 },
    );
    await r.logger.run();
    const lines = r.lines();
    expect(lines[0]?.type).toBe("header");
    // ATRV first (at the start), then the scheduler's picks.
    expect(lines[1]).toEqual({ t: "2026-12-15T09:00:00.010Z", m: 10, pid: "ATRV", v: 13.9, lat: 20 });
    expect(lines[2]).toEqual({ t: "2026-12-15T09:00:00.100Z", m: 100, pid: "0C", v: 750, lat: 160 });
    expect(lines[3]).toEqual({ t: "2026-12-15T09:00:00.260Z", m: 260, pid: "05", v: 80, lat: 160 });
    const volts = samplesOf(lines, "ATRV").map((l) => l.m as number);
    expect(volts).toHaveLength(3);
    for (let i = 1; i < volts.length; i++) expect((volts[i] ?? 0) - (volts[i - 1] ?? 0)).toBeGreaterThanOrEqual(10_000);
    for (let i = 1; i < volts.length; i++) expect((volts[i] ?? 0) - (volts[i - 1] ?? 0)).toBeLessThan(10_200);
    const end = lastLine(lines);
    expect(end).toMatchObject({ type: "end", reason: "duration reached", gaps: 0 });
    expect(end.samples).toBe(samplesOf(lines).length);
    expect(end.m as number).toBeGreaterThanOrEqual(25_000);
    expect(r.logger.status().running).toBe(false);
    // Every line went through the builder: no hand-built text, no overlap.
    expect(r.elms[0]?.overlapped).toEqual([]);
    expect(new Set(r.elms[0]?.written.slice(11))).toEqual(new Set(["ATRV", "010C", "0105"]));
  });

  it.each([
    ["its time limit", "duration reached", 750, false],
    ["the engine off", "engine off", 0, true],
  ])("a log that ends by %s: whether it closes the reader", async (_what, reason, rpm, closes) => {
    const r = rig([(c) => ({ "010C": costs(c, 5_000, rpmReply(rpm)) })], { weights: { rpm: 1 }, maxDurationMs: rpm === 0 ? 3_600_000 : 25_000 });
    let closed = false;
    const running = r.logger.run();
    await Promise.resolve();
    await Promise.resolve();
    r.elms[0]?.onClose(() => (closed = true));
    await running;
    expect(lastLine(r.lines()).reason).toBe(reason);
    expect(closed).toBe(closes);
  });

  it("status reports counts, rates per PID and the last values", async () => {
    const r = rig([(c) => ({ "010C": costs(c, 500, rpmReply(1000)) })], { weights: { rpm: 1 }, maxDurationMs: 600_000 });
    const before = r.logger.status();
    expect(before).toMatchObject({ running: false, samples: 0, gaps: 0 });
    const run = r.logger.run();
    await vi.waitFor(() => expect(r.logger.status().samples).toBeGreaterThan(5));
    const s = r.logger.status();
    expect(s.running).toBe(true);
    expect(s.startedAt).toBe("2026-12-15T09:00:00.000Z");
    expect(s.last["0C"]?.v).toBe(1000);
    expect(s.ratePerPid["0C"]).toBeGreaterThan(1);
    expect(s.ratePerPid["0C"]).toBeLessThanOrEqual(2);
    r.logger.stop("stopped by user");
    await run;
    expect(lastLine(r.lines())).toMatchObject({ type: "end", reason: "stopped by user" });
  });

  it("a link that closes mid-run gives one gap line, reconnects after 1 s and recording resumes", async () => {
    const r = rig(
      [
        (c, i) => ({
          "010C": costs(c, 160, (n) => {
            if (n === 5 && i === 0) queueMicrotask(() => r.elms[0]?.drop("bluetooth link dropped"));
            return rpmReply(800);
          }),
        }),
      ],
      { weights: { rpm: 1 }, maxDurationMs: 5_000 },
    );
    await r.logger.run();
    const lines = r.lines();
    const gaps = ofType(lines, "gap");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ type: "gap", reason: expect.stringContaining("bluetooth link lost"), attempts: 1 });
    expect((gaps[0]?.m1 as number) - (gaps[0]?.m0 as number)).toBeGreaterThanOrEqual(1000);
    expect(r.sleeps).toEqual([1000]);
    expect(r.elms).toHaveLength(2);
    const gapAt = lines.indexOf(gaps[0] ?? {});
    expect(samplesOf(lines.slice(gapAt), "0C").length).toBeGreaterThan(3);
    expect(lastLine(lines)).toMatchObject({ type: "end", reason: "duration reached", gaps: 1 });
    expect(r.logger.status().gaps).toBe(1);
  });

  it("backs off 1/2/4/8/8 s while the reader cannot be reached and closes the gap with the attempt count", async () => {
    const r = rig(
      [
        (c, i) => ({
          "010C": costs(c, 160, (n) => {
            if (n === 3 && i === 0) queueMicrotask(() => r.elms[0]?.drop());
            return rpmReply(800);
          }),
        }),
      ],
      { weights: { rpm: 1 }, maxDurationMs: 60_000 },
      () => ({}),
      5,
    );
    await r.logger.run();
    expect(r.sleeps).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
    expect(ofType(r.lines(), "gap")).toEqual([expect.objectContaining({ attempts: 6 })]);
  });

  it("a reconnect whose opens failed puts the last failure's message on the gap line as lastError", async () => {
    const r = rig(
      [
        (c, i) => ({
          "010C": costs(c, 160, (n) => {
            if (n === 3 && i === 0) queueMicrotask(() => r.elms[0]?.drop());
            return rpmReply(800);
          }),
        }),
      ],
      { weights: { rpm: 1 }, maxDurationMs: 20_000 },
      () => ({}),
      2,
      `The OBD reader "VEEPEAK" (Bluetooth LE) cannot be used: not found\nin the scan ${"x".repeat(300)}`,
    );
    await r.logger.run();
    const gaps = ofType(r.lines(), "gap");
    expect(gaps).toEqual([expect.objectContaining({ attempts: 3, lastError: expect.stringContaining("not found") })]);
    const lastError = gaps[0]?.lastError as string;
    expect(lastError.length).toBeLessThanOrEqual(160);
    expect(lastError).not.toMatch(/[\u0000-\u001f]/);
    expect(r.sleeps).toEqual([1000, 2000, 4000]);
  });

  it("a reconnect that succeeds at the first attempt writes no lastError", async () => {
    const r = rig(
      [
        (c, i) => ({
          "010C": costs(c, 160, (n) => {
            if (n === 3 && i === 0) queueMicrotask(() => r.elms[0]?.drop());
            return rpmReply(800);
          }),
        }),
      ],
      { weights: { rpm: 1 }, maxDurationMs: 5_000 },
    );
    await r.logger.run();
    const gaps = ofType(r.lines(), "gap");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ attempts: 1 });
    expect(gaps[0]).not.toHaveProperty("lastError");
  });

  describe("stop while a reconnect's open is pending", () => {
    /** A logger whose first session drops after a few requests and whose second open waits for the test. */
    function pendingRig() {
      const clock = new FakeClock();
      const writer = SessionWriter.create(dir, "pending open", { label: "pending open", preset: "custom" }, clock.now());
      let calls = 0;
      let opened: () => void = () => {};
      const secondCalled = new Promise<void>((r) => {
        opened = r;
      });
      let settle: { resolve: (s: ElmSession) => void; reject: (e: unknown) => void } = { resolve: () => {}, reject: () => {} };
      const first = new FakeElm({
        "010C": (n) => {
          if (n === 3) queueMicrotask(() => first.drop());
          return rpmReply(800);
        },
      });
      const logger = new Logger(
        {
          policy: POLICY,
          writer,
          clock,
          sleep: async (ms) => {
            clock.advance(ms);
            await new Promise((r) => setImmediate(r));
          },
          session: async () => {
            calls++;
            if (calls === 1) {
              const s = new ElmSession(first, { timeoutMs: 20, firstTimeoutMs: 200 });
              await s.init();
              return s;
            }
            opened();
            return new Promise<ElmSession>((resolve, reject) => {
              settle = { resolve, reject };
            });
          },
        },
        { weights: { rpm: 1 }, maxDurationMs: 600_000 },
      );
      const lines = () =>
        readFileSync(join(dir, writer.name), "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l) as Record<string, unknown>);
      return { logger, secondCalled, settle: () => settle, lines, calls: () => calls };
    }

    it("stop() ends the log while session() is still pending: the end line and one gap line are written", async () => {
      const r = pendingRig();
      const run = r.logger.run();
      await r.secondCalled;
      r.logger.stop("stopped by the user");
      // The open never settles in this test: run() must end without it.
      await run;
      const lines = r.lines();
      expect(lastLine(lines)).toMatchObject({ type: "end", reason: "stopped by the user", gaps: 1 });
      expect(ofType(lines, "gap")).toEqual([expect.objectContaining({ reason: expect.stringContaining("bluetooth link lost"), attempts: 1 })]);
      expect(r.logger.status().running).toBe(false);
      expect(r.calls()).toBe(2);
    });

    it("a session that resolves after the stop is closed, and nothing is written to it", async () => {
      const r = pendingRig();
      const run = r.logger.run();
      await r.secondCalled;
      r.logger.stop("stopped by the user");
      await run;
      const late = new FakeElm();
      const closes: string[] = [];
      late.onClose((w) => closes.push(w));
      r.settle().resolve(new ElmSession(late));
      await vi.waitFor(() => expect(closes).toEqual(["closed"]));
      expect(late.written).toEqual([]);
    });

    it("a session() that rejects after the stop is swallowed (no unhandled rejection)", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (e: unknown) => unhandled.push(e);
      process.on("unhandledRejection", onUnhandled);
      try {
        const r = pendingRig();
        const run = r.logger.run();
        await r.secondCalled;
        r.logger.stop("stopped by the user");
        await run;
        r.settle().reject(new BridgeError("obd_reader_unavailable", "late failure"));
        await new Promise((res) => setTimeout(res, 50));
        expect(unhandled).toEqual([]);
        expect(lastLine(r.lines())).toMatchObject({ type: "end", reason: "stopped by the user" });
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  it("a reader that stopped answering is a lost link once its search time is over: gap, reconnect", async () => {
    const r = rig([(c) => ({ "010C": costs(c, 160, rpmReply(700)) })], { weights: { rpm: 1 }, maxDurationMs: 4_000 }, (i) => (i === 0 ? { dieOn: "010C" } : {}), 0, "", undefined, 100);
    await r.logger.run();
    const lines = r.lines();
    const status = ofType(lines, "error").map((e) => e.status);
    expect(status[0]).toBe("timeout");
    expect(status.length).toBeGreaterThan(1);
    // The PIDs whose turn came meanwhile were never asked.
    expect(new Set(status.slice(1))).toEqual(new Set(["reader_busy"]));
    expect(ofType(lines, "gap")).toEqual([expect.objectContaining({ reason: "reader stopped answering", attempts: 1 })]);
    expect(r.elms).toHaveLength(2);
    expect(r.elms[0]?.written.slice(-3)).toEqual(["010C", "ATI", "ATI"]);
    expect(samplesOf(lines, "0C").length).toBeGreaterThan(3);
  });

  it("a reader that restarts in the middle of a coldstart log (the starter's voltage dip) is set up again: a gap with the reason, then samples, on the same link", async () => {
    const pids = PRESETS.coldstart.map(({ key }) => pidByKey(key) as PidDef);
    const r = rig(
      [
        (c) =>
          Object.fromEntries(
            pids.map((d) => {
              const hex = d.pid.toString(16).toUpperCase().padStart(2, "0");
              return [
                `01${hex}`,
                (n: number) => {
                  c.advance(160);
                  // The third reading of the engine speed: the starter turns.
                  if (d.key === "rpm" && n === 3) {
                    r.elms[0]?.restart({ bootMs: 5, searchMs: 1 });
                    return null;
                  }
                  return kwp([0x41, d.pid, ...Array<number>(d.bytes).fill(0x40)]);
                },
              ];
            }),
          ),
      ],
      { weights: presetWeights("coldstart"), maxDurationMs: 60_000 },
      () => ({}),
      0,
      "",
      undefined,
      600,
    );
    await r.logger.run();
    const lines = r.lines();
    const gaps = ofType(lines, "gap");
    expect(gaps).toEqual([expect.objectContaining({ reason: "reader restarted", attempts: 0 })]);
    expect(r.elms).toHaveLength(1);
    expect(r.sleeps).toEqual([]);
    // Every PID of the preset is read again, with no failed reading: only the request the restart cut has none.
    const after = lines.slice(lines.indexOf(gaps[0] ?? {}) + 1);
    expect(new Set(samplesOf(after).map((l) => l.pid))).toEqual(new Set(["ATRV", ...pids.map((d) => d.pid.toString(16).toUpperCase().padStart(2, "0"))]));
    expect(ofType(lines, "error")).toHaveLength(1);
    expect(ofType(after, "error")).toEqual([]);
    // The first reading after the gap starts after it.
    expect(samplesOf(after)[0]?.m).toBeGreaterThanOrEqual(gaps[0]?.m1 as number);
    expect(lastLine(lines)).toMatchObject({ type: "end", reason: "duration reached", gaps: 1 });
  });

  it("a set-up that a later send finishes: the gap starts at the first send that met the restart", async () => {
    const r = rig([(c) => ({ "010C": costs(c, 160, rpmReply(700)) })], { weights: { rpm: 1 }, voltsEverySec: 1000 }, () => ({}), 0, "", undefined, 100);
    const run = r.logger.run();
    await vi.waitFor(() => expect(r.logger.status().samples).toBeGreaterThan(2));
    // Up again after more than one send's time: the first send times out, others go unsent, a later one sets it up.
    const before = r.logger.status().elapsedMs;
    r.elms[0]?.restart({ bootMs: 350, searchMs: 1 });
    const tick = setInterval(() => r.clock.advance(100), 100);
    await vi.waitFor(() => expect(ofType(r.lines(), "gap")).toHaveLength(1), 5000);
    clearInterval(tick);
    r.logger.stop("done");
    await run;
    const lines = r.lines();
    const gap = ofType(lines, "gap")[0] as { m0: number; m1: number };
    const first = ofType(lines, "error")[0] as { m: number };
    expect(ofType(lines, "gap")[0]).toMatchObject({ reason: "reader restarted" });
    expect(ofType(lines, "error").length).toBeGreaterThan(1);
    expect(gap.m0).toBeGreaterThanOrEqual(before - 200);
    expect(gap.m0).toBeLessThan(first.m);
    expect(gap.m1).toBeGreaterThan(first.m);
    expect(r.elms).toHaveLength(1);
  });

  it("a restart found by a one-shot is a gap too", async () => {
    const script = (c: FakeClock) => ({ "010C": costs(c, 160, rpmReply(700)), "0105": coolantReply(90) });
    const r = rig([script], { weights: { rpm: 1 }, maxDurationMs: 60_000 }, () => ({}), 0, "", undefined, 600);
    const run = r.logger.run();
    await vi.waitFor(() => expect(r.logger.status().samples).toBeGreaterThan(2));
    const one = r.logger.runOneShot(async (s) => {
      r.elms[0]?.restart({ bootMs: 1, searchMs: 1 });
      await new Promise((res) => setTimeout(res, 10));
      return s.send("0105");
    });
    expect(await one).toMatchObject({ kind: "frames", frames: [{ bytes: [0x41, 0x05, 130] }] });
    await run;
    expect(ofType(r.lines(), "gap")).toEqual([expect.objectContaining({ reason: "reader restarted" })]);
    expect(r.elms).toHaveLength(1);
  });

  it("a reply that is not 41 <pid> is an error line 'mismatch', not a sample; an empty frames reply is no_data", async () => {
    const r = rig(
      [
        (c) => ({
          "010C": costs(c, 160, (n) => (n === 1 ? kwp([0x41, 0x0d, 0x20, 0x30]) : n === 2 ? "" : n === 3 ? kwp([0x41, 0x0c, 0x0b]) : rpmReply(900))),
        }),
      ],
      { weights: { rpm: 1 }, maxDurationMs: 1_000 },
    );
    await r.logger.run();
    const lines = r.lines();
    expect(ofType(lines, "error").map((e) => e.status)).toEqual(["mismatch", "no_data", "mismatch"]);
    expect(ofType(lines, "error")[0]).toMatchObject({ pid: "0C" });
    const rpm = samplesOf(lines, "0C");
    expect(rpm.length).toBeGreaterThan(0);
    expect(rpm.every((l) => l.v === 900)).toBe(true);
  });

  it("RPM 0 for 10 fake minutes ends the log with reason 'engine off' (parked car)", async () => {
    const r = rig([(c) => ({ "010C": costs(c, 5_000, rpmReply(0)) })], { weights: { rpm: 1 } });
    await r.logger.run();
    const end = lastLine(r.lines());
    expect(end).toMatchObject({ type: "end", reason: "engine off" });
    expect(end.m as number).toBeGreaterThanOrEqual(600_000);
    expect(end.m as number).toBeLessThan(620_000);
  });

  it("status() after the log ended shows its real length and rates, not ones that grow with the clock", async () => {
    const r = rig([(c) => ({ "010C": costs(c, 5_000, rpmReply(0)) })], { weights: { rpm: 1 } });
    await r.logger.run();
    const end = lastLine(r.lines());
    const st = r.logger.status();
    expect(st.running).toBe(false);
    expect(st.elapsedMs).toBe(end.m);
    const rate = st.ratePerPid["0C"];
    r.clock.advance(3_600_000);
    const later = r.logger.status();
    expect(later.elapsedMs).toBe(end.m);
    expect(later.ratePerPid["0C"]).toBe(rate);
  });

  it("RPM above 0 resets the engine-off timer", async () => {
    const r = rig(
      [(c) => ({ "010C": costs(c, 5_000, (n) => rpmReply(n === 100 ? 650 : 0)) })],
      { weights: { rpm: 1 } },
    );
    await r.logger.run();
    const end = lastLine(r.lines());
    expect(end).toMatchObject({ reason: "engine off" });
    expect(end.m as number).toBeGreaterThanOrEqual(500_000 + 600_000);
  });

  /** Weights with no RPM in them (the `trims` preset before it gained RPM): the logger reads RPM itself, with every ATRV. */
  const NO_RPM_WEIGHTS = { stft_b1: 3, stft_b2: 3, o2_b1s1: 3, o2_b2s1: 3, maf: 2, load: 2, ltft_b1: 1, ltft_b2: 1 };

  /** Those PIDs all answering (ignition on, engine off), RPM 0. */
  const trimsScript = (c: FakeClock, volts: string): Record<string, FakeReply> => ({
    "0106": costs(c, 5_000, kwp([0x41, 0x06, 0x80])),
    "0108": costs(c, 5_000, kwp([0x41, 0x08, 0x80])),
    "0114": costs(c, 5_000, kwp([0x41, 0x14, 0x00, 0xff])),
    "0118": costs(c, 5_000, kwp([0x41, 0x18, 0x00, 0xff])),
    "0110": costs(c, 5_000, kwp([0x41, 0x10, 0x00, 0x00])),
    "0104": costs(c, 5_000, kwp([0x41, 0x04, 0x00])),
    "0107": costs(c, 5_000, kwp([0x41, 0x07, 0x80])),
    "0109": costs(c, 5_000, kwp([0x41, 0x09, 0x80])),
    "010C": costs(c, 20, rpmReply(0)),
    ATRV: costs(c, 20, volts),
  });

  it("a PID list with no RPM in the weights, the DME answering and RPM 0 for 10 fake minutes ends with 'engine off'", async () => {
    const r = rig([(c) => trimsScript(c, "12.6V")], { weights: NO_RPM_WEIGHTS });
    await r.logger.run();
    const lines = r.lines();
    const end = lastLine(lines);
    expect(end).toMatchObject({ type: "end", reason: "engine off" });
    expect(end.m as number).toBeGreaterThanOrEqual(600_000);
    expect(end.m as number).toBeLessThan(620_000);
    // RPM is read once per ATRV, not scheduled: as many 010C as ATRV (the last ATRV may not be followed by one).
    const w = r.elms[0]?.written.slice(10) ?? [];
    const atrv = w.filter((l) => l === "ATRV").length;
    expect(w.filter((l) => l === "010C").length).toBe(atrv);
    for (let i = 0; i < w.length; i++) if (w[i] === "010C") expect(w[i - 1]).toBe("ATRV");
    expect(samplesOf(lines, "0C").length).toBe(atrv);
  });

  it("a PID list with no RPM, low ATRV and RPM 0 ends with 'engine off, low voltage'", async () => {
    const r = rig([(c) => trimsScript(c, "11.8V")], { weights: NO_RPM_WEIGHTS, warnBelowVolts: 12.2 });
    await r.logger.run();
    const end = lastLine(r.lines());
    expect(end).toMatchObject({ type: "end", reason: "engine off, low voltage" });
    expect(end.m as number).toBeGreaterThanOrEqual(120_000);
    expect(end.m as number).toBeLessThan(140_000);
  });

  it("silence (every PID NO DATA) for 10 fake minutes ends with 'engine off', with no_data error lines", async () => {
    const r = rig(
      [(c) => ({ "010C": costs(c, 5_000, "NO DATA"), "0105": costs(c, 5_000, "NO DATA") })],
      { weights: { rpm: 1, coolant: 1 } },
    );
    await r.logger.run();
    const lines = r.lines();
    expect(lastLine(lines)).toMatchObject({ type: "end", reason: "engine off" });
    expect(ofType(lines, "error").every((e) => e.status === "no_data")).toBe(true);
    expect(samplesOf(lines).every((l) => l.pid === "ATRV")).toBe(true);
  });

  it("low voltage with the engine off for lowVoltStopMs ends with 'engine off, low voltage'", async () => {
    const r = rig(
      [(c) => ({ "010C": costs(c, 5_000, rpmReply(0)), ATRV: costs(c, 20, "11.8V") })],
      { weights: { rpm: 1 }, warnBelowVolts: 12.2 },
    );
    await r.logger.run();
    const end = lastLine(r.lines());
    expect(end).toMatchObject({ type: "end", reason: "engine off, low voltage" });
    expect(end.m as number).toBeGreaterThanOrEqual(120_000);
    expect(end.m as number).toBeLessThan(140_000);
  });

  it("a wall-clock jump beyond the monotonic delta writes a 'mac slept' gap", async () => {
    let jumped = false;
    const r = rig(
      [
        (c) => ({
          "010C": costs(c, 160, (n) => {
            if (n === 4 && !jumped) {
              jumped = true;
              c.wall += 3_600_000;
            }
            return rpmReply(750);
          }),
        }),
      ],
      { weights: { rpm: 1 }, maxDurationMs: 2_000 },
    );
    await r.logger.run();
    const gaps = ofType(r.lines(), "gap");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ reason: "mac slept", attempts: 0 });
    expect(Date.parse(gaps[0]?.to as string) - Date.parse(gaps[0]?.from as string)).toBeGreaterThanOrEqual(3_600_000);
  });

  describe("a sleep the monotonic clock runs through (as Node's does on a Mac)", () => {
    const HOUR = 3_600_000;

    it("a loop turn far longer than its timeouts is a 'mac slept' gap over the whole sleep", async () => {
      const r = rig(
        [
          (c) => ({
            "010C": costs(c, 160, (n) => {
              if (n === 4) c.advance(HOUR);
              if (n === 8) r.logger.stop("stopped by user");
              return rpmReply(750);
            }),
          }),
        ],
        { weights: { rpm: 1 } },
      );
      await r.logger.run();
      const gaps = ofType(r.lines(), "gap");
      expect(gaps).toEqual([expect.objectContaining({ reason: "mac slept", attempts: 0 })]);
      expect((gaps[0]?.m1 as number) - (gaps[0]?.m0 as number)).toBeGreaterThanOrEqual(HOUR);
      expect(Date.parse(gaps[0]?.to as string) - Date.parse(gaps[0]?.from as string)).toBeGreaterThanOrEqual(HOUR);
    });

    it("is noted before the link it cost: 'mac slept', then the reconnect's gap", async () => {
      const r = rig(
        [
          (c, i) => ({
            "010C": costs(c, 160, (n) => {
              if (i === 0 && n === 4) {
                c.advance(HOUR);
                queueMicrotask(() => r.elms[0]?.drop());
              }
              if (i === 1 && n === 4) r.logger.stop("stopped by user");
              return rpmReply(750);
            }),
          }),
        ],
        { weights: { rpm: 1 } },
      );
      await r.logger.run();
      const gaps = ofType(r.lines(), "gap");
      expect(gaps.map((g) => g.reason)).toEqual(["mac slept", expect.stringContaining("bluetooth link lost")]);
      expect(gaps[1]?.m0).toBe(gaps[0]?.m1);
    });

    it("is noted before the time limit it ran past ends the log", async () => {
      const r = rig(
        [(c) => ({ "010C": costs(c, 160, (n) => (n === 4 ? (c.advance(HOUR), rpmReply(750)) : rpmReply(750))) })],
        { weights: { rpm: 1 }, maxDurationMs: 60_000 },
      );
      await r.logger.run();
      expect(ofType(r.lines(), "gap").map((g) => g.reason)).toEqual(["mac slept"]);
      expect(lastLine(r.lines())).toMatchObject({ type: "end", reason: "duration reached", gaps: 1 });
    });

    it("a slow reply and a long one-shot are no sleep", async () => {
      const r = rig(
        [(c) => ({ "010C": costs(c, 160, (n) => (n === 4 ? (c.advance(4000), rpmReply(750)) : rpmReply(750))) })],
        { weights: { rpm: 1 } },
      );
      const run = r.logger.run();
      await vi.waitFor(() => expect(r.logger.status().samples).toBeGreaterThan(5));
      await r.logger.runOneShot(async () => r.clock.advance(120_000));
      const after = r.logger.status().samples;
      await vi.waitFor(() => expect(r.logger.status().samples).toBeGreaterThan(after + 2));
      r.logger.stop("stopped by user");
      await run;
      expect(ofType(r.lines(), "gap")).toEqual([]);
    });
  });

  it.each([
    ["shorter than the reader's search time", 150, []],
    ["longer than it", 230, ["ATI"]],
  ])("a bus search %s keeps the session: no gap, and the PIDs after it are read", async (_, ms, overlapped) => {
    const r = rig(
      [(c) => ({ "010C": costs(c, 160, (n) => (n === 2 ? "SEARCHING...\rUNABLE TO CONNECT" : rpmReply(700 + n))) })],
      { weights: { rpm: 1 }, maxDurationMs: 2_000 },
      () => ({ delayFor: { "010C": (n) => (n === 2 ? ms : 0) } }),
    );
    await r.logger.run();
    const lines = r.lines();
    expect(r.elms).toHaveLength(1);
    expect(ofType(lines, "gap")).toEqual([]);
    expect(r.elms[0]?.overlapped).toEqual(overlapped);
    const status = ofType(lines, "error").map((e) => e.status);
    expect(status[0]).toBe("timeout");
    expect(new Set(status.slice(1))).toEqual(new Set(["reader_busy"]));
    // Each value is its own request's: 701, then from the third request on.
    expect(samplesOf(lines, "0C").map((l) => l.v).slice(0, 4)).toEqual([701, 703, 704, 705]);
  });

  it("a prompt lost once does not cost a reconnect", async () => {
    const r = rig([(c) => ({ "010C": costs(c, 160, rpmReply(700)) })], { weights: { rpm: 1 }, maxDurationMs: 2_000 }, () => ({ losePromptOf: ["010C", 2] }));
    await r.logger.run();
    expect(r.elms).toHaveLength(1);
    expect(ofType(r.lines(), "gap")).toEqual([]);
    expect(samplesOf(r.lines(), "0C").length).toBeGreaterThan(3);
  });

  it("status() gives the engine's last value when it has one, else the first other module's, and says which", async () => {
    const from = (source: number, rpm: number) => {
      const bytes = [0x84, 0xf1, source, 0x41, 0x0c, (rpm * 4) >> 8, (rpm * 4) & 0xff];
      return [...bytes, bytes.reduce((a, b) => a + b, 0) & 0xff].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
    };
    const last = async (answers: string[]) => {
      const r = rig([(c) => ({ "010C": costs(c, 1000, (n) => answers[n - 1] ?? "NO DATA") })], { weights: { rpm: 1 }, maxDurationMs: 6_000 });
      await r.logger.run();
      return r.logger.status().last["0C"];
    };
    expect(await last([from(0x18, 640), from(0x12, 750), from(0x18, 641)])).toMatchObject({ v: 750 });
    expect(await last([from(0x12, 750), from(0x18, 641)])).not.toHaveProperty("src");
    expect(await last([from(0x18, 640), from(0x19, 10)])).toMatchObject({ v: 640, src: "18" });
  });

  describe("two modules answer, the gearbox (18) before the engine (12)", () => {
    const from = (source: number, data: number[]) => {
      const bytes = [0x80 | data.length, 0xf1, source, ...data];
      return [...bytes, bytes.reduce((a, b) => a + b, 0) & 0xff].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
    };
    const rpmFrom = (source: number, rpm: number) => from(source, [0x41, 0x0c, (rpm * 4) >> 8, (rpm * 4) & 0xff]);

    it("a sample is the engine's; one only another module answered carries that module as src", async () => {
      const r = rig(
        [(c) => ({ "010C": costs(c, 160, (n) => (n === 2 ? rpmFrom(0x18, 640) : `${rpmFrom(0x18, 640)}\r${rpmFrom(0x12, 750)}`)) })],
        { weights: { rpm: 1 }, maxDurationMs: 1_000 },
      );
      await r.logger.run();
      const rpm = samplesOf(r.lines(), "0C");
      expect(rpm.length).toBeGreaterThan(3);
      expect(rpm.map((l) => [l.v, l.src]).slice(0, 4)).toEqual([
        [750, undefined],
        [640, "18"],
        [750, undefined],
        [750, undefined],
      ]);
      expect("src" in (rpm[0] ?? {})).toBe(false);
    });
  });

  it("a one-shot during logging gets its reply and runs between two logger requests", async () => {
    const r = rig(
      [(c) => ({ "010C": costs(c, 160, rpmReply(750)), "0105": costs(c, 160, coolantReply(90)) })],
      { weights: { rpm: 1 }, maxDurationMs: 600_000 },
    );
    const run = r.logger.run();
    await vi.waitFor(() => expect(r.logger.status().samples).toBeGreaterThan(3));
    const reply = await r.logger.runOneShot(async (s) => {
      const a = await s.send("0105");
      const b = await s.send("0105");
      return [a, b];
    });
    expect(reply[0]).toMatchObject({ kind: "frames", frames: [{ source: 0x12, bytes: [0x41, 0x05, 130] }] });
    await vi.waitFor(() => expect(r.logger.status().samples).toBeGreaterThan(8));
    r.logger.stop("stopped by user");
    await run;
    const w = r.elms[0]?.written ?? [];
    const i = w.indexOf("0105");
    expect(["010C", "ATRV"]).toContain(w[i - 1]);
    expect(w[i + 1]).toBe("0105");
    expect(["010C", "ATRV"]).toContain(w[i + 2]);
    expect(r.elms[0]?.overlapped).toEqual([]);
    // The one-shot's lines are not logged as samples.
    expect(samplesOf(r.lines(), "05")).toEqual([]);
  });

  it("a one-shot queued when the link drops, or asked for during the reconnect, is rejected at once (not left waiting)", async () => {
    let queued: Promise<unknown> | null = null;
    let during: Promise<unknown> | null = null;
    const r = rig(
      [
        (c, i) => ({
          "010C": costs(c, 160, (n) => {
            if (n === 5 && i === 0) {
              queueMicrotask(() => {
                queued = r.logger.runOneShot(async () => 1);
                queued.catch(() => {});
                r.elms[0]?.drop("bluetooth link dropped");
                setImmediate(() => {
                  during = r.logger.runOneShot(async () => 2);
                  during.catch(() => {});
                });
              });
            }
            return rpmReply(800);
          }),
        }),
      ],
      { weights: { rpm: 1 }, maxDurationMs: 60_000 },
      () => ({}),
      3,
    );
    await r.logger.run();
    expect(queued).not.toBeNull();
    expect(during).not.toBeNull();
    await expect(queued).rejects.toMatchObject({ code: "obd_reader_unavailable", message: expect.stringContaining("reconnecting") });
    await expect(during).rejects.toMatchObject({ code: "obd_reader_unavailable", message: expect.stringContaining("reconnecting") });
    expect(ofType(r.lines(), "gap")).toHaveLength(1);
  });

  it("a one-shot with no log running is refused; one pending at the end is rejected", async () => {
    const r = rig([(c) => ({ "010C": costs(c, 160, rpmReply(750)) })], { weights: { rpm: 1 }, maxDurationMs: 1_000 });
    await expect(r.logger.runOneShot(async () => 1)).rejects.toMatchObject({ code: "obd_reader_unavailable" });
    await r.logger.run();
    await expect(r.logger.runOneShot(async () => 1)).rejects.toMatchObject({ code: "obd_reader_unavailable" });
  });

  it("refuses an unknown PID key before anything is written", () => {
    const clock = new FakeClock();
    const writer = SessionWriter.create(dir, "x", {}, clock.now());
    expect(
      () =>
        new Logger(
          { policy: POLICY, writer, clock, sleep: async () => {}, session: async () => Promise.reject(new Error("unused")) },
          { weights: { not_a_pid: 1 } },
        ),
    ).toThrow(/not_a_pid/);
  });

  it("the first connection failing writes an end line and rejects run()", async () => {
    const clock = new FakeClock();
    const writer = SessionWriter.create(dir, "x", {}, clock.now());
    const logger = new Logger(
      {
        policy: POLICY,
        writer,
        clock,
        sleep: async () => {},
        session: async () => Promise.reject(new BridgeError("obd_reader_unavailable", "no reader")),
      },
      { weights: { rpm: 1 } },
    );
    await expect(logger.run()).rejects.toMatchObject({ code: "obd_reader_unavailable" });
    const lines = readFileSync(join(dir, writer.name), "utf8").trim().split("\n");
    expect(JSON.parse(lines[lines.length - 1] ?? "")).toMatchObject({ type: "end", reason: "reader unavailable (obd_reader_unavailable)", samples: 0 });
  });

  describe("the observer", () => {
    /** A run whose first reader drops after its third RPM request, then reconnects and records to 5 s. */
    const dropRun = (observer?: LoggerObserver) => {
      const r: Rig = rig(
        [
          (c, i) => ({
            "010C": costs(c, 160, (n) => {
              if (n === 3 && i === 0) queueMicrotask(() => r.elms[0]?.drop("bluetooth link dropped"));
              return rpmReply(800);
            }),
          }),
        ],
        { weights: { rpm: 1 }, maxDurationMs: 5_000 },
        () => ({}),
        0,
        "fake: no link",
        observer,
      );
      return r;
    };

    it("sees every line after it is written, in file order, and each link change around the reconnect", async () => {
      const seen: unknown[] = [];
      /** For each line the observer is told of: the line, and the file's last line at that moment. */
      const fileAtCall: { told: unknown; fileLast: unknown }[] = [];
      let r: Rig | undefined;
      const r1 = dropRun({
        line: (l) => {
          // Only record here: the logger swallows a throw from the observer, an assertion's too.
          fileAtCall.push({ told: JSON.parse(JSON.stringify(l)), fileLast: r?.lines().at(-1) });
          seen.push({ line: l });
        },
        link: (up, reason) => seen.push(reason === undefined ? { link: up } : { link: up, reason }),
      });
      r = r1;
      await r1.logger.run();
      const lines = r1.lines();
      // Written before the observer hears of it: the file already ended with each line it was told of.
      expect(fileAtCall.length).toBeGreaterThan(5);
      for (const c of fileAtCall) expect(c.fileLast).toEqual(c.told);
      const fromObserver = seen.filter((e): e is { line: unknown } => typeof e === "object" && e !== null && "line" in e).map((e) => e.line);
      // Every line but the header (written by SessionWriter.create, not by the logger).
      expect(fromObserver).toEqual(lines.slice(1));
      const gapAt = seen.findIndex((e) => (e as { line?: { type?: string } }).line?.type === "gap");
      const gap = lines.find((l) => l.type === "gap");
      const links = seen.filter((e) => typeof e === "object" && e !== null && "link" in e);
      expect(links).toEqual([{ link: false, reason: gap?.reason }, { link: true }]);
      // link(false) at the start of the reconnect, link(true) when it has a session: both before the gap line.
      expect(seen.indexOf(links[0])).toBeLessThan(seen.indexOf(links[1]));
      expect(seen.indexOf(links[1])).toBeLessThan(gapAt);
      expect(gap?.reason).toEqual(expect.stringContaining("bluetooth link lost"));
    });

    it("a reconnect ended by stop() gives link(false) and no link(true)", async () => {
      const links: [boolean, string | undefined][] = [];
      const r = rig(
        [
          (c, i) => ({
            "010C": costs(c, 160, (n) => {
              if (n === 3 && i === 0) queueMicrotask(() => r.elms[0]?.drop());
              return rpmReply(800);
            }),
          }),
        ],
        { weights: { rpm: 1 }, maxDurationMs: 600_000 },
        () => ({}),
        1000,
        "fake: no link",
        { line: () => {}, link: (up, reason) => links.push([up, reason]) },
      );
      const run = r.logger.run();
      await vi.waitFor(() => expect(r.sleeps.length).toBeGreaterThan(1));
      r.logger.stop("stopped by user");
      await run;
      expect(links).toEqual([[false, expect.stringContaining("bluetooth link lost")]]);
    });

    it("is told of the end even when the end line cannot be written, with the error's code and no file path", async () => {
      const seen: SessionLine[] = [];
      const links: boolean[] = [];
      const r: Rig = rig(
        [
          (c) => ({
            "010C": costs(c, 160, (n) => {
              if (n === 3) {
                r.writer.append = () => {
                  throw Object.assign(new Error("ENOSPC: no space left on device, open '/data/someone/log.jsonl'"), { code: "ENOSPC" });
                };
              }
              return rpmReply(800);
            }),
          }),
        ],
        { weights: { rpm: 1 }, maxDurationMs: 5_000 },
        () => ({}),
        0,
        "fake: no link",
        { line: (l) => seen.push(l), link: (up) => links.push(up) },
      );
      await expect(r.logger.run()).rejects.toThrow(/ENOSPC/);
      expect(seen.at(-1)).toMatchObject({ type: "end", reason: "error (ENOSPC)", samples: 2 + samplesOf(r.lines(), "ATRV").length });
      expect(ofType(r.lines(), "end")).toEqual([]);
      expect(r.logger.status().running).toBe(false);
    });

    it("an observer that throws changes nothing: the same lines are written as with no observer", async () => {
      const plain = dropRun();
      await plain.logger.run();
      let calls = 0;
      const throwing = dropRun({
        line: () => {
          calls++;
          throw new Error("observer line");
        },
        link: () => {
          calls++;
          throw new Error("observer link");
        },
      });
      await throwing.logger.run();
      expect(calls).toBeGreaterThan(5);
      expect(throwing.lines().slice(1)).toEqual(plain.lines().slice(1));
      expect(throwing.logger.status()).toEqual(plain.logger.status());
      expect(throwing.sleeps).toEqual(plain.sleeps);
    });
  });
});
