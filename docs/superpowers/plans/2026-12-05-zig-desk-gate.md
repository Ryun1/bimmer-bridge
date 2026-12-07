# Zig Desk Gate (P5) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Plan 5 of the roadmap is two files. This is the second: phase P5, tasks 16 to 20. The first is [the job-service plan](2026-12-05-zig-job-service.md): phase P4, tasks 1 to 15. Task numbers run on across the two files, so "task N" means one thing in both; a task from 1 to 15 named here is the job-service plan's. Nothing here starts before that plan's pull request has merged and Ryan has read its task 14's tallies.

**Goal:** Show at the desk, on recordings only, that the finished Zig `ediabasd` answers as the .NET engine does: on all six corpora, on the job lists the sweep and the census send, and in tool sessions through the MCP server. Bring the documents that still describe only the .NET engine up to date, and write the results up for Ryan to read before trip E.

**Architecture:** Nothing is added to either engine. The runs use the two replay builds the job-service plan made (`ediabasd-replay`, one per engine), its `dev/engine-diff.ts jobs` to send both the same requests, the corpus tools of plans 2 to 4 unchanged, and one new dev tool, `dev/mcp-desk.ts`, which drives this checkout's built MCP server through a list of tool calls and calls nothing unless `bridge_health` shows the replay warning. What derives from the owner's files or the M2 recordings stays under `~/m3/p5/`; the repo gets the one tool, the document changes and totals.

**Tech Stack:** TypeScript on Node 24 (`dev/mcp-desk*.ts`, vitest through `mac-mcp`'s `npm run test:dev`); the built Zig 0.16 and .NET 10 binaries; Markdown.

**Spec:** [docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md](../specs/2026-12-04-native-engine-remaining-roadmap.md), phase P5, the corpora table, the second anti-goal. [The job-service plan](2026-12-05-zig-job-service.md) is read with it: "What this plan changes in the roadmap" (why the first telegrams come from corpus d, and why the sweep is called once), "Names later plans depend on" and its Global Constraints.

## Global Constraints

- Every Global Constraint of the job-service plan holds here. The ones below are those this plan leans on, and what it adds.
- Nothing talks to a car or opens a device. No step runs `job` or `jobs` of an installed `ediabasd`: every engine process here is a replay build (`NETR`, `ZIGR` below), and each tool that sends a job has first read `replay` in that engine's `health`. Never `ssh ediabas-vm`; no `kline` CLI against a device.
- The MCP server this plan starts is this checkout's own build, with its own `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `EDIABAS_DATA_DIR`, `EDIABAS_HISTORY_FILE` and `EDIABAS_AUDIT_LOG` under `~/m3/p5/mcp/`. The owner's Claude Desktop server and its `bimmer-bridge` tools are not used, and nothing is written under the owner's state or data folders (task 18 lists both before and after).
- No BMW file, no recording made at the car, no result of one, no VIN and no per-file fact from the owner's Ecu folder enters the repo, a commit message or a pull request: only totals. `dev/check-no-bmw-files.sh` before every commit. The copied `config.local.json` is git-ignored and never added.
- A difference is a finding. No golden file, pinned count or expected answer is changed in this plan to make a run pass. A defect found here is fixed on a branch of its own off `main`, with a case added to the job-service plan's golden files by their .NET tests, and the runs it touches are repeated.
- Zig is `/opt/homebrew/bin/zig` (0.16). .NET is `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec` with `/opt/homebrew/opt/dotnet@10/bin/dotnet` (called `$D` below). The suite is the job-service plan's seven lines.
- One pull request from the branch `native/zig-8-desk-gate`, in a worktree, off `main` after the job-service plan's pull request has merged. Commit messages: a component, a colon, a plain sentence. Never `git add -A` (name the files).

## Review Focus

What a desk run can meet that the roadmap does not spell out, most likely first. Each has its test in task 18.

1. **The tool is pointed at an engine that is not a replay build** (the installed `ediabasd`, by a wrong `EDIABASD_PATH` or the owner's config): nothing but `bridge_health` is called. `it("calls nothing after bridge_health unless it shows the replay warning")`.
2. **Text that only looks like the warning**: the words inside another line of `bridge_health` (an engine's own field, a path) do not count. `it("isReplayHealth needs the warning at the start of a line")`.
3. **A call that fails in the middle of a list**: the rest are not called and are recorded as skipped, so a half-run is never read as a whole one. `it("a call that throws stops the rest, which are recorded as skipped")`.
4. **A tool the server tells a model to repeat** (`ediabas_sweep`, `ediabas_census`: "repeat until done"): the desk tool calls each entry of its list once, in order, and never loops. `it("runs the calls in order, once each, and records each text and isError")`.
5. **A server that is not this checkout's** (an older build, another MCP server): one without `bridge_health` is refused before any call. `it("a server with no bridge_health is refused before any call")`.

---

## File structure

```
dev/mcp-desk-lib.ts, dev/mcp-desk.ts          a list of tool calls through the built MCP server, on a replay build only   (task 18)
dev/test/mcp-desk.test.ts                     its tests                                                                    (task 18)
dev/README.md                                 the tool's section                                                           (task 18)
docs/api.md, docs/safety.md                   the stdio contract and the native safety table name both engines             (task 19)
ediabasd/README.md, engine/README.md,
dev/golden/README.md                          the module map; the .NET seams; who owns which golden file                   (task 19)
docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md   "Amendments from plan 5"                            (task 19)
docs/native/m3-results.md                     part 6                                                                       (task 20)
~/m3/p5/{d,e,lists,mcp}/                      every run's output: outside the repo
```

# Tasks 16 to 20. Branch `native/zig-8-desk-gate`

Everything here runs on recordings. Outputs that come from the owner's files or the M2 recordings stay under `~/m3/p5/`; the repo and the pull request get totals. `NETR` is `dev/ediabasd-replay/bin/Release/net10.0/ediabasd-replay`, `ZIGR` is `ediabasd/zig-out/dev/ediabasd-replay`, both built from this branch's `main`.

### Task 16: The six corpora on the finished engine

**Files:** none in the repo; the numbers go to task 20.

**Interfaces:**
- Consumes: the suite; plan 2's `ediabasd-run listing-hashes`; plan 3's task 13 (corpus c); plan 4's tasks 10 and 11 and what they left (`~/m3/d/net.jsonl`, `~/m3/e/sessions`, `~/m3/e/derived`, `~/m3/e/jobs-<trip>.json`); task 13's `engine-diff.ts jobs`; `dev/m2/session-b.json`, `session-c.json`, `session-d-warm.json`.

- [ ] **Step 1: Corpora a and f: the suite**, all seven lines, on `main` after the first pull request has merged. Record each suite's counts. Zero skipped tests in `ediabasd` (`-Drequire_test_ecu=true`).
- [ ] **Step 2: Corpus b**: plan 3's task 13, step 5, unchanged (`ediabasd-run listing-hashes ~/ediabas-ecu/Ecu`, against the .NET hashes). Expected: all 1,604 equal, as plans 2 and 3 found.
- [ ] **Step 3: Corpus c**: plan 3's task 13 commands, unchanged. Expected: its totals, with no new difference.
- [ ] **Step 4: Corpus d**: plan 4's task 10, step 4, both commands again, into `~/m3/p5/d/`. Expected: `diff` shows only the D-CAN rows plan 4 listed, and the .NET rows equal `~/m3/d/net.jsonl` (the policy and the rule have not changed; if either has, say which and re-read the rows).
- [ ] **Step 5: Corpus e through the runner**: plan 4's task 11, step 7, again. Expected: 26 sessions, no difference.
- [ ] **Step 6: Corpus e through the service.** Per trip (`b`, `c`, `d-warm`): copy that trip's derived recordings to a folder of its own (`~/m3/p5/e/<trip>/`, names unchanged, so name order is job order); write the job list as request lines (`{"method":"job","params":{"ecu":…,"job":…}}`, in the list's order; for trip `b` the one job twice); two configs with `ecuPath` the owner's folder, `"replay"` that folder, `"replayStrict": true` and a `recordDir` each. Then:

```sh
node dev/engine-diff.ts jobs --net $NETR --zig $ZIGR --config-net ~/m3/p5/e/c-net.json --config-zig ~/m3/p5/e/c-zig.json \
  --requests ~/m3/p5/e/c-requests.jsonl --out ~/m3/p5/e/c.jsonl --dotnet-root "$DOTNET_ROOT"
```

Expected: every request `same` (19 `ok` and `D_PGS FS_LESEN` an `ediabas_error` with one message, for trip C), no `recording:` line from either engine (each strict replay went as recorded and left nothing), exit 0. This shows the service opens, runs `INITIALISIERUNG`, the job and `ENDE`, and closes, with exactly the cable calls the runner's reference made. If the .NET replay build itself reports a mismatch, the service's calls differ from the runner's: then derive anew through the service (the .NET replay build, lenient, on `~/m3/e/sessions`, with `recordDir`; split by session with plan 4's `telegrams.ts`), run both builds strictly on that, and write down what differed between the runner and the service.
- [ ] **Step 7: The same three lists as one `jobs` request each** (trip C's 20 jobs are exactly the batch limit), on a lenient replay of one file holding the trip's sessions, since a batch opens the cable once. Expected: `same`; the batch's items equal the single answers of step 6 apart from `durationMs`.

### Task 17: The sweep's and the census's job lists, and the vehicle status batches, on an empty recording

**Files:** none in the repo.

**Interfaces:**
- Consumes: `engine-diff.ts jobs`; the owner's `mac-mcp/config.local.json` (`expectedModules`, `voltageSources`), read by a scratch script outside the repo; `~/m3/p5/d/net.jsonl` and `zig.jsonl` (task 16, step 4); an empty recording: a `.jsonl` file of no bytes, as `dev/gate-screen/Program.cs:60` writes one (every open succeeds, nothing is ever answered).

- [ ] **Step 1: Build the list**, outside the repo: for every ECU the owner's `expectedModules` names (`always` and every `byOption` entry), three `job` lines (`FS_LESEN`, `IS_LESEN`, `IDENT`), then the same jobs again as `jobs` lines of 20 items. Record the counts.
- [ ] **Step 2: Run it** with `"replay"` the empty recording, not strict: `node dev/engine-diff.ts jobs … --requests ~/m3/p5/lists/requests.jsonl --out ~/m3/p5/lists/out.jsonl`. Expected: exit 0; every request `same`. The tally by code is the "errors" half of the roadmap's comparison (measured here: expect `ediabas_error` for a module whose send went unanswered, `job_not_allowed` for none of these names, `ecu_not_found` for a module the folder lacks, `cable_not_found` for none).
- [ ] **Step 3: The first telegrams.** For every `job` line of step 1, find its row in `~/m3/p5/d/net.jsonl` and in `zig.jsonl` (`sgbd` and `job`; a group's rows are under the variant corpus d ran). Expected: each has a row in both, and the two rows are equal: the first frame, its service byte, the refusal and the error. A list job with no row in corpus d is run through `gate-screen --rows` on both engines now and added. Record: jobs, rows found, rows added, rows equal.
- [ ] **Step 4: The vehicle status batches**: the `jobs` requests `ediabas_vehicle_status` sends for the owner's `voltageSources` (read `mac-mcp/src/server.ts`'s vehicle-status handler for their shape; on native two batches), as request lines, on the empty recording and on trip C's file. Expected: `same` on both.

### Task 18: Through the MCP server

**Files:**
- Create: `dev/mcp-desk-lib.ts`, `dev/mcp-desk.ts`
- Test: `dev/test/mcp-desk.test.ts`
- Modify: `dev/README.md`

**Interfaces:**
- Consumes: the MCP SDK's `Client` and `StdioClientTransport`; in the test `McpServer` and `InMemoryTransport`, as `dev/test/mcp-session.test.ts` uses them (`dev/ts-resolve.mjs` and `dev/vitest.config.ts` map the SDK to `mac-mcp`'s copy); task 12's `REPLAY_WARNING`.
- Produces:

```ts
// mcp-desk-lib.ts
export interface Call { tool: string; args: Record<string, unknown> }
export interface CallRecord { tool: string; text: string | null; isError: boolean; skipped?: string }
/** True when a bridge_health text has a line that starts with the replay warning. */
export function isReplayHealth(text: string): boolean;
/** bridge_health first; nothing else is called unless it shows the replay warning. Then each call once, in order; a call that throws stops the rest. */
export function runCalls(client: Pick<Client, "listTools" | "callTool">, calls: readonly Call[]): Promise<CallRecord[]>;
```

```
node --import ./dev/ts-resolve.mjs dev/mcp-desk.ts --calls FILE.json --out DIR
```

It starts this checkout's `mac-mcp/dist/index.js` over stdio with its own environment passed whole, runs `runCalls`, and writes `DIR/00-bridge_health.txt`, then `DIR/<nn>-<tool>.txt` per call (`DIR` must not exist). Exit 0; 1 when a call threw or the server did not start; 3 when `bridge_health` did not show the replay warning (nothing else was called); 2 for a usage error. Plan 6's `dev/mcp-call.ts` (one call, for the car) is a different tool and is not written here.

- [ ] **Step 1: Write the failing tests** (a stub `McpServer` with `bridge_health` and two tools that record their calls):

```ts
it("calls nothing after bridge_health unless it shows the replay warning", async () => {});    // Review Focus 4
it("runs the calls in order, once each, and records each text and isError", async () => {});
it("a call that throws stops the rest, which are recorded as skipped", async () => {});
it("a server with no bridge_health is refused before any call", async () => {});
it("isReplayHealth needs the warning at the start of a line", () => {});
```

- [ ] **Step 2: Run** `(cd mac-mcp && npm run test:dev -- mcp-desk)`; expect failures. **Step 3: Implement. Step 4: Run; expect the five to pass.** `dev/README.md`: a section "A desk session through the MCP server (`mcp-desk.ts`)". Commit: `git add dev/mcp-desk-lib.ts dev/mcp-desk.ts dev/test/mcp-desk.test.ts dev/README.md`; message `dev mcp-desk: a list of tool calls through the built MCP server, on a replay build only`.
- [ ] **Step 5: The desk environment**, per engine (`net`, `zig`), all under `~/m3/p5/mcp/<engine>/`: a copy of the owner's `mac-mcp/config.local.json` in the worktree's `mac-mcp/` (git-ignored; never added), with no `ediabasdPath`, `ediabasdConfig` or `describeEnginePath`; `(cd mac-mcp && npm run build)`; and

```sh
export EDIABAS_BACKEND=native EDIABASD_PATH=$ZIGR XDG_CONFIG_HOME=~/m3/p5/mcp/zig/config XDG_STATE_HOME=~/m3/p5/mcp/zig/state \
       EDIABAS_DATA_DIR=~/m3/p5/mcp/zig/data EDIABAS_HISTORY_FILE=~/m3/p5/mcp/zig/last-reads.json EDIABAS_AUDIT_LOG=~/m3/p5/mcp/zig/mcp-audit.log
```

with `$XDG_CONFIG_HOME/bimmer-bridge/config.json` holding `ecuPath`, `replay` and a `recordDir`. `mcp-desk` refuses to start the server (exit 2, naming what is missing) unless `EDIABAS_BACKEND=native` and `EDIABASD_PATH`, `EDIABAS_AUDIT_LOG`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME` are set; `EDIABAS_DATA_DIR` and `EDIABAS_HISTORY_FILE` are not required (the first run below leaves the data folder out on purpose). For `net`, `EDIABASD_PATH=$NETR` and `DOTNET_ROOT`. First, once, without `EDIABAS_DATA_DIR`: `mcp-desk` with one `ediabas_read_faults` call. Expected: the tool's text is `[config_error]` with task 12's message, and the engine's audit log shows no `job`.
- [ ] **Step 6: Session C's recording.** `replay` is one file holding trip C's sessions. Calls: `ediabas_vehicle_status`, then `ediabas_read_faults` for the modules session C read fault memory from (the ECUs of `dev/m2/session-c.json` whose job is `FS_LESEN`). Run on `zig`, then on `net`. Expected: every text starts with `REPLAY BUILD:`; `diff -r` of the two `--out` folders shows only `00-bridge_health.txt`'s engine line; the fault tables hold what trip C read; no file appeared under `~/.local/state/bimmer-bridge`, `~/Library/Application Support/ediabas-bridge` or `~/Library/Logs/ediabas-bridge` (the default audit log's folder; list all three before and after).
- [ ] **Step 7: The sweep and the census, each to the end, on the empty recording**, with a fresh data folder per engine: calls `ediabas_vehicle_status`, then `ediabas_sweep` repeated, then `ediabas_census` repeated. One call is one time-budgeted slice (`budgetSeconds`, default 25) and `mcp-desk` makes each listed entry once, so the calls list repeats each entry until its text says the run is done (run again with more entries if the last one still asks to be called again), or every entry passes the same explicit `budgetSeconds`. Where a slice ends depends on wall time: a different count of modules reached per slice is a timing difference, not an engine difference, unless the per-module texts differ. Expected: the same texts from both engines. What each tool does when nothing answers (it stops at its voltage reading, or records every module as silent) is measured here and written down; either is a pass when both engines agree.

### Task 19: The documents that still describe the .NET engine

**Files:**
- Modify: `docs/api.md` ("`ediabasd` stdio", `:780` onwards), `docs/safety.md` ("Native engine", `:68` onwards), `ediabasd/README.md`, `engine/README.md`, `dev/golden/README.md`, `docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md`

Plan 7 changes which engine these sections name as the default and leaves the rest to this task. Write them so that they are true before and after plan 7: each names both engines and says which file enforces what in each.

- [ ] **Step 1: `docs/api.md`, "`ediabasd` stdio".** The opening: two engines answer these lines, `engine/ediabasd-net` (on EdiabasLib) and `ediabasd/` (Zig), and `health`'s `engine` says which. "The Zig engine": no D1; D4 to D7 stated as that engine's rules; what its `job` does differently (the four virtual jobs; `traceDir` holds `ifh.trc` only; the screen reads the SGBD file; a group with no cached variant is resolved at the car before the screen, under the job's timeout; the gate's identity is fixed when it is built); the audit origins. `health`'s `cable.state` list gains `replay`, with one sentence: only a replay build reports it, and no installed engine can. "Config": the keys are both engines'; a replay build reads two more, named, and an installed engine refuses them as unknown keys. "A job that does not stop" and "The latch" name the Zig files beside the C# ones (`ediabasd/src/service/service.zig` `break_grace_ms`, `ediabasd/src/latch.zig`). The reserved codes: `ediabasd/src/service/error_map.zig` beside `EdiabasErrorMap.cs`.
- [ ] **Step 2: `docs/safety.md`, the native table.** Each rule's cell gains the Zig engine's enforcement beside the .NET one's: 1 and 2 `ediabasd/src/front.zig` (the method list); 3 `ediabasd/src/policy.zig`, `screen.zig`, `service/job_screen.zig`; 3a unchanged (libkline), plus `ediabasd/src/latch.zig` and `service/engine_runner.zig` for the latch's writes; 4 `service/device.zig` (the holder check before the open) and `service/engine_runner.zig`; 5 `service/engine_runner.zig` (opened at the first interface call, closed after `ENDE`), `service/service.zig` and `stdio.zig` (the grace and exit 3); 7 `ediabasd/src/config.zig`'s state paths and what the Zig engine writes (`audit.log`, `variants.json`, `latch.json`, `ifh.trc`, recordings); 8 `cli.zig`; 9 `audit.zig`. The paragraph "The describe engine (opt-in)" is rewritten as "The Zig engine": it runs jobs; `root.zig`'s tests hold the device open to `service/device.zig` and keep recordings out of the installed binary. "What differs from the VM, accepted": the sentence about `NativeEdiabasApi.Dispose` names the .NET engine; the Zig engine joins its worker before it closes anything.
- [ ] **Step 3: `ediabasd/README.md`, `engine/README.md`, `dev/golden/README.md`**: the module map with `service/`; that `engine/ediabasd-net` gained three seams only its replay build uses; the two golden files' ownership.
- [ ] **Step 4: The roadmap.** An "Amendments from plan 5" section holding "What this plan changes in the roadmap" as built, the table "Names later plans depend on", and "Follow-ups" for plans 6 to 11 (the job-service plan's "For the plans that follow").
- [ ] **Step 5: `dev/test/doc-links.test.ts` passes** (`(cd mac-mcp && npm run test:dev -- doc-links)`). Suite line 6, commit: `git add docs/api.md docs/safety.md ediabasd/README.md engine/README.md dev/golden/README.md docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md`; message `docs: the stdio contract and the safety table name the Zig engine's own enforcement`.

### Task 20: The write-up Ryan reads before trip E

**Files:**
- Modify: `docs/native/m3-results.md` (a new part 6, "The job service and the desk gate")

- [ ] **Step 1: Write part 6**, in the form of parts 2 to 5: commands and versions; the suites' counts; the golden files added (`service-cases.json`, `job-cases.json`, `stdio-cases.json`, the request cases) with their case counts; the P4 table row by row with what judges each; **the screen comparison** (task 14's two tallies, every class that is not `same` with its count and reason, zero for the stopping class); the six corpora (task 16), with corpus e through the service; the lists on an empty recording and their corpus d rows (task 17); the MCP runs (task 18); every answer that differs from the reference, by case name, with its reason; what was found while porting; what this does not cover.
- [ ] **Step 2: "What this does not cover" says at least**: no device has been opened by the Zig engine (plan 6's task 7 is the first); timing is proven only by trip E; trips B and C's receives carry no timeouts, so those sessions are strict only as derived; the sweep and the census were not walked; `Device`'s open is proven on a stand-in function; a job that does not stop was shown only with a scripted runner.
- [ ] **Step 3: The decisions for Ryan**, as a short list at the top of part 6: the four virtual jobs as a client's `job` (keep `SYS-0008`, or port them); the Mac server's refusal of a replay build on the owner's store (keep, or warn only as the roadmap said); `traceDir` without `api.trc`; any class task 14 left open; any exception `job_cases.zig` names.
- [ ] **Step 4: No BMW-derived text**: `dev/check-no-bmw-files.sh`, and read part 6 once for an SGBD-specific fact, a recorded value or a VIN. Commit: `git add docs/native/m3-results.md`; message `docs: M3 part 6: the job service and the desk gate`. Open the second pull request.
- [ ] **Step 5: Ryan reads part 6.** Plan 6 does not start before he has.

## Left to the builder

The names and form of the scratch scripts under `~/m3/p5/`; how a long run is sharded and resumed; how `mcp-desk.ts` reports progress; the layout of part 6 beyond what task 20 lists. Not left open: which binaries are run (the replay builds only), where outputs go, the exit codes of `mcp-desk.ts`, and that a difference is reported, not tuned away.
