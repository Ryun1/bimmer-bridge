# Whole-car sweep, fault history, expected modules — design, 2026-12-02

**Date:** 2026-12-02. **Base:** 0.12.0 (agent policy v6, telegram rule v2). **This work:** 0.13.0,
Mac server only (no agent, policy or telegram-rule change). Facts were checked against the code,
the local SGBD copies in `~/ediabas-ecu/Ecu` (decoded offline) and the owner's copy of NCS
Expert's `fa.trc` (`~/ediabas-ecu/fa.trc`, 2026-12-02).

## Intent

Three things the owner does by hand today, done by the bridge, read-only:

1. **Sweep (#4).** After the recall work, the thermostat job and the fault clear-down, read every
   module's fault memory one module at a time — never `FS_LESEN_FUNKTIONAL`, which latches the
   agent — inside a time limit, stopping when the battery voltage drops, and resuming where it
   stopped.
2. **Fault history (#5).** Per fault code, one timeline across car sessions ("9317: first seen …,
   then every read since, with counter, present/stored and dash miles"). It replaces the history
   kept by hand in the open-faults rows; those rows are imported once as a seed.
3. **Expected vs answering modules (#6).** Compare the options in the vehicle order with the
   modules that actually answer and flag what is missing. This is how the MPM (#26) and the
   hidden CD-changer code would have shown up at once.

**Goals:** one sweep that survives Desktop's per-call limit by being called again; a history that
says plainly when a code was absent from a read and when a module was not read at all; a module
check that names the option code behind each expectation.

**Non-goals:** clearing faults or any write; reading KGM LIN devices (LCPA #27) or the MPM
(`STATUS_MICROPOWERMODULE`) — see *Deferred*; decoding `C_FA_LESEN`'s binary vehicle order;
knowing what an option code means (the mapping is the owner's, in `config.local.json`);
interpreting faults (stays with the `bmw-e61` skill).

**Anti-goals** (a failure even if it works):
- a sweep that sends anything after a latch, a refusal, `cable_in_use` or a low-voltage stop;
- a sweep that runs past the car-session limit or past one call's time budget;
- a history row that reads as "cleared" or "gone" when the module simply was not read;
- an option code → module mapping built into the code, or guessed;
- resuming a sweep silently against a different module list than it started with;
- hand-kept seed rows that look like bridge reads.

## What the review established

| Fact | Evidence |
|---|---|
| `E60` `FS_LESEN_FUNKTIONAL` / `IDENT_FUNKTIONAL` are refused since 0.9.1 (the gate latches on EDIABAS's empty follow-up telegram); each module's own `FS_LESEN` reads the same | `docs/safety.md` rule 4; `docs/tools.md` |
| 43 modules answered `IDENT_FUNKTIONAL` on 2026-11-23 | `skills/bimmer-bridge/references/ecu-map.md` |
| A module that does not answer uses its whole job timeout; Desktop ends a tool call after about 45 s; the Mac's `ediabas_*` timeout is 75 s | `docs/at-the-car.md`; `docs/tools.md` |
| Every OKAY car read is already saved per car session in `<dataDir>/sessions/<start>.json`, keyed `ECU:JOB[:args]`, last read wins; `FS_LESEN_DETAIL` reads are saved with their `F_CODE` arg | `mac-mcp/src/snapshotStore.ts` (0.12.0) |
| A car session ends after 5 min without a car read; the "aim to finish within 10 min" line counts from the first read | `mac-mcp/src/carSession.ts` |
| Battery voltage fields: `STAT_BORDNETZSPANNUNG_WERT` (`NVE_65`, whole volts on this car: read `12` on 2026-11-23) and `STAT_UBATT_IBS_WERT` (`N62_TUE STATUS_IBS_MESSWERTE`) | `mac-mcp/src/batteryGuard.ts`; `docs/at-the-car.md` |
| `C:\NCSEXPER\WORK` is one of the agent's default `logRoots`, so `/logs/read` can read `fa.trc` today | `vm-agent/README.md` |
| `fa.trc` is one line, no terminator, 265 bytes: `E61_#0306&U6BA%0A43*NH52$205$217…$991-B090` — chassis `_`, time criterion `#`, paint `&`, upholstery `%`, type key `*`, 59 option codes `$`, E-word `-`. No VIN | `~/ediabas-ecu/fa.trc` |
| `C_FA_LESEN` returns up to 320 packed bytes (printed as hex); its format is not documented here | `CAS.PRG` job comment |
| `MPM_60` is an SGBD of its own (`mpm_60.prg`); it returned `IFH-0009` (no answer) twice in one 12-item batch that took 19 s in all, so a silent module can come back well inside 10 s | `docs/history/evals-2026-11-23.md`; `~/ediabas-ecu/Ecu` |
| The snapshot store saves only OKAY reads; failures are only in the audit log | `mac-mcp/src/snapshotStore.ts`; `mac-mcp/src/audit.ts` |
| KGM LIN reads (`READ_LCPA_IDENT`, `C_FG_LESEN_LCPA`) use KWP `$A6` LINGateway; `STATUS_MICROPOWERMODULE` uses `$30`. Neither is on the telegram list (`readServices` 12 13 17 18 19 1A 21 22 23 3E; exact `$30` entries for `NVE_65` and `IHKA60` only) and neither name is allowed by the job policy | `KGM_60.prg`; `policy/telegrams.json` |

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Three new Mac tools — `ediabas_sweep`, `ediabas_fault_history`, `ediabas_module_check` — sharing one module list (`fa.trc` + `config.local.json` `expectedModules`) | Same shape as 0.12.0; reuses the policy check, battery guard, car-session clock and snapshot store; no VM change. Three more tools to document |
| B | Extend existing tools (`ediabas_read_faults ecus: "all"`, a history mode on `ediabas_changes`, the check inside `ediabas_session_report`) | Fewer tools, but `read_faults` refuses the whole call if one ECU is refused; stopping and resuming part-way breaks that contract |
| C | Sweep loop inside the VM agent | One call, no 45 s limit, but needs an agent release and puts the voltage stop in the safety-critical side; A solves the limit by calling again |

Vehicle-order source, also decided with the owner: **`fa.trc`** (read through `/logs/read`) plus
an owner-kept option → module table, over decoding `C_FA_LESEN` bytes (undocumented format) or
comparing against a fixed baseline (misses anything that never answered).

History: **import the hand-kept rows once** as a seed file, over starting from 0.12.0 only.

## Shared: the module list

New `config.local.json` key (validated like the 0.12.0 keys; unknown sub-keys warned and ignored):

```json
"expectedModules": {
  "always":   ["KGM_60", "CAS", "KOMB60", "N62_TUE", "..."],
  "byOption": { "672": ["CDC_E65"], "609": ["CCC_60", "CCCA60"] },
  "note": "optional, 1–120 chars"
}
```

- Names are SGBD names as passed to `ecu` (upper-cased for matching); at most 80 names in all,
  at most 100 option keys. Option keys are the 3-character codes as `fa.trc` writes them
  (`672`, `8SA`), upper-cased. An unknown or empty key set means the module list is empty, and
  the sweep and check say so with the key to fill (`config_error`).
- **The list** = `always` ∪ every `byOption` entry whose option is in `fa.trc`. Each module
  remembers why it is expected (`always`, or `$672`).
- The values in the example are illustrative only; the shipped `config.local.example.json` has
  the key **empty**. The owner fills it (the `bmw-e61` skill can propose entries from
  `ecu-map.md`; the bridge never does).

`fa.trc` reading (`faTrc.ts`): `GET /logs/read` for `C:\NCSEXPER\WORK\fa.trc` (existing agent
route; the server already reads logs for `vm_logs_read`). Parse: chassis up to `_`, then
segments by the leading character `#` `&` `%` `*` `$` `-` (and `+`, kept raw if present); any
other text is reported as "unparsed: …", never dropped. The file's modified time comes from
`/logs` and is printed with every use (`fa.trc from NCS Expert, written 2026-11-29 14:02`). File
absent → the check prints "no fa.trc: load the car in NCS Expert first, then read again; only
`always` modules are expected" and carries on with `always` only.

## #4 `ediabas_sweep`

**Arguments:** `{ details?: boolean (default false), includeInfoMemory?: boolean (default false),
restart?: boolean, budgetSeconds?: 10–40 (default 35) }`.
*Changed in the final review:* `budgetSeconds` is 10–30 (default 25), counted from the start of the
call (`fa.trc` and preflight included), to leave room for a `job_timeout` plus the agent's cancel wait
under Claude Desktop's ~45 s.

**State:** `<dataDir>/sweep.json`: `{ startedAt, list: [{ ecu, why }], sessions: [car-session
starts the sweep read in], done: { ECU: { at, outcome: "read" | "silent" | "error" | "skipped",
code?, variant? } }, stopped?: { at, reason, final: boolean }, previousSilent: [ECU] }`.
Written after every module (temp file + rename, as the snapshot store does). No `dataDir` (a dev
server without `EDIABAS_DATA_DIR`) → `config_error`, nothing sent.

**One call:**
1. `/health` once and the policy check for every job the call may send (`FS_LESEN`, and
   `FS_LESEN_DETAIL` / `IS_LESEN` / `IS_LESEN_DETAIL` when asked) on every module still to do.
   A refused module is marked `error` with the refusal and skipped; it never stops the others
   (unlike `read_faults`) — the refusal is printed.
2. If `sweep.json` exists, is not `final`, started under 12 h ago and its `list` equals today's
   list: resume. (If `fa.trc` cannot be read on a resume, the stored list is used and a line
   says so; that is not a "different list".) If the list differs: refuse with `invalid_arguments`, printing what changed,
   until `restart: true`. If `final`, older than 12 h, or `restart: true`: start a new sweep.
   *Final review ruling:* a `final` stop whose reason is not `done` is refused (nothing sent, its
   reason and time quoted) until `restart: true`, as step 5 and the anti-goal say; a `done` sweep
   starts a new one.
3. **Voltage gate** before the first module and then after every 6 modules: one request,
   `N62_TUE` `STATUS_IBS_MESSWERTE`, field `STAT_UBATT_IBS_WERT` (the DME's battery sensor,
   decimal volts; owner's decision 2026-12-02, over `NVE_65`'s whole volts). Stop (not final)
   when it is below `battery.sweepStopBelowVolts`. If that key is not set, or the read fails or
   has no `STAT_UBATT_IBS_WERT`: refuse (first gate) or stop (later gates). Nothing more is sent
   after a stop. The reading is stored and shown like any read (the battery view applies).
   *Builder's call, recorded:* the sweep refuses to start (nothing sent) unless a car session
   is already running, i.e. a read from the car (normally `ediabas_vehicle_status`) succeeded in
   the last 5 min. A DME that does not answer can make EDIABAS send its fallback telegram, which
   the gate refuses and latches on (`N62_TUE` at the desk, 2026-11-29).
4. Modules in list order, but modules marked `silent` in an earlier sweep (from the last final
   `sweep.json`, kept as `previousSilent`) go last. `expectedSilent` modules are not sent:
   marked "skipped: <reason>". Per module: one `/ediabas/job` `FS_LESEN` with
   `timeoutSeconds: 10`; then, if asked, `IS_LESEN`, and the detail jobs for its codes (same
   rules and caps as `ediabas_read_faults` per ECU, reusing its code). Every read goes to the
   snapshot store and extends the car session, as any read does.
5. Before each module, stop when: the call has used `budgetSeconds` (or the next module's 10 s
   timeout would cross it) → "call again"; the car session is at 10 min → stop (not final;
   "ignition off; resume another day or after charging"); after any `telegram_not_allowed`,
   `telegram_check_unavailable`, `ediabas_unavailable`, `cable_in_use`, `ediabas_request_lost`,
   `job_timeout` → stop **final** (the sweep must be restarted after the cause is dealt with).
   `IFH-0009` (no answer) → mark `silent`, continue. Any other per-module error (including
   `not_run`) → mark `error`, continue. *Builder's call, recorded:* `job_timeout` stays final
   rather than "silent": after a timeout the agent cancels the job and, if it does not stop
   within 10 s, leaves EDIABAS alone until restarted; `IFH-0009` is known to arrive well inside
   10 s (`MPM_60`, 2026-11-23), so a dead module should be the silent path, not a timeout.
   The budget check runs before **every** request (`FS_LESEN`, `IS_LESEN`, each detail), each
   counted at its 10 s worst case; a module whose details do not fit is finished first only up
   to its `FS_LESEN`, and its details are listed as "not detailed (budget)".
6. When every module is done: mark `final`, print the module check (#6) for this sweep.

**Output (compact, one line per module):** `CAS: 2 faults (A0B4 present, A0C1 stored)` /
`CDC_E65: no faults` / `MPM_X: silent (no answer)` / `HUD_60: [ediabas_error] …`. Then
`Swept 18 of 43 (25 left). Stopped: time budget — call ediabas_sweep again.` (or the stop reason),
the battery reading(s) with times, and the car-session line. Full fault tables are in
`ediabas_session_report`; the per-module line says so once at the end.

New `battery` key: `sweepStopBelowVolts` (10–14), compared with `STAT_UBATT_IBS_WERT` only.
As with the 0.12.0 keys, `config.local.example.json` ships it empty and documents it; the owner's
`config.local.json` sets **11.8** (owner's decision, 2026-12-02: ignition on, engine off).

## #5 `ediabas_fault_history`

**Arguments:** `{ ecu?: string, code?: string (hex, e.g. "9317"), includeInfoMemory?: boolean }`
(at least one of `ecu` / `code`). Sends nothing to the car.

**Sources, oldest first:**
- **Seed** `<dataDir>/fault-history-seed.json`, written once from the open-faults rows:
  ```json
  { "version": 1, "source": "open-faults rows, my e61, imported 2026-12-02",
    "entries": [ { "ecu": "N62_TUE", "code": "9317", "date": "2026-11-23",
                   "state": "present", "frequency": 3, "dashMiles": 122355,
                   "note": "free text, ≤200 chars" } ] }
  ```
  `ecu`, `code`, `date` required; `state` one of `present` `stored` `absent` `cleared`; others
  optional. Invalid file → the history prints the bridge reads and a first line
  `seed file not used: <path>: <reason>`; never a crash, never half-used.
- **Bridge reads**: every session snapshot, one row per car session (a sweep spread over two
  days gives two rows). A read counts for an ECU when its stored `variant` is that ECU, or,
  with no variant recorded, when the name it was sent to is; so `ecu` may be an SGBD
  (`N62_TUE`) and a session that read it through its group (`D_MOTOR`) still counts. Codes are
  never merged across two different variants. For each session where the ECU's `FS_LESEN` (or
  `IS_LESEN` for info codes) read OKAY: the code is either **in memory** (present/stored from the
  summary, frequency, and from a `FS_LESEN_DETAIL` read of that code, if any, the dash miles
  and the counter) or **not in memory** ("not in memory at this read"). Sessions where the ECU
  was not read are not rows; a count line says `not read in N sessions (dates)`.

**Output per code:** header `N62_TUE 9317 — <text from the read, or ediabas_fault_text's file
text>`; then rows `date time | source (hand-kept / bridge session <start>) | state | frequency |
dash miles | note`. Miles: the detail's module km through `mileageText` with `odometerOffsets`
(as 0.12.0), shown as dash miles when an offset is configured, else labelled as the module's
scale. Seed rows are marked `hand-kept`. A row "not in memory" right after a row in memory gets
"(gone since <previous date>; cleared or self-healed — the read does not say which)". With `ecu`
and no `code`: every code that ever appeared on that ECU, one block each, newest activity first.

**The seed import itself** is a one-off task in the plan: Claude (with access to the open-faults
rows in the "my e61" docs project) writes the file, the owner reviews it before it is saved.

## #6 `ediabas_module_check`

**Arguments:** `{ session?: string }` (a session start as `ediabas_changes` takes it; default: the
current sweep if there is one, else the latest session). Sends nothing to the car (it reads
`fa.trc` through `/logs/read`).

**Answering** = a module with any OKAY read (matched on `ecu` or the reported `variant`) in
the chosen session, or — for the default, a sweep — in **any** of the sweep's `sessions`, or
`read` in `sweep.json`. **Silent** = `silent` in `sweep.json` only (snapshots hold no failures;
the audit log is not parsed). **Not read** = neither. With `session` given and no sweep in it,
"silent" is not reported, only answering / not read.

**Output:**
```
fa.trc from NCS Expert, written 2026-11-29 14:02: E61, type NH52, 59 option codes (14 mapped).
Expected and answering (38): ...
Expected but silent (2): CDC_E65 ($672), XYZ (always)
Expected, not read in this session (1): ...
Answering but not expected (2): HUD_60, NVC_65 — add an always or byOption entry
expectedSilent: PGS_65_2 (F36 pulled for the drain test)
Option codes with no byOption entry (45): 205 217 235 ...
```

## Deferred: KGM LIN devices and the KGM's MPM read

`MPM_60` itself is an ordinary module for the list: if the owner maps it (`always` or an option),
the sweep and the check report it answering or silent. What is deferred is reading the LCPA and
the MPM **through the KGM**: `READ_LCPA_IDENT` / `C_FG_LESEN_LCPA` (`$A6` LINGateway) and
`KGM_60 STATUS_MICROPOWERMODULE` (`$30`) need exact reviewed telegram entries and a job-policy change. The bytes are not known; the safe
way to learn them is at the car (the gate refuses before sending and logs the telegram; costs a
latch and an agent restart). That is the owner's reviewed policy change, written up separately,
not part of 0.13.0. `ediabas_module_check` prints one fixed line when `KGM_60` is expected:
`KGM LIN devices (LCPA) are not checked: their reads are not allowed yet.`

## Docs, skill, release

`docs/tools.md` (three rows, the new config keys, the sweep's stop rules), `docs/at-the-car.md`
(the sweep after the clear-down; `fa.trc` from NCS Expert first), `config.local.example.json`
(empty `expectedModules`, `battery.sweepStopBelowVolts` documented), `dev/serve.py` key list,
`skills/bimmer-bridge/SKILL.md` + `references/changelog.md` (when to use each; never
`FS_LESEN_FUNKTIONAL`), `server.ts` `INSTRUCTIONS` (one sentence), `VERSION` 0.13.0. Tests in
`mac-mcp/test` with vitest, using the replay agent and `~/ediabas-ecu/fa.trc` copied as a
fixture (no VIN in it).

## Left to the builder

File layout inside `mac-mcp/src`, how `read_faults`' per-ECU code is factored for reuse, exact
wording of lines not quoted above, test structure.
