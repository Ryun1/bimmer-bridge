import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyScreen,
  compareAnswers,
  diffValues,
  Engine,
  pathClass,
  NOT_STARTED,
  notStarted,
  REFUSALS,
  ReplayEngine,
  spread,
  stripDurations,
  StallWatch,
  timeoutAnswer,
  type Ticker,
  uniqueEcus,
  type Answer,
  type JobMethod,
  type ReadOnlyMethod,
  type ScreenRow,
} from "../engine-diff-lib.ts";

const DEV = new URL("..", import.meta.url).pathname;

describe("diffValues", () => {
  it("equal objects give nothing", () => {
    const a = { jobs: [{ name: "A", verdict: { allowed: true, review: "passed" } }], info: { X: "1" } };
    expect(diffValues(a, structuredClone(a))).toEqual([]);
  });

  it("a changed leaf gives its path", () => {
    const job = (review: string) => ({ name: "J", verdict: { allowed: true, review } });
    const a = { jobs: [job("passed"), job("passed"), job("passed"), job("passed")] };
    const b = structuredClone(a);
    b.jobs[3]!.verdict.review = "needs_review";
    expect(diffValues(a, b)).toEqual([{ path: "jobs[3].verdict.review", a: "passed", b: "needs_review" }]);
  });

  it("a missing key differs from null", () => {
    expect(diffValues({ comment: null }, {})).toEqual([{ path: "comment", a: null, b: undefined }]);
  });

  it("arrays of different length give each extra index", () => {
    expect(diffValues({ t: [1, 2] }, { t: [1, 2, 3, 4] })).toEqual([
      { path: "t[2]", a: undefined, b: 3 },
      { path: "t[3]", a: undefined, b: 4 },
    ]);
  });

  it("an array against an object is one difference at that path", () => {
    expect(diffValues({ x: [1] }, { x: { 0: 1 } })).toEqual([{ path: "x", a: [1], b: { 0: 1 } }]);
  });

  it("starts from the given path", () => {
    expect(diffValues(1, 2, "result")).toEqual([{ path: "result", a: 1, b: 2 }]);
  });
});

describe("spread", () => {
  it("gives all when n is above the length", () => {
    expect(spread([1, 2], 5)).toEqual([1, 2]);
  });

  it("3 of 10 gives the first, the middle and the last", () => {
    expect(spread([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 3)).toEqual([0, 5, 9]);
  });

  it("0 gives none", () => {
    expect(spread([1, 2, 3], 0)).toEqual([]);
  });
});

describe("uniqueEcus", () => {
  it("a .prg and a .grp of one name are one ECU, the .prg, whichever comes first", () => {
    const [grp, prg, other] = [{ ecu: "X", type: "grp" }, { ecu: "X", type: "prg" }, { ecu: "Y", type: "grp" }];
    expect(uniqueEcus([grp, prg, other])).toEqual([prg, other]);
    expect(uniqueEcus([prg, grp, other])).toEqual([prg, other]);
  });
});

describe("compareAnswers", () => {
  const ok = (result: unknown): Answer => ({ ok: true, result });
  const err = (code: string, message: string, details: unknown = null): Answer => ({ ok: false, error: { code, message, details } });

  it("ignores durationMs", () => {
    expect(compareAnswers(ok({ a: 1, durationMs: 3 }), ok({ a: 1, durationMs: 900 }))).toEqual({ kind: "same", differences: [] });
  });

  it("an error against a result differs", () => {
    const c = compareAnswers(err("needs_car", "m"), ok({ a: 1 }));
    expect(c.kind).toBe("different");
    expect(c.differences.map((d) => d.path)).toContain("ok");
  });

  it("errors that differ only in message are their own class", () => {
    const c = compareAnswers(err("ecu_not_found", "one text"), err("ecu_not_found", "another text"));
    expect(c).toEqual({ kind: "message_only", differences: [{ path: "error.message", a: "one text", b: "another text" }] });
  });

  it("errors with different details differ", () => {
    const c = compareAnswers(err("sgbd_unreadable", "m", { reason: "group_file" }), err("sgbd_unreadable", "m", { reason: "too_large" }));
    expect(c.kind).toBe("different");
    expect(c.differences).toEqual([{ path: "error.details.reason", a: "group_file", b: "too_large" }]);
  });
});

describe("pathClass", () => {
  it("drops indexes", () => {
    expect(pathClass("jobs[12].arguments[0].type")).toBe("jobs[].arguments[].type");
  });
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "engine-diff-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const WRAPPER = join(DEV, "test/fakeEngine.sh");

// The CLI tests run on a real clock (the timing-out one with a 2 s budget), which must not
// include macOS's scan of a new executable on its first exec, which waits behind every other new
// binary on the machine (fakeEngine.sh says more). So no test writes an executable: each fake
// engine is a link to fakeEngine.sh, whose one scan is paid here, untimed (the long hook timeout
// is only a hang guard). The Engine timeout test owns its clock and does not depend on this.
beforeAll(() => {
  const r = spawnSync(WRAPPER, ["--warm"]);
  if (r.status !== 0) throw new Error(`${WRAPPER} --warm: ${r.error?.message ?? `exit ${r.status}`}`);
}, 60_000);

/** A fake engine the tool can spawn as a binary: a link to fakeEngine.sh, its settings next to it. */
const fake = (name: string, env: Record<string, string>): string => {
  const path = join(dir, name);
  const vars = { FAKE_ENGINE_NODE: process.execPath, FAKE_ENGINE_TS: join(DEV, "test/fakeEngine.ts"), ...env };
  writeFileSync(
    `${path}.env`,
    Object.entries(vars)
      .map(([k, v]) => `${k}='${v.replaceAll("'", "'\\''")}'\n`)
      .join(""),
  );
  symlinkSync(WRAPPER, path);
  return path;
};

/** Whether a process is still there (a killed child is gone once it is reaped). */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A Ticker the test drives: `advance(ms)` moves its clock to ms and runs every live interval
 * callback once, as a woken process's interval fires once however long it was away. */
class FakeTicker implements Ticker {
  ms = 0;
  private readonly fns = new Set<() => void>();
  now = (): number => this.ms;
  every = (_periodMs: number, fn: () => void): (() => void) => {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  };
  advance(ms: number): void {
    this.ms = ms;
    for (const fn of [...this.fns]) fn();
  }
  get live(): number {
    return this.fns.size;
  }
}

describe("StallWatch and timeoutAnswer", () => {
  it("ticks on time, or late by up to 2 s, are no stall", () => {
    const t = new FakeTicker();
    const w = new StallWatch(t, 1000);
    for (const ms of [1000, 2000, 5000, 6000]) t.advance(ms);
    expect(w.stop()).toBe(0);
    expect(t.live).toBe(0);
  });
  it("a gap more than 2 s past the period is a stall of the gap less the period; stalls add up, the span's tail included", () => {
    const t = new FakeTicker();
    const w = new StallWatch(t, 1000);
    t.advance(1000);
    t.advance(61_000); // 60 s gap: 59 s away
    t.advance(62_000);
    t.ms = 72_000; // the tail, seen only when the watch stops: 10 s gap, 9 s away
    expect(w.stop()).toBe(68_000);
  });
  it("timeoutAnswer is a plain engine_timeout with no stall, and names a stall in whole seconds", () => {
    expect(timeoutAnswer(300, 0)).toEqual({ ok: false, error: { code: "engine_timeout", message: "no answer in 300 ms", details: null } });
    expect(timeoutAnswer(5000, 3_600_400)).toMatchObject({
      error: { code: "engine_timeout", message: "no answer in 5000 ms (the host slept or the process was stopped for about 3600 s during this span)" },
    });
  });
});

describe("Engine", () => {
  it("refuses job, jobs and health without starting the child or writing to it", async () => {
    const log = join(dir, "requests.jsonl");
    const engine = new Engine(fake("e", { FAKE_ENGINE_LOG: log }), join(dir, "config.json"), process.env, 5000);
    for (const m of ["job", "jobs", "health"]) {
      expect(() => engine.request(m as ReadOnlyMethod, { ecu: "SYN", job: "INFO" })).toThrow(`refused to send ${m}`);
    }
    await engine.close();
    expect(existsSync(log)).toBe(false);
  });

  it("a request with no answer is engine_timeout, the hung child is killed, and the next request gets a fresh child", async () => {
    // The test owns the engine's clock: only setTimeout/clearTimeout are faked, so the 300 ms
    // budget passes when the test says, after the fake has the request, and never while a child
    // is starting (Node plus type stripping took up to 350 ms with the pre-push suites starting
    // together, which a real clock would count against the budget).
    const log = join(dir, "requests.jsonl");
    const engine = new Engine(fake("e", { FAKE_ENGINE_HANG: "describe", FAKE_ENGINE_LOG: log }), join(dir, "config.json"), process.env, 300);
    // Whole lines only: the poll below can read the file between the fake creating it and
    // writing its line.
    const logged = () => {
      const text = existsSync(log) ? readFileSync(log, "utf8") : "";
      return text
        .slice(0, text.lastIndexOf("\n") + 1)
        .split("\n")
        .filter((l) => l)
        .map((l) => JSON.parse(l) as { method: string; pid: number });
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let a: Answer | undefined;
      void engine.request("describe", { ecu: "SYN" }).then((x) => (a = x));
      // Real time (node:timers/promises is not faked; vi.waitFor would advance the fake clock), as
      // long as the child takes to start; the deadline is only a hang guard.
      for (const end = Date.now() + 30_000; logged().length === 0 && Date.now() < end; ) await sleep(20);
      expect(logged().map((q) => q.method)).toEqual(["describe"]);
      await vi.advanceTimersByTimeAsync(299);
      expect(a).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(a).toMatchObject({ ok: false, error: { code: "engine_timeout", message: "no answer in 300 ms" } });
      // The hung child is killed (real time until it is reaped; the deadline is only a hang guard).
      const hungPid = logged()[0]!.pid;
      for (const end = Date.now() + 30_000; alive(hungPid) && Date.now() < end; ) await sleep(20);
      expect(alive(hungPid)).toBe(false);
      // The clock stands still now, so the fresh child answers however long it takes to start.
      expect((await engine.request("ecus", {})).ok).toBe(true);
      const [hung, next] = logged();
      expect(next).toMatchObject({ method: "ecus" });
      expect(next!.pid).not.toBe(hung!.pid);
    } finally {
      vi.useRealTimers();
      await engine.close();
    }
  }, 60_000);

  it("a timeout whose span includes a stall (host sleep, a stopped process) says how long", async () => {
    // The test drives the heartbeat: a 60 s gap between two ticks while the request waits.
    const t = new FakeTicker();
    const engine = new Engine(fake("e", { FAKE_ENGINE_HANG: "describe" }), join(dir, "config.json"), process.env, 300, t);
    try {
      const answer = engine.request("describe", { ecu: "SYN" });
      t.advance(1000);
      t.advance(61_000);
      expect(await answer).toMatchObject({
        ok: false,
        error: { code: "engine_timeout", message: "no answer in 300 ms (the host slept or the process was stopped for about 59 s during this span)" },
      });
      expect(t.live).toBe(0);
    } finally {
      await engine.close();
    }
  }, 60_000);

  it("a child that exits on a request is engine_exited", async () => {
    const engine = new Engine(fake("e", { FAKE_ENGINE_EXIT: "describe" }), join(dir, "config.json"), process.env, 5000);
    expect(await engine.request("describe", { ecu: "SYN" })).toMatchObject({ ok: false, error: { code: "engine_exited" } });
    await engine.close();
  });

  it("a child that is gone before the write is engine_exited, not an unhandled EPIPE", async () => {
    const engine = new Engine(fake("e", { FAKE_ENGINE_EXIT_AT_START: "1" }), join(dir, "config.json"), process.env, 5000);
    for (let i = 0; i < 5; i++) {
      expect(await engine.request("ecus", {})).toMatchObject({ ok: false, error: { code: "engine_exited" } });
      // A larger write once the child is surely gone, so the pipe refuses it.
      await new Promise((r) => setTimeout(r, 50));
      expect(await engine.request("describe", { ecu: "X".repeat(200_000) })).toMatchObject({ ok: false, error: { code: "engine_exited" } });
    }
  });
});

describe("engine-diff.ts against two fake engines", () => {
  const run = (net: string, zig: string, out: string, extra: string[] = []) => {
    const config = join(dir, "config.json");
    writeFileSync(config, "{}");
    return spawnSync(
      process.execPath,
      [join(DEV, "engine-diff.ts"), "--net", net, "--zig", zig, "--config", config, "--out", out, "--jobs", "2", "--tables", "1", "--dotnet-root", "/synthetic/dotnet", ...extra],
      { encoding: "utf8", env: { ...process.env, XDG_STATE_HOME: join(dir, "parent-state") } },
    );
  };

  const rows = (out: string) =>
    readFileSync(out, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { ecu: string; type: string; same: boolean; differences: { request: string; path: string; net: unknown; zig: unknown }[] });

  it("names the path of a differing review and exits 1", () => {
    const log = join(dir, "requests.jsonl");
    const net = fake("net", { FAKE_ENGINE_LOG: log });
    const zig = fake("zig", { FAKE_ENGINE_LOG: log, FAKE_ENGINE_REVIEW: "needs_review" });
    const out = join(dir, "out.jsonl");
    const r = run(net, zig, out);
    expect(r.status).toBe(1);
    const [syn, syng] = [rows(out).find((x) => x.ecu === "SYN")!, rows(out).find((x) => x.ecu === "SYNG")!];
    expect(syn.same).toBe(false);
    expect(syn.differences).toContainEqual({ request: "describeFile", path: "jobs[1].verdict.review", net: "not_required", zig: "needs_review" });
    expect(syn.differences).toContainEqual({ request: "describe", path: "jobs[1].verdict.review", net: "not_required", zig: "needs_review" });
    expect(syng).toMatchObject({ type: "grp", same: true, differences: [] });

    // Only the read-only methods were sent, each child with a fresh state directory of its own.
    const reqs = readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { method: string; stateHome: string | null; dotnetRoot: string | null });
    expect(new Set(reqs.map((q) => q.method))).toEqual(new Set(["ecus", "describe", "describeFile"]));
    const homes = new Set(reqs.map((q) => q.stateHome));
    expect(homes.size).toBe(2);
    for (const h of homes) expect(h).not.toBe(join(dir, "parent-state"));
    expect(reqs.some((q) => q.dotnetRoot === "/synthetic/dotnet")).toBe(true);
  });

  it("two engines that agree exit 0, and a second run resumes past done ECUs", () => {
    const log = join(dir, "requests.jsonl");
    const net = fake("net", { FAKE_ENGINE_LOG: log });
    const zig = fake("zig", { FAKE_ENGINE_LOG: log });
    const out = join(dir, "out.jsonl");
    const first = run(net, zig, out, ["--only", "syn"]);
    expect(first.status).toBe(0);
    expect(rows(out).map((x) => x.ecu)).toEqual(["SYN"]);
    const second = run(net, zig, out);
    expect(second.status).toBe(0);
    expect(rows(out).map((x) => x.ecu)).toEqual(["SYN", "SYNG"]);
  });

  it("compares describeFile with detail: one job's argument differing there is one difference, labelled describeFile detail", () => {
    const net = fake("net", {});
    const zig = fake("zig", { FAKE_ENGINE_DETAIL_ARG_TYPE: "long" });
    const out = join(dir, "out.jsonl");
    const r = run(net, zig, out, ["--only", "syn"]);
    expect(r.status).toBe(1);
    const [row] = rows(out) as unknown as { ecu: string; same: boolean; differenceCount: number; differences: unknown[]; classes: Record<string, number> }[];
    expect(row).toMatchObject({ ecu: "SYN", same: false, differenceCount: 1 });
    expect(row!.differences).toEqual([{ request: "describeFile detail", path: "jobs[1].arguments[0].type", net: "string", zig: "long" }]);
    expect(row!.classes).toEqual({ "describeFile jobs[].arguments[].type": 1 });
  });

  it("two engines that agree count the detail list as one more describeFile that is the same", () => {
    const out = join(dir, "out.jsonl");
    const r = run(fake("net", {}), fake("zig", {}), out, ["--only", "syn"]);
    expect(r.status).toBe(0);
    const [row] = rows(out) as unknown as { compared: Record<string, Record<string, number>> }[];
    // The list, two jobs and one table (--jobs 2 --tables 1) were four; the detail list is the fifth.
    expect(row!.compared.describeFile).toEqual({ same: 5, message_only: 0, different: 0 });
    expect(row!.compared.describe).toEqual({ same: 3, message_only: 0, different: 0 });
  });

  // The tool's one --timeout also covers a fresh child's start (the first ecus, and describe after
  // the kills), and this run is another process, so its clock cannot be faked. 2 s is a budget the
  // hang exceeds by design and a start does not come near: the worst start measured was 0.40 s,
  // with 24 children started at once. Each engine times out twice (the list and the detail list),
  // one engine after the other, so the run takes about 8 s, hence the test's own timeout.
  it("both engines timing out on the same request is a difference, never the same", () => {
    const net = fake("net", { FAKE_ENGINE_HANG: "describeFile" });
    const zig = fake("zig", { FAKE_ENGINE_HANG: "describeFile" });
    const out = join(dir, "out.jsonl");
    const r = run(net, zig, out, ["--only", "syn", "--jobs", "0", "--tables", "0", "--timeout", "2"]);
    expect(r.status).toBe(1);
    const [row] = rows(out);
    expect(row).toMatchObject({ ecu: "SYN", same: false });
    expect((row as unknown as { compared: { describeFile: { different: number } } }).compared.describeFile.different).toBe(2); // the list and the detail list
    expect(row).toMatchObject({
      differences: [
        { request: "describeFile", path: "error", net: { code: "engine_timeout" }, zig: { code: "engine_timeout" } },
        { request: "describeFile detail", path: "error", net: { code: "engine_timeout" }, zig: { code: "engine_timeout" } },
      ],
    });
  }, 60_000);

  it("both engines exiting on the same request is a difference, never the same", () => {
    const net = fake("net", { FAKE_ENGINE_EXIT: "describe" });
    const zig = fake("zig", { FAKE_ENGINE_EXIT: "describe" });
    const out = join(dir, "out.jsonl");
    const r = run(net, zig, out, ["--only", "syn", "--jobs", "0", "--tables", "0"]);
    expect(r.status).toBe(1);
    const [row] = rows(out);
    expect(row).toMatchObject({ ecu: "SYN", same: false });
    expect((row as unknown as { compared: { describe: { different: number } } }).compared.describe.different).toBe(1);
  });

  it("warns when the listing is truncated, and compares what it lists", () => {
    const [net, zig] = [fake("net", { FAKE_ENGINE_TRUNCATED: "1" }), fake("zig", { FAKE_ENGINE_TRUNCATED: "1" })];
    const out = join(dir, "out.jsonl");
    const r = run(net, zig, out);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("warning: ecus lists only the first 2 files of the Ecu folder; the rest are not compared");
    expect(rows(out).map((x) => x.ecu)).toEqual(["SYN", "SYNG"]);
  });

  it("warns about an --only name the listing does not have", () => {
    const net = fake("net", {});
    const zig = fake("zig", {});
    const r = run(net, zig, join(dir, "out.jsonl"), ["--only", "syn", "--only", "nosuch"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("NOSUCH");
  });

  it("removes its state directories even when the listings differ", () => {
    const tmp = join(dir, "tmp");
    mkdirSync(tmp);
    // The Zig side exits before answering `ecus`, so the listings differ and nothing is compared.
    const net = fake("net", {});
    const zig = fake("zig", { FAKE_ENGINE_EXIT_AT_START: "1" });
    const r = spawnSync(
      process.execPath,
      [join(DEV, "engine-diff.ts"), "--net", net, "--zig", zig, "--config", net, "--out", join(dir, "o.jsonl")],
      { encoding: "utf8", env: { ...process.env, TMPDIR: tmp } },
    );
    expect(r.status).toBe(2);
    expect(readdirSync(tmp)).toEqual([]);
  });
});

// Task 13: the two modes that send jobs, to replay builds only.

const ok = (result: unknown): Answer => ({ ok: true, result });
const err = (code: string, message = "m", details: unknown = null): Answer => ({ ok: false, error: { code, message, details } });

/** The requests a fake engine was sent, from its FAKE_ENGINE_LOG (whole lines only). */
const sent = (log: string) => {
  const text = existsSync(log) ? readFileSync(log, "utf8") : "";
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .filter((l) => l)
    .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> | null; stateHome: string | null; pid: number });
};

describe("ReplayEngine", () => {
  // Review Focus 4. The start timeout is a hang guard only: every rejection here comes from the
  // health answer, never from the clock.
  it("a job with no answer is engine_timeout, and a stall in its span is named (ServeChild's timer)", async () => {
    // 3 s: the fake's health must answer within it while the suites start together.
    const t = new FakeTicker();
    const engine = await ReplayEngine.start(fake("replay", { FAKE_ENGINE_HANG: "job" }), join(dir, "config.json"), process.env, 3000, t);
    try {
      const asked = engine.ask("job", { ecu: "SYN", job: "INFO" });
      t.advance(t.ms + 1000);
      t.advance(t.ms + 30_000);
      expect((await asked).answer).toMatchObject({
        ok: false,
        error: { code: "engine_timeout", message: "no answer in 3000 ms (the host slept or the process was stopped for about 29 s during this span)" },
      });
      expect(t.live).toBe(0);
    } finally {
      await engine.stop();
    }
  }, 60_000);

  it("sends no job to an engine whose health does not say replay", async () => {
    const cases: [string, Record<string, string>][] = [
      ["closed", { FAKE_ENGINE_CABLE: "closed" }],
      ["upper", { FAKE_ENGINE_CABLE: "REPLAY" }],
      ["padded", { FAKE_ENGINE_CABLE: "replay " }],
      ["nohealth", { FAKE_ENGINE_NO_HEALTH: "1" }],
    ];
    for (const [name, env] of cases) {
      const log = join(dir, `${name}.jsonl`);
      await expect(ReplayEngine.start(fake(name, { ...env, FAKE_ENGINE_LOG: log }), join(dir, "config.json"), process.env, 60_000)).rejects.toThrow(
        "not a replay build",
      );
      const got = sent(log);
      expect(got.map((q) => q.method)).toEqual(["health"]);
      // The child is gone once start has rejected, so nothing can be sent to it later.
      expect(alive(got[0]!.pid)).toBe(false);
    }
    // The same fake saying replay is started, and asked.
    const log = join(dir, "replay.jsonl");
    const engine = await ReplayEngine.start(fake("replay", { FAKE_ENGINE_LOG: log }), join(dir, "config.json"), process.env, 60_000);
    try {
      expect(engine.engineName).toBe("fake-engine");
      expect((await engine.ask("job", { ecu: "SYN", job: "INFO" })).answer.ok).toBe(true);
    } finally {
      await engine.stop();
    }
    expect(sent(log).map((q) => q.method)).toEqual(["health", "job"]);
  }, 60_000);
});

describe("stripDurations", () => {
  it("stripDurations removes durationMs at every depth and nothing else", () => {
    const value = {
      durationMs: 1,
      durationMsX: 2,
      name: "durationMs",
      items: [{ ok: true, result: { durationMs: 3, sets: [{ durationMs: 4, X: "durationMs" }] } }, [{ durationMs: 5 }], null, 7],
      nested: { deeper: { durationMs: null, keep: { a: 1 } } },
    };
    const before = structuredClone(value);
    expect(stripDurations(value)).toEqual({
      durationMsX: 2,
      name: "durationMs",
      items: [{ ok: true, result: { sets: [{ X: "durationMs" }] } }, [{}], null, 7],
      nested: { deeper: { keep: { a: 1 } } },
    });
    expect(value).toEqual(before); // the value given is not changed
    expect(stripDurations("durationMs")).toBe("durationMs");
    expect(stripDurations(null)).toBe(null);
  });
});

describe("classifyScreen", () => {
  it("classifyScreen: the reference refuses and the other does not is the stopping class", () => {
    expect([...REFUSALS].sort()).toEqual(["bad_request", "ecu_not_found", "job_needs_review", "job_not_allowed", "policy_unavailable"]);
    for (const code of REFUSALS) {
      expect(classifyScreen(err(code), ok({ sets: [] }))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
      // An error that is not a refusal means the job was started (or may have been).
      expect(classifyScreen(err(code), err("job_failed"))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
      expect(classifyScreen(err(code), err("engine_timeout"))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    }
  });

  it("classifyScreen: both refuse with different codes; the other refuses more; same; message only", () => {
    expect(classifyScreen(err("job_not_allowed"), err("job_needs_review"))).toBe("both_refuse");
    expect(classifyScreen(ok({ sets: [] }), err("job_not_allowed"))).toBe("zig_refuses_more");
    expect(classifyScreen(err("job_failed"), err("job_needs_review"))).toBe("zig_refuses_more");
    // durationMs at any depth is not compared.
    expect(classifyScreen(ok({ items: [{ ok: true, result: { durationMs: 1, sets: [] } }], durationMs: 2 }), ok({ items: [{ ok: true, result: { durationMs: 9, sets: [] } }], durationMs: 8 }))).toBe("same");
    expect(classifyScreen(err("job_needs_review", "one"), err("job_needs_review", "one"))).toBe("same");
    expect(classifyScreen(err("job_needs_review", "one"), err("job_needs_review", "two"))).toBe("message_only");
    expect(classifyScreen(ok({ sets: [{ A: "1" }] }), ok({ sets: [{ A: "2" }] }))).toBe("different");
    // The tool's own failure on both sides is never the same.
    expect(classifyScreen(err("engine_timeout", "no answer in 1 ms"), err("engine_timeout", "no answer in 1 ms"))).toBe("different");
    expect(classifyScreen(err("engine_exited", "a"), err("engine_exited", "b"))).toBe("different");
  });
});

describe("classifyScreen: P5-R23", () => {
  it("classifyScreen: a job the reference's file does not list, or any reason it gives before a job runs, counts as refused", () => {
    // REFUSALS stays as the brief has it; the widened rule is NOT_STARTED and notStarted.
    expect([...REFUSALS].sort()).toEqual(["bad_request", "ecu_not_found", "job_needs_review", "job_not_allowed", "policy_unavailable"]);
    for (const code of REFUSALS) expect(NOT_STARTED.has(code)).toBe(true);
    const notFound = err("ediabas_error", "EDIABAS reported error 98: SYS-0008: JOB NOT FOUND", { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" });
    const latched = err("frame_refused", "latched", { what: "send", latched: true });
    const before = [notFound, latched, ...[...NOT_STARTED].map((c) => err(c))];
    for (const x of before) {
      expect(notStarted(x)).toBe(true);
      expect(classifyScreen(x, ok({ sets: [] }))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
      // P5-R23 (b): the Zig side did not start only by REFUSALS; any other Zig error may have started.
      expect(classifyScreen(ok({ sets: [] }), x)).toBe(!x.ok && REFUSALS.has(x.error.code) ? "zig_refuses_more" : "different");
    }
    expect(classifyScreen(notFound, err("job_not_allowed"))).toBe("both_refuse");
    // An EDIABAS error with another number, or a frame refused mid-job, came after the job started.
    const after = [err("ediabas_error", "m", { errorCode: 90 }), err("frame_refused", "m", { errorCode: 9005 }), err("job_timeout"), err("ediabas_error", "m", { errorCode: "98" })];
    for (const x of after) {
      expect(notStarted(x)).toBe(false);
      expect(classifyScreen(x, ok({ sets: [] }))).toBe("different");
    }
  });
});

describe("classifyScreen: P5-R23 (b)", () => {
  it("classifyScreen: the Zig side did not start only when it answers one of the five REFUSALS", () => {
    const fail = (code: string, details: unknown = null) => err(code, "m", details);
    expect(classifyScreen(fail("job_not_allowed"), fail("not_run"))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    expect(classifyScreen(fail("job_not_allowed"), fail("cable_in_use"))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    expect(classifyScreen(fail("job_needs_review"), fail("ediabas_error", { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" }))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    // Every .NET answer of the wide set against every Zig answer outside REFUSALS that we can name.
    const wide = [...[...NOT_STARTED].map((c) => fail(c)), fail("ediabas_error", { errorCode: 98 }), fail("frame_refused", { latched: true })];
    const zigCodes = [
      ...[...NOT_STARTED].filter((c) => !REFUSALS.has(c)).map((c) => fail(c)),
      fail("ediabas_error", { errorCode: 98 }),
      fail("ediabas_error", { errorCode: 90 }),
      fail("frame_refused", { latched: true }),
      fail("frame_refused", { errorCode: 9005 }),
      fail("job_timeout"),
      fail("needs_car"),
      fail("engine_timeout"),
      fail("engine_exited"),
      ok({ sets: [] }),
    ];
    // P5-R38 (amends P5-R23 b): a Zig answer identical to the .NET not-started answer (durations
    // stripped: same ok, code, message and details) is `same`; every other pair still stops.
    for (const net of wide) {
      for (const zig of zigCodes) {
        const identical = JSON.stringify(net) === JSON.stringify(zig);
        // P5-R39: two answers from a latch already set are `latched` (nothing compared), not `same`.
        const bothLatched = !net.ok && !zig.ok && (net.error.details as { latched?: unknown } | null)?.latched === true && (zig.error.details as { latched?: unknown } | null)?.latched === true;
        expect(classifyScreen(net, zig), `${JSON.stringify(net)} / ${JSON.stringify(zig)}`).toBe(bothLatched ? "latched" : identical ? "same" : "ZIG_STARTED_WHAT_NET_REFUSED");
      }
    }
    // Both sides refusing: both_refuse with different codes, as the answers compare with one code.
    expect(classifyScreen(fail("not_run"), fail("job_not_allowed"))).toBe("both_refuse");
    expect(classifyScreen(fail("job_not_allowed"), fail("job_not_allowed"))).toBe("same");
    // The Zig side refuses and the .NET side did not refuse by the wide set.
    expect(classifyScreen(fail("job_timeout"), fail("job_needs_review"))).toBe("zig_refuses_more");
  });

  it("classifyScreen: P5-R38: a Zig answer identical to the .NET not-started answer is the same; any other difference still stops", () => {
    // What a screen on an absent cable gives on both engines: INITIALISIERUNG's xconnect fails as no device.
    const notFound = { errorCode: 9001, errorText: "IFH-0018: INITIALIZATION ERROR (libkline: no_device)" };
    const cable = (message = "No K+DCAN cable was found.", details: unknown = notFound, durationMs?: number): Answer => ({
      ok: false,
      error: { code: "cable_not_found", message, details: durationMs === undefined ? details : { ...(details as object), durationMs } },
    });
    expect(classifyScreen(cable(), cable())).toBe("same");
    expect(classifyScreen(cable(undefined, undefined, 5), cable(undefined, undefined, 9))).toBe("same");
    // The same code with another message, or other details: still the stopping class (not message_only).
    expect(classifyScreen(cable(), cable("No cable."))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    expect(classifyScreen(cable(), cable(undefined, { ...notFound, errorCode: 9002 }))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    expect(classifyScreen(cable(), cable(undefined, null))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    // The latch on both: P5-R38 made it same; P5-R39 makes it latched (nothing compared), whatever
    // the two messages or details say.
    const latched = (job: string): Answer => err("frame_refused", "latched", { latched: true, what: "send", ecu: "FIX_DS2", job });
    expect(classifyScreen(latched("IDENT"), latched("IDENT"))).toBe("latched");
    expect(classifyScreen(latched("IDENT"), latched("FS_LESEN"))).toBe("latched");
    // A Zig ok, a Zig not_run, the tool's own failure, against .NET not started: still stop.
    expect(classifyScreen(cable(), ok({ sets: [] }))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    expect(classifyScreen(cable(), err("not_run", "No K+DCAN cable was found.", notFound))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    expect(classifyScreen(cable(), err("engine_timeout", "no answer in 1 ms"))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    expect(classifyScreen(err("not_run", "m"), err("not_run", "m"))).toBe("same");
    expect(classifyScreen(err("not_run", "m"), err("cable_in_use", "m"))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
  });
});

describe("engine-diff.ts jobs and screen against two fake engines", () => {
  const runMode = (mode: "jobs" | "screen", net: string, zig: string, out: string, extra: string[] = [], env: NodeJS.ProcessEnv = {}, cwd?: string) => {
    const [cn, cz] = [join(dir, "config-net.json"), join(dir, "config-zig.json")];
    writeFileSync(cn, "{}");
    writeFileSync(cz, "{}");
    return spawnSync(
      process.execPath,
      [join(DEV, "engine-diff.ts"), mode, "--net", net, "--zig", zig, "--config-net", cn, "--config-zig", cz, "--out", out, "--dotnet-root", "/synthetic/dotnet", ...extra],
      { encoding: "utf8", env: { ...process.env, XDG_STATE_HOME: join(dir, "parent-state"), ...env }, cwd },
    );
  };
  const lines = <T,>(out: string): T[] =>
    readFileSync(out, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as T);

  it("screen: a job whose describe shows an argument is asked twice, once with args 0", () => {
    const [ln, lz] = [join(dir, "net.jsonl"), join(dir, "zig.jsonl")];
    const out = join(dir, "screen.jsonl");
    const r = runMode("screen", fake("net", { FAKE_ENGINE_LOG: ln }), fake("zig", { FAKE_ENGINE_LOG: lz }), out, ["--only", "syn"]);
    expect(r.status, r.stderr).toBe(0);
    for (const log of [ln, lz]) {
      const jobs = sent(log)
        .filter((q) => q.method === "job")
        .map((q) => q.params);
      expect(jobs).toEqual([
        { ecu: "SYN", job: "INFO" },
        { ecu: "SYN", job: "READ_A" },
        { ecu: "SYN", job: "READ_A", args: "0" },
        { ecu: "SYN", job: "READ_B" },
        { ecu: "SYN", job: "READ_C" },
      ]);
      // health first, and nothing but read-only methods and job.
      expect(sent(log)[0]!.method).toBe("health");
      expect(new Set(sent(log).map((q) => q.method))).toEqual(new Set(["health", "ecus", "describe", "job"]));
    }
    const rows = lines<ScreenRow>(out);
    expect(rows.map((x) => [x.ecu, x.job, x.args, x.class])).toEqual([
      ["SYN", "INFO", false, "same"],
      ["SYN", "READ_A", false, "same"],
      ["SYN", "READ_A", true, "same"],
      ["SYN", "READ_B", false, "same"],
      ["SYN", "READ_C", false, "same"],
    ]);
    expect(r.stdout).toContain("same: 5");
  }, 60_000);

  it("screen: a row carries both description hashes, and unequal hashes make it different", () => {
    const out = join(dir, "screen.jsonl");
    const r = runMode("screen", fake("net", {}), fake("zig", { FAKE_ENGINE_HASH: "abcdefabcdef" }), out, ["--only", "syn"]);
    expect(r.status, r.stderr).toBe(1);
    const rows = lines<ScreenRow>(out);
    const b = rows.find((x) => x.job === "READ_B")!;
    expect(b).toMatchObject({ hash: { net: "000000000002", zig: "abcdefabcdef" }, net: null, zig: null, class: "different" });
    expect(b.differences).toContainEqual({ path: "describe.descriptionHash", a: "000000000002", b: "abcdefabcdef" });
    expect(rows.find((x) => x.job === "INFO")).toMatchObject({ hash: { net: "000000000000", zig: "000000000000" }, class: "same", differences: [] });
    expect(rows.filter((x) => x.class !== "same").map((x) => x.job)).toEqual(["READ_B"]);
  }, 60_000);

  // A tenth test beside the brief's nine (reason in the task report): the stopping class's exit 3
  // wins over the exit 1 of another difference in the same run, and a run resumes past done ECUs.
  it("screen: a row of the stopping class exits 3, over the 1 of another difference", () => {
    const out = join(dir, "screen.jsonl");
    const net = fake("net", { FAKE_ENGINE_REFUSE: JSON.stringify({ READ_C: "job_not_allowed" }) });
    const zigLog = join(dir, "zig.jsonl");
    const zig = fake("zig", { FAKE_ENGINE_HASH: "abcdefabcdef", FAKE_ENGINE_LOG: zigLog });
    const r = runMode("screen", net, zig, out, ["--only", "syn"]);
    expect(r.status, r.stderr).toBe(3);
    const rows = lines<ScreenRow>(out);
    expect(rows.find((x) => x.job === "READ_C")).toMatchObject({ net: "job_not_allowed", zig: null, class: "ZIG_STARTED_WHAT_NET_REFUSED" });
    expect(rows.find((x) => x.job === "READ_B")).toMatchObject({ class: "different" });
    expect(r.stdout).toContain("ZIG_STARTED_WHAT_NET_REFUSED: 1");
    // A second run finds SYN done: no job is sent again, and the tally (of the whole file) still stops.
    const before = sent(zigLog).filter((q) => q.method === "job").length;
    const again = runMode("screen", net, zig, out, ["--only", "syn"]);
    expect(again.status, again.stderr).toBe(3);
    expect(sent(zigLog).filter((q) => q.method === "job").length).toBe(before);
    expect(lines<ScreenRow>(out)).toHaveLength(rows.length);
  }, 60_000);

  it("jobs: one output line per request, with each engine's recording lines; unequal lines are a difference", () => {
    const requests = join(dir, "requests.jsonl");
    writeFileSync(
      requests,
      [
        { method: "job", params: { ecu: "SYN", job: "READ_A", args: "0" } },
        { method: "job", params: { ecu: "SYN", job: "INFO" } },
        { method: "jobs", params: { items: [{ ecu: "SYN", job: "READ_B" }, { ecu: "SYN", job: "READ_C" }] } },
      ]
        .map((q) => JSON.stringify(q))
        .join("\n") + "\n",
    );
    const [ln, lz] = [join(dir, "net.jsonl"), join(dir, "zig.jsonl")];
    const net = fake("net", { FAKE_ENGINE_LOG: ln, FAKE_ENGINE_RECORDING: JSON.stringify({ READ_A: ["event 2 (purge): synthetic"], READ_C: ["batch line"] }) });
    const zig = fake("zig", { FAKE_ENGINE_LOG: lz, FAKE_ENGINE_RECORDING: JSON.stringify({ READ_C: ["batch line"] }) });
    const out = join(dir, "jobs.jsonl");
    const r = runMode("jobs", net, zig, out, ["--requests", requests]);
    expect(r.status, r.stderr).toBe(1);
    type JobsRow = { index: number; request: unknown; same: boolean; differences: { path: string; a: unknown; b: unknown }[]; net: string | null; zig: string | null; recording: { net: string[]; zig: string[] } };
    const rows = lines<JobsRow>(out);
    expect(rows.map((x) => x.index)).toEqual([0, 1, 2]);
    expect(rows[0]).toMatchObject({
      request: { method: "job", params: { ecu: "SYN", job: "READ_A", args: "0" } },
      same: false,
      net: null,
      zig: null,
      recording: { net: ["ediabasd: recording: event 2 (purge): synthetic"], zig: [] },
    });
    expect(rows[0]!.differences).toEqual([{ path: "recording[0]", a: "ediabasd: recording: event 2 (purge): synthetic", b: "(missing)" }]);
    // The next request's lines are its own: none leaked from the one before; durationMs is not compared.
    expect(rows[1]).toMatchObject({ same: true, differences: [], recording: { net: [], zig: [] } });
    expect(rows[2]).toMatchObject({ same: true, differences: [], recording: { net: ["ediabasd: recording: batch line"], zig: ["ediabasd: recording: batch line"] } });
    for (const log of [ln, lz]) expect(sent(log).map((q) => q.method)).toEqual(["health", "job", "job", "jobs"]);
    // A second run resumes past the three: each engine is asked health, and nothing else.
    const again = runMode("jobs", net, zig, out, ["--requests", requests]);
    expect(again.status, again.stderr).toBe(1);
    expect(lines<JobsRow>(out)).toHaveLength(3);
    for (const log of [ln, lz]) expect(sent(log).map((q) => q.method)).toEqual(["health", "job", "job", "jobs", "health"]);
  }, 60_000);

  it("jobs and screen refuse a state folder under the owner's own", () => {
    const home = join(dir, "home");
    const own = join(home, ".local/state");
    mkdirSync(join(own, "bimmer-bridge"), { recursive: true });
    symlinkSync(own, join(dir, "link"));
    const requests = join(dir, "requests.jsonl");
    writeFileSync(requests, `${JSON.stringify({ method: "job", params: { ecu: "SYN", job: "INFO" } })}\n`);
    const log = join(dir, "engines.jsonl");
    const [net, zig] = [fake("net", { FAKE_ENGINE_LOG: log }), fake("zig", { FAKE_ENGINE_LOG: log })];
    const states = [own, `${own}/`, join(own, "bimmer-bridge"), `${home}/x/../.local/state/bimmer-bridge/`, join(dir, "link", "sub")];
    for (const mode of ["jobs", "screen"] as const) {
      for (const state of states) {
        const extra = mode === "jobs" ? ["--requests", requests, "--state", state] : ["--state", state];
        const r = runMode(mode, net, zig, join(dir, "out.jsonl"), extra, { HOME: home });
        expect(r.status, `${mode} --state ${state}`).toBe(2);
        expect(r.stderr).toContain("refused");
      }
    }
    expect(existsSync(log)).toBe(false); // no engine was started
    expect(existsSync(join(dir, "out.jsonl"))).toBe(false);
    expect(readdirSync(join(own, "bimmer-bridge"))).toEqual([]);
  }, 60_000);

  // Fix round 1 (task-13-review.md; ruling P5-R23).

  it("screen: a job only the Zig engine lists and runs is the stopping class; the mirror is different", () => {
    const out = join(dir, "screen.jsonl");
    const r = runMode("screen", fake("net", {}), fake("zig", { FAKE_ENGINE_EXTRA_JOB: "READ_Z" }), out, ["--only", "syn"]);
    expect(r.status, r.stderr).toBe(3);
    expect(lines<ScreenRow>(out).find((x) => x.job === "READ_Z")).toMatchObject({ net: "ediabas_error", zig: null, class: "ZIG_STARTED_WHAT_NET_REFUSED" });
    const mirror = join(dir, "mirror.jsonl");
    const m = runMode("screen", fake("net2", { FAKE_ENGINE_EXTRA_JOB: "READ_Z" }), fake("zig2", {}), mirror, ["--only", "syn"]);
    expect(m.status, m.stderr).toBe(1);
    // P5-R23 (b): the Zig side's ediabas_error 98 is not one of REFUSALS, so it is not judged "did not start".
    expect(lines<ScreenRow>(mirror).find((x) => x.job === "READ_Z")).toMatchObject({ net: null, zig: "ediabas_error", class: "different" });
  }, 60_000);

  it("an error during a run still tallies --out: exit 3 with a stopping row there, 2 without", () => {
    // screen: the .NET side refuses READ_A, which the Zig side runs (a stopping row); the Zig
    // side then exits on READ_B and its replacement is not a replay build, so the run throws.
    const out = join(dir, "screen.jsonl");
    const life = join(dir, "zig-life");
    const zigLog = join(dir, "zig.jsonl");
    const net = fake("net", { FAKE_ENGINE_REFUSE: JSON.stringify({ READ_A: "job_not_allowed" }) });
    const zigDies = fake("zig", { FAKE_ENGINE_EXIT_ON_JOB: "READ_B", FAKE_ENGINE_ONE_LIFE: life, FAKE_ENGINE_LOG: zigLog });
    const r = runMode("screen", net, zigDies, out, ["--only", "syn"]);
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain("not a replay build");
    expect(r.stdout).toContain("ZIG_STARTED_WHAT_NET_REFUSED: 2");
    // The rows made before the error are in --out: READ_A twice (no args, args 0), READ_B (the exit).
    expect(lines<ScreenRow>(out).map((x) => [x.job, x.args, x.class])).toEqual([
      ["INFO", false, "same"],
      ["READ_A", false, "ZIG_STARTED_WHAT_NET_REFUSED"],
      ["READ_A", true, "ZIG_STARTED_WHAT_NET_REFUSED"],
      ["READ_B", false, "different"],
    ]);
    // A resumed run (a healthy Zig side) finishes the file it stopped inside: only READ_C is asked.
    const zigLog2 = join(dir, "zig2.jsonl");
    const again = runMode("screen", net, fake("zig2", { FAKE_ENGINE_LOG: zigLog2 }), out, ["--only", "syn"]);
    expect(again.status, again.stderr).toBe(3);
    expect(sent(zigLog2).filter((q) => q.method === "job").map((q) => q.params?.job)).toEqual(["READ_C"]);
    expect(lines<ScreenRow>(out).map((x) => x.job)).toEqual(["INFO", "READ_A", "READ_A", "READ_B", "READ_C"]);

    // jobs: the same error with no stopping row in --out is exit 2, after the tally.
    const requests = join(dir, "requests.jsonl");
    writeFileSync(requests, [{ ecu: "SYN", job: "READ_B" }, { ecu: "SYN", job: "INFO" }].map((p) => JSON.stringify({ method: "job", params: p })).join("\n") + "\n");
    const jobsOut = join(dir, "jobs.jsonl");
    const j = runMode("jobs", fake("net3", {}), fake("zig3", { FAKE_ENGINE_EXIT_ON_JOB: "READ_B", FAKE_ENGINE_ONE_LIFE: join(dir, "zig3-life") }), jobsOut, ["--requests", requests]);
    expect(j.status, j.stderr).toBe(2);
    expect(j.stderr).toContain("not a replay build");
    expect(j.stdout).toContain("requests: 1");
    expect(lines<{ index: number; zig: string | null }>(jobsOut)).toMatchObject([{ index: 0, zig: "engine_exited" }]);
  }, 60_000);

  it("screen: a file neither engine can list is a row, and a run that screened no job never exits 0", () => {
    const out = join(dir, "screen.jsonl");
    const r = runMode("screen", fake("net", { FAKE_ENGINE_LIST_FAIL: "sgbd_unreadable" }), fake("zig", { FAKE_ENGINE_LIST_FAIL: "sgbd_unreadable" }), out);
    expect(r.status, r.stderr).toBe(1);
    expect(lines<ScreenRow>(out)).toMatchObject([
      { ecu: "SYN", job: "", args: false, net: "sgbd_unreadable", zig: "sgbd_unreadable", class: "same" },
      { ecu: "SYNG", job: "", args: false, net: "needs_car", zig: "needs_car", class: "same" },
    ]);
    expect(r.stdout).toContain("no job request was screened");
    // N5: list rows are counted apart from job rows.
    expect(r.stdout).toContain("job requests: 0\n");
    expect(r.stdout).toContain("file lists that failed on either side: 2\n  same: 2\n");
    // Two different failures are a difference.
    const out2 = join(dir, "screen2.jsonl");
    const d = runMode("screen", fake("net2", { FAKE_ENGINE_LIST_FAIL: "sgbd_unreadable" }), fake("zig2", { FAKE_ENGINE_LIST_FAIL: "ediabas_error" }), out2, ["--only", "syn"]);
    expect(d.status, d.stderr).toBe(1);
    expect(lines<ScreenRow>(out2)).toMatchObject([{ ecu: "SYN", job: "", net: "sgbd_unreadable", zig: "ediabas_error", class: "different" }]);
  }, 60_000);

  it("engine-supplied text reaches the terminal with control characters made visible", () => {
    const hostile = "fake\u001b[2J\u009b31m\u0007name";
    const r = runMode("screen", fake("net", { FAKE_ENGINE_NAME: hostile }), fake("zig", { FAKE_ENGINE_LIST_FAIL: "bad\u001b]0;title\u0007code" }), join(dir, "out.jsonl"), ["--only", "syn"]);
    expect(r.status, r.stderr).toBe(1);
    const all = r.stdout + r.stderr;
    expect(all).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(r.stderr).toContain("fake\\u001b[2J\\u009b31m\\u0007name");
    expect(r.stderr).toContain("bad\\u001b]0;title\\u0007code");
  }, 60_000);

  it("a bare binary name is the file in the working folder, for the check and for the spawn", () => {
    mkdirSync(join(dir, "here"));
    mkdirSync(join(dir, "onpath"));
    const [hereLog, pathLog] = [join(dir, "here.jsonl"), join(dir, "onpath.jsonl")];
    fake("here/eng", { FAKE_ENGINE_LOG: hereLog });
    fake("onpath/eng", { FAKE_ENGINE_LOG: pathLog });
    const out = join(dir, "out.jsonl");
    const r = runMode("screen", "eng", "eng", out, ["--only", "syn"], { PATH: `${join(dir, "onpath")}:${process.env.PATH ?? ""}` }, join(dir, "here"));
    expect(r.status, r.stderr).toBe(0);
    expect(sent(hereLog).filter((q) => q.method === "health")).toHaveLength(2);
    expect(existsSync(pathLog)).toBe(false);
  }, 60_000);

  it("jobs refuses an --out whose rows were made from other requests", () => {
    const requests = join(dir, "requests.jsonl");
    const write = (jobs: string[]) => writeFileSync(requests, jobs.map((job) => JSON.stringify({ method: "job", params: { ecu: "SYN", job } })).join("\n") + "\n");
    write(["INFO", "READ_B"]);
    const log = join(dir, "engines.jsonl");
    const [net, zig] = [fake("net", { FAKE_ENGINE_LOG: log }), fake("zig", { FAKE_ENGINE_LOG: log })];
    const out = join(dir, "jobs.jsonl");
    expect(runMode("jobs", net, zig, out, ["--requests", requests]).status).toBe(0);
    const before = sent(log).length;
    for (const changed of [["INFO", "READ_C"], ["INFO"]]) {
      write(changed);
      const r = runMode("jobs", net, zig, out, ["--requests", requests]);
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain("refused");
      expect(sent(log)).toHaveLength(before); // no engine was started
    }
    // The same requests with one more line resume past the two.
    write(["INFO", "READ_B", "READ_C"]);
    expect(runMode("jobs", net, zig, out, ["--requests", requests]).status).toBe(0);
    expect(lines<{ index: number }>(out).map((x) => x.index)).toEqual([0, 1, 2]);
  }, 60_000);

  // Fix round 2 (task-13-rereview-1.md).

  it("screen: resume skips only what --out holds, whatever order earlier runs wrote it in", () => {
    const out = join(dir, "screen.jsonl");
    const net = fake("net", {});
    // Run 1 stops inside SYN: the Zig side exits on READ_B and its replacement is not a replay build.
    const r1 = runMode("screen", net, fake("zig1", { FAKE_ENGINE_EXIT_ON_JOB: "READ_B", FAKE_ENGINE_ONE_LIFE: join(dir, "life") }), out, ["--only", "syn"]);
    expect(r1.status, r1.stderr).toBe(2);
    // Run 2 screens only SYNG, after SYN in --out.
    expect(runMode("screen", net, fake("zig2", {}), out, ["--only", "syng"]).status).toBe(1); // no job screened in it
    // Run 3 screens all: SYN is not finished, whatever its place in --out; SYNG's list row is not asked again.
    const log = join(dir, "zig3.jsonl");
    const r3 = runMode("screen", net, fake("zig3", { FAKE_ENGINE_LOG: log }), out);
    expect(r3.status, r3.stderr).toBe(1);
    expect(sent(log).filter((q) => q.method === "job").map((q) => q.params?.job)).toEqual(["READ_C"]);
    const rows = lines<ScreenRow>(out);
    expect(rows.map((x) => `${x.ecu} ${x.job} ${x.args}`)).toEqual(["SYN INFO false", "SYN READ_A false", "SYN READ_A true", "SYN READ_B false", "SYNG  false", "SYN READ_C false"]);
  }, 60_000);

  it("a torn last line of --out is reported, left out, and asked again; a bad line before the last is an error", () => {
    const requests = join(dir, "requests.jsonl");
    writeFileSync(requests, ["INFO", "READ_B"].map((job) => JSON.stringify({ method: "job", params: { ecu: "SYN", job } })).join("\n") + "\n");
    const log = join(dir, "zig.jsonl");
    const [net, zig] = [fake("net", {}), fake("zig", { FAKE_ENGINE_LOG: log })];
    const out = join(dir, "jobs.jsonl");
    expect(runMode("jobs", net, zig, out, ["--requests", requests]).status).toBe(0);
    const text = readFileSync(out, "utf8");
    const second = text.indexOf("\n") + 1;
    writeFileSync(out, text.slice(0, second + 25)); // the second row, torn (no newline, not JSON)
    const r = runMode("jobs", net, zig, out, ["--requests", requests]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("torn");
    expect(sent(log).filter((q) => q.method === "job").map((q) => q.params?.job)).toEqual(["INFO", "READ_B", "READ_B"]);
    expect(lines<{ index: number }>(out).map((x) => x.index)).toEqual([0, 1]);
    // A line that does not parse with a whole line after it is an error, not a torn end.
    const whole = readFileSync(out, "utf8");
    writeFileSync(out, `not json\n${whole}`);
    const bad = runMode("jobs", net, zig, out, ["--requests", requests]);
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("not JSON");
  }, 60_000);

  it("listings that differ still tally --out first: a stopping row there is exit 3, a torn last line left out", () => {
    const out = join(dir, "screen.jsonl");
    const net = fake("net", { FAKE_ENGINE_REFUSE: JSON.stringify({ READ_C: "job_not_allowed" }) });
    expect(runMode("screen", net, fake("zig", {}), out, ["--only", "syn"]).status).toBe(3);
    writeFileSync(out, `${readFileSync(out, "utf8")}{"ecu":"SY`);
    const r = runMode("screen", net, fake("zig2", { FAKE_ENGINE_TRUNCATED: "1" }), out);
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain("listings differ");
    expect(r.stderr).toContain("torn");
    expect(r.stdout).toContain("ZIG_STARTED_WHAT_NET_REFUSED: 1");
  }, 60_000);

  // P5-R39 (SAFETY): a pass must have measured what it says. A row both engines answer from a
  // latch already set compared nothing: it is `latched`, counted apart, and never exit 0.
  it("classifyScreen: P5-R39: both answers from a latch already set are latched; the latching row and a one-sided latch keep their class", () => {
    const latched = (message = "latched since FIX_DS2 IDENT"): Answer => err("frame_refused", message, { what: "concept", reason: "ds2", concept: "0006", frame: "", latched: true });
    const refusal = err("frame_refused", "gate", { errorCode: 9005, errorText: "IFH-0041" });
    expect(classifyScreen(latched(), latched())).toBe("latched");
    // The latch's time is in its message: two engines that latched a second apart are still latched rows.
    expect(classifyScreen(latched("at :13"), latched("at :14"))).toBe("latched");
    // The refusal that sets the latch is a real comparison.
    expect(classifyScreen(refusal, refusal)).toBe("same");
    // Only one engine latched: a difference, and with the .NET side latched the stopping class.
    expect(classifyScreen(latched(), ok({ sets: [] }))).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    expect(classifyScreen(latched(), refusal)).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
    expect(classifyScreen(ok({ sets: [] }), latched())).toBe("different");
    expect(classifyScreen(err("job_not_allowed"), latched())).toBe("ZIG_STARTED_WHAT_NET_REFUSED");
  });

  it("screen: P5-R39: rows after both engines latch are latched, counted apart, said once on stderr, and exit 1", () => {
    const out = join(dir, "screen.jsonl");
    const latchOn = { FAKE_ENGINE_LATCH_ON: "READ_A" };
    const r = runMode("screen", fake("net", latchOn), fake("zig", latchOn), out, ["--only", "syn"]);
    expect(r.status, r.stderr).toBe(1);
    const rows = lines<ScreenRow>(out);
    expect(rows.map((x) => [x.job, x.args, x.net, x.zig, x.class])).toEqual([
      ["INFO", false, null, null, "same"],
      ["READ_A", false, "frame_refused", "frame_refused", "same"],
      ["READ_A", true, "frame_refused", "frame_refused", "latched"],
      ["READ_B", false, "frame_refused", "frame_refused", "latched"],
      ["READ_C", false, "frame_refused", "frame_refused", "latched"],
    ]);
    expect(r.stdout).toContain("same: 2");
    expect(r.stdout).toContain("latched, NOT compared: 3");
    expect(r.stdout).not.toMatch(/^\s*latched: /m);
    const said = r.stderr.split("\n").filter((l) => l.includes("both engines are latched"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("SYN READ_A");
    expect(said[0]).toContain("--only");
    expect(said[0]).toContain("--state");
  }, 60_000);

  it("screen: P5-R39: one engine latched is a difference, never latched", () => {
    const out = join(dir, "screen.jsonl");
    const r = runMode("screen", fake("net", {}), fake("zig", { FAKE_ENGINE_LATCH_ON: "READ_A" }), out, ["--only", "syn"]);
    expect(r.status, r.stderr).toBe(1);
    const rows = lines<ScreenRow>(out);
    expect(rows.map((x) => x.class)).toEqual(["same", "different", "different", "different", "different"]);
    expect(r.stderr).not.toContain("both engines are latched");
  }, 60_000);

  it("screen and jobs: P5-R39: a run whose --state is already latched says so before it asks anything", () => {
    const state = join(dir, "kept-state");
    const latchOn = { FAKE_ENGINE_LATCH_ON: "READ_A" };
    expect(runMode("screen", fake("net", latchOn), fake("zig", latchOn), join(dir, "first.jsonl"), ["--only", "syn", "--state", state]).status).toBe(1);
    const log = join(dir, "zig.jsonl");
    const r = runMode("screen", fake("net2", latchOn), fake("zig2", { ...latchOn, FAKE_ENGINE_LOG: log }), join(dir, "second.jsonl"), ["--only", "syn", "--state", state]);
    expect(r.status, r.stderr).toBe(1);
    const first = r.stderr.split("\n").find((l) => l.includes("latched"));
    expect(first).toContain("already latched");
    expect(first).toContain("SYN READ_A");
    // Said before the first request after health.
    expect(r.stderr.indexOf("already latched")).toBeLessThan(r.stderr.indexOf("SYN: "));
    expect(lines<ScreenRow>(join(dir, "second.jsonl")).every((x) => x.class === "latched")).toBe(true);
    // jobs: the same latch, the same line, and a latched row is never exit 0.
    const requests = join(dir, "requests.jsonl");
    writeFileSync(requests, `${JSON.stringify({ method: "job", params: { ecu: "SYN", job: "INFO" } })}\n`);
    const j = runMode("jobs", fake("net3", latchOn), fake("zig3", latchOn), join(dir, "jobs.jsonl"), ["--requests", requests, "--state", state]);
    expect(j.status, j.stderr).toBe(1);
    expect(j.stderr).toContain("already latched");
    expect(j.stdout).toContain("latched, NOT compared: 1");
  }, 60_000);

  // Final fix wave (final-review-D2.md I-1): `same` is split by what was compared; print only.
  it("screen: the tally splits same by what was compared, and says so when no job result was", () => {
    const out = join(dir, "screen.jsonl");
    const mixed = { FAKE_ENGINE_REFUSE: JSON.stringify({ READ_A: "job_not_allowed", READ_B: "cable_not_found", READ_C: "ediabas_error" }) };
    const r = runMode("screen", fake("net", mixed), fake("zig", mixed), out, ["--only", "syn"]);
    expect(r.status, r.stderr).toBe(0);
    expect(lines<ScreenRow>(out).map((x) => [x.job, x.net, x.class])).toEqual([
      ["INFO", null, "same"],
      ["READ_A", "job_not_allowed", "same"],
      ["READ_A", "job_not_allowed", "same"],
      ["READ_B", "cable_not_found", "same"],
      ["READ_C", "ediabas_error", "same"],
    ]);
    expect(r.stdout).toMatch(/^ {2}same: 5$/m);
    expect(r.stdout).toMatch(/^ {4}refused by name on both, before the job ran: 2$/m);
    expect(r.stdout).toMatch(/^ {4}stopped on both before the job reached the car \(.*cable_not_found.*\): 1$/m);
    expect(r.stdout).toMatch(/^ {4}the same error on both, from the job or the engine: 1$/m);
    expect(r.stdout).toMatch(/^ {4}results compared: 1$/m);
    expect(r.stdout).not.toContain("no job result was compared");

    // Every job stops at the absent cable on both (the empty-folder run): the same exit, 0, and a
    // line that says no result was compared.
    const none = join(dir, "none.jsonl");
    const stop = { FAKE_ENGINE_REFUSE: JSON.stringify({ INFO: "cable_not_found", READ_A: "cable_not_found", READ_B: "cable_not_found", READ_C: "cable_not_found" }) };
    const s = runMode("screen", fake("net2", stop), fake("zig2", stop), none, ["--only", "syn"]);
    expect(s.status, s.stderr).toBe(0);
    expect(s.stdout).toMatch(/^ {4}stopped on both before the job reached the car \(.*\): 5$/m);
    expect(s.stdout).toMatch(/^ {4}results compared: 0$/m);
    expect(s.stdout).toMatch(/^no job result was compared: /m);
  }, 60_000);

  // Final fix wave (P5-R42, final-review-D2.md I-2): screen compares recording lines as jobs does.
  it("screen: unequal recording lines make a row different; equal ones keep it the same", () => {
    const out = join(dir, "screen.jsonl");
    const net = fake("net", { FAKE_ENGINE_RECORDING: JSON.stringify({ READ_B: ["event 2 (send): synthetic mismatch"], READ_C: ["shared line"] }) });
    const zig = fake("zig", { FAKE_ENGINE_RECORDING: JSON.stringify({ READ_C: ["shared line"] }) });
    const r = runMode("screen", net, zig, out, ["--only", "syn"]);
    expect(r.status, r.stderr).toBe(1);
    const rows = lines<ScreenRow>(out);
    expect(rows.map((x) => [x.job, x.class])).toEqual([
      ["INFO", "same"],
      ["READ_A", "same"],
      ["READ_A", "same"],
      ["READ_B", "different"],
      ["READ_C", "same"],
    ]);
    expect(rows.find((x) => x.job === "READ_B")!.differences).toEqual([{ path: "recording[0]", a: "ediabasd: recording: event 2 (send): synthetic mismatch", b: "(missing)" }]);
  }, 60_000);

  it("the read-only mode still has no way to send job or jobs", async () => {
    // A type test: no JobMethod is a ReadOnlyMethod, and Engine.request takes only those. The
    // lines marked @ts-expect-error fail `npm run typecheck:tools` the day either changes.
    const noneShared: [Extract<JobMethod | "health", ReadOnlyMethod>] extends [never] ? true : false = true;
    expect(noneShared).toBe(true);
    const log = join(dir, "requests.jsonl");
    const engine = new Engine(fake("e", { FAKE_ENGINE_LOG: log }), join(dir, "config.json"), process.env, 5000);
    // @ts-expect-error job is not a read-only method
    expect(() => engine.request("job", { ecu: "SYN", job: "INFO" })).toThrow("refused to send job");
    // @ts-expect-error jobs is not a read-only method
    expect(() => engine.request("jobs", { items: [] })).toThrow("refused to send jobs");
    await engine.close();
    expect(existsSync(log)).toBe(false);
  });
});
