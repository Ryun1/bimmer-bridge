# At the car: the Veepeak OBD reader, first run

The first run of the owner's Bluetooth OBD reader, a **Veepeak OBDCheck BLE+**, on the 2005 E61
550i, with Claude. It answers the open questions of the design
([§8](superpowers/specs/2026-12-15-obd-bluetooth-logging-design.md)), which decide stage 2 of
the work: the protocol, the PIDs in the presets, the timeouts and the poll rate. It is steps 0–4
of the transport spike's checklist
([§2](spikes/2026-12-05-obd-reader-and-transport.md#2-at-car-checklist-for-the-owner-39)),
rewritten for this reader, then the first check through the bridge (step 5).

What is known about the reader before the run (from Veepeak, not checked on this car):
dual-mode Bluetooth, Classic with a serial port (SPP) and BLE; pairs as Classic with PIN `1234`;
shows as `VEEPEAK`; ELM327 v2.2-compatible firmware (not an STN chip, so the spike's `STI` and
`STDI` lines are left out); at most 35 mA running and 15 mA in standby; no power switch; a blue
LED. On iOS it is connected from inside an app, and only one app can be connected at a time.

Ignition **position 2 (engine off)** unless a step says otherwise. Battery charger if you have
one. Write down every answer exactly as printed, then fill in [the results](#results).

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
- Use one program on the reader at a time: quit `screen` before step 3, and quit `pollrate.py`
  before step 5. The bridge locks the port while it uses it, but `screen` and `pollrate.py` take
  no lock, so nothing stops them sharing it with the bridge and mixing up its replies. Whether
  macOS itself refuses a second open of the Bluetooth port is to be checked at the car (write it
  down if `screen` or the bridge says the device is busy).

## Step 0: pair and find the port

1. K+DCAN cable out of the OBD socket first: the car has one socket, and never use a splitter
   (the reader and the cable both drive the K-line on pin 7).
2. Reader in the car's OBD port. With no power switch it is on as soon as it is in: note what
   the blue LED does (on, blinking, off).
3. If the iPhone's OBD Fusion (or any other app) has used the reader, disconnect it in the app,
   or turn the phone's Bluetooth off for the run: the reader takes one connection at a time.
4. On the Mac: System Settings > Bluetooth. Find `VEEPEAK` and connect it, PIN `1234`. Note the
   name macOS shows.
5. In Terminal: `ls /dev/cu.*`. A new `/dev/cu.<name>` means **SPP works**. Write the name.
   `system_profiler SPBluetoothDataType` shows the reader's address: write the first three pairs
   only.
6. If it pairs but no `/dev/cu.*` appears, or it never shows in System Settings: **stop here.**
   Write down what macOS showed. The bridge cannot use the reader over SPP, and the BLE route is a
   separate design. Do not go on to the other steps.

## Step 1: who the reader is

`screen /dev/cu.<name> 38400` (the number does not matter over Bluetooth). Quit later with
Ctrl-A, then K, then y. If `screen` waits a long time or says the device is busy, write that down
(it is the answer to "what does opening the port do").

| Type | Expect | Write down / what it means |
|---|---|---|
| `ATZ` | `ELM327 v2.2` (or another version) | the version string; clones often print v1.5 or v2.1 whatever is inside |
| `ATI` | the same version string | as above; `obd_health` prints this one |
| `AT@1` | `OBDII to RS232 Interpreter`, a brand, or `?` | `?` or garbage points to a clone chip; the parser must tolerate it |
| `ATRV` | `12.4V` | voltage at the port, ignition on, engine off. Note the exact form (`12.4V`, `12.4 V`, `12,4V`) |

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

After steps 0–2 have passed (step 3 too, if there is time). Quit `screen` and `pollrate.py`.

1. Add `obdReader` to the settings file with the device from step 0
   ([obd.md](obd.md#settings)): `"obdReader": { "kind": "spp", "path": "/dev/cu.<name>" }`. Leave
   `protocol` out for this first run.
2. Quit Claude Desktop (Cmd+Q) and reopen it, so the server reads the new key. Ignition position 2.
3. Ask Claude to run `obd_health`. Copy the whole answer.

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

One row per open question in the design's §8. Fill in the "Answer" column at the car.

| Design §8 question | Step | Answer |
|---|---|---|
| Does the Veepeak pair as SPP and give `/dev/cu.*` on macOS 26? (name, address prefix, what opening it did) | 0, 1 | |
| `ATI`, `AT@1` answers (`STI` not asked: not an STN chip) | 1 | |
| Protocol (`ATDPN`: A5/A4/A3), and whether a fixed `ATSP5`/`ATSP3` was needed | 2 | |
| Supported PIDs (`0100`/`0120`/`0140`/`0160` raw lines); how many modules answer (`ATH1`) | 2 | |
| Real ms per request; response count digit (`010C1`) on/off; `ATAT2` | 3 | |
| Does service 09 give the VIN? (17 characters, matches: yes/no; never the VIN itself) | 2 | |
| Reader standby behaviour (LED at 0/5/15/30 min; drain if measured) | 4 | |
| Stage-2 check: `obd_health` through the bridge | 5 | |

Also note: `ATRV` against the battery voltage if known, the `0101` MIL and code count, the raw
`03`/`07` lines, and anything the reader printed that this page did not expect.
