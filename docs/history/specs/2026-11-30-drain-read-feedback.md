# Drain-test read, 2026-11-30: feedback and our response

**Date:** 2026-11-30. **Input:** the feedback Claude Desktop wrote after the drain-test day-1 read
on the E61 (items A1–A10, C1–C4 below), the Mac's `audit.log` for the session, and the SGBD
files themselves (local copies of the VM's `C:\EDIABAS\ECU` in `~/ediabas-ecu/Ecu`, decoded
offline: no VM, no cable). Every claim was checked against the code or the files before a
decision. Versions in the session: Mac server and agent 0.9.1, policy v5 (sha `5b54901d7828`),
telegram rule v1 (`703efcbd63c0`). This work builds on **0.10.0** (merged, not yet installed in
the VM; its desk install is the owner's, plan `2026-11-29-safety-review-fixes.md` task 10).

## Intent

The car is in a multi-day drain test: F36 (PGS) is out and the owner reads the car once a day
to see whether the drain, the wake-ups and the clock resets stop. Each read should take one
short ignition-on spell, give a result Claude can compare with the day before without
rebuilding tables by hand, and not mislead (stale-looking mileage, "unknown" texts that look
like decoding errors, "retry" advice for a module that is unpowered on purpose).

**Goals:** the day-to-day comparison comes from the bridge's own views; nothing new is read
from the car that the playbook does not already read, apart from the info-memory details;
every label says what is known and what is inferred.

**Non-goals:** a car-specific tool or preset (option 1, declined by the owner, 2026-11-30); any
write, routine or control job; interpreting the readings (that stays with the user and the
`bmw-e61` skill).

**Anti-goals:** a view that hides fields it cannot place (every unplaced field still shows,
as the battery view's `other:` line does); a "new since last read" mark that is wrong because
a desk or test read overwrote the previous car read; a diff that claims a cause.

## What the session and the files established

| Fact | Evidence |
|---|---|
| Five calls in about 37 s, no latch: `vehicle_status`; `read_faults` (5 ECUs, details); `ediabas_jobs` (KGM blocks 1 and 3, `PM_INFO_1/2`, `STATUS_IBS_MESSWERTE`); `read_faults` `KGM_60`, `KOMB60` with info memory | `audit.log` 2026-11-30 18:22:34–18:23:12 |
| `KGM_60` has `IS_LESEN` (`$22 20 00`) and `IS_LESEN_DETAIL` (arg `F_CODE` or `F_POS`; sends `$22 20 00` then `$22 20 <pos>`: plain reads). Results as `FS_LESEN_DETAIL`: `F_HFK`, `F_UW_KM`, `F_UWi_*`. For 9445–9449 the conditions are "Zeit 2" (s, ×65536) and "Zeit 1" (s, ×524288); 944B/944C speed and Zeit 2 | `KGM_60.prg` job table, IUMWELTMATRIX |
| `KGM_60` IORTTEXTE: 9445 MPM RES SVA, 9446 MPM RES KLR, 9447 MPM RES WECK, 9448 MPM AUS CTR_CBR, 9449 MPM AUS KLR, 944A MPM AUS WECK, 944B/944C undervoltage <8 V / <7 V at KL30A/B. **944D, 944E, 9450 have no row**: the lookup falls to the default `0xFFFF` "unbekannter Fehlerort" | `KGM_60.prg` table IORTTEXTE (17 rows) |
| `KOMB60` has no `IS_*` job | `KOMB60.prg`, 128 jobs |
| KGM history: one `$22` read each (`EF E0`, `EF E1`, `EF E2`), no arguments. Block 1: 5 records, `STAT_VERURSACHER_n` = byte & 0x7F, **no table lookup**; km 1 km steps; relative time s. Block 2: 6 records, wake-up count, km, trip counts, relative time at start. Block 3: 26 records; CAN ID → `ZUORDNUNG_CAN_ID_SG` (DIAG_ID, SG_NAME; several rows can share a CAN ID, `STAT_WECKER_SG_ANZAHL`); km **8 km steps**; relative time s | `KGM_60.prg` code |
| "Relativzeit" is "Kombi Relativzeit", seconds; the SGBD says nothing of its origin, and no `KOMB60` job reads the current value | `KGM_60.prg`, `KOMB60.prg` |
| `N62_TUE` `FS_LESEN_DETAIL` (`$17`): `F_UW_KM` = 16-bit × 8 km (8 km steps). The job returns 1, 2 or 3 environment sets (by `F_HFK`: 1 → 1, 2 → 2, else 3), each with its own `F_UW_KM` and conditions. `FS_LESEN_LANG` (`$21 0A`, arg `FEHLERNR`) labels them "Ersterkennung", "zweite Erkennung", "aktuelle Erkennung" and has `F_KM_FIRST/NEXT/LAST` | `N62_TUE.prg` code |
| **The bridge prints only the first fault set of a detail** (`detailLines`: `sets.find(isFaultSet)`) | `mac-mcp/src/formatEdiabas.ts:67` |
| 204,624 km (8 km step) covers 204,624–204,631; `PM_INFO_1` 204,630 (10 km step) covers 204,630–204,639. They overlap: the stamp equals today's mileage within resolution. Not shown to be stale | arithmetic on the two encodings |
| `CAS.PRG` covers CAS1, CAS2, CAS2(PL2), CAS3 (rev 17.014). "CAS2.C05" is not an SGBD name (likely an NCS coding-data file) | `CAS.PRG` info |
| `CAS` remote reception, plain `$21` reads by name (not matched to INPA's script): `STATUS_FBD_FELDSTAERKE` (`21 5E`: source of the last key telegram, key id, field strength of the last telegram, min/max), `STATUS_FBD_TELEGRAMM` (`21 0C`: last FBD telegram, 20 bytes), `STATUS_ZVFH_RINGBUFFER` (`21 0B`: last 32 user actions), `STATUS_FBD_UBAT` (`21 5C`), `STATUS_HS_UBAT` (`21 5D`), `STATUS_SCHLUESSEL_BATTERIEZUSTAND` (`21 22`) | `CAS.PRG` |
| `CAS` `STATUS_FBD_DATEN` (`$21 50–59`) and `STATUS_HS_DATEN` (`$21 5A–5B`) are plain reads that return `SECRET_KEY_HIGH/LOW` and `RANDOM_FBD`: key secrets | `CAS.PRG` |
| `CAS` `STATUS_WUP` (`21 5F`, pinned) returns 3 raw bytes `WUP`, the "Wake-Up-Pattern" that `STEUERN_WUP` writes with `$3B 5F`: a stored setting, not a wake-up record. `STATUS_WAKEUP_HISTORY` is `$31 2A` (a routine) and was unsupported by this car's CAS (2026-11-23) | `CAS.PRG`; `battery-drain.md` |
| Current mileage per module: `KOMB60` `STATUS_GWSZ_ANZEIGE` (`21 0B`, `21 17`; dash), `N62_TUE` `PM_INFO_1` `STAT_KM_STAND_AKTUELL` (×10 km, DME scale), `CAS` `STATUS_FZG_ZUSTAND` `MILE_KM` (`22 10 15`). `KGM_60` has none | the three `.prg` files |
| 0.9.1 changed the policy's content (refused `IDENT_FUNKTIONAL`/`FS_LESEN_FUNKTIONAL` on the chassis SGBDs) and kept version 5; 0.10.0's skill changelog says so, `vm_health` does not | `d0e2a87`; `skills/bimmer-bridge/references/changelog.md` |
| The `IFH-0009` text names ignition off, not fitted, asleep, wrong SGBD; not unpowered | `mac-mcp/src/errors.ts:308` |

## Decisions, item by item

| Item | Decision | Why |
|---|---|---|
| A1 info-memory details | **Do.** With `details: true` and `includeInfoMemory`, `ediabas_read_faults` also runs `IS_LESEN_DETAIL` (`F_CODE` decimal, as for faults) for each info code, under the same cap (`MAX_DETAILS`, shared with fault details) and the same policy probe before anything is sent; printed under the info row like a fault detail. Say in the cookbook that `KGM_60`'s 30g-f records carry frequency and two timers, not necessarily a usable mileage. | Allowed already; one more plain read per code. |
| A2 KGM history view | **Do: a wake-up view** for `KGM_60` blocks 1, 2 and 3 (detected by result names, like the battery view). Block 3: one row per record (#, module name(s), diag id, CAN id, km on the dash scale in 8 km steps, relative time), then a count per module. Block 1: per record the causing address, named from block 3's own `SG_ID → SG_NAME` pairs when block 3 is in the same call ("name from block 3"), else the address alone. Block 2: one row per record. Relative time labelled "instrument cluster's seconds counter; origin not documented". Unplaced fields on an `other:` line. | Removes the hand-built table; no hard-coded address map. |
| A2/A8 "new since the last read" | **Do, on the Mac:** keep the last car read of each history-type job (`KGM_60` blocks 1–3, `N62_TUE` `PM_INFO_1/2`) in a small file, and mark rows that were not in it. Only a read that answered `OKAY` with data is stored; the file names the time of the previous read; `raw: true` ignores it. | The day-to-day comparison is the whole point of the drain test. |
| A3 DME detail mileage | **Fix the formatter:** print every environment set of a detail ("set 1 of 3", …) with its own mileage and conditions; label the mileage "module odometer, 8 km steps" when the SGBD's range is 0–524280. Do **not** call sets "first/last occurrence" in the tool (inferred from `FS_LESEN_LANG`); the cookbook says so with the evidence. Tell Desktop the stamp matches today's mileage within resolution. | The bug is real (sets 2–3 dropped); the staleness claim is not. |
| A4 old stored faults | **No change to `read_faults`.** "N mi ago" needs a mileage read per module on its own scale, i.e. more ignition time per call. The DME's current mileage is already in `PM_INFO_1`. `KOMB60` `STATUS_GWSZ_ANZEIGE` (dash) goes in the cookbook as a candidate, **not** in the playbook's batch: never described through the bridge, so it is described from the file first and added to the batch only once it shows allowed (a refusal must not stop the day's batch). *(Builder check; our call.)* | Keeps one read per question; no unscreened job in the routine. |
| A5 remote reception | **Document, don't run.** Cookbook: the candidate jobs above, labelled "matched by name, not from INPA's script; describe at the car before use"; `STATUS_WUP` is a stored setting (not a wake-up record). **Policy: deny `CAS` `STATUS_FBD_DATEN` and `STATUS_HS_DATEN`** (key secrets; no diagnostic use through the bridge) with policy cases. | Read-only and useful for #23, but unconfirmed. |
| A6 unpowered module | **Do:** `IFH-0009` text adds "the module is unpowered (fuse pulled or supply fault)". **No "expected silent" flag**: the skill says that when the user has said a module is unpowered, report the `IFH-0009` and do not ask for a retry. | Text, not state. |
| A7 unknown texts | **Do:** when an `F_ORT_TEXT` is the SGBD's default "unbekannter Fehlerort", print `(no text in <SGBD>.prg)` after it; the code is already shown. | Distinguishes the SGBD's gap from a decoding error. |
| A8 one-call drain check | **Declined (option 1); option 2 instead:** the views above plus the playbook's two parallel calls (`read_faults` with details and info memory; one `ediabas_jobs` batch), as Desktop ran them in 12 s. | Owner's choice, 2026-11-30. |
| A9 policy hash without a note | **Do:** `policy/policy.json` gains a `"revision"` line (date and one sentence of what changed in the content since the version was first released); `vm_health` prints it on the policy line. Existing content: "2026-11-29 (0.9.1): IDENT_FUNKTIONAL and FS_LESEN_FUNKTIONAL refused on the chassis SGBDs"; this release's A5 deny replaces it. | One line where it is read at the car. |
| A10 Mac asleep | **Do:** while a car session is open (the `CarSession` clock), the Mac server holds `caffeinate -i` (idle-sleep only), started at the session's first read and ended when the session ends (5 min with no read) or the server exits. Skill: "keep the Mac awake, on power, lid open, and the Claude app open before going to the car." | `-i` cannot stop lid-close sleep; the skill line covers it. |
| C1 battery-drain playbook | **Do:** the `KGM_60` info-memory read and its texts; the clock-reset explanation **as the owner's reference (SI B 62 02 10), attributed, not restated as fact**; the fuse-pull pattern as "seen on this car, 2026-11-29/30". The two-call order. | Evidence from the sessions; interpretation attributed. |
| C2 ecu-map / cookbook | **Do:** `KGM_60` has info memory, `KOMB60` none; `PGS_65_2` silent with F36 out (`IFH-0009`, expected); `PM_INFO_2`'s day history did not shift between 29/11 and 30/11 (only "now" did) — recorded as an observation, cause unknown. | Recorded facts. |
| C3 `bmw-e61` skill | **Out of scope:** private skill outside this repo; the forum notes it needs are in Desktop's files. Desktop updates it. | — |
| C4 remote/central locking playbook | **Do, small:** the read-only parts (CAS faults, the A5 candidates marked unconfirmed, block 3's CAS wake-ups), linked from the skill; the multimeter steps stay in `bmw-e61`. | Bridge side only. |

## Design notes for the builder

- **Info details (A1):** extend the existing details path in `mac-mcp/src/faults.ts` (the `FS_LESEN_DETAIL` probe and items) to `IS_LESEN_DETAIL` for info codes; the cap counts both kinds; the cap message names which were skipped. Info codes come from the `IS_LESEN` item's sets as fault codes do (`detailCodes`). **Order under the cap** *(our call)*: fault details first in report order, then info details, as today's order extends; the playbook reads `KGM_60` info memory in **its own** `read_faults` call (as Desktop did at 18:23:12), so its info details never compete with five ECUs' faults.
- **Detail sets (A3):** `detailLines` prints each set that carries `F_UW_KM` or `F_UWi_*`, numbered "set i of n"; set 1 keeps today's layout. Fixtures: a 3-set detail. **The "8 km steps" label** *(our call)*: the formatter cannot see a result's range at run time, and a describe would cost a read. A small table in the Mac, built from the offline decode, names the SGBDs whose `F_UW_KM` is ×8: `N62_TUE` (`FS_LESEN_DETAIL`) and `KGM_60` (`IS_LESEN_DETAIL` and `FS_LESEN_DETAIL` if it shares the routine; the builder checks with `dev/sgbd-sweep.ts`-style decoding of the local copies and lists only confirmed ones). Other SGBDs keep "module odometer" with no step size.
- **Wake-up view (A2):** a `formatHistory.ts` beside `formatBattery.ts`, dispatched in `formatJobResult` like `isBatteryResult`. Within one `ediabas_jobs` call, block 1 can use block 3's names only if the formatter sees the batch; if that is awkward, block 1 prints the address and the cookbook's address list (0x27 PGS, 0x72 KBM) stays the reference.
- **Previous-read store:** JSON at `~/Library/Application Support/ediabas-bridge/last-reads.json` (env override for tests, as `EDIABAS_AUDIT_LOG`), keyed `ECU:JOB`. *(Our calls, from the builder check:)*
  - **The comparison point is the last read from an earlier car session**, not the last read: each key holds `previous` (the newest read from before the current `CarSession`) and `current` (the newest read in it). When a read arrives in a new car session, `current` moves to `previous`. A re-run in the same session therefore still compares with yesterday.
  - Written only from a full car read: job status `OKAY`, records non-empty, **no `results` trim** (a trimmed read neither writes nor is marked; the view says "not compared: trimmed with results"). A `raw: true` read writes the store (its values are complete) but prints no marks. A read error never clears it.
  - KGM blocks: a row is "new" if its (relative time, CAN id / address, km) tuple was not in `previous`. `PM_INFO_1`'s 32 sleep cycles: how many cycles shifted in since `previous`, found by aligning the stored sequence. **`PM_INFO_2`: no mark**; the view prints the previous read's time and its "now" values beside today's, and nothing about the day history (it did not shift 29/11 → 30/11; cause unknown, C2).
- **Policy (A5, A9):** `deny.ecuJobs` entries for `STATUS_FBD_DATEN` and `STATUS_HS_DATEN` on **every SGBD in the VM's set that has them** (`CAS`, and `cas4`, `cas4_2`, `CAS_RR` if they do; the builder checks the local copies) and every group that resolves to one, *(our call)*; cases in `policy/policy-cases.json`; `"revision"` parsed by the agent and the Mac (both compare the whole file's hash already, so the field is informational). Version stays 5.
- **caffeinate (A10):** spawn `/usr/bin/caffeinate -i -w <server pid>`, kill on session end; injectable for tests; a missing binary logs once and carries on.
- Version **0.11.0**; Mac and agent together (policy file changes).

## Left to the builder

Names of new files and functions; how the "new" mark looks (one symbol plus a legend line);
fixture shapes (built from the decoded layouts above, scrubbed as the existing fixtures are).

## Open after this ships

- Which jobs INPA's RC screen calls (the owner can confirm by watching INPA with `ifh.trc`);
  until then A5's jobs are candidates.
- What the cluster's relative time counts from.
- `FS_LESEN_LANG` on `N62_TUE` (explicit first/last km) is not yet described through the
  policy; describe it before relying on it.
