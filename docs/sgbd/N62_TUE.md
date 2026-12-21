# N62_TUE: battery and power-management jobs, read from the SGBD file

The E61's engine module (DME, address 0x12) answers as `N62_TUE`: `D_MOTOR` resolved to it
at the car on 2026-11-23. This page is what the SGBD file `C:\EDIABAS\Ecu\N62_TUE.prg` says,
read on 2026-11-29 at the desk **from the file itself**. EDIABAS was not loaded and nothing was
sent to any car. The file was copied out of the VM and parsed by the same layout as
`ediabas_describe` with `fromFile` (agent 0.8.0; that reader is now `reference/engine/Core/SgbdFile.cs`).
The sends were taken from each job's code by the replay in `tools/sgbd-sweep.ts`.

Nothing here has been run on the car. Descriptions are quoted as the file gives them, in German.
Verdicts are from job policy version 6 (read under version 5; version 6 changes no verdict for this file) and the description screen, as `ediabas_describe` would
show them. "Sends" is the request each job's code builds: `B8 12 F1 00 …` is the KWP2000\*
form, and the length byte is filled in when the job runs.

## The file

| | |
|---|---|
| `ECU` | `ME9.2.2 TUE fuer NG-Motoren` |
| `ECUCOMMENT` | `SGBD fuer ME9.2.2 TUE (Programmstände 729)` |
| `REVISION` | `5.003` |
| Jobs | 240; every job in the job table is described |
| Tables | 39, including `KONZEPT_TABELLE`, `FORTTEXTE`, `FUMWELTMATRIX`, `FUMWELTTEXTE`, `STAT_RUHESTROM` |
| Size, date | 2,016,869 bytes, 23/07/2014 |

`KONZEPT_TABELLE` lists the protocols the file can use: `0x10` D-CAN, `0x0F` BMW-FAST, `0x0D`
KWP2000\*, `0x0C` KWP2000 and `0x06` DS2.

`INITIALISIERUNG` (`Initialisierung und Kommunikationsparameter`; refused, `default_deny`) holds
two requests: `82 xx F1 1A 80` (BMW-FAST) and `B8 xx F1 02 1A 80` (KWP2000\*), both `$1A`
ReadECUIdentification. These are the telegrams of the 2026-11-29 latch: see "Why describing
latched the agent" at the end.

## The jobs asked about

### `STEUERN_BATTERIETAUSCH_REGISTRIEREN`: exists, and is refused

- **Verdict:** refused, `deny.substring:STEUER`.
- **Description:** `KWP 2000 $31 30 00 10 00 Bit setzen Batterietausch registrieren`
  ("set the battery-replacement bit": register a battery replacement).
- **Arguments:** none.
- **Results:** `JOB_STATUS` (string: `OKAY, wenn fehlerfrei`, table JobResult STATUS_TEXT),
  `_TEL_AUFTRAG` (binary: the request), `_TEL_ANTWORT` (binary: the answer).
- **Sends:** `B8 12 F1 00 31 30 00 10 00`: `$31` StartRoutineByLocalIdentifier, a routine.
- **Also refused by the bytes:** `$31` is not one of the telegram rule's read services, and
  `policy/telegrams.json` has no exact entry for it. So the gate and the agent's telegram check
  would refuse it too, even under another name.

This job is the battery registration. It stays a by-hand job in INPA, Tool32 or NCS Expert
(see `e61/battery-registration-procedure.md` in the "my e61" project).

### `STEUERN_PM_HISTOGRAM_RESET`: exists, and is refused

- **Verdict:** refused, `deny.substring:STEUER`.
- **Description:** `$30 F5 04 Loeschen von pminfo1 index 23-30` (clear power-management info 1,
  indexes 23 to 30: the closed-circuit current history).
- **Arguments:** `ARGUMENT_RESET` (int): `Ein=255/ Aus=0`.
- **Results:** `JOB_STATUS`, `_TEL_AUFTRAG`, `_TEL_ANTWORT`.
- **Sends:** `B8 12 F1 00 30 F5 07 FF`: `$30` InputOutputControlByLocalIdentifier, local id
  `F5`. The code sends `F5 07`, not the `F5 04` its description names. The telegram rule
  never allows `$30` by service; it allows only the three reviewed exact entries, and this is
  none of them.

### Every job matching PM, IBS, BATT, RUHESTROM, ENERGIE or HISTOGRAM

None of the names contains `RUHESTROM` or `ENERGIE`. The closed-circuit current history is a
result of `STATUS_SYSTEMCHECK_PM_INFO_1`, and its codes are in the table `STAT_RUHESTROM`
(below).

| Job | Verdict now | Sends | Description |
|---|---|---|---|
| `STATUS_UBATT` | **runnable** (`allow.pattern`, screen passed) | `$22 40 00` | `Auslesen der Batteriespannung` |
| `STATUS_BATTERIEINTEGRATOR` | **runnable** (`allow.pattern`, screen passed) | `$22 40 01` | `Auslesen des Batterie-Ladezustands` |
| `STATUS_IBS_MESSWERTE` | **runnable** (`allow.pattern`, screen passed) | `$22 40 2B` | `Auslesen von Temperatur, Spannung und Strom der Batterie` |
| `STATUS_SYSTEMCHECK_PM_INFO_1` | **runnable** (`allow.pattern`, screen passed) | `$22 40 22` | `$22 40 22 Bytefeld 1 Batterie Powermanagement lesen` |
| `STATUS_SYSTEMCHECK_PM_INFO_2` | **runnable** (`allow.pattern`, screen passed) | `$22 40 23` | `$22 40 23 Bytefeld 2 Batterie Powermanagement lesen` |
| `IDENT_IBS` | refused (`default_deny`) | `$22 40 21` | `$22 40 21 BMW Nr, Seriennummer, SW/HW Index` |
| `STEUERN_BATTERIETAUSCH_REGISTRIEREN` | refused (`deny.substring:STEUER`) | `$31 30 00 10 00` | above |
| `STEUERN_PM_HISTOGRAM_RESET` | refused (`deny.substring:STEUER`) | `$30 F5 07 FF` | above |
| `START_SYSTEMCHECK_PM_MESSEMODE` | refused (`deny.token:START`) | `$31 F6` | `$31 F6 Systemdiagnose BatterieSensor reset` |
| `STOP_SYSTEMCHECK_PM_MESSEMODE` | refused (`deny.token:STOP`) | `$32 F6 FF` | `$32 F6 Systemdiagnose BatterieSensor reset beenden` |

Close by, not matched by the name filter: `STATUS_GENERATOR_MESSWERTE` (`Auslesen der
Generator-Messwerte`, runnable). Its results include the alternator voltage `STAT_UGEN_WERT`,
with the alternator's manufacturer and type codes and other alternator values.

**The policy needs no change for the battery reads.** The five pure-read `STATUS_*` jobs above
are allowed by the `STATUS_` pattern. Their descriptions pass the screen, and each sends only
`$22` ReadDataByCommonIdentifier, which the telegram rule allows by service. `ediabas_describe`
with `fromFile` shows them as `[runnable]` today. Nothing is approved here.

The one pure read the policy refuses is **`IDENT_IBS`** (`default_deny`: it is not a `STATUS_`
job and not on the global list). It reads the battery sensor's part number, serial number and
software and hardware index. Allowing it would be a policy change: the owner's decision,
with a case.

What the runnable ones return, by result name (types and comments as declared):

- **`STATUS_SYSTEMCHECK_PM_INFO_2`: battery capacity, health and charge.**
  `STAT_BATTERIE_KAPAZITAET_WERT`/`_EINH` (battery capacity in Ah, 0–255: the capacity the DME
  has registered), `STAT_SOH_WERT` (state of health, −100 % to 161.12 %), `STAT_SOC_FIT_WERT`
  (state of charge, 0–100 %), `STAT_TEMP_SAISON_WERT` (°C), `STAT_KALIBRIER_EVENT_CNT_WERT`
  (calibration count, 0–255), `STAT_Q_SOC_AKTUELL_WERT` and `_VOR_1_TAG` … `_VOR_5_TAG` (charge
  in Ah, now and on each of the last five days), `STAT_STARTFAEHIGKEITSGRENZE_*` (start-ability
  limit, %, now and five days), `STAT_LADUNGSZUSTAND_*` (state of charge, %, now and five
  days), and `STAT_IBS_FEHLERZAEHLER_*` (sensor error counters). Each `_WERT` has an `_EINH`.
- **`STATUS_SYSTEMCHECK_PM_INFO_1`: last registrations, mileage, charge balance and the
  closed-circuit current history.** `STAT_BATTERIETAUSCH_LETZTER_WERT` (the mileage at the
  last battery replacement, 0–655350 km), and `_ZWEITLETZTER`, `_DRITTLETZTER`, `_VIERTLETZTER`,
  `_FUENFTLETZTER` (named as the four before, but not a registration). At the car on
  2026-11-29 the five read raw `4E90 4E12 4E11 4C6F 0179` (×10 km); the last went to `017A` 35 min
  later with no registration, and after a registration the five read `4FEF 4E90 4E12 4E11 0000`:
  the new mileage pushed in front, `4C6F` dropped, the fifth went to 0. So the DME keeps four
  registrations, and the fifth counts up and resets at one (what it counts is not known); the
  battery view shows it apart (0.9.1). `STAT_KM_STAND_AKTUELL_WERT` and `_VOR_1_TAG` …
  `_VOR_5_TAG` (mileage now and on each of the last five days).
  `STAT_BATTERIELADUNG_BILANZ_WERT` (charge minus discharge, Ah), `_GESAMT` (total charge),
  `STAT_BATTERIEENTLADUNG_GESAMT_WERT` (total discharge), and
  `STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_WERT` (discharge with the engine running).
  `STAT_ZEIT_IM_LADUNGSBEREICH_0_20` … `_80_100` (hours in each state-of-charge band), and
  `STAT_ZEIT_IM_TEMPERATURBEREICH_*` (minutes in each temperature band).
  `STAT_RUHESTROMANALYSE_MODE_WERT` (mode 1: closed-circuit current as a histogram; mode 2:
  bit-coded over 32 cycles), then `STAT_RUHESTROM_AKTUELL` and `STAT_RUHESTROM_VOR_1_ZYKLUS` …
  `_VOR_31_ZYKLEN` (strings, no comment: the closed-circuit current state of the last 32
  sleep cycles). `STAT_IBS_FEHLERZAEHLER_*` and `STAT_KT*IBS_FEHLERZAEHLER_*` are error counters.
- **`STATUS_IBS_MESSWERTE`:** `STAT_TBATT_IBS_WERT` (battery temperature),
  `STAT_UBATT_IBS_WERT` (battery voltage), `STAT_IBATT_IBS_WERT` (battery current), each with
  `_EINH`. These are the battery sensor's own readings of the car's battery. They are the
  closest the DME offers to a real battery voltage source for feedback item B5; not tried at the
  car yet.
- **`STATUS_UBATT`:** `STAT_UBATT_WERT`/`_EINH` (`Wert der Batterie-Spg.`).
- **`STATUS_BATTERIEINTEGRATOR`:** `STAT_DFMONITOR_WERT`/`_EINH` (`Batterie-Ladezustand`).

`STAT_RUHESTROM` (table) decodes the closed-circuit current state: `0x00` no violation, no
standing consumer; `0x01` 80–200 mA; `0x02` 200–1000 mA; `0x03` over 1000 mA. `0x04`–`0x07`,
`0x08`–`0x0B` and `0x0C`–`0x0F` are the same four with a standing consumer active: lights,
auxiliary heater, or other. `0xFF` is status unknown. Whether the `STAT_RUHESTROM_*` strings
hold these codes is not recorded; check at the car.

## `FS_LESEN_DETAIL`, and fault `2DED` (feedback item B2)

- **Verdict:** runnable (`allow.global`).
- **Description:** `Fehlerspeicher lesen (ein Fehler / alle Details)` / `KWP2000: $17
  ReadStatusOfDiagnosticTroubleCodes` / `Modus: Default`.
- **Sends:** `83 xx F1 17 xx xx`: `$17`, a read the telegram rule allows.
- **Argument:** `F_CODE` (int): `gewaehlter Fehlercode`. `2DED` is `0x2DED`, 11757 in decimal.
  Whether this SGBD takes `0x2DED` or only `11757` is not recorded: try `11757` first.
- **Results:** `JOB_STATUS`, `F_VERSION`, `F_HEX_CODE`, `F_ORT_NR`/`F_ORT_TEXT`,
  `F_SYMPTOM_NR`/`_TEXT`, `F_READY_*`, `F_VORHANDEN_*`, `F_WARNUNG_*`, `F_PCODE`, `F_PCODE_STRING`,
  `F_PCODE_TEXT`, `F_PCODE7*`, `F_HFK` (frequency counter, 0–255), `F_LZ` (logistics counter),
  `F_ART_ANZ` + `F_ARTi_NR`/`F_ARTi_TEXT`, `F_UW_KM` (mileage, 0–524280 km),
  `F_UW_ANZ` + per condition i `F_UWi_NR`, `F_UWi_TEXT`, `F_UWi_WERT` (real), `F_UWi_EINH`, and
  `_TEL_AUFTRAG`/`_TEL_ANTWORT`.

What the file's tables say about `2DED`:

- `FORTTEXTE`: `0x2DED` = `CDKPMRUHV - Powermanagement, Ruhestromüberwachung` (power
  management, closed-circuit current monitoring). This matches the text read at the car on
  2026-11-23.
- `FUMWELTMATRIX`: `0x2DED` has four environment conditions: `0x00FB`, `0x00FC`, `0x00FD`,
  `0x00BE`.
- `FUMWELTTEXTE`:

| No. | Text | Unit | Type | Factor (MUL / DIV / ADD) |
|---|---|---|---|---|
| `0x00FB` | `Verweildauer des Ruhestroms innerhalb 80-200mA` | min | unsigned char | 14.9333 / 1 / 0 |
| `0x00FC` | `Verweildauer des Ruhestroms innerhalb 200-1000mA` | min | unsigned char | 14.9333 / 1 / 0 |
| `0x00FD` | `Verweildauer des Ruhestroms grösser 1000mA` | min | unsigned char | 14.9333 / 1 / 0 |
| `0x00BE` | `Betriebszeit` | min | unsigned char | 1536 / 1 / 0 |

So the 2DED detail should give the **minutes the closed-circuit current spent at 80–200 mA,
200–1000 mA and over 1000 mA**, plus the operating time, as `F_UW1_WERT` … `F_UW4_WERT` with
`F_UWi_TEXT` and `F_UWi_EINH` beside them. Each stored byte is about 14.9 minutes (operating time:
1536 minutes a step), so the values come in steps of that size and top out at about 63 hours
(about 6,500 hours for the operating time). That EDIABAS applies the factor in `F_UWi_WERT` is
how these tables are used. It has not been seen on this car.

Plan for the car (one call, a few seconds): `ediabas_job` `N62_TUE` `FS_LESEN_DETAIL` with
`args` `11757`. At the desk it cannot run: there is no module to answer.

## Policy verdicts, all in one place

| Job | Name rule | Screen | Telegram rule (what it sends) | Runnable through the bridge |
|---|---|---|---|---|
| `FS_LESEN_DETAIL` | `allow.global` | not applied | `$17`: allowed | yes |
| `STATUS_UBATT` | `allow.pattern` | passed | `$22`: allowed | yes |
| `STATUS_BATTERIEINTEGRATOR` | `allow.pattern` | passed | `$22`: allowed | yes |
| `STATUS_IBS_MESSWERTE` | `allow.pattern` | passed | `$22`: allowed | yes |
| `STATUS_SYSTEMCHECK_PM_INFO_1` | `allow.pattern` | passed | `$22`: allowed | yes |
| `STATUS_SYSTEMCHECK_PM_INFO_2` | `allow.pattern` | passed | `$22`: allowed | yes |
| `STATUS_GENERATOR_MESSWERTE` | `allow.pattern` | passed | `$22`: allowed | yes |
| `IDENT_IBS` | `default_deny` | — | `$22`: would be allowed | no (policy change needed) |
| `STEUERN_BATTERIETAUSCH_REGISTRIEREN` | `deny.substring:STEUER` | — | `$31`: refused | no |
| `STEUERN_PM_HISTOGRAM_RESET` | `deny.substring:STEUER` | — | `$30`: refused | no |
| `START_SYSTEMCHECK_PM_MESSEMODE` | `deny.token:START` | — | `$31`: refused | no |
| `STOP_SYSTEMCHECK_PM_MESSEMODE` | `deny.token:STOP` | — | `$32`: refused | no |
| `INITIALISIERUNG` | `default_deny` | — | `$1A`: allowed under a known protocol | no (EDIABAS runs it itself) |

## Why describing latched the agent (2026-11-29 13:43)

`ediabas_describe` `N62_TUE` with filter `BATT`, at the desk, no ignition, through the gate:

1. The describe's first job is `_JOBS`. Before the first job on a freshly loaded SGBD, EDIABAS
   runs its `INITIALISIERUNG`.
2. `INITIALISIERUNG` set BMW-FAST (`ifhSetParameter`, concept `010F`, `rc=0`) and sent
   `82 12 F1 1A 80`. The gate allowed it; no module answered (`IFH-0003`).
3. It fell back to KWP2000\*: `ifhSetParameter` with concept `010D`. `XStd32.dll` answered
   `rc=4` (it had an error pending from step 2), so the switch did not happen, and the gate
   recorded no protocol for the channel.
4. It sent `B8 12 F1 02 1A 80` (`$1A 80` in KWP2000\* framing). With no protocol known, the gate
   refused it (`no_concept`) before `XStd32.dll` saw it, and latched. EDIABAS reported error 2
   (`ERRORCODE OUT OF RANGE`) for `_JOBS`.
5. The agent read the gate's `REFUSED` line, failed the request with `telegram_not_allowed` and
   latched until restart.

Sources: the gate's log in the VM's trace folder and `ifh.trc` (13:43:05), and `agent.log`. This was
the VM's EDIABAS, before the bridge had one backend; the engine describes from the file. The same
fallback was seen on 2026-11-25 with `ME9N62_2`, `N62_TUE2` and `GS19B` (gate README). With
`fromFile` no telegram is sent, so this cannot happen.
