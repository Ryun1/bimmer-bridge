# Job cookbook — jobs seen on a 2005 E61 550i

*Recorded on a 2005 E61 550i: other cars' ECUs and jobs differ, so check yours with
`ediabas_list_ecus` and `ediabas_describe`.*

**Status: jobs were first run on the car on 2026-11-23** (ignition on; fixtures `nve-faults` and
`battery`). Those are under "Entries (jobs run on the
car)" below, with the values and `durationMs` the agent returned. The lists after them are what
`ediabas_describe` returned at the desk on 2026-11-21/22, with the cable in the VM and not in
the car: job names, descriptions from the SGBD, and the bridge's policy verdict; they say which
jobs exist and which the bridge will run. Where a job was also described on its own, its
arguments and result names are listed as the SGBD declares them; no value or meaning of a result
is recorded unless a run on the car (the entries section) shows it. Do not fill them in from the
name or the description.

**Policy versions.** The job lists were first recorded under policy version 1 (2026-11-21/22).
Every verdict and count in this file was recorded again under **policy version 4** (agent and
Mac server 0.5.0) at the desk on 2026-11-22, cable in the VM and not in the car, with the five
pinned approvals listed below in place. The descriptions quoted did not change. If the policy
version in `bridge_health` is newer than 4, go by what `ediabas_describe` returns, not by these
tables.

This file holds only what a real session returned: jobs listed by `ediabas_describe`, and jobs
that a real session ran successfully on this car, with the arguments used and the result fields
that came back. Nothing from memory, forums or the web goes in: SGBDs differ between variants,
and a job name or result field remembered from another car can be wrong here. Use only jobs
`ediabas_describe` shows as runnable, and check one job's arguments and results with
`ediabas_describe` and `job` before running it.

Entries are added in the same commit as the recorded session they came from.

**Where the recorded results came from.** An entry's "fixture" names a recording of the session
that was in the repo as `dev/fixtures/<name>`. The fixtures were removed from the repo in 0.16.0
and are in git history only: fixture `battery` is at `87f25a3c^:dev/fixtures/battery`, and the
same for `nve-faults` and `no-car`.

## Entry format (for a job run on the car)

### `<ECU>` `<JOB>`
- **Purpose:** what it reads, in plain English.
- **Arguments:** exactly as passed (or none).
- **Result fields seen:** name, unit, example value, and what it meant.
- **Policy verdict:** the rule `ediabas_describe` showed (and review status).
- **Typical duration:** `durationMs` seen.
- **Confirmed:** date, session, fixture name.

## Entries (jobs run on the car)

All 2026-11-23, ignition on, cable in the car. Durations are the agent's `durationMs`.

### `E60` `IDENT_FUNKTIONAL`
- **Purpose:** identifies every module that answers on the diagnostic bus, in one call.
- **Arguments:** none (`FUNKTIONALE_ADRESSE` defaults to `ALL`). The whole-car jobs can run long: pass `timeoutSeconds` 60 (as the session did).
- **Result fields seen:** 44 sets: 43 modules, each with `ECU_ADR`, `ECU_GROBNAME`, `ECU_NAME`, `ECU_SGBD`, `ECU_GRUPPE`, `ID_SG_ADR`, `ID_BMW_NR`, `ID_HW_NR`, `ID_SW_NR_*`, `ID_DATUM*`, `ID_LIEF_*`, `SERIENNUMMER` and `JOB_STATUS`; plus one set with only `JOB_STATUS` and no module. The module list is in `ecu-map.md`. Not in the result: `MPM_60`, SINE (0x50).
- **Policy verdict:** refused (`ecu_restricted`) since 0.9.1, as is `FS_LESEN_FUNKTIONAL`: EDIABAS follows the request with an empty telegram, which the gate refuses as malformed and latched the agent of the time (at the car, 2026-11-29; today it would latch the bridge). Read each module with `ediabas_read_faults` instead. Allowed when this entry was recorded.
- **Typical duration:** 3925 ms.
- **Confirmed:** 2026-11-23, recording `0029`, fixture `battery`.

### `E60` `FS_LESEN_FUNKTIONAL`
- **Purpose:** fault codes from every module in one call, numbers only.
- **Arguments:** none (`FEHLER_GRUPPE` defaults to `AG`); `timeoutSeconds` 60 was passed.
- **Result fields seen:** 45 sets; 15 modules reported faults (`F_ANZ` above 0), 24 codes in all, as `F_ORTi_NR` / `F_ARTi_NR`. `VVT` (0x1B) and `VVT2` (0x1E) answered `ERROR_ECU_SERVICE_NOT_SUPPORTED`; SINE (0x50) answered with one code but is not in `IDENT_FUNKTIONAL`. The code texts come from each module's own `FS_LESEN`.
- **Typical duration:** 3964 ms.
- **Confirmed:** 2026-11-23, recording `0031`, fixture `battery`.

### `D_MOTOR` `IDENT`
- **Purpose:** identification of the engine control; resolves the group to its SGBD.
- **Arguments:** none.
- **Result fields seen:** `variant` `N62_TUE`; `ID_BMW_NR`, `ID_HW_NR`, `ID_SW_NR_*`, `ID_DATUM*`, `ID_LIEF_TEXT`.
- **Typical duration:** 253 ms. **Confirmed:** recording `0024`.

### `D_MOTOR` `FS_LESEN` (through `ediabas_read_faults`)
- **Purpose:** engine fault memory.
- **Result fields seen:** two codes: `2EF4` (`F_ORT_TEXT` `CDKTHM - Kennfeldthermostat, Mechanik`, present and stored) and `2DED` (`CDKPMRUHV - Powermanagement, Ruhestromüberwachung`, symptom `Ruhestromverletzung`, stored, not present now). The environment data for `2DED` was read on 2026-11-29 (`FS_LESEN_DETAIL`, below).
- **Typical duration:** 670 ms. **Confirmed:** recording `0027`.

### `KGM_60` `STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1`, `_2`, `_3`
- **Purpose:** the gateway's history memory: wake-up and trip records.
- **Arguments:** none.
- **Result fields seen:**
  - `BLOCK_1`: `STAT_DATENSATZ_n`, `STAT_VERURSACHER_n` (and `_HEX_n`), `STAT_KM_STAND_WERT_n` / `_EINH_n` (km), `STAT_RELATIVZEIT_WERT_n` / `_EINH_n` (seconds), n = 1..5.
  - `BLOCK_2`: `STAT_GESAMTE_KM_WERT_n`, `STAT_ANZAHL_FAHRTEN_0_5_KM_n`, `_5_20_KM_n`, `_20_100_KM_n`, `_UEBER_100_KM_n`, `STAT_ANZAHL_FAHRTEN_WECKER_n`, `STAT_RELATIVZEIT_BEGINN_WERT_n`, n = 0..5. The trip counts are counts, not distances.
  - `BLOCK_3`: `STAT_WECKER_SG_ID_n`, `STAT_WECKER_CAN_ID_n` (and `_HEX`), `STAT_WECKER_SG_ID_HEX`, `STAT_WECKER_SG_NAME`, `STAT_WECKER_SG_ANZAHL`, `STAT_KM_STAND_*`, `STAT_RELATIVZEIT_*`. A long list (about 26 entries each).
  - `STAT_VERURSACHER_n` and `STAT_WECKER_SG_ID_n` are module addresses (decimal): 39 = 0x27 = PGS by `IDENT_FUNKTIONAL`; 114 = 0x72 = KBM (`ECU_ADR` 72 in `IDENT_FUNKTIONAL`).
- **Typical duration:** 829, 883, 1501 ms. **Confirmed:** recording `0016`. Long results: use the tool's `results` option to trim.

### `IHKA60` `STATUS_VERBRAUCHERREDUZIERUNG`
- **Result fields seen:** `STAT_ZAEHLER_*_WERT` with `_EINH` `min` (counters such as `HHS_AUS`, `GEBL_AUS`, `STANDVERBRAUCHER`; the unit is declared in the result).
- **Typical duration:** 661 ms. **Confirmed:** recording `0016`.

### `KOMB60` `STATUS_KL30_H_ZAEHLER`
- **Result fields seen:** `STAT_KL30_H_ZAEHLER_WERT` with `_EINH` `h`: a counter in hours (one value seen: 175755).
- **Typical duration:** 589 ms. **Confirmed:** recording `0016`.

### `CAS` `STATUS_WUP`, `STATUS_PA_WUP`
- **Result fields seen:** `STATUS_WUP` gave `WUP` (a hex string); `STATUS_PA_WUP` gave `WAKEUP_PATTERN` (a hex string). Both `OKAY`. What the bits mean is not recorded.
- **Typical duration:** 1864 ms, 2171 ms. **Confirmed:** recording `0016`.
- **Not supported on this CAS:** `STATUS_WAKEUP_HISTORY`, `STATUS_KLEMMENVERHINDERER`, `STATUS_KL15_ABSCHALTUNG` each answered `ERROR_ECU_SUBFUNCTION_NOT_SUPPORTED__INVALID_FORMAT` (a negative response from the module, not a bridge fault). Their owner approvals were removed from the VM's `reviewedJobs` on 2026-11-23, and so was the `MPM_60` approval (`MPM_60` did not answer: `IFH-0009`, both items). The three flagged jobs are refused with `job_needs_review` again (since policy version 7 `STATUS_WAKEUP_HISTORY` and `STATUS_KL15_ABSCHALTUNG` are refused by name: they send `$31`); `STATUS_WUP` and `MPM_60` `STATUS_AD_WERTE_LESEN` match no screen term under version 4 and run without an approval.

### `NVE_65` `STATUS_BORDNETZSPANNUNG`, `FS_LESEN`, `IS_LESEN`
- **`STATUS_BORDNETZSPANNUNG`:** `STAT_BORDNETZSPANNUNG_WERT` 12 with `_EINH` `Volt` on 2026-11-23, 581 ms (recording `0022`). At the car on 2026-11-29 it read 12.4: 0.1 V steps and tracked the car's voltage (see "At the car, 2026-11-29").
- **`FS_LESEN`:** one set with `F_VERSION` 2 and no `F_ORT_NR`: fault memory empty (404 ms in `0014`, 80 ms in `0020`).
- **`IS_LESEN`:** the same shape: info memory empty (24 ms, `0014`).
- **Confirmed:** 2026-11-23, fixture `nve-faults`.

### At the car, 2026-11-29 (bridge 0.9.0)

- **`FS_LESEN_DETAIL` / `ediabas_read_faults` `details: true`:** worked on `N62_TUE`,
  `PGS_65_2`, `KGM_60`, `KOMB60`, `ACC2` and `PDC_65_2` (14 faults, every detail `OKAY`).
  `F_CODE` takes the decimal of the code: `N62_TUE` `2DED` as `11757`.
- **Fault mileage is each module's own odometer** (0.9.1 prints "logged at (module odometer)").
  `N62_TUE` and `PGS_65_2` count on the DME's scale: 204,630 km (127,151 mi) on 2026-11-29,
  about 4,796 mi above the dash. `KGM_60`, `KOMB60`, `ACC2`, `PDC_65_2` and `KBM_60` use the dash
  scale (122,355 mi). Say which scale a fault's mileage is on before comparing two.
- **Battery jobs on `N62_TUE`:** `STATUS_SYSTEMCHECK_PM_INFO_1`, `_PM_INFO_2`,
  `STATUS_IBS_MESSWERTE`, `STATUS_UBATT` and `STATUS_BATTERIEINTEGRATOR` ran (verdict: read).
- **After a battery registration (Tool32, 2026-11-29):** the 32-sleep-cycle record and the IBS
  counters survive; SOH, the charge counters and the band histograms reset. `PM_INFO_1`'s five
  `STAT_BATTERIETAUSCH_*` fields: before, raw `4E90 4E12 4E11 4C6F 0179` (201,120 / 199,860 /
  199,850 / 195,670 / 3,770 km); 35 min later, no registration, the last read `017A` (3,780 km);
  after registering, `4FEF 4E90 4E12 4E11 0000`: the new mileage pushed in front, 195,670
  dropped, the fifth went to 0. So the DME keeps four registrations, and
  `STAT_BATTERIETAUSCH_FUENFTLETZTER_WERT` is not one: it counts up and resets to 0 on
  registration; what it counts is not known. The 0.9.1 battery view labels it so.
- **Voltage:** `TMODE` `LESE_SPANNUNG_KL30` read `E02E0000` (12.000 V) with the car at 11.6, 12.4
  and 12.5 V and with no car: it never tracks the car. The car's voltage came from `NVE_65`
  `STATUS_BORDNETZSPANNUNG` (0.1 V steps) and `N62_TUE` `STATUS_IBS_MESSWERTE` / `STATUS_UBATT`.
- **Single `FS_LESEN`** on `AFS_90`, `DXC8_P`, `EHC_E65` and `SZL_60` answered under the gate with
  no latch.

### Drain-test read, 2026-11-30 (bridge 0.9.1; the files decoded at the desk afterwards)

What the day-1 read on the E61 showed (five calls in about 37 s, no latch: `vehicle_status`;
`read_faults` on five modules with details; one `ediabas_jobs` with the `KGM_60` blocks 1 and 3,
`PM_INFO_1/2` and `STATUS_IBS_MESSWERTE`; `read_faults` `KGM_60` and `KOMB60` with info memory),
and what the SGBD files say about it. The files are local copies of the VM's `C:\EDIABAS\ECU`,
decoded offline: no VM, no cable. Where a line says "inferred", no car result shows it.

**`KGM_60` info memory** (`IS_LESEN`, `$22 20 00`; `IS_LESEN_DETAIL` with `F_CODE` or `F_POS`, which
sends `$22 20 00` then `$22 20 <pos>`: plain reads). `ediabas_read_faults` with `details: true` and
`includeInfoMemory` runs `IS_LESEN_DETAIL` for each info code (decimal `F_CODE`, as for faults).
- Results come as `FS_LESEN_DETAIL`: `F_HFK`, `F_UW_KM`, `F_UWi_*`. The info records carry a
  frequency and two timers ("Zeit 1", "Zeit 2"), not necessarily a usable mileage.
- Conditions for 9445 to 9449: "Zeit 2" (s, x65536) and "Zeit 1" (s, x524288); for 944B and 944C:
  speed and "Zeit 2".
- Fault location texts (table `IORTTEXTE`, 17 rows): 9445 MPM RES SVA, 9446 MPM RES KLR, 9447 MPM RES
  WECK, 9448 MPM AUS CTR_CBR, 9449 MPM AUS KLR, 944A MPM AUS WECK, 944B undervoltage under 8 V at
  KL30A/B, 944C undervoltage under 7 V at KL30A/B. **944D, 944E and 9450 have no row**: the lookup
  falls to the default "unbekannter Fehlerort" (code `0xFFFF`), and the bridge prints
  `(no text in KGM_60.prg)` after it. That is the file's gap, not a decoding error.
- `KOMB60` has no `IS_*` job (128 jobs), so its info memory cannot be read.

**`KGM_60` history blocks** (`STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1/_2/_3`: one `$22` read each, `EF E0`,
`EF E1`, `EF E2`, no arguments). From the SGBD's code:
- Block 1: 5 records. `STAT_VERURSACHER_n` is the byte and 0x7F, with **no table lookup**: an address,
  not a name. km in 1 km steps; relative time in seconds.
- Block 2: 6 records (0 to 5): wake-up count, km, trip counts, relative time at the start. Record 0 is
  the open period: its counts grow during the day, so it shows as new on most reads.
- Block 3: 26 records. A CAN id maps through `ZUORDNUNG_CAN_ID_SG` (`DIAG_ID`, `SG_NAME`); several rows
  can share a CAN id (`STAT_WECKER_SG_ANZAHL`). km in **8 km steps**; relative time in seconds.
- "Relativzeit" is the instrument cluster's seconds counter ("Kombi Relativzeit"). The SGBD does not
  say what it counts from, and no `KOMB60` job reads its current value.
- The bridge's views (`ediabas_job` and `ediabas_jobs`) print these as tables and mark rows not in the
  read from the last earlier visit (at least 6 h before); block 1 takes names from block 3 when both are in the call.
  Addresses still in `ecu-map.md` (0x27 PGS, 0x72 KBM).

**`N62_TUE` fault details** (`FS_LESEN_DETAIL`, `$17`): `F_UW_KM` is a 16-bit value x 8 km (8 km steps). The
job returns 1, 2 or 3 environment sets by `F_HFK` (1 gives 1, 2 gives 2, else 3), each with its own
`F_UW_KM` and conditions. Before 0.11.0 the bridge printed only the first set; it now prints each ("set i
of n"). `FS_LESEN_LANG` (`$21 0A`, argument `FEHLERNR`) labels them "Ersterkennung", "zweite Erkennung"
and "aktuelle Erkennung" and has `F_KM_FIRST`, `F_KM_NEXT`, `F_KM_LAST`. **Not yet described through the
policy**: describe it before relying on it. That set 1 is the first occurrence is **inferred** from
those labels; the bridge does not say so.
- The DME's stamp matches today's mileage within resolution, not stale: 204,624 km (8 km step) covers
  204,624 to 204,631, and `PM_INFO_1` at 204,630 (10 km step) covers 204,630 to 204,639. They overlap.
  Both are on the DME's own scale (about 4,800 mi above the dash, above).
- Current mileage per module: `KOMB60` `STATUS_GWSZ_ANZEIGE` (`21 0B`, `21 17`; dash scale),
  `N62_TUE` `PM_INFO_1` `STAT_KM_STAND_AKTUELL` (x10 km, DME scale), `CAS` `STATUS_FZG_ZUSTAND`
  `MILE_KM` (`22 10 15`; describe first, not run through the bridge). `KGM_60` has none.
- `KOMB60` `STATUS_GWSZ_ANZEIGE` is a **candidate** for the dash mileage: never described through the
  bridge, so `ediabas_describe` it from the file first and add it to a batch only once it shows
  allowed (a refusal must not stop the day's batch). `STATUS_ABSOLUTER_GWSZ` sends `$23`, not what its
  comment says.
- `PM_INFO_2`'s day history did not shift between 29/11 and 30/11: only "now" changed. Recorded as
  an observation; the cause is not known.

**`CAS` remote reception** (SGBD `CAS.PRG` covers CAS1, CAS2, CAS2(PL2), CAS3; rev 17.014). Plain `$21`
reads **matched by name, not from INPA's script; describe at the car before use**:
`STATUS_FBD_FELDSTAERKE` (`21 5E`: source of the last key telegram, key id, field strength of the
last telegram, min/max), `STATUS_ZVFH_RINGBUFFER` (`21 0B`: last 32 user actions; results
`BUFFER_POINTER` (1 byte, "points at the next entry to be written") and `ZVFH_RINGBUFFER` (64 bytes,
32 entries of 2 bytes "in coded form"); no table in `CAS.PRG` decodes the entries and they carry no
time; the bridge lists them newest first and compares with the last stored read; see
`playbooks/wake-cause.md`), `STATUS_FBD_UBAT`
(`21 5C`), `STATUS_HS_UBAT` (`21 5D`), `STATUS_SCHLUESSEL_BATTERIEZUSTAND` (`21 22`). `STATUS_FBD_UBAT`
and `STATUS_FBD_FELDSTAERKE` ran on 2026-12-02 (below); the others have not been run.
See `playbooks/remote-locking.md`.
- `STATUS_FBD_TELEGRAMM` (`21 0C`: last FBD telegram, 20 bytes) is **refused by the policy (deny
  substring TELEGR); not available through the bridge**. It is not a candidate; do not look for another way.
- `STATUS_WUP` (`21 5F`, pinned) returns 3 raw bytes `WUP`, the "Wake-Up-Pattern" that `STEUERN_WUP` writes
  with `$3B 5F`: a **stored setting**, not a wake-up record. `STATUS_WAKEUP_HISTORY` is `$31 2A` (a routine),
  was unsupported by this car's CAS (2026-11-23), and is refused by name since policy version 7.
- **Refused since policy version 6: `STATUS_FBD_DATEN` (`$21 50` to `59`) and `STATUS_HS_DATEN` (`$21 5A`,
  `5B`).** They are plain reads that return `SECRET_KEY_HIGH/LOW` and `RANDOM_FBD`: key secrets, no
  diagnostic use through the bridge. The deny list covers `CAS`, `CAS_RR` and the groups `D_CAS`,
  `D_0040`, `D_CAN`, `D_CAN2`, `D_EXX`, `D_RLS`, `D_0032`, `D_FDM` and `D_MOST` (`job_not_allowed`). Do not
  look for another way.

### CAS and KGM, 2026-12-02 read and 2026-12-03 rulings (bridge 0.14.0, policy version 7)

**The CAS "needs review" jobs and the jobs that would latch.** What each job's code sends is the
bridge's analyser reading `CAS.prg` (`ediabas_describe CAS job=…`, from the file, 2026-12-03;
nothing sent). A refusal prints the reason shown here.

| Job | Sends (from its code) | Ruling | Reason |
|---|---|---|---|
| `STATUS_WAKEUP_HISTORY` | `$31 2A` (start routine, "history trace of the LPM application") | refused (`deny.ecuJob`) | the gate refuses `$31` on the CAS and would latch the bridge; unsupported by this CAS anyway (2026-11-23) |
| `STATUS_KL15_ABSCHALTUNG` | `$31` (local identifier `2C` per its description) | refused | `$31`: would latch |
| `STATUS_CC_DATEN_ARG` | `$31` | refused | `$31`: would latch |
| `STATUS_FNDCOM_FUNKTION` | `$31` | refused | `$31`: would latch |
| `STATUS_CAS_DIAGNOSE` | `$30 01 01` (input/output control, report current state) | refused | see below |
| `STATUS_KLEMMENVERHINDERER` | `$21` (read; local identifier `A0` per its description) | needs review (stays) | a plain read; "Einschalten"/"Ausschalten" in its description match the screen. The owner may pin it |
| `STATUS_ELV_HISTORY_AUS_BUFFER` | `$21` (read; the description also names `$7E` and "ReadWriteDataByLocalIdentifier", but the code shows only `$21`) | needs review (stays) | a read by its code; the description's wording matches the screen. The owner may pin it |
| `STATUS_RDL` | `$22` (read) | needs review (stays) | a read by its code. Its description also names `$31 StartRoutineByLocalIdentifier $29` for the entry's date and time, which the analyser did not find sent; if the car's CAS did send it, the gate would refuse it and latch. Do not pin yet (below) |
| `STATUS_RDU` | `$22` (read) | needs review (stays) | as `STATUS_RDL` (its description names `$31 $27`) |

Nothing is pinned automatically. If the owner chooses to pin `STATUS_KLEMMENVERHINDERER` or
`STATUS_ELV_HISTORY_AUS_BUFFER`, the line `ediabas_describe CAS job=<JOB>` printed on 2026-12-03 is
below. **Check the hash `ediabas_describe` prints today** and use that one: a changed description
gives a different hash, and an old pin approves nothing.

```
CAS:STATUS_KLEMMENVERHINDERER@25403a239cb1
CAS:STATUS_ELV_HISTORY_AUS_BUFFER@529758fed593
```

`STATUS_RDL` and `STATUS_RDU`: do not pin yet: their SGBD descriptions mention a $31 date/time routine that the code analyser does not find; until that is explained, the pre-flight's clear verdict for them is not trusted.

**Why `STATUS_CAS_DIAGNOSE` is refused although `$30 01 01` reads.** `ediabas_describe` showed it
runnable (`allow.pattern`) with `! sends $30 … : more than a read`. `$30` is input/output control;
with `01` ("report current state") it is read-like by content. But the telegram rule allows `$30`
only as reviewed exact telegrams, for `NVE_65` (address `57`), `IHKA60` (`78`) and the DME (`12`), and none for
the CAS (address `40`). Sent, the gate would refuse it and the bridge would latch. So it is
refused by name, the same decision as `STATUS_WAKEUP_HISTORY`; the telegram
rule is unchanged. Since 0.14.0 the MCP server's pre-flight would also stop it before sending
(`[job_would_latch]`).

**`N62_TUE` `STATUS_MESSWERTE_OEL`, the oil values.** Read from the file on 2026-12-24; INPA sent the same
`$30` request at the car on 2026-12-26, and the DME answered. Not yet run by the bridge, so record here what
the first run returns.
- It sends `$22 40 00` for the short- and long-term mean level (`STAT_OELNIV_KURZMITTEL_WERT`,
  `STAT_OELNIV_LANGMITTEL_WERT`, mm), then `$30 0E 01` for the sensor's own level
  (`STAT_OELNIV_SENSOR_WERT`, mm), temperature (`STAT_OELTEMP_SENSOR_WERT`, °C) and permittivity
  (`STAT_OELPERM_SENSOR_WERT`, no unit). `30 0E 01` to the DME is a reviewed exact telegram; a bridge
  older than that refuses the job (`ediabas_describe` says `would be refused before sending`).
- Until a run has been compared with INPA's Oil values page (skill `bmw-standard-tools`,
  `references/inpa-screens.md`), give the readings as they are and say they are not yet checked. The
  permittivity is a raw electrical value: not a verdict on the oil.
- `STATUS_MESSWERTE` sends the first request alone. It names no oil result, but by the file's `BETRIEBSWTAB`
  its raw reply, `_TEL_ANTWORT`, holds the two means at bytes 45 and 46, counted from the reply's `62`,
  × 0.29296875 mm (not confirmed at the car).

**`N62_TUE` `STATUS_L_SONDE_H`, `STATUS_L_SONDE_2_H` and `IDENT_IBS`.** Read from the file on 2026-12-24; INPA
sent the two `$30` requests at the car on 2026-12-26, and the DME answered. Not yet run by the bridge, so record
here what the first run returns.
- The rear O2 sensor voltages (after the catalytic converter), bank 1 (`STAT_L_SONDE_H_WERT`) and bank 2
  (`STAT_L_SONDE_2_H_WERT`), each with its unit in `…_EINH`. They send `$30 48 01` and `$30 45 01`, reviewed exact
  telegrams to the DME; a bridge older than that refuses the jobs. One reading is a moment, not a verdict on a
  catalytic converter.
- `IDENT_IBS`: the battery sensor's part number (`ID_BMW_NR`), serial number (`SERIENNUMMER`), hardware (`HW_REF`)
  and program versions (`ZIF_PROGRAMMSTAND`, `ZIF_STATUS`). It sends `$22 40 21`. A bridge older than that answers
  `[job_not_allowed]`.

**Key material: refused.** `STATUS_EWS4_SK`, `STATUS_ISN`, `STATUS_SCHLUESSEL_DATEN`,
`STATUS_MECHANISCHER_SCHLUESSELCODE`, `STATUS_TRANSPONDER_PAGE` and `STATUS_XTRSP_TEST_DATA` return
secret keys, the ISN, the mechanical key code or raw transponder data (the audit, with one result
line each, is in the repo's `docs/safety.md`). `STATUS_TRSP_DATEN`, `STATUS_SET_PAGE_TRSP`,
`STATUS_EWS` and `STATUS_FBD_PERSONALISIERUNG` return status only and stay runnable. Never suggest
another way to read the refused ones.

**`CAS` `STATUS_FBD_UBAT`** (`21 5C`), run 2026-12-02 (`OKAY`): `FBD01` … `FBD10`, each
`FBDnn_UBAT_STAT_CNTR` ("Zähler der LOW-/OK-Batteriestatusmeldungen", 0 to 7) and
`FBDnn_UBAT_STAT_FLAG` ("0=Batteriespannung OK 1=Unterspannung sicher erkannt"). Read: **key 3**
counter 5, flag 1 (= "Unterspannung sicher erkannt"); every other key 0 and 0. What it means:
key 3's remote reported a low battery, and the CAS latched the undervoltage flag for it. In the
same read `STATUS_AKTUELL_SCHLUESSEL` gave `KEY_NUMBER` 3 (the key in the lock); that the two
use the same numbering is likely but not stated in the SGBD. `STATUS_SCHLUESSEL_FREI_GESPERRT`
gave `KEY1` … `KEY10` all 0 ("0=freigeschaltet,1=gesperrt": every key enabled). Since 0.14.0 the
bridge prints these meanings beside the values and groups the ten slots as one table.

**`KGM_60` `STATUS_LADERAUMABDECKUNG`** ("Status der Laderaumabdeckung", the load-cover status)
is a runnable read (2026-12-03, from the file; not run on the car). It is the read for the
load cover (LCPA) question beside the vehicle order: `fa.trc` lists `$322` (Comfort Access) and no
option code in it is obviously the load cover. The vehicle order (`fa.trc`, the same order as the
dealer's FA) says what was **ordered**: "not in the vehicle order" means not ordered, not "not
fitted". Describe the job before the first run.

**`KGM_60` info 944D, list vs detail (2026-12-02).** `IS_LESEN` gave `F_VORHANDEN_NR` 32 ("bisher
nicht aufgetreten", status byte `00`); `IS_LESEN_DETAIL` for the same code gave 33 ("nicht
vorhanden, aber bereits gespeichert", byte `21`, `F_HFK` 26). The module itself sent both;
since 0.14.0 the list line carries `(the detail read says: …)`. Neither is wrong.

### For the next session
- `KOMB60` `STATUS_KLEMMENSPANNUNG`: confirm its resolution (declared int, `_EINH` normally mV).
- `D_SINE` `IDENT`: which variant answers (SINE, address 0x50, answers `FS_LESEN_FUNKTIONAL` only; `SINE_65` is in the VM).
- `PGS_65_2` (0x27, Comfort Access): `FS_LESEN_DETAIL` for `A0B7`, `IS_LESEN`, `STATUS_PGS_WUP` and `STATUS_TAGE_WUP` per handle (described at the desk: "Desk, 2026-11-23" below). `FS_LESEN_DETAIL` ran on 2026-11-29 (decimal `F_CODE`, above); the rest not yet.
- Ignition-off vehicle status with the cable in the car (not recorded yet).

## Seen in `ediabas_describe` (not yet run)

Descriptions are quoted as returned. Where the SGBD's description runs to several lines, the
first line is quoted and the KWP2000 service line, if any, follows after " — ". Text marked
*(gloss)* is an English translation added here, not part of what the tool returned.

### `NVE_65` — night vision

`ediabas_describe` on 2026-11-21: `variant` `NVE_65`, 59 jobs, about 15 s with comments
(`durationMs` 14745). Cable in the VM, not in the car. Under policy version 4 (2026-11-22,
`durationMs` 16545): 22 allowed, 21 runnable; the one change is `STATUS_PAIRING`, below.

**Allowed by the policy** (all runnable under version 4 except `STATUS_PAIRING`: flagged for review and approved by the owner on 2026-11-23; since 0.10.0 its telegram `31 FA` is not on the telegram list, so the gate refuses it and the bridge latches: do not run it. Since policy version 7 it is refused by name (`deny.ecuJob`), pinned or not):

| Job | Rule (review) | Description as returned | *(gloss)* |
|---|---|---|---|
| `INFO` | `allow.global` | `Information SGBD` | information about the SGBD file |
| `IDENT` | `allow.global` | `Identdaten` — `KWP2000: $1A ReadECUIdentification` | identification data |
| `FS_LESEN` | `allow.global` | `Fehlerspeicher lesen (alle Fehler / Ort und Art)` — `KWP2000: $18 ReadDiagnosticTroubleCodesByStatus` | read fault memory (all faults / location and type) |
| `FS_LESEN_DETAIL` | `allow.global` | `Fehlerspeicher lesen (ein Fehler / alle Details)` — `KWP2000: $17 ReadStatusOfDiagnosticTroubleCodes` | read fault memory (one fault / all details) |
| `IS_LESEN` | `allow.global` | `Infospeicher lesen (alle Info-Meldungen / Ort und Art)` — `KWP2000: $22 ReadDataByCommonIdentifier` | read info memory (all info messages / location and type) |
| `IS_LESEN_DETAIL` | `allow.global` | `Infospeicher lesen (alle Info-Meldungen / Ort und Art)` — `KWP2000: $22 ReadDataByCommonIdentifier` | same first line as `IS_LESEN`; the rest of its description names `$2001 - $20FF dtcShadowMemoryEntry` |
| `PRUEFSTEMPEL_LESEN` | `allow.global` | `Auslesen des Pruefstempels` — `KWP2000: $22 ReadDataByCommonIdentifier` | read the test stamp |
| `C_FG_LESEN` | `allow.global` | `Fahrgestellnummer lesen` — `KWP2000: $1A ReadECUIdentification` | read the VIN. Its result is the car's VIN: never write it into a file here or quote it beyond what the user asks for |
| `SERIENNUMMER_LESEN` | `allow.global` | `Hersteller Seriennummer lesen` — `KWP2000: $1A ReadECUIdentification` | read the manufacturer's serial number |
| `ZIF_LESEN` | `allow.global` | `Auslesen des Zulieferinfofeldes` — `KWP2000: $22   ReadDataByCommonIdentifier` | read the supplier info field |
| `ZIF_BACKUP_LESEN` | `allow.global` | `Auslesen des Backups des Zulieferinfofeldes` | read the backup of the supplier info field |
| `PHYSIKALISCHE_HW_NR_LESEN` | `allow.global` | `Auslesen der physikalischen Hardwarenummer` — `KWP2000: $1A ReadECUIdentification` | read the physical hardware number |
| `HARDWARE_REFERENZ_LESEN` | `allow.global` | `Auslesen der Hardware Referenz` — `KWP2000: $22   ReadDataByCommonIdentifier` | read the hardware reference |
| `DATEN_REFERENZ_LESEN` | `allow.global` | `Auslesen der Daten Referenz` — `KWP2000: $22   ReadDataByCommonIdentifier` | read the data reference |
| `AIF_LESEN` | `allow.global` | `Auslesen des Anwender Informations Feldes` — `KWP 2000: $23 ReadMemoryByAddress` | read the user information field |
| `STATUS_TASTER` | `allow.pattern` (review passed) | `Die Spannung (mV) und wird dezimal ausgegeben` (more lines below) | button status; the voltage is given in mV, in decimal |
| `STATUS_KLEMMEN` | `allow.pattern` (review passed) | `read clamp status` | (already English) |
| `STATUS_BORDNETZSPANNUNG` | `allow.pattern` (review passed) | `Bordnetzspannung in Volt` | on-board supply voltage in volts |
| `STATUS_ENERGIESPARMODUS` | `allow.pattern` (review passed) | `read out status of energy saving mode` | (already English) |
| `STATUS_PAIRING` | `allow.pattern` under version 4; **`deny.ecuJob` since version 7** (**do not run it since 0.10.0**: its telegram `31 FA` is not on the telegram list, so the gate refuses it and the bridge latches; the owner removes the pin `NVE_65:STATUS_PAIRING@f62e5f225aaf`, approved 2026-11-23, from `reviewedJobs` so the job policy refuses it first (`job_needs_review`); flagged under version 4 because `schaltet`, in `freigeschaltet`, matches the screen) | `Gibt den Pairing-Status aus zwischen ECU und CAM` (more lines below) | gives the pairing status between the ECU and the camera |
| `STATUS_NIVI` | `allow.pattern` (review passed) | `Liest den Status von NIVI` | reads the night-vision status |
| `STATUS_FSC_LESEN` | `allow.pattern` (review passed) | `gibt den detaillierten Status des Freischaltcodes aus` | gives the detailed status of the enabling code (FSC) |

The SGBD's own value tables for two of these, as returned (the SGBD's description, not a
reading from the car):

`STATUS_TASTER`:
```
Die Spannung (mV) und wird dezimal ausgegeben
Taster-Status
0 : 2,53V - 0,20V  =>  Taster gedrueckt
1 : 4,20V - 2,96V  =>  Taster nicht gedrueckt
2 : > 4,20V Taster nicht angeschlossen
3 : 4,96V - 2,53V  =>  nicht definiert
4 : <0,20V  =>  Kurzschluss
```
*(gloss)* 0 button pressed; 1 button not pressed; 2 button not connected; 3 not defined;
4 short circuit.

`STATUS_PAIRING`:
```
Gibt den Pairing-Status aus zwischen ECU und CAM
00  (0x00) -> Pairing erfolgreich (NIVI Kamera ist freigeschaltet für dieses Fahrzeug)
254 (0xFE) -> Pairing nicht erfolgt (NIVI Kamera ist NICHT freigeschaltet für dieses Fahrzeug)
```
*(gloss)* 0 pairing succeeded (the night-vision camera is enabled for this car); 254 pairing
not done (the camera is NOT enabled for this car).

The description of `STATUS_FSC_LESEN` also says, as returned: `für die einfache Überprüfung
des FSC-Status` / `den Job 'Status Pairing'verwenden` — *(gloss)* for a simple check of the FSC
status, use the `STATUS_PAIRING` job.

**Notable refused jobs** (the bridge will not run these; do not look for another way):

| Job | Rule | Description as returned (first line) | *(gloss)* |
|---|---|---|---|
| `FS_LOESCHEN` | `deny.substring:LOESCH` | `Fehlerspeicher loeschen` | clear fault memory |
| `IS_LOESCHEN` | `deny.substring:LOESCH` | `Infospeicher loeschen` | clear info memory |
| `STEUERN_TASTER` | `deny.substring:STEUER` | `Simuliert den NIVI-Taster (Entspricht einem Tasterdruck fuer eine Sekunde)` | simulates the night-vision button. Its description also warns, as returned: `WICHTIG: Nach der Aktivierung ist der reale NIVI-Taster wirkungslos bis ein Steuergerät-Reset durchgeführt wird` *(gloss: after activation the real button does nothing until the ECU is reset)* |
| `STEUERGERAETE_RESET` | `deny.substring:STEUER` | `Steuergeraete reset ausloesen` | trigger an ECU reset |
| `SLEEP_MODE` | `deny.substring:SLEEP` | `SG in Sleep-Mode versetzen` | put the ECU into sleep mode |
| `ENERGIESPARMODE` | `default_deny` | `Einstellen des Energiesparmodes` | set the energy-saving mode (the read is `STATUS_ENERGIESPARMODUS`, above) |
| `DIAGNOSE_MODE` | `default_deny` | `SG in bestimmten Diagnosemode bringen` | put the ECU into a given diagnostic mode |
| `SPEICHER_LESEN` | `deny.token:SPEICHER` | `Auslesen des Steuergeraete-Speichers` | read the ECU's memory by address |
| `C_C_LESEN` | `default_deny` | `Codierdaten lesen` | read coding data (not on the allowed list) |
| `C_FG_SCHREIBEN`, `C_C_SCHREIBEN`, `PRUEFSTEMPEL_SCHREIBEN`, `SPEICHER_SCHREIBEN`, `AIF_SCHREIBEN` | `deny.substring:SCHREIB` | e.g. `Fahrgestellnummer schreiben`, `Codierdaten schreiben` | writes |
| `FLASH_*` (for example `FLASH_LOESCHEN`, `FLASH_SCHREIBEN`, `FLASH_ZEITEN_LESEN`) | `deny.substring:FLASH` (or `LOESCH` / `SCHREIB`) | e.g. `Flash loeschen` | flashing, refused even where the name says `LESEN` |

The other refused jobs on `NVE_65` are the remaining coding jobs (`C_*`; only `C_FG_LESEN` is
runnable), authentication (`AUTHENTISIERUNG_*`) and
session-control jobs; `ediabas_describe` shows each with its rule.

### `TMODE` — the diagnostic interface, not a car module

`ediabas_describe` on 2026-11-21: `variant` `TMODE`, 25 jobs (`durationMs` 1521); the same five
runnable under policy version 4 (2026-11-22, `durationMs` 891). `TMODE`
loads with no cable connected at all. It is a restricted ECU in the policy: only the jobs on
its own list run (`allow.ecu`); everything else is `ecu_restricted` or denied by name.

**Runnable (allowed by the policy):**

| Job | Rule (review) | Description as returned | *(gloss)* |
|---|---|---|---|
| `INFO` | `allow.ecu` | `Information SGBD` | information about the SGBD file |
| `LESE_INTERFACE_TYP` | `allow.ecu` | `Dieser Job stellt den Interfacetyp fest` | determines the interface type |
| `LESE_INTERFACE_VERSION` | `allow.ecu` | `Dieser Job liest die Versionsnummer des Interface` | reads the interface's version number |
| `LESE_SPANNUNG_KL30` | `allow.ecu` | `Dieser Job stellt die Batteriespannung fest` | determines the battery voltage |
| `LESE_SPANNUNG_KL15` | `allow.ecu` | `Dieser Job stellt die Spannung an der Zuendung fest` | determines the voltage at the ignition |

None of these has been run, with or without the car; what they return is not recorded. The
refused `TMODE` jobs include every `SETZE_*` job (`deny.substring:SETZE`), the telegram jobs
`SENDE_TELEGRAMM`, `SENDE_TELEGR_WIEDERHOLT` and `HOLE_ANTWORT_TELEGR`
(`deny.substring:TELEGR`), and `REICHE_AN_INTERFACE_DURCH`, `INITIALISIERUNG` and the
remaining jobs (`ecu_restricted`).

### `UTILITY` — a utility SGBD, not a car module

`ediabas_describe` on 2026-11-22 (policy version 4, cable in the VM, not in the car): 10 jobs,
3 runnable. `ediabas_vehicle_status` sends the two `STATUS_` jobs. Run with no car on 2026-11-22 and with the car on 2026-11-23 (below).

| Job | Verdict | Description as returned | Results declared | *(gloss)* |
|---|---|---|---|---|
| `INFO` | runnable | `Information SGBD` | not described on its own | information about the SGBD file |
| `STATUS_UBATT` | runnable | `Auslesen der Spannungsversorgung` | `JOB_STATUS` (string, `OKAY, wenn fehlerfrei`), `STAT_UBATT` (int, no unit declared) | read the supply voltage |
| `STATUS_ZUENDUNG` | runnable | `Auslesen der Klemme 15` | `JOB_STATUS` (string, `"OKAY","ERROR_UBATT"`), `STAT_ZUENDUNG` (int) | read terminal 15 (ignition) |

Refused: `INITIALISIERUNG`, `ABS_RELAIS`, `INTERFACE`, `TIME_AND_DATE`, `OGW_CAN_TEST`
(`ecu_restricted`), `IF_RESET` (`deny.substring:RESET`), `PARALLELE_CODIERUNG_EIN`
(`deny.substring:CODIER`). What `STAT_UBATT` and `STAT_ZUENDUNG` mean as numbers (units,
values for on and off) is not declared; the values seen are below.

**Run at the car, ignition on, 2026-11-23** (recording `0022`, fixture `nve-faults`):
`STAT_ZUENDUNG=1`; `TMODE` `LESE_SPANNUNG_KL15` `E02E0000`. With no car (below): 0 and `00000000`.
**Ignition off with the cable in the car is not recorded yet.** `STAT_UBATT` (1) and the KL30
reading (`E02E0000`) were identical with and without the car: cable-side values. On 2026-11-29
KL30 read `E02E0000` (12.000 V) with the car at 11.6, 12.4 and 12.5 V: it never tracks the car.

**Run with no car connected** (rehearsal 2026-11-22, cable in the VM, not in the car; fixture
`no-car`): `STATUS_ZUENDUNG` gave `STAT_ZUENDUNG=0`, `STATUS_UBATT` gave
`STAT_UBATT=1`, both `JOB_STATUS` `OKAY`. `TMODE` `LESE_SPANNUNG_KL30` gave `SPANNUNG`
`E02E0000` (12000 read little-endian) and `LESE_SPANNUNG_KL15` `00000000`, with no job status.
So `STAT_UBATT` and the KL30 reading come from the cable, not the car: they say nothing about
whether the car is awake or the battery's charge. Only a module's reading (a voltage source,
e.g. `NVE_65` `STATUS_BORDNETZSPANNUNG`) shows the car answered. In the same batch,
`NVE_65` `STATUS_BORDNETZSPANNUNG` gave `ediabas_error` 13 `IFH-0003`, as did every other job on a
real SGBD or group file (`E60`, `CAS`, `D_MOTOR`, `NVE_65` `FS_LESEN`).

### Whole-car and vehicle-order jobs (described 2026-11-22, not yet run)

Each described on its own with `ediabas_describe` and `job`, policy version 4, cable in the VM
and not in the car. All runnable then; the two `E60` jobs are refused since 0.9.1 (see the
`IDENT_FUNKTIONAL` entry above). The result names are as the SGBD declares them.

| ECU | Job | Description (first line) | Arguments | Results declared |
|---|---|---|---|---|
| `E60` | `IDENT_FUNKTIONAL` | `Identdaten` — `KWP2000: $1A ReadECUIdentification` | `FUNKTIONALE_ADRESSE` (string, default `ALL`); `GRUPPENDATEI` (string, optional, not with `FUNKTIONALE_ADRESSE`) | per module: `ECU_ADR`, `ECU_GROBNAME`, `ID_SG_ADR`, `ECU_NAME`, `ECU_SGBD`, `ECU_GRUPPE`, `ID_BMW_NR`, `ID_HW_NR`, `ID_COD_INDEX`, `ID_DIAG_INDEX`, `ID_VAR_INDEX`, `ID_DATUM*`, `ID_LIEF_NR`, `ID_LIEF_TEXT`, `ID_SW_NR_MCV/FSV/OSV/RES`, `SERIENNUMMER`; plus `JOB_STATUS` |
| `E60` | `FS_LESEN_FUNKTIONAL` | `Fehlerspeicher lesen (alle Fehler / Ort und Art)` — `KWP2000: $18 ReadDiagnosticTroubleCodesByStatus` | `FUNKTIONALE_ADRESSE` (default `ALL`); `FEHLER_GRUPPE` (default `AG`, all fault groups) | per module: `ECU_ADR`, `ECU_GROBNAME`, `ID_SG_ADR`, `F_ANZ`, then `F_ORTi_NR` (fault code) and `F_ARTi_NR` (fault type) for i = 1..`F_ANZ`; plus `JOB_STATUS` |
| `CAS` | `C_FA_LESEN` | `Dieser Job liest den Fahrzeugauftrag` — `$22 ReadDataByCommonIdentifier $3F00 - $3F13` | none | `FAHRZEUGAUFTRAG` (string, up to 320 bytes), `SPEICHER_STATUS` (`BELEGT` / `UNBELEGT`), `JOB_STATUS` |
| `LM_60` | `C_FA_LESEN` | `Fahrzeugauftrag lesen` — `$22 ReadDataByCommonIdentifier $3F00 - $3F7F` | none | `FAHRZEUGAUFTRAG`, `SPEICHER_STATUS`, `JOB_STATUS` |
| `NVE_65` | `FS_LESEN` | `Fehlerspeicher lesen (alle Fehler / Ort und Art)` | none | `F_VERSION`, `F_HEX_CODE`, `F_ORT_NR`, `F_ORT_TEXT`, `F_SYMPTOM_NR/TEXT`, `F_READY_NR/TEXT`, `F_VORHANDEN_NR/TEXT`, `F_WARNUNG_NR/TEXT`, `JOB_STATUS` |

`FS_LESEN_FUNKTIONAL` declares fault codes and types as numbers only, with no text result:
the texts come from each module's own `FS_LESEN` (through `ediabas_read_faults`). `IDENT_FUNKTIONAL`'s
`SERIENNUMMER` and `C_FA_LESEN`'s `FAHRZEUGAUFTRAG` identify the car: check both by hand
before a recording is shared.
With `vehicleOrder.ecu` in the bridge's settings naming the module (`CAS` on the E61), a `C_FA_LESEN`
read on it through `ediabas_job` or `ediabas_jobs` is decoded by the engine with BMW's offline
`FA` `FA_STREAM2STRUCT` and the decoded order kept for `ediabas_module_check`, the sweep and the
census (`Vehicle order stored: …`, or why not); a fresh `ediabas_sweep` or `ediabas_census` sends
this read first, once. The stream itself is never stored or shown by that line. Do not call the
decoder yourself, and do not retry a `Vehicle order not stored` or `not refreshed` line.

`D_MOTOR` (the engine group) could not be described at the desk: `ediabas_describe` with
`job` `IDENT` gave `ediabas_error` 13 `IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED`
(2026-11-22). A group file picks its variant by asking the module, so it needs the car.

## Battery-drain related jobs (desk, 2026-11-21/22, not yet run)

The job lists below were read with the cable in the VM and **not plugged into the car**; the
files are not known to be fitted to this car (see `ecu-map.md`). The single jobs were then
described one at a time with `ediabas_describe` and `job` on 2026-11-22. None has been run.

Only the jobs described one at a time are listed. For any other job on these files use
`ediabas_describe` with a `filter` (a job-name substring such as `STATUS_` or `KL30`).

Full job lists, **policy version 4**, 2026-11-22 (agent 0.5.0, with the five pinned approvals
below). "Runnable" counts jobs that passed the screen and approved ones; "not checked" means the
60 s describe limit ran out before their descriptions were read, so their verdict is unknown
until they are described one at a time. The version 1 counts of 2026-11-21 are in this file's
git history.

| File | Jobs | Allowed | Runnable | Needs review | Not checked | Full describe (`durationMs`) |
|---|---|---|---|---|---|---|
| `E60` | 26 | 3 (`INFO`, `IDENT_FUNKTIONAL`, `FS_LESEN_FUNKTIONAL`; only `INFO` since 0.9.1) | 3 | 0 | 0 | 3074 |
| `CAS` | 150 | 63 | 39 (2 of them approved) | 4 | 20 | 60226 (the limit) |
| `MPM_60` | 57 | 21 | 19 (1 approved) | 2 | 0 | 14980 |
| `KOMB60` | 128 | 37 | 37 | 0 | 0 | 58268 |
| `KBM_60` | 79 | 24 | 22 | 2 | 0 | 25499 |
| `LM_60` | 134 | 38 | 36 | 2 | 0 | 60036 |
| `sgm_60_2` (variant `SGM_60_2`) | 80 | 24 | 24 | 0 | 0 | 35216 |
| `IHKA60` | 119 | 33 | 29 | 4 | 0 | 55740 |
| `CCC_60` | 87 | 30 | 29 | 1 | 0 | 31766 |
| `MASK60` | 91 | 25 | 24 | 1 | 0 | 33885 |
| `DSC_60` | 95 | 21 | 21 | 0 | 0 | 39944 |
| `EKPM60_2` | 62 | 22 | 22 | 0 | 0 | 18032 |

`CAS` with filter `STATUS` (54 jobs, `durationMs` 60082, the limit): 47 allowed, 30 runnable
(2 approved), 6 needs review, 11 not checked, 7 refused by name. Its full list reached the limit
with 20 jobs not checked, among them `STATUS_WAKEUP_HISTORY`, `STATUS_WUP` and `STATUS_PA_WUP`;
described one at a time (below) all three are runnable.

**Needs review under policy version 4**, with the screen term each description matched (found by
checking the recorded description against `policy/policy.json` the way the screen does: the
ignored words `beschreibung` and `umsetzer` replaced by a space, then each term looked for
anywhere, ignoring case; an empty or label-only description needs review too). The `CAS` rows
combine the full list (4) and the `STATUS` filter (6): `STATUS_RDL`, `STATUS_RDU` and
`STATUS_THS_HANDSENDER1` were not checked in the full list.

| File | Job | Matched |
|---|---|---|
| `NVE_65` | `STATUS_PAIRING` | `schaltet` (in `freigeschaltet`); approved by the owner on 2026-11-23; do not run it since 0.10.0: its telegram `31 FA` is not on the telegram list, so the gate refuses it and the bridge latches; the owner removes the pin from `reviewedJobs` so the job policy refuses it first (`job_needs_review`) |
| `CAS` | `STATUS_CC_DATEN_ARG`, `STATUS_FNDCOM_FUNKTION`, `STATUS_RDL`, `STATUS_RDU` | `start` |
| `CAS` | `STATUS_ELV_HISTORY_AUS_BUFFER` | `write` |
| `CAS` | `STATUS_MECHANISCHER_SCHLUESSELCODE`, `STATUS_THS_HANDSENDER1` | no description |
| `MPM_60` | `STATUS_CAN_INPUT_LESEN`, `STATUS_ECUHWVERSION_LESEN` | no description |
| `KBM_60` | `STATUS_CFL_150N`, `STATUS_DENORM_REASON` | `start` (`StartRoutineByLID`) |
| `LM_60` | `STATUS_XENON_AL_EINSCHALTVERSUCHE` | `einschalt` |
| `LM_60` | `STATUS_LAMPEN_KURZSCHLUSS_COUNTER_MAX` | no description |
| `IHKA60` | `STATUS_BEDIENTEIL` | `einstell` |
| `IHKA60` | `STATUS_IO` | `ansteuer` |
| `IHKA60` | `STATUS_CAR_KEY_EINSTELLUNGEN` | `program` |
| `IHKA60` | `STATUS_VERDAMPF_MIN_ANHEBUNG` | `schreib` |
| `CCC_60` | `STATUS_FREISCHALTUNG` | `start` |
| `MASK60` | `STATUS_FLOTTENMODUS` | `aktivier` |

These are what the screen flags, not a judgement that the jobs write anything: the owner decides,
and the safe default is to skip them.

Below, "Description as returned" quotes the first line and the service line (`KWP2000: ...`),
if any, after " — "; tabs in the SGBD's text are shown as one space. "In the job list" is what
the full list showed for the same job. Every job here takes no arguments (`arguments` was
empty for all of them). Result names are listed as declared, in the SGBD's order.

**How the screen got here.** Version 2 (agent 0.2.2) made the screen ignore the words
"Beschreibung" and "Umsetzer" before matching, so the label "Jobbeschreibung:" no longer flags a
job by itself; version 3 added more terms, and version 4 added switching and triggering terms
(`schaltet`, `einschalt`, `ausschalt`, `umschalt`, `ausloes`, `auslös`, `trigger`, `oeffnen`,
`öffnen`). That is why some jobs flagged under version 1 pass now, and why `NVE_65`
`STATUS_PAIRING` and `LM_60` `STATUS_XENON_AL_EINSCHALTVERSUCHE` are flagged under version 4.

**Approved by the owner on 2026-11-22, pinned the same day for 0.5.0; the three `CAS` approvals and the `MPM_60` one removed from the VM's `reviewedJobs` on 2026-11-23 (see the `CAS` entry above); `STATUS_WUP` stays pinned.** What follows describes the state while they were pinned. Five jobs below (`CAS`
`STATUS_WAKEUP_HISTORY`, `STATUS_KLEMMENVERHINDERER`, `STATUS_KL15_ABSCHALTUNG`, `STATUS_WUP`;
`MPM_60` `STATUS_AD_WERTE_LESEN`), flagged when they were first described, are listed in
`reviewedJobs` in the VM's `C:\ProgramData\EdiabasBridge\config.json` as pinned
`ECU:JOB@<hash>` lines, and `ediabas_describe` of each returns review `reviewed` under policy
version 4: the bridge on that VM runs them. A pin holds only while the job's description stays
the same. The approval lives only in that config (today the engine's `config.json`), not in the repo;
after a fresh install the list is empty and they are refused again until the owner adds them back. Under policy version 4
the screen still flags three of them; `STATUS_WUP` and `STATUS_AD_WERTE_LESEN` match no term
now and would run without the approval.

**Flagged by the screen, approved by the owner.** Without the pinned approval the bridge would
refuse these (`job_needs_review`). The trigger is a screen term from `policy/policy.json`
`descriptionScreen.terms` found in the description (case-insensitive, anywhere in a word).

### `CAS`

Single-job describes under policy version 4 took 5.0–7.4 s each (`durationMs` 4961–7379).

| Job | Rule (review) | Description as returned | In the full job list (version 4) | Screen terms matched (version 4) |
|---|---|---|---|---|
| `STATUS_PA_WUP` | `allow.pattern` (review passed) | `Lesen des PA Wakeup Pattern` | no description, `not_checked` | none (runnable) |
| `STATUS_WAKEUP_HISTORY` | `allow.pattern` (**reviewed**: approved) | `Jobbeschreibung: This Job reads the history trace of the LPM application` — `KWP2000: $31 Start Routine By Local Identifier` | no description, `not_checked` | `start` (in `Start Routine`) |
| `STATUS_KLEMMENVERHINDERER` | `allow.pattern` (**reviewed**: approved) | `Jobbeschreibung: Der Job dient zum Auslesen der internen Verhinderungsgründe` — `KWP2000: $21 ReadDataByLocalIdentifier` | same description, reviewed | `einschalt`, `ausschalt` (in `Einschalten`, `Ausschalten`; version 4 terms) |
| `STATUS_KL15_ABSCHALTUNG` | `allow.pattern` (**reviewed**: approved) | `Jobbeschreibung: Status verschiedener Abschaltverhinderer` — `KWP2000: $31 StartRoutineByLocalIdentifier` | same description, reviewed | `start` (in `StartRoutineByLocalIdentifier`) |
| `STATUS_WUP` | `allow.pattern` (**reviewed**: approved) | `Jobbeschreibung: Dieser Job liest den aktuellen Status "Wake-Up-Pattern"` — `KWP 2000:$21 ReadDataByLocalIdentifier` | no description, `not_checked` | none under version 4 (version 1 flagged `schreib` in `Jobbeschreibung`, which the screen has ignored since version 2): it would pass without the approval |

The full descriptions, as returned (tabs shown as one space):

`STATUS_WAKEUP_HISTORY`:
```
Jobbeschreibung: This Job reads the history trace of the LPM application
Vorbedingungen: Keine
Diagnose-Service: KWP2000: $31 Start Routine By Local Identifier
$2A History trace of the LPM application
Modus: Default
```

`STATUS_KLEMMENVERHINDERER`:
```
Jobbeschreibung: Der Job dient zum Auslesen der internen Verhinderungsgründe
der Klemmensteuerungs-Statemachine für Klemmenwechsel
• Einschalten der KL15
• Ausschalten der KL15
• Einschalten der KL50
Vorbedingungen: keine
Diagnose-Service: KWP2000: $21 ReadDataByLocalIdentifier
LocalIdentifier 0xA0
Modus: Default
```

`STATUS_KL15_ABSCHALTUNG`:
```
Jobbeschreibung: Status verschiedener Abschaltverhinderer
Vorbedingungen: keine
Diagnose-Service: KWP2000: $31 StartRoutineByLocalIdentifier
LocalIdentifier $2C
Modus: Default
```

`STATUS_WUP`:
```
Jobbeschreibung: Dieser Job liest den aktuellen Status "Wake-Up-Pattern"
Vorbedingungen: keine
Diagnose-Service: KWP 2000:$21 ReadDataByLocalIdentifier
LocalIdentifier $5F
Modus: Default
```

Result names declared:
- `STATUS_PA_WUP`: `WAKEUP_PATTERN`, `JOB_STATUS`.
- `STATUS_WAKEUP_HISTORY`: for each of `ERR1`, `ERR2`, `ERR3`: `STAT_ERRn_CLASS_NR`,
  `STAT_ERRn_CLASS_TXT`, `STAT_ERRn_REASON_1` to `STAT_ERRn_REASON_4`,
  `STAT_ERRn_WAKEUP_REASON`, `STAT_ERRn_MILEAGE`, `STAT_ERRn_RELATIVE_TIME`; then
  `JOB_STATUS`, `_TEL_ANTWORT` (29 in all). Written out: `STAT_ERR1_CLASS_NR`,
  `STAT_ERR1_CLASS_TXT`, `STAT_ERR1_REASON_1`, `STAT_ERR1_REASON_2`, `STAT_ERR1_REASON_3`,
  `STAT_ERR1_REASON_4`, `STAT_ERR1_WAKEUP_REASON`, `STAT_ERR1_MILEAGE`,
  `STAT_ERR1_RELATIVE_TIME`, `STAT_ERR2_CLASS_NR`, `STAT_ERR2_CLASS_TXT`,
  `STAT_ERR2_REASON_1`, `STAT_ERR2_REASON_2`, `STAT_ERR2_REASON_3`, `STAT_ERR2_REASON_4`,
  `STAT_ERR2_WAKEUP_REASON`, `STAT_ERR2_MILEAGE`, `STAT_ERR2_RELATIVE_TIME`,
  `STAT_ERR3_CLASS_NR`, `STAT_ERR3_CLASS_TXT`, `STAT_ERR3_REASON_1`, `STAT_ERR3_REASON_2`,
  `STAT_ERR3_REASON_3`, `STAT_ERR3_REASON_4`, `STAT_ERR3_WAKEUP_REASON`,
  `STAT_ERR3_MILEAGE`, `STAT_ERR3_RELATIVE_TIME`.
- `STATUS_KLEMMENVERHINDERER`: `STAT_KL15_EIN_VERHINDERER`, `STAT_KL15_EIN_VERHINDERER_TEXT`,
  `STAT_KL15_AUS_VERHINDERER`, `STAT_KL15_AUS_VERHINDERER_TEXT`, `STAT_KL50_EIN_VERHINDERER`,
  `STAT_KL50_EIN_VERHINDERER_TEXT`, `JOB_STATUS`, `_TEL_ANTWORT`.
- `STATUS_KL15_ABSCHALTUNG`: `STAT_CODIERUNG_KL15_ABSCHALTUNG_AKTIV`,
  `STAT_ABSCHALTVERHINDERER_WIEDERHOLUNG_AKTIV`, `STAT_ABSCHALTVERHINDERER_BREMSE_AKTIV`,
  `STAT_ABSCHALTVERHINDERER_MOTORLAUF_AKTIV`, `STAT_ABSCHALTVERHINDERER_KUPPLUNG_AKTIV`,
  `STAT_ABSCHALTVERHINDERER_FEWEMODE_AKTIV`, `STAT_ABSCHALTVERHINDERER_GESCHWINDIGKEIT_AKTIV`,
  `STAT_ABSCHALTVERHINDERER_MSA_AKTIV`, `STAT_ABSCHALTVERHINDERER_ABBLENDLICHT_AKTIV`,
  `STAT_ABSCHALTVERHINDERER_WAEHLHEBEL_NICHT_IN_P_AKTIV`,
  `STAT_ABSCHALTVERHINDERER_DIAGNOSE_AKTIV`, `STAT_ABSCHALTVERHINDERER_AKTIV`,
  `STAT_AUTOMATISCHE_ABSCHALTUNG_DURCHGEFUEHRT`, `JOB_STATUS`, `_TEL_ANTWORT`.
- `STATUS_WUP`: `WUP`, `JOB_STATUS`, `_TEL_ANTWORT`.

### `KOMB60`

Single-job describes took about 2 s each (`durationMs` 1921–2084; 2253–2343 under policy version 4, verdicts unchanged).

| Job | Rule (review) | Description as returned | In the job list |
|---|---|---|---|
| `STATUS_KLEMMENSPANNUNG` | `allow.pattern` (review passed) | `liefert Wert der Kombi-Versorgungsspannung` — `KWP2000: $21 ReadDataByLocalIdentifier` | same, review passed |
| `STATUS_KLEMMEN` | `allow.pattern` (review passed) | `Klemmenstati auslesen` — `KWP2000: $21, $0E` | same, review passed |
| `STATUS_KL30_H_ZAEHLER` | `allow.pattern` (review passed) | `Klemme 30 Stundenzaehler auslesen` — `KWP2000: $21 ReadDataByLocalIdentifier` | same, review passed |

Result names declared:
- `STATUS_KLEMMENSPANNUNG`: `JOB_STATUS`, `STAT_KLEMMENSPANNUNG_WERT`,
  `STAT_KLEMMENSPANNUNG_EINH`, `_TEL_ANTWORT`.
- `STATUS_KLEMMEN`: `JOB_STATUS`, `STAT_KLR_WERT`, `STAT_KL15_WERT`, `STAT_KL50_WERT`,
  `STAT_KLR_EINH`, `STAT_KL15_EINH`, `STAT_KL50_EINH`, `_TEL_ANTWORT`.
- `STATUS_KL30_H_ZAEHLER`: `JOB_STATUS`, `STAT_KL30_H_ZAEHLER_WERT`,
  `STAT_KL30_H_ZAEHLER_EINH`, `_TEL_ANTWORT`.

### `IHKA60`

Single-job describes took 1.6 s and 2.1 s (`durationMs` 1584, 2149); under policy version 4 both still review passed.

| Job | Rule (review) | Description as returned | In the job list |
|---|---|---|---|
| `STATUS_ENERGIESPARMODE` | `allow.pattern` (review passed) | `Auslesen des aktuell eingestellten Energiesparmodes` — `KWP2000: $30 InputOutputControlByLocalIdentifier` (next line `$01 ReportCurrentState`) | same, review passed |
| `STATUS_VERBRAUCHERREDUZIERUNG` | `allow.pattern` (review passed) | `Auslesen der Status Stundenzaehler Verbraucherreduzierung` — `KWP2000: $30 InputOutputControlByLocalIdentifier` (next line `$01 ReportCurrentState`) | same, review passed |

Result names declared:
- `STATUS_ENERGIESPARMODE`: `JOB_STATUS`, `STAT_TRANSPORTMODE_WERT`,
  `STAT_WERKSTATTMODE_WERT`, `STAT_FERTIGUNGSMODE_WERT`, `_TEL_ANTWORT`.
- `STATUS_VERBRAUCHERREDUZIERUNG`: `JOB_STATUS`, `STAT_ZAEHLER_HHS_TAKTUNG_WERT`,
  `STAT_ZAEHLER_HHS_TAKTUNG_EINH`, `STAT_ZAEHLER_HHS_AUS_WERT`, `STAT_ZAEHLER_HHS_AUS_EINH`,
  `STAT_ZAEHLER_GEBL_75_PROZ_WERT`, `STAT_ZAEHLER_GEBL_75_PROZ_EINH`,
  `STAT_ZAEHLER_GEBL_50_PROZ_WERT`, `STAT_ZAEHLER_GEBL_50_PROZ_EINH`,
  `STAT_ZAEHLER_GEBL_AUS_WERT`, `STAT_ZAEHLER_GEBL_AUS_EINH`,
  `STAT_ZAEHLER_SH_AUS_BEI_KL15_WERT`, `STAT_ZAEHLER_SH_AUS_BEI_KL15_EINH`,
  `STAT_ZAEHLER_STANDVERBRAUCHER_WERT`, `STAT_ZAEHLER_STANDVERBRAUCHER_EINH`, `_TEL_ANTWORT`.
  Each `..._EINH` result's own description is `min`.

### `sgm_60_2` (variant `SGM_60_2`)

Passed as `sgm_60_2`; the tool reported variant `SGM_60_2`. Single-job describe took 2.7 s
(`durationMs` 2705); under policy version 4 still review passed.

| Job | Rule (review) | Description as returned | In the job list |
|---|---|---|---|
| `STATUS_STROMVERSORGUNG_LESEN` | `allow.pattern` (review passed) | `Status Stromversorgung lesen` — `KWP2000: $22 SG spezifische Daten lesen`. Its last line, as returned: `Wird fruehestens ab I4.40 Unterstuetzt` | same, review passed |

Result names declared: `JOB_STATUS`, `STAT_SPG_KLEMME_30_SGM_WERT`,
`STAT_SPG_KLEMME_30_SGM_EINH`, `STAT_SPG_U60_SGM_WERT`, `STAT_SPG_U60_SGM_EINH`,
`STAT_SPG_U_ASE_SGM_WERT`, `STAT_SPG_U_ASE_SGM_EINH`, `STAT_SPG_U_ASE_S_SGM_WERT`,
`STAT_SPG_U_ASE_S_SGM_EINH`, `STAT_SPG_U5_SW_SGM_WERT`, `STAT_SPG_U5_SW_SGM_EINH`,
`STAT_SPG_U5_TH_ER_SGM_WERT`, `STAT_SPG_U5_TH_ER_SGM_EINH`, `STAT_ENERGIE_RESERVE_LADEN_AKTIV`,
`STAT_HIGHSIDETRANSISTOR`, `STAT_ENERGIERESERVE_AKTIVIERT`, `STAT_ENERGIERESERVE_TEST`,
`STAT_COMPARATOR_ENERGIERESERVE`, `STAT_WAKE_UP_ENERGIERESERVE_AKTIV`, `STAT_U_ASE_S_EIN`,
`STAT_ER_SAFE`, `_TEL_ANTWORT`.

### `MPM_60`

Single-job describes took about 1.3 s each (`durationMs` 1292, 1380), and 1.6 s under policy version 4.

| Job | Rule (review) | Description as returned | In the full job list (version 4) | Screen terms matched (version 4) |
|---|---|---|---|---|
| `STATUS_ECU_LESEN` | `allow.pattern` (review passed) | `es wird der aktuelle Status der ECU ausgelesen` (no service line) | same, review passed | none (runnable) |
| `STATUS_AD_WERTE_LESEN` | `allow.pattern` (**reviewed**: approved) | `es werden die Messwerte des AD-Umsetzers ausgelesen` (no service line) | same, reviewed | none under version 4 (version 1 flagged `setz` in `AD-Umsetzers`; the screen has ignored `Umsetzer` since version 2): it would pass without the approval |

Result names declared:
- `STATUS_ECU_LESEN`: `JOB_STATUS`, `STAT_RELAIS_SOLL_WERT`, `STAT_RELAIS_SOLL_TEXT`,
  `STAT_RELAIS1_IST_WERT`, `STAT_RELAIS1_IST_TEXT`, `STAT_RELAIS2_IST_WERT`,
  `STAT_RELAIS2_IST_TEXT`, `STAT_MODUS_WERT`, `STAT_MODUS_TEXT`, `STAT_DIAGNOSE_WERT`,
  `STAT_DIAGNOSE_TEXT`, `STAT_SLACOUNTER_WERT`, `STAT_SLACOUNTER_TEXT`, `STAT_USCOUNTER_WERT`,
  `STAT_USCOUNTER_TEXT`, `STAT_ABSCOUNTER_WERT`, `STAT_ABSCOUNTER_TEXT`,
  `STAT_SLAKLRCOUNTER_WERT`, `STAT_SLAKLRCOUNTER_TEXT`, `STAT_TRANSPORTCOUNTER_WERT`,
  `STAT_TRANSPORTCOUNTER_TEXT`, `STAT_TIMEOUT_PWRMNG_WERT`, `STAT_TIMEOUT_PWRMNG_TEXT`,
  `STAT_TIMEOUT_KLAPPENST_WERT`, `STAT_TIMEOUT_KLAPPENST_TEXT`, `STAT_TIMEOUT_STANDVER_WERT`,
  `STAT_TIMEOUT_STANDVER_TEXT`, `STAT_TIMEOUT_KLEMMENST_WERT`, `STAT_TIMEOUT_KLEMMENST_TEXT`,
  `STAT_COUNTER_NACHLAUF_ECU_WERT`, `STAT_COUNTER_NACHLAUF_ECU_TEXT`.
- `STATUS_AD_WERTE_LESEN`: `JOB_STATUS`, `STAT_SPANNUNG_D_KL30_WERT`,
  `STAT_SPANNUNG_A_KL30_WERT`, `STAT_SPANNUNG_D_KL15_WERT`, `STAT_SPANNUNG_A_KL15_WERT`,
  `STAT_SPANNUNG_D_R1IN_WERT`, `STAT_SPANNUNG_A_R1IN_WERT`, `STAT_SPANNUNG_D_R1OUT_WERT`,
  `STAT_SPANNUNG_A_R1OUT_WERT`, `STAT_SPANNUNG_D_R1OFF_WERT`, `STAT_SPANNUNG_A_R1OFF_WERT`,
  `STAT_SPANNUNG_D_R2IN_WERT`, `STAT_SPANNUNG_A_R2IN_WERT`, `STAT_SPANNUNG_D_R2OUT_WERT`,
  `STAT_SPANNUNG_A_R2OUT_WERT`, `STAT_SPANNUNG_D_R2OFF_WERT`, `STAT_SPANNUNG_A_R2OFF_WERT`,
  `STAT_SPANNUNG_D_EINH`, `STAT_SPANNUNG_A_EINH`. The SGBD's own result descriptions do not
  all match the names (for example `STAT_SPANNUNG_A_KL30_WERT` is described as `Spannung Kl 15
  in V`); quote them as returned and do not decide which is right.


## Desk, 2026-11-23 (after the car session)

Read with `ediabas_describe` after the first session at the car: cable in the VM and **not in
the car**, policy version 4 (agent 0.7.0), one pinned approval (`CAS:STATUS_WUP`). Nothing here
has been run on the car. Descriptions are quoted as returned; arguments and results are as the
SGBD declares them.

**`N62_TUE` does not load without the engine module.** `ediabas_describe` `N62_TUE`
`FS_LESEN_DETAIL` gave `SYS-0010: INITIALIZATION ERROR` at the desk. Since agent 0.8.0,
`ediabas_describe` with `fromFile` reads it from the file instead (2026-11-29).

### `PGS_65_2` — Comfort Access (address 0x27)

The `KGM_60` history names 0x27 as a waker and as a cause of keeping the car awake, and PGS
holds fault A0B7 (recording `0018`). Full job list: 112 jobs, 51 runnable. Jobs that bear on
the drain:

| Job | Verdict | Description as returned (first line) | Arguments | Results declared |
|---|---|---|---|---|
| `FS_LESEN_DETAIL` | runnable | `Fehlerspeicher lesen (ein Fehler / alle Details)` — `KWP2000: $17 ReadStatusOfDiagnosticTroubleCodes` | `F_CODE` (int): `gewaehlter Fehlercode` | `F_ORT_*`, `F_SYMPTOM_*`, `F_READY_*`, `F_VORHANDEN_*`, `F_WARNUNG_*`, `F_PCODE*`, `F_HFK` (frequency counter), `F_LZ` (logistics counter), `F_ART_ANZ` + `F_ARTi_*`, `F_UW_KM`, `F_UW_ANZ` + `F_UWi_*` |
| `IS_LESEN` | runnable | `Infospeicher lesen (alle Info-Meldungen / Ort und Art)` — `KWP2000: $22 ReadDataByCommonIdentifier $2000 dtcShadowMemory` | none | `F_VERSION`, `F_ORT_*`, `F_SYMPTOM_*`, `F_READY_*`, `F_VORHANDEN_*`, `F_WARNUNG_*` |
| `IS_LESEN_DETAIL` | runnable | `Infospeicher lesen (alle Info-Meldungen / Ort und Art)` — `$22 … $2001 - $20FF dtcShadowMemoryEntry` | not described | not described |
| `STATUS_PGS_WUP` | runnable (hash `691b0dc6b5dd`) | `Liest 3 Byte "Wake-Up-Pattern"` — `KWP2000: $21 ReadDataByLocalIdentifier $70` | none | `STAT_WUP` (binary, 3 bytes) |
| `STATUS_TAGE_WUP` | runnable (hash `dfed1edc4092`) | `Liest 3 Byte "Wake-Up-Pattern" (TAGE x)` — `$21 … $71`–`$74`; `SG PGS wird als Gateway zu den TAGE benutzt` | `TAGE_KBUS_ADR` (string): `0x02=TAGE_FT / 0x04=TAGE_FTH / 0x08=TAGE_BFT / 0x10=TAGE_BFTH` | `STAT_WUP` (binary, 3 bytes) |
| `STATUS_TAGE_KBUSADRESSE` | runnable | `Liest 1 Byte "KBUS-Adresse" (TAGE x)` | not described | not described |
| `STATUS_DIGITAL_WUP_K_BUS` | runnable | `Auslesen des Status des digitalen Signales K_BUS_WUP` — `$30 InputOutputControlByLocalIdentifier` `$01 ReportCurrentState` | not described | not described |
| `STATUS_ANALOG_VBAT` | runnable (hash `8bd96111ce96`) | `Auslesen des Status von analogem Signal VBAT` — `$30 … $01 ReportCurrentState` | none | `STAT_ANALOG_WERT` (real), `STAT_ANALOG_EINH` (string) |

TAGE are the door-handle modules, reached through PGS (from the descriptions). Which TAGE
address is which door on this car is not recorded. Flagged (`needs review`, not approved):
`STATUS_TAGE_ECU_ID`, `STATUS_TAGE_HERSTELLER_DATEN`, `STATUS_TAGE_PRUEFSTEMPEL`,
`STATUS_TAGE_IO`, `STATUS_ECU_SELBSTTEST`, `STATUS_TAGE_UHRZEIT`,
`STATUS_TAGE_CODEDATA_CHECKSUM`, `STATUS_PGS_ANTENNEN_TEST` (all `$31 StartRoutineByLocalIdentifier`).
`INT_STATUS_PGS_SLEEPTIMEOUT` is refused (`deny.substring:SLEEP`).

### `SINE_65` — the SINE file (address 0x50 not confirmed)

`ediabas_list_ecus` shows group `D_SINE` and SGBD `SINE_65`. Whether `D_SINE` resolves to
`SINE_65` on this car is not recorded. Full job list: 29 jobs, 6 runnable: `INFO`, `IDENT`,
`FS_LESEN`, `FS_LESEN_DETAIL` (argument `F_CODE` (int), same results as the `PGS_65_2` one),
`PRUEFSTEMPEL_LESEN`, `C_FG_LESEN`. `STATUS_INCLINATION_X_AXIS`, `_Y_AXIS`, `_Z_AXIS` need
review (`$21 StartRoutineByLocalIdentifier`, as the SGBD writes it).

### `KOMB60` `STATUS_KLEMMENSPANNUNG`, `NVE_65` `STATUS_PAIRING`

Described again: unchanged from the tables above. `KOMB60` `STATUS_KLEMMENSPANNUNG` is runnable
(hash `375f3b2189d0`), no arguments, `STAT_KLEMMENSPANNUNG_WERT` (int) and
`STAT_KLEMMENSPANNUNG_EINH` (`normalerweise mV`). `NVE_65` `STATUS_PAIRING` is flagged by the screen
(hash `f62e5f225aaf`): no arguments, results `STAT_PAIRING_WERT` (int) and `STAT_PAIRING_TEXT`
(`00: Pairing erfolgreich FE: Pairing nicht erfolgt`). The owner approved it on 2026-11-23
(`NVE_65:STATUS_PAIRING@f62e5f225aaf` in the VM's `reviewedJobs`); `ediabas_describe` then
showed it as runnable. Not yet run on the car. Since 0.10.0 its telegram `31 FA` is not on the
telegram list, so the gate refuses it and the bridge latches: do not run it. The owner removes
the pin from `reviewedJobs` so the job policy refuses it first (`job_needs_review`); since policy
version 7 the policy refuses it by name in any case.
