# Open-faults tooling, 2026-12-01: feedback section C and our response

**Date:** 2026-12-01. **Input:** `bridge-feedback-2026-12-01.md` from Claude Desktop (desk review,
no car), section C (C1–C10) plus A1/A2 which C1 and C9 cover. Each claim was checked against
the code, the VM's `C:\ProgramData\EdiabasBridge` (read over `ssh ediabas-vm`, no EDIABAS) and
the local SGBD copies in `~/ediabas-ecu/Ecu` (decoded offline). Versions: agent 0.11.0 (policy v6
`6230bf2cddf9`, telegram rule v2 `5582f713aa89`); the Mac server Desktop runs reported 0.9.1.
This work is **0.12.0**.

## Intent

Desk work on the open faults (fault texts, finding the right job) should not need the car, and
each 2–3-day drain read should end with "what changed" printed by the bridge instead of rebuilt by
hand. Everything stays read-only: no clearing, coding, routines or actuator jobs, and nothing new
is sent to the car except the reads Claude already asks for (and `ediabas_watch`'s repeats of one
already-allowed job).

**Non-goals:** the native engine (tested in another session; its worktree is not touched here);
car-specific presets; interpreting readings (stays with the `bmw-e61` skill); B1 (`vm_logs_read`
export) and B2 (skill playbooks).

**Anti-goals:** a warning that names the wrong side to update; a "changed" line that claims a
cause; a hidden field; a watch that can outlast its cap or keep sending after an error; a mileage
printed on one scale without saying which.

## What the review established

| Fact | Evidence |
|---|---|
| A1: Desktop's server process was started 29/11 from `.worktrees/native-engine/mac-mcp/dist` (then 0.9.1, policy v5). That worktree is now built at 0.11.0 with the agent's policy and telegram hashes; the running process is stale | `claude_desktop_config.json`; worktree `VERSION`, `shasum` of both policy files |
| A1: both warnings always tell the user to update the **agent** | `mac-mcp/src/errors.ts` `UPDATE_HINT`; `format.ts` version line |
| A2: the NVE pin was removed on purpose: since 0.10.0 `NVE_65 STATUS_PAIRING` sends `31 FA`, which the gate refuses and latches on; the cookbook says the owner removes the pin. `config.json.pre-0.11` still had it; `config.json` (01/12 12:45, no `.bak` written, so not by `update.ps1`) does not. **Re-pinning it would latch the agent** | VM `config.json*`; `skills/bimmer-bridge/references/job-cookbook.md` (`STATUS_PAIRING`) |
| `update.ps1` already keeps `reviewedJobs` and checks the entry count after a merge | `vm-setup/update.ps1` ~340–496 |
| The agent reads tables from the `.prg` (`describe-file?table=…&filter=…`, ≤500 rows, no cable): enough for C2 on the Mac alone | `docs/api.md` describe-file |
| The file job list carries name + comment only; arguments and results come one job at a time. A search over result names needs the list to carry them (agent change) | `EdiabasService.DescribeListFromFile`; `SgbdJob` already parses `Arguments`/`Results` |
| "SINE" is `SINE_65.prg` (groups `D_SINE.grp`, `g_cansin.grp`); every other module in today's list has a `.prg` of its name | `~/ediabas-ecu/Ecu` |
| Mileage reads: `KOMB60 STATUS_GWSZ_ANZEIGE` → `STAT_GWSZ_ANZEIGE_WERT` (km, dash); `N62_TUE PM_INFO_1` `STAT_KM_STAND_AKTUELL` (×10 km, DME scale) | the two `.prg` files |
| Battery: `NVE_65 STATUS_BORDNETZSPANNUNG` → `STAT_BORDNETZSPANNUNG_WERT` (V, the configured voltage source); `N62_TUE STATUS_IBS_MESSWERTE` → `STAT_UBATT_IBS_WERT`, `STAT_IBATT_IBS_WERT`; `PM_INFO_2` → `STAT_Q_SOC_AKTUELL_WERT` | the `.prg` files |
| The car session clock and `last-reads.json` (KGM blocks, PM_INFO_1/2) exist; faults, info memory and IBS are not stored | `carSession.ts`, `historyStore.ts` |

## Decisions

| Item | Decision | Why |
|---|---|---|
| C1 warning text | Compare versions: when the agent is newer, the fix is the Mac (quit Claude with Cmd+Q and reopen; if the files on disk are old too, `dev/update-mac.sh`); when the Mac is newer, the agent's Update line. Same for the policy (`version` first, then the server versions when the versions match but the hashes differ). `vm_health` also says when the server files on disk are a different version from the running process ("quit and reopen Claude") | The A1 message pointed the wrong way |
| C1 one-step update | `dev/update-mac.sh`: `git pull --ff-only` (optional `--no-pull`), `npm ci`, typecheck, test, build in `mac-mcp/`, then prints the Desktop restart step and the `node …/dist/index.js` path Desktop must point at. It never edits Desktop's config | One command; the config stays the owner's |
| C2 | New tool `ediabas_fault_text`: `{ lookups: [{ ecu, codes[], info? }] }` (≤20 lookups, ≤50 codes each). Reads `FORTTEXTE` (`IORTTEXTE` with `info`) from the file: whole table once per SGBD, per-code filter only when the table is truncated. Codes matched numerically on the `ORT` column. Missing → `(no text in X.prg)`. A name that is a group or not found → up to 3 `.prg` candidates from `ediabas_list_ecus`' list, each labelled "candidate for <name>; the car picks the variant" | Offline, no cable; no hard-coded aliases |
| C3 | Agent 0.12.0: `describe-file` list takes `detail=true` → each job also carries `arguments` and `results` (name, type, comment). New Mac tool `ediabas_find_jobs` `{ ecus[1–10], terms[1–8], allowedOnly? }`: a job matches when any term (case-insensitive substring) is in its name, comment, an argument or a result (name or comment); ranked by terms matched. Prints per job: verdict (Mac policy + agent), arguments, the matching results, and "describe the job for what it sends". An older agent: names and comments only, with a line saying results were not searched | Search across files in one call; terms are German SGBD words, the tool description says so |
| C4 | `SnapshotStore`: every OKAY read from a car module during a car session (all ediabas tools, details included) saved per session in `<dataDir>/sessions/<session start>.json`, keyed `ECU:JOB[:args]`, last read wins. New tool `ediabas_changes` `{ session? }` (no car traffic) compares a session with the one before: faults new / gone / still (per ECU), info codes new / gone / frequency changed, KGM wake-up rows new (by module), sleep cycles new, SOC and IBS voltage delta, mileage (dash, and module scale per C6). Every line says which two reads it compares (times, local) | The drain-test question, from the bridge |
| C5 | New tool `ediabas_watch` `{ ecu, job, args?, results?, intervalSeconds 1–10 (default 2), durationSeconds 1–45 (default 30) }`: policy-checked once, then runs the job until the duration; prints the first read whole, then only changed fields with `+mm:ss` stamps; stops at the first error (latch, refusal, `cable_in_use`, any `[code]`) and says why. At most `ceil(duration/interval)` runs, never more than 45. Each run counts for the car session. Refuses the stored-history jobs (KGM blocks, `PM_INFO_1/2`: they change only between sessions); `STATUS_IBS_MESSWERTE` is allowed (current while modules go to sleep) | 45 s keeps the call inside Desktop's tool timeout; one error stops it |
| C6 | `config.local.json` `odometerOffsets`: `{ "N62_TUE": { "km": 7718, "note": "DME ~4,796 mi high" } }` (module minus dash, km). Every mileage from such an SGBD prints `dash 122,355 mi (module 127,151 mi; offset from config.local.json)`. When one batch has both the dash read and `PM_INFO_1`, the view prints the measured offset beside the configured one | Explicit and checkable; auto-calibration only reported, never applied |
| C7 | `config.local.json` `battery`: `{ "warnBelowVolts": 12.2, "ignitionOnAmps": 15 }` (both optional). `ediabas_vehicle_status` (and any job returning `STAT_BORDNETZSPANNUNG_WERT` or `STAT_UBATT_IBS_WERT`) under the limit prints `WARNING: battery <v> V (below 12.2 V): keep this read short; no charger at the car.` The car-session line adds `about N Ah at an assumed <a> A with the ignition on` when `ignitionOnAmps` is set | The estimate is labelled an assumption |
| C8 | `ediabas_session_report` `{ session?, save? }`: markdown of a session's snapshot (per ECU: faults with details, info memory; key readings; the C4 changes). `save: true` writes `<capturesDir>/bridge-session-<YYYY-MM-DD-HHmm>.md` (never overwrites; `-2`… suffix). `capturesDir` from `config.local.json`, default `<dataDir>/captures` | Pastes straight into the session notes |
| C9 | No agent change (A2 was deliberate). `vm_health` prints each pin with `config.local.json` `pinNotes` (`"NVE_65:STATUS_PAIRING": "NV camera pairing, #2"`); the `[approvals changed]` notice names entries **added** and **removed** since the last seen list, not only the new list. `update.ps1` prints the pins it kept | Says what changed; the owner owns the list |
| C10 | `config.local.json` `expectedSilent`: `[{ "ecu": "PGS_65_2", "reason": "F36 pulled for the drain test" }]`. An `IFH-0009` from such an ECU prints `not answering, as expected: <reason> (expectedSilent in config.local.json)` instead of the error hint; any other error prints as usual | Not reported as a fault; still visible |

`<dataDir>` is `~/Library/Application Support/ediabas-bridge` (where `last-reads.json` lives). A
server with `EDIABAS_AGENT_URL` set stores nothing unless `EDIABAS_DATA_DIR` is set, as
`EDIABAS_HISTORY_FILE` works today.
