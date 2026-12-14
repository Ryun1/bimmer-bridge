# Safety: how read-only is enforced

The bridge is read-only by construction. [The table below](#the-rules-and-what-enforces-them)
is the list of rules and says which code enforces each one. They are enforced in code on both
sides, not only in tool descriptions or skills, which are guidance. Check any change against
this list. The native engine (the default backend, on the Mac) keeps the same rules with its own code:
[Native engine](#native-engine).

**Anything that runs against the car is run by the owner, at the car.** Claude Code may run only jobs that
cannot reach a module: the `TMODE` and `UTILITY` info jobs, and `ediabas_describe` (the `_JOBS`
family), after the owner confirms the cable is not plugged into the car (it may still be in the VM;
a real SGBD does not load without it).

## The layers

A call to the car passes these checks in order; the numbers are the rules in
[the table below](#the-rules-and-what-enforces-them). Any one of them refusing ends the call.
The gate is the only layer that stops a telegram's bytes before they are sent; the telegram
check proves afterwards what was sent and shuts everything once it finds something it refuses.
The Mac's pre-flight (0.14.0) sits in front of both: it reads the job's code from its SGBD file
and refuses a job whose requests the gate would refuse, before anything is sent
([below](#the-pre-flight-telegram-check-mac-0140)).

```mermaid
flowchart TD
  Call["tool call from Claude"] --> L1
  L1["only read-only tools and routes exist<br/>rules 1, 2: server.ts, Endpoints.cs"] --> L2
  L2["Mac job policy<br/>rule 3: mac-mcp/src/policy.ts"] -- allowed --> L2a
  L2a["Mac pre-flight: the job's code against the telegram rule<br/>rule 3a: mac-mcp/src/preflight.ts"] -- "clear or not checked" --> L3
  L3["network: on-link address, /hello proof,<br/>firewall, source address, token<br/>rule 6"] --> L4
  L4["agent job policy + description screen<br/>rule 3: JobPolicy.cs, CommentScreen.cs"] -- allowed --> L5
  L5["conflict check: no BMW tool holds the cable<br/>rule 4: ConflictCheck.cs, all through the request"] -- clear --> L6
  L6["XGate32.dll judges each telegram<br/>rule 3a: gate/, when installed"] -- allowed --> Car["cable, then the car"]
  Car -. "after the request" .-> L7["telegram check reads IFH.trc<br/>and the gate's CHECK lines<br/>rule 3a: TelegramCheck.cs"]
  L2 -- refused --> R2["refused on the Mac:<br/>nothing is sent"]
  L2a -- "would latch" --> R2a["job_would_latch:<br/>nothing is sent"]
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
| 3a | What EDIABAS sends is checked by its bytes, and the bridge stops after the first telegram the rule refuses | `policy/telegrams.json` (the telegram rule: read services by service ID, the default session, the adapter's own queries, and reviewed exact telegrams; [api.md](api.md#telegram-rule)), applied by `vm-agent/EdiabasAgent.Core/TelegramRule.cs` and tested against every case in `policy/telegram-cases.json`. `vm-agent/EdiabasAgent.Core/TelegramCheck.cs` reads EDIABAS's interface trace (`IFH.trc`, parsed by `IfhTrace.cs`) after every EDIABAS request and judges every `SENDECUTEL`; with `telegramCheck` `enforce` (the default) a refused telegram, an unknown interface function, an unreadable trace line, or no trace for a request that ran a job fails the request and latches: every later EDIABAS request is refused until the agent restarts, and `/health` shows the latch. With `IfhTrace` below 3 in `EDIABAS.INI` nothing is sent. This **proves** what was sent and stops everything after it; it cannot stop the first telegram. Before any of this, the Mac's pre-flight (`mac-mcp/src/preflight.ts`, with the rule ported in `mac-mcp/src/telegramRule.ts` and tested against the same cases) refuses a job whose code holds a request the rule refuses (`job_would_latch`, nothing sent; [below](#the-pre-flight-telegram-check-mac-0140)); it only sees what the code shows, so it adds to the agent's check and the gate and replaces neither. The interface handler under `gate/` (`XGate32.dll`, [gate/README.md](../gate/README.md)), opened with `ediabasInterface` `GATE:…`, stops one before it is sent. `requireGate` makes an enforcing gate with the agent's own list compulsory: a `GATE:` interface; `XGate.ini` beside `api32.dll` not at `Mode=log` (checked before EDIABAS is opened; a refusal, no latch); and, after each request, every `CHECK` line the gate logged for it reporting `mode=enforce`, the agent's rule version and the first 12 hex digits of its `telegramsSha256` (otherwise `gate_not_enforcing`, which latches under `enforce`; [api.md](api.md#telegram-check-agent)). Telegram rule version 2 |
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

## Native engine

On the native backend (the default; `EDIABAS_BACKEND=vm` selects the VM) the Mac server starts
the `ediabasd` its `ediabasdPath` names (by default the Zig `ediabasd`, `ediabasd/zig-out/bin/ediabasd`,
which `dev/update-mac.sh` builds) as a child process
and talks to it over stdin and stdout ([api.md](api.md#ediabasd-stdio-native-engine)),
with the cable plugged into the Mac. There are two engines of that name. The .NET engine
(`engine/ediabasd-net`) runs the VM agent's service and job policy on EdiabasLib and the cable
layer `libkline` (`kline/`). The Zig engine (`ediabasd/`) is its port: its own policy, screen
and job service, on the same libkline as a linked Zig module. The rules above hold; this table
says what enforces each one natively in each engine, and what is absent.

The Zig engine's job service (`ediabasd/src/service/`) runs in the installed binary on the
device (since plan 5, task 15), in its tests and in the dev replay build `ediabasd-replay`,
whose cable is a recording. The device is opened only by `ediabasd/src/service/device.zig`.
Where a cell below names a Zig file for a job's path, that file enforces the rule wherever the
job service runs.

| # | Enforced natively in |
|---|---|
| 1 | There is no VM and no input route. `ediabasd`'s methods are `ecus`, `describe`, `describeFile` (it reads the SGBD file, offline, like `describe`), `job`, `jobs` and `health`, and `engine/ediabasd-net/Front.cs` is the whole list (Zig: `ediabasd/src/front.zig`, `dispatch`); `unlatch` is a command line only (rule 3a). The Mac server registers only read-only tools on native too (`mac-mcp/src/server.ts`). `bridge_health` warns about this user's other processes that have the cable open, naming at most five and then saying how many more: `kline/src/holders.zig` finds them, `Health` in `Front.cs` reports them. Any process of the owner's user (a shell, or a Claude Code session with a shell tool) is outside the bridge and goes around every native rule: it can remove `latch.json`, edit the config, or open the cable itself. Car sessions run in Claude Desktop, which has no shell |
| 2 | No method for a write (`Front.cs`; Zig: `ediabasd/src/front.zig`); the job policy refuses them by name (rule 3); the frame gate refuses write services by their bytes (rule 3a) |
| 3 | The same `policy/policy.json` and the same `JobPolicy` and `CommentScreen` from `vm-agent/EdiabasAgent.Core`, which `engine/ediabasd-net/EdiabasdHost.cs` builds the service on. The Mac checks the policy before it asks the engine anything (`policy.check` in `mac-mcp/src/server.ts`, from `mac-mcp/src/policy.ts`), and refuses every `ediabas_*` tool with `[policy_mismatch]` when the engine's policy hash and this Mac's differ (an engine that reports no hash is refused too, as it cannot be compared, `preflight` in `mac-mcp/src/server.ts`; the Zig `ediabasd` reports none only when its built-in policy did not load, and then also refuses every job itself with `policy_unavailable`, `ediabasd/src/policy.zig`). `ediabasd` re-reads `reviewedJobs` before every request (`EdiabasdHost.RefreshApprovals`), and the Mac announces a change as it does for the VM. Zig: the same `policy/policy.json` built in, read by `ediabasd/src/policy.zig` (fail-closed differences D4 and D5), the description screen and approvals by `ediabasd/src/screen.zig`, and the run-time screen of a job by `ediabasd/src/service/job_screen.zig`, which reads the description from the SGBD file where the .NET engine runs `_JOBCOMMENTS` (D61, D62); `reviewedJobs` is re-read before every request in `ediabasd/src/front.zig`. The Zig engine applies `deny.ecuJobs` and restricted ECUs to the variant a group resolves to, before the job runs, and answers `job_not_allowed`; the .NET engine and the VM judge the requested name only. (`Policy.ecuRule`, checked in `ediabasd/src/service/engine_runner.zig`; README D70) |
| 3a | `kline/src/gate.zig` judges every whole telegram with the concept the SGBD declared, under telegram rule version 2 (`policy/telegrams.json`, built in), **before a byte is written**. BMW-FAST (`0x010F`), KWP2000\* (`0x010D`) and D-CAN (`0x0110`) are read; DS2 (`0x0006`), KWP2000 BMW (`0x010C`), no concept and an unknown one are refused. Every frame the gate accepts goes into libkline's sent log (`kline/src/session.zig`, `sentFrames`; C ABI `kline_sent_count` and `kline_sent_frame`), with the concept in force, before a byte of it is written, and with `recordDir` set it is recorded before it is written too; a send that cannot be logged (4096 frames or 1 MiB a session) or recorded (a `recordDir` that cannot be written, or a recording that has failed) is not written (`KLINE_NOT_RECORDED`), and a write that fails or is cancelled part-way stays in the log as `failed` or `cancelled` and is recorded as a `sendfail`. Both engines return the sent log with every `job` and `jobs` answer (`sent`; `health` says `sentLog: 1`; [api.md](api.md#ediabasd-stdio-native-engine)). `kline/src/session.zig` judges the concept when it is set (`setConcept`, with `gate.conceptRefusal`), so a refused concept latches before any line signal. A line setting is judged with the declared concept too (`gate.lineRefusal`): only BMW-FAST's and D-CAN's 115200 8N1 and KWP2000\*'s 9600 8E1 pass, and a line before any concept, or any other line, is refused and latches, so an allowed telegram cannot reach a module at another rate or framing, where it would read as another telegram. The first refusal latches the handle: every later send, concept, line setting, DTR, RTS and break is refused without touching the port; a break with no accepted concept is refused and latches; releasing a break always passes. The binding refuses the same signals once latched, and opens nothing when the SGBD connects again, so a hang-up and reconnect cannot set the line or raise DTR or RTS (`engine/EdiabasLib.Native/KlineTransport.cs`). `ediabasd` writes the refusal to a latch file (`engine/ediabasd-net/RefusalLatch.cs`, `latch.json` in the state directory) the moment the binding first meets it (`KlineTransport.OnRefused`, set in `NativeEdiabasApi.Live`), while the job is still running, so a kill before the job ends still leaves the file. It sets it again after the job, after the SGBD's `ENDE` at the end of a request, and before a stuck exit; the first refusal is kept. If the file cannot be written, the process stays latched from memory, and that latch lasts only as long as the process: a kill or a stuck exit leaves nothing behind. While the file exists, `job` and `jobs` answer `frame_refused` before anything else, in this process and every later one. The bridge's own tools cannot clear it; `ediabasd unlatch`, run in a terminal, does. Nothing stops another process of the same user from removing the file (rule 1). A latch file that cannot be read counts as a latch. The .NET engine answers a refusal in a job that then runs out of time `job_timeout`, and one in the request's `ENDE` as the job ended: the latch is set all the same, and `bridge_health` shows it. The Zig engine answers both `frame_refused` (a job that does not stop after the break is answered `job_timeout`, and the process exits stuck, latched): its runner reports a cable latched at the request's end, and the service fails the whole request (`ediabasd/src/service/service.zig`, `endWith`; README D69). Gate identity: at start `ediabasd` compares libkline's rule version and list hash with its own copy of `policy/telegrams.json` and refuses every job when they differ or cannot be asked (`EdiabasdHost.GateProblem`); the Mac refuses every `ediabas_*` tool with `[gate_mismatch]` when the engine reports no gate or no list, says `matches: false`, or reports a list that is not the first 12 hex digits of this Mac's `policy/telegrams.json` hash, and when the Mac cannot read that file (`gateMatches` in `mac-mcp/src/nativeClient.ts`, applied in `mac-mcp/src/server.ts`). libkline is loaded only from beside the assembly (`engine/EdiabasLib.Native/KlineNative.cs`). Zig: the same `kline/src/gate.zig`, linked as a Zig module, so the gate's identity is fixed when `ediabasd` is built; `ediabasd/src/front.zig` still refuses every job with `gate_mismatch` when it differs (`health.zig` reads it). A parameter block longer than 1,024 elements is refused with IFH-0041 before it is parsed or declared (`setCommParameter` in `ediabasd/src/link/live.zig`, `obd.max_comm_parameters`). The live interface then parses the block once, which sends nothing, to note a concept this engine has no transport for (DS1, DS2, KWP2000 BMW; `params.parse`); after that the link declares the block to libkline (at once when a session is open, else at the connect) before it parses it again to set the line (`setCommParameter` in `ediabasd/src/link/obd.zig`). The installed binary's device opener (`ediabasd/src/service/device.zig`) checks, in order, before it opens the device: the latch (one there, or a latch file that cannot be read, opens nothing); that the latch's folder can be written (`Latch.folderWritable` in `ediabasd/src/latch.zig`: the state folder made 0700 when it is missing, then a temp file of 8 KiB, `Latch.probe_len`, more than any latch, made beside `latch.json` as a latch write makes it and removed at once; a latch kept in memory only, with no file path, fails it too; when it fails, a refusal could not outlast the process, so the open answers `gate_refused` and says on stderr `ediabasd: the latch folder of <path> cannot be written; the cable is not opened`; the Mac's `noPersistentLatchRefusal` in `mac-mcp/src/macLatch.ts` makes the same check, of the same size, before any car tool sends); the gate's identity; the port; the holder check. The latch file is read and written by `ediabasd/src/latch.zig`; the job service's engine runner writes it at the refusal (the link's `onRefused`), after the job and after `ENDE` (`ediabasd/src/service/engine_runner.zig`), and `ediabasd/src/stdio.zig` and `cli.zig` write it once more before a stuck exit. The Mac server latches too (`mac-mcp/src/macLatch.ts`, set from `mac-mcp/src/nativeClient.ts`): when a `job` or `jobs` request is answered `frame_refused`, when the engine exits with code 3 (stuck) at any time, and when a `job` or `jobs` request is lost to the engine (the Mac's 90 s kill, its kill at its own shutdown when Claude quits, written before the process exits, or an exit or a signal while it is in flight: what reached the car is unknown), it writes the engine's own `latch.json`, at the `latchPath` the engine last reported in `health`, in the engines' format with `what` `"mac"` (README D72). It never replaces a latch already there (temp file, then a hard link). Every engine run then refuses every job, `bridge_health` shows it, and `ediabasd unlatch` clears it, as for the engine's own. If the file cannot be written the Mac holds the latch in memory until the MCP server restarts, and `bridge_health` warns of it. Before any car tool sends (`mac-mcp/src/server.ts`, `preflight`), the Mac refuses with `frame_refused`, nothing sent, while the engine reports a latch, while it holds one in memory, or while a latch it wrote is still at a path the engine no longer reports (its `stateDir` changed; the Mac remembers that path only until the MCP server restarts, so the refusal tells the user to remove that file, or set `stateDir` back and run unlatch, before restarting Claude); the same check runs again just before each `job` or `jobs` request is written, so a call that passed it before another call latched sends nothing; an engine child started in the middle of a call (after the last one exited or was killed) has its newest `health` (asked then, when it has answered none) put through the same checks as the pre-flight's (`checkEngineHealth`, passed to `NativeClient` as `onFreshChild`) before its first `job` or `jobs` line, so it runs no job the pre-flight would have refused; and with `config_error` when the engine reports no latch file or the latch folder cannot be written by this user. The second, independent check (native: the Mac's check of the engine's sent record): after every `job` and `jobs` answer, ok or not, the Mac judges each frame in the answer's `sent` under the concept listed with it, with its own port of the telegram rule (`mac-mcp/src/telegramRule.ts`, which shares no code with `gate/` or `kline/`, tested against every case in `policy/telegram-cases.json`; `mac-mcp/src/sentCheck.ts`, applied in `mac-mcp/src/server.ts`, `sentChecker`, before the answer becomes the call's result). A frame the rule refuses fails its request with `telegram_not_allowed` and latches with `what` `"mac_check"`; no `sent` in the answer, a record that says it is not complete (a stuck request, or frames the engine could not all list), a record or frame the Mac cannot read, or a check that fails part-way fails it with `telegram_check_unavailable` and latches with `what` `"mac"`, `reason` `no_record`. Either way that request's result does not reach the model, and the latch is set before the next request can be written. For a tool that sends one request that is the whole call; a tool that sends several (`ediabas_read_faults`, `ediabas_vehicle_status`, a sweep) keeps the results of its earlier requests, each already checked and passed, and sends nothing more ([tools.md](tools.md#errors)). A whole record that lists no frame is not a finding: libkline logs every frame before it is written and `complete` says the log was copied whole, so it means nothing was written (a job that only reads the cable's lines, as `UTILITY` `STATUS_ZUENDUNG` does, opens the cable and writes no frame). It fails closed: before any car tool sends, the Mac refuses with `config_error` an engine whose `health` lacks `sentLog: 1` (one built before the engines returned the record, a replay build included), and with `telegram_check_unavailable` when its own rule did not load (nothing sent, no latch). It catches a bug in `kline/src/gate.zig`'s rule or the list it is built from, a session that sent under a concept it should not have, and a build whose gate was weakened but still reports the same list hash. It cannot stop the first frame: it judges what has already been sent, as the VM's trace check does, and stops everything after it |
| 4 | `kline/src/port.zig`: an `flock` on `/tmp/kline-<device>.lock` and exclusive open (`TIOCEXCL`). No override. Before a request opens the cable, `ediabasd` asks libkline which of this user's other processes have it open (`EdiabasdHost.CableBusy`, asked by `engine/ediabasd-net/NativeEdiabasApi.cs`): one that does fails the job with `cable_in_use`, naming it, and a lookup that fails refuses too. A cable passed through to the VM is absent on the Mac (`cable_not_found`). Zig: the job service asks its cable's holder check before a request's first live job and refuses the job when another process holds it (`cable_in_use`, with the sentence the cable gives; `ediabasd/src/service/engine_runner.zig`, over `service/cable.zig`'s `holders`); `ediabasd/src/health.zig` lists holders for `health`. The device is opened only by `ediabasd/src/service/device.zig`, and only after the latch, the latch folder's writability, the gate's identity, the port and the holder check (a holder, or a lookup that fails, is `cable_in_use`, with the reference's sentences); libkline's device open is named once there (`ediabasd/src/root.zig`, `test "libkline's device open is named once, in src/service/device.zig, as open_device"`), and libkline's `port.zig` then takes the `flock` and `TIOCEXCL` as for the .NET engine |
| 5 | EdiabasLib opens the port when the SGBD's `xconnect` asks for it and closes it at the request's `End` (`NativeEdiabasApi.cs`); `Port.close` releases a held break first (`kline/src/port.zig`). A job still busy 10 s after it was broken off (`EdiabasService.BreakGraceMs`) ends the process: `ediabasd` answers, latches any refusal, and exits with code 3 (`engine/ediabasd-net/StdioServer.cs`); the Mac starts a fresh one for the next request. Zig: the engine runner opens the cable's session at a live job's first interface call and closes it after `ENDE` at the request's end (`ediabasd/src/service/engine_runner.zig`); the grace is `break_grace_ms` in `ediabasd/src/service/service.zig`, also for `ENDE` (D66), and the exit is `exit_stuck` in `ediabasd/src/stdio.zig` (`cli.zig` for a command) |
| 6 | No listener: stdin and stdout of a child process. The child gets only a short list of environment variables (`CHILD_ENV_KEYS` in `mac-mcp/src/nativeClient.ts`) and is stopped when the Mac server closes. The list no longer includes `DOTNET_ROOT`, and the server passes the child none of its own: the Zig engine needs no .NET runtime, and the reference engine's wrapper sets it itself |
| 7 | `ediabasd` reads `ecuPath` and its config. It writes only the state directory (`audit.log`, `variants.json`, `latch.json`; the config's `stateDir`, else `$XDG_STATE_HOME/bimmer-bridge`, default `~/.local/state/bimmer-bridge`), `traceDir` (EdiabasLib's traces) and `recordDir` (libkline's recordings), and libkline's lock file in `/tmp`. The state directory is created 0700 and its files 0600 (`OwnerOnly` in `engine/ediabasd-net/NativeConfig.cs`); recordings are created 0600 (`kline/src/recording.zig`). The Mac server makes one write there: its own latch into the engine's `latch.json` (rule 3a; `mac-mcp/src/macLatch.ts`: a temp file `.latch-mac-<pid>-<hex>.tmp`, 0600, beside it, hard-linked to `latch.json` and removed, never replacing a file there), creating the state folder (0700) first when it is missing, as its check that the folder can be written does too; that check writes a trial file `.latch-probe-<pid>-<hex>.tmp` (0600, 8 KiB, more than any latch, the size the Zig opener's check writes) and removes it at once. Otherwise it reads, and never writes, the three folders through `bridge_logs_list` and `bridge_logs_read` (`mac-mcp/src/bridgeLogs.ts`), at the folders the engine's `health` reports: only the engine's own file names directly in each folder (`audit.log`, `variants.json`, `latch.json`; `*.trc`; `kline-*.jsonl`), by file name, following no link (a link, a subfolder, another name, or a folder spelled other than as listed or by its real path, doubled or trailing slashes aside, is refused), at most 65,536 bytes a call. Traces and recordings are returned unmasked, with a note that they hold the VIN. As in `vm_logs_read`, a read's file text sits between an opening line and the line `[end of file text <tag>]`, with 32 random hex digits new for each call (`formatLogRead` in `mac-mcp/src/format.ts`), so text in a file cannot end the block or pass for the bridge's own words. Two writes are not owner-only: EdiabasLib's trace files in `traceDir` follow the umask, and the lock file in `/tmp` is mode 0666 by design, so a run under another user meets the same lock. A state directory or `audit.log` from an older build keeps its mode; `variants.json` and `latch.json` are replaced whole, 0600, at each write. Zig: the same paths from `ediabasd/src/config.zig` (`state_dir`, `auditPath`, `latchPath`, `variantsPath`), the same modes (`ediabasd/src/state_files.zig`). Its job service writes `audit.log`, `latch.json`, `variants.json`, `ifh.trc` in `traceDir` (0600, at most 64 MiB a job, D67; no API trace) and a recording in `recordDir` (libkline's, opened by `ediabasd/src/service/device.zig` with the config's `recordDir`; in a replay build, the replay's), and libkline's lock file in `/tmp`; `unlatch` removes `latch.json`. Each device open creates and removes one temp file (`.latch-<32 hex>.tmp`, 0600, 8 KiB) in the state folder, to prove it can be written |
| 8 | No setter in the protocol or the command line (`Front.cs`, `engine/ediabasd-net/Cli.cs`; Zig: `ediabasd/src/front.zig`, `ediabasd/src/cli.zig`); the config is the owner's file. An SGBD sets config values with `cfgis`; `cfgis "RetryComm", 0` stops the repeat of a failed transmission, so each telegram is tried once, for the rest of the request (Zig: `retryComm` in `ediabasd/src/interp/props.zig`, read at each transmit in `ediabasd/src/link/live.zig`; the live engine and its config are made new for each request, `ediabasd/src/service/engine_runner.zig`). It can only send less. The transport opens the port path it was built with, not EdiabasLib's `ComPort` (`KlineTransport.cs`) |
| 9 | `engine/ediabasd-net/AuditLog.cs` (one `AuditLine` per request and per batch item, `stdio` or `cli` as the address; Zig: `ediabasd/src/audit.zig`, `zig-stdio` or `zig-cli`, every byte outside printable ASCII as `_`, D7) and the Mac's `mac-mcp/src/audit.ts`. The latch file holds what was refused, the reason, the concept, the refused frame's first 64 bytes and its whole length |
| 10 | Unchanged: a working rule, not a code check |

**The Zig engine.** What runs a job in it, and where each check sits, is in the table above. Its
installed binary runs jobs on the device since plan 5, task 15: `ediabasd/src/main.zig` gives
the front the device's cable (`ediabasd/src/service/device.zig`), whose opener checks the latch,
that the latch's folder can be written, the gate's identity, the port and the holders, in that order, before it opens the device; the
front checks the latch and the gate's identity before the job service too. Tests in
`ediabasd/src/root.zig` and `ediabasd/src/main.zig` hold that: libkline's device open is named
once, in `service/device.zig`, and that name only there and in `main.zig`, never in a test;
`Device.init` is the only function there that takes the device function, and it takes the
latch, the gate's identity and the holder check with it; `main.zig` names nothing of the link,
the interpreter, the dev builds or the test helpers, and gives the command line only the
device's cable; `cli.zig` makes no cable but the one its setup's function makes; the word replay
appears in no source file outside `link/`, `interp/`, `dev/` and `testing/`, so no switch in the
installed binary can turn on a recording; and the compiled binary holds the device opener and no
opener of a recording (a check of its symbols). No test opens the device: each is given a
function that records its arguments. An installed engine of either kind refuses a config naming a recording
(`replay`, an unknown key, exit 78). The dev replay build is installed only by `zig build replay`,
into `zig-out/dev/`, never `zig-out/bin`; it refuses a state folder that is not its own, so a
recording's refusal never latches the installed engine. The Mac server warns on it in
`bridge_health`, marks every answer from it, and refuses every `ediabas_*` tool on it unless
`EDIABAS_DATA_DIR`, `EDIABAS_HISTORY_FILE` and `EDIABAS_AUDIT_LOG` are all set and
`capturesDir` is inside the data folder (`mac-mcp/src/server.ts`), so a recording's reads never
reach the owner's store.

**The engine binary is a deliberate install (the pin).** In the VM the agent runs only once the
owner installs it (`vm-setup/install.ps1`, `vm-setup/update.ps1`). On native, `dev/update-mac.sh`
pins the one binary it builds, `ediabasd/zig-out/bin/ediabasd` (the default engine: the Mac's
default `ediabasdPath` is this pinned path, `PINNED_ENGINE_PATH`), in `engine-pin.json` at the repo
root (git-ignored, mode 0600: its real path, SHA-256, commit and time). Before each start of an
engine, restarts included, the Mac resolves the binary's real path and checks it
(`mac-mcp/src/enginePin.ts`, called from `ensureChild` in `mac-mcp/src/nativeClient.ts`): a pinned
path whose SHA-256 differs, and the checkout's Zig build output with no pin for it (no file, a file
that does not parse, or no entry for that path), start nothing and answer `engine_unavailable`.
Any other `zig build` in `ediabasd/` therefore makes the bridge refuse until `dev/update-mac.sh`
runs again. Every other engine path (the .NET reference, a replay build, a rehearsal engine) is
not pinned and runs; `bridge_health` says `Engine pin: not pinned`. The pin is in the checkout, so
it guards against a build nobody meant to install, not against someone who can write the
checkout; an install outside the checkout is plan 11 task 10
([publish plan](superpowers/plans/2026-12-05-publish.md)).

**The reference engine.** The .NET engine (`engine/ediabasd-net`) stays as the reference. The Mac
server starts it only when the owner's own `ediabasdPath` (or `EDIABASD_PATH`, which wins) names `dev/reference-engine.sh`, which
sets `DOTNET_ROOT` and execs its Release build; no default, tool or setting the bridge writes
leads to it. It enforces the same job policy and the same frame gate (the cells above that name
`engine/` files), the Mac's checks before each request are the same, and `bridge_health` names it:
`Note: the engine is ediabasd-net, not the default ediabasd-zig: ediabasdPath in config.local.json
(or EDIABASD_PATH) names it.` It is not pinned (above): the pin guards only the checkout's Zig build,
the default engine.

**The watch server (optional, `vm-watch/`).** On the native backend the bridge has no `vm_*`
tools, so a second MCP server, `bimmer-vm-watch`, offers the same five
([vm-watch/README.md](../vm-watch/README.md)). It has no job, no policy and no cable: it asks
the VM agent for `/hello`, `/health`, `/windows`, `/screen/capture`, `/logs` and `/logs/read`,
all with GET, and for none of the agent's EDIABAS paths. Rules 1 and 2 hold for it by the
agent's own endpoints: the agent has no route that clicks, types or writes to the car
(`vm-agent/EdiabasAgent/Endpoints.cs`), so there is nothing for it to ask for. It keeps rule 6's Mac side as the bridge does (only on-link
addresses, the `/hello` proof before the token is sent, the token from the Keychain), with its
own copy of that code, and writes no audit file of its own (rule 9 is the agent's audit line).
What holds its boundary is the client's shape: one `fetch`, with the method `GET` written once,
no body, six fixed paths, and the token sent only to an address that passed the `/hello` proof.
The request checks in `vm-watch/test/client.test.ts` and `server.test.ts` see every request the
suite makes and fail on any that is not a GET to one of the six paths.
`vm-watch/test/boundary.test.ts` is a tripwire beside them: it catches the plain ways of adding
another route in sight of a reviewer (an EDIABAS path on the agent, the policy or telegram rule
files, the bridge's server or an engine named in any file of the package; a method other than GET
in any quoting; an import outside a stated list, which has none of Node's modules that open a
connection; `fetch` outside the client; `eval`, `Function`, `getBuiltinModule` or `globalThis[…]`;
a program other than `/usr/bin/security` and `/usr/bin/plutil`). It does not catch code that
builds a verb, a path, a module name or a program name at run time, so a change under
`vm-watch/src` still needs a reviewer.

**What differs from the VM, accepted.**
- The second, independent check of what was sent (rule 3a) is the Mac's check of the engine's
  sent record (native), where the VM has its trace check of `IFH.trc`. Both judge what was
  already sent and stop everything after it; the gate stops a refused telegram before it is sent.
  It fails closed when the observation fails: an engine that does not report what it sent
  (`sentLog`) is refused before anything is sent, and an answer with no usable record latches.
- A job that does not stop ends the process, and a fresh one starts for the next request. The
  VM agent refuses every EDIABAS request until it is restarted. On that exit `Port.close` does
  not run (the .NET engine's `NativeEdiabasApi.Dispose` leaves a job that is still running
  alone): the operating system closes the device when the process exits. The Zig engine's
  runner closes nothing either while a job runs; for a job that has finished it joins the
  worker thread before it runs `ENDE` and closes anything (`ediabasd/src/service/engine_runner.zig`).
- The holder check sees only this user's processes (libkline can inspect no others unless it
  runs as root), so an empty list means none of this user's other processes, not nobody. The
  lock file stops only another open through libkline. The exclusive open (`TIOCEXCL`,
  `kline/src/port.zig`) is set after the device is opened: it refuses a later open by another
  process, but does not remove one that had the device open before.
- If the latch file cannot be written, the process stays latched from memory and says so on
  stderr; that latch lasts only as long as the process.
- The .NET engine answers a refusal in a job that then runs out of time `job_timeout`, and one
  in the request's `ENDE` as the job ended. The latch is set at the refusal all the same, and
  `bridge_health` shows it. The Zig engine answers both `frame_refused` (README D69), except a
  job that does not stop after the break: `job_timeout`, and the process exits stuck, latched.
- The Mac's queue for the native engine is a copy of the VM client's queue code, not shared
  with it.

## The job policy in plain words

`policy/policy.json` decides, for an ECU (SGBD) name and a job name, whether the job may run.
The Mac checks it before sending anything; the agent checks it again before running anything.
In order, the first step that decides wins:

1. **Shape.** Names must be 1 to 64 letters, digits or `_`; arguments and result filters must
   be printable ASCII, at most 200 characters. Anything else is refused. One job is the
   exception, for its arguments only: `FA` `FA_STREAM2STRUCT` (policy version 8), BMW's
   offline decoder of a vehicle-order stream, may take a byte argument (any Windows-1252
   byte but zero, at most 400 characters); it sends nothing to the car, and the gate judges
   it like any job if it ever did.
2. Names are upper-cased.
3. **Deny.** A job whose name contains a write-like substring (`SCHREIB`, `LOESCH`, `STEUER`,
   `CODIER`, `FLASH`, ...) or has a write-like word between underscores (`START`, `STOP`,
   `LERN`, `PROG`, ...) is refused, whatever else applies. So is a job listed for its ECU in
   `deny.ecuJobs`: jobs whose names and descriptions look like reads but whose SGBD sends a
   write service (for example `ACSM60` `STATUS_ROC`, airbag, "Status ... lesen", which writes
   `$2E` twice). The list names each SGBD and every group that can resolve to it (`D_SIM` for
   `ACSM60`), since the Mac's and the VM's policy see only the name they are given. The Zig engine (README D70) applies `deny.ecuJobs` and restricted ECUs to the variant a group resolves to, before the job runs, and answers `job_not_allowed`; the .NET engine and the VM judge the requested name only. `dev/sgbd-sweep.ts` finds them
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
   `FA` (version 8) is restricted too: `INFO`, the `_` info jobs and `FA_STREAM2STRUCT`.
5. **Allowed by name.** A fixed list of reads (`IDENT`, `FS_LESEN`, `IS_LESEN`, the `_JOBS`
   family, ...) may run on any other ECU.
6. **Allowed by pattern.** Any other `STATUS_...` job may run only if its description passes
   the description screen (below).
7. Everything else is refused (`default_deny`).

The refusal names the rule that decided (for example `deny.substring:LOESCH`). For a
`deny.ecuJob` refusal the Mac adds the reason from `policy/deny-reasons.json`, a Mac-only file
keyed `ECU:JOB` or `*:JOB` (`[job_not_allowed] … (rule deny.ecuJob: sends $31 2A (start routine);
the telegram gate refuses it and would latch the agent)`), and `ediabas_describe` and
`ediabas_find_jobs` print it in the verdict (`not allowed (Mac policy rule deny.ecuJob: …)`, `refused (rule deny.ecuJob: …)`). The agent never reads that file and a reason never
changes a verdict; a file of the wrong shape is a line in the server log and no reasons, and the
policy still loads. The exact rules,
including how the file itself is validated, are in [api.md "Job policy"](api.md#job-policy).
How to change the policy safely: [policy/README.md](../policy/README.md).

## Policy version 7: the CAS jobs refused, and why (0.14.0)

Version 7 (2026-12-03) adds `deny.ecuJobs` entries only; the file's shape is unchanged. Each
entry has its reason in `policy/deny-reasons.json`. The CAS entries are on every name that
carries the CAS entries (`CAS`, `CAS_RR` and the groups `D_0032`, `D_0040`, `D_CAN`, `D_CAN2`,
`D_CAS`, `D_EXX`, `D_FDM`, `D_MOST`, `D_RLS`); `CAS4` and `CAS4_2` (a later CAS whose jobs send
differently; this car has `CAS.prg`) get `STATUS_EWS4_SK` only.

| Job | Ruling | Reason (as the refusal prints it) |
|---|---|---|
| `STATUS_WAKEUP_HISTORY` | refused: would latch | sends $31 2A (start routine); the telegram gate refuses it and would latch the agent |
| `STATUS_KL15_ABSCHALTUNG`, `STATUS_CC_DATEN_ARG`, `STATUS_FNDCOM_FUNKTION` | refused: would latch | sends $31 (start routine); the telegram gate refuses it and would latch the agent |
| `STATUS_CAS_DIAGNOSE` | refused: would latch | sends $30 01 01 (I/O control, report current state); the gate allows $30 only as reviewed exact telegrams, none for CAS, so it would latch the agent |
| `STATUS_EWS4_SK` | refused: key material | returns immobiliser/key secrets (the EWS4 secret keys: STAT_EWS4_SERVER_SK, STAT_EWS4_CLIENT_SK in CAS.prg; STAT_EWS4_TRSP_SK, STAT_EWS4_DMEDDE_SK in cas4.prg) |
| `STATUS_ISN` | refused: key material | returns immobiliser/key secrets (DATEN: the ISN) |
| `STATUS_SCHLUESSEL_DATEN` | refused: key material | returns immobiliser/key secrets (SECRET_KEY, PASSWORD_TRANSPONDER) |
| `STATUS_MECHANISCHER_SCHLUESSELCODE` | refused: key material | returns immobiliser/key secrets (SCHLUESSELCODE: the mechanical key code) |
| `STATUS_TRANSPONDER_PAGE` | refused: key material | returns immobiliser/key secrets (TRANSPONDER_PAGE: raw transponder data) |
| `STATUS_XTRSP_TEST_DATA` | refused: key material | returns immobiliser/key secrets (TEST_DATA: raw transponder test data) |
| `NVE_65` `STATUS_PAIRING` | refused: would latch | sends 31 FA; the gate refuses it and latches the agent (0.10.0) |

`STATUS_FBD_DATEN` and `STATUS_HS_DATEN` (refused since version 6) now print a reason too.
The `$30` of `STATUS_CAS_DIAGNOSE` is report-current-state, read-like by content, but the
telegram rule allows `$30` only as two reviewed exact telegrams (for `NVE_65` and `IHKA60`), so on
the CAS the gate would refuse it and latch: the same decision as for `STATUS_WAKEUP_HISTORY`. The
telegram rule itself is unchanged (`$31` and `$30` stay refused on the CAS).

**The key-material audit** (2026-12-03, `ediabas_describe CAS job=…` from the file; nothing
sent). Every runnable CAS job whose name suggests key material was described, and refused only
on what its results return:

| Job | Result (evidence) | Ruling |
|---|---|---|
| `STATUS_EWS4_SK` | `STAT_EWS4_SERVER_SK` / `STAT_EWS4_CLIENT_SK`, "Server secret key", 16 bytes | refused |
| `STATUS_ISN` | `DATEN`, "die ausgelesenen ISN Daten" | refused |
| `STATUS_SCHLUESSEL_DATEN` | `SECRET_KEY`, `PASSWORD_TRANSPONDER` | refused |
| `STATUS_MECHANISCHER_SCHLUESSELCODE` | `SCHLUESSELCODE`, "den mechanischen Schlüsselcode" | refused |
| `STATUS_TRANSPONDER_PAGE` | `TRANSPONDER_PAGE`, raw transponder data, 4 bytes | refused |
| `STATUS_XTRSP_TEST_DATA` | `TEST_DATA`, raw transponder test data | refused |
| `STATUS_TRSP_DATEN` | status bytes only | runnable |
| `STATUS_SET_PAGE_TRSP` | `TEST_FLAG` | runnable |
| `STATUS_EWS` | lock status only | runnable |
| `STATUS_FBD_PERSONALISIERUNG` | no key material | runnable |

`N62_TUE`, `KGM_60` and `KOMB60` have no runnable job whose results match ISN, SECRET, SK,
PASSWORD, SCHLUESSELCODE or TRANSPONDER (`ediabas_find_jobs`, 2026-12-03).

Four CAS jobs stay "needs review" (`STATUS_KLEMMENVERHINDERER`, `STATUS_ELV_HISTORY_AUS_BUFFER`,
`STATUS_RDL`, `STATUS_RDU`): the analyser finds only `$21` or `$22` in their code, and a word in
their description matches the screen. Nothing pins them automatically. The owner may pin
`STATUS_KLEMMENVERHINDERER` or `STATUS_ELV_HISTORY_AUS_BUFFER` as with any job
([below](#approving-one-job)). `STATUS_RDL` and `STATUS_RDU`: do not pin yet: their SGBD descriptions mention a $31 date/time routine that the code analyser does not find; until that is explained, the pre-flight's clear verdict for them is not trusted. The skill's job cookbook lists each with what it sends.

## The pre-flight telegram check (Mac, 0.14.0)

The agent's gate refuses a telegram it does not allow and then the agent refuses every EDIABAS
request until it restarts. A job whose code holds such a request is better never sent, so the
Mac judges the code first (`mac-mcp/src/preflight.ts`).

- **Where.** After the policy check and `/health`, before the agent is called, on every path that
  sends a job: `ediabas_job`, `ediabas_jobs`, `ediabas_watch` (once, before the first run),
  `ediabas_read_faults`, `ediabas_vehicle_status`, and inside the loop of `ediabas_sweep` and
  `ediabas_census` (per module and job).
- **How.** The job's code is read with `describe-file` (`code=true`; no EDIABAS, nothing sent). A
  group name (`.grp`) uses the variant of the newest stored read of that name; with none, or when
  the file read fails, the verdict is `not_checked`. The bridge's analyser replays the code to its
  sends (`mac-mcp/src/sgbdCode.ts`); each send whose format and service are known is framed as
  BMW-FAST (concept `010F`, this car's KWP SGBDs) and judged by the full telegram rule, ported to
  TypeScript (`mac-mcp/src/telegramRule.ts`) and run against every case in
  `policy/telegram-cases.json`. Unknown bytes, and a target address `00` (EDIABAS fills it in),
  count as wildcards: the send is `would_latch` only when **no** allowed telegram could match its
  known bytes. So a `00` target that matches a reviewed exact telegram for some address is clear.
  Jumps are not followed, so every send in the code counts, whatever the arguments: one verdict
  per job, which errs toward blocking.
- **Verdicts.** `clear`: sent. `would_latch`: refused with `[job_would_latch]`, nothing sent; in a
  batch (`ediabas_jobs`, `ediabas_read_faults`, `ediabas_vehicle_status`) the whole call is
  refused and the message names every such job, and the sweep and census mark that module
  `[job_would_latch]` and go on. `not_checked` (a send the analyser could not read, a DS2 or other
  non-request send, a group with no stored variant, an agent older than 0.9.0): sent, and the
  agent's check and the gate still apply. A failure of the pre-flight itself is logged and counts as
  `not_checked`; it never refuses. It fails open only when it cannot see the request.
- **A false alarm.** `config.local.json` `preflightExceptions: [{ "job": "ECU:JOB", "reason": "…" }]`
  lets one job run after `WARNING: pre-flight would block this (<detail>); allowed by
  preflightExceptions: <reason>`. `"preflight": "warn"` (default `"enforce"`) lets every such job run
  after `WARNING: pre-flight: <detail>`; it is the last resort for a false positive at the car, not a
  setting to leave on. Both are the owner's: Claude never suggests them to get a job run.
- **Cache.** Verdicts are kept in memory and in `<dataDir>/preflight-cache.json`, keyed `ECU:JOB`
  (verdict, detail, variant and the job's result descriptions, which the value meanings use). The
  whole file is dropped when its stamp changes: the agent's version (on native the engine's name and
  version) and the `telegrams.json` hash, and on native the engine's Ecu folder (`ecuPath`). On the
  VM the Mac cannot see the SGBD files, so a file changed in the VM's Ecu folder without a new agent
  version keeps its old verdict; the agent's telegram gate still judges what is sent. On native the
  Ecu folder is an ordinary folder on the Mac that the owner can change at any time, so each verdict
  also keeps the name of the file the engine read for it and that file's SHA-256, as the Mac reads it
  (`mac-mcp/src/sgbdFile.ts`); a verdict whose file now hashes differently, or cannot be read, is
  judged again, and one whose file the Mac cannot read is not kept. A group name's verdict is judged
  from its variant's `.prg` (the newest stored read's variant): that file's hash keys it, and so does
  the variant, so it is judged again when the car answers as another variant; the `.grp` itself
  does not enter the verdict. A file replaced in the moment between the engine's read and the Mac's
  hash keeps the older verdict until it changes again; the frame gate still judges every telegram.
  A cached check on native costs one read and hash of one SGBD file on the Mac. A running server
  reads the file again before asking the agent on a miss, and merges what it holds under the same stamp when it
  saves, so a warm done while Claude is open is used and kept. A cold entry costs one file read,
  which the sweep and census count against their budget and the car-session clock; warm the cache
  at the desk ([at-the-car.md](at-the-car.md#before-going-to-the-car)).
- **Regression check (release step).** `node --import ./dev/ts-resolve.mjs dev/preflight-check.ts
  regression` runs the pre-flight over every `ECU:JOB` that read `OKAY` in the stored sessions and
  `last-reads.json`, plus the jobs `ediabas_vehicle_status` sends, and lists the jobs the audit log
  names in calls that returned (weaker evidence, shown apart). It exits 1 if a proven job is
  `would_latch`: a job that ran OKAY cannot have sent a refused telegram, so that would be an
  analyser or port bug, and the release waits until it is explained. On 2026-12-03: 19 proven jobs,
  10 clear, 9 not checked, none would latch; of 72 audit-only jobs one would latch,
  `CAS STATUS_WAKEUP_HISTORY`, which was sent on 2026-11-23 before the gate existed and answered
  `ERROR_ECU_SUBFUNCTION_NOT_SUPPORTED` (refused by name in version 7 too). Many jobs come out
  `not_checked`: the pre-flight rarely proves a job clear, and it never blocks one it cannot read.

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
