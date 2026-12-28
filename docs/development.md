# Development

How to build, test and release the bridge with no car. Installing and updating a build:
[install.md](install.md). The watch side (the watch server, the agent in the VM, its scripts and
its deploy server) is built and tested apart and is not part of a release: its suites are listed
below, its setup is [watch/agent/README.md](../watch/agent/README.md).

## Prerequisites

- **Node 24.2 or later** (`brew install node`). The MCP server itself needs Node 20+, but the dev
  tools (`tools/car-compare.ts`, `tools/mcp-call.ts`, `tools/preflight-check.ts`) are run directly
  by Node through type stripping, which needs 24+, and the tools that check `import.meta.main`
  (`tools/entry-mode.ts`) refuse a Node before 24.2.
- **Zig 0.16.0**, for the engine, the cable layer and the telegram gate. `scripts/fetch-zig.sh DIR`
  fetches the pinned build (`scripts/zig-pin.json`), checks its SHA-256 and prints the folder that
  holds `zig`.
- **.NET 10 SDK** (`brew install dotnet@10`), for the reference engine, the parity harness and the
  watch agent only. It is keg-only; `scripts/release.sh` and `watch/agent/build.sh` use it from the
  Homebrew folder by themselves, ahead of any other `dotnet` on `PATH`. `global.json` pins the SDK
  to 10.0.x (any 10.0 feature band), so a newer major is refused, not silently used: a `dotnet` on
  `PATH` that has only a newer SDK fails every `dotnet test` here. For `dotnet` by hand, set these
  two in the shell first; every `$D` below means this `dotnet`:

  ```sh
  export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
  ```

- **The Xcode Command Line Tools** (`xcode-select --install`), on a Mac only, for the OBD
  reader's Bluetooth LE helper (`obd-ble/`, Swift with CoreBluetooth). `scripts/update-mac.sh`,
  `scripts/make-tarball.sh`, `scripts/release.sh` (a run that builds) and `obd-ble/build.sh` find
  `swiftc` through `xcrun` (`/usr/bin/swiftc` is there without the tools) and stop, with xcrun's
  own error, when it is missing.
- **Python 3** (the macOS one is enough), for `watch/deploy/serve.py` and its tests (the watch side).
- **The submodule**, once per clone: `git submodule update --init third_party/ediabaslib`
  (upstream EdiabasLib). The Zig engine's suite with `-Drequire_test_ecu=true` and the .NET suites
  need it.
- The MCP server's dependencies, once: `(cd server && npm ci)`. `tools/` has none of its own; its
  tests run from `server/` and use its packages. The watch server (`watch/server/`) has its own:
  `(cd watch/server && npm ci)`.

## Test suites

Every command runs from the repo root; `$D` is the .NET 10 `dotnet` of
[Prerequisites](#prerequisites).

| Suite | Command (from the repo root) | Covers |
|---|---|---|
| MCP server | `(cd server && npm run typecheck && npm test)` | vitest: every tool against a stub engine and a fake `ediabasd` process, policy (every shared case), the pre-flight, the second check and the Mac's latch, the engine client, formatting (km to miles), audit |
| desk tools | `(cd ediabasd && zig build replay fixtures)`, then `(cd server && npm run typecheck:tools && npm run test:tools)` | the desk tools (comparisons, traces, telegrams, MCP calls) on synthetic input in temporary folders; `tools/test/mcp-session.test.ts`: a session of the real MCP server on a real engine process, the replay build (`ediabasd/zig-out/dev/ediabasd-replay`) on an empty replay and the fixture SGBDs, skipped with its reason until `(cd ediabasd && zig build replay fixtures)` has run; `tools/test/update-mac.test.ts`: `scripts/update-mac.sh` and `reference/reference-engine.sh` run from a copy in a temporary tree against a stub `zig`, so nothing is built |
| cable layer | `(cd kline && zig build test --summary all)` | `libkline` and the `kline` CLI on ptys, replay recordings and paths that do not exist: the frame gate (every case in `policy/cases/telegram-cases.json`), the latch, the lock file, cable holders, the recorder and replay |
| telegram gate | `(cd gate && zig build test --summary all)` | the telegram rule libkline's frame gate is built from, every case in `policy/cases/telegram-cases.json` |
| Zig engine | `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)` | `ediabasd-zig`: the job policy and description screen (every shared case), the SGBD reader on synthetic files and upstream's test SGBDs, config, the Ecu folder, latch, variants, audit, describe, health, the front, stdio, and the CLI run as a child process. The interpreter core (`src/interp/`), followed step by step against the .NET engine's trace of corpus a and the fixtures. BESTDIS's listing in Zig, and the dev runner `ediabasd-run` run as a child process |
| Zig suites on Linux | `scripts/linux-suite.sh [kline\|gate\|ediabasd]` (needs Docker) | the cable layer, Zig engine and telegram gate suites above, run on Linux (Debian, aarch64 by default, `LINUX_SUITE_PLATFORM=linux/amd64` for x86_64) in a container with no network and no device, as an ordinary user; the ediabasd suite may skip nothing there, so its case-sensitive folder tests run. `(cd kline && zig build check-linux) && (cd ediabasd && zig build check-linux)` only compiles the Linux tests from the Mac ([scripts/README.md](../scripts/README.md#zig-suites-on-linux-linux-suitesh-p9)) |
| OBD LE helper (macOS) | `obd-ble/test.sh` | builds `obd-ble/out/obd-ble`, then `--version`, `--self-test` (the line guard and the other pure parts) and a usage error, with no reader present. `OBD_BLE_BT_TESTS=1 obd-ble/test.sh` adds two checks that need Bluetooth on and allowed for the calling app (no such reader exits 2; stdin closed exits 0): never run them unless the owner asks. Nothing here talks to the real reader ([obd-ble/README.md](../obd-ble/README.md)). `scripts/update-mac.sh` and, on a Mac, a run of `scripts/release.sh` that builds (not `--no-build`) run it without the Bluetooth checks |
| reference engine | `$D test reference/engine/Core.Tests && $D test reference/engine/EdiabasLib.Native.Tests && $D test reference/engine/ediabasd-net.Tests` | the reference's job service (`reference/engine/Core`: job policy, description screen, request and result shaping, every shared case); the libkline binding, `ediabasd`'s API, config, latch, front, stdio and CLI, on upstream's test SGBDs and replay recordings; the BMW-FAST and KWP2000\* link cases (`policy/cases/golden/link-cases.json`) and every concept's answer (`policy/cases/golden/concept-cases.json`) |
| parity harness | `$D test reference/harness/coverage.Tests && $D test reference/harness/census.Tests` | the `coverage` runner and comparison, and the golden files of the .NET engine's answers (`policy/cases/golden/`): corpus a offline and on an empty replay, its level-3 trace and the fixtures' as steps files, the opcode table, the numeric cases, the fixture SGBDs. `census`, and BESTDIS's listings of upstream's test SGBDs ([reference/harness/README.md](../reference/harness/README.md)) |
| checks | `scripts/check-no-bmw-files.sh && scripts/check-public-tree.sh` | no BMW file by name, and nothing that must not be public (BMW or Windows binaries, VINs, owner paths, car recordings, local config) in the tree; the `pre-commit` hook runs both |
| everything but the watch side and the OBD LE helper | `scripts/release.sh --no-build` (needs a clean tree) | every suite above but the watch side's, the OBD LE helper's and the Zig suites on Linux, each skipped count held to its pin (`scripts/check-skips.sh`), plus the version check, the git tree check (it stops on uncommitted changes, or on untracked files under a release input; add `--allow-dirty`) and the Zig version check ([Releasing](#releasing)) |
| watch server | `(cd watch/server && npm run typecheck && npm test)` | vitest: the `watch/server/` server's five `vm_*` tools, its VM client, config, token and VM finder against a fake agent, and its boundary test (no EDIABAS path, only GETs, networking only through the client) |
| watch agent | `$D test watch/agent/EdiabasAgent.Tests` | xUnit tests of the agent's `EdiabasAgent.Core` against fakes: config, token and hello proof, bind address and firewall rules, path rules and log reading, capture rules, process matching, remote shells, the watchdog, audit lines |
| deploy server | `python3 -m unittest watch/deploy/test_serve.py` | routes, address rules, upload caps, token hand-off, the pasted lines |

`scripts/release.sh` does not run the last three, the watch side's (CI runs them in the "VM watch"
job). The Zig suites need Zig 0.16 (`/opt/homebrew/bin/zig`), the reference and parity suites the
.NET 10 SDK.

`-Drequire_test_ecu=true` makes a missing `third_party/ediabaslib` submodule a failure. Without
it, the tests that read upstream's test SGBDs (`ediabasd/src/testing/ecu.zig`) are skipped, which
suits a build made only to install: from `git archive` output on a Mac, `zig build
-Doptimize=ReleaseSafe` in `ediabasd/` ran 997 tests with 32 skipped (22 of them for the
submodule, 10 for a case-sensitive folder). `$D test reference/harness/coverage.Tests` and `$D test reference/harness/census.Tests` run `zig build fixtures` in
`ediabasd/` first, which runs the ediabasd Zig tests (all but the dev runner's CLI tests).
Under `BIMMER_WRITE_FIXTURES=1` they pass `-Dfixtures_untested=true`, which skips those tests, so
that a changed fixture can get its new golden trace ([policy/cases/golden/README.md](../policy/cases/golden/README.md)).

### Running one test

- vitest, one file: `(cd server && npx vitest run test/policy.test.ts)` for the MCP server; for
  the desk tools, from `server/`, `npx vitest run --root .. --config tools/vitest.config.ts
  tools/test/doc-links.test.ts`.
- The Zig engine: `(cd ediabasd && zig build test -Dtest-filter=TEXT --summary all)` runs only the
  tests whose names contain TEXT (repeatable; it installs nothing)
  ([ediabasd/README.md](../ediabasd/README.md)). `kline/` and `gate/` have no such option.
- .NET: `$D test reference/engine/Core.Tests --filter FullyQualifiedName~JobPolicyTests` (any
  `dotnet test --filter` expression).

### The watch server's copies

`watch/server/src` holds cut copies of parts of the MCP server's code, not imports of it, so the
watch server stays its own package. The VM client, the token reader and the VM finder are no
longer in the MCP server: `watch/server/src/client.ts`, `token.ts` and `locate.ts` are the only
copies. For the rest, a change to the shared part of one is made in both. Each source's
first comment line names its copy; files in `watch/server/` cannot name the other package (its boundary
test refuses a path into the MCP server's folder, `server/src`, `server/dist`, `server/test`,
`server/package.json` or `server/README.md` from the repo root, or `../../server/`, while the
package's own `watch/server/…` stays allowed; and the folder's old name), so this table is the way back.

| `watch/server/src/` | Cut from `server/src/` | What was kept |
|---|---|---|
| `client.ts` | (none left) | the `/hello` proof, the request and the six watch paths; no EDIABAS path, no queue |
| `locate.ts` | (none left) | the VM finder |
| `token.ts` | (none left) | the token reader |
| `config.ts` | `config.ts` | `vmName`, `vmMac`, `agentPort`, the five environment variables and the Keychain item; other keys are passed over |
| `errors.ts` | `errors.ts` | the errors the client, the finder, the token reader and the server can raise |
| `format.ts` | `format.ts`, `textBudget.ts` | the agent lines of the health view, the windows, caption and log formatters, the file-text fence (`fileTextTag`, `formatLogRead`), and `fitText` |
| `server.ts` | `server.ts`, `callPipeline.ts`, `bridgeLogs.ts` | the five `vm_*` tools and `run()` (now the pipeline), without audit, notice or footer; `logRange` |
| `index.ts` | `index.ts`, `deps.ts` | the stdio start-up and `execFile`, with no shell |

`tools/test/vm-watch-copies.test.ts` checks that each source names its copy, and that the text
cleaning (`clean`, `cleanLogText`), the fence (`fileTextTag`, `formatLogRead`) and `fitText` are the
same functions in both. It does not compare the rest: a change there needs a reader who checks
the other copy.

### CI and git hooks

CI (`.github/workflows/ci.yml`) runs every suite above except `scripts/release.sh` on each push to
`main`, each pull request and once a week, as parallel jobs, with three exceptions, all on pull
requests: one that changes only docs runs no macOS job, one that changes nothing the reference and
parity harness reads leaves that job out, and none runs the Release build's macOS leg
(**Which jobs run**, below). No job reads a BMW file, the owner's Ecu folder
or a trip folder: the suites run on corpora a and f (upstream's test SGBDs and the fixtures),
fakes and replay recordings.

| Job | Runs on | What |
|---|---|---|
| Plan | Linux | `scripts/ci-plan.mjs` on the event and, for a pull request, its changed paths (`git diff --name-only --no-renames -z` of the merge commit and its first parent): whether the macOS jobs run, whether the reference and parity harness runs, and the Release build's legs. The macOS jobs and the Release build wait for it |
| MCP server, dev tools | Linux | the BMW-file and public-tree checks; `zig build replay fixtures` in `ediabasd/` (so `tools/test/mcp-session.test.ts` runs, not skips); the MCP server's and the desk tools' typecheck and tests |
| Zig (kline, gate, ediabasd), obd-ble helper | macOS | the three Zig suites, with the submodule and `-Drequire_test_ecu=true`; then, in a step of its own that runs even when a Zig suite failed, `obd-ble/test.sh` with the runner's `swiftc`, without the helper's Bluetooth checks (the runners have no Bluetooth) |
| Zig on Linux (kline, gate, ediabasd) | Linux | the same through `scripts/linux-suite.sh` on x86_64 (Debian, uid 1000, a case-sensitive folder); it fails if any ediabasd test is skipped |
| Zig engine in ReleaseSafe | macOS | the ediabasd suite and its install in ReleaseSafe, the build the car runs |
| Reference and parity harness | macOS | the .NET reference engine and the parity harness: `reference/harness/coverage.Tests`, `reference/harness/census.Tests`, `reference/engine/EdiabasLib.Native.Tests`, `reference/engine/Core.Tests`, `reference/engine/ediabasd-net.Tests`, each run once, in write mode (`BIMMER_WRITE_FIXTURES=1`), then the golden rewrite check and a `git diff` that fails if a writer changed a tracked file outside `policy/`. A write pass and the rewrite check find what a plain pass finds, in half the runs. In write mode the fixtures are built with `-Dfixtures_untested=true`, so this job does not run the Zig suite (the Zig jobs do); the plain pass runs at the desk (`scripts/release.sh`) |
| VM watch | macOS | the watch side, which is not in the release: the watch server's typecheck and tests, the agent's tests and its win-x86 build (`watch/agent/build.sh --allow-dirty`), the deploy server's tests, and a `pwsh` parse of the four `watch/vm-scripts/*.ps1` scripts. It builds no engine and runs nothing of `server/`, `reference/engine/` or `policy/`; `watch/deploy/test_serve.py` does read `server/src/config.ts` as text, to hold `serve.py`'s copy of its key lists equal |
| Release build (Linux), Release build (Linux aarch64), and outside pull requests Release build (macOS) | both | from `git archive` output alone, with no submodule and no .NET (a `dotnet` first on `PATH` that fails any call: the runners have .NET in system folders, so it is shadowed, not removed): `zig build -Doptimize=ReleaseSafe` in `kline/` and `ediabasd/` (each runs its tests first, pinned as `kline-archive` and `ediabasd-archive`; the ones that read upstream's test SGBDs skip), `npm ci --ignore-scripts && npm run build` in `server/`, the skill files, a `.sha256` beside each file checked by `scripts/write-sha256sums.sh --check-each`, and `ediabasd health` on a config that names no device; then the release tarball made from the archive (`scripts/make-tarball.sh`: built, staged with `scripts/stage-install.sh`, packed, unpacked elsewhere, its MCP server started through a link by `scripts/check-staged-server.mjs`), `SHA256SUMS` and a checked `.sha256` beside it. The two Linux legs are the x86_64 and the aarch64 tarball a tag releases, built on every change; the macOS tarball is not released, and the Homebrew job builds the same archive on macOS in every run that has macOS jobs |
| Homebrew formula (macOS) | macOS | `Formula/bimmer-bridge.rb` installed with `brew install --build-from-source` from this commit's source archive in a scratch tap (`scripts/formula-for-archive.mjs`), with the formula's own Zig 0.16.0 and its suites first; then `brew test`, the installed tree held to what a release must not hold, its MCP server started as a user starts it, and every path the caveats name |

**Which jobs run.** Only five macOS jobs run at once for the account, so the macOS jobs are what a
run waits for. A pull request takes at most five: the two legs of the Zig matrix (Zig with the
obd-ble helper, the Zig engine in ReleaseSafe), the reference and parity harness, VM watch and the
Homebrew formula. A pull request whose every changed path is a doc (under `docs/`, or any
`.md` file) takes none: no suite that runs only on macOS reads a doc, and the suites that do run
in "MCP server, dev tools", on Linux, in every run. A file moved into `docs/` counts under its old
path too.

The reference and parity harness runs in a pull request only when a file it reads changed, docs
aside: anything under `reference/`, `policy/`, `third_party/`, `kline/` or `gate/` (the reference
runs on `libkline`), `global.json`, what writes the fixture SGBDs (`ediabasd/build.zig`,
`build.zig.zon`, and `fixtures.zig`, `sgbd_builder.zig` and `best_asm.zig` in
`ediabasd/src/testing/`), any `.csproj` (a test reads them all), `.github/`, and the scripts it runs. `scripts/ci-plan.mjs` lists the
folders it does not read, so a path the script does not know runs every job. A change elsewhere in
`ediabasd/` is held to the committed golden files by the Zig suites.

A push to `main`, a manual run and the weekly run (Mondays, on `main`) run every job. The weekly
run does not count for a release ([The release workflow](#the-release-workflow-the-tarballs-and-the-homebrew-formula)).
GitHub disables a workflow with a schedule in a public repository after 60 days without activity in
it, and the push and pull request runs stop with it: turn it on again under Actions, CI, "Enable
workflow". To run every job on any
pull request, start CI by hand on its branch (Actions, CI, "Run workflow", or
`gh workflow run ci.yml --ref BRANCH`). If the Plan job fails, the jobs that wait for it are
skipped and the run is red.

**Skip pins.** Each suite's summary line goes through `scripts/check-skips.sh SUITE OS`, which fails
when the number of tests the suite skipped differs from its pin in `scripts/skips.json` (per suite,
`macos` and `linux`, each skip with its file, line and reason). A test that starts skipping, or a
skip that stops, fails the run as a failing test does; a pin changes only with its sites and
reasons. A `conditional` site skips only where no pinned run goes (kline's chmod test inside
Homebrew's build sandbox, which runs no skip check) and is not counted; a `note` says how far a pin
is proven (the archive pins' Linux counts hold both Linux legs of CI's Release build, x86_64 and
aarch64, and the release's two tarball builds). At the desk: `(cd kline && zig build test --summary all) 2>&1 | tee /tmp/kline.log;
scripts/check-skips.sh kline macos < /tmp/kline.log`. The pins are CI's: on a Mac with
`~/ediabas-ecu/Ecu` the MCP server's suite runs the test that needs it and skips one test fewer.
The deploy server's suite is pinned too (`serve`, Python's unittest summary).

**Zig cache.** setup-zig can only restore and save its cache together, so it does neither; it
still points `ZIG_GLOBAL_CACHE_DIR` and `ZIG_LOCAL_CACHE_DIR` at `.zig-cache` in the checkout's
root, and `actions/cache/restore` and `actions/cache/save` steps keep that folder instead. Every
run of the MCP server job and of each macOS matrix leg restores the newest cache `main`
saved for that job or leg; only a run on `main` saves, since a pull request's cache can be read by
no other pull request and counts against the repository's 10 GB. The folder is emptied before a
save once it passes 2048 MiB, as setup-zig did, since a cache only grows.

Two tests run on no CI job: `server/test/valueMeanings.test.ts:91` needs the owner's Ecu folder
(by design), and `server/test/enginePin.test.ts:105` needs a case-insensitive volume, which the
MCP server's suite has only on a Mac, while CI runs that suite on Linux. Both run at the desk.

**The golden rewrite check** ends the reference and parity harness job. The five .NET suites
that write golden files run under `BIMMER_WRITE_FIXTURES=1` (`reference/harness/coverage.Tests`, `reference/harness/census.Tests`,
`reference/engine/EdiabasLib.Native.Tests`, `reference/engine/Core.Tests`, `reference/engine/ediabasd-net.Tests`), where a
golden-backed test writes its file instead of comparing it, and then `scripts/check-golden-rewrite.sh` holds every file under `policy/cases/golden/` and `policy/` to the
commit: byte for byte, but a `.gz` by its unpacked text, and no new or missing file. The `.gz`
files are unpacked because their bytes depend on the machine: the writer (`GZipStream` at
`SmallestSize`, no time stamp, no name) is deterministic on one machine, yet the .NET runtime's
zlib on a CI runner packed the same seven traces into other bytes (first CI run, 2026-12-14), so a
byte comparison fails for no reason. This proves the committed files say what the writers write
today, and so finds what a plain run finds; a plain run (at the desk, `scripts/release.sh`) compares
what they say too, but not that a rewrite adds or drops nothing.

A second workflow, `.github/workflows/fuzz.yml`, fuzzes the Zig engine's SGBD reader and
interpreter on Linux weekly and by hand; no pull request waits for it
([ediabasd/README.md](../ediabasd/README.md#mutation-and-fuzzing)).

The hooks in `.githooks/` are turned on once per clone with
`git config core.hooksPath .githooks`. `pre-commit` runs `scripts/check-no-bmw-files.sh`, then
`scripts/check-public-tree.sh` (no BMW or Windows binary by name, VIN, owner path, car recording, local
config or `docs/local/` in what the commit holds; its allow list gives each exception's reason, and
`--history` reads every ref instead). `pre-push` runs the BMW-file check plus the MCP server, watch
server, desk tools and deploy server suites, in parallel, which take about 10 seconds. Each
package's typecheck runs as well as its tests; a suite that fails beside the others runs once
more alone, and only a second failure stops the push. `pre-push` stops at once when
`server/node_modules` or `watch/server/node_modules` is missing, so a new clone or worktree needs
`(cd server && npm ci)` and `(cd watch/server && npm ci)` before its first push, even if it never
touches the watch side. `core.hooksPath` is shared by every worktree of a clone: when the tree
being committed or pushed has its own `.githooks/pre-commit` or `.githooks/pre-push`, the hook
hands over to that tree's copy.
`--no-verify` skips a hook once.

`zig build` in `kline/` runs the tests first and installs nothing (`zig-out/`) if one fails;
building `reference/engine/` runs it, so a failing kline test fails the engine build too. `zig build` in
`ediabasd/` likewise runs its tests first and installs `ediabasd/zig-out/bin/ediabasd` (the Zig
engine) only if they pass. It does not build the dev runner: `zig build runner` runs every test
and installs `ediabasd/zig-out/dev/ediabasd-run` ([reference/harness/README.md](../reference/harness/README.md#ediabasd-run-the-zig-runner)).

The watch agent's tests cover only its `EdiabasAgent.Core`, which has no Windows dependencies.
The Windows host (`watch/agent/EdiabasAgent/`: Kestrel, window capture, file handles) is built by
`watch/agent/build.sh` but can only be exercised in the VM, by `EdiabasAgent.exe --selftest`.

## The `scripts/`, `tools/` and `reference/harness/` folders

Each folder's README lists its files, one line each, and says how to run them:

- `scripts/`: the build, install, release and check scripts ([scripts/README.md](../scripts/README.md)).
- `tools/`: the TypeScript desk tools, among them `tools/ts-resolve.mjs` (lets Node run a desk
  tool entry point that imports `server/src`), `tools/sgbd-sweep.ts` (how `deny.ecuJobs` was
  found) and the trace tools (`tools/trace-diff.ts`, `tools/trace-opcodes.ts`, `tools/trace-lib.ts`)
  ([tools/README.md](../tools/README.md)); `tools/sessions/`, the job
  lists and calls of the trips to the car ([tools/sessions/README.md](../tools/sessions/README.md));
  `tools/test/`, the vitest tests of both, of the scripts, and the repo-wide checks
  (`doc-links.test.ts` checks that every relative link in the repo's markdown resolves).
- `reference/harness/`: the .NET parity harness and the gate screen
  ([reference/harness/README.md](../reference/harness/README.md)).

### The watch side

The deploy server is `watch/deploy/serve.py`: it serves `watch/vm-scripts/*.ps1` and the agent's
zip to the VM's address only, takes the agent token into the Keychain with `--accept-token`, and
prints the hash-checked lines to paste. Its contract, routes and pasted lines:
[watch/agent/deploy.md](../watch/agent/deploy.md); its steps:
[watch/agent/README.md](../watch/agent/README.md). Its tests are the deploy server row of
[Test suites](#test-suites).

```sh
python3 watch/deploy/serve.py [--accept-token] [--client <VM IPv4>] [--bind <Mac IPv4>] [--port 8000]
```

`serve.py` needs only Python 3's standard library. It refuses to start without the VM running
(no UTM bridge address) or without a DHCP lease for the VM's MAC (or pass `--client`). It finds
the MAC as the watch server does: `EDIABAS_VM_MAC`, else `vmMac` in `config.local.json` at the repo
root (git-ignored; see `config.local.example.json`), else the first network card in UTM's
`~/Library/Containers/com.utmapp.UTM/Data/Documents/<name>.utm/config.plist`, where the name is
`EDIABAS_VM_NAME`, else `vmName` in `config.local.json`, else `Windows`. With no MAC from any of
these it stops and says to set `EDIABAS_VM_MAC` or `EDIABAS_VM_NAME`. A broken
`config.local.json` is a warning, not an error.

`serve.py` also prints a **Discovery** line: it runs `watch/vm-scripts/discover.ps1`, which only
reads, and uploads its report into `discovery/` (git-ignored). Its one use is recorded in
[history/phase-results.md](history/phase-results.md).

## Running the bridge from a checkout

The MCP server started from a checkout runs the Zig `ediabasd` it builds
(`ediabasd/zig-out/bin/ediabasd`). To use it from Claude, with the cable on this machine (on a Mac
that also runs the VM, take the cable from the VM first, as [install.md](install.md#the-cable)
says):

1. Build it: `scripts/update-mac.sh` (it builds `kline/`, then `ediabasd/`, each with
   `zig build -Doptimize=ReleaseSafe`, then the Mac server, and pins the engine it built; it
   needs Zig 0.16.0).
2. Give `ediabasd` a config (`~/.config/bimmer-bridge/config.json`, at least `"ecuPath"` and
   `"stateDir"`, an absolute folder for the latch and audit log, such as
   `"/Users/<you>/.local/state/bimmer-bridge"`, the folder used before the key existed; see
   [api.md](api.md#config-and-command-line)), and check it with `ediabasd health`
   (`stateDirFrom` is `config`). Without `stateDir` every tool that sends jobs answers
   `config_error` naming the line to add (add it, then restart Claude). The Zig engine reads the
   config as strict JSON (decision D6): a comment or a trailing comma stops it. It then exits 78
   at start, with the reason in `engine_unavailable`, or, while running, keeps its previous
   `reviewedJobs` and says why in `bridge_health`. `node server/dist/setup.js` writes the file for you,
   and with `--check` tests what is there ([install.md](install.md#first-run-setup)).
3. In `config.local.json`: `ediabasdPath` / `ediabasdConfig` if they are not the defaults
   ([install.md](install.md#the-bridges-settings)). A setting that asks for the VM is refused
   ([install.md](install.md#if-you-used-the-vm-backend)). Keys left from the .NET engine are a
   start-up warning each until removed ([tools.md](tools.md), "Retired settings").
4. Register the checkout's server in place of a staged launcher, with the absolute path of a
   `node` that stays where it is (`command -v node` prints the one on `PATH`; not one inside an
   nvm version folder), from the repo root:
   `claude mcp add --scope user bimmer-bridge -- "$(command -v node)" "$PWD/server/dist/index.js"`.
   For the desktop app, the same two absolute paths as `"command"` and `"args"`. The server must
   stay at `server/dist/index.js` inside the checkout: it loads `policy/policy.json` from two
   folders up.
5. Restart Claude. `bridge_health` shows `Engine: ediabasd-zig {version}`, an `Engine pin:` line
   (`matches` for the checkout's pinned build), and a `WARNING` when that version is not the MCP
   server's.

An engine built before the `stateDir` key refuses it and exits 78 at start: rebuild it before
adding the key ([Upgrading a setup from before `stateDir`](history/research/2026-12-older-setups.md#upgrading-a-setup-from-before-statedir)).

The pre-flight cache is stamped with the engine's name and version, so it empties after a change of
engine (or a new version): refill it with `node --import ./tools/ts-resolve.mjs tools/preflight-check.ts warm`
([tools/README.md](../tools/README.md)), which asks the engine to read SGBD files and opens no cable.

The .NET engine (`reference/engine/ediabasd-net`) is kept as the reference and can run in place of
the Zig engine through `reference/reference-engine.sh`
([Going back to the .NET engine](history/research/2026-12-older-setups.md#going-back-to-the-net-engine)).

A frame-gate refusal latches until the owner runs `ediabasd unlatch` in a terminal. The server
always starts the engine with `--config` (`ediabasdConfig`, else the engines' default), and that
config's `stateDir` chooses the state directory, so `bridge_health` prints the command with the
server's `ediabasd` and `--config` and it clears the same latch from any terminal; a run that
prints `not latched (<path>)` looked at another directory ([reference/engine/README.md](../reference/engine/README.md#the-latch-and-the-state-files)).

The frame gate enforces the shared telegram rule ([api.md "Telegram rule"](api.md#telegram-rule)):
a `$30`/`$31` read runs only once its exact telegram is on `policy/telegrams.json`
(`NVE_65 STATUS_BORDNETZSPANNUNG`, `IHKA60 STATUS_VERBRAUCHERREDUZIERUNG`, and
`N62_TUE`'s `STATUS_MESSWERTE_OEL`, `STATUS_L_SONDE_H` and `STATUS_L_SONDE_2_H` are). The others are
refused. `tools/sessions/gate-refused.json` lists the jobs whose first telegram the gate refuses,
as the gate screen wrote them under job policy version 5 (`policyVersion`): 243 `refused` pairs
(ECU, job and the telegram's service byte) and 7 `unscreened` jobs, each with its reason
([reference/harness/README.md](../reference/harness/README.md), `--refused`;
[tools/sessions/README.md](../tools/sessions/README.md)). The M1 results
([m1-results.md](history/results/m1-results.md), section 2) record the earlier deny-list gate.

## Policy fixtures: both sides must agree

`policy/policy.json` is read by three parsers and evaluators: the engine's in Zig
(`ediabasd/src/policy.zig`), the MCP server's in TypeScript (`server/src/policy.ts`) and the .NET
reference's in C# (`reference/engine/Core/JobPolicy.cs`). Two shared files keep them identical:

- `policy/cases/policy-cases.json`: ECU, job, and the expected `allowed`, `rule` and `screen`.
  `ediabasd/src/policy.zig`'s tests, `server/test/policy.test.ts` and
  `reference/engine/Core.Tests/JobPolicyTests.cs` run every case.
- `policy/cases/policy-parse-cases.json`: whole policy texts each parser must accept or refuse
  (unknown or duplicate keys, bad `descriptionScreen.ignore`, ...).

Change `policy.json` and the cases in the same commit; a policy change without a case change
is a bug. If the file's meaning changes, raise its `version`, and update
[api.md "Job policy"](api.md#job-policy) first: every side is built against it. See
[policy/README.md](../policy/README.md).

The shared case files are all in `policy/cases/` (the job policy's two, the telegram rule's two, the
description screen's, the Windows-1252 table's and the OBD line policy's). The parity harness's job
lists, which both engines run, are in `policy/cases/jobs/`, and its golden files in
`policy/cases/golden/`
([policy/cases/golden/README.md](../policy/cases/golden/README.md)): their runner (`coverage run`,
`compare`, `opcodes`), `census` and their tests are in `reference/harness/`
([reference/harness/README.md](../reference/harness/README.md)). A release
installs only the four rule files.

## Recipes

### Adding an MCP tool

1. Contract first: describe the tool (arguments, output, every new error code in `## Errors`) in
   [docs/tools.md](tools.md), and change the tool count there and in the first paragraph of
   [README.md](../README.md). `server/test/errorCodesDoc.test.ts` fails on a code the server can
   produce that `## Errors` does not list.
2. Define it with `tool({…})` (`server/src/toolDef.ts`) in the file of its kind under
   `server/src/tools/`, and add a new group to the list in `buildServer` (`server/src/server.ts`).
   Its `reach` decides what its handler gets: `local` nothing of the engine, `engine` the SGBD files,
   `car` also a `CarCall`. That `CarCall` is the only way to send a job, and it takes only what its
   `admit` or `admitEach` returned: a plain job request does not compile. A tool that imports the
   engine to go around it fails `server/test/carCall.test.ts`. An `obd_*` tool is not defined this way: add it to
   `registerObdTools` (`server/src/obd/tools.ts`), which has no `reach` and no one-call rule, as the
   recorder puts the calls in order. Code of any size goes in its own file under `server/src/`, and a
   new error code in `server/src/errors.ts`.
3. Test it in `server/test/` (`tools.test.ts` calls the tools; `server.test.ts` pins how many there
   are; `toolsList.test.ts` holds the whole tools/list answer to `data/tools-list.json`, rewritten
   with `npx vitest run test/toolsList.test.ts -u`), then run the MCP server's suite.
4. Add it to `EXPECTED_TOOLS` in `scripts/check-staged-server.mjs`, which a release's staged server
   must list (`tools/test/check-staged-server.test.ts` holds it to `data/tools-list.json`; the
   `obd_*` tools are not in it, as the staged server runs without `obdReader`).
5. Teach the skill: `skills/bimmer-bridge/SKILL.md` and the reference file it belongs in under
   `skills/bimmer-bridge/references/`, and the skill's short changelog
   (`skills/bimmer-bridge/references/changelog.md`). Skill reference files hold only what a real
   session returned. A new error code goes in `SKILL.md` or `references/errors.md` too:
   `server/test/errorCodesDoc.test.ts` fails on one that neither names.
6. Add it to the `## Unreleased` section of [CHANGELOG.md](../CHANGELOG.md).

### Allowing or refusing a job

The steps are [policy/README.md](../policy/README.md)'s; in short:

1. If the file's shape or meaning changes, update [api.md "Job policy"](api.md#job-policy) first.
2. Change `policy/policy.json` and its cases (`policy/cases/policy-cases.json`, and
   `policy/cases/policy-parse-cases.json` when what a parser accepts changes) in one commit
   ([Policy fixtures](#policy-fixtures-both-sides-must-agree)). A changed meaning also raises
   `version` and changes the three parsers.
3. If an answer in a golden file changes, it is rewritten on the .NET side, never by hand
   ([policy/cases/golden/README.md](../policy/cases/golden/README.md)).
4. Run both sides' suites: the MCP server, the Zig engine, the reference engine and the parity
   harness ([Test suites](#test-suites)).
5. After a policy change, run `tools/sgbd-sweep.ts` on copies of the SGBD files and put every
   `write` it reports in `deny.ecuJobs` ([tools/README.md](../tools/README.md)).
6. `scripts/update-mac.sh` and restart Claude, so that the server and the embedded policy of the
   engine are the same version (else `[policy_mismatch]`).

### Bumping Zig

Find every pin with `git grep -n -F '0.16.0' -- ':!third_party' ':!docs/history'` (the bridge's
own `VERSION` may match too: leave it). The places today:

1. `scripts/zig-pin.json`: `version`, and each platform's tarball URL and SHA-256 from
   <https://ziglang.org/download/index.json>. `scripts/fetch-zig.sh`, `scripts/linux-suite.sh` and
   `scripts/make-tarball.sh` read it, and `scripts/release.sh` and `scripts/update-mac.sh` its `version`.
2. `Formula/bimmer-bridge.rb`: the Zig resource of each platform (URL and SHA-256, the same as
   `scripts/zig-pin.json`; `tools/test/packaging.test.ts` checks), the unpacked folder name and the
   version check in `install`.
3. `.github/workflows/ci.yml` and `.github/workflows/fuzz.yml`: the `version` of each
   `mlugg/setup-zig` step (`tools/test/packaging.test.ts` holds them equal to the pin).
4. `minimum_zig_version` in `ediabasd/build.zig.zon`, `kline/build.zig.zon` and
   `gate/build.zig.zon`.
5. The tests that give a stub `zig` the version: `tools/test/packaging.test.ts`,
   `tools/test/release.test.ts`, `tools/test/update-mac.test.ts`.
6. The docs that name the version (this file's Prerequisites, [install.md](install.md), the
   READMEs).

Then run every suite: a test that starts or stops skipping under the new Zig fails its pin in
`scripts/skips.json`.

## Skills and evals

The skills are instruction files with their own rules (see [skills/README.md](../skills/README.md)).
`skills/install.sh` links each skill folder into `~/.claude/skills/` for Claude Code and builds one
`.skill` file per skill (a zip archive) into `skills/dist/` (git-ignored) for upload to claude.ai;
`--no-link` skips the links. `scripts/make-skill-files.sh --out DIR` runs it with `--no-link` and copies
the files a release uploads.

The evals in `skills/evals/` are documents, each a prompt, what a good session does and what
counts as a failure. They are run by hand in a fresh Claude Code session at the desk, once with the
skills and once without, against the replay engine (`ediabasd-replay`) on a recording of the
owner's: no recording made at the car is committed, so none can run in CI.
The three that use watching mode (02, 03 and 07) also need `bimmer-vm-watch` registered. Nothing in CI runs
them.

## Releasing

The order of a release, all of it the owner's (each step is explained below):

1. Bump `VERSION`, `version` in `server/package.json` and both fields of
   `server/package-lock.json` (`npm --prefix server version <x.y.z> --no-git-tag-version`). Leave
   the formula alone: it names the last published release until step 8.
2. Give the release its section in [CHANGELOG.md](../CHANGELOG.md): the release's notes come from it.
3. Merge that to `main`.
4. Run `scripts/release.sh` on that commit of `main`, in a clean tree: it must pass. Run it in a
   worktree or clone of its own, not in the checkout whose server Claude runs: it reinstalls
   `server/node_modules` in place (`npm ci`), under a server that may be running, and on a Mac
   rebuilds `obd-ble/out/obd-ble`, the helper that server starts. Before the
   tag, `tools/preflight-check.ts regression` (from a checkout, on the machine that holds the
   stored sessions; files only) must list no `would_latch` among the jobs that ran `OKAY`
   ([safety.md](safety.md#the-pre-flight-telegram-check)).
5. When CI has passed on that commit, push the tag `vX.Y.Z` on it (the merge commit, for a commit
   that came in a merged branch). `.github/workflows/release.yml` builds and checks the assets and makes a **draft**.
6. Read the draft: the source archive, both Linux tarballs, one `.skill` file per skill and
   `SHA256SUMS`.
7. Write its notes from the release's section of `CHANGELOG.md`, and publish it.
8. Commit on `main` the formula's `url` and `sha256` together: the published release's
   `bimmer-bridge-X.Y.Z.tar.gz`, and that file's line in the release's `SHA256SUMS`.

```sh
scripts/release.sh                 # everything
scripts/release.sh --no-build      # versions and suites only: no archive, no tarball, no skill files
scripts/release.sh --no-reference  # without the .NET reference's suites (not a release)
scripts/release.sh --dry-run       # check the versions, the git tree and Zig, and print every step
scripts/release.sh --allow-dirty   # go on with a tree that is not clean (not a release)
```

`scripts/release.sh` stops at the first failure and:
1. checks that these versions are the same and are `x.y.z`: `VERSION`, and `version` in
   `server/package.json` and both fields of `server/package-lock.json`. To bump, change all of
   them (`npm --prefix server version <x.y.z> --no-git-tag-version` updates both `server/`
   files). `ediabasd` embeds `VERSION` when it is built; libkline's own version
   (`kline/src/core.zig`) is printed, not compared. The watch side (`watch/server/`, the agent in the
   VM) has versions of its own and is not compared;
2. refuses a git tree that is not clean unless `--allow-dirty` is given (the suites and the
   skill files then hold the changes; the archive, and so the tarball built from it, is `HEAD` without
   them; not a release). Not clean means a
   tracked file with uncommitted changes anywhere, or an untracked file that `.gitignore` does not
   cover under a release input: `VERSION`, `global.json`, `policy/`, `gate/`, `kline/`,
   `ediabasd/`, `server/`, `obd-ble/`, `scripts/`, `tools/`, `skills/` or `reference/`. The message names the untracked
   files;
3. refuses any Zig but the one `scripts/zig-pin.json` names (0.16.0), naming the version it found: a newer Homebrew `zig` must not
   silently build a different engine. On a Mac, a run that builds also needs `swiftc`
   (`xcrun --find swiftc`), for the OBD reader's helper in steps 5 and 7: without it the run stops here,
   before the suites, with xcrun's own error;
4. runs every suite of [Test suites](#test-suites) but the watch side's (which CI's "VM watch"
   job runs): kline, gate and ediabasd (`-Drequire_test_ecu=true`), the reference's five .NET
   suites (`--no-reference` leaves them out), the MCP server's and the desk tools' typecheck and
   tests (after `npm ci` in `server/`, so the packages tested are the ones step 7 installs),
   `scripts/check-no-bmw-files.sh` and `scripts/check-public-tree.sh`. Before the desk tools' tests it
   builds ediabasd's replay build and the fixture SGBDs (`zig build replay fixtures`), which one
   of them needs and a clean worktree lacks. Each suite runs in its own
   `bash -e -o pipefail`, its output is kept in `release/logs/` and its skipped count held to its
   pin in `scripts/skips.json` (`scripts/check-skips.sh`). The MCP server's suite runs with a scratch
   `HOME` under `release/`, as on a CI runner: one of its tests reads the SGBDs in `~/ediabas-ecu`
   when they are there, so a release run reads none of the owner's files and the test is the
   suite's one pinned skip. The golden rewrite check (`scripts/check-golden-rewrite.sh`) needs the
   golden writers run in write mode, which `scripts/release.sh` does not do: CI's "Reference and parity
   harness" job runs it;
5. on a Mac, for a run that builds, checks the OBD reader's Bluetooth LE helper with
   `obd-ble/test.sh` (no reader present; `OBD_BLE_BT_TESTS` is emptied for it, so its Bluetooth checks
   never run in a release): step 7 builds the helper from the archive but does not hold it to its
   contract. From here on it runs the three scripts the release workflow makes the release's files
   with ([below](#the-release-workflow-the-tarballs-and-the-homebrew-formula)), and nothing of its own,
   so what it checks is what a tag ships. They write into `release/`; a run that is not a release
   (`--no-reference`, a tree that is not clean) writes the same names into `release/not-a-release/`.
   What an earlier run left there of this version's archive and tarball, and every `.skill` file, is
   removed before the suites, so a run that fails leaves no older
   file that reads as its own, and one that fails while it makes them leaves none of them;
6. writes the source archive `bimmer-bridge-VERSION.tar.gz` with
   `scripts/make-source-archive.sh` (`git archive` of `HEAD`, under the folder
   `bimmer-bridge-VERSION/`). The root `.gitattributes` marks `export-ignore`
   what a release does not hold: `watch/server/`, `watch/agent/`, `watch/vm-scripts/`, `watch/deploy/serve.py`,
   `watch/deploy/test_serve.py`, and every `*.cs`, `*.csproj`, `*.sln`, `Directory.Build.props` and
   `global.json` (the submodule's files are never in a `git archive`). The script lists the
   archive and removes it and stops if it holds a `.cs`, `.csproj`, `.sln` or `.ps1`, a path that starts `vm-`,
   `serve.py`, `test_serve.py`, `global.json`, `Directory.Build.props`, an assembly, a BMW file or
   the submodule's files, or a path outside `bimmer-bridge-VERSION/`. The archive builds
   with no .NET and no submodule;
7. builds a tarball for this machine from that archive with `scripts/make-tarball.sh`, in a temp
   folder, so the checkout's `ediabasd/zig-out/bin/ediabasd` (which `engine-pin.json` pins) and
   `server/dist` stay as they were. The script builds the engines, the server, the skill files and on a
   Mac the helper, stages and packs them, unpacks the tarball in another folder and checks that tree:
   the engine's `health` on a scratch config that names no device (health never opens the cable) must
   report the engine `ediabasd-zig`, this `VERSION` and a `gate` whose `matches`
   is true. Then `scripts/check-staged-server.mjs` starts its MCP server as a user would:
   through a relative link to `bin/bimmer-bridge-mcp` in another folder, from a third, with the
   real `node`, a scratch `HOME` (so the launcher's own `bridge.json` default, absent) and a
   scratch engine config that names no device. Over MCP it sends `initialize`, `tools/list` (every
   tool must be there) and `bridge_health` only, never an `ediabas_*` tool, and requires the
   engine `ediabasd-zig` at this `VERSION`, its frame gate and job policy matching the staged
   `policy/` files, no `WARNING` line and no file the server could not read. On a Mac the tarball is
   a check, not an asset: there Homebrew builds from the source archive;
8. writes one `.skill` file per skill with `scripts/make-skill-files.sh` (through `skills/dist/`; it
   does not touch `~/.claude/skills`);
9. writes the archive's SHA-256 in a `.sha256` file beside it, and prints the suites' counts, the
   archive with its SHA-256 and what it leaves out, the tarball and each `.skill` file with their
   SHA-256, whether this was a release, and "Nothing was pushed, tagged or deployed". `release/` is
   git-ignored.

It never pushes, tags, uploads or deploys anything, never touches the VM, and runs `ediabasd` only
for that `health` and that server's `bridge_health`. The agent in the VM (its zip, the `.ps1` parse, the Update line) is the watch
side's own: `watch/agent/build.sh`, `watch/deploy/serve.py` and CI's "VM watch" job.

### The installed layout

`scripts/stage-install.sh --prefix DIR [--absolute] [--node PATH]` copies an
already built tree into `DIR` (a new or empty folder) and builds nothing (the engine is
`ediabasd/zig-out/bin/ediabasd`); the release tarball and the Homebrew formula use
the same layout:

```
<prefix>/bin/ediabasd                   the Zig engine, ReleaseSafe
<prefix>/bin/kline                      the cable CLI (probe)
<prefix>/bin/bimmer-bridge-mcp          launcher: sets EDIABASD_PATH and EDIABAS_LOCAL_CONFIG when unset, then execs node (or --node)
<prefix>/bin/bimmer-bridge-obdlog       the same launcher for the OBD logger's CLI (dist/obdlog.js)
<prefix>/bin/bimmer-bridge-setup        the same launcher for the first-run setup (dist/setup.js)
<prefix>/libexec/bimmer-bridge/obd-ble  macOS only: the OBD reader's Bluetooth LE helper
<prefix>/libexec/bimmer-bridge/VERSION
<prefix>/libexec/bimmer-bridge/policy/  policy.json, deny-reasons.json, telegrams.json, obd.json
<prefix>/libexec/bimmer-bridge/server/  dist/, package.json, node_modules/ (runtime packages only)
<prefix>/share/bimmer-bridge/           config.local.example.json, skills/*.skill
<prefix>/share/doc/bimmer-bridge/       LICENSE, NOTICE.md, README.md
```

`libexec/bimmer-bridge/` keeps the checkout's shape, so the server finds `policy/` and its
`package.json` as it does in a checkout. The launcher sets `EDIABASD_PATH` to `<prefix>/bin/ediabasd`
and `EDIABAS_LOCAL_CONFIG` to `bridge.json` under `$XDG_CONFIG_HOME/bimmer-bridge/` (when that is an
absolute path), else under `~/.config/bimmer-bridge/`, the folder the engine's own `config.json` is
in: outside the prefix, so an upgrade never replaces the owner's settings. On macOS both launchers
also set `OBD_BLE_PATH` to `<prefix>/libexec/bimmer-bridge/obd-ble` when that file is executable
(on Linux it is not staged, and the line does nothing). A value already set wins. The helper is
kept out of `bin/`, which Homebrew links onto `PATH`: it relays bytes to the reader with only a
shape check of its own, and the read-only check is the server's, in front of it, so it should not
be runnable by name. In a checkout, with `OBD_BLE_PATH` unset, the server uses
`obd-ble/out/obd-ble`.
Without `--absolute` the launcher finds the prefix from its own path through any symlinks, so the
tree can be unpacked anywhere; with `--absolute` the prefix is written in (Homebrew's symlinked
`bin/`). With no `node` on `PATH` the launcher says so in one line and exits 127. With
`--node PATH` (an absolute path to an executable file, checked when staging) the launcher runs that
node instead and needs none on `PATH`: the formula gives it Homebrew's `node`, since Claude starts
the launcher with a `PATH` that usually lacks Homebrew's `bin/`; if that node is gone when the
launcher runs, it names it and exits 127.

The script refuses a `server/dist` that holds a file that is not what `tsc` makes of a `.ts` under
`server/src` (a `.js`, `.js.map`, `.d.ts` or `.d.ts.map` of a removed source, or any other file: a
stale build), stops if a folder cannot be listed whole, and stops if the staged tree holds a .NET assembly, a BMW file, a golden file, recording
or fixture, anything of `third_party/`, a build cache or the watch side, an owner file or a dev
package (case-insensitive; inside `node_modules/` only the name `fixtures` is allowed, since
runtime packages carry their own tests). `scripts/stage-install.sh --check-only DIR` runs that check
alone on a staged tree, and `--check-list` on a listing read from stdin (a tarball's `tar -tzf`);
it is the one definition, which CI, the release workflow and the tests use.

The server reads `EDIABAS_LOCAL_CONFIG` only as an absolute path (anything else is a `config_error`
naming it, and no settings file is read). On a first start with no `bridge.json` it uses the
defaults and says on stderr where the file goes; with no engine config either, it says that too,
and `bridge_health` gives the engine's own message (create `config.json` with at least `ecuPath`).
Messages about a setting name the settings file in use (`bridge.json`'s path) rather than
`config.local.json`. An installed engine runs unpinned: `bridge_health` shows
`Engine pin: not pinned (<prefix>/bin/ediabasd is not the checkout's build)`, since only the
checkout's `ediabasd/zig-out/bin/ediabasd` is held to `engine-pin.json`.

### The release workflow, the tarballs and the Homebrew formula

A tag `vX.Y.Z` pushed to GitHub runs `.github/workflows/release.yml`, and only a pushed `v*` tag
does. It reads the repository (and, in its first job, CI's runs) only, but in its last job, and makes a **draft** release; it never
publishes one, and if a release of that tag already exists (a draft included) its last job fails
and changes nothing. Every job first runs `scripts/check-release-tag.sh "$GITHUB_REF"`, which fails
unless the ref is `refs/tags/v` + `VERSION` and the tag's commit is one `origin/main` has pointed
at: its last commit, or any before it on `main`'s own line (its first-parent history). A tag on a
commit `main` never pointed at builds nothing, and that includes a commit that reached `main` only
inside a merged branch: tag the merge commit. The check reads the checkout only, so every job's
checkout fetches the whole history (`fetch-depth: 0`); in a shallow checkout it can fail. The first
job, which the others wait for, then runs `scripts/check-ci-passed.sh "$GITHUB_REF"`: it asks GitHub
for `ci.yml`'s runs on the tag's commit and fails unless a push to `main` or a manual run there
succeeded (a pull request's run does not count: it can leave jobs out, and tests the merge, not the
commit; nor does the weekly run). No answer, or one it cannot read, fails too. When CI had not finished, let it finish and
re-run the failed job. CI never cancels a run on `main` for a later push, only a pull request's. The workflow uses no action outside GitHub's own `actions/*`:
Zig comes from `scripts/fetch-zig.sh DIR`, which downloads the tarball `scripts/zig-pin.json` names for
the runner's platform from ziglang.org and checks its SHA-256 before unpacking it (a mismatch
fails the job before anything is built). `scripts/zig-pin.json` is the one place Zig 0.16.0's URLs
and SHA-256 values are pinned: `scripts/linux-suite.sh`, `scripts/make-tarball.sh`, `scripts/release.sh`
and `scripts/update-mac.sh` read it, and a dev test holds the formula's resources and the workflows'
versions to it. Elsewhere in CI, `mlugg/setup-zig` is pinned to a full
commit SHA (the test refuses a tag for any action outside `actions/*`, in the workflows and in
any composite action under `.github/actions/`). The jobs:
1. the source archive (`scripts/make-source-archive.sh`) and the `.skill` files, one per skill
   (`scripts/make-skill-files.sh --out DIR`, which copies each skill's file by name from
   `skills/dist/`, never a stale one), each with a `.sha256` beside it
   (`scripts/write-sha256sums.sh --each DIR`);
2. on `ubuntu-latest` and `ubuntu-24.04-arm`, from that very archive, the tarballs
   `bimmer-bridge-VERSION-linux-x86_64.tar.gz` and `…-linux-aarch64.tar.gz` with
   `scripts/make-tarball.sh --source ARCHIVE --out DIR`: it unpacks the archive in a temp folder, builds
   `kline/` and `ediabasd/` in ReleaseSafe (the tests run first, their skipped counts held to the
   `kline-archive` and `ediabasd-archive` pins), the MCP server and the skill files, stages them
   with the archive's `scripts/stage-install.sh` under `bimmer-bridge-VERSION-OS-ARCH/`, packs it,
   holds its `tar -tzf` listing to `--check-list`, unpacks it in another folder and checks that
   tree: every path of the layout, `--check-only`, the engine's `health` (`ediabasd-zig`, this
   version, its gate matching) and `scripts/check-staged-server.mjs`. A tarball that fails is removed.
   The job first checks the archive it downloaded against its `.sha256`
   (`scripts/write-sha256sums.sh --check-each`) and writes a `.sha256` beside its tarball. Both
   legs' skipped tests are held to the `kline-archive` and `ediabasd-archive` Linux pins, as in
   CI's "Release build" jobs on the same two runners;
3. `scripts/check-release-assets.sh DIR`, which checks every download against its `.sha256` and the
   exact set of names (the archive, both tarballs, one `.skill` per skill; a missing, extra or
   empty (0 bytes) file is named) and then removes the `.sha256` files; `SHA256SUMS` over every file
   (`scripts/write-sha256sums.sh DIR`); then
   `gh release create TAG --draft --verify-tag` with the archive, both tarballs, each `.skill` file
   and `SHA256SUMS`. Only this job has `contents: write`, through the workflow's own
   `GITHUB_TOKEN`.

Every step of the release workflow but the draft-release step runs one script under `scripts/` (a
test in `tools/test/` holds it so). CI's "Release build" jobs run `scripts/fetch-zig.sh`,
`scripts/make-source-archive.sh`, `scripts/make-skill-files.sh`, `scripts/make-tarball.sh` (on Linux x86_64 and
aarch64, the two runners the workflow uses; on macOS too, whose tarball is not released, but only on pushes to `main` and manual runs) and every mode of `scripts/write-sha256sums.sh` on every
push, and `scripts/check-release-tag.sh`, `scripts/check-ci-passed.sh` and `scripts/check-release-assets.sh` have their tests. What only
a tag runs: those scripts' calls in the workflow, the artifacts moved between its jobs, and the
draft-release step (the check that no release of the tag exists, then `gh release create`). A tarball's `bin/bimmer-bridge-mcp` finds its prefix from its own
path and runs the `node` on `PATH`.

**The Homebrew formula** is `Formula/bimmer-bridge.rb` in this repository. This repository is its own
tap, tapped by its URL (`brew tap ryun1/bimmer-bridge https://github.com/Ryun1/bimmer-bridge`; there
is no second repository). It builds from the release's
source archive, never GitHub's own tag tarball (whose bytes are not the archive's), with
`license "GPL-3.0-only"`, `depends_on "node"` and Zig 0.16.0 as a resource for each platform, its
tarball URL and SHA-256 those of `scripts/zig-pin.json` (from <https://ziglang.org/download/index.json>),
not Homebrew's `zig`, which moves on. Its `install` checks that Zig is 0.16.0, builds `kline/` and `ediabasd/` with
`zig build -Doptimize=ReleaseSafe` (tests first; the archive has no submodule, so the tests that
read upstream's test SGBDs skip; on macOS, Homebrew's build sandbox refuses a chmod on a pty, so
kline's "checking the state does not open the device" skips too, a site `scripts/skips.json` lists as
conditional and does not count), runs `npm ci --ignore-scripts` (the one package with an install
script is fsevents, a dev package that ships its binary; `scripts/release.sh` and `scripts/make-tarball.sh`
do the same) and `npm run build` in `server/` and
`skills/install.sh --no-link`, then `scripts/stage-install.sh --prefix #{prefix} --absolute --node
<Homebrew's node>`. Its `test` runs `ediabasd health` on a config that names no device (engine
`ediabasd-zig`, the formula's version) and sends the launcher MCP's `initialize` with no `node` on
`PATH`. Its caveats give what a user must do: the engine's `config.json` with their own `ecuPath`
and a `stateDir`, the cable's switch on K-line, the `claude mcp add` line for
`#{opt_bin}/bimmer-bridge-mcp`, and the `unzip` lines that put the skills into Claude Code (as
[install.md](install.md#the-skills) gives them); the bridge's own `bridge.json` is optional.

A formula cannot hold the hash of the tag that holds it, so its `url` (the release asset
`…/releases/download/vX.Y.Z/bimmer-bridge-X.Y.Z.tar.gz`) and its `sha256` change in one commit on
`main`, after that release is published. A version bump touches neither: until that commit `brew
install` installs the release before. So the `install` block on `main` must still build the archive
its `url` names, the last release's, as well as this commit's, which CI builds: a change to it
between releases keeps the old way beside the new until the next release is published. (An older formula's `sha256`:
[older setups](history/research/2026-12-older-setups.md#the-formulas-sha256-before-0160).) CI's "Homebrew formula" job proves the formula without a release, on every push but a pull request that changes only docs:
`scripts/formula-for-archive.mjs` writes a copy whose `url` is the commit's source archive
(`file://`) and whose `sha256` is its SHA-256 into a scratch tap, then `brew install
--build-from-source` and `brew test` run on it, and the installed tree is held to `--check-only`
and `scripts/check-staged-server.mjs`.

What stays the owner's:
1. bump `VERSION` (and `server/`'s two files), merge that to `main`, run `scripts/release.sh` on that
   commit of `main` in a worktree of its own ([Releasing](#releasing), step 4), and push the tag `vX.Y.Z` on it when CI has passed there (the workflow refuses
   a tag whose commit `main` never pointed at or CI did not pass on; that `scripts/release.sh` passed
   on it is not checked by anything but this order);
2. read the draft the workflow made, write its notes from the release's section of
   [CHANGELOG.md](../CHANGELOG.md), and publish it;
3. the follow-up commit on `main` that sets the formula's `url` and `sha256` together: the published
   release's `bimmer-bridge-X.Y.Z.tar.gz`, and that file's line in its `SHA256SUMS` (not `scripts/release.sh`'s local archive, which another git version may pack into other
   bytes).

`SHA256SUMS` checks that a download is intact, not who made it.

To run one part by hand:

```sh
(cd server && npm test && npm run build)
(cd server && npm run test:tools)
scripts/stage-install.sh --prefix /tmp/bb-stage   # after the builds
node scripts/check-staged-server.mjs /tmp/bb-stage
scripts/make-source-archive.sh --out /tmp/bb-dist
scripts/make-tarball.sh --source /tmp/bb-dist/bimmer-bridge-$(cat VERSION).tar.gz --out /tmp/bb-dist
```

## Working rules

From [PLAN.md section 12](history/PLAN.md#12-working-agreements-for-claude-code), still in force:

- Nothing that talks to the car runs unattended. Claude Code may run only jobs that cannot
  reach a module (`TMODE`/`UTILITY` info jobs, `ediabas_describe` and the `_JOBS` family) and only
  after the owner confirms the cable is not plugged into the car.
- Contracts first: change [api.md](api.md) or [tools.md](tools.md), then the code on both
  sides.
- Skill reference files hold only what a real session returned. The recording it came from stays
  with the owner: none made at the car is committed (the plan's rule, from when they were, asked for
  both in one commit).
