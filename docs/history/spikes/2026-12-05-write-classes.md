# Spike: how the BMW tools clear faults, adapt, code and flash (2026-12-05)

Issue #50. Related: #46 (activations), the [write-gate spike](2026-11-24-write-gate.md).

**Question:** what do clearing faults, writing adaptations, coding and flashing actually send to
the E61's modules, and could the bridge ever do any of it safely?

**The short answer:**

- **Fault clearing is one fixed telegram per module**: `14 FF FF` (fault memory) or `31 06 00`
  (info memory). It runs in the default session, with no authentication and no reset, and reads
  nothing first. It can be allowed as an exact, reviewed telegram. It cannot be undone; the only
  backup is a full fault read first. **This class is feasible first.**
- **Individual adaptations and resets** are mostly one telegram fixed by the job's arguments
  (`31 30 00 10 00` registers a battery replacement on the DME). They too can be exact telegrams.
  They cannot be undone, and their preconditions are physical (wheel straight, car level) and are
  not in the SGBD. **Feasible second, one reviewed job at a time.**
- **Coding sends no session change and no authentication.** It is a plain `2E 30xx <block>` write
  per coding block, and `C_C_AUFTRAG` reads each block back to check it. The bytes are data,
  though, so no one can review the telegram list in advance. It needs a different safety
  argument: "write back exactly the bytes read in this session", or "a reviewed bit change of
  them". It can be undone from a read-back backup. **Feasible only after a coding trace, and
  third.**
- **Flashing changes session (`10 85`), switches off normal messages (`28`, to one module or,
  with an argument, to the functional address `EF` and so to every module), authenticates with
  a seed and a key (`31 07` / `31 08`), then erases and writes the flash.** The key depends on the
  seed, so the messages can't be reviewed in advance, and losing power or the connection partway
  through leaves a module with an erased program. **It stays in WinKFP.**

No job on the E61's 43 modules sends `$27` SecurityAccess. No request in any job's code uses
it, and where a description mentions `$27` it is a local identifier (`$30 $27 …`,
"LocalIdentifier $27"), not the service. On this car the only thing that needs a key is
flashing, through the `$31 07`/`$31 08` routines.

## Status

| Issue step | Done? |
|---|---|
| 1. Desk: decode the SGBD jobs | **Done**, here. Static decode of every job, plus an offline dry run of the important ones (below) |
| 2. At the car: the owner traces one fault clear by hand with `IfhTrace=3` | **Not done**: it needs the owner at the car. Procedure in section 6 |
| 3. Don't disassemble NCS Expert, WinKFP or INPA | Kept. Nothing of theirs was opened |

Nothing was sent to the car. The VM and EDIABAS were not used.

## 1. Method

**Static decode.** Every job in the SGBD files of the car's 43 modules (`expectedModules` in
`config.local.json`: 40 always, plus `HKL_65_2`, `PGS_65_2` and `TELE60_2`) was decoded: 3,862
jobs from the desk copy of `C:\EDIABAS\Ecu`. The tools were `parsePrg` from `dev/sgbd-sweep.ts`
and `analyseJob` from `mac-mcp/src/sgbdCode.ts`, the same reader and straight-line replay the
pre-flight uses. Argument descriptions came from each file's info section.

**Offline dry run.** The straight-line replay doesn't follow jumps. It missed the
`FS_LOESCHEN` send on 31 of the 41 SGBDs and saw the telegram there only as a constant. So the
important jobs were also *run*: EdiabasLib's interpreter (the pinned submodule
`third_party/ediabaslib`, via `EdiabasFactory` in `engine/EdiabasLib.Native`) ran the real job
from the real SGBD against a fake interface. That interface records every telegram and answers
each with a positive response (service + `0x40`, the first two request bytes echoed, zeros
after). It opens no device. The harness was a scratch program, not committed; it is about 80 lines
on top of `EdiabasFactory` and an `EdInterfaceBase` subclass like `CaptureInterface`.

The dry run has limits:

- The fake ECU always answers "yes" with filler bytes, so a job that branches on the answer takes
  the all-good path. A job that parses the answer may fail instead: `EHC_E65
  FAHRZEUG_HOEHE_ABGLEICHEN` stopped at a data error after its 8th read.
- It shows what **one job** sends. It does not show **which jobs, in which order**, INPA, Tool32,
  NCS Expert or WinKFP call. Only a real trace (step 2) shows that.
- The first telegram of a run is often `82 xx F1 1A 80`. That is the SGBD's `INITIALISIERUNG`
  (an ident read), sent once when EDIABAS loads the SGBD; it is not part of the job.

## 2. Write services on the car's 43 modules

Modules and jobs whose code sends or holds a request with that service (static decode; a job
counts once per service):

| Service | Modules | Jobs | What it is used for |
|---|---|---|---|
| `$14` ClearDiagnosticInformation | 41 | 45 | `FS_LOESCHEN` (41), `FS_LOESCHEN_EINZELN` (2), and `AFS_90`'s `FS_MPC_LOESCHEN` and `FS_NEC_LOESCHEN` |
| `$31` StartRoutineByLocalIdentifier | 43 | 492 | info/history memory clear, adaptations, authentication, flash erase, and many reads |
| `$2E` WriteDataByCommonIdentifier | 41 | 254 | coding blocks, CBS reset, change index |
| `$3B` WriteDataByLocalIdentifier | 39 | 176 | VIN (`C_FG_SCHREIBEN`), module-specific writes |
| `$3D` WriteMemoryByAddress | 32 | 41 | `SPEICHER_SCHREIBEN`: raw memory write by address |
| `$34` / `$36` / `$37` download | 41 | 41 / 29 / 41 | flashing |
| `$10` StartDiagnosticSession | 36 | 69 | `DIAGNOSE_MODE` (`85` = programming), some `87` |
| `$11` ECUReset | 43 | 63 | `STEUERGERAETE_RESET`, and the end of some adaptations |
| `$29` / `$28` normal message transmission | 43 / – | 43 / – | `NORMALER_DATENVERKEHR`. The counts are for `$29`; the static decode never sees `$28`, which the job builds at run time and the dry run sent |
| `$85` ControlDTCSetting | 17 | 17 | |
| **`$27` SecurityAccess** | **0** | **0** | not used on this car |

A name says little about the class. `LOESCHEN` ("clear") appears in `FS_LOESCHEN` (fault memory) and
in `FLASH_LOESCHEN` (erases the program flash, on 41 modules). It is also in
`STEUERN_ADAPTIONEN_LOESCHEN_NEU` (adaptations) and `BT_PAIRED_DEVICES_LOESCHEN`. Any write class
has to be allowed by exact telegram, not by job name.

## 3. Each class, as the dry run sent it

`xx` is the module's address. All requests are KWP2000 on BMW-FAST (`8n xx F1 …`); no DS2 was
seen.

### 3.1 Clearing faults

| Job | Modules | Sends | Notes |
|---|---|---|---|
| `FS_LOESCHEN` | 41 | `83 xx F1 14 FF FF` | all stored faults of that module |
| `IS_LOESCHEN` | 30 | `83 xx F1 31 06 00` | info (shadow) memory |
| `HS_LOESCHEN` | 2 (`DWA_E65`, `AFS_90`) | `83 xx F1 31 03 00` | history memory |
| `FS_LOESCHEN_EINZELN` | 2 (`FAS_PLX`, `BFS_PLX`) | `83 xx F1 14 9E 48` for argument `0x9E48` | one fault |
| `AFS_90 FS_MPC_LOESCHEN` / `FS_NEC_LOESCHEN` | 1 | `83 16 F1 14 FF 00` / `83 16 F1 14 FF 01` (static decode) | only one of the module's two processors' fault memories; the group bytes differ from `FF FF` |
| `E60 FS_LOESCHEN_FUNKTIONAL` | functional | `C3 EF F1 14 FF FF`, then listens for every answer | **every module at once** |
| `E60 IS_LOESCHEN_FUNKTIONAL` | functional | `C3 EF F1 31 06 00` | every module |

- **Sequence:** one telegram. Default session, no authentication, no reset, no checksum.
- **State read first:** none. Each telegram is the same every time for a given address.
- **Undo:** none. The only backup is reading `FS_LESEN` and `IS_LESEN` first, which the bridge
  already stores in its fault history. A fault that is still present sets itself again.
- **Preconditions:** none in the SGBD. Ignition on (KL15) to reach the module. Whether a module
  refuses with the engine running (a negative answer `7F 14 22`, conditionsNotCorrect) is for
  step 2 to see.
- **The functional form must never be allowed.** One telegram to `EF` clears every module on the
  bus, including ones the owner didn't look at.

### 3.2 Adaptations and resets (a sample)

| Job | Sends | Notes |
|---|---|---|
| `N62_TUE ADAP_SELEKTIV_LOESCHEN 0x01;0;0` | `85 12 F1 31 30 01 00 00` | the 3 bytes choose which adaptations are erased |
| `N62_TUE STEUERN_BATTERIETAUSCH_REGISTRIEREN` | `85 12 F1 31 30 00 10 00` | the same routine, one bit: register a new battery |
| `N62_TUE CBS_RESET Batt` | `8F 12 F1 2E 10 01 01 08 64 1F 80 00 0F FF 0F 3F FF 00` | CBS v4 |
| `KOMB60 CBS_RESET Oel;100;31;255;255` | `89 60 F1 2E 10 01 01 01 64 1F FF FF` | CBS v1–3; the code also holds a `10 87 05` session change for one branch |
| `SZL_60 ABGLEICH_LENKWINKELSENSOR` | `82 02 F1 31 43` | needs `…_RUECKSETZEN` first and the wheel straight |
| `RLS_E65 INIT_REGENSENSOR` | `82 45 F1 31 FA` | |
| `GS19B STEUERN_LERNFUNKTIONEN_RUECKSETZEN` | `82 18 F1 31 0F` | resets all gearbox adaptations |
| `EHC_E65 FAHRZEUG_HOEHE_ABGLEICHEN 5;5;2` | 9 reads (`22 38 21` … `22 31 26`), then `30 42 08 …`, `30 43 08 …`, then `11 01` | several steps; it measures, adjusts, then resets the module. The dry run saw the first 8 reads, then stopped with a data error; the 9th read, the `30 42`/`30 43` adjustments and the `11 01` reset come from the static decode, which doesn't follow jumps |

- **Sequence:** mostly one telegram in the default session, no authentication. Some are several
  steps and end with an ECU reset (`EHC_E65`, `GS19B RESET_EGS` = `11 01`).
- **State read first:** usually none; the arguments fix the bytes, so each argument set is one
  exact telegram. `FAHRZEUG_HOEHE_ABGLEICHEN` depends on values it reads first.
- **Undo:** none. Erased adaptations are relearned by driving. A CBS reset could be undone only
  by writing the old values, which the job does not read.
- **Preconditions:** physical, and found in BMW's repair instructions rather than the SGBD
  (wheel straight, car on level ground, engine off or warm gearbox). Each job needs its own
  review.
- The same service and job can do very different things with different bytes: `31 30` on the
  DME erases adaptations or registers a battery, depending on 3 bytes. Only exact telegrams
  are safe.

### 3.3 Coding

The standard coding jobs (`C_FG_*`, `C_AEI_*`, `C_C_*` in `_LESEN`, `_SCHREIBEN` and `_AUFTRAG`
forms) are in 38 of the 43 SGBDs. NCS Expert passes a binary buffer: a 21-byte header, the
data, and `03`. The code checks the block address at bytes 18–19 (LSB first), not 17–20 as the
job description says, and requires the buffer length to be the data length + 22.

| Job | Sends | Notes |
|---|---|---|
| `C_C_LESEN` (block `3000`) | `83 xx F1 22 30 00` | read one coding block (`3000`–`3EFF`); the job then returned `ERROR_BIN_BUFFER`, as the fake answer's length did not match the 8 bytes asked for |
| `C_C_SCHREIBEN` (block `3000`, 8 bytes) | `8B xx F1 2E 30 00 11 22 33 44 55 66 77 88` | one telegram, the block as given |
| `C_C_AUFTRAG` (same) | the same `2E`, then `22 30 00` | reads back and returns `ERROR_VERIFY` if it differs (the fake ECU's answer did) |
| `C_AEI_LESEN` / `C_AEI_SCHREIBEN` | `22 3F FF` / `2E 3F FF <2 bytes>` | the coding change index |
| `C_FG_LESEN` / `C_FG_SCHREIBEN` | `1A 90` / `3B 90 <VIN>` | the VIN stored in the module |
| `C_CHECKSUMME` (7 modules: `NVE_65`, `DWA_E65`, `CID_60`, `KOMB60`, `AFS_90`, `HUD_60`, `HKL_65_2`) | nothing | computes a checksum **into the buffer on the tester**; it goes out inside the data |
| `SET_ENDE_CODIERUNG` (`CCC_60`, `CCCA60`, `CCCG60`, `ASK_60`) | `2E F0 03 00`, `2E F0 06`, `2E F0 60 00` | "store coding data" at the end, on the head units |

- **Sequence:** one `2E` per block, default session, no authentication, no session change
  and no reset. The head units add one end-of-coding `2E F0 …` write ("store coding data"). `_AUFTRAG` adds a read-back check.
- **State read first:** the job reads nothing first, but the telegram carries data. The
  bytes NCS Expert sends come from its own data (the vehicle order and the module's coding
  tables), so no fixed list can contain them in advance.
- **Undo:** yes, as long as the module still answers: read every block first (`C_C_LESEN`), and
  restoring is the same `2E` with the bytes read. A checksum, where there is one, is in those
  bytes already.
- **Preconditions:** none in the SGBD beyond a reachable module. Voltage support is advisable for
  long sessions.
- **Not known yet:** how many blocks and bytes each module has, and whether NCS Expert writes every
  block or only changed ones. It is also unknown whether it calls `_AUFTRAG` or `_SCHREIBEN`, and
  whether it writes the change index and VIN as well. A coding trace (read only, then optionally a
  write of the existing coding) answers these. Issue step 2 puts that after this spike.

### 3.4 Flashing (reading only, to understand it)

| Job | Sends |
|---|---|
| `AUTHENTISIERUNG_ZUFALLSZAHL_LESEN 3` | `83 xx F1 31 07 03`: the module answers a random number (the seed) |
| `AUTHENTISIERUNG_START` | `80 xx F1 42 31 08 <key bytes>`: the key, which the tester computes from the seed. The dry run was given 64 made-up bytes and sent them all; the real key length was not checked |
| `DIAGNOSE_MODE ECUPM` | `82 xx F1 10 85`: programming session; the module resets and is unreachable for its reset time |
| `NORMALER_DATENVERKEHR nein;ja;nein` | `82 xx F1 28 01`: that module stops its normal messages (`ja;ja;nein`, `FREIGEBEN=ja`, sends `82 xx F1 29 01` to start them again) |
| `NORMALER_DATENVERKEHR nein;nein;ja` | `C2 EF F1 28 02`, functional, with no answer: **every module stops its normal messages**. Which form WinKFP uses was not observed |
| `FLASH_LOESCHEN` | `31 02 …`: erases the flash |
| `FLASH_SCHREIBEN_ADRESSE` / `FLASH_SCHREIBEN` / `FLASH_SCHREIBEN_ENDE` | `34 …` / `36 …` (repeated) / `37 …` |
| `FLASH_SIGNATUR_PRUEFEN`, `FLASH_PROGRAMMIER_STATUS_LESEN` | `31 09 …`, `31 0A` |
| `STEUERGERAETE_RESET` | `11 01` |
| `SPEICHER_SCHREIBEN` (38 modules; the static decode saw its `3D` request in 32) | `3D …`: raw write to a memory address. Not a flashing step, but in the same class |

Every one of the 43 SGBDs has an `Authentisierung` table listing four kinds (`Keine`,
`Simple`, `Symetrisch`, `Asymetrisch`). Which kind a module uses is chosen in the job's code
and was not worked out per module. Every kind except `Keine` is a seed and key.

- **State read first:** yes. The key depends on the seed, and the bridge does not have the key
  material and must not get it.
- **Undo:** none partway through. After `FLASH_LOESCHEN` the module has no program until the
  download completes and the signature checks out.
- **Conclusion:** as the issue expected, nothing the bridge adds protects against losing power or
  the connection partway through. Flashing stays in WinKFP. The order WinKFP calls these jobs
  in was not observed and won't be traced.

## 4. Answers to the issue's questions

| Class | Exact telegram sequence? | Depends on state read first? | Undo | Preconditions | Could go through the bridge? |
|---|---|---|---|---|---|
| Fault clear | yes: one fixed telegram per address | no | none; back up by reading first | KL15 on; engine state to confirm | **yes, first** |
| Single adaptation / reset | yes per argument set; some are multi-step with a reset | usually no | none | physical, per job | **yes, second, job by job** |
| Coding | one `2E` per block, plus a read-back | the bytes are data | yes, from a read-back backup | module reachable; voltage support | **maybe, third**, under a new argument (restore exactly what was read, or a reviewed bit change), after a coding trace |
| Flashing | no: seed and key, programming session, `28` (possibly to every module) | yes | no | stable power and connection | **no** |

## 5. What it means for a design (following #46)

- **Fault clearing fits the gate's `exact` shape** (an address plus data bytes). It must still go
  in a **separate** write allow-list, behind a separate tool (for example
  `ediabas_clear_faults`), so that `policy/telegrams.json` and its read rule stay untouched.
  Today the gate refuses `$14` and `$31`, so a clear would latch the agent. That is right for
  the read tools.
- **Never allow a write to a functional address** (`EF`, `ED`). Allowed addresses would be the
  ones the owner reviewed, one module at a time.
- **Never allow by job name.** `LOESCHEN` covers `FLASH_LOESCHEN`.
- **Precondition reads before a write:** `ediabas_vehicle_status` (KL15, battery voltage).
  **Backup:** `FS_LESEN` and `IS_LESEN` of that module stored in the fault history. **After:** read
  again and show what came back.
- **Owner at the car, confirming each call**, off by default through the VM config, audit lines
  marked as writes on both sides, as #46 sets out.
- This changes [safety.md](../../safety.md) rule 2 ("no writes"), so it needs its own safety
  review before any code.

## 6. Step 2, at the car, by the owner (not done)

**Decided 2026-12-07:** this step is a separate, later session at the car. It is not part of
trip E (the Zig engine's first reads, roadmap P6).

One fault clear, traced, on a low-stakes module whose faults the bridge has already read and
stored. `IfhTrace` is already 3 in the VM's `EDIABAS.INI`, because the bridge's telegram check
needs it ([install.md](../../install.md), step 3a). **Leave it at 3**: below 3 the bridge refuses
every EDIABAS request. Tool32 runs on `STD:OBD`, not through the bridge's gate, and writes the
same `IFH.trc`.

1. With the bridge, read that module's faults (`ediabas_read_faults`), so they are in the history.
2. In **Tool32**, the owner loads the module's SGBD and runs `FS_LESEN`, `FS_LOESCHEN`, then
   `FS_LESEN` again, then closes Tool32. Optionally they repeat it in INPA, to see whether
   INPA's "clear" also calls `IS_LOESCHEN` or other jobs.
3. **Before any other `ediabas_*` call**, read `IFH.trc` with `vm_logs_read` and save a copy
   before the bridge's next request adds to it. It is in the `TracePath` folder:
   `C:\EDIABAS\TRACE` by default, one of the agent's log roots. List its requests and answers with `parseIfhTrace` from
   `dev/telegrams-lib.ts`. `dev/telegrams.ts` itself only compares a trace with a libkline
   recording.
   The agent's telegram check judges only what each of its own requests adds to the trace, so
   Tool32's clear between requests doesn't latch it.

What to check in the trace:

- Is the telegram exactly `83 xx F1 14 FF FF`?
- Does Tool32 send anything else around it (a session, a tester-present)?
- Does the module answer positively (`54 FF FF`) or negatively (`7F 14 NRC`)?
- Which faults come straight back?

The coding trace (NCS Expert, read only first) comes after that, and only if this spike's account
of coding holds.

## 7. Limits of this spike

- The dry-run answers are invented. Real modules may refuse (wrong session, conditions not met)
  or answer in ways that change a job's path.
- The tools' call sequences (INPA, Tool32, NCS Expert, WinKFP) are not observed. Section 3
  describes jobs, not tool sessions.
- Adaptations were sampled, not surveyed: 125 distinct adaptation-like job names exist on these
  modules.
- Preconditions come from the SGBD descriptions only; BMW's repair instructions were not consulted.
