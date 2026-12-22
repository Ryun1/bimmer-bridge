// tools/test/ci-plan.test.ts
// scripts/ci-plan.mjs says which CI jobs a change needs. Each test runs the script as a child
// process with the event as its argument and the changed paths on stdin, NUL-separated, the way
// the workflow gives them (git diff --name-only -z).
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), "scripts", "ci-plan.mjs");

const MACOS = { os: "macOS", runner: "macos-latest" };
const LINUX = { os: "Linux", runner: "ubuntu-latest" };
const LINUX_ARM = { os: "Linux aarch64", runner: "ubuntu-24.04-arm" };

function run(args: string[], input = "") {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 30_000, input });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function plan(event: string, paths: string[]): { macos: string; parity: string; legs: { os: string; runner: string }[]; stdout: string } {
  const r = run([event], paths.join("\0"));
  expect(r.status, r.stderr).toBe(0);
  const macos = /^macos=(.*)$/m.exec(r.stdout)?.[1] ?? "";
  const parity = /^parity=(.*)$/m.exec(r.stdout)?.[1] ?? "";
  const legs = JSON.parse(/^release_legs=(.*)$/m.exec(r.stdout)?.[1] ?? "null");
  return { macos, parity, legs, stdout: r.stdout };
}

describe("scripts/ci-plan.mjs: which CI jobs a change needs", () => {
  it("a push, a manual and a scheduled run run everything: the macOS jobs, the parity job and all three Release build legs, macOS first", () => {
    for (const [event, paths] of [["push", []], ["workflow_dispatch", []], ["schedule", []], ["push", ["docs/api.md"]], ["push", ["server/src/config.ts"]]] as [string, string[]][]) {
      const p = plan(event, paths);
      expect(p.macos, event).toBe("true");
      expect(p.parity, event).toBe("true");
      expect(p.legs, event).toEqual([MACOS, LINUX, LINUX_ARM]);
    }
  });

  it("a pull request never builds the macOS Release leg", () => {
    expect(plan("pull_request", ["docs/api.md"]).legs).toEqual([LINUX, LINUX_ARM]);
    expect(plan("pull_request", ["server/src/config.ts"]).legs).toEqual([LINUX, LINUX_ARM]);
  });

  it("every event keeps the two Linux legs a tag releases", () => {
    for (const event of ["push", "pull_request", "workflow_dispatch", "schedule"]) {
      const legs = plan(event, ["server/src/config.ts"]).legs;
      expect(legs, event).toContainEqual({ os: "Linux", runner: "ubuntu-latest" });
      expect(legs, event).toContainEqual({ os: "Linux aarch64", runner: "ubuntu-24.04-arm" });
    }
  });

  it("a pull request that changes only docs skips the macOS jobs", () => {
    const paths = ["docs/tools.md", "README.md", "skills/bimmer-bridge/SKILL.md", "docs/at-the-car/obd-checklist.md", "docs/history/results/x.json"];
    expect(plan("pull_request", paths).macos).toBe("false");
  });

  it("one path that is not a doc runs them", () => {
    for (const paths of [["docs/api.md", "server/src/config.ts"], ["third_party/ediabaslib"], [".github/workflows/ci.yml"], ["VERSION"]]) {
      expect(plan("pull_request", paths).macos, paths.join(" ")).toBe("true");
    }
  });

  it("a deleted code path beside a doc path runs them", () => {
    expect(plan("pull_request", ["ediabasd/src/health.zig", "docs/health.md"]).macos).toBe("true");
  });

  it("a path that only looks like a doc runs them", () => {
    for (const path of ["mydocs/x.txt", "watch/docs/x.png", "notes.md.sh", "docs", "x.MD"]) {
      expect(plan("pull_request", [path]).macos, path).toBe("true");
    }
  });

  it("a pull request with no changed path runs them", () => {
    expect(plan("pull_request", []).macos).toBe("true");
  });

  it("paths are split at NUL only: a newline, a space or a non-ASCII letter stays in its path", () => {
    expect(plan("pull_request", ["docs/a\nserver/b.ts", "docs/é x.md"]).macos).toBe("false");
  });

  it("a pull request runs the parity job when a file it reads changed", () => {
    for (const path of [
      "reference/engine/Core/JobPolicy.cs",
      "reference/harness/coverage/Coverage.csproj",
      "policy/policy.json",
      "policy/cases/jobs/jobs.json",
      "policy/cases/golden/job-cases.json",
      "third_party/ediabaslib",
      "global.json",
      // The fixture SGBDs: what writes them, and the build step.
      "ediabasd/src/testing/fixtures.zig",
      "ediabasd/src/testing/sgbd_builder.zig",
      "ediabasd/src/testing/best_asm.zig",
      "ediabasd/build.zig",
      "ediabasd/build.zig.zon",
      // The reference runs on libkline, whose gate is built from gate/.
      "kline/src/session.zig",
      "gate/src/root.zig",
      // CI: the workflow and the scripts the job runs.
      ".github/workflows/ci.yml",
      "scripts/ci-plan.mjs",
      "scripts/check-skips.sh",
      "scripts/skips.json",
      "scripts/check-golden-rewrite.sh",
      // A reference test reads every project file in the repo.
      "watch/agent/EdiabasAgent.Core/EdiabasAgent.Core.csproj",
    ]) {
      expect(plan("pull_request", [path]).parity, path).toBe("true");
      expect(plan("pull_request", ["server/src/config.ts", path, "docs/api.md"]).parity, path).toBe("true");
    }
  });

  it("a pull request that changes nothing the parity job reads skips it, and keeps the other macOS jobs", () => {
    for (const path of [
      "server/src/config.ts",
      "tools/car-compare.ts",
      "scripts/release.sh",
      "skills/bimmer-bridge/evals/evals.json",
      "watch/server/src/index.ts",
      "obd-ble/build.sh",
      "Formula/bimmer-bridge.rb",
      "ediabasd/src/interp/engine.zig",
      "ediabasd/src/testing/trace_follow.zig",
    ]) {
      const p = plan("pull_request", [path, "docs/api.md"]);
      expect(p.parity, path).toBe("false");
      expect(p.macos, path).toBe("true");
    }
  });

  it("a doc does not run the parity job, wherever it is", () => {
    for (const other of [[], ["server/src/config.ts"]]) {
      expect(plan("pull_request", ["reference/README.md", "policy/README.md", "kline/README.md", "docs/api.md", ...other]).parity).toBe("false");
    }
  });

  it("an unknown path, or no path, runs everything a pull request can", () => {
    for (const paths of [["new-folder/a.zig"], ["VERSION"], [".gitattributes"], ["serverless/a.ts"], ["server"], ["docs/api.md", "x"], []]) {
      const p = plan("pull_request", paths);
      expect(p.macos, paths.join(" ")).toBe("true");
      expect(p.parity, paths.join(" ")).toBe("true");
    }
  });

  it("prints three key=value lines and nothing else, the legs as one line of JSON", () => {
    for (const [event, paths] of [["push", []], ["pull_request", ["docs/api.md"]], ["pull_request", ["VERSION"]]] as [string, string[]][]) {
      expect(plan(event, paths).stdout).toMatch(/^macos=(true|false)\nparity=(true|false)\nrelease_legs=\[.*\]\n$/);
    }
  });

  it("no event, or two arguments, is a usage error: exit 2, nothing on stdout", () => {
    for (const args of [[], ["pull_request", "push"]]) {
      const r = run(args);
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toMatch(/usage/);
    }
  });
});
