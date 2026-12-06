import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { compareAnswers, diffValues, Engine, pathClass, spread, uniqueEcus, type Answer, type ReadOnlyMethod } from "../engine-diff-lib.ts";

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
