# OBD reader over Bluetooth LE: the `obd-ble` helper

Date: 2026-12-20. Status: design, waiting for the owner's approval. Follows
[the OBD logging design](2026-12-15-obd-bluetooth-logging-design.md) (§5.1 and §9: "If SPP fails on
macOS, the BLE helper becomes its own design and plan") and
[the first run at the car](../results/2026-12-20-obd-first-run.md#the-first-run-2026-12-20).

## 1. Why

The Veepeak OBDCheck BLE+ works over Bluetooth Classic (SPP) on this Mac only on the first open
after a PIN pairing. Every later open gets no byte. So today:

- each connection needs Forget, Connect and the PIN in System Settings first;
- `obd_log_start` cannot start a log at all, because it closes the recorder's session and opens
  the port again;
- a dropped link during a drive cannot be picked up again.

The owner wants to plug the reader in, start a log and drive, with no pairing step, and to have a
drop mid-drive heal itself. The reader also has a Bluetooth LE side (the one the iPhone's OBD
Fusion uses), which needs no pairing. Node has no Bluetooth LE API, so the bridge needs a small
native helper. The owner chose this over keeping SPP with a manual pairing before each drive
(2026-12-20: "build the LE helper").

## 2. Goals, non-goals, anti-goals

Goals:

1. With `obdReader` set to the LE kind, every `obd_*` tool and the `bimmer-bridge-obdlog` CLI work
   with no step in System Settings, apart from one macOS permission prompt the first time.
2. `obd_log_start` starts a log, and a log survives the reader dropping and coming back (the
   logger's existing reconnect with 1/2/4/8 s backoff and its gap line).
3. The read-only gate is unchanged: `judgeLine` judges the exact line, in the bridge, before it
   reaches the helper.
4. SPP keeps working exactly as it does now for anyone whose reader and Mac get on with it.

Non-goals:

- The logger's presets, rates and supported-PID list on this car (first-run findings 4, 5 and 6).
  They do not depend on the transport and get their own change after a log can run.
- Linux. The helper is Mac only; `kind: "ble"` on Linux is a config warning and no `obd_*` tools.
- Finding or fixing the cause of the SPP reopen failure in macOS.
- Removing SPP, or choosing the transport automatically.
- A release, version bump or tag. Those stay the owner's.

Anti-goals (a failure even if it works):

- The helper becoming a second way to send bytes to the car: it must not take lines from anywhere
  but the bridge's port, and must not connect to any device but the configured reader.
- A new Node runtime dependency (`noble`, `serialport`). Runtime deps stay
  `@modelcontextprotocol/sdk` and `zod`.
- The VIN in any file in this repo.

## 3. What is known, and what only the car can say

Known from the desk, 2026-12-20 (macOS 26.6.2, Swift 6.4.4, a throwaway Swift program that asks
for Bluetooth and scans for 6 s, connecting to nothing):

| Started from | Permission before the run | Result |
|---|---|---|
| Claude Code (shell under a background launchd session) | not yet asked | allowed, scan ran; no prompt was reported |
| iTerm (declares Bluetooth use) | already allowed (iTerm had it from before) | scan ran, no prompt |
| Terminal.app (does not declare Bluetooth use) | not yet asked | macOS prompted once, then allowed, scan ran |
| Claude Desktop | | not tested. Its Info.plist declares Bluetooth use, so one prompt naming Claude is expected |

The permission follows the app that started the chain, not the helper's binary:

- the same binary, already allowed when run from iTerm, was "not yet asked" when run from
  Terminal.app straight after;
- a rebuilt binary (different hash, different folder) run from Claude Code was already allowed
  before it asked, with no prompt;
- the same rebuilt binary started the way the recorder will start the helper (a Node process
  started detached with its input and output closed, which then starts the binary) was also
  already allowed, and scanned.

So a rebuild, a `brew upgrade` or a move does not ask again, and a plain command-line helper is
enough; it does not need to be packaged as an app or signed with a fixed identity. What stays
untested is the first prompt when the chain starts from Claude Desktop (§8): if that prompt cannot
be shown from a detached process, the fix is to grant it once by running
`bimmer-bridge-obdlog` from Desktop's own chain or to fall back to the app bundle.

Known from the vendor and from code written for this reader family, not yet seen on this unit:
service `FFF0`, notify characteristic `FFF1`, write characteristic `FFF2`.

Only the car can say (the reader is powered from the OBD socket):

1. whether the reader advertises and connects over LE from this Mac, and whether the Classic
   pairing that is on the Mac now gets in the way;
2. the real service and characteristic UUIDs and whether the write is with or without response;
3. how long scan-to-ready takes, and how long the first reply takes;
4. whether a second connection works with no pairing, and after the reader is unplugged and
   plugged in again;
5. whether the phone taking the LE link first shows up as "not found" or as a failed connect.

A throwaway probe for 1 to 4 is built and sits with the owner's trip files (not in this repo). It
sends only `ATI` and `ATRV`, which the reader answers itself; nothing reaches the car.

## 4. Approaches

Transport, decided by the owner:

| | Trade-off |
|---|---|
| Keep SPP; the recorder holds one open per drive; the owner pairs by hand before each drive | No new program. A drop ends the log; a pairing step every time |
| **Bluetooth LE helper** (chosen) | No pairing, reconnects. A new native program, a macOS permission, testable only at the car |

Shape of the helper, the writer's call from the desk test:

| | Trade-off |
|---|---|
| **A plain Swift command-line program started by the recorder** (chosen) | About 200 lines, no dependency, nothing to install by hand. The permission belongs to whichever app started the chain (Claude, Terminal, iTerm) |
| The same program inside its own small app bundle | The permission is in the helper's own name whatever started it. More packaging (bundle, Info.plist, signing) for no gain while the plain one is allowed everywhere tested. Kept as the fallback if Claude Desktop refuses the plain one |
| An off-the-shelf Python tool that presents the LE link as a serial device | Quick to try, bridge code unchanged. A dependency outside the bridge that a release cannot carry. Ruled out |

## 5. Design

### 5.1 The helper, `obd-ble`

A Swift program in a new top-level folder `obd-ble/`, using only CoreBluetooth and Foundation.
One process is one connection: it never reconnects on its own, so the bridge's `Port` keeps its
meaning (a new open is a new process) and the logger's reconnect logic is the only one.

Arguments: `--name <text>` (the advertised name must contain it, case ignored), `--service <uuid>`
(default `FFF0`), `--timeout-ms <n>` for scan plus connect (default 20000), `--version`.

What it does: wait for Bluetooth to be on and allowed; scan; connect to the first device whose
name matches; find the service; take its notify (or indicate) characteristic and its write
characteristic by their properties; turn notifications on; report ready; then relay until the end.

Its three streams:

- **stdin**: bytes for the reader, written to the write characteristic as they come, split to the
  link's write size. End of input means disconnect and exit 0. This is also how it dies with its
  parent, so no orphan holds the reader.
- **stdout**: the reader's bytes, as they come, nothing else.
- **stderr**: one JSON object per line: `{"event":"scanning"}`, then
  `{"event":"ready","name":…,"service":…,"notify":…,"write":…,"writeBytes":…}`, and at the end
  `{"event":"end","reason":…}`.

Exit codes: 0 asked to stop; 2 reader not found in time; 3 Bluetooth not allowed for this app;
4 Bluetooth off or absent; 5 connected but no usable service or characteristics, or the connect
failed; 6 the link dropped. `SIGTERM` disconnects and exits.

What it must never do: connect to a device that does not match the name; write to any
characteristic but the one write characteristic; write anything that did not come in on stdin.
As a cheap second guard, not a second policy, it drops and reports any input line longer than 16
bytes or holding a byte outside printable ASCII and CR (writer's call; the gate's longest line is
far shorter).

### 5.2 The bridge side

- **`mac-mcp/src/obd/blePort.ts`**: `openBlePort(reader, policy, opts)` returns a `Port`. It starts
  the helper, waits for `ready` (the helper's own timeout plus a margin), and turns each exit code
  into the bridge's error (§5.4). `write` runs `judgeLine` first and throws `[obd_line_refused]`
  with nothing sent, exactly as `SppPort` does, then writes `line + CR` to the helper's stdin.
  `onData` is the helper's stdout. `onClose` fires once, with the helper's `end` reason. `close`
  ends stdin and sends `SIGTERM` if the helper has not gone within 2 s.
- **Where the helper is found**: the same way as the engine. The installed launcher sets
  `OBD_BLE_PATH`; a source checkout uses `obd-ble/`'s build output. A missing helper is
  `[obd_reader_unavailable]` naming the build step. No hash pin for the helper in this version
  (writer's call: the gate sits in front of it, in files that are not pinned either).
- **Settings** (`config.local.json`):
  `"obdReader": {"kind": "ble", "name": "VEEPEAK"}`, with optional `service` (default `"FFF0"`) and
  the existing optional `protocol`. `path` belongs to `spp` only and `name`/`service` to `ble`
  only; a wrong mix is a warning and the reader is ignored, as other bad `obdReader` values are now.
- **Recorder (`obdlogd`)**: picks the opener by `kind`. The session header's `transport` is
  `"bt-le"`. Where output names the reader's path, LE shows the name. Nothing else changes: one
  recorder per user (its lock file), one session on the reader at a time, `ATPC` on close.
- **A log that loses the reader**: the logger is not changed (writer's call). It retries the open
  with its backoff until its engine-off rule ends the log, whatever the helper's exit code was. A
  cause that cannot heal (not allowed, wrong kind of reader) can only show at the first open, which
  fails `obd_log_start` with the message; once a log is running, the realistic causes are the
  reader losing power or going out of range, which retrying is right for. The gap line's reason
  gains the last open error's text, so a log that ended this way says why.
- **Timeouts**: the open timeout for LE is the scan-plus-connect budget, not SPP's 5000 ms. The
  `ATZ` and first-request timeouts stay as they are unless the car check (§3, point 3) shows they
  are too short for LE; that number is set from the measurement.

> **Changed during the build (2026-12-21).** The logger did change, a little: the gap line gains
> `lastError` (the last failed open's message), and the summary prints it after the gap as
> `; last open error: …`; and a stop during a reconnect no longer waits for the open in progress
> (an LE scan can take 20 s): the log ends at once, and the recorder closes that open when it
> settles, before anything else uses the reader. Retry, backoff and the stop rules are as above.
> Also, one helper at a time: the recorder waits for a closed helper to exit before it starts
> another.

### 5.3 Build, install, CI

- Build: one `swiftc` call (or a SwiftPM package; builder's choice), driven from
  `dev/update-mac.sh` after the engine, Mac only.
- Install: `dev/stage-install.sh` copies it to `<prefix>/bin/obd-ble` and the launchers set
  `OBD_BLE_PATH`. The Homebrew formula builds it on macOS with the system Swift and skips it on
  Linux.
- CI: the macOS job builds it and runs `--version`. CI machines have no Bluetooth, so nothing more
  of the helper runs there. The Linux job is untouched.

> **Changed during the build (2026-12-21).** The helper is staged at
> `<prefix>/libexec/bimmer-bridge/obd-ble`, not `<prefix>/bin/obd-ble`: Homebrew links `bin/` onto
> `PATH`, and a relay with only a shape check of its own should not be runnable by name (the
> read-only check is the server's, in front of it). The launchers set `OBD_BLE_PATH` to it when it
> is unset and the file is executable. The formula builds it only when the source archive has
> `obd-ble/build.sh`, so a Homebrew install carries it from the next release on.

### 5.4 Errors the owner sees

| Helper | Bridge error | The message's fix |
|---|---|---|
| exit 2 | `[obd_reader_unavailable]` | reader not found: plugged in and lit? phone's OBD app closed or phone Bluetooth off (it takes one connection) |
| exit 3 | `[obd_reader_unavailable]` | Bluetooth is not allowed for the named app: System Settings > Privacy & Security > Bluetooth |
| exit 4 | `[obd_reader_unavailable]` | turn Bluetooth on |
| exit 5 | `[obd_reader_unavailable]` | this reader's LE side is not the expected kind; names what was found |
| exit 6 | the port closes; a log reconnects, a one-shot read fails with the reason | |

No new error code (writer's call): the existing code already means "the reader cannot be reached",
and the text carries the cause.

### 5.5 Tests

- Bridge side, at the desk and in CI: a fake helper (a small Node script speaking §5.1's three
  streams in front of the existing scripted reader) drives `openBlePort` through ready, data,
  refusal with nothing written, each exit code, close, and a drop followed by the logger's
  reconnect. Config parsing for the new kind.
- Helper, at the desk: builds; `--version`; with no reader in range it exits 2 inside its timeout;
  killed parent means it exits.
- At the car, one visit, in this order:
  1. the throwaway probe (§3). If the LE side does not connect from this Mac, stop: the design
     falls back to the owner (SPP with manual pairing is what remains);
  2. `obd_health`, `obd_read`, `obd_read_dtcs` over LE;
  3. `obd_log_start` for a few minutes at idle, with the reader pulled and put back once mid-log
     to see the gap and the reconnect, then `obd_log_stop`;
  4. the phone's app open first, to see the error.

  The helper is built before the visit (writer's call): if step 1 fails, about 200 lines are
  unused, which costs less than a second trip.

### 5.6 Docs

`docs/obd.md` and `docs/tools.md` (the LE kind, no pairing, the permission prompt, the phone),
`docs/obd-at-car-checklist.md` (an LE part and its results), the install page (Swift is needed to
build), and the skill's reader notes. The Classic pairing should be forgotten on the Mac when the
LE kind is used, unless the car check shows it does no harm.

## 6. Constraints carried over

- Read-only: only lines on `policy/obd.json`, judged as written. Never `04`, `ATSH…`, `ATPP`,
  `ATCV`, `ATWM`, `AT@3`, `ST…`.
- The reader and the K+DCAN cable are never in the OBD socket together.
- The bridge's rules for outward steps: merge, tag and release on the owner's word each time.
- Work happens in a worktree; the shared checkout's branch is not switched.

## 7. Left to the builder

- `swiftc` or SwiftPM, the folder's layout, and the least macOS version to target.
- Whether the write uses "without response" when the characteristic offers both (take what the car
  check shows works).
- The exact wording of messages and JSON field names beyond those above.
- How the fake helper is wired into the existing test fakes.

## 8. Open after this design

- Claude Desktop's permission prompt: checked the first time the real helper runs from Desktop. If
  Desktop refuses it, the app-bundle shape (§4) comes back as its own small change.
- First-run findings 4 to 6 (response count, supported list, key-out answers) and the presets'
  rates: the next change, once a log runs.
- Checklist A7 (power cycle), A8 (phone) and step 4 (standby) are folded into §5.5's visit where
  they overlap; standby is still owed.
