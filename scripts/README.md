# scripts: build, install, release and check scripts

The scripts that build, install, release and check the bridge. Those that read the repo find it
from their own folder (its parent) or with `git rev-parse --show-toplevel`, so they run from any
folder. Their tests are in `tools/test/`; the desk tools are in `tools/` ([tools/README.md](../tools/README.md)).
How a release is made: [docs/development.md](../docs/development.md#releasing).

- `update-mac.sh` builds the native engine (`kline/`, then `ediabasd/`, Zig 0.16.0) and the MCP
  server: `scripts/update-mac.sh [--no-pull] [--no-engine | --engine-only]`
  ([docs/install.md](../docs/install.md#updating)). One run at a time: a second one stops at once.

Every file, one line each:

| File | What it does |
|---|---|
| `release.sh` | one command for a release: versions, a clean tree, every suite held to its skip pin, then the source archive, a tarball built from it and checked, and the skill files, with the three scripts the release workflow runs (`--help`) |
| `update-mac.sh` | brings this Mac's bridge up to date: pull, the native engine and its pin (`engine-pin.json`), the MCP server |
| `stage-install.sh` | lays an already built tree out under a prefix (the installed layout of a tarball and the formula), and checks a tree or a listing for what a release must not hold |
| `make-source-archive.sh` | the source archive of a release: `git archive` of HEAD, refused if it holds what a release must not |
| `make-tarball.sh` | a binary tarball of the installed layout, built from a source archive and checked |
| `make-skill-files.sh` | the `.skill` files a release uploads, one per skill |
| `write-sha256sums.sh` | a release's checksums: `SHA256SUMS`, or a `.sha256` beside each asset and its check |
| `check-release-assets.sh` | the last release job's downloads: exactly this version's assets, each matching its `.sha256` |
| `check-release-tag.sh` | the ref a release is built from is the tag v + VERSION, on a commit of main |
| `check-ci-passed.sh` | the commit a release is built from has a successful CI run (asked of GitHub with `gh`) |
| `formula-for-archive.mjs` | a copy of the Homebrew formula that installs a local source archive (CI's formula job) |
| `ci-plan.mjs` | says which CI jobs a change needs: the macOS jobs unless a pull request changes only docs, the reference and parity harness when a file it reads changed, and the Release build's legs |
| `check-staged-server.mjs` | starts a staged install's MCP server through a relative link and asks it for `bridge_health` |
| `check-no-bmw-files.sh` | fails if a tracked path is a BMW SGBD or library file (`.prg`, `.grp`, `.lib`) |
| `check-public-tree.sh` | fails if anything that must not be public is in the tree (BMW files, VINs, owner paths, recordings, local config) |
| `check-golden-rewrite.sh` | after the golden writers ran in write mode, checks `policy/cases/golden/` and `policy/` against HEAD |
| `check-skips.sh` | holds a suite's skipped count to its pin in `skips.json` |
| `skips.json` | each suite's skip pins per OS, with each skip's site and reason |
| `fetch-zig.sh` | fetches the pinned Zig and checks its SHA-256 (CI and the release workflow) |
| `zig-pin.json` | the Zig version, tarball URLs and SHA-256 values: the one place they are pinned |
| `linux-suite.sh` | the Zig suites on Linux in a Docker container (below) |
| `fuzz-progress.sh` | whether a fuzz run is stuck or slow, for `.github/workflows/fuzz.yml` (below) |

## Zig suites on Linux (`linux-suite.sh`, P9)

Runs the three Zig suites (`kline`, `gate`, `ediabasd`, or the one named) on Linux in a Docker
container, with the commands of [docs/development.md](../docs/development.md#test-suites). **It
opens no device**: no USB device is passed into the container (Docker Desktop cannot), so it
proves the code on Linux, not the cable. The cable on Linux was the bench of plan 9 (tasks 4 and
5), which never ran: the rest of plan 9 was dropped on 2026-12-11.

- Debian bookworm, `linux/arm64` by default; `LINUX_SUITE_PLATFORM=linux/amd64` for x86_64. On
  an Apple Silicon Mac x86_64 runs under Rosetta, where kline's test build stops in Zig's
  `translate-c` ("rosetta error: bss_size overflow", an emulator fault; gate and ediabasd pass):
  x86_64 is proven by CI, which runs this script on an x86_64 runner.
- Zig 0.16.0 is fetched once into the Docker volume `bimmer-bridge-zig` and checked against the
  SHA-256 in `scripts/zig-pin.json`. The suites then run with no network, on a copy of the repo inside
  the container (a case-sensitive folder; nothing is written back), as uid 1000, not root: root
  can read a file of mode 0, which a latch test relies on not being possible.
- The ediabasd suite fails if any of its tests is skipped. Its tests that need a case-sensitive
  folder (two SGBD names that differ only by letter case) run nowhere else.
- Exit 0 when every suite it ran passed, 1 when one failed, 2 when it could not run them (no
  `docker`, the submodule's test Ecu folder missing, a bad argument or platform, a Zig download
  that failed or did not match its SHA-256).

```sh
scripts/linux-suite.sh                    # all three, linux/arm64
scripts/linux-suite.sh ediabasd           # one suite
LINUX_SUITE_PLATFORM=linux/amd64 scripts/linux-suite.sh gate
```

Its first run on Linux found one bug: `health` gave every cable holder's name as `?`, because
`/proc/<pid>/comm` reports a size of 0 and was read as an empty file (fixed in
`ediabasd/src/health.zig`).

## The engine's fuzz targets (`.github/workflows/fuzz.yml`, publish plan task 9)

The Zig engine's mutation test runs in every ediabasd suite. Its three fuzz targets (`fuzz
sgbd.parse`, `fuzz container.open`, `fuzz every job`) run on Linux, weekly and from
`workflow_dispatch`, each for a fixed run count inside a 30-minute window, in a workflow that no
pull request waits for. At the desk they run
on macOS too, without a container (Zig 0.16's `--fuzz` works there), one target at a time:

```sh
cd ediabasd
zig build test -Doptimize=ReleaseSafe -Drequire_test_ecu=true -Dtest-filter="fuzz every job" --fuzz=30K
```

A finding prints `input saved to '<cache>/f/crash'` (or `test process unexpectedly`) while the
build still exits 0, and an input that hangs stops the search silently: give a run count and
expect `FUZZING REPORT` at the end. The property,
the seeds (builder-made, and upstream's five test SGBDs read from the submodule; no BMW file),
what counts as a finding and how one is fixed are in
[ediabasd/README.md](../ediabasd/README.md#mutation-and-fuzzing). Nothing opens a device.
