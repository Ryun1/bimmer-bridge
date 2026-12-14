# Native engine M4: publish, one backend

Plan: [publish](../superpowers/plans/2026-12-05-publish.md) (plan 11, the roadmap's
[P11](../superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md#p11-publish-m4)). The
plan removes the VM backend from the bridge, makes the Zig `ediabasd` the only engine the MCP
server starts, and adds what a release without the VM needs: CI for one backend, pinned skip
counts, a `release.sh` that runs every suite and stages an installed layout, a Homebrew formula,
Linux tarballs from a tag, and the docs and skills for one backend.

**Where it stands (2026-12-14).** Tasks 1 to 12 and task 13's check are on `main`; this write-up is task 13's last part. No release has been made from it:
`VERSION` is still `0.15.0`, no tag was pushed, and the formula's `url` and `sha256` are
placeholders until a release exists. Release 0.15.0 (`v0.15.0`, commit `99cc0ad`) is the last with
the VM backend; the local tag `vm-backend-final` marks the same commit and has not been pushed.
Nothing in this plan talked to a car, opened a device or ran anything in the VM.

Every number below comes from a file or a command named beside it: the plan's ledger and task
reports (the controller's workspace, not tracked in the repository), `git` on this repository, or the
`./release.sh` run of section 9. Where a number was asked for and is in none of them, it says
"not recorded" and where it was looked for.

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
| #123 | 2026-12-14 | `a5f9903` | task 8: CI for one backend, the skip pins, the golden rewrite check, the release build from the source archive; the fix for the incident of section 10 |
| #125 | 2026-12-14 | `ee18159` | task 10: the installed layout and `release.sh` |
| #126 | 2026-12-14 | `78ed0f8` | task 11: the formula, the tarballs, `release.yml`, `NOTICE.md` |
| #127 | 2026-12-14 | `93a80dd` | task 12: the docs, the skills, the README and the support table |
| #128 | 2026-12-14 | `5ff4a0f` | the follow-up "messages and minors" (the flash check before every take-back message, texts and small fixes from task 12's reviews) |

Merged in the same window but not plan 11: the review follow-ups #114 (docs), #115 (engine
tests), #117 (dev tools), #118 (engine hygiene), #119 and #124 (MCP server), #122 (the
cable-holder lookup in `health`). They change engine source (section 12).

`git diff --shortstat 99cc0ad 5ff4a0f`, all of the above together: 399 files changed, 17,577
insertions, 33,550 deletions, in 138 commits that are not merges.

## 2. The inventory as removed

The plan's "Removed whole" table, measured at `99cc0ad` with `git ls-tree` and `wc -l` (task 1
measured the same and got the same numbers). Every file in every row is absent at `5ff4a0f`.

| Row | Files | Lines | Plan said | Task | Commit |
|---|---|---|---|---|---|
| `vm-agent/EdiabasAgent/Ediabas/Api32.cs`, `EdiabasRunner.cs`, `TraceFiles.cs`, `EdiabasEndpoints.cs` | 4 | 1,289 | 4 / 1,289 | 6 | `5861140` |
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
  reference accepts (a ruling, section 12). Its copy drops `LogRootWarnings` and the bind-address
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
| `dev`, `core`, `native`, `ediabasd-net`, `coverage`, `census`, the agent, `vm-watch` | 0 | 0 | |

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

Not recorded: any result of `fuzz.yml` on GitHub since it merged. Looked for in the ledger, the
reports, the archive of the follow-up ledgers and `docs/`; reading the Actions history needs
`gh`, which this write-up did not run.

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
| `libexec/bimmer-bridge/mac-mcp/` | `package.json`, `dist/` (the built server) and `node_modules/` (91 production packages, `.bin`, `.package-lock.json`, and a `.vitest-cache` folder: see below) |
| `libexec/bimmer-bridge/policy/` | `policy.json`, `telegrams.json`, `deny-reasons.json` |
| `libexec/bimmer-bridge/VERSION` | `0.15.0` |
| `share/bimmer-bridge/` | `config.local.example.json`; `skills/bimmer-bridge.skill`, `skills/bmw-standard-tools.skill` |
| `share/doc/bimmer-bridge/` | `LICENSE`, `NOTICE.md`, `README.md` |

3,882 files, 35 MB (`libexec` 33 MB, `bin` 2.0 MB, `share` 148 KB), from `find` and `du` on
`release/stage`; a `find` there found no `.dll`, `.prg` or `.grp` file. (`make-tarball.sh` holds
a tarball's listing to the list of what a release must not hold, `dev/stage-install.sh
--check-list`.) Found here:
`release.sh` stages after it has run the MCP server's tests in the same checkout, and the stage
copies `node_modules/.vitest-cache` (vitest's cache of that run) into
`libexec/bimmer-bridge/mac-mcp/node_modules/`. It is a test cache in an installed tree; what it
holds was not examined. The formula and `make-tarball.sh` build from an unpacked archive and run no
vitest, so they should not hold it; not checked here, and not changed (open, section 13).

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
aarch64 leg has never run.

## 8. The history scan

`dev/check-public-tree.sh --history`, run once on 2026-12-14 at `5ff4a0f`, over every blob
reachable from any ref of this clone (69 refs, local branches and the stash included) and every
path any commit held. Exit 1, 19 hit lines. Every commit named below is reachable from
`origin/main`: the repository is public, so each hit is a disclosure that has already happened.
Nothing was rewritten, no ref, tag or stash was touched, and no value is quoted here.

| Rule | Lines | Path | Added in | What it is |
|---|---|---|---|---|
| bmw-file | 1 | `dev/coverage-vm/Api32Coverage.cs` | `6146056`, 2026-11-22 | C# source of this repo's coverage runner, named after `api32.dll`. Not a BMW file: a false positive of the name rule. Removed from the tree in task 5 |
| bmw-file | 1 | `vm-agent/EdiabasAgent/Ediabas/Api32.cs` | `de1ce35`, 2026-11-21 | C# source of the agent's wrapper around `api32.dll`. Not a BMW file: a false positive. Removed in task 6 |
| recording | 2 | `dev/fixtures/battery/…-D_MOTOR-IDENT.json` and `…-E60-IDENT_FUNKTIONAL.json` | `562ec58`, 2026-11-23 | Two recorded `IDENT` answers from the owner's car (the engine module, and the functional `IDENT` through `E60`): identification results (part, hardware and software numbers, supplier, manufacture date, coding, diagnosis and variant indexes; the engine module's also has an `ID_EWS_SS` field). The VIN rule reports no hit in them, nor anywhere in the history. Removed from the tree in task 5 (`87f25a3`, 2026-12-13). Known before the scan; the owner's decision 5 |
| owner-path | 6 | `docs/plan-review-fixes.md` | `0990239`, 2026-11-22 | The owner's macOS user name, in paths to the owner's home folder. The file moved to `docs/history/` the same day (`789653a`), where the rule does not look |
| owner-path | 1 | `docs/plan-review-fixes.md` (line 248) | `0990239`, 2026-11-22 | A Windows example path whose user part is the placeholder word "name": a false positive |
| owner-path | 8 | `vm-agent/EdiabasAgent.Tests/LogServiceTests.cs` (two lines, in four versions) | `fcb86bd`, `42a4c70` (2026-11-21); `4bdf771`, `4d8bbf5` (2026-11-22) | The owner's user name in Windows test paths. Replaced by `user` in `fb8c6a4` (2026-11-22) |

By rule: bmw-file 2, recording 2, owner-path 15 (19 lines). By kind: 3 false positives (two
file names, one placeholder path); 14 lines that carry the owner's user name, in two files; 2
files that hold identification data from the owner's car. No hit under the vin, local-config or
local-doc rules.

Known and not found by any rule: `mac-mcp/test/data/fa.trc` (265 bytes, added `656881f`,
2026-12-02, in the tree today) is the owner's real vehicle order as NCS Expert wrote it, with no
VIN in it; `mac-mcp/test/faTrc.test.ts` parses it as the owner's. It is a `.trc`, which no rule
reads as a recording. It is unchanged here. The other four files in `mac-mcp/test/data/` are from
the owner's sessions of 2026-12-02 and pass the index check (no VIN-shaped run, no identification
key). The owner's user name is also in five files under `docs/research/` and
`docs/superpowers/` today, which the rule leaves out by design.

What to do about the history, rewrite it or leave it and rotate what can be rotated, is the
owner's decision 5 (section 11). Nothing here can be rotated: a user name, two modules' part
numbers and a vehicle order are not secrets that expire.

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

## 10. What went wrong while building this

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
  resolves `<scratch>/.git` before any write. Both tests that make repositories use it; the
  controller's rule R13 makes it the only way a test may run `git init`, `config`, `add` or
  `commit`.
- `.githooks/pre-push` unsets `$(git rev-parse --local-env-vars)` before any suite.

The controller then pushed through the hook and checked that the shared config's checksum, `HEAD`
and the tracked-file count were unchanged. Sources: the ledger's entries of 00:50 and 01:20 on
2026-12-14; `dev/test/tempRepo.ts`; `.githooks/pre-push`.

**Found by CI, not by the suites run locally:**

- PR #116: a .NET test of the agent (`ScreenTermsV4Tests.RecordedDescribeFixtures_FlipExactlyThese`)
  read `dev/fixtures/`, which task 5 had deleted; the pre-push hook runs no .NET suite. The test
  went with its data (a ruling). After that, every task that deleted files ran CI's .NET suites
  too.
- PR #123: the golden `.gz` files differ in bytes on the runner though their text is the same,
  so the golden rewrite check compares unpacked text (a ruling); the "Release build (Linux)" job
  dropped `/usr/bin` with its filter for `dotnet`; a deploy-server test read the log before the
  handler wrote it (a test race, fixed in the test).
- PR #126: Homebrew's build sandbox refuses a chmod one `kline` test needs (section 5).

## 11. The owner's decisions

The plan's "Decisions for Ryan", each with its state today. "Decided" only where a file records
the owner's word.

| | Decision | State |
|---|---|---|
| 1 | The version of the first release without the VM backend | **Open.** `VERSION` stays `0.15.0` (ruling R2); the docs say "the next release" |
| 2 | Keep or retire the .NET reference | **Open.** Built as proposed (kept, under `engine/`), by the controller's ruling R1 |
| 3 | Where the tap lives | **Open.** Built as proposed (`Formula/` in this repo), by R1; `docs/install.md` and the README say the tap is not decided |
| 4 | The skill evals | **Open.** Built as proposed (documents, run at the desk), by R1 |
| 5 | A hit in the public history | **Open.** Section 8 lists the hits; nothing was rewritten |
| 6 | Everything outward (tags, the release, the formula, the public tree) | **Decided 2026-12-07:** Claude does each outward step, each on the owner's word at the time (the plan's decision 6; the roadmap, "Decisions of 2026-12-07"). None has been asked for yet |
| 7 | Where the watch side lives | **Decided 2026-12-07** for `vm-watch/`: in this repo, outside the release inputs (plan 8's decision 4; the roadmap, "Decisions of 2026-12-07"). That `vm-agent/`, `vm-setup/` and `dev/serve.py` stay with it is the plan's main line, built by R1 |
| 8 | When the agent in the VM is updated | **Open.** The 0.16.0 agent has never run; nothing needs the update |
| 9 | Linux in the release with no cable run there | **Open** (the roadmap, "Decisions of 2026-12-11"). Built as proposed by R1: Linux CI and release-build checks, two tarballs and an install section, each saying no cable has been run on Linux |

## 12. Rulings made while building (for the owner to confirm or overturn)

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
  path only); the docs say so. If wrong: an installed bridge runs an unpinned engine (section 13).
- `release.yml` uses no third-party action; `ci.yml` and `fuzz.yml` pin `mlugg/setup-zig` to a
  full SHA. If wrong: nothing.
- The `kline` cable-state test skips when Homebrew's sandbox refuses its chmod. If wrong: one
  test does not run in a Homebrew build (it runs everywhere else).
- The `kline` command-line tool is documented as outside the safety layers, not changed. If
  wrong: a cable test that writes to the port outside the gate ships in every install (section 13).
- A source install ends by staging into a prefix, so all three ways of installing share the
  launcher. If wrong: one section of `docs/install.md`.
- The check for a running flash or coding comes before every instruction to take the cable back
  from the VM, in both skills, the docs and the server's messages. If wrong: longer messages.
- `vm-watch/README.md`'s false lines were fixed though the plan limited it to links. If wrong:
  nothing.
- Task 12's doc-and-code mismatches, its reviews' minors and task 11's three minors went into one
  follow-up (PR #128); the two engine texts pinned by golden files were left (section 13). If
  wrong: two texts stay as they are.

From the follow-ups' ledger (the review follow-ups merged in the same window): the engine-source
group (#118) was built under the owner's goal of 2026-12-13, with no change to bytes on the wire,
timing, retries or the order of cable calls; a missing or relative `HOME` stops the MCP server at
start unless every path it would derive is set; `EDIABAS_LOCAL_CONFIG` was accepted as a new
setting (#119). If wrong: a revert of one pull request each.

## 13. Open for the owner

- **Decisions 1, 2, 3, 4, 5, 8 and 9** (section 11).
- **Whether installed bridges get an engine pin.** An install shows "Engine pin: not pinned" in
  `bridge_health`; only `dev/update-mac.sh` pins, and only the checkout's build.
- **`mac-mcp/test/data/fa.trc`**, the owner's vehicle order, public since 2026-12-02 (section 8):
  keep it, or swap it for a made-up order (the history keeps it either way).
- **The `kline` command-line tool** ships in every install and is outside the gate by design:
  `probe` toggles the line settings and DTR and holds a 25 ms break, `loopback` (only with
  `--bench`) writes bytes. The MCP server never runs it. `docs/safety.md` says so.
- **The licence wording** of `gate/README.md` and `NOTICE.md`.
- **Two engine texts pinned by golden files**: "the agent config" in the engine's refusal texts,
  and `cable_not_found` texts that mention the VM. Changing them rewrites `dev/golden/`
  (follow-up PR #128 left them).
- **The cable-state test that skips inside Homebrew's sandbox** (section 5).
- **The watch agent 0.16.0 has never run in the VM** (decision 8): its Update, its `--selftest`
  output and its warnings for the removed keys are unproven.
- **The engine has changed since the last car session.** Since `v0.15.0`, 37 files under
  `ediabasd/src/` outside `testing/` changed (`git diff --shortstat 99cc0ad 5ff4a0f`), mostly the
  review follow-ups (#115, #118, #122) and comment rewording in plan 11; `gate/src/rule.zig`,
  `policy/policy.json` and `policy/telegrams.json` are unchanged. No step of this plan or the
  follow-ups ran at the car.
- **A vitest cache in `release.sh`'s stage** (section 7): the stage should leave out
  `node_modules/.vitest-cache`, or `release.sh` should clear it before staging.
- **Linux**: the suites pass on Linux x86_64 in CI and in a container, the Zig suites on Linux
  aarch64 in a Docker container at the desk ([m3-results.md](m3-results.md)); the aarch64 tarball
  leg of `release.yml` has never run; no Linux machine has been on a cable.
- **The release itself**: the version bump, the tag, pushing `vm-backend-final`, publishing the
  draft release and setting the formula's `url` and `sha256` are the owner's, one at a time
  (decision 6).
