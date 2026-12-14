# Playbook: full fault sweep

*Recorded on a 2005 E61 550i: other cars' ECUs and jobs differ, so check yours with
`ediabas_list_ecus` and `ediabas_describe`.*

Reading the fault memory of every module the user cares about, in as little ignition-on time as
possible. The session routine in `../../SKILL.md` applies; this file adds only what is specific.

**Status:** on the E61 the module list in `../ecu-map.md` was recorded on 2026-11-23 with the
whole-car jobs `E60` `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL`. Since 0.9.1 the policy refuses
both (`ecu_restricted`): EDIABAS follows their request with an empty telegram, which the gate
refuses as malformed and latches on (at the car, 2026-11-29; the bridge then stays latched until
the owner clears it, `../errors.md`). Read each module instead.

**Every expected module: use `ediabas_sweep`** (0.13.0), not the steps below. It reads each module
in the owner's `expectedModules` list one at a time, with its own stops (time budget, 10 minutes,
low battery, final stops); see "Sweeping the whole car" in `../../SKILL.md`. The steps below are
for a narrower read: the modules behind one symptom, with `ediabas_read_faults`.

## Before the ignition goes on

- Agree the scope with the user: every module, or the systems behind a symptom. A narrower sweep is
  quicker and drains less.
- If `../ecu-map.md` has modules confirmed from the car, use those names. Otherwise find them
  with `ediabas_list_ecus`: an Ecu folder from BMW Standard Tools holds well over a thousand SGBD files, most for other cars,
  so search with a `filter`. A group name (`grp`) resolves to a variant when read and the tool reports
  which, so it helps where the exact variant is not known. If you cannot tell which name fits
  this car, ask the user rather than including guesses: every wrong name costs time.
- Tell the user the number of calls: one `ediabas_read_faults` per 20 ECUs, and whether info memory
  is included (it doubles the reads).

## With the ignition on

1. One `ediabas_read_faults` call per 20 modules wanted (from the list above). Add
   `includeInfoMemory` only if the user wants it.
2. Do not go back for extra detail per fault (`details: true`) unless the user asks.

## After

- Report per ECU: faults as returned, "no faults", or the error and why. List ECUs that did not
  answer separately; do not treat silence as "no faults".
- Tell the user which names answered, so they can be recorded in `../ecu-map.md`.
- For a list of fault codes, `ediabas_fault_text` gives each code's text from the SGBD files with
  no car (a code with no row is `(no text in X.prg)`). `ediabas_changes` says what is new or gone
  since the previous car session.
