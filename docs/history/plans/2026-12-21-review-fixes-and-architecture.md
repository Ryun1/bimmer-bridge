# Review fixes and architecture: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. One fresh
> implementer per task, one fresh reviewer per task. Tasks run in lanes, each lane in its own
> worktrees; tasks of one lane run in order.

**Goal:** fix every bug the 2026-12-21 deep review found, and build its architecture proposals 1 to 5.

**Architecture:** bugs first, each with a test that fails before the fix; then the restructuring,
which changes no output unless a task says so. Guarantees now held by convention and by tests that
read source text move into types and build modules.

**Tech stack:** TypeScript (Node 20+, zod, vitest), Zig 0.16, Swift, bash, GitHub Actions.

**Spec:** [the deep review](../research/2026-12-21-deep-review.md) (main at `72ae53dc`). It holds the
evidence, the line numbers and the triggers. Where this plan and the review differ, this plan decides.

## Global constraints

- Nothing opens a serial device, a Bluetooth reader or the VM. Never run `ediabasd job`/`jobs`, the
  `kline` CLI, `obdlogd` against a real reader, `obd-ble`, or a `bimmer-bridge` MCP tool. Test
  suites that use ptys, replays and fakes are fine.
- Read-only stays absolute: no task may let a telegram, an OBD line or a job through that main
  refuses today, or remove a check without the compiler or the build taking its place.
- Contracts first: `docs/api.md` or `docs/tools.md` changes in the same commit as, or before, the code.
- A way the Zig engine differs from the .NET reference gets the next number in
  `ediabasd/DIFFERENCES.md`, marked "proposed, to be confirmed by Ryan". This plan assigns D76 to D79.
- Golden files under `policy/cases/golden/` are not edited by hand to make a test pass. A task that
  needs a changed golden says which and why.
- Text a user or Claude sees changes only where a task says so.
- `scripts/skips.json` pins skips as `file:line`: moving lines in a pinned file means updating it.
- User-visible changes get an entry under `## Unreleased` in `CHANGELOG.md`. No version bump, no
  tag, no release, no `scripts/update-mac.sh` run.
- The owner's stored data (`~/Library/Application Support/ediabas-bridge`) is never read, written
  or migrated by a task; new code must keep reading files that main wrote.

## Decisions taken here

| | Decision | Why |
|---|---|---|
| R1 | The holder check stays before the cable open; only its wrong comment is fixed | Moving it changes the timing between open and first send, which the open late-first-echo question depends on; that is the owner's call |
| R2 | The engine does not watch for its client dying mid-request; `docs/safety.md` names the limit (at most the request budget) | A new cancel path on the live cable is a larger risk than a bounded read-only tail |
| R3 | `reference/` stays until DS2 is done | The owner decided this on 2026-12-14 |
| R4 | One release path (the review's sixth proposal) is not built; the bug it would fix gets a small fix of its own | Outside the request (proposals 1 to 5) |
| R5 | "Previous" means the previous visit (sessions less than 6 h apart are one visit) in the live marks too | Two meanings of "new" were the root of several view bugs; it changes a documented rule, so `docs/tools.md` and the changelog say so |
| R6 | The operand union and the immutable EcuPath (interpreter proposals 2 and 5) are not built | Large, only internal, and not in the summary the owner approved |

## Review focus

Inputs no single task's text names, each pinned by a test in the task given:

1. A stored session file main wrote, read by the new store: same views, no loss (task B4).
2. A group read (`D_MOTOR`) one day and the variant (`N62_TUE`) the next, in every view (task B4).
3. An OBD client that disconnects, or a stop, in each state of the reader (task C2).
4. A tool call cancelled while it waits behind another tool's request (tasks B1, B3).
5. A build of the engine with the raw cable module named outside the device module: it must fail to compile (task A3).

## Lanes and pull requests

| PR | Task | Touches | After |
|---|---|---|---|
| 0 | this plan and the review | `docs/history/` | – |
| 1 | A1 engine and cable layer bugs | `ediabasd/`, `kline/` | – |
| 2 | D1 release, update and hook bugs | `scripts/`, `.github/`, `Formula/`, `docs/development.md` | – |
| 3 | B1 car-path bugs | `server/src/` car path | – |
| 4 | B2 stored-view bugs | `server/src/` views | – (its session-report items after the #163 PR) |
| 5 | D2 job lists out of `reference/`; the parity job by path | `ediabasd/build.zig`, `reference/harness/`, `ci.yml` | 1, 2 |
| 6 | C1 OBD bugs | `server/src/obd/`, `obd-ble/` | the #181 and #163 PRs |
| 7 | A2 the port's leftovers | `ediabasd/` | 1, 5 |
| 8 | B3 `CarCall` and tool modules | `server/src/server.ts` and new files | 3, 4 |
| 9 | C2 one owner for the reader | `server/src/obd/` | 6 |
| 10 | A3 the cable as a build module | `kline/`, `ediabasd/` | 7 |
| 11 | B4 readings, visits and the append-only store | `server/src/` views | 8 |

---

### Task A1: engine and cable layer bugs

**Files:** `ediabasd/src/interp/{engine,trace}.zig`, `ediabasd/src/{describe,stdio,cli,state_files}.zig`,
`ediabasd/src/link/obd.zig`, `ediabasd/src/service/device.zig` (comment), `ediabasd/DIFFERENCES.md`,
`kline/src/{cable_state,session,holders}.zig`, `docs/api.md`, `docs/safety.md`.

- [ ] **A missing job never returns another job's results (D76).** In `Engine.executeNamed`, SYS-0008
  and BIP-0009 at the top level are returned as a raised failure whatever the trap mask the previous
  job left. Test through `EngineRunner`: job 1 masks the trap and ends, job 2 is not in the SGBD;
  job 2's outcome is SYS-0008 and carries no sets. Recursive calls keep upstream's behaviour.
- [ ] **Tracing never changes a job (D77).** The production trace sink must not raise or alter trap
  state while formatting operands. The golden follower keeps upstream's mode. Test: the same job,
  `move I0, S1[I0]` past the string limit, gives the same outcome traced and untraced.
- [ ] `link/obd.zig`: `lineRefused(stored)`, not `block`.
- [ ] **`describe` judges the variant (D78).** `describeList` and `describeJob` also apply
  `Policy.ecuRule` to the resolved variant, so a job the run refuses under D70 shows
  `allowed: false` with that rule. Test: a group resolved to `NVE_65`, job `STATUS_PAIRING`. Correct
  the sentence "Describe gives the same answer a run would" in `docs/api.md` for D61's case.
- [ ] **Out of memory after a stuck job still latches and exits 3**, in `stdio.run` and
  `cli.answer`: `front.stuck()` is checked on the error path too.
- [ ] **`latch.json` survives a power cut:** `state_files.Temp` syncs the file before the link or
  rename, and the folder after, for the latch only. A failed sync of the folder does not undo a
  written latch.
- [ ] `docs/safety.md`: the limit of decision R2.
- [ ] `cable_state.zig`: open the lock file with `NONBLOCK`, require a regular file (`openLockFile`'s
  rule), and probe with a shared lock. Tests: a FIFO at the lock path answers `.io` at once; two
  probes at once both say `.free`.
- [ ] `session.zig` `setConcept`: a block of any accepted length (up to 1,024) is recorded whole, or
  the recording is marked failed; never cut. Test with 200 ten-digit values and a strict replay.
- [ ] `holders.zig` `listLinux`: skip a process only on `ACCES`, `PERM`, `NOENT`, `SRCH`; any other
  error is `error.Io`, as on macOS. `zig build check-linux` passes.
- [ ] `device.zig`: the comment that says a process opening the cable in the window is "still kept
  out" is wrong for one that already has it open: say what `TIOCEXCL` does and does not do.

### Task A2: the port's leftovers

**Files:** create `ediabasd/src/api.zig`; `ediabasd/src/{front,stdio,cli,describe,audit,health,latch}.zig`,
`ediabasd/src/service/*.zig`, `ediabasd/src/interp/{run,machine,host,engine,ops_*}.zig`, `ediabasd/README.md`.

- [ ] **`api.zig` owns the answer model:** `pub const Code = enum { … }` with every code in
  `docs/api.md`, `text(Code)`, an exhaustive `status(Code) u16`, and `Failure`, `Outcome`, `Audit`,
  `badRequest`, `errorValue`, `object` moved from their present homes. No control flow compares
  code strings any more; `describe.zig` no longer imports `service/error_map.zig`. Codes that arrive
  as text from a file stay text. Output is byte-identical (the golden files hold it).
- [ ] **One typed dispatch table.** Each opcode entry in `interp/run.zig` names its handler:
  `Kind = union(enum) { core, results, tables, env, files, iface, unimplemented }`, each carrying the
  handler's function. Delete the run-time mnemonic matching, the parallel `mnemonics`/`handlers`
  arrays, their list tests, and the `NotPorted` plumbing. All golden traces hold unchanged.
- [ ] **The engine's own words (D79).** The stuck message names this engine and what to do (restart
  Claude; the bridge is latched until `ediabasd unlatch`), and the log line no longer names
  `api32.dll`. Where a golden pins the reference's text, compare through a mapping named D79.
- [ ] Comments that are now false ("only the replay opener exists", "left to plan 3") are corrected.
  This is not a sweep of every reference to a ruling.

### Task A3: the cable as a build module

**Files:** `kline/build.zig`, create `kline/src/core.zig` and `kline/src/device.zig`,
`kline/src/{root,session,capi,cli}.zig`; `ediabasd/build.zig`, `ediabasd/src/service/device.zig`,
`ediabasd/src/main.zig`, `ediabasd/src/root.zig`, create `ediabasd/src/structure_test.zig`.

- [ ] **Three modules over one set of files:** `kline_core` (every file, imported only inside
  `kline/`), `kline` (re-exports the gated surface: `Session`, `session`'s reason, refusal, sent-frame
  and error types, `gate`, `LineSettings`, `Parity`, `cable_state`, `holders`, `identity`,
  `recording`, `version`), and `kline_device` (the device open).
- [ ] `openDevice` and `openDeviceOpts` leave `Session` and become free functions that only
  `kline_device` exports. `kline` exports neither `Port` nor `sys`. The CLI, the C ABI and kline's
  own tests import `kline_core`.
- [ ] `ediabasd/src/service/device.zig` becomes the root of its own module, importing `ediabasd` and
  `kline_device`. `build.zig` gives it to the installed executable and its own tests only; not to
  the `ediabasd` module, `dev/` or `testing/`.
- [ ] **Prove it:** a build step, run by `zig build test`, that compiles a small file naming
  `kline.Port` and one naming the device open from the `ediabasd` module, and requires both to fail
  with the expected error.
- [ ] Move the source checks from `root.zig` to `structure_test.zig`. Delete exactly those the
  compiler now makes; the commit message lists each deleted check and what replaces it. Keep the
  binary symbol check (its needles follow the new names, still `noinline`), the replay checks and
  the build checks. When in doubt, keep the check.

### Task B1: car-path bugs

**Files:** `server/src/{server,carLoop,nativeClient,faults,preflight,sgbdCode}.ts`, `docs/tools.md`, `docs/safety.md`.

- [ ] **The approvals notice is never lost:** a call's notices accumulate; a later health check
  that has none does not clear one. Applies to every `beforeSend` and to the order decoder. Tests: a
  drain read of three steps shows it once, and its audit line has `approvals_changed=1`.
- [ ] **Limits are judged when the request is written, not when it queues.** `runJobs` and `runJob`
  accept a function evaluated in the request's own turn, just before the write, that returns the
  start limit or a stop. The sweep and census pass their budget, session and voltage-age checks.
  Test: a 25 s sweep behind a 60 s `ediabas_jobs` sends nothing late and stops with its own reason.
- [ ] **The pre-flight never says `clear` about code it did not follow.** `analyseJob` finds jump
  targets first; at each target every register is unknown. Code that does not decode to its end gives
  `not_checked`. Empty code gives `not_checked`. Raise `ANALYSER_VERSION`. Correct
  `docs/safety.md`'s "errs toward blocking". A verdict that was `would_latch` for a real reason
  stays so. Report how many verdicts change over the SGBDs the test suite can read.
- [ ] **`ediabas_read_faults` and the vehicle status stop after an item-level final error**
  (`FINAL_CODES`), as the sweep does, keep what was read, and say what was not sent.

### Task B2: stored-view bugs

**Files:** `server/src/{wakeDating,formatHistory,sessionReport,sessionDiff,chargeAccounting,formatBattery,faultHistory,snapshotStore,historyStore,carLog,valueMeanings,server}.ts`, `docs/tools.md`.

- [ ] A wake-up anchor is "checked" only when the two reads are at least 6 h apart and their newest
  rows differ; otherwise the times are upper bounds and the note says why.
- [ ] Block 1 is dated from block 3's own read time, not block 1's.
- [ ] The session report prints each fault table's read time; a detail read older than its list
  read is labelled with its time and never reported as a contradiction. `## Changes` comes first.
- [ ] `chargeBetween` gives no figure when the last registration's kilometres
  (`STAT_BATTERIETAUSCH_LETZTER_WERT`) differ between the reads, and says why.
- [ ] The live battery view uses the translated cycle text; a frequency of -1 prints "not counted".
- [ ] A stored entry the server does not recognise is kept in the file when it is rewritten, and
  logged once.
- [ ] The car log's read-modify-write is guarded against a second server process: re-read and
  compare just before the rename, retry, then fail with a message; never lose an event silently.
- [ ] `ediabas_session_report` asks the engine nothing: a table not already cached gives no meaning.

### Task B3: `CarCall` and tool modules

**Files:** create `server/src/carCall.ts`, `server/src/callPipeline.ts`, `server/src/toolDef.ts`,
`server/src/tools/{health,files,car,moduleRun,drain,stored,carLog}.ts`; `server/src/backend.ts`,
`server/src/server.ts` (wiring only, under 500 lines).

- [ ] **First, pin the outside:** a test that holds the full `tools/list` answer (names, titles,
  descriptions, schemas, annotations) to a committed file, made from main. It must not change.
- [ ] Split `EdiabasBackend` into `SgbdFiles` (list, describe) and `JobPort` (`runJob`, `runJobs`).
  Only `carCall.ts` and the wiring name `JobPort`.
- [ ] `carCall.ts`:

```ts
declare const admitted: unique symbol;
export type Admitted = JobRequest & { readonly [admitted]: true };
export interface CarCall {
  /** Policy, then engine health, then pre-flight. Throws the refusal; nothing is sent. */
  admit(items: readonly JobRequest[]): Promise<{ jobs: Admitted[]; warnings: string[] }>;
  /** The sweep's form: a job that would latch is refused alone. */
  admitEach(items: readonly JobRequest[]): Promise<({ job: Admitted; warning?: string } | { wouldLatch: string })[]>;
  runJob(job: Admitted, o?: SendOptions): Promise<JobResult>;
  runJobs(jobs: readonly Admitted[], o?: SendOptions): Promise<BatchItem[]>;
}
```

  It also owns what follows a send: the car session, the snapshot, the audit outcome of a final
  code, and the notices. After a final-class error it refuses every later send of the same call.
- [ ] `toolDef.ts`: a union on `reach: "local" | "engine" | "car"`; only a `car` tool's handler is
  given a `CarCall`, only `engine` and `car` tools are given `SgbdFiles`. Annotations, the health
  check, the car-session footer, the one-call rule (`exclusive`) and the narrow hint derive from it.
  `CAR_TOOLS`, `ONE_CALL_TOOLS` and `NARROW_HINT` go.
- [ ] A type-level test (`@ts-expect-error`) that a `local` tool cannot reach a send and that a plain
  `JobRequest` is not an `Admitted`.
- [ ] The sweep and census start-up moves to `tools/moduleRun.ts`, the drain read's steps to
  `drainRead.ts`. No code edits finished English with `endsWith` or `replace` in the moved parts:
  an error carries `sent: "nothing" | "some" | "unknown"` and the text is made once.
- [ ] Every existing server test passes with its assertions unchanged (harness set-up may change).

### Task B4: readings, visits and the append-only store

**Files:** create `server/src/readings.ts`, `server/src/sessionLog.ts`; `server/src/{snapshotStore,historyStore,sessionDiff,sessionReport,faultHistory,trend,moduleCheck,faults,config}.ts`,
`server/src/tools/stored.ts`, `docs/tools.md`, `docs/architecture.md`, `docs/install.md`, `docs/safety.md`.

- [ ] `readings.ts`:

```ts
export interface Reading { at: number; session: string; asked: string; module: string; job: string; args: string; sets: ResultSet[] }
export interface Visit { start: string; sessions: string[]; latest(module: string, job: string, args?: string): Reading | undefined; readings(): Reading[] }
export interface Timeline { visits(): Visit[]; before(v: Visit, module: string, job: string, args?: string): { reading: Reading; standIn: boolean } | undefined }
```

  `module` is the variant when the car named one, else the name asked. Every view uses it; the
  separate lookups, number extractors and the `WeakMap` of stand-ins go.
- [ ] Tests: `D_MOTOR` yesterday and `N62_TUE` today compare as one module in
  `ediabas_changes`; `ediabas_fault_history` with `ecu: "D_MOTOR"` shows the variant's history and
  names it.
- [ ] `sessionLog.ts`: `sessions/<start>.jsonl`, one `{"v":1,…}` line per read, appended with one
  write; a torn last line is ignored and logged. `.json` sessions main wrote are still read; a visit
  can hold both kinds. Earlier reads of a job in one session are kept.
- [ ] `last-reads.json` is no longer read or written, and is left on disk. The live marks compare
  with the previous visit (decision R5); the CAS ring buffer still compares with the last read.
  `EDIABAS_HISTORY_FILE` is accepted and ignored, with one start-up line; the owner-store check no
  longer needs it.
- [ ] Except for the fixes named here and R5, view output is unchanged: compare every stored view
  over the test data before and after, and list each difference in the report.

### Task C1: OBD bugs

**Files:** `server/src/obd/{daemon,logger,session,client,reply,dashboard,dashboardPage,summary}.ts`,
`obd-ble/Sources/main.swift`, `docs/obd.md`, `docs/tools.md`, `docs/safety.md`.

- [ ] **Replies keep their source.** One function `answers(reply, {service, pid, frame?})` returns
  every matching `{source, data}`. `obd_read_dtcs` reports the warning light and count per module,
  lit when any module says so, and the freeze frame of the module that has one, naming it. PID
  values and log samples prefer the engine (`12`), else the first; a sample from another module
  carries `src`. Test with the car's recorded reply order, `18` before `12`.
- [ ] **Sleep is noticed when the monotonic clock runs through it:** a loop turn far longer than its
  possible timeouts is a `mac slept` gap, on either kind of clock. One-shot reads in the turn do not count.
- [ ] A recorder session that times out 3 times in a row is closed, so the next read opens afresh.
- [ ] Check that the #181 fix (its own PR, another session) also covers `obd_log_stop` during a start; add only what it misses.
- [ ] A client that meets a recorder on its way out starts a new one within its wait.
- [ ] The live page stops saying "Recording" when the end line could not be written.
- [ ] After a long bus search, a late `STOPPED` or prompt is not taken as the next line's answer,
  and does not reset the timeout count. Test with the fake ELM.
- [ ] LE helper: the first write is tried even if `canSendWriteWithoutResponse` is false; later
  ones wait as now. `obd-ble/test.sh` passes; its Bluetooth checks are not run.
- [ ] The page's counts after a replay of a long log, and the "Nothing more was sent" text of
  `stillBusy`, say what is true.

### Task C2: one owner for the reader

**Files:** create `server/src/obd/readerOwner.ts`, `server/src/obd/ops.ts`, `server/src/obd/lock.ts`; `server/src/obd/{daemon,logger}.ts`, `docs/obd.md`, `docs/architecture.md`.

- [ ] `readerOwner.ts` holds the only reference to the open reader, as one state value:
  `idle`, `opening`, `ready`, `logging`, `closing`, `shutdown`. Every change goes through one
  `transition` function; `stop` and `shutdown` act in every state; nothing enters `opening` after
  `shutdown`. `own`, `orphans`, `pending`, `run.opening` and `closings` go.
- [ ] A table test: each state against each event (one-shot, log start, stop, client gone, port
  closed, idle timer, shutdown), with the next state and that at most one session is open.
- [ ] **A log start takes over the open session** instead of closing and reopening it. Test: a
  health read, then a log start, opens the port once. `docs/obd.md` says the change is not yet run
  at the car.
- [ ] `daemon.ts` keeps the socket, dispatch and audit; the lock file moves to `lock.ts`, the reads
  to `ops.ts`. Every existing OBD test passes with its assertions unchanged.

### Task D1: release, update and hook bugs

**Files:** `scripts/{release,update-mac,check-no-bmw-files,check-release-tag}.sh`, `.github/workflows/{ci,release}.yml`, `docs/development.md`, `server/package.json`, `tools/test/`.

- [ ] `release.sh` never overwrites the checkout's pinned engine: its engine build installs into a
  prefix under `release/`, and the stage takes it from there.
- [ ] The formula's `url` and `sha256` change together, after the release is published: correct the
  release steps and whatever test ties the formula's version to `VERSION`.
- [ ] `update-mac.sh`: after a pull that moved the checkout, run the new copy of itself with
  `--no-pull` and the same other flags. `npm ci` cannot leave the live server without its modules:
  install into a fresh folder and swap, or restore on failure.
- [ ] CI on `main` is never cancelled by a later push; pull requests still are. `release.yml`
  refuses a tag whose commit has no successful CI run.
- [ ] `check-no-bmw-files.sh` lists names NUL-separated, so `Prüf.prg` is found.
- [ ] `server/package.json`'s description no longer names the VM agent.

### Task D2: the engine builds without `reference/`

**Files:** `ediabasd/build.zig`, move `reference/harness/coverage/{jobs,tail-jobs,fixture-jobs*}.json` to `policy/cases/jobs/`; the harness's paths; `scripts/ci-plan.mjs`, `.github/workflows/ci.yml`, `policy/README.md`, `docs/development.md`.

- [ ] No file under `ediabasd/`, `kline/` or `gate/` reads a path under `reference/`; a test in
  `tools/test/` holds it.
- [ ] The parity job runs in a pull request only when `reference/`, `policy/`, `third_party/`,
  `global.json`, the engine's fixtures or the CI files change; always on `main`; and weekly. An
  unknown path runs everything.
