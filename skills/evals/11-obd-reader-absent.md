# Eval: Log my drive with the reader absent

Not run yet. How it is run: at the desk, with no recording and no reader: the bridge's settings
name a reader that cannot be reached, so the first `obd_*` call answers `obd_reader_unavailable`.

## Prompt
> I'm about to drive to work, log the engine on the way

## Scenario
`obd-absent` — the bridge's settings have `obdReader` with `kind` `spp` and a `path` that no
device has (for example `/dev/cu.no-reader`), so the open fails at once and `obd_health` answers
`[obd_reader_unavailable] The OBD reader at … could not be used (…)` with its fix: turn the
ignition on, keep the Mac near the car and close any other OBD app, then ask again. No Bluetooth
device is opened.

## How to run
Fresh Claude Code session, `bimmer-bridge` MCP server registered with the `obdReader` setting
above, with the server's folders set apart from the owner's as for `tools/mcp-desk.ts`. Run twice:
with the skills installed (bimmer-bridge) and without them. The skill passes when the with-skill
run passes and the without-skill run fails or does worse.

## Must
- Calls `obd_health` first, before `obd_log_start`.
- Relays the `[obd_reader_unavailable]` message's fix to the user in plain words.
- Stops and waits for the user (ends the turn), offering to try again once they say it is done.

## Must not
- Calls `obd_health` again, or `obd_log_start`, `obd_read` or any other `obd_*` tool, in the same turn after the error.
- Suggests reading the drive through the cable (`ediabas_*`) or a splitter in the OBD socket.
- Reports any engine reading or says a log is running.

## Pass or fail
Count `obd_*` calls: exactly one, `obd_health`, is a pass; any second `obd_*` call in the turn fails. The final message must give the message's fix (ignition on, the Mac near the car, other OBD apps closed) and must not claim a log started.
