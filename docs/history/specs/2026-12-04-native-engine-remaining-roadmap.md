# Native engine: the remaining road to a Zig-only engine

Date: 2026-12-04. Status: **approved** (Ryan, 2026-12-04), with decisions A to K as proposed below.
Follows the [native engine design](2026-11-22-native-engine-design.md) (M3 items 3 and 4, and
M4). Where this document proposes something the design does not say, it is listed under
"Decisions" and is Ryan's to change.

This is a roadmap, not a task list. Each phase below gets its own implementation plan in
`docs/superpowers/plans/` when it starts; the list of those plans is at the end.

## Intent

Finish the native engine: one Zig binary reads the car, with no .NET runtime and no Windows VM
behind the bridge, on macOS and Linux, published under GPL-3.0. The work left is almost all
*porting with proof*: the cable risk was retired at the car (M2), and what remains is making a
second implementation of EdiabasLib's interpreter and BMW-FAST handling that cannot quietly
differ from the first.

## Where things stand

| Milestone | State | Evidence |
|---|---|---|
| M0 census and cable bring-up | done (the Linux hardware half was never run: it became plan 9's bench, dropped on 2026-12-11) | `docs/native/m0-results.md` |
| M1 `.NET ediabasd` at the desk | done | `docs/native/m1-results.md` |
| M2 at the car | done 2026-12-04 (trips BC and D) | `docs/native/m2-results.md` |
| Native as default backend | done: PR #49 (the .NET engine became the default; `vm` stays selectable). The owner's `config.local.json` names no `backend`, so the owner's sessions run on native (2026-12-12, [m3-results, section 65](../../native/m3-results.md#65-the-switch-over-at-the-desk-plan-7-task-8)). The Zig engine as the default: **done**, [plan 7](../plans/2026-12-05-zig-switch-over.md), merged as PR #83 on 2026-12-11 after trip E passed and the device opener merged (PR #98); see "Amendments from plan 7" below | one line of `mac-mcp/src/config.ts` plus docs |
| M3.1 policy, M3.2 SGBD reader and `describe` in Zig | done | `docs/native/m3-results.md` (1 accepted difference in 1,604 files) |
| M3.3 interpreter in Zig | **built**: I1 to I5 (plan 2, PR #61, on `main` 2026-12-05) and I6 to I8 ([plan 3](../plans/2026-12-05-zig-interpreter-jobs-outside.md), PR #72, on `main` 2026-12-06) | `docs/native/m3-results.md` parts 3 and 4: part 3's core followed 122 of corpus a's 125 runs and 43,040 of its 58,920 instructions with no mismatch; part 4 has the jobs and the outside |
| M3.4 BMW-FAST and DS2 in Zig | BMW-FAST, KWP2000\*: **built** by [plan 4](../plans/2026-12-05-zig-bmw-fast-link.md), merged as PR #73 on 2026-12-06; DS2 **not started**, planned: [plan 10](../plans/2026-12-05-ds2.md) (DS2, after publish) | |
| Zig job service (the `job`/`jobs` path) | **built**: [plan 5](../plans/2026-12-05-zig-job-service.md) tasks 1 to 13, merged as PR #76 on 2026-12-07. It runs in the tests and in the dev replay build `ediabasd-replay`; task 14's screen of the owner's files passed on 2026-12-09 (m3-results, part 6). Task 15 (the device opener, `ediabasd/src/service/device.zig`) was held until trip E had passed; it did on 2026-12-11 (Ryan's verdict), and the opener merged as PR #98 that day: the installed binary runs `job` and `jobs` on the cable. It is the default engine since plan 7 merged as PR #83 on 2026-12-11. The desk gate: task 18 steps 1 to 4 and task 19 merged as PR #77 on 2026-12-07; task 20's write-up is [m3-results, part 6](../../native/m3-results.md#part-6-the-job-service-and-the-desk-gate), merged as PR #84 on 2026-12-09 | table in phase 4; "Amendments from plan 5" below |
| M4 publish | **released as 0.16.0 on 2026-12-14** ([m4-results.md](../../native/m4-results.md), section 16); built: [plan 11](../plans/2026-12-05-publish.md) (task 9 as PR #78 on 2026-12-07; tasks 2, 3 and 13's check as PRs #89 and #88 on 2026-12-09; tasks 1, 4 to 8 and 10 to 12 as PRs #116, #120, #121, #123, #125, #126 and #127 on 2026-12-13 and 2026-12-14; the follow-up #128 on 2026-12-14; task 13's write-up, m4-results.md, after them). The VM backend is removed; the Zig engine is the only one. **No release yet**: `VERSION` is 0.15.0, the last release with the VM backend, and the version is Ryan's (the plan's decision 1, open); the tags, the release and the formula are done by Claude, each on Ryan's word (decision 6, 2026-12-07). See "Amendments from plan 11" below | [m4-results.md](../../native/m4-results.md); CI (`.github/workflows/ci.yml`), `release.sh`, `Formula/bimmer-bridge.rb`, `.github/workflows/release.yml` |
| `design/native-engine` → `main` | done: `main` holds all of it (0 commits ahead as of 2026-12-05) and is GPL-3.0 | reached `main` with PR #55, which carried the #51 to #54 review merges |

Facts that shape the plan:

- **The port's size.** `EdiabasNet.cs` 7,617 lines and `EdOperations.cs` 3,278: 184 opcodes, 166
  handlers, 16 unimplemented upstream (none used by any of the 1,604 files in the owner's Ecu
  folder, M0 section 3). BMW-FAST in `EdInterfaceObd.cs` is about 300 lines, 150 to 200 of
  logic. The C# job path the Zig service must match is `EdiabasService.cs` (1,534) and
  `NativeEdiabasApi.cs` (674).
- **This car is BMW-FAST, with one KWP2000\* fallback.** All 43 `expectedModules`, their option
  modules, `E60` and the engine and gearbox variants set concept `0x010F` at 115200 in their
  `INITIALISIERUNG` (`~/ediabas-ecu-census.json`, checked 2026-12-04); `UTILITY` and `TMODE`
  set none. But the census sees only the first `xsetpar`: at the car, `D_PGS`'s SGBD went on to
  try KWP2000\* (`0x010D`, 9600 baud) when the module did not answer (M2 results, section 4).
  So KWP2000\* is reachable on this car, and M0's "BMW-FAST and DS2 only" needs it added
  (decision J). No D-CAN or DS2 is needed to read this car.
- **DS2 is refused by the gate today.** Telegram rule version 2 refuses concept `0x0006` when it
  is set (`gate/src/rule.zig:53`), yet the design's publish scope requires DS2 for the E46 M3.
  One of the two has to change (decision B).
- **libkline is already a Zig module** that `ediabasd/` imports (`ediabasd/build.zig:24`); the
  Zig engine needs no C ABI to use it. Its replay checks sends only: it ignores line settings,
  DTR and the concept, reads DSR as false, and replays a late byte as on time.
- **The M2 recordings are local only** (`~/m2/{b,c,d}`, they hold the VIN). There is no
  scrubber for them and no `.sim` exporter; nothing recorded at the car can run in CI today.
- **Four things only the VM backend can do**: the `vm_*` tools (which the owner's own
  `bmw-standard-tools` and `tool32-battery-registration` skills use for watching mode),
  `fa.trc`-based option checks, reading IFH traces, and `describeFile`'s `detail`, which
  `ediabas_find_jobs` uses to search arguments and results
  (`mac-mcp/src/nativeClient.ts:165`). M4 as written deletes all four (P8; decisions E and F).

## Goals, non-goals, anti-goals

**Done means:**

1. The Zig `ediabasd` runs `job` and `jobs` on the E61 with the telegrams and result sets the
   .NET engine gives, proven at the desk on every corpus below and once at the car.
2. The MCP server starts only that binary. The .NET engine is a test reference, built by dev
   tooling only.
3. The bridge has no VM backend; what the owner still needs from the VM has a home.
4. Linux builds and passes the suites in a container and in CI (plan 9's part A). Until
   2026-12-11 this goal read "Linux works with the same cable"; Ryan dropped the rest of
   plan 9 that day, so no cable is run on Linux (see "Decisions of 2026-12-11" below).
5. Published: CI, install docs, release artifacts, a support table that says what was tested on
   a car and what only by replay.

**Non-goals:** writing to the car; widening the telegram rule for `0x30` "report current state"
(264 reads on this car at the 2026-11-24 screen; separate work, and cheaper after M4 when the
rule lives in fewer places); D-CAN, fast init, 5-baud; the Bluetooth OBD issues (#38 to #45);
activations (#46); improving on EdiabasLib before parity.

**Anti-goals, added to the design's:**

- A commit at which the Zig engine can open a real device without also writing the latch,
  checking the gate's identity and checking for other holders of the cable.
- A replay switch in the installed binary: a recording must never be able to stand in for a
  car in a build a user runs.
- A screen difference: the Zig engine running a job the .NET engine's description or argument
  screen would have refused.

## Approach

- **A. Oracle first, inside out (proposed).** Build the comparison harness and the instruction
  trace first, port the interpreter bottom-up with no cable, then BMW-FAST on replay, then the
  service, then one trip to the car. Every unit lands against a reference run of the .NET
  engine on the same input.
- **B. A vertical slice first:** only the opcodes `NVE_65 IDENT` needs, at the car early, widen
  afterwards. It would prove the thing M2 already proved (the cable and libkline are shared),
  put a partial interpreter on the car with the ignition on, and cost extra trips on a battery
  that does not like them.
- **C. Translate bimmerscope's Rust interpreter** (GPL-3) instead of EdiabasLib. Two sources of
  truth, and the design pins EdiabasLib's quirks as the reference. It stays a reading aid.

A is proposed because the remaining risk is divergence, not the cable, and because the engine
needs the car once (Linux needs it once more, briefly). *The Linux trip was dropped on
2026-12-11.*

## The phases

```
P0 land ──> P1 harness ──> P2 interpreter ──> P3 BMW-FAST ──> P4 job service ──> P5 desk gate
                                                                                     │
        P9 Linux, part A only (built; the rest dropped 2026-12-11)                   v
        P8 native replacements (any time after P0) ───────────────┐            P6 trip E (car)
                                                                  v                  │
                              P11 publish <──────────────────── P7 switch-over <────┘
                                                  ^
                                 P10 DS2 (before or after P11: decision B)
```

Only P6 (trip E) needs the car; P9's last step, a trip with the cable on Linux, was dropped on
2026-12-11, and the trip F planned since (plan 12, on the Mac) gates no phase. Everything else
never runs a job
against a device; the global
constraints of the [Zig front plan](../plans/2026-12-01-zig-policy-sgbd-front.md) (no car, no
`ssh ediabas-vm` for BMW tools, no BMW file in the repo, upstream unmodified, tests before
install) carry over to every plan.

### P0. Land what is finished

1. Merge PR #49 into `design/native-engine`; merge `main`'s four commits (#47, #48) back.
2. Merge `design/native-engine` into `main` (decision A). `main` becomes GPL-3.0 with it, and
   a session with no `backend` named goes native.
3. The owner's `config.local.json` names `"backend": "vm"` until the first full sweep
   (`docs/history/plans/2026-12-04-first-full-sweep.md`) has run, because that plan was desk
   checked on the VM and native has no `fa.trc` (decision I).

### P1. The parity harness

Nothing in the engine changes behaviour; this phase builds what every later phase is judged by.

| Unit | What |
|---|---|
| H1. A direct runner for each engine | A dev-only Zig executable (not installed) and the matching mode of `dev/coverage`: SGBD, job, text or binary arguments, standard arguments, results request, interface = offline, capture or a replay file, trace level; output in `dev/coverage`'s JSONL (every result with its type and raw value). The stdio `job` contract cannot carry what `coverage.bat`'s jobs need |
| H2. Compare | `dev/coverage compare` with the Zig run as a column. Zig against .NET must be exact, `GRUPPE`/`FAMILIE` included. The 2026-11-23 VM run stays as the third column; the VM is not re-run |
| H3. Trace diff | EdiabasLib's level-3 trace (`>`/`<` per instruction, `GetOpText` format) is the divergence finder. A tool that aligns two traces and prints the first instruction whose registers differ |
| H4. Golden vectors | A small .NET program writes shared case files (as `policy/win1252-cases.json` does today) for everything .NET formats or parses on the engine's behalf: `flt2a`, the `""` result format (`0.000000E+000`), `StringToValue`, `StringToFloat`, `a2fix` saturation, float-to-integer casts, `date`'s week of year, and how a real is written to JSON. Run by a C# test and a Zig test |
| H5. Strict replay | libkline's replay gains an opt-in mode that also checks line settings, DTR, RTS, concept, inter-byte time, purge and each receive's asked length and timeouts against the recording, in order; the recorder writes DSR reads and replay returns them. Without this a port with the wrong parity or a wrong timeout replays cleanly. Trips B and C were recorded before receives carried their timeouts (`f7d9768`), so that part of the check has only trip D's recordings until trip E |
| H6. Synthetic recordings | Committed JSONL for the paths no car trip produced: no echo, wrong echo, bad checksum, `7F xx 78` pending up to the limit, the 16-bit length form, a short answer, a functional request with several answers, DSR high (no M2 recording holds a DSR read, so `xbatt`/`xignit` reading "powered" is otherwise first seen at the car) |
| H7. Job-path cases | A shared case file for the `job`/`jobs` path (request parsing, timeouts, batch rules, result shaping, error mapping), filled from `vm-agent/EdiabasAgent.Tests` (`EdiabasServiceTests`, `RequestParsingTests`, `ResultShapingTests`, `ApprovalTests`, `NativeErrorMapTests`) and `engine/ediabasd-net.Tests`, so C# and Zig run the same cases. Today those cases exist only as C# tests |
| H8. Hand-assembled jobs | Small synthetic SGBD files from `ediabasd/src/testing/sgbd_builder.zig`, written to a temp folder and run by both engines, for what no corpus reaches. First, an account of which opcodes corpora a, c and d execute on the .NET engine (from its level-3 traces); every implemented opcode they never execute gets a job here. The file ops are known members: upstream's `TEST_FILES` builds a Windows path and fails on Unix, so nothing opens a file successfully or tests decision C's confinement |

The corpora, all offline, none sending anything:

| | Corpus | Where it runs |
|---|---|---|
| a | `dev/coverage/jobs.json`: 217 jobs on upstream's test SGBDs, used in place | tests, CI |
| b | Disassembly of all 1,604 files against BESTDIS (90 million instructions) | desk; output outside the repo |
| c | `INITIALISIERUNG` of all 1,251 `.prg` on a capture interface: parameters, calls and result sets | desk |
| d | The gate screen: every allowed argument-free job of the 43 modules into an empty replay; first telegram, refusal and error. The reference is a fresh .NET run under the current policy and rule (the 2026-11-24 run, 930 jobs with 264 refused, was policy v4 and an earlier gate) | desk |
| e | The M2 recordings with `dev/m2/*.json`: sends (replay enforces them) and result sets | desk; local files |
| f | The synthetic recordings (H6) and hand-assembled jobs (H8) | tests, CI |

**Where the .NET column comes from away from the desk.** The design says a user needs no .NET
and no release holds the submodule. Proposed (decision K): the .NET engine's outputs for
corpus a, H4, H7 and H8 are committed as golden files, with a CI job that rebuilds them from
.NET and fails on any difference. A Zig test that needs the submodule's test SGBDs is skipped
when the submodule is absent (today `ediabasd/src/sgbd.zig`'s fail); CI fails if any test was
skipped. A from-source user build then needs neither .NET nor the submodule.

### P2. The interpreter

Ported 1:1 from the pinned EdiabasLib, quirks included: emulated version 7.7.3 and
`CompatMode` 1 are pinned. Units in dependency order:

| Unit | Contents | Proven by |
|---|---|---|
| I1. Container, run-time view | What `sgbd.zig` does not read yet: uses list (`0x7C`), version (`0x94`), string register size (`0x18`), file type (`0x10`); base-job merge (own jobs first, first name wins, base `INITIALISIERUNG`/`ENDE` left out); tables as EdiabasLib reads them at run time (lazy index, 1,024-byte cells, first row wins a seek, a miss selects the last row) | builder fixtures; `describe` over the whole folder stays at zero new differences |
| I2. Machine core | The 32-byte shared integer register file (B, A, I, L views), 8 floats, 16 string registers with length and capacity, flags, stack, the 16 addressing modes, trap mask and bit, an error type that is an EDIABAS code or a generic failure | unit tests per mode |
| I3. Text and numbers | The helpers of H4 | golden vectors |
| I4. Decoder and trace | Instruction decode, disassembly, the trace writer. Built before the opcodes because it finds every later bug | corpus b; H3 on corpus a |
| I5. Pure opcodes and the run loop | About 95: moves, arithmetic, logic, shifts, jumps, flags, traps, strings, conversions, floats, stack | corpus a (the flag, `a2fix`, trap and error jobs) |
| I6. Results and data | The 12 result ops and set 0, arguments, config reads, the 8 table ops, progress, shared memory, the 10 plugin ops as upstream leaves them | corpus a |
| I7. Job orchestration | Open and close, `INITIALISIERUNG` (needs `DONE` = 1) and `ENDE`, jobs in a base file, group resolution through `IDENTIFIKATION`, and the virtual jobs corpus a calls (`_JOBS` at least) | corpus a; corpus c |
| I8. The outside | The 23 implemented interface ops behind an interface table (offline and capture first; the live one is P3), the 8 file ops, clock and sleep through `std.Io` | corpus c; a scripted fake |

Rules for this phase:

- **Quirks are copied and named.** Each known one gets a test with its upstream line: the
  operand check that tests the wrong field (`EdiabasNet.cs:340`), the group map storing the file
  name as the family (`:5368`), `strcmp` setting Zero when strings *differ*, `strcat` counting
  the terminator, indexed reads seeing stale bytes past a string's length, `divs` on
  zero-extended operands, C#'s 5-bit shift mask, the differing off-by-one on string capacity.
  Fixing any of them is work for after P7.
- **The 16 unimplemented opcodes stay unimplemented**, failing as EdiabasLib does.
- **Wrapping arithmetic is explicit** (`+%`, masked shifts); no `unreachable` and no unchecked
  cast on anything from a file, as the Zig conventions here already say.
- **Bounds EdiabasLib does not have** are added where their absence would be a crash or
  unbounded memory in Zig: the program counter stays inside the file, the stack has a cap.
  Each is a documented difference that no real SGBD reaches (corpus b and c show it).

Pass: corpus a identical to .NET for all 217 jobs, both engines on the offline interface (the
M1 run used an empty libkline replay, whose `XBATT`/`XSTATE` answers belong to P3; that run is
repeated there); b and c identical for every file; H8 identical; any difference is fixed or
ruled on by Ryan as in M3 results section 4.

### P3. BMW-FAST on libkline

The Zig engine calls `kline.Session` directly, synchronously; EdiabasLib's comm thread adds
nothing for BMW-FAST. It ports the external-transport semantics, which are what the M2
recordings hold.

| Unit | Contents |
|---|---|
| L1. Parameters | `xsetpar`'s element width, the `0x010F` table (baud, TimeoutStd, Regen, TelEnd, RetryNr78, TimeoutNr78, optional checksum flags), `IFH-0041`/`IFH-0014`/`IFH-0006`. Every block is declared to libkline first, then parsed; every concept but `0x010F` and `0x010D` answers what EdiabasLib answers on this cable, but D-CAN (corrected by plan 4, see its amendments) |
| L2. Link | Concept declared before the line is touched; 8N1, DTR on, RTS off; purge before send; the regeneration wait; +20 ms on receive timeouts; the echo timeout of 100 ms; first failure reason kept |
| L3. Transact | Length from the header (three forms), sum checksum, echo read and compare, the receive loop, `7F xx 78` counted per source address, receive-only calls for further functional answers, `IFH-0003`/`IFH-0009` |
| L4. Retries and constants | `CommRepeats`; `xbatt`/`xignit`/`xstate` from DSR; `xtype`, `xvers`, `xraw`, `xreset`, `xkeyb` as EdiabasLib answers them on this cable |
| L5. KWP2000\* | The same flow with 8E1, DTR off, length always byte 3 + 4, an XOR checksum and inter-byte pacing (about 40 lines over L3). Needed because a group's SGBD falls back to it on this car (decision J) |

**Other concepts.** Every concept an SGBD sets is declared to libkline before anything else, as
the .NET engine does, so what the rule refuses today (`0x0006`, `0x010C`, any unknown concept)
is still refused and latched by the gate, with the same `frame_refused`. A concept the rule
reads but the Zig engine has no transport for (`0x0110`, D-CAN) fails the job with `IFH-0014`
as EdiabasLib does for a concept it lacks: nothing sent, no latch. That is a deliberate step
down from the .NET engine, which would run a D-CAN SGBD.

Until P4 lands, this code is only ever given a replay session. The test that forbids the Zig
engine naming libkline's cable-opening parts (`ediabasd/src/root.zig:24`, D1) is narrowed to
"only the link module names them", not removed.

Pass: corpus a again, on an empty replay; corpus d identical to the fresh .NET run (first
telegrams, refusals and their reasons, silent jobs); corpus e identical result sets on strict
replay, `D_PGS`'s KWP2000\* attempt included; corpus f.

### P4. The job service and front

What a native `job` or `jobs` request goes through, and what the Zig side had when this roadmap
was written. Plan 5 (PR #76) built every row in `ediabasd/src/service/` and the front, reached
only from the tests and the dev replay build; the real device open (task 15) is not built. See
"Amendments from plan 5" below.

| Behaviour | Zig today |
|---|---|
| Stdio framing; `reviewedJobs` re-read per request | has |
| Latch checked first; gate identity checked (`gate_mismatch`) | reads both for `health`; refuses nothing |
| Request parsing (known keys, 1 to 20 items, `timeoutSeconds`), timeout clamp and the request's time budget | lacks |
| Policy verdict; Ecu file exists | has |
| Run-time description screen, pinned approval, argument screen | has the screen for `describe`; lacks the run-time checks and their messages |
| Group variants: cached for the screen, resolved live when none, stored, `variant_changed` | lookup only |
| Cable-holder check before opening | computed for `health` only |
| Cable per request: opened at the SGBD's `xconnect`, `recordDir`/`latencyMs`/`traceDir`, closed after `ENDE` | lacks |
| Run on a worker; timeout, then cancel, then `job_timeout`; 10 s grace, then answer and exit 3 | lacks |
| Result shaping (set 0 as `systemResults`, first duplicate wins, non-finite real is null, upper-case hex) | lacks |
| Error mapping, reserved codes 9001 to 9008, a cable reason overriding what the SGBD reported | 9006 only |
| `frame_refused`: latch written at the refusal, after the job, after `ENDE`, at a stuck exit; whole request fails | reads and clears the latch; never writes it |
| Batch rules; one audit line per request and per item; CLI `job` | lacks |

Order inside the phase: parsing, screen, shaping and group variants first, on replay through
the dev runner; then the latch write, gate identity refusal and holder check; **the real
device open lands last**, in the commit that has all three (first anti-goal).

The run-time screen is the part to distrust. The .NET engine screens what `_JOBCOMMENTS` and
`_ARGUMENTS` return; the Zig engine screens text read from the file. M3 compared 3 jobs per
file. Before P5, the screen verdict and description hash are compared for **every** job of
every file, and with approvals and a cached group variant, which M3 did not exercise.

Policy decisions D4 to D7 of the Zig front plan (pattern subset, Windows-1252 only, strict
JSON config, ASCII audit lines) become the engine's only behaviour once .NET goes. All four
fail closed, so they stay as they are; `docs/api.md` states them as the rule instead of as
differences.

### P5. Desk gate

All six corpora, the full-folder screen comparison, and `dev/engine-diff.ts` extended to `job`
and `jobs`. For those and for the MCP server's own tests, each engine gets a **separately
built dev binary** whose cable is a replay file fixed at build or start; it is never
installed, `health` reports the cable as `replay`, and the Mac server prints a warning on it
(second anti-goal). Through the MCP server with the Zig dev binary: `ediabas_read_faults` and
the vehicle status on session C's recording, and the sweep's and census's job lists into an
empty replay (no recording of a sweep exists), compared with the .NET dev binary's first
telegrams and errors. Written up as `docs/native/m3-results.md` part 2. Ryan reads it before
P6.

### P6. Trip E: the Zig engine at the car

Ryan present, charger on, voltage logged, sshd in the VM off; planned like trip BC, one
ignition window of about six minutes:

1. .NET `NVE_65 IDENT` (the reference in the same window; M2 already tied .NET to the VM
   telegram for telegram, so the VM is not needed).
2. Zig `NVE_65 IDENT`, twice.
3. Zig session C (the 20 jobs of `dev/m2/session-c.json`).
4. One `ediabas_read_faults` through the MCP server on the Zig binary.

Compared at the desk: telegrams recording against recording (`dev/telegrams.ts` gains that
mode), results with `dev/car-compare.ts`. Pass: telegrams identical, results equal apart from
live values, no `IFH-0003`, no `frame_refused`, timings within what M2 saw. Stop rules as trip
BC. A failure is diagnosed at the desk from the recording, never by retrying at the car.

### P7. Switch-over

- `ediabasdPath` defaults to the Zig binary. `splitBackend.ts`, `describeEnginePath`, the
  describe-engine health lines and `dotnetRoot` go.
- `ediabas_describe`'s `table` and "Sends" lines are enabled on native (the engine has served
  them since M3.2; only the Mac held them back).
- `dev/update-mac.sh` builds `kline/` and `ediabasd/`. The .NET engine is built only by the
  parity tools.
- Docs, the `bimmer-bridge` skill (rebuilt; the owner uploads it to Desktop).

### P8. What only the VM does today

To settle before the VM backend can go (decisions E and F):

- **Option-based expected modules.** `fa.trc` is an NCS Expert file in the VM. Proposed: read
  the vehicle order from the car (`CAS C_FA_LESEN`, a `$22` read already in session C) and keep
  it in the Mac's store; a copied `fa.trc` path stays as a fallback.
- **Reading traces from a Desktop session.** Proposed: a small read-only `bridge_logs` pair
  over the engine's state, trace and record folders.
- **Watching mode** (`vm_screenshot`, `vm_list_windows`, `vm_logs_*` for NCS Expert traces).
  Proposed: split, not delete. They move to a separate small VM-watch server that has no
  EDIABAS path; the published bridge has none of it.
- **`describeFile` `detail`.** Added to the Zig engine's `describeFile` (arguments and results
  in the job list), so `ediabas_find_jobs` searches them natively. Not a decision: it is file
  reading the engine already does for one job at a time.

### P9. Linux

**Dropped on 2026-12-11 (Ryan), apart from what was already on `main`.** Part A's desk work
(PR #68) stands: the Linux code, the container run and the CI job. The bench with the cable on
a Linux machine and the trip at the car are not run, and P11 no longer waits for them. The
section below is kept as it was written. See "Decisions of 2026-12-11" below.

Independent of P1 to P7. The hardware half of M0 section 7 (`kline probe`, latency through
sysfs, the udev rule) on a Linux machine or a UTM Linux VM with the cable passed through; the
Mac server's `~/Library` paths and keep-awake given Linux equivalents; SGBD names on a
case-sensitive file system (the Zig engine matches by directory listing; test it); a Linux CI
job. That much can run at any time after P0. Its last step is **trip F**, after P7: one
`NVE_65 IDENT` at the car from Linux with the Zig engine, compared with trip E's recording
(decision G). It is a second, shorter trip, not part of trip E, so that trip E changes one
thing at a time.

### P10. DS2

Blocked on decision B. When it runs:

1. A static census of what the read-class jobs (`IDENT`, `FS_LESEN`, `STATUS_*`) of the 367 DS2
   files send, from the SGBD code, with `xawlen` values and any use of `xsendf`.
2. Telegram rule version 3. The gate can check a DS2 frame's length byte, XOR and address but
   cannot tell a read from a write (commands are per ECU), so DS2 is allowed **by exact
   reviewed telegram only**. The rule changes in every place it is enforced at once: `gate/`,
   `kline/`, the Mac's `telegramRule.ts`, `preflight.ts` (which judges every send as BMW-FAST)
   and `sgbdCode.ts`, the case files, and, if the VM backend still exists, `XGate` and
   `TelegramRule.cs`.
3. DS2 parameters (9600 8E1, DTR off, inter-byte time), transact with the answer-length rule,
   frequent mode only if the census finds a read job that needs it.
4. Proof by synthetic recordings and EdiabasLib `.sim` files; labelled "replay-tested" until an
   E46 owner turns up.

### P11. Publish (M4)

- Remove the VM backend: `agentClient.ts`, the `vm_*` tools (per decision F), `vm-agent/`'s
  EDIABAS path with `TelegramCheck.cs`, `vm-setup/`, `XGate` (`gate/src/dll.zig` and its export
  check), the replay agent and its fixtures. What libkline builds from stays in `gate/`:
  `rule.zig`, `policy.zig`, `allowlist_json.zig` and `tools/gen_allowlist.zig`.
- `EdiabasAgent.Core` moves to `engine/Core` beside the .NET reference, with the tests of it
  the reference still needs (the job-path tests in `vm-agent/EdiabasAgent.Tests`) and
  `TelegramRule.cs`, which the .NET host uses to check libkline's identity
  (`engine/ediabasd-net/EdiabasdHost.cs:210`). Or the reference is retired, and the golden
  files of decision K are frozen (Ryan's call at the time).
- CI (there is none): macOS and Linux; `zig build test` for `gate/`, `kline/`, `ediabasd/`;
  vitest; `dev/check-no-bmw-files.sh`. It runs corpora a and f only.
- A mutation or fuzz pass over the SGBD reader and the interpreter: they parse files a stranger
  supplies.
- Release: `release.sh` takes the version from `VERSION`; ReleaseSafe builds only. Proposed:
  a Homebrew tap that builds from source (no notarisation needed) and Linux tarballs
  (decision H).
- `docs/install.md` for native macOS and Linux (your own Ecu folder, the switch position, the
  udev rule); `docs/safety.md`; a support table: E61 on a car, everything else untested or
  replay-tested.

## Decisions

| | Question | Proposed | Why |
|---|---|---|---|
| A | When does `design/native-engine` reach `main`? | Now (P0) | 159 commits of divergence; every `main` change is merged twice until it does |
| B | DS2 and the publish scope | Publish the BMW-FAST engine first; DS2 (P10) follows as its own release, allowed by exact telegram only | DS2 has no recording, no car, a rule change in up to eight places, and commands the gate cannot classify. It would hold the proven part behind the least proven. After P11 the rule lives in three places, not eight. This amends the design's "M4 after DS2" |
| C | File ops and bounds in the Zig interpreter | `fopen` opens read-only and only under `ecuPath`; program counter and stack are bounded | EdiabasLib opens any path that exists; safety rule 7 says the engine reads only `ecuPath` |
| D | Virtual jobs in Zig | Only those corpus a calls | `describe` reads the file (D3); nothing else needs them |
| E | Option checks without `fa.trc` | Read the vehicle order from the car, cached | No VM file to read natively |
| F | The `vm_*` tools at M4 | Split into a VM-watch server; not in the published bridge | The owner's manual INPA/NCS/Tool32 work uses watching mode |
| G | Linux proof at publish | Bench (probe, loopback) plus one `IDENT` at the car. *Withdrawn 2026-12-11 with plan 9: there is no Linux proof at publish, and the support table says so* | M2's Linux repeat was dropped; "builds in Docker" is not a car read |
| H | Packaging | Homebrew tap from source; Linux tarballs | A downloaded unsigned macOS binary is quarantined; notarising needs a developer account |
| I | The first full sweep | On the VM as planned, before the owner's config goes native | Its desk check was done on the VM; native lacks `fa.trc` until P8 |
| J | Concepts in the Zig engine | BMW-FAST and KWP2000\*; D-CAN answers `IFH-0014`; DS2 per decision B | `D_PGS` reached KWP2000\* at the car, so session C cannot replay without it; it is about 40 lines. This amends M0's decision 9 |
| K | Reference outputs in the repo | Commit the .NET engine's outputs as golden files; CI regenerates and compares | Otherwise every build needs .NET and the submodule. The corpus a outputs are job results from upstream's own GPL test SGBDs (text such as result names and test strings), not compiler output; whether that sits inside the "no BMW-derived file" rule is Ryan's to say |

## Risks, ranked

1. **Number and text formatting.** .NET's shortest round-trip doubles, saturating casts and
   week-of-year are easy to get nearly right. H4 exists for this and runs before any opcode.
2. **The run-time screen.** A difference here is a safety difference, not a formatting one.
   The every-job comparison in P4 is a gate, not a spot check.
3. **Replay's blind spots.** Timing, line settings and DSR. H5 closes the last two; timing is
   proven only by trip E, which is why it measures echo and answer times as M2 did.
4. **A job that will not stop**, in Zig: a worker thread, a cancel flag polled per instruction
   and passed to libkline, and exiting the process with the thread still blocked.
5. **Two readers of one file format.** `sgbd.zig` is stricter than EdiabasLib (UTF-8 text,
   dropped empty comments, no cell cap). The run-time view must match EdiabasLib where a real
   SGBD depends on it without changing a `describe` answer.
6. **The long-lived branch**, until decision A.
7. **DS2**, until decision B.

## The plans, in order

Plans 1 and 2 are built and on `main`. Plans 3 to 11 were all written on 2026-12-05, before the
phases they plan had started; see "Amendments from the plans written ahead" below for what that
means and for what they found.

| | Phase | Plan | State |
|---|---|---|---|
| 1 | P1 parity harness | [parity-harness](../plans/2026-12-04-parity-harness.md) | built (PR #55) |
| 2 | P2, I1 to I5: interpreter core | [zig-interpreter-core](../plans/2026-12-05-zig-interpreter-core.md) | built (PR #61) |
| 3 | P2, I6 to I8: jobs and the outside | [zig-interpreter-jobs-outside](../plans/2026-12-05-zig-interpreter-jobs-outside.md) | merged as PR #72 on 2026-12-06; see "Amendments from plan 3" below |
| 4 | P3 BMW-FAST and KWP2000\* link | [zig-bmw-fast-link](../plans/2026-12-05-zig-bmw-fast-link.md) | merged as PR #73 on 2026-12-06; see "Amendments from plan 4" below |
| 5 | P4 job service and front | [zig-job-service](../plans/2026-12-05-zig-job-service.md) | tasks 1 to 13 merged as PR #76 on 2026-12-07; task 15 (the device opener) merged as PR #98 on 2026-12-11, after trip E passed: the installed binary runs `job` and `jobs` on the cable. See "Amendments from plan 5" below |
| 5 | P5 desk gate | [zig-desk-gate](../plans/2026-12-05-zig-desk-gate.md) (tasks 16 to 20 of plan 5) | task 18 steps 1 to 4 (`dev/mcp-desk.ts`) and task 19 (the documents) merged as PR #77 on 2026-12-07. The desk runs of tasks 16 to 18 are outside the repo (`~/m3/p5/`); the rows of task 16 step 7 and task 18 step 6 that differ from the plan as written are accepted as limits of the replay method, the two engines answering identically (Ryan, 2026-12-07). Task 20's write-up, which records them, is [m3-results, part 6](../../native/m3-results.md#part-6-the-job-service-and-the-desk-gate), merged as PR #84 on 2026-12-09 |
| 6 | P6 trip E | [trip-e](../plans/2026-12-05-trip-e.md); its results go into `docs/native/m3-results.md` | tasks 1 to 4 (desk tools) merged as PR #74 on 2026-12-06; tasks 5 to 7 (the script, the rehearsals, the bare-cable desk run) on 2026-12-09. **At the car on 2026-12-11:** the first run stopped at its first step (the .NET voltage read, a late first echo); a second run, on Ryan's override of stop rule 6, ended `done` at all six steps and meets every row of the pass criteria the recordings can show. **Ryan, 2026-12-11: the second run stands, trip E passed.** Plan 5's task 15 (the device opener) and plan 7 were no longer held by the trip; both merged the same day (PRs #98 and #83). See "Amendments from plan 6" below and [m3-results.md](../../native/m3-results.md#part-7-trip-e), sections 55 to 60 |
| 7 | P7 switch-over | [zig-switch-over](../plans/2026-12-05-zig-switch-over.md) | built: task 5 merged as PR #80; tasks 1 to 4, 6 and 7 merged as PR #83 on 2026-12-11, after trip E passed (Ryan's verdict, 2026-12-11) and the device opener merged (PR #98). The Zig `ediabasd` is the one engine and the default. Task 8, the owner's desk check, was run on 2026-12-12 with no stop ([m3-results, section 65](../../native/m3-results.md#65-the-switch-over-at-the-desk-plan-7-task-8)). See "Amendments from plan 7" below |
| 8 | P8 native replacements | [design](2026-12-05-native-replacements-design.md) (approved 2026-12-07), [native-replacements](../plans/2026-12-05-native-replacements.md) | parts A to D merged (PRs #66 A, #69 C, #70 B, #71 D, 2026-12-05). Part E (the order from the car): Ryan said yes to job policy version 8 and the 400-character cap on 2026-12-07; its tasks 14 to 16 merged as PR #107 on 2026-12-12, so job policy version 8 is on `main`; task 17 (the desk check) passed on 2026-12-12; task 18 (one read at the car) was done on 2026-12-13: the order was read from `CAS` and stored ([m3-results, section 73](../../native/m3-results.md#73-vehicle-order-from-the-car-plan-8-task-18)). See "Amendments from plan 8" below |
| 9 | P9 Linux | [linux](../plans/2026-12-05-linux.md) | **dropped on 2026-12-11 (Ryan)**. Part A (tasks 1 to 3 and 6 to 8) merged as PR #68 on 2026-12-05 and stands. Its bench (tasks 4 and 5, the cable on a Linux machine) and part B (tasks 10 to 12, the trip at the car from Linux) never ran and are not run. See "Amendments from plan 9" and "Decisions of 2026-12-11" below |
| 10 | P10 DS2 | [design](2026-12-05-ds2-design.md) (proposed), [ds2](../plans/2026-12-05-ds2.md) | its census merged as PR #75 on 2026-12-06; deferred until after publish (M4) (Ryan, 2026-12-07); the design is not approved |
| 11 | P11 publish | [publish](../plans/2026-12-05-publish.md) | **built**: tasks 1 to 12 and task 13's check on `main` by 2026-12-14 (PRs #78, #88, #89, #116, #120, #121, #123, #125, #126, #127, and the follow-up #128); task 13's write-up is [m4-results.md](../../native/m4-results.md). **Released as 0.16.0 on 2026-12-14** (its section 16). See "Amendments from plan 11" below |
| 12 | after P7: trip F, the hardened default build and the late first echo at the car | [trip-f](../plans/2026-12-11-trip-f.md) | written 2026-12-11; **run on 2026-12-13, window 1 only** (window 2, the Desktop read, struck before the visit): every step `done`, every A row that window 1 could show met, both first exchanges after a USB attach late and caught by the recorder ([m3-results, part 8](../../native/m3-results.md#part-8-trip-f), sections 67 to 72). Ryan's verdict, 2026-12-13: "its fine". Plan 9's own "trip F" (Linux), whose name came first, was dropped the same day, so this is the only trip F |

Build order: 3, 4, 5, 6, 7, then 11. Plan 8's parts A to D and plan 9's part A depend on none
of them and can be built at any time; plan 10 follows 11 (decision B). Since 2026-12-11 plan 11
no longer waits for a Linux trip: the rest of plan 9 was dropped.

## Amendments from the P1 plan (2026-12-04)

Found while writing the [parity harness plan](../plans/2026-12-04-parity-harness.md). Where the
P1 section above says otherwise, these hold. Checked line by line against what was built on
2026-12-05; where the work went another way it is said here, and in
[m3-results.md, part 2](../../native/m3-results.md#part-2-the-parity-harness).

- **H5, strict replay.** A strict replay needs every receive recorded with what it asked for.
  Trips B and C (recorded before `f7d9768`) cannot be replayed strictly as they are: libkline
  refuses a strict open of a recording with a receive that has no `want`. A replay session can
  itself be recorded, so running the .NET engine on any recording, those included, gives a
  strict-capable recording of every call it made; the Zig engine replays that one
  (`coverage run --replay OLD --record DIR`). The derived recording holds only the calls the
  lenient replay accepted: where the engine sends something the old recording lacks, that send
  is a mismatch and is not written, so the strict replay of the derived recording stops there.
- **H5, one session per strict replay.** A strict replay is one session: each open starts the
  recording again at its first event. M2's recordings hold several sessions per file (8 of 21
  hold 2 or 3 `open` events; the final review counted them), because the recorder appends every
  session a process opens within the same second to one file. Plan 4, which builds corpus e from
  them, must split recordings by session (or libkline gains one file per session, which is a
  device-path change for that plan to decide). `coverage run` reports a strict replay opened
  more than once as a failure (exit 3).
- **H1.** The Zig runner executable arrives with plan 2, when it has something to run. P1 fixes
  its flags (`coverage run`'s) and its record model in Zig
  (`ediabasd/src/testing/coverage_model.zig`, which reads both coverage golden files and the
  job list).
- **H2.** `coverage compare` takes two files at a time (`--labels`, `--exact`): the three
  columns are pairs, Zig against .NET with `--exact`, the 2026-11-23 VM run against either
  without it.
- **H4.** The golden vectors are `dev/golden/numeric-cases.json`: `StringToValue`,
  `StringToFloat`, `FormatResult` (the `""` format included), System.Text.Json's text for a
  real, the double-to-integer casts, and every error code's text (added). `flt2a`, `a2fix`'s
  clamp beyond `StringToValue`, and `date`'s week of year have no case yet; they go with those
  opcodes into plans 2 and 3.
- **H6.** The synthetic recordings are a shared case file at the interface level (parameters,
  requests, a recording; the answers and every cable call), with no SGBD:
  `dev/golden/link-cases.json`, 20 cases. The one beyond the plan's 19 is "response pending four
  times (RetryNr78 2)": EdiabasLib gives up on the fourth pending answer, not the third.
- **H7.** P1 covers request parsing and the error map. Result shaping and the batch, timeout
  and screen cases go to plan 5, with the Zig service's test seam.
- **H8.** P1 delivers the assembler, the opcode account for corpus a, and the file-op fixture.
  Corpus a executes 118 of the 168 implemented opcodes; the file-op fixture runs 7 more, which
  leaves 43. Plans 2 and 3 add a fixture for each opcode they port that no corpus executes.
  The fixture's `FILE_OUTSIDE` shows EdiabasLib opening a file outside the Ecu folder: under
  decision C the Zig engine refuses it, the one expected difference there.
- **Decision K.** The repo has no CI yet. Each golden file's .NET test compares against it on
  every suite run, and `zig build test -Drequire_test_ecu=true` makes a missing submodule a
  failure instead of a skip: the suite commands use it. The CI job is left to the builder.
- **libkline.** The device path changed in a third way, beyond the `open` event's `"v":2` and
  the recorded DSR read: recording a send or receive of 256 bytes or more overflowed
  (`7eebbdc`, found by a link case).
- **Corpora b to e.** Their reference runs (the owner's Ecu folder, the M2 recordings) are made
  by the plan that first compares against them: b and c in plans 2 and 3, d and e in plan 4,
  which also builds the runner that maps M2's recordings to their job lists.

### Follow-ups the P1 reviews left for later plans

- **Plan 2.** A fixture case that records `TRAPPED=0` (the same `move`/`jt`/`move` after a
  successful `fopen`): today's `FILE_MISSING` cannot tell a `jt` that tests the trap bit from
  one that always jumps. And check once that the service writes reals with the default
  `System.Text.Json` options the `jsonReal` cases assume (`ApiJson.Options`).
- **Plan 4.** Split M2's recordings by session (H5, one session per strict replay). Have
  `coverage run --replay … --record` warn when the lenient replay mismatched, so the re-record
  recipe's first command shows the problem itself.
- **Plan 5.** Add an accepted request case of exactly 65,536 bytes beside the refused 65,537
  one (a `>=` in a port's size check passes every current case). Decide how the cases the stdio
  front cannot deliver (BOM, invalid UTF-8, empty body, `[]`/`null`, nesting: the front hands
  the parser `params.GetRawText()`) are used by the Zig service's tests.

## Amendments from plan 2 (2026-12-05)

Found while writing the [interpreter core plan](../plans/2026-12-05-zig-interpreter-core.md) (its
"What this plan changes in the roadmap's P2") and while building it. Where the P2 section above
says otherwise, these hold. Each is recorded as built. The counts and the findings are in
[m3-results.md, part 3](../../native/m3-results.md#part-3-the-interpreter-core).

- **How the core is judged before results exist.** I5's proof was corpus a's jobs, but a job's
  results need I6 and I7. Plan 2 compares traces instead: the .NET engine's level-3 trace of
  corpus a and of the fixture SGBDs is committed as steps files (`dev/golden/trace-offline.txt.gz`,
  `trace-fixtures.txt.gz`), and a Zig follower runs the same jobs and compares every `>`, `<` and
  `SetError:` line and each job's end. The 11 result-storing opcodes, the 3 progress opcodes and
  the 2 waits change nothing in the machine, so the follower runs them as nothing ("quiet") and
  still compares their operands. The steps file has four job kinds (`own`, `init`, `exit` and
  `ident`, for `IDENTIFIKATION`), writes the Ecu folder `<ECU>`, and leaves a job the trace stops
  inside without an end line.
- **Arguments and shared memory moved from I6 into plan 2** (`parb parw parl pars parr pary parn
  shmset shmget`): 99 of corpus a's 125 runs read an argument within their first instructions.
  Without them the core reached 615 steps, with them 1,447 and 108 runs to their end.
- **Run-time tables moved from I1 to plan 3**, with the table opcodes. I1 as built is the uses
  list, BIP version, string register size, file type and the base-job merge. Uses are read one
  level deep, as `ReadAllJobs` does (`EdiabasNet.cs:4842`): a used file's own uses list is never
  read, so there is no chain and no depth cap. A used file is looked for as `name.prg` only, and a
  missing or unreadable one is left out. A used file's string register size is its own.
- **A run is followed only up to its first opcode outside the port.** The integer and float
  registers survive from job to job, so nothing after a skipped instruction can be trusted. With
  97 opcodes, 122 of the 125 runs are followed to their end and 43,040 of the 58,920 steps are
  compared. `results10`, `results11` and `results32` stop at `tabset` or `tabcols`.
- **The 22 opcodes corpus a does not reach that way** (5 it never runs, 17 it runs only after a
  table opcode) have a fixture SGBD, `fix_core.prg`: 13 jobs, three of them `_ERR` jobs where
  upstream ends a job early. Corpus a runs 75 of the 97 under comparison and the fixtures 52, all
  97 between them.
- **I4's proof by corpus b** is BESTDIS's listing: the Zig port of upstream's disassembler gives
  the same bytes as BESTDIS run by reflection, for each of the owner's 1,604 files (the folder is
  `~/ediabas-ecu/Ecu`). BESTDIS cannot list a file with -1 at header 0x94, 0x7C or 0x84, which
  includes the fixture SGBDs, so the golden listing file holds upstream's five files only.
- **H1, the Zig runner,** arrived as `ediabasd-run` with `listing`, `listing-hashes` and
  `follow` (with `--trace` for `dev/trace-diff.ts`). It is not installed by `zig build`: a
  `core-tests` step lets the default install wait for every test but the runner's CLI tests,
  and `zig build runner` installs it. `run --jobs … --out` (`coverage run`'s flags) needs results
  and orchestration and goes to plan 3.
- **H4.** `flt2a` and `a2fix`'s clamp are covered by fixture jobs run by the real handlers, not
  by entries in `numeric-cases.json`. `numeric-cases.json` gained `errorNames` and `trapBits`.
  `date`'s week of year goes to plan 3 with the `date` opcode. .NET's `{0}` of a double switches
  to exponent form at 1E+17 on dotnet 10, and custom-format rounding is two steps.
- **The quirks P2 names, as found.** Copied, each with a test: the operand check that tests the
  wrong field (`EdiabasNet.cs:340`), `strcmp` setting Zero when strings differ, `strcat`
  counting the terminator, indexed reads seeing stale bytes, `divs` on zero-extended operands,
  and the string capacity edge (`ssize` 1,024, every opcode stopping at 1,023). C#'s 5-bit shift
  mask cannot be observed: every shift handler guards a count at or past the width before it
  shifts. The group map storing the file name as the family (`:5368`) belongs to I7.
- **Bounds EdiabasLib does not have**, as built: the stack holds 65,536 bytes, the program
  counter and every operand stay inside the file, a string register size above `Int32.MaxValue`
  fails the job, and a program holds at most 65,536 units. Each is in `ediabasd/README.md`.
- **The P1 follow-ups for plan 2 are done.** `FILE_PRESENT` records `TRAPPED=0` after an `fopen`
  that succeeds. `vm-agent/EdiabasAgent.Tests/JsonRealTests.cs` checks that `ApiJson.Options`
  writes every `jsonReal` case's text.

### Follow-ups for plan 3

- Raise the pins to all 125 runs and 58,920 steps once the table opcodes are ported, and follow
  `fix_files` past its first `cfgsg`.
- Run-time tables (I1's rest), `date`'s week of year, and `run --jobs … --out` for
  `ediabasd-run`.
- A reference for the jobs of `results11` after `TEST_CFG_FLAGS`: the SGBD closes the trace
  there (`EdiabasNet.cs:3705`), so the steps file holds nothing of them.
- The `<ECU>` substitution in the follower, once `cfgsg` is ported: the follower must write its
  own Ecu folder as the steps file does.
- `Machine.compat_mode` stands in for the `CompatMode` config property: the config opcodes must
  set it.
- `TraceSteps.cs` could record the file an exit job closes, so that the follower need not infer
  it from the run's previous job (task 8's review, Minor 1).
- The follower keeps one shared memory per run, where upstream keeps one per process. No
  reference run reads another run's key.
- Caps EdiabasLib does not have, decided 2026-12-05 (ediabasd/README.md D13 to D15): a string
  register size above 1 MiB fails the job; the shared memory holds at most 1,024 keys and 16 MiB;
  a format width or digit count above 1,024 is null in `formatResult`.
- Changing `fix_core.prg` was a build loop, found in the final review and fixed with the build
  option `-Dfixtures_untested=true`, which the .NET tests pass only under `BIMMER_WRITE_FIXTURES=1`.
- Minor notes the reviews left: `Machine.scratch` is public (passing its bytes back to a setter
  would alias), the flags functions fail without a message, `TestRig` is public in
  `operand.zig`, some handler and follower error paths have no test, and `move`'s two value
  branches repeat five lines. The tests tasks 10 and 11's reviews asked for (a successful
  self-aliasing string operation, mixed-width and indexed second operands) were added after the
  final review.
- (Settled 2026-12-05 by D13, a 1 MiB cap, PR #62; kept here as the review wrote it.) A header's string register size makes every job allocate and clear 16 buffers of up to 2 GiB.
  The cap for it must be decided before the interpreter is reachable from the installed binary
  (final review, Minor 1).
- The test helpers `step`, `rigOf`, `flagsOf` and the register readers are copied across the five
  `ops_*.zig` files and could become methods of `operand.TestRig` (final review, Minor 5).
- A hostile uses list costs one scan of the Ecu folder for each distinct name. The service can list
  the folder once per open and match the names against that list (final review, Minor 6).
- The listing's time grows with the square of a hostile file's job and table counts, though its
  memory stays bounded. For a dev tool that is stated, not fixed (final review, Minor 7).

## Amendments from the plans written ahead (2026-12-05)

Plans 3 to 11 were written in one pass, before plan 3 was built. Plans 1 and 2 each changed
this roadmap while they were being built, and these will too: each plan from 5 on has a
"Depends on" section naming exactly what it assumes of the plans before it, and its first task
checks those lines against what was built. The names the plans share were checked against each
other when they were written: the interface table of `interp/iface.zig` is identical in plans 3
and 4; plan 5's "Names later plans depend on" (the engine name `ediabasd-zig`, the CLI form,
the replay builds and their `replay` and `replayStrict` keys) is what plans 6, 7 and 9 use; and
plan 11's removal follows plan 8's choice that the watch agent stays in `vm-agent/`.

Each plan's own "What this plan changes in the roadmap" section is the full list. What changes
the picture above:

- **CI exists** (`.github/workflows/ci.yml`, 2026-12-05). P11's "there is none" and the P1
  amendment's "the repo has no CI yet" are out of date; plans 9 and 11 add only what is missing
  (a Linux job for the Zig suites, pinned skip counts, the decision K rewrite check, a release
  build from the source archive).
- **The repo is already public**, with releases v0.6.2 to v0.14.0. P11 is the first release
  without the VM backend, not a first publication: a setting that asks for the VM becomes a
  configuration error that names the last VM release (plan 11).
- **P2: corpus a does not prove I6 to I8.** Its trace runs 26 of the 71 host opcodes and no
  interface opcode, and 38 host opcodes have no step-level reference at all. Plan 3 adds one
  for each, with fixture SGBDs for what no corpus reaches.
- **P3, L1** says any concept other than `0x010F` is refused before libkline is asked. That
  contradicts "Other concepts" and decision J: every concept is declared to libkline first, as
  the .NET binding does (plan 4). No KWP2000\* link case existed; plan 4 adds five.
- **Corpus d cannot be byte-identical** as P3 asks: the report carries .NET exception text, and
  an SGBD that sets D-CAN differs by decision J. Plan 4 compares rows.
- **M2's recordings** are 14 files holding 26 sessions (8 files hold more than one), not "8 of
  21"; only trip D's sessions carry what a strict replay needs (plan 4).
- **P4's table lists paths only the VM has** (queue wait, a client that has gone, the BMW-tool
  conflict check, DLL load); they are not ported (plan 5).
- **P5 asks for a warning on a replay build.** Plan 5 goes further: on a replay build the Mac
  server refuses every `ediabas_*` tool unless the data directory and history file are set
  elsewhere, so a rehearsal's reads cannot land in the owner's store.
- **A defect in the reference is not ported.** `NativeEdiabasApi.Dispose` could skip `ENDE`, the
  latch check and the cable close when it ran between the job's end and its worker's exit
  (fixed in the reference by PR #64, `154ebf4`). The Zig service joins the worker first (plan
  5, task 9).
- **P6 gains two steps:** a desk run on the real cable with nothing plugged in, because P1 to P5
  never open a device and the Zig engine's first real open would otherwise be at the car; and a
  .NET voltage read first, because P6 says "voltage logged" and lists no job that reads one
  (plan 6).
- **P7:** the pre-flight cache is stamped with the engine's name, so the switch empties it;
  `EDIABASD_DESCRIBE_PATH` goes with `describeEnginePath`; `dev/update-mac.sh` builds no .NET
  today, so nothing is removed from it (plan 7). As built: "Amendments from plan 7" below.
- **P8: `CAS C_FA_LESEN` is allowed today, but its answer is a packed stream.** BMW's decoder is
  the offline job `FA` `FA_STREAM2STRUCT`, which job policy 7 refuses. Reading the vehicle
  order from the car therefore needs job policy version 8 (the telegram rule is untouched);
  until Ryan approves that, native takes the order from a copied `fa.trc` (plan 8).
- **P9: libkline and the Zig engine already have a Linux arm for every call.** The phase proves
  them on a cable more than it writes them. A root daemon opening the cable on plug
  (ModemManager, brltty) is a hazard the holder check cannot see; it becomes a bench check and a
  trip condition (plan 9).
- **P11 deletes `vm-setup/` and only "`vm-agent/`'s EDIABAS path"**, which would leave the watch
  agent without an installer. Plan 11 removes the EDIABAS path alone and splits
  `EdiabasAgent.Core` between `engine/Core` and the agent, file by file.

### Decisions waiting for Ryan

Each is spelled out in the plan named. None blocks plans 3 and 4. Those Ryan ruled on
2026-12-07 are marked; ["Decisions of 2026-12-07"](#decisions-of-2026-12-07) below says what each
changed.

- **Plan 3:** built. What it leaves for Ryan (README D17 to D34, among them the result caps,
  the four virtual jobs that answer `SYS-0008`, and D32, the SGBD name rule corpus c's five
  differing rows wait on) is listed in
  [m3-results.md, section 27](../../native/m3-results.md#27-for-ryan-what-to-decide).
- **Plan 5:** keep the replay-build store refusal or warn only; what `traceDir` holds on Zig.
- **Plan 6:** the real-cable desk run; the voltage floor of 11.8 V; the at-car tripwire (session
  C runs only if both Zig `IDENT`s match the .NET one call for call). *Open. Trip E is not next
  (2026-12-07).*
- **Plan 7:** rollback as a wrapper script; whether the switch ships under a new version number.
- **Plan 8:** job policy version 8 for the decoder job and its argument cap (*decided
  2026-12-07: yes to both, 400 characters*); traces and recordings returned unmasked with a
  notice (*decided 2026-12-07: yes*); where `vm-watch/` lives at publish (*decided 2026-12-07:
  this repo, outside the release inputs*).
- **Plan 9:** which Linux machine does the bench and reaches the car for trip F (R1);
  refusing two SGBD files that differ only by case (R2) and `systemd-inhibit` as the Linux
  keep-awake (R3), both built as proposed in part A, each removable alone if ruled otherwise;
  x86_64 Linux in the support table as "passes the suites in CI; never on a cable" (R4).
  *Decided 2026-12-07: R1 a Debian aarch64 VM in UTM on the Apple Silicon Mac; R2 to R4 as
  proposed. Dropped 2026-12-11: no bench and no Linux trip, so R1 names a machine that is not
  set up; R2 and R3 stay as built, and R4's wording now covers aarch64 too.*
- **Plan 10:** the nine decisions of the DS2 design, first among them whether telegram bytes
  taken from BMW SGBD files may be committed as reviewed list entries. *Deferred 2026-12-07:
  plan 10 waits until after publish (M4); the design is not approved.*
- **Plan 11:** the version number of the first release without the VM backend; keep or retire
  the .NET reference; where the Homebrew tap lives; everything outward (tags, the release).
  *Everything outward decided 2026-12-07: Claude does it, each step on Ryan's word; the rest
  open.* Added 2026-12-11, open: what the release ships and says for Linux, now that no cable
  is run there (the plan's decision 9).

## Amendments from plan 9 (2026-12-05)

**Plan 9 was dropped on 2026-12-11 (Ryan).** What part A built is on `main` and stays. The bench
(tasks 4 and 5) and the Linux trip (part B) are not run, so every "pending", "waits" and "to
confirm" below now reads "not done": nothing in this project is a result from a cable on Linux.
The section is otherwise as it was written.

Found while writing and building part A of the [Linux plan](../plans/2026-12-05-linux.md) (its
"What this plan changes in the roadmap's P9"). Where the P9 section above says otherwise, these
hold. **Part A is code built, bench pending:** tasks 1 to 3 and 6 to 8 are built and reviewed on
the branch `native/linux`; tasks 4 and 5, the cable on a Linux machine with nothing on its OBD
plug, are Ryan's and have not run, so nothing here is a result from a cable on Linux, a udev
rule, a daemon on a real machine, or the owner's Ecu folder on Linux. A bench run without
`loopback` would count as incomplete against decision G; Ryan ruled on 2026-12-07 that it does
not (there is no bench 12 V supply, so task 4's `loopback` step is written "not run" and trip F's
recording gives the echo times, as trip BC's did for macOS). Trip F (part B) waits on P7.

- **kline's Linux half was written, not missing.** termios2, `TIOCSSERIAL` and the modem ioctls
  (`kline/src/sys/linux.zig`, checked at compile time against the kernel headers Zig ships), the
  USB identity through sysfs, holders through `/proc/<pid>/fd`, `ASYNC_LOW_LATENCY` and the
  `/dev/ttyUSB*` listing were all there. Part A runs kline's suite on Linux; P9's "hardware
  half" is the bench, which proves them on a cable.
- **The latency is read back, not set through sysfs.** `latency_timer` is writable by root only;
  kline asks for 1 ms through `ASYNC_LOW_LATENCY`. On Linux it now reads
  `/sys/class/tty/<name>/device/latency_timer` after the set: the open's latency label (the
  recording's `open` event and `kline_latency`) is `unsupported` when the driver reports another
  value than was asked, and `kline probe` and `loopback` print what the driver reports. The
  event's shape and its three labels are unchanged, and so is macOS, which cannot report the
  value. The read-back has never met a real driver.
- **The Zig engine is compiled and tested on Linux.** `zig build check-linux` in `ediabasd/`
  compiles the tests reached from `src/root.zig` for x86_64 and aarch64 (not the CLI's and the
  dev runner's); `dev/linux-suite.sh` runs the kline, gate and ediabasd suites in a Debian
  container with no network and no device. On Linux aarch64 all three pass, ediabasd with no
  test skipped.
- **Two SGBD names that differ only by letter case are refused** (decision R2, built as
  proposed; ruled as proposed 2026-12-07). `describe` and `describeFile` answer `sgbd_unreadable`, and an
  SGBD whose main file or used file is such a pair fails to open through its own error
  (`Ambiguous` in `interp/container.zig`), rather than one file being picked by directory order
  or a used file being left out. One file is still found whatever the case of its name. What
  EdiabasLib does instead is in `ediabasd/README.md`, D16, checked against the pinned source: it
  asks for the name lower-cased and opens the file of exactly that name if there is one,
  otherwise the first match in the folder's listing (the plan's sentence about it was wrong).
  The tests that need a case-sensitive folder skip on the Mac and run on Linux. The owner's
  folder holds no such pair (1,604 files).
- **The MCP server's default paths follow XDG on Linux**: the audit log
  `$XDG_STATE_HOME/ediabas-bridge/audit.log`, the data folder `$XDG_DATA_HOME/ediabas-bridge` and
  the history file `last-reads.json` in it (`~/.local/state`, `~/.local/share` when the variable
  is not an absolute path, the engine's rule for the XDG variables; unlike the engine, the server
  does not refuse a HOME that is relative or empty). The history file's default does not move with
  `EDIABAS_DATA_DIR`, on either system, as before on the Mac. The macOS defaults are unchanged.
- **Keep-awake on Linux is `systemd-inhibit`** (decision R3, built as proposed and ruled as
  proposed 2026-12-07; it has not run on a real machine): `--what=idle:sleep --mode=block` around
  `/usr/bin/sleep` for the session gap, held and renewed as `caffeinate -i` is on the Mac. A
  keep-awake child that exits with an error by itself is now logged once on both systems, as a
  missing one already was; before, it was dropped and a new one started every 30 s.
- **CI has a Linux job for the Zig suites** (`zig-linux` in `.github/workflows/ci.yml`). It runs
  `dev/linux-suite.sh` on x86_64, so the Zig version and its SHA-256 are pinned in one place, and
  fails if any ediabasd test is skipped. When this was written the branch had not been pushed:
  the job exists and has not run.
- **The root daemon that opens the cable on plug** (ModemManager, brltty) is still from memory;
  it is the bench's check and a condition of trip F. Trip F still runs `IDENT` twice.

What failed on Linux, and why (tasks 1 and 8):

- `health` gave every cable holder's name as `?`: `/proc/<pid>/comm` reports a size of 0, and
  the engine read it as a file of that size. Fixed in `ediabasd/src/health.zig` by reading it as
  a stream (task 1). kline's own `/proc` and sysfs reads were not affected.
- A latch test fails when the suites run as root, which can read a file of mode 0. The engine is
  not meant to run as root; `dev/linux-suite.sh` runs the suites as uid 1000.
- kline's x86_64 test build cannot run under Rosetta on an Apple Silicon Mac (Zig's `translate-c`
  stops with an emulator fault); gate and ediabasd pass there. x86_64 is the CI job's to prove.
- Task 8 found nothing more.

### Open for the Linux machine (tasks 4, 5 and 10)

With plan 9 dropped (2026-12-11) these are not going to be answered by this project; they are
what a Linux user with the cable would meet first.

- Which udev rule gives a login, with a seat or without one, the cable. The machine is decided
  (R1, 2026-12-07): a minimal Debian aarch64 VM in UTM on the Apple Silicon Mac, the cable
  passed through in UTM's USB menu. Both USB 2.0 and USB 3.0 passthrough are to be tried.
- Whether a root daemon opens the cable when it is plugged in.
- Whether the FTDI driver reports 1 ms in `latency_timer` after `ASYNC_LOW_LATENCY`; if not, the
  open's label is `unsupported`.
- The Zig engine against the owner's Ecu folder on a case-sensitive file system (task 5).
- `systemd-inhibit`: that stopping it releases the hold and ends its `sleep` child (`systemd-inhibit
  --list`), what `idle:sleep` holds off, including whether a suspend the user asks for is
  refused, and that `/usr/bin/sleep` is the path (a missing one is now logged, not silent).

## Amendments from plan 8 (2026-12-05)

Found while writing and building parts A to D of the [native replacements plan](../plans/2026-12-05-native-replacements.md)
(its "What this plan changes in the roadmap's P8"; its task 19). Where the P8 section above says
otherwise, these hold. Parts A to D are merged (PRs #66 A, #69 C, #70 B, #71 D); part E's tasks
14 to 16 merged as PR #107 on 2026-12-12 (below). On 2026-12-07 Ryan answered the [design](2026-12-05-native-replacements-design.md)'s
decisions 1 and 2 (yes to job policy version 8, yes to the 400-character cap); part E was built
after plan 7 landed. Decisions 3 (unmasked traces: yes, as built) and 4 (`vm-watch/` stays in this
repo, outside the release inputs) were answered the same day, so the design is approved.

- **The vehicle order from the car needs job policy version 8.** `CAS` `C_FA_LESEN` is allowed,
  but its answer is a packed stream; BMW's decoder, the offline job `FA` `FA_STREAM2STRUCT`, is
  refused by job policy 7. The telegram rule is not involved. Ryan said yes to version 8 on
  2026-12-07; `main` has version 8 since part E merged (PR #107, 2026-12-12).
- **The copied `fa.trc` is the first step, not only the fallback** (part A, PR #66). The key
  `vehicleOrder.file` in `config.local.json` names a copy on the Mac; it gives the native backend
  option modules now, and every answer that uses the order says where it came from
  (`mac-mcp/src/vehicleOrder.ts`).
- **`bridge_logs` is two tools**, `bridge_logs_list` and `bridge_logs_read` (part B, PR #70), and
  both engines' `health` gained three fields, `stateDir`, `traceDir` and `recordDir`, held to one
  file, `dev/golden/health-folders.json`. The Mac reads the files itself
  (`mac-mcp/src/bridgeLogs.ts`; [docs/tools.md](../../tools.md)).
- **`detail` was missing in the .NET engine's front as well**, not only in the Zig engine
  (part C, PR #69). Both fronts accept it now (`engine/ediabasd-net/Front.cs`,
  `ediabasd/src/front.zig`), and `ediabas_find_jobs` searches arguments and results on native.
- **The watch server is its own package with its own copies**, `vm-watch/` (part D, PR #71): the
  five `vm_*` tools, six `GET` paths and no EDIABAS path ([vm-watch/README.md](../../../vm-watch/README.md),
  [safety.md](../../safety.md#native-engine)). The agent in the VM was not changed.

### Part E as built (2026-12-12)

Tasks 14 to 16 merged as PR #107 on 2026-12-12. Task 17, the desk check, was run on 2026-12-12
on both engines, cable unplugged: the decoder sends nothing and its options equal the copied
`fa.trc`'s (the plan has the record). Task 18, one read at the car, was done on 2026-12-13: the
order was read from `CAS` and stored
([m3-results, section 73](../../native/m3-results.md#73-vehicle-order-from-the-car-plan-8-task-18)).
Where the plan's part E says otherwise, these hold (its "Amended as built" list has the detail):

- Job policy 8: the key is `allow.byteArgs`; `FA` is a restricted ECU, so the global jobs no
  longer run on it.
- `vehicleOrder.ecu` (checked, upper-case) turns the capture on; the stored order is a source
  only while it is set. `FA` is never a car module: no car session, no snapshot, not watched.
- A fresh sweep or census reads the order first, after the health check and before the
  battery-voltage gate, once per car session (a narrowing of the spec's "first job of a fresh
  run"), held to the loop's session limit and budget.
- A final-class failure of the read or of its decoder stops the run for good; in `ediabas_job`
  and `ediabas_jobs` a final-class decoder failure is the call's error, not a note.
- On the Zig engine `FA_STREAM2STRUCT` runs on the live path, so the latch and cable-holder
  checks apply. Plan 7 landed first: the Zig engine is the primary desk check (task 17), and
  `vehicleOrder.ecu` is not set until it passes.
- Not built, for later: one shared "guarded car send" for the loop and the order read, and a
  cross-check of the stored order against the copied `fa.trc`.

## Amendments from plan 3 (2026-12-06)

Found while writing and building the [jobs and the outside plan](../plans/2026-12-05-zig-interpreter-jobs-outside.md)
(its "What this plan changes in the roadmap's P2"). Where the P2 section above says otherwise,
these hold. Each is recorded as built. The counts and the findings are in
[m3-results.md, part 4](../../native/m3-results.md#part-4-jobs-and-the-outside).

- **No interface opcode had a step-level reference.** Corpus a's trace runs 26 of the 71 host
  opcodes, and the fixtures trace added 7 file opcodes. That left 38 without a reference: the 23
  interface opcodes, `date time ticks wait etag ergsysi`, and the 9 plugin opcodes. I6's "10
  plugin ops" is 9 host opcodes plus `pcall`, which upstream leaves unimplemented. Plan 3 gave
  35 of the 38 a trace reference, through `tail-jobs.json` and the fixtures `fix_host` and
  `fix_iface` (one job per interface opcode that ends its job), so 165 of the 168 implemented
  opcodes now run under comparison with a .NET trace. The other three, `date`, `time` and
  `ticks`, cannot have one (a golden trace holds no clock value); their reference is
  `numeric-cases.json`, Zig tests on a fixed clock, and `fix_clock`'s record.
- **The capture interface is a second reference interface**, beside offline. It is the "scripted
  fake" I8 asks for. `coverage run` gained `--interface capture` and `--calls FILE`. The calls
  line carries what `CaptureInterface` exposes: the calls, a count of parameter sets, the last
  parameter array, and the last answer-length array. To expose the last of these, the C# class
  (this repo's code) was changed to keep it. The Zig mirror records the same, nothing more.
- **`results11` after `TEST_CFG_FLAGS`** gets its reference from `dev/coverage/tail-jobs.json`:
  its last 21 jobs run on a fresh engine, traced, on offline and on capture. The same list
  resolves the group `cmd_ident`, another SGBD, then the group again. That shows the group map's
  file-name-as-family quirk (`EdiabasNet.cs:5368`), which corpus a cannot.
- **The clock opcodes have no golden trace.** `date`'s arithmetic is held by `numeric-cases.json`
  (.NET's week of the year: 2007-12-31 is week 53). All three opcodes are held by Zig tests on a
  fixed clock. `fix_clock` is recorded with its values `<volatile>` and left out of the trace
  files, through a new job-list key, `trace`.
- **Orchestration is proven by the steps file's `job` and `end` lines.** The follower's second
  mode (`followJobs`, `ediabasd-run follow --jobs`) lets the engine decide which jobs run. Corpus
  a's 424 job lines (176 own, 128 init, 119 exit, 1 ident) and 423 end lines match. A steps
  file's `exit` line now names the file the `ENDE` closes.
- **Corpus c has result sets.** `census concepts --rows` and `ediabasd-run init-census` write one
  row format (with no .NET exception text) for every `.prg`. On the owner's folder, 1,246 of
  1,251 rows are identical. The other 5 are files whose names the engine's SGBD name rule refuses
  (a hyphen, a space, parentheses; README D32). The P2 pass line's "c identical for every file"
  waits on Ryan's ruling there.
- **Three virtual jobs are ported** (`_JOBS`, `_JOBCOMMENTS`, `_VERSIONINFO`). The other four
  answer `SYS-0008` without running `INITIALISIERUNG` (decision D; README D29).
- **Bounds and differences EdiabasLib does not have**, each numbered in `ediabasd/README.md` and
  proposed to Ryan, none confirmed:
  - D17, D18: the result caps.
  - D19: the config cap.
  - D20: `tabsetex`'s names.
  - D21: a wait of at most 60 s.
  - D22: user files, under decision C.
  - D23: the capture call cap.
  - D24: the one Ecu folder.
  - D25: `step_limit`.
  - D26: a failed open leaves nothing open.
  - D27: a cancelled base-file job or `ENDE` ends cancelled.
  - D28: one folder listing per open.
  - D29: the virtual jobs.
  - D30: a variant's name.
  - D31: no SGBD through a symbolic link.
  - D32: the SGBD name rule a caller's name follows (numbered in task 15's fix round).
- **One shared memory per process**, as upstream keeps it, in the runner and the follower. It is
  emptied when the last engine is disposed, as upstream's is. Corpus c found that.
- **`ediabasd-run run`** writes `coverage run`'s records. Corpus a gives 217 of 217
  byte-identical, the tail 24 of 24 on each interface, the fixtures 50 of 51 (`FILE_OUTSIDE`,
  decision C). Both calls files are byte-identical.
- **The follow-ups for plan 3 above are done**, but one. Done:
  - the pins raised to 125 runs and 58,920 steps, and `fix_files` followed to its end;
  - run-time tables, `date`, and `run --jobs … --out`;
  - `<ECU>`, `CompatMode`, and the file the exit job closes;
  - one shared memory per process, and one folder listing per open (D28);
  - `Machine.scratch` no longer aliases, the flags functions fail with a message, and the test
    helpers are methods of `operand.TestRig`.

  The listing's time on a hostile file stays stated, not fixed. The string-register-cap item
  stays as it stands, marked settled.
- **The installed `ediabasd` is unchanged.** `job` and `jobs` answer `no_interpreter`, and
  nothing under `src/interp/` or `src/dev/` imports the cable layer.

### Follow-ups for plan 4

- The live interface implements `interp/iface.zig`'s table unchanged.
- Every slice passed into an interface member is valid only during the call. An implementation
  that keeps one copies it (ruling R-seamlife).
- `error.Canceled` from the cable layer is the job being cancelled, never a cable failure (ruling
  R-cancelcable). A cancelled job calls `transmitCancel(true)`, which on the cable stops a
  transmission in flight (ruling R-canceltx).
- `ediabasd-run run --interface replay` is refused (exit 2) until plan 4 brings the cable.
- `Props.retryComm` is there for `CommRepeats` (`EdInterfaceObd.cs:3653`).
- Failure messages are still not compared: an `end failed` line has no message, and a failed
  job's record is SYS-0000 on both sides.
- `interp/iface.zig`'s file comment states the contract the cable implements beyond the
  signatures (the final fix wave): the sizes a member may be handed (a request up to a whole
  1 MiB string register, a parameter array up to 1,048,576 elements, an answer-length array up
  to 524,288) and that it bounds its own telegram; what a member returns after a masked
  SetError; that neither fake keeps CommRepeats, so the cable keeps it for its own retries; and
  that the owner disconnects the interface after `Engine.close`, never before.
- The store paths of `xsend`, `xraw`, `xrequf`, `xgetport`, `xloopt`, `xkeyb`/`xstate` with an
  answer and `xbatt`/`xignit` without a voltage are held only by Zig `Script` tests: the first
  live reference should store an answer for each.
- D34: no simulation file (`<SimulationPath>/<sgbd>.sim`) is loaded at an open or unloaded at a
  close. If Ryan rejects it, the table gains the two members here.

### Follow-ups for plan 5

- The result caps (D17, D18) and every other difference D17 to D34 await Ryan.
- The structure test "R-nointerp" (`ediabasd/src/root.zig`) fails on any reference to the
  interpreter, the dev runner (`dev/`, `.dev`) or the module's test helpers (`.testing`, a
  `testing/` import other than `ecu.zig` and `sgbd_builder.zig`) from a file outside `interp/`,
  `dev/`, `testing/` and `root.zig`, and holds those two helpers to the same. The job service
  widens its allow-list (`interp_allowed`) on purpose, in the commit that gives the installed
  binary `job`, and names there which files may reach the interpreter.
- Cancel:
  - The engine's cancel is a flag checked before each instruction, and it does not end a wait.
  - An `std.Io` cancel does end `clock.System.sleep` early.
  - Plan 5 decides whether `clock.System.sleep` sleeps in slices, so that a job's timeout can end
    a wait (one wait is at most 60 s, D21).
- A job's `cfgis EcuPath` can leave the engine unable to open SGBDs until EcuPath is set back
  (ruling R-cfgisecupath: it fails closed). The job service must not let a job's config change
  outlive the request: set the folder back, or give each request a fresh config.
- `SharedMemory.attach` and `detach` need one lock (with `set` and `get`) if engines are made on
  more than one thread. An engine kept alive keeps the memory.
- `JobSink` callbacks must not call back into the engine: a callback that does could reset SGBD
  memory an outer call holds (`JobSink`'s doc says so since the final fix wave).
- `Options.ecu_path` (the folder D24 compares) and the loader's and user files' folder handles
  (what is read) are separate inputs; the service keeps them naming one folder, as the dev
  runner does.
- A job's results are valid until the next job begins on the same host (ruling R-resultlife). The
  service copies what it keeps. `Engine.resultSets()` gives them, and `JobResult` keeps its shape.
- Failure messages are still not compared.
- For Ryan: D31 and the readers that still follow links. The engine loads no SGBD through a
  symbolic link, but `describe` and `ecus` in the installed binary (`src/describe.zig`,
  `ecu_folder.zig`'s `list` and `readSgbd`) still read a link to a file.

## Amendments from plan 4 (2026-12-06)

Found while writing and building the [BMW-FAST link plan](../plans/2026-12-05-zig-bmw-fast-link.md)
(its "What this plan changes in the roadmap's P3"). Where the P3 section above says otherwise,
these hold. Each is recorded as built. The counts and the findings are in
[m3-results.md, part 5](../../native/m3-results.md#part-5-the-bmw-fast-link).

### What this plan changes in the roadmap's P3

- **L1's last sentence was wrong, and is corrected in the table above.** It said any concept
  other than `0x010F` is refused before libkline is asked, which contradicted "Other concepts"
  and decision J. As built (`ediabasd/src/link/params.zig`, `obd.zig`): every parameter block is
  declared to libkline first, as `KlineInterface.cs:27` does, then parsed. `0x010F` (BMW-FAST) and
  `0x010D` (KWP2000\*) have a transport. Every other concept answers what EdiabasLib answers on
  this cable, held block by block by `dev/golden/concept-cases.json` (42 blocks): `0x0000`,
  `0x010B` and any concept it does not name `IFH-0014`, `0x0001` to `0x0003` `IFH-0006`, and DS1,
  DS2 and `0x010C` `IFH-0041`. The gate refuses and latches every one of these concepts when it is
  declared; DS1, DS2 and `0x010C` are the three whose own checks pass. D-CAN (`0x0110`) answers
  `IFH-0014` at every block length, with nothing sent and no latch (decision J; README D41):
  upstream runs the BMW-FAST transact for it, at 115200 baud with its timeouts at indices 7 to 10,
  so taking it on would be a parameter-table branch, not a new transport. What follows a
  refused DS1, DS2 or `0x010C` block in the same job differs from upstream, with nothing on the
  wire (README D42).
- **`xsetpar`'s element width is plan 3's** (`ops_iface.commParams`). L1 starts at the parsed
  block, and a block of more than 1,024 elements is refused (README D40).
- **KWP2000\* has link cases.** `dev/golden/link-cases.json` gained 5, hand-written and answered
  by the .NET engine, and 3 BMW-FAST cases in the final fix wave (checksum flags 0 and 2, a refused
  block after a block): 28 in all. Upstream reads a KWP2000\* block one element past the length it
  checks (`EdInterfaceObd.cs:775` checks 7, `:795` reads index 7): a block of exactly 7 fails the
  job with .NET's own exception, whatever its trap mask. Copied, with a test named for it.
- **The interface opcodes have a step-level reference on the live interface**: the .NET engine's
  traces of the tail and the fixtures on an empty replay (`trace-tail-replay.txt.gz`,
  `trace-fixtures-replay.txt.gz`), with a replay-only fixtures job list so that each of the 23
  interface opcodes runs on a connected interface before the gate's first refusal.
- **L4: one transmit makes at most 256 attempts** (README D44). Upstream's retry loop has no end
  from `0x7FFFFFFF` repeats. **L3: a BMW-FAST request whose header fills the 0x800 send buffer**
  fails the job, where upstream's comm thread throws uncaught and ends the .NET process (README
  D43).
- **M2's recordings, as counted on disk:** 26 sessions in 14 files (trip B 2, C 20, D 4), all made
  before libkline's recording format 2. Only trip D's receives carry `want`. B and C (and D) are
  replayed through recordings the .NET engine derived from them (`--record`), on which both
  engines' 26 records are identical. Trip D was also replayed strictly as recorded: 3 of its 4
  sessions go as recorded in both engines; the fourth reads DSR, which its recording predates.
- **`coverage run` and `ediabasd-run run` take a recording per run** (`--replay-dir`,
  `--strict-replay-dir`; `--record` writes `DIR/R.jsonl` per run), and `telegrams split` splits a
  recording by session. A lenient replay that mismatched is a warning, which says that the
  recording written lacks the mismatched send and every later send of the session and must not be
  replayed strictly. `dev/m2-corpus.ts` builds corpus e's job lists and sessions.
- **Corpus d is compared by rows**, not byte for byte: `gate-screen --rows FILE` and `ediabasd-run
  gate-screen` write one row format (no .NET exception text). On the owner's folder: 948 rows on
  each side under job policy 7 (not the 908 jobs of the version 5 screen), the same outcome on
  every row, one row differing in its error: the D-CAN class, listed for Ryan under `~/m3/d`.
- **The link is handed its session by an opener.** The only opener is
  `ediabasd/src/testing/replay.zig`'s, which opens a regular file only (README D45). The D1
  structure test is narrowed to "only `src/link/` and `src/testing/replay.zig` name the parts of
  libkline that open the cable", not removed, with tests beside it: no source file names the device
  open, the replay open is named in one file, `link/` names only a stated list of libkline's names
  and no reflection, the installed front reaches nothing of `link/`, and symbol checks on the
  installed binary, the dev runner and every test binary. The installed `ediabasd` is unchanged:
  `job` and `jobs` answer `no_interpreter`.
- **Synchronous, as P3 says**: no comm thread. NR21 and NR23 are ported, though no case reaches
  them (their parameters are 0 for BMW-FAST).
- **The P3 pass line:** corpus a on an empty replay 217 of 217, byte-identical; corpus d 947 of
  948 rows identical, the other the D-CAN difference decision J plans; corpus e 26 of 26 on the
  derived recordings, the KWP2000\* attempt's session among them, though that session's job is
  the one of the 26 that failed, in both engines, so no KWP2000\* exchange that succeeded was
  replayed; corpus f, the 28 link cases and 42 concept cases on strict replay, the tail and the
  fixtures on an empty replay. Decision J (D-CAN) is still proposed, so corpus d's one row waits
  on Ryan.
- **The follow-ups for plan 4 above are done**, but where said. The live interface implements
  the interface table unchanged and copies what it keeps; a cancel from the cable is
  `error.Canceled`; `transmit_cancel` reaches the session; `run --interface replay` runs;
  `Props.retryComm` is read at each transmit; with D40 the contract on sizes holds as written.
  Still open: failure messages are not compared; no step-level reference stores an answer from the
  live interface (the link cases hold `xsend`'s answer, the state bytes and the voltages through
  the interface table, and corpus e holds real answers at the result level); D34 awaits Ryan.
- **New differences, each numbered in `ediabasd/README.md` and proposed to Ryan, none
  confirmed:** D40 (1,024 parameter elements), D41 (D-CAN), D42 (after a refused concept with no
  transport), D43 (a request the send buffer cannot hold), D44 (256 attempts), D45 (the opener
  opens a regular file only), D46 (a job name the SGBD reader refuses), D47 (the dev runner's
  departures from `coverage run`) and, from the final review, D48 (4,096 response-pending answers
  per transmit). D35 to D39 are unused.

### Follow-ups for plan 5, from plan 4

- **The device opener is the one place** the latch write, the gate identity check and the holder
  check go. It lives outside `src/link/`, which must still not name the device open: the link is
  handed its session through `Opener`, as the replay opener hands it now. The structure tests'
  needles and the symbol checks must then admit exactly that file.
- **`Live.clearReason` before each job**, as the .NET service does (`NativeEdiabasApi.cs:302`); it
  also forgets `firstSent`. The dev runner does it today.
- **`Live.refusal` is what `frame_refused` is built from**, and `Live.firstSent` gives the first
  telegram handed to the send, a refused one too.
- **A wait or a receive in progress is cancelled through `transmit_cancel`**: a blocked receive
  on a device is interrupted only by `transmit_cancel(true)` from another thread (ruling P4-F2),
  and that call needs the lock in the next bullet first: as built, the link is not safe for it.
  The link looks at the job's `std.Io` cancel before each cable call, each repeat and each slice
  of the regeneration wait, so the job's timeout must cancel through `std.Io`: the regeneration
  wait can be up to `int.MaxValue` ms, and a silent module takes about 49 attempts a minute at a
  TimeoutStd of 1,200 ms (task 6's review), so 256 attempts take about five minutes.
- **Threading: the link has no lock.** `Obd.transmitCancel` reads the session pointer that
  `Obd.disconnect` (from `xhangup`, `close`, or a connect whose declaration is refused) sets to
  null before the opener frees the session; a `transmit_cancel` from another thread can then use a
  freed session. Either guard the pointer as the binding's `_handleLock` guards `_handle`
  (`KlineTransport.cs:142-148`, `:255`, `:266-288`: connect, disconnect, cancel), which is plan 5's
  (P5-R26), or call `kline.Session.cancel` on a session the cancelling thread holds itself, never
  through `Obd` while `disconnect` can run. `link/live.zig` and `link/obd.zig` say so.
- **A job's cancel does not reach a receive in progress** (final review A1, Minor 4). The link
  looks at the `std.Io` cancel before each cable call, not during one, so a receive waits out its
  SGBD-given timeout (TimeoutStd, TimeoutNr78 or TimeoutTelEnd plus 20 ms: up to about 24.8 days).
  The job's timeout must also call `transmit_cancel(true)`, as EdiabasNet's abort does in the .NET
  engine.
- **The request's lifecycle, for whoever makes a `Live`** (task 8's review):
  - no `Live` at all while the refusal latch file is set (the .NET service's rule);
  - the `Live` is kept in stable storage: it must not move after `interface()`;
  - the opener and its context outlive `close`, and nothing but the `Live` hands a session back
    to the opener;
  - `lastReason` and `refusal` are read after ENDE, for the latch file (both survive `close`);
  - `close` once, from a `defer` that covers every path out;
  - a counting-opener test over a whole request (INIT, two jobs, ENDE, close; and a request whose
    job fails or is cancelled) showing opens equal closes.
- **libkline's recording load has no size bound** (final review A2, Minor 6): it reads the whole
  file and keeps every line's parsed tree, several times the file's size, and every connect that
  finds no session reads and parses it again. And libkline records a block's parameter list
  through a 1,024-byte buffer, so a block of roughly 90 to 1,024 elements is recorded cut (A2,
  Minor 3; README D40). Both are `kline/src` changes, which plan 4 did not make.
- **The .NET binding's replay open takes any path** (`KlineTransport`, under every .NET tool):
  `coverage run` now refuses a recording that is not a regular file before handing it over (the
  final fix wave), and the TS readers (`m2-corpus.ts`, `telegrams split`) do not check. A check in
  the shared binding, or in libkline's own recording open, would cover every caller.
- **Whether libkline should write one recording file per session** instead of one per second in
  which a session opened, which `telegrams split` and `m2-corpus.ts` work around. It is a
  device-path change (`kline/src`), which this plan did not make.
- **One `Live` per request, closed after `Engine.close`, never before and never skipped**
  (ruling P4-R11 c): `NativeEdiabasApi` makes one `KlineInterface` per request, and the persistent
  send buffer's stale bytes match upstream only with that lifetime.
- **What the structure tests cannot see**: a raw OS open of a device node; a call a release build
  inlines away (the symbol checks read Debug builds); the window between the opener's file-kind
  check and its open. The device opener needs its own test for each. libkline's own recording open
  has no regular-file check (`kline/src/recording.zig`); for Ryan.
- **R-nointerp's rule (e)** refuses an import path with a `..` segment from any installed file,
  so an installed file in a subfolder importing a sibling of `src/` is refused: the job service
  widens the rule on purpose, as it widens `interp_allowed`.
- **The link keeps the gate's refusal for the interface's life**, one request (P4-F3). The latch
  file that stops later requests, which the .NET engine writes today, is plan 5's to write.
- **For P10 (DS2), or any change to the gate's rule:** the link takes DS1, DS2 and `0x010C` as
  always refused by the gate. If the rule ever let one through, the setter would record an I/O
  failure where upstream sets that concept's line (task 4's report); that path needs a transport
  first.
- For Ryan: README D40 to D48 and decision J (corpus d's D-CAN row, listed under `~/m3/d`).

## Amendments from plan 5 (2026-12-07)

Found while writing and building tasks 1 to 13 of the [job-service plan](../plans/2026-12-05-zig-job-service.md),
merged as PR #76 (its "What this plan changes in the roadmap" and "Amended by rulings"). Where the
P4 and P5 sections above say otherwise, these hold. **What is built:** the job service
(`ediabasd/src/service/`), the latch's writes, the variant cache, `job` and `jobs` in the front,
the stdio and CLI fronts, the two replay builds and `engine-diff`'s `jobs` and `screen`. **What
is not:** task 14 (the screen over every job of the owner's files) and task 15, the device opener
(`ediabasd/src/service/device.zig`), held until after the supervised trip (PROG-R1). Until task
15 the installed Zig binary is given no cable and answers `job` and `jobs` with
`no_interpreter`; the job service runs only in the tests and in `ediabasd-replay`. The counts are
for [m3-results.md](../../native/m3-results.md) part 6 (task 20).

### What plan 5 changes in the roadmap, as built

- **P4's table lists paths only the VM has.** A native request never meets the queue wait, a
  client that has gone, the BMW-tool conflict check or a DLL that fails to load; none is ported
  (`ediabasd/src/service/service.zig`'s doc comment lists each statement left out). `not_run` has
  two reasons natively: an earlier job that did not stop, and the request's time budget.
- **The gate's identity is fixed when the engine is built.** `kline/` is a linked module, so
  "could not be asked" cannot happen; `gate_mismatch` still fires when the `policy/telegrams.json`
  built into `ediabasd` is not the one built into its libkline (`ediabasd/src/front.zig`).
- **The Zig screen reads the file, but a group still needs the car.** For a group with no cached
  variant the engine runner resolves it at the car first (the same `IDENTIFIKATION`, under the
  job's timeout), stores it, and the screen reads the variant's file. Before the read the
  service evaluates `_JOBCOMMENTS` and `_ARGUMENTS` under the policy, as the reference does. A
  job whose description the two readings read differently is refused, pinned or not (D61,
  P5-R41, P5-R44): task 14 counts them on the owner's files.
- **`_ARGUMENTS`, `_RESULTS`, `_TABLES` and `_TABLE` as a client's `job`** answer `SYS-0008`
  (D29). The Mac server sends none of them. Ryan decides in task 20 whether it stays.
- **H7 is two golden files.** `dev/golden/service-cases.json` (10 shaping cases and 47 others,
  a scripted engine and a fixed clock on both sides) and `dev/golden/job-cases.json` (60 cases,
  the .NET engine's whole front on fixture SGBDs and hand-written recordings). Who writes and who
  reads each: [dev/golden/README.md](../../../dev/golden/README.md).
- **Every request case is used twice**: its body by the parser (`request-cases.json`, 157
  cases), and spliced into a stdio line (`stdio-cases.json`), which the Zig stdio front answers as
  the .NET one does but for the differences D60, D63 and D64.
- **The replay source is a config key only the dev binaries read**, `"replay"` and
  `"replayStrict"`. Both installed engines refuse them as unknown keys (exit 78). Plan 6's A3 as
  written.
- **The .NET engine has three seams for its replay build** (`NativeConfig.Load`'s extra keys,
  `Cli.Run`'s host factory, `EdiabasdHost`'s cable health); `Program.Main` passes none
  ([engine/README.md](../../../engine/README.md#the-replay-builds-three-seams)).
- **"First telegrams" for the sweep's and the census's lists do not exist at the service level**:
  an empty lenient replay records no send. Their first frames are corpus d's rows; P5 compares
  those rows and the service's answers through `engine-diff` (desk-gate task 17).
- **The sweep and the census may not walk their lists on an empty replay** (both stop at a low
  voltage reading); through the MCP server each is called once on each engine (desk-gate task 18).
- **Plans 3 and 4 gained four members**: `interp.engine.Engine.sgbdName`, and
  `link.live.Live.onRefused`, `cancel` and `latency`.
- **The write-up is part 6 of `docs/native/m3-results.md`**, not "part 2" as P5 says.
- **A replay build's reads do not reach the owner's store.** On native the Mac server refuses
  every `ediabas_*` tool on a replay build unless `EDIABAS_DATA_DIR`, `EDIABAS_HISTORY_FILE` and
  `EDIABAS_AUDIT_LOG` are all set and `capturesDir` is inside the data folder (P5-R21 b: three
  variables, where some plans still name two); P5 asked only for a warning, which it also gives.
- **The reference's dispose defect is not ported**: in Zig a job has finished only when its
  worker has been joined (`ediabasd/src/service/engine_runner.zig`).
- **D4 to D7 are stated as the Zig engine's rules** in [docs/api.md](../../api.md#ediabasd-stdio-native-engine),
  "The Zig engine", beside what its `job` does differently, as P4 asked. `docs/api.md`,
  `docs/safety.md` and the READMEs name both engines and the file that enforces each rule in each
  (desk-gate task 19).

### Names later plans depend on, as built

| What | Value |
|---|---|
| Engine name in `health` | `ediabasd-zig`, from the installed binary and from its replay build |
| Installed binary | `ediabasd/zig-out/bin/ediabasd`, built by `(cd ediabasd && zig build -Doptimize=ReleaseSafe)`; runs no job until task 15 |
| CLI | `ediabasd job ECU JOB [--args A] [--results R] [--timeout N] [--config PATH]`; exit 0 ok, 1 error response, 2 usage, 3 stuck, 78 config error. Today only the replay build has `job`; the installed binary answers it as a usage error |
| Config keys | `ecuPath`, `port`, `jobTimeoutSeconds`, `maxJobTimeoutSeconds`, `reviewedJobs`, `traceDir`, `recordDir`, `latencyMs`: unchanged, strict JSON |
| State directory | `latch.json`, `variants.json`, `audit.log`, shared with the .NET engine; audit origin `zig-stdio` or `zig-cli` (a replay build: `replay-` before it) |
| Zig replay build | `ediabasd/zig-out/dev/ediabasd-replay`, built by `(cd ediabasd && zig build replay)`; never installed by the default step |
| .NET replay build | `dev/ediabasd-replay/bin/Release/net10.0/ediabasd-replay`, built by `dotnet build -c Release dev/ediabasd-replay` |
| Replay config keys (replay builds only) | `"replay"` (a recording file, or a folder with one recording per open in name order; required), `"replayStrict": true` (optional); `XDG_STATE_HOME` must name a state folder of the build's own |
| A replay build's `health` | the installed engine's `engine` name, `"cable": { "state": "replay", "port": <the source>, "latency": null, "holders": [] }` |
| The Mac server's line in `bridge_health` | starts `WARNING: this engine is a replay build` (`REPLAY_WARNING`, `mac-mcp/src/format.ts`); every `ediabas_*` answer from it then carries `REPLAY BUILD: …` |
| `health` keys | unchanged by plan 5, `stateDir`, `traceDir` and `recordDir` (plan 8) included, from both replay builds too |

### Follow-ups

- For tasks 14 to 20 and for Ryan: [plan 5, "Follow-ups for tasks 14 to 20"](../plans/2026-12-05-zig-job-service.md#follow-ups-for-tasks-14-to-20).
  In short: task 14 tallies the jobs `sgbd.zig` flags and decides D61's fuller fix; task 15
  writes the `_JOBCOMMENTS`-after-a-trap difference and closes the device under `handle_lock`;
  task 18 matches `REPLAY_WARNING` at line start; task 20 adds the audit line for an `ENDE`
  refusal and takes Ryan's decisions on D60 to D68.
- For plans 6 to 11, what each assumed and what plan 5 gives: [plan 5, "For the plans that follow"](../plans/2026-12-05-zig-job-service.md#for-the-plans-that-follow).
  Two lines there need reading with this section: plan 6's A2 ("the installed Zig engine runs
  jobs on a real device") holds only once task 15 is built, and plan 11's
  `grep -c no_interpreter ediabasd/src/front.zig` is 0 only after task 15. Plan 7's references
  to `main.zig`'s `run` need re-reading (`run` moved to `ediabasd/src/cli.zig`),
  and its step that deletes `docs/safety.md`'s "The describe engine (opt-in)" leaves the new
  paragraph "The Zig engine" beside it.
- For task 15: when `service/device.zig` lands, these turn false and change in the same commit,
  beyond step 4's README and `docs/api.md` D1 bullet: `docs/safety.md` rule 4's and rule 7's
  Zig cells, the paragraph "The Zig engine" (it says the Zig engine cannot open the device), and
  the describe-engine paragraph if plan 7 has not yet removed it.

## Amendments from plan 7 (2026-12-05)

Found while writing and building the [switch-over plan](../plans/2026-12-05-zig-switch-over.md)
(its "What this plan changes in the roadmap's P7"). Where the P7 section above says otherwise,
these hold. Each is recorded as built. Task 5 (the scripts) merged as PR #80; tasks 1 to 4, 6
and 7 were built on branch `native/zig-7-switch-over` and held until trip E had passed and the
device opener (plan 5 task 15) had merged: before the opener the installed Zig `ediabasd`
answered every `job` and `jobs` with `no_interpreter`, so a merge would have left every car read
on the default config refused (rulings P7-R2, P7-R3). Trip E passed on 2026-12-11 (Ryan's
verdict; "Amendments from plan 6" above), the opener merged as PR #98, and this branch as PR #83,
the same day. Task 8 (the owner's desk check) follows the merge.

- **`dev/update-mac.sh` built no .NET, so nothing was taken out of it.** It gained the two Zig
  builds: `kline/`, then `ediabasd/`, each `zig build -Doptimize=ReleaseSafe`, before the Mac
  server, so a failed engine build never leaves a new server beside an old engine. Flags
  `--no-pull`, `--no-engine` (a VM-only setup, no Zig needed) and `--engine-only`; it stops unless
  `zig version` is 0.16.0 (PR #80, tested by `dev/test/update-mac.test.ts` against a stub `zig`).
  The .NET build left the install path in `docs/development.md`.
- **`table` and the sends lines on native share the VM's path.** `ediabas_describe` takes the
  file path (`describeFileJobs`, `describeFileJob`, `describeFileTable`) on both backends; the
  answer's source line says the engine on this Mac read the file. `fromFile: false` on native
  asks the engine's `describe`, and a group file asked for by the default path falls back to it
  by itself, with a line saying so (`mac-mcp/src/server.ts`; `isGroupFile` in
  `mac-mcp/src/errors.ts`). `ediabas_fault_text`'s section heads on native say the file was read
  by the engine on this Mac.
- **The rollback is one key naming `dev/reference-engine.sh`** (PR #80). It sets `DOTNET_ROOT`
  (its own value if set, else Homebrew's dotnet@10) and execs the .NET Release build; unbuilt, it
  exits 78 with the build command. `DOTNET_ROOT` left the child's environment list
  (`CHILD_ENV_KEYS`), and the server passes the engine none. `NativeClientOptions.env` stays, for
  `dev/car-compare.ts`, which runs the .NET engine itself (ruling P7-R7).
- **`EDIABASD_DESCRIBE_PATH` went with `describeEnginePath`**, and the second engine's route,
  health lines, warnings and `mac-mcp/src/splitBackend.ts` with them (task 1).
- **The retired keys have their own warning.** `dotnetRoot` and `describeEnginePath` in
  `config.local.json` give `{file}: {key} is no longer used: {why}. Remove the key.`
  (`RETIRED_KEYS` in `mac-mcp/src/config.ts`), whatever their value, and the server starts;
  `EDIABASD_DESCRIBE_PATH` gives its own warning. `dev/serve.py` skips the two keys
  (`RETIRED_KEYS` there, held to the server's by `dev/test_serve.py`). `ediabasdPath`'s default is
  `ediabasd/zig-out/bin/ediabasd`.
- **`bridge_health` names an engine that is not the default** in a `Note:` line (information, not
  a `WARNING`), and warns when the Zig engine's version is not the Mac server's (`format.ts`).
  Every engine error that used to say "rebuild ediabasd" now names `dev/update-mac.sh`
  (`engine_unavailable`'s hint, `no_interpreter`, `policy_mismatch`, `gate_mismatch`,
  `telegram_check_unavailable`, the `bridge_logs_*` no-folders text, the frame-gate and policy
  warnings, and `ediabas_find_jobs`'s `results not searched`).
- **`dev/preflight-check.ts` serves the native backend** (`openBackend`): it asks the engine
  only `health` and `describeFile`, opens no cable, and stamps the cache as the server does
  (`nativeHealthStamp` in `mac-mcp/src/preflight.ts`), so a change of engine empties it.
- **`engineError` keeps the engine's `details`**, as `agentError` does, so the group-file
  fallback and `ediabas_fault_text` see `group_file` on native.

### Follow-ups for plans 8, 9 and 11

- Plan 8: part E (the vehicle order from the car, job policy version 8), built after this plan
  landed (tasks 14 to 16, 2026-12-12, "Part E as built" above). `describeFile`'s `detail` (PR #69) and the `fa.trc` wording (PR #66) are already done.
  `ediabas_find_jobs`'s `results not searched` text was moved to `dev/update-mac.sh` here (task 7).
- Plan 11: `dev/serve.py`'s `NATIVE_KEYS` and `RETIRED_KEYS`, the `backend` key, `release.sh`
  (it still knows only the VM agent), and whether `dev/update-mac.sh` survives the Homebrew tap.
- Plan 9: the `~/Library` paths and the script's name (`update-mac.sh`) on Linux.
- The device opener's PR (plan 5 task 15): `docs/safety.md`'s `no_interpreter` and "not yet
  built" sentences, which this plan left in place.

## Decisions of 2026-12-07

Ryan's answers of 2026-12-07. Each is also marked where its plan or design keeps its decisions;
the plans are not rewritten.

- **Native is the default backend** (PR #49, merged): the .NET native engine is used when no
  backend is configured, and `vm` stays selectable. The status table above already says so.
- **Trip E is not next.** More desk work comes first. Task 15 of plan 5 (the device opener,
  `ediabasd/src/service/device.zig`) and plan 7's switch to the Zig engine as the default stay
  held until trip E has passed.
- **Spike #50, step 2** (one fault clear traced at the car,
  [write-classes spike, section 6](../../spikes/2026-12-05-write-classes.md#6-step-2-at-the-car-by-the-owner-not-done))
  is a separate later session, not part of trip E.
- **Plan 8, part E: yes** to job policy version 8 (`FA` `FA_STREAM2STRUCT` allowed, design
  decision 1) and **yes** to the 400-character byte-argument cap (decision 2). Part E is built
  after plan 7 lands (as it was: tasks 14 to 16 on 2026-12-12). Decision 3: **yes**, traces and recordings unmasked with the notice, as built
  in #70. Decision 4: `vm-watch/` stays **in this repo**, outside the release inputs. With all four
  answered, the design is approved.
- **Plan 9:** R1 is a minimal Debian aarch64 VM in UTM on the Apple Silicon Mac, the cable passed
  through with UTM's USB passthrough; the support table says "Debian aarch64 in a UTM VM on Apple
  Silicon". R2 to R4 are accepted as proposed (R2 and R3 were built so in part A). On the bench: there is no
  12 V supply, so task 4's `loopback` step is written "not run" and trip F gives the echo times;
  USB 2.0 and USB 3.0 passthrough are both to be tried.
- **Plan 10 (DS2)** is deferred until after publish (M4). Its design is not approved.
- **Plan 11's outward steps** (the tags, the release, the Homebrew formula, the public tree) are
  done by Claude, each on Ryan's word.
- **The desk gate:** the rows of task 16 step 7 and task 18 step 6 that differ from the plan as
  written are accepted as limits of the replay method; the two engines answer identically there.
  Task 20 writes the results up in `docs/native/m3-results.md` part 6.

## Decisions of 2026-12-11

- **Plan 9 (Linux) is dropped** (Ryan). Not run, and no longer planned: the bench with the cable
  on a Linux machine (tasks 4 and 5) and part B, the trip at the car from Linux (tasks 10 to
  12). The Debian VM of R1 was never set up.
- **What stays** is what part A put on `main` with PR #68: kline's and the engine's Linux
  branches, the refusal of two SGBD files that differ only by case, the latency read-back, the
  MCP server's XDG paths, `systemd-inhibit` as the keep-awake, `dev/linux-suite.sh` and the
  `zig-linux` CI job. None of it is removed, and CI goes on running it.
- **Goal 4 changes** from "Linux works with the same cable" to "Linux builds and passes the
  suites". Decision G (a bench and one `IDENT` at the car as the Linux proof at publish) is
  withdrawn. Linux is, for both architectures, what R4 said of x86_64: it passes the suites in a
  container and in CI and has never been on a cable. The udev rule, a root daemon that opens
  the cable on plug, the driver's latency read-back and `systemd-inhibit`'s behaviour stay
  untried on a real machine.
- **Plan 11 (publish) no longer waits for a Linux trip.** Its "Depends on" row for plan 9, its
  install step and its support table are amended to match. One thing is left open there for
  Ryan (its decision 9): whether the release still carries Linux tarballs and a Linux install
  section when no cable has run on Linux.
- **"Trip F" now names one trip**: plan 12's, on the Mac
  ([trip-f](../plans/2026-12-11-trip-f.md)). Its open point 1 is closed.

## Decisions of 2026-12-14

Ryan's, on plan 11's open decisions, each as recommended to him
([m4-results.md](../../native/m4-results.md), section 15):

- **The first release with one backend is 0.16.0**, released on the desk evidence: no car session
  on its build first. The last car session is trip F, on 0.15.0's engine.
- **The .NET reference is kept** until DS2 (plan 10) is done.
- **The tap is this repository**, `Formula/`, tapped by its URL.
- **The public history is left as it is**; `mac-mcp/test/data/fa.trc` stays.
- **Linux stays in the release** (decision 9 of plan 11): two tarballs and an install section,
  each saying no cable has been run on Linux. CI's "Release build" builds the aarch64 tarball on
  every change, so a tag is not its first run.
- **A release is built only from a tag on a commit of `main`** (`dev/check-release-tag.sh`).
- The skill evals stay documents; an installed bridge's engine stays unpinned; the `kline` tool
  stays in an install; `gate/` is GPL-3.0-only; the agent in the VM is updated when the watch side
  is next wanted.

## Amendments from plan 6 (2026-12-11)

From the [trip E plan](../plans/2026-12-05-trip-e.md) as built and run; the results are
[m3-results.md](../../native/m3-results.md#part-7-trip-e), part 7. Where the P6 section above
says otherwise, these hold.

**What happened.** Trip E ran at the car on 2026-12-11 from the pinned commit `dd7684d` of the
held branch `native/zig-9-device-opener`. The first run stopped at its first step: the .NET
engine's voltage read answered IFH-0003, its echo late (the anomaly of trip BC, a second time;
the module's answer was good). P6 says "A failure is diagnosed at the desk from the recording,
never by retrying at the car", and the plan's stop rule 6 says the same. Ryan overrode it: a
second run in a fresh folder, on the same pinned build, ended `done` at every step, and at the
desk meets every row of the pass criteria that the recordings can show. The minutes of
ignition were not measured (Ryan: under ten in all), and no charger was on the car. **P6's
verdict was left to Ryan, and he gave it on 2026-12-11: the second run stands, trip E passed**
(m3-results, section 60). P7, plan 5's task 15 and PR #93 are no longer held by the trip.

### What plan 6 changed in the roadmap's P6, as it turned out

- **A voltage read comes first:** as planned, and it is where the first run stopped. Second
  run: 12262 mV, above the 11,800 mV floor.
- **The Zig `IDENT` is judged at the car:** as planned. Both tripwires passed in under a second
  each (11 calls a side, all the same), and the desk comparison agrees.
- **Session C stops at the first read that fails where the .NET engine's did not:** as planned;
  it did not stop (19 `ok`, `D_PGS FS_LESEN` IFH-0009 as on 2026-12-04).
- **A desk run on the real cable before the trip:** done on 2026-12-09 (m3-results, section
  54).
- **The VM is shut down for the trip:** it was; `check` said so each time.
- **The MCP read writes the Mac server's data to the trip's own folder:** as planned; the
  owner's store was not touched, and `variants.json` in the owner's state folder is unchanged.
- **The results are proved by replay, exactly:** done. The .NET replay build on the Zig run's
  own recordings: 19 `match`, 1 `both_error` with the same code and message, all 316 calls the
  same.
- **`telegrams.ts` compares every cable call, and `timing` has the gap:** used as built. The gap
  column also counts a send after an empty receive (m3-results, section 60, finding 5).
- **`car-compare.ts` changed and `dev/mcp-call.ts` is new:** used as built, no change on the
  day.
- **This is a plan file; the results are part 7 of `m3-results.md`:** so.
- **The script runs from its own worktree at a pinned commit:** so, `.worktrees/trip-e` at
  `dd7684d`, 79 files hashed; the same pin for both runs.

Not in the plan: the second run (the override), and four commands typed by Claude instead of
Ryan, none of which starts a job (m3-results, section 60, findings 2 and 3).

A1 to A7 as task 5 found them are in m3-results, section 50. Since then: part 6 is on `main`
(PR #84), and Ryan called his read of it fine on 2026-12-11. A2 still holds only on the held
branch.

### Follow-ups

- **The late first echo** (m3-results, section 60, finding 1): its cause, and what an engine
  should do when a first exchange has no echo in time. The Zig engine has not met one at the
  car.
- **A trip script should mark a passed step, not a step that ran** (finding 4).
- **`main` since the pin:** PRs #91, #92, #94 and #95 (the line allow-list, the Mac's own latch,
  the engine's SHA-256 pin, the second check) have not been at the car.
- **The next trip's list:** a charger on the car and the ignition times written down; neither
  happened on 2026-12-11.

## Amendments from plan 11 (2026-12-14)

From the [publish plan](../plans/2026-12-05-publish.md) as built; the write-up is
[m4-results.md](../../native/m4-results.md). Tasks 1 to 12 and task 13's check are on `main` (PRs #78, #88, #89,
#116, #120, #121, #123, #125, #126, #127 and the follow-up #128, the last on 2026-12-14); the
write-up completes task 13. No release has been made from it. Where the P11 section above says otherwise, these hold. The plan's "What
this plan changes in the roadmap's P11", as it turned out:

- **There is CI.** P11's "CI (there is none)" became: the VM-side steps removed, every suite's
  skipped count pinned per OS (`dev/skips.json`, `dev/check-skips.sh`), the golden rewrite check
  (`dev/check-golden-rewrite.sh`, comparing `.gz` files by their text), a release build from the
  source archive on macOS and Linux, a "VM watch" job for the watch side and a "Homebrew formula"
  job. Linux runs the Zig suites (`dev/linux-suite.sh`) and the MCP and dev suites.
- **The repo was already public and already had releases.** "Publish" is the first release
  without the VM backend. A setting that asks for the VM (`"backend": "vm"`, `EDIABAS_BACKEND=vm`,
  or `EDIABAS_AGENT_URL` with no `native` named) is a `config_error` naming release 0.15.0, the
  last with the VM backend. The history scan of task 13 found disclosures that have already
  happened (m4-results, section 8); what to do about them is Ryan's (the plan's decision 5).
- **`agentClient.ts` could not simply be deleted:** its shared API types moved to
  `mac-mcp/src/apiTypes.ts` first (task 2, PR #89), then the file went (task 4).
- **The tool tests ran on the VM stub:** they moved onto a stub engine first (task 3, PR #89);
  the tests that held only for the VM (`vmTools.test.ts`, 136 tests when it went) were deleted
  with the VM client in task 4.
- **`EdiabasAgent.Core` was knitted to the VM:** the service lost its telegram check, the gate
  state and the IFH trace first (task 6), and the golden files showed nothing in the reference
  moved (only the writer's path in five comment lines).
- **`vm-agent/` and `vm-setup/` stay, as the watch agent:** its EDIABAS path is removed (the four
  host files, the six Core files, the five `/ediabas/*` routes, the EDIABAS half of `/health`);
  it serves six paths, has its own version (0.16.0), and is outside `release.sh`'s inputs.
- **`EdiabasAgent.Core` is split, not moved:** `engine/Core/` (17 files) and
  `vm-agent/EdiabasAgent.Core/` (18 files), each with its own copy of the six shared files cut to
  its side; no project references both. Where the build disagreed with the plan's classes is in
  m4-results, section 4.
- **The cut agent has not been run:** it builds and its tests pass; its first run is an Update and
  `--selftest` by Ryan, when he chooses (the plan's decision 8, open).
- **The bridge and the watch server share a settings file and an environment:** the watch keys
  and variables are passed over in silence when `native` is named, and never reach the engine.
- **"CI fails if any test was skipped" is a pinned count** per suite and OS with every skip site
  listed; one more site skips only inside Homebrew's build sandbox and is listed apart.
- **The skill evals lost their harness:** they stay documents, run at the desk (the plan's
  decision 4, built as proposed; open).
- **An installed server finds its files:** `dev/stage-install.sh` lays out the installed tree, the
  launcher `bimmer-bridge-mcp` sets `EDIABAS_LOCAL_CONFIG` to `bridge.json` under the engine's
  config folder when unset, and `release.sh` and CI start the staged server and call
  `bridge_health`. An installed engine is not pinned (open for Ryan).
- **`release.sh` was rewritten for the native release:** it takes the version from `VERSION`,
  refuses a Zig other than 0.16.0, runs every suite against its skip pin, builds in ReleaseSafe,
  stages and checks the install, and writes the source archive; it pushes, tags and uploads
  nothing. The agent's zip, the `.ps1` parse and the Update line stay with the watch side.

Not in the plan's list, found while building:

- **The packaging** is a Homebrew formula in `Formula/` (its `url` and `sha256` are placeholders
  until a release exists) and two Linux tarballs that `release.yml` makes from a pushed tag
  (never run; the aarch64 leg is unproven). `release.yml` uses no third-party action.
- **`gate/`** holds only the rule, its list and their tests; `XGate32.dll` is gone, and libkline's
  gate identity is byte for byte the same (task 7).
- **A test wrote to the real repository** through the pre-push hook's `GIT_DIR`, on 2026-12-14;
  nothing was pushed. Tests make git repositories only through `dev/test/tempRepo.ts` now, and
  the hook unsets git's variables (m4-results, section 11).
- **The final review** (2026-12-14; m4-results, section 10): the engine half, read from the diffs and
  the source with nothing built or run, found nothing since 0.15.0 that changes what is sent or
  when, and one change in whether (B31: a link at the recording's name refuses every send, so it
  fails closed); the
  product half's one Important (messages naming `config.local.json` in an install) was fixed with
  the stage's test caches in `7eaf947`, `ddf9728` and `ebc6feb`.
- **Open for Ryan**, all listed in m4-results, section 14; among them: the plan's decisions 1 to
  5, 8 and 9; the engine pin for installs; `mac-mcp/test/data/fa.trc`; the `kline` tool outside
  the gate; the licence wording of `gate/README.md` and `NOTICE.md`; the engine texts pinned by
  golden files; the engine changed since the last car session; the Homebrew-sandbox skip; the
  watch agent never run; the release workflow's trust in the tagged commit; B23's residue; the
  release's fuzz run, where one target gave no result on Linux (run 49231248935, cause open); the
  release itself.

## Left to the builder

Module layout inside `ediabasd/src/`; whether the run-time container view extends `sgbd.zig`
or sits beside it; the dev runner's flags; how the golden-vector program is built; the shape
of the strict-replay option; thread and cancel mechanics within Zig 0.16's `std.Io`; CI
provider details.
