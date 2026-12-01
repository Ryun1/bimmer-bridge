# Safety: how read-only is enforced

The bridge is read-only by construction. [The table below](#the-rules-and-what-enforces-them)
is the list of rules and says which code enforces each one. They are enforced in code on both
sides, not only in tool descriptions or skills, which are guidance. Check any change against
this list.

**Anything that runs against the car is run by the owner, at the car.** Claude Code may run only jobs that
cannot reach a module: the `TMODE` and `UTILITY` info jobs, and `ediabas_describe` (the `_JOBS`
family), after the owner confirms the cable is not plugged into the car (it may still be in the VM;
a real SGBD does not load without it).

## The layers

A call to the car passes these checks in order; the numbers are the rules in
[the table below](#the-rules-and-what-enforces-them). Any one of them refusing ends the call.
The gate is the only layer that stops a telegram's bytes before they are sent; the telegram
check proves afterwards what was sent and shuts everything once it finds something it refuses.

```mermaid
flowchart TD
  Call["tool call from Claude"] --> L1
  L1["only read-only tools and routes exist<br/>rules 1, 2: server.ts, Endpoints.cs"] --> L2
  L2["Mac job policy<br/>rule 3: mac-mcp/src/policy.ts"] -- allowed --> L3
  L3["network: on-link address, /hello proof,<br/>firewall, source address, token<br/>rule 6"] --> L4
  L4["agent job policy + description screen<br/>rule 3: JobPolicy.cs, CommentScreen.cs"] -- allowed --> L5
  L5["conflict check: no BMW tool holds the cable<br/>rule 4: ConflictCheck.cs, all through the request"] -- clear --> L6
  L6["XGate32.dll judges each telegram<br/>rule 3a: gate/, when installed"] -- allowed --> Car["cable, then the car"]
  Car -. "after the request" .-> L7["telegram check reads IFH.trc<br/>and the gate's CHECK lines<br/>rule 3a: TelegramCheck.cs"]
  L2 -- refused --> R2["refused on the Mac:<br/>nothing is sent"]
  L4 -- refused --> R4["refused in the VM:<br/>EDIABAS not called for it"]
  L5 -- "a tool is open" --> R5["refused, or apiBreak<br/>mid-job; no further job"]
  L6 -- refused --> R6["not sent; the gate latches<br/>until EDIABAS shuts the interface"]
  L7 -- "a telegram the rule refuses" --> R7["request fails; the agent latches:<br/>every EDIABAS request refused<br/>until it restarts"]
```

Rules 5 (release the interface when idle), 7 (file access), 8 (no EDIABAS configuration
changes), 9 (audit) and 10 (never at the car unattended) are not steps a call passes through,
so they are not drawn.

## The rules and what enforces them

| # | Rule | Enforced in |
|---|---|---|
| 1 | No input into the VM: no click, keystroke, mouse or clipboard | There is no such route: the route table in `vm-agent/EdiabasAgent/Endpoints.cs` is the whole list. Capture never restores, focuses, moves or resizes a window (`vm-agent/EdiabasAgent/Capture/`); the only message it sends a window is `WM_NULL`, a no-op liveness probe (`vm-agent/EdiabasAgent/Capture/CaptureNative.cs`). The Mac server registers only read-only tools, each marked `readOnlyHint: true` (`mac-mcp/src/server.ts`). A remote shell into the VM (the optional `sshd` of a development set-up) is outside the bridge and goes around every rule here: it can edit `config.json`, `XGate.ini` or `EDIABAS.INI`, or load `api32.dll` itself. The agent lists one in `/health` (`remoteShells`, [api.md](api.md#get-health-additions)), `vm_health` warns while one runs, and it is stopped for a session at the car ([at-the-car.md](at-the-car.md#before-going-to-the-car)) |
| 2 | No writes to the car in v1: no clearing, coding, programming, activations or adaptations | No endpoint for them (`Endpoints.cs`); the job policy (rule 3) refuses them by name |
| 3 | EDIABAS is default-deny | `policy/policy.json`, applied by `vm-agent/EdiabasAgent.Core/JobPolicy.cs` (plus the description screen in `vm-agent/EdiabasAgent.Core/CommentScreen.cs`) and by `mac-mcp/src/policy.ts` before anything leaves the Mac. The agent embeds the file at build time; the Mac reads it at start-up. Both test suites run every case in `policy/policy-cases.json` and `policy/policy-parse-cases.json`; a policy change without a case change is a bug. Every job the agent sends, its own `_JOBS`, `_JOBCOMMENTS`, `_ARGUMENTS` and `_RESULTS` calls included, passes the policy first |
| 3a | What EDIABAS sends is checked by its bytes, and the bridge stops after the first telegram the rule refuses | `policy/telegrams.json` (the telegram rule: read services by service ID, the default session, the adapter's own queries, and reviewed exact telegrams; [api.md](api.md#telegram-rule)), applied by `vm-agent/EdiabasAgent.Core/TelegramRule.cs` and tested against every case in `policy/telegram-cases.json`. `vm-agent/EdiabasAgent.Core/TelegramCheck.cs` reads EDIABAS's interface trace (`IFH.trc`, parsed by `IfhTrace.cs`) after every EDIABAS request and judges every `SENDECUTEL`; with `telegramCheck` `enforce` (the default) a refused telegram, an unknown interface function, an unreadable trace line, or no trace for a request that ran a job fails the request and latches: every later EDIABAS request is refused until the agent restarts, and `/health` shows the latch. With `IfhTrace` below 3 in `EDIABAS.INI` nothing is sent. This **proves** what was sent and stops everything after it; it cannot stop the first telegram. The interface handler under `gate/` (`XGate32.dll`, [gate/README.md](../gate/README.md)), opened with `ediabasInterface` `GATE:…`, stops one before it is sent. `requireGate` makes an enforcing gate with the agent's own list compulsory: a `GATE:` interface; `XGate.ini` beside `api32.dll` not at `Mode=log` (checked before EDIABAS is opened; a refusal, no latch); and, after each request, every `CHECK` line the gate logged for it reporting `mode=enforce`, the agent's rule version and the first 12 hex digits of its `telegramsSha256` (otherwise `gate_not_enforcing`, which latches under `enforce`; [api.md](api.md#telegram-check-agent)). Telegram rule version 2 |
| 4 | One user of the cable at a time; no override | `vm-agent/EdiabasAgent/Proc/ConflictCheck.cs` and `vm-agent/EdiabasAgent.Core/ConflictMatcher.cs`: a process on `conflictProcesses` in the VM's `config.json`, or any other process with `api32.dll` loaded, holds the cable. `vm-agent/EdiabasAgent.Core/EdiabasService.cs` runs the check before a request opens EDIABAS, after loading the DLL (before `apiInit`), before every EDIABAS job in it and every 250 ms while a job runs (a check under 250 ms old is reused); a tool seen during a job stops it with `apiBreak`, and once a BMW tool appears, no further job starts |
| 5 | Release the interface when idle | One `apiInit` … `apiEnd` per request in `EdiabasService.cs`; the runner in `vm-agent/EdiabasAgent/Ediabas/EdiabasRunner.cs` unloads `api32.dll` after `ediabasIdleReleaseSeconds` (default 20) without an EDIABAS request, so `ebas32.exe` exits too. A job that ignores `apiBreak` is the exception: the agent then leaves EDIABAS alone (no `apiEnd`, no unload) and refuses every EDIABAS request until it is restarted; `/health` reports `ediabas.stuck`. If `apiEnd` itself throws, the agent keeps `api32.dll` loaded (the interface stays in use) until it restarts, and `/health` reports `ediabas.heldOpen` |
| 6 | Network exposure: bind to the shared-network address only, firewall to the Mac only, source-address check, Bearer token compared in constant time, token in the Keychain on the Mac | Bind: `vm-agent/EdiabasAgent.Core/BindAddressSelector.cs` (one literal IPv4 address, never a wildcard). Firewall rule: made by `vm-setup/install.ps1` and re-pinned to the current gateway by `vm-setup/update.ps1`. Source check (only the VM's gateway, which is the Mac): `vm-agent/EdiabasAgent/Middleware.cs`. Token: `vm-agent/EdiabasAgent.Core/TokenAuth.cs`. The one unauthenticated route is `GET /hello` (exact path and method, `TokenAuth.NeedsToken`): it keeps the source check and the audit line, touches neither the cable nor EDIABAS, and returns only an HMAC proof keyed with the token's SHA-256, which reveals nothing usable about the token ([api.md](api.md#get-hello)). Mac: `mac-mcp/src/token.ts` (Keychain; never sent to an address set with `EDIABAS_AGENT_URL`), `mac-mcp/src/vmAddress.ts` (only on-link addresses are contacted) and `mac-mcp/src/agentClient.ts` (the token goes only to an address whose `/hello` proof for a fresh nonce matches it, checked in constant time, at the start of every tool call, cached address included; one that fails is dropped and never sent the token). `--selftest` checks bind, firewall and token permissions in the VM |
| 7 | Read-only file access under configured roots; the agent writes only its own logs | `vm-agent/EdiabasAgent.Core/PathRules.cs`, `vm-agent/EdiabasAgent.Core/LogService.cs` and `vm-agent/EdiabasAgent/Logs/LogAccess.cs`. `/logs/read` checks the path as written against the roots before it opens anything, then checks where the opened file really is ([api.md](api.md#logs)). Folder and token permissions: `vm-setup/install.ps1` |
| 8 | Never change the EDIABAS configuration: no edits to `EDIABAS.INI` or `obd.ini`, no `apiSetConfig` | `vm-agent/EdiabasAgent/Ediabas/Api32.cs` declares only what read jobs need (and `apiInitExt`, only to open a configured `ediabasInterface`), and not `apiSetConfig`; nothing in the agent writes those files. The telegram check only reads `EDIABAS.INI` (`IfhTrace`, `TracePath`) and `IFH.trc`; setting `IfhTrace` is the owner's edit |
| 9 | Audit trail on both sides | VM: `vm-agent/EdiabasAgent/Audit/AuditLog.cs` (format in `vm-agent/EdiabasAgent.Core/AuditLine.cs`). Mac: `mac-mcp/src/audit.ts`. See [architecture.md](architecture.md#logs-and-audit) |
| 10 | Never test against the car unattended | Not a code check: a working rule ([PLAN.md section 12](history/PLAN.md#12-working-agreements-for-claude-code), kept in [development.md](development.md#working-rules)), repeated in the skills. The owner runs everything at the car |

Two more limits follow from the timeouts: with `maxJobTimeoutSeconds` above 60 the agent does
not start serving (it keeps running, logs why in `agent.log` and re-reads the config every
30 s), and the Mac never sends a request that runs an EDIABAS job a
second time, so a job cannot run twice because a connection broke.

## The job policy in plain words

`policy/policy.json` decides, for an ECU (SGBD) name and a job name, whether the job may run.
The Mac checks it before sending anything; the agent checks it again before running anything.
In order, the first step that decides wins:

1. **Shape.** Names must be 1 to 64 letters, digits or `_`; arguments and result filters must
   be printable ASCII, at most 200 characters. Anything else is refused.
2. Names are upper-cased.
3. **Deny.** A job whose name contains a write-like substring (`SCHREIB`, `LOESCH`, `STEUER`,
   `CODIER`, `FLASH`, ...) or has a write-like word between underscores (`START`, `STOP`,
   `LERN`, `PROG`, ...) is refused, whatever else applies. So is a job listed for its ECU in
   `deny.ecuJobs`: jobs whose names and descriptions look like reads but whose SGBD sends a
   write service (for example `ACSM60` `STATUS_ROC`, airbag, "Status ... lesen", which writes
   `$2E` twice). The list names each SGBD and every group that can resolve to it (`D_SIM` for
   `ACSM60`), since the policy sees only the name it is given. `dev/sgbd-sweep.ts` finds them
   in the SGBD and group files; it cannot follow every request (on 2026-11-24, about 10,700
   allowed jobs in UDS/ASAM engine files, none on the E61's own modules), so a job missing
   from the list is not proven to be a read.
4. **Restricted ECUs.** `TMODE` and `UTILITY` contain dangerous jobs beside their reads, so
   only the jobs listed for them by name may run. The chassis SGBDs `E60`, `E65`, `E70`,
   `E89X`, `F01` and `R56` are restricted the same way: only `INFO` and the `_` info jobs.
   Their whole-car reads `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` were allowed until
   0.9.1: after the functional request EDIABAS sends an empty telegram to collect the next
   reply, which the gate refuses as malformed and latches on (at the car, 2026-11-29). Each
   module's own `FS_LESEN` and `IDENT` read the same.
5. **Allowed by name.** A fixed list of reads (`IDENT`, `FS_LESEN`, `IS_LESEN`, the `_JOBS`
   family, ...) may run on any other ECU.
6. **Allowed by pattern.** Any other `STATUS_...` job may run only if its description passes
   the description screen (below).
7. Everything else is refused (`default_deny`).

The refusal names the rule that decided (for example `deny.substring:LOESCH`). The exact rules,
including how the file itself is validated, are in [api.md "Job policy"](api.md#job-policy).
How to change the policy safely: [policy/README.md](../policy/README.md).

## The description screen

A `STATUS_` name is not a guarantee of a pure read: some descriptions mention starting or
resetting something. So for a job allowed only by the pattern (step 6), the agent first reads
the job's own description from the SGBD (`_JOBCOMMENTS`) and refuses with `job_needs_review`,
quoting it, when:

- the description is empty, or only a label such as `Jobbeschreibung:`; or
- it contains a write-like term from `descriptionScreen.terms` (`start`, `schreib`, `loesch`,
  `setz`, `program`, `einstell`, `reset`, `write`, `clear`, and the switching and triggering
  words `schaltet`, `einschalt`, `ausschalt`, `umschalt`, `ausloes`, `auslös`, `trigger`,
  `oeffnen`, `öffnen`, ...), case-insensitively. "Schaltet Relais ein" needs review; "Status
  Schalter lesen" does not (`schalter` contains none of them).

When such a job is called with arguments, the agent also reads the description of its
arguments (`_ARGUMENTS`) and screens every argument name and comment the same way, approved in
`reviewedJobs` or not. Arguments with no description at all are refused too.

Before the terms are matched, the labels in `descriptionScreen.ignore` (`beschreibung`,
`umsetzer`) are removed, because they contain a term without meaning one: `Jobbeschreibung:`
starts every `CAS` description and contains `schreib`; `AD-Umsetzers` (an A/D converter)
contains `setz`. Nothing broader is ignored. Exact rules: [api.md](api.md#job-policy),
"Description screen". The Mac does not screen; it only knows that the agent will.

`ediabas_describe` shows the result per job: `passed`, `needs_review`, `reviewed`, or
`not_checked` when the description was not read. It gives the same answer a run would.

## Approving one job

A `job_needs_review` refusal is the owner's decision, made for one job at a time after reading its
description. The safe default is not to run it, and approving must never become routine. The
approval list lives only in the VM, in the agent's config, not in this repo.

An entry in `reviewedJobs` has one form: `"ECU:JOB@<12 hex>"`, pinned to the description. It
approves the job only while its description is the one the owner read. If the SGBD's
description changes, the job is refused again with `job_needs_review`.

Since 0.5.0 an unpinned `"ECU:JOB"` entry approves nothing. It is a warning in `agent.log` that
names the pinned form, and `vm_health` counts it as ignored; the job is screened as if it were
not listed. `ediabas_describe` on the job prints the pinned entry to replace it with.

Steps:

1. Run `ediabas_describe` on the job (with `job`). Under the description it prints
   `Description hash: <hash>`, and for a job that needs review the exact line to paste:
   `To approve this job as it is described now, the user adds "ECU:JOB@<hash>" to reviewedJobs in C:\ProgramData\EdiabasBridge\config.json in the VM (no restart needed).`
2. In the VM, open `C:\ProgramData\EdiabasBridge\config.json` as an administrator (the folder
   grants users read access only; with UAC off, any program the owner runs in the VM can edit it
   too, so the Mac shows the approvals in `vm_health` and flags a change, see below).
3. Add the entry to the `reviewedJobs` list, upper case, with the ECU name as it is asked for
   (not the variant a group name resolves to). The match is exact. For example
   `"reviewedJobs": ["NVE_65:STATUS_EXAMPLE@3f1c0a9b2d4e"]`. Save the file.
4. Nothing to restart. The agent re-reads `reviewedJobs` at every EDIABAS request and every `/health`.
   `ediabas_describe` then shows the job as `reviewed`.

An entry of the wrong shape is a warning in `agent.log` and approves nothing; the agent keeps
running. If the saved file is not a valid config, the agent keeps the previous list and logs a
warning; the next good save is picked up. `vm_health` shows how many entries are pinned and how
many are ignored (unpinned or malformed).

An approval skips only the description screen. It never skips the name rules: a job refused by
name stays refused, and an approval only applies to a job the policy allows by the `STATUS_`
pattern. Nor does it skip the argument screen: an approved job called with arguments is
refused with `job_needs_review` unless its argument descriptions pass. `vm_health` lists the
jobs approved so far.
