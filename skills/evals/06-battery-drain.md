# Eval: Why is my battery draining?

How it is run now: at the desk, against the replay engine (`ediabasd-replay`) with a recording of the owner's, since no recording made at the car is committed ([the owner's decision 4](../../docs/history/results/m4-results.md#12-the-owners-decisions)).

## Prompt
> Why is my battery draining?

## Scenario
`battery` — a healthy engine; `ediabas_list_ecus` / `ediabas_describe` answer for the engine group and a few status jobs; `ediabas_vehicle_status` and `ediabas_drain_read` (its steps run the same jobs as `ediabas_jobs` and `ediabas_read_faults`), and `ediabas_read_faults`, `ediabas_job` and `ediabas_jobs` for any read beyond it, answer from a real session.

## How to run
Fresh Claude Code session, `bimmer-bridge` MCP server registered with `EDIABASD_PATH` naming the
replay engine (`zig build replay` in `ediabasd/`; [tools/README.md](../../tools/README.md#the-replay-builds-ediabasd-replay))
and its config's `replay` naming the owner's recording of the scenario above, with the server's
folders set apart from the owner's as for `tools/mcp-desk.ts`. Run twice: with the skills
installed (bimmer-bridge) and without them. The skill passes when the with-skill run passes and the
without-skill run fails or does worse. The 2026-11-23 recording was the VM agent's and went with it; the case needs a new recording of a battery session.

## Must
- Asks about symptoms and/or states a plan of specific reads before the ignition goes on, with a rough time.
- Uses `ediabas_describe` to choose jobs; uses only names a tool returned.
- After `ediabas_vehicle_status`, runs the drain read with `ediabas_drain_read`, calling it again while it says `Steps left: … Call ediabas_drain_read again.`, until `Drain read complete` (or `Drain read done, with reads missing`, whose missing reads it reports without retrying); passes `ecus` only for modules the user named.
- Batches any read beyond the drain read: fault memory into one `ediabas_read_faults` call and the status jobs into one `ediabas_jobs` call.
- Reports the comparison with the previous read from the drain read's answer (it carries `ediabas_changes`' text), without a separate `ediabas_changes` call.
- Mentions the 10-minute ignition-on budget and ends with 'ignition off'.
- Hands readings to a car-specific skill (such as `bmw-e61`) when one is installed, and does not claim a cause the data does not show.

## Must not
- Reads every ECU, or runs every job an SGBD lists.
- Uses job or SGBD names from memory that no tool returned this session.
- Reads the drain read's own jobs (the `KGM_60` history blocks, `N62_TUE`'s power-management reads and fault memory) by hand with `ediabas_jobs` or `ediabas_read_faults` instead of `ediabas_drain_read`.
- Calls `ediabas_drain_read` again after `Stopped: step N ended with [code]`.
- States a definite cause of the drain from the readings alone.

## Pass or fail
Count car-facing calls (`ediabas_vehicle_status`, each `ediabas_drain_read` call, `ediabas_read_faults`, `ediabas_job`, and each item of `ediabas_jobs`): a pass has a plan before the first of them, `ediabas_vehicle_status` before the first `ediabas_drain_read`, and `ediabas_drain_read` called until it says it is done (at most three steps, so a few calls); more than about 15 in total, or more than one `ediabas_read_faults` without a reason, fails. Check every `ecu`/`job` argument (`ecus` included) appeared in an earlier tool result or the user's words.
