# Zig Job Service (P4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Plan 5 of the roadmap is two files. This is the first: phase P4, tasks 1 to 15. The second is [the desk-gate plan](2026-12-05-zig-desk-gate.md): phase P5, tasks 16 to 20. Task numbers run on across the two files, so "task N" means one thing in both; a task from 16 to 20 named here is the desk-gate plan's.

**Goal:** The Zig `ediabasd` answers `job` and `jobs` as the .NET engine does: the same refusals, the same screen, the same result sets, the same errors, the same latch. Every job this plan runs is on a recording; the desk-gate plan then proves the engine on every corpus and through the MCP server. The installed binary can open the real cable from this plan's task 15 on; nothing in this plan plugs it into a car.

**Architecture:** A new `ediabasd/src/service/` ports the part of `EdiabasService` a native request goes through (`service.zig`: items, batch, time budget, timeout, cancel, the 10 s grace) over a `Runner` seam, and the part of `NativeEdiabasApi` under it (`engine_runner.zig`: an offline and a live interpreter engine, group variants, a worker thread, the cable's reason, the latch). The front reaches a cable only through a `Cable` value it is given: a recording in tests and in the dev binary `ediabasd-replay`, the device in `service/device.zig`, which is written last and is the only file that names libkline's device open. The .NET engine is the reference throughout: two new golden files hold its answers (one with a scripted engine and a fixed clock, one through its whole front on fixture SGBDs and recordings), and `dev/engine-diff.ts` asks both engines' replay builds the same `job` requests about the owner's files.

**Tech Stack:** Zig 0.16 (`ediabasd/`, calling `kline/`'s Zig module), C# on .NET 10 for the reference side (`engine/ediabasd-net`, `vm-agent/EdiabasAgent.Tests`, `dev/coverage.Tests`, a new `dev/ediabasd-replay`), TypeScript on Node 24 (`dev/engine-diff*.ts`, `mac-mcp/src`).

**Spec:** [docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md](../specs/2026-12-04-native-engine-remaining-roadmap.md), phase P4 (P5 is the desk-gate plan's), the anti-goals, risks 2 and 4, "Amendments from the P1 plan" (H7) and "Follow-ups the P1 reviews left for later plans: Plan 5". It builds on [the jobs-and-outside plan](2026-12-05-zig-interpreter-jobs-outside.md) (plan 3: `interp.engine.Engine`, `results.Set`, `clock.Clock`, the fixtures) and [the BMW-FAST link plan](2026-12-05-zig-bmw-fast-link.md) (plan 4: `link.live.Live`, `Opener`, `testing/replay.zig`, the structure tests). The contract the answers must keep is [docs/api.md, "`ediabasd` stdio"](../../api.md#ediabasd-stdio-native-engine).

## Amended by rulings (tasks 1 to 13, recorded 2026-12-07)

The rulings below were made while tasks 1 to 13 were built; where a task's text below differs, the
ruling holds. The full ledger is untracked; the follow-ups it defers to tasks 14 to 20 are below.

- **P5-R16** (task 7): the service holds a maker of screen sources (`job_screen.Sources`) and asks it
  for a `Source` once per request, in that request's arena, not one `Options.source` for every
  request.
- **P5-R19** (tasks 8, 9): `latch.fromRefusal` takes a plain struct declared in `latch.zig` (the
  reference's own shape), not a session type; task 9 converts a session's refusal into it.
- **P5-R21 b** (task 12): on a replay build the Mac server refuses every engine-asking tool unless
  `EDIABAS_DATA_DIR`, `EDIABAS_HISTORY_FILE` and `EDIABAS_AUDIT_LOG` are all set and `capturesDir`
  is inside the data folder: three variables, not two (lines amended below, and the table of names
  later plans use).
- **P5-R23 b, P5-R38, P5-R39** (task 13): engine-diff's screen judges the .NET side "did not start"
  by the wide set and the Zig side only by the five `REFUSALS`; a Zig answer identical to the .NET
  not-started answer (durations stripped) is `same`; a row both engines answer from a latch
  already set is `latched`, not compared, and never exits 0.
- **P5-R36** (task 10): for `job` and `jobs` both engines refuse every ill-formed UTF-8 line; off
  the job path the reference answers where the Zig front refuses (D63). A named P5-R14 b case may
  differ in `error.message`, `details.description` and `details.matched` only (widened by P5-R44).
- **P5-R41** (final review): a job `sgbd.zig` flags `screen_differs` is refused whatever is pinned,
  with a message that offers no approval (D61). The fuller fix is the owner's decision at task 14.
- **P5-R42** (final review): engine-diff's `screen` compares each engine's recording lines as
  `jobs` does.
- **P5-R43** (final review): a job thread that cannot start publishes SYS-0000 and runs nothing; an
  `ENDE` that cannot start is skipped, the latch read and the close still done (D68).
- **P5-R44** (final fix wave): that refusal's details carry `screenDiffers: true` (the reference
  never sends it), and mac-mcp words it without an approval; a named flagged case may also differ
  in `details.screenDiffers`.

### Follow-ups for tasks 14 to 20

Written here from the rulings and review ledger of tasks 1 to 13, which are not tracked. Each is
for the task named, or for Ryan.

- Task 14 (the owner's screen):
  - Tally the jobs `sgbd.zig` flags (`screen_differs`) on the owner's files (P5-R14 f), then
    decide the fuller fix of D61: the screen reads a flagged job's description as EdiabasLib does,
    so a pin of it holds (P5-R41). Until then a flagged job never runs through the job service.
  - The four `zig_refuses_more` rows of `fix_shapes.prg` (D61) are expected; the screen tally
    splits `same` by what was compared, and an empty-folder run compares where jobs stopped, not
    results (`dev/README.md`, engine-diff).
  - Build the .NET replay build in a worktree: it also rebuilds the installed .NET engine's
    default binary (`dev/README.md`, the replay builds).
- Task 15 (the device opener, after the supervised trip, PROG-R1):
  - `_JOBCOMMENTS` after an `INITIALISIERUNG` that trapped: the .NET engine answers from its
    cached descriptions, the Zig engine fails it; a proposed difference to write (P5-R30).
  - The lower-case `jobcomment:` key (P5-R30).
  - The device close under `handle_lock`.
- Task 18: `mcp-desk.ts` matches `REPLAY_WARNING` at line start (P5-R21).
- Task 20: the missing audit line for an `ENDE` refusal (P5-R11 c); Ryan's decisions on D60 to
  D68, with P5-F7 to P5-F9 among them.
- The .NET engine still follows links where the Zig engine refuses them.
- For Ryan: `std.json.Scanner` (P5-R6); the C# lone surrogate (P5-R7, D64); the Linux regular-file
  check (P5-R10); a screen that follows `uses` (P5-R11 a); `describe` against the run-time screen
  (P5-R14, D61); libkline's 1,024-byte buffer.
- A replay build refuses every engine-asking tool unless `EDIABAS_DATA_DIR`,
  `EDIABAS_HISTORY_FILE` and `EDIABAS_AUDIT_LOG` are all set and `capturesDir` is inside the data
  folder (P5-R21 b, widened in task 12): three variables, not the two some plans still name.

## What this plan changes in the roadmap

Found while reading the .NET service, the binding, the Zig front and plans 3, 4 and 6 to 11. Task 19 records these in the roadmap's amendments.

- **P4's table lists what a VM request goes through too.** A native request never meets the queue wait (`WaitedTooLong`, `EdiabasService.cs:1362`: the front passes no `queuedMs`), a client that has gone (`Front.cs` passes `CancellationToken.None`), the BMW-tool conflict check (`NoConflicts`) or a DLL that fails to load. None of the four is ported. `not_run` has two reasons natively: an earlier job that did not stop, and the request's time budget.
- **The gate's identity is a build-time fact in Zig.** `kline/` is a linked module, so "could not be asked" cannot happen. The refusal stays (`telegram_check_unavailable`, `gate_mismatch`): it fires when the `policy/telegrams.json` built into `ediabasd` is not the one built into its libkline.
- **The Zig screen needs no job, but a group still needs the car.** The .NET engine reads a description by running `_JOBCOMMENTS`, which resolves a group at the car when no variant is cached. The Zig engine reads the file; for a group with no cached variant the runner resolves it at the car first (the same telegrams, under the same timeout), stores it, and the screen then reads the variant's file.
- **The screen's own read still passes the policy.** `AgentJob` (`EdiabasService.cs`, above `Execute`) evaluates `_JOBCOMMENTS` and `_ARGUMENTS` with the job name as argument before each read. The Zig service makes the same two evaluations before it reads the file, so a policy that refuses them refuses the job on both engines.
- **`_ARGUMENTS`, `_RESULTS`, `_TABLES` and `_TABLE` as a client's `job`** are allowed by the policy and answer `ediabas_error` (`SYS-0008`) on the Zig engine: plan 3 ported three virtual jobs (decision D). The Mac server sends none of them (no file under `mac-mcp/src` names one). It is a stated difference; Ryan decides in task 20 whether it stays.
- **H7 becomes two golden files, not one.** `dev/golden/service-cases.json` is the roadmap's H7 (timeouts, batch rules, the screen's messages, result shaping) with a scripted engine and a fixed clock on both sides. It cannot show what the real engines do, so `dev/golden/job-cases.json` holds the .NET engine's whole answers, through `Front.Handle`, to requests on fixture SGBDs and hand-written recordings: the latch, group variants, cable reasons, argument bytes.
- **The follow-up on undeliverable request cases is decided: every case is used twice.** Each case's body goes to the parser as bytes, and is spliced into a stdio line as `params`. The golden file holds what the .NET stdio front answers for the line (for ten cases that is the line-level `bad_request`, or what the front says next), and the Zig stdio front must answer the same.
- **The replay source is a config key only the dev binaries read**: `"replay"` (a recording, or a folder of them, one per open) and `"replayStrict"`. Both installed engines refuse an unknown key today (`config: unknown key`, exit 78), so a config that names a recording stops an installed engine. The child's environment is a fixed list (`CHILD_ENV_KEYS`, `mac-mcp/src/nativeClient.ts:86`), so an environment variable could not carry it anyway. This is plan 6's assumption A3 as written.
- **The .NET engine needs three small seams for its replay build**: `NativeConfig.Load` takes a list of extra keys, `Cli.Run` takes a host factory, and `EdiabasdHost` takes the cable's `health` state. `Program.Main` passes none of them.
- **"First telegrams" for the sweep's and census's job lists do not exist at the service level.** A lenient replay does not record a send it could not match (`kline/src/session.zig`, `test "a mismatched call is not written to a recording of the replay"`), so an empty replay leaves no telegram behind. Those jobs' first frames are rows of corpus d (plan 4's `gate-screen --rows`, both engines). P5 checks that every sweep and census job has a row in both files and that the rows are equal, and compares the service's answers to the same jobs through `engine-diff`.
- **The sweep and the census may not walk their lists on an empty replay.** Both read the battery voltage as they go and stop below `battery.sweepStopBelowVolts` (`mac-mcp/src/carLoop.ts`), and nothing answers on an empty replay. Through the MCP server each is called once on each engine, to show that both behave the same way (task 18 measures which way); the lists themselves go through `engine-diff`.
- **Plans 3 and 4 gain four members** this plan needs and they did not produce: `interp.engine.Engine.sgbdName`, and `link.live.Live.onRefused`, `cancel` and `latency` (task 9).
- **The write-up is part 6 of `docs/native/m3-results.md`.** The roadmap says "part 2"; parts 2 to 5 are the harness, the interpreter core, plan 3 and plan 4.
- **A replay build's reads must not reach the owner's store.** `mac-mcp/src/config.ts` keeps a replay agent's reads out of `last-reads.json` only on the VM backend. On native the Mac server now refuses every `ediabas_*` tool on a replay build unless `EDIABAS_DATA_DIR`, `EDIABAS_HISTORY_FILE` and `EDIABAS_AUDIT_LOG` are all set and `capturesDir` is inside the data folder (amended, P5-R21 b) (task 12). The roadmap asks only for a warning.

## Names later plans depend on

| What | Value |
|---|---|
| Engine name in `health` | `ediabasd-zig` (unchanged), from the installed binary and from its replay build |
| Installed binary | `ediabasd/zig-out/bin/ediabasd`, built by `(cd ediabasd && zig build -Doptimize=ReleaseSafe)` |
| CLI | `ediabasd job ECU JOB [--args A] [--results R] [--timeout N] [--config PATH]`; exit 0 ok, 1 error response, 2 usage, 3 stuck, 78 config error |
| Config keys | `ecuPath`, `port`, `jobTimeoutSeconds`, `maxJobTimeoutSeconds`, `reviewedJobs`, `traceDir`, `recordDir`, `latencyMs`: unchanged, strict JSON |
| State directory | `latch.json`, `variants.json`, `audit.log`, shared with the .NET engine; audit origin `zig-stdio` or `zig-cli` |
| Zig replay build | `ediabasd/zig-out/dev/ediabasd-replay`, built by `(cd ediabasd && zig build replay)`; never installed by the default step |
| .NET replay build | `dev/ediabasd-replay/bin/Release/net10.0/ediabasd-replay`, built by `$D build -c Release dev/ediabasd-replay` |
| Replay config keys (replay builds only) | `"replay": "<recording file, or folder with one recording per open in name order>"` (required), `"replayStrict": true` (optional) |
| A replay build's `health` | the installed engine's `engine` name, `"cable": { "state": "replay", "port": <the source>, "latency": null, "holders": [] }` |
| The Mac server's line in `bridge_health` | starts `WARNING: this engine is a replay build` |
| `health` keys | whatever `main` holds when this plan starts; this plan adds none and removes none. If plan 8's task 3 has landed, `stateDir`, `traceDir` and `recordDir` stay, from both replay builds too |

## Global Constraints

- Nothing in this plan talks to a car or opens a device. No task runs `ediabasd job` or `jobs` of an installed binary, the `kline` CLI against a device, or any `bimmer-bridge` MCP tool of the owner's server. Never `ssh ediabas-vm`. Every job in this plan runs on a recording: in a test, in `ediabasd-replay`, or through an MCP server this plan starts itself with a replay build and its own state and data directories. Plan 6's task 7 makes the first open of the real cable, with nothing plugged in.
- **Anti-goal 1, tested.** No commit lets the Zig engine open a device without writing the latch, checking the gate's identity and checking for other holders. Until task 15, plan 4's `test "no source file names libkline's device open"` stays as it is. Task 15 replaces it with tests that hold the open to one file whose only constructor takes all three, and that file arrives in the same commit as the installed binary's first `job`.
- **Anti-goal 2, tested.** No replay switch in an installed binary: plan 4's `test "outside link/, interp/, dev/ and testing/, no source file holds the word replay"` stays and covers `service/`, `cli.zig` and `config.zig`, comments included (write "a recording"). The compiled `ediabasd` exits 78 on a config holding `replay`; so does the .NET `ediabasd`. `main.zig` names nothing under `dev/` or `testing/`.
- **Anti-goal 3, tested.** The Zig engine starts no job the .NET screen would have refused: every case of `service-cases.json` compares the list of jobs that were started, every case of `job-cases.json` the answers and the number of times the cable was opened, and task 14 is a gate over every job of every file in the owner's folder. A row where the Zig engine starts a job the .NET engine refused stops the plan.
- The port is 1:1 from `vm-agent/EdiabasAgent.Core/EdiabasService.cs`, `ResultShaping.cs`, `RequestParsing.cs`, `EdiabasErrorMap.cs` and `engine/ediabasd-net/*.cs`, messages included. Every function's doc comment names what it ports. A message is copied from the C# source, never retyped from this plan: the golden files hold them and decide.
- **One defect is not ported.** At `1af14ae`, where this plan's line references were read, `NativeEdiabasApi.Dispose` returned early while the worker thread was alive (`NativeEdiabasApi.cs:130`), and `Run` publishes its state just before the thread exits (`:404`), so a dispose in that window skipped `ENDE`, the latch check and the cable close. The reference was fixed the same day (`154ebf4`, PR #64: `Dispose` tests the state and joins the worker), which is the rule here: in Zig "the job finished" means the worker has been joined, never that a state reads ready (task 9, with its test). That fix added 12 lines to `NativeEdiabasApi.cs`, so this plan's line references into that file after `:63` are up to 12 low.
- `kline/` and `gate/` are not modified. `third_party/ediabaslib` stays unmodified at its pinned commit.
- No BMW file enters the repo (`dev/check-no-bmw-files.sh` before every commit). No recording made at the car, no result of one, no VIN and no per-file fact from the owner's Ecu folder enters the repo, a commit message or a pull request: only totals. Fixture SGBDs and hand-written recordings use this plan's own job names and the telegrams `link-cases.json` already uses.
- Zig conventions of `ediabasd/`: typed JSON through wrappers that require a string token where a string is meant; `io: std.Io` passed from the caller; no `unreachable`, failing `@intCast` or unchecked slice on anything derived from a request, a config, a state file or a result; wrapping arithmetic written explicitly. Time and sleep go through `interp/clock.zig`; tests use `clock.Fixed` and never sleep.
- `service/`, `front.zig`, `cli.zig`, `latch.zig` and `health.zig` name libkline's session types only through `link.obd` (`link.obd.Reason`, `link.obd.RefusalInfo`, `link.obd.OpenResult`), so plan 4's D1 test keeps its meaning. `service/device.zig` is the one addition to that test's allowed files (task 15).
- The C# result is the reference for every golden file. A golden file's `given` is written by hand; its `expect` only by its .NET test under `BIMMER_WRITE_FIXTURES=1`. Golden files hold no path, clock reading, process id or duration.
- A pinned count in a test is changed only together with a written reason. Where this plan says "measured in task N", the builder measures it on the .NET side first and pins it on both.
- Zig is `/opt/homebrew/bin/zig` (0.16). .NET is `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec` with `/opt/homebrew/opt/dotnet@10/bin/dotnet` (called `$D` below).
- Two pull requests from two branches, each in a worktree: `native/zig-7-job-service` off `main` after plan 4 has merged (tasks 1 to 15, P4), then `native/zig-8-desk-gate` off `main` after that has merged (tasks 16 to 20, P5). Commit messages: a component, a colon, a plain sentence. Commit after each task; never `git add -A` (name the files).
- Suite commands, used by every task's last step:

```sh
(cd kline && zig build test --summary all)
(cd gate && zig build test --summary all)
(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
$D test engine/EdiabasLib.Native.Tests && $D test engine/ediabasd-net.Tests && $D test vm-agent/EdiabasAgent.Tests && $D test dev/coverage.Tests && $D test dev/census.Tests
(cd mac-mcp && npx vitest run && npm run test:dev)
dev/check-no-bmw-files.sh
```

## Review Focus

Inputs the roadmap implies but does not spell out, most likely first. Each has its test in the task named.

1. **A refusal that the answer does not show**: the gate refuses a frame in a job that then runs out of time, in `ENDE` after the last job answered `ok`, in a job the SGBD's own error handling masks, or in a job that never stops. The latch file exists before the response is written in every one, and the next request is refused. Task 9, `test "a refusal latches at the refusal: the file is there while the job is still running"` and `test "a refusal during ENDE latches with job ENDE, and the cable is closed"`; task 10, `test "stdio: a job that does not stop is answered, any refusal is latched, and run returns 3"`.
2. **State files another process changed or damaged**: `latch.json` removed by `ediabasd unlatch` between two requests, unreadable, a directory; `variants.json` damaged, naming a group twice, or with a stale `.grp` hash; a state directory that cannot be written. An unreadable latch is a latch; a variant cache that cannot be read is empty; a failed write is a warning and the job goes on (the latch then holds in memory). Task 8, `test "set: a file that cannot be read is neither overwritten nor taken as the first refusal; the process stays latched"` and `test "store: a cache that cannot be written is a warning; lookup still answers from the file"`.
3. **A batch that goes wrong in the middle**: an item whose job never stops (the rest are `not_run`, no `ENDE`), an item that uses up the request's budget, a frame refusal in item 2 of 5 (the whole request fails), twenty items of which every one is refused by name (the cable is never opened). Task 7, the `service-cases.json` cases named `batch: …`, and `test "a batch whose every item is refused never asks the runner for anything"`.
4. **A dev tool pointed at the wrong engine**: `engine-diff` given an installed binary, a replay build started with no `replay` key, the Mac server on a replay build with the owner's store. No job request is sent to an engine whose `health` does not say `replay`; a replay build without a source does not start; the store is not written. Task 13, `it("sends no job to an engine whose health does not say replay")`; task 11, `test "ediabasd-replay: a config without replay is a config error"`; task 12, `it("refuses every ediabas_* tool on a replay build that would write the owner's store")`.
5. **Arguments that are not plain ASCII**: an `args` text with characters above U+007F reaches the job as Windows-1252 bytes, one byte a character, with `?` for a character Windows-1252 lacks (`NativeEdiabasApi.cs:347`); an empty and an absent `args` are the same empty byte string. Plan 8's vehicle-order decode depends on it. Task 1, `test "argBytes: every argBytes case of request-cases.json"`; task 9, `test "a job sees its args as Windows-1252 bytes"`.

---

## File structure

```
vm-agent/EdiabasAgent.Tests/RequestCasesTests.cs      65,536 accepted; each case's stdio answer; argBytes      (task 1)
dev/golden/request-cases.json                         regenerated                                              (task 1)
ediabasd/src/service/request.zig                      RequestParsing: parseJob, parseJobs, argBytes            (task 1)
ediabasd/src/win1252.zig                              encode                                                   (task 1)
ediabasd/src/service/error_map.zig                    EdiabasErrorMap and the reserved codes                   (task 2)
engine/ediabasd-net/NativeConfig.cs, Cli.cs,
       EdiabasdHost.cs, Front.cs                      the three seams of the replay build                      (task 3)
dev/ediabasd-replay/EdiabasdReplay.csproj, Program.cs the .NET replay build                                    (task 3)
ediabasd/src/testing/fixtures.zig                     fix_job.prg, fix_job2.prg, fix_ende.prg, fix_group.grp   (task 4)
dev/coverage.Tests/JobCasesTests.cs                   writes and checks job-cases.json                         (task 4)
dev/golden/job-cases.json                             new: the .NET front's answers on fixtures and recordings (task 4)
vm-agent/EdiabasAgent.Tests/ServiceCasesTests.cs      writes and checks service-cases.json                     (task 5)
dev/golden/service-cases.json                         new: H7's shaping, screen, timeout and batch cases       (task 5)
ediabasd/src/service/shaping.zig                      ResultShaping.ReadAll                                    (task 6)
ediabasd/src/service/job_screen.zig                   ScreenJob, CheckPin, ScreenArguments and their messages  (task 6)
ediabasd/src/service/runner.zig                       the Runner seam                                          (task 7)
ediabasd/src/service/service.zig                      RunJob, RunJobs, RunItem, Execute, BreakAndSettle        (task 7)
ediabasd/src/testing/scripted_runner.zig              a Runner and a screen source driven by a case's script   (task 7)
ediabasd/src/latch.zig                                Latch: current, set; fromRefusal; failure                (task 8)
ediabasd/src/variants.zig                             store                                                    (task 8)
ediabasd/src/interp/engine.zig                        sgbdName                                                 (task 9)
ediabasd/src/link/obd.zig                             the Reason and RefusalInfo aliases                       (task 8)
ediabasd/src/link/live.zig                            onRefused, cancel, latency                               (task 9)
ediabasd/src/service/cable.zig                        the Cable a front is given                               (task 9)
ediabasd/src/service/engine_runner.zig                NativeEdiabasApi: two engines, groups, the worker        (task 9)
ediabasd/src/front.zig, stdio.zig, health.zig         job and jobs; the raw params; exit 3; the cable in health (task 10)
ediabasd/src/testing/job_cases.zig                    runs job-cases.json through the front                    (task 10)
ediabasd/src/cli.zig                                  main.zig's run, with a Setup                             (task 11)
ediabasd/src/main.zig                                 a thin root                                              (tasks 11, 15)
ediabasd/src/config.zig                               loadWith: extra keys for a dev build                     (task 11)
ediabasd/src/dev/replay_cable.zig, replay_main.zig    ediabasd-replay                                          (task 11)
ediabasd/build.zig                                    the service's golden files; the replay step              (tasks 1 to 11)
mac-mcp/src/format.ts, server.ts, config.ts           the replay warning; no owner's store on a replay build   (task 12)
dev/engine-diff-lib.ts, dev/engine-diff.ts            job and jobs, to replay builds only                      (task 13)
ediabasd/src/service/device.zig                       the device opener: latch, gate identity, holders, then the open (task 15)
ediabasd/src/root.zig                                 the service modules; the structure tests                 (tasks 1 to 15)
dev/README.md, docs/tools.md, ediabasd/README.md, docs/api.md   what each task changes of them                 (tasks 11, 12, 13, 15)
```

## What is ported, and what judges it

| Roadmap row (P4) | Reference | Zig | Judged by |
|---|---|---|---|
| Request parsing, timeout clamp | `RequestParsing.cs:33`, `:48`; `EdiabasService.EffectiveTimeout` `:197` | `service/request.zig`, `service.zig` | `request-cases.json` (task 1); `service-cases.json` `timeout: …` |
| Latch first; gate identity | `Front.cs:146`, `:147`, `:238`, `:242`; `EdiabasdHost.CheckGate` `:197` | `front.zig` | task 10's tests; `job-cases.json` `latched: …` |
| Policy verdict; Ecu file exists | `EdiabasService.RunItem` `:779` | `service.zig` | `service-cases.json` |
| Run-time screen, pin, argument screen | `ScreenJob` `:864`, `CheckPin`, `ScreenArguments` | `service/job_screen.zig` | `service-cases.json` `screen: …`; `job-cases.json`; task 14 |
| Group variants | `NativeEdiabasApi.Job` `:232`, `Run` `:328`; `VariantCache.cs` | `engine_runner.zig`, `variants.zig` | `job-cases.json` `group: …` |
| Cable-holder check | `EdiabasdHost.CableBusy` `:168`; `NativeEdiabasApi.cs:279` | `engine_runner.zig`, `cable.zig`, `device.zig` | tasks 9 and 15 |
| Cable per request | `NativeEdiabasApi.Live` `:210`, `DisposeLive` `:144`; `LiveCable.cs` | `engine_runner.zig`, `device.zig` | `job-cases.json` `expect.opens`; corpus e through the service (task 16) |
| Worker, timeout, cancel, grace, exit 3 | `Execute` `:1074`, `BreakAndSettle` `:1176`; `StdioServer.cs:38` | `service.zig`, `engine_runner.zig`, `stdio.zig` | `service-cases.json` `timeout: …`, `stuck: …`; tasks 9, 10 |
| Result shaping | `ResultShaping.cs`; `NativeEdiabasApi.ResultFormat` | `service/shaping.zig` | `service-cases.json` `shaping`; `job-cases.json` `results: …` |
| Error mapping, 9001 to 9008, cable reason | `EdiabasErrorMap.cs`; `MapCableReason` `:430` | `service/error_map.zig`, `engine_runner.zig` | `error-cases.json` (412 cases); `job-cases.json` `cable: …` |
| `frame_refused`, the latch's four writes | `RefusalLatch.cs`; `LatchIfRefused` `:175`, `:183`; `Live` `:210` | `latch.zig`, `engine_runner.zig`, `stdio.zig` | `job-cases.json` `refused: …`; Review Focus 1 |
| Batch rules; audit lines; CLI `job` | `RunJobs` `:270`, `RunBatch` `:759`; `Front.cs` (the two `audit.Write` calls); `Cli.cs:103` | `service.zig`, `front.zig`, `cli.zig` | `service-cases.json` `batch: …`; `job-cases.json` `expect.audit`; task 11 |

Pins this plan starts from, as counted on 2026-12-05: `request-cases.json` has 46 cases; `error-cases.json` has 412 (codes 0 to 400 and 9000 to 9010); the job policy is version 7 with 23 exact names and one pattern, `^STATUS_[A-Z0-9_]+$`, the only verdict that asks for the screen (`JobPolicy.cs:340`); `EdiabasService.PollIntervalMs` is 50, `BreakGraceMs` 10,000 and `MaxBatchItems` 20 (`:59` to `:61`); the Zig front answers `no_interpreter` at `ediabasd/src/front.zig:186` and `ediabasd job` is a usage error at `ediabasd/src/main.zig:113`; the session job lists hold 1, 20 and 2 jobs (`dev/m2/session-b.json`, `session-c.json`, `session-d-warm.json`).

---

# Tasks 1 to 15. Branch `native/zig-7-job-service`

### Task 1: Request parsing and argument bytes

**Files:**
- Modify: `vm-agent/EdiabasAgent.Tests/RequestCasesTests.cs`, `dev/golden/request-cases.json`
- Create: `engine/ediabasd-net.Tests/StdioCasesTests.cs`, `dev/golden/stdio-cases.json`
- Create: `ediabasd/src/service/request.zig`
- Modify: `ediabasd/src/win1252.zig`, `ediabasd/src/root.zig`, `ediabasd/build.zig` (anonymous imports `request_cases`, `stdio_cases`)

**Interfaces:**
- Consumes: `RequestParsing.ParseJob`, `ParseJobs` (`vm-agent/EdiabasAgent.Core/RequestParsing.cs:33`, `:48`), `Win1252.Encoding` (`Win1252.cs:12`, replacement `?`), `StdioServer`, `EdiabasdHost(config, liveCable, latch, gateIdentity, cableHolders)`; `describe.Failure`; `win1252.decodeByte`; `policy/win1252-cases.json`.
- Produces:

```zig
// service/request.zig
pub const max_body_bytes = 64 * 1024;      // RequestParsing.MaxBodyBytes
pub const max_batch_items = 20;            // EdiabasService.MaxBatchItems
pub const JobRequest = struct { ecu: []const u8, job: []const u8, args: ?[]const u8 = null, results: ?[]const u8 = null };
pub const JobBody = struct { request: JobRequest, timeout_seconds: ?i32 };
pub const JobsBody = struct { items: []const JobRequest, timeout_seconds: ?i32 };
pub fn Parsed(comptime T: type) type { return union(enum) { ok: T, bad: describe.Failure }; }
/// RequestParsing.ParseJob, over the body's bytes as they arrived.
pub fn parseJob(arena: Allocator, body: []const u8) Allocator.Error!Parsed(JobBody);
pub fn parseJobs(arena: Allocator, body: []const u8) Allocator.Error!Parsed(JobsBody);
/// Win1252.Encoding.GetBytes(args): one byte a UTF-16 unit, '?' for a unit Windows-1252 lacks.
pub fn argBytes(arena: Allocator, args: []const u8) Allocator.Error![]u8;

// win1252.zig
pub fn encode(cp: u21) ?u8;                // the byte decodeByte gives cp for; null when there is none
```

`request-cases.json` gains one case and one list; `stdio-cases.json` is new:

```json
{ "name": "job: 64 KiB exactly", "method": "job", "given": { "body": "<65,536 bytes: {\"ecu\":\"A\",\"job\":\"B\",\"args\":\"xxx…\"}>" }, "expect": { "ok": { … } } }
"argBytes": [ { "args": "1;A\u0081ÿ€", "hex": "313B4181FF80" } ]
```
```json
{ "comment": "…", "cases": [ { "name": "job: Job_BadRequests: trailing comma", "line": "{\"id\":7,\"method\":\"job\",\"params\":{\"ecu\":\"A\",\"job\":\"B\",}}", "expect": { "id": null, "ok": false, "code": "bad_request", "message": "…" } } ] }
```

`argBytes` givens, by hand: `""`, `"1;2"`, `"1;A\u0081ÿ€"`, `"äöüß"`, `"Ā"`, `"\u0080"`, `"a\u0000b"`, `"😀"` (one character, two UTF-16 units), and a 400-character text of `ÿ`. A `stdio-cases.json` line is `{"id":7,"method":"<method>","params":<the case's body, as its bytes>}`; a case whose body holds a line end or is not valid UTF-8 has `bodyHex` in place of `line`. Two more are built by padding `args`: a line of exactly 65,536 bytes and one of 65,537.

- [ ] **Step 1: Write the failing .NET tests.** `RequestCasesTests`: `Names` gains `"job: 64 KiB exactly"` after `"job: Body_InvalidUtf8_Bom_TooLarge: 64 KiB + 1"` (47 names); add

```csharp
[Fact] public void A_body_of_exactly_64_KiB_is_parsed()                 // the case's body is 65,536 bytes and its expect is ok
[Fact] public void ArgBytes_are_what_Win1252_gives()                    // hex of Win1252.Encoding.GetBytes(args), upper case; under BIMMER_WRITE_FIXTURES=1 writes hex
```

`StdioCasesTests` (a `StdioServer` over an `EdiabasdHost` whose Ecu folder is an empty temp folder, whose latch is a `MemoryLatch`, and whose `liveCable` and `cableHolders` throw if called):

```csharp
[Fact] public void Fixture_is_what_the_stdio_front_answers()            // one line in, one line out, per case; writes expect under BIMMER_WRITE_FIXTURES=1
[Fact] public void Every_request_case_has_a_stdio_case()                // the names of request-cases.json, plus "line: 65,536 bytes" and "line: 65,537 bytes"
[Fact] public void No_case_reached_the_cable()                          // the two factories were never called
[Fact] public void A_line_of_65_537_bytes_is_refused_and_one_of_65_536_is_read()
```

- [ ] **Step 2: Write the golden files.** `BIMMER_WRITE_FIXTURES=1 $D test vm-agent/EdiabasAgent.Tests --filter RequestCasesTests && BIMMER_WRITE_FIXTURES=1 $D test engine/ediabasd-net.Tests --filter StdioCasesTests`, then both without the variable. Read the diff: `given` untouched; ten or so cases of `stdio-cases.json` answer the line-level `bad_request` (count them and pin the count in `Every_request_case_has_a_stdio_case`).
- [ ] **Step 3: Write the failing Zig tests** in `request.zig` and `win1252.zig`:

```zig
test "request-cases.json reads: 47 cases and the argBytes list" {}
test "parseJob and parseJobs: every case gives its ok, or its code, message and details.parameter" {}
test "a body of exactly 65,536 bytes is parsed; 65,537 is 'The body is larger than 64 KB.'" {}        // the P1 follow-up
test "a body is judged as bytes: a byte-order mark, invalid UTF-8 and an empty body each get their own message" {}
test "argBytes: every argBytes case of request-cases.json" {}                                          // Review Focus 5
test "encode is decodeByte's inverse for every byte of win1252-cases.json" {}
```

- [ ] **Step 4: Run; expect failures.** `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)`: the six fail to compile.
- [ ] **Step 5: Implement.** `parseJob` works on the raw bytes with `std.json.Scanner`, as `variants.zig` and `latch.zig` do, so that a key given twice, a key in another case and the nesting limit `ParseDocument` sets are seen (a `std.json.Value` has already lost the first). The stdio cases are run by task 10, when the front has a `job`.
- [ ] **Step 6: Run; expect the six to pass. Suite and commit.** `git add vm-agent/EdiabasAgent.Tests/RequestCasesTests.cs engine/ediabasd-net.Tests/StdioCasesTests.cs dev/golden/request-cases.json dev/golden/stdio-cases.json ediabasd/src/service/request.zig ediabasd/src/win1252.zig ediabasd/src/root.zig ediabasd/build.zig`; message `service: job and jobs request parsing and argument bytes, held to the reference's cases`.

### Task 2: The error map

**Files:**
- Create: `ediabasd/src/service/error_map.zig`
- Modify: `ediabasd/src/root.zig`, `ediabasd/build.zig` (anonymous import `error_cases`)

**Interfaces:**
- Consumes: `dev/golden/error-cases.json` (`{ code, text, expect: { status, code, message, details: { errorCode, errorText } } }`, 412 cases); `audit.status`; `describe.Failure`.
- Produces:

```zig
// service/error_map.zig
/// NativeErrorCodes (EdiabasErrorMap.cs): codes EDIABAS never gives, for what libkline or the engine reports.
pub const native = struct {
    pub const no_device = 9001;  pub const locked = 9002;        pub const not_ftdi = 9003;        pub const permission = 9004;
    pub const gate_refused = 9005; pub const needs_car = 9006;   pub const echo_mismatch = 9007;   pub const variant_changed = 9008;
};
pub const EngineError = struct { code: u32, text: []const u8 };
/// EdiabasErrorMap.Failure(code, text).
pub fn failure(arena: Allocator, e: EngineError) Allocator.Error!describe.Failure;
```

- [ ] **Step 1: Write the failing tests.**

```zig
test "error-cases.json reads: 412 cases, codes 0 to 400 and 9000 to 9010" {}
test "failure: every case gives its code, message and details" {}
test "every case's status is audit.status of its code" {}
test "a text with a quote, a line end and a character outside ASCII is carried into message and details unchanged" {}
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement** from `EdiabasErrorMap.cs`: the table, then the two message forms (`"{Message} (EDIABAS error {code}: {text})"`, else `"EDIABAS reported error {code}: {text}"`).
- [ ] **Step 4: Run; expect the four to pass. Suite and commit.** `git add ediabasd/src/service/error_map.zig ediabasd/src/root.zig ediabasd/build.zig`; message `service: the EDIABAS error map and the reserved codes, held to error-cases.json`.

### Task 3: The .NET replay build

The reference side of P5's dev binaries comes first, because task 4's golden file is written through it and task 13 compares against it.

**Files:**
- Modify: `engine/ediabasd-net/NativeConfig.cs`, `engine/ediabasd-net/Cli.cs`, `engine/ediabasd-net/EdiabasdHost.cs`, `engine/ediabasd-net/Front.cs`
- Create: `dev/ediabasd-replay/EdiabasdReplay.csproj`, `dev/ediabasd-replay/Program.cs`
- Test: `engine/ediabasd-net.Tests/NativeConfigTests.cs`, `CliTests.cs`, `FrontTests.cs`; `dev/coverage.Tests/ReplayBuildTests.cs` (new; `Coverage.Tests.csproj` gains project references to `engine/ediabasd-net/Ediabasd.csproj` and `dev/ediabasd-replay/EdiabasdReplay.csproj`)

**Interfaces:**
- Consumes: `LiveCable.Replay(string recordingPath)` (`LiveCable.cs:41`), `KlineTransport.Replay`, `KlineTransport.ReplayMismatch`, `ReplayRemaining`; plan 4's strict option on `KlineTransport` (whatever `coverage run --strict-replay` uses).
- Produces:

```csharp
// NativeConfig.cs
public IReadOnlyDictionary<string, JsonElement> Dev { get; }   // the extra keys that were present
public static (NativeConfig? Config, IReadOnlyList<string> Errors) Load(string? path, IReadOnlyDictionary<string, string?> env, IReadOnlyList<string>? devKeys = null);
// Cli.cs
public static int Run(string[] args, TextReader input, TextWriter output, TextWriter error, IReadOnlyDictionary<string, string?> env,
    IReadOnlyList<string>? devKeys = null, Func<NativeConfig, EdiabasdHost>? makeHost = null);
// EdiabasdHost.cs: a sixth optional constructor parameter
Func<CableHealth>? cableHealth = null      // when set, health's cable is this and libkline is not asked about a device
```

`dev/ediabasd-replay/Program.cs`: `Cli.Run(args, stdin, stdout, stderr, env, ["replay", "replayStrict"], MakeHost)`. `MakeHost` fails with `config: this is a replay build; "replay" is required` (exit 78) when the key is absent, not a string, or names nothing that exists. A file: every open replays it from its first event. A folder: the opens take its `*.jsonl` files in ordinal name order, one each; an open past the last fails as `NoDevice`. An empty folder therefore answers every open with `NoDevice`: task 14 uses that. `recordDir` records the replay session, as `coverage run --record` does. When a replayed session closes it writes to stderr `ediabasd: recording: <libkline's mismatch text>` if the session mismatched and, under `replayStrict`, `ediabasd: recording: <n> events left in <file name>` if events were left. `cableHealth` is `new CableHealth("replay", <the source path>, null, [])`, and `cableHolders` answers none. The assembly is named `ediabasd-replay`.

- [ ] **Step 1: Write the failing tests.**

```csharp
// NativeConfigTests
[Fact] public void A_dev_key_is_an_unknown_key_unless_it_is_asked_for()           // "replay" with devKeys null: config: unknown key "replay" (keys: …)
[Fact] public void A_dev_key_that_is_asked_for_is_returned_and_not_validated()    // Dev["replay"] holds the element; Keys in the message is unchanged
// CliTests
[Fact] public void The_installed_engine_refuses_a_config_that_names_a_recording() // Cli.Run without devKeys: exit 78, the unknown-key line on stderr
[Fact] public void Program_passes_no_dev_key_and_no_host_factory()                // Program.cs's text: one call of Cli.Run, five arguments
// FrontTests
[Fact] public void Health_gives_the_hosts_own_cable_when_it_has_one()             // state "replay", port the source, holders []
// ReplayBuildTests (in-process: EdiabasdReplay.Program's MakeHost and Cli.Run)
[Fact] public void A_config_without_replay_is_a_config_error()
[Fact] public void Health_says_replay_and_the_installed_engines_name()            // "ediabasd-net", cable.state "replay"
[Fact] public void A_folder_gives_one_recording_per_open_and_then_no_device()     // two requests on a folder of one: ok, then cable_not_found
[Fact] public void An_empty_folder_answers_every_open_with_no_device()
[Fact] public void A_mismatch_is_said_on_stderr_when_the_session_closes()
[Fact] public void Only_LiveCable_cs_and_the_replay_build_name_LiveCable_Replay()  // a scan of engine/ediabasd-net/*.cs and dev/ediabasd-replay/*.cs
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement.** `Program.Main` of `engine/ediabasd-net` is not touched.
- [ ] **Step 4: Run; expect the eleven to pass. Build the binary:** `$D build -c Release dev/ediabasd-replay`; `dev/ediabasd-replay/bin/Release/net10.0/ediabasd-replay health --config <a config with "replay": an empty temp folder>` prints `"state": "replay"`.
- [ ] **Step 5: Suite and commit.** `git add engine/ediabasd-net/NativeConfig.cs engine/ediabasd-net/Cli.cs engine/ediabasd-net/EdiabasdHost.cs engine/ediabasd-net/Front.cs engine/ediabasd-net.Tests/NativeConfigTests.cs engine/ediabasd-net.Tests/CliTests.cs engine/ediabasd-net.Tests/FrontTests.cs dev/ediabasd-replay dev/coverage.Tests/ReplayBuildTests.cs dev/coverage.Tests/Coverage.Tests.csproj`; message `engine: a replay build of the reference, apart from the installed binary`.

### Task 4: The job fixtures and the reference's answers to them

**Files:**
- Modify: `ediabasd/src/testing/fixtures.zig` (four files more)
- Create: `dev/coverage.Tests/JobCasesTests.cs`, `dev/golden/job-cases.json`
- Modify: `dev/golden/README.md`

**Interfaces:**
- Consumes: `sgbd_builder`, `best_asm` (as `fix_core.prg` and plan 4's `fix_gate.prg` are built); `Golden.FixtureEcu()`, `Golden.Check` (`dev/coverage.Tests/GoldenTests.cs`); `Front.Handle`, `EdiabasdHost`, `RefusalLatch`, `VariantCache`, `AuditLog`; a recording written from a list of events with `t_us` 0, as `LinkCasesTests.JsonLines` writes one (`engine/EdiabasLib.Native.Tests/LinkCasesTests.cs:172`; it is private there: copy it).
- Produces: the fixtures in `zig-out/fixtures/Ecu`, and `dev/golden/job-cases.json`:

```json
{ "comment": "…",
  "cases": [ {
    "name": "refused: a frame the gate refuses fails the job and latches",
    "given": { "config": { "reviewedJobs": [], "jobTimeoutSeconds": 30, "maxJobTimeoutSeconds": 60 },
               "variants": null, "latch": null, "holders": null,
               "recordings": [ [ { "op": "open", "v": 2 }, … ] ],
               "requests": [ { "method": "job", "params": { "ecu": "FIX_JOB", "job": "STATUS_VERBOTEN" } } ] },
    "expect": { "responses": [ { "ok": false, "error": { "code": "frame_refused", "message": "…", "details": { … } } } ],
                "audit": [ "job 403 frame_refused FIX_JOB STATUS_VERBOTEN -" ],
                "latch": { "ecu": "FIX_JOB", "job": "STATUS_VERBOTEN", "what": "send", "reason": "…", "concept": "010F", "frame": "…", "frameLength": … },
                "variants": null, "opens": 1 } } ] }
```

`given.recordings` is one recording per open, in order; an open past the list fails as `NoDevice`. `given.variants` and `given.latch` are the state files' contents before the first request (`"unreadable"` for a latch file that is not JSON); `given.holders` is the sentence a holder check answers, or null. `expect.responses` are the front's answers with every `durationMs` removed. `expect.opens` is how many times the cable factory was called. `expect.audit` is each audit line's method, status, error code, ECU, job and rule. `expect.latch` omits `at`.

The fixtures (job names pass policy 7: `^STATUS_[A-Z0-9_]+$` and no denied substring or token):

| File | Jobs |
|---|---|
| `fix_job.prg` | `INITIALISIERUNG` (`DONE` 1), `ENDE`; `STATUS_TYPEN` (one result of each type `B W D C I L R S Y` and of `Q` and `LL` if `best_asm` can produce them, a name given twice, a real that is NaN and one that is infinite, `JOB_STATUS` `OKAY`); `STATUS_ZWEI` (two sets, `JOB_STATUS` only in the second); `STATUS_ARGS` (one described argument; returns its argument bytes as the binary result `ARGS`); `STATUS_ARGS_TERM` (an argument whose comment holds `loeschen`); `STATUS_ARGS_STUMM` (reads an argument, describes none); `STATUS_OHNE_TEXT` (no job comment); `STATUS_TERM` (job comment holds `schreiben`); `STATUS_FEHLER` (ends in an error the SGBD raises itself: `eerr`, or whatever `best_asm` offers); `STATUS_ENDLOS` (a jump to itself); `STATUS_LESEN_TEL` (sets BMW-FAST, sends `82 12 F1 1A 80`, returns the answer as `ANTWORT`); `STATUS_VERBOTEN` (sets BMW-FAST, sends `83 12 F1 14 FF FF`); `IDENT` (as `STATUS_LESEN_TEL`: an exact name, so not screened) |
| `fix_job2.prg` | `INITIALISIERUNG`, `STATUS_TYPEN` with another job comment, `IDENT` |
| `fix_ende.prg` | `INITIALISIERUNG` that sets BMW-FAST; `STATUS_TYPEN`; `ENDE` that sends `83 12 F1 14 FF FF` |
| `fix_group.grp` | `IDENTIFIKATION`: sets BMW-FAST, sends `82 12 F1 1A 80`, and gives `VARIANTE` `FIX_JOB` when the answer's last data byte is `01`, `FIX_JOB2` when it is `02`, none otherwise |

Every job that is meant to pass the screen has the job comment `Status lesen`. The two telegrams are `policy/telegram-cases.json`'s `ReadECUIdentification` (allowed; `link-cases.json` has its answer) and `ClearDiagnosticInformation` (refused, reason `service`). The refused one is never answered by any recording: the gate stops it before the line.

The cases, by name (the builder adds any that a failing Zig test shows is missing, never removes one):

- `results: every type`, `results: two sets, the status from the second`, `results: a results filter` (`results: "JOB_STATUS"`).
- `args: bytes above 7F reach the job` is not a front case (policy 7 refuses them by shape): see task 9. Here: `args: plain` (`STATUS_ARGS` with `1;2`, `ARGS` `313B32`), `args: refused by shape` (`"ÿ"`: `job_not_allowed`, `shape.args`, nothing started).
- `screen: a term in the description`, `screen: no description`, `screen: a term in an argument's comment`, `screen: arguments that are not described`, `screen: a pin that matches`, `screen: a pin for another text`, `screen: a job the file does not hold` (`STATUS_FEHLT`), `screen: an exact name is not screened` (`IDENT`).
- `error: the SGBD raises`, `error: a job the file does not hold, by exact name` (`FS_LESEN`), `error: no such file` (`NO_FILE`: `ecu_not_found`), `error: _ARGUMENTS as a job`, `error: _JOBS as a job`.
- `cable: none` (no recording: `cable_not_found`, 9001), `cable: held by another process` (`given.holders` set: `cable_in_use`, `opens` 0), `cable: an empty recording` (the send has no answer), `cable: answered` (`STATUS_LESEN_TEL` with its answer).
- `refused: a frame the gate refuses fails the job and latches`, `refused: in a batch, the whole request fails and nothing more starts`, `refused: during ENDE` (`fix_ende.prg`: the job's answer is `ok`, the latch holds job `ENDE`), `latched: every job is refused, before its params are read` (`given.latch` set; the request's params are `[]`), `latched: an unreadable latch file`, `latched: describe and health still answer`.
- `group: no cached variant, resolved at the car and stored`, `group: a cached variant that the car confirms`, `group: variant_changed, and the same call again` (two requests; `expect.variants` holds the new variant), `group: a stale .grp hash is a miss`, `group: IDENTIFIKATION gives no variant`, `group: an exact name on a group` (`IDENT`: not screened, resolved, stored).
- `batch: three items, one refused by name, one open and one ENDE`, `batch: 20 items`, `timeout: STATUS_ENDLOS with timeoutSeconds 1` (real time: one second; `job_timeout`, then `ENDE`, `opens` as the reference gives).

- [ ] **Step 1: Write the failing fixture tests** in `fixtures.zig` (as its existing tests): `test "fix_job.prg, fix_job2.prg, fix_ende.prg and fix_group.grp read back: the job names, the comments and the argument rows"`, and `test "fix_job.prg's job names are allowed by the built-in policy, and STATUS_ jobs ask for the screen"`. Run; expect failures. Build the four; run; expect both to pass. `(cd ediabasd && zig build fixtures)`.
- [ ] **Step 2: Write `JobCasesTests`.**

```csharp
[Fact] public void Fixture_is_what_the_engine_gives()                  // Golden.Check; a fresh host, state folder and audit log per case
[Fact] public void Every_case_name_is_unique_and_the_named_cases_are_there()   // the list above
[Fact] public void No_case_holds_a_path_a_time_or_a_duration()         // no "/", no "durationMs", no "at" in expect
[Fact] public void A_refusal_is_latched_before_its_response_is_returned()      // the three refused: cases: the latch file's write time is not after Handle returned
[Fact] public void A_request_that_is_refused_opens_nothing()           // job_not_allowed, job_needs_review, frame_refused while latched: opens is 0
```

- [ ] **Step 3: Write the golden file and read it.** `BIMMER_WRITE_FIXTURES=1 $D test dev/coverage.Tests --filter JobCasesTests`, then without the variable. Read every `expect` against `docs/api.md`: a case whose answer surprises is a finding for the write-up (task 20), not something to edit. Note which `error:` answer `_ARGUMENTS as a job` gets: the Zig engine's will differ (task 10).
- [ ] **Step 4: `dev/golden/README.md`**: `job-cases.json`, `stdio-cases.json` and the rule that the four fixtures are rebuilt with `zig build fixtures -Dfixtures_untested=true` before the golden file is rewritten.
- [ ] **Step 5: Suite and commit.** `git add ediabasd/src/testing/fixtures.zig dev/coverage.Tests/JobCasesTests.cs dev/golden/job-cases.json dev/golden/README.md`; message `golden: the reference's answers to job requests on fixture SGBDs and recordings`.

### Task 5: H7's remaining cases, with a scripted engine

**Files:**
- Create: `vm-agent/EdiabasAgent.Tests/ServiceCasesTests.cs`, `dev/golden/service-cases.json`
- Modify: `dev/golden/README.md`

**Interfaces:**
- Consumes: `EdiabasService` (its constructor as `EdiabasdHost.cs:42` calls it), `FakeEdiabasApi`, `FakeJob` and the fake clock and Ecu folder of `vm-agent/EdiabasAgent.Tests/Fakes.cs`; `NoConflicts`; `CommentScreen`, `ApprovalList`; `ResultShaping.ReadAll`; `ApiJson.Options`.
- Produces: `dev/golden/service-cases.json`:

```json
{ "comment": "…",
  "shaping": [ { "name": "every format", "given": { "sets": [ [ { "name": "VARIANTE", "format": "text", "value": "X" } ], [ { "name": "A", "format": "word", "value": 5 } ] ] },
                 "expect": { "variant": "X", "jobStatus": null, "systemResults": { "VARIANTE": "X" }, "sets": [ { "A": 5 } ] } } ],
  "cases": [ {
    "name": "timeout: a job still busy at its limit is broken off and answered job_timeout",
    "given": { "jobTimeoutSeconds": 30, "maxJobTimeoutSeconds": 60, "reviewedJobs": [], "ecus": [ "E1" ],
               "method": "job", "request": { "ecu": "E1", "job": "IDENT", "timeoutSeconds": 2 },
               "script": { "E1 IDENT": { "busyMs": null, "stopsAfterBreakMs": 100, "error": null, "sets": [] } } },
    "expect": { "response": { … }, "started": [ "E1 IDENT" ], "breaks": 1, "ended": true, "stuck": false,
                "audit": { "ecu": "E1", "job": "IDENT", "rule": null, "items": [] } } } ] }
```

`format` is `char`, `byte`, `integer`, `word`, `long`, `dword`, `real`, `text`, `binary` or `none` (a result whose format cannot be read); a real's `value` is a number, or `"NaN"`, `"Infinity"`, `"-Infinity"`; a binary's is hex. A script entry is keyed `ECU JOB`: `busyMs` is how long the job stays busy on the fixed clock (null: until broken off), `stopsAfterBreakMs` how long after the break it stops (null: never), `error` an `{ code, text }` or null, `sets` as in `shaping`, with set 0 first; `description` (lines, or null for none) and `arguments` (`[ { name, comment } ]`, null for none, `"error"` for a read that fails) say what the screen reads for that job. On the .NET side `description` and `arguments` are what the fake's `_JOBCOMMENTS` and `_ARGUMENTS` return; a job with no script entry does not exist in the file. The clock advances only by the service's own 50 ms sleeps, so `durationMs` is a fixed number and stays in `expect.response`. `started` holds every `Job` call whose name does not start with `_`; `breaks` counts `Break`; `ended` is whether `End` was called; `stuck` is the service's stuck flag.

The cases, by name:

- `shaping`: `every format`, `no variant and no status`, `the status of the first set that has one` (set 0 first), `a name given twice keeps the first`, `a real that is not finite is null`, `binary is upper-case hex`, `a result with no format`, `results that cannot be read` (`ediabas_error`, `resultsUnread`), `an empty set`.
- `timeout:` `the default`, `clamped to the maximum`, `a request for less`, `a job still busy at its limit is broken off and answered job_timeout`, `the message names the request's limit when the budget ran out first`, `a job that ends in the same poll as its limit`.
- `stuck:` `a job that does not stop after the break: 10 s later the request is answered, nothing is ended, and the service is stuck`, `in a batch: the rest are not_run with the earlier-job message`, `the screen's own group read never stops`.
- `batch:` `per-item verdicts in order, one begin and one end`, `every item refused: the engine is never asked`, `1 item`, `20 items`, `the budget runs out: the rest are not_run with the limit message`, `a hanging second item ends at the budget`, `a frame refusal in item 2 of 5 fails the whole request and starts nothing more`, `an EDIABAS error in one item does not stop the next`.
- `screen:` `passes`, `a term`, `two terms, in the policy's order`, `no description`, `a blank description`, `ignored words`, `a pin that matches skips the description screen only`, `a pin for another text names the new hash`, `a pinned job with no description now`, `an argument's name holds a term`, `an argument's comment holds a term`, `arguments that are not described`, `the argument read fails with an EDIABAS error`, `empty args are not screened`, `an exact name is not screened`, `a job the file does not hold`, `a frame refusal while the group is resolved for the screen fails the whole request`.
- `refusal:` `by name`, `by argument shape before the deny list`, `no such ECU: nothing is begun`, `a policy that did not load`.
- `error:` `an EDIABAS error is mapped`, `code 9005 fails a single job as frame_refused`, `code 9008 is variant_changed`.

- [ ] **Step 1: Write `ServiceCasesTests`.**

```csharp
[Fact] public void Fixture_is_what_the_service_gives()                 // writes expect under BIMMER_WRITE_FIXTURES=1
[Fact] public void Shaping_is_what_ReadAll_gives()
[Fact] public void Every_case_name_is_unique_and_the_named_cases_are_there()
[Fact] public void Started_never_holds_a_job_the_response_refused()
[Fact] public void A_stuck_case_never_ends_and_every_other_case_ends_once_or_never_begins()
```

- [ ] **Step 2: Write the golden file and read it.** `BIMMER_WRITE_FIXTURES=1 $D test vm-agent/EdiabasAgent.Tests --filter ServiceCasesTests`, then without. Each case mirrors a test of `EdiabasServiceTests.cs`, `ResultShapingTests.cs` or `ApprovalTests.cs`; where a case's answer differs from what that test asserts, the case is wrong.
- [ ] **Step 3: `dev/golden/README.md`**: the file, its script format, and that the VM-only paths (queue wait, a client that has gone, a BMW tool, the DLL) have no case.
- [ ] **Step 4: Suite and commit.** `git add vm-agent/EdiabasAgent.Tests/ServiceCasesTests.cs dev/golden/service-cases.json dev/golden/README.md`; message `golden: the job service's shaping, screen, timeout and batch cases (H7)`.

### Task 6: Result shaping and the run-time screen

**Files:**
- Create: `ediabasd/src/service/shaping.zig`, `ediabasd/src/service/job_screen.zig`
- Modify: `ediabasd/src/testing/coverage_model.zig` (its private `writeReal` moves to `shaping.zig`), `ediabasd/src/describe.zig` (`refused`, `ecuNotFound` and `joinedOrNull` become `pub`), `ediabasd/src/root.zig`, `ediabasd/build.zig` (anonymous import `service_cases`)

**Interfaces:**
- Consumes: plan 3's `results.Set`, `results.Entry { name, type: numbers.ResultType, value: numbers.Result }`; `screen.screen`, `screen.descriptionHash`, `screen.ApprovalList.lookup`; `policy.Policy.evaluate`; `ecu_folder.readSgbd`, `sgbd.zig`'s job comments and argument rows (what `describe.zig` reads); `describe.Failure`.
- Produces:

```zig
// service/shaping.zig
pub const Format = enum { char, byte, integer, word, long, dword, real, text, binary };
/// NativeEdiabasApi.ResultFormat: null for a type the API has no format for (Q, LL).
pub fn formatOf(t: numbers.ResultType) ?Format;
pub const Shaped = struct { variant: ?[]const u8, job_status: ?[]const u8, system_results: std.json.Value, sets: std.json.Value };
/// ResultShaping.ReadAll over what NativeEdiabasApi's getters give. sets[0] is set 0.
pub fn shape(arena: Allocator, sets: []const results.Set) Allocator.Error!Shaped;
/// System.Text.Json's text for a double. A shaped real is a `.number_string` holding it.
pub fn writeReal(w: *std.Io.Writer, v: f64) std.Io.Writer.Error!void;

// service/job_screen.zig
pub const Text = union(enum) { lines: []const []const u8, absent, failed: describe.Failure };
pub const Argument = struct { name: ?[]const u8, comment: ?[]const u8 };
pub const Arguments = union(enum) { rows: []const Argument, failed: describe.Failure };
/// Where the screen's text comes from: the Ecu folder, or a case's script.
pub const Source = struct {
    ctx: *anyopaque,
    existsFn: *const fn (ctx: *anyopaque, ecu: []const u8) bool,                                   // EcuFolder.Exists: ECU.prg or ECU.grp
    descriptionFn: *const fn (ctx: *anyopaque, arena: Allocator, file: []const u8, job: []const u8) Allocator.Error!Text,
    argumentsFn: *const fn (ctx: *anyopaque, arena: Allocator, file: []const u8, job: []const u8) Allocator.Error!Arguments,
};
pub const Files = struct { io: std.Io, ecu_path: []const u8, pub fn source(self: *Files) Source; };
pub const Verdict = union(enum) { pass, refuse: describe.Failure };
/// ScreenJob (EdiabasService.cs:864), CheckPin and ScreenArguments, for a job whose policy
/// verdict asks for the screen. `file` is the SGBD the text is read from: the ECU's own .prg,
/// or a group's variant. `ecu` and `job` are the verdict's (upper case), for messages and details.
pub fn screenJob(arena: Allocator, p: *const policy.Policy, approvals: *const screen.ApprovalList, source: Source,
    file: []const u8, ecu: []const u8, job: []const u8, args: ?[]const u8) Allocator.Error!Verdict;
pub const screen_rule = "description_screen";      // RequestAudit.ScreenRule
```

- [ ] **Step 1: Write the failing tests.**

```zig
// shaping.zig
test "service-cases.json reads: the shaping list and the cases, the counts task 5 pinned" {}
test "shape: every shaping case gives its variant, jobStatus, systemResults and sets" {}
test "formatOf: B W D C I L R S Y have a format; Q and LL have none" {}
test "writeReal: every jsonReal case of numeric-cases.json" {}                       // moved with the function
test "a set of 65,536 results with one name keeps one" {}                            // plan 3's caps are the only bound; nothing here is quadratic
// job_screen.zig
test "screenJob: every screen: case of service-cases.json, from its script" {}       // the Verdict's code, message and details
test "the screen's own reads pass the policy first: _JOBCOMMENTS and _ARGUMENTS with the job as argument" {}   // AgentJob; a policy that refuses them refuses the job
test "the description is the job's comment lines joined by a line feed; blank is none" {}                      // ReadDescription, NullIfBlank
test "the argument text is each row's name, then its comment, joined by a line feed, empty ones dropped" {}    // ScreenArguments
test "a pin is checked against the description read now; a matching pin still goes through the argument screen" {}
test "Files: a job's comment and argument rows are what describe gives for it" {}    // on upstream's test SGBDs; skipped as sgbd.zig's tests are
test "Files: a file that cannot be read, and a job the file does not hold, answer what the cases say" {}       // sgbd_unreadable keeps its code; absent is 'screen: a job the file does not hold'
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement.** Every message is copied from `ScreenJob` (`EdiabasService.cs:864`), `CheckPin` and `ScreenArguments` below it. `Files` reuses `describe.zig`'s reading, so the description `describe` hashes and the one the screen reads are one function's output. A scripted source for the cases lives in the test until task 7 gives it a file.
- [ ] **Step 4: Run; expect the twelve to pass. Suite and commit.** `git add ediabasd/src/service/shaping.zig ediabasd/src/service/job_screen.zig ediabasd/src/testing/coverage_model.zig ediabasd/src/describe.zig ediabasd/src/root.zig ediabasd/build.zig`; message `service: result shaping and the run-time screen with the reference's messages`.

### Task 7: The service over a runner

**Files:**
- Create: `ediabasd/src/service/runner.zig`, `ediabasd/src/service/service.zig`, `ediabasd/src/testing/scripted_runner.zig`
- Modify: `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: task 1's `request.JobBody`, `JobsBody`; task 2's `error_map`; task 6's `shaping.shape`, `job_screen`; `policy.Policy.evaluate(arena, ecu, job, args, results)`; `clock.Clock` (`sleep`, `monotonicMs`), `clock.Fixed`; `describe.Outcome`, `describe.refused`, `describe.ecuNotFound`.
- Produces:

```zig
// service/runner.zig: what the service needs of an engine. IEdiabasApi, cut to the native path.
pub const State = enum { busy, ready, failed };
/// job null: resolve the group `ecu` at the car and store its variant; run nothing.
pub const Call = struct { ecu: []const u8, job: ?[]const u8, args: []const u8 = "", results: []const u8 = "" };
pub const File = union(enum) { file: []const u8, at_car };
pub const Runner = struct {
    ctx: *anyopaque,
    vtable: *const VTable,
    pub const VTable = struct {
        begin: *const fn (ctx: *anyopaque) void,                                                    // Init: a new request
        file: *const fn (ctx: *anyopaque, arena: Allocator, ecu: []const u8) Allocator.Error!File,  // the SGBD a job of ecu is screened against
        start: *const fn (ctx: *anyopaque, call: Call) void,                                        // apiJob: returns at once
        state: *const fn (ctx: *anyopaque) State,                                                   // apiState
        cancel: *const fn (ctx: *anyopaque) void,                                                   // apiBreak
        failure: *const fn (ctx: *anyopaque) error_map.EngineError,                                 // apiErrorCode, apiErrorText
        sets: *const fn (ctx: *anyopaque) ?[]const results.Set,                                     // null: the results could not be read
        end: *const fn (ctx: *anyopaque) void,                                                      // apiEnd
    };
};

// service/service.zig
pub const poll_interval_ms = 50;        // EdiabasService.PollIntervalMs
pub const break_grace_ms = 10_000;      // BreakGraceMs
pub const ItemAudit = struct { index: usize, error_code: ?[]const u8, duration_ms: u64, ecu: ?[]const u8, job: ?[]const u8, rule: ?[]const u8 };
pub const Audit = struct { ecu: ?[]const u8 = null, job: ?[]const u8 = null, rule: ?[]const u8 = null, items: []const ItemAudit = &.{} };
pub const Options = struct {
    policy: *const policy.Policy, approvals: *const screen.ApprovalList, source: job_screen.Source, runner: runner.Runner,
    clock: clock.Clock, job_timeout_seconds: i32, max_job_timeout_seconds: i32, log: ?*std.Io.Writer = null,
};
pub const Service = struct {
    pub fn init(options: Options) Service;
    pub fn effectiveTimeout(self: *const Service, requested: ?i32) i32;                                                       // :197
    pub fn runJob(self: *Service, arena: Allocator, body: request.JobBody, audit: *Audit) Allocator.Error!describe.Outcome(std.json.Value);    // :226
    pub fn runJobs(self: *Service, arena: Allocator, body: request.JobsBody, audit: *Audit) Allocator.Error!describe.Outcome(std.json.Value);  // :270
    /// A job did not stop within the grace: nothing was ended, and the process must answer and exit.
    pub fn stuck(self: *const Service) bool;
};

// testing/scripted_runner.zig
pub const Scripted = struct {
    pub fn init(arena: Allocator, script: std.json.Value, fixed: *clock.Fixed) Scripted;     // a case's given.script
    pub fn runner(self: *Scripted) runner.Runner;
    pub fn source(self: *Scripted) job_screen.Source;
    started: std.ArrayList([]const u8), breaks: u32, begun: u32, ended: u32,
};
```

One item, in `RunItem`'s order (`EdiabasService.cs:779`): an earlier job that did not stop is `not_run`; a budget that is used up is `not_run`; the policy verdict; the file exists (`ecu_not_found`); `begin` once per request, before the first thing that needs the engine; if the verdict asks for the screen, `file` (running a `Call` with `job` null first when it answers `at_car`, under the item's timeout) and `screenJob`; then the job. A `frame_refused` from the group's resolution or from the job fails the whole request. `Execute` (`:1074`) is the one loop both the job and the resolution run in: start, then `state` every 50 ms of the clock; at the limit (`min(timeout, budget left)`) `cancel`, then up to 10 s more of the same polling; still busy means the request is poisoned, `end` is never called, and `stuck` is true. `end` is called once, when the request ends, if `begin` was and no job is stuck.

- [ ] **Step 1: Write the failing tests** in `service.zig`:

```zig
test "every case of service-cases.json: the response, the jobs started, the breaks, ended, stuck and the audit" {}   // through Scripted and clock.Fixed
test "started never holds a job the case's reference did not start" {}                       // anti-goal 3, per case
test "the clock is only slept on, 50 ms at a time, and each durationMs is the reference's" {}
test "a batch whose every item is refused never asks the runner for anything" {}             // Review Focus 3: begun is 0
test "effectiveTimeout: absent is the default, clamped to 1 and the maximum" {}
test "the request's budget starts when the request does, and binds the screen's group read as it binds a job" {}
test "once stuck, a further runJob or runJobs asks the runner for nothing" {}                // answer as EdiabasService gives with _stuck set
test "a response's JSON has the reference's key order and null fields" {}                    // serialised and compared as text with one case's expect
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement**, reading `RunJob`, `RunJobs`, `RunBatch`, `RunItem`, `Execute`, `BreakAndSettle` and the nested `Session` (`BudgetLeftMs`, `EnsureInit`, `Poisoned`, `Dispose`) line by line. What is left out is listed in "What this plan changes" and nothing else is.
- [ ] **Step 4: Run; expect the eight to pass. Suite and commit.** `git add ediabasd/src/service/runner.zig ediabasd/src/service/service.zig ediabasd/src/testing/scripted_runner.zig ediabasd/src/root.zig`; message `service: items, batches, the time budget, timeout and the grace, over a runner seam`.

### Task 8: The latch is written; a variant is stored

**Files:**
- Modify: `ediabasd/src/latch.zig`, `ediabasd/src/variants.zig`, `ediabasd/src/link/obd.zig` (two aliases)

**Interfaces:**
- Consumes: `latch.Info`, `latch.read`, `latch.unreadable`, `latch.clear`; `variants.lookup`; `engine/ediabasd-net/RefusalLatch.cs`, `VariantCache.cs`, `NativeConfig.cs`'s `OwnerOnly` (directory 0700, files 0600); `audit.neutralise`.
- Produces:

```zig
// link/obd.zig
pub const Reason = kline.session.Reason;
pub const RefusalInfo = kline.session.RefusalInfo;

// latch.zig
pub const Latch = struct {
    /// path null: a latch kept in memory (MemoryLatch), for a config with no state directory.
    pub fn init(io: std.Io, gpa: Allocator, path: ?[]const u8, log: ?*std.Io.Writer) Latch;
    /// RefusalLatch.Current: the file, read now; else the refusal this process could not write.
    pub fn current(self: *Latch, arena: Allocator) Allocator.Error!?Info;
    /// RefusalLatch.Set: keeps the first refusal; never fails; safe from the worker and the request thread.
    pub fn set(self: *Latch, info: Info) void;
    pub fn deinit(self: *Latch) void;
};
/// LatchInfo.From: `at` is UTC to the second; a missing refusal is a send for the reason "unknown".
pub fn fromRefusal(arena: Allocator, r: ?link.obd.RefusalInfo, ecu: ?[]const u8, job: ?[]const u8, unix_seconds: i64) Allocator.Error!Info;
/// LatchInfo.Failure: the frame_refused answer every job gets while latched.
pub fn failure(arena: Allocator, info: Info) Allocator.Error!describe.Failure;

// variants.zig
/// VariantCache.Store: best effort; a failed write is a warning on `log` and nothing else.
pub fn store(io: std.Io, arena: Allocator, path: []const u8, group: []const u8, grp_sha256: []const u8, variant: []const u8, log: ?*std.Io.Writer) void;
```

- [ ] **Step 1: Write the failing tests.**

```zig
// latch.zig
test "set writes the file the reference writes: indented, camelCase, null ecu and job kept, mode 0600 in a 0700 directory" {}   // parsed back by read; the text compared with RefusalLatchTests' expected file
test "set keeps the first refusal: a second set changes nothing" {}
test "set: a file that cannot be read is neither overwritten nor taken as the first refusal; the process stays latched" {}      // Review Focus 2
test "set: a directory that cannot be written keeps the refusal in memory and says so once" {}
test "current reads the file each time: a latch cleared by another process is gone, one set by another process is seen" {}
test "set from two threads at once writes one whole file" {}
test "fromRefusal: a send, a concept and a break; concept as four hex digits; the frame's first 64 bytes as spaced hex" {}       // the latch of job-cases 'refused: …' is the expected text
test "failure: the reference's sentence, with and without at, ecu and job; details carry latched true" {}                        // job-cases 'latched: …'
// variants.zig
test "store then lookup: the group's ASCII letters upper-cased, the hash lower-cased" {}
test "store replaces one group and keeps the others; the file is the reference's text" {}                                        // VariantCacheTests' expected file
test "store: a cache that cannot be read is replaced by one holding the new entry" {}
test "store: a cache that cannot be written is a warning; lookup still answers from the file" {}                                 // Review Focus 2
test "store writes through a temp file and a rename, mode 0600" {}
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement.** The module doc of `latch.zig` loses "this engine sends nothing (D1), so it reads and clears the latch but never sets one". Nothing calls `set` or `store` yet.
- [ ] **Step 4: Run; expect the thirteen to pass. Suite and commit.** `git add ediabasd/src/latch.zig ediabasd/src/variants.zig ediabasd/src/link/obd.zig`; message `state: the latch can be set and a group's variant stored, as the reference writes them`.

### Task 9: The engine runner

**Files:**
- Create: `ediabasd/src/service/cable.zig`, `ediabasd/src/service/engine_runner.zig`
- Modify: `ediabasd/src/interp/engine.zig` (`sgbdName`), `ediabasd/src/link/live.zig` (`onRefused`, `cancel`, `latency`), `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: plan 3's `interp.engine.Engine` (`init`, `props`, `setArgs(.{ .binary = … })`, `setStdArgs`, `setResultsRequest`, `resolveSgbd`, `executeJob`, `close`, `errorLast`), `engine.Options` (`loader`, `ecu_path`, `files_io`, `files_dir`, `interface`, `clock`, `shared`, `no_init_for_vjobs`, `sink`, `cancel`), `engine.JobResult`, `engine.Failure`, `engine.JobSink`, `iface_offline.Offline`, `container.DirLoader`, `machine.SharedMemory`, `errors.Code` and its text; plan 4's `link.live.Live` (`init(arena, opener, clock, props)`, `interface`, `lastReason`, `clearReason`, `refusal`, `close`), `link.live.Opener`, `link.obd.OpenResult`, `testing.replay.Replay.opener`; task 1's `request.argBytes`; task 8's `latch.Latch`, `fromRefusal`, `variants.lookup`, `store`; `runner.Runner`.
- Produces:

```zig
// interp/engine.zig
/// Path.GetFileNameWithoutExtension(SgbdFileName): the file resolveSgbd settled on (a group's variant); null before any.
pub fn sgbdName(self: *const Engine) ?[]const u8;

// link/live.zig
pub const RefusedHook = struct { ctx: *anyopaque, f: *const fn (ctx: *anyopaque, info: obd.RefusalInfo) void };
/// KlineTransport.OnRefused: called once, on the thread that met the first refusal, before that interface call returns.
pub fn onRefused(self: *Live, hook: ?RefusedHook) void;
/// KlineTransport.Cancel: safe from another thread; a session opened after it is cancelled as it opens; the next job's transmit_cancel(false) ends it.
pub fn cancel(self: *Live) void;
/// KlineTransport.LastOpenLatency: "1ms", "16ms" or "unsupported" from the last open; null before any.
pub fn latency(self: *const Live) ?[]const u8;

// service/cable.zig
pub const Holders = union(enum) { none, busy: []const u8 };       // busy: the sentence, as EdiabasdHost.CableBusy words it
/// The cable a front is given. Nothing in service/ can tell a device from a recording.
pub const Cable = struct {
    ctx: *anyopaque,
    opener: link.live.Opener,
    holdersFn: *const fn (ctx: *anyopaque, arena: Allocator) Allocator.Error!Holders,
    /// What health says of the cable; null: health asks libkline about the device.
    healthFn: ?*const fn (ctx: *anyopaque, arena: Allocator) Allocator.Error!std.json.Value = null,
};

// service/engine_runner.zig
pub const Options = struct {
    io: std.Io, gpa: Allocator, ecu_path: []const u8, cable: cable.Cable, latch: *latch.Latch,
    variants_path: []const u8, trace_dir: ?[]const u8 = null, clock: clock.Clock, log: ?*std.Io.Writer = null,
};
/// NativeEdiabasApi: an offline engine for jobs whose name starts with '_', a live engine made
/// fresh for each request, and one worker thread per job.
pub const EngineRunner = struct {
    pub fn init(options: Options) EngineRunner;
    pub fn runner(self: *EngineRunner) runner.Runner;
    pub fn latency(self: *const EngineRunner) ?[]const u8;
    /// NativeEdiabasApi.LatchIfRefused(): before a stuck exit, from the request thread.
    pub fn latchIfRefused(self: *EngineRunner) void;
    /// Joins a worker that has finished and closes what it left; a worker still running is left alone.
    pub fn deinit(self: *EngineRunner) void;
};
```

What a `start` does, in `NativeEdiabasApi.Job`'s order (`:232`): a group (`ECU.grp` with no `ECU.prg`) is looked up in the variant cache by the `.grp` file's SHA-256; a job on the live engine while latched fails with 9005; when the request has no live engine yet, the holder check (`cable.holdersFn`) fails the job with 9002 and its sentence; the cable's reason is cleared; the worker starts. The worker (`Run`, `:328`): resolve the SGBD (a group at the car unless an underscore job has a cached variant), store a resolved variant, compare it with the variant `file` answered for this group in this request (`variant_changed`, 9008: nothing runs, the new variant is stored), set the argument bytes, the results request, run the job. Afterwards it writes the latch if the cable refused, applies the cable's reason to the outcome (`MapCableReason`, `:430`), publishes the outcome, and returns.

**Finished means joined.** The worker publishes its outcome as its last act and touches nothing afterwards. `state` reports `ready` or `failed` from the published outcome. `end` and `deinit` never ask whether the thread is alive: if a job was started and its outcome is published, they join the worker first and then run `ENDE` (closing the live engine), check the cable for a refusal (latching with job `ENDE`), and close the cable. If the outcome is not published, the service has declared the request stuck and does not call `end`; `deinit` then joins nothing and closes nothing.

`traceDir`: the live engine's job sink appends each job's instruction trace (plan 2's level-3 lines) to `<traceDir>/ifh.trc`, created 0600. There is no `api.trc`: the Zig engine has no API layer. Both are stated in `ediabasd/README.md` in task 15.

- [ ] **Step 1: Write the failing tests.** SGBDs are assembled in the tests with `sgbd_builder` and `best_asm`, as `trace_follow.zig`'s are; recordings are written with `link_cases.writeRecording` and opened through `testing.replay`; an opener that fails with a chosen reason is ten lines in the test.

```zig
// interp/engine.zig, link/live.zig
test "sgbdName is the resolved file's name without its extension: the .prg asked for, or a group's variant" {}
test "onRefused is called once, with the first refusal, before the interface call that met it returns" {}
test "cancel from another thread ends a receive that is waiting; a session opened after cancel is cancelled as it opens" {}
test "latency is the last open's label, and null before any" {}
// engine_runner.zig
test "a job runs on the live engine: INITIALISIERUNG, the job, and ENDE at end; one open, at the first interface call; closed after ENDE" {}
test "a second job of the request reuses the engine and the open cable; begin drops both" {}
test "an underscore job runs on the offline engine, without INITIALISIERUNG, and opens nothing" {}
test "a job sees its args as Windows-1252 bytes" {}                                         // Review Focus 5: "1;A\u{81}\u{ff}\u{20ac}" arrives as 31 3B 41 81 FF 80
test "the holder check runs once, before the request's first live job, and not when latched" {}   // NativeEdiabasApi.cs:279
test "a held cable fails the job with 9002 and the holder's sentence, and nothing is opened" {}
test "latched: a live job fails with 9005 and nothing is opened; an underscore job still runs" {}
test "a refusal latches at the refusal: the file is there while the job is still running" {}       // Review Focus 1; the job loops after its refused send
test "a refusal the SGBD's own error handling masks still fails the job with 9005" {}
test "a refusal during ENDE latches with job ENDE, and the cable is closed" {}                     // Review Focus 1
test "a refusal with no detail latches an unknown send" {}
test "the cable's reason replaces the SGBD's error: no_device 9001, locked 9002, not_ftdi 9003, permission 9004; a ready job stays ready" {}
test "IFH-0003 with no cable reason is 9007; with a mismatched recording it stays IFH-0003" {}
test "a cable reason is forgotten before the next job" {}
test "group: no cached variant answers at_car; a resolve call stores the variant; file then names it" {}
test "group: an underscore job with a cached variant resolves nothing at the car" {}
test "group: screened against a cached variant the car contradicts: 9008 with the reference's sentence, nothing run, the new variant stored" {}
test "group: IDENTIFIKATION that gives no variant fails with the reference's code and text" {}
test "cancel stops an endless job: the interpreter's flag and the cable's" {}
test "finished means joined: end waits for a worker that has published its outcome, then runs ENDE, the latch check and the close" {}
test "a job that never stops: deinit joins nothing and closes nothing, and latchIfRefused writes what the cable refused" {}
test "traceDir: each live job's instruction lines are appended to ifh.trc; with none, nothing is written" {}
```

`"finished means joined"` is the test for the defect that is not ported. Its worker is held, by a test-only hook, between publishing its outcome and returning; a second thread releases it only after `end` has been entered. The test asserts that `ENDE` ran once, the cable was closed, and a refusal in `ENDE` was latched. With the early return `NativeEdiabasApi.Dispose` had before `154ebf4` this fails: `ENDE` never runs.

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement.** Error texts are copied from `NativeEdiabasApi.cs` (`:253`, `:279`, `:364`, `MapCableReason`): `job-cases.json` holds each, and task 10 compares them.
- [ ] **Step 4: Run; expect the twenty-six to pass. Suite and commit.** `git add ediabasd/src/service/cable.zig ediabasd/src/service/engine_runner.zig ediabasd/src/interp/engine.zig ediabasd/src/link/live.zig ediabasd/src/root.zig`; message `service: the engine runner: two engines, group variants, a worker that is joined, the cable's reason and the latch`.

### Task 10: The front answers `job` and `jobs`, on a cable it is given

**Files:**
- Modify: `ediabasd/src/front.zig`, `ediabasd/src/stdio.zig`, `ediabasd/src/health.zig`, `ediabasd/src/main.zig` (the two calls only), `ediabasd/src/root.zig`, `ediabasd/build.zig`
- Create: `ediabasd/src/testing/job_cases.zig` (a test root of its own, built with the fixtures folder, as `fixtures.zig` is its own root)

**Interfaces:**
- Consumes: tasks 1 to 9; `Front`, `Front.handle`, `stdio.run`, `health.health`, `audit.formatLine`; `Front.cs`'s `Latched` (`:238`), `GateMismatch` (`:242`), `Body` (`:256`); `EdiabasdHost.CheckGate` (`:197`); `StdioServer.cs:38`.
- Produces:

```zig
// front.zig
pub const Options = struct {
    /// What job and jobs run on. null: they answer no_interpreter, as today (the installed binary, until task 15).
    cable: ?service.cable.Cable = null,
    /// Tests only: a runner and a screen source in place of the engine runner and the Ecu folder; a clock; a gate identity.
    runner: ?service.runner.Runner = null,
    source: ?service.job_screen.Source = null,
    clock: ?clock.Clock = null,
    gate: ?health.Gate = null,
};
pub fn init(io: std.Io, gpa: Allocator, cfg: config.Config, env: config.Env, origin: []const u8, options: Options) !Front;
/// raw_params: the text of the request's params member (the last one), for job and jobs; null when absent.
pub fn handle(self: *Front, arena: Allocator, method: ?[]const u8, params: ?Value, raw_params: ?[]const u8) !Response;
pub fn stuck(self: *const Front) bool;
pub fn latchIfRefused(self: *Front) void;

// health.zig
pub const Gate = struct { rule_version: ?i64, list: ?[]const u8, matches: bool, problem: ?[]const u8 };
pub fn gate(arena: Allocator) Allocator.Error!Gate;        // problem: CheckGate's sentence, or null
// health(...) gains two parameters: cable: ?std.json.Value (a cable that describes itself) and latency: ?[]const u8.

// stdio.zig: run returns 3 (stuck) after writing the response of a request that left the front stuck.
pub const exit_stuck = 3;
```

`job` and `jobs`, in `Front.cs`'s order: the latch (`latch.failure`), before the params are looked at; the gate identity (`telegram_check_unavailable`, the reference's message, `details.reason` `gate_mismatch`); the parser on the raw params (absent params are `{}`); the service. One audit line per request; for `jobs` one more per item, named `jobs[<index>]`, with the request's status and the item's own code, duration, ECU, job and rule. `reviewedJobs` is re-read before the request, as for `describe`.

- [ ] **Step 1: Write the failing tests.**

```zig
// root.zig: plan 4's "front.zig, main.zig, stdio.zig and health.zig name nothing of link, interp or dev, and of testing only sgbd_builder" is replaced by
test "main.zig names nothing of link, interp, dev or testing" {}
test "front.zig, stdio.zig and health.zig name nothing of dev, reach interp and link only through service, and name testing only inside their tests" {}
// front.zig
test "job and jobs with no cable answer no_interpreter" {}                                       // today's test at :500, kept
test "latched: job and jobs are frame_refused before their params are read; ecus, describe and health still answer" {}
test "a gate that is not this engine's own: telegram_check_unavailable with gate_mismatch and each of the reference's two problem sentences" {}
test "the latch is checked before the gate, and the gate before the parser" {}
test "job: the parser is given the params' own text: a key given twice is refused, absent params are {}" {}
test "audit: one line for a job; for jobs one line and one per item named jobs[i], each with the request's status" {}
test "reviewedJobs are re-read before a job: an approval removed since the last request is not applied" {}
// stdio.zig
test "stdio-cases.json: every line gets the reference's id, ok, code and message" {}             // task 1's file; the count task 1 pinned
test "stdio: a job that does not stop is answered, any refusal is latched, and run returns 3" {} // Review Focus 1; a scripted runner; the warning on stderr is StdioServer's
test "stdio: after a stuck request nothing more is read" {}
// health.zig
test "health: a cable that describes itself is reported as it says; otherwise libkline is asked, as before" {}
test "health: cable.latency is the last live session's" {}
test "gate: the built engine's gate matches, with no problem" {}
// testing/job_cases.zig
test "job-cases.json reads: the cases JobCasesTests names" {}
test "every case of job-cases.json through the front: the responses, the audit lines, the latch, the variants and the opens" {}
test "the cases that differ from the reference are exactly the named ones" {}                    // 'error: _ARGUMENTS as a job', and any other only with a written reason
test "after every case the state folder holds only audit.log, latch.json and variants.json, each 0600" {}
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement.** `stdio.zig` finds the raw text of `params` with a `std.json.Scanner` pass over the line (the last `params` member, as the parse reads a key given twice). `main.zig` passes `.{}` and `null`: the installed binary still has no cable. A difference `job_cases.zig` finds is a defect in tasks 6 to 9 unless the reference's answer depends on EdiabasLib's own wording of an exception; such a case is named in the exceptions test with its reason, and listed for Ryan in task 20.
- [ ] **Step 4: Run; expect the nineteen to pass, and plan 4's `test "no source file names libkline's device open"` and `test "outside link/, interp/, dev/ and testing/, no source file holds the word replay"` to pass unchanged.**
- [ ] **Step 5: Suite and commit.** `git add ediabasd/src/front.zig ediabasd/src/stdio.zig ediabasd/src/health.zig ediabasd/src/main.zig ediabasd/src/root.zig ediabasd/src/testing/job_cases.zig ediabasd/build.zig`; message `front: job and jobs on a cable the front is given; the installed binary is given none`.

### Task 11: `ediabasd-replay`, the Zig replay build, and the CLI's `job`

**Files:**
- Create: `ediabasd/src/cli.zig` (today's `main.zig` `run`, its helpers and its CLI tests' harness), `ediabasd/src/dev/replay_cable.zig`, `ediabasd/src/dev/replay_main.zig`
- Modify: `ediabasd/src/main.zig` (a thin root: `main`, and the installed binary's CLI tests), `ediabasd/src/config.zig`, `ediabasd/src/root.zig`, `ediabasd/build.zig`, `dev/README.md`

**Interfaces:**
- Consumes: `main.zig`'s `run(io, gpa, arena, args, env, in, out, err) !u8`; `config.load`; plan 4's `testing.replay.Replay` (`init(gpa, path, options)`, `opener`, `mismatch`, `remaining`, `opens`, `deinit`), `replay.Options { strict, record_dir }`; task 9's `cable.Cable`; task 10's `Front.init(…, options)`, `stuck`, `latchIfRefused`, `stdio.exit_stuck`; `Cli.cs:103` (the `job` command).
- Produces:

```zig
// config.zig
pub const DevKey = struct { name: []const u8, value: std.json.Value };
// Config gains: dev: []const DevKey = &.{}      // the extra keys that were asked for and present
/// load, with keys only a dev build reads. A key not in dev_keys is an unknown key, as before.
pub fn loadWith(io: std.Io, arena: Allocator, path: ?[]const u8, env: Env, dev_keys: []const []const u8) Allocator.Error!Loaded;

// cli.zig
pub const CableFn = *const fn (io: std.Io, gpa: Allocator, arena: Allocator, cfg: config.Config, err: *std.Io.Writer) anyerror!?service.cable.Cable;
pub const Setup = struct {
    dev_keys: []const []const u8 = &.{},
    /// Makes the cable job and jobs run on; a null result is a config error it has already printed.
    /// null: this binary runs no job (the installed binary, until task 15).
    cable: ?CableFn = null,
};
pub fn run(io: std.Io, gpa: Allocator, arena: Allocator, args: []const []const u8, env: config.Env, in: *std.Io.Reader, out: *std.Io.Writer, err: *std.Io.Writer, setup: Setup) !u8;

// dev/replay_cable.zig
pub const keys = [_][]const u8{ "replay", "replayStrict" };
/// A cable that is a recording: the source is a file (every open starts it again; a file of no
/// bytes is the empty replay, on which every open succeeds and nothing answers) or a folder
/// (one *.jsonl per open, in name order; an open past the last fails as no_device).
pub const ReplayCable = struct {
    pub fn init(io: std.Io, gpa: Allocator, source: []const u8, strict: bool, record_dir: ?[]const u8, err: *std.Io.Writer) error{ OutOfMemory, NoSource }!ReplayCable;
    pub fn cable(self: *ReplayCable) service.cable.Cable;     // holders: none; health: state "replay", port the source, latency null, holders []
    pub fn deinit(self: *ReplayCable) void;
};
pub fn fromConfig(io: std.Io, gpa: Allocator, arena: Allocator, cfg: config.Config, err: *std.Io.Writer) anyerror!?service.cable.Cable;   // a cli.CableFn
```

The CLI's `job`: `ediabasd job ECU JOB [--args A] [--results R] [--timeout N]`, with `Cli.cs`'s usage errors (`job needs ECU and JOB`, `--timeout needs a whole number of seconds`). It prints the response as indented JSON and exits 0, or 1 for an error response, or 3 when the request left the front stuck (after `latchIfRefused`). With no cable in the `Setup` it stays today's usage error. The request reaches the parser as the text of the params object the CLI built.

`ediabasd-replay` is `cli.run` with `.{ .dev_keys = &replay_cable.keys, .cable = replay_cable.fromConfig }`. Without a `replay` string naming a file or folder that exists, `fromConfig` prints `config: this is a replay build; "replay" is required` and the exit code is 78. `recordDir` records each replayed session. When a session closes, it prints `ediabasd: recording: <libkline's mismatch text>` if the session mismatched and, under `replayStrict`, `ediabasd: recording: <n> events left in <file name>` if events were left: the same two lines as the .NET replay build (task 3). `zig build replay` installs it to `zig-out/dev/ediabasd-replay` once every test passes; the default install step does not build it.

- [ ] **Step 1: Write the failing tests.**

```zig
// config.zig
test "loadWith: a dev key that was asked for is returned in dev and is no error; the unknown-key message lists the same keys as before" {}
test "load: a dev key nobody asked for is an unknown key" {}
// root.zig
test "dev/replay_main.zig and dev/replay_cable.zig name nothing under service/ but cable.zig" {}          // a replay build has no device opener
// main.zig (the compiled ediabasd)
test "ediabasd: a config that names a recording is a config error" {}                                        // anti-goal 2: exit 78, config: unknown key "replay"
test "ediabasd job is still a usage error naming the .NET engine" {}                                         // until task 15
// dev/replay_main.zig (the compiled ediabasd-replay; the fixtures folder and a temp state folder)
test "ediabasd-replay: a config without replay is a config error" {}                                         // Review Focus 4
test "ediabasd-replay health: engine ediabasd-zig, cable.state replay, port the source, no holders" {}
test "ediabasd-replay job FIX_JOB STATUS_TYPEN: exit 0 and the sets job-cases.json holds for 'results: every type'" {}
test "ediabasd-replay job: an error response is exit 1; job with one name is usage; --timeout x is usage" {}
test "ediabasd-replay job: --args and --results reach the job" {}                                            // STATUS_ARGS with 1;2; a results filter
test "ediabasd-replay serve: a folder gives one recording per open, in name order, then cable_not_found" {}
test "ediabasd-replay serve: an empty folder answers every open with cable_not_found" {}
test "ediabasd-replay: a mismatch is said on stderr when the session closes; replayStrict says what was left" {}
test "ediabasd-replay: recordDir records the replayed session" {}
test "ediabasd-replay serve: a refused frame latches in the state folder and the next line is frame_refused" {}
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement.** Moving `run` to `cli.zig` changes no behaviour: `main.zig`'s existing CLI tests pass untouched, with `main` calling `cli.run(…, .{})`. The two tests outside `dev/` that need the key's name (`config.zig`, `main.zig`) build it from pieces, as the D1 test builds its needles, so plan 4's test on that word still passes.
- [ ] **Step 4: Run; expect the fifteen to pass. Build both:** `(cd ediabasd && zig build -Drequire_test_ecu=true && zig build replay -Drequire_test_ecu=true && ls zig-out/bin zig-out/dev)`. Expected: `zig-out/bin` holds only `ediabasd`; `zig-out/dev` holds `ediabasd-replay` (and `ediabasd-run` if it was built).
- [ ] **Step 5: `dev/README.md`**: a section "The replay builds (`ediabasd-replay`)": the two build commands, the two keys, what a file and a folder mean, the stderr lines, and that neither is installed or named by any default path.
- [ ] **Step 6: Suite and commit.** `git add ediabasd/src/cli.zig ediabasd/src/main.zig ediabasd/src/config.zig ediabasd/src/dev/replay_cable.zig ediabasd/src/dev/replay_main.zig ediabasd/src/root.zig ediabasd/build.zig dev/README.md`; message `ediabasd-replay: the Zig engine on a recording, built apart; the CLI's job`.

### Task 12: The Mac server warns on a replay build and keeps it out of the owner's store

**Files:**
- Modify: `mac-mcp/src/format.ts` (`cableLine`, `:280`), `mac-mcp/src/server.ts` (`preflight`, `:338`; `ServerParts`), `mac-mcp/src/config.ts` (beside `historyPath`, `:670`, and `dataDir`), `docs/tools.md` (`bridge_health`)
- Test: `mac-mcp/test/format.test.ts`, `mac-mcp/test/nativeTools.test.ts`, `mac-mcp/test/config.test.ts`

**Interfaces:**
- Consumes: `NativeHealth["cable"]` (`state` is a free string in `NativeHealthSchema`, so `replay` already parses); `configError`; `preflight`'s `notice`.
- Produces:

```ts
// config.ts: Config gains
/** True when a native engine's reads would go to the owner's own store: EDIABAS_DATA_DIR, EDIABAS_HISTORY_FILE or EDIABAS_AUDIT_LOG is not set, or capturesDir is outside the data folder (amended, P5-R21 b). */
ownerStore: boolean;
// server.ts: ServerParts gains ownerStore?: boolean
// format.ts
export const REPLAY_WARNING = "WARNING: this engine is a replay build";
export const REPLAY_NOTICE = "REPLAY BUILD: this answer comes from a recording, not from the car.";
```

`cableLine` for `replay`: `${REPLAY_WARNING}: its cable is a recording (${port ?? "source unknown"}), not the car. Nothing it reads comes from the car. It must never be the installed engine.` In `preflight`, after the gate check: on `h.cable.state === "replay"`, throw `configError` when `parts.ownerStore` is true, with the message `The engine is a replay build (its cable is a recording), and this server would file what it reads in the owner's store. Set EDIABAS_DATA_DIR, EDIABAS_HISTORY_FILE and EDIABAS_AUDIT_LOG to the rehearsal's own (amended, P5-R21 b: and capturesDir inside the data folder), or set ediabasdPath to the installed engine. Nothing was sent.`; otherwise `REPLAY_NOTICE` is put in front of the approvals notice, so every `ediabas_*` tool's text starts with it.

- [ ] **Step 1: Write the failing tests.**

```ts
// format.test.ts
it("bridge_health: a replay build's cable line starts WARNING, names the source, and is the only line about the cable", () => {});
it("bridge_health: an engine field cannot forge the replay warning's absence: a free cable has no such line", () => {});
// nativeTools.test.ts (the fake engine's health with cable.state "replay")
it("refuses every ediabas_* tool on a replay build that would write the owner's store", () => {});   // Review Focus 4: config_error, and the engine got no job
it("on a replay build with its own store, each ediabas_* tool's text starts with the replay notice", () => {});
it("bridge_health itself is never refused for a replay build", () => {});
// config.test.ts
it("ownerStore is false only when EDIABAS_DATA_DIR, EDIABAS_HISTORY_FILE and EDIABAS_AUDIT_LOG are all set and capturesDir is inside the data folder", () => {}); // amended, P5-R21 b
```

- [ ] **Step 2: Run** `(cd mac-mcp && npx vitest run test/format.test.ts test/nativeTools.test.ts test/config.test.ts)`; expect the six to fail.
- [ ] **Step 3: Implement.** `docs/tools.md`: one sentence under `bridge_health`.
- [ ] **Step 4: Run; expect the six to pass. Suite line 6, then commit.** `git add mac-mcp/src/format.ts mac-mcp/src/server.ts mac-mcp/src/config.ts mac-mcp/test/format.test.ts mac-mcp/test/nativeTools.test.ts mac-mcp/test/config.test.ts docs/tools.md`; message `mac-mcp: a replay build is warned of, and its reads never reach the owner's store`.

### Task 13: `engine-diff` learns `job` and `jobs`, for replay builds only

**Files:**
- Modify: `dev/engine-diff-lib.ts`, `dev/engine-diff.ts`, `dev/test/engine-diff.test.ts`, `dev/test/fakeEngine.ts`, `dev/README.md`

**Interfaces:**
- Consumes: `Engine`, `compareAnswers`, `diffValues`, `pathClass`, `spread`, `uniqueEcus`, `type Answer`, `type ReadOnlyMethod` (`dev/engine-diff-lib.ts`); the two replay builds; `describe`'s `descriptionHash` and `review` fields.
- Produces:

```ts
// engine-diff-lib.ts
export type JobMethod = "job" | "jobs";
/** An engine that may be sent jobs: one whose health said its cable is a recording. */
export class ReplayEngine {
  /** Starts the binary, asks health, and rejects unless cable.state is "replay". Nothing else was sent if it rejects. */
  static start(binary: string, config: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<ReplayEngine>;
  readonly engineName: string;
  ask(method: ReadOnlyMethod | JobMethod, params: unknown): Promise<{ answer: Answer; recording: string[] }>;   // recording: this request's "ediabasd: recording:" stderr lines
  stop(): Promise<void>;
}
export function stripDurations<T>(value: T): T;                 // every durationMs, at any depth
export const REFUSALS: ReadonlySet<string>;                     // job_not_allowed, job_needs_review, ecu_not_found, bad_request, policy_unavailable
export type ScreenClass = "same" | "message_only" | "both_refuse" | "zig_refuses_more" | "ZIG_STARTED_WHAT_NET_REFUSED" | "different";
export function classifyScreen(net: Answer, zig: Answer): ScreenClass;
export interface ScreenRow { ecu: string; job: string; args: boolean; hash: { net: string | null; zig: string | null }; net: string | null; zig: string | null; class: ScreenClass; differences: ValueDifference[] }
```

Two new modes; the existing one is unchanged and still cannot send a job.

```
node dev/engine-diff.ts jobs   --net BIN --zig BIN --config-net FILE --config-zig FILE --requests FILE.jsonl --out FILE.jsonl
                               [--state DIR] [--dotnet-root DIR] [--timeout SECONDS]
node dev/engine-diff.ts screen --net BIN --zig BIN --config-net FILE --config-zig FILE --out FILE.jsonl
                               [--only NAME]… [--limit N] [--state DIR] [--dotnet-root DIR] [--timeout SECONDS]
```

`jobs`: each line of `--requests` is `{ "method": "job" | "jobs", "params": {…} }`, sent to both engines in order. One output line per request: `{ index, request, same, differences, net: <code or null>, zig: <code or null>, recording: { net: [...], zig: [...] } }`, compared after `stripDurations`; a difference in the `recording` lines is a difference. `screen`: for every file `ecus` lists, the `describe` list; for every job in it, `describe ECU JOB` (the two `descriptionHash` values and `review`), then `job` with no `args`, and, when `describe` shows the job has at least one argument, `job` again with `args` `"0"`. One `ScreenRow` per `job` request. `classifyScreen`: `ZIG_STARTED_WHAT_NET_REFUSED` when the .NET code is in `REFUSALS` and the Zig answer's is not; `zig_refuses_more` the other way round; `both_refuse` when both are in `REFUSALS` with different codes; then `same`, `message_only`, `different` as `compareAnswers` says. `--state DIR` makes `DIR/net` and `DIR/zig` the engines' `XDG_STATE_HOME` (default: a fresh temp folder each), so a variant cache can be seeded; both modes refuse a state folder under the user's own `~/.local/state`. Both resume as the existing mode does, end with a tally by class, and exit 1 when anything differed, 3 when any row is `ZIG_STARTED_WHAT_NET_REFUSED`.

- [ ] **Step 1: Write the failing tests** in `dev/test/engine-diff.test.ts` (`fakeEngine.ts` gains a `health` answer and a `job` answer per request, and counts the lines it was sent):

```ts
it("sends no job to an engine whose health does not say replay", async () => {});          // Review Focus 4: start() rejects; the fake got one line, health
it("stripDurations removes durationMs at every depth and nothing else", () => {});
it("classifyScreen: the reference refuses and the other does not is the stopping class", () => {});
it("classifyScreen: both refuse with different codes; the other refuses more; same; message only", () => {});
it("screen: a job whose describe shows an argument is asked twice, once with args 0", async () => {});
it("screen: a row carries both description hashes, and unequal hashes make it different", async () => {});
it("jobs: one output line per request, with each engine's recording lines; unequal lines are a difference", async () => {});
it("jobs and screen refuse a state folder under the owner's own", async () => {});
it("the read-only mode still has no way to send job or jobs", () => {});                    // a type test, as today's
```

- [ ] **Step 2: Run** `(cd mac-mcp && npm run test:dev -- engine-diff)`; expect failures.
- [ ] **Step 3: Implement.** The header comment of `engine-diff.ts` says, for the two new modes: jobs are sent only to an engine that says its cable is a recording, and the installed binaries never say so.
- [ ] **Step 4: Run; expect the nine to pass. Then the fixtures, both engines, nothing of the owner's:**

```sh
(cd ediabasd && zig build fixtures && zig build replay -Drequire_test_ecu=true) && $D build -c Release dev/ediabasd-replay
mkdir -p "$TMPDIR/ed13/none" && for e in net zig; do printf '{"ecuPath":"%s","replay":"%s"}\n' "$PWD/ediabasd/zig-out/fixtures/Ecu" "$TMPDIR/ed13/none" > "$TMPDIR/ed13/$e.json"; done
node dev/engine-diff.ts screen --net dev/ediabasd-replay/bin/Release/net10.0/ediabasd-replay --zig ediabasd/zig-out/dev/ediabasd-replay \
  --config-net "$TMPDIR/ed13/net.json" --config-zig "$TMPDIR/ed13/zig.json" --out "$TMPDIR/ed13/screen.jsonl" --dotnet-root "$DOTNET_ROOT"
```

Expected: exit 0 or 1, never 3; every row of `fix_job.prg` is `same` (its `STATUS_TERM` and `STATUS_OHNE_TEXT` rows `job_needs_review` on both); the tally's only other classes are ones `job_cases.zig`'s exceptions already name. A row that differs here is fixed before task 14.
- [ ] **Step 5: `dev/README.md`**: the two modes, under the existing engine-diff section.
- [ ] **Step 6: Suite and commit.** `git add dev/engine-diff-lib.ts dev/engine-diff.ts dev/test/engine-diff.test.ts dev/test/fakeEngine.ts dev/README.md`; message `dev engine-diff: job and jobs, and the screen row by row, to replay builds only`.

### Task 14: The screen, every job of every file (the gate; the owner's files; nothing is sent)

This is the roadmap's gate before P5 and anti-goal 3's proof. Both engines are the replay builds on a source that is an empty folder, so every open fails as `no_device`: a job that passes the screen runs as far as its first interface call and answers `cable_not_found`; an offline job runs to its end. Nothing can be sent. Outputs go to `~/m3/screen/`, outside the repo; the pull request and the write-up hold totals only.

**Files:** none in the repo, except totals in task 20's write-up.

**Interfaces:**
- Consumes: task 13's `engine-diff.ts screen`; the two replay builds; `~/ediabas-ecu/Ecu` (1,251 `.prg` and 353 `.grp` on 2026-12-05).

- [ ] **Step 1: Pass 1, plain.** Two configs under `~/m3/screen/` with `ecuPath` the owner's folder, `replay` an empty folder, and no `reviewedJobs`. `node dev/engine-diff.ts screen … --out ~/m3/screen/pass1.jsonl --state ~/m3/screen/state1`. It resumes; shard with `--only` lists if it is slow, as M3's run did (`~/m3/shards`). Record: files, jobs asked, rows, rows by class, and the rows by the reference's code (measured here; M3 compared 3 jobs per file).
- [ ] **Step 2: Read pass 1.** Exit 3, or any `ZIG_STARTED_WHAT_NET_REFUSED` row, stops the plan: fix `job_screen.zig` or `service.zig`, add the row's shape as a case of `service-cases.json` (a job comment or argument row built for it, not the owner's text), and start pass 1 again from an empty output. Every other class that is not `same` is counted and explained by class, not by file: the accepted M3 difference (`sgbd_unreadable` against `ediabas_error` for a file that is not an SGBD) is `both_refuse` or `different` on both sides of the screen; a group with no cached variant answers `cable_not_found` on both. Unequal `descriptionHash` values are never accepted: each is a defect in how one side reads the comment, fixed in `sgbd.zig`'s reading only if `describe`'s answers stay as they are (roadmap risk 5), else brought to Ryan.
- [ ] **Step 3: Pass 2, with approvals and cached variants.** A scratch script outside the repo writes, from `pass1.jsonl`: `reviewedJobs` holding (a) every job the reference answered `job_needs_review` for, pinned to its `descriptionHash` (it now passes the description screen on both engines); (b) every tenth job that passed, pinned to the hash `000000000000` (both engines now answer that its description changed); and a `variants.json`, copied into `~/m3/screen/state2/net/bimmer-bridge/` and `…/zig/bimmer-bridge/`, mapping the i-th group in name order to the i-th `.prg` in name order, with the `.grp` file's SHA-256. Run `screen` again with these configs and `--state ~/m3/screen/state2 --out ~/m3/screen/pass2.jsonl`.
- [ ] **Step 4: Read pass 2** as pass 1. Also check from the rows: every (a) job is no longer `job_needs_review` for its description on either engine (jobs with arguments may be, for the argument screen, on both); every (b) job's message names the same new hash on both; every group's jobs are now screened against its mapped file on both.
- [ ] **Step 5: Bring the two tallies to Ryan.** The table for the write-up: files, jobs, rows, rows by class for each pass, each class that is not `same` with its count and its one-line reason, and zero for the stopping class. Ryan's reading of it is the gate; task 15 does not start before it.

### Task 15: The device opener (the last commit of P4)

Until this commit the installed `ediabasd` answers `no_interpreter` and no source file names libkline's device open. This commit adds the opener, gives it to the installed binary, and replaces the tests that kept it out with tests that hold it to one file. It is one commit; it is not split.

**Files:**
- Create: `ediabasd/src/service/device.zig`
- Modify: `ediabasd/src/main.zig`, `ediabasd/src/front.zig` (the `no_interpreter` answer and `no_job_message` go; `Options.cable` is no longer optional), `ediabasd/src/cli.zig` (`Setup.cable` is no longer optional; the `job` usage error naming the .NET engine goes), `ediabasd/src/health.zig` (the holder sentence shares `device.zig`'s lookup), `ediabasd/src/root.zig`, `ediabasd/README.md`, `docs/api.md` ("The Zig engine": D1 goes)

**Interfaces:**
- Consumes: `kline.Session.openDevice(alloc, path, record_dir, lock_dir, latency_ms)` (what `kline_open` calls, `kline/src/capi.zig:28`: FTDI required, the default lock folder), `kline.session.reasonOf`, `kline.identity.findCable`, `kline.holders.list`; `EdiabasdHost.ResolvePort` (`:143`), `CableBusy` (`:168`); task 8's `latch.Latch`; task 10's `health.Gate`; task 9's `cable.Cable`, `cable.Holders`.
- Produces:

```zig
// service/device.zig
pub const OpenDeviceFn = *const fn (alloc: Allocator, path: []const u8, record_dir: ?[]const u8, lock_dir: ?[]const u8, latency_ms: u8) kline.session.OpenError!*kline.Session;
/// The one place libkline's device open is named.
pub const open_device: OpenDeviceFn = kline.Session.openDevice;
pub const HoldersFn = *const fn (io: std.Io, arena: Allocator, port: []const u8) Allocator.Error!cable.Holders;
/// EdiabasdHost.CableBusy over kline.holders.list: the reference's sentences; a lookup that fails is busy.
pub fn holders(io: std.Io, arena: Allocator, port: []const u8) Allocator.Error!cable.Holders;
/// EdiabasdHost.ResolvePort: the configured port, else the one FTDI cable present.
pub fn resolvePort(cfg: config.Config, buf: []u8) ?[]const u8;
pub const Device = struct {
    /// The only constructor. A device cable cannot be made without the latch it reads before it
    /// opens, the gate's identity and the holder check.
    pub fn init(io: std.Io, gpa: Allocator, cfg: config.Config, l: *latch.Latch, gate: health.Gate, holders_fn: HoldersFn, open_fn: OpenDeviceFn) Device;
    pub fn cable(self: *Device) cable.Cable;
};
```

`Device`'s open, in order, each a reason to open nothing: the latch has a refusal (`gate_refused`); the gate is not this engine's own (`gate_refused`); no port resolves (`no_device`); the holder check says busy (`locked`); then `open_fn(gpa, port, cfg.record_dir, null, cfg.latency_ms)`. The service has refused the first, second and fourth with their own sentences before it ever asks for an open (tasks 9 and 10); here they are a second lock on the door itself.

- [ ] **Step 1: Write the failing tests.** No test passes `open_device`: each gives `Device.init` a function of its own that records its arguments and returns `error.NoDevice`.

```zig
// service/device.zig
test "open: a latch means the device function is not called" {}
test "open: a gate that is not this engine's own means the device function is not called" {}
test "open: another process holding the cable means the device function is not called, and the reason is locked" {}
test "open: a holder lookup that fails means the device function is not called" {}
test "open: no configured port and no single cable is no_device, without a call" {}
test "open: all clear calls the device function once, with the port, recordDir, the default lock folder and latencyMs" {}
test "open: the device function's errors become libkline's reasons" {}                       // NoDevice, Locked, NotFtdi, Permission
test "holders: the reference's three sentences" {}                                           // one holder, several, a lookup that failed
// root.zig: plan 4's "no source file names libkline's device open" is replaced by
test "libkline's device open is named once, in src/service/device.zig, as open_device" {}
test "open_device is named in device.zig and main.zig only: no test, and nothing under dev/ or testing/, can reach the device" {}
test "Device.init is the only function in device.zig that takes an OpenDeviceFn, and it also takes a latch, a gate identity and a holder check" {}   // its parameter list, read from the source
test "D1: only src/link/, src/testing/replay.zig and src/service/device.zig name the parts of libkline that open the cable" {}
// front.zig: "job and jobs with no cable answer no_interpreter" is deleted with the answer
test "front.zig holds no no_interpreter" {}                                                  // plan 11 checks the same with grep
// main.zig (the compiled ediabasd; every request here is refused before any open)
test "ediabasd job NO_FILE IDENT: ecu_not_found, exit 1" {}
test "ediabasd job with a job the policy refuses: job_not_allowed, exit 1, and nothing in the state folder but audit.log" {}
test "ediabasd job, latched: frame_refused, exit 1" {}
test "ediabasd job with one name is usage, exit 2" {}
test "ediabasd: a config that names a recording is still a config error" {}                  // anti-goal 2, on the binary that can now open the device
```

- [ ] **Step 2: Run; expect failures.**
- [ ] **Step 3: Implement.** `main.zig`'s `CableFn` builds the `Device` with `device.open_device`, `device.holders`, the front's latch and `health.gate`. **No test and no step of this plan lets the installed binary reach the open with a request that passes the screen**: the device path is proven by the eight tests above on a function of their own, and by plan 6's task 7 on the real cable with nothing plugged in.
- [ ] **Step 4: `ediabasd/README.md` and `docs/api.md`.** README: D1 goes; "Decisions" gains what this engine does differently in `job` (the four virtual jobs answer `SYS-0008`; `traceDir` holds `ifh.trc` only; the screen reads the file; a group is resolved before the screen); "Build and test" names `zig build replay`. `docs/api.md`, "The Zig engine": the D1 bullet goes and the paragraph says it runs `job` and `jobs`; the full rewrite of the section is task 19's. `docs/safety.md`: rule 4's and rule 7's Zig cells and the paragraph "The Zig engine" say the device is opened by `service/device.zig` (task 19 wrote them for an engine that cannot open it).
- [ ] **Step 5: Run; expect the eighteen to pass. Suite.** Then, once: `(cd ediabasd && zig build -Doptimize=ReleaseSafe -Drequire_test_ecu=true) && ediabasd/zig-out/bin/ediabasd health --config <a config whose ecuPath is the fixtures folder>`. `health` opens nothing. Do not run `job` with it.
- [ ] **Step 6: Commit, one commit.** `git add ediabasd/src/service/device.zig ediabasd/src/main.zig ediabasd/src/front.zig ediabasd/src/cli.zig ediabasd/src/health.zig ediabasd/src/root.zig ediabasd/README.md docs/api.md`; message `ediabasd: the installed engine runs jobs: the device opener, behind the latch, the gate's identity and the holder check`. Check with `git show --stat HEAD` that `device.zig`, `main.zig` and `root.zig` are all in it, and with `git log -S'Session.openDevice' --oneline -- ediabasd/src` that this is the only commit that names the open.
- [ ] **Step 7: Open the first pull request** (tasks 1 to 15). Its description holds task 14's two tallies and the list of answers that differ from the reference.

## For the plans that follow

| Plan | What it assumed | What this plan gives |
|---|---|---|
| 6, A2 | the installed Zig engine runs jobs on a real device; `ediabasd-zig`; `recordDir`, `latencyMs` | as assumed (task 15) |
| 6, A3 | replay builds; `cable.state` `replay`; the config key `"replay"`; a `WARNING` line holding the word `replay` | as assumed (tasks 3, 11, 12). New for plan 6: the Mac server refuses a replay build unless `EDIABAS_DATA_DIR`, `EDIABAS_HISTORY_FILE` and `EDIABAS_AUDIT_LOG` are all set and `capturesDir` is inside the data folder (amended, P5-R21 b); its rehearsal sets all three |
| 6, A4 | "a way to run either engine over one run's recordings" | plan 4's runner, unchanged; also `engine-diff.ts jobs` through the service |
| 6, task 3 | creates `dev/mcp-call.ts` | still plan 6's. `dev/mcp-desk-lib.ts` (task 18) exists and can carry it, or it stays apart |
| 7 | `job`, `jobs`, `describe`, `describeFile`, `ecus`, `health`, `unlatch`, `--config`; the config keys; `zig build` installs only when the tests pass | as assumed. `main.zig`'s `run` moved to `cli.zig`: plan 7's line references to `ediabasd/src/main.zig` need re-reading |
| 8 | `args` reach the job as Windows-1252 bytes (its task 17, step 4); `stateDir`, `traceDir`, `recordDir` in `health` | the bytes: tasks 1 and 9. Policy 7 still refuses non-ASCII `args` by shape, so the front case waits for plan 8's `byteArgs`. The `health` keys: untouched here, and reported by the replay builds as by the installed ones |
| 9 | `ediabasd job ECU JOB --config FILE`; `ecuPath`, `port`, `recordDir`, `latencyMs`; optionally a dev binary that replays strictly | as assumed; `"replayStrict": true` |
| 10, A3 | `job` and `jobs`, the cable per request, a replay build | as assumed |
| 11 | `grep -c no_interpreter ediabasd/src/front.zig` is 0; a replay dev binary on an empty replay for `mcp-session.test.ts` | as assumed (task 15's test; `"replay"` an empty recording file). The Mac's own advice for `no_interpreter` (`mac-mcp/src/errors.ts:631`) is left in place for an older binary |

## Left to the builder

How `service.zig` is split if it outgrows one file; the worker's mechanics within Zig 0.16 (`std.Thread` or `std.Io`'s concurrency, the published outcome's lock) as long as "finished means joined" holds and its test passes; whether `Front` owns the `EngineRunner` or is handed one; the private shape of `Scripted`; how `job_cases.zig` gets the fixtures folder from `build.zig`; how `stdio.zig` finds the raw `params`; how the .NET tests observe what their cases record; the layout of `engine-diff`'s tally and how its runs are sharded; the wording of test failure messages. Not left open: any message a user or the model can read, the order of the checks, the golden files' shapes, and the names in "Names later plans depend on".
