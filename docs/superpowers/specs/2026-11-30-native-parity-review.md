# Native engine: safety parity with the VM engine (2026-11-29/30)

**Question:** is the native engine (`kline/` in Zig, `ediabasd` on EdiabasLib, the Mac server's
native backend) as safe and secure as the VM engine?

**Method:** six independent adversarial reads by Opus reviewers, one each on the Zig cable
layer, the EdiabasLib binding, `ediabasd`, the Mac server's native backend, a rule-by-rule
parity matrix against `docs/safety.md` and the 2026-11-29 safety review, and a byte-level
harness that runs both telegram rules on the same frames. Every finding below was then checked
against the code by the coordinator. States reviewed: native `design/native-engine` at
`0c39342` (0.7.1); VM `origin/main` at `d0fabf6` (0.10.0). Suites at `0c39342`, all passing:
kline 72 of 75 (3 skipped), gate 38, EdiabasLib.Native 23, ediabasd 75, Mac 956. Nothing was
run against a device; no cable was attached to the Mac.

**Answer:** not at parity today, and not after a plain merge of main. No path was found by
which a write reaches the car past libkline's frame gate, with one exception: the branch's
allow-list still holds `57 / 31 FA` (start-routine, `NVE_65` `STATUS_PAIRING`), which main
removed. It needs a pinned approval in a native config; none exists on the owner's Mac. The
native engine has not yet run against answering modules (trip BC is open).

## Findings

"Merge" says whether merging `origin/main` closes the finding by itself.

| # | Finding | Evidence | Merge |
|---|---|---|---|
| P1 | **The gate enforces telegram rule v1 and the old lists.** `57 / 31 FA` is allowed; concept `0x010C` is accepted; a one-pad-byte frame defeats step 7 (F7). The job policy still allows the chassis `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL`. 4 of main's 91 telegram cases get another verdict | `kline/build.zig` `telegramPolicy` (builds from this branch's `gate/src` and `policy/`); harness: `82 57 F1 31 FA 00` under `010F` native allow, VM `service` | yes; `kline/` built against main's `gate/` and `policy/` passes 72 of 75 unchanged |
| P2 | **A refusal does not latch.** The latch lives in one `KlineTransport`, which is one request; the next request opens an unlatched port. `ediabasd` builds `EdiabasService` without a `TelegramCheck`, and the Mac starts a fresh child after any exit. `bridge_health` shows nothing. The VM refuses every EDIABAS request until the agent restarts | `KlineTransport.cs` `_latched`; `NativeEdiabasApi.cs` `Init`, `End`; `EdiabasdHost.cs` constructor; `nativeClient.ts` `drop`, `ensureChild` | no |
| P3 | **Nothing identifies the loaded gate.** `kline_version` is the constant `"0.1.0"`; no rule version or allow-list hash is exported, reported or compared. `KLINE_LIB` loads any library in libkline's place, and the child inherits the whole environment. `zig build` installs libkline without running its tests | `capi.zig` `kline_version`; `KlineNative.cs` `Resolve`; `nativeClient.ts` `ensureChild` (`env: { ...process.env }`); `kline/build.zig` | no |
| P4 | **The description screen can judge another file than the one that runs.** For a group with a cached variant, `_JOBCOMMENTS` and `_ARGUMENTS` (and so pinned approvals) read the cached SGBD; the job then resolves the group at the car and runs on the variant the car reports. The design says the group is resolved first | `NativeEdiabasApi.cs` `Job` (`_variants.Lookup` only for `_` jobs; `resolveLive`), `Run` | no |
| P5 | **Line signals are neither gated nor latched.** Break, DTR, RTS and line settings reach the port whatever the concept and after a refusal. Under `0x010C` EdiabasLib holds a 25 ms fast-init break before its first send, so the break goes out even when rule v2 then refuses the send. Under DS2 the line is set up before anything is refused. The concept reaches libkline only after EdiabasLib has set the line and started its comm thread | `session.zig` `setBreak`, `setDtr`, `setRts`, `setLine`, `setConcept`; `EdInterfaceObd.cs` `SendWakeFastInit`, `TransKwp2000Bmw`; `KlineInterface.cs` `CommParameter` | no |
| P6 | **Approvals are invisible.** `reviewedJobs` is read once per child process; a change takes effect at the next respawn with no notice, and `bridge_health` lists nothing. The approval hint names the VM's config file | `EdiabasdHost.cs` `Approvals`; `server.ts` `preflight`; `formatEdiabas.ts` approval line | no |
| P7 | **No limit on waiting in the queue.** A queued job can run minutes after the caller gave up. The VM path answers `ediabas_busy` after 120 s and never sends | `nativeClient.ts` `request` | no |
| P8 | **The cable is on the Mac and nothing reports another holder.** The lock is an advisory `flock` plus `TIOCEXCL`, held only while a request has the port open. The lock file is in `/tmp`, made mode 0666 by `fchmod`, and a hard link at its path is followed | `port.zig` `open`; `Front.cs` `Health` | no |
| P9 | **`ENDE` runs unchecked.** Disposing the live instance runs the SGBD's `ENDE` job with abort disabled; nobody reads the cable's reason afterwards | `NativeEdiabasApi.cs` `End`, `DisposeLive`; `EdiabasNet.cs` `Dispose`, `CloseSgbdFs` | no |
| P10 | **A refusal can be reported as something else.** One that hits the screen's own read fails one batch item, not the request; one in a job that then times out is reported `job_timeout`. The refused frame and reason are recorded nowhere but an optional recording | `EdiabasService.cs` `RunItem`, `Execute`; `session.zig` `send` | no |
| P11 | **A config key given twice wins silently** (the last one). Another case is already an error | `NativeConfig.cs` `Load`; experiment: `{"reviewedJobs":[…],"reviewedJobs":[]}` gives 0 entries | no |
| P12 | **An `EDIABAS.INI` or `EdiabasLib.config` beside the binary can set the port** (`ObdComPort`). libkline still checks the FTDI identity and gates every frame | `EdiabasNet.cs` constructor; `EdInterfaceObd.cs` `Ediabas` setter | no |
| P13 | **State left behind.** `Port.close` clears neither break nor DTR; a paced send sleeps through cancel; the child can hold the cable for up to a minute after the Mac server exits; `audit.log`, `variants.json` and traces are created with the default umask | `port.zig` `close`; `session.zig` `writePaced`; `index.ts`; `AuditLog.cs` | no |
| P14 | **Merging main needs native work.** Six files conflict, and main's `ediabas_describe` reads through a VM-only endpoint by default | `git merge-tree HEAD origin/main`; main `server.ts` `fromFile` | – |
| P15 | **Docs and wording behind the code.** The design says the Mac's policy check is removed on native (it still runs); `KlineTransport.cs` says leaving send-pulse unset means no 5-baud init (EdiabasLib falls back to break; concepts 0 to 3 are refused only because the binding reports adapter echo); `api.md` gives the break grace as 2 s (it is 10); VM wording appears in native tool text | the files named | partly |

## Where native is equal or stronger

- The gate is compiled in. There is no log mode, no ini and no interface name to leave off.
- A refused frame is refused before any byte is written, in every case.
- Describe, and the screen's reads on a plain SGBD, run on an offline interface that cannot
  open the cable and never runs `INITIALISIERUNG`.
- No listener, no token, no route into a VM.
- The Mac's own policy check still runs on native, and the policy file's hash is compared.
- A job that will not stop is ended by the process exiting.

## Shared with the VM engine (not parity gaps; not planned here)

- Read services pass by service ID alone: `$21`/`$22` with a periodic transmission mode,
  `$23` over any memory, `$19`.
- The 16-bit length form judges only the first data byte of a long frame.
- The SGBD chooses the baud rate; neither gate looks at it. A reviewer's simulation showed an
  allowed frame decoding as a write at a third of the rate. It needs a crafted SGBD file, and
  whether `XStd32.dll` honours an arbitrary rate is not known.

## Decisions (defaults proposed; the owner's to change)

- **Merge main first**, then fix on top of rule v2.
- **The latch is a file** in the state directory, set by `ediabasd` on the first refusal and
  cleared only by the owner running `ediabasd unlatch` in a terminal. It refuses `job` and
  `jobs`; `ecus`, `describe` and `health` stay available, as describe-from-file does on the VM.
- **libkline reports its rule version and allow-list hash**; `ediabasd` refuses live requests
  when they are not its own, and the Mac compares the hash with its `policy/telegrams.json`.
  **`KLINE_LIB` is removed**; libkline loads only from beside the assembly.
- **A job screened against one variant never runs on another**: it fails with
  `variant_changed`, the cache is corrected, and the same call then works. Nothing extra is
  sent to the car.
- **The concept is judged when it is set.** One the rule does not read latches at once; DTR,
  RTS and line settings are refused once latched; break needs an accepted concept.
- **Another process holding the cable is a refusal** (`cable_in_use`, naming it), and
  `bridge_health` warns about it.
- **A stuck job stays exit-and-respawn.** Natively the process exit ends the job; the VM needs
  a restart because EDIABAS may still be working. Recorded as an accepted difference.
- **Pinning the line rate to the concept is not planned**: it is shared with the VM, and a
  wrong table would refuse real reads at the car.
- **No trip BC before the plan's phases 1 to 4 are merged and the desk session has passed.**

## Corrections made to the reviewers' reports

- Two reports said concepts 2 and 3 can bit-bang a 5-baud wake-up through break. They cannot
  today: EdiabasLib refuses concepts 0 to 3 while the binding reports adapter echo. Only the
  `0x010C` fast-init break and the DS2 line set-up are reachable.
- One report rated the baud finding critical. It is a simulation, needs a crafted SGBD, and is
  shared with the VM.
- "All 75 kline tests pass against rule v2" is 72 passed and 3 skipped, as in-tree.
- The `STATUS_PAIRING` scenario needs a native config with a pinned approval; there is none.
