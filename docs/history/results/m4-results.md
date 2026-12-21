# Native engine M4: publish, one backend

Plan: [publish](../superpowers/plans/2026-12-05-publish.md) (plan 11, the roadmap's
[P11](../superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md#p11-publish-m4)). The
plan removes the VM backend from the bridge, makes the Zig `ediabasd` the only engine the MCP
server starts, and adds what a release without the VM needs: CI for one backend, pinned skip
counts, a `release.sh` that runs every suite and stages an installed layout, a Homebrew formula,
Linux tarballs from a tag, and the docs and skills for one backend.

**Where it stands (2026-12-14).** Tasks 1 to 12 and task 13's check are on `main`; this write-up
is task 13's last part, and it merges with pull request #129 together with the final review's
fixes (section 10). No release has been made from it: `VERSION` is still `0.15.0`, no tag was
pushed by this plan, and the formula's `url` and `sha256` are placeholders until a release
exists. Release 0.15.0 (`v0.15.0`, commit `99cc0ad`) is the last with the VM backend; the tag
`vm-backend-final` marks the same commit in the local clone (`git tag --points-at 99cc0ad`). That
it is not on the remote rests on one read of the remote made during this task, against the house
rule (section 11). Nothing in this plan talked to a car, opened a device or ran anything in the
VM.

Every number below comes from a file or a command named beside it: the plan's ledger and task
reports (the controller's workspace, not tracked in the repository), `git` on this repository, or the
`./release.sh` run of section 9. Where a number was asked for and is in none of them, it says
"not recorded" and where it was looked for. Counts are as of the commit each one names; the page's
own pull request, #129, adds this page and the final fix wave's three commits (section 10) on top
of `5ff4a0f`.

## 1. What was merged

Plan 11, in the order merged (`git log --first-parent --merges 99cc0ad..5ff4a0f`, and the earlier
merges by their PR number):

| PR | Merged | Commit | What |
|---|---|---|---|
| #78 | 2026-12-07 | `d2b8cfd` | task 9: the mutation and fuzz pass, built ahead of the plan |
| #88 | 2026-12-09 | `eab91d1` | task 13 steps 1 to 4 and 6: `dev/check-public-tree.sh`, its test, the pre-commit and CI wiring |
| #89 | 2026-12-09 | `dd65965` | tasks 2 and 3: the shared API types in `apiTypes.ts`; the tool tests on a stub engine |
| #116 | 2026-12-13 | `3e099d6` | tasks 1, 4 and 5: the start gate and the tombstone; the MCP server without the VM backend; the dev tools without the VM |
| #120 | 2026-12-13 | `d434d65` | task 6: the agent without its EDIABAS path; `EdiabasAgent.Core` split |
| #121 | 2026-12-13 | `bc23c73` | task 7: `gate/` without the DLL |
| #123 | 2026-12-14 | `a5f9903` | task 8: CI for one backend, the skip pins, the golden rewrite check, the release build from the source archive; the fix for the incident of section 11 |
| #125 | 2026-12-14 | `ee18159` | task 10: the installed layout and `release.sh` |
| #126 | 2026-12-14 | `78ed0f8` | task 11: the formula, the tarballs, `release.yml`, `NOTICE.md` |
| #127 | 2026-12-14 | `93a80dd` | task 12: the docs, the skills, the README and the support table |
| #128 | 2026-12-14 | `5ff4a0f` | the follow-up "messages and minors" (the flash check before every take-back message, texts and small fixes from task 12's reviews) |
| #129 | not yet merged | | task 13's write-up (this page and the roadmap), and the final review's fixes `7eaf947`, `ddf9728`, `ebc6feb` (section 10) |

Merged in the same window but not plan 11: the review follow-ups #114 (docs), #115 (engine
tests), #117 (dev tools), #118 (engine hygiene), #119 and #124 (MCP server), #122 (the
cable-holder lookup in `health`). Of them, #115, #118 and #122 change engine source (section 14).

`git diff --shortstat 99cc0ad 5ff4a0f`, all of the above but #129 together: 399 files changed,
17,577 insertions, 33,550 deletions, in 138 commits that are not merges.

## 2. The inventory as removed

The plan's "Removed whole" table, measured at `99cc0ad` with `git ls-tree` and `wc -l` (task 1
measured the same and got the same numbers). Every file in every row is absent at `5ff4a0f`.

| Row | Files | Lines | Plan said | Task | Commit |
|---|---|---|---|---|---|
| `vm-agent/EdiabasAgent/Ediabas/Api32.cs`, `Ediabas/EdiabasRunner.cs`, `Ediabas/TraceFiles.cs`, `vm-agent/EdiabasAgent/EdiabasEndpoints.cs` | 4 | 1,289 | 4 / 1,289 | 6 | `5861140` |
| `vm-agent/EdiabasAgent.Core/`: `TelegramCheck`, `GateLog`, `GateState`, `EdiabasIni`, `IfhTrace`, `DllProbeSkip` | 6 | 1,162 | 6 / 1,162 | 6 | `9cd7b59` |
| `vm-agent/EdiabasAgent.Tests/`: five test files and `Fixtures/` (one IFH trace and its `.gitattributes`) | 7 | 2,991 | 7 / 2,991 | 6 | `9cd7b59` (`AgentConfigGateTests.cs` came back under `engine/Core.Tests/` in `a844e3e`) |
| `dev/fixtures/` | 43 | 7,638 | 43 / 7,639 | 5 | `87f25a3` |
| `dev/replay-agent.ts`, `recorder.ts`, `record-server.ts`, `scrub-fixtures.ts`, four tests, `dev/test/synthetic.ts` | 9 | 2,033 | 9 / 2,033 | 5 | `87f25a3` |
| `dev/describe-diff.ts`, `describe-diff-lib.ts`, its test | 3 | 591 | 3 / 591 | 5 | `87f25a3` |
| `dev/coverage-vm/` | 3 | 354 | 3 / 354 | 5 | `87f25a3` |
| `gate/src/dll.zig`, `gate.zig`, `gate_test.zig`, `ini.zig`, `ini_cases_test.zig`, `gate/tools/check_exports.zig`, `gate/XGate.ini.example` | 7 | 1,847 | 7 / 1,847 | 7 | `cbbbaef` |
| `policy/xgate-ini-cases.json` | 1 | 30 | 1 / blank | 7 | `cbbbaef` |
| `mac-mcp/src/agentClient.ts`, `token.ts`, `vmAddress.ts` | 3 | 1,178 | 3 / about 1,030 after task 2 | 4 | `d59bde9` |
| `mac-mcp/test/agentClient.test.ts`, `token.test.ts`, `vmAddress.parse.test.ts`, `fixtures.ts` | 4 | 2,097 | 4 / 2,060 | 4 | `d59bde9` |
| **Total** | **90** | **21,210** | 90 / about 21,000 | | |

Lines at `99cc0ad`; tasks 4 and 5 edited some files before deleting them, so task 5's own count
of its rows is 2,012 and 564 lines for the two `dev/` rows (task 5's report). Also deleted, not in
the plan's table: `mac-mcp/test/stubAgent.ts` (85 lines; the controller's ruling R7) and
`mac-mcp/test/vmTools.test.ts` (1,495 lines, the VM-only tool tests that task 3 had moved there),
both in task 4. `dev/test/mcp-session.test.ts` was deleted in task 4 (it drove the replay agent)
and written again in task 5 on the replay engine.

"Removed in part" (the plan's second table) is in each task's commit: `server.ts`, `config.ts`,
`errors.ts`, `format.ts`, `versions.ts`, `backend.ts`, `vehicleOrder.ts` (task 4); `car-compare`,
`preflight-check` (tasks 4 and 5); the agent's `AgentContext`, `Endpoints`, `Program`, watchdog,
self-test, `install.ps1` and `update.ps1` (task 6); `gate/build.zig` (task 7); `release.sh`,
`ci.yml`, `.gitignore`, `config.local.example.json` (tasks 4, 8, 10). The tombstone
(`dev/test/removed.test.ts`) holds the removed paths and words and fails if one comes back.

## 3. The tests deleted and moved

A test was deleted only with the code it tested (the plan's constraint). Counts are from the task
reports; each is a count of test cases as the suite prints them.

| Task | Suite | Before → after | Deleted | Moved or added |
|---|---|---|---|---|
| 3 (`2362977`) | `mac-mcp` `tools.test.ts` | | none | 202 `it` blocks (264 tests): 128 blocks (164 tests) pass unchanged on the stub engine; 74 blocks (100 tests) held only for the VM and moved word for word to `vmTools.test.ts`; 4 new (the commit's message) |
| 4 (`d59bde9`, `f9ddae6`) | `mac-mcp` vitest | 2,665 → 2,275 → 2,280 | 390 net in the first commit: `agentClient.test.ts` 121, `vmTools.test.ts` 136, `vmAddress.parse.test.ts` 15, `token.test.ts` 12, `format.test.ts` 44, `errorCodesDoc.test.ts` 21, `server.test.ts` 11, `sweep.test.ts` 8, and fewer in nine more files | 2 tests moved (the tool-list test into `server.test.ts`; a plural-approvals case into `formatBridgeHealth`); 10 new VM-setting refusal tests and 3 store tests; the fix round +5 |
| 4 | `test:dev` | 558 → 581 | `mcp-session.test.ts` 4, `vm-watch-copies.test.ts` 3 | tombstone +29, `preflightCheck.test.ts` +1 |
| 5 (`87f25a3`, `74d7af1`) | `test:dev` | 581 → 488 → 487 | 108: replay 27, fixtures-clean 40, describe-diff 21, scrub 16, record-server 4; then 1 test of the car comparison's removed VM side | the session test on the replay engine +1; tombstone +14 |
| 6 (`c003474` to `5343e69`, `a844e3e`, `168040f`) | `vm-agent/EdiabasAgent.Tests` | 2,096 → 767 | 181: 1 (the screen test that read `dev/fixtures/`, `c003474`), 7 (the removed handlers' rules), 166 (the DLL probe 4, gate log 64, IFH trace 26, telegram check 71, a latched describe 1), 7 (`ParseBool` 6 and `ParseDetail` 1, whose code went from both copies) | 21 class R test files and `AgentConfigGateTests.cs` (36 tests) moved by `git mv` to `engine/Core.Tests/`; the four shared test files copied, each side keeping the cases of what its copy kept; 18 new (the health test, 16 removed-key cases, a whole 0.15.0 config) |
| 6 | `engine/Core.Tests` | 0 → 1,261 | | (the moved and copied files) |
| 7 (`cbbbaef`) | `gate` | 47 → 14 | 33: `gate_test.zig` 30, `ini.zig` 2, `ini_cases_test.zig` 1 | |

Not recorded: a single total of every test that moved between files across the plan. The
reports give it per task (above); nothing adds them up, and they are counted in different units
(task 3 in `it` blocks and tests, task 6 in test cases).

## 4. `EdiabasAgent.Core` as it came out

The plan classed the 35 source files by the type names each side used, and said that where the
compiler disagreed, the compiler was right. As built (task 6's report; file counts and lines at
`5ff4a0f` from `git ls-files` and `wc -l`):

| Folder | `.cs` files | Lines | Files |
|---|---|---|---|
| `engine/Core/` (the reference) | 17 | 4,860 | the 11 class R files (`ApprovalReloader`, `CommentScreen`, `DescriptionCache`, `EcuFolder`, `EdiabasApi`, `EdiabasErrorMap`, `EdiabasService`, `JobPolicy`, `ResultShaping`, `SgbdFile`, `TelegramRule`) and its copies of the six shared files |
| `vm-agent/EdiabasAgent.Core/` (the watch agent) | 18 | 2,513 | the 12 class W files (`BindAddressSelector`, `CaptureRules`, `ConflictMatcher`, `FirewallAddress`, `LogModels`, `LogService`, `LogText`, `PathRules`, `RemoteShells`, `StartupCheck`, `TokenAuth`, `Watchdog`) and its copies of the six |
| `engine/Core.Tests/` | 26 | 7,232 | 21 class R test files, `AgentConfigGateTests`, the four shared test files |
| `vm-agent/EdiabasAgent.Tests/` | 16 | 3,267 | 12 class W test files, the four shared test files |

The six shared files, each copy cut to its side (lines at `99cc0ad`, then each copy now):

| File | At `99cc0ad` | `engine/Core/` | `vm-agent/EdiabasAgent.Core/` |
|---|---|---|---|
| `AgentConfig.cs` | 403 | 383 | 299 |
| `ApiModels.cs` | 173 | 79 | 110 |
| `AuditLine.cs` | 121 | 121 | 121 |
| `EdiabasModels.cs` | 204 | 204 | 36 |
| `RequestParsing.cs` | 278 | 212 | 53 |
| `Win1252.cs` | 39 | 39 | 39 |

Where the build disagreed with the plan's classes (task 6's report, "Deviations"):

- **`ServiceCasesTests.cs`** is a class R test file the plan's list did not name: 21 test files
  moved, not 20.
- **The agent's `LogService`** used the R type `IRunnerClock`; it takes a `Func<long>` clock
  instead, so no R type stays on the agent's side.
- **The reference's `AgentConfig`** keeps every member, not only the plan's list: its
  `ApprovalReloader` re-reads the whole file, so cutting a key would change which files the
  reference accepts (a ruling, section 13). Its copy drops `LogRootWarnings` and the bind-address
  check, which name agent types.
- **The agent's `RequestParsing`** has no job-body parsers, and its `AgentConfig` no reviewed-job
  warnings: they named R types.
- **The watchdog** lost its whole runner-stall rule, not only the two members the plan named.
- **Five case files** name their writer in a comment line (the plan said two); each had that one
  line changed, and `git status` on `dev/golden` and `policy` was empty after the writers ran.

No project references both `engine/` and `vm-agent/`. The agent has its own version, 0.16.0
(`vm-agent/Directory.Build.props`); it has been built and its tests pass, and it has never run in
the VM.

## 5. The skip pins

`dev/skips.json` holds, per suite and OS, how many tests skip and where; `dev/check-skips.sh`
fails a run whose count differs. The pins (each site's reason is in the file):

| Suite | macOS | Linux | The sites |
|---|---|---|---|
| `kline` | 3 | 4 | the other OS's header checks; `port.zig`'s pty limits |
| `gate` | 0 | 0 | |
| `ediabasd` | 11 | 0 | tests that need a case-sensitive folder |
| `kline-archive` | 3 | 4 | as `kline`, built from the source archive |
| `ediabasd-archive` | 32 | 22 | 22 that read upstream's test SGBDs (no submodule in the archive), and on macOS the 10 case-sensitive ones |
| `mcp` | 1 | 2 | `valueMeanings.test.ts:91` (the owner's Ecu folder); on Linux also `enginePin.test.ts:105` (a case-insensitive volume) |
| `dev`, `core`, `native`, `ediabasd-net`, `coverage`, `census`, `agent`, `vm-watch`, `serve` | 0 | 0 | |

One skip is outside the counts on purpose: `kline/src/cable_state.zig:113` skips only when the
chmod on a pty's device node is refused, which happens inside Homebrew's build sandbox (CI's
"Homebrew formula" job found it; `a580134`). Every pinned run makes the chmod. The Linux pins for
the archive builds were measured on x86_64 in CI; the aarch64 tarball's build is held to the same
pins in `release.yml`, which has not run.

The release run of section 9 checked each suite against its macOS pin.

## 6. The mutation and fuzz results

Task 9 (PR #78, 2026-12-07; `ediabasd/README.md`, "Mutation and fuzzing"; commits `6c3aeef`,
`2939725`):

- **The property** (`mutate.survive`): any bytes given as an SGBD file are parsed, every job's
  code, table and the info section read, opened through a loader that serves the same bytes under
  every name, and every job run once on the offline interface with at most 100,000 steps. A
  finding is a panic, a tripped safety check, more than 64 MiB held for one input, a leak or a
  run that does not end.
- **The mutation test**, in every suite run: 11 seeds (six files this repo writes, and upstream's
  five test SGBDs from the submodule), 10,168 inputs, each mutation class counted per seed. Run
  once at the plan's random counts (36,018 inputs) on 2026-12-07: no finding. The commit message
  of `6c3aeef` adds: no finding over 46,868 mutated inputs, nor in a short fuzz run of each
  target.
- **The fuzz targets**: three `std.testing.fuzz` targets (`sgbd.parse`, `container.open`, every
  job). `.github/workflows/fuzz.yml` runs each with a fixed run count (1M, 1M, 150K) on Linux,
  weekly and by hand, not required for a pull request.
- **Its first run hung for 94 minutes**: the cause was the test harness (Zig 0.16's
  `std.Io.failing` folder listing never ends), not the engine.
- **The searches at the desk** (2026-12-07, Zig 0.16.0, macOS arm64, ReleaseSafe, one target at a
  time; `ediabasd/README.md`): no finding. `fuzz sgbd.parse` about 276,000 runs in about 14
  minutes (past the 5-minute cap, section 11), `fuzz container.open` about 250,000 in 95 s,
  `fuzz every job` about 64,000 in 106 s; a later check of the rates added 106,000, 107,000 and
  33,000 runs, also with no finding. All short runs.

**The release's longer run.** The plan's task 9, step 6, asks for one longer run for the release
(10M runs or 30 minutes per target) and its record here: the Zig version, the limit, the run time
and the number of findings. It was not run at the desk: the controller ruled (2026-12-14, 15:25)
that the machine's rule caps a stress run at 5 minutes and 8 busy processes, so the repo's own
workflow ran it instead, on GitHub's runner:

- `.github/workflows/fuzz.yml`, started once by the controller (`workflow_dispatch`), run id
  49231248935, on `main` at `5ff4a0f`, 2026-12-14. It had not run before.
- Zig 0.16.0 (`mlugg/setup-zig`, pinned to a full SHA), `ubuntu-latest`, ReleaseSafe,
  `-Drequire_test_ecu=true`, one job per target.
- Targets and limits: `fuzz sgbd.parse` 1M runs, `fuzz container.open` 1M runs, `fuzz every job`
  150K runs; each search inside `timeout 30m`, each job inside 40 minutes. A finding's lines, a
  timeout or a run without the fuzzing report fail the job.
- That is about 2.15M runs in all, not the plan's 30M (ruling, section 13).

**Result of run 49231248935: failure. Two targets ran clean and one gave no result.** As the
controller read it from the run (GitHub's Linux x86_64 runner):

| Target | Runs asked | Ended | Coverage | Findings | Job time (build included) |
|---|---|---|---|---|---|
| `fuzz sgbd.parse` | 1M | the fuzzing report printed | 1877 of 17985 (10.44%) | 0 | 13 min |
| `fuzz every job` | 150K | the fuzzing report printed | 5073 of 17985 (28.21%) | 0 | 17 min |
| `fuzz container.open` | 1M | **killed by `timeout 30m`**, having printed nothing; its `fuzz.log` artifact is empty (no finding line, no report) | not known | not known | 30 min (the timeout) |

So the release's fuzz run did **not** pass. The workflow could not tell an input that hangs from
a fuzzer too slow for 1M runs, and it kept no input.

**The investigation, the same day, at the desk** (read-only; three runs on the dev Mac, macOS
arm64, ReleaseSafe, `-j4`, each stopped at 4 minutes at most):

- `--fuzz=250K` finished in 158 s with its report: coverage 2003 of 17018, 313,011 runs, no
  finding.
- Two `--fuzz=1M` runs (one with `--seed 0x5eed1234`) were stopped at the 4-minute cap with the
  run counter still moving. About 1.7M runs in all, steady at about 3,000 runs a second, no
  finding and no stall.
- The code: each run of this target parses and opens bytes in memory only, with no file, pty or
  device work (`ediabasd/src/testing/mutate.zig:66-92`, the target's stages; `:142-154`, a loader
  that answers every name with the same bytes). Each loop `container.zig` adds is bounded by the
  file's length (`interp/container.zig:293` the uses count, `:321` the job count, `:228-236` the
  used files). The worst case meets the 64 MiB per-input budget, which is a finding, not a hang.
  Since the desk searches of 2026-12-07 one commit touched `container.zig` (`d749124`, 2026-12-09):
  it changes the folder loader's error mapping, which this target does not use.
- The other two targets ran 1.5 to 2.1 times slower on the runner than on the Mac. To miss 30
  minutes, this one would have to be at least 3.7 times slower.
- Linux was not tried at the desk: Docker was not running, and it was not started.

**Verdict: unknown.** The hang did not reproduce on macOS. From the code, an engine hang in
`container.open` looks unlikely, and from the rates a merely slow runner looks unlikely. What
remains is something on Linux only: the harness, Zig's standard library or its fuzzer, or engine
code outside `container.zig`. Until an input is in hand, nobody can say whether a hang could be
reached from a user's own SGBD file.

The workflow now says more (pull request #129): every 60 seconds it prints the fuzzer's run
counter. On a timeout it says whether the counter froze or was still moving. A failed run uploads
each fuzz process's input file (`f/in*`). Section 14 lists the re-run.

Not recorded: any other result of `fuzz.yml` on GitHub (its weekly runs). Looked for in the
ledger, the reports, the archive of the follow-up ledgers and `docs/`; reading the Actions history
needs `gh`, which this write-up did not run.

## 7. What the formula and the tarballs hold

**The formula** (`Formula/bimmer-bridge.rb`): builds from the source archive of a release, with
its own Zig 0.16.0 (a `resource` per OS and architecture, each with its SHA-256 from
ziglang.org) and Homebrew's `node`. `install` builds `kline/` and `ediabasd/` with
`-Doptimize=ReleaseSafe` (each runs its tests first), runs `npm ci --ignore-scripts` and
`npm run build` in `mac-mcp/`, makes the skill files, and lays everything out with
`dev/stage-install.sh --prefix <prefix> --absolute --node <Homebrew's node>`. `test` runs
`ediabasd health` on a config that names no device and starts the launcher once with no `node`
on `PATH`. The caveats give the engine's config, the switch position, the Claude Code and
Claude Desktop registration and the skills. Its `url` names `v0.15.0`'s asset, which no release
holds, and its `sha256` is all zeros: `brew install` stops at the download until a release is
made and a follow-up commit sets both. CI's "Homebrew formula (macOS)" job installs a copy of it
from the commit's own source archive, in a scratch tap and Homebrew's sandbox, then runs
`brew test` (task 11, CI run 2: kline 165 of 169 with 4 skipped, ediabasd
966 passed with 32 skipped).

**The installed layout**, as `./release.sh` staged it in `release/stage` (section 9):

| Path | What |
|---|---|
| `bin/bimmer-bridge-mcp` | the launcher (1,488 bytes), a shell script that starts the MCP server with its `node` |
| `bin/ediabasd` | the Zig engine, ReleaseSafe (1,599,288 bytes) |
| `bin/kline` | the cable tool, ReleaseSafe (534,040 bytes) |
| `libexec/bimmer-bridge/mac-mcp/` | `package.json`, `dist/` (the built server) and `node_modules/` (91 production packages, `.bin`, `.package-lock.json`, and at `5ff4a0f` a `.vitest-cache` folder, removed since: see below) |
| `libexec/bimmer-bridge/policy/` | `policy.json`, `telegrams.json`, `deny-reasons.json` |
| `libexec/bimmer-bridge/VERSION` | `0.15.0` |
| `share/bimmer-bridge/` | `config.local.example.json`; `skills/bimmer-bridge.skill`, `skills/bmw-standard-tools.skill` |
| `share/doc/bimmer-bridge/` | `LICENSE`, `NOTICE.md`, `README.md` |

3,882 files, 35 MB (`libexec` 33 MB, `bin` 2.0 MB, `share` 148 KB), from `find` and `du` on
`release/stage` at `5ff4a0f`; a `find` there found no `.dll`, `.prg` or `.grp` file.
(`make-tarball.sh` holds a tarball's listing to the list of what a release must not hold,
`dev/stage-install.sh --check-list`.)

Found by this task and fixed since: at `5ff4a0f` the stage copied `node_modules/.vitest-cache`
(vitest's cache from the suites that ran in the same checkout) into
`libexec/bimmer-bridge/mac-mcp/node_modules/`. The product review (section 10) found it in every
source install too (`dev/update-mac.sh` runs the tests, then stages), not in the tarball or the
formula (they run no vitest), and decoded its 105 source maps: no VIN-shaped run and no owner
home path, so junk, not a leak. `ddf9728` removes `.vitest-cache` and `.vite-temp` from the stage
and adds them to the forbidden patterns, with tests. So the stage listed above is the one of
`5ff4a0f`; a scratch stage made after `ddf9728` held neither folder (the fix wave's report).

**The source archive** (`release/bimmer-bridge-0.15.0.tar.gz`, `git archive` with
`.gitattributes`' exclusions):

480 files of the 708 that git tracks at `5ff4a0f`. Entries (files and folders) by top-level
folder, from `tar -tzf`: `dev` 126, `mac-mcp` 124, `ediabasd` 93, `docs` 93, `skills` 31,
`kline` 24, `gate` 13, `policy` 11, `engine` 8 (its `README.md` and seven empty folders),
`.github` 5, `.githooks` 3, `third_party` 2 (the empty submodule folder), `Formula` 2, and at
the top `VERSION`, `release.sh`, `README.md`, `NOTICE.md`, `LICENSE`, `config.local.example.json`,
`.gitmodules`, `.gitignore`, `.gitattributes`. Left out by `.gitattributes`: `vm-watch/`,
`vm-agent/`, `vm-setup/`, `dev/serve.py`, `dev/test_serve.py`, every `*.cs`, `*.csproj`, `*.sln`,
`Directory.Build.props` and `global.json`; the submodule's files are never in `git archive`.
`release.sh` checked that it holds no `.cs`, `.csproj`, `.sln`, `.ps1`, `vm-` path, `serve.py`,
`global.json`, MSBuild props file, assembly or BMW file. SHA-256
`7b3229d3dfdb12373f5adc573f7b1651cabe21fd048d166de512b9da778bcce9` (this git's `git archive`; a
release's own archive is made by `release.yml` from the tag).

**The Linux tarballs** (`bimmer-bridge-VERSION-linux-x86_64.tar.gz` and `-aarch64`) are made by
`.github/workflows/release.yml` from a pushed tag only, with `dev/make-tarball.sh`: the same
layout as the stage above, under `bimmer-bridge-VERSION-linux-ARCH/`, its listing held to the
list of what a release must not hold. No tag has been pushed, so no tarball exists. CI's
"Release build" jobs run `make-tarball.sh` on every pull request on Linux x86_64 and macOS; the
aarch64 leg has never run. (Since 2026-12-14 CI has an aarch64 leg too: section 15.)

## 8. The history scan

`dev/check-public-tree.sh --history`, run once on 2026-12-14 at `5ff4a0f`, over every blob
reachable from any ref of this clone (local branches included) and every path any commit held.
`git for-each-ref | wc -l`, run in the same command as the scan, printed 69; it prints 70 now. The
scan's output file holds no ref count. Whether a `refs/stash` existed then was not checked (the
first version of this page said "the stash included" without checking); there is none now. Exit 1, 19 hit lines. Every commit named below is reachable from
`origin/main`: the repository is public, so each hit is a disclosure that has already happened.
Nothing was rewritten, no ref, tag or stash was touched, and no value is quoted here.

| Rule | Lines | Path | Added in | What it is |
|---|---|---|---|---|
| bmw-file | 1 | `dev/coverage-vm/Api32Coverage.cs` | `6146056`, 2026-11-22 | C# source of this repo's coverage runner, named after `api32.dll`. Not a BMW file: a false positive of the name rule. Removed from the tree in task 5 |
| bmw-file | 1 | `vm-agent/EdiabasAgent/Ediabas/Api32.cs` | `de1ce35`, 2026-11-21 | C# source of the agent's wrapper around `api32.dll`. Not a BMW file: a false positive. Removed in task 6 |
| recording | 2 | `dev/fixtures/battery/…-D_MOTOR-IDENT.json` and `…-E60-IDENT_FUNKTIONAL.json` | `562ec58`, 2026-11-23 | Two recorded `IDENT` answers from the owner's car: the engine module's own, and the functional `IDENT` through `E60`, which holds the identification of 43 modules. In full below. Removed from the tree in task 5 (`87f25a3`, 2026-12-13). Known before the scan; the owner's decision 5 |
| owner-path | 6 | `docs/plan-review-fixes.md` | `0990239`, 2026-11-22 | The owner's macOS user name, in paths to the owner's home folder. The file moved to `docs/history/` the same day (`789653a`), where the rule does not look |
| owner-path | 1 | `docs/plan-review-fixes.md` (line 248) | `0990239`, 2026-11-22 | A Windows example path whose user part is the placeholder word "name": a false positive |
| owner-path | 8 | `vm-agent/EdiabasAgent.Tests/LogServiceTests.cs` (two lines, in four versions) | `fcb86bd`, `42a4c70` (2026-11-21); `4bdf771`, `4d8bbf5` (2026-11-22) | The owner's user name in Windows test paths. Replaced by `user` in `fb8c6a4` (2026-11-22) |

By rule: bmw-file 2, recording 2, owner-path 15 (19 lines). By kind: 3 false positives (two
file names, one placeholder path); 14 lines that carry the owner's user name, in two files; 2
files that hold identification data from the owner's car. No hit under the vin, local-config or
local-doc rules.

**The two IDENT recordings, by kind and count.** Counted on 2026-12-14 from the blobs at
`562ec58` (`git show` into a script that prints only key names, counts and whether a value is
blank; no value was printed or copied):

| | `D_MOTOR` `IDENT` | `E60` `IDENT_FUNKTIONAL` |
|---|---|---|
| Result sets | 1 (the engine module) | 44: 43 modules (43 different `ECU_NAME`s, every module that answered) and one closing set |
| Part number (`ID_BMW_NR`) | yes, 1 | yes, 43 (the engine module's is one of them, compared by hash) |
| Hardware number (`ID_HW_NR`) | yes, 1 | yes, 43 keys, 41 not blank |
| Software numbers (`ID_SW_NR_FSV`, `_MCV`, `_OSV`, `_RES`) | yes | yes, in all 43 |
| Supplier (`ID_LIEF_NR`, `ID_LIEF_TEXT`), manufacture date (`ID_DATUM` and its parts), coding, diagnosis and variant indexes, the module's address | yes | yes, in all 43; also each module's name, group, SGBD name and address (`ECU_*`) |
| `ID_EWS_SS` (an immobiliser-related field; what its value means was not checked) | yes, 1 | no |
| A serial-number key (`SERIENNUMMER`) | no | yes, in all 43, and blank in all 43 (empty, or only zeros, dashes or spaces) |
| The raw telegrams (`_TEL_ANTWORT`, the module's answer bytes, which carry the same identification) | yes | yes, 43 |
| A VIN-like field | no: no key named VIN, FG, FAHRGESTELL or chassis, and the VIN rule, which also reads hex-encoded bytes such as the raw telegrams, reports nothing in either file | no, the same |
| Other | the battery voltage and ignition state of the job (`UBATT*`, `IGNITION*`), the request, the time it was recorded | the same |

So the history discloses, for one car: the part, hardware and software numbers, supplier, build
dates and coding indexes of 43 modules (the engine module twice), and no VIN and no non-blank
serial number.

Known and not found by any rule: `mac-mcp/test/data/fa.trc` (265 bytes, added `656881f`,
2026-12-02, in the tree today) is the owner's real vehicle order as NCS Expert wrote it, with no
VIN in it; `mac-mcp/test/faTrc.test.ts` parses it as the owner's. It is a `.trc`, which no rule
reads as a recording. It is unchanged here. The other four files in `mac-mcp/test/data/` are from
the owner's sessions of 2026-12-02 and pass the index check (no VIN-shaped run, no identification
key). The owner's user name is also in five files under `docs/research/` and
`docs/superpowers/` today, which the rule leaves out by design.

What to do about the history, rewrite it or leave it and rotate what can be rotated, is the
owner's decision 5 (section 12). Nothing here can be rotated: a user name, the identification of
43 modules of one car and a vehicle order are not secrets that expire.

## 9. The release build

`./release.sh`, in full (no option), on 2026-12-14 at `5ff4a0f` with a clean tree, on the dev Mac
(macOS, Apple Silicon, Zig 0.16.0, .NET SDK 10.0.404). Exit 0. Its summary, as printed:

| Suite | Result | Skips against the macOS pin |
|---|---|---|
| `kline` | Build Summary: 9/9 steps succeeded; 166/169 tests passed (3 skipped) | 3, as pinned |
| `gate` | Build Summary: 5/5 steps succeeded; 14/14 tests passed | 0, as pinned |
| `ediabasd` (`-Drequire_test_ecu=true`) | Build Summary: 25/25 steps succeeded; 1063/1074 tests passed (11 skipped) | 11, as pinned |
| `engine/Core.Tests` | Passed 1261, Failed 0, Skipped 0 | 0, as pinned |
| `engine/EdiabasLib.Native.Tests` | Passed 55, Failed 0, Skipped 0 | 0, as pinned |
| `engine/ediabasd-net.Tests` | Passed 236, Failed 0, Skipped 0 | 0, as pinned |
| `dev/coverage.Tests` | Passed 136, Failed 0, Skipped 0 | 0, as pinned |
| `dev/census.Tests` | Passed 89, Failed 0, Skipped 0 | 0, as pinned |
| `mac-mcp` | Tests 2371 passed, 1 skipped (2372) | 1, as pinned (run with a scratch `HOME`) |
| `dev` (`test:dev`) | Tests 767 passed (767) | 0, as pinned |

Then: the engines built in ReleaseSafe, the MCP server built from nothing, the two skill files,
the stage (section 7), the staged engine's `health` ("ediabasd-zig 0.15.0, libkline 0.1.0,
policy v8, gate rule v2 matching"), the staged MCP server started through a relative link from
another folder (19 tools; `bridge_health` showed the frame gate's list `5582f713aa89` on both
sides, job policy version 8 on both sides, and "Engine pin: not pinned"), and the source archive.
Its last lines:

```
Release 0.15.0 built and tested.
Nothing was pushed, tagged or deployed.
```

The watch side (`vm-watch/`, the agent's tests, `dev/test_serve.py`) is not part of a release
run; CI's "VM watch" job runs it.

A second full run at `02a05ec` (this page's first commit) gave the same counts and the same last
lines. The final review's fixes changed the stage (`ddf9728`), so a further full run on the pull
request's final commit is recorded in pull request #129: a page cannot hold a run of its own
commit.

## 10. The final review

Three reviews ran on 2026-12-14, each read-only (nothing built or run by the reviewers): the two
whole-plan reviews over `99cc0ad..02a05ec`, and this page's review over `5ff4a0f..02a05ec`.

- **This page** (task 13's review): spec not met, three Important findings (the IDENT disclosure
  understated, the release fuzz run missing from section 6, section 11 incomplete), nine Minor.
  No leak on the page; every hash, total, pin and count checked out. This version answers them.
- **Engines, cable library, tests and CI**: ready, no Critical, no Important. Asked whether
  anything changed since release 0.15.0 changes what is sent, when, or whether a refusal refuses,
  it found:
  - **No code change** since `99cc0ad` in the files on the path from a `job` request to a byte on
    the cable: `ediabasd/src/front.zig`, `main.zig`, `config.zig`, `link/live.zig`,
    `ediabasd/build.zig`, `kline/src/port.zig`, `capi.zig`, `identity.zig`; `kline/src/session.zig`
    has one test added and `link/obd.zig` only had its tests moved out.
  - **The rule's inputs byte-identical** (blob ids compared): `gate/src/rule.zig`,
    `gate/tools/gen_allowlist.zig`, `policy/telegrams.json`, `policy/policy.json` and the two case
    tests. WHAT is sent: no change. WHEN: no delay, timeout, retry, settle, break, baud or line
    setting changed.
  - **One WHETHER change**, B31 (`5d55129`): a symbolic link at the recording file's guessable
    name makes the recording's create fail, so the session records nothing and refuses every send
    `not_recorded`. It fails closed, and was intended.
  - Every refusal still refuses, in the same order; the parity and golden checks are real; no CI
    suite was lost; no exit code is hidden.
  - One fix now (a stale comment in `.githooks/pre-push`, done in `ddf9728`), seven Minor, and a
    triage of the deferred minors (14 left, 9 the owner's), agreeing with every earlier ruling.
    It adds to B23's residue: with the non-blocking open, a link in the Ecu folder to a
    `/dev/tty.*` node now opens without waiting for carrier (section 14).
  - Not verified by it: that the tree builds and the suites pass (taken from CI), and B31 at the
    real device open (shown on a pty only).
- **Product, packaging, documents and skills**: ready with fixes, no Critical, one Important, ten
  Minor. **I1**: about 15 messages named `config.local.json`, a file an installed bridge never
  reads (it reads `bridge.json`); the worst was every new install's first sweep or census,
  refused with "battery.sweepStopBelowVolts is not set in config.local.json"; and no page told a
  checkout user to copy that file to `bridge.json` when staging.

The fix wave (all three commits on the branch of pull request #129):

- `7eaf947`: every message that tells the user to set or fix a key names the settings file in
  use; three labels printed beside a reading say "the settings file" (the name is not in reach
  there); the first-start hint names `stateDir` as well as `ecuPath`; no tool answer says "agent"
  for the engine. One log line on stderr still does: `mac-mcp/src/preflight.ts:382`, "saved for
  another agent or telegram rule".
- `ddf9728`: the stage leaves out and refuses `.vitest-cache` and `.vite-temp` (section 7); the
  HOME comment in `stage-install.sh` and the pre-push comment are corrected.
- `ebc6feb`: the docs tell a checkout user to copy `config.local.json` to `bridge.json`, say how to
  clear a 0.15.0 checkout's stale `mac-mcp/dist`, note the tarball's `node` and `PATH`, and the
  example settings file fits both ways of installing.

Left by the fix wave, with its reason: `npm ci --ignore-scripts` in one build command
(`dev/update-mac.sh`; a behaviour change, not wording); `dev/check-staged-server.mjs` does not
notice an extra tool (a check change); and the release workflow's trust in the tagged commit,
the owner's (Minor 10). All three are in section 14. Sources: the review files and the fix wave's
report in the controller's workspace; `git log` for the commits.

## 11. What went wrong while building this

**A test wrote to the real repository (2026-12-14, about 00:40).** Task 8's first fix round
(`084f8ba`) added `dev/test/check-golden-rewrite.test.ts`, which made a scratch git repository
with `git init`, `git config user.email`, `git config user.name`, `git config commit.gpgsign
false`, `git add .` and `git commit`, run with only `cwd` set to the scratch folder. Inside the
pre-push hook git exports `GIT_DIR`, which wins over the working folder. So when the hook ran the
dev tests, those commands ran against the real repository:

- the shared `.git/config` got `core.bare = true`, a test identity (`[user]`) and
  `commit.gpgsign = false`; the owner's main checkout then refused `git status`;
- one unsigned commit ("golden", three files) landed on the local branch `native/publish-5`;
- the worktree's index listed three files.

The push was refused (the same hook's dev tests failed), so nothing reached GitHub. No working
file, other ref, worktree or remote was touched. The controller restored the config by hand
(`core.bare` false, the two sections it had added removed, so the identity and SSH signing come
from the global config again) and reset the branch to the commit before (the bogus commit was on
no remote). The fix, in the second fix round (`148fa43`, in PR #123):

- `dev/test/tempRepo.ts`: every scratch repository is made with every inherited `GIT_*` variable
  removed, no global or system config, `GIT_CEILING_DIRECTORIES` above it, the identity passed
  through `GIT_AUTHOR_*` and `GIT_COMMITTER_*` (no `git config` write), and a check that git
  resolves `<scratch>/.git` before any write. Both tests that made repositories then used it, and
  four do now (`release`, `packaging`, `check-public-tree`, `check-golden-rewrite`); the
  controller's rule R13 makes it the only way a test may run `git init`, `config`, `add` or
  `commit`. An audit of every other test that spawns git found one write outside the helper,
  `dev/update-mac.sh`'s `git pull`, which no hook or CI step runs (ledger, 01:20 and 01:35).
- `.githooks/pre-push` unsets `$(git rev-parse --local-env-vars)` before any suite.

The controller then pushed through the hook and checked that the shared config's checksum, `HEAD`
and the tracked-file count were unchanged. Sources: the ledger's entries of 00:50 and 01:20 on
2026-12-14; `dev/test/tempRepo.ts`; `.githooks/pre-push`.

**Found by CI, not by the suites run locally (each needed a fix round):**

- PR #116: a .NET test of the agent (`ScreenTermsV4Tests.RecordedDescribeFixtures_FlipExactlyThese`)
  read `dev/fixtures/`, which task 5 had deleted; the pre-push hook runs no .NET suite and task 5's
  review missed the reader. The test went with its data (a ruling). The ledger then wrote, as a
  lesson for later tasks, that every task that deletes files was to run CI's .NET suites too
  (ledger, 23:58 on 2026-12-13). Task 6's report records those suites run (ledger, 02:05).
  Whether each later task ran them is not recorded.
- PR #123 (task 8) took three CI runs. Run 1: the "Release build (Linux)" job dropped `/usr/bin`
  and `/bin` with its filter for `dotnet` (`spawn sh ENOENT`), and the golden `.gz` files differed
  in bytes on the runner though their text is the same, so the check now compares unpacked text
  (a ruling). Run 2: a deploy-server test read the log before the handler wrote it (a test race,
  fixed in the test). Run 3 passed.
- PR #126 (task 11): the "Homebrew formula" job failed in the first Zig build, because Homebrew's
  build sandbox refuses a chmod one `kline` test needs (section 5). Run 2 passed.

**Wrong statements, caught later:**

- The controller wrote that Linux aarch64 had "only been built". The record (`m3-results.md`)
  shows the Zig suites were run on Linux aarch64 in a Docker container at the desk; the pages
  followed the record, and the ledger and the final report were corrected (ledger, 11:05).
- Task 12's first draft of the README and `docs/at-the-car.md` said "the engine" read the car on
  four trips, though trips BC and D ran the .NET reference, not the Zig engine. Its review caught
  it (ledger, 10:05); the pages now say which engine ran which trip.
- This page's first version understated the IDENT disclosure ("two modules' part numbers"; it is
  43 modules) and wrote "the stash included" without checking (section 8). Its review caught both.

**Rules broken:**

- 2026-12-07, task 9: the first `fuzz sgbd.parse` search ran about 14 minutes, past the plan's 5
  minutes per target and the machine's 5-minute cap on a stress run, because the wall-clock cap
  used did not stop the `zig` process; it was stopped by hand (`ediabasd/README.md`).
- 2026-12-14, this task: one `git ls-remote --tags origin`, a read of the remote, against the
  rule that a task touches no remote; nothing was written. The page's statement that
  `vm-backend-final` is not on the remote rests on it.
- 2026-12-14, this task: during the first release run, this page's draft sat untracked in the
  worktree for a few minutes, while the .NET suites ran; it was moved out before the MCP and dev
  suites, and the run's clean-tree check had passed at its start.

**Under load:** the pre-push hook's `test:dev` failed when it ran beside the other suites and
passed alone (ledger, 04:00, task 6's push); rerun alone, as the house rule asks.

**Caught in review, before merging** (each fixed in a fix round):

- Task 1: the tombstone's assertion as the plan wrote it passed without checking anything for a
  folder entry or a word ending in `/`.
- Task 4: tests deleted while their code stayed ("stores no car sessions", "no captures folder"),
  and commits with no record of the suites they deleted.
- Task 6: `AgentConfigGateTests.cs` (36 tests) deleted as the VM's, though the reference keeps the
  code it tests; and an empty last commit, dropped by the controller.
- Task 7: the kept page's "removed" notice was invisible, and `gate/README.md` said the licence
  was MIT, which is false (the repository is GPL-3.0-only).
- Task 10: `release.sh` could stage a stale `mac-mcp/dist` (the main checkout's still held the
  removed VM client), and nothing started the staged server.
- Task 12: nine Important across three reviews, among them the four trips above, the flash check
  missing before every "take the cable back" instruction, and the `kline` tool not said to be
  outside the safety layers.
- The final product review's I1 (section 10).

## 12. The owner's decisions

The plan's "Decisions for Ryan", each with its state today. "Decided" only where a file records
the owner's word.

| | Decision | State |
|---|---|---|
| 1 | The version of the first release without the VM backend | **Decided 2026-12-14** (section 15): 0.16.0. Open when this page was written (`VERSION` stayed `0.15.0`, ruling R2) |
| 2 | Keep or retire the .NET reference | **Decided 2026-12-14** (section 15): kept, as built (under `engine/`, ruling R1), until DS2 is done |
| 3 | Where the tap lives | **Decided 2026-12-14** (section 15): `Formula/` in this repo, tapped by its URL, as built (R1) |
| 4 | The skill evals | **Decided 2026-12-14** (section 15): documents, run at the desk, as built (R1) |
| 5 | A hit in the public history | **Decided 2026-12-14** (section 15): the history is left as it is. Section 8 lists the hits; nothing was rewritten |
| 6 | Everything outward (tags, the release, the formula, the public tree) | **Decided 2026-12-07:** Claude does each outward step, each on the owner's word at the time (the plan's decision 6; the roadmap, "Decisions of 2026-12-07"). None has been asked for yet |
| 7 | Where the watch side lives | **Decided 2026-12-07** for `vm-watch/`: in this repo, outside the release inputs (plan 8's decision 4; the roadmap, "Decisions of 2026-12-07"). That `vm-agent/`, `vm-setup/` and `dev/serve.py` stay with it is the plan's main line, built by R1 |
| 8 | When the agent in the VM is updated | **Decided 2026-12-14** (section 15): when the owner next wants the watch side; the release does not wait for it. The 0.16.0 agent has never run |
| 9 | Linux in the release with no cable run there | **Decided 2026-12-14** (section 15): in the release, as built. Was open (the roadmap, "Decisions of 2026-12-11"); built as proposed by R1: Linux CI and release-build checks, two tarballs and an install section, each saying no cable has been run on Linux |

## 13. Rulings made while building (for the owner to confirm or overturn)

These are the controller's, not the owner's. Each line: the ruling, then what it costs if wrong.

- **R1** Decisions 2, 3, 4, 7 and 9 built with the plan's proposed answers, read from the owner's
  "build all that is left" of 2026-12-13. If wrong: task 6's split, the formula's place or task
  11's and 12's Linux parts are redone.
- **R2** `VERSION` stays `0.15.0`; `LAST_VM_RELEASE` is `0.15.0`. If wrong: a one-line change.
- **R3** `vm-backend-final` stays a local tag at `99cc0ad`. If wrong: nothing; pushing it is the
  owner's step.
- **R4** Where the plan's text is older than the tree, the task's intent wins and the report lists
  the difference. If wrong: one deviation per report to revisit.
- **R5, R6, R8, R9, R11** How tasks were run (who pushes, the order of task 8's and 10's CI steps,
  commit trailers, an engine built in the worktree, tasks already on `main`). If wrong: nothing
  in the product.
- **R7** The tombstone also lists `stubAgent.ts`. If wrong: nothing.
- **R10** A set `EDIABAS_AGENT_URL` with no `native` named is refused like `"backend": "vm"`,
  because in 0.15.0 it selected the VM. If wrong: one config branch and three tests change back.
- **R12** The installed settings file is `bridge.json`, through `EDIABAS_LOCAL_CONFIG` (no new
  variable). If wrong: a rename in the launcher, the formula's caveats and the docs.
- **R13** `release.sh` does not compare the agent's version with `VERSION`; tests make git
  repositories only through `tempRepo.ts`. If wrong: nothing in the product.
- The tombstone's assertion was changed from the plan's literal text, which could never fail for
  a folder entry or a word ending in `/`. If wrong: nothing (the plan's version checked nothing).
- Task 4's deleted suites are recorded in the fix round's commit body and the pull request, not
  by rewriting the two commits. If wrong: a less tidy log.
- An engine-sent `telegram_not_allowed` gets a "never retry" text, though no engine sends it. If
  wrong: one unused sentence.
- The agent test that read `dev/fixtures/` went with the recordings (one pin on recorded data).
  If wrong: one test, restorable from `v0.15.0`.
- The agent is version 0.16.0, apart from the repo's `VERSION`. If wrong: a one-line change.
- The reference's `AgentConfig` keeps every member, and `AgentConfigGateTests` (36 tests) moved
  with it. If wrong: 36 parser tests nothing else reads.
- The old gate README is kept as `docs/history/gate-xgate32-readme.md`, marked historical. If
  wrong: one history page to fold.
- `gate/README.md`'s licence section says GPL-3.0-only, like the repository. If wrong: one
  sentence, if the owner meant `gate/` to stay MIT.
- The golden rewrite check compares `.gz` files by their unpacked text. If wrong: a change only
  to gzip framing is not caught; nothing reads the framing.
- A deploy-server test race was fixed in the test, not the server. If wrong: nothing in the
  product.
- `release.sh` clears `mac-mcp/dist` before its build, and the stage refuses a `dist` file with no
  source. If wrong: nothing (a stricter build).
- `release.sh` and CI start the staged MCP server and call `bridge_health`. If wrong: nothing.
- The engine pin is not checked for an installed engine (`enginePin.ts` checks the checkout's
  path only); the docs say so. If wrong: an installed bridge runs an unpinned engine (section 14).
- `release.yml` uses no third-party action; `ci.yml` and `fuzz.yml` pin `mlugg/setup-zig` to a
  full SHA. If wrong: nothing.
- The `kline` cable-state test skips when Homebrew's sandbox refuses its chmod. If wrong: one
  test does not run in a Homebrew build (it runs everywhere else).
- The `kline` command-line tool is documented as outside the safety layers, not changed. If
  wrong: a cable test that writes to the port outside the gate ships in every install (section 14).
- A source install ends by staging into a prefix, so all three ways of installing share the
  launcher. If wrong: one section of `docs/install.md`.
- The check for a running flash or coding comes before every instruction to take the cable back
  from the VM, in both skills, the docs and the server's messages. If wrong: longer messages.
- `vm-watch/README.md`'s false lines were fixed though the plan limited it to links. If wrong:
  nothing.
- Task 12's doc-and-code mismatches, its reviews' minors and task 11's three minors went into one
  follow-up (PR #128); the two engine texts pinned by golden files were left (section 14). If
  wrong: two texts stay as they are.
- `main`'s docs were let describe a removed backend between the first and the docs pull request
  (#116 to #127), because no release was cut in between (the pre-flight scan). If wrong: a reader
  of `main` on 2026-12-13 and 14 met stale pages; nothing was released with them.
- Task 3 was also asked to make the tool tests pass with a built but unpinned engine in the
  checkout (done as follow-up B1, `9d4221f`). If wrong: nothing in the product; the tests pass
  their own pin check.
- Task 1's review minors (a folder in `allowedIn`, a phrase across a line wrap) rode its fix round.
  If wrong: nothing (process).
- The watch server's errors stay in the skill's `errors.md`, under their own heading. If wrong:
  one section of a skill file to move.
- The tombstone's exception for the words "VM backend" is narrowed to the section or line that
  needs them, not whole files. If wrong: nothing (a stricter check).
- The release's longer fuzz run is not run at the desk (the 5-minute, 8-process cap on stress
  runs) but by `fuzz.yml` on GitHub's runner, once, on `main` at `5ff4a0f` (section 6). If wrong:
  the release's fuzz evidence is about 2.15M runs on CI instead of 30M at the desk; the owner can
  run the longer one by hand.
- The final review's fixes were made by two implementers in turn (the one who wrote the code,
  then the one who wrote this page), not one fixer. If wrong: one extra hand-over.
- No second fix wave after the re-review of the fixes. Its inaccuracies on this page were
  corrected here, and its N1 (the `HOME` comment) and N2 (two stale quotes) are parked and listed
  in section 14 (ledger, 17:15). If wrong: a comment and two doc quotes stay wrong until a later
  change.
- The release's fuzz run is recorded as it ended (two targets clean, one with no result, cause
  unknown: not "passed"). `fuzz.yml` gains diagnostics in pull request #129, and the controller
  re-runs it once on that branch, with the result in the pull request, not on this page (ledger,
  17:35). If wrong: a weekly workflow that blocks nothing prints a wrong counter.

From the follow-ups' ledger (the review follow-ups merged in the same window), among them:

- The engine-source group (#118) was built under the owner's goal of 2026-12-13, with no change
  to bytes on the wire, timing, retries or the order of cable calls. If wrong: a revert of #118.
- What was not built and was reported to the owner: B21 (a stdio cancel on the cable's abort
  path), B29, B38, B44, B46; B24's latch `what` part (on the link's open path); B23's residue (see
  section 14); the NEEDS-RYAN items N1 to N14, untouched. If wrong: each is a later piece of work.
- A missing or relative `HOME` stops the MCP server at start unless every path it would derive is
  set. If wrong: an edge case fails at start instead of answering `config_error`.
- The VM texts behind `native: false` were dead code and went, with the flag and their tests. If
  wrong: nothing (no caller could reach them).
- `EDIABAS_LOCAL_CONFIG` was accepted as a new setting (#119). If wrong: a three-line revert and
  a test that injects the path.
- A cancel that has already arrived stops every car tool (`job`, `jobs` and `vehicle_status`
  included) before its first request, never mid-request; a second running sweep or census
  answers `ediabas_busy`. If wrong: one more refusal path; no send is added.

## 14. Open for the owner

*Section 15 records what the owner decided on 2026-12-14; the list below is as it stood before.*

- **Decisions 1, 2, 3, 4, 5, 8 and 9** (section 12).
- **Whether installed bridges get an engine pin.** An install shows "Engine pin: not pinned" in
  `bridge_health`; only `dev/update-mac.sh` pins, and only the checkout's build.
- **`mac-mcp/test/data/fa.trc`**, the owner's vehicle order, public since 2026-12-02 (section 8):
  keep it, or swap it for a made-up order (the history keeps it either way).
- **The `kline` command-line tool** ships in every install and is outside the gate by design:
  `probe` toggles the line settings and DTR and holds a 25 ms break, `loopback` (only with
  `--bench`) writes bytes. The MCP server never runs it. `docs/safety.md` says so.
- **The licence wording** of `gate/README.md` and `NOTICE.md`.
- **"Agent" wording that remains in the engines' texts, pinned by golden files**: "the agent
  config" and "the agent must be restarted" in the engines' refusal texts, and `cable_not_found`
  texts that mention the VM. Changing them rewrites `dev/golden/` (follow-up PR #128 and the
  final fix wave left them; the MCP server's own texts no longer say "agent" for the engine).
- **Three labels say "the settings file" without its name** (the odometer offset, the dash-scale
  stamp and expected-silent, printed beside a reading where the name is not in reach; `7eaf947`).
- **The release workflow trusts the tagged commit**: `release.yml` builds from any tag equal to
  `v` + `VERSION`, with no check that the commit is on `main` or passed CI, and the tag pipeline
  runs only the Zig suites (inside the builds), never the MCP server's or the dev tools' suites,
  the BMW-file check or the public-tree check. `release.sh` runs those at the desk; the order
  "`release.sh` green, then tag that commit" is written only in `docs/development.md` (the
  product review's Minor 10).
- **B23's residue, with the engine review's addition**: a link in the Ecu folder swapped in to a
  tty node is opened before it is refused (DTR and RTS toggle; no K-line byte; it needs write
  access to the Ecu folder), and with the non-blocking open a link to a `/dev/tty.*` node now
  opens without waiting for carrier.
- **Two checks the fix wave left**: `dev/update-mac.sh` runs `npm ci` without `--ignore-scripts`
  (the other three builds pass it; only one package has a script), and
  `dev/check-staged-server.mjs` catches a missing tool, not an extra one.
- **The engine review's other owner items**: the recording file opened without `O_EXCL`; a job
  that still ends IFH-0018 through `link/live.zig` (B37); B21, B24's `what` part, `port.zig`'s
  `statx`, B28's golden, B35's dead branches; and the follow-ups' NEEDS-RYAN N1 to N14.
- **One fuzz target has no result on Linux**: in run 49231248935, `fuzz container.open` printed
  nothing in 30 minutes and was stopped (section 6). The cause is open. The workflow's diagnostics
  are in place: the run counter every 60 seconds, "frozen since" or "still moving" on a timeout,
  and the inputs uploaded. A diagnostic re-run on this pull request's branch is recorded in pull
  request #129, not on this page. The plan's longer run (10M runs or 30 minutes per target) has
  not been run either.
- **The stage's comment about `HOME`** (`dev/stage-install.sh:229-232`) says that with `HOME`
  unset or empty, Node takes the home folder from the user database. Only an unset `HOME` does
  that. An empty one stops the server at its `HOME` check. Comment only (the re-review's N1,
  parked).
- **Two pages quote old message texts**: `docs/install.md:289` (`dash scale (config.local.json)`,
  now `dash scale (the settings file)`) and `docs/development.md:258` (the old engine-path note).
  This is the re-review's N2, parked.
- **The cable-state test that skips inside Homebrew's sandbox** (section 5).
- **The watch agent 0.16.0 has never run in the VM** (decision 8): its Update, its `--selftest`
  output and its warnings for the removed keys are unproven.
- **The engine has changed since the last car session.** Since `v0.15.0`, 37 files under
  `ediabasd/src/` outside `testing/` changed (`git diff --shortstat 99cc0ad 5ff4a0f --
  ediabasd/src ':!ediabasd/src/testing'`), mostly the review follow-ups (#115, #118, #122) and
  comment rewording in plan 11; `gate/src/rule.zig`, `policy/policy.json` and
  `policy/telegrams.json` are unchanged. The engine review, which read the diffs and the source
  and built or ran nothing, found nothing that changes what is sent or when. It found one change
  in whether a send happens: B31 refuses every send when a link sits at the recording's name
  (section 10). No step of this plan or the follow-ups ran at the car.
- **Linux**: the suites pass on Linux x86_64 in CI and in a container, the Zig suites on Linux
  aarch64 in a Docker container at the desk ([m3-results.md](m3-results.md)); the aarch64 tarball
  leg of `release.yml` has never run; no Linux machine has been on a cable.
- **The release itself**: the version bump, the tag, pushing `vm-backend-final`, publishing the
  draft release and setting the formula's `url` and `sha256` are the owner's, one at a time
  (decision 6).

## 15. The owner's decisions of 2026-12-14

Put to the owner as a list with a recommendation each, after this page was merged; his answer was
"all as recommended, release on the desk evidence". So each line below is the recommendation he
took, not a wording of his own.

- **Decision 1, the version:** 0.16.0.
- **Decision 2, the .NET reference:** kept until DS2 is done. The follow-ups that hang on it (N5,
  N6, N7 of the triage) stay as they are.
- **Decision 3, the tap:** `Formula/` in this repository, tapped by its URL. No second repository.
- **Decision 4, the skill evals:** documents, run at the desk.
- **Decision 5, the hits in the public history:** left. Nothing is rewritten. What weighed: the
  owner's user name in the old paths is the first name that is on every commit; the two `IDENT`
  recordings hold no VIN and no serial number that is not blank; a rewrite breaks every tag, the
  published release assets and the pull requests' links, and does not reach a clone already made.
  `mac-mcp/test/data/fa.trc` stays in the tree.
- **Decision 8, the agent in the VM:** updated when the owner next wants the watch side. Nothing
  waits for it.
- **Decision 9, Linux in the release:** the two tarballs and the install section stay, each
  saying that no cable has been run on Linux. With it, so that a tag is not the aarch64 build's
  first run: CI's "Release build" gets a leg on `ubuntu-24.04-arm` (recommended to him as a manual
  trigger on `release.yml`; built as a CI leg instead, which runs on every change and leaves
  `release.yml` run by a tag only).
- **The release workflow's trust in the tag:** `dev/check-release-tag.sh` also refuses a tag
  whose commit is not on `main`. That CI and `./release.sh` passed on the commit stays the order
  at the desk; nothing checks it.
- **The engine pin of an installed bridge:** left unpinned.
- **The `kline` command-line tool:** stays in every install, as `docs/safety.md` describes it.
- **The licence wording:** GPL-3.0-only for `gate/` as for the rest.
- **The release on the desk evidence:** 0.16.0 is released without a car session on its build.
  The last car session is trip F, on 0.15.0's engine; what has changed in the engine since is in
  section 14 ("The engine has changed since the last car session"), and the README's notes for
  0.16.0 say so. Each outward step (the tag, publishing the draft, the formula's follow-up
  commit) is still done on his word at the time (decision 6).

Checked at the desk the same day, before these were put to him: the owner's checkout updated to
`20a2078` with `dev/update-mac.sh` (the engine built in ReleaseSafe after its tests and pinned;
the MCP server's 2,374 tests), and `bridge_health` from that build with the cable absent: 19
tools, `ediabasd-zig`, the pin matching, the frame gate's list and job policy 8 the same on both
sides, no `WARNING` line.

## 16. The release of 0.16.0 (2026-12-14)

Done by Claude on the owner's word of the day ("you do these remaining steps": the merge, the
release run, the tag, the draft's check and its publishing). Times are UTC.

| Step | What happened |
|---|---|
| Pull request #130 | Merged as `c1f6306` with all eleven checks passed, among them "Release build (Linux aarch64)", new in it. CI on `main` at `c1f6306` passed too (run 49272053576) |
| `./release.sh`, first run | In a clean worktree at `c1f6306`. **Stopped** at "the dev suite's skipped count is not its pin": 1 skipped, pinned 0. `dev/test/mcp-session.test.ts` needs ediabasd's replay build and the fixture SGBDs, which CI builds first and `release.sh` did not; the earlier runs on this page passed in a worktree that already held them. Every suite before it had passed |
| `./release.sh`, second run | After `(cd ediabasd && zig build replay fixtures -Drequire_test_ecu=true)`, CI's own line, with the tree checked clean at `c1f6306`. Exit 0, "Release 0.16.0 built and tested": kline 166/169 (3 skipped), gate 14/14, ediabasd 1063/1074 (11 skipped), the reference's 1261, 55 and 236, coverage 136, census 89, the MCP server 2373 passed and 1 skipped, the dev tools 790 passed; each skipped count as pinned. The staged server: 19 tools, `ediabasd-zig 0.16.0`, the gate's list and job policy 8 the same on both sides |
| The tag | `v0.16.0`, annotated, on `c1f6306`, pushed from that worktree (its pre-push suites passed) |
| `release.yml` | Run 49277477262: all four jobs passed, the aarch64 tarball among them, and made the draft |
| The draft, checked | Every asset against `SHA256SUMS`. The source archive has the SHA-256 of the desk build's (`b0759a2d…9af245`) and its tree is `git archive` of the tag (483 files). Both tarballs' listings pass `dev/stage-install.sh --check-list`, and each holds `VERSION` 0.16.0. Both `.skill` files hold the same files as the desk build's (their zip bytes differ) |
| Published | 11:43, as the latest release, its notes the README's "What changed in 0.16.0" with links made absolute to the tag. The archive downloaded from its public URL has the same SHA-256 |

Assets: `bimmer-bridge-0.16.0.tar.gz`, `bimmer-bridge-0.16.0-linux-x86_64.tar.gz`,
`bimmer-bridge-0.16.0-linux-aarch64.tar.gz`, `bimmer-bridge.skill`, `bmw-standard-tools.skill`,
`SHA256SUMS`.

Since then, in the pull request that adds this section: the formula's `sha256` is the archive's,
and `release.sh` builds the replay engine and the fixtures before the dev suite.

Not done, and not part of this release: no `brew install` or `brew tap` has been run by anyone
against the published formula (CI's "Homebrew formula" job installs a copy from the commit's own
archive); the tag `vm-backend-final` (`99cc0ad`) is still local only; the skills on claude.ai and
the agent in the VM are as they were; nothing of 0.16.0 has run at the car.
