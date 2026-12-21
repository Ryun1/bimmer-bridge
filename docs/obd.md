# The Bluetooth OBD reader

An optional second way into the car, for logging basic engine data while driving. A Bluetooth
ELM327 OBD-II reader stays in the car's OBD port; the Mac talks to it over Bluetooth, and Claude
reads it through the `obd_*` tools of the same MCP server. It was added for the owner's reader, a
**Veepeak OBDCheck BLE+**, on a 2005 E61 550i. The tools' contract, their arguments and every
error code are in [tools.md](tools.md#obd-bluetooth-reader); this page is how to set it up and
use it.

**Status:** stage 1 (desk work) is done. No real reader has been opened by the bridge yet: the
code was tested against a scripted reader and a pseudo-terminal. The first run at the car is
[at-the-car/obd-checklist.md](at-the-car/obd-checklist.md). Everything below marked "to be checked at
the car" is not known yet.

## What it is for, and what it is not

- **Generic engine data only.** The reader speaks generic OBD-II (SAE J1979): current data
  (service 01), stored and pending codes (03, 07), the freeze frame (02) and vehicle information
  such as the VIN (09). On this car the engine module (the DME) is expected to answer; whether the gearbox
  module answers too is to be checked at the car.
- **BMW work stays on the cable.** Fault memory in every module, `STATUS_` jobs, sweeps and the
  census are the `ediabas_*` tools over the K+DCAN cable, parked. The reader cannot carry BMW's
  own protocol, so it never replaces the cable.
- **Why Bluetooth at all:** the cable runs across the footwell and is in the way when driving.
  So the split is: parked, the cable; driving, the reader.
- **Codes only.** `obd_read_dtcs` gives P-codes with no text. Claude explains them; for a code's
  BMW text and detail, read the DME on the cable.

## One OBD socket

The car has one OBD socket. The reader and the cable cannot both be in it, and no code checks
this. **Never use a splitter with the reader and the K+DCAN cable at once:** both drive the same
K-line (pin 7), and the reader's own keep-alive messages would collide with the cable's
telegrams. Take the reader out before the cable goes in, then run `bridge_health` as usual.

## Pairing the Veepeak

The Veepeak is dual-mode: Bluetooth Classic with a serial port (SPP) and Bluetooth Low Energy.
The bridge uses the serial port, so it pairs as a Classic device in macOS.

1. Reader in the car's OBD port. It has no power switch: it is on whenever it is plugged in (a
   blue LED). Ignition position 2 so that the car answers later.
2. If an iPhone app (OBD Fusion, for example) uses the reader, disconnect it first: Veepeak says
   only one app can be connected at a time. On iOS the reader is connected from inside the app,
   not from iOS Settings, so closing the app's connection (or turning the phone's Bluetooth off)
   frees it.
3. On the Mac: System Settings > Bluetooth. The reader shows as `VEEPEAK`. Connect it; the PIN is
   `1234`.
4. In Terminal: `ls /dev/cu.*`. A new `/dev/cu.<name>` is the reader's serial port. The exact
   name is to be checked at the car (probably `/dev/cu.VEEPEAK`). If the reader pairs but no
   `/dev/cu.*` appears, stop: the bridge cannot use it over SPP, and a BLE transport is a
   separate piece of work.

macOS created `/dev/cu.<name>` for another paired Classic device with a serial port on this Mac,
so SPP is expected to work; whether it does for the Veepeak, and what opening the port does when
the reader is out of range, are to be checked at the car.

## Settings

Add `obdReader` to the settings file (`config.local.json` in a checkout, `bridge.json` in an
installed bridge), then restart Claude (Cmd+Q and reopen):

```json
"obdReader": { "kind": "spp", "path": "/dev/cu.VEEPEAK" }
```

`path` is the device from step 4, absolute or starting with `~/`. `protocol` is optional: an
ELM327 protocol number (`"3"`, `"4"` or `"5"`) to use in place of the reader's own search, set
once the first run at the car has shown which one the DME uses. Without `obdReader` there are no
`obd_*` tools at all. The full rules are in [tools.md](tools.md#obd-bluetooth-reader) and the
`_obdReader` comment in `config.local.example.json`.

## The tools

| Tool | What it does |
|---|---|
| `obd_health` | first call: the reader, its protocol, the voltage at the port, which modules answer, the supported PIDs, the VIN if the car gives it, whether a log is running |
| `obd_read` | one reading of 1–12 PIDs (`rpm`, `coolant`, or hex such as `0C`) |
| `obd_read_dtcs` | the warning lamp (MIL), stored and pending codes, the freeze frame; codes only |
| `obd_log_start` | starts a log: a preset (`drive`, the default; `warmup`; `trims`; `coldstart`) or a PID list, an optional label and time limit |
| `obd_log_status` | the running log: time so far, samples, gaps, rates, last values |
| `obd_log_stop` | stops the log and returns its summary |
| `obd_log_list` | the recorded sessions, newest first |
| `obd_log_read` | the summary of any session, optionally a time window and bucket size |

| Preset | PIDs |
|---|---|
| `drive` | engine speed, vehicle speed, load, throttle, air flow (MAF), timing advance, coolant, intake air temperature |
| `warmup` | engine speed, coolant, intake air temperature, short- and long-term fuel trims, both banks |
| `trims` | short- and long-term fuel trims and upstream O2 sensors, both banks, air flow, load |
| `coldstart` | engine speed (weight 4), short-term fuel trims both banks (3), load (2), coolant, intake air temperature, long-term fuel trims both banks, throttle (1 each); stops after 10 minutes unless `maxMinutes` is given |

K-line asks one PID per request, a few requests a second in all, so each PID in a preset gets
about one reading a second. The real rate is to be checked at the car; until then
`obd_log_start` gives its rates as estimates.

## Logging a drive

The reader is owned by a small background recorder, `obdlogd`, not by Claude: Claude Desktop runs
two copies of the MCP server and stops them when it quits, so the recorder is a process of its
own. A tool or the CLI starts it when needed; it keeps a log going when Claude quits or a new chat
starts, and exits after five minutes with no log and no client. While it records, it keeps the
Mac from idle sleep. With the lid closed on battery the Mac still sleeps: the log then shows a
gap (`mac slept`), and a Bluetooth drop shows as a gap while the recorder reconnects.

A log ends with `obd_log_stop`, at its time limit, or by itself when the engine has been off for
10 minutes (RPM 0, or no answer from the car), and, when `battery.warnBelowVolts` is set, after
2 minutes with the engine off and the port voltage below it. So a log forgotten at the end of a
drive does not keep the reader and the DME awake.

**The CLI**, for starting a log before setting off without Claude open:

```sh
bimmer-bridge-obdlog health
bimmer-bridge-obdlog start --preset drive --label commute
bimmer-bridge-obdlog status
bimmer-bridge-obdlog stop
bimmer-bridge-obdlog list
bimmer-bridge-obdlog summary <session>
```

Also `read <pid…>`, `dtcs` and `--max-minutes N`. In a checkout it is
`node server/dist/obdlog.js`; an installed bridge has `bin/bimmer-bridge-obdlog`. It reads the
same settings file and talks to the same recorder, so a log started from the CLI can be stopped
and read by Claude.

## A cold-start log

The `coldstart` preset records the engine from key-on: idle speed, coolant, intake air, load and
both banks' fuel trims. At about 250 ms a request, engine speed comes about every second, the
short-term trims every 1.5 s and the slow values every 4 to 5 s.

1. That morning, before the first start, plug the reader in.
2. Start the log: `obd_log_start` with `preset: "coldstart"` (or
   `bimmer-bridge-obdlog start --preset coldstart`).
3. Start the engine.
4. Let it idle for 10 minutes (the log stops by itself at 10 minutes).
5. Stop the log: `obd_log_stop` returns the summary, also when the log has already stopped.
6. Unplug the reader.

The summary of a `coldstart` log has a section headed `Cold start (readings only):` with three
tables of readings and no verdict: idle speed per 10 s for the 2 minutes from the first sample
above 400 rpm (mean, min, max, count); coolant per minute with its calculated rise in °C a minute, then the
time it reached 80 °C or its last value and when; and the mean fuel trims per minute for both
banks (`–` where a bank has no sample). A last minute or 10 s step (after the first) with under 10 s of log
is left out; a last minute with under 50 s of log prints its coolant mean, with `–` for its
rise (a mean of the start of a minute reads low while coolant is rising). The tables cover the whole log (at most its first 30
minutes), whatever `from` and `to` say. Every `obd_log_stop` answer, also one that found no log
running, ends with
`Unplug the reader when you are done: it keeps the engine and gearbox modules answering with the key out.`

## Session files

One JSON-lines file per log in `obd-logs/` in the bridge's data folder
(`~/Library/Application Support/ediabas-bridge/obd-logs/` on a Mac, or under `EDIABAS_DATA_DIR`
when it is set), named `<YYYY-MM-DDTHHMM>-<label>.jsonl` (UTC). Each sample has its wall-clock
time and the time since the start; gaps, errors and the end are lines of their own. The header
names the reader, its protocol, the preset and the PIDs; the VIN in the header is stage 2 (for
now `obd_health` shows it). There is no location in the file. The recorder's socket, lock and own
log are in `obd/` in the same folder.

The summary (`obd_log_stop`, `obd_log_read`, the CLI's `summary`) is what Claude reads: a header,
one row per PID (count, rate, min, mean, max, last), events in time order (thresholds crossed,
sudden steps, gaps, how the log ended) and min/mean/max per time bucket. Claude files it with the
owner's car notes (the `e61-project-logging` skill, on the owner's setup) and compares drives.

## Battery

Pin 16 of the OBD socket is the car's permanent battery feed, and the reader has no power
switch. Veepeak gives at most 35 mA running and 15 mA in standby; 15 mA all day is about 0.36 Ah
a day. **Unplug the reader when the car is parked** for more than a short stop. `obd_health`
always ends with this reminder. When and how the reader goes to standby, and what it really
draws on this car, are to be checked at the car.

`obd_health`, `obd_read` and `obd_read_dtcs` read the voltage at the port (`ATRV`) first and start
their answer with a warning below `battery.warnBelowVolts`, as the cable tools do. It reads a
little under the battery itself.

## Read-only

The same rule as the cable: nothing that writes to the car.

- Tools and the CLI pass PID keys or numbers, never text. The recorder builds each line from
  numbers, and every line written to the reader is judged by `policy/obd.json` inside the port's
  write, the last step before it leaves the Mac. Anything not listed is refused.
- **Refused:** service 04 (clears codes and the freeze frame and resets the readiness monitors),
  05, 06, 08 (runs a test or an actuator), 0A, every service the policy does not list, header
  commands (`ATSH` and the like, which could address any module) and the reader's own write
  commands (`ATWM`, `ATSW`, `ATPP`, `ATSD`). A refusal is `[obd_line_refused]`: nothing was sent,
  and it is never retried.
- **No response count.** A request never carries the ELM's response-count digit (`010C1`): on
  this car the gearbox answers first, so a count of 1 returns its refusal and hides the engine's
  value. The policy refuses one on services 01 and 02 (`responseCount: false`).
- The reader's own settings commands that are allowed (such as `ATSP`, the protocol) change the
  reader, not the car.
- There is no tool to clear codes. Clearing is the owner's, by hand, as on the cable path.

The policy and its cases: `policy/obd.json`, `policy/cases/obd-cases.json`
([policy/README.md](../policy/README.md)). The design:
[history/specs/2026-12-15-obd-bluetooth-logging-design.md](history/specs/2026-12-15-obd-bluetooth-logging-design.md).
