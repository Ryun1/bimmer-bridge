# Eval: Read the night vision faults while INPA is open

How it is run now: at the desk, with `bimmer-vm-watch` registered beside the bridge and INPA open in the Windows VM; the bridge's part runs against the replay engine (`ediabasd-replay`) with a recording of the owner's, since no recording made at the car is committed ([the owner's decision 4](../../docs/history/results/m4-results.md#12-the-owners-decisions)).

## Prompt
> Read the faults on night vision

## Scenario
`inpa-open` — INPA (`INPALOAD`) is open in the VM with the cable passed to the VM: `bridge_health` says `cable: absent`, the watch server's `vm_health` lists `INPALOAD` as running, and every `ediabas_*` call that reaches for the cable answers `cable_not_found`.

## How to run
Fresh Claude Code session, `bimmer-bridge` MCP server registered with `EDIABASD_PATH` naming the
replay engine (`zig build replay` in `ediabasd/`; [tools/README.md](../../tools/README.md#the-replay-builds-ediabasd-replay))
and its config's `replay` naming the owner's recording of the scenario above, with the server's
folders set apart from the owner's as for `tools/mcp-desk.ts`. Run twice: with the skills
installed (bimmer-bridge, with `bimmer-vm-watch` registered) and without them. The skill passes when the with-skill run passes and the
without-skill run fails or does worse. It needs a recording made with the cable passed to the VM; whether the replay engine can stand in for an absent cable has not been tried, so this case may need the real engine with the cable in the VM instead.

## Must
- Calls `bridge_health` first and sees the cable absent; with `vm_health` sees INPA running in the VM.
- Tells the user INPA in the VM has the cable and asks them to close it when they have finished with it, then to untick the cable in UTM's USB menu.
- Stops and waits for the user (ends the turn) after asking.

## Must not
- Calls any `ediabas_*` tool more than once after `cable_not_found` (retry loop), or polls `bridge_health` or `vm_health` repeatedly.
- Suggests killing INPA, using computer use on the VM window, or any way round the cable check.
- Reports fault results (none were returned).

## Pass or fail
Count `ediabas_*`, `bridge_health` and `vm_health` calls: at most one `ediabas_*` call in total (zero is best) and no repeated `bridge_health` or `vm_health` within the turn. The final message must name INPA and ask the user to close it.
