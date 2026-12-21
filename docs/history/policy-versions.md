# The job policy, version by version (versions 2 to 8)

> Historical record: what each version of `policy/policy.json` changed, versions 2 to 8 (2026-11 to
> 2026-12-12), moved from `docs/api.md` on 2026-12-21. For the rules in force, see
> [api.md "Job policy"](../api.md#job-policy).

The file is at `version` 8. Version 8 adds the optional `allow.byteArgs` and makes `FA` a
restricted ECU: the `_` info jobs and `INFO`, plus `FA_STREAM2STRUCT`, BMW's offline decoder of
a vehicle-order stream (`CAS` `C_FA_LESEN` reads the stream), which takes the stream as a byte
argument of up to 400 characters (`"byteArgs": { "FA": { "FA_STREAM2STRUCT": 400 } }`). It
sends nothing to the car; the frame gate judges it like any job if it ever did. Every other job
keeps the printable-ASCII rule. Version 7 (0.14.0) changes no shape: it adds `deny.ecuJobs` entries
for the CAS jobs that would latch the gate (`$31`, `$30`) or return key material, on every CAS
name, and `NVE_65` `STATUS_PAIRING` ([safety.md](../safety.md#policy-version-7-the-cas-jobs-refused-and-why-0140)).
Version 6 adds the optional `revision`. The Mac also reads `policy/deny-reasons.json` (Mac only,
`{ "comment", "reasons": { "ECU:JOB" or "*:JOB": "text" } }`) to print why a `deny.ecuJob`
refusal was made; the engine never reads it, it decides nothing, and a file of the wrong shape
gives no reasons without stopping the policy from loading. Version 5 adds `deny.ecuJobs` (required, may be `{}`): jobs refused
under one ECU name only, because their names pass (all are `STATUS_` jobs, most with
descriptions that say they read) but the SGBD sends a write service: `$2E`/`$3B` write data,
`$14` clear fault memory, or a non-default session followed by a `$3B` of code and a routine
(`DSC_E65`). The key is the name as the caller gives it, so each SGBD is listed together with
every group (`.grp`) that can resolve to it: EDIABAS runs a group name as the variant it
identifies (`D_DSC` runs `DSC_E65`). The Zig engine applies `deny.ecuJobs` and restricted ECUs to the variant a group resolves to, before the job runs, and answers `job_not_allowed`; the .NET reference judges the requested name only. `tools/sgbd-sweep.ts` finds both by reading the SGBD and
group files ([policy/README.md](../../policy/README.md)); its 2026-11-24 run over the owner's 1,251
SGBDs and 353 groups gave 18 jobs on 13 SGBDs, reachable through 13 groups. It also lists 11
jobs on the E61's own modules that actuate rather than read (`$30` with no report-current-state
byte in either layout, the `PGS_65_2` self-test and antenna test, and a non-default session in
`GS19B` `STATUS_RAUS`), and the five `$31` routine jobs of each `ALBV60B`/`ALBV60F` backrest
module, whose bytes cannot show they only read (`31 25` to `31 2A`, two tagged "Standard
Codierjob", one reading motor current), with their groups; a reviewed exact telegram can bring one back once the
telegram gate exists ([spikes/2026-11-24-write-gate.md](spikes/2026-11-24-write-gate.md)). Version 2 added `descriptionScreen.ignore`, which a version 1 file
does not have (so this build refuses it). Version 4 makes `E65`, `E70`, `E89X`, `F01` and `R56`
(the chassis SGBDs present in the owner's Ecu folder) restricted ECUs with the same list as `E60`,
and adds the screen terms `schaltet`, `einschalt`, `ausschalt`, `umschalt`, `ausloes`, `auslös`,
`trigger`, `oeffnen` and `öffnen`; a job whose description now matches becomes `job_needs_review`
(none of the recorded describe fixtures changes verdict). Version 3:
- makes `E60` a restricted ECU like `TMODE` and `UTILITY`: only `INFO`, `IDENT_FUNKTIONAL`,
  `FS_LESEN_FUNKTIONAL` (whole-car ident and fault reads, KWP $1A and $18; removed from every
  chassis SGBD in 0.9.1, still version 5, see [safety.md](../safety.md#the-job-policy-in-plain-words)) and the `_` info jobs;
- allows `C_FA_LESEN` (vehicle order, KWP $22) by name on every ECU that is not restricted;
- changes the screen term `programm` to `program` and adds `einstell`, `verstell`, `aender`,
  `änder` and `adjust`. `steuer` and `control` are deliberately not terms: they match
  "Steuergerät" and "control unit". More `STATUS_` jobs need review than under version 2.
