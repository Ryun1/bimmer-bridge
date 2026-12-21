import { describe, expect, it } from "vitest";
import type { JobResult } from "../src/apiTypes.js";
import { BridgeError, callCancelled } from "../src/errors.js";
import { isHistoryJobName } from "../src/historyStore.js";
import { WATCH_MAX_RUNS, WATCH_MAX_SECONDS, watchJob } from "../src/watch.js";

function result(sets: Record<string, unknown>[], jobStatus: string | null = "OKAY"): JobResult {
  return { ecu: "NVE_65", job: "STATUS_LESEN", variant: "NVE_65", jobStatus, sets, durationMs: 100 } as JobResult;
}

/** A fake clock: sleep moves it; each run takes `runMs`. */
function fakeTime(runMs = 100) {
  const clock = { t: 10_000 };
  const sleeps: number[] = [];
  const starts: number[] = [];
  return {
    clock,
    sleeps,
    starts,
    now: () => clock.t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock.t += ms;
    },
    /** Wraps a run: records its start and moves the clock by `runMs`. */
    timed: (f: (i: number) => JobResult) => async () => {
      starts.push(clock.t);
      const i = starts.length - 1;
      clock.t += runMs;
      return f(i);
    },
  };
}

describe("watchJob", () => {
  it("prints the first read whole, then only changes with stamps", async () => {
    const values = [1, 1, 2, 2, 2, 3];
    const f = fakeTime();
    const w = await watchJob(
      { runOnce: f.timed((i) => result([{ STAT_TASTE: values[i], STAT_TEXT: i < 3 ? "aus" : "ein an", JOB_STATUS: "OKAY" }])), sleep: f.sleep, now: f.now },
      { intervalSeconds: 2, durationSeconds: 12 },
    );
    expect(w.runs).toBe(6);
    expect(w.stopped).toBeNull();
    const text = w.lines.join("\n");
    // The first read is the whole formatted result.
    expect(w.lines[0]).toMatch(/^NVE_65 STATUS_LESEN: job status OKAY/);
    expect(text).toContain("  STAT_TASTE=1");
    expect(w.lines.slice(1)).toEqual([
      "(1 read without change)",
      "+00:04 STAT_TASTE 1 → 2",
      "+00:06 STAT_TEXT aus → \"ein an\"",
      "(1 read without change)",
      "+00:10 STAT_TASTE 2 → 3",
      "Ran 6 times in 10 s.",
    ]);
    // Run start to run start: each wait is the interval less the run's time.
    expect(f.starts.map((s) => s - 10_000)).toEqual([0, 2000, 4000, 6000, 8000, 10_000]);
  });

  it("names the set when there are several, and fields that appear or go", async () => {
    const reads = [
      [{ A: 1 }, { A: 1 }],
      [{ A: 1 }, { A: 2, B: "x" }],
    ];
    const f = fakeTime();
    const w = await watchJob({ runOnce: f.timed((i) => result(reads[i]!)), sleep: f.sleep, now: f.now }, { intervalSeconds: 1, durationSeconds: 2 });
    expect(w.lines.slice(1, -1)).toEqual(["+00:01 set 2 A 1 → 2", "+00:01 set 2 B (none) → x"]);
  });

  it("never exceeds 45 s or 45 runs", async () => {
    expect(WATCH_MAX_SECONDS).toBe(45);
    expect(WATCH_MAX_RUNS).toBe(45);
    // A duration past the cap is held to 45 s: interval 1 gives runs at 0..44 s.
    const f = fakeTime(10);
    const w = await watchJob({ runOnce: f.timed(() => result([{ A: 1 }])), sleep: f.sleep, now: f.now }, { intervalSeconds: 1, durationSeconds: 600 });
    expect(w.runs).toBe(45);
    expect(Math.max(...f.starts) - 10_000).toBeLessThan(45_000);
    expect(w.lines.at(-2)).toBe("(44 reads without change)");

    // Runs slower than the interval: the next starts right after, never overlapping, never at or after the duration.
    const s = fakeTime(3_000);
    const slow = await watchJob({ runOnce: s.timed(() => result([{ A: 1 }])), sleep: s.sleep, now: s.now }, { intervalSeconds: 1, durationSeconds: 10 });
    expect(s.starts.map((t) => t - 10_000)).toEqual([0, 3000, 6000, 9000]);
    expect(slow.runs).toBe(4);
    expect(s.sleeps).toEqual([]);

    // At most ceil(duration / interval) runs.
    const c = fakeTime(10);
    const capped = await watchJob({ runOnce: c.timed(() => result([{ A: 1 }])), sleep: c.sleep, now: c.now }, { intervalSeconds: 10, durationSeconds: 45 });
    expect(capped.runs).toBe(5);
  });

  it("stops at the first error and prints what it had", async () => {
    const f = fakeTime();
    let calls = 0;
    const w = await watchJob(
      {
        runOnce: f.timed((i) => {
          calls++;
          if (i === 2) throw new BridgeError("telegram_not_allowed", "The telegram check refused a send and has latched shut.");
          return result([{ A: i }]);
        }),
        sleep: f.sleep,
        now: f.now,
      },
      { intervalSeconds: 2, durationSeconds: 30 },
    );
    expect(calls).toBe(3);
    expect(w.runs).toBe(3);
    expect(w.stopped).toBe("Stopped at +00:04: [telegram_not_allowed] The telegram check refused a send and has latched shut.");
    expect(w.lines.slice(1)).toEqual(["+00:02 A 0 → 1", w.stopped, "Ran 3 times in 4 s."]);
    // Nothing more was waited for after the error.
    expect(f.sleeps).toHaveLength(2);
  });

  it("stops after a read whose job status is not OKAY, showing it", async () => {
    const f = fakeTime();
    const w = await watchJob(
      { runOnce: f.timed((i) => result([{ A: i }], i === 2 ? "ERROR_ECU_NACK" : "OKAY")), sleep: f.sleep, now: f.now },
      { intervalSeconds: 2, durationSeconds: 30 },
    );
    expect(f.starts).toHaveLength(3);
    expect(w.runs).toBe(3);
    expect(w.stopped).toBe("Stopped at +00:04: job status ERROR_ECU_NACK");
    expect(w.lines.slice(1)).toEqual(["+00:02 A 0 → 1", "+00:04 job status OKAY → ERROR_ECU_NACK", "+00:04 A 1 → 2", w.stopped, "Ran 3 times in 4 s."]);
    expect(f.sleeps).toHaveLength(2);
  });

  it("a first read whose job status is not OKAY is shown whole, then stops", async () => {
    const f = fakeTime();
    const w = await watchJob(
      { runOnce: f.timed(() => result([{ A: 1 }], "ERROR_ARGUMENT")), sleep: f.sleep, now: f.now },
      { intervalSeconds: 2, durationSeconds: 30 },
    );
    expect(f.starts).toHaveLength(1);
    expect(w.lines[0]).toMatch(/^NVE_65 STATUS_LESEN: job status ERROR_ARGUMENT/);
    expect(w.lines.slice(1)).toEqual(["Stopped at +00:00: job status ERROR_ARGUMENT", "Ran 1 time in 0 s."]);
    expect(f.sleeps).toEqual([]);
  });

  it("a null job status does not stop the watch", async () => {
    const f = fakeTime();
    const w = await watchJob({ runOnce: f.timed(() => result([{ A: 1 }], null)), sleep: f.sleep, now: f.now }, { intervalSeconds: 2, durationSeconds: 6 });
    expect(w.runs).toBe(3);
    expect(w.stopped).toBeNull();
  });

  it("an error on the first run is thrown: there is nothing to show", async () => {
    const f = fakeTime();
    let calls = 0;
    const err = new BridgeError("cable_in_use", "INPA holds the cable.");
    await expect(
      watchJob(
        {
          runOnce: f.timed(() => {
            calls++;
            throw err;
          }),
          sleep: f.sleep,
          now: f.now,
        },
        { intervalSeconds: 2, durationSeconds: 30 },
      ),
    ).rejects.toBe(err);
    expect(calls).toBe(1);
  });
});

describe("isHistoryJobName", () => {
  it("knows the stored-history jobs by name alone, any case", () => {
    expect(isHistoryJobName("status_historienspeicher_lesen_block_3")).toBe(true);
    expect(isHistoryJobName("STATUS_SYSTEMCHECK_PM_INFO_1")).toBe(true);
    expect(isHistoryJobName("STATUS_IBS_MESSWERTE")).toBe(false);
    expect(isHistoryJobName("STATUS_TASTE")).toBe(false);
  });
});

describe("watchJob when the client cancels the call (B20)", () => {
  it("the engine's refusal after a cancel (code cancelled) is the same stop line, and that run did not happen (fix round 3)", async () => {
    const f = fakeTime();
    const w = await watchJob(
      {
        runOnce: f.timed((i) => {
          if (i === 2) throw callCancelled(true);
          return result([{ STAT_TASTE: i, JOB_STATUS: "OKAY" }]);
        }),
        sleep: f.sleep,
        now: f.now,
      },
      { intervalSeconds: 2, durationSeconds: 12 },
    );
    expect(w.runs).toBe(2);
    expect(w.stopped).toBe("Stopped at +00:04: the client cancelled this call; nothing more was sent.");
    expect(w.errorCode).toBeNull();
  });

  it("a cancel that arrived before the first run sends nothing and says so", async () => {
    const f = fakeTime();
    let ran = 0;
    const w = await watchJob(
      { runOnce: f.timed(() => (ran++, result([{ JOB_STATUS: "OKAY" }]))), sleep: f.sleep, now: f.now, cancelled: () => true },
      { intervalSeconds: 2, durationSeconds: 12 },
    );
    expect(ran).toBe(0);
    expect(w.runs).toBe(0);
    expect(w.stopped).toBe("Stopped at +00:00: the client cancelled this call; nothing was sent.");
    expect(w.lines).toEqual(["Stopped at +00:00: the client cancelled this call; nothing was sent.", "Ran 0 times in 0 s."]);
  });

  it("stops between runs: the run in flight finishes, no further run is sent", async () => {
    const f = fakeTime();
    let cancelled = false;
    const w = await watchJob(
      {
        runOnce: f.timed((i) => {
          if (i === 1) cancelled = true;
          return result([{ STAT_TASTE: i, JOB_STATUS: "OKAY" }]);
        }),
        sleep: f.sleep,
        now: f.now,
        cancelled: () => cancelled,
      },
      { intervalSeconds: 2, durationSeconds: 12 },
    );
    expect(w.runs).toBe(2);
    expect(w.stopped).toBe("Stopped at +00:04: the client cancelled this call; nothing more was sent.");
    expect(w.lines.slice(-2)).toEqual(["Stopped at +00:04: the client cancelled this call; nothing more was sent.", "Ran 2 times in 4 s."]);
  });
});
