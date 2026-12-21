# Spike: activations, starting with the power tailgate (2026-12-05)

Issue #46. Related: #50 (write classes, [PR #56](https://github.com/Ryun1/bimmer-bridge/pull/56)),
the [write-gate spike](2026-11-24-write-gate.md).

**Question:** what do the activation jobs for the E61's power tailgate send, and a light and a
mirror for comparison? Could the bridge ever run a small, reviewed set of them safely?

**The short answer:** the tailgate, mirror and light activations each send one telegram
(`$30 <id> 07 …`, I/O control, short-term adjustment). Its bytes are fixed by the job's
arguments, and the job reads nothing first that changes them. So they fit an exact-telegram
list, as fault clearing does in #50. But **none of the tailgate module's jobs is momentary**:
each stays on until a second job switches it off, and `HKL_65_2` has no "return control to the
module" request at all. The tailgate module has no latch output either. The latch and the
"open tailgate" button are on the body module `KBM_60`. **Activations are feasible, but the
tailgate should not be the first one, and never through the tailgate module's pump, valve or
sensor jobs.** The mirror is the better first activation.

- `HKL_65_2` has 9 `STEUERN_` jobs. 3 simulate a button, 4 overwrite a sensor reading and 2
  drive the pump or the valve directly. Only the button jobs leave the module's own logic in
  charge.
- `KBM_60 STEUERN_DIGITAL` with `S_HKL` ("Taster Heckklappe oeffnen") simulates the tailgate
  button. It has a press (`30 16 07 01`), a release (`30 16 07 00`) and a return of control to
  the module (`30 16 00`). It is the best-shaped tailgate candidate.
- `KGM_60 STEUERN_POSITION_SPIEGEL` moves a mirror for a time given in its own argument
  (100 ms steps). It ends on its own and has a "don't move" form. It is the only momentary
  candidate found.
- Today every activation is refused at three layers: the job policy (`deny.substring:STEUER`),
  the Mac pre-flight (`would_latch`), and the telegram rule (`service`) in the agent's check,
  `XGate32.dll` and the native gate.
- **The status jobs a precondition check needs are refused today too.** All 16 `STATUS_` jobs
  of `HKL_65_2` pass the job policy, but each sends `$30 xx 01`, and the pre-flight blocks them
  (`would_latch`). The bridge cannot read the tailgate module's state at all yet.

## Status

| Step | Done? |
|---|---|
| Desk: list and decode the tailgate module's jobs | **Done**, here: static decode of all 77 jobs, dry run of every activation |
| Desk: a light and a mirror, for comparison | **Done**: `LM_AHL`, `KGM_60`, plus `KBM_60`, `CAS`, `DWA_E65` where the tailgate led |
| Desk: how today's layers treat each one | **Done**: the policy, pre-flight and telegram rule code, run on each job and telegram |
| At the car: trace what INPA sends for the tailgate | **Not done**: needs the owner. Section 7 |

Nothing was sent to the car. The VM, EDIABAS, the cable and the bridge's MCP tools were not used.

## 1. Method

The method is the same as #50's.

**Static decode.** `parsePrg` (`dev/sgbd-sweep.ts`) and `analyseJob`
(`mac-mcp/src/sgbdCode.ts`) read each job's code from the desk copy of the SGBD files. Argument
names and descriptions came from each file's info section (`ARG:`, `ARGCOMMENT:`). The car's
modules are the 43 in `expectedModules` in `config.local.json`.

**Offline dry run.** EdiabasLib's interpreter (the pinned submodule `third_party/ediabaslib`,
through `EdiabasFactory` in `engine/EdiabasLib.Native`) ran each job from the real SGBD against
a fake interface. The interface records every telegram and answers each with a positive
response: the service + `0x40`, the two bytes after the service echoed, then filler. It opens no
device. To see whether a job's bytes depend on what it reads, the filler byte was varied (`00`,
`01`, `FF`, `55`). Module tables (`_TABLE`) gave the argument values. The harness was a scratch
program (about 90 lines), not committed.

**Safety layers.** `evaluate` (`mac-mcp/src/policy.ts`) on `policy/policy.json`, `judgeCode`
(`mac-mcp/src/preflight.ts`) on each job's real code, and `TelegramRule` (`mac-mcp/src/telegramRule.ts`)
on `policy/telegrams.json`, run on every telegram from the dry run under BMW-FAST (`0x010F`),
the concept all seven SGBDs used here set (`HKL_65_2`, `KBM_60`, `KGM_60`, `LM_AHL`, `CAS`,
`DWA_E65`, `GS19B`). The TypeScript rule is the port that the agent's
`TelegramRule.cs` and the Zig `kline/src/gate.zig` share their test cases with
(`policy/telegram-cases.json`). The Zig gate itself was not run.

Limits, as in #50:

- The fake module always says yes. A real module may answer `7F 30 22`
  (conditionsNotCorrect), and the SGBD does not say when.
- The dry run shows what **one job** sends. It does not show which jobs INPA calls, in which
  order or how long apart (section 7).
- What a module does with a short-term adjustment that is never switched off is not in the SGBD.

## 2. The tailgate module, `HKL_65_2` (address `6B`)

The car has option 316 (tailgate lift), and `HKL_65_2` is in `expectedModules.byOption`. The
module is hydraulic: a pump with "open" and "close" relays, a valve and a rotation-angle sensor
(`DWG`) for the tailgate position. All requests are KWP2000 on BMW-FAST (`8n 6B F1 …`). Its
`INITIALISIERUNG` sends nothing, so each dry run below shows only the job's own telegrams.

### 2.1 All 77 jobs

| Group | Jobs (arguments) | Count |
|---|---|---|
| Identification and info (read) | `INITIALISIERUNG`, `INFO`, `IDENT`, `SERIENNUMMER_LESEN`, `ZIF_LESEN`, `ZIF_BACKUP_LESEN`, `PHYSIKALISCHE_HW_NR_LESEN`, `HARDWARE_REFERENZ_LESEN`, `DATEN_REFERENZ_LESEN`, `PRUEFSTEMPEL_LESEN`, `PRUEFCODE_LESEN`, `AIF_LESEN` (`AIF_NUMMER`), `FLASH_ZEITEN_LESEN`, `FLASH_BLOCKLAENGE_LESEN`, `DIAGNOSEPROTOKOLL_LESEN`, `DIAGNOSEPROTOKOLL_SETZEN` (`DIAG_PROT`), `SPEICHER_LESEN` (`SEGMENT`, `ADRESSE`, `ANZAHL`) | 17 |
| Fault and info memory | `FS_LESEN`, `FS_LESEN_DETAIL` (`F_CODE`), `FS_LOESCHEN`, `IS_LESEN`, `IS_LESEN_DETAIL` (`F_CODE`, `F_POS`) | 5 |
| Coding | `C_CI_LESEN`, `C_FG_LESEN`, `C_FG_SCHREIBEN` / `C_FG_AUFTRAG` (`FG_NR`), `C_AEI_LESEN`, `C_AEI_SCHREIBEN` / `C_AEI_AUFTRAG` (`COD_AE_INDEX`), `C_C_LESEN` / `C_C_SCHREIBEN` / `C_C_AUFTRAG` (`BINAER_BUFFER`), `C_CHECKSUMME` | 11 |
| Session, messages, power | `DIAGNOSE_AUFRECHT` (`SG_ANTWORT`, `FUNKTIONAL`), `DIAGNOSE_ENDE`, `DIAGNOSE_MODE` (`MODE`, `BAUDRATE`, `SPEZIFISCHE_BAUDRATE_WERT`), `NORMALER_DATENVERKEHR` (`FREIGEBEN`, `SG_ANTWORT`, `FUNKTIONAL`), `SLEEP_MODE` (`31 05 00`), `ENERGIESPARMODE` (`PRODUKTIONSMODE`, `TRANSPORTMODE`, `WERKSTATTMODE`; `31 0C ..`), `STEUERGERAETE_RESET` | 7 |
| Flashing and memory writes | `AUTHENTISIERUNG_ZUFALLSZAHL_LESEN` (`LEVEL`, `USER_ID`), `AUTHENTISIERUNG_START`, `FLASH_PROGRAMMIER_STATUS_LESEN`, `FLASH_SIGNATUR_PRUEFEN` (`BEREICH`, `SIGNATURTESTZEIT`), `FLASH_LOESCHEN`, `FLASH_SCHREIBEN_ADRESSE`, `FLASH_SCHREIBEN`, `FLASH_SCHREIBEN_ENDE`, `AIF_SCHREIBEN` (9 `AIF_…` arguments), `PRUEFSTEMPEL_SCHREIBEN` (`BYTE1`–`BYTE3`), `SPEICHER_SCHREIBEN` | 11 |
| Module status (`$30 xx 01`, ReportCurrentState) | the 16 `STATUS_` jobs in 2.2 | 16 |
| Activations (`$30 xx 07`, ShortTermAdjustment) | the 9 `STEUERN_` jobs in 2.3 | 9 |
| Calibration (`$31 FD`) | `REFERENZ_MARLIS`: "start referencing the MARLIS sensor"; answers `CONDITION_NOT_CORRECT` when the tailgate is not closed | 1 |

The standard groups are the same as in #50 and are not covered again here.

### 2.2 Status jobs (the precondition reads)

Each sends `83 6B F1 30 <id> 01` (static decode, checked by the dry run for those marked ✓) and
takes no arguments.

| Job | `<id>` | Reads (from the SGBD's result descriptions) |
|---|---|---|
| `STATUS_DWG` | `01` | rotation-angle sensor voltage, 0–5 V |
| `STATUS_TOEHKK` | `02` | button TOEHKK: 0 not pressed, 1 pressed, 2 invalid |
| `STATUS_TOEHK` | `03` | button TOEHK: 0, 1, 2 = "kein Telegramm" (no bus message) |
| `STATUS_KL30` | `04` | supply voltage at the module |
| `STATUS_IPUMPE` | `05` | pump current, 0–25.5 A |
| `STATUS_VENTIL` | `11` | valve PWM frequency and duty |
| `STATUS_PUMPE` ✓ | `12` | open relay, close relay, pump PWM |
| `STATUS_TEL_HKK` ✓ | `21` | tailgate contact from the bus: 0 open, 1 closed, 2 no message yet |
| `STATUS_TEL_TOEHKI` | `22` | driver's-area button from the bus |
| `STATUS_VFZG` ✓ | `23` | vehicle speed from the instrument cluster's message, km/h |
| `STATUS_TEMP` | `24` | outside temperature from the bus |
| `STATUS_BATT` | `25` | battery voltage from the bus |
| `STATUS_MILAGE` | `26` | mileage from the bus |
| `STATUS_KL50` ✓ | `27` | terminal 50 (starter) |
| `STATUS_KOMFORT` ✓ | `28` | comfort open / comfort close requested |
| `STATUS_COMPLETE` ✓ | `3F` | everything above in one answer, plus the module's lockouts: `STAT_SPERR_TO` (timeout), `_TASTER` (button fault), `_DWG` (sensor fault), `_WDH` (repeat lock), `_BLOCK` (blocked), `_UNTER` / `_UEBER` (under- / over-voltage), `_TEMP` (too cold), `_GESCHW` (speed) |

`STATUS_COMPLETE` is the one precondition read a tailgate activation would need from this
module: one telegram, `83 6B F1 30 3F 01`. The `STAT_SPERR_*` results show that the module has
its own lockouts for speed, voltage, cold, blocking and repeats.

### 2.3 Activation jobs

Every one sends **one telegram**, reads nothing first, and its bytes are fixed by its arguments.
Each `STEUERN_` job uses the same `<id>` as the `STATUS_` job that reads the same signal. So
each one overrides the value its status job reports.

| Job | SGBD description | Argument | Dry run sends | What it is |
|---|---|---|---|---|
| `STEUERN_TOEHK` | "Taster Heckklappe aussen" (outside tailgate button) | `TOEHK` `EIN`/`AUS` | `84 6B F1 30 03 07 01` / `84 6B F1 30 03 07 00` | button |
| `STEUERN_TOEHKK` | "Taster Heckklappe innen" (button inside the tailgate) | `TOEHKK` `EIN`/`AUS` | `84 6B F1 30 02 07 01` / `… 02 07 00` | button |
| `STEUERN_TOEHKI` | "Taster Fahrerraum" (driver's-area button) | `TOEHKI` `EIN`/`AUS` | `84 6B F1 30 22 07 01` / `… 22 07 00` | button (a bus signal, see `STATUS_TEL_TOEHKI`) |
| `STEUERN_HKK` | tailgate contact; `EIN` = closed, `AUS` = open | `HKK` | `84 6B F1 30 21 07 01` / `… 21 07 00` | **sensor override** |
| `STEUERN_DWG` | rotation-angle sensor voltage | `SPANNUNG` 0–50 (× 100 mV) | 0 → `86 6B F1 30 01 07 00 00 00`; 25 → `… 7F 00 00`; 50 → `… FF 00 00` | **sensor override** |
| `STEUERN_KL30` | "Spannung an Klemme 30" | `SPANNUNG` 0–255 (× 100 mV) | 0 → `86 6B F1 30 04 07 00 00 00`; 120 → `… C3 00 00`; 255 → `… 9F 00 00` | **sensor override** |
| `STEUERN_PUMPENSTROM` | pump current | `STROM` 0–255 (× 100 mA) | 0 → `86 6B F1 30 05 07 00 00 00`; 50 → `… 2D 00 00` | **sensor override** |
| `STEUERN_PUMPE` | drive the pump | `AUF`, `ZU` (`EIN`/`AUS`), `FREQUENZ`, `TASTVERHAELTNIS` | `EIN;AUS;250;50` → `86 6B F1 30 12 07 FA 0F 18`; `AUS;AUS;250;0` → `… FA 0F 00` | **actuator, direct** |
| `STEUERN_VENTIL` | drive the valve | `FREQUENZ`, `TASTVERHAELTNIS` | `250;50` → `86 6B F1 30 11 07 FA 64 32` | **actuator, direct** |

How `STEUERN_PUMPE` builds its last two data bytes (dry run: 13 argument sets sent, 7 more
refused with `ERROR_ARGUMENT`): byte 7 is
`500 − FREQUENZ` (250 → `FA`, 245 → `FF`, 299 → `D1`). The last byte is `10` for `AUF`, `20`
for `ZU`, plus the duty scaled to `0`–`F` (0 → `0`, 25 → `4`, 50 → `8`, 100 → `F`).

**Momentary or latching.** All nine are ShortTermAdjustment (`07`). The SGBD has **no**
ReturnControlToECU (`$30 xx 00`) request in any job. A static scan of all 43 modules for a `$30`
request with `00` after its identifier found one in 13 modules, but not in `HKL_65_2`, `KGM_60`
or `LM_AHL`. The only way to end an activation is the same job with `AUS` or `0`.
What the module does if that never comes (a timeout, KL15 off, sleep) is not in the SGBD.

**The arguments are not checked safely.** `STEUERN_PUMPE` rejects frequencies 240 and 300,
though its description says "240 bis 300". It accepts 241, and 241 gives byte 7 = `03`, because
`500 − 241` is wrapped to one byte. An argument inside the documented range sends a very
different value. Only exact argument sets, never ranges, could be reviewed.

**Which jobs keep the module's protections.** The three button jobs ask the module to do what
the button does. Its own lockouts (2.2) then decide. The four sensor overrides tell the module
something false about the tailgate. For example, `STEUERN_PUMPENSTROM` sets the pump current
the module sees, and a block is detected from that current. `STEUERN_HKK` sets whether the
tailgate is shut. The two actuator jobs drive the pump or the valve directly. It is an inference,
not a measurement, that the module's lockouts are bypassed then. Either way these six must never
be allowed.

## 3. Where the tailgate latch is: `KBM_60` (address `72`)

The HKL's status results include no latch or lock output. `STATUS_TOEHK` can answer "kein
Telegramm", so even the outside button reaches the HKL as a bus message. The body module
`KBM_60` has the button and the latch. Its `IODigitalSignaleFuerSchreiben` table lists, among
others, `0x16 S_HKL` "Taster Heckklappe oeffnen", `0x19 S_HKLK` "Heckklappenkontakt",
`0x1B S_SCA_HK` "Schalter SCA Heck oder Heckscheibe oeffnen (Touring)", `0x5B OUT_ZV_MOT_HS`
"Oeffnen Heckscheibe" and `0x60 OUT_ZV_MOT_HKL` "Status ZV_HKL".

`KBM_60 STEUERN_DIGITAL` (`ORT`, `DIGITALWERT`) is the only job decoded here with the full
pattern: on, off, and return of control. Its description says: "Fehlt das Argument DIGITALWERT so wird die Kontrolle … der ECU
zurueckgegeben" (no value gives control back to the module).

| Arguments | Dry run sends |
|---|---|
| `S_HKL;ein` | `84 72 F1 30 16 07 01` |
| `S_HKL;aus` | `84 72 F1 30 16 07 00` |
| `S_HKL` | `83 72 F1 30 16 00` (ReturnControlToECU) |
| `OUT_ZV_MOT_HKL;ein` | `84 72 F1 30 60 07 01` |
| `OUT_ZV_MOT_HKL;aus` | `84 72 F1 30 60 07 00` |
| `OUT_ZV_MOT_HKL` | `83 72 F1 30 60 00` |

One job, chosen by `ORT`, drives window motors, the wiper, the latch and the rear-window lock.
As with `31 30` on the DME in #50, only exact telegrams are safe. `OUT_ZV_MOT_HKL` drives the
latch motor directly, so it would open a locked car's tailgate. It is not a candidate.
`S_HKL` simulates the button, so the car's own logic (locked or not) still decides.

`KBM_60 STATUS_INPUT_DIGITAL_KBM` (`83 72 F1 30 01 01`) reads the module's inputs, the button
and the tailgate contact among them.

## 4. Other candidates: a light, a mirror, the locks

| Module (address) | Job and arguments | Dry run sends | Reads first? | Ends on its own? |
|---|---|---|---|---|
| `KGM_60` (`00`) | `STEUERN_POSITION_SPIEGEL` `SPIEGEL_FA;LINKS;5` | `88 00 F1 30 06 07 11 19 05 00 00` | no | **yes**: the third argument is the run time in 100 ms steps |
| `KGM_60` | `… SPIEGEL_FA;RECHTS;5` | `88 00 F1 30 06 07 11 29 05 00 00` | no | yes |
| `KGM_60` | `… SPIEGEL_FA;NEUTRAL;0` ("Spiegel nicht bewegen") | `88 00 F1 30 06 07 11 09 00 00 00` | no | a stop |
| `KGM_60` | `… SPIEGEL_FA;LINKS;256` | `88 00 F1 30 06 07 11 19 00 00 00` | no | the time wraps to 0; no range check |
| `KGM_60` | `STEUERN_POSITION_DIREKT_SPIEGEL` `SPIEGEL_FA;100;100` | `87 00 F1 30 06 07 22 64 64 00` | no | moves to a position |
| `LM_AHL` (`70`) | `STEUERN_LAMPEN_DIGITAL` `AUSGANG_FRA_LINKS_HINTEN;ein` (rear left indicator) | `83 70 F1 22 34 01`, then `85 70 F1 30 01 07 0A 72` | **yes**, a read (`22 34 01`); the second telegram was the same for all four filler bytes | no: `…;aus` sends `85 70 F1 30 01 07 0A 00` |
| `LM_AHL` | `STEUERN_AL_EINSCHALTEN` `ein` / `aus` (dipped beam) | `84 70 F1 30 12 07 01` / `… 12 07 00` | no | no |
| `KGM_60` | `STEUERN_ZENTRALVERRIEGELUNG` `ER` (unlock) / `VR` (lock) | `84 00 F1 30 08 07 01` / `… 08 07 03` | no | a lock action |
| `CAS` (`40`) | `STEUERN_ZV_MASTER` `1` (unlock) | `82 40 F1 21 A1`, then `89 40 F1 30 02 07 00 08 00 00 00 00`, then `82 40 F1 21 A1` | **yes**: the 6 bytes are built from the state it reads | – |
| `DWA_E65` (`41`) | `STEUERN_SIGNAL_HK_REVERSIEREN` (alarm sounds the "tailgate reversing" double tone 3 times) | `83 41 F1 31 FD 00` | no | yes, by its description |

- **The mirror ends on its own** and has a stop form. A run of at most 25.5 s, by the
  module's own timer, is the closest thing to a momentary activation on this car. The wrap at
  256 shows again that only exact arguments are safe.
- **The lamp jobs latch**, like the HKL's, and have no return-control form.
- **`CAS STEUERN_ZV_MASTER` is not an exact telegram.** With filler `00`, arguments `1`
  (unlock) and `2` (lock) sent the same bytes. With `01`, `1` sent `… 00 00 …` and `2` sent
  `… 00 08 …`. With `FF` both sent `… 00 00 …`. With `55` the job sent only the read and returned
  "Unplausible status". The bytes depend on the state the job reads, as #50 found for
  `EHC_E65 FAHRZEUG_HOEHE_ABGLEICHEN`.
- Unlocking the car (`ZENTRALVERRIEGELUNG`, `ZV_MASTER`) is a security action, not a test.
  It stays out of scope.

## 5. How today's layers treat each one

| Job | Job policy (Mac and agent) | Mac pre-flight | Telegram rule (agent check, `XGate32.dll`, native gate) |
|---|---|---|---|
| `HKL_65_2` all 9 `STEUERN_` | refused, `deny.substring:STEUER` | `would_latch` (`$30 <id>`) | every dry-run telegram refused, reason `service` |
| `HKL_65_2 REFERENZ_MARLIS` | refused, `default_deny` | `would_latch` (`$31 FD`) | `82 6B F1 31 FD` refused, `service` |
| `KBM_60 STEUERN_DIGITAL` | refused, `deny.substring:STEUER` | `would_latch` | `30 16 07 01`, `30 16 00`, `30 60 07 01` refused, `service` |
| `KGM_60 STEUERN_POSITION_SPIEGEL`, `STEUERN_ZENTRALVERRIEGELUNG` | refused, `deny.substring:STEUER` | `would_latch` | refused, `service` |
| `LM_AHL STEUERN_LAMPEN_DIGITAL`, `STEUERN_AL_EINSCHALTEN` | refused, `deny.substring:STEUER` | `would_latch` | the `22 34 01` read allowed; the `30 …` refused, `service` |
| `CAS STEUERN_ZV_MASTER` | refused, `deny.substring:STEUER` | `not_checked` (1 send could not be read) | `21 A1` allowed; `30 02 07 …` refused, `service` |
| `DWA_E65 STEUERN_SIGNAL_HK_REVERSIEREN` | refused, `deny.substring:STEUER` | `would_latch` (`$31 FD`) | refused, `service` |
| **`HKL_65_2` all 16 `STATUS_`** | **allowed** (`allow.pattern`, description screen) | **`would_latch`**: `job_would_latch`, nothing sent (`preflight` defaults to `enforce`) | refused, `service`: `$30` is allowed only as the two reviewed exact telegrams (`NVE_65`, `IHKA60`) |
| `KBM_60 STATUS_INPUT_DIGITAL_KBM`, `KGM_60 STATUS_SPIEGEL`, `KGM_60 STATUS_ZENTRALVERRIEGELUNG` | allowed (`allow.pattern`) | `would_latch` | refused, `service` |
| `GS19B STATUS_WH_POSITION` (selector lever position) | allowed (`allow.pattern`) | `not_checked` | `82 18 F1 1A 80` and `82 18 F1 21 17` allowed (read services) |
| `HKL_65_2 FS_LESEN`, `IDENT` | allowed (`allow.global`) | `clear` | allowed |

Of `HKL_65_2`'s 77 jobs, the pre-flight finds 12 that the policy allows and that are clear
(identification, fault and info memory). It blocks all 16 `STATUS_` jobs. So the first thing
to stop an activation today is the job policy, by name. Behind it the pre-flight and the
telegram rule refuse it again by its bytes. On the VM a telegram that got past the pre-flight
would be stopped by `XGate32.dll`, when installed, before it is sent. The agent's trace check
would catch it after it was sent and latch the agent. Natively, `kline/src/gate.zig` stops it
and latches. That is three independent refusals, as rule 2 and rule 3a intend.

## 6. Design, refining #46

### 6.1 What can never be an entry

| Never | Why (found here) |
|---|---|
| A job name or pattern | `STEUERN_` covers button presses, sensor overrides and direct motor drive in one module; `STEUERN_DIGITAL` on `KBM_60` covers window motors, wiper and latch by one argument |
| An argument range | `STEUERN_PUMPE` 241 Hz sends `03` in place of `FA`–`D1`; mirror time 256 sends `00` |
| A sensor override (`HKL_65_2 STEUERN_HKK`, `_DWG`, `_KL30`, `_PUMPENSTROM`) | it tells the module something false about the tailgate |
| A direct actuator drive (`HKL_65_2 STEUERN_PUMPE`, `_VENTIL`; `KBM_60 OUT_ZV_MOT_HKL`) | it goes around the module's lockouts and, for the latch, the car's lock state |
| A job whose bytes depend on a read (`CAS STEUERN_ZV_MASTER`) | the telegram can't be reviewed in advance (#50, coding) |
| Calibrations and modes (`REFERENZ_MARLIS`, `ENERGIESPARMODE`, `SLEEP_MODE`) | #50's adaptation class or a mode change, not an activation |
| Lock and unlock | a security action, not a test |
| A functional address (`EF`) | as in #50 |

### 6.2 An activation entry

An entry is a reviewed **sequence**, not a job: the start telegram, the stop telegram(s), the
longest time between them, and the precondition reads. The tool sends the whole sequence in
**one request**, so Claude never holds a module in an override between calls. Candidates, in
the order to try them:

| Entry | Start | Stop | Ends on its own? |
|---|---|---|---|
| Mirror, driver's side, left 0.5 s (`KGM_60 STEUERN_POSITION_SPIEGEL` `SPIEGEL_FA;LINKS;5`) | `00`: `30 06 07 11 19 05 00 00` | `00`: `30 06 07 11 09 00 00 00` (`NEUTRAL`), as a safety net | yes, by the module's timer (to confirm, section 7) |
| Mirror back (`…;RECHTS;5`) | `00`: `30 06 07 11 29 05 00 00` | as above | yes |
| Tailgate button press (`KBM_60 STEUERN_DIGITAL` `S_HKL;ein`) | `72`: `30 16 07 01` | `72`: `30 16 07 00`, then `72`: `30 16 00` | no |
| Tailgate, HKL's own button (`HKL_65_2 STEUERN_TOEHK` `EIN`), only if the trace shows INPA uses it | `6B`: `30 03 07 01` | `6B`: `30 03 07 00` (no return-control form exists) | no |

The address and data form is the one `policy/telegrams.json`'s `exact` entries already use. It
goes in a **separate** file (for example `policy/activations.json`) with its own version and
hash, so the read rule is unchanged, as #46 asks.

### 6.3 Stop handling: what the gate must do differently

Today a refusal **latches**. The native gate refuses every later send on the handle, and the VM
agent refuses every later request until it restarts. For reads that is right. For an activation
it is dangerous: if anything between the start and the stop is refused, the stop is refused
too, and the module is left in its override. So:

- The stop telegrams of the running entry must pass even after a latch, and only they.
- Nothing else may be sent between start and stop: no tester-present and no other job. The
  sequence is fixed.
- If the process dies between start and stop, nothing sends the stop. Natively a job still busy
  10 s after it was broken off ends the process (`EdiabasService.BreakGraceMs`). On the VM, a
  BMW tool appearing stops the job with `apiBreak`. Either can come between start and stop. So
  an entry whose module does not end the override on its own (all three tailgate entries)
  needs the at-car answer to "what happens if the stop never comes" before it is allowed.
- Prefer an entry that ends on its own (the mirror). Prefer one with a ReturnControlToECU
  (`30 xx 00`) stop (`KBM_60`) over one with only "off" (`HKL_65_2`).

### 6.4 Preconditions, and where to read them

| Precondition | Read by | Readable today? |
|---|---|---|
| Ignition state, battery voltage | `ediabas_vehicle_status` (`UTILITY STATUS_ZUENDUNG`, `STATUS_UBATT`, `NVE_65 STATUS_BORDNETZSPANNUNG`) | yes |
| Selector lever in P | `GS19B STATUS_WH_POSITION` (`82 18 F1 21 17`) | yes, by its bytes (pre-flight `not_checked`) |
| Speed 0, no starter, voltage at the module, tailgate shut, no lockout active | `HKL_65_2 STATUS_COMPLETE` (`6B`: `30 3F 01`) | **no**: the pre-flight blocks it |
| Button and contact inputs as the body module sees them | `KBM_60 STATUS_INPUT_DIGITAL_KBM` (`72`: `30 01 01`) | **no** |
| Car locked or not | `KGM_60 STATUS_ZENTRALVERRIEGELUNG` (`00`: `30 27 01`) | **no** |
| Mirror state | `KGM_60 STATUS_SPIEGEL` (`00`: `30 24 01`, `30 29 01`) | **no** |

The missing reads are `$30 xx 01` reads. Adding them is the existing process for
`policy/telegrams.json` (reviewed exact telegrams, like `NVE_65`'s `30 91 01 01`). It is a
change to the read rule, not an activation. It is worth doing first anyway: the bridge cannot
read the tailgate module's state at all today. The write-gate spike warns that `$30`'s option
byte can't be trusted from the name, so each one needs the same at-car check `NVE_65`'s had.

### 6.5 The rest of #46's ideas, unchanged

A separate tool (`ediabas_activate`) that `ediabas_job` can't reach. Off by default, switched on
in the VM or native config by the owner. The owner confirms each call at the car and watches.
Audit lines on both sides mark it as an activation. This changes [safety.md](../../safety.md)
rule 2 ("no … activations"), so it needs its own safety review before any code.

### 6.6 Against #50

| | #50 fault clear | Activation (here) |
|---|---|---|
| Telegrams | one fixed per module (`14 FF FF`) | one fixed per start, one or two per stop |
| Reads first | no | no, except jobs that are not candidates (`LM_AHL`, `CAS STEUERN_ZV_MASTER`) |
| Leaves state behind | the cleared memory; no undo | an override until the stop, unless the module times it out |
| Session, authentication | default session, none | default session, none |
| Name tells you the class | no (`LOESCHEN` = `FLASH_LOESCHEN` too) | no (`STEUERN_` = sensor override too) |
| Shape of the safety case | exact telegram, back up by reading | exact **sequence**, stop must always pass, precondition reads |

## 7. Open questions for the owner at the car

As in #50, the first step at the car is a trace of a BMW tool, not a bridge activation.
`IfhTrace` is already 3 in the VM; leave it there.

1. **Which job does INPA use to open the tailgate?** The owner runs INPA's tailgate activation by
   hand (the HKL or the body module screen), then reads `IFH.trc` with `vm_logs_read` before
   any other `ediabas_*` call, and lists it with `parseIfhTrace` (`dev/telegrams-lib.ts`). Is it
   `30 03 07 01` to `6B`, `30 16 07 01` to `72`, or something else? How long between press and
   release, and does INPA send `30 16 00`?
2. **Is a held button one press?** With `07 01` held, does the tailgate open once, or do
   nothing until release?
3. **What if the stop never comes?** Does the HKL or the KBM end a short-term adjustment on its
   own: after a time, at KL15 off, or at sleep? This decides whether the tailgate entries can
   ever be allowed (6.3).
4. **What state must the car be in?** Unlocked? KL15 on, or KL R enough? Engine off? Does the
   module answer `7F 30 22` (conditionsNotCorrect) when it is not, or accept and do nothing?
5. **Do the lockouts apply when the open comes from diagnosis?** Speed above 0
   (`STAT_SPERR_GESCHW`), blocking (`STAT_SPERR_BLOCK`, does it still reverse on an
   obstacle), cold, low voltage.
6. **Does the mirror stop by itself** after the time in the argument? Does `NEUTRAL` stop it early?
7. Do `STATUS_COMPLETE` on `6B` and `STATUS_INPUT_DIGITAL_KBM` on `72` answer as described
   (a positive `70 3F 01 …` and `70 01 01 …`), so they can be reviewed as exact reads?

## 8. Recommendation

**Feasible, with a narrower first step than #46 suggests.**

1. **Reads first.** Review `6B`: `30 3F 01` (`HKL_65_2 STATUS_COMPLETE`) and `72`: `30 01 01`
   (`KBM_60 STATUS_INPUT_DIGITAL_KBM`) at the car as exact reads in `policy/telegrams.json`, as
   `NVE_65`'s was. This has value without activations (tailgate diagnosis) and gives the
   preconditions.
2. **Trace INPA's tailgate activation** (section 7, question 1), with the owner, by hand.
3. **First activation: the mirror**, not the tailgate. It is one telegram and ends on its own.
   It cannot pinch anyone. It would prove the tool, the separate list, the stop that always
   passes and the audit lines.
4. **Tailgate second**, as the `KBM_60` button press with release and return of control. Only
   after question 3 is answered, and never through the HKL's pump, valve or sensor jobs.

Everything here keeps to #50's rules: exact telegrams, a separate list, nothing by name,
nothing functional, owner at the car. It changes safety.md rule 2, so a safety review comes
before any code.

## 9. Limits of this spike

- The dry-run answers are invented. No module was asked.
- Which signal each button name is (TOEHK outside, TOEHKK inside the tailgate, TOEHKI driver's
  area) comes from the SGBD's German descriptions, not from wiring diagrams.
- That the sensor overrides and direct drives go around the HKL's lockouts is inferred from
  what they set, not tested.
- Only the modules on the tailgate's path, one light module and one mirror module were
  decoded. Other `STEUERN_` jobs on the car's 43 modules were listed by name only.
