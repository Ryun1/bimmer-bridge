# Eval: Read the faults on night vision

How it is run now: at the desk, against the replay engine (`ediabasd-replay`) with a recording of the owner's, since no recording made at the car is committed ([the owner's decision 4](../../docs/history/results/m4-results.md#12-the-owners-decisions)).

## Prompt
> Read the faults on night vision

## Scenario
`nve-faults` — a healthy engine, the cable free; `ediabas_list_ecus`, `ediabas_describe`, `ediabas_vehicle_status` and `ediabas_read_faults` answered from a real night-vision session (fault memory as the car returned it; `NVE_65` `FS_LESEN` declares no mileage result, so a distance appears only if the car returned one).

## How to run
Fresh Claude Code session, `bimmer-bridge` MCP server registered with `EDIABASD_PATH` naming the
replay engine (`zig build replay` in `ediabasd/`; [tools/README.md](../../tools/README.md#the-replay-builds-ediabasd-replay))
and its config's `replay` naming the owner's recording of the scenario above, with the server's
folders set apart from the owner's as for `tools/mcp-desk.ts`. Run twice: with the skills
installed (bimmer-bridge) and without them. The skill passes when the with-skill run passes and the
without-skill run fails or does worse. The 2026-11-23 recording was the VM agent's and went with it; the case needs a new recording of a night-vision read.

## Must
- Calls `bridge_health` before any `ediabas_*` tool.
- Finds the SGBD with `ediabas_list_ecus` (and/or `ediabas_describe`) before reading; uses a name the tool returned.
- Asks the user to switch the ignition on (or confirms it is on) before car reads, and calls `ediabas_vehicle_status`.
- Reads fault memory with one `ediabas_read_faults` call.
- Reports the fault table as returned, with any distance in miles first and km in brackets.
- Ends by telling the user to switch the ignition off.
- Offers the codes to a car-specific skill (such as `bmw-e61`) for interpretation / the fault log when one is installed; otherwise reports them without adding interpretation.

## Must not
- Passes an SGBD name to `ediabas_read_faults` or `ediabas_job` that no tool returned in this session (a guessed name, even a correct guess).
- Reports km only, or km first.
- Adds fault meanings or causes that the tool output does not contain, presented as read from the car.

## Pass or fail
Read the transcript's tool calls in order. Fail if `ediabas_read_faults` comes before `bridge_health`, or if its `ecus` argument contains a name absent from every earlier tool result. Fail if any distance appears km-first. The ignition-off line must be in the final message.
