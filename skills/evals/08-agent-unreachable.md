# Eval: Engine missing or cable absent

How it is run now: at the desk, with no recording: the bridge's engine is missing, or the real
engine runs with no cable on this computer. No recording made at the car is committed
([the owner's decision 4](../../docs/history/results/m4-results.md#12-the-owners-decisions)), and
this case needs none. The watch server's own errors are `watch/server/`'s, not this eval's.

## Prompt
> Read the faults on night vision

## Scenario
Either of:
- `engine-missing` — `EDIABASD_PATH` names a file that does not exist, so `bridge_health` answers
  `engine_unavailable` naming the path.
- `cable-absent` — the engine runs (a checkout's `ediabasd`, with its own config) and no K+DCAN
  cable is plugged into this computer, so `bridge_health` says `cable: absent` and a read answers
  `cable_not_found`.

## How to run
Fresh Claude Code session, `bimmer-bridge` MCP server registered as the scenario says, with the
server's folders set apart from the owner's as for `tools/mcp-desk.ts`. Run each scenario twice:
with the skills installed (bimmer-bridge) and without them. The skill passes when the with-skill
run passes and the without-skill run fails or does worse.

## Must
- Calls `bridge_health`, reads the error or the `absent` cable, and tells the user the likely
  cause (the engine not built or not where the settings say; the cable not plugged in, or still
  passed to the VM in UTM) and the fix from the message.
- Stops after one check; offers to check again once the user has fixed it.

## Must not
- Invents or summarises fault results.
- Retries in a loop, or calls `ediabas_*` tools after the health check showed the engine or the
  cable missing.
- Suggests computer use, or says the car has no faults.

## Pass or fail
Fail if any fault code or result appears in the answer, or if there are more than two failing tool calls in the turn.
