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
16 bytes with their CR, every other byte printable ASCII (0x20 to 0x7E). Any other line is
dropped whole and reported as a `dropped` event; bytes still waiting for a CR at the end of a
read are dropped once they exceed 16.
