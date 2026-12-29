# Changelog

Every release's notes, newest first. These are records: each section is left as it was written for
that release, and the paths, commands and folder names in it are the ones the repo had then (only
link targets are updated, so links still resolve). For the current layout and state, see the
[README](README.md).

## Unreleased

Nothing on main since 0.19.0 yet.

## What changed in 0.19.0

A first-run setup command, `bimmer-bridge-setup`, and four more reads of the engine computer and its battery
sensor. The telegram rule lets through three more exact telegrams and the job policy one more job; their
version numbers (2 and 8) stay, and so does the OBD line policy (version 1). The tools are the same.

**At the car.** 0.18.0 was at the car on 2026-12-26, engine off. What is new in 0.19.0 was not: the
bridge has not run the four new reads there yet, and the setup command has been tried at the desk on a Mac
only. Bluetooth LE has not been run at the car.

**Update from 0.18.0**, by how the bridge was installed ([install.md](docs/install.md#updating)). Stop any
OBD log first (`obd_log_stop`).

- **A checkout whose own server you run:** run `scripts/update-mac.sh`.
- **Homebrew:** `brew update`, then `brew upgrade bimmer-bridge`, once the formula on `main` names
  this release (a commit shortly after the release is published).
- **A Linux tarball:** unpack the new one beside the old, point the registration at its launcher,
  and remove the old folder.

Then restart Claude Desktop (Cmd+Q, then open it) and every Claude Code session, and upload the release's
two `.skill` files on claude.ai (**Upload new version**). From a checkout, before the next visit to the car,
warm the pre-flight cache at the desk
([at-the-car](docs/at-the-car/README.md#before-going-to-the-car)): the telegram rule changed, so the saved
verdicts are judged again. Your engine config needs no change.

**First-run setup in one command.** `bimmer-bridge-setup` asks for the SGBD folder, writes the engine's
config, checks the install and prints the lines that register it with Claude. It never changes a config
that is there, does not open the cable and sends nothing. `bimmer-bridge-setup --check` tests an install and
changes nothing (the engine adds a line to its audit log): run it first when something does not work ([install.md](docs/install.md#first-run-setup)).
It also catches an SGBD folder with no SGBD file in it, which `ediabasd health` accepts.

- The `bimmer-bridge` skill says what to do about four more error codes: `bad_request`, `bad_response`,
  `invalid_arguments` and `policy_unavailable`. A test now fails when the skill leaves out a code.
- The release check requires `ediabas_visit_report`, and a test holds its tool list to the tools the
  server registers. In 0.18.0 the check did not look for that tool.
- The first car read after the cable is plugged in can still fail with `IFH-0003`; ask for it once more
  ([install.md](docs/install.md#troubleshooting)).
- Docs: `server/README.md` links to [tools.md](docs/tools.md) instead of its own, outdated table;
  `architecture.md` and `development.md` are up to date with the code.

**The DME's oil values can be read.** The telegram rule has a third reviewed `$30` telegram: `30 0E 01`
to the engine computer (address `12`), the oil sensor's current state. With it `N62_TUE`
`STATUS_MESSWERTE_OEL` is no longer refused: it gives the short- and long-term mean oil level, the
sensor's level, the oil temperature and the permittivity.

**Two more reads that INPA has, for the same engine computer.** The telegram rule has a fourth and a fifth
reviewed `$30` telegram, `30 48 01` and `30 45 01` to address `12`: the rear O2 sensor voltages, bank 1 and
bank 2 (`N62_TUE` `STATUS_L_SONDE_H` and `STATUS_L_SONDE_2_H`, refused until now). The job policy allows
`IDENT_IBS`, the battery sensor's part number, serial number and versions, a plain `$22` read.

The three `$30` entries come from the SGBD files, and INPA's trace at the car on 2026-12-26 shows INPA
sending the same bytes ([the results](docs/history/results/2026-12-26-car-session.md)). The bridge itself has not run the four jobs at the car yet ([the first
runs](docs/at-the-car/README.md#the-dmes-oil-values-first-run)). The engine and the server must be of the
same build.

**At the car on 2026-12-26, with 0.18.0:** the first `ediabas_drain_read` and the first sweep with
`census: true` each finished in one call, and the OBD reader answered a read after a log that had reached its
time limit, with no new pairing.

**The first read after plugging the cable in waits longer for the cable's echo.** That echo can come about
230 ms late, and the engine gave up after 120 ms with `IFH-0003`. On the first exchange after the port is opened
it now waits up to 300 ms when nothing came in the first 120. Nothing more is sent, and every other exchange is as
before ([D80](ediabasd/DIFFERENCES.md#the-link-d41-to-d48-d80), issue #220). Not yet checked at the car.

## What changed in 0.18.0

**Update if you use a Bluetooth OBD reader (`obdReader`) with 0.17.0: that release could clear the
car's fault codes by accident.** After a request timed out, 0.17.0 waited at most 3 s and then wrote
the next one, though the reader could still be working. An ELM327 reader that is written to while it
works can drop the start of the line, and what is left of the request `0104` can be `04`, clear codes
(it also clears the freeze frame and resets the readiness monitors), after the line policy has passed
it. This is what is known of ELM327 readers; it was found in a review, and has not been seen or
measured on a real one. Now a request goes out only to a reader that has answered every line before
it, or has given its name again since. One narrow case is left, and
[safety.md](docs/safety.md#the-obd-reader-optional-obdreader) names it. The K+DCAN cable's path is
not affected. Until you update, do not use the `obd_*` tools of 0.17.0.

The rest of the release: a visit to the car as one file (`ediabas_visit_report`), a live page of an
OBD log, a log as CSV or as a chart, a sweep that reads the idents in the same pass, and the fixes from a
review of the whole repo. The job policy (version 8), the telegram rule (version 2) and the OBD line
policy (version 1) are unchanged from 0.17.0. The server has one more tool, `ediabas_visit_report`:
twenty-four, and the nine `obd_*` tools when `obdReader` is set (thirty-three in all).

**At the car.** Nothing in this release has been run over the cable: the last cable session was on
2026-12-20, before 0.17.0. That holds for the engine and cable layer fixes, the grouped sweep and
the shorter holder check. The Bluetooth reader had one short session, on 2026-12-24 over Bluetooth
Classic, with main as it was on 22 December: a health read, then a log of 1 min 52 s at warm idle
on the same open reader (448 readings, no gaps). The changes made after it ("From the reader's log at
the car", below) have not been at the car, and nothing has over Bluetooth LE.

**Update from 0.17.0**, by how the bridge was installed ([install.md](docs/install.md#updating)).
For every install, stop any OBD log first (`obd_log_stop`). A log that still runs in the old recorder is
not cut off, but a restarted Claude cannot stop it: it ends at its time limit, or when the engine has
been off for 10 minutes, and until then the `obd_*` tools that need the recorder answer `obd_busy`.

- **A checkout whose own server you run:** run `scripts/update-mac.sh`. This first time the old script
  still does the whole run, and it does not put the old build back when a step fails; from the next run
  on the new one does. If it fails, run it again.
- **Homebrew:** `brew update`, then `brew upgrade bimmer-bridge`, once the formula on `main` names
  this release (a commit shortly after the release is published).
- **A Linux tarball:** unpack the new one beside the old, point the registration at its launcher,
  and remove the old folder.

Then:

1. Restart Claude Desktop (Cmd+Q, then open it) and every Claude Code session. One that was not
   restarted still runs the old version, and its `obd_*` tools say so once the new recorder runs.
2. From a checkout, at the desk and before the next visit to the car, warm the pre-flight cache from
   the repo root: `node --import ./tools/ts-resolve.mjs tools/preflight-check.ts warm`. It opens no cable
   ([at-the-car](docs/at-the-car/README.md#before-going-to-the-car)).
3. Upload the release's two `.skill` files on claude.ai (**Upload new version**); a checkout builds
   them with `skills/install.sh --no-link`.
4. `EDIABAS_HISTORY_FILE` can go from the config, if it is there: nothing uses it.

The stored car sessions and OBD logs of 0.17.0 and earlier are still read. An OBD log of 0.17.0 does
not say which module answered, so its tables can hold another module's value (the gearbox's, say) as
if it were the engine's.

**Fixes in the engine and the cable layer**, from a review of the whole repo
([ediabasd/DIFFERENCES.md](ediabasd/DIFFERENCES.md), D76 to D79, each to be confirmed). Not run at
the car.

- A job the SGBD does not have answers `SYS-0008`, also when the job before it in the same request
  left its errors masked; it could answer that job's results as its own (D76).
- Setting `traceDir` no longer changes a job: an operand the trace could not read failed the job
  (D77).
- `describe` of a group shows a job as refused when the policy refuses it for the group's variant,
  as the run does (D78).
- After a job that does not stop, the engine's error says to restart Claude and that the bridge is
  latched until `ediabasd unlatch`; it spoke of an agent and of restarting Windows (D79).
- An engine that runs out of memory after a job that does not stop still writes the latch and
  exits 3.
- The engine syncs `latch.json` to the disk when it refuses a telegram, once the file is in place, so a
  power cut after a refusal is much less likely to lose it.
- The health check cannot hang on a FIFO at the lock file's path in `/tmp`, and two checks at once
  no longer read each other as a session that holds the cable.
- A long list of communication parameters is recorded whole; past about 90 values it was cut
  short with nothing said.
- On Linux, a scan for programs holding the cable that runs out of descriptors or memory refuses
  the cable, as on a Mac, instead of missing a holder.

**From the reader's log at the car on 2026-12-24.** None of it has been run at the car yet.

- A stopped log, and one that reached its time limit, leave the OBD reader open for the next call; the
  log used to close it, and over classic Bluetooth the Veepeak did not answer again until it was paired
  anew. Unused, an `spp` reader is now closed after 5 minutes (it was 1; `ble` keeps 1); until then its keep-alives can keep the engine and gearbox modules
  awake with the key out, which unplugging it ends. A log that ends with the engine off still closes it
  at once.
- When an `spp` reader opens and says nothing at all, `[obd_timeout]` tells the user to pair it again in
  place of "Ask again once".
- `ediabas_describe` and `ediabas_find_jobs` ask the pre-flight telegram check too: a job it would stop
  shows `would be refused before sending: …` with the send, is not counted as runnable, and
  `allowedOnly` hides it. `N62_TUE` `STATUS_MESSWERTE_OEL` (oil values, which also sends `$30 0E 01`) was shown as
  runnable; a run was always stopped before sending. No rule has changed.
- A preset `warmidle`; PIDs 34 to 3B, the wide-band O2 sensors that report a current.
- `fuel_status` prints what it means, and fuel trims read or logged in open loop are pointed out.
- `obd_log_status` says how long a log with a time limit has left; `obd_log_stop` and the summary say when
  one was stopped before it (`at 1 min 52 s of 4 min`).
- `obd_read`, the freeze frame, `obd_log_status` and the summary give speed in mph; the session files keep
  km/h.
- `obd_health` prints the VIN's last four characters; `fullVin: true`, or
  `bimmer-bridge-obdlog health --full-vin`, prints it all.

**The Zig engine's `jobs` takes `startWithinSeconds`**: once the request has run that long, no
further item starts (each is `not_run`); a running job is not cut. The sweep and the census
send it with each group of modules, below ([docs/api.md](docs/api.md#jobs); difference D75 in
[ediabasd/DIFFERENCES.md](ediabasd/DIFFERENCES.md)).

**The sweep and the census send modules in groups.** Each module is still asked its own job, one
module at a time, but up to six go to the engine as one `jobs` request, not one request each, so the
cable is opened once per group. The request carries `startWithinSeconds`, so no module starts later
than it could have alone under the time budget and the car-session limit; a module not started stays
to do. The battery voltage is still read at least every six modules, a later read riding as the last
item of a request. A stop in the middle of a group keeps the answers already read; a module whose
own info memory or fault details read hit the stop is marked with its note, as before, and a module
handled after the stop that still wanted those reads is read again on the next call (except under a
time-budget stop in a call that has marked nothing yet, where the first is kept, so each call makes
progress). A group's request that fails whole with a code that stops the sweep marks none of its
modules. This needs the Zig engine from the same version of the repo: an engine that does not know
`startWithinSeconds` rejects the request whole with `bad_request`, which stops the sweep or census
for good, marks nothing, and says to update the engine and the server together, then call with
`restart: true`. The .NET reference engine does not have it. Not yet run at the car
([tools.md](docs/tools.md#the-sweep)).

**`ediabas_sweep` with `census: true` reads the idents in the same pass.** After each group's
`FS_LESEN` request it asks `IDENT` of the group's modules that were not silent or skipped, and when
the sweep is done it prints, compares and stores the census as `ediabas_census` does, so one pass
does what took two. Each module line ends `; IDENT: <text>`; a call that stops with reads owed says
`IDENT owed: …`, and the next call asks them first. The choice is fixed when the sweep starts.
`ediabas_census` stays for a census alone. Not yet run at the car.

**The engine's cable open skips its own holder scan when the request's check of the same port
answered none less than 100 ms earlier.** In every other case it scans as before; libkline's lock
and exclusive open are unchanged.

**The OBD recorder serves a live page of a log** (issue #45). From its first `obd_log_start`
until it exits, the recorder also listens on a TCP port of `127.0.0.1`, and a browser on the Mac
shows the log as it records: each PID's last value, a dial, a chart of the last 2, 5 or 15
minutes, the link's state, the gaps, the failed readings and the thresholds of `obd_log_read`'s
summary. `obd_log_start` and `obd_log_status` (and the CLI's `start` and `status`) end with its
address. It is for a passenger or a parked car, not for the driver. The page only shows: the
listener answers `GET` only, never acts on a request body, refuses another `Host` or `Origin`
and another site's request for anything but opening the page (`Sec-Fetch-Site`), and nothing it is
sent can start, stop or change a log or reach the reader. Its start has a 2 s
limit, a failed start leaves the log without it, and an open page does not keep the recorder
running. Any program of any user of the Mac can read it while it is up; it holds the same readings
as the session file (no VIN, no location). Two new optional keys in `obdReader`: `"dashboard":
false` turns it off (the Unix socket alone, as before), and `"dashboardPort"` fixes its port. This
changes the reader path's rule 6 ([safety.md](docs/safety.md#the-obd-reader-optional-obdreader)).
`tools/obd-dashboard-demo.ts` serves the page with made-up data at the desk
([obd.md](docs/obd.md#the-live-page)). At the car on 2026-12-24 the recorder started it beside the
log; there is no record of the page being used there.

**Fixes in the server's checks around a send.**

- **The approvals notice is not lost.** A call that reads the engine's `health` more than once (the
  drain read, a vehicle order read with its decoder) could drop the `[approvals changed]` notice
  and the audit line's `approvals_changed=1`. It now shows every change it saw, each once.
- **The sweep and the census judge their limits as a request is written.** A request that waited
  behind another tool's could go out after the call's time budget or the 10 min car-session limit
  had passed. It is now stopped with that limit's own reason, nothing sent and no module marked.
- **The pre-flight says `clear` only about code it followed.** Bytes carried across a jump, code the
  analyser cannot read to its end and empty code now give `not_checked`: the job is still sent and
  the frame gate still judges it. The analyser also reads most of the opcodes 0x95 to 0xB7 it
  stopped at before (ten of them still end the reading), so it can now refuse a job for a send that comes after one. As before, each send is
  judged as BMW-FAST, so a read framed for KWP2000* can be refused though the gate would allow it.
  The saved verdicts are judged again once (step 2 above).
- **`ediabas_read_faults` and `ediabas_vehicle_status` stop after a final error of one read**, as
  the sweep does: after a `job_timeout`, say, the second request, the fault details and the voltage
  sources are not sent. What was read is shown, and what was not sent is named
  ([tools.md](docs/tools.md#ediabas_read_faults)). `ediabas_jobs` no longer sends the vehicle order
  decoder after such an error either. An item the engine answers with neither a result nor an error
  counts as `ediabas_request_lost`, as the sweep already took it, and its line shows that error; it
  said only "no result returned".
- **`ediabas_watch` and `ediabas_drain_read` judge their time as a request is written**, as the sweep
  does: a run or a step that waited behind another tool's request until its time was up is not sent.
- **A tool cannot send a job unchecked.** The policy, the engine's health and the pre-flight are one
  step now, and only what it returns can be sent: a tool that leaves it out does not compile
  ([safety.md](docs/safety.md#rule-3-in-code)).
- **`ediabas_read_faults` says "the fault rows above have no details" only when it shows a fault
  row**, also when a request failed as a whole or the call was cancelled.

**An OBD log as a spreadsheet, as a chart, and in the session report** (issues #163 and #42).
`bimmer-bridge-obdlog export <session>` saves a log as CSV, one row per reading with its own time,
in the captures folder or as `--out` names it, never over a file. `obd_log_read` takes `pids` (up to
six) and then answers with a table of their mean per bucket, which Claude can chart as it is; a gap
always leaves a row with no values, however short, so no line is drawn across it.
`ediabas_session_report` lists the OBD logs of the same day under `## OBD logs` when `obdReader` is
set. All three read files only ([tools.md](docs/tools.md#obd_log_read), [obd.md](docs/obd.md#session-files)).

**A visit to the car as one file to hand over** (issue #166). `ediabas_visit_report` writes an HTML
file that opens offline in any browser, for a mechanic or for the owner later: the faults with their
details, what changed since the visit before, the car log between the two, battery and voltage over
the visits, and the same day's OBD logs with small charts. Readings only, no verdict. The VIN is left
out unless `vin: true`. It reads the Mac's own files and sends nothing
([tools.md](docs/tools.md#ediabas_visit_report)).

**An OBD log that is still starting can be stopped** (issue #181). Opening the reader takes
seconds, up to about 20 over Bluetooth LE, and until it was open nothing knew a log was on its
way: a recorder told to close then started the log all the same and exited under it (a session
file with no `end` line), and `obd_log_stop` answered that nothing was running, after which the log
ran. Now a recorder told to close refuses the start (`obd_no_daemon`), and `obd_log_stop` answers at
once that the log was stopped before it recorded anything (the start answers `cancelled`); either way
the reader is closed and no session file is left. A recorder told to close also refuses the reads it
is still sent. `obd_log_stop` also names a new log that was waiting for the stopped one to close, and
was stopped with it ([tools.md](docs/tools.md#obd_log_stop)).

**The OBD recorder is replaced after an update.** It goes on running when Claude is restarted, and a
new server used the old one as it was, with its old answers. An idle recorder of an earlier version
is now replaced at the first call. One that is recording is left alone, and the message says how its
log ends. A Claude session that still runs the earlier version is told to restart, and does not
replace the newer recorder.

**OBD reader and recorder fixes.** Tested at the desk with a fake reader. The session of 2026-12-24 ran
with them, but only a log that goes on with the open reader is known to have been put to the test.

- `obd_read_dtcs` took the first module's answer, and on the E61 the gearbox answers before the
  engine: it could say the warning light was off with it on, and that no freeze frame was stored when
  the engine held one. It now gives the light (on when any module says so) and the code count per
  module, and the freeze frame of the module that has one, by name. `obd_read` and a log's samples
  are the engine's values when it answers; a sample only another module gave carries that module as
  `src`, a new optional field of the session file ([tools.md](docs/tools.md#obd_read_dtcs)).
- A log with readings of two modules never mixes them: `obd_log_read` gives another module's readings
  rows of their own (`rpm/18`), its series, the cold-start tables and `obd_log_compare` use the
  engine's when there are any and say what they left out, and the CSV export names the module in
  `note`. `obd_log_status` shows the engine's values, else one other module's, named.
- A log notices that the Mac slept (`mac slept` gap). It compared two clocks that both run on in
  sleep on a Mac, so the sleep counted as time connected and lowered the rates.
- A reader that has gone silent is opened afresh with no log running too, not only in a log. Until
  now each call within a minute of the last met the same dead session.
- A bus search longer than a line's timeout is no longer broken off by the next line, whose answer
  was then the search's `STOPPED` and kept a log from reconnecting. The next lines wait
  and fail unsent (`reader_busy` in a log). Only 12 s after the unanswered line, the time a
  search is given, is the reader asked its name (`ATI`): an answer keeps the session, so one long search or
  one lost prompt no longer costs a reconnect, and none (about 18 s) means it stopped answering.
- No request goes to a reader that may still be working on an earlier line, also not one a closed
  session left: a new session asks the reader its name (`ATI`) before anything but the reset, and
  again after any answer that was not its line's, in time or late (an empty one, or the banner of a
  reader that restarted by itself, is not a request's), or anything it says between two lines. A reader written to while it works can lose the
  start of a line, and what is left of a request can be another one: of `0104`, `04`, clear codes (the
  top of these notes). Opening takes about a
  second longer. A reader that cannot be brought in step fails with `[obd_reader_unavailable]`, and
  one that gives a name the bridge does not know as an ELM327's fails with that name in the message.
- A new call that finds the recorder on its way out starts another one, and no longer fails with
  `obd_no_daemon` when the old one is gone within about 2 s.
- `obd_log_start` goes on with the reader that is open, where it closed it and opened it again. Over the
  Veepeak's Bluetooth serial port only the first open after a pairing carries data, so no log could
  start after `obd_health` ([obd.md](docs/obd.md#pairing-the-veepeak-spp)). It asks the car first, so
  with the ignition off since it still fails with `obd_bus_init_failed`.
- A reader that restarts by itself in a log, as a voltage dip while the engine is cranked can make it, is
  set up again on the same link. The log notes a gap `reader restarted` and goes on; it logged
  `no_data` for every PID until it ended.
- The message for a call the recorder has not answered in time no longer says that nothing more was
  sent: the recorder goes on with the call.
- The Bluetooth LE helper tries its first write even when macOS says there is no room for one, which
  it may say until something has been written, and reports it (`forced-write`).

**Fixes in the stored views.**

- A wake-up row's time says `about …` only when the counter was checked against a read at least 6 h
  earlier that had another newest row. Two reads minutes apart always agreed, so times could be
  hours late and still be called checked; they now print `no later than …`, and the note says why.
- `ediabas_changes` and `ediabas_trend` give no engine-off average when a battery was registered
  between the two reads (the DME's last registration differs), and `ediabas_changes` says so. Before,
  only a counter that had gone down showed a reset. Nor is there one when only one of the reads has
  the registration.
- The live battery view prints the closed-circuit cycles decoded, not in the DME's German, and
  `ediabas_fault_history` prints a frequency of -1 as `not counted`, as the other views do.
- The car log is not overwritten when a second server wrote it between this one's read and its
  write: the change is made again on the new list, and after 5 tries it is refused with a message
  ([tools.md](docs/tools.md#the-car-log-file)).
- The session report dates the cluster's block 1 from the time block 3 was read, not block 1's own:
  read hours apart, block 1's `no later than …` could be hours too early.
- The session report puts `## Changes` first, so a report cut to the text budget keeps it, and gives
  each fault table's read time. A detail read before its table says so, and a different state in it
  is no longer called a disagreement; `ediabas_changes` quotes it with its time.
- `ediabas_session_report` asks the engine nothing, as documented: it could read an SGBD table for a
  value's meaning, and so start an engine or wait behind a running sweep. It names the reads whose
  meanings may be missing for that reason.
- A module read through its group (`D_MOTOR`) one day and by its own name (`N62_TUE`) the next is one
  module in `ediabas_changes`, under its own name: it was two, each "not read" on one side or compared
  with an older read. `ediabas_fault_history` with a group's name shows the module that answered and
  says so; it said the group was never read.
- A code's detail read is found whatever name of the module it was sent to, in the changes, the
  reports and the frequencies. A list read through `D_KGM` with its details read from `KGM_60` was
  shown without them, and an entry could be called "has not occurred" though its detail said it had.
- Two groups that one SGBD answers are two modules (a left and a right one, say) in every view when
  one visit sent the same job to both: each is headed with the SGBD and the name asked, and a look-up
  by the SGBD's own name says that there are two. Otherwise they are two names of one module, compared
  with both names given. The fault history took them for one, so a fault of the one could be
  missing, or shown with the other's details.
- When another SGBD answers a module than at the earlier read, a code both hold is shown as `same code
  in both SGBDs`, with no counts compared, and the fault history no longer calls the old codes
  "cleared or self-healed". Nothing is subtracted between the two: no charge, engine-off drain,
  distance, new cycle or wake-up row, in any view, which says `not compared: the earlier read was
  answered by <SGBD>`.
- A session file with no usable read, left by a full disk or a crash, is not a session: it no longer
  hides the good reads of its visit, or stands as the visit to compare with. A view that passed over
  a newer one says so in one line ([tools.md](docs/tools.md#ediabas_changes)).

**Every read of a car session is kept.** The server adds each car read as a line to
`sessions/<start>.jsonl` and never changes a line, so a job read again in a session no longer
replaces the earlier read, and two servers can store at once without losing one. The `.json` files of
0.17.0 and earlier are still read, and never written: a file or an entry the server does not
recognise stays as it is and is named once in the server log, where the next read used to replace
it. An older server does not show the sessions stored from now on
([tools.md](docs/tools.md#the-session-log)).

**"New" in the read views means new since the last visit.** The marks in the `KGM_60` history and
battery views compare with the read `ediabas_changes` compares with: the previous visit's, where car
sessions less than 6 h apart are one visit. A read repeated after a pause of a few minutes compared
with the read just before it and marked nothing. Wake-up rows are checked against the newest block 3
read at least 6 h old, so that repeated read also keeps its `about …` times. The CAS ring buffer still
compares with the last read. `last-reads.json`, a second copy of these reads, is no longer read or
written and stays on the disk; `EDIABAS_HISTORY_FILE`, which named it, does nothing and gives one
warning at the start. A replay build now needs only `EDIABAS_DATA_DIR` and `EDIABAS_AUDIT_LOG` set
([tools.md](docs/tools.md#new-since-the-last-visit)).

**`scripts/update-mac.sh` in a source checkout.** After a pull that brought something it goes on
with the `update-mac.sh` it pulled, so a new build step is not left out until the next run. A
failed or interrupted `npm ci`, typecheck, test or build now leaves the server's old packages and
old build in place, together, so the old server can still start.
Two updates of one checkout no longer damage each other: the second one stops at once and changes
nothing.

**`scripts/release.sh` checks what a tag ships.** After the suites it runs the three scripts of the
release workflow (the source archive, a tarball built from it and checked, the skill files) in place
of a build of its own. A run that is not a release writes into `release/not-a-release/`.

**Homebrew.** The formula on `main` changes only once a release is published, its address and
checksum together, so `brew install` works while a release is being made.

## What changed in 0.17.0

The first release with the optional Bluetooth OBD reader, the car log and the drain read. The job
policy (version 8) and the telegram rule (version 2) are unchanged from 0.16.0. Two rules are stricter: the frame gate
refuses a send on a line that was not set for its concept, and there is a new line policy for the
optional Bluetooth OBD reader (`policy/obd.json`, version 1). The server has four more tools
(`ediabas_drain_read`, `car_log_add`, `car_log_list` and `car_log_remove`: twenty-three in all),
and nine `obd_*` tools more when `obdReader` is set (thirty-two in all).

**At the car.** One session, on 2026-12-20, with main as it was on 15 December (through the
reader's stage 1): a cable session with a whole-car sweep, and the reader's first run
([obd-checklist.md](docs/history/results/2026-12-20-obd-first-run.md#the-first-run-2026-12-20)). So the holder
scan, the job wait, the gate's line check and the reader over Bluetooth Classic have been at the
car once. Everything below that came after has not: the fixes from that session, the car log, the
drain read, the dated wake-ups, the cold-start log, the wider log presets, the later engine savings and everything over
Bluetooth LE.

**Update**, by how the bridge was installed ([install.md](docs/install.md#updating)):

- **A checkout whose own server you run:** the steps under "The repo layout" below. They are the
  whole update, and they are needed: the server's folder has a new name.
- **Homebrew:** `brew update`, then `brew upgrade bimmer-bridge`, once the formula on `main` holds
  this release's checksum (a commit shortly after the release is published). On a Mac the formula
  now builds the reader's Bluetooth LE helper, so it needs the Xcode Command Line Tools.
- **A Linux tarball:** unpack the new one beside the old, point the registration at its launcher,
  and remove the old folder.

Then quit Claude Desktop (Cmd+Q) and reopen it, and start a new Claude Code session. From a
checkout, warm the pre-flight cache at the desk
([at-the-car](docs/at-the-car/README.md#before-going-to-the-car)): a new version empties it.
Upload the new `.skill` files on claude.ai. The optional watch side has steps of its own, below.

- **A Bluetooth OBD reader (optional).** With `obdReader` in the settings the server offers nine
  `obd_*` tools: `obd_health`, `obd_read`, `obd_read_dtcs` and six for logs (`obd_log_start`,
  `obd_log_status`, `obd_log_stop`, `obd_log_list`, `obd_log_read`, `obd_log_compare`). They read the engine's
  generic OBD-II data through an ELM327 reader and log a drive to a file on the Mac; a detached
  recorder, `obdlogd`, holds the reader, so a log outlives Claude, and `bimmer-bridge-obdlog` is
  the same from a shell. Every line written to the reader is judged first by `policy/obd.json`
  (default deny; service 04 and every other write are refused). Without `obdReader` nothing
  changes ([obd.md](docs/obd.md), [tools.md](docs/tools.md#obd-bluetooth-reader)).
- **Two ways to reach the reader.** `{"kind": "spp", "path": "/dev/cu.<reader>"}` is its
  Bluetooth Classic serial port. At the car the Veepeak answered there only on the first open
  after a pairing with its PIN, so one-shot reads worked and a log could not start. `{"kind":
  "ble", "name": "VEEPEAK"}` (macOS only) reaches it over Bluetooth LE, which needs no pairing,
  through a small Swift helper, `obd-ble/`: it relays lines between the recorder and the reader
  and passes on only short printable lines, as a second check behind the line policy.
  `scripts/update-mac.sh`, `scripts/release.sh`, the stage, the tarball and the formula build it on
  a Mac (it needs `swiftc` from the Xcode Command Line Tools); it is installed as
  `libexec/bimmer-bridge/obd-ble`, not in `bin/`. The helper and the `ble` kind have never met the real reader: the steps are in
  [obd-checklist.md](docs/at-the-car/obd-checklist.md#bluetooth-le-not-yet-run).
- **A cold-start log.** `obd_log_start { preset: "coldstart" }` logs engine speed, fuel trims,
  load, coolant and intake temperature for 10 minutes unless `maxMinutes` says otherwise. Its
  summary adds `Cold start (readings only):` with idle speed per 10 s for two minutes, coolant per
  minute and the time to 80 °C, and both banks' trims per minute; it gives no verdict
  ([obd.md](docs/obd.md#a-cold-start-log)). From the first run at the car: a request with a
  response count is now refused (the count returned only the gearbox module's answer),
  `obd_health` says that PIDs 06 to 09 and 11 are read when asked though the car's list omits
  them, the reader's first reply gets 12 s, and every `obd_log_stop` answer ends with a reminder to
  unplug the reader, which keeps the engine and gearbox modules answering with the key out.
- **`obd_log_compare`: the fuel trims of two logs, side by side.** Two drives never line up by
  time, so it compares by operating condition: for each bank and each cell of engine speed and
  load, the samples and the mean short-term, long-term and total trim in each log, and the
  difference of the totals, the second log minus the first. It uses warm samples (coolant at or
  above 80 °C) and closed-loop samples (fuel system status 2, the first fuel system's, used for
  both banks), each when the log holds that PID, and says which filters it applied to each log.
  A cell with fewer than 10 samples in either log gets `too few` in place of a difference, and a
  bank where only one log has the long-term trim gets `n/a`. Readings only, no verdict. It reads
  the two files; nothing is sent to the car. `bimmer-bridge-obdlog compare <a> <b>` is the same
  from a shell.
- **The `trims`, `warmup` and `coldstart` presets log more**, so that a log holds what the
  comparison needs: `trims` gains engine speed, coolant and the fuel system status; `warmup`
  gains load and the fuel system status; `coldstart` gains the fuel system status. Each added PID
  slows the others a little. The engine's supported list does not name the fuel system status
  (PID 03), as it does not name the fuel trims it answers; whether it answers 03 is not known
  until a log at the car. If it does not, each asking is one `NO DATA` in the log, and the
  comparison uses the warm filter alone and says so.
- **`ediabas_drain_read`: the daily battery-drain read in one tool.** Up to three steps, each
  through the code and the checks of the tool it stands for: the cluster's history blocks 1 and 3
  with the DME's power-management reads, then the fault memory with details on the DME and up to
  five more modules, then the cluster's fault and info memory. A step already stored in this car
  session is skipped; a call starts another step only when 12 s more fits its budget, and says
  which steps are left. When none is left it prints `ediabas_changes`' text
  ([tools.md](docs/tools.md)).
- **A car log.** `car_log_add`, `car_log_list` and `car_log_remove` keep the owner's dated record
  of what was done to the car (a fuse out or in, locked, a drive, a battery registered, faults
  cleared, a charger, a note) in a file on the Mac. Nothing is sent to the car. The views use it:
  a module that a logged pulled fuse unpowers is still read, and only when it does not answer is
  it shown as `not answering, as expected: F51 out since …`; `ediabas_changes` and the session
  report list the events between two reads and the fuses out at each; `ediabas_trend`'s notes
  list them too ([tools.md](docs/tools.md#car-log)).
- **Drain accounting.** New sleep cycles are numbered, newest first, with totals per code. Under
  the battery lines `ediabas_changes` prints the DME's charge counters at both reads and
  `calculated: discharge with the engine off … Ah over … h between the reads = … mA on average`.
  The counters are the DME's and the division is the bridge's; it prints `not calculated: …` with
  the reason when a counter is missing or went down (a battery registration resets them) or the
  reads are less than 6 h apart. `ediabas_trend` has two new columns, `New cycles` and
  `Off-drain mA (calc)`.
- **Wake-up rows get clock times.** The cluster's wake-up rows (history blocks 3 and 1) have a
  `When` column: `about 2026-12-16 07:37` when the cluster's counter kept pace with the clock
  since an earlier stored read (within 15 minutes), `no later than …` otherwise, and `–` for rows
  older than a restart of the counter. No job reads the cluster's clock: the newest row is the
  wake-up the read itself caused, and the others are dated back from it. When the counts match,
  new sleep cycles are paired with the sleeps between dated wake-ups, marked as an estimate.
- **Sweep and census.** A module whose SGBD has no `FS_LESEN` is listed as `no fault memory read:
  the SGBD has no FS_LESEN job`, not as an error (the census does the same for `IDENT`). A module that
  gives no answer gets one second try after every module has had its first, unless it was also
  silent in the run this one replaced; a stopped call says `Second try owed: …`.
- **`ediabas_changes` and the battery history.** An entry whose own state is "has not occurred"
  prints as `new entry, has not occurred: …`, not as `new:`, and the sweep counts such entries
  apart from the faults. A past day whose fields are all ones (a charge of 99.6 %, a mileage of
  655,350 km) prints `no value`.
- **The frame gate: a line belongs to its concept.** libkline refuses a send unless the line in
  force was set for the concept now declared (`line_settings`; it latches like any refusal).
  Before, the line was checked only when it was set, so a concept declared with no line after it
  could send an allowed frame at the port's previous rate and framing; an SGBD's 7-value KWP2000\*
  parameter block reached that. Found by reading the cable path, not seen at the car; every
  accepted parameter block sets its line straight after the concept and sends as before
  ([safety.md](docs/safety.md)).
- **Faster, with the same answers.** On macOS the lookup of who holds the cable scans each
  process's descriptors once (about 220 ms to 10 ms a lookup; the engine makes one per `health`
  with a cable present and two per request that runs jobs). The job service waits on its worker
  instead of polling every 50 ms (about 55 ms to under 1 ms per job at the desk; difference D74
  from the reference, still marked as proposed in
  [ediabasd/README.md](ediabasd/README.md)). `memset` is the system's on macOS and the
  engine's own word stores on Linux, not the compiler runtime's byte loop (`describe` about 18 to
  29% faster on the Mac), and the engine reads less of each file and copies less (`describe` on a
  large SGBD about 20% faster again). The holder scan fails closed: a process list it cannot read
  refuses the job. The Linux `memset` was run only in CI.

**The repo layout.** The repo's folders are grouped by role. The move itself changed nothing the
bridge does: the engine, the MCP server, the rules, the tools and their answers are as they were
before it. The map is in the README ("Repo layout") and in
[CLAUDE.md](CLAUDE.md); every old name and where it is now is in
[docs/history/README.md](docs/history/README.md#old-names). The main moves: `mac-mcp/` is
`server/`; `vm-watch/`, `vm-agent/` and `vm-setup/` are `watch/server/`, `watch/agent/` and
`watch/vm-scripts/`, and `dev/serve.py` is `watch/deploy/serve.py`; `engine/` and the parity
harness are under `reference/`; `dev/` is split into `scripts/` (with `release.sh`, which was at
the root) and `tools/`; the shared case files are in `policy/cases/`; the plans, specs, results,
spikes and research are under `docs/history/`. The npm scripts `typecheck:dev` and `test:dev` are
`typecheck:tools` and `test:tools`.

**If you run the MCP server from a checkout**, after pulling:

1. Run `scripts/update-mac.sh` (was `dev/update-mac.sh`). It builds the engines and the server and
   prints how Claude Desktop starts the checkout's server, `node <repo>/server/dist/index.js`; it
   registers nothing itself. `engine-pin.json` stays at the repo root.
2. Change the registered path from `<repo>/mac-mcp/dist/index.js` to `<repo>/server/dist/index.js`:
   in Claude Code (`claude mcp remove --scope user bimmer-bridge`, then the `claude mcp add` line in
   [docs/development.md](docs/development.md#running-the-bridge-from-a-checkout)) and in the desktop app's
   `claude_desktop_config.json`. Then restart Claude.
3. Delete the leftover git-ignored `mac-mcp/` folder: its old `dist/` would otherwise still start
   for a config that names it. `scripts/update-mac.sh` ends with a note while it is there. Other
   git-ignored build output left under an old folder name (`vm-watch/`, `vm-agent/`, `engine/`,
   `dev/`) can be deleted the same way.
4. If `ediabasdPath` in `config.local.json` names `dev/reference-engine.sh`, make it
   `reference/reference-engine.sh`. Server messages and the docs now say `scripts/update-mac.sh`
   and `reference/reference-engine.sh`.
5. Reinstall the skills (`skills/install.sh`) and upload the new `.skill` files to claude.ai: their
   text names the new paths.

**An installed bridge** (tarball or Homebrew): the inner folder of the installed layout is
`libexec/bimmer-bridge/server/` (was `libexec/bimmer-bridge/mac-mcp/`); the launchers in `bin/` and
everything else are the same. The Homebrew formula builds both the v0.16.0 source archive and the
new layout.

**The watch side** (optional): build the watch server in its new folder,
`(cd watch/server && npm ci && npm run build)`, and register `<repo>/watch/server/dist/index.js` in
place of the old `vm-watch/` path ([watch/server/README.md](watch/server/README.md#install)). The
deploy server is `python3 watch/deploy/serve.py` (was `python3 dev/serve.py`). The text of the
scripts it serves to the VM changed, so a line printed by a deploy server started before the
change refuses them: stop it and start it again.

**`scripts/release.sh` builds the OBD reader's helper on a Mac.** The stage requires
`obd-ble/out/obd-ble` there, and the release script did not build it: a run on a fresh clone
stopped at "Staging", and a run on a used checkout staged whatever helper was built last. It now
runs `obd-ble/test.sh` (build and checks, never the Bluetooth checks) after the engines, and a run
that builds stops before the suites when `swiftc` is missing. Nothing changes on Linux or with
`--no-build`.

## What changed in 0.16.0

The first release with one backend (reading through EDIABAS in the Windows VM is gone), and the
first that can be installed without a checkout.
The job policy (version 8), the telegram rule (version 2) and the frame gate's list are unchanged
from 0.15.0. Nothing in this release was run at the car: the last car session was trip F, on
0.15.0's engine, and the engine's source has changed since (review follow-ups; a review of the
changes, which read them and ran nothing, found none that changes what is sent or when).
**Update the Mac server**, in this order:

1. Remove `"backend": "vm"`, `EDIABAS_BACKEND=vm` and `EDIABAS_AGENT_URL` if you set one: each
   is refused with `config_error` until it is gone.
2. `dev/update-mac.sh` in the checkout (it builds and pins the engine, then the server).
3. Quit Claude Desktop (Cmd+Q) and reopen it, then warm the pre-flight cache at the desk
   ([at-the-car.md](docs/at-the-car/README.md#before-going-to-the-car)): a new version empties it.
4. Skills: run `skills/install.sh` again and upload the new `.skill` files on claude.ai.

The agent in the VM needs no update for this release: the `ediabas_*` tools no longer reach it.
Only `bimmer-vm-watch` talks to it, and the agent of 0.14.0 or 0.15.0 goes on serving that
([vm-agent/README.md](watch/agent/README.md#updating) for its own Update, when you want it).

- **One backend.** The `ediabas_*` tools reach the car only through the engine and the cable on
  this machine. `"backend": "vm"`, `EDIABAS_BACKEND=vm` and an `EDIABAS_AGENT_URL` without
  `"backend": "native"` answer `config_error` until they are removed; nothing is sent.
- **The watch side is apart.** The five `vm_*` tools come from `bimmer-vm-watch` only. The agent in
  the VM (its own version 0.16.0) has no EDIABAS path: it never loads `api32.dll` and runs no job
  ([vm-agent/README.md](watch/agent/README.md)). Its suites run in CI's "VM watch" job, not in a
  release.
- **Installing.** A layout an installer can use (`bimmer-bridge-mcp`, `ediabasd`, `kline`), a
  Homebrew formula and Linux tarballs; an installed bridge reads its settings from `bridge.json`
  ([install.md](docs/install.md)). The formula is tapped from this repository by its URL; it gets
  a release's checksum in a commit after that release is published.
- **Linux.** The engine and the MCP server build on Linux (XDG paths, `systemd-inhibit`, a udev
  rule for the cable). The suites pass on Linux x86_64 in CI, and the Zig suites on Linux aarch64 in a Docker container at
  the desk (`dev/linux-suite.sh`); CI builds and checks both Linux tarballs (x86_64 and aarch64) on every
  change; no Linux machine has ever been on a cable.
- **Checks.** A fresh engine process is checked before its first job, as at the start of each
  tool; `bridge_health` warns when the engine could not check who holds the cable
  (`cable.holdersFailed`); a second sweep or census while one runs answers `ediabas_busy`; a call
  the client cancelled sends no further job (`cancelled`); the audit line records what was sent
  (`frames=`, `framesSha=`, `framesFailed=`) ([tools.md](docs/tools.md)).

## What changed in 0.15.0 (released)

The native backend: the bridge's own engine on the Mac, with the cable plugged into the Mac
and no VM in the path. It is new in this release, it is the default, and it runs on the Zig
`ediabasd`. Reading through EDIABAS in the VM is still there and unchanged in what it does. The job policy is
now version 8 (one addition, for reading the vehicle order from the car; "Vehicle order"
below). The telegram rule (version 2) is unchanged.
**Update the Mac server and the agent**, in this order:

1. **A VM setup: add `"backend": "vm"` to `config.local.json` first** (or set
   `EDIABAS_BACKEND=vm`). Without it the server starts on the native backend: the `vm_*` tools
   are gone and the `ediabas_*` tools answer an error instead of reaching the VM. A setup that
   names its agent with `EDIABAS_AGENT_URL` stays on the VM without the key.
2. `dev/update-mac.sh` on the Mac. It now builds the native engine too and needs Zig 0.16.0
   (`brew install zig`); a VM-only setup runs `dev/update-mac.sh --no-engine` and needs no Zig.
3. The Update line in the VM (release v0.15.0's `docs/install.md`, "Updating"). The agent's
   code changed a little (an SGBD file with no info section now reads as jobs without
   descriptions instead of failing), its version is 0.15.0 and it embeds job policy 8, so
   without the Update line `vm_health` warns that the versions differ and every `ediabas_*`
   call that goes to the VM is refused (`policy_mismatch`).
4. Quit Claude Desktop (Cmd+Q) and reopen it, then warm the pre-flight cache at the desk
   ([at-the-car.md](docs/at-the-car/README.md#before-going-to-the-car)): a new version empties it.
5. Skills: run `skills/install.sh` again and upload the new `.skill` files on claude.ai.

To use the native backend, see [development.md](docs/development.md#running-the-bridge-from-a-checkout): the
engine's own config (`~/.config/bimmer-bridge/config.json`, strict JSON, with `ecuPath` and
`stateDir`), and the cable on the Mac: first make sure nothing in the VM is flashing or coding with
it (if something is, or you are not sure, leave the cable and the VM alone until it has finished),
then untick it in UTM so that the Mac has it.

- **Native backend, the default.** With no `backend` key the `ediabas_*` tools go to
  `ediabasd`, a child process of the Mac server that reads the SGBD files and drives the K+DCAN
  cable itself. `"backend": "vm"` or `EDIABAS_BACKEND=vm` chooses the VM
  ([tools.md](docs/tools.md), "Backends"). On native there are nineteen tools: the sixteen
  `ediabas_*` tools and `bridge_health`, `bridge_logs_list` and `bridge_logs_read` in place of
  the five `vm_*` tools. `bridge_health` is the first call of a session, as `vm_health` is on
  the VM. The log tools read the engine's audit log, traces and recordings; a trace or a
  recording starts with a note that it holds the VIN.
- **The same telegram rule, enforced on the Mac.** The cable layer (`libkline`) has its own
  frame gate built from `policy/telegrams.json`, and it sets only the line a concept asks for
  (BMW-FAST and D-CAN 115200 8N1, KWP2000\* 9600 8E1). A refusal is `frame_refused`: it latches
  the bridge until the owner runs `ediabasd unlatch`. The Mac server checks every frame the
  engine says it sent against its own copy of the rule (`telegram_not_allowed`,
  `telegram_check_unavailable`) and writes its own latch when the engine cannot (a stuck or
  killed engine, Claude quitting mid-job). The engine opens no cable when its latch folder
  cannot be written ([safety.md](docs/safety.md#the-latch)).
- **The engine is a deliberate install.** `dev/update-mac.sh` builds `kline/` and `ediabasd/`
  (their tests run first), writes `engine-pin.json` with the binary's SHA-256, then builds the
  Mac server. The server starts the checkout's engine only while it matches the pin
  (`engine_unavailable` otherwise), so any other `zig build` in `ediabasd/` stops the bridge
  until `dev/update-mac.sh` runs again. New flags: `--no-pull`, `--no-engine`, `--engine-only`
  ([install.md](docs/install.md#updating)).
- **Engine config.** `stateDir` is required: without it the native car tools answer
  `config_error` naming the line to add. Group files: one saved as `.prg` is refused, and the
  per-ECU policy applies to the variant a group resolves to.
- **`ediabas_describe` and `ediabas_find_jobs` on native** read the SGBD file through the
  engine: `ediabas_describe` shows what each job sends and the file's tables, and
  `ediabas_find_jobs` searches arguments and results.
- **Vehicle order.** Reading through the VM, the Mac's read of `fa.trc` always failed, so
  `ediabas_sweep`, `ediabas_census` and `ediabas_module_check` used only the `always` modules
  and the option checks said there was no `fa.trc`; that is fixed. New key `vehicleOrder`
  (`{ "file": "~/car/fa.trc" }`): a copy of the order on the Mac, used after the VM's own when
  reading through the VM and, on native, the source when no order read from the car is in use (below)
  ([install.md](docs/install.md#optional-keys-in-configlocaljson-0120-to-0150)).
- **Vehicle order from the car (job policy 8).** With `"vehicleOrder": { "ecu": "CAS" }` a
  `C_FA_LESEN` read on that module (`ediabas_job`, `ediabas_jobs`, or the first job of a fresh
  `ediabas_sweep` or `ediabas_census`) is decoded on the Mac by BMW's offline
  `FA FA_STREAM2STRUCT` and the decoded order is kept in the data folder (never the raw
  stream); the answer says `Vehicle order stored: …` or why not. Policy 8 adds only this: `FA`
  as a restricted ECU whose decoder may take a byte argument of up to 400 characters
  ([safety.md](docs/safety.md), [install.md](docs/install.md#optional-keys-in-configlocaljson-0120-to-0150)).
  Set `ecu` only after the update is on both sides. It passed its desk check on the Zig engine
  and was read at the car on 2026-12-13, on the native backend
  ([m3-results.md, section 73](docs/history/results/m3-results.md#73-vehicle-order-from-the-car-plan-8-task-18)).
- **Log reads are fenced.** `vm_logs_read` and `bridge_logs_read` put a file's text between an
  opening line and `[end of file text <tag>]`, with a new tag on each call.
- **Errors.** New on native: `engine_unavailable`, `frame_refused`, `cable_unsupported`,
  `cable_permission`, `needs_car`, `variant_changed`. On both backends an answer that cannot be
  read is `ediabas_request_lost`, `ediabas_read_faults` sends no detail request after a request
  that failed, and the tools that send a job are no longer marked idempotent
  ([tools.md](docs/tools.md#errors)).
- **The watch server.** `vm-watch/` is a second MCP server with only the five `vm_*` tools, for
  looking into the VM while the bridge runs on native. It is built and registered on its own
  ([vm-watch/README.md](watch/server/README.md#install)); `dev/update-mac.sh` does not build
  it.
- **Licence:** GPL-3.0-only (it was MIT).
- **At the car.** The Zig engine first read the car on 2026-12-11 (trip E): two `IDENT`s that
  are the .NET engine's call for call, twenty reads whose sends and results are the .NET
  engine's, and a fault read through the MCP server
  ([m3-results.md, part 7](docs/history/results/m3-results.md#part-7-trip-e)). **Known, cause open:**
  twice (2026-12-04 and 2026-12-11) the first read after the cable was moved answered IFH-0003,
  its echo late and the module's answer good; the read after it was normal
  ([the investigation](docs/history/spikes/2026-12-11-late-first-echo.md)). The error's advice now says
  so: check the cable switch, the ignition and the cable's seating, the first read after the
  cable is plugged in can fail this way with everything in order, and Claude tells you and does
  not repeat the read unasked. Nothing about the engine's timing changed. A cable recording now
  also notes when each read returned and the tty's queue counts, to find the cause the next
  time it happens. What was merged after that trip's build (the line settings check, the Mac's
  latch, the pin, the Mac's second check) was at the car on 2026-12-13 (trip F): the same reads
  again with nothing refused, on this release's build but for documents
  ([m3-results.md, part 8](docs/history/results/m3-results.md#part-8-trip-f)). The read through Claude
  Desktop planned for that trip was not run. The first read after each of two USB plug-ins was
  late again (four of six first reads after a plug-in or a hand-over so far); the recording
  shows the echo and the module's answer arriving together about 230 ms after the request,
  which points at the Mac's receive path. What holds them there is not known.
- **Linux.** Not in 0.15.0; see [What changed in 0.16.0](#what-changed-in-0160).

**Coming from the .NET engine** (a checkout of `main` between 0.14.0 and this release):
the native backend now starts the Zig `ediabasd` (`ediabasd/zig-out/bin/ediabasd`) in place of
the .NET engine. To move over: run `dev/update-mac.sh` (it builds the engine and the Mac server;
it needs Zig 0.16.0), remove `dotnetRoot` and `describeEnginePath` from `config.local.json` and
unset `EDIABASD_DESCRIBE_PATH` if it is set (each is now a start-up warning). If `ediabasdPath`
or `EDIABASD_PATH` names the .NET build (`engine/ediabasd-net/bin/Release/net10.0/ediabasd`),
remove it to use the Zig engine, or point it at `dev/reference-engine.sh` to stay on .NET: the
server no longer passes `DOTNET_ROOT`, so that build does not start and every call answers
`engine_unavailable`. The file `ediabasdConfig` names must be strict JSON (no comments, no
trailing commas): otherwise the Zig engine exits 78 and `engine_unavailable` carries its line
`ediabasd: config: invalid JSON: comments and trailing commas are not read by this engine`.
Then quit Claude Desktop (Cmd+Q) and reopen it. `bridge_health` shows
`Engine: ediabasd-zig`. `ediabas_describe` on native now shows what each job sends and reads
the file's tables. The way back to the .NET engine is in
[docs/development.md](docs/development.md#running-the-bridge-from-a-checkout).

## What changed in 0.14.0

Safety for the CAS reads, a pre-flight telegram check, and better reading of stored sessions.
**Update the Mac server and the agent:** `dev/update-mac.sh` on the Mac, then quit Claude
Desktop and reopen; the Update line in the VM (release v0.15.0's `docs/install.md`, "Updating"; today's watch agent: [vm-agent/README.md](watch/agent/README.md#updating)).
The agent's code is unchanged, but it embeds the job policy, which is now version 7: without
the Update line `vm_health` warns that the policy versions differ and every `ediabas_*` call is
refused (`policy_mismatch`). The telegram rule and the gate are unchanged. After the update, warm
the pre-flight cache at the desk ([at-the-car.md](docs/at-the-car/README.md#before-going-to-the-car)).

- **Policy version 7:** the CAS jobs whose code sends `$31` or `$30` (they would latch the gate:
  `STATUS_WAKEUP_HISTORY`, `STATUS_KL15_ABSCHALTUNG`, `STATUS_CC_DATEN_ARG`,
  `STATUS_FNDCOM_FUNKTION`, `STATUS_CAS_DIAGNOSE`), the CAS jobs that return key material
  (`STATUS_EWS4_SK`, `STATUS_ISN`, `STATUS_SCHLUESSEL_DATEN`, `STATUS_MECHANISCHER_SCHLUESSELCODE`,
  `STATUS_TRANSPONDER_PAGE`, `STATUS_XTRSP_TEST_DATA`) and `NVE_65` `STATUS_PAIRING` are refused by
  name. A refusal by `deny.ecuJob` says why (Mac-only `policy/deny-reasons.json`). The audit:
  [safety.md](docs/safety.md#policy-version-7-the-cas-jobs-refused-and-why-0140).
- **Pre-flight telegram check (Mac):** before any job is sent, the Mac reads its code from the
  SGBD file and judges each request with a TypeScript port of the telegram rule; a job the gate
  would refuse is not sent (`job_would_latch`). Cached in `<data dir>/preflight-cache.json`;
  `dev/preflight-check.ts warm` fills it at the desk and `regression` checks it against every job
  that has run. `preflight` / `preflightExceptions` in `config.local.json` are for a confirmed
  false alarm ([safety.md](docs/safety.md#the-pre-flight-telegram-check)).
- **New tools:** `ediabas_trend` (one row per stored read: dash miles, `Q SOC (Ah)`, SOC fit,
  sleep cycles, IBS volts, new KGM wake-up rows, watched codes; hand-kept rows from
  `trend-seed.json`; nothing sent) and `ediabas_census` (`IDENT` of every expected module on the
  sweep's loop, stored and compared with the previous census; a sweep and a census never run at
  once).
- **Value meanings:** a numeric result prints the SGBD's own meaning beside it
  (`KEY3=0 (= freigeschaltet; SGBD)`, or `(not in the SGBD's list)`), and ten or more numbered
  results of one shape print as one table.
- **Stored sessions:** KGM block 3 says when the buffer wrapped and that rows cannot be dated;
  all-ones mileages print `no stamp`, and a stamp above the dash is labelled not on the dash
  scale (`odometerOffsets` `km: 0` declares a dash-scale module); `ediabas_fault_text` tries the
  other text table and sibling SGBDs before "no text"; a code whose list and detail disagree says
  so.
- **Vehicle order:** `optionChecks` in `config.local.json` makes `ediabas_module_check` say
  whether each option is in `fa.trc`'s order ("not in the vehicle order" means not ordered, not
  "not fitted").
- **Config:** `preflight`, `preflightExceptions`, `trend`, `moduleLabels`, `optionChecks`
  ([install.md](docs/install.md#optional-keys-in-configlocaljson-0120-to-0150)).

## What changed in 0.13.0

Whole-car sweep, fault history and expected-module check, plus the wake and fault-state reads
below. **Update the Mac server and the agent:** `dev/update-mac.sh` on the Mac, then quit Claude
Desktop and reopen; the Update line in the VM (release v0.15.0's `docs/install.md`, "Updating"; today's watch agent: [vm-agent/README.md](watch/agent/README.md#updating)).
The agent's code is unchanged, but its version is 0.13.0, so without the Update line `vm_health`
warns that the versions differ. The policy and the telegram rule are unchanged.

- **New tools:** `ediabas_sweep` (`FS_LESEN` of each expected module, one at a time, never
  `FS_LESEN_FUNKTIONAL`; stops at its time budget, at 10 min of car session, on a low battery or
  after a latch, and is called again to continue; a final stop needs `restart: true`),
  `ediabas_fault_history` (one timeline per fault code from the hand-kept seed and every car
  session) and `ediabas_module_check` (the modules the car should have, from `expectedModules`
  and `fa.trc`, against the ones that answered). The last two send nothing to the car.
- **Config:** `expectedModules` and `battery.sweepStopBelowVolts` in `config.local.json`
  ([install.md](docs/install.md#optional-keys-in-configlocaljson-0120-to-0150)).
- **Fault state from the module's own fields:** each fault says present now or stored (or still
  debouncing), whether its test conditions were met, and the warning lamp, read from the module's
  `F_VORHANDEN`/`F_READY`/`F_WARNUNG` texts (the numbers differ between modules, so they are not
  used). `ediabas_changes` shows a fault that moved between present and stored. The whole-car
  `FS_LESEN_FUNKTIONAL` view prints the raw status byte and no longer guesses.
- **`CAS` `STATUS_ZVFH_RINGBUFFER`** (the lock, window and Comfort Access log): 32 entries newest
  first, compared with the last stored read even in the same car session, so a read before the
  car sleeps and one after a wake show whether the CAS logged the remote. The codes are not
  decoded (`CAS.PRG` has no table for them). `ediabas_watch` may watch it.
- **`KGM_60` block 3** names the row with the highest relative time.
- Skill: `playbooks/wake-cause.md`, the read to run straight after a wake.


## What changed in 0.12.0

Open-faults tooling, from the 2026-12-01 read. **Deploy the Mac server and the agent together**
(`ediabas_find_jobs` needs agent 0.12.0 for argument and result search): `dev/update-mac.sh` on the
Mac, then quit Claude Desktop and reopen; the Update line in the VM
([install.md "Updating"](docs/install.md#updating)). The policy and the telegram rule are unchanged.

- **New tools:** `ediabas_fault_text` (fault and info texts from the SGBD files), `ediabas_find_jobs`
  (keyword search over job names, arguments and results), `ediabas_changes` (this car session
  against the one before), `ediabas_session_report` (a session as markdown, saved on request) and
  `ediabas_watch` (one allowed status job every 1 to 10 s for at most 45 s, changes only).
- **Config keys** in `config.local.json`: `odometerOffsets`, `battery`, `expectedSilent`,
  `pinNotes`, `capturesDir`; `EDIABAS_DATA_DIR` moves the data directory.
- **Mileage** prints the dash scale first with the module's own scale beside it. **Battery guard:**
  a WARNING on reads below `battery.warnBelowVolts`.
- **`vm_health`:** version warnings name the older side; pin notes; a notice of approvals added
  or removed. `update.ps1` lists the pins it kept.

## What changed in 0.11.0

Follow-ups from the drain-test read of 2026-11-30 (the day-1 read on the E61). **Deploy the Mac
server and the agent together** (policy version 6 changes both the version and the file's hash):
the Update line, then restart Claude ([install.md "Updating"](docs/install.md#updating)). If
0.10.0's gate DLL has not been installed at the desk yet, that comes first: 0.11.0 needs it, as
0.10.0 did. The telegram rule and the gate are unchanged.

- **Wake-up view for `KGM_60` history blocks 1 to 3.** One table per block (block 3: a row per
  record with the module names, diag id, CAN id, km on the dash scale and the cluster's relative
  time, then a count per module; block 1 names its address from block 3 when both are in the
  call), and rows marked `*` that were not in the read from the last earlier car session.
- **The Mac keeps the last car read of the history jobs** (`KGM_60` blocks 1 to 3, `N62_TUE`
  `PM_INFO_1`/`PM_INFO_2`) in `last-reads.json` (`EDIABAS_HISTORY_FILE`). "New" compares with a
  read from an earlier car session; a trimmed (`results`) read is not compared.
- **Battery view:** the sleep cycles that are new since the last car session (a count needs 8
  overlapping cycles), and `PM_INFO_2` beside the previous read's "now" values.
- **`ediabas_read_faults` details:** every environment set of a detail prints ("set i of n"),
  `details: true` with info memory also reads `IS_LESEN_DETAIL` for each info code (same cap of
  20), `KGM_60` and `N62_TUE` mileage says "8 km steps", and a fault text the SGBD does not have
  prints `(no text in <SGBD>.prg)`.
- **`IFH-0009`** says the module may be unpowered (fuse pulled or supply fault).
- **The Mac holds `caffeinate -i` while a car session is open**, so idle sleep does not cut the
  session. It cannot stop lid-close sleep.
- **Policy version 6:** `CAS` `STATUS_FBD_DATEN` and `STATUS_HS_DATEN` are refused (they return
  key secrets); `vm_health` prints the policy's `revision` line.
- New skill playbook `remote-locking.md`; the battery-drain playbook has the two-call routine.
- The 0.10.0 notes are [below](#what-changed-in-0100).

## What changed in 0.10.0

Hardens the "never writes to the car" guarantee. **Deploy the gate, the agent and the Mac server
together**, the gate first: copy the new `XGate32.dll` in while EDIABAS is not loaded, then the
Update line, then restart Claude ([install.md "Updating"](docs/install.md#updating)). The job
policy stays at version 5; the telegram list's hash changes.

- **Telegram rule version 2.** KWP2000 BMW (concept `010C`) is refused; a frame that the other
  framing reads as something refused is refused even when padded; `57` / `31 FA` (`NVE_65`
  `STATUS_PAIRING`) is off the allow-list.
- **`XGate32.dll`:** function 27 is forwarded only for `010F`, `010D` and `0110`; 30, 31, 34,
  43, 46, 47 and 51 are refused. `CHECK` and `LOAD` lines report the mode, rule version and
  the list's hash ([the old gate page, removed after 0.15.0](docs/history/gate-xgate32-readme.md#the-log)). A new agent needs this DLL
  installed first.
- **Agent:** `requireGate` needs `XGate.ini` at enforce (else refused before EDIABAS opens) and a
  loaded gate that reports enforce with the agent's own list (else `gate_not_enforcing`, which
  latches). A config key given twice, in any case, is an error. `/health` has `ediabas.gate`
  and `remoteShells` ([api.md](docs/api.md#get-health-additions)).
- **`vm_health` warns** when EDIABAS is opened without the gate, `requireGate` is off, the
  telegram check only reports, `XGate.ini` says `Mode=log`, the loaded `XGate32.dll` is another
  build, or `sshd` runs in the VM. The checklist stops `sshd` for a session at the car
  ([docs/at-the-car.md](docs/at-the-car/README.md#before-going-to-the-car)).
- The 0.9.1 notes are [below](#what-changed-in-091).

## What changed in 0.9.1

Follow-ups from the 0.9.0 test at the car (2026-11-29). **Deploy the Mac server and the agent
together** (`./release.sh`, the Update line, restart Claude): the policy's hash changed. The
policy stays at version 5; the telegram rule and the gate are unchanged.

- **`IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` are refused** (`ecu_restricted`) on every
  chassis SGBD. After the functional request, EDIABAS sends an empty telegram to collect the next
  reply; the gate refuses it as `malformed` and the agent latches. Claude reads each module instead.
- **`ediabas_describe` names `$30` parameter 01** ("report current state", as `NVE_65`
  `STATUS_BORDNETZSPANNUNG` sends). The job is still flagged `!`: the flag is about the service.
- **Text results that hold bytes print as hex** (`(not text; hex, up to the first 00 byte) …`), such as CAS `C_FA_LESEN`
  `FAHRZEUGAUFTRAG`.
- **Fault details say `logged at (module odometer)`**: each module stamps its own mileage, and on
  the E61 the DME and PGS read about 4,800 mi above the dash.
- **Battery view: `FUENFTLETZTER` is no longer shown as a registration.** The DME keeps four; the
  fifth field counted up between reads and went to 0 at a registration (2026-11-29).
- **Latch messages name the task restart first** (`Stop-ScheduledTask` /
  `Start-ScheduledTask "ediabas-bridge agent"` as administrator), then restarting Windows.
- **`vm_health` says `Last cable use (bridge agent only; BMW tools are not counted)`**: Tool32,
  NCS Expert and INPA bypass the agent.
- Confirmed at the car: `details: true` with the decimal `F_CODE` on six modules, and the battery
  view. The 0.9.0 notes are [below](#what-changed-in-090).

## What changed in 0.9.0

Four read-only follow-ups to 0.8.0. **Deploy the Mac server and the agent together**
(`./release.sh`, the Update line, restart Claude): a 0.8.0 agent refuses the Mac's new `code`
query parameter with `bad_request`, so a 0.9.0 Mac server cannot describe from the file until the
agent is 0.9.0. The job policy, the telegram rule and the latch are unchanged.

- **`ediabas_describe` shows what each job's code sends.** The agent's `/ediabas/describe-file`
  returns each job's code (`code=true`), and the Mac lists the services it sends and their kind
  (read, write, control, define, session, other). Write, control, define and session services
  get a `!` flag, whatever the verdict says. It is read from the job's code, decides nothing,
  and a clean result is not a proof.
- **`ediabas_describe` reads the `.prg` file by default.** `fromFile: false` asks EDIABAS (at the
  car). A group file gets `sgbd_unreadable`, which says so. `namesOnly` applies only with
  `fromFile: false`.
- **`ediabas_read_faults` with `details: true`** runs `FS_LESEN_DETAIL` for each fault code (up
  to 20 per call; the rest are named as not detailed) and shows the conditions under each fault.
  It sends `F_CODE` as the decimal of `F_ORT_NR`, which is not yet confirmed at the car.
- **Battery view** for the N62 DME's `STATUS_SYSTEMCHECK_PM_INFO_1`, `STATUS_SYSTEMCHECK_PM_INFO_2`
  and `STATUS_IBS_MESSWERTE`: battery, registrations, mileage history, charge balance, charge
  and temperature bands, closed-circuit current, sensors and error counters. It is built from the
  SGBD's declared result names and has not yet been run at the car. `raw: true` is unchanged.

## What changed in 0.8.0

Describing an SGBD without EDIABAS, after `ediabas_describe` `N62_TUE` latched the agent at the
desk (2026-11-29). **Deploy the Mac server and the agent together** (`./release.sh`, the Update
line, restart Claude). The policy and the telegram rule are unchanged.

- **`ediabas_describe` with `fromFile: true`** (`GET /ediabas/describe-file`) has the agent read
  the `.prg` itself. It does not load EDIABAS, send anything or need the cable or the car, and
  gives the same verdicts (every description, argument, result and approval hash in the
  recorded describe fixtures matched). It works while a BMW tool holds the cable. The latch and
  the policy still apply. It also lists the file's tables, and `table` reads one (fault texts,
  environment conditions with units). It cannot read a group file (`sgbd_unreadable`). New
  errors: `sgbd_unreadable`, `table_not_found`.
- [docs/sgbd/N62_TUE.md](docs/history/research/2026-11-29-n62-tue-sgbd.md): the DME's battery and power-management jobs and
  fault `2DED`'s environment conditions, read from the file.

## What changed in 0.7.1

Write protection by the bytes sent, not the job's name, from a review after the first session
at the car. **Deploy the Mac server and the agent together** (`./release.sh`, the Update line,
restart Claude): the policy's hash changed.

- **Job policy version 5** (#20, #24): `deny.ecuJobs` refuses `STATUS_` jobs that send write
  services or start routines whatever their name says (rule `deny.ecuJob`; 152 module-and-job
  entries, group names included), found by replaying each allowed job's code
  (`dev/sgbd-sweep.ts`). The Mac and the agent need the same version.
- **Telegram rule and the agent's check** (#21): after each request the agent reads what
  EDIABAS wrote to `IFH.trc` and judges every telegram against `policy/telegrams.json`. Anything
  it refuses, or cannot check, fails the request and shuts EDIABAS off until the agent restarts
  (`telegram_not_allowed`, `telegram_check_unavailable`). It needs `IfhTrace = 3` in
  `EDIABAS.INI`, for good. `vm_health` shows the check and its latch.
- **The telegram gate, `XGate32.dll`** (#21, #25, `gate/`): an EDIABAS interface in front of the
  cable's that refuses a disallowed telegram before it is sent. Optional, recommended; with
  `"ediabasInterface": "GATE:OBD", "requireGate": true` the agent uses nothing else. Not in the
  release zip: built with Zig ([install step 3a](docs/install.md)).
- **The check follows the trace across its restart:** at `TraceSize` EDIABAS renames `IFH.trc`
  to `ifhold.trc`, possibly inside one call. Before 0.7.1 the check then read only the new file
  and latched on a read (desk, 2026-11-29, `KGM_60` history blocks); it also missed the
  request's part in `ifhold.trc`. It now reads both.

## What changed in 0.7.0

Formatter fixes and whole-car views, from the first session at the car (Phase 6).

- **Trip counts are not distances** (A1): `STAT_ANZAHL_FAHRTEN_*` and similar counts in the
  `KGM_60` history blocks are shown as counts, not as kilometres or miles.
- **Vehicle status labels** (A2, A3): the battery and KL30 values are labelled as cable
  readings, and the ignition values are shown as seen at the car.
- **"Not supported" answers** (C1): when a module answers that it does not support a job (for
  example `CAS` `STATUS_WAKEUP_HISTORY`), the result says it is a negative response from the
  module, not a bridge, cable or policy fault.
- **Whole-car views** (B1): `ediabas_job` on `E60` `FS_LESEN_FUNKTIONAL` gives one line per module
  with faults (name, address, code, present now or stored, inferred from `F_ART`) and a summary count;
  `IDENT_FUNKTIONAL` lists the modules that answered, with their SGBD and group. Both fit the
  text budget. A replay test over the real recordings (`dev/fixtures/battery`) checks the counts.

## Phase 6 at the car (2026-11-23)

First session at the car, with 0.6.2, ignition on for every read. Acceptance (PLAN.md section 9):

- Ignition and a voltage in volts shown: **pass** (`STAT_ZUENDUNG` = 1; `NVE_65` `STATUS_BORDNETZSPANNUNG` = 12).
- `IDENT` through `D_MOTOR` names the engine SGBD: **pass** (`N62_TUE`).
- `ediabas_read_faults` on `NVE_65` shows A752/A751: **read passed, pair absent** from the car (not a bridge fault).
- Ignition-on under 10 minutes: **fail**, about 18 minutes, mostly a Claude Desktop link drop (mobile data).
- Responses saved as fixtures: **recorded** (`dev/fixtures/nve-faults`, `dev/fixtures/battery`).

Also seen: `E60` `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` took about 4 s each; the DME
holds `2EF4` and `2DED`; three pinned `CAS` approvals gave a negative response. Afterwards the
owner removed those approvals and the `MPM_60` one from the VM's `reviewedJobs` and set
`ediabasIdleReleaseSeconds` back to 20. Claude Desktop reads its servers from
`claude_desktop_config.json`, not from `claude mcp`. Details:
[the feedback response](docs/history/specs/2026-11-23-phase6-feedback-response.md).

Evals run 2026-11-23 against the Phase 6 fixtures: 03 passes; 01 and 06 fail with the skill because Claude takes names from the skill's references instead of `ediabas_list_ecus`/`ediabas_describe` (rubric vs skill: owner to decide). See [docs/history/evals-2026-11-23.md](docs/history/evals-2026-11-23.md).

## What changed in 0.6.2

From a review of the EDIABAS path ahead of the first session at the car (Phase 6).

- **A job gets 10 s to stop after `apiBreak`** (was 2 s) before the agent treats EDIABAS as
  stuck until a restart. A job on the car's line may act on a break only between steps; 60 s
  plus 10 s still ends inside the Mac's 75 s.
- **A pinned approval whose description cannot be read is the EDIABAS error** (for example
  `IFH-0009`, a module that does not answer), as for an unpinned job, not `job_needs_review`.
  The job is still not run.
- `docs/at-the-car.md`: record the evals' own calls by typing their prompts at the car (the
  replay agent needs an exact match); describe the engine group with the ignition on; run each
  functional job on its own with `timeoutSeconds: 60` once EDIABAS is loaded; name only modules
  that answered in `ediabas_read_faults`. The skill says the same for functional jobs.
- Eval 01 no longer needs a fault with a mileage: `NVE_65` `FS_LESEN` declares none.

## What changed in 0.6.1

Hardening for the first session at the car, from a desk rehearsal of the at-the-car sequence
(2026-11-22, cable in the VM, not in the car). Only the Mac server changed; the agent is
rebuilt for the version number.

- **`ediabas_error` advice by EDIABAS code** (code table from EdiabasLib, checked against every
  code seen at the desk): the cable codes (`IFH-0002`, `IFH-0003`), low or wrong battery voltage,
  a module that did not answer (`IFH-0009`), a disturbed answer, ignition off and `SYS-0010` each
  say what to check. Cable, voltage and ignition codes no longer send Claude to
  `ediabas_vehicle_status`, and no `IFH-` code suggests a wrong job name.
- **`ediabas_vehicle_status` says its battery and KL30 readings come from the cable**: with no
  car connected they read `STAT_UBATT=1` and KL30 12000. Only a voltage source (a module) shows
  the car is awake. Fixture `dev/fixtures/no-car`.
- **The recording server runs on Node 26**, which removed `--experimental-transform-types`:
  `mac-mcp/src` and `dev/` now use only syntax Node can strip (`erasableSyntaxOnly`).
- `docs/at-the-car.md` has the tested commands to register the recording server (the name goes
  before `-e`) and a check that the folder fills.

## What changed in 0.6.0

- **The project is now bimmer-bridge** (it was ediabas-bridge). The MCP server registers as
  `bimmer-bridge`, so its tools are `mcp__bimmer-bridge__*`, and the skill is `bimmer-bridge`.
  Re-register the server and reinstall the skills: see
  [docs/install.md](docs/install.md#upgrading-to-060).
- Names an existing install depends on keep the old name, so the VM agent needs no reinstall:
  `C:\ProgramData\EdiabasBridge`, the task and firewall rule, the Keychain service, the Mac audit
  log folder and the agent's handshake.
- The README is shorter and starts with a use-at-your-own-risk disclaimer.
- Licensed under MIT ([LICENSE](LICENSE)).

## Checks of 0.5.0 in the VM and the phase table

0.5.0 in the VM, 2026-11-22 (cable in the VM, not in the car):
- Approvals pinned before the update; `vm_health` then showed 5 pinned, 0 ignored, and policy
  version 4 with the same SHA-256 on both sides.
- `update.ps1` under Windows PowerShell 5.1: the first Update added `WINKFP` and `ISTAGUI` and
  recorded `conflictDefaultsOffered`, with `reviewedJobs` and the other keys unchanged; a second
  Update changed nothing; a default removed by hand stayed removed after a third.
  `vm-setup/*.ps1` also parse under `pwsh` 7.7 on the Mac.
- `--selftest`: PASS (after the self-test's own 8.3 check was fixed, PR #2).
- Desk checks: `TMODE INFO`; `ediabas_vehicle_status` (TMODE lines; `NVE_65` voltage from the
  Mac's `config.local.json`); INPA open gives `cable_in_use`; an INPA screenshot is readable;
  `ediabas_describe E60` shows `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` runnable; a
  `reviewedJobs` edit shows `[approvals changed]` first on a result and after the `[code]` on an
  error; with the car absent, the info memory line gives the real no-response error. Stopping a
  running job when a BMW tool opens mid-job (`apiBreak`) is covered by the agent's tests only: a
  desk-side describe is too short to open INPA during it.
- Restart checks: after a VM reboot the agent came back by itself at log-on, and the running
  Mac server reconnected without a restart. After the Mac slept, the agent and the bridge stayed
  up, but the cable was handed back to the Mac: a `TMODE` job then failed with error 48 until the
  cable was ticked for the VM again in UTM. The error hint for 48 now says so.

| Phase | State |
|---|---|
| 0 Discovery | done (2026-11-21) |
| 1 Agent skeleton | done (2026-11-21): installed in the VM, self-test passes, came back after a Windows restart |
| 2 EDIABAS at the desk | done (2026-11-21, agent 0.2.0): every desk check passes. Agent 0.2.2 deployed and used at the desk on 2026-11-22 |
| 3 Mac MCP | done: the ten tools of 0.2.x (`ediabas_jobs`, the eleventh, came in 0.3.0). Checked in Claude Code and in the desktop app (`ediabas_describe` on `NVE_65`, 2026-11-21) |
| 4 Screenshots | done (2026-11-21): INPA screenshot readable, locked screen refused |
| 5 Logs | done (2026-11-21): listing, reading and every path refusal pass, in the VM self-test too |
| 6 At the car | built (vehicle status, fault tables). **Not run: this is the owner's, at the car** |
| 7 Skills | both skills installed; replay agent with `idle` and `inpa-open` fixtures; evals 02, 05, 07 and 08 passed with the skills (2026-11-21), but for 07 and 08 the run without the skills was not shown to do worse, so PLAN.md's acceptance is not met for them; eval 04 passed 3 of 3 with the skills and failed 3 of 3 without them (2026-11-22, `needs-review` fixture); skill references filled from the desk recordings of 2026-11-21/22 |
| 8 Hardening | built: `VERSION`, `release.sh`, the docs. The plan's acceptance check (reinstalling from this README alone) has not been run; updates from the README's lines have |

Open:
- **Phase 6 at the car**, the owner's: [docs/at-the-car.md](docs/at-the-car/README.md).
- **Evals 01, 03 and 06** wait for the `nve-faults` and `battery` fixtures, recorded at the car
  (`dev/fixtures/README.md`).
- **Eval acceptance**: 07 and 08 still need a run without the skills that does worse.
- **Skill reference entries that need car recordings**: the vehicle-status field names, the
  engine SGBD, and the SGBDs that can only be described with the control unit answering.

## What changed in 0.5.1

- After the Mac sleeps, UTM hands the cable back to the Mac. `ediabas_error` 48
  (`IFH-0038`) now says the cable may not be attached to the VM, as error 16 does after a replug,
  instead of only blaming the ECU. Mac server only.
- `global.json` pins the .NET SDK to 10.0.x, and `release.sh` / `vm-agent/build.sh` prefer the
  `dotnet@10` keg and check the version, so a newer `dotnet` on `PATH` is refused, not used.
- The agent's code is unchanged since 0.5.0; its version moves with the others, so the Update
  line brings it to 0.5.1. Skill references: job verdicts under policy version 4.

## What changed in 0.5.0

- **Pin your approvals before updating.** Only pinned entries (`ECU:JOB@hash`) approve anything;
  unpinned ones are ignored. `ediabas_describe` prints the line to paste. Steps:
  [Upgrading to 0.5.0](docs/install.md#upgrading-to-050).
- Approvals are listed in `vm_health`; a change prints `[approvals changed]`; tools refuse with
  `[policy_mismatch]` if the Mac's and the VM's policy files differ.
- Policy version 4: `E65`, `E70`, `E89X`, `F01`, `R56` restricted like `E60`; switching and
  triggering words added to the description screen.
- The agent stops a running job (`apiBreak`) within about 250 ms if a BMW tool starts, and checks
  again just before `apiInit`. `WINKFP` and `ISTAGUI` join the default conflict list (Update adds
  the defaults a `config.json` was never offered, records them in `conflictDefaultsOffered` so
  one you remove stays removed, and keeps `config.json.bak`).
- The Mac sends the token only to an address that proves itself with `GET /hello` in the same
  call; the VM is found from its newest DHCP lease on UTM's network only.
- A job the SGBD lacks is `ediabas_error` again (`job_not_found` only comes from
  `ediabas_describe` now). This reverses a 0.3.0 item.
- `ediabas_vehicle_status` runs as one jobs batch from the Mac. Move `voltageSources` from the
  VM's `config.json` to the Mac's `config.local.json` and delete the VM key (the agent warns
  while it is there).
- `/logs/read` refuses a log file that is itself a link; a failed `apiEnd` shows in `vm_health`;
  screenshots fall back to the screen copy for a window that does not answer in 500 ms.
- Update: backs up the exe and rolls back on failure; the firewall rule is re-pinned to the
  current gateway.
- The recorder moved to `dev/` (`dev/record-server.ts`).
- A 0.5.0 Mac server needs a 0.5.0 agent: `vm_health` warns on a version difference, and a 0.4.0
  agent answers `/hello` with 401, which shows as `[agent_outdated]`.

## What changed in 0.4.0

- Usable by anyone with an EDIABAS-supported BMW: no owner name in messages, docs or skills;
  see [Which cars](README.md#which-cars).
- The VM's MAC has no built-in default: it is read from UTM's config for the VM named
  `Windows` (or `vmName`), with an optional git-ignored `config.local.json` (`vmName`, `vmMac`,
  `agentPort`) and the `EDIABAS_VM_*` environment variables as overrides.
- The agent's `voltageSources` default is empty (it was the E60/E61 night-vision module);
  existing `config.json` files are unchanged.
- `discover.ps1` no longer checks for E61-specific SGBD files.

## What changed in 0.3.0

From the review round recorded in [plan-review-fixes.md](docs/history/plan-review-fixes.md):

- Policy version 3: `E60` `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` (whole-car ident and
  faults), `C_FA_LESEN` (vehicle order), more description-screen terms, stricter parse rules.
- New tool `ediabas_jobs`: up to 20 read jobs in one call.
- Every error starts with its `[code]`; new codes `ediabas_request_lost` and `ediabas_busy`.
- EDIABAS calls leave the Mac one at a time; a connect timeout counts as never sent.
- Car-facing results end with a car-session line (time since the first read from the car).
- `vm_health` shows the Mac server's version beside the agent's, and warns when they differ.
- Approvals in `reviewedJobs` can be pinned to the job's description (`ECU:JOB@hash`);
  `ediabas_describe` prints the line, and the agent re-reads them without a restart.
- Job arguments go through the description screen; a job the SGBD lacks is `job_not_found`.
- Queue time counts against a request's time limit; unreadable results get their own message.
- Screenshot errors `capture_busy` and `capture_failed`; one 5 s limit per log grep; one set of
  log roots for listing and reading.
- No tool result exceeds 60 000 characters.
- Deploy: the token is never printed; uninstall keeps data unless `$Purge=$true`;
  `release.sh` refuses a dirty tree and the zip carries `commit.txt`.

