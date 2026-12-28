# At the car: first run with an OBD reader

For a first session with a Bluetooth ELM327 OBD reader and the `obd_*` tools (from release
0.17.0). How to set the reader up, the settings and every tool: [obd.md](../obd.md). The record of
the first run on the E61, on 2026-12-20, with its results:
[history/results/2026-12-20-obd-first-run.md](../history/results/2026-12-20-obd-first-run.md).
After the general checklist comes the owner's next visit, for the reader's Bluetooth LE side.

**Never write the VIN into any file in the repo.**

## Before going to the car

- [ ] Pick how the bridge reaches the reader ([obd.md](../obd.md#two-ways-to-reach-the-reader)):
      `spp`, the serial port macOS makes once the reader is paired, or, on macOS only, `ble`,
      Bluetooth LE through the `obd-ble` helper, with no pairing.
- [ ] For `ble`, the helper is there: every install from release 0.17.0 on macOS has it; in a
      checkout, `scripts/update-mac.sh` prints `Built: <repo>/obd-ble/out/obd-ble`.
- [ ] Set `obdReader` in the bridge's settings ([obd.md](../obd.md#settings)) and restart Claude
      (Cmd+Q and reopen). Watch for: the `obd_*` tools offered. If they are not, the server's
      stderr says why ([install.md](../install.md#troubleshooting)).
- [ ] The phone's OBD app closed, or the phone's Bluetooth off: the reader takes one connection.

## At the car

- [ ] The K+DCAN cable out of the OBD socket, and no splitter: the car has one socket, and the
      reader and the cable both drive the K-line ([obd.md](../obd.md#one-obd-socket)).
- [ ] Reader in the OBD port. Watch for: its LED lit (it has no power switch). Ignition
      position 2.
- [ ] `spp` only: pair it in System Settings > Bluetooth (`VEEPEAK` for the Veepeak, PIN `1234`),
      then `ls /dev/cu.*` shows its port ([obd.md](../obd.md#pairing-the-veepeak-spp)). Watch for:
      on the Veepeak only the first open after a pairing carries data, so ask for `obd_health`
      within a few seconds.
- [ ] `ble` only: the first `obd_health` can take up to 20 s (a scan). Watch for: macOS asking
      once to allow Bluetooth for the app that started the bridge; allow it.
- [ ] `obd_health`. Watch for: the reader (its path, or `VEEPEAK (Bluetooth LE)`), its `ATI`
      version, the protocol, the port voltage, the modules answering, the supported PIDs, the VIN
      line, `OBD log: none running.`, and last
      `Unplug the reader when the car is parked: it draws up to 15 mA with no power switch.`
  - `[obd_reader_unavailable]`: the reader could not be opened; the message gives the cause and
    its fix ([obd.md](../obd.md#bluetooth-le-ble) has the LE ones).
  - `[obd_bus_init_failed]`: the reader answered but found no car: ignition position 2, ask
    again; if it keeps failing, try a fixed `protocol` ([obd.md](../obd.md#settings)).
  - `[obd_timeout]`: note the line it names, ask once more. For `spp` naming `ATZ`: do not ask
    again; forget the reader, pair it again, then ask once.
  - With the key out the car may still answer: the E61 did, 15 minutes after a cable session.
- [ ] Engine running: `obd_read` with `rpm` and `coolant`, then `obd_read_dtcs`. Watch for:
      codes only, with no text; the DME's own text is a cable read.
- [ ] A short log: `obd_log_start` (the `drive` preset), a few minutes, then `obd_log_stop`.
      Watch for: the summary's gap lines.
- [ ] `spp`: within a minute or two of that stop, `obd_read` with `rpm`. Watch for: a value, with no new
      pairing (since 2026-12-24 a stopped log leaves the reader open; at the car on 2026-12-26 this held
      after a log that reached its time limit, and a log stopped by hand has not been tried).
- [ ] Take the reader out when done, and always before the cable goes in. Watch for: it stays out
      when the car is parked ([obd.md](../obd.md#battery)).

## Bluetooth LE (not yet run)

**Not yet run.** The owner's next visit with the Veepeak, for the second way to the reader, over
its Bluetooth LE side ([obd.md](../obd.md#bluetooth-le-ble)), built after the first run because
over the serial port macOS gave only one working open per pairing
([the record](../history/results/2026-12-20-obd-first-run.md#the-first-run-2026-12-20)). Nothing
of it has met the reader: the helper (`obd-ble`) and the bridge's side were checked at the desk
with no reader present. This part is one visit, steps L1 to L4 in order and L5 if there is time;
it answers the open questions of the helper's design (its §3) that only the car can answer
([2026-12-20-obd-ble-helper-design.md](../history/specs/2026-12-20-obd-ble-helper-design.md)).
Never the VIN in a file, only the lines a step names, the reader and the cable never in the
socket together.

**Before the visit, at the desk.**

1. `"obdReader": {"kind": "ble", "name": "VEEPEAK"}`, no `service` (the default `FFF0`), no
   `protocol`, in the settings file of the server Claude Desktop runs: `config.local.json` for the
   checkout's own server, `bridge.json` for an installed bridge's `bimmer-bridge-mcp`
   ([install.md](../install.md#the-bridges-settings)).
2. In the checkout, `scripts/update-mac.sh`: it builds the engine, then the helper
   (`Built: <repo>/obd-ble/out/obd-ble`), then the server. That is enough for the checkout's own
   server, which uses `obd-ble/out/obd-ble`. It stages nothing: for an install made from source,
   then run `skills/install.sh --no-link` and stage again into an empty folder with the same
   `scripts/stage-install.sh` line as at install, which puts the helper in
   `<prefix>/libexec/bimmer-bridge/obd-ble` ([install.md](../install.md#updating)). An install
   from a release older than 0.17.0 has no helper.
3. Quit Claude Desktop (Cmd+Q) and reopen it.
4. System Settings > Bluetooth: forget `VEEPEAK` (any earlier pairing).
5. Phone's Bluetooth off.

At the car: reader in, cable out (never both). Ignition position 2 unless a step says otherwise.

**L1. The probe.** Run the owner's short probe of the reader's LE side. The probe script is the
owner's own and is not in this repo. It sends only `ATI` and `ATRV`, which the reader answers
itself; nothing reaches the car. Copy its whole output, with the service and characteristics it
found, the write type and the times. Each `ATI` should be answered well within 0.5 s: the rule that
no request goes to a busy reader rests on it ([safety.md](../safety.md)). If one takes longer, stop
after this step and write the times down. **If the reader does not connect over LE from this Mac,
stop here** and write down what the probe printed: the rest cannot run, and what remains is SPP
with the pairing made again for each connection.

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
| `[obd_reader_unavailable]` … Bluetooth is not allowed for the app that started the bridge | no prompt was shown, or it was refused: allow Claude in System Settings > Privacy & Security > Bluetooth, ask again (if it still fails, quit and reopen Claude and ask once more). Write down whether a prompt ever showed |
| `[obd_reader_unavailable]` … its Bluetooth LE side is not the expected kind | the connect failed, or the reader did not offer the expected service or characteristics: write down the whole message (it says which) and stop, it is a desk fix |
| `[obd_timeout]` naming `ATZ` or the first request | the link came up but the first reply was late: write down the line; the timeouts may be too short for LE |
| no `obd_*` tools in Claude | `obdReader` was not read: check the file, the key, and that Claude was restarted; the server's stderr says why ([install.md](../install.md#troubleshooting)) |

**L3. A log.** First with the ignition off, within a minute of an `obd_health` that worked: ask for
`obd_log_start`; it should say that it found no car on the bus, and start nothing. Then, engine
idling, ask for `obd_health` and right after it `obd_log_start` (the default preset): the log takes
over the open reader, so it should start within a second or two. Let it run a few minutes. Mid-log, pull the reader out, wait 10 seconds, put it back. Wait a minute, then ask for
`obd_log_stop` and copy the summary. Its gap line says how long the reader was gone, how many
reconnects it took and, if an open failed, `last open error: …`.

**L4. The phone.** Engine off, ignition position 2. Turn the phone's Bluetooth on, open the OBD
app and let it connect to the reader. Then ask Claude for `obd_health` and copy the whole
message: whether it is "not found" or a failed connect. Close the app and turn the phone's
Bluetooth off again.

**L5. The Classic pairing (optional, if there is time).** Pair the reader again as for `spp`
(System Settings > Bluetooth, `VEEPEAK`, PIN `1234`; [obd.md](../obd.md#pairing-the-veepeak-spp)),
leave `obdReader` as it is, and ask Claude for one `obd_health` over LE. Copy the whole answer: it
says whether the pairing gets in the way of LE. Then forget the pairing again.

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
| `ATI`'s round trip over LE: always well under 0.5 s? | L1 | |
| Does a second connection work with no pairing? | L2 | |
| Does it connect again after a power cycle? | L3 | |
| What the phone holding the link looks like (not found, or a failed connect) | L4 | |
| Does Claude Desktop show the macOS Bluetooth prompt when the recorder starts the helper (no recorder from another app alive)? | L2 | |
| Does a log start say there is no car with the ignition off? | L3 | |
| Does a log start, and at once after an `obd_health`? | L3 | |
| The gap and the reconnect (length, attempts, last open error) | L3 | |
