# policy: the rule files

The four rule files (`policy.json`, `telegrams.json`, `obd.json`, `deny-reasons.json`) are here; the
shared case files every side runs are in `cases/`, the parity harness's job lists in `cases/jobs/`,
and the golden files the Zig engine is judged against in `cases/golden/`
([its README](cases/golden/README.md)). A release installs only the four rule files.

## The files

| File | What |
|---|---|
| `policy.json` | the default-deny job policy, version 8 (adds the optional `allow.byteArgs`: the restricted ECU jobs that may take a Windows-1252 byte argument, and how long it may be; today only `FA` `FA_STREAM2STRUCT`, 400 characters). The Zig engine embeds it at build time (as the .NET reference engine does); the MCP server reads it at start-up ([docs/api.md "Job policy"](../docs/api.md#job-policy)) |
| `deny-reasons.json` | why each `deny.ecuJobs` entry of `policy.json` is refused, keyed `ECU:JOB` or `*:JOB`. Read by the MCP server only (`server/src/policy.ts`), which prints the reason in a refusal and in `ediabas_describe` and `ediabas_find_jobs`; the engine never reads it, and a reason never changes a verdict |
| `cases/policy-cases.json` | ECU/job pairs with the expected verdict (`allowed`, `rule`, `screen`) |
| `cases/policy-parse-cases.json` | whole policy texts each parser must accept or refuse |
| `cases/screen-cases.json` | the description screen, description hash and `reviewedJobs` approvals list, judged with `policy.json`: hand-written descriptions and entries, with what the engine gives for each (`passed` and `matched`, `hash`, the pinned and ignored counts, entries, their hash and each lookup's pinned hashes). Checked by `reference/engine/Core.Tests/ScreenCasesTests.cs` (`BIMMER_WRITE_FIXTURES=1` fills in the computed fields, keeping the inputs and notes) and `ediabasd/src/screen.zig` |
| `telegrams.json` | the telegram rule, version 2: which bytes may be sent ([docs/api.md "Telegram rule"](../docs/api.md#telegram-rule)). libkline's frame gate is built from it (`gate/`'s generator turns it into Zig source); the MCP server reads it at start-up for its pre-flight and its check of the frames sent, and `bridge_health` compares the gate's list with it |
| `cases/telegram-cases.json` | concept and telegram with the expected `allowed` and `reason`; run by `reference/engine/Core.Tests/TelegramRuleTests.cs` (and by `gate/`'s tests and the Zig engine) |
| `cases/telegrams-parse-cases.json` | whole `telegrams.json` texts the list parser must accept or refuse; run by `gate/src/parse_cases_test.zig` and `reference/engine/Core.Tests/TelegramRuleTests.cs` ([gate/README.md](../gate/README.md#where-it-is-enforced)) |
| `cases/win1252-cases.json` | each Windows-1252 byte as .NET sees it: its character, invariant upper and lower case, and `char.IsLower`, `IsLetterOrDigit` and `IsWhiteSpace`. Written and checked by `reference/engine/Core.Tests/Win1252CasesTests.cs` (`BIMMER_WRITE_FIXTURES=1` rewrites it); the Zig engine's table (`ediabasd/src/win1252.zig`) is checked against it |
| `obd.json` | the Bluetooth OBD reader's read-only line policy, version 1: the `AT` and `ST` commands, OBD services and PIDs that may be written to the reader, judged on the exact line; everything else is refused, and services `04`, `05`, `06`, `08` and `0A` with a reason each ([the transport spike, §4](../docs/history/spikes/2026-12-05-obd-reader-and-transport.md#4-the-policy-files-draft)). The MCP server's OBD recorder reads it (`server/src/obd/policy.ts`) |
| `cases/obd-cases.json` | lines with the expected `allowed` and `reason`, and requests (as numbers) with the line built or the reason refused; run by `server/test/obd/policy.test.ts`. As with the job policy, a change to `obd.json` without a case change here is a bug |
| `cases/jobs/` | the parity harness's job lists, which `coverage run` runs on the .NET engine and `ediabasd-run run` and the Zig engine's tests on the Zig one: `jobs.json` (upstream's test SGBDs), `tail-jobs.json` (what the first list's trace does not hold), `fixture-jobs.json` and `fixture-jobs-replay.json` (this repo's fixture SGBDs). Changing one: [cases/golden/README.md](cases/golden/README.md#changing-the-job-list) |
| `cases/golden/` | the parity harness's golden files ([its README](cases/golden/README.md)) |

The three parsers' tests (`reference/engine/Core.Tests/JobPolicyTests.cs`,
`server/test/policy.test.ts` and the tests in `ediabasd/src/policy.zig`; also
`reference/engine/ediabasd-net.Tests/PolicyCaseTests.cs`) run every case in both policy case
files, so the C#, TypeScript and Zig sides cannot drift apart.

## Changing the policy

1. Change `policy.json` and add or change cases in the same commit. A policy change without a
   case change is a bug.
2. If the file's shape or meaning changes, update [docs/api.md "Job policy"](../docs/api.md#job-policy)
   first, raise `version`, and change all three parsers: `server/src/policy.ts`,
   `reference/engine/Core/JobPolicy.cs` and `ediabasd/src/policy.zig`. Change `revision`
   too, and the tests that pin the version and the revision's start.
3. The Zig engine embeds the file and is pinned: run `scripts/update-mac.sh` and restart Claude, so
   that the MCP server and the engine run the same version (`bridge_health` shows both), or every
   `ediabas_*` tool answers `[policy_mismatch]`.

## Jobs that look like reads but write

The name rules and the description screen trust the SGBD's job name and description.
`tools/sgbd-sweep.ts` reads the SGBD files themselves and lists every job the policy allows that
sends a write service, under the SGBD's name and every group that can resolve to it (copy
`C:\EDIABAS\ECU\*.prg`, `*.PRG`, `*.grp` and `*.GRP` from the VM into one folder on the Mac first;
no cable or EDIABAS is used):

    node --import ./tools/ts-resolve.mjs tools/sgbd-sweep.ts <folder> --json sweep.json

Put every confirmed job in its `write` section into `deny.ecuJobs`, under every name it lists
(it prints the entries), with a case each. A write marked "not confirmed at a send" comes only
from a constant the replay never saw sent: check it by hand (`EHC2RR` `STATUS_CALIBRATION`
holds a `$3D` template but sends `$31`). Run it again after a policy change that allows more,
or a new SGBD set. Its `control` (input/output control,
routines), `define` (dynamic read definitions) and `session` sections are not put in this list:
many of those jobs are reads in practice (`$30` with "report current state", as `NVE_65`
`STATUS_BORDNETZSPANNUNG` sends) and stay with the description screen and the owner's review.

The sweep replays each job's code in order without following jumps or subroutine calls. Jobs
whose request it cannot follow and that hold no request constant are listed as
`unresolvedOnly` (about 10,700 on 2026-11-24, in UDS and ASAM-generated engine SGBDs; none on
the E61's 43 modules), so a job missing from its `write` section is not proven to be a read.

Its 2026-11-24 run over the owner's 1,251 SGBDs and 353 groups gave 18 jobs on 13 SGBDs,
reachable through 13 groups. It also lists 11 jobs on the E61's own modules that actuate rather
than read (`$30` with no report-current-state byte in either layout, the `PGS_65_2` self-test and
antenna test, and a non-default session in `GS19B` `STATUS_RAUS`), and the five `$31` routine
jobs of each `ALBV60B`/`ALBV60F` backrest module, whose bytes cannot show they only read
(`31 25` to `31 2A`, two tagged "Standard Codierjob", one reading motor current), with their
groups. Which jobs are refused, and why: [docs/safety.md](../docs/safety.md#jobs-refused-by-module-and-why).

## Other chassis

The `E60` entry in `allow.restrictedEcus` is the group SGBD of the E60/E61/E63/E64 (5 and 6
Series); `E65`, `E70`, `E89X`, `F01` and `R56` are the others in the VM. Each allows only `INFO`
and the `_` info jobs. Their functional (whole-car) jobs, `IDENT_FUNKTIONAL` and
`FS_LESEN_FUNKTIONAL`, are refused; why: [docs/api.md "Job policy"](../docs/api.md#job-policy).
Read each module's SGBD instead; another chassis's functional jobs would likely send the same way.

What the rules mean, in plain words: [docs/safety.md](../docs/safety.md#the-job-policy-in-plain-words).
