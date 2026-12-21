# At the car: the Veepeak OBD reader, first run

The first run of the owner's Bluetooth OBD reader, a **Veepeak OBDCheck BLE+**, on the 2005 E61
550i, with Claude. It answers the open questions of the design
([§8](../history/specs/2026-12-15-obd-bluetooth-logging-design.md)), which decide stage 2 of
the work: the protocol, the PIDs in the presets, the timeouts and the poll rate. It is steps 0–4
of the transport spike's checklist
([§2](../history/spikes/2026-12-05-obd-reader-and-transport.md#2-at-car-checklist-for-the-owner-39)),
rewritten for this reader, then the first check through the bridge (step 5).

It comes in three parts. **[Part A](#part-a-the-bluetooth-link-ignition-off)** checks the Bluetooth
link alone, with the car parked and the **ignition off**: about 10 minutes, and it can be done on
any day. The OBD socket has permanent 12 V, so the reader is on as soon as it is in, and it answers
its own `AT` commands with no ECU awake. **Part B** (steps 1–5) needs the ignition on and, for
step 3, the engine running. Do Part A first: if the link fails, Part B cannot run.

Parts A and B are for the reader's Bluetooth serial port (SPP). The third part,
**[Bluetooth LE](#bluetooth-le-not-yet-run)**, is for the reader's LE side, which the bridge can
use since the first run; it has not been run yet.

What is known about the reader before the run (from Veepeak, not checked on this car):
dual-mode Bluetooth, Classic with a serial port (SPP) and BLE; pairs as Classic with PIN `1234`;
shows as `VEEPEAK`; ELM327 v2.2-compatible firmware (not an STN chip, so the spike's `STI` and
`STDI` lines are left out); at most 35 mA running and 15 mA in standby; no power switch; a blue
LED. On iOS it is connected from inside an app, and only one app can be connected at a time.

Part A: ignition **off**. Part B: ignition **position 2 (engine off)** unless a step says
otherwise; battery charger if you have one. Write down every answer exactly as printed, then fill in [the results](#results).

**Never write the VIN into this file or any file in the repo.** For `0902`, write only whether
17 characters came back and whether they match the car.

## Rules while typing to the reader

- Type only the commands below, exactly. Never type `04`, anything starting `ATSH`, `ATPP`,
  `ATCV`, `ATWM`, `AT@3` or `ST`.
- Mistyped a line? Do not press Enter on it. Type `Z` and Enter: the reader answers `?` and
  nothing reaches the car.
- An empty Enter repeats the last command. Harmless here, but it is not a new command.
- `>` means the reader is ready. Wait for it before typing the next line: a key pressed while
  it is working stops it (`STOPPED`).
- The K+DCAN cable stays out of the OBD socket for the whole run, and no splitter.
- Use one program on the reader at a time: quit `screen` before asking Claude for `obd_health`
  (A6) and before step 3, and quit `pollrate.py` before step 5. The bridge locks the port while it uses it, but `screen` and `pollrate.py` take
  no lock, so nothing stops them sharing it with the bridge and mixing up its replies. Whether
  macOS itself refuses a second open of the Bluetooth port is to be checked at the car (write it
  down if `screen` or the bridge says the device is busy).

## Part A: the Bluetooth link, ignition off

About 10 minutes, car parked, key out. It answers whether the bridge can reach the reader at all,
and whether it keeps reaching it. The six risks it checks, most likely first: macOS makes no serial
port for the reader (A4); the phone takes the reader (A1, A8); the reader does not reconnect after
a power cycle (A7); macOS refuses the bridge's second open of the port (A6: the bridge holds a lock
on the device beside its own connection, checked only on a pseudo-terminal so far); and the cable
in at the same time (A1). The sixth, the Mac sleeping on a drive, is a note at A9.

**A1. Before you start.** K+DCAN cable out of the OBD socket: the car has one socket, and never use
a splitter (the reader and the cable both drive the K-line on pin 7). Quit OBD Fusion on the
iPhone and turn the phone's Bluetooth off: the reader takes one connection at a time, and the
phone may connect by itself.

**A2. Reader in.** Into the car's OBD port. With no power switch it is on as soon as it is in:
note what the blue LED does (on, blinking, off).

**A3. Pair.** On the Mac: System Settings > Bluetooth. Find `VEEPEAK` and connect it, PIN `1234`
if asked. Note the name macOS shows.

**A4. Find the port.** In Terminal: `ls /dev/cu.*`. A new `/dev/cu.<name>` means **SPP works**.
Write the name. `system_profiler SPBluetoothDataType` shows the reader's address: write the first
three pairs only. If it pairs but no `/dev/cu.*` appears, or it never shows in System Settings:
**stop here** and write down what macOS showed. The fallback is the reader's BLE side through a
helper that makes a serial port for it (Jakeler/ble-serial, MIT): ask Claude to set that up, then
come back to A5 with the port it makes.

**A5. Who the reader is.** `screen /dev/cu.<name> 38400` (the number does not matter over
Bluetooth). If `screen` waits a long time or says the device is busy, write that down (it is the
answer to "what does opening the port do"). Type:

| Type | Expect | Write down / what it means |
|---|---|---|
| `ATZ` | `ELM327 v2.2` (or another version) | the version string; clones often print v1.5 or v2.1 whatever is inside |
| `ATI` | the same version string | as above; `obd_health` prints this one |
| `ATRV` | `12.5V` or so | the battery at rest through the port. Note the exact form (`12.4V`, `12.4 V`, `12,4V`) |

Quit with Ctrl-A, then K, then y.

**A6. Through the bridge.** Ask Claude to put the device from A4 in `obdReader` in the settings
file ([obd.md](../obd.md#settings)) if it differs from what is there, leaving `protocol` out. Quit
Claude Desktop (Cmd+Q) and reopen it, then ask for `obd_health`. Copy the whole answer.

| `obd_health` gives, ignition off | Means |
|---|---|
| `[obd_bus_init_failed]` | **the link works**: the bridge opened the port, the reader answered, and only the car is asleep. This is the expected answer with the ignition off |
| a full answer (protocol, PIDs) | the link works and some ECU answered with the key out: write it down |
| `[obd_reader_unavailable]` within about 5 s | the port did not open. Check `screen` is quit, the phone's Bluetooth is off and the LED is on. If all three hold and `screen` opened the port in A5, macOS may refuse the bridge's lock beside its connection: write down the whole message and stop, Claude fixes it at the desk |
| `[obd_timeout]` naming `0100` | the link works too: the reader was still searching for a car that is asleep. Write it down |
| `[obd_timeout]` naming an `AT` line | the port opened but the reader did not answer: write down the line; ask once more |
| no `obd_*` tools in Claude | `obdReader` was not read: check the file, the key, and that Claude was restarted |

**A7. Reconnect after a power cycle.** Pull the reader out, wait 10 seconds, put it back and wait
for the LED. Without touching System Settings, ask for `obd_health` again. `[obd_bus_init_failed]`
(or the `0100` timeout) again means the reader reconnects by itself, which is what a drive needs. If it gives
`[obd_reader_unavailable]`, connect the reader in System Settings (not "forget", just connect), ask
again, and write down that it needed this. If it did, `blueutil --connect <address>` (Homebrew
`blueutil`) can do that from a script: a stage-2 decision.

**A8. The phone.** Turn the phone's Bluetooth back on, keep OBD Fusion closed, wait a minute, ask
for `obd_health`. Then open OBD Fusion, let it try to connect, and ask once more. Write down which
of the two answered `[obd_reader_unavailable]`: that is when the phone takes the reader, and on a
drive the phone's Bluetooth stays off, or the reader is removed from OBD Fusion.

**A9. For drives (nothing to test now).** The recorder keeps the Mac from idle sleep, but with the
lid closed the Mac sleeps anyway, and the log then shows a gap. Keep the lid open on a drive.

Part A has passed when A6 gave `[obd_bus_init_failed]` (or the `0100` timeout) and A7 reconnected, with or without the
manual connect. The reader can stay paired; take it out until Part B.

## Part B: the car

## Step 1: who the reader is, ignition on

Ignition position 2. `screen /dev/cu.<name> 38400`, then:

| Type | Expect | Write down / what it means |
|---|---|---|
| `AT@1` | `OBDII to RS232 Interpreter`, a brand, or `?` | `?` or garbage points to a clone chip; the parser must tolerate it |
| `ATRV` | `12.4V` | voltage at the port, ignition on, engine off |

## Step 2: the protocol and the PIDs

| Type | Expect | Write down / what it means |
|---|---|---|
| `ATH1` | `OK` | headers on: each answer then starts with who sent it |
| `ATSP0` | `OK` | automatic protocol search |
| `0100` | `SEARCHING...` then, after up to 10 s, e.g. `48 6B 10 41 00 BE 3E B8 11 xx` or `84 F1 10 41 00 …` | **the raw line(s), all of them.** Two lines with different third bytes = two modules answer. Time the wait roughly |
| `ATDP` | `AUTO, ISO 14230-4 (KWP FAST)` or `AUTO, ISO 9141-2` | the protocol |
| `ATDPN` | `A5` (KWP fast), `A4` (KWP 5-baud), `A3` (ISO 9141-2) | the number |
| `0120` | `… 41 20 …` or `NO DATA` | raw line |
| `0140` | same | raw line (only if `0120` answered) |
| `0160` | same | raw line (only if `0140` answered) |
| `0101` | `… 41 01 A B C D` | MIL and number of stored codes |
| `03` | `… 43 …` (one or more lines) | stored codes, raw |
| `07` | `… 47 …` or `NO DATA` | pending codes, raw |
| `0900` | `… 49 00 …` or `NO DATA` | which vehicle-info items exist |
| `0902` | five `49 02 01…05` lines, or `NO DATA` | **do not write the lines down**: only "17 characters, matches the car: yes / no" or `NO DATA` |

If `0100` gives `UNABLE TO CONNECT` or `BUS INIT: ...ERROR`: check the ignition is in position 2,
then try `ATSP5` and `0100`, then `ATSP3` and `0100`, and write down which worked. If neither
works, the reader cannot do this car's K-line: note it, that is an answer.

`ATSP` with a number is stored in the reader's own memory (a reader setting, not the car). If a
fixed protocol was used to get an answer, end the step with `ATSP0`.

## Step 3: poll rate, engine running

Quit `screen` first (Ctrl-A, K, y). Start the engine. Save this script as `pollrate.py` and run
`python3 pollrate.py /dev/cu.<name>`. It writes only the lines in its list (it stops if anything
else would be written) and prints the time per request. Copy the whole output.

```python
#!/usr/bin/env python3
"""Poll-rate check for #39. Sends only the fixed read-only lines below and prints ms per request."""
import os, select, sys, termios, time, tty

ROUND = ["010C", "010D", "0105", "010F", "0104", "0111", "0106", "0107"]  # rpm speed coolant IAT load throttle STFT LTFT
PLAN = [("ATE0", 1), ("ATH1", 1), ("ATAT1", 1), ("010C", 20), ("010C1", 20)] + [(p, 1) for p in ROUND] * 5 + [("ATAT2", 1), ("010C1", 20)]
ALLOWED = {"ATE0", "ATH1", "ATAT1", "ATAT2", "010C", "010C1", *ROUND}

fd = os.open(sys.argv[1], os.O_RDWR | os.O_NOCTTY)
tty.setraw(fd)
termios.tcflush(fd, termios.TCIOFLUSH)

def ask(line):
    assert line in ALLOWED, line  # nothing outside the list is ever written
    os.write(fd, (line + "\r").encode())
    buf, t0 = b"", time.monotonic()
    while not buf.endswith(b">"):
        left = 5 - (time.monotonic() - t0)
        # Wait for bytes at most 5 s in all: a silent reader is a timeout, not a hang.
        if left <= 0 or not select.select([fd], [], [], left)[0]:
            return None, buf
        buf += os.read(fd, 256)
    return (time.monotonic() - t0) * 1000, buf

for line, n in PLAN:
    times = []
    for _ in range(n):
        ms, buf = ask(line)
        if ms is None:
            print(f"{line}: no prompt within 5 s: {buf!r}")
            break
        times.append(ms)
    if times:
        last = buf.decode("latin1").replace("\r", " ").strip()
        print(f"{line:6} x{len(times):2}  min {min(times):6.0f} ms  avg {sum(times)/len(times):6.0f} ms  max {max(times):6.0f} ms  last: {last}")
os.close(fd)
```

(Checked at the desk against a fake reader on a pseudo-terminal only.) Reading it: `010C` against
`010C1` shows what the response count saves; the round robin gives the real rate for a logger;
`ATAT2` shows whether faster timing holds. A `?` after `010C1` means the firmware does not take
the response count, so it stays off.

## Step 4: power

Run it at the end of the visit, or on a day the car stays parked.

1. End the session: quit `screen` and `pollrate.py`, turn Bluetooth off on the Mac (so nothing
   reconnects), engine off, key out, lock the car, reader left in.
2. Note the blue LED at 0, 5, 15 and 30 minutes (on, blinking, off). Veepeak gives at most 15 mA
   in standby; whether and when it goes to standby on this car is what this step shows.
3. Best evidence for a drain: a clamp meter on the battery's negative lead, with and without the
   reader, after the car has gone to sleep (30+ min). Without a meter: leave the reader in
   overnight, then at the next cable session (reader out first) read `N62_TUE`
   `STATUS_SYSTEMCHECK_PM_INFO_1`, which keeps the closed-circuit current history, and compare with
   a night without the reader.

Then take the reader out until the owner decides it may stay in.

## Step 5: the bridge (the first stage-2 check)

After Part A and steps 1–2 have passed (step 3 too, if there is time). Quit `screen` and
`pollrate.py`. `obdReader` is already set from A6.

1. Ignition position 2.
2. Ask Claude to run `obd_health`. Copy the whole answer.

| `obd_health` gives | Means |
|---|---|
| the reader's path, `ATI`, protocol, port voltage, the modules answering, the supported PIDs, the VIN line, `OBD log: none running.`, and last `Unplug the reader when the car is parked …` | the bridge drives the reader |
| `[obd_reader_unavailable]` within about 5 s | the port did not open: the reader is out of range or asleep, the phone holds the reader over Bluetooth, or another program holds the port's lock. `screen` and `pollrate.py` take no lock, so the bridge does not refuse them: quit them before this step anyway. Write down which it was, fix it, ask once more |
| `[obd_bus_init_failed]` | the reader answered but found no car: ignition position 2; if step 2 needed `ATSP5` or `ATSP3`, set that number as `protocol` and restart Claude |
| `[obd_timeout]` | write down which line it names; ask once more |
| no `obd_*` tools in Claude | `obdReader` was not read: check the file, the key, and that Claude was restarted |

If time allows, `obd_read` with `rpm` and `coolant`, engine running, shows one reading through
the bridge. Take the reader out before the cable goes in.

## Results

One row per open question in the design's §8. Filled in from the first run, on 2026-12-20
(bridge 0.16.0, build `60651fa`, macOS 26); what that run found beyond the table is
[below](#the-first-run-2026-12-20). "Not run" means the step is still open.

| Design §8 question | Step | Answer |
|---|---|---|
| Does the Veepeak pair as SPP and give `/dev/cu.*` on macOS 26? (name, address prefix, what opening it did) | A3–A5 | **Yes, with one working open per pairing.** It shows as `VEEPEAK` (macOS lists it as a headset) and gives `/dev/cu.VEEPEAK`; address `8C:DE:52:…`; LED solid blue. Opening the port returns at once (0 ms) whether or not a link comes up behind it. The reader answered only on the first open after a pairing in which macOS asked for the PIN, 5 to 7 s after an open made at once, and for as long as that open was held |
| Does the bridge open it (`obd_health` with the ignition off: `[obd_bus_init_failed]`)? | A6 | **Not as written.** Four `obd_health` calls with the key out gave `[obd_timeout]` naming `ATZ`: each was made on a pairing that was not complete or whose first open had been used. On a fresh pairing the bridge opens the reader (step 5). `[obd_bus_init_failed]` was never seen: with the key out, 15 minutes after a cable session, both modules still answered `0100` |
| Does it reconnect after a power cycle by itself, or only after a manual connect? | A7 | Not run. After a close, no later open worked without pairing again, and a manual Connect in System Settings did not bring the link back, so a reconnect by itself is not expected |
| When does the phone take the reader (Bluetooth on, OBD Fusion closed / open)? | A8 | Not run. The phone's Bluetooth was off for the whole run |
| `ATI`, `AT@1` answers (`STI` not asked: not an STN chip) | A5, 1 | `ATZ` and `ATI`: `ELM327 v2.2`. `AT@1`: `OBDII to RS232 Interpreter`. The reader echoes each line until `ATE0`. `ATRV` prints as `12.3V` |
| Protocol (`ATDPN`: A5/A4/A3), and whether a fixed `ATSP5`/`ATSP3` was needed | 2 | `ATDP`: `AUTO, ISO 14230-4 (KWP FAST)`; `ATDPN`: `A5`. Found by `ATSP0`; `0100` answered after 5.0 s. No fixed protocol was needed |
| Supported PIDs (`0100`/`0120`/`0140`/`0160` raw lines); how many modules answer (`ATH1`) | 2 | **Two modules**, `18` first, then `12` (key out). `0100`: `86 F1 18 41 00 80 18 00 11 79` and `86 F1 12 41 00 98 02 20 11 95`. `0120`: `86 F1 18 41 20 00 00 00 01 F1` and `86 F1 12 41 20 80 00 00 00 6A`. `0140`: `86 F1 18 41 40 40 00 00 00 50` and `83 F1 12 7F 01 12 18`. `0160`: `83 F1 18 7F 01 12 1E` and `83 F1 12 7F 01 12 18` |
| Real ms per request; response count digit (`010C1`) on/off; `ATAT2` | 3 | Engine idling. `010C` ×20: 236 to 300 ms, average 258, both modules answering. `010C1` ×20: 146 to 196 ms, average 165, **but only module `18`'s answer comes back**. Round robin of the eight PIDs, five rounds: 236 to 307 ms each, about 2 s a round. `ATAT2`, then `010C1` ×20: average 167 ms, no gain over `ATAT1`. The firmware takes the response count (no `?`) |
| Does service 09 give the VIN? (17 characters, matches: yes/no; never the VIN itself) | 2 | **Yes, through the bridge** (step 5): 17 characters, and its model-type characters agree with the vehicle order read from `CAS` the same evening. The whole VIN against the car's: for the owner to confirm. The step-2 `0902` by script (key out) got a reply in which no `49 02` line was found; that reply was not kept |
| Reader standby behaviour (LED at 0/5/15/30 min; drain if measured) | 4 | Not run |
| Stage-2 check: `obd_health` through the bridge | 5 | **Works on a fresh pairing**, engine idling: `/dev/cu.VEEPEAK`, `ELM327 v2.2`, `ISO 14230-4 (KWP2000) (ATDPN A5)`, 15.3 V, modules answering `0100`: 18, 12, ten supported PIDs, the VIN line, `OBD log: none running.` and the unplug line. `obd_read` (nine PIDs) and `obd_read_dtcs` answered in the same recorder session. `obd_log_start` then failed with `[obd_timeout]` naming `ATZ` |

Also noted:

- `ATRV`: 12.2 to 12.4 V with the key out; 14.1 rising to 15.3 V with the engine idling from
  cold. At 15.3 V the engine module's own voltage (PID 42) read 14.4 V a few seconds later, so
  `ATRV` may read high on this reader (one pair of readings).
- `0101`: `86 F1 18 41 01 00 04 00 00 D5` and `86 F1 12 41 01 00 07 61 00 33`: MIL off and a
  count of 0 from both, although module `12` has a stored code.
- `03`: `87 F1 18 43 00 00 00 00 00 00 D3` and `87 F1 12 43 01 28 00 00 00 00 F6` (P0128).
  `07`: `87 F1 18 47 00 00 00 00 00 00 D7` and `87 F1 12 47 01 28 00 00 00 00 FA` (P0128
  pending too). No freeze frame.
- `0900`: `87 F1 18 49 00 01 3C 00 00 00 16` and `87 F1 12 49 00 01 FF 00 00 00 D3`.

### The first run, 2026-12-20

At the car with the owner, driven from Claude Code: the bridge's `obd_*` tools, and for the lines
the owner would have typed in `screen`, three small scripts that write only this page's lines
(each also on the allow-list in `policy/obd.json`) and stop before writing anything else. The
scripts and the raw output are the owner's files, not in this repo. Steps 1 and 2 ran with the key
out, because the car still answered; step 3 and step 5 with the engine idling.

What the run found, for stage 2:

1. **One working open per pairing.** After Forget and Connect with the PIN, the first open of
   `/dev/cu.VEEPEAK` carries data for as long as it is held (43 of 43 `ATRV` answered over 91 s;
   macOS showed the reader as connected). Every later open got no byte: at once after the close,
   8 s later, after a manual Connect, and with the port held open while Connect was clicked,
   although macOS still showed "Connected" just after the close. An earlier pairing in which no
   PIN was noticed never carried data at all. The cause on the Mac's side was not found (the
   system log could not be read from that session).
2. **A log cannot start.** `obd_log_start` closes the recorder's own session and opens the port
   again, which is a second open: `[obd_timeout]` naming `ATZ`. One-shot reads work, because the
   recorder keeps its session open between calls made less than a minute apart.
3. **The first reply is slow.** With the port opened the moment the device appeared, the reader
   first answered 5 to 7 s later, longer than the 3000 ms the bridge gives `ATZ`. Opened about
   10 s after the pairing, the bridge's `ATZ` was answered in time.
4. **No response count on this car.** Module `18` (the gearbox) answers first and answers
   `7F 01 12` to every PID of the round robin but `0C` and `0D`. With a count of 1 the reader
   stops after that first answer, so an engine-only PID would come back as the gearbox's refusal.
5. **The supported list leaves out PIDs the engine answers.** Module `12` answered `06`, `07`,
   `0C`, `0D` and `11` with the engine running, none of which its `0100` mask (`98 02 20 11`,
   read with the key out) names. `obd_health`'s list has `0C` and `0D` through module `18`'s mask,
   and not the fuel trims or the throttle, which `obd_read` did read when asked by number.
6. **The car can answer with the key out.** Both modules answered `0100` with the key out of
   the car, 15 minutes after a cable session, so "no car" is not the only answer to expect then.

Until stage 2 deals with point 1, each connection needs the pairing made again: in System
Settings > Bluetooth, Forget `VEEPEAK`, wait for it under Nearby Devices, Connect with PIN `1234`,
then make the one open (ask for `obd_health`, or start the script) within a few seconds, and keep
the calls less than a minute apart.

Still to run: A7 (power cycle), A8 (the phone) and step 4 (standby).

## Bluetooth LE (not yet run)

**Not yet run.** The second way to the reader, over its Bluetooth LE side
([obd.md](../obd.md#bluetooth-le-ble)), built after the first run because of its point 1. Nothing of
it has met the reader: the helper (`obd-ble`) and the bridge's side were checked at the desk with
no reader present. This part is one visit, steps L1 to L4 in order and L5 if there is time; it
answers the questions of the design's §3 that only the car can answer
([2026-12-20-obd-ble-helper-design.md](../history/specs/2026-12-20-obd-ble-helper-design.md)).
The rules above still hold: never the VIN in this file, only the lines a step names, the reader
and the cable never in the socket together.

**Before the visit, at the desk.**

1. `"obdReader": {"kind": "ble", "name": "VEEPEAK"}`, no `service` (the default `FFF0`), no
   `protocol`, in the settings file of the server Claude Desktop runs: `config.local.json` at the
   checkout's root when Desktop runs the checkout's own server, or `bridge.json` in
   `~/.config/bimmer-bridge/` (or `$XDG_CONFIG_HOME/bimmer-bridge/`) when it runs an installed
   bridge's `bimmer-bridge-mcp` ([install.md](../install.md#the-bridges-settings)).
2. In the checkout, `scripts/update-mac.sh`: it builds the engine, then the helper
   (`Built: <repo>/obd-ble/out/obd-ble`), then the server. That is enough for the checkout's own
   server, which uses `obd-ble/out/obd-ble`. It stages nothing: for an install made from source,
   then run `skills/install.sh --no-link` and stage again into an empty folder with the same
   `scripts/stage-install.sh` line as at install, which puts the helper in
   `<prefix>/libexec/bimmer-bridge/obd-ble` ([install.md](../install.md#updating)). A Homebrew
   install of 0.16.0 has no helper: use the checkout's server or a source install for this visit.
3. Quit Claude Desktop (Cmd+Q) and reopen it.
4. System Settings > Bluetooth: forget `VEEPEAK` (the pairing from the first run).
5. Phone's Bluetooth off.

At the car: reader in, cable out (never both). Ignition position 2 unless a step says otherwise.

**L1. The probe.** Run the short probe of the reader's LE side, from the trip files (it is the
owner's, not in this repo). It sends only `ATI` and `ATRV`, which the reader answers itself;
nothing reaches the car. Copy its whole output, with the service and characteristics it found,
the write type and the times. **If the reader does not connect over LE from
this Mac, stop here** and write down what the probe printed: the rest cannot run, and what
remains is SPP with the pairing made again for each connection.

**L2. Through the bridge.** Quit the probe. In Claude Desktop (not Claude Code, which already had
Bluetooth with no prompt at the desk), ask for `obd_health`, then `obd_read` with `rpm` and
`coolant`, then `obd_read_dtcs`. Make no `obd_*` call and no `bimmer-bridge-obdlog` call from
any other app in the 5 minutes before: a recorder still running from another app would start the
helper under that app's permission, and the Desktop question would go unanswered. Copy each whole
answer. The first `obd_health` may take up to 20 s (the scan). The first time, macOS may ask to
allow Bluetooth for Claude: note whether it asked, and allow it at once. The helper's time runs
from its start, so a prompt still unanswered when it runs out fails the call with "Bluetooth is
not allowed for the app that started the bridge": then allow it and ask again.

| `obd_health` gives | Means |
|---|---|
| `VEEPEAK (Bluetooth LE)`, `ATI`, protocol, port voltage, modules, PIDs, the VIN line, the unplug line | the bridge drives the reader over LE |
| `[obd_reader_unavailable]` … not found within 20 s | the reader did not advertise, or something else holds it: check the LED and the phone, ask once more |
| `[obd_reader_unavailable]` … Bluetooth is not allowed for the app that started the bridge | no prompt was shown, or it was refused: allow Claude in System Settings > Privacy & Security > Bluetooth, ask again (if it still
fails, quit and reopen Claude and ask once more). Write down whether a prompt ever showed |
| `[obd_reader_unavailable]` … its Bluetooth LE side is not the expected kind | the connect failed, or the reader did not offer the expected service or characteristics: write down the whole message (it says which) and stop, it is a desk fix |
| `[obd_timeout]` naming `ATZ` or the first request | the link came up but the first reply was late: write down the line; the timeouts may be too short for LE |
| no `obd_*` tools in Claude | `obdReader` was not read: check the file, the key, and that Claude was restarted |

**L3. A log.** Engine idling. Ask for `obd_log_start` (the default preset) and let it run a few
minutes. Mid-log, pull the reader out, wait 10 seconds, put it back. Wait a minute, then ask for
`obd_log_stop` and copy the summary. Its gap line says how long the reader was gone, how many
reconnects it took and, if an open failed, `last open error: …`.

**L4. The phone.** Engine off, ignition position 2. Turn the phone's Bluetooth on, open the OBD
app and let it connect to the reader. Then ask Claude for `obd_health` and copy the whole
message: whether it is "not found" or a failed connect. Close the app and turn the phone's
Bluetooth off again.

**L5. The Classic pairing (optional, if there is time).** Pair the reader again as at A3 (System
Settings > Bluetooth, `VEEPEAK`, PIN `1234`), leave `obdReader` as it is, and ask Claude for one
`obd_health` over LE. Copy the whole answer: it says whether the pairing gets in the way of LE.
Then forget the pairing again.

Then take the reader out until the owner decides it may stay in.

### Results (Bluetooth LE)

Empty until the visit.

| Question | Step | Answer |
|---|---|---|
| Does the reader advertise and connect over LE from this Mac? | L1 | |
| Does the Classic pairing get in the way? (Answered only by L5; the pairing is forgotten before the visit) | L5 | |
| Service and characteristic UUIDs, and the write type (the `ready` line's values) | L1 | |
| Scan-to-ready time | L1, L2 | |
| First-reply time: are the `ATZ` and first-request timeouts long enough? | L1, L2 | |
| Does a second connection work with no pairing? | L2 | |
| Does it connect again after a power cycle? | L3 | |
| What the phone holding the link looks like (not found, or a failed connect) | L4 | |
| Does Claude Desktop show the macOS Bluetooth prompt when the recorder starts the helper (no recorder from another app alive)? | L2 | |
| Does a log start? | L3 | |
| The gap and the reconnect (length, attempts, last open error) | L3 | |
