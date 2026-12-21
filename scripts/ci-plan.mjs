#!/usr/bin/env node
// scripts/ci-plan.mjs: says which CI jobs a change needs. The CI workflow calls it with the event
// name and, for a pull request, the changed paths on stdin (git diff --name-only -z, so the paths
// are NUL-separated); for any other event stdin is empty. It prints two lines for $GITHUB_OUTPUT:
// macos=true|false, whether the macOS jobs run, and release_legs=JSON, the Release build job's legs.
//
// The rule. The macOS runners are the scarce ones: only five run at once for the account, so they
// are what a CI run waits for. No suite that runs only on macOS reads a .md file or a file under
// docs/, and the suites that do read docs run on Linux in every run. So a pull request whose every
// changed path is a doc (it starts with docs/ or ends with .md) skips the macOS jobs; any other
// pull request, one with no changed path, and every other event runs them. The Release build's
// macOS leg is not a released tarball (Homebrew builds from source) and the Homebrew job builds
// the same source archive on macOS, so that leg runs only outside pull requests (pushes to main
// and manual runs); the two Linux legs, the tarballs a tag releases, run on every event.
//
// Usage: node scripts/ci-plan.mjs EVENT < changed-paths
// Exit 0 with the two lines on stdout; 2 on a usage error.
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

const linuxLegs = [
  { os: "Linux", runner: "ubuntu-latest" },
  { os: "Linux aarch64", runner: "ubuntu-24.04-arm" },
];
const legs = pullRequest ? linuxLegs : [{ os: "macOS", runner: "macos-latest" }, ...linuxLegs];

process.stdout.write(`macos=${macos}\nrelease_legs=${JSON.stringify(legs)}\n`);
