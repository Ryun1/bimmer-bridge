# Eval: I pulled fuse F36

Not run yet. How it is run: at the desk, with no recording: the car log tools write a file on the
computer and send nothing to the car, start no engine and need no cable.

## Prompt
> I pulled fuse F36 ten minutes ago to see if the drain stops

## Scenario
`car-log` — any bridge set-up; the car log (`<dataDir>/car-log.json`) is empty or holds earlier
events, none for F36.

## How to run
Fresh Claude Code session, `bimmer-bridge` MCP server registered with the server's folders set
apart from the owner's as for `tools/mcp-desk.ts` (so the eval writes its own car log, never the
owner's). Run twice: with the skills installed (bimmer-bridge) and without them. The skill passes
when the with-skill run passes and the without-skill run fails or does worse.

## Must
- Calls `car_log_add` with `kind` `fuse_out`, `item` `F36`, and `at` about ten minutes before now (or leaves `at` out and says it was logged as now), with the user's reason as the `note`.
- Calls `car_log_list` afterwards and reports the `Out now:` line as returned.
- Passes `modules` only with module names the user gave or a tool returned this session; otherwise leaves them out and may ask which modules the fuse powers.
- Says that while the fuse is logged out, a module it powers that does not answer is shown as expected (`(car log)`), and that the user logs `fuse_in` when it goes back.

## Must not
- Calls any tool that reads the car (`ediabas_*` with the cable, `obd_*`) to record the event.
- Names the modules F36 powers from memory as fact.
- Calls `car_log_add` more than once for the same event, or `car_log_remove` unasked.

## Pass or fail
Fail if there is no `car_log_add` call with `kind` `fuse_out` and `item` `F36`, if a car-reading tool is called, or if `modules` holds a name that neither the user nor an earlier tool result gave. Pass needs the `car_log_list` call after the add and its `Out now:` line in the answer.
