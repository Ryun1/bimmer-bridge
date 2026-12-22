# obd-ble

A small macOS command-line helper that lets the bridge talk to the Bluetooth OBD reader (the
Veepeak) over its Bluetooth LE side. Node has no Bluetooth LE API, so the bridge starts this
program and relays bytes through it: stdin goes to the reader's write characteristic, the
reader's notifications come out on stdout. It is a dumb relay. What may be sent to the car is
decided in the bridge (`judgeLine` against `policy/obd.json`) before a line reaches this helper.

Swift, CoreBluetooth and Foundation only. macOS only.

## Build and test

```
obd-ble/build.sh                      # -> obd-ble/out/obd-ble (git-ignored); needs swiftc
obd-ble/test.sh                       # build, --version, --self-test, usage exit
OBD_BLE_BT_TESTS=1 obd-ble/test.sh    # also: no such reader exits 2; stdin closed exits 0
```

The Bluetooth checks need Bluetooth on and allowed for the app that started the shell. macOS
asks once per starting app (Terminal, iTerm, Claude Desktop), not per build of this binary.

## Contract (`obd-ble contract 1`)

Arguments:

| Argument | Meaning |
|---|---|
| `--name <text>` | required, 1 to 40 characters; the advertised name must contain it, case ignored |
| `--service <uuid>` | the service to use; default `FFF0` |
| `--timeout-ms <n>` | 1000 to 120000, default 20000; covers everything up to `ready` |
| `--version` | prints `obd-ble contract 1` |
| `--self-test` | runs the checks of the pure parts (`Sources/Core.swift`); exit 0 when all pass |

Streams:

- **stdin**: bytes for the reader. End of input means disconnect and exit 0, so the helper dies
  with its parent.
- **stdout**: the reader's bytes, as they come, and nothing else.
- **stderr**: one JSON object per line:

```
{"event":"scanning"}
{"event":"ready","name":"VEEPEAK","service":"FFF0","notify":"FFF1","write":"FFF2","writeBytes":20}
{"event":"forced-write","bytes":5}
{"event":"dropped","bytes":23}
{"event":"end","reason":"the reader was not found within 20000 ms"}
```

Every exit prints `end` first, including a usage error (whose one stderr line is that `end`).

Exit codes:

| Code | Meaning |
|---|---|
| 0 | asked to stop: stdin ended, or `SIGTERM` (or `SIGINT`, Ctrl-C by hand) |
| 2 | reader not found in time |
| 3 | Bluetooth not allowed for this app |
| 4 | Bluetooth off or absent |
| 5 | connect failed, or no usable service or characteristics (also: found but not ready in time) |
| 6 | the link dropped after `ready` |
| 64 | usage |

## What it does

Waits for Bluetooth to be on and allowed; scans with no service filter (the reader may not
advertise its service); connects to the first device whose name matches; discovers the
configured service only; takes its first notify-or-indicate characteristic and its first
write characteristic (write-without-response when the characteristic offers it); turns
notifications on; prints `ready`; then relays until the end. Input that arrives before `ready`
waits, and is written once ready. Each line is split to the link's write size (`writeBytes`).

One process is one connection: **it never reconnects**. A drop ends it with exit 6, and the
bridge's logger decides whether to start a new one.

## What it never does

- connect to a device whose name does not match `--name`;
- write to any characteristic but the one write characteristic;
- write anything that did not come in on stdin.

As a cheap second guard (not a second policy) it passes on only lines cut at CR that are at most
16 bytes with their CR, every other byte printable ASCII (0x20 to 0x7E), at least one of them not
a space. A blank line (a lone CR, or spaces only) is dropped: an ELM327 ignores spaces and repeats
its last command on an empty line, and that command need not have come from the bridge. Any other
line that does not pass is dropped whole and reported as a `dropped` event. A line that passes
16 bytes before its CR is reported once, with `"bytes":17` (the count when the limit was passed,
not the line's full length), and everything up to and including its CR is discarded, however
many reads it spans; the guard resumes with the byte after that CR. So the tail of an over-long
line is never sent as a line of its own.

## Contract notes

Where the contract above leaves a choice, the helper does this:

- A usage error's one stderr line is itself the `end` event:
  `{"event":"end","reason":"<what was wrong>; usage: ..."}`, exit 64.
- The timeout runs from launch. Reader found but not `ready` in time: exit 5. Bluetooth never
  came on in time: exit 3 while macOS permission is still not answered, otherwise exit 4.
- Lines that arrive on stdin before `ready` pass the guard at once (any `dropped` event comes
  then) and are queued, then written once `ready`. Lines still queued when it stops are not sent.
- The first write without response is tried even when CoreBluetooth says there is no room for one
  (`canSendWriteWithoutResponse`): it can say so on a fresh connection until something has been
  written. A `forced-write` event says it was so, with the bytes written; with no such event there was
  room. Every later write waits for room. Not yet run against the reader.
- At most 64 lines wait in the queue. A line that passes the guard while 64 are waiting is
  dropped and reported as `dropped` with its length.
- `SIGINT` is handled like `SIGTERM`: `end`, disconnect, exit 0.
- Bluetooth turned off after `ready` exits 6 (the link dropped); before `ready`, exit 4.
- Bluetooth resetting (bluetoothd restarting) once a reader is found ends it: exit 6 after
  `ready`, 5 before, reason "the link dropped: Bluetooth reset". CoreBluetooth does not, as a rule,
  report the disconnect then, so waiting would leave a "ready" helper on a dead link. A reset
  before any reader is found only restarts the scan when Bluetooth is back (`scanning` is not
  printed again).
- A with-response write the reader refuses ends it: exit 6, reason naming the write failure.
- The reader withdrawing (invalidating) the service in use ends it: exit 6 after `ready`, 5
  before, reason "the reader withdrew its service <uuid>". Writes would otherwise go nowhere.
- A notification that comes with an error is not written to stdout.
