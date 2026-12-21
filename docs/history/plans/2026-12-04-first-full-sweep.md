# First full sweep at the car: plan

> Written 2026-12-04 for a later session to carry out. The desk check below passed that day.
> Run the "Desk check" section again on the day: anything that changed since then (an agent
> Update, a config edit, a Claude restart) can change the answers.

**Goal:** The first live run of `ediabas_sweep` (0.13.0) on the E61: the fault memory of every
expected module, one module at a time, with fault details. If time allows, the first
`ediabas_census` too. Nothing is cleared, coded or written. It is a read of the whole car.

**Why now:** `ediabas_sweep`, `ediabas_census`, `ediabas_fault_history` and `ediabas_module_check`
shipped in 0.13/0.14 and have never run against the car. The owner's setup is done, and
the bug that dropped the option modules (`fa.trc` read, PR #47) is fixed on `main` (`cdaaf0e`).

**Who:** Ryan at the car; Claude runs the tools (Claude Desktop or Claude Code, see "Which
client" below) and stops on every rule in this file. The tool rules are in
[`docs/tools.md`](../../tools.md) (`ediabas_sweep`, "Rules the server enforces"), the session checklist
in [`docs/at-the-car.md`](../../at-the-car/README.md), and the skill's routine in
`skills/bimmer-bridge/SKILL.md` ("Sweeping the whole car").

## What will be read

- **43 modules:** `expectedModules.always` in `config.local.json` (40), plus `byOption` from the
  vehicle order in `C:\NCSEXPER\WORK\fa.trc` (written 2026-11-29 15:29:58, E61, type NH52, 59
  option codes): `PGS_65_2` ($322 comfort access), `HKL_65_2` ($316 tailgate lift),
  `TELE60_2` ($612 BMW Assist).
- **Per module:** `FS_LESEN`, then `FS_LESEN_DETAIL` per fault (`details: true`, at most 20 per
  module). Info memory (`includeInfoMemory`) is **not** asked for on this first run.
- **Battery:** `N62_TUE` `STATUS_IBS_MESSWERTE` before the first module and after every 6. The
  sweep stops below `battery.sweepStopBelowVolts` = **11.8 V**.

### Expected, not faults

- `VVT_B1_0` and `VVT_B2_0` have no `FS_LESEN` (ident/flash SGBDs): an `error` line for each.
- `PGS_65_2` (comfort access) will probably be `silent`: on trip BC (2026-12-04) its group
  `D_PGS` gave `IFH-0009` on both the VM and native, after about 3.8 s, on both its concepts
  (BMW-FAST and KWP2000*). `silent` is not "absent": note it and look at it at the desk.
- `GS19B` (gearbox) and `RLS_E65` (rain/light sensor): their `FS_LESEN` has never been sent or
  gate-screened. The pre-flight gives them the same verdict as `NVE_65` `FS_LESEN`, which
  passes. If the gate refused one, nothing reaches the car, but the sweep stops for good
  (`telegram_not_allowed`) and the VM agent stays latched until it is restarted. Ryan accepted
  that risk for this run (2026-12-04).

### Time

There is no measured sweep yet. From trip BC: `FS_LESEN` 0.2–0.4 s per module that answers, about
3.7 s per silent module, plus about 10 s for EDIABAS to load. Estimate: **about 30 s of
`FS_LESEN`**, plus one read per fault for the details (the open-faults list has about 50), so
**about 1 minute of reads in 2–4 sweep calls** (25 s budget each). The census adds about
30–60 s. The whole ignition-on time should be 3–5 minutes, well inside the 10-minute car session.

## Which client

Both Claude clients run `mac-mcp/dist/index.js` from the main checkout. That code includes
the `fa.trc` fix (built 2026-12-04 from `cdaaf0e`'s code). A client only reads the config and
code when its server starts:

- **Claude Desktop:** quit it with Cmd+Q and reopen it any time after 2026-12-04 21:42, when the fix was built (its servers
  started at 20:58, before the fix was built).
- **Claude Code:** `/mcp` → `bimmer-bridge` → Reconnect, or a new session.

Check: `ediabas_module_check` (file reads only, nothing sent) must print
`fa.trc from NCS Expert, written 2026-11-29 15:29:58: E61, type NH52, 59 option codes (3 mapped).`
and list 43 expected modules. If it says `expectedModules … is empty` or `no fa.trc
(bad_request …)`, that client is running old code or an old config: restart it as above.

## Desk check (the day of the session, cable not in the car)

Each item lists the call and what it must show. Stop if any item fails.

1. `vm_health`: Mac and agent 0.14.0, policy version 7 on both, `EDIABAS interface: GATE:OBD`,
   `Telegram gate: XGate.ini Mode=enforce`, no BMW tool running.
2. No other way into the VM: sshd off. `~/m2/trip-d.sh check` reports this
   (`VM agent: … | ready`; it says NOT READY while sshd runs), or see `docs/at-the-car.md`.
3. `ediabas_module_check`: as under "Which client" (fa.trc read, 43 expected).
4. Pre-flight warm, file reads only:
   `node --import ./dev/ts-resolve.mjs dev/preflight-check.ts warm`. It must end with
   `would_latch 0`. (2026-12-04: `215 jobs: clear 28, not_checked 187, would_latch 0`.
   `not_checked` is sent as normal, with the agent's check and the gate still applying; see
   `docs/safety.md`, "Verdicts". The `describe-file … HTTP 404` lines are SGBDs that will not
   load at the desk without the module answering; `N62_TUE` is the known case.)
5. No earlier sweep in progress: `~/Library/Application Support/ediabas-bridge/sweep.json` is
   absent or `finished` (2026-12-04: absent). A sweep under 12 h old with the same list resumes.
6. Tests if anything changed since `cdaaf0e`: `cd mac-mcp && npm test && npm run test:dev`.

## At the car, ignition off

- Charger on for the whole session.
- VM started in UTM and logged in; cable plugged into the car and **ticked for the VM**.
- No BMW tool open in the VM (INPA, Tool32, NCS Expert, WinKFP, Coding Tool).
- "Is the BMW VM up?" → `vm_health` clean, no BMW tool running.
- No other bridge diagnostics until the session ends: one client at a time. On 2026-12-04 reads
  from another session started at 20:12, after the trip.

## Ignition on (note the time)

1. **`ediabas_vehicle_status`.** It starts the car session and loads EDIABAS (the first call takes
   about 10 s longer). Note the battery reading.
2. **`ediabas_sweep` with `details: true`.** Then call it again while it says to call again (budget,
   about 25 s per call), until `Sweep finished: every module on the list is done.` When
   done it prints the module check.
   - "a sweep call is still running": wait, then call again (not a retry of a failed read).
   - Low battery (below 11.8 V) or 10 minutes of car session: stop. Ignition off, and resume
     another day (a call within 12 h resumes) or after charging.
   - **Final stop** (`telegram_not_allowed`, `telegram_check_unavailable`, `ediabas_unavailable`,
     `cable_in_use`, `ediabas_request_lost`, `job_timeout`): **no `restart: true` at the car.**
     Ignition off and stop; the cause is looked at at the desk first.
   - A module marked `error` or `silent` is not retried.
3. **If the car session is under about 6 minutes:** `ediabas_census` (`IDENT` of every expected
   module; the first census, so it says "no earlier census stored"). Call it again until
   `Census finished`. Never while a sweep is running: the sweep must say it is done first.
   Otherwise leave the census for another day.
4. **Ignition off.** Note the time and the total. Unplug the cable from the car.

## Afterwards (desk, nothing sent to the car)

1. `ediabas_module_check`: expected and answering, silent, not read, unexpected. Compare with the
   43 above.
2. `ediabas_session_report` (with `save: true`): the full fault tables of the session.
3. `ediabas_fault_history`: each code against `fault-history-seed.json` (51 rows, 11/09–30/11)
   and the stored sessions: new, recurring, gone.
4. `ediabas_changes`: this session against the one before.
5. `XGate.log` for the session's window (`vm_logs_read`, `C:\EDIABAS\TRACE\XGate.log`, `grep`
   `verdict=[^a]|fwd=no|REFUS|LATCH` over the whole file in 64 KB parts, and the `LOCK`/`UNLOCK`
   lines for the window): it must hold nothing refused.
6. The census, if it ran: its table, and `Stored: …/census/<time>.json`.
7. Fill "Results" below, commit it on a branch, and open a PR.
8. Log the session in the "my e61" project (`e61-project-logging` skill: faults found, modules
   silent, what changed). Those docs are not reachable from Claude Code: ask Ryan to paste
   them, or do it from Claude Desktop.

## Results

| | |
|---|---|
| Date, client, ignition on/off, total | |
| Battery at start and lowest during the sweep | |
| Sweep calls, total read time, finished or stopped (why) | |
| Modules: answered / silent / error / not read, of 43 | |
| Silent modules (names) | |
| Faults: total, modules with faults, new since the seed | |
| Census: ran or not; modules answered | |
| `XGate.log`: anything refused | |
| Surprises | |

## Prompt for the session

Paste into the client that will run it (after its restart):

```
We're doing the first full sweep of my E61 today. The plan is docs/history/plans/2026-12-04-first-full-sweep.md
in ~/projects/bimmer-bridge: read it first, and the bimmer-bridge skill.

Start with the plan's "Desk check" section, one item at a time (I'm at the desk, cable not in the car), and tell
me if anything fails. Then guide me through "At the car" and "Ignition on" step by step: you run the bridge tools,
I do the car and the cable. Follow the plan's stop rules exactly: no retries, no restart: true at the car, a
final stop means ignition off. Keep track of the ignition time. Afterwards do the "Afterwards" section and fill
in the Results table.
```
