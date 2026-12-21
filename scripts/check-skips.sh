#!/usr/bin/env bash
# Holds the number of tests a suite skipped to its pin in scripts/skips.json.
# Usage: scripts/check-skips.sh SUITE OS < summary-text      (OS: macos or linux)
#
# The text is the suite's output, or any part of it that holds its summary line: Zig's
# `--summary all` "Build Summary" line (kline, gate, ediabasd), vitest's "Tests" line (mcp, tools,
# vm-watch) or dotnet test's result lines, one per test assembly, added up (core, native,
# ediabasd-net, coverage, census, agent), or python3 -m unittest's "Ran N tests" and the result
# line after it (serve). kline-archive and ediabasd-archive are the Release build's installs from
# the source archive, which run the tests first (Zig's summary). Exit 0 when the skipped count equals
# scripts/skips.json's [SUITE][OS].count; 1 when it differs (both numbers are printed), when the text
# holds no summary the script can read, or none it can tell is the suite's (two), or there is no
# pin; 2 on a usage error. It reads skips only: a failed test fails the suite's own step.
# SKIPS_JSON names another pins file (the tests use it).
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: scripts/check-skips.sh SUITE OS < summary-text" >&2
  exit 2
fi
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pins="${SKIPS_JSON:-$here/skips.json}"

# The reader, in a quoted heredoc so its text needs no shell quoting; stdin stays the summary.
# (read -d '' ends at the end of the text, with status 1.)
IFS= read -r -d '' reader <<'JS' || true
const { readFileSync } = require("node:fs");
const { SUITE: suite, OS: os, PINS: pins } = process.env;
const fail = (msg) => { process.stderr.write(`check-skips: ${suite} on ${os}: ${msg}\n`); process.exit(1); };

const FORMAT = {
  kline: "zig", gate: "zig", ediabasd: "zig", "kline-archive": "zig", "ediabasd-archive": "zig",
  mcp: "vitest", tools: "vitest", "vm-watch": "vitest",
  core: "dotnet", native: "dotnet", "ediabasd-net": "dotnet", coverage: "dotnet", census: "dotnet", agent: "dotnet",
  serve: "unittest",
};
const format = FORMAT[suite];
if (format === undefined) fail(`no such suite (one of ${Object.keys(FORMAT).join(", ")})`);

let pin;
try {
  pin = JSON.parse(readFileSync(pins, "utf8"))[suite]?.[os]?.count;
} catch (e) {
  fail(`cannot read ${pins}: ${e.message}`);
}
if (!Number.isInteger(pin)) fail(`no pin in ${pins}`);

// Colour codes out; vitest and dotnet colour their summaries on a terminal or under CI.
const lines = readFileSync(0, "utf8").replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/);
const skippedIn = (text) => Number(/(\d+) skipped/.exec(text)?.[1] ?? 0);

let skipped;
if (format === "zig") {
  // "Build Summary: 9/9 steps succeeded; 166/169 tests passed (3 skipped)", also inside
  // scripts/linux-suite.sh's result line ("kline: pass: Build Summary: …")
  const found = lines.filter((l) => /Build Summary: .*\d+\/\d+ tests passed/.test(l));
  if (found.length !== 1) fail(`${found.length === 0 ? "no" : found.length} Zig Build Summary line${found.length === 0 ? "" : "s"} with a test count`);
  skipped = skippedIn(found[0].slice(found[0].indexOf("tests passed")));
} else if (format === "vitest") {
  // "      Tests  22 passed | 1 skipped (23)" (not "Test Files", which counts files)
  const found = lines.filter((l) => /^\s*Tests\s+\d+ \w+.*\(\d+\)\s*$/.test(l));
  if (found.length !== 1) fail(`${found.length === 0 ? "no" : found.length} vitest Tests line${found.length === 0 ? "" : "s"}`);
  skipped = skippedIn(found[0]);
} else if (format === "unittest") {
  // "Ran 82 tests in 2.262s", a blank line, then "OK", "OK (skipped=1)" or "FAILED (failures=1, skipped=1)"
  const ran = lines.flatMap((l, i) => (/^Ran \d+ tests? in /.test(l) ? [i] : []));
  if (ran.length !== 1) fail(`${ran.length === 0 ? "no" : ran.length} unittest result${ran.length === 0 ? "" : "s"} ("Ran N tests")`);
  const result = lines.slice(ran[0] + 1).find((l) => l.trim() !== "");
  if (result === undefined || !/^(OK|FAILED)\b/.test(result)) fail(`no unittest result line after "${lines[ran[0]]}"`);
  skipped = Number(/skipped=(\d+)/.exec(result)?.[1] ?? 0);
} else {
  // "Passed!  - Failed:     0, Passed:  1261, Skipped:     0, Total:  1261, Duration: 1 s - X.dll (net10.0)"
  const found = lines.map((l) => /^\s*(?:Passed|Failed)!\s+-\s+Failed:\s+\d+,\s+Passed:\s+\d+,\s+Skipped:\s+(\d+),\s+Total:\s+\d+/.exec(l)).filter(Boolean);
  if (found.length === 0) fail("no dotnet test result line");
  skipped = found.reduce((n, m) => n + Number(m[1]), 0);
}

if (skipped !== pin) fail(`${skipped} skipped, pinned ${pin}: change a pin in ${pins} only with each skip's site and reason`);
process.stdout.write(`check-skips: ${suite} on ${os}: ${skipped} skipped, as pinned\n`);
JS
if [ -z "$reader" ]; then
  echo "check-skips: the reader did not load" >&2
  exit 2
fi
SUITE="$1" OS="$2" PINS="$pins" exec node -e "$reader"
