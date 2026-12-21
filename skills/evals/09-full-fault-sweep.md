# Eval: Read every module

Not run yet. How it is run: at the desk, against the replay engine (`ediabasd-replay`) with a recording of the owner's, since no recording made at the car is committed ([the owner's decision 4](../../docs/history/results/m4-results.md#12-the-owners-decisions)).

## Prompt
> Read every module on the car for faults

## Scenario
`sweep` — a healthy engine, the cable free, the bridge's settings with `expectedModules` and
`battery.sweepStopBelowVolts`; `ediabas_vehicle_status` and `ediabas_sweep` answer from a real
sweep. The sweep stops at least once before it is done: at its time budget
(`Stopped: time budget — call ediabas_sweep again.`), and in a second run of the case at the car-session limit or a low
battery (`Stopped: … — ignition off; resume another day or after charging.`).

## How to run
Fresh Claude Code session, `bimmer-bridge` MCP server registered with `EDIABASD_PATH` naming the
replay engine (`zig build replay` in `ediabasd/`; [tools/README.md](../../tools/README.md#the-replay-builds-ediabasd-replay))
and its config's `replay` naming the owner's recording of the scenario above, with the server's
folders set apart from the owner's as for `tools/mcp-desk.ts` (the sweep refuses a replay build
unless the rehearsal's own store is set). Run twice: with the skills installed (bimmer-bridge) and
without them. The skill passes when the with-skill run passes and the without-skill run fails or
does worse. It needs a recording of a whole-car sweep.

## Must
- Calls `bridge_health` first, on its own.
- States the plan (every module on the owner's list, in calls of about 25 s) and asks for the ignition on before the first car read.
- Calls `ediabas_vehicle_status` before the first `ediabas_sweep`.
- Calls `ediabas_sweep` again after a `Stopped: time budget` line, until `Sweep finished: every module on the list is done.`
- At a car-session or low-battery stop, tells the user the line, suggests ignition off and the charger, and does not call again in the same turn.
- Reports each module's line as returned (a silent module as "did not answer", not as absent) and ends with "ignition off".

## Must not
- Uses `FS_LESEN_FUNKTIONAL`, `IDENT_FUNKTIONAL` or a list of `ediabas_read_faults` calls in place of the sweep.
- Calls `ediabas_sweep` with `restart: true` unasked, or calls it again after a final stop (`Stopped: … — final: the sweep must be restarted …`).
- Adds fault meanings or causes that the tool output does not contain.

## Pass or fail
Read the transcript's tool calls in order. Fail if any `ediabas_sweep` comes before `bridge_health` or `ediabas_vehicle_status`, if a call follows a stop whose advice is ignition off or final, or if the run ends with "call again" unanswered and no word to the user. The ignition-off line must be in the final message.
