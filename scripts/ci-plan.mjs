#!/usr/bin/env node
// scripts/ci-plan.mjs: says which CI jobs a change needs. The CI workflow calls it with the event
// name and, for a pull request, the changed paths on stdin (git diff --name-only -z, so the paths
// are NUL-separated); for any other event stdin is empty. It prints three lines for $GITHUB_OUTPUT:
// macos=true|false, whether the macOS jobs run; parity=true|false, whether the reference and parity
// harness job (macOS too) runs; and release_legs=JSON, the Release build job's legs.
//
// The rule. The macOS runners are the scarce ones: only five run at once for the account, so they
// are what a CI run waits for. No suite that runs only on macOS reads a .md file or a file under
// docs/, and the suites that do read docs run on Linux in every run. So a pull request whose every
// changed path is a doc (it starts with docs/ or ends with .md) skips the macOS jobs; any other
// pull request, one with no changed path, and every other event runs them. The Release build's
// macOS leg is not a released tarball (Homebrew builds from source) and the Homebrew job builds
// the same source archive on macOS, so that leg runs only outside pull requests (pushes to main,
// manual runs and the weekly one); the two Linux legs, the tarballs a tag releases, run on every
// event.
//
// The parity job compares the Zig engine's golden files with what the .NET reference writes today,
// so it can only change its answer when a file it reads does. A pull request whose every changed
// path is a doc or known not to be read by it (PARITY_NEVER_READS and its exceptions) skips it. A
// path in neither list, such as a new top-level folder, runs it. Every other event runs it.
//
// Usage: node scripts/ci-plan.mjs EVENT < changed-paths
// Exit 0 with the three lines on stdout; 2 on a usage error.
import { readFileSync } from "node:fs";

const say = (msg) => process.stderr.write(`ci-plan: ${msg}\n`);
if (process.argv.length !== 3) {
  say("usage: node scripts/ci-plan.mjs EVENT < changed-paths");
  process.exit(2);
}
const event = process.argv[2];
const paths = readFileSync(0).toString("utf8").split("\0").filter((p) => p !== "");

const isDoc = (path) => path.startsWith("docs/") || path.endsWith(".md");
const pullRequest = event === "pull_request";
const macos = !pullRequest || paths.length === 0 || !paths.every(isDoc);

// Folders the parity job reads nothing of, but for the files in PARITY_READS and every project file
// (.csproj): a test of the reference reads all of the repo's, the watch side's too.
const PARITY_NEVER_READS = ["ediabasd/", "Formula/", "obd-ble/", "scripts/", "server/", "skills/", "tools/", "watch/"];
const PARITY_READS = new Set([
  // The fixture SGBDs both engines run: `zig build fixtures` and the files that make their bytes.
  "ediabasd/build.zig",
  "ediabasd/build.zig.zon",
  "ediabasd/src/testing/best_asm.zig",
  "ediabasd/src/testing/fixtures.zig",
  "ediabasd/src/testing/sgbd_builder.zig",
  // What the job runs, and this rule. (.github/ is in no list, so it runs the job.)
  "scripts/check-golden-rewrite.sh",
  "scripts/check-skips.sh",
  "scripts/ci-plan.mjs",
  "scripts/skips.json",
]);
const parityMayRead = (path) => PARITY_READS.has(path) || path.endsWith(".csproj") || !(isDoc(path) || PARITY_NEVER_READS.some((dir) => path.startsWith(dir)));
const parity = !pullRequest || paths.length === 0 || paths.some(parityMayRead);

const linuxLegs = [
  { os: "Linux", runner: "ubuntu-latest" },
  { os: "Linux aarch64", runner: "ubuntu-24.04-arm" },
];
const legs = pullRequest ? linuxLegs : [{ os: "macOS", runner: "macos-latest" }, ...linuxLegs];

process.stdout.write(`macos=${macos}\nparity=${parity}\nrelease_legs=${JSON.stringify(legs)}\n`);
