// tools/test/check-skips.test.ts
// scripts/check-skips.sh SUITE OS < summary: the skipped count a suite's summary reports, held to its pin in
// scripts/skips.json. The summary lines below are copied from real runs on the dev Mac (2026-12-13); the
// ones with a count that run did not have are the same line with the numbers changed.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SCRIPT = join(repo, "scripts/check-skips.sh");
const SKIPS = join(repo, "scripts/skips.json");

const SUITES = ["kline", "gate", "ediabasd", "kline-archive", "ediabasd-archive", "mcp", "tools", "core", "native", "ediabasd-net", "coverage", "census", "agent", "vm-watch", "serve"];
const OSES = ["macos", "linux"];

const tmp = mkdtempSync(join(tmpdir(), "check-skips-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
/** A pins file that pins `suite` on `os` to `pin`, and nothing else. */
function pinsWith(suite: string, os: string, pin: number): string {
  const path = join(tmp, `skips-${n++}.json`);
  writeFileSync(path, JSON.stringify({ [suite]: { [os]: { count: pin, sites: [] } } }));
  return path;
}

function run(text: string, suite: string, os: string, pins: string) {
  return spawnSync("bash", [SCRIPT, suite, os], { input: text, encoding: "utf8", env: { ...process.env, SKIPS_JSON: pins }, timeout: 20_000 });
}

// Zig 0.16's `--summary all` line (kline, gate and ediabasd on the dev Mac).
const ZIG_KLINE = "Build Summary: 9/9 steps succeeded; 166/169 tests passed (3 skipped)";
const ZIG_GATE = "Build Summary: 5/5 steps succeeded; 14/14 tests passed";
const ZIG_EDIABASD = "Build Summary: 25/25 steps succeeded; 1062/1073 tests passed (11 skipped)";
// dotnet test's result line (xunit 2 on VSTest, .NET 10).
const DOTNET_CORE = "Passed!  - Failed:     0, Passed:  1261, Skipped:     0, Total:  1261, Duration: 1 s - EdiabasAgent.Core.Tests.dll (net10.0)";
// vitest 5.1.0's Tests line (the MCP server's suite, and the tools suite, which is vitest too: `vitest run --root .. --config tools/vitest.config.ts`).
const VITEST_MCP = "      Tests  2302 passed (2302)";
const VITEST_SKIP = "      Tests  22 passed | 1 skipped (23)";
const VITEST_DEV = "      Tests  539 passed (539)";
// python3 -m unittest's last two lines (watch/deploy/test_serve.py: "Ran 82 tests in 2.262s", "OK"; the
// skipped and failed forms from a scratch test file with the same Python 3.15).
const UNITTEST_SERVE = "Ran 82 tests in 2.262s\n\nOK\n";
const UNITTEST_SKIP = "Ran 3 tests in 0.000s\n\nOK (skipped=1)\n";
const UNITTEST_FAILED = "Ran 3 tests in 0.000s\n\nFAILED (failures=1, skipped=1)\n";

describe("scripts/check-skips.sh", () => {
  it.each([
    [ZIG_KLINE, "kline", "macos", 3, 0],
    [ZIG_KLINE.replace("166/169", "165/169").replace("3 skipped", "4 skipped"), "kline", "macos", 3, 1],
    [ZIG_GATE, "gate", "linux", 0, 0],
    [ZIG_GATE, "gate", "linux", 1, 1],
    [ZIG_EDIABASD, "ediabasd", "macos", 11, 0],
    [ZIG_EDIABASD, "ediabasd", "macos", 0, 1],
    [DOTNET_CORE, "core", "macos", 0, 0],
    [DOTNET_CORE.replace("Passed:  1261, Skipped:     0", "Passed:  1260, Skipped:     1"), "ediabasd-net", "macos", 0, 1],
    [VITEST_SKIP, "mcp", "linux", 1, 0],
    [VITEST_SKIP, "mcp", "linux", 2, 1],
    [VITEST_MCP, "mcp", "macos", 0, 0],
    [VITEST_DEV, "tools", "linux", 0, 0],
    ["no summary here", "kline", "macos", 3, 1],
    ["no summary here", "mcp", "linux", 0, 1],
    ["no summary here", "core", "macos", 0, 1],
    ["", "kline", "macos", 0, 1],
    ["", "mcp", "linux", 0, 1],
    ["", "core", "macos", 0, 1],
    ["", "serve", "macos", 0, 1],
    // A build that failed before its tests ran: a Build Summary with no test count.
    ["Build Summary: 3/5 steps succeeded; 1 failed", "kline", "macos", 0, 1],
    [UNITTEST_SERVE, "serve", "macos", 0, 0],
    [UNITTEST_SKIP, "serve", "macos", 1, 0],
    [UNITTEST_SKIP, "serve", "macos", 0, 1],
    [UNITTEST_FAILED, "serve", "linux", 1, 0],
    ["Ran 82 tests in 2.262s\n", "serve", "macos", 0, 1],
  ])("%s for %s on %s with a pin of %i exits %i", (text, suite, os, pin, code) => {
    expect(run(text, suite, os, pinsWith(suite, os, pin)).status).toBe(code);
  });

  it("names both numbers when they differ", () => {
    const r = run(ZIG_KLINE, "kline", "linux", pinsWith("kline", "linux", 4));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("3 skipped");
    expect(r.stderr).toContain("pinned 4");
  });

  it("reads the summary out of a whole log, with colour codes and the lines around it", () => {
    const log = ["\x1b[2m RUN \x1b[22m v5.1.0", "", " Test Files  1 passed (1)", `\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[32m22 passed\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[33m1 skipped\x1b[39m\x1b[2m (23)\x1b[22m`, "   Duration  127ms"].join("\n");
    expect(run(log, "mcp", "linux", pinsWith("mcp", "linux", 1)).status).toBe(0);
    expect(run(`${ZIG_KLINE}\n+- run test 166/169 passed, 3 skipped\n`, "kline", "macos", pinsWith("kline", "macos", 3)).status).toBe(0);
  });

  it("reads scripts/linux-suite.sh's result line, which holds the Build Summary after the suite's name", () => {
    const line = "kline: pass: Build Summary: 9/9 steps succeeded; 165/169 tests passed (4 skipped)";
    expect(run(line, "kline", "linux", pinsWith("kline", "linux", 4)).status).toBe(0);
    expect(run("ediabasd: FAIL: no build summary", "ediabasd", "linux", pinsWith("ediabasd", "linux", 0)).status).toBe(1);
  });

  it("counts a file skipped whole in the Tests line, not the Test Files line", () => {
    const log = " Test Files  52 passed | 1 skipped (53)\n      Tests  2300 passed | 2 skipped (2302)\n";
    expect(run(log, "mcp", "linux", pinsWith("mcp", "linux", 2)).status).toBe(0);
  });

  it("adds the result lines of every test assembly dotnet test ran", () => {
    const two = `${DOTNET_CORE.replace("Skipped:     0", "Skipped:     1")}\n${DOTNET_CORE.replace("Skipped:     0", "Skipped:     2")}\n`;
    expect(run(two, "core", "macos", pinsWith("core", "macos", 3)).status).toBe(0);
    expect(run(two, "core", "macos", pinsWith("core", "macos", 2)).status).toBe(1);
  });

  it("reads a failed run's skips too: the suite's own exit code fails the step, not this script", () => {
    const failed = "Build Summary: 8/9 steps succeeded (1 failed); 165/169 tests passed (3 skipped, 1 failed)";
    expect(run(failed, "kline", "macos", pinsWith("kline", "macos", 3)).status).toBe(0);
    const dotnet = "Failed!  - Failed:     1, Passed:  1259, Skipped:     1, Total:  1261, Duration: 1 s - EdiabasAgent.Core.Tests.dll (net10.0)";
    expect(run(dotnet, "core", "macos", pinsWith("core", "macos", 1)).status).toBe(0);
  });

  it("refuses two summaries where a suite prints one: it cannot tell which is the suite's", () => {
    expect(run(`${ZIG_KLINE}\n${ZIG_KLINE}\n`, "kline", "macos", pinsWith("kline", "macos", 3)).status).toBe(1);
    expect(run(`${VITEST_MCP}\n${VITEST_MCP}\n`, "mcp", "macos", pinsWith("mcp", "macos", 0)).status).toBe(1);
  });

  it("says why when the text holds no summary", () => {
    expect(run("", "kline", "macos", pinsWith("kline", "macos", 0)).stderr).toContain("no Zig Build Summary line");
    expect(run("Build Summary: 3/5 steps succeeded; 1 failed", "kline", "macos", pinsWith("kline", "macos", 0)).stderr).toContain("with a test count");
    expect(run("", "serve", "macos", pinsWith("serve", "macos", 0)).stderr).toContain("no unittest result");
  });

  it("refuses two unittest results: it cannot tell which is the suite's", () => {
    expect(run(`${UNITTEST_SERVE}${UNITTEST_SERVE}`, "serve", "macos", pinsWith("serve", "macos", 0)).status).toBe(1);
  });

  it("does not read another tool's summary for a suite: a vitest line is no Zig summary", () => {
    expect(run(VITEST_MCP, "kline", "macos", pinsWith("kline", "macos", 0)).status).toBe(1);
    expect(run(ZIG_GATE, "core", "macos", pinsWith("core", "macos", 0)).status).toBe(1);
  });

  it("fails for a suite or OS with no pin, and for a suite it does not know", () => {
    expect(run(ZIG_GATE, "gate", "windows", pinsWith("gate", "linux", 0)).status).not.toBe(0);
    expect(run(ZIG_GATE, "gate", "macos", pinsWith("gate", "linux", 0)).status).not.toBe(0);
    expect(run(ZIG_GATE, "xgate", "macos", pinsWith("xgate", "macos", 0)).status).not.toBe(0);
    expect(spawnSync("bash", [SCRIPT, "gate"], { input: ZIG_GATE, encoding: "utf8" }).status).not.toBe(0);
  });
});

describe("scripts/skips.json", () => {
  /** `conditional`: skips that happen only in a setting no pinned run has (not counted). */
  type Pin = { count: number; sites: { at: string; why: string }[]; conditional?: { at: string; why: string }[]; note?: string };
  const pins = JSON.parse(readFileSync(SKIPS, "utf8")) as Record<string, Record<string, Pin>>;

  it("pins every suite on both OSes, and nothing else", () => {
    expect(Object.keys(pins).sort()).toEqual([...SUITES].sort());
    for (const s of SUITES) expect(Object.keys(pins[s] ?? {}).sort(), s).toEqual([...OSES].sort());
  });

  it("gives every skipped test a site and a reason, and no site to a suite that skips nothing", () => {
    for (const s of SUITES)
      for (const os of OSES) {
        const p = pins[s]?.[os] as Pin;
        expect(Number.isInteger(p.count) && p.count >= 0, `${s} ${os}`).toBe(true);
        if (p.count === 0) expect(p.sites, `${s} ${os}`).toEqual([]);
        else expect(p.sites.length, `${s} ${os}`).toBeGreaterThan(0);
        for (const site of [...p.sites, ...(p.conditional ?? [])]) expect(site.why.length, `${s} ${os} ${site.at}`).toBeGreaterThan(0);
      }
  });

  it("names each site by a file and line that still skips", () => {
    for (const s of SUITES)
      for (const os of OSES)
        for (const site of [...(pins[s]?.[os] as Pin).sites, ...((pins[s]?.[os] as Pin).conditional ?? [])]) {
          const m = /^(.+):(\d+)$/.exec(site.at);
          expect(m, site.at).not.toBeNull();
          const file = m?.[1] ?? "";
          const line = m?.[2] ?? "0";
          expect(existsSync(join(repo, file)), site.at).toBe(true);
          const text = readFileSync(join(repo, file), "utf8").split("\n")[Number(line) - 1] ?? "";
          expect(text, site.at).toMatch(/skip/i);
        }
  });
});
