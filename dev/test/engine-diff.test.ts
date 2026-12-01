import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareAnswers, diffValues, pathClass, spread, type Answer } from "../engine-diff-lib.ts";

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

describe("engine-diff.ts against two fake engines", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "engine-diff-test-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A shell wrapper that starts the fake engine with Node, so the tool can spawn it as a binary. */
  const fake = (name: string, env: Record<string, string>): string => {
    const path = join(dir, name);
    const vars = Object.entries(env)
      .map(([k, v]) => `${k}='${v}'`)
      .join(" ");
    writeFileSync(path, `#!/bin/sh\n${vars} exec '${process.execPath}' '${join(DEV, "test/fakeEngine.ts")}' "$@"\n`);
    chmodSync(path, 0o755);
    return path;
  };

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
});
