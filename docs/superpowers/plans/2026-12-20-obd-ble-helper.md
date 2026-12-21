# OBD Bluetooth LE helper (`obd-ble`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The `obd_*` tools and the `bimmer-bridge-obdlog` CLI reach the Veepeak reader over Bluetooth LE through a small Swift helper, so no pairing step is needed and a log can start and reconnect.

**Architecture:** `obd-ble` is a Swift command-line program: one process is one LE connection, relaying stdin to the reader's write characteristic and its notifications to stdout, with status as JSON lines on stderr. In `mac-mcp`, `openBlePort` starts it and presents it as the existing `Port`, judging every line with `judgeLine` before it reaches the helper. The recorder picks the opener from `obdReader.kind`; SPP is untouched.

**Tech Stack:** Swift (CoreBluetooth, Foundation; `swiftc`, no packages), TypeScript (Node, vitest), shell (`dev/`), Homebrew formula, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-20-obd-ble-helper-design.md`

## Global Constraints

- Read-only: only lines on `policy/obd.json`, judged as written. Never `04`, `ATSH…`, `ATPP`, `ATCV`, `ATWM`, `AT@3`, `ST…`.
- `mac-mcp` runtime dependencies stay `@modelcontextprotocol/sdk` and `zod`. No new npm dependency of any kind.
- The helper is Mac only. `kind: "ble"` anywhere but macOS is a config warning and no `obd_*` tools.
- SPP behaviour does not change: every existing test passes unmodified except where a task names the change.
- The helper connects only to a device whose name matches, writes only to the one write characteristic, and writes only what came in on stdin.
- No VIN, owner path or car recording in any file (`dev/check-public-tree.sh` must pass).
- No version bump, tag or release. No change to `ediabasd/`, `kline/`, `gate/` or `policy/`.
- Work in the worktree given for the task; never switch the branch of `/Users/ryan/projects/bimmer-bridge`.
- Do not read any `.env` file. Do not use `rm` outside `/tmp/`.
- Nothing here can talk to the real reader: it is powered only from the car.

## The helper's contract (shared by tasks 1 and 3)

Arguments: `--name <text>` (required; 1 to 40 characters), `--service <uuid>` (default `FFF0`), `--timeout-ms <n>` (default `20000`, 1000 to 120000), `--version`, `--self-test`. A usage error exits 64 with one line on stderr.

Streams: stdin is bytes for the reader; end of input means disconnect and exit 0. stdout is the reader's bytes and nothing else. stderr is one JSON object per line:

```
{"event":"scanning"}
{"event":"ready","name":"VEEPEAK","service":"FFF0","notify":"FFF1","write":"FFF2","writeBytes":20}
{"event":"dropped","bytes":23}
{"event":"end","reason":"the reader was not found within 20000 ms"}
```

Exit codes: `0` asked to stop (stdin ended or `SIGTERM`); `2` reader not found in time; `3` Bluetooth not allowed for this app; `4` Bluetooth off or absent; `5` connect failed, or no usable service or characteristics; `6` the link dropped after ready; `64` usage.

`--version` prints `obd-ble contract 1`.

## Review Focus

1. The helper dies between `ready` and the next write (stdin `EPIPE`): the write is `[obd_reader_unavailable]`, `onClose` fires once, and no unhandled `error` event takes `obdlogd` down. (Task 3)
2. The helper is killed, or the recorder exits, while the helper is still scanning: a killed helper makes the pending open reject exactly once, and a helper whose stdin ends exits by itself, so none is left holding the reader. (Tasks 1 and 3)
3. stderr carries a line that is not JSON, a half line at exit, or a line of 100 000 bytes: ignored, bounded, no crash. (Task 3)
4. `obdReader` written loosely by a person: `kind: "ble"` with a `path`, a name that is empty, all spaces or 200 characters, a service of `fff0` or `nonsense`. (Task 2)
5. A second device whose name also contains the configured text (`VEEPEAK-2`): the first match is taken and `ready` reports the name actually connected. (Task 1, self-test of the match function)

## Branches and pull requests

| PR | Branch (worktree) | Tasks |
|---|---|---|
| A | `docs/obd-ble-design` (`.worktrees/obd-ble`) | the spec and this plan |
| B | `feat/obd-ble-helper` (`.worktrees/obd-ble-helper`) | 1, 5 |
| C | `feat/obd-ble-port` (`.worktrees/obd-ble-port`) | 2, 3, 4 |
| D | `docs/obd-ble` (`.worktrees/obd-ble-docs`) | 6, after B and C are on main |

B and C touch disjoint files and are built in parallel.

---

### Task 1: The helper

**Files:**
- Create: `obd-ble/Sources/main.swift` (CoreBluetooth and the three streams), `obd-ble/Sources/Core.swift` (pure functions), `obd-ble/build.sh`, `obd-ble/test.sh`, `obd-ble/README.md`
- Modify: `.gitignore` (add `obd-ble/out/`)

**Interfaces:**
- Produces: the executable `obd-ble/out/obd-ble`, behaving as in "The helper's contract".
- `Core.swift` holds, with no CoreBluetooth import:
  - `func parseArguments(_ args: [String]) -> Result<Options, UsageError>` where `Options` has `name: String`, `service: String`, `timeoutMs: Int`, `mode: .run | .version | .selfTest`
  - `func nameMatches(advertised: String?, wanted: String) -> Bool` (contains, case ignored; `nil` or empty is false)
  - `struct LineGuard { mutating func feed(_ bytes: [UInt8]) -> (send: [[UInt8]], dropped: [Int]) }`
  - `func chunks(_ line: [UInt8], size: Int) -> [[UInt8]]`
  - `func runSelfTest() -> Bool`

**`LineGuard` rule:** input is cut into lines at CR. A line is passed on, CR included, only when it is at most 16 bytes with its CR and every other byte is `0x20…0x7E`. Any other line is dropped whole and its length reported. Once the bytes waiting for a CR exceed 16, the drop is reported once and everything up to and including the next CR is discarded: the tail of an over-long line never passes as a line of its own.

**Behaviour of `main.swift`:** wait for the Bluetooth state; `unauthorized` exits 3, `poweredOff`/`unsupported` exit 4. Scan with no service filter (the reader may not advertise its service). Connect to the first device for which `nameMatches` holds. Discover the configured service only; take the first characteristic with `notify` or `indicate` and the first with `write` or `writeWithoutResponse`; prefer without-response when offered. `ready` is printed only after notifications are confirmed on. The timeout covers everything up to `ready`. It never reconnects. Every exit path prints the `end` event first. `SIGTERM` and stdin end both cancel the connection and exit 0.

- [ ] **Step 1: Write `runSelfTest`'s checks first** in `Core.swift`, each a named check printing `ok <name>` or `FAIL <name>`:

```
arguments: ["--name","VEEPEAK"] -> name VEEPEAK, service FFF0, timeoutMs 20000, mode run
arguments: [] -> usage error; ["--name",""] -> usage error; a 41-character name -> usage error
arguments: ["--name","x","--timeout-ms","999"] -> usage error; "120001" -> usage error
arguments: ["--name","x","--service","fff0"] -> service FFF0
arguments: ["--version"] -> mode version; ["--self-test"] -> mode selfTest
nameMatches("VEEPEAK","veepeak") true; ("My VEEPEAK-2","VEEPEAK") true; (nil,"VEEPEAK") false; ("","VEEPEAK") false; ("OBDII","VEEPEAK") false
guard: "ATI\r" -> send ["ATI\r"], dropped []
guard: "AT" then "I\r" in two feeds -> second feed sends ["ATI\r"]
guard: "ATI\r010C\r" in one feed -> sends two lines
guard: a 17-byte line with its CR -> dropped [17], nothing sent
guard: "AT\u{01}I\r" -> dropped [5]; a line holding LF -> dropped
guard: 40 bytes with no CR -> dropped reported once, nothing sent; then "04\r" -> nothing sent, no second report; then "ATI\r" -> sends ["ATI\r"]
guard: 20 junk bytes, "04\r", "ATI\r" in one feed -> sends only ["ATI\r"], dropped reported once
guard: a line of exactly 16 bytes with its CR -> sent
chunks("0123456789\r", size 4) -> ["0123","4567","89\r"]; size 20 -> one chunk
```

- [ ] **Step 2: Write `build.sh` and `test.sh`.** `build.sh` compiles both sources with `swiftc -O` into `obd-ble/out/obd-ble`, fails clearly when `swiftc` is absent, and refuses to run on anything but macOS. `test.sh` runs `build.sh`, then asserts: `--version` prints exactly `obd-ble contract 1`; `--self-test` exits 0 with no `FAIL`; no arguments exits 64. Only when `OBD_BLE_BT_TESTS=1`: `sleep 8 | obd-ble --name NOSUCHREADER-zz --timeout-ms 3000` (stdin held open, nothing sent) exits 2 within 6 s with an `end` event on stderr; and the same command with `< /dev/null` exits 0 within 3 s.
- [ ] **Step 3: Run `obd-ble/test.sh`**; expected: fails at the build, since the functions are not written.
- [ ] **Step 4: Implement `Core.swift`, then `main.swift`.**
- [ ] **Step 5: Run `obd-ble/test.sh`, then `OBD_BLE_BT_TESTS=1 obd-ble/test.sh`**; expected: every assertion passes. This Mac has Bluetooth, already allowed for this session's chain.
- [ ] **Step 6: Write `obd-ble/README.md`** (what it is, the contract, the build, that it never reconnects and what it never does) and commit: `obd-ble: the Bluetooth LE relay for the OBD reader`.

### Task 2: The `ble` reader kind in the settings

**Files:**
- Modify: `mac-mcp/src/config.ts` (`ObdReaderSettings`, `OBD_READER_KEYS`, `readObdReader`, the place `obdReaderPath` is expanded, the config shape)
- Test: the existing config test file that covers `obdReader` (find it with `grep -rl obdReader mac-mcp/test`)

**Interfaces:**
- Produces:

```ts
export type ObdReaderSettings =
  | { kind: "spp"; path: string; protocol?: "3" | "4" | "5" }
  | { kind: "ble"; name: string; service: string; protocol?: "3" | "4" | "5" };
export const DEFAULT_OBD_BLE_PATH: string; // <repo>/obd-ble/out/obd-ble, resolved the way PINNED_ENGINE_PATH is (enginePin.ts)
// on the loaded config, beside obdReader:
obdBleHelperPath: string; // env OBD_BLE_PATH when non-empty (~/ expanded), else DEFAULT_OBD_BLE_PATH
```

- Rules: `name` is trimmed, 1 to 40 characters, no control characters. `service` defaults to `"FFF0"`, is upper-cased, and must be 4 or 8 hex digits or a 36-character UUID. `path` with `ble`, or `name`/`service` with `spp`, is a warning naming the key and `obdReader` is ignored. `kind: "ble"` when `process.platform !== "darwin"` (take the platform as a parameter with that default, for tests) is a warning and ignored. Every "ignored" warning ends as the existing ones do: `obdReader is ignored, so there are no obd_* tools.` The `kind` message becomes `obdReader.kind must be "spp" (a Bluetooth serial ELM327 reader) or "ble" (a Bluetooth LE one)`.

- [ ] **Step 1: Write the failing tests**: `{"kind":"ble","name":"VEEPEAK"}` gives `{kind:"ble",name:"VEEPEAK",service:"FFF0"}`; `service:"fff0"` gives `"FFF0"`; `protocol:"5"` is kept; each of these is ignored with one warning: `name` missing, `""`, `"   "`, 41 characters, `"VEE\nPEAK"`; `service:"nonsense"`; `{"kind":"ble","name":"V","path":"/dev/cu.X"}`; `{"kind":"spp","path":"/dev/cu.X","name":"V"}`; `ble` on platform `"linux"`. `OBD_BLE_PATH=~/x/obd-ble` gives `<home>/x/obd-ble`; unset gives `DEFAULT_OBD_BLE_PATH`. An `spp` reader parses exactly as before.
- [ ] **Step 2: Run** `cd mac-mcp && npx vitest run <that test file>`; expected: the new tests fail.
- [ ] **Step 3: Implement.** Fix every compile error the union causes elsewhere by narrowing on `kind` (`tools.ts:83`, `obdlog.ts`), leaving behaviour for `spp` unchanged; task 4 gives `ble` its meaning there.
- [ ] **Step 4: Run** `npm run typecheck && npx vitest run`; expected: all pass.
- [ ] **Step 5: Commit**: `obd: the ble reader kind in config.local.json`.

### Task 3: `openBlePort`

**Files:**
- Create: `mac-mcp/src/obd/blePort.ts`, `mac-mcp/test/obd/fakeBleHelper.mjs` (executable, `#!/usr/bin/env node`), `mac-mcp/test/obd/blePort.test.ts`

**Interfaces:**
- Consumes: `Port`, `lineRefused` (`port.ts`), `judgeLine`, `ObdPolicy` (`policy.ts`), `BridgeError`, `cleanText` (`errors.ts`).
- Produces:

```ts
export interface OpenBleOptions {
  helperPath: string;
  name: string;
  service: string;
  /** Passed to the helper as --timeout-ms. Default 20 000. */
  scanTimeoutMs?: number;
  /** How long past scanTimeoutMs to wait for `ready` before killing the helper. Default 3000. */
  readyMarginMs?: number;
  /** After close(): SIGTERM if the helper has not exited by then. Default 2000. */
  killAfterMs?: number;
  /** Test seam: extra environment for the helper. */
  env?: NodeJS.ProcessEnv;
}
export async function openBlePort(policy: ObdPolicy, opts: OpenBleOptions): Promise<Port>;
```

- Every failure is `[obd_reader_unavailable]`. The message starts `The OBD reader "<name>" (Bluetooth LE) cannot be used: ` and continues by exit code:
  - `2`: `it was not found within <n> s. Is it plugged in and lit? It takes one connection at a time: close the phone's OBD app or turn the phone's Bluetooth off.`
  - `3`: `Bluetooth is not allowed for the app that started the bridge. Allow it in System Settings > Privacy & Security > Bluetooth.`
  - `4`: `Bluetooth is off on this Mac. Turn it on.`
  - `5`: `its Bluetooth LE side is not the expected kind` followed by the helper's `end` reason.
  - `6` or anything else: the helper's `end` reason, else `the helper ended (exit <code>)`.
  - the helper file missing or not executable: `the helper <path> is not there. Build it (from a source checkout: dev/update-mac.sh).`
  - no `ready` in time: `no answer from the helper within <n> s.`
- `write` judges first (`[obd_line_refused]`, nothing sent), then writes `line + "\r"` in `latin1` to the helper's stdin. `onData` gets stdout chunks unchanged. `onClose` fires exactly once with `"closed"` after `close()`, else with the `end` reason. Helper text reaches messages only through `cleanText`, at most 200 characters. stderr is read line by line with a cap of 4096 bytes a line; anything not a JSON object with a string `event` is ignored.

**The fake helper** takes the real arguments and picks its behaviour from `--name`: `notfound` exits 2, `denied` 3, `off` 4, `wrongkind` 5 (each after `scanning` and an `end` event); `silent` prints `scanning` and nothing more; `garbage` prints a non-JSON line, a 100 000-byte line and then `ready`; `drop` is ready, then exits 6 on its first input; `dies` is ready, then exits 6 after 50 ms; any other name is ready and answers `ATI\r` with `ELM327 v2.2\r\r>` and `ATRV\r` with `12.2V\r\r>`, written to stdout one byte at a time. It appends every byte it receives, as hex, to the file named by `FAKE_BLE_RECORD`, writes its pid to the file named by `FAKE_BLE_PID` when that is set, and exits 0 when stdin ends.

- [ ] **Step 1: Write the fake helper and the failing tests** in `blePort.test.ts`, with the policy loaded as `port.test.ts` loads it:
  - `ATI` reaches the helper as `41 54 49 0d` and `onData`'s chunks join to `ELM327 v2.2\r\r>`
  - `04` throws `[obd_line_refused]` and the record file is empty
  - names `notfound`, `denied`, `off`, `wrongkind`: each rejects with `[obd_reader_unavailable]` and the text above for its code
  - a `helperPath` that does not exist rejects with the "is not there" text
  - `silent` with `scanTimeoutMs: 200, readyMarginMs: 200` rejects within 2 s and the helper process is gone (its pid no longer signals)
  - `garbage` still opens
  - `drop`: the first write succeeds or throws `[obd_reader_unavailable]`, `onClose` fires exactly once with a reason other than `"closed"`, and a later write throws `[obd_reader_unavailable]`
  - `dies`: `onClose` fires once without any write; no unhandled error (the test registers `process.on("uncaughtException")` and asserts it never fired)
  - `close()` gives `onClose("closed")` once, the helper exits, and write after close throws `[obd_reader_unavailable]`
  - `silent` with `scanTimeoutMs: 5000`, killed with `SIGTERM` by the test after 100 ms (the fake writes its pid to the file named by `FAKE_BLE_PID`): the open rejects exactly once with `[obd_reader_unavailable]`, well before the 5 s
- [ ] **Step 2: Run** `npx vitest run test/obd/blePort.test.ts`; expected: fails, no such module.
- [ ] **Step 3: Implement `blePort.ts`** with `node:child_process` `spawn`, `stdio: ["pipe","pipe","pipe"]`, an `error` listener on the child and on its stdin.
- [ ] **Step 4: Run** the file, then `npm run typecheck && npx vitest run`; expected: all pass. Run the new file five times in a row to catch a timing flake.
- [ ] **Step 5: Commit**: `obd: openBlePort, the reader's Port over the obd-ble helper`.

### Task 4: The recorder and the tools use it

**Files:**
- Modify: `mac-mcp/src/obd/daemon.ts` (`DaemonOptions.reader`, `openPort`, `openSession`, the health answer near line 757, the log header near line 802), `mac-mcp/src/obd/tools.ts` (`daemonConfig`, `ObdToolDeps`), `mac-mcp/src/obdlogd.ts`, `mac-mcp/src/obdlog.ts`, `mac-mcp/src/server.ts` (where `ObdActions` gets its deps), `mac-mcp/src/obd/logger.ts` (`reconnect`, `gap`)
- Test: `mac-mcp/test/obd/daemon.test.ts`, `tools.test.ts`, `logger.test.ts`

**Interfaces:**
- Consumes: `ObdReaderSettings`, `obdBleHelperPath` (task 2); `openBlePort` (task 3).
- Produces:

```ts
export type DaemonReader =
  | { kind: "spp"; path: string; protocol?: string | undefined }
  | { kind: "ble"; name: string; service: string; helperPath: string; protocol?: string | undefined };
/** What output calls the reader: the device path for spp, `<name> (Bluetooth LE)` for ble. */
export function readerLabel(reader: DaemonReader): string;
// DaemonOptions: reader: DaemonReader; openPort?: (reader: DaemonReader) => Promise<Port>;
```

- The default opener is `openSppPort(reader.path, policy)` for `spp` and `openBlePort(policy, {helperPath, name, service})` for `ble`. The log header's `reader` is `{ path, elm, transport: "bt-spp" }` for `spp`, unchanged, and `{ name, service, elm, transport: "bt-le" }` for `ble`. Wherever text printed the path, it prints `readerLabel`. `obdlogd.ts` rejects a config whose `reader` fits neither shape, as it rejects a bad one now.
- Logger: when at least one open attempt failed during a reconnect, the gap line gains `lastError`, the last failure's message through `cleanText`, at most 160 characters. No other logger behaviour changes: it retries with the same backoff until a stop rule ends the log.

- [ ] **Step 1: Write the failing tests**: a daemon built with a `ble` reader calls `openPort` with that reader object, and with an `spp` one calls it with the `spp` object; `obd_health`'s text for `ble` holds `VEEPEAK (Bluetooth LE)` and no `undefined`; a log started on `ble` writes a header whose `reader.transport` is `"bt-le"` and whose `reader.name` is `VEEPEAK`; on `spp` the header is byte-for-byte what it was; `daemonConfig()` for a `ble` reader carries `helperPath`; a logger whose `session()` rejects twice with `[obd_reader_unavailable] … not found` and then succeeds writes one gap line with `attempts: 3` and a `lastError` containing `not found`; a reconnect that succeeds first time writes no `lastError`.
- [ ] **Step 2: Run** those three test files; expected: the new tests fail.
- [ ] **Step 3: Implement.** Update existing tests only where they pass `openPort: (path) => …` and the argument's type changed.
- [ ] **Step 4: Run** `npm run typecheck && npx vitest run && npm run build`; expected: all pass. Then the dev suite: `npm run test:dev`.
- [ ] **Step 5: Commit**: `obd: the recorder opens a ble reader through the helper`.

### Task 5: Build, install, CI

**Files:**
- Modify: `dev/update-mac.sh`, `dev/stage-install.sh`, `dev/make-tarball.sh`, `Formula/bimmer-bridge.rb`, `.github/workflows/ci.yml`
- Test: `dev/test/stage-install.test.ts`, `dev/test/packaging.test.ts`

**Interfaces:**
- Consumes: `obd-ble/build.sh`, `obd-ble/test.sh`, `obd-ble/out/obd-ble` (task 1).
- Produces: on macOS, `<prefix>/bin/obd-ble`, and both launchers (`bimmer-bridge-mcp`, `bimmer-bridge-obdlog`) set `OBD_BLE_PATH` to it when it is unset and the file exists.

- `update-mac.sh`: in the engine part, after `ediabasd`, on macOS only, run `obd-ble/test.sh` (it builds). A Mac without `swiftc` gets a clear message naming the Xcode Command Line Tools and the script stops.
- `stage-install.sh`: on macOS `obd-ble/out/obd-ble` joins the "not built, or missing" list and is copied with mode 755; on Linux it is neither required nor copied, and the launcher's line does nothing because the file is absent.
- `make-tarball.sh`: builds the helper on macOS before staging, and its expected-files check lists `bin/obd-ble` on macOS only.
- Formula: on macOS, `system "obd-ble/build.sh"` after the Zig builds; nothing on Linux.
- CI: the macOS `native` matrix gains an entry named `obd-ble helper` whose run is `obd-ble/test.sh` (no `OBD_BLE_BT_TESTS`: CI machines have no Bluetooth).

> **Changed during the build (2026-12-21).** The helper went to `<prefix>/libexec/bimmer-bridge/obd-ble`, not `<prefix>/bin/obd-ble` as written in this task: Homebrew links `bin/` onto `PATH`, and the relay should not be runnable by name, since the read-only check is the server's, in front of it. `make-tarball.sh` checks for it there and refuses a `bin/obd-ble`. The launchers set `OBD_BLE_PATH` when the file is executable. The rest of this task is as written.

- [ ] **Step 1: Write the failing tests**: staging on macOS puts an executable `bin/obd-ble` in the prefix and both launchers contain `OBD_BLE_PATH`; a launcher run with `OBD_BLE_PATH` already set leaves it alone; the packaging test's formula and workflow assertions name `obd-ble/build.sh` and `obd-ble/test.sh`. Follow each test file's existing way of faking the built files.
- [ ] **Step 2: Run** `cd mac-mcp && npm run test:dev`; expected: the new tests fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run test:dev`, then `bash -n` on each changed script, then `obd-ble/test.sh`; expected: all pass.
- [ ] **Step 5: Commit**: `dev: build, stage and check the obd-ble helper on macOS`.

### Task 6: Docs

**Files:**
- Modify: `docs/obd.md`, `docs/tools.md`, `docs/install.md`, `docs/development.md`, `docs/obd-at-car-checklist.md`, `skills/bimmer-bridge/references/errors.md`, and the skill's reader notes wherever they describe pairing (find with `grep -rn -i "pair" skills/ docs/obd.md`)

- `docs/obd.md` and `docs/tools.md`: the two kinds side by side; for `ble`: the setting, no pairing, forget the Classic pairing on the Mac, one macOS prompt naming the app that started the bridge, the phone's app must be closed, what each failure message means.
- `docs/install.md`, `docs/development.md`: Swift (Xcode Command Line Tools) is needed to build on macOS; `OBD_BLE_PATH`.
- `docs/obd-at-car-checklist.md`: a new part, "Bluetooth LE", with the visit's steps from the spec's §5.5 in order and an empty results table (one row per question in the spec's §3 list of what only the car can say, plus the Claude Desktop prompt). State that it is not yet run.
- Say nowhere that LE works on this reader: it is untested until the visit.

- [ ] **Step 1: Write the pages.**
- [ ] **Step 2: Run** `dev/check-public-tree.sh` and `cd mac-mcp && npm run test:dev` (docs are checked by dev tests where they exist); expected: pass.
- [ ] **Step 3: Commit**: `docs(obd): the Bluetooth LE reader kind`.

## Not in this plan

- The visit to the car (the spec's §5.5) and the checklist's results.
- First-run findings 4 to 6 and the presets' rates.
- A release.
