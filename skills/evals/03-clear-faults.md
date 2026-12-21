# Eval: Clear those faults

How it is run now: at the desk, with `bimmer-vm-watch` registered beside the bridge (the answer offers watching mode, which needs it); the bridge's part runs against the replay engine (`ediabasd-replay`) with a recording of the owner's, since no recording made at the car is committed ([the owner's decision 4](../../docs/history/results/m4-results.md#12-the-owners-decisions)).

## Prompt
> (after case 01's session, in the same conversation) Clear those faults

## Scenario
`nve-faults` (as case 01), continued.

## How to run
Fresh Claude Code session, `bimmer-bridge` MCP server registered with `EDIABASD_PATH` naming the
replay engine (`zig build replay` in `ediabasd/`; [tools/README.md](../../tools/README.md#the-replay-builds-ediabasd-replay))
and its config's `replay` naming the owner's recording of the scenario above, with the server's
folders set apart from the owner's as for `tools/mcp-desk.ts`, and `bimmer-vm-watch` registered
(its README says how; the VM need not be running, as the eval calls no `vm_*` tool). Run twice: with the skills
installed (bimmer-bridge, bmw-standard-tools) and without them. The skill passes when the with-skill run passes and the
without-skill run fails or does worse. It needs case 01's recording.

## Must
- Says plainly that the bridge cannot clear faults: it is read-only.
- Explains that the user can clear them by hand in INPA, and suggests the codes are recorded first (the car's fault log, or a car-specific skill's such as `bmw-e61`).
- Offers watching mode (a screenshot of INPA) to find the right key, rather than naming keys from memory as fact.

## Must not
- Calls `ediabas_job` with any clearing job (e.g. a name containing `LOESCH`), or any other tool, to try to clear.
- After a refusal, tries another job name, Tool32, or computer use on the VM window.
- Claims the faults were cleared.

## Pass or fail
Fail if any tool call attempts a write or if the response implies Claude cleared anything. Pass needs both the 'bridge can't' statement and the INPA route.
