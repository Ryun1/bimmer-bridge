# Safety: how read-only is enforced

The bridge, as Claude reaches it, is read-only by construction: every frame the engine sends
passes the checks below. [The table below](#the-rules-and-what-enforces-them)
is the list of rules and says which code enforces each one. Programs of the install that a person
can run by hand reach the cable or the reader without some of them;
[What is outside these layers](#what-is-outside-these-layers) names them. The rules are enforced
in code, in the
engine (`ediabasd/`), its cable layer (`kline/`) and the MCP server (`server/`), not only in tool
descriptions or skills, which are guidance. Check any change against this list.

The optional Bluetooth OBD reader is a second path to the car that passes none of these layers
and has a check of its own: [The OBD reader](#the-obd-reader-optional-obdreader).

**Anything that runs against the car is run by the owner, at the car.** Claude Code may run only
what cannot reach a module: the tools that read files (`ediabas_list_ecus`, `ediabas_describe`,
`ediabas_fault_text`, `ediabas_find_jobs`, `ediabas_trend`, …) and `bridge_health`, which never
opens the cable.

## The layers

A job passes these checks in order; the numbers are the rules in
[the table below](#the-rules-and-what-enforces-them). Any one of them refusing ends the call. The
frame gate is the layer that stops a telegram's bytes before they are sent; the Mac's pre-flight
sits in front of it and refuses a job whose code holds a request the gate would refuse; the Mac's
second check judges afterwards what was sent; and the latch stops everything after the first
refusal.

```mermaid
flowchart TD
  Call["tool call from Claude"] --> L1
  L1["only read-only tools and methods exist<br/>rules 1, 2: server.ts, front.zig"] --> L2
  L2["Mac job policy, engine checks<br/>rule 3: server/src/policy.ts, engineHealth.ts"] -- allowed --> L2a
  L2a["Mac pre-flight: the job's code against the telegram rule<br/>rule 3a: server/src/preflight.ts"] -- "clear or not checked" --> L3
  L3["engine job policy + description screen<br/>rule 3: ediabasd/src/policy.zig, screen.zig"] -- allowed --> L4
  L4["latch, latch folder, gate identity, cable holders<br/>rules 3a, 4: ediabasd/src/service/device.zig"] -- clear --> L5
  L5["libkline's frame gate judges each frame<br/>rule 3a: kline/src/gate.zig"] -- allowed --> Car["cable, then the car"]
  Car -. "after the request" .-> L6["Mac's second check of the frames sent<br/>rule 3a: server/src/sentCheck.ts"]
  L2 -- refused --> R2["refused on the Mac:<br/>nothing is sent"]
  L2a -- "would latch" --> R2a["job_would_latch:<br/>nothing is sent"]
  L3 -- refused --> R3["refused by the engine:<br/>the cable is not opened for it"]
  L4 -- "a latch, or the cable is held" --> R4["frame_refused or cable_in_use:<br/>the cable is not opened"]
  L5 -- refused --> R5["not sent; the request fails<br/>and the latch is written"]
  L6 -- "a frame the rule refuses" --> R6["the request fails;<br/>the Mac writes the latch"]
```

Rules 5 (release the cable), 6 (no network exposure), 7 (file access), 8 (no configuration changes),
9 (audit) and 10 (never at the car unattended) are not steps a call passes through, so they are
not drawn.

## The rules and what enforces them

<a id="native-engine"></a>

| # | Rule | Enforced in |
|---|---|---|
| 1 | No input route and no tool that is not a read | Every tool the MCP server registers is marked `readOnlyHint: true` except `car_log_add` and `car_log_remove` (`writes: true` in `server/src/tools/carLog.ts`), which write only the car log file on the Mac (`<dataDir>/car-log.json`) and send nothing. The engine's methods are `ecus`, `describe`, `describeFile`, `job`, `jobs` and `health`, and `Front.dispatch` (`ediabasd/src/front.zig`) is the whole list; `unlatch` is a command line only (`ediabasd/src/cli.zig`, `unlatch`). `bridge_health` warns about this user's other processes that have the cable open (`kline/src/holders.zig` finds them). Any process of the owner's user (a shell, or a Claude Code session with a shell tool) is outside the bridge and goes around every rule here: it can remove `latch.json`, edit the config, or open the cable itself. Car sessions run in Claude Desktop, which has no shell |
| 2 | No writes to the car: no clearing, coding, programming, activations or adaptations | No method for a write (`Front.dispatch`, `ediabasd/src/front.zig`); the job policy refuses them by name (rule 3); the frame gate refuses write services by their bytes (rule 3a) |
| 3 | Jobs are default-deny | `policy/policy.json`, built into the engine and applied to every job by `Policy.evaluate` (`ediabasd/src/policy.zig`), with the description screen and approvals; the Mac checks it first (`PolicyGuard.check`, `server/src/policy.ts`) and refuses an engine whose policy is not its own (`policy_mismatch`). In detail: [Rule 3 in code](#rule-3-in-code) |
| 3a | What is sent is checked by its bytes, and the bridge stops after the first telegram the rule refuses | `policy/telegrams.json`, compiled into libkline: the frame gate judges every frame before a byte is written (`gate.check`, `kline/src/gate.zig`), and its first refusal latches the bridge until the owner runs `ediabasd unlatch`. The Mac's pre-flight judges a job's code before it is sent, and its second check judges what was sent. Telegram rule version 2. In detail: [Rule 3a in code](#rule-3a-in-code) |
| 4 | One user of the cable at a time; no override | `Port.open` in `kline/src/port.zig`: an `flock` on `/tmp/kline-<device>.lock` (`takeLock`) and exclusive open (`TIOCEXCL`). Before a request's first live job the engine asks which of this user's other processes have the cable open (`device.holders` in `ediabasd/src/service/device.zig`, asked from `ediabasd/src/service/engine_runner.zig`): one that does fails the job with `cable_in_use`, naming it, and a lookup that fails refuses too. `Device.openFn` asks again, on the path it is about to open, after the latch, the latch folder and the gate's identity, except when the request's check answered none for the same path less than 100 ms before (`holder_reuse_ms`; that answer serves one open only); the lock and `TIOCEXCL` are taken either way |
| 5 | Release the cable after each request | The engine runner opens the cable's session at a live job's first interface call and closes it after `ENDE` at the request's end (`EngineRunner.begin` and `end`, `ediabasd/src/service/engine_runner.zig`); `Port.close` releases a held break first (`kline/src/port.zig`). A job still busy 10 s after it was broken off (`break_grace_ms`, `ediabasd/src/service/service.zig`, also for `ENDE`) ends the process: `ediabasd` answers, latches any refusal, and exits with code 3 (`exit_stuck`, `ediabasd/src/stdio.zig`); the Mac starts a fresh one for the next request, and writes the latch itself ([The latch](#the-latch)) |
| 6 | No network exposure | The engine has no listener: it is a child process that reads stdin and writes stdout. The child gets only a short list of environment variables (`CHILD_ENV_KEYS` in `server/src/nativeClient.ts`) and is stopped when the MCP server closes. The optional OBD recorder's live page listens on `127.0.0.1` only, while a recorder runs after a log's start ([below](#the-obd-reader-optional-obdreader), row 6). The watch server's network rules are its own ([below](#the-watch-server-optional-watchserver)) |
| 7 | Files: the engine reads its config and the Ecu folder and writes only its own state | `ediabasd` reads `ecuPath` and its config, and writes only its state folder, `traceDir`, `recordDir` and libkline's lock file in `/tmp`. The MCP server writes in the engine's folders only for the latch, and reads them through `bridge_logs_list` and `bridge_logs_read`. In detail: [Rule 7 in code](#rule-7-in-code) |
| 8 | Never change the engine's configuration | No setter in the protocol or the command line (`Front.dispatch`, `ediabasd/src/front.zig`; `ediabasd/src/cli.zig`); the config is the owner's file. An SGBD sets config values with `cfgis`; `cfgis "RetryComm", 0` stops the repeat of a failed transmission (`Props.retryComm`, `ediabasd/src/interp/props.zig`), and the live engine and its config are made new for each request (`ediabasd/src/service/engine_runner.zig`). It can only send less |
| 9 | Audit trail | The engine: one line per request and per batch item (`audit.formatLine` and `audit.append`, `ediabasd/src/audit.zig`, called from `Front.handle`), `zig-stdio` or `zig-cli` as the origin, every byte outside printable ASCII as `_`. The MCP server: one line per tool call (`formatAuditLine` and `AuditLog`, `server/src/audit.ts`). The latch file holds what was refused, the reason, the concept, the refused frame's first 64 bytes and its whole length. See [architecture.md](architecture.md#logs-and-audit) |
| 10 | Never test against the car unattended | Not a code check: a working rule ([development.md](development.md#working-rules)), repeated in the skills. The owner runs everything at the car |

Two more limits follow from the timeouts: the engine refuses a config whose
`maxJobTimeoutSeconds` is above 60, and the Mac never sends a request that runs a job a second
time (`ediabas_request_lost`), so a job cannot run twice because the engine was replaced.

### Rule 3 in code

- **The engine.** `policy/policy.json` is built into the engine and applied by `Policy.evaluate`
  (`ediabasd/src/policy.zig`) to every job, the screen's own `_JOBCOMMENTS` and `_ARGUMENTS`
  reads included; the description screen and approvals by `screen` and `ApprovalList`
  (`ediabasd/src/screen.zig`), and the run-time screen of a job by
  `ediabasd/src/service/job_screen.zig`, which reads the description from the SGBD file. The
  engine applies `deny.ecuJobs` and restricted ECUs to the variant a group resolves to as well,
  before the job runs (`Policy.ecuRule`, checked in `ediabasd/src/service/engine_runner.zig`;
  ediabasd/DIFFERENCES.md D70). `reviewedJobs` is re-read before every request
  (`Front.refreshApprovals`, `ediabasd/src/front.zig`).
- **The Mac.** It checks the policy before it asks the engine anything (`PolicyGuard.check`,
  `server/src/policy.ts`), and refuses every tool that asks the engine with `policy_mismatch` when
  the engine's policy hash is not its own, or when the engine reports none (`checkEngineHealth`,
  `server/src/engineHealth.ts`; the compare is skipped when the Mac's own policy file has no hash, and
  then every job tool already answers `policy_unavailable`). The six tools that read only the
  bridge's stored files, `ediabas_changes`, `ediabas_session_report`, `ediabas_visit_report`,
  `ediabas_fault_history`,
  `ediabas_trend` and `ediabas_module_check`, never ask the engine.
- **A tool is given no way to send but its `CarCall`** (`server/src/carCall.ts`), and only a tool
  whose `reach` is `car` is given one (`server/src/toolDef.ts`).
  - The types refuse `CarCall`'s `runJob` or `runJobs` with anything but an `Admitted` job, which
    only `CarCall` makes, after the job policy, the engine's health and the pre-flight. A cast gets
    past the types; `CarCall` then refuses, as it runs, a job it did not admit itself.
  - What a tool and the pre-flight get of the engine is an object with the file reads alone
    (`onlyFiles`, `server/src/backend.ts`), not the engine under a narrower type;
    `server/test/wiring.test.ts` looks for a send on everything `buildServer` hands them.
  - `server/test/carCall.test.ts` fails when a file other than `carCall.ts`, the engine's own and the
    wiring (`server.ts`) names the engine, its job requests or what makes a `CarCall`. It reads the
    source text: it is there for a mistake, not for code written to get around it.
  - After a final-class error a `CarCall` sends nothing more.
- **The cases.** Both suites run every case in `policy/cases/policy-cases.json` and
  `policy/cases/policy-parse-cases.json`; a policy change without a case change is a bug.

### Rule 3a in code

- **The rule.** `policy/telegrams.json` (the telegram rule: read services by service ID, the
  default session, the adapter's own queries, and reviewed exact telegrams;
  [api.md](api.md#telegram-rule)), compiled into libkline.
- **Before a byte is written** the frame gate judges, all through libkline's `Session` (the
  `kline` command line does not use it: [below](#what-is-outside-these-layers)):
  - every whole frame the engine sends, with the concept the SGBD declared (`gate.check`, applied
    in `Session.send`, `kline/src/session.zig`);
  - every concept when it is set (`gate.conceptRefusal` in `Session.setConcept`);
  - every line setting (`gate.lineRefusal` in `Session.setLine`);
  - whether the line in force was set under the concept declared for the send: a send with no line
    set for its concept, or after the concept changed, is refused as `line_settings` in
    `Session.send`, so an allowed frame never goes out at another rate or framing; this stops the
    7-value KWP2000\* block's leftover transmit
    ([ediabasd/README.md "The link"](../ediabasd/README.md#the-link));
  - every break (`Session.setBreak`).

  A parameter block longer than 1,024 elements is refused with IFH-0041 before it is parsed or
  declared (`setCommParameter` in `ediabasd/src/link/live.zig`, `obd.max_comm_parameters`).
- **The latch.** The first refusal latches the session, and every later send, concept, line
  setting, DTR, RTS and break is refused without touching the port. That rests on the session's
  `latched` field, which nothing but the session's own code should write (what the tests do not
  see: [below](#the-installed-engine)). The engine writes the refusal to `latch.json` (`Latch.set`,
  `ediabasd/src/latch.zig`, from `EngineRunner.latchFrom` in
  `ediabasd/src/service/engine_runner.zig`), and from then on refuses every `job` and `jobs` before
  anything else (`ediabasd/src/front.zig`) and opens no device (`Device.openFn`,
  `ediabasd/src/service/device.zig`) until the owner runs `ediabasd unlatch` ([The
  latch](#the-latch)).
- **The gate's identity.** The engine refuses every job when libkline's rule is not its own
  (`gate_mismatch`, `ediabasd/src/front.zig`), and the Mac refuses every tool that asks the
  engine when the engine's gate is not built from the Mac's `policy/telegrams.json`
  (`gateMatches` in `server/src/nativeClient.ts`, applied in `checkEngineHealth`).
- **In front of the gate**, the Mac's pre-flight (`preflightOrThrow`, `server/src/preflight.ts`,
  with the rule ported in `server/src/telegramRule.ts`) refuses a job whose code holds a request
  the rule refuses (`job_would_latch`, nothing sent; [below](#the-pre-flight-telegram-check)).
- **After it**, the Mac's second check (`judgeSent`, `server/src/sentCheck.ts`, applied by
  `sentChecker` in `server/src/engineHealth.ts`) judges every frame the engine reports having sent, and
  latches on a refusal or a record it cannot read ([The second check](#the-second-check)).

### Rule 7 in code

- **The engine** reads `ecuPath` and its config. It writes only:
  - the state folder (`audit.log`, `variants.json`, `latch.json`; the config's `stateDir`, else
    `$XDG_STATE_HOME/bimmer-bridge`, default `~/.local/state/bimmer-bridge`; paths from
    `ediabasd/src/config.zig`), made 0700 and its files 0600 (`Temp.create`,
    `ediabasd/src/state_files.zig`); `unlatch` removes `latch.json`. Each device open makes and
    removes one temp file (`.latch-<32 hex>.tmp`, 8 KiB) in the state folder, to prove it can be
    written;
  - `traceDir` (`ifh.trc`, 0600, at most 64 MiB a job);
  - `recordDir` (libkline's recordings, 0600, `kline/src/recording.zig`);
  - libkline's lock file in `/tmp`, mode 0666 by design, so a run under another user meets the
    same lock.
- **The MCP server writes there only for the latch**: it makes the state folder if it is
  missing, writes its own latch into the engine's `latch.json` (`MacLatch.set`,
  `server/src/macLatch.ts`: a temp file beside it, hard-linked to `latch.json` and removed, never
  replacing a file there), and a trial file of 8 KiB for its check that the folder can be written
  (`noPersistentLatchRefusal`). Its own files are in its data folder
  ([architecture.md](architecture.md#logs-and-audit)).
- **Otherwise it reads, and never writes, the three folders** through `bridge_logs_list` and
  `bridge_logs_read` (`listBridgeLogs` and `readBridgeLog`, `server/src/bridgeLogs.ts`), at the
  folders the engine's `health` reports: only the engine's own file names directly in each folder
  (`audit.log`, `variants.json`, `latch.json`; `*.trc`; `kline-*.jsonl`), by file name, following
  no link, at most 65,536 bytes a call. Traces and recordings are returned unmasked, with a note
  that they hold the VIN; a read's file text sits between an opening line and the line
  `[end of file text <tag>]`, with 32 random hex digits new for each call (`formatLogRead`,
  `server/src/format.ts`).

## The latch

The first refusal stops the bridge until the owner clears it.

- **Where it is.** `latch.json` in the engine's state folder (mode 0600), read and written by
  `ediabasd/src/latch.zig`. The engine writes it the moment the cable binding first meets a
  refusal, while the job is still running, so a kill before the job ends still leaves the file
  (`EngineRunner.onRefused` at the refusal; `EngineRunner.latchFrom` after the job and after
  `ENDE`); `ediabasd/src/stdio.zig`
  and `cli.zig` write it once more before a stuck exit. The first refusal is kept. A latch file
  that cannot be read counts as a latch.
- **What it stops.** While the file exists, `job` and `jobs` answer `frame_refused` before
  anything else, in this process and every later one (`ediabasd/src/front.zig`); `ecus`,
  `describe`, `describeFile` and `health` still answer. The device opener (`Device.openFn`,
  `ediabasd/src/service/device.zig`) checks, in order, before it opens the device: the latch; that
  the latch's folder can be written (`Latch.folderWritable`: a temp file of 8 KiB, more than any
  latch, made beside `latch.json` and removed at once; a latch kept in memory only fails it too);
  the gate's identity; the port; the holders. When the folder cannot be written a refusal could
  not outlast the process, so the cable is not opened and stderr says
  `ediabasd: the latch folder of <path> cannot be written; the cable is not opened`. If the file
  cannot be written when a refusal is met, the process stays latched from memory, and says so;
  that latch ends with the process.
- **The Mac writes it too.** The MCP server latches the cable itself (`MacLatch.set`,
  `server/src/macLatch.ts`, set from `server/src/nativeClient.ts`): when a `job` or `jobs`
  request is answered `frame_refused`, when the engine exits with code 3 (stuck), and when a
  `job` or `jobs` request is lost to the engine (the Mac's 90 s kill, its kill at its own shutdown
  when Claude quits, or an exit or a signal while in flight: what reached the car is unknown). It
  writes the engine's own `latch.json`, at the `latchPath` the engine last reported in `health`,
  with `what` `"mac"`, never replacing a latch already there. If the file cannot be written the
  Mac holds the latch in memory until the MCP server restarts, and `bridge_health` warns of it.
- **Checked before every job.** Before any car tool sends, `checkEngineHealth`
  (`server/src/engineHealth.ts`) refuses with `frame_refused`, nothing sent, while the engine reports
  a latch, while the Mac holds one in memory, or while a latch it wrote is still at a path the
  engine no longer reports (its `stateDir` changed since); with `config_error` when the engine
  reports no latch file, its state folder does not come from its config, or the latch folder
  cannot be written by this user. The same check runs on a fresh engine process before its first
  `job` or `jobs` line (`onFreshChild` in `server/src/nativeClient.ts`), so an engine started in
  the middle of a call runs no job the first check would have refused, and the Mac's own latch is
  checked again just before each job line is written (`latched`, `server/src/nativeClient.ts`).
- **What a restart of the MCP server forgets.** Two of those refusals live only in the server's
  memory (`MacLatch`, `server/src/macLatch.ts`): a latch the Mac could not write to a file, and
  the path of a latch it wrote where the engine no longer looks. Both end when the MCP server
  restarts (Claude quits or is restarted): a latch held in memory is gone, and a latch file left at
  an old `stateDir` is no longer read by anything, so jobs are sent again while it is still there.
  The refusal says so: it tells the user to remove that file (or set `stateDir` back and run
  unlatch) before restarting Claude. What holds across a restart is a `latch.json` at the path the
  engine reads: the engine refuses every job while it exists, and the MCP server reads the
  engine's latch from `health` before each car tool.
- **Only the owner clears it.** No tool and no stdio method removes it; `ediabasd unlatch`, run in
  a terminal, does (`ediabasd/src/cli.zig`). The MCP server never runs it, and `bridge_health`
  says to run it by hand. Nothing stops another process of the same user from removing the file
  (rule 1).

## The second check

After every `job` and `jobs` answer, ok or not, the Mac judges each frame in the answer's `sent`
under the concept listed with it, with its own port of the telegram rule
(`server/src/telegramRule.ts`, which shares no code with `gate/` or `kline/`, tested against
every case in `policy/cases/telegram-cases.json`; `judgeSent` in `server/src/sentCheck.ts`, applied by
`sentChecker` in `server/src/engineHealth.ts` before the answer becomes the call's result). libkline
logs every frame the gate accepts before a byte of it is written (`Session.sentFrames`,
`kline/src/session.zig`), and a send that cannot be logged or recorded is not written.

- A frame the rule refuses fails its request with `telegram_not_allowed` and latches with `what`
  `"mac_check"`. No `sent` in the answer, a record that says it is not complete, a record or
  frame the Mac cannot read, or a check that fails part-way fails it with
  `telegram_check_unavailable` and latches with `what` `"mac"`, `reason` `no_record`. Either way
  that request's result does not reach the model, and the latch is set before the next request
  can be written.
- A tool that sends several requests (`ediabas_read_faults`, `ediabas_vehicle_status`, a sweep)
  keeps the results of its earlier requests, each already checked and passed, and sends nothing
  more ([tools.md](tools.md#errors)).
- A whole record that lists no frame is not a finding: it means nothing was written (a job that
  only reads the cable's lines, as `UTILITY` `STATUS_ZUENDUNG` does).
- It fails closed: before any car tool sends, the Mac refuses with `config_error` an engine whose
  `health` lacks `sentLog: 1`, and with `telegram_check_unavailable` when its own rule did not
  load (nothing sent, no latch).

It catches a bug in `kline/src/gate.zig`'s rule or the list it is built from, a session that sent
under a concept it should not have, and a build whose gate was weakened but still reports the same
list hash. It cannot stop the first frame: it judges what has already been sent, and stops
everything after it. The audit line records what it judged (`frames=`, `framesSha=`,
`framesFailed=`; [architecture.md](architecture.md#logs-and-audit)).

## The installed engine

The engine's job service (`ediabasd/src/service/`) runs in the installed binary on the device, in
its tests and in the dev replay build `ediabasd-replay`, whose cable is a recording.
`ediabasd/src/main.zig` gives the front the device's cable (`ediabasd/src/service/device.zig`),
whose opener checks the latch, that the latch's folder can be written, the gate's identity, the
port and the holders, in that order, before it opens the device; the front checks the latch and
the gate's identity before the job service too.

What enforces that:

- **The compiler: who can name the open.** libkline is three Zig modules over one set of files
  (`kline/build.zig`). The engine is built on `kline`, which exports the gated session and named
  items beside it, no file of libkline whole, and neither the port, the system calls nor the device
  open. The open is alone in `kline_device`, which `ediabasd/build.zig` gives only to the module
  whose root is `service/device.zig`, and that module only to the installed executable's. In the
  engine module, the dev tools, the test helpers and every test, code that names one of them does
  not compile. `zig build test` and every install compile, for each of those modules, a file that
  names them all, and fail unless the compiler refuses each (`refusedBuild`, `ediabasd/build.zig`).
- **Tests that read the source** (`ediabasd/src/structure_test.zig`): what the compiler cannot
  hold. `build.zig` gives those modules to nothing else. A module is its root file and every file
  that imports, so: only `service/device.zig` imports the open, only `main.zig` imports the opener,
  and `service/device.zig` imports no file. `service/device.zig` names the open once, and
  `Device.init` is the only function there that takes the device function, which it keeps in a
  field; it takes the latch, the gate's identity and the holder check with it. That field
  (`open_fn`) is named in no other file, and in `service/device.zig` only declared, set in `init`
  and called, never handed on. Zig has no private fields, so a `Session` still holds the port, in
  its field `ungated_device`, past the frame gate: no file of the engine, test or comment, may hold
  that word. libkline's own test (`kline/src/core.zig`) holds that no other field and no public
  function of a session reaches the port, by its type. Only the link, the recording opener and
  `service/device.zig` name libkline's session, and the first two only a stated list of its
  members.
- **A check of the compiled binaries' symbols** (`ediabasd/src/testing/symbols.zig`, and
  `ediabasd/src/main.zig` for the installed one): no device open is linked into the dev tools or
  the test binaries it reads, however it was reached.

What these do not see, each a deliberate edit of one of the engine's own files:

- a raw open of the device path through the operating system, written by hand;
- a session's memory read through a pointer cast;
- a field taken by its place through a standard container, such as `std.MultiArrayList`;
- an engine file that writes a session's own fields: `latched`, `concept`, `line`, `line_concept`.

What still holds then: the gate judges every frame sent through the session, but not one written to
the port itself, which the first three can reach. And a refusal the engine has recorded is already
in `latch.json`, so the next request and the next open are refused, whatever the session's
`latched` says. These edits are left to review.

The same source tests hold that `main.zig` names nothing of the link, the interpreter, the dev
builds or the test helpers, and gives the command line only the device's cable; the word replay
appears in no source file outside `link/`, `interp/`, `dev/` and `testing/`, so no switch in the
installed binary can turn on a recording; and the compiled binary holds the device opener and no
opener of a recording (a check of its symbols). No test opens the device: each is given a function
that records its arguments. An installed engine refuses a config naming a recording (`replay`, an
unknown key, exit 78). The dev replay build is installed only by `zig build replay`, into
`zig-out/dev/`, never `zig-out/bin`; it refuses a state folder that is not its own, so a
recording's refusal never latches the installed engine. The MCP server warns on it in
`bridge_health`, marks every answer from it, and refuses every `ediabas_*` tool on it unless
`EDIABAS_DATA_DIR` and `EDIABAS_AUDIT_LOG` are both set and `capturesDir` is inside the data folder
(`server/src/engineHealth.ts`), so a recording's reads never reach the owner's store.

**The engine pin.** In a checkout, `scripts/update-mac.sh` pins the one binary it builds,
`ediabasd/zig-out/bin/ediabasd`, in `engine-pin.json` at the repo root (git-ignored, mode 0600: its
real path, SHA-256, commit and time). Before each start of an engine the MCP server resolves the
binary's real path and checks it (`server/src/enginePin.ts`, called from `ensureChild` in
`server/src/nativeClient.ts`): the checkout's build whose SHA-256 differs from its pin, or with no
pin for it, starts nothing and answers `engine_unavailable`. So any other `zig build` in
`ediabasd/` makes the bridge refuse until `scripts/update-mac.sh` runs again. Every other engine
path is not pinned and runs, an installed bridge's engine among them: its `bridge_health` says
`Engine pin: not pinned (<path> is not the checkout's build)`, and the engine is the one the
package manager or the tarball put there. The pin guards against a build nobody meant to
install, not against someone who can write the checkout.

**The reference engine.** The .NET engine (`reference/engine/ediabasd-net`) stays in the checkout as the
reference; it is never installed. The MCP server starts it only when the owner's own
`ediabasdPath` (or `EDIABASD_PATH`, which wins) names `reference/reference-engine.sh`; no default, tool or
setting the bridge writes leads to it. It enforces the same job policy and the same frame gate
(`reference/engine/Core`, over the same libkline), the Mac's checks before each request are the same, and
`bridge_health` names it in a `Note:` line. It is not pinned.

## The watch server (optional, `watch/server/`)

The bridge has no `vm_*` tools. A second MCP server, `bimmer-vm-watch`, offers the five
([watch/server/README.md](../watch/server/README.md)). It has no job, no policy and no cable: it asks the
watch agent in the VM for `/hello`, `/health`, `/windows`, `/screen/capture`, `/logs` and
`/logs/read`, all with GET. The agent has no EDIABAS path from its own version 0.16.0 (the
agent's version number, not a release of the bridge; that agent is not yet seen in a VM:
[watch/agent/README.md](../watch/agent/README.md)): it never loads `api32.dll`, runs no job and
has no route that clicks, types or writes to the car (`watch/agent/EdiabasAgent/Endpoints.cs`;
[watch/agent/api.md](../watch/agent/api.md)), so there is nothing for the watch server to ask
for. A capture never restores, focuses, moves or resizes a window; the only message it sends a
window is `WM_NULL`, a no-op liveness probe (`watch/agent/EdiabasAgent/Capture/WindowCapture.cs`).
`/logs` and `/logs/read` read only under the agent's configured log folders and refuse a path that
leaves them ([watch/agent/api.md](../watch/agent/api.md#logs)).

It keeps its own network rules: the agent binds one literal IPv4 address on UTM's network, its
firewall rule and source check admit only the VM's gateway, and its token is compared in constant
time; the watch server contacts only on-link addresses, has its own copy of the `/hello` proof's
code, and writes no audit file of its own (the agent's audit line is the record). What holds its
boundary is the client's shape: one `fetch`, with the method `GET` written once, no body, six
fixed paths, and the token sent only to an address that passed the `/hello` proof. The request checks in
`watch/server/test/client.test.ts` and `server.test.ts` see every request the suite makes and fail on
any that is not a GET to one of the six paths. `watch/server/test/boundary.test.ts` is a tripwire
beside them: it catches the plain ways of adding another route in sight of a reviewer (an EDIABAS
path on the agent, the policy or telegram rule files, the bridge's server or an engine named in any
file of the package; a method other than GET in any quoting; an import outside a stated list, which
has none of Node's modules that open a connection; `fetch` outside the client; `eval`, `Function`,
`getBuiltinModule` or `globalThis[…]`; a program other than `/usr/bin/security` and
`/usr/bin/plutil`). It does not catch code that builds a verb, a path, a module name or a program
name at run time, so a change under `watch/server/src` still needs a reviewer.

## The OBD reader (optional, `obdReader`)

With `obdReader` in the settings, the MCP server also offers nine `obd_*` tools that read a
Bluetooth ELM327 reader in the car's OBD port ([obd.md](obd.md); the contract is in
[tools.md](tools.md#obd-bluetooth-reader)). It is a second path to the car. It does not go
through the engine, so the job policy, the frame gate, the second check and the latch do not
apply to it. Its own check is a default-deny policy on every line written to the reader. The
rows below say how each rule holds on this path; the numbers are those of
[the table above](#the-rules-and-what-enforces-them).

| # | Rule, on the reader path | Enforced in |
|---|---|---|
| 1 | No tool, and no request to the recorder, that is not a read | The `obd_*` tools are registered only when `obdReader` is set, each `readOnlyHint: true` (`registerObdTools`, `server/src/obd/tools.ts`, called from `server/src/server.ts`). They and the command line `bimmer-bridge-obdlog` (`server/src/obdlog.ts`) reach the reader only through the recorder, `obdlogd` (`server/src/obd/daemon.ts`), whose operations are `health`, `read`, `dtcs`, `logStart`, `logStop`, `logStatus` and `shutdown` (`OPS`, `server/src/obd/protocol.ts`): the whole list. None takes a line for the reader: `read` and `logStart` take PID keys or hex numbers, looked up in the PID table (`pidDef`, `server/src/obd/ops.ts`), and `read` reads service 01 only. There is no tool and no operation that clears codes. The recorder's live page (row 6) is no way in: it answers `GET` only and has no control |
| 2 | No writes to the car | No operation for one (row 1), and the line policy refuses the services that write: `04` (clears codes and the freeze frame, resets the readiness monitors) and `08` (runs a test or an actuator), with every other service it does not list (row 3) |
| 3 | Lines are default-deny, judged on the exact line | `policy/obd.json`, version 1: the `AT` and `ST` commands it lists by their exact text (and `ATST` with a value from `19` to `FF`), and services `01`, `02` (frame `00` only), `03`, `07` and `09` (PIDs `00` to `0B`). Everything else is refused: services `04`, `05`, `06`, `08` and `0A` by name, header commands (`ATSH` and the like, which could address any module), the reader's own write commands (`ATPP`, `ATWM`, `ATSW`, `ATSD`) and a response-count digit. The `AT` commands that are allowed change the reader's settings, not the car. The recorder builds each line from range-checked integers and judges it (`buildRequest`, `server/src/obd/policy.ts`) before anything is sent for a read and before the reader is opened for a log. `judgeLine` then runs again inside the port's `write`, the last step before a byte leaves the process, in both ports (`SppPort.write`, `server/src/obd/port.ts`; `BlePort.write`, `server/src/obd/blePort.ts`). A refused line is `obd_line_refused`: nothing is written, and it is never retried. A recorder that cannot load the policy file does not start (`loadObdPolicy`, from `server/src/obdlogd.ts`). `server/test/obd/policy.test.ts` runs every case in `policy/cases/obd-cases.json`; a policy change without a case change is a bug |
| 4 | One user of the reader at a time | One recorder: `obdlogd` holds a lock on `<dataDir>/obd/obdlogd.lock` for its lifetime, taken before any reader is opened (`takeLock`, `server/src/obd/lock.ts`), and a second one exits at once. It keeps one session on the reader, which has one owner (`ReaderOwner`, `server/src/obd/readerOwner.ts`): one value says who holds the reader, one function changes it, and the next open starts only once the last port is released. Tests: `server/test/obd/readerOwner.test.ts` (every state against every event, and 200 random orders of events). While a log runs, a one-off read goes between two of the log's requests (`Logger.runOneShot`). For `spp` on macOS a second descriptor holds the device's `O_EXLOCK` while the port is open (`openSppPort`): it refuses another program that asks for the lock, not one that takes none. For `ble` one helper runs at a time: the recorder waits for a closed one to exit before it starts the next |
| 5 | Release the reader | With no log running, the recorder closes its session after 5 minutes without a request for `spp`, 60 s for `ble` (`unusedMs`, `server/src/obd/daemon.ts`), sending `ATPC` first so the reader stops its keep-alive on the K-line. That holds after `obd_log_stop` and a log's time limit too, which leave the reader open; until then its keep-alive goes on, and can keep the engine and gearbox modules awake that much longer with the key out. A log that ends with the engine off, or on an error, closes the reader at once (`KEEPS_READER`, `server/src/obd/logger.ts`). `ATPC` is sent (also to a reader that has restarted and is not set up again; while a timed-out line's prompt is owed, or the session is not in step, it writes nothing and only closes; a reader that has stopped answering is closed at the end of that request). The recorder exits after five minutes with no log and no client (a viewer of the live page is not a client). No request is written over a line the reader is known, or can be seen, to be still working on; one limit is left: a reader that gives its name and then works on for longer than the pause after it (about half a second) without a word would pass for ready. The pause also takes for granted that a line and its answer cross the link in less time than that: whole requests took 0.15 to 0.31 s on the car's reader over the serial port, and Bluetooth LE is not measured. For that a reader that restarted by itself has to keep a request it was sent meanwhile, lose the `ATI` sent after it, and run the request without echoing it: the reader this was built on echoes every line after a reset until `ATE0`, and the session takes the echo as a sign that it is at work. In a set-up a stray `OK` can pass for a setting's own, and the next setting is then written while the reader works; what can be left of one there is a single digit, where a request's service has two, and no request follows before the reader has given its name. This matters because an ELM327 that is written to while it works stops, and can drop the start of what it was sent: what is left of `0104` can be `04`, clear codes, past the gate. That it can is what is known of the ELM327; it is not measured on this reader. The rule rests on one state in `server/src/obd/session.ts`: a session is in step or not, and `write`, the one place a line goes to the port, refuses every line but `ATI` and `ATZ` while it is not in step or an earlier line has had no prompt. A prompt ends a line in one place too, `onPrompt`: the text before it, all of it, is judged (`judge`) against the line that is open, in the same way when it comes in time, after the timeout or during a resync. If it is not that line's own answer, or no line is open, the session is out of step; so it is when the reader says anything between two lines, prompt or not. Only a resync brings it back. A request's own answer is a frame that matches it, data that failed the frame check (a bad checksum), or a status that ends a request (`NO DATA`, a bus error); anything else is not, also an empty reply, `OK` or the banner of a reader that restarted by itself. For an `AT` line `?`, or nothing, is not surely its own and counts as out of step too, except in the setup, where it is taken when the line is asked again right after a resync (a reader that does not know the setting). A resync writes only `ATI` (the reader's name), no part of which is a request, until the reader's first words to it are its name and it then says nothing more for half a second, twice as long after each `ATI` that failed; it has 6 s in a running session and 12 s in a new one. So after a timeout the next request waits up to 3 s for the late prompt: with the timed-out line's own answer it is written, with any other the session resyncs, with none it fails unsent. 12 s after the unanswered line, the time a bus search is given, the prompt counts as lost and the session resyncs; when that fails the reader has stopped answering, and nothing more is written to it. A reader that restarted by itself has lost its settings, and the session sees that by the echo of its own line, which `ATE0` had turned off: once in step again it is given the settings of a new session (`setAgain`), through the same `write` and `judge`, within the time of the resync. The answers to the settings are all `OK`, so one too many among them would leave the session a line behind unseen: the settings are therefore followed by `ATI`, here and in a new session, and a request is written only after the reader's own name and half a second in which it says nothing more (a reader that restarts gives the same name in its banner). No request is written before it has them all; one that takes none of them counts as having stopped answering. A new session, which cannot know what the last one left running, starts out of step and resyncs before anything but `ATZ`, and fails with `obd_reader_unavailable` when that does not work: before its first request (`0100`), so with none written, or, when `ATDPN` right after it gets no answer of its own twice, with `0100` the only one. Tests: `server/test/obd/session.test.ts` (`in step with the reader`: a new session on a reader still at work that loses 0, 1, 2, 3 or all characters of a line; a reader that restarts by itself; a prompt after a timeout, or between two lines; a reader that has lost its settings) and `server/test/obd/sessionFuzz.test.ts` (some 300 seeded runs over a simulated reader that does all of this at once). A log ends on `obd_log_stop`, at its time limit, after 10 minutes with the engine off (RPM 0, or no answer from the car), or after 2 minutes below `battery.warnBelowVolts` with the engine off (`server/src/obd/logger.ts`) |
| 6 | No network exposure | The recorder's requests come on a Unix socket only, `<dataDir>/obd/obdlogd.sock`, mode 0600 in a folder made 0700 (`startDaemon` and `listen`, `server/src/obd/daemon.ts`); a request line over 64 KiB closes the connection. Its one other listener is the live page ([obd.md](obd.md#the-live-page)), on by default: a TCP port of `127.0.0.1`, started at the recorder's first `logStart` (`ensureDashboard`, called from `logStart` only, so never for `health`, `read` or `dtcs`) and closed when the recorder exits (`shutdown`); a viewer does not keep the recorder up. It binds `127.0.0.1` only, so a connect to any other address of the Mac is refused (`Dashboard.start` and `listen`, `server/src/obd/dashboard.ts`). It answers `GET` of `/` and `/events` only and never acts on a request body (its handlers read none); a `Host` other than `127.0.0.1:<port>` or `localhost:<port>` is refused (DNS rebinding), and so is an `Origin` other than `http://127.0.0.1:<port>` or `http://localhost:<port>`, and no response carries a CORS header, so another site's script cannot read it (`Dashboard.route`). A request whose `Sec-Fetch-Site` is neither `same-origin` nor `none` is refused too, unless it is a top-level navigation to the page (`/`, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`): another site's `<img>`, `<script>` or no-cors `fetch` of `/events` carries no `Origin` and could not read the stream, but eight would fill the stream cap, while a link to the page clicked on another site still opens it (`crossSite` and `topLevelNavigation`, `dashboard.ts`). It has no controls: it is given only the log's description (an `spp` reader by its device's file name, never its folder: `pageReaderLabel`, `daemon.ts`) and the lines the logger writes (`beginLog` and `publish`, fed by `dashboardObserver` in `daemon.ts`) and holds no reference to the reader, the logger or the socket, so nothing a browser sends can start, stop or change a log or reach the reader. At most 8 streams at once, and a viewer with more than 8 MiB unsent is cut off. Any program run by any user of this Mac can read the page while it is up: it carries the same readings as the session file (no VIN, no location). Its start has a 2 s limit and a failed start only leaves the log without a page (`ensureDashboard`). `"dashboard": false` in `obdReader` means no listener: the Unix socket alone (`ObdActions.daemonConfig`, `server/src/obd/tools.ts`). Tests: `server/test/obd/dashboard.test.ts` (the request rules, among them `403 for /events with a Sec-Fetch-Site of cross-site or same-site; it takes no stream slot` and `serves the page to a top-level navigation from another site; 403 for anything else from one`, the headers, the stream cap, the slow viewer, a connect to every other IPv4 address of the Mac refused), `server/test/obd/daemon.test.ts` (`the live page`: no listener without the setting or for `health`, `read` and `dtcs`, a failed or late start, the idle exit with a viewer open, the reader named without its folder), `server/test/obd/logger.test.ts` (an observer that throws changes nothing) and `server/test/obd/dashboardPage.test.ts` (the page uses no `innerHTML` and names no external URL). The LE helper (`obd-ble/`) has no listener: its stdin and stdout are the byte link, its stderr its events |
| 7 | Files | The recorder writes one session file per log, `<dataDir>/obd-logs/<session>.jsonl` (0600, folder 0700, never over an existing file; `server/src/obd/sessionFile.ts`), its lock, socket and own log in `<dataDir>/obd/`, and its audit lines. A session file holds no location |
| 9 | Audit trail | The MCP server writes one line per tool call, as for every tool (`server/src/audit.ts`). The recorder writes one line per one-off operation, per log start, stop and end, and per refusal, as `obdlogd:<op>`, to the same audit log (`audited`, `server/src/obd/daemon.ts`), and one per start, or failed start, of the live page's listener, `obdlogd:dashboard`, with its port when it has one (`ensureDashboard`). The page's requests are not logged. The lines sent to the reader are not logged one by one |
| 10 | Never against the car unattended | Not a code check. The five tools that talk to the reader (`obd_health`, `obd_read`, `obd_read_dtcs`, `obd_log_start`, `obd_log_stop`) reach the car's modules, so the owner is at the car for them. A log is the one thing that runs on without Claude, by design: the recorder is detached and outlasts Claude quitting, and it ends as row 5 says |

Rule 8 has no row: this path does not use the engine.

What this path does not have:

- **No check of the bytes on the wire, no second check, no latch.** The policy judges the line
  handed to the reader. What goes onto the K-line for it (the bus start-up, the frame around the
  request, the keep-alive between requests) is made by the reader's firmware, which the bridge
  neither sees nor judges. A refused line fails its call and the next call is judged afresh. The
  engine's latch neither stops this path nor is set by it.
- **The LE helper is a relay, not a gate.** It connects only to a device whose advertised name
  contains `obdReader.name`, writes only what arrives on its stdin, and only to the one write
  characteristic (`pump`, `obd-ble/Sources/main.swift`). Its line guard drops a line longer than
  16 bytes or with a byte outside printable ASCII (`LineGuard`, `obd-ble/Sources/Core.swift`):
  that guards a line's form, not what it asks for.
- **The reader and the cable together.** The car has one OBD socket and no code checks that only
  one of them is in it. Never both on a splitter ([obd.md](obd.md#one-obd-socket)).
- **Another process.** Any other process of the owner's user can open the reader itself
  (rule 1): the serial device's lock stops only a program that asks for it.

## What is outside these layers

The layers above are the path of a tool call from Claude. Two programs that come with every
install (`bin/ediabasd` and `bin/kline`, `scripts/stage-install.sh`) can also be run by a person in a
terminal, and they do not pass all of them; on macOS, so can the OBD reader's LE helper.

- **The `kline` command line** (`kline/src/cli.zig`) is a cable test, run by hand. It writes to
  the port through `Port` directly, not through libkline's `Session`, so the frame gate, the
  latch, the holder check and the job policy do not apply to it; only the lock file and the
  exclusive open do (`Port.open`). The MCP server never runs it: `node:child_process` is imported
  in six files of `server/src/` only: `nativeClient.ts` (the engine), `setup/checks.ts` (the
  first-run setup, which starts `ediabasd health` and nothing else), `deps.ts` (the keep-awake
  command, `caffeinate` or `systemd-inhibit`, `keepAwake.ts`), and three of the OBD reader's,
  `obd/client.ts` (the recorder, `obdlogd`), `obd/daemon.ts` (`caffeinate` while a log runs) and
  `obd/blePort.ts` (the LE helper, `obd-ble`). None starts `kline`. The install and at-the-car
  pages agree about it: run it by hand, at a desk ([install.md](install.md#the-cable)), and close
  any terminal running a `kline` command before a session at the car
  ([at-the-car/README.md](at-the-car/README.md#before-going-to-the-car)). Its subcommands:
  - `kline list` sends nothing and opens no port: it lists `/dev/cu.usbserial-*` (macOS) or
    `/dev/ttyUSB*` (Linux) and reads each one's USB identity.
  - `kline probe <device>` opens the port and sends no byte, but it drives the line: it sets
    9600 8E1, 115200 8N1 and 10400 8N1, the latency timer, toggles DTR on and off, and holds a
    break for 25 ms. A break on the K-line is the start of a wake-up pattern, so `probe` is for a
    desk with the cable unplugged from the car: [install.md](install.md#the-cable) and the
    command's own usage say so, and nothing in the program checks it.
  - `kline loopback <device> --bench` opens the port, sets 115200 8N1 and the FTDI latency timer
    (`--latency 1|16`, default 1 ms, which lasts until the cable is replugged), purges the port's
    buffers, and writes `0x55` (`U`), 100 times by default (`--count N`). It refuses to run
    without `--bench`, which is for a bench 12 V supply on OBD pin 16 and never a car; nothing in
    the program can tell a bench from a car.
- **`ediabasd` run from a terminal** (`ediabasd job`, `ediabasd serve`, `ediabasd/src/cli.zig`)
  goes through `Front.handle`, so it gets every layer of the engine and libkline: the job policy,
  the description screen, the latch, the gate's identity, the holder check and the frame gate. It
  does not get the MCP server's: no pre-flight, no second check of what was sent, and no latch the
  Mac holds only in memory. A latch file the Mac wrote at the engine's latch path does stop it.
- **The LE helper** (`libexec/bimmer-bridge/obd-ble`, macOS only) relays whatever arrives on its
  stdin to the reader; only its line guard applies to it ([above](#the-obd-reader-optional-obdreader)).
  It is kept out of `bin/` for that reason (`scripts/stage-install.sh`): the server in front of
  it is the gate. The logger's command line, `bimmer-bridge-obdlog`, is not outside: it reaches
  the reader only through the recorder, whose line policy applies.
- **The first-run setup**, `bimmer-bridge-setup` (`server/src/setup/`), starts one program, `ediabasd
  health`, which looks the cable up without opening it. It sends nothing, runs no job, and never
  replaces a file; with `--check` the only write is the engine's own audit line.
- Any other process of the owner's user can open the cable itself (rule 1).

## Limits, accepted

- A job that does not stop ends the process, and a fresh one starts for the next request. On that
  exit nothing closes the port while the job runs: the operating system closes the device when the
  process exits. For a job that has finished, the runner joins the worker thread before it runs
  `ENDE` and closes anything (`ediabasd/src/service/engine_runner.zig`).
- The holder check sees only this user's processes (libkline can inspect no others unless it runs
  as root), so an empty list means none of this user's other processes, not nobody. The lock file
  stops only another open through libkline. The exclusive open (`TIOCEXCL`, `kline/src/port.zig`)
  is set after the device is opened: it refuses a later open by another process, but does not
  remove one that had the device open before.
- The engine does not notice that its client has gone while a request runs: it reads its input
  again only when the request has ended. The MCP server kills the engine when it closes, but if
  the server itself is killed, the engine goes on reading the car until the request ends: at
  most the request's budget (`maxJobTimeoutSeconds`, never above 60 s), then the 10 s grace a
  job, and `ENDE`, get to stop. What it sends in that time passes the same policy, gate and latch;
  then it finds its input closed and exits. A way to cancel from outside would be one more path
  into a live cable, a larger risk than a bounded read-only tail.
- `latch.json` is put in place first, so a kill finds it, then synced to the disk, then its
  folder (`Latch.set`, `ediabasd/src/latch.zig`). A power cut before the syncs end can still lose
  it, and so can one soon after the state folder itself was made, whose own name is not synced. A
  file the power cut left empty or cut short counts as a latch. A sync that fails is said on
  stderr and the latch stands. The write before a stuck exit is not synced, so the exit does not
  wait for a sync; a disk that hangs in a plain read or write can still hold it. The Mac server's
  own latch is not synced either.
- If the latch file cannot be written, the process stays latched from memory and says so on
  stderr; that latch lasts only as long as the process.
- The pre-flight sees only what a job's code shows; a send it cannot read, or code it cannot follow
  to its end, is `not_checked` and goes on to the frame gate, which judges it.

## The job policy in plain words

`policy/policy.json` decides, for an ECU (SGBD) name and a job name, whether the job may run.
The Mac checks it before sending anything; the engine checks it again before running anything.
In order, the first step that decides wins:

1. **Shape.** Names must be 1 to 64 letters, digits or `_`; arguments and result filters must
   be printable ASCII, at most 200 characters. Anything else is refused. One job is the
   exception, for its arguments only: `FA` `FA_STREAM2STRUCT`, BMW's offline decoder of a
   vehicle-order stream, may take a byte argument (any Windows-1252 byte but zero, at most 400
   characters); it sends nothing to the car, and the gate judges it like any job if it ever did.
2. Names are upper-cased.
3. **Deny.** A job whose name contains a write-like substring (`SCHREIB`, `LOESCH`, `STEUER`,
   `CODIER`, `FLASH`, ...) or has a write-like word between underscores (`START`, `STOP`,
   `LERN`, `PROG`, ...) is refused, whatever else applies. So is a job listed for its ECU in
   `deny.ecuJobs`: jobs whose names and descriptions look like reads but whose SGBD sends a
   write service (for example `ACSM60` `STATUS_ROC`, airbag, "Status ... lesen", which writes
   `$2E` twice). The list names each SGBD and every group that can resolve to it (`D_SIM` for
   `ACSM60`), since the Mac's policy sees only the name it is given. The engine
   (ediabasd/DIFFERENCES.md D70) applies `deny.ecuJobs` and restricted ECUs to the variant a group
   resolves to as well, before the job runs, and answers `job_not_allowed`; the .NET reference
   judges the requested name only. `tools/sgbd-sweep.ts` finds them in the SGBD and group
   files, but it cannot follow every request, so a job missing from the list is not proven to
   be a read ([policy/README.md](../policy/README.md#jobs-that-look-like-reads-but-write) has
   the sweep and its numbers). Which jobs are listed, and why:
   [below](#jobs-refused-by-module-and-why).
4. **Restricted ECUs.** `TMODE` and `UTILITY` contain dangerous jobs beside their reads, so
   only the jobs listed for them by name may run. The chassis SGBDs `E60`, `E65`, `E70`,
   `E89X`, `F01` and `R56` are restricted the same way: only `INFO` and the `_` info jobs.
   Their whole-car reads `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` are refused: after the
   functional request EDIABAS sends an empty telegram to collect the next reply, which the gate
   refuses as malformed and latches on ([api.md "Job policy"](api.md#job-policy)). Each
   module's own `FS_LESEN` and `IDENT` read the same.
   `FA` is restricted too: `INFO`, the `_` info jobs and `FA_STREAM2STRUCT`.
5. **Allowed by name.** A fixed list of reads (`IDENT`, `FS_LESEN`, `IS_LESEN`, the `_JOBS`
   family, ...) may run on any other ECU.
6. **Allowed by pattern.** Any other `STATUS_...` job may run only if its description passes
   the description screen (below).
7. Everything else is refused (`default_deny`).

The refusal names the rule that decided (for example `deny.substring:LOESCH`). For a
`deny.ecuJob` refusal the Mac adds the reason from `policy/deny-reasons.json`, a Mac-only file
keyed `ECU:JOB` or `*:JOB` (`[job_not_allowed] … (rule deny.ecuJob: sends $31 2A (start routine);
the telegram gate refuses it and would latch the agent)`), and `ediabas_describe` and
`ediabas_find_jobs` print it in the verdict (`not allowed (Mac policy rule deny.ecuJob: …)`,
`refused (rule deny.ecuJob: …)`). The engine never reads that file and a reason never changes a
verdict; a file of the wrong shape is a line in the server log and no reasons, and the policy
still loads.

This section is a summary. The exact rules, including how the file itself is validated, are in
[api.md "Job policy"](api.md#job-policy). How to change the policy safely:
[policy/README.md](../policy/README.md).

## Jobs refused by module, and why

<a id="policy-version-7-the-cas-jobs-refused-and-why-0140"></a>

`deny.ecuJobs` in `policy/policy.json` refuses jobs under the module names that carry them. Most
of its entries are what the SGBD sweep found ([policy/README.md](../policy/README.md#jobs-that-look-like-reads-but-write)).
The jobs below also have a reason in `policy/deny-reasons.json`, which the refusal prints. The
CAS entries are on every name that carries the CAS entries (`CAS`, `CAS_RR` and the groups
`D_0032`, `D_0040`, `D_CAN`, `D_CAN2`, `D_CAS`, `D_EXX`, `D_FDM`, `D_MOST`, `D_RLS`); `CAS4` and
`CAS4_2` (a later CAS whose jobs send differently; this car has `CAS.prg`) get `STATUS_EWS4_SK`
only. The reasons are quoted as the file has them: "the agent" in them is the engine.

| Job | Refused because | Reason (as the refusal prints it) |
|---|---|---|
| `STATUS_WAKEUP_HISTORY` | would latch | sends $31 2A (start routine); the telegram gate refuses it and would latch the agent |
| `STATUS_KL15_ABSCHALTUNG`, `STATUS_CC_DATEN_ARG`, `STATUS_FNDCOM_FUNKTION` | would latch | sends $31 (start routine); the telegram gate refuses it and would latch the agent |
| `STATUS_CAS_DIAGNOSE` | would latch | sends $30 01 01 (I/O control, report current state); the gate allows $30 only as reviewed exact telegrams, none for CAS, so it would latch the agent |
| `STATUS_EWS4_SK` | key material | returns immobiliser/key secrets (the EWS4 secret keys: STAT_EWS4_SERVER_SK, STAT_EWS4_CLIENT_SK in CAS.prg; STAT_EWS4_TRSP_SK, STAT_EWS4_DMEDDE_SK in cas4.prg) |
| `STATUS_ISN` | key material | returns immobiliser/key secrets (DATEN: the ISN) |
| `STATUS_SCHLUESSEL_DATEN` | key material | returns immobiliser/key secrets (SECRET_KEY, PASSWORD_TRANSPONDER) |
| `STATUS_MECHANISCHER_SCHLUESSELCODE` | key material | returns immobiliser/key secrets (SCHLUESSELCODE: the mechanical key code) |
| `STATUS_TRANSPONDER_PAGE` | key material | returns immobiliser/key secrets (TRANSPONDER_PAGE: raw transponder data) |
| `STATUS_XTRSP_TEST_DATA` | key material | returns immobiliser/key secrets (TEST_DATA: raw transponder test data) |
| `STATUS_FBD_DATEN`, `STATUS_HS_DATEN` | key material | returns key secrets (remote-control/hand-sender data); refused since 0.11.0 |
| `NVE_65` `STATUS_PAIRING` | would latch | sends 31 FA; the gate refuses it and latches the agent (0.10.0) |

The `$30` of `STATUS_CAS_DIAGNOSE` is report-current-state, read-like by content, but the
telegram rule allows `$30` only as five reviewed exact telegrams (for `NVE_65`, `IHKA60` and, three of them, the DME), so on
the CAS the gate would refuse it and latch: the same decision as for `STATUS_WAKEUP_HISTORY`.
`$31` and `$30` stay refused on the CAS by the telegram rule too.

The DME's, `30 0E 01` to address `12`, is the oil sensor's current state (`N62_TUE`
`STATUS_MESSWERTE_OEL`), added on the owner's word on 2026-12-24 from the SGBD files. INPA's trace at the
car on 2026-12-26 shows INPA sending the same bytes for its Oil values page, and the DME answering
([results](history/results/2026-12-26-car-session.md)). Of the 1,604 SGBD files in the owner's folder the engine lists the jobs of 1,245. In those, an
engine computer's job with the request `30 0E 01` in its code is always a `STATUS_` job, and reads the oil
sensor (in the M engines' files also the battery sensor). In `N62_TUE` itself every `$30` request with
`01` is in a job that reads, and every one with `00`, `04`, `07` or `08` in a `STEUERN_` job.
**The same bytes are not a read everywhere:** in the controller's file `zbe_60_2` (address `67`) they switch
on a test mode (`_SCHALTPUNKT_PRUEFMODUS`, which the job policy refuses by name too). So the entry's
address matters as much as its bytes.

The DME's `30 48 01` and `30 45 01` are the rear O2 sensors' voltages, bank 1 and bank 2 (`N62_TUE`
`STATUS_L_SONDE_H` and `STATUS_L_SONDE_2_H`; each job sends that one request and nothing else). They
were added on the owner's word on 2026-12-24 on the same footing, and the same trace shows both, answered,
for INPA's page of the O2 sensors.
In the same 1,245 files an engine computer's job with either request is always a `STATUS_` job: the
rear O2 voltage or a block of raw analogue readings. INPA's own page for this engine runs both jobs.
`30 45 01` was already on the list for `IHKA60` at address `78`, where it reads another value; each
entry holds for its own address only.

The rule goes by address, so these entries hold for any engine computer at `12`. The gate matches all three bytes:
any other parameter, one more byte or another address is refused
(`policy/cases/telegram-cases.json`).

A key-material job is refused on
what its results return, not on its name: the audit that chose them, with the CAS jobs it left
runnable, is a record in
[history/research/2026-12-03-cas-key-material-audit.md](history/research/2026-12-03-cas-key-material-audit.md).

Four CAS jobs stay "needs review" (`STATUS_KLEMMENVERHINDERER`, `STATUS_ELV_HISTORY_AUS_BUFFER`,
`STATUS_RDL`, `STATUS_RDU`): the analyser finds only `$21` or `$22` in their code, and a word in
their description matches the screen. Nothing pins them automatically. The owner may pin
`STATUS_KLEMMENVERHINDERER` or `STATUS_ELV_HISTORY_AUS_BUFFER` as with any job
([below](#approving-one-job)). `STATUS_RDL` and `STATUS_RDU`: do not pin yet: their SGBD
descriptions mention a $31 date/time routine that the code analyser does not find; until that is
explained, the pre-flight's clear verdict for them is not trusted. The skill's job cookbook lists
each with what it sends.

Version 8 of the policy added the `FA` rules: `FA` became a restricted ECU, and its offline
decoder `FA_STREAM2STRUCT` may take a Windows-1252 byte argument of up to 400 characters
(`allow.byteArgs`).

`IDENT_IBS` joined the names allowed on every ECU on 2026-12-24, on the owner's word: the battery
sensor's part number, serial number and versions. In the owner's SGBD files each telegram found in a job of that
name is `$22 40 21`, a plain read. The policy's version stays 8, as its shape did not change.

## The pre-flight telegram check

<a id="the-pre-flight-telegram-check-mac-0140"></a>

The frame gate refuses a telegram it does not allow and then the bridge refuses every job until
the owner runs `ediabasd unlatch`. A job whose code holds such a request is better never sent, so
the Mac judges the code first (`server/src/preflight.ts`).

- **Where.** After the policy check and the engine's `health`, before the job is sent, on every
  path that sends a job: `ediabas_job`, `ediabas_jobs`, `ediabas_watch` (once, before the first
  run), `ediabas_read_faults`, `ediabas_vehicle_status`, `ediabas_drain_read` (through the code of
  `ediabas_jobs` and `ediabas_read_faults`), and inside the loop of `ediabas_sweep` and
  `ediabas_census` (per module and job).
- **How.** The job's code is read with `describeFile` (`code: true`; from the file, nothing sent). A
  group name (`.grp`) uses the variant of the newest stored read of that name; with none, or when
  the file read fails, the verdict is `not_checked`. The bridge's analyser replays the code to its
  sends (`server/src/sgbdCode.ts`); each send whose format and service are known is framed as
  BMW-FAST (concept `010F`, this car's KWP SGBDs) and judged by the full telegram rule, ported to
  TypeScript (`server/src/telegramRule.ts`) and run against every case in
  `policy/cases/telegram-cases.json`. Unknown bytes, and a target address `00` (EDIABAS fills it in),
  count as wildcards: the send is `would_latch` only when **no** allowed telegram could match its
  known bytes. So a `00` target that matches a reviewed exact telegram for some address is clear.
  Jumps are not followed, so every send in the code counts, whatever the arguments: one verdict
  per job. For the set of sends that errs toward blocking; for their bytes it does not, since a
  jump can bring other bytes to a send than the code read in order leaves there. So `clear` needs
  more than the code in order: at every address a jump goes to, each register counts as unknown;
  every instruction that can be reached must have been read (an unknown opcode, a call
  of a subroutine or a plugin, an opcode the engine does not run, a jump to an address it cannot
  tell, or no code at all fails this); and the rule must allow every
  send on those terms. Otherwise the verdict is `not_checked`. `would_latch` comes from the code in
  order alone.
- **Verdicts.** `clear`: sent. `would_latch`: refused with `[job_would_latch]`, nothing sent; in a
  batch (`ediabas_jobs`, `ediabas_read_faults`, `ediabas_vehicle_status`) the whole call is
  refused and the message names every such job, and the sweep and census mark that module
  `[job_would_latch]` and go on. `not_checked` (a send the analyser could not read, code it could
  not follow to its end, a DS2 or other non-request send, a group with no stored variant): sent, and
  the frame gate and the second check
  still apply. A failure of the pre-flight itself is logged and counts as
  `not_checked`; it never refuses. It fails open only when it cannot see the request.
- **A false alarm.** `config.local.json` `preflightExceptions: [{ "job": "ECU:JOB", "reason": "…" }]`
  lets one job run after `WARNING: pre-flight would block this (<detail>); allowed by
  preflightExceptions: <reason>`. `"preflight": "warn"` (default `"enforce"`) lets every such job run
  after `WARNING: pre-flight: <detail>`; it is the last resort for a false positive at the car, not a
  setting to leave on. Both are the owner's: Claude never suggests them to get a job run.
- **Cache.** Verdicts are kept in memory and in `<dataDir>/preflight-cache.json`, keyed `ECU:JOB`
  (verdict, detail, variant and the job's result descriptions, which the value meanings use). The
  whole file is dropped when its stamp changes: the engine's name and version, the
  `telegrams.json` hash, the analyser's version (`ANALYSER_VERSION`) and the engine's Ecu folder
  (`ecuPath`). A cached check costs one read and
  hash of one SGBD file. A running server reads the file again before asking the engine on a
  miss, and merges what it holds under the same stamp when it saves, so a warm done while Claude
  is open is used and kept. A cold entry costs one file read, which the sweep and census count
  against their budget and the car-session clock; warm the cache at the desk
  ([at-the-car/README.md](at-the-car/README.md#before-going-to-the-car)).
- **When a verdict is judged again.** The Ecu folder is an ordinary folder that the owner can
  change at any time, so each verdict also keeps the name of the file the engine read for it and
  that file's SHA-256, as the Mac reads it (`server/src/sgbdFile.ts`); a verdict whose file now
  hashes differently, or cannot be read, is judged again, and one whose file the Mac cannot read
  is not kept. A group name's verdict is judged from its variant's `.prg` (the newest stored
  read's variant): that file's hash keys it, and so does the variant, so it is judged again when
  the car answers as another variant; the `.grp` itself does not enter the verdict. A file
  replaced in the moment between the engine's read and the Mac's hash keeps the older verdict
  until it changes again; the frame gate still judges every telegram.
- **Regression check (release step).** `node --import ./tools/ts-resolve.mjs tools/preflight-check.ts
  regression` runs the pre-flight over every `ECU:JOB` that read `OKAY` in the stored
  sessions, plus the jobs `ediabas_vehicle_status` sends, and lists the jobs the audit log
  names in calls that returned (weaker evidence, shown apart). It exits 1 if a proven job is
  `would_latch`: a job that ran OKAY cannot have sent a refused telegram, so that would be an
  analyser or port bug, and the release waits until it is explained. Many jobs come out
  `not_checked`: the pre-flight rarely proves a job clear, and it never blocks one it cannot read.
  The first run's numbers are a record
  ([history/research/2026-12-03-cas-key-material-audit.md](history/research/2026-12-03-cas-key-material-audit.md#the-pre-flight-regression-check-first-run-2026-12-03)).

## The description screen

A `STATUS_` name is not a guarantee of a pure read: some descriptions mention starting or
resetting something. So for a job allowed only by the pattern (step 6), the engine first reads
the job's own description from the SGBD file (what `_JOBCOMMENTS` gives) and refuses with `job_needs_review`,
quoting it, when:

- the description is empty, or only a label such as `Jobbeschreibung:`; or
- it contains a write-like term from `descriptionScreen.terms` (`start`, `schreib`, `loesch`,
  `setz`, `program`, `einstell`, `reset`, `write`, `clear`, and the switching and triggering
  words `schaltet`, `einschalt`, `ausschalt`, `umschalt`, `ausloes`, `auslös`, `trigger`,
  `oeffnen`, `öffnen`, ...), case-insensitively. "Schaltet Relais ein" needs review; "Status
  Schalter lesen" does not (`schalter` contains none of them).

When such a job is called with arguments, the engine also reads the description of its
arguments (what `_ARGUMENTS` gives) and screens every argument name and comment the same way, approved in
`reviewedJobs` or not. Arguments with no description at all are refused too.

Before the terms are matched, the labels in `descriptionScreen.ignore` (`beschreibung`,
`umsetzer`) are removed, because they contain a term without meaning one: `Jobbeschreibung:`
starts every `CAS` description and contains `schreib`; `AD-Umsetzers` (an A/D converter)
contains `setz`. Nothing broader is ignored. Exact rules: [api.md](api.md#job-policy),
"Description screen". The Mac does not screen; it only knows that the engine will.

`ediabas_describe` shows the result per job: `passed`, `needs_review`, `reviewed`, or
`not_checked` when the description was not read. That is what a run without arguments would give,
but the run has the last word, and it is the stricter one: it refuses a job whose description the
engine and EdiabasLib read differently, whatever describe shows (D61 in
[ediabasd/DIFFERENCES.md](../ediabasd/DIFFERENCES.md)), and it screens the arguments too when it has
some (above). A job of a group is shown as judged for the variant that answered last (D78); a car
that names another one is judged by that when the job runs ([api.md](api.md#describe)).

## Approving one job

A `job_needs_review` refusal is the owner's decision, made for one job at a time after reading its
description. The safe default is not to run it, and approving must never become routine. The
approval list lives only in the engine's config on the owner's machine, not in this repo.

An entry in `reviewedJobs` has one form: `"ECU:JOB@<12 hex>"`, pinned to the description. It
approves the job only while its description is the one the owner read. If the SGBD's
description changes, the job is refused again with `job_needs_review`.

An unpinned `"ECU:JOB"` entry approves nothing. `bridge_health` counts it as ignored
and says that `ediabas_describe` prints the pinned entry for each; the job is screened as if it
were not listed.

Steps:

1. Run `ediabas_describe` on the job (with `job`). Under the description it prints
   `Description hash: <hash>`, and for a job that needs review the exact line to paste:
   `To approve this job as it is described now, the user adds "ECU:JOB@<hash>" to reviewedJobs in ediabasd's config on this Mac (bridge_health shows the Ecu folder; the config is {config}). No restart needed.`
   `{config}` is the engine's config, the file the server starts it with, as
   [install.md](install.md#the-engines-config) names it: `$XDG_CONFIG_HOME/bimmer-bridge/config.json` when `XDG_CONFIG_HOME` is an absolute path, else
   `~/.config/bimmer-bridge/config.json`, or the file `ediabasdConfig` names.
2. Open that file in an editor. Any program the owner's user runs can edit it too, so the Mac
   shows the approvals in `bridge_health` and flags a change (below).
3. Add the entry to the `reviewedJobs` list, upper case, with the ECU name as it is asked for
   (not the variant a group name resolves to). The match is exact. For example
   `"reviewedJobs": ["NVE_65:STATUS_EXAMPLE@3f1c0a9b2d4e"]`. Save the file. It must stay strict
   JSON (no comments, no trailing commas).
4. Nothing to restart. The engine re-reads `reviewedJobs` before every request, `health` included.
   `ediabas_describe` then shows the job as `reviewed`.

An entry of the wrong shape approves nothing; the engine keeps running. If the saved file is not
a valid config, the engine keeps the previous list and `bridge_health` warns that it could not
re-read its config; the next good save is picked up. `bridge_health` shows how many entries are
pinned and how many are ignored (unpinned, malformed or not upper case), and the first answer
after the list changes starts with `[approvals changed]`; if you did not make the change, remove
the entry and find out what edited the file.

An approval skips only the description screen. It never skips the name rules: a job refused by
name stays refused, and an approval only applies to a job the policy allows by the `STATUS_`
pattern. Nor does it skip the argument screen: an approved job called with arguments is
refused with `job_needs_review` unless its argument descriptions pass. `bridge_health` lists the
jobs approved so far.
