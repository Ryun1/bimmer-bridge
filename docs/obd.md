# The Bluetooth OBD reader

An optional second way into the car, for logging basic engine data while driving. A Bluetooth
ELM327 OBD-II reader stays in the car's OBD port; the Mac talks to it over Bluetooth, and Claude
reads it through the `obd_*` tools of the same MCP server, from release 0.17.0. It has been used
with one reader, a **Veepeak OBDCheck BLE+**, on a 2005 E61 550i. The tools' contract, their
arguments and every error code are in [tools.md](tools.md#obd-bluetooth-reader); this page is how
to set it up and use it. A checklist for a first run at the car:
[at-the-car/obd-checklist.md](at-the-car/obd-checklist.md).

**Status:** the first run at the car was on 2026-12-20
([the record](history/results/2026-12-20-obd-first-run.md)). Over the reader's Bluetooth serial
port the bridge read the car, but macOS gave it only one working open per pairing, so a log could
not start. On 2026-12-24, on a fresh pairing, a log did start over that port, on the reader a health
read had left open: 1 min 52 s at warm idle, 448 readings (4.0 a second), no gaps. The next read, after the
log had closed the reader, got no answer; since then a stopped log leaves it open. On 2026-12-26 a
read after a log that had reached its time limit was answered, with no new pairing
([the record](history/results/2026-12-26-car-session.md)); after a log stopped by hand it has not
been tried. The bridge can also reach the reader over its Bluetooth LE side
([below](#bluetooth-le-ble)). That way is built and checked at the desk only: it has not yet run
against the reader, which is powered only from the car. The first run's
[results](history/results/2026-12-20-obd-first-run.md#results) win where they answer a point;
everything below still marked "to be checked at the car" is not known yet.

## What it is for, and what it is not

- **Generic engine data only.** The reader speaks generic OBD-II (SAE J1979): current data
  (service 01), stored and pending codes (03, 07), the freeze frame (02) and vehicle information
  such as the VIN (09). On the E61 two modules answered on the first run: the engine module
  (the DME, `12`) and the gearbox module (`18`). The gearbox answers first; a value is the
  engine's when both give one. `12` is the engine's address on this car's K-line. On a car whose
  engine has another address, that engine is shown as a module of its own, with its address.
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

## Two ways to reach the reader

The Veepeak is dual-mode: Bluetooth Classic with a serial port (SPP) and Bluetooth Low Energy
(LE). The bridge can use either; `obdReader.kind` in the settings says which.

| | `spp`: the serial port | `ble`: Bluetooth LE |
|---|---|---|
| How the Mac reaches it | the serial device macOS makes for a paired reader, `/dev/cu.<name>` | a small helper program, `obd-ble`, that the bridge starts and relays bytes through |
| Setup | pair it in System Settings with the PIN | no pairing; macOS asks once to allow Bluetooth |
| Opening it | at once | a scan, up to 20 s |
| At the car | read the car on 2026-12-20, but only on the first open after a pairing | not yet run |

The LE kind works only on macOS (the helper is a Mac program): set anywhere else, it is a
start-up warning (on the server's stderr: [install.md](install.md#the-bridges-settings)) and there
are no `obd_*` tools. Whichever kind is used, the reader takes one
connection at a time: the phone's OBD app closed, or the phone's Bluetooth off.

## Pairing the Veepeak (`spp`)

For the serial port kind only; the LE kind needs no pairing. The reader pairs as a Classic
device in macOS.

1. Reader in the car's OBD port. It has no power switch: it is on whenever it is plugged in (a
   blue LED). Ignition position 2 so that the car answers later.
2. If an iPhone app (OBD Fusion, for example) uses the reader, disconnect it first: Veepeak says
   only one app can be connected at a time. On iOS the reader is connected from inside the app,
   not from iOS Settings, so closing the app's connection (or turning the phone's Bluetooth off)
   frees it.
3. On the Mac: System Settings > Bluetooth. The reader shows as `VEEPEAK`. Connect it; the PIN is
   `1234`.
4. In Terminal: `ls /dev/cu.*`. A new `/dev/cu.<name>` is the reader's serial port. The exact
   name was `/dev/cu.VEEPEAK` on the first run. If the reader pairs but no `/dev/cu.*` appears,
   the bridge cannot use it over SPP: use the LE kind ([below](#bluetooth-le-ble)).

On the first run the port appeared and the bridge read the car through it, but only the first
open after a pairing carried data; every later open got nothing until the reader was forgotten
and paired again ([the record](history/results/2026-12-20-obd-first-run.md#the-first-run-2026-12-20)).
Until that is solved, each connection over SPP needs that pairing made again: in System Settings >
Bluetooth, Forget `VEEPEAK`, wait for it under Nearby Devices, Connect with PIN `1234`, then make
the one open (ask for `obd_health`) within a few seconds, and keep the calls less than five minutes
apart. `obd_log_start` within that time goes on with the open reader, so a log after `obd_health` needs only
the one open (run at the car on 2026-12-24), and `obd_log_stop` leaves it open for the next call (at the
car on 2026-12-26 it stayed open after a log that reached its time limit; a log stopped by hand has not been
tried). A log that ends by itself with the engine off closes it. If the reader is closed, or
drops, `[obd_timeout]` names `ATZ` and says to pair it again.

## Bluetooth LE (`ble`)

Over its LE side the reader is not paired at all: the bridge starts a small helper, `obd-ble`,
which scans for a device whose advertised name contains the configured name (`VEEPEAK`),
connects, and relays bytes between the bridge and the reader. What may be sent is still decided
in the bridge, by `policy/obd.json`, before a line reaches the helper
([obd-ble/README.md](../obd-ble/README.md)). **Not yet run against the reader:** the helper and
the bridge's side of it were checked at the desk with no reader present (the reader is powered
only from the car). The car visit for it is
[the checklist's Bluetooth LE part](at-the-car/obd-checklist.md#bluetooth-le-not-yet-run).

**The helper.** macOS only, built from Swift, so it needs the Xcode Command Line Tools
(`xcode-select --install`). In a source checkout `scripts/update-mac.sh` builds it, as
`obd-ble/out/obd-ble`; `scripts/stage-install.sh` puts it in an install as
`<prefix>/libexec/bimmer-bridge/obd-ble`, and the launchers point the server at it. A Homebrew
install on macOS builds it too ([install.md](install.md#with-homebrew)); an install from a
release older than 0.17.0 has no helper.

To set it up:

1. In System Settings > Bluetooth, forget `VEEPEAK` if it is paired from the serial port kind.
   Whether the old pairing gets in the way of LE is to be checked at the car; until then, forget
   it.
2. Close the phone's OBD app, or turn the phone's Bluetooth off: the reader takes one connection.
3. Set `"obdReader": {"kind": "ble", "name": "VEEPEAK"}` ([Settings](#settings)) and restart
   Claude.
4. Reader in the car's OBD port (lit), cable out. Ask for `obd_health`. It can take up to 20 s,
   where the serial port opened at once: the helper scans for the reader first.
5. The first time, macOS asks once whether to allow Bluetooth, naming the app that started the
   bridge (Claude, Terminal, iTerm …), not the helper. Allow it. The permission stays with that
   app, so a rebuild or an upgrade of the bridge does not ask again. From Terminal it asked once
   at the desk; from Claude Code and iTerm it did not ask at all. **From Claude Desktop it has not
   been tried:** whether the prompt shows when the bridge's background recorder starts the
   helper is to be checked at the car. If it never shows and the error says Bluetooth is not
   allowed, turn it on for that app in System Settings > Privacy & Security > Bluetooth.

`obd_health` then names the reader as `VEEPEAK (Bluetooth LE)`. Every failure to reach it is
`[obd_reader_unavailable]`, starting `The OBD reader "VEEPEAK" (Bluetooth LE) cannot be used:`
and then the reason:

| The message goes on | What to do |
|---|---|
| it was not found within 20 s | is the reader plugged in and lit? Close the phone's OBD app or turn the phone's Bluetooth off; ask again |
| Bluetooth is not allowed for the app that started the bridge | System Settings > Privacy & Security > Bluetooth: allow it for that app, ask again |
| Bluetooth is off on this Mac | turn it on, ask again |
| its Bluetooth LE side is not the expected kind (with what was found) | the reader connected but did not offer the expected service (`FFF0`) or characteristics, or the connect failed: note the message; `service` in the settings may need another value |
| the helper `<path>` is not there | a checkout's own server: build it with `scripts/update-mac.sh` in the checkout. An installed bridge: install it again as [install.md](install.md#updating) says (a source install: `scripts/update-mac.sh`, then stage again into an empty `<prefix>`) |
| the helper `<path>` does not accept the bridge's arguments | a helper from another build: rebuild it with `scripts/update-mac.sh` (an installed bridge: install it again, as above) |
| no answer from the helper within 23 s | the helper hung; ask again once |

## Settings

Add `obdReader` to the bridge's settings file (`bridge.json` for an installed bridge, `config.local.json`
in a checkout; where they are: [install.md](install.md#the-bridges-settings)), then restart Claude (Cmd+Q and reopen):

```json
"obdReader": { "kind": "spp", "path": "/dev/cu.VEEPEAK" }
```

or, for Bluetooth LE (macOS only):

```json
"obdReader": { "kind": "ble", "name": "VEEPEAK" }
```

For `spp`, `path` is the device from step 4, absolute or starting with `~/`. For `ble`, `name` is
the reader's advertised name, 1 to 40 characters, matched as "the name contains it" with case
ignored; `service` is optional, the reader's LE service (`"FFF0"` when left out). `path` belongs
to `spp` only and `name` and `service` to `ble` only: a mix is a start-up warning and the reader
is ignored. `protocol` is optional for both: an ELM327 protocol number (`"3"`, `"4"` or `"5"`) to
use in place of the reader's own search; the first run found the DME on `5` by the search.
Without `obdReader` there are no `obd_*` tools at all; with it set and still no `obd_*` tools,
the server's stderr says why ([install.md](install.md#troubleshooting)). The full rules are in
[tools.md](tools.md#obd-bluetooth-reader) and the `_obdReader` comment in
`config.local.example.json`. `dashboard` and `dashboardPort`, both optional, are the
[live page](#the-live-page)'s.

The recorder (below) keeps the reader it was started with. After changing `obdReader`, restart
Claude, and if a recorder is still running, wait until it exits by itself (five minutes with no
log and no `obd_*` call) before the next `obd_*` call, or it goes on using the old reader.

## The tools

| Tool | What it does |
|---|---|
| `obd_health` | first call: the reader, its protocol, the voltage at the port, which modules answer, the supported PIDs, the last characters of the VIN if the car gives it, whether a log is running |
| `obd_read` | one reading of 1–12 PIDs (`rpm`, `coolant`, or hex such as `0C`) |
| `obd_read_dtcs` | the warning lamp (MIL) and code count, in all and per module, stored and pending codes, the freeze frame and the module that holds it; codes only |
| `obd_log_start` | starts a log: a preset (`drive`, the default; `warmup`; `trims`; `coldstart`; `warmidle`) or a PID list, an optional label and time limit; gives the [live page](#the-live-page)'s address |
| `obd_log_status` | the running log: time so far, samples, gaps, rates, last values, and the live page's address |
| `obd_log_stop` | stops the log and returns its summary |
| `obd_log_list` | the recorded sessions, newest first |
| `obd_log_read` | the summary of any session, optionally a time window and bucket size; with `pids`, a table of up to 6 PIDs over time to draw a chart from |
| `obd_log_compare` | the fuel trims of two sessions side by side, by engine speed and load |

| Preset | PIDs |
|---|---|
| `drive` | engine speed, vehicle speed, load, throttle, air flow (MAF), timing advance, coolant, intake air temperature |
| `warmup` | engine speed, coolant, intake air temperature, short- and long-term fuel trims, both banks, load, fuel system status |
| `trims` | short- and long-term fuel trims and upstream O2 sensors, both banks, air flow, load, engine speed, coolant, fuel system status |
| `coldstart` | engine speed (weight 4), short-term fuel trims both banks (3), load (2), coolant, intake air temperature, long-term fuel trims both banks, throttle, fuel system status (1 each); stops after 10 minutes unless `maxMinutes` is given |
| `warmidle` | for a warm engine left at idle: engine speed and short-term fuel trims both banks (weight 2), load, coolant, long-term fuel trims both banks, air flow, timing advance, the O2 sensors after the cats, fuel system status (1 each) |

K-line asks one PID per request. On the first run, engine idling, a request took about 250 ms
(236 to 307 ms), so one pass over eight PIDs took about 2 s: about four requests a second in
all, which a preset shares among its PIDs by their weights. The presets' rates are not yet set
from that measurement, so `obd_log_start` still gives its rates as estimates.

## Logging a drive

The reader is owned by a small background recorder, `obdlogd`, not by Claude: Claude Desktop runs
two copies of the MCP server and stops them when it quits, so the recorder is a process of its
own. A tool or the CLI starts it when needed; it keeps a log going when Claude quits or a new chat
starts, and exits after five minutes with no log and no client. While it records, it keeps the
Mac from idle sleep. With the lid closed on battery the Mac still sleeps: the log then shows a
gap (`mac slept`; a sleep of under about 30 s may not be noticed), and a Bluetooth drop shows as a gap while the recorder reconnects. A reader that restarts by itself, as
a voltage dip while the engine is cranked can make it, is set up again on the same link: a short gap
(`reader restarted`), then the log goes on (tested with a fake reader only). The restart shows by the
reader's echo; one that does not echo then is not set up again, and its log has no data until the
10-minute rule below ends it. Over LE
each reconnect is a new scan of up to 20 s, so the gaps are longer; when an open failed, the
summary's gap line ends with `; last open error: …`, the last failure's message.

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
bimmer-bridge-obdlog export <session>
```

Also `read <pid…>`, `dtcs` and `--max-minutes N`. In a checkout it is
`node server/dist/obdlog.js`; an installed bridge has `bin/bimmer-bridge-obdlog`. It reads the
same settings file and talks to the same recorder, so a log started from the CLI can be stopped
and read by Claude.

## The live page

While a log runs, the recorder also serves a page that shows it as it records, in a browser on
the same Mac. It is for a passenger, or for a parked car with the engine running; it is not for
the driver to watch. It has not yet shown a real log: it is built and checked at the desk only,
against a fake reader and the demo below.

**What it shows.** For each of the log's PIDs, and for engine speed and the port voltage, the
last value, a dial where the value has a scale, the requests a second, and a chart of the last 2,
5 or 15 minutes. Above them: the log's label, preset and reader (for a Bluetooth serial reader
its device's file name, such as `cu.OBDII`, never its folder), whether it is recording, has ended
or is reconnecting to the reader (with the reason), the time since the start, the samples, the
gaps and the requests a second over the last 30 s. A gap is hatched on the charts and a
threshold is a dashed line, with a flag on the value past it: coolant above 110 °C, a short-term
fuel trim beyond ±15 % or a long-term one beyond ±10 %, the port voltage below
`battery.warnBelowVolts` (else 12.2 V), the same thresholds as `obd_log_read`'s summary. They
are for the eye only: nothing acts on them. A value with no reading for three of its own intervals
(at least 5 s; 30 s while it has only one) is marked stale, so the port voltage, read every 10 s,
is not stale between two readings. A tile shows one module's
values, the engine's once it answers, else those of the first module that did, which it names. It
counts its PID's failed readings and gives the last one's reason; a PID that was not asked because
the reader was still on an earlier line (`reader_busy`) is not one. A page opened after the start catches up on the log so far (up to its last 20 000
lines; its counts are the whole log's).

**Its address.** `obd_log_start` and `obd_log_status` end with a line that gives it (the CLI's
`start` and `status` too):

```
Live page, on this Mac only (for a passenger or a parked car, not for the driver to watch): http://127.0.0.1:<port>/
```

The page starts with the recorder's first log, never for `obd_health`, `obd_read` or
`obd_read_dtcs`, and stays up until the recorder exits (after five minutes with no log and no
client); an open page does not keep it running. The address stays the same for every log
until then. If the page could not start (within 2 s), the log starts without it and the line is
left out; the next `obd_log_start` tries again.

**No controls.** The page only shows. Its one choice is the chart's window; nothing on it, and
nothing a browser sends, can start, stop or change a log or reach the reader. A log is started
and stopped with the tools or the CLI.

**Who can see it.** It listens on `127.0.0.1` only, so another computer cannot reach it, but any
program run by any user of this Mac can read it while it is up. It shows the same readings as the
session file: no VIN and no location. Another site's page cannot read it or use it up: a request
with an `Origin` other than `http://127.0.0.1:<port>` or `http://localhost:<port>` is refused, and
so is one the browser marks as from another site (`Sec-Fetch-Site`), except opening the page
itself from a link. How each limit is enforced:
[safety.md](safety.md#the-obd-reader-optional-obdreader), row 6.

**Settings.** Two optional keys in `obdReader`: `"dashboard": false` turns the page off (the
recorder then listens on its Unix socket alone), and `"dashboardPort"` (1024 to 65535) is the port
to use, else a free one (also when that one is taken). The details:
[tools.md](tools.md#the-obd-recorder) and [the `obdReader` setting](tools.md#the-obdreader-setting).

**Trying it at the desk.** In a checkout,
`node --import ./tools/ts-resolve.mjs tools/obd-dashboard-demo.ts` serves the page fed with a
made-up warm-up, and prints its address. It talks to no reader and no recorder
([tools/README.md](../tools/README.md#the-obd-live-page-with-made-up-data-obd-dashboard-demots)).

## A cold-start log

The `coldstart` preset records the engine from key-on: idle speed, coolant, intake air, load,
both banks' fuel trims, the throttle and the fuel system status. At about 250 ms a request, engine speed comes about every second, the
short-term trims every 1.5 s and the slow values every 4 to 5 s.

1. That morning, before the first start, plug the reader in.
2. Start the log: `obd_log_start` with `preset: "coldstart"` (or
   `bimmer-bridge-obdlog start --preset coldstart`).
3. Start the engine.
4. Let it idle for 10 minutes (the log stops by itself at 10 minutes).
5. Stop the log: `obd_log_stop` returns the summary, also when the log has already stopped.
6. Unplug the reader.

The summary of a `coldstart` log has a section headed `Cold start (readings only):` with three
tables of readings and no verdict:

- idle speed per 10 s for the 2 minutes from the first sample above 400 rpm (mean, min, max,
  count);
- coolant per minute with its calculated rise in °C a minute, then the time it reached 80 °C, or
  its last value and when;
- the mean fuel trims per minute for both banks (`–` where a bank has no sample).

The tables cover the whole log (at most its first 30 minutes), whatever `from` and `to` say. A
last minute or 10 s step (after the first) with under 10 s of log is left out; a last minute with
under 50 s of log prints its coolant mean, with `–` for its rise (a mean of the start of a minute
reads low while coolant is rising).

Every `obd_log_stop` answer, also one that found no log running, ends with
`Unplug the reader when you are done: it keeps the engine and gearbox modules answering with the key out.`

## Session files

One JSON-lines file per log in `obd-logs/` in the bridge's data folder
(`~/Library/Application Support/ediabas-bridge/obd-logs/` on a Mac;
`$XDG_DATA_HOME/ediabas-bridge/obd-logs/`, else `~/.local/share/ediabas-bridge/obd-logs/`, on
Linux; under `EDIABAS_DATA_DIR` when it is set), named `<YYYY-MM-DDTHHMM>-<label>.jsonl` (UTC). Each sample has its wall-clock
time and the time since the start, and the module's address (`src`) when the engine did not answer
and another module did; gaps, errors (`timeout`: no answer in time; `reader_busy`: not asked, the reader
was still on an earlier line) and the end are lines of their own. The header
names the reader (its path, or for LE its name and service, with `transport` `bt-spp` or
`bt-le`), its protocol, the preset and the PIDs. The header holds no VIN (`obd_health` shows
its last characters), and there is no location in the file. The recorder's socket, lock and own
log are in `obd/` in the same folder.

The summary (`obd_log_stop`, `obd_log_read`, the CLI's `summary`) is what Claude reads: a header,
one row per PID (count, rate, min, mean, max, last), events in time order (thresholds crossed,
sudden steps, gaps, how the log ended) and min/mean/max per time bucket. Claude can file it with
your own car notes and compare drives. Readings of a module other than the engine are never mixed
with the engine's: the summary gives them rows of their own (`rpm/18`), the CSV names the module in
`note`, and a chart, the cold-start tables and a comparison use the engine's when there are any.
A chart, the cold-start tables and a comparison say what they left out.

**A chart.** Ask Claude to chart a log: `obd_log_read` with `pids` gives it up to six PIDs as a
table, the mean per bucket, with an empty row wherever the log has a gap.

**A spreadsheet.** `bimmer-bridge-obdlog export <session>` saves the whole log as
`<session>.csv` in the captures folder (`capturesDir`), or as the file `--out` names; it never
writes over a file. It has one row per reading, not a column per PID: the car answers one PID at a
time, so no two readings share a time. Filter or pivot on the `key` column to get one PID, and
plot `value` against `offset_s` (seconds from the start). A gap is a row with no value and its
length and reason in `note`. The file holds no VIN and no location.

**The session report** (`ediabas_session_report`) lists the logs of the same day.

**Comparing two logs.** Two drives never line up by time, so `obd_log_compare` (the CLI's
`compare <a> <b>`) compares the fuel trims of two sessions by operating condition: for each bank
and each cell of engine speed and load, the number of samples and the mean short-term, long-term
and total trim in each log, and the difference of the totals (the second log minus the first).
It uses warm samples only (coolant at or above 80 °C) and closed loop only (fuel system status
2), each when the log holds that PID, and says which filters it applied to each log. The log
holds the first fuel system's status only, so both banks are filtered on it. A cell with
fewer than 10 samples in either log shows its numbers and `too few` in place of a difference.
The answer is readings, not a verdict. The `trims`, `warmup` and `coldstart` presets log the
PIDs it needs; whether this car's engine answers the fuel system status (PID 03, which its
supported list does not name) is not known until a log at the car, and a log without it is
compared on the warm filter alone.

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
  write, the last step before it leaves the Mac. Anything not listed is refused. Over LE that
  check is made before the line goes to the helper, which connects only to a device whose name
  matches, writes only what the bridge gave it, and only to the reader's one write
  characteristic.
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
