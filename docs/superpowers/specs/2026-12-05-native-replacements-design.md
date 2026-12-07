# Native replacements for what only the VM does (roadmap P8): design

Status: **approved** (Ryan, 2026-12-07), with decisions 1 to 4 below as proposed. Proposed
2026-12-05. Parts A to D are built
(PRs #66, #69, #70, #71). Decisions E and F of
[the roadmap](2026-12-04-native-engine-remaining-roadmap.md) are approved as proposed; this
document settles what they leave open. The plan is
[plans/2026-12-05-native-replacements.md](../plans/2026-12-05-native-replacements.md).

Four things work only on the VM backend today. Each gets a native replacement that ships on its
own. The bridge stays read-only: nothing here changes `policy/telegrams.json`, the frame gate or
libkline, and no new tool sends a telegram the rule does not already allow.

## 1. The vehicle order without `fa.trc`

### What was found

**`CAS` `C_FA_LESEN` is allowed today.** Nothing has to change for the read itself.

| Layer | Verdict | Evidence |
|---|---|---|
| Job policy (version 7) | allowed, rule `allow.global`, no screen | `policy/policy.json` `allow.globalExact`; cases in `policy/policy-cases.json` (`CAS` and `LM_60` allowed, `E60` `ecu_restricted`, `C_FA_SCHREIBEN` and `C_FA_AUFTRAG` denied) |
| Description screen, argument screen | do not apply | they run only for pattern-allowed jobs; this one is allowed by name and takes no argument |
| Telegram rule (version 2) | allowed | the job's code sends two requests, both service `$22` (`mac-mcp/src/sgbdCode.ts` `analyseJob` on the owner's SGBD: 2 sends, 0 unresolved); `22` is in `readServices` |
| At the car | ran on both backends on trip C (2026-12-04), `JOB_STATUS` `OKAY`, no refusal | `dev/m2/session-c.json`, `docs/native/m2-results.md` |

Not checked: the Mac pre-flight's own verdict for this job (the owner's
`preflight-cache.json` has no entry for it, because trip C ran through `dev/car-compare.ts`, not
the MCP server). The static result above is what the pre-flight computes, so `clear` is expected.

**The snag is the answer, not the read.** `FAHRZEUGAUFTRAG` is not the `fa.trc` text. It is a
packed stream (6-bit characters), returned as Windows-1252 text. A decoder written by hand from
the one stream available recovered most option codes and lost the last few after a marker whose
meaning is not known. A partial list is the worst outcome here: it silently drops option
modules from the sweep and answers "not in the vehicle order" wrongly. No hand decoder.

**BMW ships the decoder as a job that sends nothing**: SGBD `FA`, job `FA_STREAM2STRUCT`,
arguments `1;<stream>`, result `STANDARD_FA` in `fa.trc`'s own syntax. Upstream EdiabasLib does
exactly this (`third_party/ediabaslib/EdiabasLib/BmwFileReader/DetectVehicleBmw.cs`). Proved at
the desk on 2026-12-05 with `dev/coverage` on EdiabasLib's offline interface (no cable, no VM):
fed the stream stored from trip C, the job answered `OKAY` and its `$` option set equals the
owner's `fa.trc` set code for code. A trace of that run shows no interface operation at all
(no `xconnect`, no send), so the job opens no cable. `parseFaTrc` reads `STANDARD_FA` as it is.

**That job is refused today, by the job policy only**, for two reasons:

1. `FA_STREAM2STRUCT` is on no allow list (`default_deny`).
2. Its argument is not printable ASCII and can be longer than `maxArgLength` (200): `shape.args`.

The telegram rule is not involved: the job sends nothing, and if it ever did, the gate would
judge the telegram as it judges any other.

### Options

| | What | Cost | Verdict |
|---|---|---|---|
| a | Job policy **version 8**: `FA` becomes a restricted ECU that allows the list jobs and `FA_STREAM2STRUCT`; a new `allow.byteArgs` entry lets that one job take a Windows-1252 argument of up to 400 characters. Every other job keeps today's argument rule | Three policy implementations, the shared cases, `docs/api.md`, a release and an agent update (the policy hash must match on both sides) | **Proposed**, as the second step |
| b | A decoder in TypeScript | None in policy | Rejected: the format is not established; wrong answers look like right ones |
| c | A copied `fa.trc` on the Mac (`vehicleOrder.file`) | None in policy; stale if the car is recoded | **Proposed**, as the first step and the lasting fallback |

Option a is a job policy change and therefore Ryan's decision (decision 1 below). Until it is
made, only the copied file is built; it already gives the native backend the option modules.

### Design

- **Sources, in order.** VM backend: the agent's `fa.trc` (as today), then the stored car read,
  then the copied file. Native: the stored car read, then the copied file. The first that gives
  an order wins; the line `ediabas_module_check` and the sweep print names the source and its
  time, and says of a copied file that it is a copy.
- **None yet.** `ediabas_module_check` and the sweep say there is no vehicle order, name each
  source tried and what to do (set `vehicleOrder.file`, or read it from the car), and expect
  only the `always` modules, as today. Option checks say "not checked".
- **When it is read from the car.** `vehicleOrder.ecu` in `config.local.json` names the module
  that holds the order (`CAS` on the owner's car; no default, the bridge does not guess). Two
  moments, one rule: a successful `C_FA_LESEN` on that module is decoded and stored.
  1. Whenever that job passes through `ediabas_job` or `ediabas_jobs`.
  2. At the fresh start of a sweep or census (not on a resume), as its first job. A failure is
     a note; the run goes on with the order it has.
  `ediabas_module_check` never sends: it reads the store.
- **What is stored.** `<dataDir>/vehicle-order.json`, mode 0600: the decoded order, the module
  and the read time. Not the stream, which is the car's own record and is not needed again.
  (The session snapshot of the read is unchanged by this design: it holds job results as it
  does today.) `STANDARD_FA` holds no VIN.
- **When the decode fails.** `SPEICHER_STATUS` not `BELEGT`, the decoder not `OKAY`, `FA.PRG`
  not in `ecuPath`, the policy older than 8, or text `parseFaTrc` cannot place: nothing is
  stored, the earlier order stays, and the answer says why.
- **A changed order mid-sweep** is refused as today ("call with restart: true").

## 2. `bridge_logs_list` and `bridge_logs_read`

Two read-only tools, on the native backend only, with the arguments of `vm_logs_list` and
`vm_logs_read`. The engine reports its three folders in `health` (`stateDir`, `traceDir`,
`recordDir`; both engines); the Mac server reads the files itself.

- **Returned:** name, size and time of, and ranges of text from, regular files directly in
  those folders whose names are the engine's: `audit.log`, `variants.json`, `latch.json`;
  `*.trc`; `kline-*.jsonl`. At most 65,536 bytes a call, the last 16,384 by default.
- **The VIN.** Traces and recordings hold every byte the car answered, so they hold the VIN
  (identification and vehicle-order replies). It is not masked: the bytes are hex and a VIN can
  span frames, so a mask would be unreliable, and the conversation sees the VIN already
  whenever a job returns it. Instead every answer from the trace or record folder starts with a
  line saying so and that the text must not leave the conversation.
- **Not returned:** anything outside the three folders, subfolders, links (a link is refused,
  not followed), files of any other name, the engine's config, the Mac's data folder.
- `grep` is a plain substring per line, not a regular expression: the agent's .NET matcher
  cannot backtrack, JavaScript's can.

## 3. The VM-watch server

- **Boundary.** A new package `vm-watch/` with its own MCP server `bimmer-vm-watch`: the five
  tools `vm_health`, `vm_list_windows`, `vm_screenshot`, `vm_logs_list`, `vm_logs_read`, same
  names and arguments. Every request it can make is a `GET` to `/hello`, `/health`, `/windows`,
  `/screen/capture`, `/logs` or `/logs/read`. It has no job policy, no telegram rule, no
  `/ediabas/` path and no engine; a test reads its sources to hold that.
- **What it shares with `mac-mcp`:** no code. It carries its own copies of the VM address
  finder, the token reader and the HTTP client, cut down to those six paths. It reads the same
  environment variables and the same three `config.local.json` keys (`vmName`, `vmMac`,
  `agentPort`) and the same Keychain token, so the owner sets nothing new. The copies are
  duplicates until plan 11 deletes the originals; the safety doc already accepts one such copy.
- **The bridge** keeps its own `vm_*` tools on the VM backend until plan 11. On native it has
  none; the owner adds `bimmer-vm-watch` beside it.
- **The skills.** `bmw-standard-tools` and `bimmer-bridge` name tools by base name, so they
  find the same five names under the new server's prefix; each gets one paragraph saying where
  the tools come from. `tool32-battery-registration` is the owner's and not in this repo.
- **The agent in the VM** is not changed, rebuilt or reinstalled by P8. After plan 11 it keeps
  `/hello`, `/health`, `/windows`, `/screen/capture`, `/logs`, `/logs/read`, its token and its
  updater, and loses `/ediabas/*`.
- It is outside `release.sh`'s inputs and has its own version.

## 4. `describeFile` `detail`

`detail: true` on the job list adds each job's arguments and results. The agent has it. The
.NET engine's service has it too, but its front does not accept the key; the Zig engine has
neither. Both fronts gain it, the Mac passes it through, and `dev/engine-diff.ts` compares the
two engines' `detail` answers over a whole Ecu folder. The agent and the .NET engine run the
same C# (`EdiabasService.DescribeListFromFile`), so holding Zig to .NET holds it to the agent.

## Choices made here that the roadmap does not fix

1. The car read needs BMW's decoder job and so job policy version 8 (options above).
2. The copied file ships first and on both backends; the car read second.
3. `vehicleOrder.ecu` has no default.
4. A fresh sweep or census reads the order first; `ediabas_module_check` never sends.
5. The store holds the decoded order only.
6. `bridge_logs` is two tools; the engines report their folders in `health`.
7. Traces and recordings are returned unmasked with a notice.
8. `grep` in `bridge_logs_read` is a substring.
9. The watch server is its own package with copies, not shared modules.
10. The watch server writes no audit file of its own; the agent audits every request.
11. The agent in the VM is untouched in P8.

## Decisions for Ryan

1. **Job policy version 8** for the decoder job (option a). Without it, the vehicle order on
   native comes only from a copied `fa.trc`. **Decided 2026-12-07: yes.** Part E is built after
   plan 7 lands.
2. **The argument cap** for that job: 400 characters proposed (the cookbook gives 320 bytes for
   `CAS`; the decoder accepts up to 1 kByte). **Decided 2026-12-07: 400 characters, as
   proposed.**
3. **Unmasked traces and recordings** in `bridge_logs_read`, with the notice (built as proposed
   in part B, PR #70). **Decided 2026-12-07: yes, as built.**
4. **Where `vm-watch/` lives at publish:** this repo outside the release inputs (proposed), or
   a repo of the owner's. **Decided 2026-12-07: this repo, outside the release inputs.** The agent's source stays in `vm-agent/` through P8; plan 11 removes
   its EDIABAS path and keeps or moves the rest to match.

## Borders

- **Plan 7** edits `mac-mcp/src/config.ts`, `nativeClient.ts` and `server.ts` and deletes
  `splitBackend.ts`. Nothing here reads `describeEnginePath` or depends on the describe route.
  After plan 7 the Zig engine runs the decoder job; that needs plan 3's interpreter and plan
  5's job service to pass `args` as Windows-1252 bytes, and belongs on the desk gate's list.
- **Plan 11** deletes `agentClient.ts` and the bridge's `vm_*` tools. It keeps `vm-watch/`, the
  log types (they move to `bridgeLogs.ts` here) and the stored-order and copied-file sources,
  and removes the `vm` source from `vehicleOrder.ts`.

## Seen, not in this plan

`faTrc.ts` labels `&` paint and `%` upholstery; upstream reads them the other way round
(`DetectVehicleBmwBase.cs`). Neither field is used for anything but display.
