# Trace files

*Install-specific notes below were recorded on the VM of a 2005 E61 550i; check paths on yours
with `vm_logs_list`.*

What the common trace files are for, in general terms. **Mostly not yet checked on that
install:** one file, `ABLAUF.TRC`, was read through the bridge at the desk on 2026-11-21 (the
Phase 5 check); which folder it was in and what it held were not recorded. No NCS Expert
module trace has been read. The file names, locations and contents below are general knowledge
to confirm against a real file before relying on them. Read files with `vm_logs_list` and
`vm_logs_read`; the bridge only reads them.

## What the VM discovery found (2026-11-21)

- EDIABAS traces would go to `C:\EDIABAS\TRACE`. On 2026-11-21 EDIABAS tracing was switched off
  in its configuration (`ApiTrace = 0`, `IfhTrace = 0`), so the folder held one empty file.
  Turning tracing on means editing `EDIABAS.INI`, which the bridge never does; that is the
  owner's choice. Since the bridge's telegram check (0.7.1), `IfhTrace` is 3 while the check is
  on (the owner's edit, the bridge's `docs/install.md` step 3a).
- NCS Expert's working folder `C:\NCSEXPER\WORK` had no module trace yet.

## NCS Expert

| File | What it is for (general, unverified here) |
|---|---|
| `FSW_PSW.TRC` | The coding of the last module read or coded, as readable function names (FSW) and their values (PSW). This is what people edit (by hand or in NCS Dummy) to change a coding option, and keep as a record of the coding before a change. |
| `NETTODAT.TRC` | The same module's coding as raw data (net data), as NCS Expert read or would write it. Useful to compare before and after, less readable. |

Both are overwritten by the next read or coding job, so a copy is the only backup. The user
makes that copy; the bridge cannot write files.

When reading one for the user: say which module and when (the file's modified time from
`vm_logs_list`), and quote values as they appear. Do not suggest coding changes from it as a
routine step; coding is covered in `../SKILL.md`.

## EDIABAS

With tracing on, EDIABAS writes API and interface traces of every job it runs. They help
diagnose communication failures. On this install only the interface trace is known to be on
(`IfhTrace = 3`, see above).
Since the bridge's telegram check needs `IfhTrace = 3`, `C:\EDIABAS\TRACE\ifh.trc` records every
tool's traffic: Tool32, NCS Expert and INPA show only there. `vm_health` "Last cable use" counts
only the bridge agent's own requests (0.9.1 prints "(bridge agent only)"; 2026-11-29).

## Entries confirmed on this install

- `ABLAUF.TRC`: listed and read through the bridge, 2026-11-21 (desk). Path and contents not
  recorded.
- `C:\NCSEXPER\WORK\fa.trc`: the full FA after NCS Expert loads the car (the screen truncates
  it); reading a module also opened `NETTODAT.TRC` in Notepad (owner's screenshots, 2026-11-29).

When a real file has been read, record its path, what it contained and the date here.
