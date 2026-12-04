# Playbook: remote and central locking, read-only parts

*Recorded on a 2005 E61 550i: other cars' ECUs and jobs differ, so check yours with
`ediabas_list_ecus` and `ediabas_describe`.*

What the bridge can read when the key fob or the central locking misbehaves. It reads; it cannot
lock, unlock, code or test anything. **The multimeter steps and the interpretation stay in the
owner's `bmw-e61` skill** (outside this repo); pass the readings to it. The session routine in
`../../SKILL.md` applies.

**Status: nothing in the candidate list below has been run on the car.** The jobs were found in
`CAS.PRG` on 2026-11-30 (desk, offline) and matched by name, not from INPA's script. Which jobs
INPA's remote-control screen calls is open (the owner can confirm by watching INPA with `ifh.trc`).

## Before the ignition goes on

- `ediabas_describe` `CAS` (from the file, no cable) for each candidate with `job`; drop any that is
  refused or "needs review", and show the user its description. A refusal is not to be worked
  around.
- `STATUS_FBD_DATEN` and `STATUS_HS_DATEN` are refused (policy version 6): they return key secrets.
  Since version 7 so are the other CAS key-material jobs (`STATUS_EWS4_SK`, `STATUS_ISN`,
  `STATUS_SCHLUESSEL_DATEN`, `STATUS_MECHANISCHER_SCHLUESSELCODE`, `STATUS_TRANSPONDER_PAGE`,
  `STATUS_XTRSP_TEST_DATA`) and the CAS jobs that send `$31` or `$30` (`STATUS_CAS_DIAGNOSE`
  among them); the refusal says why.
- `STATUS_FBD_TELEGRAMM` (`21 0C`, last FBD telegram) is refused by the policy (deny substring
  TELEGR); not available through the bridge. Do not run it or look for another way.

## With the ignition on

1. `ediabas_read_faults` on `CAS` (and any module the user names). The fault memory is a read the
   bridge has made on this car (`CAS` answered on 2026-11-23).
2. **Candidates (unconfirmed, matched by name; describe at the car before use)** from `CAS.PRG`, all plain
   `$21` reads (`../job-cookbook.md`, "Drain-test read, 2026-11-30"):
   - `STATUS_FBD_FELDSTAERKE` (`21 5E`): source of the last key telegram, key id, field strength of
     the last telegram, min/max.
   - `STATUS_ZVFH_RINGBUFFER` (`21 0B`): last 32 user actions. The bridge lists them newest first
     and marks what changed since the last stored read (codes not decoded: `CAS.PRG` has no table
     for them). For "did the CAS log the remote while the car slept", follow `wake-cause.md`.
   - `STATUS_FBD_UBAT` (`21 5C`), `STATUS_HS_UBAT` (`21 5D`), `STATUS_SCHLUESSEL_BATTERIEZUSTAND` (`21 22`).
     `STATUS_FBD_UBAT` ran on 2026-12-02: key 3's remote had reported a low battery (counter 5,
     flag 1 "Unterspannung sicher erkannt"; `../job-cookbook.md`). Since 0.14.0 the bridge prints
     the SGBD's meaning beside each value.
   Report what is returned and that these names are unconfirmed; say which fields printed.
3. `STATUS_WUP` (`21 5F`) is a stored setting (the wake-up pattern that `STEUERN_WUP` writes), **not** a
   wake-up record. Do not read it as one.
4. The wake-ups that block 3 of the `KGM_60` history names as CAS: read blocks 1 and 3 in one
   `ediabas_jobs` call (as in `battery-drain.md`) and report the rows whose module name is CAS, with
   their km (dash scale, 8 km steps) and the cluster's relative time. What they mean for the locking
   fault is the user's call.

## After

- Report faults and readings as returned, and what could not be read and why.
- Tell the user which candidate names answered, so the cookbook can mark them confirmed.
