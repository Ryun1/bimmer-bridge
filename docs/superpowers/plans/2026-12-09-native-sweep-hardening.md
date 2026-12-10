# Native Engine Sweep: the Hardening Steps Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** make the native path strictly safer on six of the sweep's "What would make native strictly safer" items, with the Minor findings they carry, each with the tests that would have caught it, in four PRs.

| Sweep item / finding | What it is | Tasks | PR |
|---|---|---|---|
| 8, M4 | Policy rules keyed by ECU apply to the name asked for, never to the variant a group resolves to | A2 | A |
| 8, M5 | A group file saved as `.prg` is screened as itself and run as its variant | A1 | A |
| 10, M15, M16 | `zig build run` skips the tests; nothing refuses a ReleaseFast build | A3 | A |
| 7, M23 | The engine's latch folder comes from `XDG_STATE_HOME`/`HOME`, not the config; the Mac's unlatch command and a terminal run can look elsewhere | B1, B2 | B |
| 6, M24 | The Mac remembers no `frame_refused`, no stuck exit and no kill during a job | B3, B4 | B |
| 5 | The engine binary is whatever the last `zig build` in the checkout left | B5 | B |
| 4, M2 | No second, independent check of what was sent; libkline's recording is optional, written after the write, silent when it cannot be made | C1 to C5 | C |
| 7, M23 (device half) | The device opener opens the cable though the latch folder cannot be written | D2 | D |
| 10, M18 | The device opener's latch read has no behaviour test | D1 | D |

**The PRs.**

| PR | Branch (controller creates the worktree) | Base | Tasks | Merges |
|---|---|---|---|---|
| A | `fix/native-hardening-engine` | `main` once PR #91 has merged (until then `fix/native-sweep-important`) | A1, A2, A3 | any time after #91 |
| B | `fix/native-hardening-latch` | as A | B1, B2, B3, B4, B5 | any time after #91; independent of A |
| C | `fix/native-hardening-second-check` | PR B's branch | C1, C2, C3, C4, C5 | after B |
| D | `fix/native-hardening-device` | `native/zig-9-device-opener` (`dd7684d`), **not changed** | D1, D2 | only after the device opener has merged to main (after trip E); brought up to main by a merge first |

A and B touch different engine files except `ediabasd/README.md` (D-numbers: A takes D70 and D71, B takes D72, C takes D73) and `docs/api.md`/`docs/safety.md` (different rows); a second-merged PR resolves those by keeping both.

**Architecture.** PR A changes the Zig engine only: `ecu_folder.readSgbdLinks` and the interpreter refuse a `.prg` whose header says group; the engine runner applies `deny.ecuJobs` and restricted ECUs to the variant it is about to run; `build.zig` in `ediabasd/` and `kline/` refuses ReleaseFast and ReleaseSmall and `run` waits for the tests, held by `src/root.zig`'s build-file structure tests. PR B: both engines read a `stateDir` key and report where their state folder came from (`stateDirFrom`); the Mac always passes `--config`, refuses car tools unless the state folder came from the config and can be written, keeps its own latch by writing the engine's `latch.json` (never replacing one) on `frame_refused`, a stuck exit and a lost job request, and checks the engine binary against a pin `dev/update-mac.sh` writes. PR C: libkline keeps a compulsory in-memory log of every frame it writes, logged before the write with the concept in force, and records it (before the write, failures included) when recording; both engines return the request's frames with every `job`/`jobs` answer; the Mac judges them with `telegramRule.ts` and latches (PR B's latch) on a finding. PR D, stacked on the held device opener: behaviour tests for the opener's latch read, and no open when the latch folder cannot be written.

**Tech stack:** Zig 0.16 (`kline/`, `ediabasd/`), C# on .NET 10 (`engine/`), TypeScript on Node with vitest and zod (`mac-mcp/`, `dev/`), bash (`dev/update-mac.sh`).

**Source (no separate spec):** `/Users/ryan/projects/bimmer-bridge/.superpowers/sdd/2026-12-09-native-engine-sweep/report.md` and its `reviewers/` (04-service-latch, 08-mac-mcp, 01-kline-gate, 03-policy-screen F1/F2, 05-front-shell F2/F3, 09-parity "How to build the native second check" and proposals 2, 3, 5, 10). Line numbers below are **this branch at `9f218e4`** (PR #91's head) unless a path is given as `native/zig-9-device-opener:…`; tasks find their place by content, since earlier tasks move lines.

## Decisions for the owner (Ryan)

Each has a default the build proceeds on. Change any before its task starts.

1. **`stateDir` is required in practice, not by the engine (B1, B2).** The engines accept an optional `stateDir` (absolute path) that wins over `XDG_STATE_HOME`/`HOME`, and report `stateDirFrom`. The Mac refuses every car tool, with `config_error` naming the line to add, unless `stateDirFrom` is `"config"` (or the engine is a replay build). *Default: so.* The owner adds `"stateDir": "/Users/ryan/.local/state/bimmer-bridge"` (the folder in use today, so an existing latch stays seen) to `~/.config/bimmer-bridge/config.json` once. Alternative: a `bridge_health` warning only.
2. **What the Mac latches on (B4).** `frame_refused` (any job/jobs answer), a stuck exit (exit code 3 at any time), and any job/jobs request lost to the child (the Mac's 90 s kill, an exit or a signal while the request is in flight). *Default: all three; a crash mid-job is latched like a kill, as what was sent is unknown.*
3. **The Mac's latch is the engine's `latch.json` (B3).** The Mac writes the engine's own latch file (never replacing one), with `what` `"mac"` or `"mac_check"`, so every engine run refuses, `bridge_health` shows it and `ediabasd unlatch` clears it; the Mac keeps it in memory only when the write fails (then a server restart clears it). Both engines word such a latch as the Mac's (D72). *Default: so.* `docs/safety.md` row 7's "the Mac server reads, and never writes" changes to name this one write.
4. **Engine pin scope (B5).** `dev/update-mac.sh` pins the one binary it builds, `<repo>/ediabasd/zig-out/bin/ediabasd`, in `<repo>/engine-pin.json` (git-ignored). The Mac refuses to start an engine whose real path is pinned and hashes differently, and refuses the checkout's Zig build output when there is no pin for it; any other engine path (the .NET reference, a replay build, a rehearsal engine) is unpinned and `bridge_health` says so. *Default: so; no config key.* Installing outside the checkout stays with plan 11 task 10 (`docs/superpowers/plans/2026-12-05-publish.md`, "Task 10: the installed layout and `release.sh`"); when that layout lands, the pin moves with the owner's settings to the path an upgrade keeps.
5. **An engine that does not report its frames (C5).** On native, a car tool refuses before sending (`config_error`, "update the engine") when `health` lacks `sentLog: 1`. *Default: so.* Consequence: an engine built before PR C (the trip E pin `dd7684d`, plan 7's branch before it takes main) cannot run jobs under a Mac server with PR C. Trip E runs its own scripts, not the MCP server, so it is unaffected.
6. **Disk recording stays optional (C1).** The compulsory record is libkline's in-memory sent log, which the engine returns and the Mac judges. A `recordDir` that is set but cannot be recorded to refuses every send (no byte written) instead of being skipped. *Default: `recordDir` stays optional.*
7. **M4 and M5 in the Zig engine only (A1, A2).** The .NET reference keeps its answers (it is retired after trip E); D70 and D71 record the differences, as D69 did. *Default: so.*
8. **The device opener's answer when the latch folder cannot be written (D2)** is `gate_refused` (the opener's answer for the other door checks), with a stderr line naming the folder; the request then answers `frame_refused` and the process stays latched in memory. *Default: so;* the Mac's own check (B2) refuses first in every MCP path, so only a terminal run reaches this.

## Decisions (the controller's, 2026-12-09)

- No engine timing change, no stdio `cancel`, no audit-line frame count (reviewer 09's proposal 8), no change to M7's wording, no `.NET` change for M4/M5. These are listed in each PR as follow-ups.
- `gate/` (`gate/src/rule.zig`) is not touched. The second check's rule is `mac-mcp/src/telegramRule.ts`, which must keep importing nothing from `gate/`, `kline/` or `ediabasd/` (C4 adds a test).
- `third_party/ediabaslib` is not touched. `dd7684d` and `794d2e8` are not touched; PR D is a new branch on top of `dd7684d`.
- No new error code. The Mac reuses `frame_refused`, `config_error`, `engine_unavailable`, `telegram_not_allowed` and `telegram_check_unavailable`; the last two join `LOCAL_ERROR_CODES` (C5) and their `docs/tools.md` rows gain the native wording.
- No new `config.local.json` key, so `dev/serve.py`'s copy of the known keys is unchanged (its test still runs).

---

## Global Constraints (every task)

- Work only in the worktree the controller gives each PR. House rules: `/Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/house-rules.md`. Nothing opens a serial device, calls a `bimmer-bridge` MCP tool, reads `~/m2` or talks to the car. The pty tests in `kline/` are pseudo-terminals.
- Every build and suite goes through `G=/Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/gated.sh`, one at a time, in the foreground. Exit 75 or 76: stop and report what ran.
- Zig cache: `export ZIG_LOCAL_CACHE_DIR=/tmp/claude-501/zig-cache/<worktree folder>/<kline|ediabasd|gate|dotnet>`. Every changed Zig file passes `/opt/homebrew/bin/zig fmt --check`. `dev/check-no-bmw-files.sh` before every commit.
- .NET: `export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec`, `/opt/homebrew/opt/dotnet@10/bin/dotnet`.
- Commits: `component: plain sentence` (`ediabasd:`, `kline:`, `Mac:`, `engines:`, `dev:`); `git add` names each file; never `--no-verify`; then
  ```sh
  SSH_AUTH_SOCK=/var/run/com.apple.launchd.vSwLYKZZmX/Listeners git commit -m "<subject>" -m "<body>" -m "Claude-Session: https://claude.ai/code/session_019WZ78oPpejJSh3KdCw3w3H"
  ```
  A signing failure: stage, report the subject, stop.
- A pinned count in a test changes only with the reason in the commit body. A timing failure is rerun alone once. Every place this plan is wrong about the code goes under "Plan deviations" in the task report.
- A golden file under `dev/golden/` that both engines are held to is regenerated the way its `comment` or `dev/golden/README.md` says (`BIMMER_WRITE_FIXTURES=1` on the .NET test that writes it), never edited by hand unless the file says it is hand-written (`health-folders.json` is).

### Suite commands

From the PR's worktree root (`W`):

```sh
G=/Users/ryan/projects/bimmer-bridge/.superpowers/sdd-common/gated.sh
WT=$(basename "$PWD")
# kline
(cd kline && ZIG_LOCAL_CACHE_DIR=/tmp/claude-501/zig-cache/$WT/kline $G /opt/homebrew/bin/zig build test --summary all)
# ediabasd (every test root; CI's flags). -Dtest-filter=TEXT for a focused red/green run.
(cd ediabasd && ZIG_LOCAL_CACHE_DIR=/tmp/claude-501/zig-cache/$WT/ediabasd $G /opt/homebrew/bin/zig build test -Drequire_test_ecu=true --summary all)
# .NET (they build libkline themselves)
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec ZIG_LOCAL_CACHE_DIR=/tmp/claude-501/zig-cache/$WT/dotnet
$G /opt/homebrew/opt/dotnet@10/bin/dotnet test engine/EdiabasLib.Native.Tests
$G /opt/homebrew/opt/dotnet@10/bin/dotnet test engine/ediabasd-net.Tests
$G /opt/homebrew/opt/dotnet@10/bin/dotnet test dev/coverage.Tests
# Mac server and dev tools
$G npm --prefix mac-mcp run typecheck
$G npm --prefix mac-mcp test
$G npm --prefix mac-mcp run typecheck:dev
$G npm --prefix mac-mcp run test:dev
$G python3 -m unittest dev/test_serve.py
dev/check-no-bmw-files.sh
```

Each task names which of these it runs ("Zig", ".NET", "Mac" = the five Mac/dev lines). Any task that touches `mac-mcp/`, `dev/` or a config key runs the Mac lines whatever else it lists.

### Plan 7 overlap (`native/zig-7-switch-over`, draft PR #83)

Plan 7 changes `mac-mcp/src/{server,config,nativeClient,preflight,errors,format}.ts`. PRs B and C change the same files. Nothing here changes a default. Each Mac task has a "Plan 7 merge note"; the general rule: keep both sides, and after the merge plan 7's `DEFAULT_EDIABASD_PATH` (`ediabasd/zig-out/bin/ediabasd`) is exactly `PINNED_ENGINE_PATH` (B5), so a default install is pinned.

---

## Shared contracts (exact values, used by several tasks)

### S1. `stateDir` (B1)

- Config key `stateDir`, both engines (`ediabasd/src/config.zig` `keys`/`Raw`, `engine/ediabasd-net/NativeConfig.cs` `Keys`/`Dto`). Absent, null or blank: the state folder is as today (`$XDG_STATE_HOME/bimmer-bridge`, else `$HOME/.local/state/bimmer-bridge`). Given: it must be an absolute path, used **as written** (no `bimmer-bridge` appended, not normalised); otherwise the config error `stateDir: must be an absolute path (got <value>)`, in `NativeConfig.Validate`'s order after `ecuPath`.
- `Config.state_dir_from` (`.config` / `.environment`), .NET `StateDirFrom` (`"config"` / `"environment"`).
- `health` gains `"stateDirFrom"` right after `"stateDir"`: `"config"` or `"environment"`; `null` where `stateDir` is null (.NET memory latch).
- A replay build's "a state folder of its own" guard (`ediabasd/src/dev/replay_main.zig`, `dev/ediabasd-replay/Program.cs`) judges the resolved state folder, whichever source gave it: the default folder under `HOME` is refused, from `stateDir` as from `XDG_STATE_HOME`.

### S2. The Mac's latch (B3, B4, C5)

The Mac writes the engine's latch file, at `health.latchPath` as last reported, in the engines' format (`dev/golden/state-files.json`): `JSON.stringify(info, null, 2)` with the keys in this order, no trailing newline:

```json
{
  "at": "2026-12-09T10:00:00Z",
  "ecu": "NVE_65",
  "job": "STATUS_LESEN",
  "what": "mac",
  "reason": "stuck_exit",
  "concept": null,
  "frame": "",
  "frameLength": 0
}
```

- `at`: UTC to the second, `yyyy-MM-ddTHH:mm:ssZ`. `ecu`/`job`: the `job` request's names; `null` for `jobs`.
- `what` `"mac"` with `reason` one of `frame_refused`, `stuck_exit`, `request_lost`, `no_record`; or `what` `"mac_check"` with `reason` the TS rule's reason (`service`, `malformed`, `ambiguous`, `adapter`, `no_concept`, `unknown_concept`, `ds2`, `rule_unavailable`) and `concept` (`"010F"`, four upper-case hex digits), `frame` (spaced upper-case hex of the first 64 bytes) and `frameLength` of the refused frame.
- `dev/golden/mac-latch.json` (new, hand-written): `{ "comment": …, "cases": [ { "name", "given": {…}, "text": "<the file>", "message": "<the engines' frame_refused message for it>" } ] }`, three cases: `mac`/`stuck_exit` with ecu and job, `mac`/`request_lost` with nulls, `mac_check`/`service` with `"010F"`, `"83 12 F1 14 FF FF 98"`, 7. The Mac's writer test, `ediabasd/src/latch.zig`'s tests and `engine/ediabasd-net.Tests/RefusalLatchTests.cs` all read it.
- Write: `mkdirSync(dir, { recursive: true, mode: 0o700 })`; temp `join(dir, ".latch-mac-<pid>-<12 hex>.tmp")` written with `flag: "wx", mode: 0o600`; `linkSync(temp, latchPath)`; `EEXIST`: the latch there stands (first refusal kept); any other failure: kept in memory; the temp is always unlinked. Never `rename` over the path.
- Engines' message for such a latch (`latch.failure` in `ediabasd/src/latch.zig`, `LatchInfo.Failure` in `engine/ediabasd-net/RefusalLatch.cs`): for `what` `mac`: `The bridge stopped using the cable{at}: the Mac server latched it ({reason}){during}. Every job is refused until the owner runs "ediabasd unlatch" in a terminal.`; for `mac_check`: `The bridge stopped using the cable{at}: the Mac's own telegram check refused a frame the engine sent ({reason}){during}. Every job is refused until the owner runs "ediabasd unlatch" in a terminal.` (`{at}` and `{during}` as the existing sentence builds them). Every other `what` keeps today's sentence.

### S3. Mac texts (exact)

`{unlatch}` is the server's `unlatchCommand` (B2: always with `--config`).

- **Latched** (`frame_refused`, B4), a car tool while the engine's `health.latch` is set or the Mac holds a latch in memory:
  `The bridge is latched since {at}: {why}. Every job is refused until the owner runs "{unlatch}" in a terminal. Nothing was sent. Do not retry. Tell the user; only they can clear it. bridge_health shows the latch. Do not run it yourself.`
  `{why}`: `what` send/concept/break/line: `the frame gate refused a {what} ({reason})`, plus ` during {ecu} {job}` when both are set; `mac`/`frame_refused`: `the engine's frame gate refused a telegram`; `mac`/`stuck_exit`: `the engine did not stop a job and exited`; `mac`/`request_lost`: `the engine stopped answering during a job`; `mac`/`no_record`: `the engine did not say what it sent for a job`; `mac_check`: `this Mac's own telegram check refused a frame the engine sent ({frame}, concept {concept}, {reason})`; `latch`/`latch_file_unreadable`: `the latch file cannot be read`; anything else: `{what} ({reason})`. Held in memory only: after the first sentence add ` The Mac could not write the latch to {path} ({error code}), so it holds it until the MCP server restarts (restart Claude); the user should check that folder first.` and drop the `{unlatch}` sentence.
- **No persistent latch** (`config_error`, B4): `latchPath` null: `The engine keeps its refusal latch only in memory (it reported no latch file), so a refusal could not outlast it. Nothing was sent. Tell the user to check the engine's state folder; bridge_health shows it.` Folder not writable: `The engine's latch folder {dir} cannot be written ({error code}), so a refusal could not outlast the engine. Nothing was sent. Tell the user: it is stateDir in {configPath}, and it must be a folder this user can write.`
- **State folder from the environment** (`config_error`, B2): `The engine's state folder ({stateDir}) comes from the environment, not from its config, so a run from a terminal with other settings would keep another latch for the same cable. Nothing was sent. Tell the user to add "stateDir": "{stateDir}" to {configPath} and restart Claude (the engine reads stateDir only when it starts), then try again.`
- **Pin** (`engine_unavailable`, B5): mismatch: `ediabasd at {path} is not the build dev/update-mac.sh pinned: its SHA-256 starts {got12}, the pin (commit {commit}) says {want12}. Something rebuilt or replaced it since. Nothing was sent. Tell the user to run dev/update-mac.sh and restart Claude.` No pin for the checkout's build: `ediabasd at {path} is the checkout's build, which only dev/update-mac.sh may pin, and there is no pin for it ({why}). Nothing was sent. Tell the user to run dev/update-mac.sh and restart Claude.`
- **Engine without a sent log** (`config_error`, C5): `This engine ({engine} {version}) does not report what it sends, so this Mac cannot check it. Nothing was sent. Tell the user to update the engine (dev/update-mac.sh) and restart Claude.`
- **Second check, refused frame** (`telegram_not_allowed`, C5): `This Mac's own telegram check refused a frame the engine says it sent: {frame} under concept {concept} ({reason}). The job may have changed something on the car; its result is not shown. The bridge has stopped: every job is refused until the owner runs "{unlatch}" in a terminal. Never retry, and do not look for another job, ECU or tool; tell the user exactly what was refused. Do not run it yourself.`
- **Second check, no usable record** (`telegram_check_unavailable`, C5): `The engine did not say what it sent for this request ({why}), so this Mac could not check it; its result is not shown. The bridge has stopped: every job is refused until the owner runs "{unlatch}" in a terminal. Do not retry. Tell the user; only they can clear it. Do not run it yourself.` `{why}`: `no record in its answer`, `the record is incomplete`, `a job used the cable but no frame is listed`, `the record cannot be read: {detail}`.
- **Request lost on native, latched** (B4): `engineRequestLost`'s text gains, on native when the Mac latched: ` This Mac has latched the bridge: every job is refused until the owner runs "{unlatch}" in a terminal.` (the "ask again only if the result is still needed" clause is dropped then).

### S4. libkline's sent log (C1)

- `Session.sent: std.ArrayList(SentFrame)` in the session's allocator; `SentFrame = struct { concept: ?u32, bytes: []u8, status: enum { sent, failed, cancelled } }`. Caps: `max_sent_frames = 4096`, `max_sent_bytes = 1 << 20` per session.
- In `send`, after the gate accepts and the cancel check passes, **before** any byte is written: append the frame with status `sent`; if it cannot be appended (a cap, or out of memory), or a recording is configured and has failed (`rec_failed`, or `rec.?.failed`), return the new reason `not_recorded` and write nothing. Then the `send` recording event (with `"concept":N`), then the write. A write that fails or is cancelled part-way sets the entry's status to `failed`/`cancelled` and records `{"op":"sendfail","written":N,"reason":"io|cancelled|timeout"}` (`written`: the bytes `write(2)` accepted, `Port.write` changed to report it).
- `Reason.not_recorded = 11`, `KLINE_NOT_RECORDED = 11`, .NET `KlineReason.NotRecorded = 11`.
- `record_dir` given and `Writer.create` fails: the open succeeds, `rec_failed = true`, every send returns `not_recorded` (decision 6).
- Recording format version 3: `send` written before the write and carries `concept`; new op `sendfail`. The loader accepts both; strict replay skips `sendfail` as it skips `refused`; replay of a version 1 or 2 recording is unchanged.
- Zig API: `pub fn sentFrames(self: *const Session) []const SentFrame`. C ABI: `size_t kline_sent_count(const kline_t *k)`; `int kline_sent_frame(const kline_t *k, size_t i, uint8_t *buf, size_t cap, size_t *len, uint32_t *concept, int *has_concept, int *status)` (`KLINE_IO` for a bad index or null; `*len` is the whole length, at most `cap` bytes copied; status 0 sent, 1 failed, 2 cancelled).

### S5. `sent` on the wire (C2, C3)

Every stdio answer to `job` and `jobs` (ok or not, the front's own refusals included) carries a top-level `"sent"` after `"result"`/`"error"`:

```json
{"id":3,"ok":true,"result":{…},"sent":{"live":true,"complete":true,"frames":[{"concept":271,"hex":"82 12 F1 1A 80 9F","status":"sent"}]}}
```

- `live`: a cable session was opened during this request. `complete`: false only for a request that went stuck (its worker still owns the session; `frames` is then `[]`). `frames`: every frame of every session of the request in order, the screen's live resolution and `ENDE` included; `concept` an integer or null; `hex` spaced upper-case; `status` `sent`/`failed`/`cancelled`. At most 4096 frames are listed; beyond that `complete` is false.
- `health` gains `"sentLog": 1` (last key).
- No other method's answer carries `sent`.

### S6. The engine pin (B5)

`<repo>/engine-pin.json`, mode 0600, git-ignored, written by `dev/update-mac.sh` after a successful `ediabasd` build (temp file then `mv`):

```json
{
  "version": 1,
  "engines": [
    { "path": "/abs/real/path/ediabasd/zig-out/bin/ediabasd", "sha256": "<64 lower-case hex>", "commit": "<git rev-parse HEAD, with -dirty when the tree has changes>", "pinnedAt": "2026-12-09T10:00:00Z" }
  ]
}
```

`PINNED_ENGINE_PATH` (`mac-mcp/src/enginePin.ts`) = `fileURLToPath(new URL("../../ediabasd/zig-out/bin/ediabasd", import.meta.url))`; `DEFAULT_ENGINE_PIN_PATH` = `../../engine-pin.json` the same way.

---

# PR A: the engine and its build (A1 to A3)

## File structure (PR A)

```
ediabasd/src/ecu_folder.zig           readSgbdLinks: a .prg whose header type is 0 is GroupAsPrg   (A1)
ediabasd/src/describe.zig             readSgbdLinks maps GroupAsPrg to sgbd_unreadable                (A1)
ediabasd/src/interp/engine.zig        fileType: a type-0 file loaded as .prg is unreadable           (A1)
ediabasd/src/service/engine_runner.zig groupHash's GroupAsPrg runs nothing (A1); the variant's ECU rules (A2); tests
ediabasd/src/policy.zig               ecuRule(arena, ecu, job): deny.ecuJob / ecu_restricted / null   (A2)
ediabasd/src/service/runner.zig       Outcome/vtable: refusedRule                                     (A2)
ediabasd/src/service/service.zig      a runner refusal answers job_not_allowed with its rule          (A2)
ediabasd/src/testing/scripted_runner.zig  refused_rule                                                (A2)
ediabasd/build.zig, kline/build.zig   unsafe optimize modes refused; run waits for the tests          (A3)
ediabasd/src/root.zig                 buildBreaks/klineBuildBreaks hold both                          (A3)
ediabasd/README.md                    D70, D71; the ReleaseFast paragraph                             (A1-A3)
docs/api.md, docs/safety.md           job policy on the variant; group files                          (A1, A2)
```

### Task A1: ediabasd: a .prg whose header says group is refused, not run as a group

**Why:** M5. `ecu_folder.readSgbdLinks` (`ecu_folder.zig:82`) and `engine_runner.groupHash` (`:517-528`) decide "group" by extension; `interp/engine.zig:417-419` by the header's file type (u32 little-endian at 0x10, `fileType` at `:821-838`). A group's bytes under `X.prg` are screened as `X` and run as the variant `IDENTIFIKATION` picks, with no `variant_changed` guard.

**Files:** `ediabasd/src/ecu_folder.zig`, `ediabasd/src/describe.zig`, `ediabasd/src/interp/engine.zig`, `ediabasd/src/service/engine_runner.zig` (tests), `ediabasd/src/service/job_screen.zig` (one test), `ediabasd/README.md` (D71), `docs/api.md`.

**Behaviour.**
- `ecu_folder.ReadError` gains `GroupAsPrg`. `readSgbdLinks`, when it chose a `.prg` (`kind == "prg"`), reads the u32 at 0x10 of `data` (a file shorter than 0x14 bytes is `Unreadable`, as the interpreter already treats it); 0 is `error.GroupAsPrg`. A `.grp` is unchanged.
- `describe.readSgbdLinks` maps `GroupAsPrg` to `unreadable(arena, shown, "its header says it is a group file, but it is named .prg; rename it to .grp")` (code `sgbd_unreadable`). So `describe`, `describeFile` and the screen refuse it.
- `engine_runner.groupHash` maps `GroupAsPrg` to `error.Unreadable`, so `plan` answers `sysFailure()` (ruling P5-R25: a group check that cannot decide runs nothing) and `file` answers `.{ .file = ecu }`, whose screen read then fails closed with the message above.
- `interp/engine.zig` `fileType`: remember whether the `.prg` load succeeded; a `.prg` whose type is 0 returns `.{ .failure = .{ .failed = unreadable_message } }`, so no path resolves a group through a `.prg` name. Every other switch over `ReadError`/`FileReadError` handles `GroupAsPrg` like `Unreadable` (the compiler lists them).

- [ ] **Step 1: Write the failing tests**

`engine_runner.zig`, beside the group tests (the reviewer's case, with the expectations this task makes true):

```zig
test "a .prg whose header says group is not screened as itself and not run as its variant" {
    const t = try Rig.create(.{});
    defer t.destroy();
    const a = t.arena.allocator();
    const g_bytes = try t.tmp.dir.readFileAlloc(testing.io, "ecu/g.grp", a, .unlimited);
    try t.tmp.dir.writeFile(testing.io, .{ .sub_path = "ecu/g.prg", .data = g_bytes });
    t.rr().begin();
    // The screen is given G itself, whose read now fails closed (job_screen's test below).
    try testing.expectEqualStrings("G", (try t.rr().file(a, "G")).file);
    // The group check cannot decide: nothing runs, and t.prg's J is never reached.
    try t.expectFailed(.{ .ecu = "G", .job = "J" }, @intFromEnum(sys_0000), errors.text(sys_0000));
}
```

(Use the Rig's existing failure helper; if `expectFailed` takes the code differently, follow its other callers.)

`ecu_folder.zig`:

```zig
test "readSgbdLinks: a .prg with file type 0 is GroupAsPrg; the same bytes as .grp are a group" {
    // Build a minimal type-0 file (the fixtures' group builder, or 0x14 bytes with 0 at 0x10).
    // .prg -> error.GroupAsPrg (links .follow and .missing); .grp -> .type "grp"; a type-1 .prg -> "prg".
}
```

`job_screen.zig`: a screen of an allowed pattern job on such an `X.prg` answers `sgbd_unreadable` with the message above. `interp/engine.zig`: `resolveSgbd("X")` on a folder holding only the type-0 `X.prg` fails with the unreadable message and runs no `IDENTIFIKATION` (count the loader's loads of `X.grp`: none).

- [ ] **Step 2: Run and see them fail** (`-Dtest-filter=` each name). Expected: the runner test answers `ready`, the others find no error.
- [ ] **Step 3: Implement** as "Behaviour" says.
- [ ] **Step 4: Docs.** `ediabasd/README.md` D71 (proposed, to be confirmed by Ryan; sweep M5, safety): "A `.prg` whose header gives file type 0 (a group) is refused wherever the Ecu folder is read (`sgbd_unreadable`; a job on it runs nothing). The .NET engine decides by extension, as before." `docs/api.md`, the `sgbd_unreadable` row: add "or a `.prg` whose header says it is a group file (Zig engine)".
- [ ] **Step 5: Suites and commit.** Zig. Subject: `ediabasd: a .prg whose header says group is refused, not screened as itself and run as its variant`.

### Task A2: ediabasd: deny.ecuJobs and restricted ECUs apply to the variant a group resolves to

**Why:** M4. `Policy.evaluate` (`policy.zig:47-102`) sees only the requested name (`service.zig:206`). The runner knows the variant before `executeJob` (`engine_runner.zig:581-645`: `variant` from the cache or the car, `resolved` after `resolveSgbd`).

**Files:** `ediabasd/src/policy.zig`, `ediabasd/src/service/engine_runner.zig`, `ediabasd/src/service/runner.zig`, `ediabasd/src/service/service.zig`, `ediabasd/src/testing/scripted_runner.zig`, wherever `EngineRunner.Options` is filled (front/main; the compiler lists them), `ediabasd/README.md` (D70), `docs/api.md` ("Job policy"), `docs/safety.md` (the policy row).

**Behaviour.**
- `Policy.ecuRule(self, arena, ecu, job) Allocator.Error!?[]const u8`: not loaded: `"rule_unavailable"`. Upper-cases both (ASCII, no shape rule: a variant may hold `-`); `deny_ecu_jobs.get(E)` containing `J`: `"deny.ecuJob"`; `restricted.get(E)` not containing `J`: `"ecu_restricted"`; else null. Steps 3a/3b and 5 to 7 already ran on the requested name.
- `EngineRunner.Options.policy: *const policy.Policy` (required).
- In `runPlan`, once the file the job will run is known and is a group's variant: the cached `variant` before `ed.resolveSgbd` (when `p.variant` or a resolution set it), and `resolved` after it (the live case, after the `variant_changed` check): `if (try self.options.policy.ecuRule(a, v, p.job)) |rule|` the outcome is `.{ .state = .failed, .refused_rule = rule, .refused_ecu = v }` and the job is not executed. Not for `p.kind == .resolve` (no job runs) and not for `ENDE`.
- `runner.zig`: `Outcome` gains `refused_rule: ?[]const u8 = null, refused_ecu: ?[]const u8 = null`; `VTable.refused: *const fn (ctx) ?Refused` (`Refused = struct { rule, ecu }`), valid as `failure` is.
- `service.zig`, where a failed job is turned into its answer: when `runner.refused()` is set, the item's answer is `describe.refused(arena, <variant>, job, rule)` (`job_not_allowed`, 403), the audit rule is that rule, and the message is followed by ` ({ecu} is {variant} on this car.)`. A batch goes on with its next item, as any `job_not_allowed`.
- `scripted_runner.zig` gains a scripted `refused` answer.

- [ ] **Step 1: Write the failing tests**
  - `policy.zig`: `ecuRule` cases: a denied pair; a restricted ECU with a job on and off its list; a name with `-` and lower case; an unloaded policy; an ECU in neither list.
  - `engine_runner.zig` (Rig with a policy built by `policy.parse` from a small JSON whose `deny.ecuJobs` has `T: ["J"]`): a live job `G/J` resolving to `t` fails with `refused_rule = "deny.ecuJob"`, `refused_ecu = "T"`, and `t.prg`'s `J` is not executed (the Rig's executed-jobs record, or a job whose effect is visible). Same with a cached variant. Same with `restricted: { T: ["OTHER"] }` → `ecu_restricted`. A policy without those entries runs `J` (`ready`).
  - `service.zig` (scripted runner): a scripted `refused` makes `job` answer `job_not_allowed` with the variant sentence and audit rule `deny.ecuJob`; in `jobs` the next item still runs.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Docs.** README D70 (proposed, to be confirmed by Ryan; sweep M4, safety): "The Zig engine applies `deny.ecuJobs` and restricted ECUs to the variant a group resolves to, before the job runs, and answers `job_not_allowed`; the .NET engine and the VM judge the requested name only." `docs/api.md` "Job policy": a sentence saying the same. `docs/safety.md`, the policy row: replace the sentence that the ECU rules apply to the name asked for with this one for the Zig engine.
- [ ] **Step 5: Suites and commit.** Zig. Subject: `ediabasd: deny.ecuJobs and restricted ECUs apply to the variant a group resolves to, before the job runs`.

### Task A3: build: ReleaseFast and ReleaseSmall are refused, and run waits for the tests

**Why:** M15 (`ediabasd/build.zig:233-235`: `run` builds and runs `exe` without `core_tests`), M16 (`ediabasd/build.zig:5`, `kline/build.zig:5`: any optimize mode).

**Files:** `ediabasd/build.zig`, `kline/build.zig`, `ediabasd/src/root.zig` (`buildBreaks`, `klineBuildBreaks` and their tests), `ediabasd/README.md:50-53`, `kline/README.md` (build section).

**Behaviour.**
- Both `build.zig`, directly after `const optimize = b.standardOptimizeOption(.{});`:
  ```zig
  // Debug or ReleaseSafe only: ReleaseFast and ReleaseSmall take the bounds and overflow checks
  // out of the frame gate and of every parser of file and cable bytes (sweep M16).
  if (optimize == .ReleaseFast or optimize == .ReleaseSmall) @panic("this build is Debug or ReleaseSafe only (-Doptimize=ReleaseSafe for the car)");
  ```
- `ediabasd/build.zig`: `run_cmd.step.dependOn(core_tests);` before the `run` step is made (a filtered build still runs it: a `run` with a filter runs only the filtered tests first, which is acceptable; say so in the comment). `kline/build.zig`: `run_cmd.step.dependOn(test_step);` (its CLI opens devices too).
- `root.zig` `buildBreaks`: also returns `"builds an optimize mode without bounds checks"` unless the token sequence `if ( optimize == . ReleaseFast or optimize == . ReleaseSmall ) @panic (` occurs before the first `addModule`; and `"runs ediabasd without waiting for its tests"` unless `run_cmd . step . dependOn ( core_tests )` occurs. `klineBuildBreaks` requires the same optimize guard. (`@panic` is a builtin, not a method: `build_calls` is unchanged.)

- [ ] **Step 1: Write the failing tests.** In `root.zig`, beside the existing build-file tests, mutation cases in the file's style: the current text with the guard removed, with `.ReleaseSmall` dropped from it, and with the `run_cmd` dependency removed, each giving its reason; the real `build.zig` and `kline/build.zig` giving null. Before implementing, also run by hand (red): `(cd ediabasd && $G /opt/homebrew/bin/zig build -Doptimize=ReleaseFast --help)` exits 0 today.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** Green by hand: the same command exits non-zero printing the panic text; `zig build -Doptimize=ReleaseSafe --help` still exits 0; same in `kline/`.
- [ ] **Step 4: Docs.** `ediabasd/README.md:50-53`: "ReleaseFast and ReleaseSmall are refused by `build.zig` (they remove the bounds checks…); `zig build run` runs the tests first." `kline/README.md`: one sentence the same.
- [ ] **Step 5: Suites and commit.** kline, Zig, and `dev/test/update-mac.test.ts` through `test:dev` (unchanged; it uses a stub zig). Subject: `build: ReleaseFast and ReleaseSmall are refused, and zig build run waits for the tests`.

---

# PR B: the latch folder, the Mac's latch and the engine pin (B1 to B5)

## File structure (PR B)

| File | Task | What changes |
|---|---|---|
| `ediabasd/src/config.zig`, `ediabasd/src/health.zig` | B1 | `stateDir`, `state_dir_from`, `stateDirFrom` |
| `engine/ediabasd-net/NativeConfig.cs`, `Front.cs` (`NativeHealth`) | B1 | the same |
| `ediabasd/src/dev/replay_main.zig`, `dev/ediabasd-replay/Program.cs` | B1 | the guard judges the resolved folder |
| `dev/golden/health-folders.json` | B1 | keys, `stateDirFrom`, four cases |
| `engine/ediabasd-net.Tests/NativeConfigTests.cs`, `FrontTests.cs`, `ediabasd/src/config.zig` tests | B1 | |
| `mac-mcp/src/config.ts`, `mac-mcp/src/server.ts`, `mac-mcp/src/nativeClient.ts` | B2 | `--config` always; the state-folder check; the unlatch command |
| `ediabasd/src/latch.zig`, `engine/ediabasd-net/RefusalLatch.cs`, `dev/golden/mac-latch.json` (new) | B3 | the engines word a Mac latch |
| `mac-mcp/src/macLatch.ts` (new), `mac-mcp/test/macLatch.test.ts` (new) | B3 | write, observe, refuse |
| `mac-mcp/src/nativeClient.ts`, `server.ts`, `errors.ts`, `format.ts`; `test/nativeClient.test.ts`, `nativeTools.test.ts`, `stubEngine.ts` | B4 | wiring |
| `dev/update-mac.sh`, `.gitignore`, `dev/test/update-mac.test.ts` | B5 | the pin |
| `mac-mcp/src/enginePin.ts` (new), `mac-mcp/test/enginePin.test.ts` (new), `nativeClient.ts`, `server.ts`, `format.ts` | B5 | the check |
| `docs/api.md`, `docs/safety.md`, `docs/tools.md`, `docs/install.md`, `mac-mcp/README.md`, `skills/bimmer-bridge/references/errors.md`, `ediabasd/README.md` (D72) | B1-B5 | |

### Task B1: engines: the state folder can come from the config, and health says where it came from

**Behaviour:** S1, in both engines.

- [ ] **Step 1: Write the failing tests.**
  - `dev/golden/health-folders.json` (hand-written; edit it): `keys` gains `"stateDirFrom"` after `"stateDir"`; every existing case's `expect` gains `"stateDirFrom": "environment"`; new cases: `"stateDir wins over XDG_STATE_HOME"` (env `XDG_STATE_HOME: $ROOT/xdg`, config `stateDir: $ROOT/own`, expect latchPath `$ROOT/own/latch.json`, stateDir `$ROOT/own`, from `config`); `"stateDir as written: no app folder added, a trailing slash kept"` (config `stateDir: $ROOT/own/`, expect stateDir `$ROOT/own/` and latchPath as each engine's path join gives it; write down what `Path.Combine` gives first, make the Zig join agree, and record it in the case); `"stateDir with no HOME and no XDG"` (env `{}`, config `stateDir: $ROOT/own` → loads, from `config`); `"blank stateDir is not set"` (`" "` → environment).
  - Zig `config.zig` and `NativeConfigTests.cs`: a relative `stateDir` (`"state"`) and `"~/s"` give `stateDir: must be an absolute path (got state)`; with no HOME/XDG and no `stateDir` the old error stands.
  - `replay_main.zig`'s and `ReplayBuildTests.cs`'s guard tests: a config whose `stateDir` is `<HOME>/.local/state/bimmer-bridge` is refused as the default folder; one with its own `stateDir` and no `XDG_STATE_HOME` starts.
- [ ] **Step 2: Run and see them fail** (Zig filtered; .NET `--filter`).
- [ ] **Step 3: Implement** in both engines and both replay guards.
- [ ] **Step 4: Docs.** `docs/api.md` Config paragraph (`:1010` area): add `stateDir` to the key list ("the folder for `latch.json`, `audit.log` and `variants.json`, an absolute path used as written; absent, `$XDG_STATE_HOME/bimmer-bridge`, else `~/.local/state/bimmer-bridge`"), and the `unlatch` paragraph (`:1034-1046`): "The state directory is `stateDir` from the config, else …"; drop "it does not choose the latch file" and say the config chooses it when it has `stateDir`. `health` field list: `stateDirFrom`. `docs/safety.md` row 7: the paths sentence names `stateDir` first. `engine/README.md` if it lists keys.
- [ ] **Step 5: Suites and commit.** Zig, .NET, Mac (the stub engine's health is unaffected until B2). Subject: `engines: the state folder can come from the config's stateDir, and health says where it came from`.

### Task B2: Mac: the engine always gets --config, and a car tool needs a state folder from it

**Behaviour.**
- `config.ts`: on native, `ediabasdConfig` is always set: the configured value, else `defaultEngineConfigPath(env, home)` = `$XDG_CONFIG_HOME/bimmer-bridge/config.json` when `XDG_CONFIG_HOME` is absolute, else `<home>/.config/bimmer-bridge/config.json` (the engines' rule, `config.zig` `defaultPath`). Type stays `string | undefined` (undefined on the VM backend).
- `server.ts:1594-1597`: the unlatch command is always `<ediabasd> --config <config> unlatch`; the comment says the config's `stateDir` decides the folder (fixes the report's mismatch).
- `NativeHealthSchema` gains `stateDirFrom: z.enum(["config", "environment"]).nullable().optional()`.
- `preflight()` (native) gains an option object: `preflight({ describes, sendsJobs })`. Every handler of a tool in `CAR_TOOLS` passes `sendsJobs: true` (the calls at `server.ts:800`, `825`, `952`, `989`, `1042`, `1104`, `1134`, `1271`, `1313` are those that need it; check each against `CAR_TOOLS`). With `sendsJobs`, unless `h.cable.state === "replay"`, `h.stateDirFrom !== "config"` throws S3's state-folder `config_error` (`{stateDir}` = `h.stateDir ?? "(none)"`, `{configPath}` = the server's engine config path, passed in `parts`).
- `mac-mcp/test/stubEngine.ts`: the default health reports `stateDirFrom: "config"`.

- [ ] **Step 1: Failing tests.** `config.test.ts`: native with no `ediabasdConfig` gets the XDG/HOME default; a relative `XDG_CONFIG_HOME` is ignored. `nativeClient.test.ts`/`server.test.ts`: the spawn args always hold `--config`; the `bridge_health` unlatch line always has `--config`. `nativeTools.test.ts`: `ediabas_job` with health `stateDirFrom: "environment"` is `config_error` with S3's text and no `job` request reaches the stub; the same with `cable.state: "replay"` runs; `ediabas_list_ecus` and `ediabas_describe` still answer.
- [ ] **Step 2: Run and see them fail.** **Step 3: Implement.**
- [ ] **Step 4: Docs.** `docs/tools.md` (bridge_health and the `config_error` row), `docs/install.md` (the engine config: add `stateDir`), `mac-mcp/README.md` (native setup), skill `references/errors.md` (`config_error` on native: the state folder).
- [ ] **Step 5: Suites and commit.** Mac. Subject: `Mac: the engine always gets --config, and a car tool needs the engine's state folder to come from it`.

**Plan 7 merge note.** `config.ts` near `ediabasdPath`: plan 7 changes the default path on the line above; keep both. `server.ts` `preflight()`: plan 7 removes the describe-engine block; the new option object and check sit before it and stay.

### Task B3: engines and Mac: a latch the Mac writes, worded as the Mac's

**Behaviour:** S2. `mac-mcp/src/macLatch.ts`:

```ts
export type MacLatchEvent =
  | { what: "mac"; reason: "frame_refused" | "stuck_exit" | "request_lost" | "no_record"; ecu: string | null; job: string | null }
  | { what: "mac_check"; reason: string; ecu: string | null; job: string | null; concept: number | null; frame: Uint8Array };

export interface LatchInfo { at: string; ecu: string | null; job: string | null; what: string; reason: string; concept: string | null; frame: string; frameLength: number }

export class MacLatch {
  constructor(o: { now: () => number; log: (m: string) => void; fs?: LatchFs });
  /** The engine's latchPath and latch from a health answer; clears a latch this Mac wrote once the engine reports none at the same path (the owner ran unlatch). */
  observe(h: { latchPath?: string | null; latch?: unknown }): void;
  /** Writes the latch at the last observed latchPath (S2), never replacing one; keeps it in memory when there is no path or the write fails. */
  set(e: MacLatchEvent): void;
  /** The latch held only in memory, if any, with where and why it could not be written. */
  memoryOnly(): { info: LatchInfo; path: string | null; error: string } | null;
}
export function latchText(info: LatchInfo): string; // exactly the file S2 shows
```

The engines: `latch.zig`'s `failure` and `RefusalLatch.cs`'s `LatchInfo.Failure` branch on `what` per S2's two sentences.

- [ ] **Step 1: Failing tests.** Create `dev/golden/mac-latch.json` (S2). `macLatch.test.ts` (temp folders): `set` writes the case's `text` byte for byte, mode 0600, in a folder made 0700; a second `set` does not replace it; an existing engine latch is not replaced; an unwritable folder (chmod 0500) keeps it in memory and `memoryOnly()` names the path and `EACCES`; no `observe` yet: memory; `observe` with `latch: null` after a write clears the memory record; no temp file is left in any case. `latch.zig` and `RefusalLatchTests.cs`: each case's `text` read back gives `given` and the `frame_refused` message `message` (Zig: `addAnonymousImport("mac_latch", …)` in `build.zig`, an allowed method).
- [ ] **Step 2: Run and see them fail.** **Step 3: Implement.**
- [ ] **Step 4: Docs.** README D72 (proposed, to be confirmed by Ryan; sweep item 6): the Mac's latch, its words, both engines. `docs/api.md` "The latch": a paragraph on a latch written by the Mac server (`what` `mac`/`mac_check`), cleared by `ediabasd unlatch` like any.
- [ ] **Step 5: Suites and commit.** Zig, .NET, Mac. Subject: `engines and Mac: a latch the Mac server writes is the engines' own latch file, worded as the Mac's`.

### Task B4: Mac: a refused frame, a stuck exit or a lost job latches the bridge

**Behaviour.**
- `NativeClientOptions.onLatch?: (e: MacLatchEvent) => void`. In `send()`, for a `job`/`jobs` request (`runsJob`): an answer whose `error.code` is `frame_refused` → `{ what: "mac", reason: "frame_refused" }`; the timeout kill or `child.gone` → `request_lost`. In `proc.on("exit")`: `code === 3` → `stuck_exit` (ecu/job of the request in flight, else null). `ecu`/`job` from `describeTarget` for `job`, null for `jobs`. The describe engine gets no `onLatch`.
- `server.ts`: one `MacLatch` per native server; `onLatch: (e) => macLatch.set(e)`. In `preflight()` with `sendsJobs`, after the health and gate checks: `macLatch.observe(h)`; then in order: `h.latch` set → S3 latched; `macLatch.memoryOnly()` → S3 latched (memory form); `h.latchPath` null → S3 no-persistent-latch; `dirname(h.latchPath)` not writable (`accessSync(W_OK)`; `ENOENT`: `mkdirSync(recursive, 0o700)` then again) → S3 folder form. The thrown errors are `frame_refused` / `config_error`.
- `errors.ts`: `engineRequestLost(latchedHint?: string)` appends S3's request-lost sentence when given; `NativeClient` passes it (the server gives the client the unlatch command).
- `format.ts` `formatBridgeHealth`: a held memory-only latch adds one line `WARNING: this Mac holds a latch in memory (…why…); every job is refused until the MCP server restarts.`
- `stubEngine.ts`: default `latchPath` inside a temp state folder the stub creates (writable), `latch: null`.

- [ ] **Step 1: Failing tests.** `nativeClient.test.ts` (fake spawn): `frame_refused` answer to `job` calls `onLatch` once with `frame_refused` and the names; the timeout kill during `job` → `request_lost`; exit 3 after an answer → `stuck_exit`; a `describe` timeout → no `onLatch`. `nativeTools.test.ts`: (1) `ediabas_job` answered `frame_refused` writes `latch.json` in the stub's state folder with `what: "mac"` only if the engine left none (the stub writes none), and the next `ediabas_job` is refused with S3's latched text before any `job` reaches the stub; (2) after the test removes `latch.json` (as unlatch does) the next call runs; (3) health `latchPath: null` → `config_error`; (4) a read-only state folder → `config_error`; (5) exit 3 → next call refused; (6) `ediabas_fault_text` and `ediabas_list_ecus` are not refused while latched.
- [ ] **Step 2: Run and see them fail.** **Step 3: Implement.**
- [ ] **Step 4: Docs.** `docs/safety.md` row 3a (the Mac's persistent latch: what sets it, where it is written, what clears it) and row 7 (the one write the Mac makes); `docs/tools.md` (`frame_refused` row: "or the Mac's own latch"; `ediabas_request_lost` on native latches); `docs/api.md` "How long the Mac waits" (a kill during a job latches); skill `references/errors.md` and `SKILL.md` (`[ediabas_request_lost]` on native: latched, tell the user).
- [ ] **Step 5: Suites and commit.** Mac. Subject: `Mac: a refused frame, a stuck exit or a job request lost to the engine latches the bridge until the owner runs unlatch`.

**Plan 7 merge note.** `nativeClient.ts` `send()`/`ensureChild()` and `errors.ts` `engineRequestLost`: plan 7 rewords nearby native texts; keep both, the latched sentence last. `format.ts`: plan 7 changes `formatBridgeHealth`'s parameters; add the warning line after its latch line.

### Task B5: the engine binary is pinned by dev/update-mac.sh and checked before each start

**Behaviour:** S6 and decision 4.
- `dev/update-mac.sh`, after the `ediabasd` build: `bin="$repo/ediabasd/zig-out/bin/ediabasd"`; `real=$(cd "$(dirname "$bin")" && pwd -P)/ediabasd`; `sha=$(shasum -a 256 "$bin" | cut -d' ' -f1)`; `commit=$(git -C "$repo" rev-parse HEAD 2>/dev/null || echo unknown)`, with `-dirty` when `git status --porcelain --untracked-files=no` is not empty; write S6's JSON (`umask 077`, temp then `mv`). Print `Pinned: <real> (sha256 <first 12>)`. Nothing with `--no-engine`. A failed build writes nothing (the script stops first). `.gitignore`: `engine-pin.json` under "secrets and machine-local data".
- `mac-mcp/src/enginePin.ts`: `checkEnginePin(binary: string, o?: { pinPath?: string; pinnedPath?: string; fs? }): { ok: true; pinned: { commit: string; pinnedAt: string } | null } | { ok: false; message: string }`. `realpathSync(binary)` (a missing binary: `ok: true, pinned: null`; the spawn reports it as today). Read and validate the pin (version 1, `engines` array of the four strings, `sha256` 64 hex); an entry whose `realpathSync(path)` equals the binary's: hash the binary (`createHash("sha256")` over `readFileSync`) and compare, mismatch → S3 mismatch text. No entry and the binary's real path is `realpathSync(PINNED_ENGINE_PATH)` → S3 no-pin text (`{why}`: `no file at <pinPath>`, `it does not parse`, `it has no entry for this path`). Otherwise `pinned: null`.
- `NativeClientOptions.verifyBinary?: () => string | null` called in `ensureChild()` before `spawnFn`; a message → reject with `engineUnavailable`'s shape but that message (a new `enginePinMismatch(message)` in `errors.ts`, code `engine_unavailable`). `server.ts` passes `() => { const r = checkEnginePin(path); return r.ok ? null : r.message; }` for the job engine and the describe engine; `deps.enginePin` overrides it in tests (the existing tests pass `() => null`).
- `bridge_health` (native) gains `Engine pin: matches (commit <c>, pinned <date>)` or `Engine pin: not pinned (<path> is not the checkout's build)`.

- [ ] **Step 1: Failing tests.** `dev/test/update-mac.test.ts`: with a stub `zig` whose `build` in `ediabasd/` writes `zig-out/bin/ediabasd` (a few bytes), `--engine-only` writes `engine-pin.json` with that file's real path and SHA-256, mode 0600, commit `unknown` (no git in the temp tree), and prints `Pinned:`; a failing build writes none; `--no-engine` leaves an existing pin as it is. `enginePin.test.ts`: matches; mismatch (S3 text with both 12-digit prefixes); no pin file for `pinnedPath` → no-pin text; an unpinned other path → ok/null; a symlink to the pinned binary is judged as the binary; a pin file that does not parse fails closed for the pinned path. `nativeClient.test.ts`: `verifyBinary` returning a message → `engine_unavailable` with it, and `spawn` never called.
- [ ] **Step 2: Run and see them fail.** **Step 3: Implement.**
- [ ] **Step 4: Docs.** `docs/install.md` and `mac-mcp/README.md`: what the pin is, that any other `zig build` in `ediabasd/` makes the bridge refuse until `dev/update-mac.sh` runs again; `docs/safety.md` parity row "The installed agent is a deliberate install": native now checks a pin (the install outside the checkout is plan 11 task 10); `docs/tools.md` (`engine_unavailable`: the pin).
- [ ] **Step 5: Suites and commit.** Mac (`test:dev` runs the script test). Subject: `dev, Mac: dev/update-mac.sh pins the engine it built, and the Mac starts no other build at that path`.

**Plan 7 merge note.** After plan 7, `DEFAULT_EDIABASD_PATH` equals `PINNED_ENGINE_PATH`: keep both constants; plan 7's rollback to the .NET engine through `dev/reference-engine.sh` is an unpinned path and runs, shown as "not pinned".

---

# PR C: the second, independent check (C1 to C5)

Base: PR B's branch (it uses `MacLatch`, the S3 texts and `preflight({ sendsJobs })`).

## File structure (PR C)

```
kline/src/session.zig        sent log, not_recorded, rec_failed, send recorded before the write   (C1)
kline/src/port.zig           write reports the bytes written before an error                      (C1)
kline/src/recording.zig      format 3: send.concept, op sendfail; loader and strict replay         (C1)
kline/src/capi.zig, include/kline.h, README.md   kline_sent_count, kline_sent_frame, KLINE_NOT_RECORDED (C1)
ediabasd/src/link/obd.zig    disconnect keeps the session's frames; Obd.sentFrames               (C2)
ediabasd/src/link/live.zig   Live.sentFrames                                                     (C2)
ediabasd/src/service/{runner,engine_runner,service}.zig, testing/scripted_runner.zig  the request's sent record (C2)
ediabasd/src/front.zig, stdio.zig, health.zig, cli.zig   "sent" on job/jobs answers; sentLog: 1    (C2)
engine/EdiabasLib.Native/{KlineNative,KlineTransport}.cs, engine/ediabasd-net/{NativeEdiabasApi,Front,StdioServer}.cs (C3)
dev/golden/stdio-cases.json, request-cases.json, job-cases.json, health-folders.json (keys)   regenerated (C2, C3)
mac-mcp/src/sentCheck.ts (new), test/sentCheck.test.ts (new), test/telegramRuleIndependence.test.ts (new) (C4)
mac-mcp/src/nativeClient.ts, server.ts, errors.ts, apiTypes.ts; test/nativeClient.test.ts, nativeTools.test.ts, stubEngine.ts (C5)
docs/api.md, docs/safety.md, docs/tools.md, kline/README.md, ediabasd/README.md (D73), skills/bimmer-bridge/references/errors.md
```

### Task C1: kline: every frame is logged before it is written, and a send that cannot be logged is not written

**Behaviour:** S4.

**Note on the one other caller of `Port.write`:** `kline/src/cli.zig:300` (the latency measurement writes `U`, 0x55, with no gate and no concept). It is a dev command, not libkline's API, and is left as it is; the structure test below allows exactly that caller.

- [ ] **Step 1: Failing tests** (`session.zig`, over ptys, the file's helpers):
  - `"every accepted send is in sentFrames before its bytes reach the port, with the concept in force"`: concept BMW-FAST, send `ident`; read the master; `sentFrames()` has one entry, concept 0x010F, the bytes, `sent`. Also: a gate-refused send is not in the log.
  - `"a send cancelled part-way is logged as cancelled, and recorded with sendfail"`: inter-byte 20 ms, cancel from a thread after the first byte; status `cancelled`; the recording holds `send` (with `"concept":271`) **before** any recv and a `sendfail` with `written` ≥ 1.
  - `"a write that fails is logged as failed"`: close the pty master first; status `failed`, `sendfail` reason `io`.
  - `"a record_dir that cannot be recorded to refuses every send, and writes nothing"`: `record_dir` a path under a file; open succeeds; send → `not_recorded`; the master reads nothing.
  - `"the sent log's caps refuse the next send with not_recorded"`: lower the caps through a test-only field, or send 4097 one-byte… (use a `max_frames` field defaulted to 4096 so the test sets 2).
  - `recording.zig`: a version-3 file with `sendfail` loads; strict replay skips it; a version-2 file still replays (existing tests).
  - `capi.zig`: `kline_sent_count`/`kline_sent_frame` over a pty: count, bytes, concept, status; index out of range → `KLINE_IO`; a short `cap` copies `cap` bytes and reports the whole length; null handle → 0 / `KLINE_IO`.
  - A structure test (`session.zig`): `@embedFile` of `session.zig`, `capi.zig`, `cli.zig`: `.write(` on a `Port` appears only in `writePaced` and in `cli.zig`'s latency command.
- [ ] **Step 2: Run and see them fail.** **Step 3: Implement** (S4). `Port.write(self, bytes, written: *usize)`; update its callers.
- [ ] **Step 4: Docs.** `kline/include/kline.h` (the two functions, the reason, `kline_open`'s record_dir sentence: "a record_dir that cannot be written refuses every send with KLINE_NOT_RECORDED"); `kline/README.md` (recording format 3; the sent log; "a send is logged before it is written"); `docs/safety.md` row 3a (the sent log).
- [ ] **Step 5: Suites and commit.** kline, Zig, .NET (the binding's Reason enum gains `NotRecorded = 11` here, with a test that `kline_send` on such a handle maps to it). Subject: `kline: every frame is logged before it is written, with its concept, and a send that cannot be logged or recorded is not written`.

### Task C2: ediabasd: every job and jobs answer carries what the request sent

**Behaviour:** S5, Zig.
- `link/obd.zig` `disconnect`: before `self.opener.close(s)`, append copies of `s.sentFrames()` to `self.sent` (the Obd's arena; `self.sent_overflow = true` past 4096 frames). `Obd.sentFrames()`, `Obd.sessions_opened` (counted in `take`). `Live.sentFrames()`/`Live.wasLive()` pass them through.
- `engine_runner.endRequest`: after the latch read and before `destroyBox`, close the Live's session (it is handed back, so its frames are in) and copy the frames into `request_arena` as `SentRecord { live: bool, complete: bool, frames: []const Frame }`; a stuck request: `{ live = true, complete = false, frames = &.{} }`; no live box: `{ live = false, complete = true }`. `Runner.VTable.sent: *const fn (ctx) SentRecord`.
- `service.zig` `runJob`/`runJobs`: after `endWith`, the outcome carries the runner's record (`describe.Outcome` stays; the service returns `{ outcome, sent }` through a new `JobAnswer`, or stores it for the front: choose one and keep it to these two functions). A request the service refuses before `begin` has `{ live = false, complete = true, frames = [] }`.
- `front.zig`: `Response` for `job`/`jobs` carries `sent: ?Value`; the front's own refusals (latch, gate, policy, parse) get the not-live record. `stdio.zig` `write` puts `"sent"` after `"result"`/`"error"` when present. `cli.zig`'s `job` (replay build) prints it too.
- `health.zig`: `"sentLog": 1` last.

- [ ] **Step 1: Failing tests.** `stdio.zig`: a `job` on the replay cable (an existing job-cases recording) answers keys `id, ok, result, sent`; `sent.live` true; `frames[0].hex` equals the recording's first send; `status` `sent`; a `describe` answer has no `sent`; a latched `job` has `sent: { live: false, complete: true, frames: [] }`. `engine_runner.zig`: a two-job request lists both jobs' frames and `ENDE`'s in order; a reconnect within a request keeps the first session's frames; a stuck request answers `complete: false`. `health.zig`: `sentLog` is 1 and last (update `expectKeys` and `health-folders.json`'s `keys`).
- [ ] **Step 2: Run and see them fail.** **Step 3: Implement.**
- [ ] **Step 4: Golden.** `stdio-cases.json`, `request-cases.json` and `job-cases.json` carry `sent` where both engines now give it; regenerate after C3 (the .NET writer) — in C2 the Zig tests compare everything but `sent` against them, which C3 removes. Say so in the commit body.
- [ ] **Step 5: Docs.** `docs/api.md` (`job`/`jobs` answer: `sent`; `health`: `sentLog`). README D73 (proposed, sweep item 4): what `sent` holds, for which requests.
- [ ] **Step 6: Suites and commit.** Zig. Subject: `ediabasd: every job and jobs answer carries the frames libkline wrote for the request`.

### Task C3: .NET engine: the same sent record, from the binding

**Behaviour:** S5 in the reference. `KlineNative.cs`: the two P/Invokes. `KlineTransport.cs`: `Disconnect` copies the handle's frames (`kline_sent_count`/`kline_sent_frame`) into `Sent` (a list kept after close, as `ReplayMismatch` is) and counts opens; `NativeEdiabasApi.DisposeLive` gathers every transport's frames of the request into `LastSent`; a stuck request: `Complete = false`. `Front.cs` `FrontResponse` gains `Sent` for `job`/`jobs`; `StdioServer.cs` writes `"sent"` after `result`/`error`. `NativeHealth` gains `SentLog = 1` last.

- [ ] **Step 1: Failing tests.** `EdiabasLib.Native.Tests`: over a replay, `KlineTransport.Sent` after `Disconnect` matches the recording's sends. `ediabasd-net.Tests` `StdioServerTests`/`FrontTests`: the keys and values as in C2's Zig tests; `Health_FolderCases` with the new `keys`.
- [ ] **Step 2: Run and see them fail.** **Step 3: Implement.**
- [ ] **Step 4: Regenerate** `stdio-cases.json`, `request-cases.json`, `job-cases.json` (`BIMMER_WRITE_FIXTURES=1` on their writers, as `dev/golden/README.md` says); drop C2's "everything but `sent`" exception in the Zig tests; both engines must now agree on `sent`.
- [ ] **Step 5: Suites and commit.** Zig, .NET. Subject: `engines: the .NET engine returns the request's frames too, and both are held to the same golden answers`.

### Task C4: Mac: judging a request's frames with the Mac's own rule

**Behaviour.** `mac-mcp/src/sentCheck.ts` (pure, no I/O):

```ts
export const SentLogSchema = z.object({
  live: z.boolean(),
  complete: z.boolean(),
  frames: z.array(z.object({ concept: z.number().int().min(0).max(0xffffffff).nullable(), hex: z.string().max(2048), status: z.enum(["sent", "failed", "cancelled"]) })).max(4096),
});
export type SentFinding =
  | { kind: "refused"; index: number; concept: number | null; frame: Uint8Array; reason: string }
  | { kind: "no_record" | "incomplete" }
  | { kind: "unreadable"; detail: string };
/** `answered`: the job answer was ok, or a jobs answer had at least one item without an error. */
export function judgeSent(rule: TelegramRule, sent: unknown, answered: boolean): SentFinding | null;
```

Order: `sent === undefined` → `no_record`; schema failure → `unreadable` (zod's first issue, cleaned, 200 chars); `!complete` → `incomplete`; each frame: `parseHex(hex)` null or empty → `unreadable`; `rule.evaluate(concept, bytes)` not allowed → `refused` (first one); else null. (Amended by the final review: a whole record with no frames is no finding, as a cable-only job such as UTILITY sends none; `no_frames` was dropped.) A rule that did not load refuses every frame (`rule_unavailable`), as `evaluate` already does: fail closed.

- [ ] **Step 1: Failing tests.** `sentCheck.test.ts`: every row of `policy/telegram-cases.json` as a one-frame record gives `refused` exactly where the case is refused (reads the file, so it moves with the list); the sweep's K1 `$14` frame under 0x010F → `refused` `service`; failed and cancelled frames are judged the same; the four record findings; not live with no frames → null; an answer that failed with no frames → null. `telegramRuleIndependence.test.ts`: `telegramRule.ts` and `sentCheck.ts` import only `node:*`, `zod` and each other / `./policy.js` (parse the import lines), and no file under `mac-mcp/src/` reads `gate/`, `kline/` or `ediabasd/` paths.
- [ ] **Step 2: Run and see them fail.** **Step 3: Implement.**
- [ ] **Step 4: Suites and commit.** Mac. Subject: `Mac: a request's frames are judged with the Mac's own telegram rule`.

### Task C5: Mac: a finding fails the call and latches the bridge

**Behaviour.**
- `nativeClient.ts`: `ANSWER` gains `sent: z.unknown().optional()`; `NativeClientOptions.checkSent?: (a: { method: "job" | "jobs"; target: string; ok: boolean; result: unknown; sent: unknown }) => BridgeError | null`, called in `send()` for `runsJob` on every answer, ok or not, **before** the error or result is turned into the return value; a returned error is thrown instead.
- `server.ts`: `checkSent` computes `answered` (job: `ok`; jobs: `ok` and some item has no `error`), runs `judgeSent(telegramRule, …)`; a finding → `macLatch.set(…)` (`refused`: `{ what: "mac_check", reason, concept, frame }`; others: `{ what: "mac", reason: "no_record" }`) and returns S3's `telegram_not_allowed` / `telegram_check_unavailable` error. `preflight({ sendsJobs })` (native, not replay builds too: they also send through libkline) refuses with S3's sent-log `config_error` when `h.sentLog !== 1`.
- `errors.ts`: `LOCAL_ERROR_CODES` gains `telegram_not_allowed` and `telegram_check_unavailable`; the two S3 builders.
- `stubEngine.ts`: health `sentLog: 1`; job/jobs answers carry `sent: { live: true, complete: true, frames: [<one allowed $1A frame per job>] }` by default; responders can override.

- [ ] **Step 1: Failing tests.** `nativeClient.test.ts`: `checkSent` sees `sent` from the answer; an error from it is thrown and replaces both an ok and an engine error. `nativeTools.test.ts`: (1) a job whose `sent` lists `83 12 F1 14 FF FF` under 271 → `[telegram_not_allowed]` with S3's text, the result not shown, `latch.json` written with `what: "mac_check"`, `reason: "service"`, and the next `ediabas_job` refused (B4) without reaching the stub; (2) an ok live job with `frames: []` → `[telegram_check_unavailable]` and latched; (3) no `sent` → the same; (4) a `jobs` batch whose third item's frame is refused fails as a whole; (5) health without `sentLog` → `config_error`, nothing sent; (6) `carLoop`/sweep stop on both codes (already in `FINAL_CODES`; assert it).
- [ ] **Step 2: Run and see them fail.** **Step 3: Implement.**
- [ ] **Step 4: Docs.** `docs/safety.md`: row 3a's last sentence ("Absent: a second, independent check …") becomes a description of this check (what it catches: a bug in `rule.zig` or its list generator, a wrong concept in the session, a build with a weakened gate but the same list hash; what it cannot: stop the first frame); the parity rows "Second, independent check" and "Fails closed when the observation fails" now say "native: the Mac's check of the engine's sent record". `docs/tools.md` rows for the two codes (native wording). Skill `references/errors.md` and `SKILL.md`: both codes on native.
- [ ] **Step 5: Suites and commit.** Mac, Zig (the stub contract is the engines'). Subject: `Mac: a frame the Mac's own rule refuses, or a job with no record of what it sent, fails the call and latches the bridge`.

**Plan 7 merge note.** `nativeClient.ts` `send()`: plan 7 keeps the same structure; the `checkSent` call goes where the answer is first parsed. `server.ts`: the `preflight` checks go after plan 7's gate/policy checks.

---

# PR D: the device opener (D1, D2)

Base `native/zig-9-device-opener` at `dd7684d`, which is **not changed**: PR D is new commits on a new branch. It merges only after the device opener has merged (after trip E); before merging it is brought up to main by a merge (the controller's step, not an implementer's). Paths are `native/zig-9-device-opener:ediabasd/src/service/device.zig` (444 lines) and its `root.zig`.

### Task D1: ediabasd: the device opener's latch read has behaviour tests

**Why:** M18. The order test in `root.zig` (`:760-800` on that branch) checks names, not results. Correction to the report: `Latch.current` returns only `OutOfMemory` (an unreadable file is the `unreadable` latch, not an error), so the `catch null` mutation at `device.zig:152` changes only the out-of-memory path; the existing test "open: a latch means the device function is not called" covers a latch file that exists.

- [ ] **Step 1: Write the tests** in `device.zig`'s test block, with its `Probe`:
  - `"open: a latch read that runs out of memory means the device function is not called"`: a `Device` whose `gpa` is `std.testing.FailingAllocator` failing at its first allocation, a latch file present; `openFn` answers `.failed = .gate_refused`; `Probe.now.opens == 0`.
  - `"open: a latch file that cannot be read means the device function is not called"`: a directory at `latch.json`'s path; the same expectations.
  - `"open: a latch file written while the Device is made is seen at the next open"`: open once (no latch, Probe answers NoDevice), write `latch.json`, open again: `gate_refused`, `opens == 1`.
- [ ] **Step 2: Prove they bite.** Apply the mutation by hand (`catch return .{ .failed = .gate_refused }` → `catch null`), run `-Dtest-filter="open: a latch"`: the first new test fails. Revert. Run again: all pass. Report both runs.
- [ ] **Step 3: Suites and commit.** Zig. Subject: `ediabasd: the device opener's latch read has behaviour tests, out of memory and an unreadable file included`.

### Task D2: ediabasd: the device opener opens nothing when the latch folder cannot be written

**Behaviour.**
- `latch.zig`: `pub fn folderWritable(self: *Latch) bool`: false with no path; else create a 0600 temp file beside the path with `state_files.Temp` (the same steps a latch write uses, the directory made 0700 if missing) and remove it; any failure is false.
- `device.zig` `openFn`: after the latch read, before the gate check: `if (!self.latch.folderWritable()) { warn "ediabasd: the latch folder of {path} cannot be written; the cable is not opened\n" on self.log; return .{ .failed = .gate_refused }; }`. The file comment's order list gains it (decision 8).
- `root.zig`'s opener order test: the `steps` list gains `.{ "latch", "folderWritable" }` after `.{ "latch", "current" }`, and its mutation cases one more (the call removed).

- [ ] **Step 1: Failing tests.** `device.zig`: `"open: a latch folder that cannot be written means the device function is not called"` (state folder chmod 0500; `gate_refused`; `opens == 0`; the log holds the line); `latch.zig`: `folderWritable` true for a fresh temp folder, false for 0500, false with no path, and leaves no file. `root.zig`: the order test with the new step.
- [ ] **Step 2: Run and see them fail.** **Step 3: Implement.**
- [ ] **Step 4: Docs.** `docs/safety.md` row 3a (the opener's checks in order); `docs/api.md` "The latch" (an unwritable state folder: no device is opened).
- [ ] **Step 5: Suites and commit.** Zig. Subject: `ediabasd: the device opener opens nothing when the latch folder cannot be written`.

---

## Not in this plan (follow-ups, listed in each PR)

- Installing the engine outside the checkout (plan 11 task 10); the pin then moves with the owner's settings.
- The stdio `cancel` message; the audit line's frame count and hash (reviewer 09, proposal 8); M7's wording of the opener's refusals; M4 and M5 in the .NET engine; a pin for the .NET reference engine.
- `bridge_health` showing the second check's state beyond the sent-log capability.

## Where the report is wrong about, or less exact than, the code

1. **M18 is narrower than reported.** On `dd7684d`, `Latch.current` fails only for want of memory; an unreadable latch file is returned as the `unreadable` latch. So the `catch null` mutation weakens only the out-of-memory path, and "a failed latch read" in the report means out of memory. The existing test covers a latch file that exists (D1).
2. **M23: the unlatch command does not always pass `--config`.** With no `ediabasdConfig` the server passes none to the child or the command (`server.ts:1595-1597`; `nativeClient.ts` `ensureChild`), so the config itself also follows `XDG_CONFIG_HOME`. B2 passes it always.
3. **Item 5 ("default engine is the checkout's build output", `config.ts:43`)** is plan 7's tree. On main `DEFAULT_EDIABASD_PATH` is the .NET Release build (`engine/ediabasd-net/bin/Release/net10.0/ediabasd`); the Zig build output becomes the default only with plan 7.
4. **`latchPath: null` (reviewer 09's "a latch reported as memory-only") comes only from the .NET engine.** The Zig `health` always reports the configured path (`health.zig:42`, `:57`), even when the file cannot be written; so the Mac's check of the folder's writability (B4) is what catches the Zig case.
5. **"Every byte the library writes goes through the gate first" ("What held up")** holds for libkline's API, but `kline/src/cli.zig:300` (the `kline` CLI's latency measurement) writes `0x55` through `Port.write` with no gate and no concept. It is a dev command and a single non-telegram byte; C1's structure test names it as the one allowed exception.
6. **Line numbers moved by PR #91:** `groupHash` is at `engine_runner.zig:517-528` (report: `:505-513`); the unlatch command at `server.ts:1594-1597` (report: `:1507-1510`); `Session.send`'s recording at `session.zig:549` (report: `:540-545`).
