# policy: the job policy

| File | What |
|---|---|
| `policy.json` | the default-deny job policy, version 8 (adds the optional `allow.byteArgs`: the restricted ECU jobs that may take a Windows-1252 byte argument, and how long it may be; today only `FA` `FA_STREAM2STRUCT`, 400 characters). The agent and the Zig engine embed it at build time; the Mac server reads it at start-up |
| `policy-cases.json` | ECU/job pairs with the expected verdict (`allowed`, `rule`, `screen`) |
| `policy-parse-cases.json` | whole policy texts each parser must accept or refuse |
| `telegrams.json` | the telegram rule, version 2: which bytes may be sent ([docs/api.md "Telegram rule"](../docs/api.md#telegram-rule)). The agent embeds it and checks every telegram in EDIABAS's interface trace with it; the Mac only compares its SHA-256 in `vm_health` |
| `telegram-cases.json` | concept and telegram with the expected `allowed` and `reason`; run by `vm-agent/EdiabasAgent.Tests/TelegramRuleTests.cs` (and the interface handler and native engine) |
| `win1252-cases.json` | each Windows-1252 byte as .NET sees it: its character, invariant upper and lower case, and `char.IsLower`, `IsLetterOrDigit` and `IsWhiteSpace`. Written and checked by `vm-agent/EdiabasAgent.Tests/Win1252CasesTests.cs` (`BIMMER_WRITE_FIXTURES=1` rewrites it); the Zig engine's table (`ediabasd/src/win1252.zig`) is checked against it |
| `screen-cases.json` | the description screen, description hash and `reviewedJobs` approvals list, judged with `policy.json`: hand-written descriptions and entries, with what the agent gives for each (`passed` and `matched`, `hash`, the pinned and ignored counts, entries, their hash and each lookup's pinned hashes). Checked by `vm-agent/EdiabasAgent.Tests/ScreenCasesTests.cs` (`BIMMER_WRITE_FIXTURES=1` fills in the computed fields, keeping the inputs and notes) and `ediabasd/src/screen.zig` |

The three parsers' tests (`vm-agent/EdiabasAgent.Tests/JobPolicyTests.cs`,
`mac-mcp/test/policy.test.ts` and the tests in `ediabasd/src/policy.zig`; also
`engine/ediabasd-net.Tests/PolicyCaseTests.cs`) run every case in both case files, so the C#,
TypeScript and Zig sides cannot drift apart.

Changing the policy:
1. Change `policy.json` and add or change cases in the same commit. A policy change without a
   case change is a bug.
2. If the file's shape or meaning changes, update [docs/api.md "Job policy"](../docs/api.md#job-policy)
   first, raise `version`, and change all three parsers: `mac-mcp/src/policy.ts`,
   `vm-agent/EdiabasAgent.Core/JobPolicy.cs` and `ediabasd/src/policy.zig`. Change `revision`
   too, and the tests that pin the version and the revision's start.
3. Run `./release.sh`, deploy with the Update line and restart Claude, so that both sides run the
   same version (`vm_health` warns when they differ). On the native backend the Zig engine
   embeds the file and is pinned: run `dev/update-mac.sh` and restart Claude, or every
   `ediabas_*` tool answers `[policy_mismatch]`.

Jobs that look like reads but write: the name rules and the description screen trust the
SGBD's job name and description. `dev/sgbd-sweep.ts` reads the SGBD files themselves and lists
every job the policy allows that sends a write service, under the SGBD's name and every group
that can resolve to it (copy `C:\EDIABAS\ECU\*.prg`, `*.PRG`, `*.grp` and `*.GRP` from the VM
into one folder on the Mac first; no cable or EDIABAS is used):

    node --import ./dev/ts-resolve.mjs dev/sgbd-sweep.ts <folder> --json sweep.json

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

Other chassis: the `E60` entry in `allow.restrictedEcus` is the group SGBD of the
E60/E61/E63/E64 (5 and 6 Series); `E65`, `E70`, `E89X`, `F01` and `R56` are the others in the
VM. Each allows only `INFO` and the `_` info jobs. Their functional jobs (`IDENT_FUNKTIONAL`,
`FS_LESEN_FUNKTIONAL`) are refused since 0.9.1: after the functional request EDIABAS sends an
empty telegram to collect the next reply, which the gate refuses as malformed and latches on
(at the car, 2026-11-29). Read each module's SGBD instead; another chassis's functional jobs
would likely send the same way.

What the rules mean, in plain words: [docs/safety.md](../docs/safety.md#the-job-policy-in-plain-words).
