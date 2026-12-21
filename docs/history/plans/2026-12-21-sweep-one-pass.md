# Sweep and census in one pass, batched requests, smaller open-path costs: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut the whole-car read (sweep plus census) from two tool calls of about 13 s each to one call of well under 13 s, and take two small fixed costs out of the engine's open and send path.

**Architecture:** The module loop the sweep and the census share (`server/src/carLoop.ts`) sends `jobs` batches of up to six modules instead of one `job` request per module, so the cable is opened once per group. The sweep can read `IDENT` in the same pass (`census: true`), asking only modules that answered. A new `jobs` parameter, `startWithinSeconds`, lets the server keep its time-budget guarantee for a batch. In the engine, the open reuses the request's own holder check, and the line is purged before a send only when something is pending.

**Tech Stack:** TypeScript (Node 24, vitest, zod) in `server/`; Zig 0.16 in `ediabasd/` and `kline/`.

**Spec:** this file's "Measured" and "Decisions" sections (there is no separate spec).

## Measured (car session 2026-12-20, engine audit log)

- One sweep call, 13.1 s: 41 modules answered 6.3 s (153 ms each, one `job` request each); 2 silent modules 5.1 s (2.55 s each); 8 voltage reads 1.3 s; the server about 0.4 s. The census call, 13.8 s, paid the same again, the same two silent modules included. About 19 s of Claude's turn lay between the two calls.
- The same kind of job as a later item of a `jobs` batch: about 45 ms (10 samples). A request's fixed cost (open, checks, INIT, close) is about 100 ms.
- A holder scan: at most about 13 ms; it runs twice per request. A purge before a send: about 4 ms per frame.

## Decisions

- D1. A group is at most `VOLTAGE_EVERY` (6) modules, sent as one `jobs` request, each item with `timeoutSeconds` 10 (`SWEEP_JOB_TIMEOUT_SECONDS`).
- D2. The first voltage gate stays one request of its own, before anything else, with every refusal it has today. Later voltage reads are the **last item** of a group's last request, added only when more will be sent after that request in this call; the reading is judged before the next request, as today's gate before the 7th module. When a request is due and `sinceVoltage >= VOLTAGE_EVERY` (the previous request carried no voltage item), the gate runs as a request of its own first, as today. `sinceVoltage` counts modules, not jobs.
- D3. Budget: `check()` is unchanged (no request is sent when `elapsed + 10 s > budget`, or when the car session would pass its limit). A batch is sent with `startWithinSeconds = max(1, floor(min(budgetMs - elapsed - jobMs, sessionLimitMs - sessionElapsed - sessionJobMs) / 1000))`, so no item starts later than a single request could have started today.
- D4. A module's item results are handled exactly as today's single answers (read, silent, no_job, job_status, error, forced stops). An item `not_run` leaves its module as it was (to do); if no other item of that request forces a stop, the stop is `time budget` (not final, "call … again"). An item `job_timeout` is final as today. An item `cable_not_found` is a not-sent stop as today.
- D5. A whole-request failure of a batch: a `FINAL_CODES` code is a final stop, a `NOT_SENT_CODES` code a not-final stop, `cancelled` the cancel stop; in all three no module of the batch is marked. Any other code marks every module of the batch `error` with that code, prints one line naming them, and the loop goes on (today's per-module behaviour).
- D6. With `census: true` the sweep also runs `IDENT`: after a group's `FS_LESEN` request, one more request with `IDENT` for each module of the group whose outcome is not `silent` and not `skipped` (D2's voltage item goes on this request). A silent module is asked once per try, not once per job. Nothing is written to `census.json`; the finished census is stored and printed as `ediabas_census` does.
- D7. `census` is fixed when a sweep starts (`SweepState.census`). A resumed sweep keeps its own value; when the argument differs, one note line says so and that `restart: true` changes it.
- D8. `ediabas_census` stays, on the same batched loop.
- D9. The `.NET` reference engine is not changed. `startWithinSeconds` is the Zig engine's only; no shared golden file gains a case for it.
- D10. Holder check: the open skips its own scan only when the request's check answered "none" for the same resolved port less than 100 ms earlier; the remembered answer is used once. The exclusive lock and `TIOCEXCL` are untouched.
- D11. Purge: skipped only when the tty has no unread input and no unsent output; the purge is still recorded in a recording. This PR is opened as a draft and is not merged before a check at the car (it changes what happens on the line before a send).
- D12. Not done: an SGBD cache across requests. A sweep reads each module's SGBD once, so it would save nothing there, and `describeFile` (read and parse) takes 4 ms.

## Global Constraints

- Four pull requests, each from its own worktree under `/Users/ryan/projects/bimmer-bridge/.worktrees/`: A `perf/jobs-start-within` (Task 1), B `perf/sweep-one-pass` (Tasks 2-5, branched from A), C `perf/one-holder-scan` (Task 6), D `perf/purge-when-pending` (Task 7, draft). Never commit in the main checkout. Do not merge; do not push with `--no-verify`.
- In a new worktree, once: `git submodule update --init --reference ../../third_party/ediabaslib third_party/ediabaslib`; for server work `(cd server && npm ci)`.
- Suites, from the worktree root. Server: `(cd server && npm run typecheck && npm test)`. Desk tools: `(cd ediabasd && zig build replay fixtures)` then `(cd server && npm run typecheck:tools && npm run test:tools)`. Engine: `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)`. kline: `(cd kline && zig build test --summary all)`. Checks: `scripts/check-no-bmw-files.sh && scripts/check-public-tree.sh`. A Zig "failed command" label with a clean Build Summary and exit code 0 is not a failure. Run one full Zig suite at a time.
- `scripts/skips.json` pins skipped tests by `file:line`: when lines move above a pinned skip, update its pin (`scripts/check-skips.sh`).
- Nothing in this plan talks to the car, and no builder runs `ediabasd` or `kline` against a cable: tests, replays and fakes only.
- No policy file changes. No `VERSION` change, no tag. The frame gate, the latch, the job policy, the pre-flight and the Mac's second check of sent frames are not weakened: every item of a batch passes the policy and the pre-flight before the request, and the answer passes `checkSent` as any `jobs` answer does.
- Contracts first: `docs/api.md` and `docs/tools.md` change in the same pull request as the code. Another session is restructuring both files and `CHANGELOG.md` right now, so the docs and changelog edits of each pull request are its **last, separate commit** (Tasks 1, 5, 6, 7 say which text); the controller rebases after that work lands.
- Zig: follow the conventions of the files touched (Io passed in, no `unreachable` on input, errors mapped, a doc comment on every new declaration). TypeScript: no new dependency.
- Commit messages in the repo's style (`ediabasd: …`, `server: …`, `kline: …`, `docs(…): …`), one topic per commit.
- Wording in tool text and docs: plain sentences, the error code in brackets first, "Nothing was sent." where true, as the neighbouring text does.

## Review Focus

1. A group in which every module is silent (6 x 2.55 s): the request ends, the modules are marked silent, and no item starts after `startWithinSeconds`; the items not started stay to do and the call says `time budget`. (Tasks 1, 3)
2. A call that stops between a group's `FS_LESEN` request and its `IDENT` request (budget, cancel, low battery): the next call sends the owed `IDENT`s first and does not read `FS_LESEN` again. (Task 4)
3. A voltage item that is low, fails or has no reading inside a batch: the group's module results are kept and marked, and nothing more is sent. (Task 3)
4. A batch refused whole by the frame gate or lost (`frame_refused`, `ediabas_request_lost`): final stop, no module of the batch marked as read, the audit line's final code set. (Task 3)
5. A new server with an engine that does not know `startWithinSeconds` (`bad_request`): the modules are marked `error`, the text names the parameter, nothing loops. (Task 3)

---

## File Structure

| File | Change |
|---|---|
| `ediabasd/src/service/request.zig` | parse `startWithinSeconds` on `jobs` |
| `ediabasd/src/service/service.zig` | `runItem` refuses to start an item past the start limit |
| `server/src/nativeClient.ts`, `server/src/backend.ts` (and every other `runJobs` implementer) | pass `startWithinSeconds` |
| `server/src/carLoop.ts` | `sendBatch`, groups in `runModules`, the second job (`also`) |
| `server/src/sweep.ts`, `server/src/sweepState.ts`, `server/src/census.ts` | `census` option, `ident` in the state, the census record of a sweep |
| `server/src/server.ts` | `runJobs` in `runDeps`, the `census` argument, descriptions, instructions |
| `ediabasd/src/service/device.zig` | the open reuses the request's holder check |
| `kline/src/port.zig`, `kline/src/sys/*.zig` | purge only when pending |

---

### Task 1: `jobs` takes `startWithinSeconds` (engine; PR A)

**Files:**
- Modify: `ediabasd/src/service/request.zig` (`jobs_keys`, the `jobs` parser, a parser beside `timeout`), `ediabasd/src/service/service.zig` (`runJobs`, `runItem`)
- Test: the test blocks of the same two files
- Docs (last commit): `docs/api.md` (`jobs`), `CHANGELOG.md` (Unreleased)

**Interfaces:**
- Produces: `jobs` params `{ "items": […], "timeoutSeconds"?: n, "startWithinSeconds"?: n }`. `startWithinSeconds` absent or `null`: no limit. Otherwise a whole number of seconds, at least 1, read as `timeoutSeconds` is (digits only, within i32); anything else is `bad_request` with field `startWithinSeconds` and the message `startWithinSeconds must be a whole number of seconds, at least 1.` On `job` it stays an unknown parameter.
- Behaviour: in `runItem`, after the `poisoned` check and the existing budget check, an item is `not_run` when the request has run for `startWithinSeconds` or longer (`nowMs - session.start_ms >= limit`), with the message `The request reached its {d} s start limit before this job started.` and `details: null`. A job that is running is never cut by this limit; its `timeoutSeconds` and the request's `maxJobTimeoutSeconds` apply as before. The item is audited as other `not_run` items are.

- [ ] **Step 1: Failing parser tests** in `request.zig`: `startWithinSeconds` absent and `null` give null; `7` gives 7; `0`, `-1`, `1.5`, `"3"` and `2147483648` give `bad_request` with the field and message above; on `job` it is refused as an unknown parameter, with the text the parser already uses for one.
- [ ] **Step 2: Failing service tests** in `service.zig`, with the fixed clock and scripted runner the file's other tests use: (a) three items, `startWithinSeconds: 5`, each job taking 3 s of the clock: items 1 and 2 run, item 3 is `not_run` with the exact message for 5; (b) one item whose job takes 8 s with `startWithinSeconds: 1` and `timeoutSeconds: 10`: it ends `ok`; (c) no `startWithinSeconds`: three 3 s jobs all run.
- [ ] **Step 3: Run** `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)`; the new tests fail, nothing else does.
- [ ] **Step 4: Implement** the parser and the check. The golden `policy/cases/golden/request-cases.json` is not changed (D9).
- [ ] **Step 5: Run** the engine suite, `(cd kline && zig build test --summary all)`, `scripts/check-skips.sh` and the two check scripts: all pass.
- [ ] **Step 6: Commit** the code and tests (`ediabasd: jobs takes startWithinSeconds, after which no further item is started`).
- [ ] **Step 7: Docs commit, separate and last:** in `docs/api.md` under `jobs`, add the parameter to the `params` line and one paragraph: what it does, that a running job is not cut by it, the `not_run` message, that only the Zig engine has it. One `CHANGELOG.md` Unreleased line. Run `(cd server && npm test)` and the desk-tool tests, since some read the docs.

### Task 2: the client passes `startWithinSeconds` (server; PR B)

**Files:**
- Modify: `server/src/nativeClient.ts` (`runJobs`), `server/src/backend.ts` (the `EdiabasBackend` interface) and every other implementer or fake of `runJobs` that `npm run typecheck` then names
- Test: `server/test/nativeClient*.test.ts` (the file that already tests `runJobs`)

**Interfaces:**
- Produces: `runJobs(items: JobRequest[], timeoutSeconds?: number, startWithinSeconds?: number): Promise<JobsResponse>`. The `jobs` line carries `startWithinSeconds` only when the argument is given.

- [ ] **Step 1: Failing tests:** with the argument, the line written to the engine has `"startWithinSeconds": 7`; without it, the key is absent; a non-integer or a value under 1 throws `invalid_arguments` before anything is written.
- [ ] **Step 2: Implement; run** `(cd server && npm run typecheck && npm test)`.
- [ ] **Step 3: Commit** (`server: runJobs can pass the engine's startWithinSeconds`).

### Task 3: the module loop sends groups (server; PR B)

**Files:**
- Modify: `server/src/carLoop.ts`, `server/src/server.ts` (`runDeps`), `server/src/sweep.ts` and `server/src/census.ts` only where types force it
- Test: `server/test/carLoop.test.ts`, `server/test/sweep.test.ts`, `server/test/census.test.ts`, and the sweep and census cases of `server/test/tools.test.ts` and `server/test/nativeTools.test.ts`

**Interfaces:**
- Consumes: Task 2's `runJobs`.
- Produces, in `carLoop.ts`:
  - `CarLoopDeps.runJobs: (reqs: Request[], o: { startWithinSeconds: number }) => Promise<BatchItem[]>` (throws `BridgeError` for a whole-request failure; one item per request, in order). `runJob` stays for the first gate, the vehicle order read and the sweep's extra reads.
  - `CarLoop.sendBatch(reqs: Request[]): Promise<{ stop: Stop } | { error: BridgeError } | { items: BatchSent[] }>` with `type BatchSent = { latched: string } | { result: JobResult } | { error: BridgeError } | { notRun: string }`, one per request in order. It runs the pre-flight of every item first (a would-latch item is `latched` and is left out of the request; a warning is printed once per job), then `check()`, then one `runJobs` with D3's `startWithinSeconds`. With nothing left to send it sends nothing and returns the items. Successful results go to `reads`; an item or whole-request error with a `FINAL_CODES` code sets `firstFinalCode`.
  - `export function startWithinSeconds(now: number, o: { startedAt: number; budgetMs: number; jobMs: number; sessionStartedAt: number; sessionLimitMs: number; sessionJobMs: number }): number` (D3).
- In `server.ts`, `runDeps.runJobs` calls `ediabas.runJobs(reqs, SWEEP_JOB_TIMEOUT_SECONDS, o.startWithinSeconds)` and calls `onOk` and `onResult` for each item that is `ok` with a result, as `runJob` does for one.

**Behaviour of `runModules`** (D1, D2, D4, D5): first tries in groups of up to six in today's order (`modulesLeft`); a module refused by the policy or skipped as `expectedSilent` is marked at once, as today, and takes no place in a group. Second tries afterwards, in groups, with today's `second try: ` lines and `tries: 2`. After a group's request, each module is handled in list order by today's branches, `spec.onRead` included (its extra reads still go one by one through `loop.send`). Every line, mark, save, stop text and the final three lines keep today's wording. The state is saved after every mark, as today.

- [ ] **Step 1: Failing tests in `carLoop.test.ts`** for `startWithinSeconds` (budget 25 s, elapsed 2 s, job 10 s gives 13; the car session bound wins when smaller; never under 1) and for `sendBatch`: a would-latch item is not in the request; `check()`'s stop sends nothing; a thrown `cancelled` is the cancel stop; an item error becomes a `BridgeError` with its code, message and details; an item with code `not_run` becomes `notRun`.
- [ ] **Step 2: Failing tests for `runModules`**, driving it with a fake `runJobs` that records each request: (a) 14 modules and no stop: the first gate alone, then three requests of 6, 6 and 2 modules, the first two ending with the voltage item, the last without; (b) Review Focus 1: a group whose items 3 to 6 come back `not_run`: modules 1 and 2 marked, 3 to 6 still to do, stop `time budget`, not final; (c) Review Focus 3: a low reading in a batch's voltage item: the group's six modules are marked, the stop names `battery.sweepStopBelowVolts`, nothing more is sent; (d) Review Focus 4: `runJobs` throws `frame_refused`: final stop, no module of that group in `state.done`, `finalCode` is `frame_refused`; (e) Review Focus 5: `runJobs` throws `bad_request`: the six modules are marked `error` with code `bad_request`, one line names them, the loop goes on to the next group; (f) a module silent in its group gets its second try in a later request, and a module silent in the run this one replaced gets none; (g) an item `job_timeout`: that module `error`, the stop final; (h) a cancel between two requests: the second is not sent.
- [ ] **Step 3: Implement.** Rewrite the existing tests' fakes to answer `runJobs` (a helper that answers a batch from the per-job fake keeps them short); every existing expectation about lines, marks and stops still holds, only the grouping of requests changes.
- [ ] **Step 4: Run** `(cd server && npm run typecheck && npm test)` and the desk-tool suite.
- [ ] **Step 5: Commit** (`server: the sweep and the census send each group of six modules as one jobs request`).

### Task 4: the sweep reads IDENT in the same pass (server; PR B)

**Files:**
- Modify: `server/src/carLoop.ts`, `server/src/sweepState.ts`, `server/src/sweep.ts`, `server/src/census.ts`, `server/src/server.ts`
- Test: `server/test/sweep.test.ts`, `server/test/census.test.ts`, `server/test/sweepState.test.ts` if there is one, `server/test/tools.test.ts`, `server/test/nativeTools.test.ts`

**Interfaces:**
- `SweepState.census?: boolean`; a `done` entry gains `ident?: { outcome: "read" | "silent" | "no_job" | "error"; code?: string }` (its `fields` hold the `ID_*` values, as the census's). A state file without them reads as before.
- `ModuleRunSpec.also?: { job: string; noAnswerText: string; noJobText: string; onRead: (r: JobResult) => { text: string; fields: Record<string, string> } }`. With it, after a group's request (D6): one request with `also.job` for each module of the group that is in `state.done`, not `silent`, not `skipped`, and has no `ident` yet, each through the policy and the pre-flight as a module job is. Results: OKAY gives `ident.outcome` `read` and the fields; no answer `silent`; no such job `no_job`; a `JOB_STATUS` other than OKAY `error` with code `job_status`; a policy refusal `error` `job_not_allowed`; would-latch `error` `job_would_latch`; any other item error `error` with its code, and a forced stop as for a module; `not_run` leaves it owed.
- Owed reads: at the start of a call, after the first gate, every module that is done, not `silent`, not `skipped` and without `ident` is asked first, in requests of up to six. The run is finished only when no first try, no second try and no owed read is left; the first gate also runs when only owed reads are left.
- Lines: one per module, `NAME: <today's text>; IDENT: <text>`; for an owed read from an earlier call `NAME: IDENT: <text>`. `<text>` is `answered, ID_BMW_NR <nr>` or `answered`, `no answer`, `no IDENT job in the SGBD`, the bracketed error text, or `not asked (<stop label>)` when a stop came first.
- `sweepCall` options gain `census: boolean`; it sets `also` from the census's own texts and `identFields`. `export function sweepCensusRecord(state: SweepState): CensusRecord` in `census.ts`: per module, `silent` gives `no answer`, `skipped` the skipped text, else by `ident` as `censusRecord` maps a census state.
- `ediabas_sweep` gains `census: z.boolean().optional()` described as `Also ask each module that answered for IDENT in the same pass and store the census, so ediabas_census is not needed.` A new sweep stores the argument in `state.census`; a resumed one uses the stored value, and when the argument differs the output gains `This sweep was started with the census.` or `… without the census.` followed by ` Call with restart: true to change that.` When a sweep with the census finishes, the output ends as `ediabas_census`'s does: the census table from `formatCensus`, compared with `CensusStore.latest`, stored with `CensusStore.save`, and the `Stored:` line.
- The tool description gains one sentence on `census`; the instructions line in `server.ts` becomes `ediabas_sweep (census: true reads the idents in the same pass) and ediabas_census: after ediabas_vehicle_status, repeat until done.`

- [ ] **Step 1: Failing tests:** (a) six modules, one silent, `census: true`: the second request holds five `IDENT` items and the silent module's name is not among them; (b) Review Focus 2: the first call stops on the budget after the `FS_LESEN` request; the second call's first request after the gate holds the owed `IDENT`s and no `FS_LESEN`; (c) a module with no `FS_LESEN` job still gets `IDENT`; (d) the finished output has the module check, then the census table and a `Stored:` line, and `census.json` is not written; (e) resume with a differing argument prints the note and keeps the stored value; (f) `sweepCensusRecord` for each outcome; (g) without `census` the requests and the output are Task 3's, unchanged.
- [ ] **Step 2: Implement; run** the server and desk-tool suites; update every test list that pins tool schemas or descriptions.
- [ ] **Step 3: Commit** (`server: ediabas_sweep reads the idents in the same pass with census: true`).

### Task 5: contract and guidance text for PR B (docs; last commit of PR B)

**Files:** `docs/tools.md` (the `ediabas_sweep` and `ediabas_census` entries and the sweep rules), `docs/architecture.md` if it says one request per module, `skills/bimmer-bridge/SKILL.md` (the two table rows and the census paragraph; no reference file), `docs/at-the-car/README.md` (the census line), `CHANGELOG.md` (Unreleased).

- [ ] **Step 1:** Write what Tasks 3 and 4 changed, in the files' own style: groups of up to six modules per `jobs` request; the voltage read as the last item of a group; a module's second job only when it answered; `census: true`; what a stop in the middle of a group leaves to do; that a batch refused whole marks no module.
- [ ] **Step 2: Run** every suite that reads the docs (server, desk tools, the two check scripts) and `scripts/make-skill-files.sh` if a test needs the skill files.
- [ ] **Step 3: Commit** (`docs(tools): the sweep's groups and its census option`).

### Task 6: the open reuses the request's holder check (engine; PR C)

**Files:**
- Modify: `ediabasd/src/service/device.zig` (`holdersFn`, `openFn`, the file's head comment)
- Test: the same file's tests
- Docs (last commit): the sentence on the holder check in `docs/safety.md` and `docs/architecture.md` where it says the check runs again at the open; `CHANGELOG.md`

**Interfaces:**
- `Device` remembers one answer: the resolved port (its own copy) and when it was given, set only when `holdersFn` answered `.none`. `openFn` resolves the port as today; when the remembered port is byte-equal and the answer is less than `holder_reuse_ms = 100` old, it does not call `holders_fn`; in every other case it scans as today. The remembered answer is cleared by every `openFn` call, used or not. The time comes from a monotonic clock the `Device` is given (a test can set it).

- [ ] **Step 1: Failing tests** with a counting `holders_fn`: check then open on the same port within 100 ms: one scan; open with no check before: one scan, in the open; check, then open after 100 ms or more: two; check on one port, open resolving another: two; a `.busy` check is not remembered (the next open scans); two opens after one check: the second scans.
- [ ] **Step 2: Implement; run** the engine suite and `scripts/check-skips.sh`.
- [ ] **Step 3: Commit** (`ediabasd: the open reuses the request's holder check of the same port`), then the docs commit.

### Task 7: purge only when something is pending (kline; PR D, draft)

**Files:**
- Modify: `kline/src/port.zig` (`purge`), `kline/src/sys/darwin.zig`, `kline/src/sys/linux.zig`, `kline/src/sys/libc.zig` (the two ioctls)
- Test: `kline/src/port.zig`'s tests (the pty helper in `kline/src/testing/pty.zig`)
- Docs (last commit): `kline/README.md` where it describes `purge`; `CHANGELOG.md`; a new part in `docs/at-the-car/README.md`

**Interfaces:**
- `Port.purge` asks the tty for its unread input (`FIONREAD`) and unsent output (`TIOCOUTQ`); when both are zero it returns without `tcflush`; when either is not zero, or either ioctl fails, it calls `tcflush(TCIOFLUSH)` as today. `Session.purge` and what a recording holds do not change (D11).

- [ ] **Step 1: Failing tests** on a pty: with bytes waiting, `purge` drops them (the next read times out); with nothing waiting, `purge` returns ok and a byte written afterwards is still read. Add a test-only counter of `tcflush` calls if the pty cannot show the difference.
- [ ] **Step 2: Implement; run** `(cd kline && zig build test --summary all)` and the engine suite (its replays go through `Session.purge`).
- [ ] **Step 3: Commit** (`kline: the line is purged before a send only when something is pending`), then the docs commit. The at-the-car part: ignition on, `ediabas_vehicle_status`, one `ediabas_read_faults` of three modules with one known silent, one `ediabas_sweep`; pass when no `IFH-0003` or checksum error appears that the same reads did not give on main.
