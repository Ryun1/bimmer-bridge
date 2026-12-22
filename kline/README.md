# kline

The cable layer of the engine: a Zig library for the K+DCAN cable (FTDI FT232R, USB
`0403:6001`) on macOS and Linux, and a `kline` CLI for bringing the cable up at a desk.
`ediabasd` imports the library as Zig modules. There are three over the one set of files
(`build.zig`): `kline` (`src/root.zig`), the gated session and what is read about the cable without
opening it; `kline_device` (`src/device.zig`), the device open alone, for the engine's device opener;
and `kline_core` (`src/core.zig`), every file, which only this folder's CLI, C ABI and tests import.
Its C ABI, `libkline` (`include/kline.h`), is used by the .NET reference engine
(`reference/engine/EdiabasLib.Native/`, `KlineNative.cs`).

**Never run `kline` with the cable plugged into a car.** `probe` toggles DTR and holds a
25 ms break on the K-line, and a break is how a fast-init wake-up starts. `loopback` is for a
bench 12 V supply only.

## Build and test

Zig 0.16.0.

```sh
cd kline
zig build test          # unit tests (pty-based; nothing touches a real device)
zig build check-linux   # from a Mac: type-check the Linux tests, verifying every
                        # hand-declared Linux constant against the kernel headers
zig build               # runs the tests first, installs only if they pass: zig-out/bin/kline, zig-out/lib/libkline.a and libkline.dylib (.so on Linux)
```

Build Debug (the default) or ReleaseSafe: `build.zig` refuses ReleaseFast and ReleaseSmall, which
remove the bounds and overflow checks of the frame gate and of the parsers of cable bytes, and
`zig build run` runs the tests first, as an install does.

## Commands

### `kline list`

One line per `/dev/cu.usbserial-*` (macOS) or `/dev/ttyUSB*` (Linux), with the USB `VID:PID`
and `ftdi` or `other`. With no cable it prints nothing and exits 0. On macOS, a cable passed
through to the UTM VM is absent here. Before taking it back, make sure nothing in the VM is
flashing or coding with it (WinKFP, NCS Expert): if something is, or you are not sure, leave the
cable and the VM alone until it has finished, as interrupting a flash can leave a module unusable.
Then detach it from the VM.

### `kline probe <device>`

Opens the device and prints one `ok`/`FAIL` line per check:

| Check | What it does |
|---|---|
| `identity 0403:6001` | USB IDs via IOKit (macOS) or sysfs (Linux) |
| `lock` | holds the device, then tries a second open twice: under the same lock file (refused by `flock`) and under a different lock directory (refused by `TIOCEXCL`) |
| `line 9600 8E1`, `line 115200 8N1`, `line 10400 8N1` | sets each and prints what the driver reads back. 10400 uses `IOSSIOSPEED` (macOS) or termios2 `BOTHER` (Linux) |
| `latency 1ms` | `IOSSDATALAT` = 1 ms (macOS; resets on replug) or `ASYNC_LOW_LATENCY` (Linux). On Linux it then reads the driver's `latency_timer` back from sysfs: `ok   latency 1ms (driver reports 1 ms)`, or `FAIL latency 1ms: driver reports 16 ms` when the driver holds another value. macOS cannot report it, and the line there (or on Linux with nothing in sysfs) only says the set worked |
| `dtr on/off` | raises then drops DTR |
| `dsr` | prints DSR |
| `break 25ms` | holds a break for 25 ms on the monotonic clock and prints how long it was held by the host clock (the line itself needs a scope) |

It exits 0 only if identity, lock and all three line settings pass. Latency, DTR, DSR and break
are reported but do not change the exit code.

### `kline loopback <device> --bench [--latency 1|16] [--count N]`

**Bench 12 V supply only, never a car.** Power the cable with 12 V on OBD pin 16 and ground on
pins 4/5, with nothing else connected; the cable then echoes every byte it sends on the
K-line. `loopback` sends `N` single bytes 0x55 at 115200 8N1 (default 100) and times each
echo, then prints min/median/max round trip in ms. `--latency 1` (default) sets the latency timer to
1 ms first; `--latency 16` sets it back to 16 ms (the FTDI default) explicitly, since a 1 ms
setting from `probe` or an earlier run lasts until the cable is replugged. On Linux, when the
driver reports one, it prints `driver reports latency N ms` before its results: the driver's
`latency_timer` read back after the set (nothing is printed when sysfs has none). It refuses to
run without `--bench`.

## Linux permissions

This rule is written from documentation and has never been tried on a machine: no Linux machine
has ever been on a cable. (The suites pass on Linux x86_64 in CI, and the Zig suites on Linux aarch64 in a Docker
container at the desk, `scripts/linux-suite.sh`; CI builds and checks both Linux tarballs, x86_64 and aarch64, on every change.) Install a udev rule so the logged-in user can open the cable
without root, then replug it:

```
# /etc/udev/rules.d/70-kline.rules
SUBSYSTEM=="tty", ATTRS{idVendor}=="0403", ATTRS{idProduct}=="6001", TAG+="uaccess"
```

```sh
sudo udevadm control --reload && sudo udevadm trigger
```

## Errors

`Port.open` returns `NoDevice` (missing or unplugged), `Locked` (another process or tool holds
it), `NotFtdi`, `Permission` or `Io`.

The device path is resolved first, so a symlink such as Linux's `/dev/serial/by-id/usb-FTDI_…`
is identified and locked as the `/dev/ttyUSB*` node it points to.

The lock file is always `/tmp/kline-<device>.lock` (macOS's `cu.`/`tty.` prefix dropped),
never taken from the environment, so a run under `sudo` or from another session meets the same
lock. It is an `flock`, released by the kernel when its holder exits, so a lock file left by a
crashed run never blocks the next open. Root bypasses the device's own exclusive-access flag
(`TIOCEXCL`) on both macOS and Linux; the lock file still applies.

`/tmp` is shared, so what is already at the lock path is not trusted. The lock file is created
exclusively, and only a file the open created is made readable and lockable by everyone (0666);
an existing one is opened as it is and its mode never changed. A symlink at the path, or
anything but a regular file with exactly one link (a hard link to someone else's file), is
`Io`. Closing the port releases a held break before it lets the device go.

## C ABI (`include/kline.h`)

One handle per open cable, or per replayed recording. Every call on a handle that returns an
`int` returns a reason (`KLINE_OK`, `KLINE_NO_DEVICE`, … `KLINE_UNSUPPORTED`, `KLINE_NOT_RECORDED`); `kline_last_error` gives the last
failure's reason. The engines turn a reason into a bridge error (`cable_not_found`,
`cable_in_use`, `cable_unsupported`, `cable_permission`, `frame_refused`): the .NET reference
through the C ABI, `ediabasd` from the same reasons in the Zig API (`Session.lastError`,
`session.reasonOf`; `ediabasd/src/service/error_map.zig`). The sections below name the C calls;
the Zig `Session` has the same behaviour.

### Frame gate

`src/gate.zig`. Every send is checked, with the concept the SGBD declared with
`kline_set_concept`, against the shared telegram rule ([docs/api.md "Telegram
rule"](../docs/api.md#telegram-rule), version 2): read services by service ID, anything else only
as an exact reviewed telegram to its address from `policy/telegrams.json`, and `F1→F1` adapter
commands only as the FA/FD/FE reads. The rule (`gate/src/rule.zig`) and its list are built in:
`build.zig` turns `policy/telegrams.json` into Zig source at build time with `gate/`'s generator,
and nothing is read at run time. It fails closed: no concept, an unknown one, DS2 or KWP2000 BMW
(0x010C) or a malformed frame refuses.

The concept is judged when it is set: `kline_set_concept` with one the rule refuses returns
`KLINE_GATE_REFUSED`, before any line signal. Setting a break with no accepted concept is refused
too. A line setting must be the declared concept's own line: 115200 8N1 for BMW-FAST and D-CAN,
9600 8E1 for KWP2000\* (`gate.allowed_lines`). Anything else, or a line before any concept, is
`KLINE_GATE_REFUSED` and latches.

A send is refused the same way (`what` `send`, reason `line_settings`, after the rule's own
check, so a frame the rule refuses keeps the rule's reason) unless the last line setting that
succeeded was made under the concept now declared: no line set since the open, a line setting
that failed, or a concept changed since the line was set (KWP2000\* declared on BMW-FAST's line,
say) all refuse it. Declaring that same concept again, even after another or after clearing it,
keeps its line. So a telegram the gate allowed cannot reach a module at another rate or framing,
whatever the caller did or did not set. A break is not judged by the line: it carries no
telegram. The rule is the same on a replay, so a recording with a send and no line event for its
concept is refused there too.

The first refusal **latches** the handle until `kline_close`: every later send, concept, break,
DTR, RTS and line setting is `KLINE_GATE_REFUSED` and reaches nothing. Releasing a break, reading
DSR, purge, receive and cancel still work, and clearing the concept (count 0) never clears the
latch. `kline_refusal` says what was refused first: `what` (`send`, `concept`, `break` or
`line`), the `reason` (the rule's, or `line_settings` for a line the concept does not use, or for
a send with no line set for its concept), the concept, and for a send the frame's whole length and
its first 64 bytes, as it was sent, checksum byte included. The engine then writes the latch file
that outlasts the handle and the process: [docs/safety.md "The latch"](../docs/safety.md#the-latch).

### The rest of the C ABI

- **Sent log.** A send is logged before it is written. Every send the gate accepts goes into
  the handle's sent log, with the concept in force, before any of its bytes reaches the port
  (`Session.sentFrames`; C ABI `kline_sent_count` and `kline_sent_frame`), and with a record
  directory it is recorded (`send`, with `"concept"`) before it is written too. A send that
  cannot be logged (the log holds at most 4096 frames and 1 MiB a handle, or there is no
  memory) or recorded (a record directory was given and its recording could not be created, or
  has failed since) returns `KLINE_NOT_RECORDED` (11) and writes nothing. A write that fails or
  is cancelled part-way stays in the log as `failed` or `cancelled` and is recorded as a
  `sendfail` with how many bytes the port accepted. A frame the gate refuses, or one sent while
  cancelled, is not in the log. On a replay the log holds the sends the replay matched, and a
  mismatched one as `failed`.
- **Gate identity.** `kline_rule_version()` is the telegram rule version the gate enforces (2),
  and `kline_list_sha256_12()` the first 12 lower-case hex digits of the SHA-256 of the
  `policy/telegrams.json` built in. The engine compares both with its own copy at start and
  refuses every job when they differ (`ediabasd` reads the same values from the Zig module,
  `kline.gate.rule_version` and `kline.gate.list_sha256_12`); `kline_version()` is the library's
  version only.
- **Inter-byte time.** With `kline_set_interbyte(ms)` the bytes of one send are paced as
  EdiabasLib paces them (one byte time plus the inter-byte time per byte), so the gate always
  sees whole telegrams.
- **Cancel.** `kline_cancel(k, 1)` makes a send or receive return `KLINE_CANCELLED`: a send
  made while it is set writes nothing (the gate still judges it first, so a refused frame
  latches), and a blocked receive or a paced send waiting out a long inter-byte time returns
  within about 10 ms; `kline_cancel(k, 0)` clears it.
- **Latency.** `kline_open` sets the FTDI latency timer to 1 ms; `kline_open_ex` takes 1 or
  16 (anything else is `KLINE_UNSUPPORTED` before anything opens): the engine config's
  `latencyMs` passes it, and 16 ms (the FTDI default) is for measuring echo timing.
  `kline_latency` returns what the open applied (`"1ms"`, `"16ms"`, or `"unsupported"` when
  the driver refused), which is also the recording's `open` event `latency`. On Linux the
  driver's `latency_timer` (`/sys/class/tty/<name>/device/latency_timer`) is read back after the
  set, and when it holds another value than was asked (a udev rule, another tool, or a driver
  that ignored `ASYNC_LOW_LATENCY`) the label is `"unsupported"`, not the value asked. macOS
  cannot report it, so there the label is what was set.
- **Cable state.** `kline_cable_state(path)` answers absent, free, locked (another session
  holds it), not FTDI or I/O error from the USB identity and a shared try-lock of the lock file,
  released at once, so two checks at once do not take each other for a session. Anything at the
  lock path but a regular file with one link is an I/O error, answered at once. It never opens
  the tty and never creates the lock file.
- **Cable holders.** `kline_cable_holders(path, pids, cap)` lists the other processes that
  have the device open (on macOS one pass over every process's descriptors through libproc's
  `proc_pidinfo`/`proc_pidfdinfo`, matching each node's device and inode: a median of 9–13 ms
  for a cu. path on a Mac with about 800 processes, where `proc_listpidspath` once per node took
  217–261 ms; `/proc/<pid>/fd` on Linux), so the engine
  can refuse a cable something else is holding. It returns the whole count, writes the first
  `cap` pids, and opens nothing. On macOS a serial device has two nodes, `/dev/cu.X` and
  `/dev/tty.X`; the holders of both are listed, each pid once. On both systems only processes
  the caller may inspect are seen (its own user's, unless it is root), so an empty list means
  none of this user's other processes, not nobody; the lock file and the exclusive open remain
  the guard against the rest.
- **Recorder.** With a record directory, every line setting, modem-line and break edge,
  concept, byte sent or received, purge and refusal goes to a JSON-lines file
  (`src/recording.zig` lists the events). Recordings can hold a VIN and other identifiers;
  keep them local unless scrubbed. Recording format 3 (the `open` event's `"v":3`): a device
  session's `send` is written before its bytes are and carries the concept in force
  (`"concept":271`, absent with none), and a send that fails or is cancelled part-way is
  followed by `{"op":"sendfail","written":N,"reason":"io|cancelled|timeout"}`. Format 2 wrote
  the `send` after the bytes and nothing for a send that failed. A record directory that
  cannot be written does not stop a device open, but every send is then `KLINE_NOT_RECORDED`:
  recording is optional, but one asked for is never skipped.
- **Receive diagnostics.** A device session's `recv` also carries diagnostics, for telling apart
  why bytes came late, and nothing else (`src/recording.zig`, "Diagnostics"; still format 3):
  `reads`, each `read()` that returned bytes as `[t_us, n]` (the first 64, `reads_dropped`
  counting the rest); `outq_start`, the tty's unsent bytes (`TIOCOUTQ`) at the start of the
  first receive after a send; and, on a receive that ran out of time, `inq_end` (`FIONREAD`,
  received and unread) and `outq_end` (unsent) as it ended. A query the driver refuses is
  `null`. They are asked only while a recording is written, never on a replay, and nothing reads
  them back: replay and the recording comparison ignore them.
- **Replay.** `kline_open_replay` opens a recording in place of the cable, leniently;
  `kline_open_replay_ex(path, flags, record_dir, &k)` can make it strict
  (`KLINE_REPLAY_STRICT`) and record it. Nothing ever falls back to a device. A recording that
  is not a regular file, or holds more than 256 MiB (`recording.max_load_bytes`, the most the
  dev runner keeps of one), is not read: `KLINE_IO`. The rules:
  1. *Recording a replay.* With a `record_dir`, a replay session writes the same events a
     device session writes, through the same code: an `open` event (`"path":"replay","v":3`),
     then one event per call (a `send` once the replay has matched it, with its concept). So a
     recorded replay of any recording is a version-3 recording in
     which every receive has `want`, `timeout_ms` and `tel_end_ms`, and a failed receive has its
     `reason`. If the recording cannot be created there (`record_dir` is not a folder, say), the
     replay does not open (`KLINE_IO`); a device open in the same case opens and refuses every
     send (`KLINE_NOT_RECORDED`).
  2. *Lenient replay.* Each send must match the next recorded send, and receive returns the
     bytes recorded after it (a receive asking for more than is left is `KLINE_TIMEOUT`). A DSR
     read returns the `on` of the next unused `dsr` event, in order, and false when none is
     left. Anything else is accepted and does nothing.
  3. *Strict replay.* A cursor walks the events; `open`, `close`, `refused` and `sendfail` are
     skipped. Recordings of format 1, 2 and 3 replay alike.
     Each call must be the next event, with the same values: `line` baud, bits and parity;
     `dtr`, `rts` and `break` on; an accepted `concept`'s params; `interbyte` ms; `purge`; an
     accepted `send`'s bytes; a `recv`'s want (the buffer length), `timeout_ms` and
     `tel_end_ms`; a DSR read returns the `dsr` event's `on`. A matching `recv` with no reason
     returns its bytes (fewer than `want` is a bad recording, a mismatch); one with a reason
     puts the bytes it holds at the start of the buffer and returns that reason
     (`KLINE_TIMEOUT`, `KLINE_CANCELLED`, any other name `KLINE_IO`).
     A strict open needs every `recv` to have its `want`. A recording from before 2026-12-04
     (no `v`, no `want`, no event for a receive that got nothing) is refused as a bad
     recording (`KLINE_IO`). To replay one strictly, re-record it through a replay: open it
     leniently with a `record_dir`, make the same calls, and replay the recording that writes.
  4. *A mismatch* (another call, another value, or no event left) returns
     `KLINE_REPLAY_MISMATCH`, breaks the replay (strict, every later call that reaches it
     returns `KLINE_REPLAY_MISMATCH`; lenient, every later send) and keeps the first mismatch's text, which
     `kline_replay_mismatch` returns: `event 7 (line): recorded 9600 8 even, asked 115200 8
     none`, or `recording ended: asked send 8212F11A80A0`. The index is the event's 1-based
     position in the file. Values print as: line `baud bits parity`; `on`/`off`; concept params
     comma-separated; interbyte its ms; bytes upper-case hex; recv `want N timeout T tel_end E`.
     When the call is another op than the event, both sides carry their op
     (`recorded dtr on, asked purge`). A mismatched call is not written to a recording of the
     replay.
  5. The gate runs before the replay in both modes: a refused send or concept uses no event
     (and, once latched, later sends are `KLINE_GATE_REFUSED`, not a mismatch).
  6. `kline_replay_remaining`: strict, the events after the cursor other than `open`, `close`,
     `refused` and `sendfail`; lenient, the recorded sends not yet matched; 0 on a device.
  7. *A replay is one session.* Every open of a recording starts at its first event. A
     recording file can hold more than one session: the recorder appends every session a
     process opens within the same second to one file, each beginning with an `open` event. A
     strict replay of such a file compares each new session with the first one's events, so
     split it into one file per session first.
