# Native engine M3: the Zig policy and SGBD reader against the .NET engine

Plan: [Zig policy and SGBD front](../superpowers/plans/2026-12-01-zig-policy-sgbd-front.md),
task 11. The Zig `ediabasd` (`ediabasd/`) reads SGBD files directly and runs no job; the .NET
`ediabasd` (`engine/ediabasd-net`, on EdiabasLib) is the reference. Decision D3: the Zig
`describe`, built from the file with no interpreter, must give the answer the .NET engine's
`describe` gives. `describeFile` is the same algorithm on both sides and must match exactly.

**Nothing here talks to a car.** The tool, [`dev/engine-diff.ts`](../../dev/README.md#engine-comparison-engine-diffts-m3),
sends only `ecus`, `describe` and `describeFile`, which read files in offline mode and open no
cable. Each engine runs with `XDG_STATE_HOME` set to a fresh temp directory, so the owner's
audit log, latch and variant cache are neither read nor written; with that empty variant cache a
group file's `describe` is `needs_car` on both engines.

Status: done (2026-12-01). `describeFile`: no difference. `describe`: one difference, in one
file, one class (section 4), accepted as a documented difference (the ruling is in section 4).

This file has eight parts. Sections 1 to 5 are this comparison. Sections 6 to 10,
[part 2](#part-2-the-parity-harness), are the parity harness (2026-12-05). Sections 11 to 19,
[part 3](#part-3-the-interpreter-core), are the interpreter core (2026-12-05). Sections 20 to 28,
[part 4](#part-4-jobs-and-the-outside), are the interpreter's jobs and the outside (2026-12-06).
Sections 29 to 38, [part 5](#part-5-the-bmw-fast-link), are the BMW-FAST link (2026-12-06).
Sections 39 to 49, [part 6](#part-6-the-job-service-and-the-desk-gate), are the job service and
the desk gate (2026-12-07 to 2026-12-09).
Sections 50 to 60, [part 7](#part-7-trip-e), are trip E, the Zig engine at the car (2026-12-09
to 2026-12-11).
Sections 61 on, [part 8](#part-8-trip-f), are trip F, the hardened default build and the late
first echo at the car (from 2026-12-12). Section 65 is plan 7's desk check of the switch-over
(2026-12-12), which is trip F's gate G5; section 66, the last of them, is trip F's bare-cable
desk run on the pin (2026-12-12).

---

## 1. Commands and versions

| | |
|---|---|
| Repo | branch `native/zig-2-front`, at `71ce933` (the tool's commit; no engine code changed in this task) |
| Zig engine | `ediabasd/zig-out/bin/ediabasd`, Zig 0.16.0, `(cd ediabasd && zig build)` |
| .NET engine | `engine/ediabasd-net/bin/Release/net10.0/ediabasd`, .NET SDK 10.0.404, EdiabasLib at `third_party/ediabaslib` `5e9efc532` |
| Tool | Node v24.16.0 |

After the run, `470a16e` changed the tool again (tests and hardening only; what it compares did
not change), and `69f2199` (the final review's fix wave) changed the Zig engine: a `describe` when
the Ecu folder cannot be listed now answers `ecu_not_found`, as the .NET engine does; the
description screen refuses text outside Windows-1252 (every description the engine reads is
decoded from Windows-1252, so none is affected); a policy that never loaded cannot count as loaded;
stderr messages append; audit lines say `zig-stdio` or `zig-cli`. No other commit since `71ce933`
changed engine code. None of these changes touches an answer the run compared, but the comparison
was not re-run.

```sh
(cd ediabasd && zig build)
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec
/opt/homebrew/opt/dotnet@10/bin/dotnet build engine/ediabasd-net -c Release
node dev/engine-diff.ts --net engine/ediabasd-net/bin/Release/net10.0/ediabasd \
  --zig ediabasd/zig-out/bin/ediabasd --config CONFIG.json --out OUT.jsonl --jobs N --tables N
```

Per file `ecus` lists (both engines listed the same files in both runs): the `describeFile`
list and the `describe` list (with comments), each compared whole; for N jobs spread over the
file, `describe` and `describeFile` of that job (comment, description hash, verdict, arguments,
results); for N tables, `describeFile` of that table (columns and rows). `durationMs` is not
compared. Errors are compared by `code`, `details` and `message`.

## 2. Upstream's test files (Claude)

`CONFIG.json`'s `ecuPath`: a temp folder holding copies of the five allowed files from
`third_party/ediabaslib/EdiabasLib/Test/Ecu/` (`cmd_test1.prg`, `cmd_test2.prg`, `base1.prg`,
`base2.prg`, `cmd_ident.grp`). `--jobs 5 --tables 5`.

| | requests | same | different |
|---|---|---|---|
| `describeFile` | 33 | 33 | 0 |
| `describe` | 25 | 25 | 0 |

All five files the same. `cmd_ident` (a group) is `group_file` on `describeFile` and `needs_car`
on `describe` on both engines. No Zig fix was needed.

## 3. Desk run on the owner's Ecu folder (Claude, the owner's go)

`CONFIG.json` in a temp directory, `ecuPath` `~/ediabas-ecu/Ecu`: 1,604 files, 1,251 `.prg` and
353 `.grp`. `--jobs 3 --tables 2`; output in `~/m3/engine-diff.jsonl`, outside the repo. The
first 18 files ran in one process; the other 1,586 in four processes side by side, each given a
quarter of the names with `--only` and its own `--out`, then appended to the one file. A last
run over the whole folder skipped every file (all already in `--out`) and printed the tally
below. About 22 minutes in all. "3 jobs" and "2 tables" are not random: they are spread over the
file's job list and table list, first, middle and last (`spread` in `engine-diff-lib.ts`), and a
file with fewer has all of its own compared.

```
ECUs: 1604 (1603 same, 1 different)
describeFile  requests: 7736 same, 0 message only, 0 different
describe      requests: 5334 same, 0 message only, 1 different
```

The ECU line counts the 353 groups as the same, but they match only as refusals (`group_file`
on `describeFile`, `needs_car` on `describe`, with the same message and details): no group's
content is compared. The content comparison covers the 1,251 `.prg` files, of which 1,250 are
the same.

### `describeFile`: 7,736 requests, 0 differences

1,604 lists (353 of them `group_file` on both), 3,731 single jobs and 2,401 tables. The tally
does not print that split: it is summed from each row's `compared` counts in
`~/m3/engine-diff.jsonl` (per file, `describe` requests less its one list are its single jobs;
`describeFile` requests less its list and those jobs are its tables). Groups and `00MDS410`
(section 4) have no job list and so contribute no single job and no table. The
acceptance is zero differences, and it holds: `sgbd.zig` and `describe.zig` needed no fix.

### `describe`: 5,335 requests, 1 difference

1,604 lists and the same 3,731 single jobs (from the same rows; `00MDS410` contributed none).
Every list of the 1,250 other `.prg` files is the same on both
engines: job names in order (case included), every job's comment (which lines count as its
description), `jobCount`, `variant` and every verdict. So are the single-job answers'
arguments, results and description hashes. All 353 groups are `needs_car` on both, with the same
message and details.

## 4. The `describe` difference, by class

One class, one file.

**Class 1. A `.prg` that is not an EDIABAS object file: `ediabas_error` (.NET) against
`sgbd_unreadable` (Zig).** 1 file (`00MDS410`), 1 request (the `describe` list; the tool sent
no single-job requests because no job list could be read). The two `describeFile` answers are
the same: `sgbd_unreadable` with reason `not an EDIABAS object file` on both.

- .NET: EdiabasLib fails to load the file and the engine maps its error: code `ediabas_error`,
  `details` `{ errorCode: 90, errorText: "SYS-0000: INTERNAL ERROR" }`, the message naming
  EDIABAS error 90.
- Zig: the file does not parse as an SGBD, so it answers as both engines' `describeFile` does:
  code `sgbd_unreadable`, `details` `{ ecu, reason: "not an EDIABAS object file" }`, the
  message saying the file could not be read as an SGBD and nothing was sent.

Which side is right: neither answer is wrong about the file, and in both nothing is sent and no
job list is returned. The Zig answer is the more precise (it says what is wrong with the file,
where EdiabasLib's internal error 90 does not), and it is what `describeFile` gives on both
engines. Making the Zig side copy EdiabasLib would mean answering `ediabas_error` 90 with
EdiabasLib's `SYS-0000` text from an engine that runs no EDIABAS.

Ruling: **accepted and documented**. Decided on 2026-12-01 by the plan's controller on the
owner's behalf, and open to the owner's review: for a file that is not an SGBD file, the Zig
engine's `describe` answers `sgbd_unreadable` where the .NET engine answers `ediabas_error`;
both refuse, and the Zig answer is the one both engines' `describeFile` give. `docs/api.md`
says so in its paragraph on the Zig engine ("`ediabasd` stdio (native engine)"). Should the
owner rule otherwise, the fix is on the Zig side: answer `ediabas_error` with `errorCode` 90 for
a `describe` of such a file.

## 5. What this does not cover

- `describe` single-job answers (arguments and results) were compared for 3 jobs per file, spread
  over its job list (3,731 in all, none from the groups or `00MDS410`), not every job; lists
  were compared whole for every file.
- `describeFile` tables: 2 per file (2,401), whole tables, no `filter`.
- `filter`, `comments: false` and `code: true` were not exercised; nor were `reviewedJobs`
  approvals (the scratch config has none).
- Groups were compared only with an empty variant cache (`needs_car`); a group `describe`
  through a cached variant was not.

---

# Part 2: the parity harness

Plan: [parity harness](../superpowers/plans/2026-12-04-parity-harness.md), the roadmap's phase P1
([remaining roadmap](../superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md), units
H1 to H8, corpora a and f, decision K). The plan changes no engine: it builds what the Zig
interpreter, the BMW-FAST link and the job service will be judged against. The .NET engine
(EdiabasLib on libkline) is the reference. Its answers are committed as golden files under
[`dev/golden/`](../../dev/golden/README.md). The .NET test that writes each file compares
against it on every run of the suite. libkline's replay can now check every cable call against a
recording, and can record what an engine did on a replay. There are tools that find the first
instruction where two engines differ and count which opcodes ran. How to run the tools:
[dev/README.md](../../dev/README.md#parity-harness-m3).

**Nothing here talks to a car.** Every engine run used the offline interface or a replay file.
No device was opened, and the VM was not used.

Status: done (2026-12-05). Every suite passes. The golden files are the .NET engine's answers
after upstream's review fixes (PRs #51 to #54).

## 6. Commands, versions and the suites

| | |
|---|---|
| Repo | branch `native/zig-3-harness`, at `3e4ee28` (task 11's commit; this write-up changes no engine or test code, only the error text of `Coverage.Tests.csproj`'s `zig build fixtures` step) |
| Zig | 0.16.0 |
| .NET | SDK 10.0.404, EdiabasLib at `third_party/ediabaslib` `5e9efc532` |
| Node | v24.16.0, vitest 5.1.0 |

The branch was cut from `design/native-engine` at `c31674c`. After task 4, the review fixes of
PRs #51 to #54 (`5289057`) were merged in (`8f16fc7`), so that every golden file is the fixed
engine's answer. All golden files were written after that merge.

The suite commands, run once from the repo root on 2026-12-05 at `3e4ee28`, and again after the
final review's fixes, whose counts the table holds (they added one `kline` test, two in
`engine/EdiabasLib.Native.Tests` and six in `dev/coverage.Tests`). They ran on the checkout's
existing build folders, so the builds were incremental, but every test ran:

```sh
(cd kline && zig build test --summary all)
(cd gate && zig build test --summary all)
(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
$D test engine/EdiabasLib.Native.Tests && $D test engine/ediabasd-net.Tests && $D test vm-agent/EdiabasAgent.Tests && $D test dev/coverage.Tests
(cd mac-mcp && npx vitest run && npm run test:dev)
dev/check-no-bmw-files.sh
```

| Suite | Passed | Skipped |
|---|---|---|
| `kline` (Zig) | 122 of 125 | 3: platform skips (tests for Linux, and for what a macOS pty cannot do) |
| `gate` (Zig) | 47 of 47 | 0 |
| `ediabasd` (Zig, `-Drequire_test_ecu=true`) | 172 of 172 | 0 |
| `engine/EdiabasLib.Native.Tests` | 43 of 43 | 0 |
| `engine/ediabasd-net.Tests` | 191 of 191 | 0 |
| `vm-agent/EdiabasAgent.Tests` | 2,044 of 2,044 | 0 |
| `dev/coverage.Tests` | 49 of 49 | 0 |
| `mac-mcp`: `npx vitest run` | 1,924 in 45 files | 0 |
| `mac-mcp`: `npm run test:dev` | 244 in 13 files | 0 |
| `dev/check-no-bmw-files.sh` | exit 0 | |

The opcode account (section 8) comes from these two commands. A plain `--trace` run writes one
level-3 trace per run of the job list:

```sh
$D run --project dev/coverage -- run --interface offline --trace /tmp/trc-a --out /tmp/a.jsonl
node dev/trace-opcodes.ts --table dev/golden/opcodes.json --json /tmp/trc-a/*.trc > /tmp/opcodes-a.json
```

## 7. The golden files

Every count below was taken from the files at `3e4ee28`.

| File | What | Count | Written by |
|---|---|---|---|
| `coverage-offline.jsonl` | `dev/coverage/jobs.json` (corpus a: upstream's coverage jobs on its own test SGBDs) on the offline interface | 217 records in 125 runs; 97 ok, 120 failed | `dev/coverage.Tests/GoldenTests.cs` |
| `coverage-replay.jsonl` | the same jobs on an empty libkline replay (the M1 configuration) | 217 records in 125 runs; 98 ok, 119 failed | `GoldenTests.cs` |
| `opcodes.json` | upstream's opcode table (`coverage opcodes`) | 184 opcodes, 168 implemented | `GoldenTests.cs` |
| `numeric-cases.json` | what .NET gives for number parsing and formatting | 40 `stringToValue`, 31 `stringToFloat`, 7,434 `formatResult` (118 values over 9 result types, times 63 formats), 23 `jsonReal`, 25 `casts`, 400 `errorTexts` (every `ErrorCodes` name, 391 distinct codes) | `NumericCasesTests.cs` |
| `link-cases.json` | hand-written BMW-FAST link scenarios: parameters, a recording and calls; the results, the transport's last reason and every cable call | 20 cases | `engine/EdiabasLib.Native.Tests/LinkCasesTests.cs` |
| `request-cases.json` | job and jobs request bodies and what the agent's parser gives | 46 cases | `vm-agent/EdiabasAgent.Tests/RequestCasesTests.cs` |
| `error-cases.json` | the failure the error map gives for each EDIABAS code | 412 cases (codes 0 to 400 and 9000 to 9010) | `ErrorCasesTests.cs` |
| `fixtures-offline.jsonl` | `dev/coverage/fixture-jobs.json` on this repo's hand-assembled fixture SGBD `fix_files.prg` | 3 jobs (`FILE_READ`, `FILE_MISSING`, `FILE_OUTSIDE`), all ok | `GoldenTests.cs` |

The two coverage files differ in one job: `results11` #32 `TEST_IFACE_FLAGS` fails offline
(error 90) and succeeds on the replay with 22 result sets (`coverage compare
dev/golden/coverage-offline.jsonl dev/golden/coverage-replay.jsonl --exact`: 216 of 217 match).
Each file holds `<ECU>` in one record, twice (its `CFGSG_ECUPATH` and `CFGSG_ECUPATH_S`
results), and `<volatile>` once.

How the tests show the files hold nothing of this machine: the offline coverage file and the
fixture file are run from their own folder and again from a copy of the SGBDs in another folder,
and must come out the same. The numeric file is built under the invariant culture, `de-DE` and
`tr-TR`. The link, request and error files are each built twice. The replay coverage file gets
the same `<ECU>` and `<volatile>` handling, but no second run (task 5's note), and
`opcodes.json` holds only the table. Two coverage runs a minute apart differed in nothing (task
4's check). The Zig engine's tests read both coverage files and the job list
(`ediabasd/src/testing/coverage_model.zig`). All 434 records read and write back byte for byte.

## 8. The opcode account

Corpus a on the .NET engine, from the commands in section 6: 125 traces, 58,920 instructions
executed, 118 distinct opcodes, all in the table and all implemented (`notInTable` is empty). So
corpus a executes **118 of the 168 implemented opcodes**. The 50 it never executes, in table
order:

```
nop scmp slen xconnect xhangup xsetpar xawlen xsend xsendf xrequf xstopf xkeyb xstate xboot
xreset xtype xvers etag xreps fclose fread freadln fseek fseekln ftell ftellln wait date time
xbatt xgetport xignit xloopt xprog xraw xsetport xsireset strlen ergsysi flt2fix plink plinkv
ppush ppop ppushflt ppopflt ppushy ppopy pjtsr ticks
```

The fixture `fix_files.prg` (task 10) runs seven of them: `fclose`, `fread`, `freadln`,
`fseek`, `fseekln`, `ftell` and `ftellln` (`fopen` runs once in corpus a, in upstream's
`TEST_FILES`, which fails there with BIP-0006). With the fixture's trace added (`coverage run --interface offline --ecu
ediabasd/zig-out/fixtures/Ecu --jobs dev/coverage/fixture-jobs.json --trace DIR`), 125 opcodes
have run and 43 implemented opcodes still have not run. Plans 2 and 3 add a fixture for each of
those 43 as they port it. The 16 opcodes EdiabasLib does not implement are `jtsr`, `ret`,
`tosp`, `xdownl`, `xstoptr`, `xsendr`, `xrecv`, `xinfo`, `xparraw`, `pcall`, `xopen`, `xclose`,
`xcloseex`, `xswitch`, `xsendex` and `xrecvex`.

## 9. What was found and decided

### libkline and the strict replay

- **libkline changed in a third way.** The plan allowed two changes on the device path: the
  `open` event carries `"v":2`, and a DSR read is recorded. A third came from the "16-bit
  length" link case: `recording.zig`'s `bytesEvent` overflowed (its count was a `u9`) when it
  recorded a send or receive of 256 bytes or more. That was true on the device path too,
  since 2026-11-22. The fix is one line and a test (`7eebbdc`).
- **The gate runs before the replay.** After a strict mismatch at or before the concept, a
  later send is refused by the gate, since no concept was accepted. A refused send latches
  the gate. Two of the plan's test sketches were rewritten to match. Evidence of a mismatch is
  `kline_replay_mismatch` (`KlineTransport.ReplayMismatch`), not the last error.
- **A wrong baud mismatches at the concept event, not the line.** `KlineInterface` declares
  the concept, whose parameters hold the baud, before it sets the line.
- **An old recording.** libkline refuses a strict open of a recording made before 2026-12-04
  (a receive with no `want`) as a bad recording. The C ABI returns only a code, so the hint to
  re-record it through a replay is in `kline.h`, `kline/README.md` and the "never opened"
  message of `coverage run` (exit 3).
- **Re-recording gives a strict recording only where the lenient replay matched every send.**
  On a lenient replay, a send the recording does not hold is a mismatch. A mismatched call is
  not written to the new recording, and every later send fails too. If the engine sends
  something the old recording lacks, the new recording is missing those sends, and its strict
  replay stops at the first one. This was seen while writing this part: run `results11` was
  re-recorded from an empty recording, and its strict replay mismatched at event 12 (`recorded
  dsr off, asked send …`). The recipe in `dev/README.md` says to check that the strict replay
  exits 0.
- **A strict replay is one session** (found by the final review). Each open of a recording
  starts at its first event, and a recording file can hold several sessions: the recorder
  appends every session a process opens within the same second to one file. An SGBD that hangs
  up and connects again opens a second session, which a strict replay compared with the first
  session's events; and `KlineTransport.Disconnect` kept only the last session's mismatch, so a
  second session could erase the first one's and report a false pass. Now `KlineTransport` keeps
  the first mismatch across sessions and counts its opens (`ReplayOpens`), and `coverage run`
  reports a strict replay opened more than once as a failure (exit 3, "opened the recording N
  times"). The link cases pin one open each. The recorder is unchanged; plan 4 must split M2's
  recordings by session (roadmap, H5).
- **DSR on macOS.** A pty cannot answer a DSR read (`TIOCMGET`). The device-side test of a
  recorded DSR read checks the event only when the read succeeds. The writing of a `dsr` event
  is tested by the recorded-replay test.

### Volatile results

There is exactly one: `results10`'s `TEST_SREG` result `CFGSG_ECUPATH_Y`, the Ecu folder's path
as binary bytes. `Stable.Text` writes the folder as `<ECU>` in text, which already covers its
text twins `CFGSG_ECUPATH` and `CFGSG_ECUPATH_S`. A binary value is not text, so this one is
written `<volatile>`. No result depends on the clock: two runs a minute apart were the same (task 4).
The JSONL writer uses relaxed escaping, so `<ECU>` is written as it is and non-ASCII text as
UTF-8.

### Number parsing and formatting (task 6)

These are recorded as .NET gives them. None was changed. The implementer reported 25 surprises
in all; these are the ones a Zig port must copy:

- EdiabasNet's type initializer needs code page 1252 registered first. Without it every helper
  throws. The test registers it in a static constructor, as the engine does.
- EdiabasNet does not depend on the current culture. The file is identical under invariant,
  `de-DE` and `tr-TR`.
- `StringToValue`: `"+5"`, `"\t7"` and `"7\n"` are valid. `"1.9"` and `"1,5"` are valid 1 (the
  text is cut at the first `.` or `,`), but `"1e3"`, `"12abc"` and `"7 8"` are invalid.
  `"0xFFFFFFFFFFFFFFFF"` is valid −1, `"0x10000000000000000"` is invalid, and so is `"-0x10"`.
  `"9223372036854775808"` is invalid 0 (no saturation). `"017"` is decimal 17. `"0Y1"` and
  `"0X1f"` are valid (the prefix ignores case). Non-ASCII digits (`"０"`, `"٣"`) are invalid.
- `StringToFloat`: `"1e309"` is valid +Infinity and `"-1e309"` valid −Infinity. `"1e-400"` is
  valid 0. `"NaN"` (bits `FFF8000000000000`) and `"Infinity"` are valid. `"1,5"` is 1.5, but
  `"1,5,5"` is invalid. `".5"`, `"5."`, `"-.5"` and `"+1"` are valid; `"0x10"` is invalid.
- Casts: .NET 10 saturates when it converts a double to `long`. NaN gives 0; anything from
  2^63 up, and +Infinity, gives `Int64.MaxValue`; anything at or below −2^63, and −Infinity,
  gives `Int64.MinValue`. The narrower types are then the unchecked casts of that `long`.
- `FormatResult`: a double formatted as `W`, `I`, `C` or `B` goes through `Int32` first
  (saturating) and is then cut to size. `D`, `L` and `X` saturate directly to their own type.
  So real −1.0 gives `W` "65535" but `D` "0". `05D` does not pad with zeros; only `X` honours a
  leading 0. `D` is unsigned 32-bit (−1 gives "4294967295"). The empty format on a real is
  exponent form (`1.000000E-001`). Negative zero keeps its sign. `.R` and `.ER` round half away
  from zero. A double formatted as `R` keeps 15 significant digits. `E`, `12.4E`, `Q` and `5`
  give null for every value, and a binary result gives null for every format. Spaces inside a
  format are dropped (`" 5 D "` is `"5D"`). `T` does not trim a text.
- `jsonReal`: System.Text.Json writes 1e20 as `1E+20`, 1e-5 as `1E-05` and −0 as `-0`. It
  writes 1e16 in full but 1e17 as `1E+17`.
- Error codes that share a number (the `*_LAST` aliases) appear in `Enum.GetNames` order. A
  reader keys on `name`. Code 0's text is empty, and many codes' texts are only their tag
  (`"IFH-0033"`).

### BMW-FAST link cases (task 7)

There are 20 cases, not 19. With `RetryNr78` 2, EdiabasLib gives up on the fourth pending
answer, not the third (`Nr78DictAdd`). In "response pending three times (RetryNr78 2)" the
engine waits 5,020 ms for a fourth header and times out with IFH-0009. The added case "response
pending four times (RetryNr78 2)" returns ok, with the fourth pending telegram as its answer.
Other findings, all recorded as the engine gives them:

- The transport's last reason is `Ok` in every failing case except "refused write"
  (`GateRefused`). A receive that times out does not set it.
- Every timeout has 20 ms added: the echo waits 120 (EchoTimeout 100), a header 1,220 (or 820
  for the 800 ms module), a header after a `78` 5,020, and the telegram end 30.
- In the 16-bit length form, the engine waits for the two length bytes with the header
  timeout, not the telegram end.
- After an echo failure (IFH-0003) there is no retry: the repeat loop ends. A wrong echo is
  drained with 1,220, no echo with 120.
- "short answer": a lenient replay delivers nothing when fewer bytes are left than were asked
  for, so the 3 recorded bytes are never delivered.
- "pending from another address": the `13` pending is counted, and the answer from `12` ends
  the loop.
- "refused write" leaves exactly one recorded send unused on the lenient replay. That proves a
  refused send uses no event. The test asserts 1 there and 0 everywhere else.
- The state read is written as the hex of its bytes; that form was the implementer's choice.

### Request and error cases (task 8)

- `ecu ""` is accepted (the parser has no non-empty check). `timeoutSeconds 61` is accepted
  (the service clamps it later, with no error). `99999999999` is refused with "timeoutSeconds
  must be a whole number of seconds, at least 1." The real reason is that it does not fit an
  `int`.
- A body 8 levels deep parses. At 9 the parser gives a generic "The body is not valid JSON.",
  with no message about depth.
- The size message says "64 KB" for a limit of 65,536 bytes.
- `[]` and `null` give "body must be a JSON object." An unknown key is reported before a
  duplicate one.
- Error code 0 maps to `ediabas_error` (502). 9007 is the only mapped code with its own message.
- The implementer's reading: over stdio, the front gives the parser `params.GetRawText()`. So
  the BOM, invalid UTF-8, empty body, `[]`/`null`, comment and over-deep cases describe the
  parser and the HTTP agent, not inputs the stdio front can deliver. A lone `\ud800` escape does
  get through.

### Fixtures, and string terminators (task 10)

- **String terminators: yes.** Upstream's string immediates carry their terminating zero
  inside the length. Task 10's implementer counted all 40 in `base1.prg` and 300 in
  `cmd_test1.prg`; the 49 in `cmd_test1.prg` without one are byte data. The fixture writes
  every string immediate the same way.
- `ReadVersionInfos` treats any negative offset at 0x94 as "none", so the builder writes −1
  there, and −1 at 0x7C for no uses. `uses()` follows upstream's layout, but no fixture uses
  it yet.
- Every successful `fopen` gives handle 0, because user files are closed at each job start.
  A failed one stores 0xFFFFFFFF, which `ergi` reads as −1.
- Operand order: `fopen`, `fread`, `freadln`, `ftell` and `ftellln` take the destination first.
  `fseek`, `fseekln` and `fclose` take the handle first. A missing file raises trap bit 6
  (BIP-0006). After both lines are read, `ftellln` gives 2.
- `FILE_OUTSIDE` opened `/etc/hosts` (handle 0, job ok): EdiabasLib only checks that the file
  exists. Under decision C the Zig engine will refuse it, which is the one expected
  difference when the file ops are ported.
- The assembler's `reg` names all 80 registers of upstream's `RegisterList`: `A0` to `AF` are
  bytes 0x80 to 0x8F, and `B10` is kept as an alias of `A0`. Zig 0.16 lets a file belong to only
  one module. So the fixture program imports the `ediabasd` module, and `root.zig` exposes a
  `testing` namespace.

### The record model in Zig (task 11)

All 434 coverage records round-trip byte for byte. Three shapes would not, and none is in the
files today: a real `-0` (read back as integer 0); code points that .NET's relaxed encoder
escapes but the Zig writer writes plain (unassigned BMP code points, private use, U+2000 to
U+200A, U+FEFF); and a number beyond f64. `same` compares like `coverage compare --exact` and
also checks run, index, SGBD and job. Without the submodule, the one test that needs upstream's
SGBDs is skipped. With `-Drequire_test_ecu=true` it fails and names the submodule.

### The roadmap's amendments, checked

The roadmap's ["Amendments from the P1 plan"](../superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md#amendments-from-the-p1-plan-2026-12-04)
was checked line by line against what was built, on 2026-12-05. The changes:

- **H5**: kept. Added that a strict open refuses such a recording, and that re-recording gives a
  strict recording only where the lenient replay matched every send (above).
- **H1**: kept. Added where the record model is (`ediabasd/src/testing/coverage_model.zig`).
- **H6**: kept. Added the count, 20 cases, and why there is one more than planned.
- **H7** and **corpora b to e**: kept as written.
- **H8**: kept. Added the account (118 of 168; 43 left after the file-op fixture) and that
  `FILE_OUTSIDE` shows EdiabasLib opening a path outside the Ecu folder.
- **New, H2**: `coverage compare` takes two files. The three columns are pairs: Zig against
  .NET with `--exact`, and the VM run against either without it.
- **New, H4**: `numeric-cases.json` has no case for `flt2a`, for `a2fix`'s clamp beyond
  `StringToValue`, or for `date`'s week of year. They go with those opcodes into plans 2 and 3.
  The error texts were added.
- **New, decision K**: the repo has no CI yet. Each golden file's .NET test compares against
  it on every suite run. `-Drequire_test_ecu=true` is the switch that makes a missing
  submodule a failure, not a skip.
- **New, libkline**: the third device-path change (`7eebbdc`).

## 10. What this does not cover

- **Corpora b to e.** The disassembly of the owner's files, `INITIALISIERUNG` on a capture
  interface, the gate screen, and the M2 recordings. No reference run was made. Each is made by
  the plan that first compares against it (b and c in plans 2 and 3; d and e in plan 4). This
  plan read neither the owner's Ecu folder nor the M2 recordings.
- **Timing.** A replay is not a clock. The timeouts an engine asks for are checked (`want`,
  `timeout_ms`, `tel_end_ms`), but nothing waits for them, and no echo or answer time is
  measured. Timing is proven only at the car (trip E).
- **What the .NET engine does only at a device**: the port's real line settings on a serial
  driver, modem lines on real hardware (a macOS pty has none), the cable lock and holders, and
  the K-line echo as it arrives. The link cases drive `KlineInterface` directly, with no SGBD,
  over a replay.
- **The Zig side of each file.** In Zig today, only the coverage record model reads its files,
  plus the `jsonReal` cases of `numeric-cases.json` for its number writer. The numeric, link,
  request, error and fixture files get their Zig readers in plans 2 to 5, along with the code
  they judge. The Zig runner executable is plan 2's.
- **Opcodes no corpus runs yet**: the 43 in section 8, and the three numeric cases H4 left out.
- **Result shaping and the batch, timeout and screen cases** of the job path (H7's rest), in
  plan 5.

---

# Part 3: the interpreter core

Plan: [Zig interpreter core](../superpowers/plans/2026-12-05-zig-interpreter-core.md), the
roadmap's phase P2, units I1 to I5
([remaining roadmap](../superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md), with
its [amendments from plan 2](../superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md#amendments-from-plan-2-2026-12-05)).
The plan ports the BEST/2 machine, its decoder and trace line, and the 97 opcodes that need
nothing outside the machine, 1:1 from EdiabasLib at `5e9efc532`, quirks included. Each
instruction is held to what the .NET engine did on the same code: the .NET engine's level-3
trace of corpus a and of the fixture SGBDs is committed as a steps file, and a Zig follower runs
the same jobs and compares every line its run loop writes (`>`, `<` and `SetError:`) with the
file's next line as it is written. How to run the tools:
[dev/README.md](../../dev/README.md#ediabasd-run-the-zig-runner).

The installed `ediabasd` does not change: `job` and `jobs` still answer `no_interpreter`. The
interpreter is reached only from tests and from the dev runner `ediabasd-run`, which `zig
build`'s default step does not build (`zig build runner` does).

**Nothing here talks to a car.** Every engine run used the offline interface, no device was
opened, and the VM was not used. Corpus b (the owner's Ecu folder) was read by the two listing
tools at the desk, with their outputs written outside the repo.

Status: built (2026-12-05), on branch `native/zig-4-interp-core`. Corpus a: 122 of 125 runs
followed to their end, 43,040 of 58,920 instructions compared, no mismatch. Fixtures: `fix_core`
followed to its end. All 97 ported opcodes ran under comparison. Corpus b: 1,604 files, the two
listings' hash files byte-identical. Reviews: tasks 6, 8, 10, 11 and 12 each passed an
independent review with 0 Critical and 0 Important findings. A whole-branch review on 2026-12-05
found 0 Critical, 1 Important (the fixture build loop, fixed) and 9 Minor findings. The minor ones
were fixed or recorded in the roadmap's follow-ups for plan 3.

## 11. Commands, versions and the suites

| | |
|---|---|
| Repo | branch `native/zig-4-interp-core`, cut from `main` at `5b0abab`. The counts below were taken on the working tree of the final review's fix commit, on top of `49b9b70` (task 13, which added this part) |
| Zig | 0.16.0 |
| .NET | SDK 10.0.404, EdiabasLib at `third_party/ediabaslib` `5e9efc532` |
| Node | v24.16.0, vitest 5.1.0 |

The suite commands, run from the repo root on 2026-12-05 after the last code change of task 13,
and again after the fixes of the final review (the counts below are from that second run):

```sh
(cd kline && zig build test --summary all)
(cd gate && zig build test --summary all)
(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
$D test engine/EdiabasLib.Native.Tests && $D test engine/ediabasd-net.Tests && $D test vm-agent/EdiabasAgent.Tests && $D test dev/coverage.Tests && $D test dev/census.Tests
(cd mac-mcp && npx vitest run && npm run test:dev)
dev/check-no-bmw-files.sh
```

| Suite | Passed | Skipped |
|---|---|---|
| `kline` (Zig) | 122 of 125 | 3: platform skips (tests for Linux, and for what a macOS pty cannot do) |
| `gate` (Zig) | 47 of 47 | 0 |
| `ediabasd` (Zig, `-Drequire_test_ecu=true`) | 376 of 376 | 0 |
| `engine/EdiabasLib.Native.Tests` | 43 of 43 | 0 |
| `engine/ediabasd-net.Tests` | 191 of 191 | 0 |
| `vm-agent/EdiabasAgent.Tests` | 2,045 of 2,045 | 0 |
| `dev/coverage.Tests` | 69 of 69 | 0 |
| `dev/census.Tests` | 29 of 29 | 0 |
| `mac-mcp`: `npx vitest run` | 1,924 in 45 files | 0 |
| `mac-mcp`: `npm run test:dev` | 244 in 13 files (load average 4.7 when it ran) | 0 |
| `dev/check-no-bmw-files.sh` | exit 0 | |

`ediabasd` had 172 tests at the end of part 2 and has 376 now: the interpreter, its follower,
the fixtures, the listing and the runner's CLI tests. Task 13 added 5 of them (four CLI tests of
`follow` and one follower test), and the fixes after the final review 10 more (four of the dev
runner, six of the string, arithmetic and conversion handlers). `vm-agent/EdiabasAgent.Tests`
gained one test in this plan (`JsonRealTests`), `dev/coverage.Tests` 20 and `dev/census.Tests`
15.

## 12. The golden files

New and changed in this plan. Every count below was taken from the files as task 12 left them
(task 13 changes no golden file).
Each file is written by its .NET test under `BIMMER_WRITE_FIXTURES=1` and compared by the same
test otherwise ([dev/golden/README.md](../../dev/golden/README.md)).

| File | What | Count | Written by |
|---|---|---|---|
| `trace-offline.txt.gz` (new) | the .NET engine's level-3 trace of corpus a (`dev/coverage/jobs.json`, offline), as a steps file | 125 runs, 424 job lines (423 with an end line), 58,920 `>` lines, 58,804 `<` lines, 20 `SetError:` lines. 568,897 bytes, 16,222,139 bytes of text | `dev/coverage.Tests/TraceGoldenTests.cs` |
| `trace-fixtures.txt.gz` (new) | the same for `dev/coverage/fixture-jobs.json` on `fix_core.prg` and `fix_files.prg` | 2 runs, 18 job lines, 1,335 `>` lines (1,289 of them `fix_core`'s), 1,331 `<` lines, 23 `SetError:` lines. 18,014 bytes | `TraceGoldenTests.cs` |
| `bestdis-listings.json` (new) | the SHA-256 and length of upstream BESTDIS's listing of each of upstream's five test SGBDs | 5 files | `dev/census.Tests/ListingTests.cs` |
| `numeric-cases.json` | gains `errorNames` (what `ErrorCodes.ToString()` gives for each number) and `trapBits` (`_trapBitDict`) | 391 names, 23 trap bits (bits 2 to 29) | `NumericCasesTests.cs` |
| `fixtures-offline.jsonl` | gains `fix_core.prg`'s jobs and `fix_files.prg`'s `FILE_PRESENT` | 16 records (3 before) | `GoldenTests.cs` |

A steps file holds, per run, `run NAME`, then for each job that ran an instruction `job FILE
NAME KIND ARGS` (KIND `own`, `init`, `exit` or `ident`, ARGS the active argument bytes in hex or
`-`), the trace's `>`, `<` and `SetError:` lines unchanged, and `end ok`, `end error NAME` or
`end failed`. The Ecu folder is written `<ECU>`. Both trace files are built a second time from a
copy of the SGBDs in another folder and must come out the same.

## 13. What was built

| Unit | File | What |
|---|---|---|
| I1 | `ediabasd/src/interp/container.zig` | the run-time view of an SGBD: file type, uses list, BIP version, string register size, the base-job merge |
| I3 | `interp/errors.zig`, `interp/numbers.zig` | the 400 `ErrorCodes` with names, texts and trap bits. `StringToValue`, `StringToFloat`, the casts, `FormatResult`, .NET's `{0}` of a double, `RoundToSignificantDigits` |
| I2, I4 | `interp/machine.zig`, `interp/operand.zig`, `interp/trace.zig` | registers, flags, stack, traps and errors. The 16 addressing modes and instruction decode. `GetOpText` |
| I5 | `interp/run.zig`, `interp/ops_core.zig`, `ops_args.zig`, `ops_string.zig`, `ops_arith.zig`, `ops_convert.zig` | upstream's 184-entry opcode table, the `Host` seam, the run loop. The 97 handlers |
| proof | `ediabasd/src/testing/trace_follow.zig` | the follower and the quiet host |
| proof | `ediabasd/src/testing/fixtures.zig` | `fix_core.prg`, 13 jobs for what corpus a does not reach. `FILE_PRESENT` in `fix_files.prg` |
| H1 | `ediabasd/src/dev/listing.zig`, `dev/run_main.zig` | BESTDIS's listing in Zig. `ediabasd-run listing`, `listing-hashes`, `follow` |
| reference | `dev/coverage/TraceSteps.cs`, `dev/census/Listing.cs` | a level-3 trace as a steps file. BESTDIS's listing and its hash per file (`census listing`, `listing-hashes`) |

Of the table's 184 entries, 97 are ported (`.core`), 16 are upstream's unimplemented ones, which
fail as upstream does, and 71 are plan 3's (`.host`). For the follower, 16 of those 71 are
"quiet": the nine `erg*`, `enewset`, `ergsysi`, `iupdate`, `irange`, `iincpos`, `wait` and
`waitex` change nothing in the machine, so they run as nothing and their operands are still
compared. Any other host opcode ends the run's comparison at its `>` line.

## 14. The pins, as measured

A run is compared until its first opcode that is neither ported nor quiet. "Steps" counts the
compared `>` lines. Every pin the plan gave held on the first run of its task:

| After task | Runs followed to the end (plan) | Measured | Steps compared (plan) | Measured | Ported opcodes seen | Measured |
|---|---|---|---|---|---|---|
| 8 | 1 of 125 | 1 | 615 | 615 | 9 | 9 |
| 9 | 108 | 108 | 1,447 | 1,447 | 22 | 22 |
| 10 | 120 | 120 | 1,710 | 1,710 | 25 | 25 |
| 11 | 121 | 121 | 33,019 | 33,019 | 60 | 60 |
| 12 | 122 | 122 | 43,040 of 58,920 | 43,040 | 75 | 75 |

The run followed to its end after task 8, `results30`, has no job line: its jobs ran no
instruction. The three runs that stop after task 12: `results10` at `tabset` (after 103 steps),
`results11` at `tabcols` (after 37,776) and `results32` at `tabset` (after 5). The opcode pins
name the opcodes, not only their number (`Followed.expectOpcodes`, `trace_follow.corpus_a_opcodes`).

The fixtures, measured (the plan gave no number): 89 steps after tasks 8 and 9, 265 after task
10, 943 after task 11 and 1,291 after task 12, when `fix_core` is followed to its end (13 jobs,
1,289 steps, every end line held, `CORE_FLOATS_ERR`'s `end failed` included) and `fix_files`
stops at its first `cfgsg` after 2 steps. `fix_core`'s steps by job: `INITIALISIERUNG` 2,
`CORE_MISC` 81, `CORE_MISC_ERR` 2, `CORE_STRINGS` 103, `CORE_INDEXED` 73, `CORE_SHIFTS` 589,
`CORE_DIVS` 82, `CORE_DIVS_ERR` 4, `CORE_DIV0` 4, `CORE_FLOATS` 282, `CORE_FLOATS_ERR` 3,
`CORE_A2FIX` 21, `CORE_BYTES` 43. Corpus a runs 75 of the 97 opcodes under comparison and the
fixtures 52. Between them all 97 run (test "every one of the 97 ported opcodes ran under
comparison"): `fix2hex`, `fix2dez`, `ufix2dez` and `fsub` only in corpus a, and `flt2a`,
`setflt`, `a2y`, `hex2y`, `flt2fix`, `flt2y4`, `flt2y8`, `y42flt` and `y82flt` only in the
fixtures.

## 15. The desk check: `follow` and `trace-diff`

The tools as a person at the desk uses them, on 2026-12-05, outputs in a scratch folder
(`DIR` below):

```sh
$D run --project dev/coverage -- run --interface offline --trace DIR/trc-net --out DIR/a.jsonl
(cd ediabasd && zig build runner)
ediabasd/zig-out/dev/ediabasd-run follow dev/golden/trace-offline.txt.gz \
  --ecu third_party/ediabaslib/EdiabasLib/Test/Ecu --trace DIR/trc-zig
node dev/trace-diff.ts DIR/trc-net/results12.trc DIR/trc-zig/results12.trc
node dev/trace-diff.ts DIR/trc-net/results11.trc DIR/trc-zig/results11.trc
```

`coverage run` wrote 217 jobs in 125 runs and 125 traces. `follow` printed 126 lines, the last
`122 of 125 runs followed to their end, 43040 steps compared`, exit 0, in 1.2 s (a Debug build),
and wrote 125 files. `trace-diff` on `results12` printed `same: 46 steps` (exit 0). On
`results11` it printed `first difference at step 75550 (A has 89785 steps, B 75549)`, with the
.NET trace's `<0002A7DB: tabcols L4: $0` against the end of the Zig trace (exit 1): the Zig
trace ends at the `>` line of `tabcols`, the opcode the run stopped at. Over all 125 runs,
`trace-diff` gives the same for 121, a difference at the end of the Zig trace for the three runs
that stop, and exit 2 for `results30`, which has no instruction on either side.

The two tools count steps differently: `follow` counts compared `>` lines (`results12: 23
steps`), `trace-diff` counts `>` and `<` lines (46). A `>` line has no `<` line after it when
the instruction raised. The .NET trace of `results11` holds more than the steps file: the
jobs after `tabcols` up to `TEST_CFG_FLAGS`, where the SGBD closes the trace.

The fixtures, after `zig build fixtures`: `ediabasd-run follow dev/golden/trace-fixtures.txt.gz
--ecu ediabasd/zig-out/fixtures/Ecu` printed `fix_core: 1289 steps`, `fix_files: stopped at
cfgsg after 2 steps` and `1 of 2 runs followed to their end, 1291 steps compared`, exit 0.

## 16. Corpus b: BESTDIS's listing of the owner's files

The decoder is judged by BESTDIS, upstream's disassembler: the Zig listing (`ediabasd-run
listing-hashes`) must give the same bytes as upstream's BESTDIS run by reflection (`census
listing-hashes`), file by file. Both tools ran on `~/ediabas-ecu/Ecu` at the desk (task 7). The
plan named `~/ediabas-ecu`, whose top level holds only `Ecu/`, a trace and a zip, so it would
have listed no file. The two outputs, `~/ediabas-ecu-listings-net.txt` and
`~/ediabas-ecu-listings-zig.txt`, stay outside the repo.

| | .NET (`census`, Release) | Zig (`ediabasd-run`, ReleaseSafe) |
|---|---|---|
| lines | 1,604 | 1,604 |
| hashes | 1,603 | 1,603 |
| error lines | 1 (`00MDS410.prg`, 2 bytes, shorter than the header) | 1 (the same file) |
| wall time (task 7) | 57.4 s | 17.4 s (20.8 s on a re-run after the final build) |

The two files are byte-identical (`cmp`, re-checked for this part with `wc -l` and `cmp`): no
file differs, so no difference needed a ruling. Before corpus b, all 8 SGBDs in upstream's test
folder were listed by both tools. The first run differed on `d60m47a0_dcan.prg`, upstream's
file, from a bug in the port: for a near-address opcode whose second operand is also an Imm32
(`jt #disp.L, #$A.L`), the target was taken from the second operand. Fixed, with the test "a
jump with two Imm32 operands takes its target from the first". Then all 8 were identical.

Two differences from BESTDIS are by design, and no file in corpus b reaches either: a read past
the end of the file is `NotSgbd`, where BESTDIS lists from zeroed or stale buffers (test "a job
whose code runs to the end of the file is NotSgbd, where BESTDIS lists stale buffers"), and a
table with no columns and a huge row count writes "LIN" for every row as BESTDIS does, with no
cap, which is bounded in memory (the hash is streamed) but not in time.

## 17. What was found while porting

Each item gives upstream's line and the test that pins it. EdOperations.cs is `EdOp` below and
EdiabasNet.cs is `Net`.

### The reference trace (task 1)

- **An SGBD can switch the trace off.** cmd_test2's `TEST_CFG_FLAGS` runs `cfgis "IfhTrace"`,
  and `SetConfigProperty` closes the log (`Net:3705`). `results11`'s trace stops there: the rest
  of that job and the run's later jobs are not in the reference. Its job line is the one of 424
  with no end line. .NET test `A_trace_that_stops_inside_a_job_leaves_it_without_an_end`.
- **A fourth job kind, `ident`.** `IDENTIFIKATION`, run while `cmd_ident.grp` is resolved
  (`Net:5542`), runs instructions with the standard arguments. Test
  `Identification_is_ident_with_the_standard_arguments`.
- **The Ecu folder appears in a step** after `cfgsg "EcuPath"`, as text or as a `$XX.B` byte
  list. It is written `<ECU>` (test `The_ecu_folder_is_written_ECU`). The follower treats a
  line holding `<ECU>` as a mismatch: no followed run reaches one (`results10` and `fix_files`
  stop before).
- **Jobs that never log their end** (a missing job, a version too new, an `INITIALISIERUNG` that
  throws) raise before the job's loop. Test `A_job_that_failed_before_its_first_step_leaves_no_line`.
- **The exit job an SGBD change runs is logged under the new file's name.** `CloseSgbdFs` runs
  inside `ExecuteJobPrivate` after `SgbdFileName` has changed (`Net:3003`, `:5634` to `:5637`),
  so `results17_5`, `_6` and `_7` log cmd_test2's `ENDE` as `cmd_test1.prg`'s. The follower runs
  an exit job from the SGBD the run's previous job ran in (test "follow: an exit job runs ENDE
  of the SGBD the run's last job ran in, whatever file its line names"). Task 8's review checked
  the rule against upstream and the golden data.
- Arguments are cleared only when an own job ends, as `ExecuteJob`'s finally does
  (`Net:5716` to `:5748`): `results12`'s `INITIALISIERUNG` reads the standard arguments after
  `ident` has ended.
- One error is named `EDIABAS_SEC_LAST` in the reference: for a number with two names, .NET's
  `ToString()` picks one. `errorNames` records which (199 `EDIABAS_NET_LAST`, 349
  `EDIABAS_RUN_LAST`, 399 `EDIABAS_SEC_LAST`, and for 59, 89, 119, 149 and 249 the numbered name).

### The fixture `fix_core.prg` (task 2)

- Three jobs were split off where upstream ends a job early: `CORE_MISC_ERR` (`break` unmasked,
  BIP-0008), `CORE_DIVS_ERR` (`Int32.MinValue / -1` raises BIP-0007 even with every trap bit
  masked, `EdOp:459` to `:500`) and `CORE_FLOATS_ERR` (`flt2a` at precision 17 ends `failed`).
  .NET tests `Fixture_core_runs_every_opcode_corpus_a_cannot_reach`,
  `Fixture_core_uses_no_opcode_outside_plan_2`, `Fixture_core_jobs_keep_to_their_groups`.
- **The trace itself sets errors.** Building the text of an out-of-range indexed operand calls
  `SetError(BIP_0001)` (`Net:283`, `:349`, through `GetOpText`), so a traced step can log three
  `SetError:` lines, and an unmasked one ends the job before its `>` line. A traced and an
  untraced run can differ in their trap state. Tests "logStep: the SetError lines an indexed
  operand's text causes come before its step, three for a write past ArrayMaxSize" and
  "logStep: an unmasked error raised while the step's text is built ends the job before the
  step is logged".
- `FILE_PRESENT` records `TRAPPED=0` after an `fopen` that succeeds, which the P1 review asked
  for (.NET test `Fixture_fopen_traps_only_when_it_fails`).
- A masked `SetError` does not make the coverage runner run `INITIALISIERUNG` again for the next
  job, though `SetError` clears `_sgbdFileResolveLast` (`Net:4155`).

### BESTDIS (tasks 3 and 7)

- BESTDIS cannot list a file with -1 at header 0x94, 0x7C or 0x84: it seeks without checking
  (`Program.cs:527`, `:501`, `:424`). That includes both fixture SGBDs, so the golden file holds
  upstream's five files only, and such a file's hash line is `error  <name>` with the reason on
  stderr. Tests `Fixture_SGBDs_cannot_be_listed_by_BESTDIS` (.NET) and "fix_core.prg and
  fix_files.prg are refused, as BESTDIS refuses a file with no version info or uses list" (Zig).
- "Last Changed" reads 0x24 bytes from 0x48, which runs into the package version at 0x68
  (`Program.cs:536`). A table with no columns prints "HEA" and "LIN" (`:466`, `:489`). Tests "the
  header: version info, the description's lines before the first job, uses, SSIZE; then a job's
  comments" and "a table: TBEG, HEAD, LINE, TEND; with no columns its HEAD and LINE lose their
  last two characters".
- The uses count, job count and description length are read plain, the table count XORed.
  `jb` and `jnc` never print (they repeat 0x0E and 0x0F after `jc` and `jae`). A description
  line longer than 1,097 bytes is cut there (ported, not pinned by a test). BESTDIS's
  `StartsWith("JOBNAME:")` depends on the culture, the port compares bytes, and no corpus file
  shows a difference.

### Error codes and numbers (task 4)

- **.NET's `{0}` of a double switches to exponent form at 1E+17 on dotnet 10**, not at 1E+15
  as the plan said (test "doubleToString is .NET's").
- **Custom-format rounding is two steps**: 15 significant digits, ties to even, then the
  format's places, ties away from zero. 2.675 with "0.00" gives "2.68" (test "every
  formatResult case", 7,434 cases).
- `Math.Round(x, digits)` throws for digits above 15, so `roundToSignificantDigits` returns the
  value unchanged there and `flt2a` fails as upstream does (test "roundToSignificantDigits is
  upstream's").
- `FormatResult` ignores the result type and looks only at the value's .NET type. For a text
  value every format letter but T reads the text with `StringToFloat`, so "0x1F" formatted `D`
  is "0". Format white space is .NET's `\s` over Windows-1252: tab to CR, space and 0xA0.
- The implementer also compared 12,466 doubles, 60,022 parse inputs and 18,800 `FormatResult`
  calls against dotnet 10, with no mismatch. Those runs are not committed.

### The run-time view (task 5)

- **Uses are read one level deep** (`ReadAllJobs`, `Net:4842`): a used file's own uses list is
  never read, so there is no chain and no depth to cap. A file loaded once is not loaded again.
  Tests "a file that uses itself: uses are read one level deep, as upstream" and "a used file's
  own uses list is not followed: A uses B, B uses C, and C's jobs are not A's".
- A used file is asked for as `name.prg`, lower-cased, never `.grp` (`Net:4844`). Only the
  opened file falls back to `.grp`. A missing or unreadable used file is left out (`:4853` to
  `:4863`). Tests "a used group file is missing: a used file is only ever a .prg", "a used file
  that is missing", "a used file that cannot be read as an SGBD is left out, as one that is
  missing".
- `Unit.bip_version` is one number. The trace's "Version BIP=…, EDIABAS=…" line formats `{0}`
  twice (`Net:5647`), so its EDIABAS value is the file's BIP version again. Test "the BIP version
  is the version info's first three bytes, the fourth not read".
- A used file's string register size is its own (`GetJobList` reads 0x18 from that file,
  `Net:4900`). A job's code offset is not checked when the file opens, and the magic is not
  checked at all. Names are trimmed of NULs at the end only (test "quirk: a name is trimmed of
  NULs at its end only, as TrimEnd('\0')"). A negative job count means no jobs.

### The machine, operands and the trace line (task 6)

- An indexed read sees the register's whole buffer, not its length (`Net:254`, `:315`), so a
  read past the length sees bytes left by an earlier, longer string (test "an indexed read past
  the string's length sees the bytes left there"). An indexed write zero-fills from the length
  (`Net:536`, test "an indexed write zero-fills from the string's length, over the bytes left
  there").
- String buffers only grow (`Net:1536`): a job keeps the largest buffer any job asked for (test
  "a job's string registers have its file's string size").
- A value written through an index repeats bytes 0 to 3 past the fourth, from C#'s masked shift
  (`Net:526`, test "quirk: a value written through an index with more than four bytes repeats
  them (C#'s masked shift)"). Index plus increment, and index plus length, wrap as a uint.
- The operand check at `Net:340` tests the wrong field and cannot be observed (test "the operand
  check that tests the wrong field (EdiabasNet.cs:340) is copied").
- `GetOpArgText` writes no `$` before the index in two indexed forms, a string register naming
  an integer register prints nothing, and `SetError` logs `EDIABAS_ERR_NONE` too (`Net:4142`).

### The run loop and the core opcodes (task 8)

- `atsp`'s `index < 0` check is dead (`EdOp:299`): a position below the length is .NET's index
  out of range. `move` reads an indexed source twice into a non-string target (`EdOp:1319`,
  `:1333`), so a read past `ArrayMaxSize` logs BIP-0001 twice. Tests "atsp reads the stack
  top-first at pos - len without popping; pos below len is an index out of range, not
  upstream's dead check (EdOperations.cs:299)" and "quirk: move reads an indexed source twice
  into an indexed target, so a read past ArrayMaxSize sets BIP_0001 twice (EdOperations.cs:1319,
  :1333)".
- `jnt` with no bit tests only `>= 0x40000000`, so after an ordinary error it still jumps.
  `jt #32` reads bit 0. `sett #0` stores 0x40000000 (`EdOp:1481`, `:1555`, `:2119`). Test "jt and
  jnt: a bit number, #32 for bit 0, 0 for sett #0's 0x40000000; with no bit jt any trap, jnt
  only 0x40000000 and up (EdOperations.cs:1555, :1481)".
- `eerr` and `generr` raise, not set: the trap mask does not matter (`EdOp:526`, `:1265`).
  `gettmr` into a byte stores the mask's low byte. `move` into a string register keeps the
  longer length (`EdOp:1320`). `swap` works on the whole buffer and sets no flag.
- The implementer changed `jnt` to `jt`'s test once, as a check of the follower: the fixture
  test failed at `CORE_MISC` line 45. The change was not committed.

### Arguments and shared memory (task 9)

- `parl` clears Zero for any non-empty argument, number or not, and never sets S (`EdOp:1765`).
  `parb` and `parw` are `parl`, keeping the low bytes. An index of 0 wraps and reads as no
  argument. Tests "parl: the argument's value and Zero clear; a missing or empty argument gives
  0 and Zero set (EdOperations.cs:1765)" and "parl of text that is not a number: …".
- `pars` touches only Z. `pary` clears Z before its write can fail. Arguments split at every
  `;` and are never trimmed. Binary arguments are Windows-1252 text to the text opcodes.
- `shmset` accepts the empty key, and `shmget` sets only C. Upstream's shared memory is per
  process, the follower's per run: no reference run reads another run's key (checked line by
  line).
- The standard arguments: `init`, `exit` and `ident` jobs read `ArgBinaryStd`, which the steps
  file's job line already holds (test "init and exit jobs read the standard arguments the
  follower gives them").

### Strings (task 10)

- `strcmp` sets Zero when the strings differ (`EdOp:2309`, test "strcmp sets Zero when the
  strings differ (quirk)"). `strcat` counts the target's terminator in its room check
  (`EdOp:2300`, test "strcat counts the terminator (quirk)"), and a first operand longer than
  `ArrayMaxSize` makes `Substring` throw, ending the job `failed`.
- `scat` keeps the first terminator in the middle. `scut`'s count includes the terminator.
  `slen` counts the terminator, `strlen` does not. `spaste` at or past the length does nothing.
  `srevrs` moves the terminator to the front, and its type message is `OpSpaste`'s. `stoken`'s
  empty token is no bytes and no terminator. Tests named for each opcode in `ops_string.zig`.
- `serase`'s end is start plus count as a uint, so a count that wraps removes nothing (test
  "serase's end is start + count as uint: a count that wraps past 2^32 removes nothing
  (quirk)").
- The capacity edge: `ssize` is 1,024 but every opcode stops at 1,023 (`ArrayMaxSize`,
  `Net:2935`). A string size of 0 makes `ArrayMaxSize` wrap and the buffer is the only bound
  (tests "a result longer than the register is BIP_0001; the register's capacity edge is
  upstream's (quirk)" and "a string size of 0: ArrayMaxSize wraps and the register's buffer is
  the bound; nothing crashes").

### Arithmetic, logic and shifts (task 11)

- **C#'s 5-bit shift mask never shows**: every shift handler guards a count at or past the
  width before shifting (`EdOp:191`, `:236`, `:1611`, `:1656`). The roadmap expected the mask.
  Test "shift counts at or past the width are guarded before the shift, so C#'s 5-bit count
  mask never shows (quirk)".
- `divs` divides zero-extended B and I operands as Int32 (test "divs divides zero-extended
  operands (quirk)"), and raises BIP-0007 for zero, for `Int32.MinValue / -1` and for a length
  other than 1, 2 or 4, whatever the trap mask (test "divs by zero, and Int32.MinValue by -1,
  raise BIP_0007 whatever the trap mask; nothing is written (EdOperations.cs:493)").
- `subb`'s overflow negates the sign bit to itself (test "quirk: subb's overflow negates the sign
  bit to itself, so sign - sign sets V and 1 - sign does not (EdOperations.cs:2380)"). `addc` and
  `subc` add the carry to the second operand as a uint, so on L all ones plus a carry is 0 and
  the carry out is lost (test "quirk: addc and subc add the carry …").
- `mult`'s high part is `(UInt64)(uint)result >> width`: sign-extended for B and I, always 0
  for L. `comp` and `test` take an immediate first operand. A string first operand's length is
  the width.

### Conversions and floats (task 12)

- **`fadd`, `fsub`, `fmul` and `fdiv` call `SetError` twice for an unmasked BIP-0011**: the
  opcode's catch calls it again (`EdOp:615`, `:931`, `:903`, `:659`). Found by the follower, as a
  mismatch in `results11`'s `TEST_FSUB_FLAGS`. Test "fadd, fsub, fmul and fdiv: the IEEE result;
  one not finite is SetError BIP_0011, stored when masked".
- `flt2a` above precision 15 fails for any value but zero (test "quirk: flt2a above precision 15
  fails for any value but zero, as Math.Round throws (EdiabasNet.cs:7186)"). It cuts its text
  after the precision-th digit, counting the leading 0 and the exponent's digits. 1e15 at
  precision 15 formats as "100000000000000": the cut alone does that, which corrects task 2's
  reading (test "flt2a: precision set by setflt, the digit cut upstream makes").
- `flt2fix` saturates as .NET 10's `(uint)` cast (test "flt2fix of NaN, infinity and a value
  beyond 32 bits saturates as .NET 10's (uint) cast"). On older .NET the reference would differ.
- `a2fix` clamps above `Int32.MaxValue` to `$FFFFFFFF` (test "a2fix clamps to 32 bits as OpA2Fix
  does"). `hex2y` never sets carry, its catch is dead (test "hex2y: pairs of hex digits, the odd
  one dropped; anything else is no bytes, and carry is always cleared").
- `a2y` gives one zero byte for text cut to nothing ("xyz") and none for "" (test "a2y: hex bytes
  split by space, ',' and ';'; an empty field is zeros; the text is cut, a field over a byte stops
  it"). `a2flt` raises BIP-0011 for text that is not a number only when `CompatMode` is 0.
  Upstream's default is 1 (`Net:3245`), held in `Machine.compat_mode`.
- A NaN's payload crosses the single conversions as dotnet 10 on arm64 gives it (test "a NaN's
  payload crosses the single conversions as .NET's does: quieted, the top bits kept").

### Departures from the plan, each ruled on while building

- The steps file has a fourth job kind (`ident`), writes the Ecu folder `<ECU>`, leaves a job
  the trace stops inside without an end line, and clears arguments only when an own job ends.
  Fixture strings hold no newline (a newline would split a step line).
- There is no 16-level uses cap: upstream reads uses one level deep, so there is nothing to cap.
- The exponent switch is at 1E+17, the rounding is two steps, and `formatResult` has no cap on
  a format's width.
- Three `_ERR` fixture jobs were split off. `flt2a` and `a2fix`'s clamp are covered by fixture
  jobs, not `numeric-cases.json` entries.
- BESTDIS's golden file holds upstream's five files only. Corpus b's folder is
  `~/ediabas-ecu/Ecu`.
- `zig build` has a `core-tests` step: the default install and `zig build fixtures` wait for
  every test but the dev runner's CLI tests, so the default install does not compile
  `ediabasd-run`. `zig build test` and `zig build runner` run all of them.
- Tasks 10 to 12 ran in sequence, not side by side: on separate branches, tasks 11 and 12 could
  not be followed past `strcmp` and `scmp`.
- Task 13 added `Followed.per_run`, `TraceSink` and `followTo`/`followTextTo` to the follower for
  `follow`'s per-run lines and `--trace`, and a build option giving the runner's CLI tests the
  path of `trace-offline.txt.gz`. With `--trace`, a run's file holds every line the Zig run loop
  wrote, its `SetError:` lines included, up to and including the line that differed or the `>`
  line of the opcode the run stopped at.

## 18. The bounds this engine adds

Where EdiabasLib has no bound and its absence would be a crash or unbounded memory in Zig. Each
is listed in [ediabasd/README.md](../../ediabasd/README.md#how-it-differs-from-the-net-engine).
No reference run reaches one.

- The stack holds at most 65,536 bytes: a push past it fails the job (upstream's `Stack<byte>`
  grows without end). Tests "the stack holds 65536 bytes; popping an empty one is Failed" and
  "push until the stack cap is failed, not memory growth".
- The program counter and every operand stay inside the file: a jump outside it, or an operand
  that runs past its end, fails the job. Upstream ends the same way, through an
  `EndOfStreamException`. Tests "a jump outside the file is failed" and the decode tests.
- A string register size above `Int32.MaxValue` fails the job at its start. Upstream's array
  allocation throws there too, but outside the job's try, so it logs no `executeJob Exception:`
  line.
- A program holds at most 65,536 units (the opened file and the files it uses): a file that uses
  more than 65,535 others is `NotSgbd`. Upstream has no such limit.

- A string register size above 1 MiB fails the job at its start, after the `Int32.MaxValue`
  check above. The largest of the owner's 1,603 SGBDs is 65,536 bytes (1,557 leave it at 0, the
  1024 default). Upstream allocates and clears 16 buffers of up to 2 GiB each job. Test "a string
  register size above the cap fails the job at its start; the cap itself runs".
- The shared memory holds at most 1,024 keys and 16 MiB of keys and values: a `shmset` past
  either fails the job and leaves the store as it was. Upstream's dictionary grows by one entry
  per new key. Test "shared memory: past max_keys or max_bytes a set is Full and changes
  nothing".
- `formatResult` gives null for a format whose `L1` or `L2` is above 1,024. Upstream pads to any
  width `Convert.ToInt32` reads. The widest format in the coverage jobs is 10, and in
  `numeric-cases.json` 12. Test "a format width or digit count above max_format_length is null;
  at it, padded".

Decided by Ryan on 2026-12-05; these three were open until then.

## 19. What this does not cover

- **Results, tables and orchestration** (I6 to I8, plan 3). The 16 quiet opcodes run as nothing,
  so no result is stored and nothing here compares a job's results. No table is read at run
  time. Jobs are run in the steps file's order: nothing here resolves a group, runs
  `INITIALISIERUNG` on its own, or answers a job request.
- **The three runs that stop**: `results10`, `results11` and `results32` are compared up to
  their first table opcode, which leaves 15,880 of corpus a's 58,920 steps uncompared (the stop
  steps' own `>` lines are compared but not counted). `results11` after `TEST_CFG_FLAGS` has no
  reference at all: the SGBD closed the trace there.
- **`fix_files`** past its first `cfgsg`, and the `<ECU>` substitution the follower needs there.
- **Corpus c** (`INITIALISIERUNG` of every `.prg` on a capture interface): plan 3.
- **Failure messages.** `end failed` carries no message, so a job that fails for another reason
  than upstream's would pass. Messages of .NET's own exceptions are written as .NET words them,
  without their `(Parameter '…')` suffix.
- **`run --jobs … --out`** for the Zig runner (coverage run's flags): plan 3, with results.
- **`date`'s week of year**, with the `date` opcode: plan 3.

Found in the final review and fixed, so no longer open: changing `fix_core.prg` was a build loop.
The build option `-Dfixtures_untested=true`, which the .NET tests pass only under
`BIMMER_WRITE_FIXTURES=1`, breaks it (steps in `dev/golden/README.md`).

---

# Part 4: jobs and the outside

Plan: [Zig interpreter: jobs and the outside](../superpowers/plans/2026-12-05-zig-interpreter-jobs-outside.md),
the roadmap's phase P2, units I6 to I8
([remaining roadmap](../superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md), with
its [amendments from plan 3](../superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md#amendments-from-plan-3-2026-12-06)).
Plan 2 left 71 opcodes behind a `Host` seam. This plan ports them 1:1 from EdiabasLib at
`5e9efc532`, quirks included: results, config, tables, the clock and waits, the plugin opcodes,
user files and the interface. Above them it ports EdiabasNet's job level: open an SGBD, run
`INITIALISIERUNG` and `ENDE`, resolve a group through `IDENTIFIKATION`, run a job of a used
file, three virtual jobs, set 0. The dev runner `ediabasd-run` gains `run`, which writes the
record `coverage run` writes for each job, and `init-census`, which writes corpus c's rows. How
to run the tools: [dev/README.md](../../dev/README.md#ediabasd-run-the-zig-runner).

The installed `ediabasd` does not change. `job` and `jobs` still answer `no_interpreter`, and
section 28 says which tests hold that.

**Nothing here talks to a car.** Every engine run used the offline interface or the capture
interface, which connects in memory and stops a job at the first call that would reach a car. No
device was opened, and the VM was not used. Corpora b and c (the owner's Ecu folder) were read at
the desk on the capture interface, and their outputs were written outside the repo. Only totals
and classes from them are written here.

Status: built (2026-12-05 to 2026-12-06), on branch `native/zig-5-interp-jobs`. It is not yet
merged, and the whole-branch review has not run yet.

- Corpus a: `ediabasd-run run` writes the .NET engine's record for all 217 jobs (`coverage
  compare --exact`, and byte-identical files). The engine-driven follower holds all 125 runs,
  58,920 steps and 424 job lines to the .NET trace.
- The tail and the fixtures: identical, but for the one planned difference (`FILE_OUTSIDE`,
  decision C).
- Corpus c: 1,246 of 1,251 rows identical. The other 5 differ by one class: names this engine
  refuses (README D32, section 24). The roadmap's P2 pass line asks for corpus c "identical for
  every file", so those 5 rows wait for Ryan's ruling (section 27).
- Corpus b: identical again.

Reviews: each of the 14 tasks passed an independent review. Tasks 1, 4, 7 and 14 passed the
first time. The other ten took a fix round each (task 10 took two). Across the task reviews that
was 19 Important findings, 1 Critical (task 10, section 25) and one spec divergence (task 5), all
closed. The Minor findings left open are listed in section 28.

## 20. Commands, versions and the suites

| | |
|---|---|
| Repo | branch `native/zig-5-interp-jobs`, cut from `main` at `648739a`. `main` was merged in twice: at `9244d9a` (main `c52f73d`, before task 5) and at `356f930` (main `1b498c0`, before task 15) |
| Zig | 0.16.0 |
| .NET | SDK 10.0.404, EdiabasLib at `third_party/ediabaslib` `5e9efc532` |
| Node | v24.16.0 |

Every suite of the house rules' list was run on 2026-12-06 on the merged tree (the branch
holding `main` `1b498c0`), at `9e30e7c` with task 15's fix round in the working tree (docs, and
one comment in `ediabasd/src/dev/run_main.zig`). They ran one at a time, in the foreground, each
through the load gate (`.superpowers/sdd-common/gated.sh`), with the Zig build caches in temp
space. Each passed on its only run; nothing was re-run.

The final fix wave (after the whole-branch review) ran again, on 2026-12-06, the suites its
changes reach: `zig build fixtures`, the ediabasd suite on the Mac, `check-linux`,
`dev/linux-suite.sh ediabasd`, `zig fmt --check ediabasd`, `dev/coverage.Tests`,
`dev/census.Tests`, `typecheck:dev`, `test:dev`, `dev/test_serve.py` and
`dev/check-no-bmw-files.sh`, the same way. Their rows below are the fix wave's counts (marked
"fix wave"); the other rows are task 15's, for suites whose code the fix wave did not touch.
Each passed on its only run.

Its second round (after the fix wave's re-review: the R-nointerp test extended, a link to nothing
refused by `follow --trace` and `coverage run`, the FIFO test's last assertion) ran, on
2026-12-06, the ediabasd suite on the Mac, `check-linux`, `dev/linux-suite.sh ediabasd`,
`zig fmt --check ediabasd`, `dev/coverage.Tests`, `dev/census.Tests`, `test:dev` and
`dev/check-no-bmw-files.sh`, the same way; rows marked "second round". Each passed on its only
run. The ediabasd count stays 640: the new cases are inside existing tests.

| Suite (command) | Result |
|---|---|
| `kline`: `zig build test --summary all` | 128 of 131 passed, 3 skipped (platform skips) |
| `gate`: `zig build test --summary all` | 47 of 47 |
| `ediabasd`: `zig build test -Drequire_test_ecu=true --summary all` (Mac) | fix wave and second round: 629 of 640 passed, 11 skipped: the tests that need a case-sensitive folder (fix wave, `zig build fixtures` before it: 600 of 610, 10 skipped, the runner's CLI tests not among them) |
| `ediabasd`: `zig build check-linux` | fix wave and second round: 8 of 8 steps |
| `dev/linux-suite.sh all` (Docker, Linux 6.6 aarch64, as uid 1000) | kline 127 of 131 (4 skipped); gate 47 of 47; ediabasd 633 of 633, none skipped. Fix wave and second round, `dev/linux-suite.sh ediabasd`: 640 of 640, none skipped |
| `zig fmt --check ediabasd` | fix wave and second round: clean |
| `dotnet test engine/EdiabasLib.Native.Tests` | 44 of 44 |
| `dotnet test engine/ediabasd-net.Tests` | 199 of 199 |
| `dotnet test vm-agent/EdiabasAgent.Tests` | 2,045 of 2,045 |
| `dotnet test dev/coverage.Tests` | fix wave: 90 of 90; second round: 91 of 91 (the link-to-nothing test) |
| `dotnet test dev/census.Tests` | fix wave and second round: 36 of 36 |
| `npm --prefix mac-mcp run typecheck` | exit 0 |
| `npm --prefix mac-mcp run typecheck:dev` | fix wave: exit 0 |
| `npm --prefix mac-mcp test` | 2,110 in 49 files |
| `npm --prefix mac-mcp run test:dev` | fix wave and second round: 251 in 14 files |
| `npm --prefix vm-watch run typecheck` | exit 0 |
| `npm --prefix vm-watch test` | 194 in 7 files |
| `python3 -m unittest dev/test_serve.py` | fix wave: 81 tests, OK |
| `dev/check-no-bmw-files.sh` | fix wave: exit 0 |

`zig fmt --check` on `kline` and `gate` names three files (`kline/src/recording.zig`,
`kline/src/sys/linux.zig`, `gate/src/ini_cases_test.zig`). They are identical to `main`'s, and
this plan does not touch them.

`ediabasd` had 379 tests when the plan began (task 1's run). It has 640 now (633 at task 15,
and 7 the fix wave added), a number that includes the tests `main`'s two merges brought. The Mac
skips 11 of them, and the Linux suite skips none.

`test:dev` failed two timing tests in `dev/test/engine-diff.test.ts` under load in tasks 2, 9
and 13, before the branch held `main`'s PR #67, which fixed that class. Each passed when run
again alone. On the merged tree it passed on every run of this task (three).

## 21. The golden files

New and changed in this plan. Each file is written by its .NET test under
`BIMMER_WRITE_FIXTURES=1` and compared by the same test otherwise
([dev/golden/README.md](../../dev/golden/README.md)). The counts were read from the files as
committed. A "job line" is a steps file's `job FILE NAME KIND ARGS` line.

| File | What | Count | Written by |
|---|---|---|---|
| `tail-offline.jsonl`, `tail-capture.jsonl` (new) | `dev/coverage/tail-jobs.json` on offline and on capture: `results11_tail` (`results11`'s 21 jobs after `TEST_CFG_FLAGS`, on a fresh engine) and `group_twice` (the group, another SGBD, the group again) | 24 records each | `GoldenTests.cs` |
| `tail-capture-calls.jsonl` (new) | the capture interface's calls per job (`coverage run --calls`) | 24 lines | `GoldenTests.cs` |
| `trace-tail-offline.txt.gz`, `trace-tail-capture.txt.gz` (new) | their level-3 traces as steps files | 2 runs and 37 job lines each (24 own, 8 init, 4 exit, 1 ident), 37 end lines (36 ok, 1 failed: `TEST_IFACE_FLAGS`). 10,991 and 20,390 `>` lines, 2 and 0 `SetError:` lines | `TraceGoldenTests.cs` |
| `fixtures-offline.jsonl` | gains `fix_host`, `fix_iface` and `fix_clock` | 51 records (16 before) | `GoldenTests.cs` |
| `fixtures-capture.jsonl`, `fixtures-capture-calls.jsonl` (new) | the fixtures on capture, and their calls | 51 records, 51 lines | `GoldenTests.cs` |
| `trace-fixtures.txt.gz` | gains `fix_host` and `fix_iface` (`fix_clock` is `"trace": false`) | 4 runs, 54 job lines (50 own, 4 init), 54 end lines (39 ok, 3 error, 12 failed), 1,830 `>` lines (1,335 before), 43 `SetError:` lines. Its first 2,727 lines are the old file, unchanged | `TraceGoldenTests.cs` |
| `trace-fixtures-capture.txt.gz` (new) | the same on capture | 4 runs, 54 job lines, 54 end lines (38 ok, 3 error, 13 failed), 1,843 `>` lines (`fix_iface` 263, where offline has 250), 24 `SetError:` lines | `TraceGoldenTests.cs` |
| `trace-offline.txt.gz` | an `exit` job line now names the file the `ENDE` closes, which `TraceSteps` works out from the trace. Upstream's own line names the new file | 3 lines changed (`results17_5` to `_7`). Still 58,920 `>` lines and 424 job lines | `TraceGoldenTests.cs` |
| `numeric-cases.json` | gains `date`: `OpDate`'s five bytes on 9 dates | 2007-12-31 is `1F0C073501`, week 53 (.NET's rule, where ISO 8601 says week 1) | `NumericCasesTests.cs` |
| `json-escaping.txt` (new) | how `coverage run`'s two JSON writers escape a string. The calls file uses System.Text.Json's default encoder, the records `UnsafeRelaxedJsonEscaping` | 9 and 345 escaped BMP ranges, 145 cases | `JsonEscapingTests.cs` |
| `init-rows.jsonl` (new) | `census concepts DIR --rows` on a copy of upstream's five test SGBDs: each `.prg`'s `INITIALISIERUNG` on capture | 4 rows (the four `.prg`, each `no_xsetpar`) | `dev/census.Tests/ConceptCensusTests.cs` (`InitRowsTests`) |

The fixture SGBDs this plan adds (`ediabasd/src/testing/fixtures.zig`):

- `fix_host.prg`, 7 jobs: `etag` with and without a results request, the 9 plugin opcodes,
  `wait` and `waitex` 0, the config opcodes, `ergsysi`, and a result name stored twice.
- `fix_iface.prg`, 18 jobs: one for each of the 15 interface opcodes that end a job on offline or
  capture, plus `IFACE_CONNECT`, `IFACE_SETPAR` (8 parameter blocks) and `IFACE_AWLEN` (3).
- `fix_clock.prg`: `date`, `time` and `ticks`, their values written `<volatile>`.

Between them, the corpus a trace, the tail and the fixtures give every one of the 71 host
opcodes a step-level reference on the interfaces it can run on.

## 22. What was built

| Unit | File (`ediabasd/src/`) | What |
|---|---|---|
| I6 | `interp/results.zig`, `interp/ops_results.zig` | result values, sets, set 0, the results request, progress. 15 opcodes |
| I6 | `interp/props.zig` | EdiabasNet's config properties (not `config.zig`'s). `cfgig`, `cfgsg`, `cfgis` are in `ops_env.zig` |
| I6 | `interp/tables.zig`, `interp/ops_tables.zig` | tables as EdiabasLib reads them at run time, and a cache per open SGBD. 8 opcodes |
| I8 | `interp/clock.zig`, `interp/ops_env.zig` | local time and sleep through `std.Io` (a fixed clock for tests), the waits, the 9 plugin opcodes, the config opcodes. 17 opcodes |
| I8 | `interp/files.zig`, `interp/ops_files.zig` | user files: read-only, only in the Ecu folder (decision C). 8 opcodes |
| I8 | `interp/iface.zig`, `iface_offline.zig`, `iface_capture.zig`, `interp/ops_iface.zig` | the interface table, `OfflineInterface` and `CaptureInterface` in Zig. 23 opcodes |
| I7 | `interp/host.zig` | `JobHost`: one job's state and the 71 opcodes dispatched. `runJob` is ExecuteJobPrivate's job sequence |
| I7 | `interp/engine.zig` | EdiabasNet's job level: resolve and open, `INITIALISIERUNG`, `ENDE`, groups, base-file jobs, set 0, cancel, one shared memory per process. `Engine.call` is `Program.cs`'s per-job sequence, written once |
| I7 | `interp/vjobs.zig` | `_JOBS`, `_JOBCOMMENTS`, `_VERSIONINFO` |
| proof | `testing/trace_follow.zig` | the follower on the real job host (`follow`), and driven by the engine (`followJobs`) |
| H1 | `dev/run_jobs.zig`, `dev/init_census.zig`, `dev/run_main.zig` | `ediabasd-run run` and `init-census` |
| reference | `dev/coverage/Program.cs`, `TraceSteps.cs`, `CoverageModel.cs`, `tail-jobs.json`; `dev/census/ConceptCensus.cs`; `engine/EdiabasLib.Native/CaptureInterface.cs` | `coverage run --interface capture --calls`, the job-list key `trace`, `census concepts --rows`, and `CaptureInterface` keeping the last answer-length array |

Of upstream's 184 opcodes, 168 are now implemented: the 97 of plan 2 and the 71 here. The 16
that upstream leaves unimplemented fail as upstream's do. 165 of the 168 ran under comparison
with a .NET trace. The other 3 are `date`, `time` and `ticks`: a golden trace holds no clock
value. `date`'s arithmetic is held by `numeric-cases.json`'s vectors, and all three are held by
Zig tests on a fixed clock (test "every one of the 168 implemented opcodes ran under comparison,
but date, time and ticks").

## 23. The pins, as measured

Each pin is a test's.

**The follower on the job host** (`follow`: each job the steps file names, in its order). Every
run of every trace is followed to its end:

| Trace | Runs | Steps compared | Test |
|---|---|---|---|
| corpus a (`trace-offline.txt.gz`) | 125 of 125 | 58,920 | "corpus a: 125 runs followed to their end, 58,920 steps, no mismatch" |
| tail, offline / capture | 2 of 2 / 2 of 2 | 10,991 / 20,390 | "the tail on offline and on capture: every run to its end, the steps task 1 pinned, no mismatch" |
| fixtures, offline / capture | 4 of 4 / 4 of 4 | 1,827 / 1,840 | "the fixtures on offline and on capture: every run to its end, the steps task 2 pinned, no mismatch" |

In corpus a, `results11`'s trace ends inside `TEST_CFG_FLAGS`: its `cfgis "IfhTrace"` closes the
.NET trace (`Net:3705`). That is the end of the run's reference, and the follower counts the run
as followed to its end. Corpus a runs 118 opcodes under comparison, 92 core and 26 host (test
"corpus a runs 118 opcodes under comparison"); plan 2 ran 75.

The fixtures' steps are the file's 1,830 and 1,843 minus 3: decision C's `FILE_OUTSIDE`. The .NET
engine opens `/etc/hosts` and runs on. This engine refuses the open, and the job ends there. Its
last three steps (`ergi`, `fclose`, `eoj`) are not compared. Every follow replaces that job's
lines by name, once (`trace_follow.withFileOutside`), and a test shows that without it the first
mismatch is exactly that `fopen`. The replacement also rewrites one line of the next job,
`FILE_PRESENT`: its first `fopen` line shows `I0` before the opcode writes it, and that register
holds `$FFFF` here (left by `FILE_MISSING`, since the refused open wrote nothing) where the .NET
engine's open had written `$0`. That line too must occur exactly once. Per run: `fix_core` 1,289, `fix_files` 43, `fix_host` 245,
`fix_iface` 250 on offline and 263 on capture.

**The follower driven by the engine** (`followJobs`, `follow --jobs`). The engine reads the job
list and decides itself which jobs run: `INITIALISIERUNG`, `ENDE`, a group's `IDENTIFIKATION`,
the virtual jobs. Every job line and end line it writes is compared, besides every step:

| Trace | Job lines (own, init, exit, ident) | End lines | Steps | Test |
|---|---|---|---|---|
| corpus a | 424 (176, 128, 119, 1) | 423 | 58,920 | "followJobs, corpus a: 424 job lines (128 init, 176 own, 119 exit, 1 ident), 58,920 steps, every end line, no mismatch" |
| tail, offline and capture | 37 (24, 8, 4, 1) each | 37 | 10,991 / 20,390 | "followJobs, the tail and the fixtures, on offline and on capture: no mismatch" |
| fixtures, offline and capture | 54 (50, 4, 0, 0) each | 54 | 1,827 / 1,840 | the same test |

Corpus a has 423 end lines, not 424, because `results11`'s `TEST_CFG_FLAGS` has none. Its trace
closes inside that job, so the run's later 21 jobs are not run by the follower. `tail-jobs.json`
holds them (the tail's pins above). The same pins are held for the CLI by the test "ediabasd-run
follow on every committed golden trace, with its job list, interface and folder: exit 0, each
pin".

**`ediabasd-run run`'s records** against the golden files, by `coverage compare --exact` and by
`cmp` (task 12, and the CLI tests in `ediabasd/src/dev/run_main.zig`):

| Job list, interface | Records | Calls file |
|---|---|---|
| corpus a, offline (`coverage-offline.jsonl`) | 217 of 217, byte-identical | |
| tail, offline | 24 of 24, byte-identical | |
| tail, capture | 24 of 24, byte-identical | `tail-capture-calls.jsonl` byte-identical |
| fixtures, offline | 50 of 51 | |
| fixtures, capture | 50 of 51 | `fixtures-capture-calls.jsonl` byte-identical |

The one fixture record that differs on each interface is `fix_files`' `FILE_OUTSIDE`. The .NET
engine gives ok. This engine gives `66 BIP-0006: BEST FILE ERROR` with no sets: decision C
(README D22), the one planned difference. The tests pin it to that one line, applied exactly once.
Every record matched on the first run, so no port fix came out of the comparison. The JSON
escaping fix of section 25 came from task 12's review, not from a differing record.

The edge "calls made by `ENDE` at dispose appear on no job's calls line" is proven by a CLI test
on two built SGBDs (ruling R-dispose).

## 24. Corpus c and corpus b

**Corpus c** is the `INITIALISIERUNG` of every `.prg` in the owner's Ecu folder
(`~/ediabas-ecu/Ecu`), each on a fresh engine with a capture interface. Two tools ran it, one
process at a time, at the desk (task 13): `census concepts --rows` (.NET) and `ediabasd-run
init-census` (Zig). Their outputs were written under `~/m3/c`, outside the repo. Before the
first run, both tools were checked to refuse an output inside the folder. The folder's listing
after the runs equalled the one before: 1,604 entries, so the folder was unchanged.

| | .NET (`census concepts --rows`) | Zig (`ediabasd-run init-census`) |
|---|---|---|
| rows | 1,251 | 1,251 |
| `ok` | 1,233 | 1,228 |
| `no_xsetpar` | 17 | 17 |
| `job_error` | 0 | 0 |
| `error` | 1 | 6 |
| stopped by the capture interface (`"stopped: MEMBER"`) | 147 | 147 |

- 1,246 rows are byte-identical and 5 differ, all of one class.
- In each of the 5, the file's name holds a character outside the rule this engine uses for an
  SGBD name: 1 to 64 ASCII letters, digits and `_`. The characters are a hyphen, a space and
  parentheses. This engine finds no such file, and its row is `error`/`failed`. The .NET engine
  runs these files.
- The rule is the one `ediabasd` has used for SGBD names since its Zig SGBD front (2026-12-01,
  `src/ecu_folder.zig`). It is README D32, proposed for Ryan in task 15's fix round (ruling
  R-namerule); D30 applies it to a group's variant and D20 to `tabsetex`. Whether to widen it is
  in section 27.
- Task 13's fix round ran both tools again. Each wrote rows byte-identical to its own first run,
  the same 5 rows differed, and the folder held no symbolic link.

One difference was found by a first run of 50 files and fixed in the port before the full run:
upstream empties the shared memory when its last engine is disposed (section 25). Before the
fix, 2 of those 50 rows differed.

**Corpus b** was re-run after this plan's changes (task 13). `ediabasd-run listing-hashes` and
`census listing-hashes` gave byte-identical files: 1,604 lines each, 1 error line each.

## 25. Differences found, and how each ended

Each difference was found between the engines or by a review while this plan was built. "Net"
is `EdiabasNet.cs`.

**Fixed in the port, each with its test:**

- **The shared memory is emptied when the last engine is disposed** (task 13, found by corpus
  c). Upstream's static `SharedDataDict` is cleared when its instance count falls to zero
  (`Net:3409`). In the Zig engine, an `INITIALISIERUNG` that reads `shmget` saw what earlier
  files had left. `SharedMemory.attach` and `detach` are now called from `Engine.init` and
  `deinit`. Test "the shared memory is emptied as the last engine on it is disposed, as
  upstream's last EdiabasNet instance empties SharedDataDict (Net:3409)". It failed before the
  fix.
- **The JSON escaping of both writers** (task 12's review). The calls writer wrote a quote as
  `\"` where System.Text.Json's default encoder writes `\u0022`. The record writer escaped fewer
  ranges than `UnsafeRelaxedJsonEscaping`, so a job-list field (`run`, `sgbd`, `job`) holding
  such a character would have been written raw. No committed job list holds one. Both writers
  are now one function that takes its ranges from `dev/golden/json-escaping.txt`, which .NET
  writes. Test "both JSON writers give .NET's text for every case of json-escaping.txt" (143
  cases, both writers; the two lone surrogates cannot be UTF-8 input). Still open: a lone
  surrogate written as `\uD800` in a job list cannot be written by the Zig writers, where .NET
  writes U+FFFD.
- **An input-driven stack overflow in the forced close** (task 10, fix round 1's re-review,
  Critical). With an EcuPath that is not the folder (set by the API, or left by a job's `cfgis`)
  and an open SGBD that has an `ENDE`, the forced close ran `ENDE` through a path that set the
  close flag again: unbounded recursion. The forced close now happens only in the top-level
  `executeJob`, and a nesting guard at 8 turns any re-entry into an ordinary failure. Test
  "README D24: the close an EcuPath not the folder forces runs ENDE once and ends, by the API's
  EcuPath or a job's cfgis".
- **A cancelled job did not call `TransmitCancel(true)`** (task 9's review). Upstream calls it
  on its abort path (`Net:5815` to `:5823`). Now every cancel route calls it. Test "R-canceltx:
  every cancel route calls TransmitCancel(true) before the job's end, and the next job starts
  clean".
- **A cancel was lost** in a wait and in a file lookup.
  - In a wait, task 6's review found that `clock.System.sleep` swallowed `error.Canceled`.
  - In a file lookup, task 9's re-review found that `Files.open` turned a cancel into BIP-0006.
    Task 10 fixed it there and in `tabsetex`'s lookup, which turned one into SYS-0002.
  - Each now re-arms or hands on the cancel. Tests "System: a cancel that
  arrives during a wait is not lost: the next cancelation point sees it", "files: a cancel
  inside the open is handed on as Canceled, never a refusal, and nothing is opened", "fopen: a
  cancel inside the open is handed on as Canceled: …" and "tabsetex: a cancel inside the file's
  lookup or read is handed on as Canceled, never SYS-0002".
- **`ExecuteExitJob`'s wrapper was not ported** (task 10's review). A failure of `ENDE` that is
  not an EDIABAS error must read "ExecuteExitJob" (`Net:5523` to `:5527`). Test "ExecuteExitJob:
  an ENDE that fails with an exception that is not an EDIABAS error fails the job as
  ExecuteExitJob".
- **`close()` with a close pending re-enters `CloseSgbdFs`** (task 10's review). This is a
  copied quirk, and it had no test. In that re-entered close, the new file's `ENDE` raise now
  keeps its own code (BIP-0008), as upstream's does (`Net:5536`), not SYS-0018. Test "quirk:
  close() with a close pending re-enters CloseSgbdFs one level deep, as upstream's does".
- **A table's row count of `0xFFFFFFFF` was refused as corrupt** (task 5's review). Upstream's
  `Rows + 1` wraps to 0, so the table is found, empty. Ported as the quirk. Test "quirk: a row
  count of $FFFFFFFF wraps Rows + 1 to 0: the table is found, with no rows walked and no
  columns".
- **A virtual job's carried system results were per job host** where upstream's
  `_resultSysDict` is engine-wide (task 11's review). Test "R-vjobsys: with no_init_for_vjobs, a
  virtual job first on a newly opened SGBD carries the last job's system results, as upstream's
  engine-wide _resultSysDict".
- **Opening an SGBD fell back between `.prg` and `.grp`** (task 11). OpenSgbdFs opens exactly
  `SgbdFileName` (`Net:3932`), and so does the engine now.
- **Results kept past the SGBD memory a reopen frees** were proven by no test (task 10's
  review): removing the copy still passed. Tests "R-resultlife: the results of the last job
  outlive the SGBD memory a reopen frees" and "R-resultlife: a group's variant and family outlive
  the group SGBD's memory a reopen frees" free into poisoned memory and fail without the copy.
- **Two upper-case tables** (task 3's review), one in `results.zig` and one in `machine.zig`, for
  upstream's `ToUpper`. They matched on all 256 bytes and are now one, in `win1252.zig` (ruling
  R-upper). 0x83 and 0xB5 have their upper case outside Windows-1252, and a test covers both.

**Found to be upstream's behaviour where the plan assumed otherwise, and ported as upstream:**

- **The results request filters nothing when a result is stored** (task 2). Only `etag` reads
  it. Ruling R-request.
- **A backslash in a file opcode's name** is part of the name on Linux and the Mac. The .NET
  reference fails corpus a's `<ECU>\test_file1.txt` open the same way (task 7; ruling
  R-backslash, README D22).
- **The reference lacked a value**: `CaptureInterface` did not keep xawlen's answer lengths, so
  task 8's port of that path had nothing to be held to (task 2's review). The class, which is
  this repo's code, now keeps `LastCommAnswerLen`, and the calls files carry it.

**Written as numbered README differences** (section 26): the result caps (D17, D18), the config
cap (D19), `tabsetex`'s names (D20), the wait cap (D21), user files (D22), the capture call cap
(D23), the one Ecu folder (D24), `step_limit` (D25), a failed open (D26), a cancelled base job or
`ENDE` (D27), one listing per open (D28), the virtual jobs (D29), a variant's name (D30),
symbolic links (D31) and, numbered in task 15, the SGBD name rule a caller's name follows (D32);
in the final fix wave, the table cells indexed per file (D33) and no simulation file (D34).
Two of them were corrected after review:

- D29 first said the four unported virtual jobs fail as upstream would. Upstream runs
  `INITIALISIERUNG` first (`Net:5887`) and this engine does not. Ruling R-vjobnoinit; the test
  asserts there is no `init` line.
- D30 first understated the name rule applied.

**Found in the dev tools by task 13's review, and fixed** (ruling R-outreal):

- `init-census`, `listing-hashes --out` and `run --out`/`--calls`/`--trace` checked the output's
  real path but created and renamed at the path as typed. A link inside the folder pointing out
  of it passed the check, and the temp file was made in the folder.
- All three now create, write and rename at the real path checked. Tests "init-census refuses an
  --out inside the folder it reads", "listing-hashes --out (R-outreal): a link outside the folder
  to a file in it is refused; a link in it to a file outside is written at the target" and "run
  (R-outreal): outputs are compared and opened at their real paths; a link to nothing is
  refused".

**Symbolic links in the Ecu folder** (task 13). The Zig engine followed a link when it loaded an
SGBD, which could be out of the folder. The .NET reference fails on the link it was tested with
(`MemoryStreamReader` reads the link's own length). Now this engine loads no SGBD or group file
through a link, opened with `O_NOFOLLOW` (D31, ruling R-sgbdlink). Test "README D31: an SGBD or
group file whose folder entry is a symbolic link is not there, wherever the link points". Both
census tools write the same `error` row for a link. Each tool's test checks the shared row, and a
.NET test, `The_reference_engine_cannot_load_an_SGBD_through_a_link_either`, shows the reference
failing.

**Names that differ only by case** (task 13's review) give the two census tools different rows on
a case-sensitive folder (Linux): this engine refuses both names (D16), EdiabasLib runs the
lower-cased file when there is one. This is documented in `dev/golden/README.md`, with a Zig
test that runs on Linux.

## 26. The bounds and differences added

[ediabasd/README.md](../../ediabasd/README.md#how-it-differs-from-the-net-engine) holds each one
in full. Tasks 3 to 13 added D17 to D31, task 15 numbered D32, and the final fix wave added D33
and D34. D16, two SGBD names that differ only by case, came from `main` (plan 9).

- The bounds on memory and time (D17, D18, D19, D21, D23, D25) are reached only by tests. No
  reference run comes near them.
- D22 is reached twice:
  - by the fixtures' `FILE_OUTSIDE`, the one planned difference;
  - by corpus a's `TEST_FILES` (`<ECU>\test_file1.txt`), which the reference fails the same way.
- The 5 rows of corpus c (section 24) are refused by the SGBD name rule (D32), not by one of the
  caps.

| | What | Why |
|---|---|---|
| D17, D18 | at most 65,536 result sets and 64 MiB of results per job | `enewset` or `erg*` in a loop is otherwise unbounded memory |
| D19 | at most 1,024 config names and 1 MiB | `cfgis` in a loop, the same |
| D20 | `tabsetex` opens only a plain name in the Ecu folder | upstream joins any name to the Ecu path |
| D21 | one `wait`/`waitex` sleeps at most 60 s | upstream sleeps up to 24.8 days, or for ever |
| D22 | `fopen`: read-only, a plain name in the Ecu folder, at most 32 MiB | decision C; upstream opens any path |
| D23 | the capture interface records at most 65,536 calls | a job looping on a status opcode |
| D24 | the engine serves the one Ecu folder it is made with, byte-equal | upstream reads EcuPath at every open |
| D25 | a caller may bound the instructions of a job (`step_limit`) | a job that loops for ever |
| D26 | a failed open leaves nothing open | upstream may run the next job against the last SGBD's tables |
| D27 | a cancelled base-file job or `ENDE` ends cancelled | upstream reports it as "SGBD not found" or "ExecuteExitJob" |
| D28 | the Ecu folder is listed once per open SGBD | one scan per name for a hostile uses list |
| D29 | `_JOBS`, `_JOBCOMMENTS`, `_VERSIONINFO` ported; the other four answer SYS-0008 without `INITIALISIERUNG` | decision D; a job this engine cannot run causes no SGBD code and no cable traffic |
| D30 | a group's variant opens only by the SGBD name rule | upstream opens whatever path the variant names |
| D31 | no SGBD or group file is loaded through a symbolic link | a link is the one way a name in the folder reaches a file outside it |
| D32 | an SGBD name a caller gives is 1 to 64 ASCII letters, digits and `_` | upstream takes any name, a path included |
| D33 | the cells indexed over all of one file's tables stay within the file's length in bytes | overlapping tables would index (number of tables) x the file's size |
| D34 | no simulation file is loaded at an SGBD's open or unloaded at its close | upstream reads `<SimulationPath>/<sgbd>.sim`, outside the Ecu folder, when `Simulation` is set |

## 27. For Ryan: what to decide

Nothing below has been confirmed by Ryan. Each item is a proposal, built so that it can be
changed alone.

**The differences proposed for confirmation** (D17 to D34), as `ediabasd/README.md` states
them. Each line says what rejecting it costs.

- **D17** (65,536 result sets per job). Rejected: another value is one constant. With no cap, a
  job that calls `enewset` in a loop takes all the memory there is.
- **D18** (64 MiB of results per job). Rejected: one constant. With no cap, a job that stores
  results in a loop grows without end. The count leaves out the maps' own storage, so real use is
  about 2 to 3 times 64 MiB, still bounded.
- **D19** (1,024 config names, 1 MiB). Rejected: one constant. With no cap, `cfgis` in a loop
  grows the engine's memory for its whole life.
- **D20** (`tabsetex`: a plain name in the Ecu folder). Rejected: an SGBD could make the engine
  read a table file outside the folder (`..`, an absolute path). No known SGBD names a path.
- **D21** (60 s per wait). Rejected: one opcode could hold the engine for up to 24.8 days, or for
  ever (`waitex $FFFFFFFF`), and the engine's cancel flag cannot end a wait.
- **D22**: the confinement itself is the roadmap's decision C. Proposed here are the name rule,
  the 32 MiB cap and refusing a backslash (R-backslash).
  - A wider name rule (a non-ASCII name, other characters) means a different matcher.
  - No size cap means reading any file whole into memory, or mapping it as upstream does: a
    rewrite of `files.zig`.
  - Taking `\` as a separator would let an SGBD that builds `EcuPath\NAME` open its file, which
    the .NET engine on the Mac cannot do either.
- **D23** (65,536 calls recorded by the capture interface). Rejected: one constant. The capture
  interface is used only by the dev tools and tests.
- **D24** (one Ecu folder, byte-equal). Rejected: an EcuPath set by the API or by a job's `cfgis`
  would make the engine open another folder's SGBDs and user files, as upstream does. Today a
  trailing separator is refused.
- **D25** (`step_limit`, set by a caller). Rejected: a job that loops for ever runs for ever. The
  bound applies only when a caller sets it.
- **D26** (a failed open leaves nothing open). Rejected: port upstream's half-open SGBD, whose
  next job may run without `INITIALISIERUNG` against the last SGBD's tables.
- **D27** (a cancelled base-file job or `ENDE` ends cancelled). Rejected: a cancel would be
  reported with upstream's failure messages ("SGBD not found", "ExecuteExitJob"), so the caller
  could not tell a cancel from a failure.
- **D28** (one folder listing per open). Rejected: list on each lookup as upstream does. A file
  added during an open is then seen, and a hostile uses list costs one folder scan per name.
- **D29** (decision D, and ruling R-vjobnoinit). Rejected: port `_ARGUMENTS`, `_RESULTS`,
  `_TABLES` and `_TABLE`, and run `INITIALISIERUNG` before them. That init can talk to the
  cable. `describe` already answers what those four answer, from the file.
- **D30** (a variant's name rule, D32's). Rejected: a variant from `IDENTIFIKATION` could name
  a path (`../x`, an absolute path) and open a file outside the folder.
- **D31** (no SGBD through a link). Rejected: the engine follows a link wherever it points,
  outside the folder included. Kept, an Ecu folder built of links must be copied. `describe` and
  `ecus` in the installed binary still follow a link to a file. Task 13's reviewer recommends the
  same rule there, at low urgency.
- **D32** (ruling R-namerule: an SGBD name a caller gives is 1 to 64 ASCII letters, digits and
  `_`). It decides which files run: corpus c has 5 files whose names hold a hyphen, a space or
  parentheses, which the .NET engine runs and this engine does not find (section 24). That is
  the one decision corpus c's pass line waits on. Rejected: the rule widens to what upstream
  accepts (hyphens, spaces, parentheses), with separators, `..`, an absolute path and NUL still
  kept out of the folder lookup; D30's variants and D20's `tabsetex` follow the same rule.
- **D33** (ruling R-tabtotal: the cells indexed over all of one file's tables, each table once,
  stay within the file's length in bytes). Rejected: a file whose table list points many tables
  at the same cells makes the engine index (number of tables) x its size, about 52 GB for a
  1 MiB file. No file in upstream's test folder or the fixtures reaches more than 3% of the
  bound. Kept wrongly, a file whose tables overlap by design fails a job the reference runs, and
  the bound becomes a multiple of the length.
- **D34** (ruling R-simfile: no simulation file). The engine takes `Simulation` and
  `SimulationPath` through its config, as upstream does (a change closes the open SGBD), but
  never loads `<SimulationPath>/<sgbd>.sim` at an open nor unloads it at a close; offline and
  capture would decline the load anyway, as their C# classes do. Rejected: the interface table
  gains the two members and the engine calls them at open and close, which reads a file outside
  the Ecu folder; plan 4 is where that would land.

**The controller's rulings in this plan that decide behaviour**, one line each (the full text is
in the plan's working notes, `rulings.md`):

- F1 (and extended): the Zig capture interface records what the C# class records (the calls,
  the parameter-set count, the last parameter array, the last answer-length array), nothing more.
- F14: a job list's config is applied only where a job list exists (`followJobs`, `run`), and
  `max_steps` has its own failure, `step_limit` (D25).
- F16 (amended): the Ecu folder is listed at most once per open SGBD for SGBD lookups (D28).
  `fopen` looks on disk each time.
- R-caps, R-cfgcap: the result caps (D17, D18) and the config cap (D19) are built as proposed.
- R-request: the results request filters nothing at store time, as upstream.
- R-jobstatus: set 0's `JOBSTATUS` is a copy of `eoj`'s operand.
- R-endcap: a job that ends normally with the set cap reached fails with the cap's message.
- R-compat: `CompatMode` set through the API takes effect at the next job, as one set by `cfgis`.
- R-propflags: the engine acts on `close_sgbd` and `clear_groups`, then clears them.
- R-tabsetex: `tabsetex` opens only a plain name in the Ecu folder (D20).
- R-tabsel: the table selection is cleared at each job's start and end.
- R-tabcache: the table cache is made when an SGBD opens, so a corrupt table list fails the open.
- R-waitcap: one wait sleeps at most 60 s (D21).
- R-backslash: a backslash in a file name is refused (BIP-0006) (D22).
- R-fopenpath: `fopen` accepts only the exact Ecu path `cfgsg` gives the job.
- R-clockhost, R-cancelcable, R-cancelhost, R-canceltx, R-fopencancel: a cancel is never an
  EDIABAS error. A cancel during a wait, a cable call or a file call ends the job cancelled, and a
  cancelled job calls `TransmitCancel(true)`.
- R-seamlife: a slice passed into an interface member is valid only during the call.
- R-resultlife: a job's results are valid until the next job begins on the same host.
- R-hostgrowth: a host's and an engine's memory do not grow from job to job.
- R-tabfail: a failed open leaves nothing open (D26).
- R-ecupathone: EcuPath is one byte-equal comparison with one outcome (D24).
- R-basecancel: a cancelled base-file job or `ENDE` ends cancelled (D27).
- R-cfgisecupath: an EcuPath left by a job's refused `cfgis` stops SGBD opens until it is set
  back. This fails closed; plan 5's service must not let it outlive the request.
- R-vjobnoinit: the four unported virtual jobs run no `INITIALISIERUNG` (D29).
- R-vjobsys: a virtual job's carried system results are engine-wide, as upstream's.
- R-sgbdlink: no SGBD or group file is loaded through a symbolic link (D31).
- R-namerule: the SGBD name rule a caller's name follows is numbered D32 and proposed.
- R-outreal: the dev tools create their outputs at the real path they checked.
- R-failmsg: a failure message kept past its job (by the job host, the engine or the runner) is
  a copy, since the machine's message buffer is reused by the next failure.
- F7: the capture fixtures comparison carries the same single `FILE_OUTSIDE` exception as the
  offline one; everything else is exact.
- F11: the census row format carries all four statuses, `job_error` included.
- R-dispose: the calls of the `ENDE` run at dispose are on no job's calls line.
- The table quirk: a row count of `0xFFFFFFFF` is ported as upstream's wrap, not refused (task
  5).

The final fix wave's rulings, each proposed like the rest:

- R-hostarena: what a job host owns (the progress text, the `xsetpar` and `xawlen` arrays) grows
  in the host's own memory, never the engine's, so an engine that opens SGBDs in turn does not
  grow (held by an R-hostgrowth test on the capture interface).
- R-tabtotal: the cells indexed over one file's tables are bounded by its length (D33).
- R-nointerp (extended after the fix wave's re-review): a structure test fails when a file
  outside `interp/`, `dev/`, `testing/` and `root.zig` names the interpreter, the dev runner or
  the module's test helpers, or imports a `testing/` file other than `ecu.zig` and
  `sgbd_builder.zig`, which are held to the same rules; the job-service plan widens its
  allow-list on purpose.
- R-sgbdkind: the SGBD loader opens without blocking and refuses what is not a regular file once
  open, answering as for a missing file (in D31).
- R-outreal, extended: `run`'s `--out`, `--calls` and `--trace`, `follow --trace`, and `coverage
  run` refuse an output inside the Ecu folder, with the check `init-census` has.
- R-simfile: no simulation file is loaded or unloaded (D34).

The other rulings decide process or structure, not behaviour: F2 to F6, F8 (`JobResult` keeps
its shape), F9, F10, F12, F13, F15, R-upper (one shared upper-case table, the same bytes),
R-merge-main, R-enginehost, R-f9home, R-ownerfolder (corpus c read on capture, outputs only
under `~/m3/c`, totals only in the repo) and R-ownercopy (50 of the owner's SGBDs were copied to
a scratch folder for timing and deleted; the controller's search found none left; no owner file
is copied anywhere but `~/m3`).

## 28. What this does not cover

- **The live interface and any cable.** Only offline and capture implement `interp/iface.zig`'s
  table. Plan 4 adds the cable. `ediabasd-run run --interface replay` is a usage error until
  then.
- **Failure messages are not compared.**
  - A job that ends `failed` is compared by its outcome: its steps file line is `end failed`
    with no message.
  - In the records, a failed or cancelled job's error is SYS-0000 on both sides, so `coverage
    compare --exact` does not see the message either.
  - A job that fails for another reason than upstream's would pass.
- **The four unported virtual jobs** (`_ARGUMENTS`, `_RESULTS`, `_TABLES`, `_TABLE`, D29).
  Neither corpus calls them.
- **Anything at the car.** No job here ran on a cable, a replay or the car, and no interface
  opcode has been held to a real ECU.
- **The installed binary cannot reach the interpreter**, and nothing here changes that.
  `front.zig`, `main.zig`, `sgbd.zig`, `describe.zig`, `screen.zig` and `policy.zig` have no
  commit of this plan's own (their changes on the branch came from `main`). It is held by:
  - the tests "job and jobs: this engine runs no job (D1)" (`front.zig`) and "job is a usage
    error naming the .NET engine" (`main.zig`);
  - "D1: no source file reaches the parts of libkline that open the cable" (`root.zig`), which
    scans every source file;
  - "R-nointerp: no source file outside the interpreter, the dev runner and the test helpers
    reaches the interpreter" (`root.zig`, ruling R-nointerp, added in the final fix wave and
    extended after its re-review). It reads, whole-line comments left out, every source file
    outside `interp/`, `dev/`, `testing/` and `root.zig`, and the two test helpers those files
    import (`testing/ecu.zig`, `testing/sgbd_builder.zig`). Each must name (a) no import path
    into `interp/`, `.interp` declaration or `"interp"` string; (b) no import that resolves into
    `dev/`, `.dev` declaration or `"dev"` string; (c) no `.testing` declaration or `"testing"`
    string (`std.testing` and `@import("std").testing` aside), and import from `testing/` only
    those two helpers. Import paths are resolved against the file's folder, so
    `../dev/run_jobs.zig` from a helper counts. Since plan 4 merged this plan in (its ruling
    P4-R13), two more rules: (d) no import of `link/live.zig`, `link/obd.zig` or
    `link/params.zig`, the link files that name the interpreter, and no `.link` declaration or
    `@field(x, "link")`; (e) no import path that leaves `src/`, an absolute one included
    (`../src/dev/run_jobs.zig` from `main.zig` resolved to `../src/dev/run_jobs.zig`, which
    R-nointerp did not match until then; D1's import reader, plan 4's, already refused it), and
    from a file that is neither a listed helper nor a listed link file no `..` segment at all.
    The three link files, and the two helpers their tests import (`testing/link_cases.zig`,
    `testing/replay.zig`; plan 4's ruling P4-R15), are scanned too, with one waiver: (d) does not
    apply, they may import those two helpers, and of the interpreter they may import only
    `errors.zig`, `clock.zig`, `iface.zig`, `machine.zig` and `props.zig` and name no
    declaration; the scan counts them, so one renamed or moved fails it. The scan reads each
    file as the compiler does in two ways: `@"…"` identifiers decoded (`ediabasd.@"link"` is
    `.link`), and import paths with their escapes decoded (`"link/l\x69ve.zig"`). That an
    installed file importing a link file is refused is also held by
    plan 4's "front.zig, main.zig, stdio.zig and health.zig name nothing of link, interp or dev"
    (`root.zig`: the import closure from `main.zig` reaches nothing under `link/`) and, on the
    binary, by `main.zig`'s symbol test (no `obd.`, `Obd`, `params.`, `live.Live`, `iface.`,
    `machine.Machine` or `host.JobHost` in the executable). Each rule was broken once and reverted, and each
    failed the test: `_ = ediabasd.interp.engine.Engine;` in `main.zig` ("main.zig reaches the
    interpreter"); `@import("dev/run_jobs.zig")` in `main.zig` ("main.zig imports the dev runner
    (dev/run_jobs.zig)"; the compiler also refuses it, the file being in two modules);
    `ediabasd.dev.run_jobs` in `main.zig` and in `front.zig` ("names the module's dev runner
    (.dev)"); `@import("testing/trace_follow.zig")` in `sgbd.zig` ("imports a test helper that is
    not on the list"); an `interp/engine.zig` import in `testing/ecu.zig` ("testing/ecu.zig
    reaches the interpreter"). Plan 4's rules, the same way:
    `@import("link/live.zig")` in `screen.zig` ("screen.zig imports a link file that names the
    interpreter (link/live.zig)", and the closure test: "the installed front reaches
    link/live.zig"); `@import("../src/config.zig")` in `screen.zig` ("screen.zig imports a path
    outside the source folder", and the D1 test's own import reader); and each new line of
    `breaksNoInterp` taken out in turn, each failing a case of "R-nointerp: what counts as
    naming the interpreter, the dev runner or a test helper";
  - what that scan cannot hold: it reads text, not what the compiler resolves. It does not see
    a declaration name built at comptime (`@field(ediabasd, "de" ++ "v")`, or one a comptime
    function returns); a declaration `root.zig` adds under another name for something in
    `interp/`, `dev/`, `testing/` or `link/` (`root.zig` is not scanned, and only the names
    `interp`, `dev`, `testing` and `link` are looked for); or a module `build.zig` gives the executable (`build.zig`
    is not read). Only the import closure the compiler builds would hold those; review holds them
    today;
  - the build: the default install waits for the `core-tests` step and never compiles
    `ediabasd-run`.
- **`results11`'s 21 jobs after `TEST_CFG_FLAGS`** are followed from `tail-jobs.json` on a fresh
  engine, not where `results11` leaves its registers. Both engines start the same, and
  `results11`'s own tail is held at the result level by `coverage-offline.jsonl`.
- **A cancel from the engine's own flag does not end a wait.** The flag is checked between
  instructions. An `std.Io` cancel does end a wait early. Plan 5 decides whether a wait sleeps in
  slices.
- **What the comparison takes from the reference's side, not from upstream's log.**
  - An `exit` job line's FILE is `TraceSteps.cs`' own inference (`dev/coverage/TraceSteps.cs:135`:
    the file open before the job the ENDE ran inside, or at dispose the file open then, as
    upstream's CloseSgbdFs order gives it). Upstream's log does not name the file, and
    `cmd_test1`'s and `cmd_test2`'s ENDE code is the same, so which file's ENDE the Zig engine ran
    is held only by that inference (task 1 changed three exit lines without moving a step).
  - The Zig JSON writers take their escape sets from the golden file `dev/golden/json-escaping.txt`
    at compile time (`coverage_model.zig`'s `escapingRanges`), so a record comparison cannot
    catch an escaping difference. The file is written by the .NET writers `coverage run` uses,
    and its `case` lines test the escaped form on both sides independently.
  - `withFileOutside` replaces `FILE_OUTSIDE`'s lines and also rewrites one line of
    `FILE_PRESENT` (section 23).
- **Simulation files** (D34): no `<sgbd>.sim` is loaded or unloaded; neither interface here
  would load one.

The Minor findings the reviews left open, from the plan's ledger. They are the whole-branch
review's input.

- Task 1:
  - `GoldenTests.cs`' `Group_twice` test reads the committed golden file, so it depends on test
    order under `BIMMER_WRITE_FIXTURES=1`.
  - In `Program.cs`, a summary paragraph wraps unevenly.
  - `Program.cs`' `CallsLine` comment does not say that the calls of the `ENDE` at dispose are on
    no line. The behaviour itself is tested (R-dispose).
- Task 3:
  - The result byte cap undercounts the maps' storage (real use about 2 to 3 times 64 MiB, still
    bounded).
  - `Progress.buf` would dangle if each job got its own arena. Closed in the final fix wave
    (R-hostarena): it did not dangle, it leaked once per open into the engine's arena; it now
    grows in the job host's own arena.
  - `results.zig`'s failing (RED) run was never captured.
- Task 4: the copy made when the API changes EcuPath or SimulationPath is not counted against
  the config cap (`props.zig`).
- Task 7:
  - `lineByte` could be derived from `win1252.zig`.
  - The file tests repeat their rig's setup.
- Task 8:
  - `Mark` and `callsSince` go slightly beyond F1.
  - The store paths of `xsend`, `xraw`, `xrequf`, `xgetport` and `xloopt` are covered only by
    `Script` tests.
  - `Script` keeps argument slices without copying them.
- Task 9:
  - `follow --trace` writes `<ECU>` where a raw .NET trace has the path, so `trace-diff` differs
    on those lines.
  - `bytes1252` is not tested on a non-ASCII name.
  - `EcuForms` uses UTF-8 bytes where .NET uses Windows-1252 (the same for an ASCII path).
- Task 10:
  - No engine test exercises the default `clock.System`.
  - `fileType` reads a whole SGBD into scratch to read 4 bytes, and scratch keeps that room for
    the engine's life.
  - `JobSink`'s comment does not forbid a callback from calling back into the engine. Closed in
    the final fix wave: it does now.
- Task 11:
  - The D24 route-1 test does not start the identification job with EcuPath already wrong.
  - `Engine.Call.of` takes `anytype`.
- Task 12: the poisoned-memory tests end in a segfault, not a failed assertion (judged
  acceptable). Its two other deferred minors were closed in task 13: the clash between outputs
  is checked before the trace folder is made, so no empty folder is left
  (`ediabasd/src/dev/run_jobs.zig:147-149`), and an exit-2 error prints the usage text
  (`run_main.zig`'s `withUsage`).
- Task 13:
  - A check-to-create window remains for an attacker with write access beside the output.
  - `run` truncates its outputs in place, as `coverage run` does.
  - `run` and `coverage run` have no rule against writing into the Ecu folder. Closed in the
    final fix wave (R-outreal, extended): both refuse it, and so does `follow --trace`.
  - `listing-hashes` reads through links.
  - `describe` and `ecus` follow links (for Ryan, section 27).
- Task 14: the RED check of the scratch-aliasing test proved only `setRaw`'s case. The
  `setString` cases would crash the test runner rather than fail an assertion.
- The whole-branch review (three reviewers, by area), left open by its fix wave:
  - Per-open memory is capped by counts, not bytes: the `tabsetex` cache keeps every table file
    read during an open (up to 32 MiB each), and the uses list reads up to 65,535 files; both
    are bounded only by what is in the Ecu folder (area A, Minor 5).
  - The Poisoning allocator covers only the SGBD arena's reset, not the per-job reset of the
    job host's arena (area A, Minor 6).
  - `Options.ecu_path` and the loader's and user files' folder handles are separate inputs that
    nothing checks name the same folder; the dev runner keeps them in step (area A, Minor 7).
  - The store paths of `xsend`, `xraw`, `xrequf`, `xgetport`, `xloopt`, `xkeyb`/`xstate` with an
    answer, and `xbatt`/`xignit`'s missing voltage are held only by `Script` tests: neither
    reference interface answers. Plan 4's first live reference should store an answer for each
    (area B, Minor 6).
  - `follow` and `listing-hashes` take an unknown `--flag` as their positional argument, where
    `run` and `init-census` refuse it (area C, Minor 4).
  - `follow --trace` makes its folder before the steps file's run names are checked, so an
    invalid steps file leaves an empty or partial folder (area C, Minor 5).
  - D28 has no test that shows its consequence directly (a file added after the listing goes
    unseen until the next open); its test counts listings (area C, Minor 7).
Closed in this write-up's first commit (task 14's review): D31's sentence about Windows (no test
shows it), `TestRig`'s comment (it names `testing/fixtures.zig`, its one user outside `interp/`),
and `operand.zig`'s `run` import (now with the test section's imports). Closed in its fix round:
`ediabasd/src/dev/run_main.zig`'s module comment now lists `follow` with `--jobs` and
`--interface`, as its usage text does.
Closed in the final fix wave, besides its three Important findings (R-hostarena, R-tabtotal and
R-nointerp, above): the SGBD loader opens without blocking and refuses a FIFO or device swapped
in under an SGBD's name (R-sgbdkind, in D31); outputs inside the Ecu folder are refused by `run`,
`follow --trace` and `coverage run` (R-outreal, extended); `iface.zig` states the sizes a member
may be handed, what follows a masked SetError, that neither fake keeps CommRepeats and that the
owner disconnects after `Engine.close`; the stale comments on the table cache and the interface
buffers; `JobSink` forbids a call back into the engine; `keepSystemResults` keeps the old system
results until its copy is whole (an OutOfMemory halfway left them pointing into reset memory); a
failure message is documented valid until the next call into the engine; D29 is marked
proposed; D32 has a direct test (a caller's name with a hyphen, a space or 65 characters, and no
file opened); D34 (R-simfile); the three facts section 28 lacked; and `dev/golden/README.md`'s
fixture counts.
Closed in its second round (the re-review's findings): R-nointerp now also holds the hop through
the dev runner and the test helpers (above); `follow --trace` and `coverage run` refuse an output
that is a link to nothing, as `run` does, so such a link cannot make a file inside the Ecu folder
(each with a test); and the FIFO test's last assertion, which `readFile`'s own listing answered
before any open, now calls the open (`readSgbdEntry`) directly, which `readListed` and `readFile`
share.

---

# Part 5: the BMW-FAST link

Plan: [Zig BMW-FAST link](../superpowers/plans/2026-12-05-zig-bmw-fast-link.md), the roadmap's
phase P3, units L1 to L5
([remaining roadmap](../superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md), with
its [amendments from plan 4](../superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md#amendments-from-plan-4-2026-12-06)).
Plan 3 left the interpreter's 23 interface opcodes behind an interface table with two fakes,
offline and capture. This plan ports the external-transport path of EdiabasLib's
`EdInterfaceObd` at `5e9efc532`, and the .NET binding over it (`KlineInterface.cs`,
`KlineTransport.cs`), 1:1, quirks included: the parameter tables of BMW-FAST (`0x010F`) and
KWP2000\* (`0x010D`), the line, the send and the receive, the transact loop, the retries, and the
live interface that puts them behind the interface table. The link calls `kline.Session`
directly, with no comm thread. Above it, the dev runner `ediabasd-run` runs job lists on a
recording and the gate screen on the Zig engine. How to run the tools:
[dev/README.md](../../dev/README.md#ediabasd-run-the-zig-runner).

The installed `ediabasd` does not change. `job` and `jobs` still answer `no_interpreter`. The
link is never handed anything but a replay session: the only opener of a session that exists is
`ediabasd/src/testing/replay.zig`'s, and section 37 says which tests hold that.

**Nothing here talks to a car.** No device was opened, and the VM was not used. Every engine
run was on a libkline replay: an empty one, a hand-written one, or a recording M2 made at the
car. Corpus d (the owner's Ecu folder) and corpus e (M2's recordings) were run at the desk, and
their outputs were written under `~/m3/d` and `~/m3/e`, outside the repo. Only totals from them
are written here: no SGBD or job name of the owner's, no telegram, no result.

Status: built (2026-12-05 to 2026-12-06), on branch `native/zig-6-bmw-fast-link`, with `main`
merged in once (after plan 3 landed as PR #72). It is not yet merged. The whole-branch review
ran after the plan's twelve tasks, as four area reviews (ruling P4-R21), and its findings were
fixed in one wave (section 38).

- Corpus a on an empty replay: `ediabasd-run run` writes the .NET engine's record for all 217
  jobs (`coverage compare --exact` 217 of 217, and the files byte-identical).
- Corpus d, the gate screen on the owner's folder: 948 rows on each side, the same outcome on
  every row (refused 240, let through 618, nothing sent 90), 947 rows identical. The one row that
  differs is the planned D-CAN difference (decision J, README D41): its error only.
- Corpus e, M2's recordings: 26 sessions from 14 files. On recordings the .NET engine derived
  from them, 26 of 26 records are identical between the two engines. Of trip D's 4 sessions, 3
  also replay strictly as recorded at the car, in both engines; the fourth cannot (section 33).
- Corpus f: the 28 link cases and the 42 concept cases, each on a strict replay of the .NET
  engine's own calls, through the link and through the interface table; the tail and the
  fixtures on an empty replay, followed step by step and compared record by record.

Reviews: the 11 tasks and the merge of `main` each passed an independent review. Tasks 5 and 7
and the merge passed the first time. Tasks 8, 10 and 11 were approved at their first review, with
no Critical or Important finding, and were then given a short round by ruling, for runs they owed
or for Minors. The other six (tasks 1, 2, 3, 4, 6 and 9) took one fix round each. Across the reviews
that was 2 Critical findings (task 4, section 34) and 8 Important findings (task 1: 1, task 2: 2,
task 3: 1, task 4: 2, task 6: 1, task 9: 1), all closed. The Minor findings left open are listed
in section 37.

## 29. Commands, versions and the suites

| | |
|---|---|
| Repo | branch `native/zig-6-bmw-fast-link`, cut from plan 3's branch at `21f868d` with `main` (`1b498c0`) merged in as `df90cd9`; `main` merged again at `3b3d402` (main `7664ebf`, plan 3's PR #72, before task 9). Head of the plan: `621e92a` |
| Zig | 0.16.0 |
| .NET | SDK 10.0.404, EdiabasLib at `third_party/ediabaslib` `5e9efc532` |
| Node | v24.16.0 |

Each suite below was run by the task named, one at a time, in the foreground, through the load
gate (`.superpowers/sdd-common/gated.sh`), and passed on that run. No task after the one named
changed what the suite reads, so the count stands at the plan's head; this write-up (task 12,
documents only) re-ran `test:dev` and `dev/check-no-bmw-files.sh`.

| Suite (command) | Result | Run by |
|---|---|---|
| `kline`: `zig build test --summary all` | 128 of 131 passed, 3 skipped (platform skips) | the merge (`cc72a13`) |
| `gate`: `zig build test --summary all` | 47 of 47 | the merge |
| `ediabasd`: `zig build test -Drequire_test_ecu=true --summary all` (Mac) | 781 of 792 passed, 11 skipped (the tests that need a case-sensitive folder) | task 10's fix round (`64ff06d`) |
| `ediabasd`: `zig build check-linux` | passed | task 10's fix round |
| `dev/linux-suite.sh ediabasd` (Docker, Linux aarch64) | 792 of 792, none skipped | task 10's fix round |
| `zig fmt --check ediabasd` | clean | task 10's fix round |
| `dotnet test engine/EdiabasLib.Native.Tests` | 48 of 48 | the merge (and task 1) |
| `dotnet test engine/ediabasd-net.Tests` | 199 of 199 | the merge |
| `dotnet test vm-agent/EdiabasAgent.Tests` | 2,045 of 2,045 | the merge |
| `dotnet test dev/coverage.Tests` | 109 of 109 | task 10's fix round |
| `dotnet test dev/census.Tests` | 36 of 36 | the merge |
| `npm --prefix mac-mcp test` | 2,110 in 49 files | task 11's fix round (`621e92a`) |
| `npm --prefix mac-mcp run typecheck:dev` | exit 0 | task 11's fix round |
| `npm --prefix mac-mcp run test:dev` | 266 in 16 files | task 11's fix round, and this write-up |
| `npm --prefix vm-watch test` | 194 in 7 files | the merge |
| `python3 -m unittest dev/test_serve.py` | 81 tests, OK | task 11's fix round |
| `dev/check-no-bmw-files.sh` | exit 0 | task 11's fix round, and this write-up |

`ediabasd` had 532 tests passing and 9 skipped (541) when the plan began (`df90cd9`). It has 781
passing and 11 skipped (792) at the plan's head. The 2 more skips came with the merge of `main`:
plan 3 added two tests that skip where the temp folder is not case-sensitive, as on the Mac's
volume, and run on Linux (792 of 792 there). The merge brought other tests too (the merge report
counts them: 657 declarations on this branch, 639 on `main`, 540 shared). Section 38 has the counts
after the final fix wave. `kline/`, `gate/` and `third_party/ediabaslib` were not changed by this
plan.

Two suite runs started with the 1-minute load just above the gate's 16 (task 6's fix round:
`check-linux` at 18.07 and the Linux suite at 16.22, both reported). In task 8 the disk fell
below the 6 GB floor after the suite, so `check-linux`, the Linux suite and the mutation checks
waited for its fix round, which ran them all. Task 9 stopped once on the disk floor and resumed
when there was room. No failure was put down to load: none was seen.

## 30. The golden files

New and changed in this plan. Each `expect` is written by its .NET test under
`BIMMER_WRITE_FIXTURES=1` and compared by the same test otherwise; each `given` is written by
hand ([dev/golden/README.md](../../dev/golden/README.md)). Each file was written twice and was
byte-identical both times (tasks 1 and 10), and task 1 checked its six for a path, a date and a
temp name: none holds one.

| File | What | Count | Written by |
|---|---|---|---|
| `link-cases.json` | gains 5 hand-written KWP2000\* cases, parameters `[269, 9600, 1200, 20, 10, 5, 2, 5000]`: answered, no answer, wrong echo, bad checksum, response pending then the answer; and in the final fix wave 3 BMW-FAST cases: checksum flags 0 (the request sent as given), checksum flags 2 (a wrong checksum taken), and a refused block set after the case's block (no transmit) | 28 cases (23 BMW-FAST, 5 KWP2000\*) | `LinkCasesTests.cs` |
| `concept-cases.json` (new) | what the .NET engine answers when a parameter block is set on an interface connected to an empty replay: the error, whether the setter threw, the transport's last reason, the gate's refusal and every cable call; since the final fix wave also D-CAN's short block | 42 blocks | `ConceptCasesTests.cs` |
| `tail-replay.jsonl` (new) | `tail-jobs.json` on an empty replay | 24 records | `GoldenTests.cs` |
| `fixtures-replay.jsonl` (new) | `fixture-jobs-replay.json` (new, below) on an empty replay | 53 records | `GoldenTests.cs` |
| `trace-tail-replay.txt.gz` (new) | the tail's level-3 trace as a steps file | 2 runs, 37 job lines (24 own, 8 init, 4 exit, 1 ident), 37 end lines (all ok), 30,179 `>` lines (`TEST_IFACE_FLAGS` 19,822), 9 `SetError:` lines | `TraceGoldenTests.cs` |
| `trace-fixtures-replay.txt.gz` (new) | the fixtures' | 4 runs, 56 job lines (52 own, 4 init), 56 end lines (46 ok, 7 error, 3 failed), 1,895 `>` lines (`fix_iface` 315 in 29 jobs), 38 `SetError:` lines | `TraceGoldenTests.cs` |
| `gate-rows.jsonl` (new) | `gate-screen --rows` on the gate fixtures: four, and six since the final fix wave | 11 lines: the policy version and 10 rows; 13 since the final fix wave | `GateRowsTests.cs` |

`dev/coverage/fixture-jobs-replay.json` is a job list for the replay only (ruling P4-R6). On a
replay a concept the gate refuses latches the transport for the rest of the run, and in plan 3's
`fixture-jobs.json` (unchanged) `fix_iface`'s second job sets DS1. The replay list puts every job
that runs connected first, then the 7-value KWP2000\* block, then `xsend` again, then the three
refused blocks. So each of the 23 interface opcodes has a step on a connected interface before
the first refusal (a .NET test asserts it), and the two `xconnect`s after the DS1 latch get
IFH-0018 (asserted: exactly two).

What the replay traces do not hold: in the fixtures' trace, a connected `xsend`, `xsendf` and
`xrequf` reach only the "no parameters" check (IFH-0006, before any cable call). A connected
`xsend` that reaches the cable is in the tail trace (`TEST_IFACE_FLAGS` sets BMW-FAST, and its two
sends get IFH-0003 on the empty recording). `xsendf` and `xrequf` with a concept set are in no
trace; for BMW-FAST, KWP2000\* and D-CAN upstream offers no frequent mode (IFH-0006 and an empty
answer), and a Zig test holds both answers.

The gate fixtures (`ediabasd/src/testing/fixtures.zig`): `fix_gate.prg` (BMW-FAST) and
`fix_gate_dcan.prg` (the same jobs, D-CAN, a 30-value block), each with `INITIALISIERUNG`, an
identification, a status job, a write, a job that takes an argument and a job the policy refuses
by name; `fix_gate_grp.grp` (a group whose identification sends) and `fix_gate_grp_dcan.grp` (a
group whose identification sends, then sets D-CAN and sends again). Until the final fix wave two
more were test-only; `fixtures` now writes them, so the reference screens them too:
`fix_gate_sends` (its `INITIALISIERUNG` sends) and `fix_gate_trap` (masks IFH-0041 and sets DS2).

## 31. What was built

| Unit | File (`ediabasd/src/`) | What |
|---|---|---|
| L1 | `link/params.zig` | the parameter setter's answer for every concept (`Obd:390` to `:851`): BMW-FAST's and KWP2000\*'s tables, the checksum flags (never refused, as upstream's `EvalChecksumPar`), the state upstream's reset leaves for every answer (`Obd:417` to `:457`). Every number is upstream's `int`, by bit cast |
| L2 | `link/obd.zig` | `Obd`: KlineTransport and EdInterfaceObd's external-transport state, one per interface. Connect and disconnect through an `Opener`; the block declared to libkline before it is parsed (`KlineInterface.cs:27`); the line, DTR, RTS and inter-byte calls; the binding's guards and clamps; the first failure kept; the latch and the refusal kept for the interface's life |
| L3 | `link/obd.zig` | `transmit`: TransmitData's checks and the persistent 0x800 send buffer; BMW-FAST's transact (`TransKwp2000`, `Obd:4110`): the header's three length forms, the sum checksum, the echo, the regeneration wait, `7F xx 78` counted per source address, receive-only calls; NR21 and NR23 ported, though their parameters are 0 for BMW-FAST |
| L4 | `link/obd.zig` | the retry loop (`ObdTrans`, `Obd:3662`) over `CommRepeats`, capped (README D44); DSR, the state bytes and the two fixed voltages |
| L5 | `link/obd.zig` | KWP2000\*'s transact (`TransKwp2000S`, `Obd:4762`): length byte 3 + 4, an XOR checksum, the inter-byte time; the regeneration wait and echo handling shared with BMW-FAST, the one statement group the two have the same |
| live | `link/live.zig` | `Live`: plan 3's interface table (27 members) over one `Obd`; `clearReason`, `refusal`, `firstSent` (the first telegram handed to the send, for the gate screen), `close` |
| opener | `testing/replay.zig` | the only opener of a session: a libkline replay of a recording, a regular file only (README D45); an empty recording made and removed in the temp folder |
| proof | `testing/link_cases.zig` | reads `link-cases.json` and `concept-cases.json` and runs each case through `Obd` and through the interface table |
| proof | `testing/symbols.zig`, `root.zig`, `main.zig` | the structure tests and the symbol checks (section 37) |
| H | `dev/run_jobs.zig`, `dev/run_main.zig`, `testing/trace_follow.zig` | `ediabasd-run run` and `follow` with `--interface replay`; `run`'s `--replay`, `--strict-replay`, `--replay-dir`, `--strict-replay-dir` and `--record` |
| H | `dev/gate_screen.zig` | `ediabasd-run gate-screen`: corpus d's rows on the Zig engine |
| reference | `dev/coverage/Program.cs`, `dev/gate-screen/Program.cs`, `dev/telegrams.ts`, `dev/m2-corpus.ts` | `coverage run`'s `--replay-dir`, `--strict-replay-dir`, a recording per run and the lenient-mismatch warning; `gate-screen --rows`; `telegrams split`; corpus e's job lists and sessions |

`link/obd.zig` is 3,255 lines, most of them tests (task 7 counted about 1,000 lines of code at
3,092). It was not split (ruling P4-R12 c); its size goes to the whole-branch review.

Not ported, and nothing observable is lost (task 4's review): KlineTransport's `OnRefused`
callback, upstream's `IncResponseCount` (a counter nothing reads on this path), the comm thread
(`CommThreadFunc`, `Obd:3074`) and the logging. `AddRecTimeout` is the constant 20 ms, as the .NET
engine never sets `ObdAddRecTimeout`. The `ClearReason` the runner calls before each job is the
.NET service's (`NativeEdiabasApi.cs:302`); `coverage run` never calls it. It changes no record:
the transport's last reason is in no record (in the service it feeds only `frame_refused`), as
the byte-identical comparisons of corpus a, the tail, the fixtures and corpus e show.

## 32. The pins, as measured

Each pin is a test's.

**The link cases** (`link-cases.json`, 28): each case runs on a strict replay of its
`expect.strict` and on a lenient replay of its `given.recording`, and must give the reference's
results, its last reason, no mismatch and no event left over. By layer: L2 2 (the refused write,
and a refused block set after the case's block), L3 17 (the two checksum-flags cases among them),
L4 4, L5 5 (test "link cases: on a strict replay of each case's calls the setter makes its first
five; the layer that makes the rest is named per case"). Through `Obd` ("link cases: all 28", 23
BMW-FAST and 5 KWP2000\*, the concept read from each case's block) and through the interface
table ("link cases: all 28 through the interface table, strict and lenient").

**The concept cases** (`concept-cases.json`, 42): `params.parse` places every block (14 params, 1
failed, 3 upstream only, 24 raise; test "parse: every block of concept-cases.json answers what the
.NET engine answers"). Six blocks are answered by another layer than the parse, each named with its
owner: the baud of 0 (the binding's guard: IFH-0041, last reason Ok, no refusal, no line call), the
three blocks the gate refuses although their own checks pass (DS1, DS2 and `0x010C` long enough:
IFH-0041, latched), and the two D-CAN blocks (decision J: the full one, which the reference accepts,
and the short one, which it answers IFH-0041; here IFH-0014 for both). Where the gate refuses, the
refusal's reason, `what` and concept are the reference's. Every block makes the reference's cable
calls and gives its error through `Obd` ("setCommParameter: every block of concept-cases.json makes
the reference's calls and gives its error") and through the interface table ("concept cases: every
one through the interface table").

**The follower on an empty replay** (`follow --interface replay`, and the same through the
engine with `--jobs`):

| Trace | Runs | Job lines (own, init, exit, ident) | End lines | Steps compared |
|---|---|---|---|---|
| tail (`trace-tail-replay.txt.gz`) | 2 of 2 | 37 (24, 8, 4, 1) | 37 | 30,179 |
| fixtures (`trace-fixtures-replay.txt.gz`) | 4 of 4 | 56 (52, 4, 0, 0) | 56 | 1,892 |

The fixtures' steps are the file's 1,895 minus `FILE_OUTSIDE`'s last three (decision C, as in
part 4). Both are held for the command line by "ediabasd-run follow on every committed golden
trace, with its job list, interface and folder: exit 0, each pin".

**`ediabasd-run run`'s records on an empty replay** against the golden files (the CLI tests in
`ediabasd/src/dev/run_main.zig`):

| Job list | Records |
|---|---|
| corpus a (`coverage-replay.jsonl`) | 217 of 217, byte-identical (also `coverage compare --exact` and `cmp`, task 9) |
| tail (`tail-replay.jsonl`) | 24 of 24, byte-identical |
| fixtures (`fixtures-replay.jsonl`) | 52 of 53: `FILE_OUTSIDE`, decision C |

`TEST_IFACE_FLAGS` alone: "TEST_IFACE_FLAGS on an empty replay: XTYPE OBD, XVERS 209, XBATT 0,
XIGNIT 0, XSTATE 0030, XSEND error 13". Every record matched on the first run; no port fix came
out of the comparison.

**The gate screen on the fixtures** (`gate-rows.jsonl`): `fix_gate`'s, `fix_gate_grp`'s,
`fix_gate_sends`' and `fix_gate_trap`'s rows byte for byte (the last two since the final fix
wave); each of `fix_gate_dcan`'s rows `nothing_sent` with IFH-0014; `fix_gate_grp_dcan`'s
identification row with the reference's outcome, frame and service and the error IFH-0014, where
the reference has IFH-0003 (test "ediabasd-run gate-screen on the fixtures: the rows are
gate-rows.jsonl's but the D-CAN ones, which end in IFH-0014").

**The live interface** (`link/live.zig`, 14 tests): among them "a refused concept latches: the job
gets IFH-0041 and the calls are the reference's" (after the refusal a disconnect and two connects
open nothing, IFH-0018, and no cable call follows), "connect opens through the opener once; a
second connect keeps the session; a failed open is IFH-0018", "quirk: the 7-value KWP2000\*
block's state lasts into a later job, until a connect" and "close hands an opened session back
once, and nothing when none was opened". Task 8's fix round made 25 mutations, one at a time
(three to the structure rules; the others to the latch, the opener, the cancel, the frequent
members, reset and boot, the state bytes, `firstSent` and `close`), and each failed a test.

## 33. The P3 pass line, item by item

The roadmap's P3 pass line: "corpus a again, on an empty replay; corpus d identical to the fresh
.NET run (first telegrams, refusals and their reasons, silent jobs); corpus e identical result
sets on strict replay, `D_PGS`'s KWP2000\* attempt included; corpus f."

**Corpus a on an empty replay.** Met: 217 of 217 records, byte-identical (section 32).

**Corpus d, the gate screen** (task 10). Both tools screened the 49 SGBDs of
`~/m2/gate-screen-v5.json` in the owner's folder (`~/ediabas-ecu/Ecu`), each probe on an empty
recording: `gate-screen --rows` (.NET) and `ediabasd-run gate-screen` (Zig), with the two
`--with-args` pairs `dev/README.md` names. Outputs under `~/m3/d`.

| | .NET | Zig |
|---|---|---|
| job policy version | 7 | 7 |
| rows | 948 | 948 |
| of which `<init>`, `<ident>`, jobs | 46, 3, 899 | 46, 3, 899 |
| refused | 240 | 240 |
| let through | 618 | 618 |
| nothing sent | 90 | 90 |
| rows with error IFH-0014 | 0 | 1 |

- 947 rows are identical. 1 differs, and only in its error: IFH-0003 on .NET, IFH-0014 on Zig;
  its outcome, frame and service are the same. IFH-0014 where the reference answers otherwise
  comes only from a D-CAN block here, so it is the D-CAN class (decision J, README D41), and the
  rows with IFH-0014, counted directly, are that one row. No row differs outside that class, so
  no port fix came out of corpus d. The row is listed for Ryan in `~/m3/d/dcan-rows.txt`, the
  diff in `~/m3/d/diff.txt`.
- The plan expected 908 jobs: that was the version 5 screen's count, under job policy version 5.
  Version 7, used on both sides here, lets 899 through to be screened.
- The fixtures reached no group's identification, a path the owner's folder reaches (the 3
  `<ident>` rows), so two group fixtures were added (ruling P4-R17) and that path is held to the
  reference too (section 32).
- The Zig tool was run again after its fix round: its rows were byte-identical to the first run.
- Two tallies, totals only, for rulings P4-R14 and P4-R9: the longest parameter block an `xsetpar`
  was handed is 30 elements, and 47 of the 49 SGBDs set a block; 0 SGBDs ran `xsetpar` with
  IFH-0041's trap bit masked. Both count only what the probes reached on an empty recording:
  `INITIALISIERUNG` and the jobs screened, a group only through its identification, and no branch
  that needs an ECU's answer (every transmit here fails). A job that takes an argument, one the
  policy refuses by name, one after an `INITIALISIERUNG` that sends, and a block or a trap set
  after a reply are not seen. The trap is read at the moment of the `xsetpar`.

**Corpus e, M2's recordings** (task 11). `dev/m2-corpus.ts` split the recordings of trips B, C
and D into sessions and paired session k with job k of the trip's job list
(`dev/m2/session-*.json`; trip D's `first` and `second` each ran `session-b.json`'s one job, as
`~/m2/trip-d.sh` says). Outputs under `~/m3/e`.

| Trip | Files | Sessions |
|---|---|---|
| b | 2 | 2 |
| c | 9 | 20 |
| d, first | 1 | 1 |
| d, second | 1 | 1 |
| d, warm | 1 | 2 |
| all | 14 | 26 |

No `open` event of the 26 carries a format version, so all predate libkline's recording format
2, and only trip D's receives carry the `want` a strict replay needs. So the .NET engine replayed
each session leniently with `--record`, which wrote a derived recording per run, and both engines
replayed the derived recordings strictly:

- The lenient .NET runs: exit 0 on every trip, no lenient-mismatch warning, 26 records and 26
  derived recordings. 25 of the 26 jobs succeeded (trip C 19 of 20).
- The strict .NET runs on the derived recordings: exit 0, records byte-identical to the lenient
  run's.
- The strict Zig runs on the derived recordings: exit 0 on every trip. `coverage compare --exact`:
  26 of 26 records match (b 2, c 20, d first 1, d second 1, d warm 2). The one job that did not
  succeed fails the same way in both engines.
- The pass line's KWP2000\* attempt: the trip C session that declares KWP2000\* (`0x010D`) declares
  it in the derived recording as in the car's, and its record is among the 26 that match. It is also
  the one job of the 26 that did not succeed, failing the same way in both engines. So the two
  engines' records match on a failure: corpus e holds no KWP2000\* exchange that succeeded, and L5
  is held to a successful answer only by the 5 hand-written link cases. Whether the job also failed
  at the car is for M2's results to say.

Trip D was also replayed strictly as recorded at the car, by both engines. 3 of its 4 sessions go
as recorded, and the two engines' records match on them. The fourth does not go as recorded in
either engine, with the same verdict in both ("recording ended: asked dsr"): its job reads the DSR
line, and its recording predates libkline recording DSR reads (`ce481fa`, after trip D). Both
engines end it identically, and they match on its derived recording. Ruling P4-R20 accepts this:
one session of trip D has no as-recorded strict proof.

**Corpus f.** The 28 link cases and the 42 concept cases, on a strict replay of the reference's
own calls, through `Obd` and through the interface table; the tail and the fixtures on an empty
replay, followed to their end and compared record by record (section 32).

So the pass line is met but for one item that waits on Ryan: corpus d's one D-CAN row, which is
decision J's planned difference (README D41). Its KWP2000\* item is met on matching failure
records only, as said above. Decision J is still in the roadmap's "Proposed"
column.

## 34. Differences found, and how each ended

Each was found between the engines, by a review, or by reading upstream while this plan was
built. "Obd" is `EdInterfaceObd.cs`.

**Fixed, each with its test:**

- **The structure tests could be beaten** (task 4's review, Critical). A one-line alias, a decl
  literal or an escaped identifier inside `link/` or `testing/replay.zig`, or a public alias in
  `link/` used from `dev/` or `interp/`, reached libkline's session without a test failing; the
  reviewer compiled all three. Now `@"…"` identifiers are decoded, `link/` and `testing/replay.zig`
  may name only a stated list of libkline's names, the reflection builtins are refused there, and
  the symbol check runs on `ediabasd-run` and every test binary as well as the installed
  executable (ruling P4-R10 a).
- **The recording opener opened any path** (task 4's review, Critical), a serial device node
  included, through libkline's plain open, and opening a tty moves DTR and RTS. Now it opens a
  regular file only (ruling P4-R10 b, README D45).
- **The setter parsed the caller's block after the copy had overwritten it**, and **the latch
  guards could be deleted with every test green** (task 4's review, Important). The setter parses
  its stored copy, and each guard has a test that fails without it.
- **The fixtures' replay reference ran `fix_iface` almost entirely latched** (task 1's review,
  Important): 8 interface opcodes never ran on a connected interface in any reference. The
  replay-only job list (section 30, ruling P4-R6) fixed it.
- **A run could take a recording an earlier command had left** (task 2's review, Important), and
  **the plan's lenient-mismatch warning was false** (Important). A run now takes only a recording
  its own command wrote. The warning now says what is true (ruling P4-R7): after a lenient
  mismatch the recording written lacks the mismatched send and every later send of the session,
  the other calls are written, and it must not be replayed strictly. Both runners print `; the
  recording written lacks this send and every later send of the session (the other calls are
  written): do not replay it strictly`.
- **The parameter answers did not say upstream's reset runs before every check** (task 3's
  review, Important). The reset is now in the types: every answer leaves the state upstream
  leaves (ruling P4-R8 a).
- **The retry loop had no end at this layer** (task 6's review, Important). From `0x7FFFFFFF`
  repeats upstream's loop never ends, and here no job timeout exists. Now one transmit makes at
  most 256 attempts (ruling P4-R12, README D44).
- **A parameter block was copied whole, unchecked** (the merge's review, concern 1): up to the
  operand's 4 MiB at each `xsetpar`. Now a block of more than 1,024 elements is refused (ruling
  P4-R14, README D40).
- **`coverage run --record` was not held out of the Ecu folder** (the merge's review). Both
  runners now refuse it there (ruling P4-R15).
- **`follow --interface replay` was never run from the command line** (task 9's review,
  Important), and the two replay traces were read by no test. The CLI test now follows both. One
  message was made the C# one ("`<name>`: no such folder"), and the record folder is made after
  the outputs are opened.
- **A mutation survived in `firstSent`** (task 8's fix round): a capture after the latch guard
  passed every test, because the golden refused write latches at that same send. A test now sends
  again on the latched link.
- **The gate screen's policy check used the job name's raw bytes** (task 10's review). It now
  decodes the name from Windows-1252 first, as the .NET tool does; no test can tell the two apart,
  since the policy's name shape is ASCII only.

**Found to be upstream's behaviour (or the .NET binding's), and ported as it is, each held by a
test:**

- **A KWP2000\* block of exactly 7 values** is read one element past its checked length
  (`Obd:775` checks 7, `:795` reads index 7): the job fails with .NET's `IndexOutOfRangeException`
  whatever its trap mask, with no EDIABAS error. The state the throw leaves (the KWP2000\* transmit,
  TimeoutNr78 and RetryNr78 at 0) lasts into a later job of the same interface until a connect,
  and a transmit on it reaches the cable.
- **A baud of 0** for BMW-FAST answers IFH-0041 with the last reason Ok and no refusal: the
  binding refuses it before libkline.
- **`CommRepeats` `0xFFFFFFFF`** wraps `retries + 1` to 0: no attempt, and the transmit answers an
  empty response with no error. An SGBD that set it would read "no data", not an error.
- **The send buffer is persistent**: bytes past a request shorter than its header are the earlier
  request's, its checksum included.
- **An answer whose 16-bit length says 0x7FA or more** cannot fit the 0x800 receive buffer: the
  binding refuses the tail read, IFH-0009, and the loop retries it.
- **After a parameter setter the last response time is 0**, so the first request waits only until
  the monotonic clock reads the regeneration time.
- **With every source address pending**, the pending telegram is returned as the answer.
- **`connected`** answers `ConnectedProtected`, not "a session is open": after a latched connect
  the session stays open while the interface is not connected.
- **`xignit`** reads the DSR line whatever the concept: the binding leaves `HasIgnitionStatus`
  false (`Obd:1150`).
- **The frequent-mode members**: for BMW-FAST, KWP2000\* and D-CAN, `xsendf` answers IFH-0006 and
  `xrequf` an empty answer, true.

**Written as numbered README differences** (section 35): the parameter block bound (D40, added
before task 9), D-CAN (D41), what follows a refused concept with no transport (D42), a request
the send buffer cannot hold (D43), the attempt cap (D44), the recording opener (D45), a job name
the SGBD reader refuses (D46), the dev runner's departures from `coverage run` (D47) and, from
the final review, the response-pending cap (D48).

**Not differences, after checking:**

- The lenient-mismatch warning's text is the same in both runners (ruling P4-R7).
- `--record` inside the Ecu folder is refused by both runners (ruling P4-R15).
- The answers of every concept other than BMW-FAST, KWP2000\* and D-CAN (`0x0000` to `0x0003`,
  DS1, DS2, `0x010B`, `0x010C`, the default branch, a concept above `0xFFFF`) are upstream's on
  this cable, block for block (`concept-cases.json`). The gate refuses and latches every one of
  them when it is declared; DS1, DS2 and `0x010C` are the three whose own checks pass.
- The 7-value KWP2000\* quirk above is ported as upstream, not changed.
- The cancel checks the link adds (before each cable call and each repeat, ruling P4-F2) change
  nothing on the wire; a cancel is never an EDIABAS error, as plan 3's R-cancelcable says.

## 35. The bounds and differences added

[ediabasd/README.md](../../ediabasd/README.md#how-it-differs-from-the-net-engine) holds each one
in full. This plan numbers from D40 (rulings P4-R1 and P4-R13: `main` holds D17 to D34, and the
job-service plan uses D60 and up). D35 to D39 are unused.

| | What | Why | Reached by |
|---|---|---|---|
| D40 | `xsetpar` refuses a block of more than 1,024 elements, IFH-0041, before the reset and the declare | otherwise a job can hand the link the operand's 4 MiB at every `xsetpar`, copied, declared and recorded | tests only; corpus d's longest block is 30 |
| D41 | D-CAN (`0x0110`) answers IFH-0014 at every block length; nothing sent, no latch | decision J: D-CAN's parameter table is not ported (upstream runs the BMW-FAST transact at 115200 for it) | corpus d (1 row), the D-CAN gate fixtures, two concept cases |
| D42 | after a refused `xsetpar` of DS1, DS2 or `0x010C`, `xsend`, `xsendf` and `xrequf` answer IFH-0006 with no cable call | this engine has no transport for them, so the link holds the reset | tests only; corpus d: 0 SGBDs mask the error |
| D43 | a BMW-FAST request whose length fills the 0x800 send buffer fails the job with .NET's text | upstream's comm thread throws uncaught, and the .NET process ends | tests only |
| D44 | one transmit makes at most 256 attempts | upstream's loop has no end from `0x7FFFFFFF` repeats | tests only |
| D45 | the recording opener opens a regular file only | opening a device node moves DTR and RTS | tests only |
| D46 | an SGBD with a job name that is not 1 to 64 ASCII letters, digits and `_` is unreadable to `describe` and to the gate screen | the reader takes such a name as a sign its offsets are wrong (since plan 1) | none of the 49 screened; no test pins it |
| D47 | `ediabasd-run run`'s default interface is offline (`coverage run`'s is replay), and a few smaller departures | plan 3's runner had no replay | the dev runner only |
| D48 | one transmit takes at most 4,096 response-pending answers, across addresses and attempts | upstream's pending loop has no end once two addresses answer pending in turn, or at `RetryNr78` `0x7FFFFFFF` (final review, ruling P4-R22) | tests only |

## 36. For Ryan: what to decide

Nothing below has been confirmed by Ryan. Each item is a proposal, built so that it can be
changed alone.

**The differences proposed for confirmation** (D40 to D48), as `ediabasd/README.md` states them.
Each line says what rejecting it costs.

- **D40** (ruling P4-R14, safety: 1,024 parameter elements). Rejected: the link copies and
  declares whatever length a job hands it, up to 4 MiB per `xsetpar`. Kept wrongly: an SGBD that
  sets more than 1,024 elements fails a job the reference runs; on the owner's folder the longest
  block reached was 30.
- **D41** (decision J, ruling P4-R8 d: D-CAN answers IFH-0014). Upstream's D-CAN is the BMW-FAST
  transact this plan ported, at 115200 baud with its timeouts read from indices 7 to 10
  (`EdInterfaceObd.cs:828-845`). Rejected: a `0x0110` branch in the parameter table that hands the
  ported transact those values, with upstream's 30-value check and link cases of its own, but no
  new transport and no recording to hold it to; or keep IFH-0014 but answer IFH-0041 to a block
  shorter than 30, as upstream does (one check). Corpus d's one differing row waits on this.
- **D42** (ruling P4-R9: after a refused concept with no transport). Rejected: port the DS1, DS2
  and `0x010C` transmit functions far enough to make the one call each makes on a latched
  transport. Nothing differs on the wire: both engines are latched and send nothing.
- **D43** (ruling P4-R11 a: a request the send buffer cannot hold). Rejected: the only match is
  ending the process, which nobody wants.
- **D44** (ruling P4-R12 a, safety: 256 attempts). Rejected: a module that never answers is polled
  until the job's timeout (and, at this layer, for ever); with a cap of another size, one
  constant.
- **D45** (ruling P4-R10 b, safety: a regular file only). Rejected: a path naming a serial device
  would open it through libkline's replay open, which moves the modem lines. libkline's own
  recording open has no such check (`kline/src` is not changed by this plan).
- **D46** (ruling P4-R18: a job name the reader refuses). Rejected: `sgbd.zig` reads such a name
  and goes on, which changes what `describe` answers for that file and needs its own tests. Kept,
  it fails closed: fewer jobs described and screened, never more.
- **D47** (task 9's review: the dev runner's departures). Rejected: `run` defaults to replay as
  `coverage run` does, and a plain `run --out X` then runs on an empty replay rather than offline.
- **D48** (ruling P4-R22, safety: 4,096 response-pending answers per transmit). Rejected: a module
  that answers pending without end holds the job until its timeout, or for ever at this layer.
  Kept wrongly: a job whose module answers pending more than 4,096 times in one transmit gets the
  pending telegram as its answer where the reference would wait on.

**The controller's rulings in this plan**, one line each with what it costs if wrong (the full
text is in the plan's working notes, `rulings.md` and `preflight.md`). The ones marked safety
decide what reaches a cable.

- P4-F1: the live interface implements the interface table as built, copying what it keeps.
  Wrong: it keeps a slice of a reused buffer and declares stale parameters at the next connect.
- P4-F2: a cancel from the cable is `error.Canceled`, never an IFH error and never the first
  failure. Wrong: a cancelled job reports a cable error, or waits out its timeouts.
- **P4-F3 (safety):** the latch and the refusal live for the interface's life; a connect while
  latched opens nothing and sets IFH-0018; no cable call while latched. Wrong: a gate refusal
  stops one session, not the request.
- P4-F4: one persistent 0x800 send buffer, as upstream's, with its quirks. Wrong: a badly built
  request gives another telegram or error than the .NET engine.
- P4-F5: the checksum flags are never refused. Wrong: an invented refusal.
- P4-F6: DS1, DS2 and `0x010C` long enough are the "upstream only" answers. Wrong: a wrong parse.
- P4-F7: every parameter is upstream's `int`; the binding's guards and clamps are ported. Wrong:
  a line call the reference does not make.
- P4-F8: `root.zig` is exempted by name from the replay-word scan. Wrong: a red test.
- P4-F9: `Live.firstSent()` gives the gate screen its first frame. Wrong: the screen parses
  mismatch text.
- P4-F10, P4-F11, P4-F17: `build.zig`, the golden README and the house-rule checks join the tasks
  that need them. Wrong: a file edited outside a list, or CI red after merge.
- P4-F12: README D1 stays as it is (still true); the narrowed test is described beside it.
  Wrong: the README contradicts itself.
- P4-F13, P4-F14: DTR is upstream's `stateDtr`; reset and boot declare the empty block. Wrong: a
  misleading comment, or a strict mismatch after `xreset`.
- P4-F15: the plan's off pins and citations are not taken as pins. Wrong: a builder chases a
  phantom count.
- P4-F16: `--replay-dir`'s test runs both forms. Wrong: task 11 is the first to run a flag.
- P4-F18: the gate screen calls the runner's per-job function. Wrong: duplicated code.
- P4-F19: one `Obd` per interface, holding the session between connect and disconnect. Wrong:
  state reset per session where upstream keeps it.
- P4-F20: nothing in the repo names a fact from the owner's Ecu folder. Wrong: a privacy rule
  broken in a golden file.
- P4-F21, P4-R13: tasks 1 to 8 built before plan 3 landed; `main` merged in (never rebased), the
  structure tests reconciled. Wrong: a merge across four files, one agent round.
- P4-R1: this branch numbers its differences from D40 (now D40 to D47). Wrong: a renumbering
  commit.
- P4-R2: plan 3's rulings on lifetimes, cancels and caps bind here. Wrong: none seen.
- P4-R3: no test bounds a real-time duration across a thread or process start. Wrong: none.
- P4-R4, P4-R16, P4-R19: tasks 10 and 11 read the owner's Ecu folder and M2's recordings, named
  file by file, and wrote only under `~/m3`. Wrong: an agent handled the owner's files once more
  than Ryan wanted; nothing left the machine.
- P4-R5: no change to `kline/src` but tests. Wrong: none; none was needed.
- P4-R6: the fixtures' replay-only job list. Wrong: a second regeneration.
- P4-R7: the lenient-mismatch warning's corrected text. Wrong: a wording change.
- P4-R8: what the parse hands the link: the reset on every answer, the 7-value state, the
  binding's guards, D-CAN at every length (D41). Wrong: rework in the link.
- P4-R9: what follows a refused concept with no transport is kept as built (D42). Wrong: an error
  code differs after a refused `xsetpar`.
- **P4-R10 (safety):** the structure tests hardened; the opener refuses a non-regular file (D45);
  one `Obd` per interface. Wrong: a test too strict for a later lawful use of libkline in `link/`.
- P4-R11: a request the buffer cannot hold fails the job (D43); `failed` is a job failure and
  `canceled` a cancel; one `Obd` lives as long as the .NET engine's `EdInterfaceObd` (one per
  request). Wrong: matching a process crash.
- **P4-R12 (safety):** at most 256 attempts (D44); latched means no byte sent, the line reads made
  as the .NET binding makes them; `obd.zig` not split. Wrong: an SGBD that asks for more than 255
  repeats gets an error where upstream would go on trying.
- **P4-R14 (safety):** 1,024 parameter elements (D40). Wrong: an SGBD with a longer block fails a
  job the reference runs.
- P4-R15: `--record` joins the outputs refused inside the Ecu folder, in both runners; the two
  link test helpers are scanned. Wrong: none seen.
- P4-R17: one more round on an approved task for the group fixtures. Wrong: one agent round.
- P4-R18: `sgbd.zig`'s refusal of a job name stays (D46). Wrong: such an SGBD cannot be described
  or screened here.
- P4-R20: trip D's fourth session has no as-recorded strict proof, accepted. Wrong: one session
  of trip D is proven only on its derived recording.
- P4-R21 (process): the whole-branch review ran as four area reviews (A1 the parameters and
  `Obd`; A2 the live interface, the link cases and the replay; B the structure tests and the dev
  runner; C the tools, the golden files and the documents), with no builds (the disk was at its
  floor), and task 12's review joined the one fix wave. Wrong: four seats where the process names
  one.
- **P4-R22 (safety):** one transmit takes at most 4,096 response-pending answers (D48). Wrong: a
  job whose module answers pending more than 4,096 times in one transmit ends where the reference
  would go on.
- P4-R23: one fix wave. The closure test's defeat through an options module and the C# replay
  open's regular-file check are ruled safety and fixed; the lock a cross-thread cancel needs is
  plan 5's (P5-R26), not added here. Wrong: a conflict in `obd.zig` and `live.zig` at plan 5's
  second merge.

## 37. What this does not cover

- **A device.** Nothing opened a serial device; every session was a replay. The device opener,
  and with it the latch write, the gate identity check and the holder check, are plan 5's.
- **The latch file.** The link keeps the gate's refusal in memory for the interface's life and
  makes no cable call after it (P4-F3), but nothing here writes or reads the latch the .NET engine
  writes. That belongs to the device opener (plan 5).
- **Timing against a real module.** Every timeout, the echo time, the regeneration wait and the
  pending wait are held to the reference's values on a fixed clock or a replay, not to a module
  that answers late or early. Only trip E (P6) can measure that.
- **D-CAN.** D-CAN's parameter table is not ported (decision J, D41); upstream runs the BMW-FAST
  transact at 115200 for it. The .NET engine would run a D-CAN SGBD; this engine answers IFH-0014.
- **A KWP2000\* exchange that succeeded, on a recording from the car.** Corpus e's one session
  that declares KWP2000\* is its one job that failed, in both engines (section 33). L5's
  successful answers are held by the 5 hand-written link cases only.
- **DS2** (P10, decision B), DS1 and `0x010C`: refused by the gate on both engines, with no
  transport here (D42).
- **A recording of trip D's fourth session as made at the car** goes as recorded in neither engine
  (section 33).
- **What the gate screen's tallies see.** The longest block (30) and the count of SGBDs that mask
  IFH-0041 at `xsetpar` (0) are counted only on the paths the probes reach on an empty recording
  (section 33).
- **A job that does not end, in the dev runner.** `ediabasd-run run` and `gate-screen` put no
  bound on a job's steps (`gate-screen` has no cancel either). On an empty replay every send
  fails at once, so an SGBD job that polls `xsend` with its traps masked never ends, and the
  command never finishes. The .NET tools hang the same way. The owner's 49 SGBDs all finished.
- **A recording event whose reason is `cancelled`** replays as a cancelled job here and as a
  failed call on the .NET engine (ruling P4-F2; README, "The link"). No recording of corpus e holds
  one.
- **Failure messages are not compared**, as in part 4: a failed job's record is SYS-0000 on both
  sides.
- **No step-level reference stores an answer from the live interface.** The replay traces run on
  an empty recording. The link cases hold `xsend`'s answer, the state bytes and the voltages
  through the interface table (not through the opcodes); corpus e holds real answers at the
  result level.
- **The installed binary cannot reach the link**, and nothing here changes that. It is held by:
  - "D1: only src/link/ and src/testing/replay.zig name the parts of libkline that open the cable"
    (`root.zig`; the old D1 test, narrowed);
  - "no source file names libkline's device open", "every open of libkline's session is a device
    open or the replay open, each a needle", "the replay open is named only in
    src/testing/replay.zig" and "src/link/ and src/testing/replay.zig name only the stated part of
    libkline, and no reflection" (`root.zig`);
  - "front.zig, main.zig, stdio.zig and health.zig name nothing of link, interp or dev, and of
    testing only sgbd_builder" (the import closure from `main.zig`), "build.zig makes modules of
    main.zig, root.zig, testing/fixtures.zig and dev/run_main.zig only", "outside link/, interp/,
    dev/ and testing/, no source file holds the word replay", and R-nointerp's rules (d) and (e)
    (part 4, section 28);
  - the symbol checks: the installed executable, `ediabasd-run` and every test binary hold no
    device open, and the installed executable nothing of the link, the recording opener or the
    interpreter (`main.zig`, `run_main.zig`, `testing/symbols.zig`).

    Note, 2026-12-06 (plan 5, task 10): this no longer holds as written. The installed
    executable now links the job service, the link and the interpreter; it is given no cable
    and holds no opener. The rules that replace the closure test and the symbol check's
    needles, and what each cannot see, are in
    [ediabasd/README.md](../../ediabasd/README.md#what-keeps-the-installed-binary-from-the-cable).

  Each rule was broken once and reverted, and each failed its test (tasks 4, 5 and 8 and the
  merge list the mutations in their reports). One check task 5 removed failed no test: an ELF
  section-header size check that every header read already bounds. What they cannot hold: a raw OS open of
  a device node; a call a release build inlines away (the checks read Debug builds; a stripped
  build fails their canary); the window between the opener's file-kind check and its open; and
  libkline's own recording open, which has no regular-file check.

The Minor findings the reviews left open, from the plan's ledger. They are the whole-branch
review's input.

- Task 4: a name built at compile time in test or dev code is caught only by review.
- Task 5 (Minor 6) and P4-R12 c: the tests are not split out of `obd.zig` (3,255 lines).
- Task 9 (Minor 1): the runner holds test hooks (`ReplaySeen`) in its own code.
- Task 9 (Minor 6): up to 256 MiB of recording text per run is kept in the invocation's arena.
- Task 9: the runner's stale, move and "no recording" messages show the resolved real path where
  `Program.cs` shows the path as given; a failed move reports the Zig error's name; without
  `--jobs`, a run-name refusal starts with the list's path where C# says "the job list".
- Task 10 (Minor 6): the message `8c05911` added names only `--out`.
- Task 10: no test pins D46, and no total counts the files `sgbd.zig` refused.
- Task 11: a failed build can leave empty `OUT/sessions` folders.
- Task 1: `coverage run`'s empty recording has one temp name per process (judged harmless:
  `dev/coverage.Tests` runs one at a time).
- Final review A1 (Minor 4): a receive waits out its SGBD-given timeout; the job's cancel does not
  reach it, only libkline's cancel (`transmitCancel`) does (a plan-5 follow-up).
- Final review A1 (Minor 5): the concept cases' parse check holds the 7-value KWP2000\* block's
  tag (`failed`), not the state it leaves; `params.zig`'s own test holds that.
- Final review A2 (Minor 1): a cancel seen while the replay opener checks its path, or any opener
  answering `cancelled`, becomes IFH-0018 rather than a cancelled job.
- Final review A2 (Minor 3): libkline's recorder cuts a block's parameter list at 1,024 bytes
  (README D40; `kline/` is not changed here).
- Final review A2 (Minor 6): libkline's recording load has no size bound, and every connect that
  finds no session reads and parses the whole file again.
- Final review C (Minor 1): `m2-corpus.ts` and `telegrams split` read every `.jsonl` they are given
  with no regular-file check; `coverage run` now has one (section 38).
- Final review C (Minor 7): some prose lines over 100 columns remain in `dev/golden/README.md`,
  `dev/README.md` and sections 28, 34 and 37.

Closed in this write-up: `docs/development.md` named only the BMW-FAST link cases, and two lines
of `dev/golden/README.md` were not wrapped. Closed in the final fix wave (section 38): task 2's
symbolic link at `OUT/R` (both runners) and task 9's two `--trace` run names that differ only by
case.

Note, 2026-12-13 (branch `followups/dev-tools`, items B40 and B43): closed are task 9 Minor 1 (the
hook is in test builds only), task 9 Minor 6 (the text is read in a scratch arena), task 10
Minor 6 (the message names the trace folder too), task 10's D46 test and refused-file total, task
11's empty folders, and final review C Minor 1 (`telegrams` and `m2-corpus` read only regular
files). Left: task 9's messages that differ from `Program.cs`. Matching the paths would mean
carrying a display path beside every real path the runner checks; the "the job list" case
cannot arise, as the default list's run names pass the check; failure messages are not compared.

## 38. The final review and its fix wave

The whole-branch review ran as four area reviews (ruling P4-R21: A1, A2, B and C, as section 36
names them) beside task 12's own review. None of them built anything: the disk was at its floor.
They found no Critical issue. What they ruled for this plan was fixed in one wave (ruling
P4-R23), each change in behaviour with a test shown failing first (the comment and doc-line
changes have none):

- **The closure test followed no member of a module other than `ediabasd`** (B, Minor 1; ruled
  safety). A module bound in `build.zig` under an options name let `const std =
  @import("build_options")` reach `testing/` with every text test green, and `main.zig`'s symbol
  scan missed it too, as the use was at compile time only. Now the closure test refuses a member
  of `build_options` or `cli_options` that `build.zig` does not declare as an option, and a member
  of `kline` that is not one of libkline's root names, and the `std.` exemption holds only where
  `std` is bound to `@import("std")`.
- **R-nointerp** (the merge's review, I1; B, Minor 2): an import whose path is not the token after
  `@import(` (a comment between them, say) is a failure, not a pass, and import paths are compared
  without regard to letter case, as a Mac's volume opens them.
- **Response-pending had no end** (A1, Important 1; ruled safety): README D48, ruling P4-R22.
- **The live interface's single-thread contract was written nowhere** (A2, Important 1). It is
  now written in `link/live.zig` and at `transmitCancel` in `link/obd.zig`: every call is made on
  the job's thread, and a cancel from another thread needs the lock that plan 5 adds with its
  runner (the reference's `_handleLock`). `interp/iface.zig`'s comments on the implementations and
  on where a cancel surfaces were corrected (A2, Minor 5).
- **`coverage run` handed libkline any path as a recording** (B's seam with C; C, Minor 1; ruled
  safety). A recording that is not a regular file (a device node, a pipe, a folder, or a link to
  one) is now refused before libkline would open it, as the Zig opener refuses it (D45). The .NET
  binding's own replay open still has no such check (`engine/` is not changed here).
- **`gate-screen` (C#) wrote its outputs inside the Ecu folder if told to** (C, Minor 2). It now
  refuses `--out`, `--rows` and `--refused` there, as `ediabasd-run gate-screen` and `coverage run`
  do.
- **A symbolic link at `DIR/R` passed the stale check of both runners** (B, Minor 3; task 2's
  carried minor), so a session could be written at the link's target. Both refuse it now.
- **`ediabasd-run run` checked run names only with a replay folder** (B; plan 3's carried minor).
  It checks them with `--trace` too, as `coverage run` does (README D47, amended).
- **The gate fixtures `fix_gate_sends` and `fix_gate_trap` had no reference row** (B, Minor 4).
  `fixtures` writes them, `gate-rows.jsonl` was written again by its .NET test, and the branch
  where an `INITIALISIERUNG` that sends ends an SGBD's screen is held to the reference.
- **No golden case held the checksum flags or a setter after a setter** (A1, Minor 2), and none
  held D-CAN's short block (C, Minor 5). `link-cases.json` gained 3 cases (28) and
  `concept-cases.json` 1 (42), each `expect` written by its .NET test.
- **Smaller ones.** The setter keeps no reason for a DS1, DS2 or `0x010C` block set before a
  connect with a baud of 0 or below, as the binding's guard keeps none (A1, Minor 1); a doc line
  left twice in `params.zig` (A1, Minor 3); the concept cases hold the refusal's `what` and concept
  as well as its reason (A2, Minor 7); `moveSession` says a recording is larger than 256 MiB
  rather than "not a file" (B, Minor 6); `telegrams split` answers a failed write with one line
  and exit 1, removing what it wrote (C, Minor 3); a test comment counted three `xsend`s where
  there are two (C, Minor 4).
- **The documents**: D41's account of upstream's D-CAN (task 12's review, Important 1); which
  concepts the gate refuses and latches (Important 2); the pass line's KWP2000\* item (Important
  3); the roadmap's follow-ups for plan 5 (C, Important 1); D40, D46 and D47 amended, D48 added;
  the review count, the skip sites and the `ClearReason` sentence of this part.

The wave's checks. Each was shown failing first: on the tree before its fix, or, for item 3 and
the concept cases' refusal check, by a mutation. Item 3's RED put back the old `std.`
exemption, and the test that names `std.testing` from a module bound as `std` failed. The
reviewer's recipe failed after the fix as well: `build.zig` binding the engine module as
`build_options`, a file `const std = @import("build_options")` naming `std.testing`, and
`main.zig` using it at compile time only. Two tests failed on it: the closure test
(`build_options.testing is no option build.zig declares`) and R-nointerp. The refusal check
failed both concept-case loops when the concept compared was off by one. The golden files were
written by their .NET tests, twice each, with identical bytes:

- `link-cases.json`: 25 to 28 cases;
- `concept-cases.json`: 41 to 42 blocks;
- `gate-rows.jsonl`: 11 to 13 lines.

The new rows are `fix_gate_sends`' `<init>` (let through, the ident request, IFH-0003) and
`fix_gate_trap`'s `<init>` (refused, `ds2`, no error: the trap is masked). The Zig rows match
both byte for byte. Every reference answer was the one the tests were written to expect:
"0x0110, short" is IFH-0041 with no line call, and a refused block after a block is IFH-0041
and then IFH-0006. No port fix came out of them.

The suites at the wave's last code commit (`bfd0bb6`), each run through the load gate, one at a
time:

| Suite | Result |
|---|---|
| `ediabasd`: `zig build test -Drequire_test_ecu=true --summary all` (Mac) | 787 of 798 passed, 11 skipped |
| `ediabasd`: `zig build check-linux` | passed |
| `dev/linux-suite.sh ediabasd` (Docker, Linux aarch64) | 798 of 798 |
| `zig fmt --check ediabasd` | clean |
| `dotnet test engine/EdiabasLib.Native.Tests` | 48 of 48 |
| `dotnet test dev/coverage.Tests` | 112 of 112 |
| `dotnet test dev/census.Tests` | 36 of 36 |
| `npx vitest run` (mac-mcp) | 2,110 in 49 files |
| `npm --prefix mac-mcp run test:dev` | 267 in 16 files |
| `npm --prefix mac-mcp run typecheck:dev` | exit 0 |
| `python3 -m unittest dev/test_serve.py` | 81 tests, OK |
| `dev/check-no-bmw-files.sh` | exit 0 |

`kline/`, `gate/`, `third_party/ediabaslib`, `engine/EdiabasLib.Native` and `engine/ediabasd-net`
were not changed by the wave. The suites of `engine/ediabasd-net.Tests`, `vm-agent` and
`vm-watch` were not rerun in the wave.

---

# Part 6: the job service and the desk gate

Plans: [Zig job service](../superpowers/plans/2026-12-05-zig-job-service.md) (the roadmap's
phase P4, tasks 1 to 15) and [Zig desk gate](../superpowers/plans/2026-12-05-zig-desk-gate.md)
(phase P5, tasks 16 to 20), one task numbering across the two
([remaining roadmap](../superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md)). The job
service ports what a native `job` or `jobs` request goes through in the .NET engine
(`EdiabasService.cs` and the files beside it, `NativeEdiabasApi.cs` under them), 1:1, messages
included: request parsing, the error map, the run-time screen and its pins, the worker, the
timeout, the grace and the stuck exit, result shaping, the latch's writes, group variants, batches
and the audit lines. Two dev builds run it on a recording, one per engine (`ediabasd-replay`). The
desk gate runs both of them on every corpus, on the job lists the sweep and the census send, and
in tool sessions through this checkout's MCP server.

The installed `ediabasd` links the job service but is given no cable: `job` and `jobs` still
answer `no_interpreter` ([ediabasd/README.md](../../ediabasd/README.md#what-keeps-the-installed-binary-from-the-cable)).
The device opener (task 15, `service/device.zig`) is built and held, unmerged, on the branch
`native/zig-9-device-opener` for trip E (ruling PROG-R1).

**Nothing here talks to a car.** Every engine process in this part is a replay build, on an
empty folder, an empty recording, a hand-written recording or a recording M2 made at the car. The
owner's Ecu folder (corpora b, c and d, task 14), M2's recordings (corpus e) and the owner's
config (task 17's module list) were read at the desk, and every output was written under
`~/m3/p5/` and `~/m3/screen/`, outside the repo. Only totals from them are written here: no SGBD
or job name of the owner's, no telegram, no result, no VIN.

Status: plan 5's tasks 1 to 13 merged as PR #76 (`948e2ae`, 2026-12-07); the desk gate's
`mcp-desk.ts` and the documents (tasks 18, steps 1 to 4, and 19) as PR #77 (`b0a61a6`). Task 14,
the screen of every job of every file, ran to its end on 2026-12-09 with no row in the stopping
class, after one fix (PR #82, `c07cf69`), and Ryan accepted its two tallies on 2026-12-09. The
desk runs (tasks 16, steps 2 to 7, 17 and 18, steps 5 to 7) ran on 2026-12-07; the suites (task
16, step 1) on `c07cf69` on 2026-12-09.

- The screen (task 14), two passes over the owner's 1,604 files: 107,219 and 130,111 job rows,
  every one `same`; 0 rows in the stopping class; 0 unequal description hashes. Of the failed file
  lists, 1 differs in pass 1 and 2 in pass 2, all the accepted non-SGBD class of section 4.
- Corpora a and f: the suites, all green (section 40). Corpus b: 1,604 lines identical. Corpus c:
  1,246 of 1,251 rows identical, the 5 others the name rule of part 4 (D32). Corpus d: 947 of 948
  rows identical, the 1 other the D-CAN row of part 5 (D41). Corpus e: 26 sessions matched
  through the runner; through the service 24 of 24 requests `same`, with no recording line.
- The sweep's and the census's lists on an empty recording: 136 of 136 requests `same`; the 105
  jobs that have a first telegram have equal rows in corpus d on both engines.
- Through the MCP server: the same texts from both engines but for the engine's own line and,
  on one one-file replay, the D-CAN class.
- Two runs are not as the plan wrote them, with the engines identical in each: a batch on a
  lenient one-file replay (task 16, step 7) and the MCP session on the same kind of file (task 18,
  step 6). Ryan accepted both as limits of the replay method on 2026-12-07 (his decision D2;
  sections 44 and 46).

Reviews: every task of plan 5 passed an independent review. Tasks 2 and 3 passed the first time;
task 1 took a round for Minors; tasks 4, 5, 7, 8, 9 and 10 one fix round each; tasks 6, 11, 12
and 13 two. The merge of plan 4 and the two merges of `main` were each reviewed.
The whole-branch review ran as six area reviews: 0 Critical, 10 Important, fixed in one wave of
two groups and re-reviewed (section 48).

## 39. For Ryan: what to decide

Nothing below has been confirmed by Ryan unless it says so. Each item can be changed alone.

**Task 20's list** (the desk-gate plan, task 20, step 3):

1. **`_ARGUMENTS`, `_RESULTS`, `_TABLES` and `_TABLE` as a client's `job`** (README D29). The
   policy lets them through; the Zig engine answers `ediabas_error` `SYS-0008` before any SGBD code
   runs, where the .NET engine answers them from the SGBD's info section and tables. No file under
   `mac-mcp/src` sends one. Keep `SYS-0008`, or port the four virtual jobs (each with golden
   cases). Two `job-cases.json` cases are named for it (section 47).
2. **The Mac server's refusal of a replay build on the owner's store** (task 12, rulings P5-R21
   and P5-R21 b). On a replay build the server refuses every engine-asking tool unless
   `EDIABAS_DATA_DIR`, `EDIABAS_HISTORY_FILE` and `EDIABAS_AUDIT_LOG` are all set and `capturesDir`
   is inside the data folder (section 46 shows it: `[config_error]`, and no `job` reached the
   engine). The roadmap asked only for a warning. Keep the refusal, or warn only: then, when the
   variables are not set, a replay call's reads are filed in the owner's `last-reads.json` and its
   audit line in his audit log, where nothing tells it from a car read.
3. **`traceDir` without `api.trc`.** With `traceDir` set, the Zig engine writes `ifh.trc` only,
   and cuts one job's trace at 64 MiB (D67); the .NET engine sets EdiabasLib's `TracePath` there,
   which writes its API trace too ([docs/api.md](../api.md#ediabasd-stdio-native-engine)). Keep,
   or add an API trace.
4. **Any class task 14 left open: none.** Both passes ended with every job row `same` and 0 rows
   in the stopping class (section 43). The one class that is not `same` is a failed file list on
   the file that is not an SGBD (and, in pass 2, the group the variant map pointed at it), the M3
   difference accepted in section 4. D61's fuller fix (the plan's follow-up for task 14) would
   change nothing the two passes saw: a job the flag refuses answers with a message and details of
   the Zig engine's own, so its row could not be `same`, and every job row of both passes is. The
   flagged jobs were not counted directly.
5. **The exceptions `job_cases.zig` names**: 13 of the 60 cases (section 47). Eleven are D61's
   shapes (rulings P5-R14 b, P5-R41, P5-R44): the Zig screen refuses a job whose description two
   readers read differently, with a message that offers no approval, where the reference refuses
   with another message. Two are D29's (item 1). Confirm D61 and D29, or reject them.

**Also open from plan 5** (its follow-ups for task 20, and its list for Ryan):

- **D60 to D68**, each proposed in [ediabasd/README.md](../../ediabasd/README.md#how-it-differs-from-the-net-engine)
  with what rejecting it costs: D60 (a stdio line measured in bytes), D61 (the flag), D62 (three
  answers of the screen's file reading), D63 (ill-formed UTF-8 refuses the line), D64 (a lone
  surrogate escape read as U+FFFD), D65 (a `wait` sleeps in slices and stops at the cancel), D66
  (`ENDE` under the 10 s grace), D67 (the trace cap), D68 (a worker thread that cannot start
  runs nothing).
- **An `ENDE` refusal has no audit line** (ruling P5-R11 c). When the gate refuses a frame in
  `ENDE`, the job's answer is `ok`, the latch holds job `ENDE`, and no audit line records the
  refusal; the client is not told the request latched. Both engines do this; `job-cases.json`
  pins it as the reference answers.
- `std.json.Scanner` in place of the hand-written request reader (P5-R6); fixing the C#
  reference where it throws on a lone surrogate (P5-R7, D64); the Linux behaviour of the replay
  build's regular-file check, unproven until a .NET suite runs on Linux (P5-R10); a screen that
  follows `uses` (P5-R11 a); `describe` against the run-time screen (P5-R14, D61); libkline's
  1,024-byte parameter buffer (part 5, D40).
- The .NET engine follows symbolic links in the Ecu folder where the Zig engine refuses them
  (D31); a cached variant that exists only as a `.grp` gets a different refusal code on each
  engine (PR #82's follow-up; both refuse, no screen row reaches it).

Decided already: D30 and D32 widened to let a hyphen into an SGBD name (Ryan, 2026-12-08, PR
#82); the two replay-method limits of tasks 16.7 and 18.6 accepted (Ryan's D2, 2026-12-07); task
14's two tallies accepted (Ryan, 2026-12-09).

## 40. Commands, versions and the suites

| | |
|---|---|
| Repo | `main` at `c07cf69` (PR #82) for the suites and task 14; `a5d6126` (PR #79) for tasks 16, steps 2 to 7, 17 and 18, steps 5 to 7, run before PR #82 |
| Zig | 0.16.0 |
| .NET | SDK 10.0.404, EdiabasLib at `third_party/ediabaslib` `5e9efc532` |
| Node | v24.16.0 |
| Mac server | 0.14.0, this checkout's build |
| Replay builds | `(cd ediabasd && zig build replay)` gives `ediabasd/zig-out/dev/ediabasd-replay`; `$D build -c Release dev/ediabasd-replay` gives `dev/ediabasd-replay/bin/Release/net10.0/ediabasd-replay`. Task 14's are listed by SHA-256 in `~/m3/screen/binaries.sha256` |

The commands, each with its outputs under `~/m3`:

| Run | Command |
|---|---|
| task 14 | `node dev/engine-diff.ts screen --net NETR --zig ZIGR --config-net … --config-zig … --out … --state … --timeout 90 --only …`, four shards per pass, under `caffeinate` |
| corpus b | `census listing-hashes` and `ediabasd-run listing-hashes`, on the owner's folder |
| corpus c | `census concepts --rows` and `ediabasd-run init-census` |
| corpus d | `gate-screen --rows` and `ediabasd-run gate-screen`, the 49 SGBDs and two `--with-args` pairs of part 5 |
| corpus e, runner | `ediabasd-run run --interface replay --strict-replay-dir …`, then `coverage compare --exact` against part 5's .NET records |
| corpus e, service; task 17 | `node dev/engine-diff.ts jobs --net NETR --zig ZIGR --config-net … --config-zig … --requests … --out …` |
| task 18 | `node --import ./dev/ts-resolve.mjs dev/mcp-desk.ts --calls … --out …`, with the environment of the desk-gate plan's task 18, step 5 |

The suites (task 16, step 1: corpora a and f), the job-service plan's seven lines, run on
`c07cf69` on 2026-12-09, one at a time, in the foreground, through the load gate
(`~/m3/p5/scripts/suite-16-1.sh`, logs in `~/m3/p5/suite/`). Each exited 0.

| Suite (command) | Result |
|---|---|
| `kline`: `zig build test --summary all` | 128 of 131 passed, 3 skipped (the platform skips of part 5) |
| `gate`: `zig build test --summary all` | 47 of 47 |
| `ediabasd`: `zig build test -Drequire_test_ecu=true --summary all` (Mac) | 982 of 993 passed, 11 skipped |
| `dotnet test engine/EdiabasLib.Native.Tests` | 48 of 48 |
| `dotnet test engine/ediabasd-net.Tests` | 209 of 209 |
| `dotnet test vm-agent/EdiabasAgent.Tests` | 2,053 of 2,053 |
| `dotnet test dev/coverage.Tests` | 132 of 132 |
| `dotnet test dev/census.Tests` | 89 of 89 |
| `npx vitest run` (mac-mcp) | 2,122 in 49 files |
| `npm run test:dev` (mac-mcp) | 507 in 19 files |
| `dev/check-no-bmw-files.sh` | exit 0 |

The plan asks for no skipped test in `ediabasd`. The 11 are the tests that need a case-sensitive
temp folder, which the Mac's volume is not: each returns `error.SkipZigTest` after
`caseSensitive` (5 in `ecu_folder.zig`, 1 each in `describe.zig`, `interp/ops_tables.zig`,
`interp/files.zig`, `interp/container.zig`, `interp/ops_files.zig` and `dev/run_main.zig`). They
run in the Linux container (`dev/linux-suite.sh ediabasd`), which fails on a skip; that suite was
not part of this run. PR #82 reported 982 of 993 in Debug and in ReleaseSafe on the same tree.

## 41. The golden files

Each `expect` is written by its .NET test under `BIMMER_WRITE_FIXTURES=1` and compared by the
same test otherwise; each `given` is written by hand
([dev/golden/README.md](../../dev/golden/README.md)). None changed after plan 5's pull request.

| File | What | Count | Written by |
|---|---|---|---|
| `request-cases.json` | `job` and `jobs` bodies and what the reference's parser gives: number forms, escapes, surrogates, ill-formed UTF-8, the order of the checks, one case per class of the JSON grammar the Zig reader decides; `argBytes`, `args` texts as Windows-1252 bytes | 157 cases (46 when plan 5 began), 12 `argBytes` | `RequestCasesTests.cs` |
| `stdio-cases.json` (new) | each request case sent as a stdio line, plus four lines at the 65,536 limit, a bare CR, ill-formed UTF-8 in a well-formed job's `args`, and four lone surrogate escapes outside a job's params; every line the .NET stdio front writes back | 167 lines | `StdioCasesTests.cs` |
| `service-cases.json` (new) | the agent's `EdiabasService` over a scripted engine on a fixed clock (the roadmap's H7): `shaping`, and `cases` by name: screen 17, timeout 9, batch 9, stuck 5, refusal 4, error 3 | 10 shaping, 47 cases | `ServiceCasesTests.cs` |
| `job-cases.json` (new) | the .NET engine's whole front on six job fixtures and hand-written recordings: screen 24, results 8, group 8, cable 5, error 3, refused 3, latched 3, args 2, batch 2, jobs 1, timeout 1 | 60 cases | `JobCasesTests.cs` |
| `state-files.json` (new) | the exact bytes of `latch.json` and `variants.json` as the .NET engine writes them | 9 latch, 4 variants | `StateFilesTests.cs` |
| `error-cases.json` | unchanged: the error map | 412 cases | `ErrorCasesTests.cs` |

The job fixtures (`ediabasd/src/testing/fixtures.zig`): `fix_job.prg`, `fix_job2.prg`,
`fix_ende.prg`, `fix_group.grp`, `fix_job_uses.prg` and `fix_shapes.prg` (the info-section shapes
two readers read differently, and two controls). One `job-cases.json` case is a replay-only path
(`cable: a recording that ends before the send (replay only: IFH-0003)`); the README says why
nothing about a real cable is to be read from it.

## 42. The P4 table, row by row

The job-service plan's table: each row of the roadmap's P4, and what judges it. Each judge passed
at the plan's head and on `c07cf69`.

| Row (P4) | Zig | Judged by |
|---|---|---|
| Request parsing, timeout clamp | `service/request.zig`, `service.zig` | the 157 request cases; `service-cases.json`'s `timeout:` cases. Every case gives the reference's answer |
| Latch first; gate identity | `front.zig` | task 10's tests; `job-cases.json`'s 3 `latched:` cases |
| Policy verdict; Ecu file exists | `service.zig` | `service-cases.json` (47 cases, the jobs started compared in each) |
| Run-time screen, pin, argument screen | `service/job_screen.zig` | `service-cases.json`'s 17 `screen:` cases; `job-cases.json`'s 24; task 14 (section 43) |
| Group variants | `engine_runner.zig`, `variants.zig` | `job-cases.json`'s 8 `group:` cases; `state-files.json`; task 14's pass 2 |
| Cable-holder check | `engine_runner.zig`, `cable.zig`; `device.zig` (task 15, held) | task 9's tests on a cable rig; task 15's tests on its held branch. On `main` no installed binary has a cable |
| Cable per request | `engine_runner.zig` | `job-cases.json`'s `opens` in every case; corpus e through the service (section 44) |
| Worker, timeout, cancel, grace, exit 3 | `service.zig`, `engine_runner.zig`, `stdio.zig` | `service-cases.json`'s 9 `timeout:` and 5 `stuck:` cases; tasks 9 and 10's tests |
| Result shaping | `service/shaping.zig` | the 10 `shaping` cases; `job-cases.json`'s 8 `results:` cases |
| Error mapping, 9001 to 9008, cable reason | `service/error_map.zig`, `engine_runner.zig` | the 412 error cases; `job-cases.json`'s 5 `cable:` cases |
| `frame_refused`, the latch's four writes | `latch.zig`, `engine_runner.zig`, `stdio.zig` | `job-cases.json`'s 3 `refused:` cases; `state-files.json`; the plan's Review Focus 1 tests |
| Batch rules; audit lines; CLI `job` | `service.zig`, `front.zig`, `cli.zig` | `service-cases.json`'s 9 `batch:` cases; `job-cases.json`'s `expect.audit`; task 11's CLI tests |

Where a case's answer here is not the reference's, the test names it with its reason and holds
how far it may differ (section 47). The stdio front is held to all 167 lines of
`stdio-cases.json`, 13 of them named.

## 43. The screen comparison (task 14)

Both replay builds, on a source that is an empty folder, so every open fails as `no_device`: a
job that passes the screen runs to its first interface call and answers `cable_not_found`; an
offline job runs to its end. Nothing could be sent. `engine-diff screen` asked every job of every
file of the owner's folder (1,251 `.prg` and 353 `.grp`), in four shards per pass. Binaries from
`c07cf69`. Outputs: `~/m3/screen/pass1.jsonl`, `pass2.jsonl` and `shards1/`, `shards2/`.

- Pass 1, plain: no `reviewedJobs`, no cached variant.
- Pass 2, with approvals and cached variants. A scratch script wrote 5,748 `reviewedJobs` from
  pass 1: (a) 3,244 jobs the reference answered `job_needs_review` for, each pinned to its
  description hash (185 more have an empty description and no hash to pin); (b) 2,504 jobs that
  passed, every tenth, pinned to `000000000000`. It also wrote a `variants.json` mapping the i-th
  of the 353 groups to the i-th `.prg`.

| | Pass 1 | Pass 2 |
|---|---|---|
| files | 1,604 | 1,604 |
| rows | 107,578 | 130,118 |
| job rows | 107,219 | 130,111 |
| of which with arguments | 28,388 | 34,352 |
| job rows `same` | 107,219 | 130,111 |
| refused on both before the job ran (`job_not_allowed` or `job_needs_review`) | 79,718 | 95,659 |
| stopped on both before the car (`cable_not_found`) | 27,494 | 34,185 |
| the same EDIABAS error on both | 0 | 260 |
| results compared (offline jobs that ran) | 7 | 7 |
| failed file lists | 359 | 7 |
| of which `same` | 358 | 5 |
| of which `different` | 1 | 2 |
| `ZIG_STARTED_WHAT_NET_REFUSED` (the stopping class) | **0** | **0** |
| any other class (`message_only`, `zig_refuses_more`, `both_refuse`, `latched`) | 0 | 0 |
| unequal description hashes | 0 | 0 |
| wall time per shard | 6,193 to 6,381 s | 11,045 to 11,453 s |

The job rows by the reference's answer: pass 1, `job_not_allowed` 76,079, `cable_not_found`
27,494, `job_needs_review` 3,639, `ok` 7; pass 2, `job_not_allowed` 92,923, `cable_not_found`
34,185, `job_needs_review` 2,736, `ediabas_error` 260, `ok` 7.

Every row that is not `same`, by class:

- **A failed file list, `ediabas_error` (.NET) against `sgbd_unreadable` (Zig)**: 1 row in pass
  1, 2 in pass 2. The one file of the folder that is not an SGBD, and in pass 2 also the group the
  variant map pointed at that file. Both engines refuse it; this is the difference accepted in
  section 4.

The `same` file lists: in pass 1, 353 groups (`needs_car` on both: no cached variant, and the
folder source opens nothing) and 5 files whose names hold a hyphen, a space or parentheses
(`job_not_allowed` on both: the policy's name shape). In pass 2 the groups list through their
mapped files; the 5 remain.

Step 4's checks on pass 2 (the controller's, from the rows; `PROGRAM.md`, 2026-12-09): (a) the
3,244 approved jobs that take no arguments are `cable_not_found` on both, none still
`job_needs_review`; 191 rows with arguments are `job_needs_review` on both, for the argument
screen. (b) 1,496 pinned jobs that take no arguments are `job_needs_review` on both with
identical answers (the same message and hash); 1,007 ran to `cable_not_found` on both, jobs the
policy lets through by name, which no pin applies to. Groups: 352 of the 353 were screened
against their mapped file; the one mapped to the file that is not an SGBD has no jobs. Two
groups whose variants have a hyphen in their names were screened through the group (PR #82);
the same names asked directly are `job_not_allowed` on both. Three groups got a row with
arguments that their mapped file did not, from `engine-diff`'s choice of rows; the engines agree.

**The stops before this run.** The first pass 1 (2026-12-07) stopped on one stopping-class row
after 179 files (10,893 of 10,894 rows `same`, 0 hash differences). It was the tool, not an
engine: the Mac slept 546 s on battery, `engine-diff`'s 90 s timer counted the sleep, and the
Zig engine answered `cable_not_found` 151 ms after the wake; the row was `same` on three reruns.
Pass 1 ran again under `caffeinate` on mains power and agreed. Pass 2 then stopped at 799 of
1,604 files: 23 stopping-class rows, all in 2 group files, and 67 rows not `same`. Two causes,
fixed by PR #82 (section 48): a hyphen in a group's variant name, and a variant missing from the
folder. After the fix a repro on the 8 groups concerned gave 762 of 762 `same`, and both passes
were run again from empty outputs (the tables above). The earlier outputs are in
`~/m3/screen/run-2026-12-07/`. The pass 2 rerun's first start failed in 1 s, as designed: the
replay builds refuse a pre-made state folder without their marker file (P5-R10); the marker
was copied in and pass 2 restarted.

## 44. The six corpora (task 16)

**Corpora a and f**: the suites, section 40.

**Corpus b**, BESTDIS's listing of the owner's files: `census listing-hashes` and `ediabasd-run
listing-hashes`, 1,604 lines each (1,603 hashes and 1 error line, the file that is not an SGBD),
byte-identical. As plans 2 and 3 found. The folder's listing after the runs equalled the one
before.

**Corpus c**, every `.prg`'s `INITIALISIERUNG` on a capture interface:

| | .NET | Zig |
|---|---|---|
| rows | 1,251 | 1,251 |
| `ok` | 1,233 | 1,228 |
| `no_xsetpar` | 17 | 17 |
| `error` | 1 | 6 |
| rows identical | 1,246 | |

The 5 rows that differ are the class of part 4 (section 24): file names holding a hyphen, a space
or parentheses, outside D32's name rule, which the Zig engine does not find. This ran on
`a5d6126`, before PR #82 let the hyphen in; README D32 says the 2 hyphen rows should now agree
and the 3 others remain. Corpus c was not run again on `c07cf69`.

**Corpus d**, the gate screen of part 5's 49 SGBDs: 948 rows on each side (refused 240, let
through 618, nothing sent 90), the job policy version 7. 947 rows identical; 1 differs in its
error only (IFH-0003 against IFH-0014), the D-CAN row of part 5 (D41). The .NET rows are
byte-identical to part 5's `~/m3/d/net.jsonl`. The Zig tool's tallies are part 5's: 47 SGBDs set a
parameter block, the longest 30 elements; 0 ran `xsetpar` with IFH-0041 trapped.

**Corpus e through the runner** (`ediabasd-run run` against part 5's .NET records, `coverage
compare --exact`): on the derived recordings, b 2 of 2, c 20 of 20, d first 1 of 1, d second 1 of
1, d warm 2 of 2: 26 of 26. As recorded at the car, trip D's three runs matched (1, 1, 2), and
the one session that cannot go as recorded ended the same way in both engines ("recording ended:
asked dsr"), as in part 5.

**Corpus e through the service** (step 6). Per trip, the derived recordings in a folder of their
own, one per open, the job list as `job` request lines, both replay builds strict, through
`engine-diff jobs`:

| Trip | Requests | `same` | Answers (both engines) | Recording lines |
|---|---|---|---|---|
| b | 2 | 2 | 2 `ok` | 0 |
| c | 20 | 20 | 19 `ok`, 1 `ediabas_error` | 0 |
| d warm | 2 | 2 | 2 `ok` | 0 |

Exit 0 each. Each strict replay went as recorded and left nothing, so the service opens, runs
`INITIALISIERUNG`, the job and `ENDE`, and closes with exactly the calls the runner's reference
made. Trip C's one `ediabas_error` is the job that failed in part 5 too.

**The same lists as one `jobs` request each** (step 7), on a lenient replay of one file holding
the trip's sessions: `same` on all three trips (both engines give the same batch answer). The
batch's items equal the single answers of step 6 (durations aside) for b (2 of 2) and d warm (2
of 2), and for c in 7 of 20, on both engines alike: trip C's batch answers 7 `ok` and 13
`ediabas_error`. Not as the plan expected. A batch opens the cable once and resolves a group once,
so it skips a group identification that the singles each made; the one file holds the sessions in
the order the singles consumed them, and from that point the lenient replay answers out of step
(both engines print the same lenient-mismatch line at the same event). Ryan accepted this as a
limit of the replay method, not an engine difference (his D2, 2026-12-07).

## 45. The sweep's and the census's lists (task 17)

On an empty recording (a `.jsonl` file of no bytes: every open succeeds, nothing answers), not
strict. The list, from the owner's `expectedModules` (`always` and every `byOption` entry): 43
modules, `FS_LESEN`, `IS_LESEN` and `IDENT` each as a `job` line (129), then the same 129 as `jobs`
lines of 20 (7 requests, the last of 9): 136 requests.

- `engine-diff jobs`: exit 0, 136 of 136 `same`.
- The tally by code, the same on both engines, single answers and batch items alike: every one
  `ediabas_error`; by EDIABAS code IFH-0003 105 (the send went unanswered), SYS-0010 10 (the
  SGBD's `INITIALISIERUNG`, which sends, failed first), SYS-0008 14 (the SGBD has no such job).
  `job_not_allowed` 0, `cable_not_found` 0, and `ecu_not_found` 0: every module named has its file
  in the folder.
- **The first telegrams** (step 3): of the 129 jobs, 105 have a row of their own in corpus d
  (`~/m3/p5/d/`) on both engines, and the two rows are equal in all 105 (frame, service byte,
  refusal, error). The other 24 have no first frame of their own: 14 are jobs the SGBD lacks
  (SYS-0008), and 10 are on 4 SGBDs whose `INITIALISIERUNG` sends first, so their first frame is
  that SGBD's `<init>` row. Those 4 were screened again now on both engines (`gate-screen --rows`
  and `ediabasd-run gate-screen`): 4 `<init>` rows added, equal between the engines and equal to
  corpus d's.
- **The vehicle status batches** (step 4): the two `jobs` requests `ediabas_vehicle_status` sends
  on native for the owner's `voltageSources` (4 items and 1), on the empty recording and on trip
  C's file: 2 of 2 `same` on each.

## 46. Through the MCP server (task 18)

This checkout's Mac server, built, driven by `dev/mcp-desk.ts` (PR #77) with its own config,
state, data, history and audit paths under `~/m3/p5/mcp/<engine>/`, once per engine. The owner's
three folders (`~/.local/state/bimmer-bridge`, `~/Library/Application Support/ediabas-bridge`,
`~/Library/Logs/ediabas-bridge`) were listed before and after each of the eight runs: unchanged
every time. Every `bridge_health` showed the replay warning, and `00-bridge_health.txt` differs
between the engines only in the engine's line and the start time.

- **Step 5, no data folder**: one `ediabas_read_faults`, without `EDIABAS_DATA_DIR`. Both engines:
  `[config_error]` with task 12's message. The engine's audit log at that time holds only
  `health` lines: no `job` reached it.
- **Step 6, trip C's recording as one file**: `ediabas_vehicle_status`, then `ediabas_read_faults`
  for the 6 modules trip C read fault memory from. Every text starts `REPLAY BUILD:`. Not as the
  plan expected: on one file the lenient replay goes out of step as in section 44, so 5 of the 6
  fault reads end in an error on both engines; and in 2 of those the error differs, IFH-0003 on
  .NET against IFH-0014 on Zig, the D-CAN class (D41). Ryan accepted this as a limit of the replay
  method (his D2). Run again on a replay folder of one recording per open (8: the two vehicle
  status batches and trip C's 6 fault reads) with one `ediabas_read_faults` call per module: `diff
  -r` of the two output folders shows only `00-bridge_health.txt`; 5 of the 6 fault tables read,
  1 ends in an error on both, and the tables hold what trip C read (the controller's check,
  `PROGRAM.md`, 2026-12-07).
- **Step 7, the sweep and the census on the empty recording**: `ediabas_vehicle_status`, then
  `ediabas_sweep` three times and `ediabas_census` three times. Measured: neither starts. The
  vehicle status reads no voltage, so no car session begins, and each of the six calls answers
  `[invalid_arguments]` "starts only during a car session … Nothing was sent", with the replay
  notice after it. The texts are identical between the engines. The lists themselves went through
  `engine-diff` (section 45).

An error result carries the replay notice after its first line rather than at the start, as
`docs/tools.md` says since task 12; the `[config_error]` of step 5 carries none, as the server
refuses before it asks the engine.

## 47. Every answer that differs from the reference

**Golden cases**, each named in the test that compares it, with how far it may differ:

| File | Case | Reason | Allowed to differ in |
|---|---|---|---|
| `job-cases.json` | `screen: shape: a lower-case jobname: line before the job's own block` | D61: the reference reads the first block's term | the error's message, description and matches; `screenDiffers` |
| | `screen: shape: a lower-case arg: line as the first argument` | D61: the reference reads the argument comment of the row the lower-case `arg:` starts | the same |
| | `screen: shape: an ARGCOMMENT after a RESULT line` | D61: the reference adds the comment to the last `ARG` row | the same |
| | `screen: shape: two blocks whose names differ only in case` | D61: the reference reads the upper-case block's term | the same |
| | `screen: shape: a JOBNAME line ending in CR` | D61 (P5-R41): the reference refuses it as having no description; here no approval can let it run, and the message says so | the same |
| | `screen: shape: a JOBNAME line ending in NUL` | the same | the same |
| | `screen: shape: a JOBNAME line ending in a space` | the same | the same |
| | `screen: shape: a JOBNAME line with a leading space, then the name's own block` | D61: the reference reads only the second block | the same |
| | `screen: shape: a line past 1,097 bytes` | D61: the reference reads the line's rest as a `JOBCOMMENT` | the same |
| | `screen: shape: a pinned description whose line ends in CR` | D61: the reference's text keeps the CR, so its hash is not the pin's | the same |
| | `screen: shape: an info section that ends without a newline` | D61: the reference never reads the last line, so the job has no argument rows | the same |
| | `results: _ARGUMENTS with no job named` | D29: not a virtual job here (`SYS-0008`) | the answer, which must be that failure; latch, variants and opens the reference's |
| | `results: _ARGUMENTS of STATUS_ARGS` | the same | the same |
| `stdio-cases.json` | `job: invalid UTF-8: overlong slash`, `encoded surrogate`, `above U+10FFFF` | D63: ill-formed UTF-8 refuses the line | the answer the README gives |
| | `job: invalid UTF-8: overlong 3-byte slash in a string`, `overlong 4-byte slash in a string`, `stray continuation byte in a string` | D63 (the reference: `job_not_allowed`) | the same |
| | `line: C0 AF (ill-formed UTF-8) in the args of a well-formed job` | D63 (the reference: `job_not_allowed`, `shape.args`) | the same |
| | `line: 40,000 é in args (80,000 bytes)`, `line: params of 65,536 bytes, mostly é (65,569 bytes)` | D60: the line is over 65,536 bytes | the same |
| | `line: lone surrogate escape in method`, `in id`, `in a root key` | D64: the reference's process ends | the same |
| | `line: lone surrogate escape in describe's ecu` | D64: the reference answers `internal_error` | the same |

13 of the 60 job cases and 13 of the 167 stdio lines. Every one refuses or fails where the
reference refuses or fails, or answers where the reference's process ends; none runs a job or
opens the cable where the reference does not (`job_cases.zig`'s test "a named case may differ only
as its name allows: a job run, an open or a code is never named away"). Every other case of the
six golden files, and all 47 service cases and 157 request cases, give the reference's answer
whole.

**Desk runs** (sections 43 to 46), by class, with no case name of the owner's:

- the file that is not an SGBD: `ediabas_error` against `sgbd_unreadable` (task 14, 1 and 2
  rows; accepted, section 4);
- the name rule (D32): 5 rows of corpus c, 2 of which PR #82 should have closed;
- D-CAN (D41): 1 row of corpus d, 2 fault reads in task 18's one-file session;
- the two replay-method limits of tasks 16.7 and 18.6, identical between the engines (Ryan's D2).

## 48. What was found while porting

From plan 5's ledger, rulings and reviews, and the runs after it.

**In the reference, ported or written down:**

- The reference's parser throws on a property name holding a lone surrogate escape, and its front
  answers `internal_error`; the Zig front answers the same (P5-R7). Its process ends on a lone
  surrogate in `method`, `id` or a root key (D64).
- The reference refuses every ill-formed UTF-8 job line too, by its shape rule after reading the
  line as U+FFFD; the first reading of P5-R8 ("it may accept the request") was wrong (P5-R36).
- Two `SYS-0000` answers are upstream's own: a group whose `IDENTIFIKATION` gives no variant, and a
  results name given twice (P5-R11 d). The reference finds no description for a job from a used
  file, so it answers `job_needs_review` (P5-F20, P5-R11 a).
- The reference's run-time screen reads descriptions through EdiabasLib's `_JOBCOMMENTS` and
  `_ARGUMENTS`, which read eight info-section shapes otherwise than `sgbd.zig` and the VM agent's
  `SgbdFile.cs` do. A first account that a lower-case `jobcomment:` key differed was wrong: neither
  reads it. Ruled safety (P5-R14): the parser flags such a job and the screen refuses it (D61);
  the fixture `fix_shapes.prg` and 13 golden cases hold it.
- An `ENDE` refusal leaves the job's answer `ok` with no audit line (P5-R11 c; section 39).
- The reference sets its state to busy before `Thread.Start`, so a start that throws leaves every
  later job failing until a restart (D68).

**In the port, each fixed with a test that failed first:**

- The screen's file cache was checked by the request arena's address and lived in it: a later
  request at the same address would read freed memory (P5-R15).
- The screen's reads made no budget check, and an out-of-memory came before the break, leaving a
  started job unbroken (P5-R17).
- The latch's fallback never ran off Windows, and on Linux an `EINVAL` could panic (P5-R20,
  safety); `state-files.json` now holds the bytes.
- "Finished means joined" did not hold its window; tests waited up to 10 s of real time including a
  thread start (P5-R28); the cross-thread cancel takes a lock every path that changes the session
  holds (P5-R26, P5-R32).
- The structure rules that keep the installed binary from a cable could be beaten by plain
  spellings; every rule and needle now has mutations that fail it (P5-R35; 57, 38 and 40 in the
  main, cli and closure checks).
- The Zig replay build wrote its recording lines once per session, the .NET one once per open
  (P5-R37); a folder recording libkline refused replaced every later one.
- A job thread that could not start ran its job inline on the request thread, where no timeout
  could bound it (D68, P5-R43); the cancel flag was left set before `ENDE`, cutting its waits.
- `health` read only the latch file, not a refusal kept in memory after a failed write; the stdio
  cases' test never compared `details` or `result`; the build graph's test read only path strings.
- The Mac server: a replay call's audit line in the owner's log could not be told from a car read
  (P5-R21 b).
- `engine-diff`: as first ruled, every row both engines answered `cable_not_found` was in the
  stopping class (P5-R38); a row both answered from a latch is now `latched` and never exits 0
  (P5-R39); its `same` count is split by what was compared, and its screen compares recording
  lines (P5-R42).

**At the desk gate:**

- PR #82 (task 14's pass 2 stop): an SGBD name with a hyphen was refused, so a group whose variant
  names such a file failed where the reference ran it; and a group's variant missing from the
  folder answered `ecu_not_found` where the reference's `_JOBCOMMENTS` run answers `SYS-0000`. Both
  fixed; README D20, D30 and D32 updated (Ryan confirmed D30 and D32 on 2026-12-08).
- `engine-diff`'s 90 s timer counts a span in which the host slept (task 14's first stop): a
  follow-up, so that such a span is flagged rather than read as a timeout.
- Building the .NET replay build also rebuilds the installed .NET engine's default binary; it is
  built in a worktree (`dev/README.md`).
- The plan's paths: the owner's `config.local.json` is at the repo root, not in `mac-mcp/`; the
  runner's build needs the EdiabasLib submodule checked out.
- For trip E: `zig build -Doptimize=ReleaseSafe` failed on `main`, and in ReleaseSafe the symbol
  checks' needles were inlined away, so "holds no device open" checked nothing. Fixed by PR #79
  (`noinline` needles, a ReleaseSafe CI job).

## 49. What this does not cover

- **A device.** No device has been opened by the installed Zig engine, and none by any Zig
  engine against a car. The device opener (task 15) is built and held on
  `native/zig-9-device-opener`. Plan 6's task 7 makes the first open of the real cable, with
  nothing plugged in; a bare-cable desk pre-run of it on 2026-12-07, against the held build, is
  recorded in the program ledger and is not part of this desk gate. Trip E is the first session
  at the car.
- **Timing.** Every timeout, wait and grace is held to the reference's values on a fixed clock,
  a scripted runner or a replay, not to a module. Only trip E measures it.
- **Strictness of trips B and C.** Their recordings carry no `want` on their receives, so their
  sessions are strict only as derived (part 5, section 33): the strict replays here ran on
  recordings the .NET engine derived from them.
- **The sweep and the census were not walked.** Through the MCP server neither starts on an empty
  recording (section 46); their job lists went through `engine-diff` only (section 45).
- **`Device`'s open is proven on a stand-in function**, not on a device (task 15's tests).
- **A job that does not stop** was shown only with a scripted runner (`service-cases.json`'s
  `stuck:` cases) and the engine runner's tests, never on a recording through a replay build.
- **Corpus c after PR #82**: not rerun; the 2 hyphen rows are expected to agree.
- **The screen compares where each job stopped, not results**, for every job that reached the
  cable: on an empty folder every such job ends in `cable_not_found`, and 7 offline jobs per pass
  gave results. That the screen's verdicts are the reference's is what it shows.
- **D61's flagged jobs on the owner's files were not counted directly** (section 39).
- **The Linux container suite** (`dev/linux-suite.sh ediabasd`), where the 11 skipped tests run,
  was not part of task 16's run.
- **DS2** (P10, Ryan's D9: after publish), D-CAN (D41) and the other concepts the gate refuses, as
  in part 5.

---

# Part 7: Trip E

Plan: [trip E](../superpowers/plans/2026-12-05-trip-e.md) (the roadmap's phase P6). Sections 50 to 54 are
tasks 5 to 7: the assumptions checked, the trip worktree and its builds, `~/m2/trip-e.sh`, the
rehearsals on replay and the bare-cable desk run. Sections 55 to 60 are tasks 8 and 9: the car
on 2026-12-11 and the desk comparison.

**Nothing in sections 50 to 54 talks to a car.** Only task 7 opens a device: the real cable, its OBD end loose.
Task 5 built the engines, wrote the script and ran three of its steps that start no engine
(the usage, `setup`, and `zig-c` refused before anything starts). The only engine processes were the two replay builds' `health` on an empty
recording, in a temp state folder, for the texts of section 50. Task 6's three rehearsals ran the
same two replay builds on recordings (section 53). Task 7 ran the two installed
engines on that cable, with no 12 V and nothing behind it (section 54). The script and every
output are under `~/m2/`, outside the repo.

Status: task 5, steps 1 to 6, on 2026-12-09: Ryan read the script through that day (section
52). His read of part 6 (A1) is pending. Task 6, the three rehearsals on replay and R1's desk
comparison, on 2026-12-09: as written (section 53). Task 7, the bare-cable desk run and `pin`,
on 2026-12-09: every line as expected (section 54). Task 8, the car, on 2026-12-11: the first
run stopped at its first step, on the .NET engine; a second run, on Ryan's override of stop
rule 6, ended `done` at all six steps (sections 56 and 57). Task 9, the desk comparison, the
same evening: the second run meets every row of the pass criteria the recordings can show
(sections 58 to 60). The first run is off the table at one row, and the second exists only by
the override, so the verdict was left to Ryan. **Ryan, 2026-12-11: the second run stands;
trip E passed** (section 60).

## 50. Before: the assumptions, checked

Checked on 2026-12-09 against the trip worktree's commit `dd7684d` (section 51), the M2 outputs
under `~/m2` and the corpus outputs under `~/m3/e`. The plan's "Amended at task 5" records each
that does not hold as written.

| | Verdict |
|---|---|
| A1: plans 3 to 5 merged, P5's desk gate written up and read by Ryan | **Holds except** that part 6 (sections 39 to 49) is on PR #84 (`docs/m3-part6-desk-gate`, `913ee43`), not yet merged, and **Ryan's read of it is pending**. Plans 3 and 4: PRs #72 and #73; plan 5's tasks 1 to 13: PR #76; tasks 18 (steps 1 to 4) and 19: PR #77; task 14's fix: PR #82; trip E's tasks 1 to 4: PR #74. |
| A2: the installed Zig engine runs jobs on a real device | **Holds only on the held branch**: plan 5's task 15, the device opener, is on `native/zig-9-device-opener` at `dd7684d` (`main` `c07cf69` merged in, every suite green), unpushed; on `main` the installed binary answers `no_interpreter`. At `dd7684d`: `zig build -Doptimize=ReleaseSafe` installs `ediabasd/zig-out/bin/ediabasd` (with `-Drequire_test_ecu=true` too, since PR #79); `health` names `ediabasd-zig` and gives `cable.state`, `cable.holders`, `gate.matches` and `latch`; the config keys include `ecuPath`, `recordDir` and `latencyMs`; the state folder's `latch.json` and `variants.json` are the .NET engine's; the opener checks the latch, the gate's identity, the port and the holders, in that order, before it opens the device ([ediabasd/README.md](../../ediabasd/README.md#what-keeps-the-installed-binary-from-the-cable)). The bare-cable desk pre-run of 2026-12-07 (`~/m2/e-desk-pre`, on an earlier commit of the held branch) saw both engines' `health` `free` with no holders and the gate matching, a latch file that cannot be read answered `frame_refused` with `latched: true`, a holder answered `cable_in_use` naming it, and the two engines made the same 11 cable calls. |
| A3: P5's replay builds | **Holds.** Both build as the plan names them (section 51). Their `health` on an empty recording: `cable.state` `replay`, the engine names `ediabasd-zig` and `ediabasd-net`, `latch` null, `gate.matches` true. `mac-mcp/src/format.ts` prints `WARNING: this engine is a replay build` for a replay cable and `Engine: <name> <version>, libkline …`, which `mcp-call --engine` reads. Both builds need `XDG_STATE_HOME` set to a folder of their own (one `replay-build` marker, the same name in both), which the script's rehearsal mode sets. |
| A4: corpus e | **Holds.** `dev/m2-corpus.ts` split trips B, C and D into 26 sessions from 14 files (part 5, section 33); the outputs, the derived recordings and each engine's runs are under `~/m3/e`. |
| A5: `EDIABASD_PATH` chooses the engine | **Holds.** Plan 7 (PR #83, draft) has not landed: at `dd7684d`, `mac-mcp/src/config.ts` takes `enginePath("ediabasdPath", "EDIABASD_PATH")`, the variable before `config.local.json`, else the .NET Release build. |
| A6: libkline's recording | **Holds.** The ops `kline/src/recording.zig` writes are the plan's list, `open` with `"v":2`, one file per process and second (`kline-<UTC second>-<pid>.jsonl`). |
| A7: the M2 outputs | **Holds.** `~/m2/c-native.jsonl`: 20 lines, 19 `ok` and `D_PGS FS_LESEN` `ediabas_error`, and it is a run of `dev/m2/session-c.json` by `checkExpected` (the script's `check`). `~/m2/c`: 9 files, 20 sessions, 35 sends. `~/m2/d/first` and `~/m2/d/second`: one recording each. `~/m2/vm-state.mjs` is there, and the modules it imports exist in the trip worktree's build. |

## 51. The trip worktree and its builds

`git worktree add --detach .worktrees/trip-e dd7684d` (the plan's step 2, amended: the held
branch, not `origin/main`; no `git fetch`), `third_party/ediabaslib` at `5e9efc532`. Zig 0.16.0,
.NET SDK 10.0.404, Node v24.16.0, Mac server 0.14.0. Each command ran in the foreground through
the load gate, with the Zig cache in temp space. The worktree has no `config.local.json` and
`git status --porcelain` is empty after the builds.

| Command | Result |
|---|---|
| `(cd mac-mcp && npm ci && npm run build)` | exit 0; `mac-mcp/dist`, 50 `.js` files |
| `$D build -c Release engine/ediabasd-net` | 0 warnings, 0 errors |
| `(cd ediabasd && zig build -Doptimize=ReleaseSafe -Drequire_test_ecu=true)` | exit 0; `Build Summary: 19/19 steps succeeded; 923/933 tests passed (10 skipped)`. The output carries one `failed command:` line under a test's two `P5-R14 (e)` count lines: Zig 0.16's way of showing a passing test's stderr, not a failure |
| `(cd ediabasd && zig build replay)` | exit 0; `27/27 steps succeeded; 995/1006 tests passed (11 skipped)`; `zig-out/bin/ediabasd` untouched |
| `$D build -c Release dev/ediabasd-replay` | 0 warnings, 0 errors |

The 10 and 11 skipped tests are the case-sensitive-folder tests of section 40.

SHA-256 of what was built at `dd7684d` (task 7's `pin` records the files the trip runs, again,
after the rehearsals):

| File | SHA-256 |
|---|---|
| `engine/ediabasd-net/bin/Release/net10.0/ediabasd` (apphost) | `3db800b2c33f443548ff1699f08fef90cb8868baddeeb090ba40e5e5704f9134` |
| `engine/ediabasd-net/bin/Release/net10.0/ediabasd.dll` | `6ca226c4713912266a858c066df8b2abe72548fd95c00481706b4ce44d96255e` |
| `engine/ediabasd-net/bin/Release/net10.0/libkline.dylib` | `d61a24ed82fd70d1257b2c5ab877883994fe7c05b53625472953eb933f8ec5a2` |
| `ediabasd/zig-out/bin/ediabasd` (ReleaseSafe) | `6c3bd9107be249e26f61c1195facb480fb5b4787cb4fef061ed9fe4a7e660525` |
| `ediabasd/zig-out/dev/ediabasd-replay` | `9d81b61d5bde579521a860ed3812a47dd0e4ea54465ab42300e907aef782e482` |
| `dev/ediabasd-replay/bin/Release/net10.0/ediabasd-replay` (apphost) | `f1a411ce136b442bc56ce83e9702869f8eeedb8596c48de61033a71ce9694fca` |
| `dev/ediabasd-replay/bin/Release/net10.0/ediabasd-replay.dll` | `6bf40d2602a63aed5dc62f21417b3dd448241171c17d122cf6a9ad18a387de23` |
| `mac-mcp/dist/index.js` | `6ec37d508133aa18e5413a0b5c882e2208657b6fd65938e59068dde44516cbf2` |

## 52. The script

`~/m2/trip-e.sh`, mode 0755, 225 lines, SHA-256
`179d5f9a09df80506ca38a09a46fcb06ff4466835ca0066115d9ad45a1cd4aec`. It is the plan's step 3 text
with two changes, both in the plan's "Amended at task 5": `pin` hashes every file of the .NET
build folder (the apphost `$NET` holds none of the engine's code), and `check` in car mode also
needs `git status --porcelain` empty in the trip worktree. Every flag, text and exit code it
relies on is the tools' as built (the plan's "Tasks 1 to 4 as built").

Step 4, the three checks that start no engine:

| Command | Expected | Seen |
|---|---|---|
| `zsh -n ~/m2/trip-e.sh && ~/m2/trip-e.sh; echo "exit $?"` | the usage block, `exit 2` | the 27-line comment block, `exit 2`; nothing created |
| `~/m2/trip-e.sh setup && ls ~/m2/e/cfg && cat ~/m2/e/cfg/zig-c.json` | six configs; `zig-c.json` has `ecuPath`, `recordDir` `…/m2/e/rec/zig-c`, `latencyMs` 1, no other key | `[setup] done`; `net-ident`, `net-volts`, `zig-c`, `zig-faults`, `zig-ident-1`, `zig-ident-2` `.json`; `zig-c.json` exactly those three keys, `latencyMs` 1 |
| a second `setup` | `REFUSED` | `REFUSED: …/m2/e/cfg exists; setup already ran`, exit 1 |
| `~/m2/trip-e.sh zig-c; echo "exit $?"` | `REFUSED: the Zig IDENTs did not pass. IGNITION OFF. …`, `exit 1`, no file under `~/m2/e/rec/zig-c` | as expected, `exit 1`; `rec/zig-c` empty; no `ediabasd` process |

`~/m2/e` now holds `cfg/` (six configs), six empty `rec/` folders, `xdg-mcp/bimmer-bridge/config.json`
(a copy of `zig-faults.json`), an empty `mcp-data/`, `vm-state.mjs` (pointed at the trip
worktree) and `trip-e.log` (step 4's lines). This is the trip's own folder: task 8's list of
what `~/m2/e/` may hold is this, plus `pin`'s two files and `check`'s `variants.before.json`.
The rehearsals (task 6) use their own `TRIP_E_DIR`, and task 7 `~/m2/e-desk`.

- [x] **Ryan has read `~/m2/trip-e.sh` through** (task 5, step 5) on 2026-12-09, at SHA-256
  `179d5f9a09df80506ca38a09a46fcb06ff4466835ca0066115d9ad45a1cd4aec`, and accepted its two
  changes from the plan (`pin` hashes the whole .NET build folder; `check` in car mode needs a
  clean trip worktree). A script with another hash is read again.

## 53. Rehearsals on replay (task 6)

Run on 2026-12-09, 13:04 to 13:06, one at a time from fresh folders, with the script at the
SHA-256 of section 52 (checked before and after) and the trip worktree at `dd7684d`, clean.
`NET_DEV` and `ZIG_DEV` are the two replay builds of section 51 (not rebuilt). No installed
engine ran, no device was opened, and `~/m2/e` (the trip's own folder) was not touched.

The sources are corpus e's derived recordings (part 5, section 33: the ones a strict replay
accepts, `open` with `"v":2`), copied as regular files into one folder per step under
`~/m2/e-rehearsal/src/`:

| Variable | Folder holds | From trip |
|---|---|---|
| `SRC_VOLTS` | `c-19.jsonl` (`KOMB60 STATUS_KLEMMENSPANNUNG`) | C |
| `SRC_IDENT` | `d-first-01.jsonl` (`NVE_65 IDENT`) | D, first |
| `SRC_C` | `c-01.jsonl` to `c-20.jsonl` (session C, one per job) | C |
| `SRC_FAULTS` | `c-05.jsonl` (`NVE_65 FS_LESEN`) | C |
| `EMPTY` | `~/m2/e-rehearsal-empty/empty-01.jsonl`, the plan's two lines | |

**R1, everything passes** (`~/m2/e-rehearsal`): as written. Every step ended `done`, exit 0.

| Step | Expected | Seen |
|---|---|---|
| `setup`, `check` | `check` ends with two `\| ready` lines naming `cable replay` | `ediabasd-net 0.1.0, cable replay …/src/ident, gate v2 5582f713aa89, policy 7 \| ready` and `ediabasd-zig 0.14.0, cable replay …/src/c, … \| ready`; before them `c-native.jsonl is a run of dev/m2/session-c.json`; `done` |
| `net-volts` | `native: ediabasd-net …`, `KOMB60 STATUS_KLEMMENSPANNUNG: ok`, `battery: 12047 mV` | as expected; the battery line reads `battery: 12047 mV (the trip ends below 11800)` |
| `net-ident` | (no line named) | `NVE_65 IDENT: ok`, `1 jobs in 0 s` |
| `zig-ident-1`, `zig-ident-2` | each ends `IDENT TRIPWIRE: PASS` | each: `NVE_65 IDENT: match`, `match 1`, `IFH-0003: net 0, zig 0`, `All 11 calls are the same, and so is everything they returned.`, `IDENT TRIPWIRE: PASS (zig-ident-N)` |
| `zig-c` | 20 lines, 19 `ok` and `D_PGS FS_LESEN: [ediabas_error]`, then `All 210 line changes and sends are the same` | as expected, `20 jobs in 2 s`; the last line goes on `; receives and what they returned were not compared.` (`net-1204: 20 sessions, 307 calls; zig: 20 sessions, 315 calls`: `--requests` compares line changes and sends only) |
| `zig-faults` | `## bridge_health` whose only `WARNING` is the replay one; `## ediabas_read_faults` with `NVE_65`'s table | as expected: one `WARNING: this engine is a replay build: …` line, `Engine: ediabasd-zig 0.14.0`, the gate and policy matching the Mac's; `NVE_65` `Fault memory: no faults stored.` under `REPLAY BUILD: this answer comes from a recording, not from the car.` |
| `after` | (both engines, the timing table, the files) | both `\| ready`, 8 timing rows (latency `-`, 0 refused), six output files |
| the owner's state | nothing new under `~/.local/state/bimmer-bridge` or `~/Library/Application Support/ediabas-bridge` | their listings before and after all three rehearsals are the same; the engines' state went to `~/m2/e-rehearsal*/state` |

**R1's desk comparison** (task 9, steps 1 to 5, with `~/m2/e` read as `~/m2/e-rehearsal`): every
line passes. Timings are not judged (a replay has no real times).

| Task 9 step | Pass | Seen |
|---|---|---|
| 1. `IDENT` results, `compare --exact`, N = 1, 2 | `match`, exit 0 | `match 1`, exit 0, both |
| 2. `IDENT` cable calls, `recordings`, N = 1, 2 | exit 0, every call and return the same | `All 11 calls are the same, and so is everything they returned.`, exit 0, both |
| 3. session C against trip BC, `recordings --requests` | 20 sessions a side, 210 line changes and sends the same, 35 sends | 20 sessions a side, `All 210 line changes and sends are the same`, exit 0; 35 sends on each side. `D_PGS` did not answer here (the replay is of 2026-12-04), so its session is not shorter |
| 4. session C results: `m2-corpus.ts build`, the .NET replay build on a strict replay of the Zig run's recordings, `compare --exact` | `match 19`, `both_error 1`, no `  code:` or `  message:` line, no `differ` or `_error` kind; the replay ends with nothing left over | `build`: 20 sessions in 3 files, 20 recordings; `run`: exit 0, 19 `ok` and `D_PGS FS_LESEN: [ediabas_error]`; `compare`: `match 19, both_error 1`, `D_PGS` the same IFH-0009 message on both sides, no difference line, exit 1 (as ruling P6-F2 says). Nothing left over: `recordings` of the .NET replay's own recording against the Zig run's, every call: `All 315 calls are the same, and so is everything they returned.` (see finding 1) |
| 5. the MCP read on the .NET replay build, replaying `rec/zig-faults/` | `## ediabas_read_faults` equal to `zig-faults.txt`'s but for the car-session line; its fault codes those of `NVE_65 FS_LESEN` in `zig-c.jsonl` | exit 0, `Engine: ediabasd-net 0.1.0`, the one replay `WARNING`; the section equal to the Zig one, the car-session line included (both `0 s`); no fault stored, as `zig-c.jsonl`'s `NVE_65 FS_LESEN` (one set, no fault fields). The two engines' recordings of the read: `All 11 calls are the same` |

**R2, the Zig `IDENT` fails** (`~/m2/e-rehearsal-2`, `SRC_ZIG_IDENT=$EMPTY`): as written.

| Expected | Seen |
|---|---|
| `zig-ident-1`: `STOPPED after job 1 of 1`, `The Zig IDENT failed. IGNITION OFF. …`, exit 1, no `ident.ok` | `NVE_65 IDENT: [ediabas_error]`; `STOPPED after job 1 of 1: [ediabas_error] … IFH-0041: ILLEGAL PARAMETERS …`; `This job failed, and --must-pass stops at the first failure. 0 jobs not sent.`; `The Zig IDENT failed. IGNITION OFF. The trip ends here: …`; exit 1; no `ident.ok`. The strict replay of the empty recording refused the first call, so the recording holds only `open` and `close` |
| `zig-ident-2`, `zig-c`, `zig-faults`: each `REFUSED`, no engine started; their `rec/` folders empty | `REFUSED: the first Zig IDENT did not pass.`, `REFUSED: the Zig IDENTs did not pass.`, `REFUSED: session C did not finish as expected.`, each with `IGNITION OFF. …`, exit 1; `rec/zig-ident-2`, `rec/zig-c`, `rec/zig-faults` empty |
| a second `zig-ident-1`: `REFUSED: … exists; this step already ran` | `REFUSED: …/zig-ident-1.jsonl exists; this step already ran. Not running it again.`, exit 1 |

**R3, session C fails at its first telegram** (`~/m2/e-rehearsal-3`, `SRC_ZIG_C=$EMPTY`): as
written, with **N = 1**: the strict empty replay refuses the first job too, before any
telegram.

| Expected | Seen |
|---|---|
| `net-volts` to `zig-ident-2` pass | as in R1: `battery: 12047 mV`, both tripwires `PASS` |
| `zig-c`: `STOPPED after job N of 20`, `20-N jobs not sent`, exit 1; `zig-c.jsonl` N lines; no `c.ok` | `UTILITY STATUS_ZUENDUNG: [ediabas_error]`; `STOPPED after job 1 of 20: [ediabas_error] … IFH-0019: DEVICE ACCESS ERROR …`; `This read failed where the reference did not. 19 jobs not sent.`; `Session C stopped (above). IGNITION OFF. …`; exit 1; `zig-c.jsonl` 1 line; no `c.ok`; one recording, `open` and `close` only |
| `zig-faults`: `REFUSED` | `REFUSED: session C did not finish as expected. IGNITION OFF. …`, exit 1; `rec/zig-faults` empty |

No `ediabasd` process was left after any rehearsal.

Findings, none of which stops task 7:

1. Task 9, step 4's "the replay ends with nothing left over and no mismatch" cannot be read
   from `car-compare run`: the replay build says it on its stderr (`ediabasd: recording: <n>
   events left in <file>`), and `car-compare` keeps the engine's stderr to itself. Here it was
   shown instead by `telegrams.ts recordings` on the .NET replay's own recording against the Zig
   run's (every call and return the same, so every event was taken). At the car's step 4 that
   command is the check to run; the plan's step 4 text could say so.
2. The plan's expected lines and the tools as built differ only in wording: the battery line
   carries `(the trip ends below 11800)`, `--requests` adds `; receives and what they returned
   were not compared.`, and the `--must-pass` stop says `0 jobs not sent` after a one-job list.
   The plan's R3 leaves N open (5 or 1); it is 1.
3. `after`'s timing table lists the recordings in the shell's glob order, not by time.

## 54. The bare-cable desk run and `pin` (task 7)

Run on 2026-12-09, 14:22 to 14:25, by the controller with Ryan at the desk and his go: Claude
Desktop quit, the VM off, the cable in the Mac with its OBD end loose (no 12 V on pin 16, so no
echo and no module). `NET` and `ZIG` are the two installed binaries of the trip worktree at
`dd7684d` (section 51, not rebuilt: `pin`'s hashes of the Zig binary, the .NET apphost,
`ediabasd.dll`, `libkline.dylib` and `mac-mcp/dist/index.js` are section 51's). Each command ran
once. The outputs are under `~/m2/e-desk`; `~/m2/e` was touched only by step 8.

| Step | Expected | Seen |
|---|---|---|
| 1. Before | no `ediabasd`; Claude Desktop quit; the VM off; the folders and the two configs | no `ediabasd` process; Desktop's main process not running; `net.json` and `zig.json` hold `ecuPath`, `recordDir` (`rec/net`, `rec/zig`) and `latencyMs` 1. Eight idle `mac-mcp` servers of Claude Code sessions were running: they start no engine unless a tool is called, and step 2's `holders` `[]` shows none had the cable |
| 2. `health`, both | `free` on the FTDI port, `holders` `[]`, `gate.matches` true with the same list, `latch` null, the two engine names | both: `cable.state` `free`, port `/dev/cu.usbserial-A50285BI`, `holders` `[]`, `latch` null, gate rule v2, list `5582f713aa89`, `matches` true, policy 7; `engine` `ediabasd-net` 0.1.0 and `ediabasd-zig` 0.14.0 |
| 3. A latch file that cannot be read | `frame_refused`, `latched: true`, non-zero exit, nothing in `rec/zig` | `frame_refused`, `reason` `latch_file_unreadable`, `latched: true`, the message naming `ediabasd unlatch`; exit 1; `rec/zig` empty. The engine's audit line went to the latched state folder (`403 frame_refused`) |
| 4. `screen` holds the port | `cable_in_use` naming `screen` and its pid; no recording; `holders` `[]` after the quit | `cable_in_use`, `EDIABAS error 9002: screen (pid 49970) has the cable open; close it first.`; exit 1; no recording; after `screen -S tripe -X quit`, `health` `holders` `[]` |
| 5. `session-d-warm.json`, each engine | `UTILITY STATUS_UBATT` at once, then `NVE_65 IDENT: [ediabas_error]` within about a second; no `STOPPED` or `frame_refused` | net: `STATUS_UBATT: ok (304 ms)`, `IDENT: [ediabas_error] (513 ms)`; zig: `ok (399 ms)`, `[ediabas_error] (671 ms)`; each `2 jobs in 1 s`, exit 0. `STAT_UBATT` 0 on both (no 12 V on pin 16) |
| 6. `compare --exact` | `STATUS_UBATT` `match`; `IDENT` `both_error`, the same message, no `  code:` or `  message:` line; exit 1 (P6-F2) | `UTILITY STATUS_UBATT: match`; `NVE_65 IDENT: both_error`, the same `9007: IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED` message on both sides; no difference line; `match 1, both_error 1`, `IFH-0003: net 1, zig 1`; exit 1 |
| 6. `recordings` | two sessions a side, `All N calls are the same …`, exit 0 | `net: 2 sessions, 11 calls; zig: 2 sessions, 11 calls.`, `All 11 calls are the same, and so is everything they returned.`, exit 0 |
| 6. `timing` | latency `1ms` on every row, 0 echoes, 0 refused | two rows (the net and the zig recording): `1ms`, 0 echoes, 0 replies, 2 empty receives, 0 refused |
| 7. The MCP read, the real Zig binary | exit 0; no `WARNING` line; the Zig engine and a gate list equal to the Mac's; `NVE_65`'s error in its place; no `ediabasd` after; nothing new in the owner's App Support or Logs folders | exit 0; no line starting `WARNING`; `Engine: ediabasd-zig 0.14.0, libkline 0.1.0`; `Frame gate: rule v2, list 5582f713aa89; Mac list 5582f713aa89.`; policy 7 on both sides; `NVE_65` `Fault memory: error: [ediabas_error] … IFH-0003 …`; no `ediabasd` process afterwards; `~/Library/Application Support/ediabas-bridge` and `~/Library/Logs/ediabas-bridge` the same as before |
| 8. `pin`, `check` | `pinned <commit>, N files`; two `cable free … \| ready` lines; `done` | `pinned dd7684d5b7e5912f87e4a8cce4d557a6eb602f59, 79 files`; `check`: `HEAD at dd7684d`, `c-native.jsonl is a run of dev/m2/session-c.json`, `VM: off or not reachable. Fine: this trip does not use it.`, `ediabasd-net 0.1.0, cable free /dev/cu.usbserial-A50285BI, gate v2 5582f713aa89, policy 7 \| ready`, the same for `ediabasd-zig 0.14.0`, `done` |

**Every line is as expected; task 8 may follow.** From here nothing in the trip worktree is
rebuilt or pulled; `~/m2/e/pinned.commit` and `pinned.sha256` are what task 8 checks against.

Against the bare-cable pre-run of 2026-12-07 (`~/m2/e-desk-pre`, a Debug build of an earlier
commit of the held branch; this run is ReleaseSafe at `dd7684d`): the same answers, the same 11
calls, the same timing rows. The times are close: Zig `IDENT` 671 ms against 666 ms then, .NET
513 ms against 516 ms.

Two controller slips, neither a finding (each command was run again at once and its output is
the one above):

1. The first .NET `health` of step 2 did not start (`You must install .NET`): `DOTNET_ROOT` was
   not set in the controller's shell. `~/m2/trip-e.sh` sets it itself.
2. The first `timing` of step 6 failed on the controller's zsh `(N)` glob qualifier before it
   read anything; it was run again with plain globs.

## 55. The day, before the car (task 8's list)

2026-12-11. The trip worktree, the script and `~/m2/e` were as section 54 left them.

| Task 8's line | As found |
|---|---|
| A1: plans 3 to 5 merged; the desk gate written up and read by Ryan | Part 6 is on `main` (PR #84, merged 2026-12-09). Asked before the desk `check` whether his read of it was still pending, Ryan answered "it's fine" |
| Every suite passes on the pinned commit, CI green | section 51's suites; CI run 48295956515 on `dd7684d`, success |
| Tasks 6 and 7 as written | sections 53 and 54 |
| `check` passes on the day, at the desk, the cable on the Mac | 17:52:18 to 17:52:19, `done`: `HEAD at dd7684d`, both engines `cable free /dev/cu.usbserial-A50285BI, gate v2 5582f713aa89, policy 7 \| ready`. Before it: the worktree clean at `dd7684d`, all 79 pinned files' SHA-256 the same, the script at section 52's SHA-256, no `ediabasd` process, both engines' `latch` null, `variants.json` equal to `variants.before.json` |
| Ryan has read the script and said go | section 52; the go was his message that he was heading to the car |
| `~/m2/e/` holds only what `setup`, `pin` and `check` left | so: `cfg/`, six empty `rec/` folders, `xdg-mcp/`, an empty `mcp-data/`, `vm-state.mjs`, the two `pinned.*`, `variants.before.json`, `trip-e.log` |

Ryan said that Claude Desktop was quit and the VM shut down; `check`'s own test (no `ediabasd`
running, the VM off or not reachable) agreed. The desk `check` was typed by Claude (the
controller) once Ryan had the cable on the Mac. It starts `health` only and sends nothing.

Off task 8's list, by Ryan's word after the trip: **no charger was on the car, and the Mac ran
on its battery**; "both had good power". The trip's two voltage reads are in section 59. The
cable's USB end was unplugged from the Mac after the desk `check` and plugged in again at the
car. The position of the cable's switch was asked for and not confirmed.

## 56. At the car: the first run, stopped at step 1

Ryan typed each step in Terminal and pasted its output to Claude Code, as the plan says.

| Time | Step | Seen |
|---|---|---|
| 19:47:31 | `check`, ignition off, the cable in the car | `done`, both engines `\| ready` |
| 19:47 | ignition on (Ryan) | |
| 19:48:05 | `net-volts` (.NET) | `KOMB60 STATUS_KLEMMENSPANNUNG: [ediabas_error] (652 ms)`, `EDIABAS reported error 9007: IFH-0003`; `STOPPED after job 1 of 1`; the script's `The .NET voltage read failed. IGNITION OFF. The trip ends here` |
| 19:49:30 | `net-volts` typed a second time | `REFUSED: …/net-volts.jsonl exists; this step already ran. Not running it again.` No engine started; nothing was sent |
| 19:51:40 | `after` | both engines `\| ready` (no latch); one recording, its row in section 59; one file, `net-volts.jsonl` |

The Zig engine was not started in this run. The ignition-off time was not noted.

What the recording shows (`rec/net-volts/`, one session, 12 events): the engine opened the
cable, set the line to 115200 baud 8N1 and sent one 6-byte request to the instrument cluster.
Its read of the 6 echo bytes started 0.3 ms after the send and ended empty when EdiabasLib's
120 ms echo wait (its 100 ms `EchoTimeout` and the interface's 20 ms) ran out. Its next read (EdiabasLib's drain) started at once and returned
264.1 ms after the send with 14 bytes together: the 6 echo bytes and a complete 8-byte positive
answer whose checksum is right. The engine had by then counted the missing echo as IFH-0003.
So the cable, its K-line switch and the cluster all worked. The recording shows that no byte
had reached the engine 121.6 ms after the send and that all 14 had by 264.1 ms; `timing`'s
echo figure is the second of those. This was the first exchange after the cable was plugged
into the car. On trip BC (2026-12-04) the first native read after the cable moved from the VM
to the Mac was the same: no echo within the wait, then echo and reply together, 255.6 ms after
the send ([m2-results.md, section 3](m2-results.md#3-trip-bc-nve_65-ident-with-telegrams-and-echo-timing-then-session-c-ryan-at-the-car),
"The 1 ms IDENT"). Trip D looked for it and did not see it (m2-results, section 7); the plan's
pass table calls a repeat "the anomaly". This is the repeat. Section 60, finding 1.

The folder of this run was moved, untouched, to `~/m2/e-run1` (section 57).

## 57. The override, and the second run

Stop rule 6: "No step is repeated 'to see if it works this time', and nothing is changed and
re-run at the car." After the stop Ryan wrote "the cable is all the way in now, try again".
Claude answered with what the recording shows (the cable had not been the fault), that a second
run would override rule 6 and that this was Ryan's call, and proposed a way that keeps the
first run's evidence. Ryan ran `after` and went on. **The second run is Ryan's override of stop
rule 6.** Nothing was rebuilt or edited: the same pinned build, the same script.

Between the runs, typed by Claude (the plan has Claude run nothing at the car; none of these
starts an engine or sends anything):

| Time | Command | Result |
|---|---|---|
| 19:52 | `mv ~/m2/e ~/m2/e-run1` | the first run's folder, as it was |
| 19:52:07 | `~/m2/trip-e.sh setup` | `done`: a new `~/m2/e` |
| 19:52:07 | `~/m2/trip-e.sh pin` | `pinned dd7684d5b7e5912f87e4a8cce4d557a6eb602f59, 79 files`. `pinned.commit` and `pinned.sha256` are byte for byte the first run's; so are the six configs and `vm-state.mjs` |

The second run, typed by Ryan:

| Time | Step | Seen |
|---|---|---|
| 19:54:03 | `check`, ignition off (as Ryan was asked) | `done`, both engines `\| ready` |
| | ignition on | time not noted |
| 19:55:37 | `net-volts` (.NET) | `KOMB60 STATUS_KLEMMENSPANNUNG: ok (397 ms)`; `battery: 12262 mV`; `done` |
| 19:55:53 | `net-ident` (.NET) | `NVE_65 IDENT: ok (330 ms)`; `done` |
| 19:56:13 | `zig-ident-1` (Zig) | `NVE_65 IDENT: ok (462 ms)`; `NVE_65 IDENT: match`; `net: 1 session, 11 calls; zig: 1 session, 11 calls.`; `All 11 calls are the same, and so is everything they returned.`; `IDENT TRIPWIRE: PASS (zig-ident-1)`; `done` |
| 19:56:27 | `zig-ident-2` (Zig) | the same, `ok (459 ms)`, `IDENT TRIPWIRE: PASS (zig-ident-2)`; `done` |
| 19:56:45 | `zig-c` (Zig) | 20 lines, 19 `ok` and `D_PGS FS_LESEN: [ediabas_error] (3959 ms)`; `20 jobs in 13 s`; `net-1204: 20 sessions, 307 calls; zig: 20 sessions, 316 calls.`; `All 210 line changes and sends are the same; receives and what they returned were not compared.`; `done` |
| 19:57:20 | `zig-faults` (Zig, through the MCP server) | `## bridge_health` with no `WARNING`: `Engine: ediabasd-zig 0.14.0, libkline 0.1.0`, `Frame gate: rule v2, list 5582f713aa89; Mac list 5582f713aa89.`, policy 7 on both sides. `## ediabas_read_faults`: `NVE_65`, `Fault memory: no faults stored.`; `done` |
| | ignition off | time not noted |
| 19:57:44 | `after` | both engines `\| ready` (no latch); the timing rows of section 59; six output files |

The six steps' reads ran from 19:55:37 to 19:57:21, 1 minute 44 seconds. **The minutes of
ignition were not measured**: Ryan gave 19:47 for the first run, and no other time was noted.
Ryan, after the trip: the ignition was on for less than ten minutes in all. The logs can only
bound it: on after the first `check` ended (19:47:32), off before the second `after`
(19:57:44), so 10.2 minutes at the very most, and less by however long it was off between the
runs.

## 58. The desk comparison (task 9)

Run on 2026-12-11 from 20:00, on the second run's files, from the trip worktree at `dd7684d`;
the cable was off the Mac and no installed engine sent anything. `NET_DEV` is section 51's .NET
replay build.

| Step | Pass | Seen |
|---|---|---|
| 1. `IDENT`, results, `compare --exact`, N = 1, 2 | `match`, exit 0 | both: `NVE_65 IDENT: match`, `match 1`, `IFH-0003: net 0, zig 0`, exit 0 |
| 2. `IDENT`, every cable call, `recordings`, N = 1, 2 | every call and everything it returned the same, exit 0 | both: `net: 1 session, 11 calls; zig: 1 session, 11 calls.`, `All 11 calls are the same, and so is everything they returned.`, exit 0 |
| 3. Session C, what was sent, against trip BC (`--requests`) | 20 sessions a side, all 210 line changes and sends the same | `net-1204: 20 sessions, 307 calls; zig: 20 sessions, 316 calls.`, `All 210 line changes and sends are the same`, exit 0. 35 sends, `D_PGS`'s two at 9600 baud 8E1 among them |
| 4. Session C, results, exactly: the .NET replay build on a strict replay of the Zig run's own recordings | every job `match`, or `both_error` with the same code and message; nothing left over | `m2-corpus build`: 20 sessions in 10 files, 20 jobs. The replay run: 19 `ok` and `D_PGS FS_LESEN: [ediabas_error]`, `20 jobs in 2 s`, exit 0. `compare --exact`: 19 `match`, `D_PGS FS_LESEN: both_error` with the same `error 19: IFH-0009: NO RESPONSE FROM CONTROLUNIT` message on both sides, no `  code:` or `  message:` line, no `differ`; `match 19, both_error 1`, `IFH-0003: net-replay 0, zig 0`, exit 1 (P6-F2). Nothing left over: `net-replay: 20 sessions, 316 calls; zig: 20 sessions, 316 calls.`, `All 316 calls are the same, and so is everything they returned.`, exit 0 |
| 5. The MCP read on the .NET replay build, replaying `rec/zig-faults/` | its `## ediabas_read_faults` section equal to `zig-faults.txt`'s but for the car-session line; the fault codes those of `NVE_65 FS_LESEN` in `zig-c.jsonl` | exit 0; `Engine: ediabasd-net 0.1.0`; the replay `WARNING` (allowed) and no other. The two sections differ only by the replay build's own line (`REPLAY BUILD: this answer comes from a recording, not from the car.` and the blank line after it); the car-session lines are the same. Both: `NVE_65`, `Fault memory: no faults stored.`; `NVE_65 FS_LESEN` in `zig-c.jsonl` is one set, `JOB_STATUS` `OKAY`, no fault location. `recordings`: `1 session, 11 calls` a side, all the same |
| 6. Timings | the pass table | section 59 |
| 7. The state the trip left | `variants.json` as before, or only what the same reads through the .NET engine would have stored; `latch` null; nothing new in the owner's App Support folder | `variants.json` has no difference from `variants.before.json` (the same copy in both runs); both installed engines' `health`: `latch` null; no `refused` event in any recording and no `frame_refused` in either log; nothing in `~/Library/Application Support/ediabas-bridge` or `~/Library/Logs/ediabas-bridge` newer than 2026-12-04 |

**307 calls against 316 (step 3).** The nine more are not sends and not line changes. Trip BC's
recordings are the older kind (their `open` has no `"v":2`): they hold no `dsr` event and no
receive that ended empty. The second run's hold 5 `dsr` reads, in the four sessions of the
`UTILITY` and `TMODE` jobs, and 4 empty receives, all in `D_PGS`'s session, one after each of
its four sends. The plan allowed one difference here, "`D_PGS` answered this time, so its
session is shorter". It did not happen: `D_PGS` gave no answer, as on 2026-12-04, and its
session took 3.6 s both times.

Step 4 and 5 wrote into `~/m2/e`, as the plan says and beside the trip's own files:
`replay-zig-c/`, `replay-zig-faults/` (a copy of `rec/zig-faults/`, so the replay reads no
original), `rec/net-replay-c/`, `rec/net-replay-faults/`, `cfg/net-replay-c.json`,
`xdg-mcp-net-replay/`, `mcp-data-net-replay/`, `mcp-audit-net-replay.log`, `replay-state/`,
`net-replay-c.jsonl`, `net-replay-faults.txt` and `task9-out/` (what steps 1 to 6 printed).
`~/m2/e-run1` was only read.

## 59. Timings

`telegrams.ts timing`, one row per recording, as printed (ms; no byte of any telegram).

| Run, step | Recording | Latency | Echoes | Echo min / median / max | Replies | Reply min / median / max | Short reads | Empty receives | Refused | Gap min / median / max |
|---|---|---|---|---|---|---|---|---|---|---|
| 1, `net-volts` | `kline-20261211T194806Z-26762` | 1ms | 1 | 264.1 / 264.1 / 264.1 | 1 | 0.0 / 0.0 / 0.0 | 1 | 1 | 0 | - |
| 2, `net-volts` | `kline-20261211T195537Z-27542` | 1ms | 1 | 16.1 / 16.1 / 16.1 | 1 | 0.1 / 0.1 / 0.1 | 0 | 0 | 0 | - |
| 2, `net-ident` | `kline-20261211T195554Z-27643` | 1ms | 1 | 1.3 / 1.3 / 1.3 | 1 | 30.9 / 30.9 / 30.9 | 0 | 0 | 0 | - |
| 2, `zig-ident-1` | `kline-20261211T195614Z-27703` | 1ms | 1 | 1.2 / 1.2 / 1.2 | 1 | 29.9 / 29.9 / 29.9 | 0 | 0 | 0 | - |
| 2, `zig-ident-2` | `kline-20261211T195628Z-27774` | 1ms | 1 | 1.2 / 1.2 / 1.2 | 1 | 28.9 / 28.9 / 28.9 | 0 | 0 | 0 | - |
| 2, `zig-c` | `kline-20261211T195646Z-27844` | 1ms | 0 | - | 0 | - | 0 | 0 | 0 | - |
| | `kline-20261211T195647Z-27844` | 1ms | 1 | 1.7 / 1.7 / 1.7 | 1 | 6.0 / 6.0 / 6.0 | 0 | 0 | 0 | - |
| | `kline-20261211T195648Z-27844` | 1ms | 4 | 1.4 / 1.6 / 1.7 | 4 | 3.0 / 23.0 / 36.9 | 0 | 0 | 0 | 22.4 / 23.4 / 24.5 |
| | `kline-20261211T195649Z-27844` | 1ms | 7 | 1.1 / 1.7 / 9.4 | 3 | 19.0 / 21.0 / 26.9 | 0 | 4 | 0 | 3.2 / 19.1 / 27.4 |
| | `kline-20261211T195653Z-27844` | 1ms | 1 | 1.8 / 1.8 / 1.8 | 1 | 7.0 / 7.0 / 7.0 | 0 | 0 | 0 | - |
| | `kline-20261211T195654Z-27844` | 1ms | 3 | 1.3 / 1.4 / 2.1 | 3 | 5.0 / 5.0 / 30.0 | 0 | 0 | 0 | 17.7 / 17.7 / 17.7 |
| | `kline-20261211T195655Z-27844` | 1ms | 2 | 1.3 / 1.5 / 1.8 | 2 | 3.0 / 7.0 / 11.0 | 0 | 0 | 0 | - |
| | `kline-20261211T195656Z-27844` | 1ms | 2 | 1.1 / 1.1 / 1.2 | 2 | 4.0 / 7.5 / 11.0 | 0 | 0 | 0 | - |
| | `kline-20261211T195657Z-27844` | 1ms | 2 | 1.2 / 1.4 / 1.7 | 2 | 20.9 / 22.4 / 23.9 | 0 | 0 | 0 | - |
| | `kline-20261211T195658Z-27844` | 1ms | 13 | 1.0 / 1.3 / 1.9 | 13 | 18.9 / 21.0 / 24.9 | 0 | 0 | 0 | 24.8 / 27.0 / 27.9 |
| 2, `zig-faults` | `kline-20261211T195721Z-27915` | 1ms | 1 | 1.3 / 1.3 / 1.3 | 1 | 6.0 / 6.0 / 6.0 | 0 | 0 | 0 | - |

Read with the recordings beside them:

- **Echoes, second run:** 40. The first of the run, `net-volts`, took 16.1 ms. The 37 others at
  115200 baud took 1.0 to 2.1 ms, and `D_PGS`'s two at 9600 baud 8.5 and 9.4 ms. In `net-volts` the reply's 8
  bytes were already there when the echo read ended: they were read within 0.2 ms of it. (In
  the first run echo and reply came in one read.)
- **Replies:** the first byte 3.0 to 36.9 ms after the echo, but for the two `net-volts` rows,
  where the reply was already there when the late echo was read (0.0 and 0.1 ms).
- **Gaps:** 16 sends follow a reply, 17.7 to 27.9 ms after it. On 2026-12-04 the same 16 took
  16.9 to 28.8 ms; M2's "19 gaps" are those and `D_PGS`'s three. The column's 3.2 ms is not a
  gap after a reply: `timing` also counts the three sends that follow a receive that ended
  empty, all in `D_PGS`'s session (3.5 ms after the first 1220 ms wait ran out, 19.1 ms after
  the second and across the change to 9600 baud, 3.2 ms after a 520 ms wait). Trip BC's
  recordings hold no empty receive, so their row for that session shows 523.8 to 1240.2 ms
  instead: the same waits, measured from the echo.
- **Battery:** 12262 mV at `net-volts` (19:55:38), 12291 mV at session C's `KOMB60` read
  (about 19:56:58).
- **Each run:** .NET `IDENT` 330 ms; Zig `IDENT` 462 and 459 ms; session C 13 s (the .NET
  engine on 2026-12-04: 11 s).

## 60. Result

| | |
|---|---|
| Date, charger, ignition on and off, minutes | 2026-12-11. No charger on the car; the Mac on its battery. Ignition on at 19:47 (Ryan); the other times not noted; under ten minutes in all by Ryan's word (section 57) |
| Battery at `net-volts`; at `zig-c`'s `KOMB60` read | 12262 mV; 12291 mV |
| Steps run, in order; any that stopped, and why | First run: `check`, `net-volts` **stopped** (IFH-0003 on the .NET engine, a late first echo), `after`. Second run, on Ryan's override of stop rule 6: `check`, `net-volts`, `net-ident`, `zig-ident-1`, `zig-ident-2`, `zig-c`, `zig-faults`, `after`; none stopped |
| `IDENT`: results and cable calls, Zig 1 and 2 against .NET | `match` and 11 calls a side all the same, both times |
| Session C: outcomes; sends against 2026-12-04; results against the .NET replay | 19 `ok`, `D_PGS FS_LESEN` IFH-0009; all 210 line changes and sends the same; 19 `match`, 1 `both_error` with the same code and message |
| MCP read: `bridge_health` warnings; table against the .NET replay | none; equal |
| Latch, `refused` events, `variants.json` | no latch; none; unchanged |

Against the plan's pass criteria, row by row. The verdict column is the second run's; where
the first run differs it is said in the same cell.

| Row | Pass | Second run | |
|---|---|---|---|
| `IDENT` results, Zig against .NET, twice | `match` under `--exact` | `match`, twice | passed |
| `IDENT` cable calls, Zig against .NET, twice | every call and every byte returned the same | 11 calls a side, all the same, twice | passed |
| Session C, outcomes | 20 reads sent; no error where the .NET engine had a result on 2026-12-04 | 20 sent; 19 `ok`, `D_PGS FS_LESEN` IFH-0009 as then | passed |
| Session C, sends and line settings against trip BC | all the same: 20 sessions, 35 sends | 20 sessions, 35 sends, all 210 the same | passed |
| Session C, results | equal to the .NET engine's on the same recording, `--exact` | 19 `match`, 1 `both_error` with the same code and message; all 316 calls the same | passed |
| IFH-0003 on the Zig side | 0 | 0 | passed. The first run's one IFH-0003 was the .NET engine's |
| `frame_refused`, `refused` events, latch afterwards | none | none, in both runs | passed |
| Echo time | every echo within 20 ms | 40 echoes, 16.1 ms the longest | second run: passed. **First run: not met**, its one echo 264.1 ms, past the 120 ms the plan still calls a finding |
| Reply time | first reply byte within 66 ms of the echo | 36.9 ms the longest | passed |
| Gap from a reply to the next send | none under 15 ms | 17.7 ms the shortest of 16 | passed (section 59 for the column's 3.2 ms) |
| Empty receives, short reads | 0 in the `IDENT` runs; elsewhere only in `D_PGS`'s session | 0 and 0 in the three `IDENT`s; 4 empty, all `D_PGS`'s; no short read | passed. The first run's `net-volts`: 1 short read, 1 empty receive |
| Time per run | each `IDENT` within 1 s; session C within 20 s | 462 and 459 ms; 13 s | passed |
| MCP read | `bridge_health` without a `WARNING`; the table equal to the .NET engine's on the same recording | no `WARNING`; equal | passed |
| Ignition on | 10 minutes at most | not measured; under ten minutes in all by Ryan's word (section 57) | by Ryan's word, not by a record |

**The second run meets every row the recordings can show.** In it the Zig engine read the car
for the first time: two `IDENT`s that are the .NET engine's call for call and byte for byte, 20
reads whose sends are the .NET engine's of 2026-12-04 and whose results are the .NET engine's
on the same bytes, and one fault read through the MCP server.

**Trip E as planned was one run, and that run stopped at its first step.** Its late echo is
past the band the plan writes up as a finding (20 to 120 ms); the plan's words for anything
else off the table are "a fail: P7 does not start, and the cause is found at the desk". The
second run exists only by the override of stop rule 6. So the verdict that plan 7, the device
opener (plan 5, task 15) and PR #93 wait for was not the controller's to give.

**Ryan, 2026-12-11, with this section before him: the second run stands. Trip E passed.** The
late first echo stays an open finding (finding 1); he was not asked, and has not said, that
plan 7 waits for its cause.

Findings:

1. **The late first echo is real and repeats.** Twice now (2026-12-04, trip BC, and
   2026-12-11) a first exchange had no echo within EdiabasLib's 120 ms wait and then the echo
   and a good reply together, some 260 ms after the send (255.6 and 264.1 ms), each time on the
   .NET engine. That is an IFH-0003 on the first job of a car session. Trip D did not see it.
   What the two have in common is a cable that had just been moved: from the VM to the Mac
   then, into the car now. Trip BC's hypothesis, the hand-back from the VM, does not fit this
   time: the VM was off. In the second run the first exchange was slow as well, far less: echo
   and reply together again, at 16.1 ms, and every later echo at 115200 baud in 1.0 to 2.1 ms.
   The cause is open. Seen, and not conclusions: echo and reply arriving in one read points at
   the Mac's side of the cable (the USB chip and its driver) holding bytes back, not at the
   K-line; 16 ms is the FTDI driver's default latency timer, and `bridge_health` before a first
   session says `latency not applied yet`; the cable's USB end had been plugged into the Mac
   afresh at the car (section 55), so the first run's exchange was the first after a new USB
   attach as well as after the OBD end went in. **The Zig engine has not met a late
   first echo at the car**: its steps all came after two .NET sessions. What either engine
   should do about it (a longer wait for a first echo, a first exchange that is allowed to
   fail, or nothing) is a safety-relevant timing decision and is not made here.
2. **Stop rule 6 was overridden**, by Ryan, knowingly (section 57). The evidence of both runs
   is whole: `~/m2/e-run1` and `~/m2/e`.
3. **Claude typed four commands the plan gives to Ryan or to nobody:** the desk `check` at
   17:52, and `mv`, `setup` and `pin` between the runs. None starts a job. Every step that
   sends to the car was typed by Ryan.
4. **The script holds a step that ran, not a step that failed.** After the first run's failed
   `net-volts`, a second `net-volts` was refused (its output file existed). `net-ident` asks
   only that `net-volts.jsonl` exists, and the failed run had written it: typed then, it would
   have started. Nothing did; the stop was kept by the rule and by the people, not by the
   script. A later trip script should mark a passed step with a file of its own, as `ident.ok`
   and `c.ok` do.
5. **`timing`'s gap column counts a send after an empty receive** as a gap (section 59). With
   recordings that hold empty receives it reads lower than M2's figure for the same behaviour.
6. **Off task 8's list on the day:** no charger on the car and the Mac on its battery (Ryan:
   both had good power; the two reads are 12262 and 12291 mV); no ignition time noted but the
   first (Ryan: under ten minutes in all); the cable's switch not confirmed (sections 55 and
   57).
7. **What this trip does not cover:** the pinned build is `dd7684d`. The sweep fixes and the
   hardening merged to `main` since (PRs #91, #92, #94, #95: libkline's line allow-list, the
   Mac's own latch, the engine's SHA-256 pin, the Mac's second check) have not been at the car
   on either engine.

---

# Part 8: Trip F

Plan: [trip F](../superpowers/plans/2026-12-11-trip-f.md). Sections 61 and 62 are task 1: the
gates, the pin, the trip worktree, its builds and the suites on it. Section 63 is task 2, the
script `~/m2/trip-f.sh`, and section 64 is task 3, its rehearsals on replay.

**Nothing in sections 61 to 64 talks to a car or opens a device.** Task 1 checked the gates,
moved the trip worktree to the pin, built it and ran the suites on it. No engine was started
on a device and no `health` was asked; trip E's outputs under `~/m2` were counted and hashed,
not read. Task 2's checks started no engine. Task 3's rehearsals ran only the two replay
builds, on recordings, each in a state folder of its own.

Status: task 1 on 2026-12-12: every build and every suite green on the pin; five of the seven
gates hold, and G5 and G7, both the owner's, are open (section 61). The desk preparation goes on
with them open; task 4, the first open of the real device, does not start until every gate
holds. Task 2 on 2026-12-12: the script written, reviewed in two rounds and checked without an
engine (section 63); Ryan's read-through of its hash is still to come. Task 3 on 2026-12-12:
R1 to R6 and the check of ruling TF-R5 on the pin, each as written (section 64). Plan 7's desk check
on the evening of 2026-12-12: run with no stop (section 65), so G5 holds; G7 is open. Task 4's
steps 1 to 9, the bare-cable desk run, on 2026-12-12 on the owner's go: every step as expected,
after one stop at step 6 whose cause was the plan's text (section 66). Step 10, the Desktop
rehearsal, and step 11's `setup` and `pin` on the evening of 2026-12-12: as expected; `check` passed
at the desk at its fourth run, after three refusals for a missing cable or an unanswered question
(section 66). **Task 5, the car, on 2026-12-13: window 1 ran, every step `done`, 384 s of
ignition; window 2 was struck before the visit (sections 67 and 68). Both first exchanges after
a USB attach were late, as planned for, and the recorder shows echo and reply delivered
together (section 70).** Task 6, the desk comparison, the same evening: every A row that
window 1 could show is met (sections 69, 71 and 72). Ryan's verdict, the same day: "its fine"
(section 72).

A provisional pass of task 1's builds and of task 3's rehearsals ran on `c4366cb` (PR #99) before
the pin existed; the plan's "Amended at task 3" says what it changed. Everything below is from
the pin.

## 61. Before: the gates and the pin

**The pin is `c857bcf92f46fd7d381954dbbf005154f3535865`**: `origin/main` after `git fetch` on
2026-12-12, the merge of PR #107 (plan 8, part E: job policy version 8, the vehicle order from
the car), as decision 3 asks. `VERSION` and the Mac server: 0.15.0. Since trip E's pin
(`trip-e-pin`, `dd7684d`), `git log --first-parent trip-e-pin..c857bcf` lists 24 merges: #84,
#85, #86, #87, #88, #89, #90, #91, #92, #94, #95, #96, #97, #98, #93, #83, #100, #101, #102,
#103, #104, #105, #99 and #107. Of those, the eight since plan 7 (`496e576`, PR #83) are the
docs #100 and #101, the plan #102, the recorder diagnostics #103, P1 #104, the IFH-0003 message
#105, the release #99 (0.15.0) and part E #107. CI on the pin: run
[48978753755](https://github.com/Ryun1/bimmer-bridge/actions/runs/48978753755) (push), every
job `success`: "Zig (kline, gate, ediabasd)", "Zig on Linux (kline, gate, ediabasd)", "Zig engine
in ReleaseSafe", "Agent and native engine", "Parity harness", "MCP server, dev tools, deploy
server".

| Gate | Verdict |
|---|---|
| G1: the five decisions recorded | **Holds.** Decisions 1, 2, 4 and 5 as decided on 2026-12-11; decision 3 answered by Ryan on 2026-12-12 (the pin is `origin/main` after plan 8's part E), written into the plan by `2e95c91`; decision 5 is answer (a), `LATE_CONTINUES=yes` |
| G2: P1 merged | **Holds.** PR #104 `MERGED`, merge commit `4138684`, an ancestor of the pin |
| G3: the recorder diagnostics in the pin; no section 6 option B, C or D | **Holds at the desk.** PR #103 (`3543e20`) is an ancestor of the pin. Since `496e576` the only commits touching `kline/src` are #103's two (`b3f7095`: the port can note each `read()` of a receive and ask the tty's queue counts; `10ffc51`: a recorded device receive notes them), which keep every wait and deadline as they were; none touches `ediabasd/src/interp`, `ediabasd/src/link`, the .NET engine or `third_party`. In `ediabasd/src` only the policy (#107), the `health` test's policy version (#107) and the IFH-0003 text (#105, `error_map.zig`) changed. So no longer first wait (B), no repeat after IFH-0003 (C), no settle step (D). The IFH-0003 message PR #105 (`1aa1c3c`) **is in** the pin. The fields themselves are first seen at task 4, step 7, on the bare cable (the plan's "Amended at task 3": a replay records none); **seen there on 2026-12-12, on both engines' device recordings** ([section 66](#66-the-bare-cable-desk-run-task-4-steps-1-to-9)) |
| G4: the pin | **Holds.** `git merge-base --is-ancestor` with the pin: `496e576` (PR #83, and so #91 to #95, #98, #93), #104, #103, #105, #99, #100, #101 and #107: each yes. CI: the run above, all six jobs `success` |
| G5: plan 7, task 8, done and written up | **Open.** No "The switch-over at the desk" section in this file on the pin; the desk check is Ryan's |
| G6: trip E's outputs on the Mac, unchanged | **Holds.** `~/m2/e/zig-c.jsonl` 20 lines, `~/m2/e/rec/zig-c/` 10 recordings, `~/m2/e-run1/rec/net-volts/` 1 recording, `~/m2/c-native.jsonl` 20 lines, `~/m2/vm-state.mjs` there; SHA-256 and times unchanged since task 3's provisional pass |
| G7: Ryan has read the plan and chosen the windows | **Open**, Ryan's |

The plan says a gate that does not hold stops it there. G5 and G7 are the owner's and do not
hold yet; the desk work that opens no device goes on (task 2's script, task 3's rehearsals on
replay), and **task 4, the first open of the real device, does not start until every gate
holds**.

G5 has held since the evening of 2026-12-12: the desk check was run and is written up in
[section 65](#65-the-switch-over-at-the-desk-plan-7-task-8). G7 is still open.

## 62. The trip worktree, its builds and the suites

`.worktrees/trip-f`, made for the provisional pass, moved to the pin with
`git checkout --detach c857bcf92f46fd7d381954dbbf005154f3535865` and
`git submodule update --init third_party/ediabaslib` (`5e9efc532`). Zig 0.16.0, .NET SDK
10.0.404, Node v24.16.0. Each command ran in the foreground, one at a time, through the load
gate; every build except `dev/update-mac.sh` and every suite kept its Zig cache in temp space.
The worktree has no `config.local.json`, and `git status --porcelain` is empty after the builds
and after the suites.

The builds (the plan's step 3):

| Command | Result |
|---|---|
| `dev/update-mac.sh --no-pull` | exit 0; `kline` and `ediabasd` in ReleaseSafe (its tests first: one `failed command:` line under the passing `P5-R14 (e)` count lines, Zig 0.16's way of showing a passing test's stderr); `Pinned: …/trip-f/ediabasd/zig-out/bin/ediabasd (sha256 82a214738aab)`; `engine-pin.json` names commit `c857bcf92f46fd7d381954dbbf005154f3535865`, not `-dirty`; the Mac server's `npm ci`, typecheck, 57 test files, 2664 of 2664 tests, `mac-mcp/dist/index.js` |
| `$D build -c Release engine/ediabasd-net` | 0 warnings, 0 errors |
| `(cd ediabasd && zig build replay)` | exit 0; `27/27 steps succeeded; 1044/1055 tests passed (11 skipped)`; `zig-out/bin/ediabasd` untouched |
| `$D build -c Release dev/ediabasd-replay` | 0 warnings, 0 errors |

The suites (the plan's step 4: the trip E plan's suite lines, with the deploy server's and the
public-tree check that CI runs):

| Command | Result |
|---|---|
| `(cd mac-mcp && npm run typecheck:dev && npm run test:dev)` | exit 0; 20 files, 552 of 552 tests |
| `dev/check-no-bmw-files.sh`, `dev/check-public-tree.sh` | exit 0, exit 0 |
| `(cd mac-mcp && npm run typecheck && npx vitest run)` | exit 0; 57 files, 2664 of 2664 tests |
| `python3 -m unittest dev/test_serve.py` | 82 tests, OK |
| `(cd kline && zig build test --summary all)` | exit 0; `9/9 steps succeeded; 164/167 tests passed (3 skipped)` |
| `(cd gate && zig build test --summary all)` | exit 0; `6/6 steps succeeded; 47/47 tests passed` |
| `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)` | exit 0; `25/25 steps succeeded; 1044/1055 tests passed (11 skipped)`; the same one `failed command:` line as above |
| `$D test` of `engine/EdiabasLib.Native.Tests`, `engine/ediabasd-net.Tests`, `vm-agent/EdiabasAgent.Tests`, `dev/coverage.Tests`, `dev/census.Tests` | 55, 235, 2096, 135 and 89 passed; each exit 0; 0 failed, 0 skipped |

The skipped tests are platform skips: kline's three (Linux-only and pty cases), and
`ediabasd`'s 11, the case-sensitive-folder tests of section 40.

SHA-256 of what was built at the pin, the same before and after the suites (task 4's `pin`
records the files the trip runs, again, after the rehearsals):

| File | SHA-256 |
|---|---|
| `engine/ediabasd-net/bin/Release/net10.0/ediabasd` (apphost) | `3db800b2c33f443548ff1699f08fef90cb8868baddeeb090ba40e5e5704f9134` |
| `engine/ediabasd-net/bin/Release/net10.0/ediabasd.dll` | `c6a3b96741987ecb128c272c38c0e50a9a608cf4aa7266821add520d618918b7` |
| `engine/ediabasd-net/bin/Release/net10.0/libkline.dylib` | `93a5510dd25829dda3f5cc7c7f93cee1479ae0c088bad935851094cb70716515` |
| `ediabasd/zig-out/bin/ediabasd` (ReleaseSafe; the pinned binary) | `82a214738aab8cbad6098a7a5d4bcdba9cfcde9e866ea02b5798833e2166f3b3` |
| `ediabasd/zig-out/dev/ediabasd-replay` | `9e8c00b1ad8b38c0e834a77bc24f7cc72564c31dec07e332ca706e55c9d57f86` |
| `dev/ediabasd-replay/bin/Release/net10.0/ediabasd-replay` (apphost) | `f1a411ce136b442bc56ce83e9702869f8eeedb8596c48de61033a71ce9694fca` |
| `dev/ediabasd-replay/bin/Release/net10.0/ediabasd-replay.dll` | `67fa603586ad2f87ed4c458e9cf0afc29a4b08a8bc9c015e1e18cbc5a0135d94` |
| `mac-mcp/dist/index.js` | `6ec37d508133aa18e5413a0b5c882e2208657b6fd65938e59068dde44516cbf2` |

`engine-pin.json` names the Zig binary above by that SHA-256. The two apphosts and
`index.js` hash as at trip E's pin (section 51): an apphost holds none of the engine's code,
and `index.js` is the server's entry point, unchanged since.

## 63. The script

`~/m2/trip-f.sh`, mode 0755, zsh, 724 lines, SHA-256
`1402c4152cddf936a84dab20fc5e2745511f59f40786a88bfc3f91715e54a5c9`. It is the plan's task 2
text, adapted from `~/m2/trip-e.sh`: the steps of windows 1 and 2, the ignition clock
(`ign-on`, `ign-off`, `ign-on-2`, `ign-off-2`, 600 s for both windows together), the
late-first-echo classifier (also the desk form `trip-f.sh classify <rec folder> <run file>`,
which writes nothing), and the rehearsal mode (`TRIP_F_MODE=rehearsal`, the replay builds,
`TRIP_F_DIR`, the `SRC_*` sources). `PIN` names the pin of section 61, and `LATE_CONTINUES` is
`yes` (decision 5, answer a). A stop leaves `stopped` in the trip's folder and, in car mode,
`~/m2/trip-f.stopped`, after which `setup`, `pin` and `check` refuse on the day. Both markers
are written only once `ign-on` has run (ruling TF-R5): before it no step can have sent
anything.

Step 2, the checks that start no engine, on this hash:

| Command | Expected | Seen |
|---|---|---|
| `zsh -n ~/m2/trip-f.sh` | exit 0 | exit 0 |
| `~/m2/trip-f.sh` | the usage block, exit 2 | the 53-line header comment, exit 2; `~/m2/f` not created |
| `setup`, then `setup` again (rehearsal mode, a temp folder) | `done`, then `REFUSED` | `[setup] done`; `REFUSED: …/cfg exists; setup already ran`, exit 1 |
| `zig-replug` before anything | `REFUSED: … zig-first …`, exit 1, no file under `rec/zig-replug` | `REFUSED: the replug has not run (replug.ok; it needs zig-first.ok or zig-first.late first). IGNITION OFF. …`, exit 1; `rec/zig-replug` empty; no `stopped` (no `ign-on` yet) |
| `ign-on` without `check.ok` | `REFUSED` | `REFUSED: 'check' has not passed in the last 15 minutes (check.ok). This does not end the visit: …`, exit 1; no `ign-on.at` |

The script was reviewed in two rounds after its first draft. The first round added the guard
outside the trip's folder (`~/m2/trip-f.stopped`), matched engines by process name, let a stale
`check.ok` or a `desktop-ready` NOT READY be fixed and run again, and made a mistyped step
create nothing. The second set `PIN`, left `<step>.late` only when the visit goes
on, and made a stop before `ign-on` leave no marker (TF-R5).

- [ ] **Ryan has read `~/m2/trip-f.sh` through** (task 2, step 3) at SHA-256
  `1402c4152cddf936a84dab20fc5e2745511f59f40786a88bfc3f91715e54a5c9`: still to come. A script
  with another hash is read again (`pin` hashes it).

## 64. Rehearsals on replay (task 3)

Run on 2026-12-12, 13:44 to 13:53, one at a time from fresh folders `~/m2/f-rehearsal-R1` to
`-R7`, with the script at the SHA-256 of section 63 (checked before and after) and the trip
worktree at the pin, clean before and after. `NET_DEV` and `ZIG_DEV` are the two replay builds
of section 62. Their SHA-256 were checked against that table before the first run and after
the last. Before every run, every config `setup` wrote named `"replay"` and
`"replayStrict":true`. Every engine's health said `cable replay`, and each run's state folder
was its own (`<folder>/state/bimmer-bridge`). No installed engine ran a job, no device was
opened, and no `ediabasd` process was left after any run.

The sources are corpus e's, as in section 53, copied into one folder per step under
`~/m2/f-rehearsal-src/`, with the two the plan's "Amended at task 3" changed:

| Variable | Folder holds |
|---|---|
| `SRC_VOLTS` | `c-19.jsonl` (`KOMB60 STATUS_KLEMMENSPANNUNG`) |
| `SRC_IDENT` | `d-first-01.jsonl` (`NVE_65 IDENT`) |
| `SRC_C` | `c-01.jsonl` to `c-20.jsonl` |
| `SRC_STATUS` | one recording: one `open`, the four `dsr` events of `c-01` to `c-04` in order, one `close` (`ediabas_vehicle_status` is one request, so one session) |
| `SRC_FAULTS` | `c-05.jsonl` (`NVE_65 FS_LESEN`) |
| `SRC_LATE` | a copy of `~/m2/e-run1/rec/net-volts/`'s one recording (trip E run 1, the late echo, format 2) |
| `EMPTY` | trip E's two-line recording |
| (R3) | `c-19.jsonl` cut after its `send`: its events up to the `send`, then its `close` |

**R1, every step passes** (`~/m2/f-rehearsal-R1`): as written. Every step ended `done`, exit 0.

| Step | Expected | Seen |
|---|---|---|
| `setup`, `check` | two `\| ready` lines naming `cable replay` | `ediabasd-net 0.1.0, cable replay …/src/volts, gate v2 5582f713aa89, policy 8, state …/f-rehearsal-R1/state/bimmer-bridge \| ready`, and the same for `ediabasd-zig 0.15.0`; before them `…/m2/e/zig-c.jsonl is a run of dev/m2/session-c.json` |
| the `ready` fields | `stateDirFrom` `config`, `stateDir` the run's own, `sentLog` 1, `latch` null | both engines: `stateDirFrom` `config`, `stateDir` `…/f-rehearsal-R1/state/bimmer-bridge`, `sentLog` 1, `latch` null, `holders` `[]` |
| `zig-first`, `zig-replug`, `zig-again` | `on time`, 12047 mV | each `on time (echo 0.0 ms)`, `battery: 12047 mV (the trip ends below 11800)`; `volts.ok` `12047 zig-first` |
| `replug` | rehearsal mode | `(rehearsal: no cable is checked)`, 30 s and 60 s counted every 10 s, `done` |
| `net-again` | `on time` | `on time (echo 0.7 ms)`, 12047 mV |
| `net-ident`, `zig-ident` | the tripwire passes | `NVE_65 IDENT: match`, `match 1`, `IFH-0003: net 0, zig 0`, `All 11 calls are the same, and so is everything they returned.`, `IDENT TRIPWIRE: PASS (zig-ident)` |
| `zig-c` | 20 lines, 19 `ok` and `D_PGS FS_LESEN: [ediabas_error]`; `All 210 line changes and sends are the same`; the `line` counts | as expected: `zig-e: 20 sessions, 316 calls; zig-f: 20 sessions, 315 calls.`, `Recording formats differ (zig-e: format 2, zig-f: format 3): …`, `All 210 line changes and sends are the same; receives and what they returned were not compared.`; `line 115200 8 none under 271: 20`, `line 9600 8 even under 269: 1`, `20 sessions, 20 of them format 3, refused 0, sendfail 0`, `line settings, refusals and format: as expected` |
| `mcp-status` | four readings, no `: error:` | `Engine: ediabasd-zig 0.15.0`, `Engine pin: not pinned (…/ediabasd-replay is not the checkout's build)`, the one replay `WARNING`; four readings, each with its job status, none with `: error:`; `health: Engine pin: not pinned (…, no Note:; no reading with ": error:"`; `\| ready` |
| `mcp-faults` | `NVE_65`'s table | `NVE_65` `Fault memory: no faults stored.` under `REPLAY BUILD: …`; `health: Engine pin: not pinned (…, no Note:`; `\| ready` |
| `ign-off`, `after` | both engines, the timing table, the files | both `\| ready`, every recording `refused 0, sendfail 0`, no `.latch-*` file; markers `c.ok check.ok ident.ok ign-off.at ign-on.at mcp-faults.ok mcp-status.ok net-again.ok net-ident.ok replug.ok volts.ok zig-again.ok zig-first.ok zig-replug.ok`; 97 s of 600 |
| the recorder's diagnostics | (amended) none on a replay; the tools accept them | the run's 10 recordings, all format 3, hold none of `reads`, `reads_dropped`, `outq_start`, `inq_end`, `outq_end`. On a temp copy of `zig-first`'s recording with made-up values added to each `recv`: `telegrams.ts recordings` against the original, `All 11 calls are the same, …`, exit 0; `timing` shows the queues (`unsent 0 at start; …`); `classify` prints them (`reads … 0.0 ms: 6; outq_start 0; inq_end null (the tty refused the query); outq_end 0`) and says `on time` |
| the owner's state | nothing new under `~/.local/state/bimmer-bridge` or `~/Library/Application Support/ediabas-bridge` | names, sizes and times the same before R1 and after R7 |

**R2, the late echo at `zig-first`** (`SRC_ZIG_FIRST=$SRC_LATE`): as written. The strict replay
made the source's calls one for one (open point 3): `concept 271`, `line 115200 8 none`, `dtr`,
`rts`, two `interbyte`, `purge`, `send`, a receive of 6 bytes in 120 ms that ended empty in a
timeout, a receive of 2048 in 120 ms that ended with 14 bytes in a timeout, `close`.

| Run | Expected | Seen |
|---|---|---|
| `LATE_CONTINUES=yes` (`-R2a`), `zig-first` | `STOPPED after job 1 of 1`, the four conditions, `LATE FIRST ECHO`, `zig-first.late`, `done`, exit 0 | `STOPPED after job 1 of 1: [ediabas_error] EDIABAS reported error 9007: IFH-0003: …`; `car-compare exit 4`; `format 3, 1 send(s) of 6 bytes, 0 refused, 0 sendfail`; the echo read `want 6, timeout_ms 120, … 0 bytes, reason timeout`; the next `want 2048, timeout_ms 120, … 14 bytes, reason timeout`; `the late bytes begin with the echo: yes`; `\| ready`; `LATE FIRST ECHO: the four conditions met`; `LATE FIRST ECHO, as planned (decision 5): no latch, nothing sent after the drain. Next: replug.`; `done`, exit 0; `zig-first.late`, no `zig-first.ok` |
| the same, `replug` to `after` | as in R1 | as in R1, every step `done`, exit 0: three probes `on time`, `volts.ok` `12047 zig-replug`, `IDENT TRIPWIRE: PASS`, `zig-c` `All 210 …` and `as expected`, both MCP steps `done`; `after`'s markers as R1's but `zig-first.late` for `zig-first.ok` |
| `classify` at the desk | | on the source: `not a late first echo: the recording is format 2, not 3`; on R2a's own (format 3) recording: `LATE FIRST ECHO by conditions 1 to 3 (…)` |
| `LATE_CONTINUES=no` (`-R2b`, a copy of the script differing only there, removed afterwards) | `stop`, and `replug` refuses | the same lines up to `LATE FIRST ECHO: the four conditions met`, then `A late first echo (planned, decision 5: the trip ends here). IGNITION OFF. …`, exit 1; **no `zig-first.late`**; `stopped`. `replug`: `REFUSED: the trip was stopped (… zig-first). …`, exit 1, `rec/zig-replug` empty. `after`'s markers: `check.ok ign-off.at ign-on.at stopped` |

**R3, a failure at `zig-first` that is not a late echo** (`-R3`, `SRC_ZIG_FIRST` the cut
`c-19`): as written.

| Expected | Seen |
|---|---|
| `not a late first echo: …`, `IGNITION OFF`, exit 1; no marker | `STOPPED after job 1 of 1: [ediabas_error] … IFH-0003: …`; `car-compare exit 4`; `format 3, 1 send(s) of 6 bytes, 0 refused, 0 sendfail`; `not a late first echo: no read after the send`; `The read failed (above), and it is not a planned late first echo. IGNITION OFF. …`; exit 1; no `.ok` or `.late`, `stopped` written; no latch |
| `replug` and every later step `REFUSED`, nothing started | each of `replug` to `mcp-faults`: `REFUSED: the trip was stopped (… zig-first). IGNITION OFF. …`, exit 1; every `rec/` folder but `zig-first` empty |

**R4, a late echo where none is planned** (`-R4`, `SRC_ZIG_AGAIN=$SRC_LATE`): as written.
`zig-first`, `replug` and `zig-replug` passed as in R1. `zig-again`: `STOPPED after job 1 of 1:
… IFH-0003: …`, the classifier's lines ending `conditions 1 to 3 of a late first echo: met; …`,
then `The read failed (above), and it is not a planned late first echo. IGNITION OFF. …`,
exit 1. `net-again`: `REFUSED: the trip was stopped (… zig-again). …`, exit 1,
`rec/net-again` empty.

**R5, session C fails at its first job** (`-R5`, `SRC_ZIG_C=$EMPTY`): as written. `zig-first`
to `zig-ident` passed as in R1. `zig-c`: `UTILITY STATUS_ZUENDUNG: [ediabas_error]`, `STOPPED
after job 1 of 20: [ediabas_error] … IFH-0019: DEVICE ACCESS ERROR …`, `This read failed where
the reference did not. 19 jobs not sent. …`, `Session C stopped (above). IGNITION OFF. …`,
exit 1; `zig-c.jsonl` 1 line, its recording `open` and `close` only, no `c.ok`, no latch.
`mcp-status`: `REFUSED: the trip was stopped (… zig-c). …`, exit 1, `rec/mcp-status` empty.

**R6, the budget** (`-R6`, a copy of the script with `LIMIT_S=60`, differing only there, never
pinned, removed afterwards): as written. `ign-on`: `ignition: 0 s of 60 used`, `done`. 48 s
later `zig-first`: `ignition: 48 s of 60 used`, `REFUSED: the ignition budget: 48 s used,
zig-first needs 20 s, the limit is 60 s. IGNITION OFF. …`, exit 1; `rec/zig-first` empty.

**TF-R5, a car step before `ign-on`** (`-R7`): as ruled. After `setup` and `check`,
`zig-first` printed `REFUSED: the ignition is not on: 'ign-on' has not run. IGNITION OFF. …`,
exit 1. It left no `stopped` in the folder, no `~/m2/trip-f.stopped`, no `zig-first.jsonl` and
nothing in `rec/zig-first`. `ign-on` then gave `done`, and `zig-first` `on time (echo 0.1
ms)`, `battery: 12047 mV …`, `done`, exit 0.

At the car, a step typed after the key is turned but before `ign-on` is refused with nothing
sent and leaves no marker, so that refusal does not end the visit; from `ign-on` on, every
stop ends it (stop rule 6).

Trip E's outputs were the same after the rehearsals as before them (G6): `~/m2/e/zig-c.jsonl`
20 lines, `~/m2/e/rec/zig-c/` 10 recordings, `~/m2/e-run1/rec/net-volts/` 1 recording,
`~/m2/c-native.jsonl` 20 lines, `~/m2/vm-state.mjs`, each with its SHA-256 and time unchanged.
`~/m2/f`, `~/m2/f-desk` and `~/m2/trip-f.stopped` do not exist.

## 65. The switch-over at the desk (plan 7, task 8)

Plan 7's last task: the owner's desk check of the one-engine build, with no cable and no car.
Run on 2026-12-12 on `c857bcf` (trip F's pin), after PR #107 had put job policy version 8 on
`main`. Every step read files only. Nothing was sent: no `ediabas_job`, `ediabas_jobs`,
`ediabas_read_faults`, `ediabas_vehicle_status`, `ediabas_sweep`, `ediabas_census` or
`ediabas_watch` was called. Ryan made the config edits, restarted Claude Desktop each time and
made the Desktop calls; a Claude Code session ran the Terminal steps 1, 2 and 7 on his word.

| Step | Expected | Seen |
|---|---|---|
| 1. `dev/update-mac.sh` | both `Built:` lines | Fast-forward to `c857bcf`; `Built: …/ediabasd/zig-out/bin/ediabasd`, `Pinned: …` (SHA-256 `9d4fd4a792ea…`); the Mac server's suite 2664 of 2664; `Built: …/mac-mcp/dist/index.js`; exit 0 |
| 2. `ediabasd health` (no `--config`: `config.local.json` has no `ediabasdConfig`) | `ediabasd-zig`, `version` equal to `VERSION`, `gate.matches` true, `latch` null | `"engine": "ediabasd-zig"`, `"version": "0.15.0"` (`VERSION` is 0.15.0), `policyVersion` 8, gate rule 2, list `5582f713aa89`, `matches` true, `latch` null, cable `absent`; exit 0. The config needed no fix |
| 3. `config.local.json` | `dotnetRoot` and `describeEnginePath` removed where present; `backend` as it is | The repo's file had neither key (it holds `battery`, `expectedModules`, `optionChecks`, `voltageSources`, and no `backend`: native is the default). The copy in `.worktrees/native-engine/` had `dotnetRoot`; Ryan removed it. It keeps `ediabasdConfig` and `voltageSources` |
| 4. Restart | Desktop starts `node <repo>/mac-mcp/dist/index.js` | Ryan quit and reopened Claude Desktop; its bridge servers were new processes on the rebuilt `dist` |
| 5. `bridge_health` | `Engine: ediabasd-zig {VERSION}, libkline …`; no `Note:`; no `WARNING`; the cable may be absent | `Mac server 0.15.0 …; backend: native`, `Engine: ediabasd-zig 0.15.0, libkline 0.1.0`, `Engine pin: matches (commit c857bcf…, pinned 2026-12-12T13:18:58Z)`, `cable: absent: …`, `Frame gate: rule v2, list 5582f713aa89; Mac list 5582f713aa89.`, `Job policy: engine version 8 (sha256 5248f2d593ea); Mac version 8 (sha256 5248f2d593ea).`, `Approved jobs: 0 pinned, 0 ignored.` No `Note:` line and no `WARNING` line |
| 6. Describe | the source line names the engine on this Mac; a sends line for each job; the tables; rows for `FORTTEXTE`; a group gives its line or `[needs_car]` | `ediabas_describe` `NVE_65`: `59 jobs, 21 runnable through the bridge`, `(read from the SGBD file NVE_65.prg by the engine on this Mac; nothing was sent to the car)`, the analyser's note, and under each job a `sends …` line; the write jobs are `not allowed` by the Mac's policy and their sends lines are marked `!`. `table: FORTTEXTE`: `26 rows`, the same source line, the columns and the rows. A group name from `ediabas_list_ecus` (1604 files: groups and SGBDs): `[needs_car] This is a group file: which variant it means is found only by asking the car. …`. The answer pasted for the first call ended inside the job list, so the list of tables at its end is not recorded here |
| 7. The pre-flight under the Zig engine | `regression` exits 0 with no `would_latch`; `warm` fills the cache | `regression`: exit 0; the jobs seen `OKAY`: 20, clear 11, not checked 9, would latch 0; audit-only: 73, clear 23, not checked 49, would latch 1, `CAS STATUS_WAKEUP_HISTORY`, the job [safety.md](../safety.md) already names (sent on 2026-11-23, before the gate existed). `warm`: exit 0; 215 jobs, clear 28, not checked 187, would latch 0. `latch` null afterwards |
| 8. The way back, once | on `dev/reference-engine.sh`: `Engine: ediabasd-net 0.1.0` and the `Note:` line, nothing else new; with the key removed: step 5's answer again | The reference engine was built again (`dotnet build -c Release engine/ediabasd-net`: succeeded) and its `health` gave `ediabasd-net` 0.1.0, policy 8 with the same SHA-256, gate `matches` true, `latch` null. With `ediabasdPath` set and Desktop restarted: `Engine: ediabasd-net 0.1.0, libkline 0.1.0`, `Note: the engine is ediabasd-net, not the default ediabasd-zig: ediabasdPath in config.local.json (or EDIABASD_PATH) names it.`, `Engine pin: not pinned (…/dev/reference-engine.sh is not the checkout's build)`, and the cable, gate and policy lines as in step 5. With the key removed and Desktop restarted: step 5's answer, line for line apart from the start time |
| 9. The skill | `skills/dist/bimmer-bridge.skill` uploaded to Claude Desktop | The file in `skills/dist/` was from 2026-12-04; `skills/install.sh` built it again from `6bb550a` (the skill text of PR #107), and Ryan uploaded it on claude.ai as a new version |

**No stop.** No step gave a `would_latch` on a job that has run, no config key was refused and
no `WARNING` line appeared.

Surprises:

- **The pre-flight's counts are not those of 2026-12-03.** [safety.md](../safety.md) records 19
  proven jobs (10 clear, 9 not checked) and 72 audit-only jobs with the same one `would_latch`;
  today there is one more job in each group, and one more `clear`. The data folder has grown
  since. The verdicts were not compared job for job with the .NET engine's file reads on the
  same day, so "the same verdicts" is shown by the counts and the single known `would_latch`
  only.
- **The pin line on the reference engine.** `Engine pin: not pinned (…)` is new since the plan was
  written (the engine pin, PR #94); it is the expected line for an engine that is not the
  checkout's build.
- **The skill file was stale.** `dev/update-mac.sh` does not build `skills/dist/`;
  `skills/install.sh` does.
- **Claude Desktop cannot be restarted from a Claude Code session here.** That session's shell is
  not in the desktop login session, so a quit request does not reach the app. Step 4 is the
  owner's hand, as the plan says.

## 66. The bare-cable desk run (task 4, steps 1 to 9)

The pinned build's first opens of the real device. Run on 2026-12-12 on the pin `c857bcf`
(section 61), in the trip worktree, which was not rebuilt or pulled: `git status --porcelain`
empty before and after, and the Zig binary's SHA-256 (`82a214738aab…`) equal to the worktree's
`engine-pin.json` before and after. The K+DCAN cable was in the Mac with its OBD end loose
(connected to nothing: no 12 V on pin 16, so no echo and no module), Claude Desktop was quit and
no `ediabasd` was running. The owner gave the go for steps 1 to 7 and, after the stop below, for
steps 8 and 9; a Claude Code session ran them. Each command ran once; nothing was retried. The
outputs are under `~/m2/f-desk`. The owner's read of the plan (G7) and of the script (task 2,
step 3) had not been stated yet; step 11 (`pin`, `check`) and the trip wait for both.

`setup` writes only `~/m2/f` in car mode (its folder is fixed there; rehearsal mode writes replay
configs and its own state folder), so the desk configs were written by hand in its form:
`{"ecuPath":…,"recordDir":"~/m2/f-desk/rec/<name>","latencyMs":1,"stateDir":…}`, with `stateDir`
the owner's state folder, except step 2's (`~/m2/f-desk/latched/bimmer-bridge`), step 4's
(`~/m2/f-desk/ro/bimmer-bridge`) and step 9's (no `stateDir`). Steps 2, 3, 4 and 9 each had a
`rec` folder of their own, so "no recording" is seen on its own.

| Step | Expected | Seen |
|---|---|---|
| 1. `health`, both | `free`, `holders` `[]`, `latch` null, `gate.matches` true with the same list, `stateDirFrom` `config`, `sentLog` 1 | both: `free` on the same FTDI port, `holders` `[]`, `latch` null, gate v2 `5582f713aa89` `matches` true, policy 8 with the same SHA-256, `stateDirFrom` `config`, `stateDir` the owner's state folder, `sentLog` 1; `ediabasd-net 0.1.0`, `ediabasd-zig 0.15.0` |
| 2. An unreadable latch file (`stateDir` `~/m2/f-desk/latched/bimmer-bridge`) | `frame_refused`, `latched: true`, no recording | `frame_refused`, `reason` `latch_file_unreadable`, `latched: true`, the message naming `ediabasd unlatch`; `sent.frames` empty; exit 1; no recording. The engine's audit line went to the latched folder |
| 3. `screen` holds the port | `cable_in_use` naming `screen`; no recording | `cable_in_use`, `EDIABAS error 9002: screen (pid …) has the cable open; close it first.`; exit 1; no recording. After `screen -S … -X quit`, `health`: `free`, `holders` `[]`, `latch` null |
| 4. A latch folder that cannot be written (`chmod 500`) | `frame_refused` (the opener answers `gate_refused`), `ediabasd: the latch folder of … cannot be written; the cable is not opened`, no recording, nothing in `ro` | `frame_refused`, `9005: IFH-0018: INITIALIZATION ERROR (libkline: gate_refused)`; stderr `ediabasd: the latch folder of ~/m2/f-desk/ro/bimmer-bridge/latch.json cannot be written; the cable is not opened`, then two more lines: `ediabasd: warning: cannot write the refusal latch … (create: EACCES); this process stays latched until it exits` and `ediabasd: cannot write the audit log …: AccessDenied`; exit 1; no recording; `ro` empty, then `chmod 700` and removed |
| 5. `dev/m2/session-d-warm.json`, each engine | both `IDENT: [ediabas_error]` with the same 9007 IFH-0003 message; `recordings` all calls the same, the send's concept included | .NET: `UTILITY STATUS_UBATT: ok (437 ms)`, `NVE_65 IDENT: [ediabas_error] (636 ms)`; Zig: `ok (488 ms)`, `[ediabas_error] (737 ms)`; `STAT_UBATT` 0 on both (the cable's own reading with no 12 V, as in section 54). The same message on both: `9007: IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED. The exchange with the cable failed: no valid echo …` (PR #105's text). `compare --exact`: `UTILITY STATUS_UBATT: match`, `NVE_65 IDENT: both_error`, no `  code:` or `  message:` line, `match 1, both_error 1`, exit 1 (P6-F2). `recordings`: `net: 2 sessions, 11 calls; zig: 2 sessions, 11 calls.`, `All 11 calls are the same, and so is everything they returned.`, exit 0 |
| 6. `classify` on `rec/zig` and `zig.jsonl`, as first written | `not a late first echo: the drain held no bytes` | `not a late first echo: the run file holds 2 lines, not 1` (echo read: want 6, 120 ms, 0 bytes, `timeout`; drain: want 2048, 120 ms, 0 bytes, `timeout`). **Not as written: the run stopped here** (below) |
| 6, amended: `classify` on the `IDENT` session alone | `not a late first echo: the drain held no bytes`, both engines | Zig and .NET: `not a late first echo: the drain held no bytes`. Both: 1 file, 1 open, 1 close, format 3, 1 send of 6 bytes, 0 refused, 0 sendfail, the error `ediabas_error` naming IFH-0003; echo read want 6, 120 ms, 0 bytes, `timeout`; drain want 2048, 120 ms, 0 bytes, `timeout` |
| 7. Line counts and format over `~/m2/f-desk/rec/` | `"v":3`, `send` with `concept` 271, `line 115200 8 none`, no `refused`, no `sendfail`, the recorder diagnostics' fields on the echo read and the drain | Zig 1 file, .NET 2 files, 2 sessions each, every `open` `"v":3`; one send per engine, 6 bytes, `concept` 271; one `line`, `115200 8 none`, per engine and no other; `refused` 0, `sendfail` 0; the diagnostics' fields on both engines (below) |
| 8. `mcp-faults`, the car's command, `EDIABASD_PATH` unset, without `--must-pass` | exit 0; no `WARNING`, no `Note:`; `Engine: ediabasd-zig 0.15.0`; `Engine pin: matches (commit c857bcf…`; `NVE_65`'s IFH-0003 error in its place; no `telegram_not_allowed` or `telegram_check_unavailable`; no latch afterwards | exit 0; `Engine: ediabasd-zig 0.15.0, libkline 0.1.0`; `Engine pin: matches (commit c857bcf92f46…, pinned 2026-12-12T13:27:05Z)`; `cable: free (/dev/cu.usbserial-…, …)`; gate v2 `5582f713aa89` on engine and Mac; policy 8 on both with the same SHA-256; no `WARNING`, no `Note:`; `NVE_65` `Fault memory: error: [ediabas_error] … 9007: IFH-0003 …`; neither second-check code. The Mac's audit: `bridge_health ok`, `ediabas_read_faults ok ecu=NVE_65 job=FS_LESEN`. Its recording: format 3, `concept` 271, `line 115200 8 none`, one send of 8 bytes with `concept` 271, the echo read and the drain both 0 bytes on `timeout` with the diagnostics' fields, all 0. Afterwards `free`, `holders` `[]`, `latch` null, no engine or server process left |
| 8. `mcp-status`, the same way | four readings, no error, the record with no frame not refused; no latch | exit 0; the same `bridge_health` lines. Four readings, no line with `: error:`: `Ignition (UTILITY STATUS_ZUENDUNG): job status ERROR_UBATT`; `Cable supply (UTILITY STATUS_UBATT …): job status OKAY; STAT_UBATT=0`; `Cable KL30 (TMODE LESE_SPANNUNG_KL30 …): … SPANNUNG=00000000`; `Cable KL15 …: … SPANNUNG=00000000`. Nothing refused. The Mac's audit: `ediabas_vehicle_status ok` for the four jobs. Its recording: format 3, four `dsr` events and no `concept`, `line` or `send` (the record with no frame, which the Mac's second check accepted). Afterwards no latch |
| 9. A config without `stateDir` (#94, B2) | `[config_error]` naming `stateDir`, nothing sent, no recording | `## bridge_health` as in step 8 (the engine was started for its health only); `## ediabas_read_faults`: `[config_error] The engine's state folder (…) comes from the environment, not from its config, so a run from a terminal with other settings would keep another latch for the same cable. Nothing was sent. Tell the user to add "stateDir": … and restart Claude …`; mcp-call exit 1; no recording; the Mac's audit `ediabas_read_faults config_error`; the engine's audit shows `health` lines only for that server |

**The stop at step 6, and ruling TF-R7.** On step 5's outputs the classifier printed `not a late
first echo: the run file holds 2 lines, not 1`, not the plan's `… the drain held no bytes`. The
run stopped there, as the plan requires of any line not as written: steps 7 to 9 were not run.
The cause is the plan's text, not the pin or the script. Step 5's job list has two jobs
(`UTILITY STATUS_UBATT`, then `NVE_65 IDENT`), so its run file has two lines and its recording two
sessions, and the classifier takes a one-job step: its first check (one run line) fails before it
reaches the drain, and its one-session check would fail next. The verdict was the right one (a
bare-cable failure is not taken for a late echo); the expected reason cannot come from those
files. Ruling TF-R7: a stop whose cause is the plan's text moves neither the pin nor the script, so
there is no code PR and no new pin; the plan is amended ("Amended at task 4") and the device is
opened again only on the owner's word. Step 6 was then run on the `IDENT` session alone: the Zig
recording's second session (its `open` to its `close`, byte for byte) cut into a copy, the .NET
engine's `IDENT` file as written (it writes one file per session), each with its one `IDENT` run
line. Both gave `not a late first echo: the drain held no bytes`. Step 7 was file work, on the
recordings already written. Steps 8 and 9 were run afterwards, on the owner's word.

**The recorder diagnostics on a real device (G3).** The first device recordings with PR #103's
fields. The same fields in the same places on both engines (one libkline):

| | Zig | .NET |
|---|---|---|
| send, after the session's `open` | 19.9 ms | 34.1 ms |
| echo read (want 6, 120 ms) | began 0.04 ms after the send, lasted 120.1 ms, 0 bytes, `timeout`; `reads` `[]`, `outq_start` 0, `inq_end` 0, `outq_end` 0 | began 0.72 ms after the send, lasted 120.2 ms, 0 bytes, `timeout`; `reads` `[]`, `outq_start` 0, `inq_end` 0, `outq_end` 0 |
| drain (want 2048, 120 ms) | began 120.2 ms after the send, lasted 121.1 ms, 0 bytes, `timeout`; `reads` `[]`, `inq_end` 0, `outq_end` 0 | began 121.0 ms after the send, lasted 121.2 ms, 0 bytes, `timeout`; `reads` `[]`, `inq_end` 0, `outq_end` 0 |

`outq_start` is on the first receive after a send only, as `kline/README.md` documents; no
`reads_dropped` (nothing to drop); no query answered `null` (the FTDI driver answered `TIOCOUTQ`
and `FIONREAD`). `mcp-faults`'s recording in step 8 carries the same, all 0. G3 holds on a
device. `dev/telegrams.ts timing` on each engine's `IDENT` recording: both rows `1ms`, 0 echoes,
0 replies, 0 short reads, 2 empty receives, 0 refused, gap `-`, first read ms `-`, first
receive's queues `unsent 0 at start; unread 0, unsent 0 at end`. This is a dead line's baseline
for the late-first-echo question: the send left the tty at once, nothing arrived, nothing stayed
queued. At the car, unsent bytes above 0 would point at the Mac's transmit path, unread bytes at
the end of an empty echo read at its receive path or `poll` (the spike's section 4).

**`ERROR_UBATT` in step 8's `mcp-status`.** It is the ignition job's own answer, not a bridge
error: `UTILITY STATUS_ZUENDUNG` returns `JOB_STATUS` `"OKAY"` or `"ERROR_UBATT"`
([job cookbook](../../skills/bimmer-bridge/references/job-cookbook.md)), the second when the
adapter has no 12 V. The reading has no `: error:`, which is what the script's `mcp-status` step
tests. The cable-only voltages (`STAT_UBATT`, KL30, KL15) read zero.

**Afterwards.** The owner's state folder: the audit log grew (10 lines over steps 1 to 5, 23 over
steps 8 and 9 including the session's own `health` checks: `health`, `describeFile`, `jobs` and
`jobs[n]` lines, and step 3's `cable_in_use`); `variants.json` unchanged; no latch file and no
`.latch-*.tmp`. `~/Library/Application Support/ediabas-bridge` unchanged. Trip E's outputs
unchanged (93 files, SHA-256). The script's SHA-256 unchanged (`1402c415…`), `~/m2/f` and the
stop marker absent.

### Steps 10 and 11 (the evening of 2026-12-12)

**Step 11 came first, and `pin` was not typed by the owner.** On his word ("run it") a Claude
Code session ran `setup` and `pin` at 20:36; the plan has him type `pin` himself, after the
Desktop rehearsal. Neither step sends anything or opens the device, and step 10 changes no
pinned file. His read-through of the script had not been stated when the pin was made: the pin
holds the hash he is to read (`1402c415…`), and a change after that read means a new trip folder
and a new pin.

| Step | Expected | Seen |
|---|---|---|
| `setup` | the trip folder and its configs | `~/m2/f` with one engine config per step, the MCP and Desktop folders, `vm-state.mjs`; `done` |
| `pin` | `pinned <PIN>, N files` | `pinned c857bcf92f46fd7d381954dbbf005154f3535865, 85 files`; `done` |
| `check` | every line `ready`, the questions answered, `done` | **Passed at the fourth run**, after three `NOT READY` runs that send nothing and do not end the visit. 20:36, by the session: the pinned files verify, the reference run is a run of session C, the VM off, then `NOT READY: cable absent, not free` (the cable had been unplugged). 22:36, by the owner through the session's shell, the cable in again: both engines `ready` (cable `free`, gate v2 `5582f713aa89`, policy 8), then `NOT READY: no charger on the car` (that shell passes no keyboard input, so the question got no answer). 22:37, by the owner in Terminal: both engines `ready`, charger `y`, K-line `y`, then `NOT READY: no USB port typed` (Return with nothing typed). 22:42, by the owner in Terminal: `HEAD at c857bcf`, the reference run, the VM off, both engines `ready`, charger `y`, K-line `y`, the USB port typed, `Mac's power: Now drawing from 'Battery Power'`, `done`; `check.ok` written. The answers were typed as they will be at the car: this was the desk rehearsal of the questions, with the cable's OBD end loose and no car. `check` is run again at the car in any case: `ign-on` takes only a pass from the last 15 minutes |
| 10. The Desktop rehearsal | `bridge_health` as in step 8; `ediabas_read_faults` `NVE_65` with the IFH-0003 error; the Mac's audit log holds exactly those two tool calls; Desktop quit | The owner pointed Desktop's `bimmer-bridge` entry at the trip worktree's server with the `~/m2/f-desk` folders (the earlier entry kept as a backup beside it) and opened Desktop, the cable in the Mac with its OBD end loose. Prompt 1: `Mac server 0.15.0 …; backend: native`, `Engine: ediabasd-zig 0.15.0, libkline 0.1.0`, `Engine pin: matches (commit c857bcf…, pinned 2026-12-12T13:27:05Z)`, `cable: free (…, latency not applied yet (no session since the engine started))`, the gate and policy lines as in step 8; no `WARNING`, no `Note:`. Prompt 2: `NVE_65`, `Fault memory: error: [ediabas_error] EDIABAS reported error 9007: IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED. …`. The Mac's audit log: two lines, `bridge_health ok` and `ediabas_read_faults ok` with `ecu=NVE_65`, `job=FS_LESEN`. One recording, format 3: one `send` with `concept` 271, the echo read and the drain both empty, the diagnostics' fields on each (all 0). Desktop quit afterwards; no server of the trip worktree and no engine left running; `health`: cable `free`, `holders` `[]`, `latch` null; no stop marker |

Whether Desktop was set to ask before each `bimmer-bridge` tool (open point 4) is not recorded.

**Still to come:** G7, the owner's read of the plan, and his read of the script's hash. Desktop's entry stays on the
trip worktree until after the trip, its `f-desk` paths changed to `f` the day before.

## 67. The day, before the car (2026-12-13)

A Claude Code session looked at the trip's state at 16:20, before Ryan went down. It read files
and process lists only: no engine was started, no `bimmer-bridge` tool was called, nothing
opened the cable.

| | Seen |
|---|---|
| The script | `~/m2/trip-f.sh` unchanged: SHA-256 `1402c415…a5c9`, 724 lines |
| The pin | the trip worktree clean at `c857bcf`; all 85 files of `pinned.sha256` verify |
| `~/m2/f` | only what `setup`, `pin` and `check` left (section 66) |
| The cable | out of the Mac; no engine running; UTM open, no VM process running |
| The Mac's power | on its battery, 81 % |
| Claude Desktop | **running**, with two servers of the trip worktree under it; its entry still on the `~/m2/f-desk` paths, not `~/m2/f` |
| G7, the read of the script, the go | not recorded. Ryan went to the car on his own decision |

**`desktop-ready` cannot pass against the real Desktop, and window 2 was struck for it.** The
step needs exactly one process whose command line holds the trip worktree's
`mac-mcp/dist/index.js` (`trip-f.sh`, line 675). Desktop started the server twice, each under
its own `disclaimer --pgroup --` helper whose command line holds the same path: four matches,
and two even with one server. The step was never run against the real application: task 4's
step 10 rehearsed the two prompts, not the script's step. The script is part of the pin, so it
could not be changed for this visit. Ryan, about 16:25: "strike window 2" (G7 allows it; nothing
else depends on it). The visit is window 1 alone, and Desktop stays quit throughout.

Desktop came back once after his first Cmd+Q (a new process at 16:23:53, its two servers with
it); whether it relaunched itself or was reopened is not known. He quit it again. At 18:01:58,
at the car: no Desktop, no server of the trip worktree, no engine, the cable on the Mac, the Mac
on its battery at 67 %.

## 68. At the car: window 1

Ryan typed every step in Terminal and pasted its output into the session; the session read it
and typed nothing. No step was run twice. Times are the script's log (`~/m2/f/trip-f.log`).

| | |
|---|---|
| Date, charger, the Mac's power | 2026-12-13. Charger on the car (`check`, `y`). The Mac on its battery |
| The cable | OBD end in the car, switch on K-line (`check`, `y`); USB end into the Mac with the ignition off. **The time it went in was not noted**: it was in by 18:01:58. Port as typed: `left top`, the same port the desk check of 2026-12-12 called `left side rear` (Ryan, afterwards) |
| `check` | 18:02:15 to 18:02:29: the pin, both engines `ready` on a `free` cable, the questions answered, `done` |
| Ignition | on 18:02:59, off 18:09:23: **384 s of 600** (window 1 was planned at 325 s) |
| Battery | 12720 mV at `zig-again`, 12724 mV at `net-again`, 12722 mV at `zig-c`'s `KOMB60` read |
| Steps run, in order | `check`, `ign-on`, `zig-first`, `replug`, `zig-replug`, `zig-again`, `net-again`, `net-ident`, `zig-ident`, `zig-c`, `mcp-status`, `mcp-faults`, `ign-off`, `after`. Every one ended `done`; none stopped |
| Window 2 | not run (struck, section 67) |

| Step | Start | Ignition s at start | Outcome |
|---|---|---|---|
| `zig-first` | 18:03:19 | 20 | **`LATE FIRST ECHO, as planned (decision 5)`**: `[ediabas_error]` 9007 IFH-0003 after 695 ms, the four conditions met, no latch, nothing sent after the drain; `.late`, `done` |
| `replug` | 18:03:57 | 58 | cable out 18:04:01, back and `free` 18:04:42, 60 s; `done` 18:05:42 |
| `zig-replug` | 18:06:29 | 210 | **`LATE FIRST ECHO, as planned (decision 5)`** again: 9007 IFH-0003 after 739 ms, the four conditions met, no latch; `.late`, `done` |
| `zig-again` | 18:07:00 | 241 | `ok` (467 ms), on time (echo 1.7 ms), 12720 mV |
| `net-again` | 18:07:14 | 255 | `ok` (457 ms), on time (echo 1.0 ms), 12724 mV |
| `net-ident` | 18:07:32 | 273 | `NVE_65 IDENT: ok` (412 ms) |
| `zig-ident` | 18:07:49 | 290 | `ok` (517 ms); `match`; all 11 calls the same; `IDENT TRIPWIRE: PASS` |
| `zig-c` | 18:08:01 | 302 | 20 jobs in 14 s: 19 `ok`, `D_PGS FS_LESEN` `[ediabas_error]` after 4022 ms; all 210 line changes and sends the same as trip E's Zig run; line settings, refusals and format as expected |
| `mcp-status` | 18:08:36 | 337 | health with no `WARNING` and no `Note:`, `Engine: ediabasd-zig 0.15.0`, `Engine pin: matches (commit c857bcf…)`; four readings, none with `: error:`; engine `ready` after |
| `mcp-faults` | 18:08:58 | 359 | the same health; `NVE_65`: no faults stored; engine `ready` after |
| `after` | 18:09:27 | | both engines `ready`; no latch file; `variants.json` unchanged; 19 recordings, each `refused 0, sendfail 0` |

The time over the plan (384 s against 325) is between steps, not in them: 36 s from
`zig-first` to `replug`, 47 s from `replug`'s `done` to `zig-replug`.

## 69. The desk comparison (task 6)

On the Mac after the visit, the cable out of it. The tools are the pin's (run from the trip
worktree, which they do not write to); everything they wrote is under `~/m2/f-task6`, and
`~/m2/f` is as the car left it. The only engines started were the two replay builds, on
recordings, and each engine's `health` once (it opens nothing).

| Step | Pass | Seen |
|---|---|---|
| 1. `IDENT`, `net-ident` against `zig-ident` | `match`; all calls the same | `compare --exact`: `NVE_65 IDENT: match`, exit 0. `recordings`: 1 session and 11 calls a side, all the same and everything they returned |
| 2. Session C's sends, against trip E's second run and against trip BC | 20 sessions a side, all 210 line changes and sends the same | Against trip E (format 2): 20 sessions and 316 calls a side, all 210 the same. Against trip BC (format 1, 307 calls): all 210 the same. 35 sends. Each send compared by its bytes alone, the formats differing |
| 3. The line events, by concept, over every recording | only `115200 8 none` under 271 and `9600 8 even` under 269 | 19 files, 28 sessions, all format 3: 27 times `115200 8 none` under 271, once `9600 8 even` under 269 (`zig-c`, `D_PGS`). 42 sends, each with its concept. The sessions of the cable's own jobs (`UTILITY`, `TMODE`: four in `zig-c`, `mcp-status`'s one) set no line and send nothing |
| 4. Session C's results, exactly | `match 19`, `both_error 1` with the same code and message, no `  code:` or `  message:` line | The .NET replay build on a strict replay of `rec/zig-c/` (20 sessions from 11 files): 20 jobs. `compare --exact`: `match 19, both_error 1`; the one is `D_PGS FS_LESEN`, IFH-0009 on both sides with the same text; no `  code:`, `  message:` or `differ` line. `recordings`: 20 sessions and 316 calls a side, all the same, so nothing was left over |
| 5. The MCP reads | `mcp-faults` equal to the .NET replay's; `mcp-status`'s four readings against session C's first four; the audit logs hold exactly the calls planned | `mcp-faults` on the .NET replay build replaying its own recording: the `## ediabas_read_faults` section equal but for the replay build's own banner line (the car-session line is the same in both); 11 calls a side, all the same. `NVE_65 FS_LESEN` in `zig-c.jsonl`: job status `OKAY`, no fault entry, as the table says. `mcp-status`: ignition `OKAY`, 1; cable supply `OKAY`, 1; KL30 and KL15 with no job status and the same value as each other and as session C's four, field for field. Audit logs: `bridge_health` then `ediabas_vehicle_status` (the four jobs); `bridge_health` then `ediabas_read_faults` (`NVE_65`, `FS_LESEN`); all `ok`. No Desktop read (window 2 struck) |
| 6. The state left | `variants.json` unchanged; `latch` null on both engines; no `.latch-*.tmp`; no `refused`, no `sendfail`; nothing new in the old data folder | No difference to `variants.before.json`. `health`: `latch` null and `gate.matches` true on both. The state folder holds `audit.log` and `variants.json` only. No `refused` or `sendfail` event in any recording. No `frame_refused`, `telegram_not_allowed`, `telegram_check_unavailable`, `config_error`, `engine_unavailable`, `job_would_latch`, `job_not_allowed` or `sgbd_unreadable` in any output of the visit. `~/Library/Application Support/ediabas-bridge`: nothing newer than 2026-12-12 |

Two things the steps needed that the plan does not say:

- **The .NET replay build under the MCP server needs a wrapper that sets `DOTNET_ROOT`.** Since
  plan 7 the Mac server does not pass it on (`dev/README.md` says so). Without it step 5's first
  try ended `engine_unavailable` (the runtime not found; nothing ran). A four-line script in
  `~/m2/f-task6` that sets it and `exec`s the replay build was given as `EDIABASD_PATH`.
- **The replay's answer carries a line the car's does not**: `REPLAY BUILD: this answer comes
  from a recording, not from the car.` It is the replay build's mark, not a result.

## 70. The first exchanges (B)

Five first exchanges of an engine process, each `KOMB60 STATUS_KLEMMENSPANNUNG` but the last.
Times are after the send, from the recorder's fields (#103): each `read()` that returned bytes
with its time and count, the bytes queued for output when the read began and when it ended,
and the bytes readable when it ended.

| Step, sent at | Before it | Echo read (want 6, 120 ms) | The read after it | Result |
|---|---|---|---|---|
| `zig-first`, 18:03:20 | USB end into the Mac at a time not noted, at least 82 s before; never opened since (`check`'s `health` opens nothing); ignition on for 21 s; Mac on battery | 0.0 to 120.6 ms: **no bytes**, timeout. Queued for output 0 at its start and 0 at its end; readable at its end 0 | the drain, 120.6 to 268.1 ms: **one `read()` at 236.9 ms with all 14 bytes**, the echo first; readable and queued at its end 0 | late, 236.9 ms |
| `zig-replug`, 18:06:29 | USB end out 18:04:01, back and `free` 18:04:42, so 107 s since the attach; never opened since; ignition on for 210 s; OBD end untouched | 0.0 to 120.2 ms: **no bytes**, timeout. Queued 0 and 0; readable 0 | the drain, 120.2 to 262.1 ms: **one `read()` at 231.0 ms with all 14 bytes**, the echo first | late, 231.0 ms |
| `zig-again`, 18:07:01 | the same attach; the cable opened and closed 31 s before | two reads, 0.6 ms (4 bytes) and 1.7 ms (2) | the reply: 4.7 ms (1 byte) and 5.7 ms (3) | on time, 1.7 ms |
| `net-again`, 18:07:15 | 14 s after `zig-again`; the .NET engine | one read, 1.0 ms (6) | the reply: 20.0 ms (4) | on time, 1.0 ms |
| `net-ident`, 18:07:32 | 17 s after `net-again` | two reads, 0.5 ms (3) and 1.6 ms (3) | the reply: 30.5 ms (3) and 31.5 ms (1), its first byte 29.0 ms after the echo | on time, 1.6 ms |

In both late cases the engine did what the spike's section 2.3 says and R2 rehearsed: the echo
wait ran out at 120 ms, the drain took what came, 9007 IFH-0003, no retry, no latch, nothing
sent afterwards. The classifier's four conditions were met both times and the script went on,
as decision 5 says.

**Against the spike's causes (section 4), by the observation each names:**

| # | Cause | The observation it names | Seen, both late cases |
|---|---|---|---|
| 1 | The Mac's receive path held the bytes | echo and reply in one `read()` at the same instant, about 230 ms late: confirms | **yes**: 14 bytes in one `read()`, at 236.9 and 231.0 ms. On the next two exchanges, 31 and 45 s later and on time, the same request's echo and reply came in separate reads 3 to 19 ms apart |
| 2 | The Mac's transmit path held the request | bytes still queued for output at 120 ms: confirms. Or echo and reply one module gap apart | **not seen**: 0 queued when the echo read began (0.04 ms after the send) and 0 when it ended; echo and reply not a gap apart but together. Not excluded as a part (below) |
| 3 | The bytes were readable but `poll` did not report them | more than 0 readable when the echo wait runs out: confirms | **no**: 0 readable |
| 4 | The cable, the K-line or the car | a late echo with no USB change keeps it alive | **the car's and the ignition's part out, the cable's not**: `zig-replug` was late with the ignition on for three and a half minutes, the OBD end untouched and the module answering (its reply is in the drain). The only change before it was the USB end, and a re-attach also powers the cable's USB side again. Neither of the observations the spike names for this cause (a bench supply; an ignition cycle with no USB change) was made |
| 5 | The engine's own first exchange (.NET only) | a late first echo on the Zig engine kills ".NET only" | **killed**: both were the Zig engine |

So, for these two cases: the request went out, the cable echoed it and the module answered, and
the Mac delivered echo and reply together about 230 ms after the send. That is cause 1's
observation. What in the receive path holds them (the chip's latency timer before the 1 ms
setting takes hold, or the driver's first delivery after an attach) the fields do not say. One
limit of the evidence, the session's own reading: the queued-for-output count is the tty's, not
the chip's, and the module's gap on this visit was as short as 3 ms. A request held in the
chip, together with a receive held for a latency period (one of cause 1's own mechanisms),
would also give one `read()` of 14 bytes. So cause 2 was not seen, and it cannot be told apart
at the chip from cause 1 with something more; cause 1's observation is the one the recorder
shows.

**The spike's 5.2 table.** Its first row is this visit's `zig-first`: reproduced on the Zig
engine after a fresh attach, the handling confirmed, the cause split by the recorder's fields.
The table has no row for a late `zig-replug` after a late `zig-first` (as written the trip
stopped there; decision 5 let it go on). Read as its second row reads a late `zig-replug`: the
USB attach triggers it with the car and the ignition settled, so the car's and the ignition's
part of cause 4 is out. The cable's own part is not: that row was written for an on-time
`zig-first`, and what the cable does on a re-attach is not known (spike, section 3).
`zig-again` and `net-again` on time: it is tied to the attach, not to the engine or the
exchange.

**The count** (spike, section 1.2: two late in four first exchanges after an attach or a
hand-over): **now four late in six.** By kind, the session's own split: after the USB end was
plugged into the Mac, three of three (trip E's first run, and this visit's two); after the VM
handed the cable back, one of three (trip BC late, trip D's two on time). The four late arrivals
were 226, 234, 236.9 and 231.0 ms after the send: on two engines, on power and on battery; this
visit's two with the ignition on for 21 s and for 210 s.

## 71. Timings

`telegrams.ts timing` over the visit's 19 recordings, in time order; all format 3, latency 1 ms.
Milliseconds, min / median / max. "Queued at start" is the output queue when the first echo
read began.

| Step | Echoes | Echo ms | Replies | Reply ms | Short reads | Empty receives | Gap ms | First read ms | Queued at start |
|---|---|---|---|---|---|---|---|---|---|
| `zig-first` | 1 | 268.1 (the drain's end; the bytes came at 236.9) | 1 | 0.0 | 1 | 1 | - | 236.9 | 0 |
| `zig-replug` | 1 | 262.1 (the bytes came at 231.0) | 1 | 0.0 | 1 | 1 | - | 231.0 | 0 |
| `zig-again` | 1 | 1.7 | 1 | 4.0 | 0 | 0 | - | 0.6 | 0 |
| `net-again` | 1 | 1.0 | 1 | 19.0 | 0 | 0 | - | 1.0 | 0 |
| `net-ident` | 1 | 1.6 | 1 | 29.9 | 0 | 0 | - | 0.5 | 0 |
| `zig-ident` | 1 | 1.4 | 1 | 23.0 | 0 | 0 | - | 0.5 | 6 |
| `zig-c`, file 1 (cable jobs) | 0 | - | 0 | - | 0 | 0 | - | - | - |
| `zig-c`, file 2 (cable jobs) | 0 | - | 0 | - | 0 | 0 | - | - | - |
| `zig-c`, file 3 | 2 | 1.1 / 1.2 / 1.3 | 2 | 6.9 / 7.4 / 8.0 | 0 | 0 | - | 1.1 | 0 |
| `zig-c`, file 4 | 6 | 0.7 / 1.4 / 1.7 | 6 | 16.9 / 25.4 / 28.9 | 0 | 0 | 20.2 / 22.6 / 27.3 | 0.5 | 6 |
| `zig-c`, file 5 (`D_PGS`) | 4 | 0.8 / 4.9 / 9.4 | 0 | - | 0 | 4 | 1.1 / 2.4 / 18.9 | 0.8 | 6 |
| `zig-c`, file 6 | 2 | 1.1 / 1.4 / 1.6 | 2 | 4.0 / 6.0 / 8.0 | 0 | 0 | - | 0.6 | 0 |
| `zig-c`, file 7 | 3 | 1.3 / 1.4 / 1.4 | 3 | 7.0 / 10.0 / 28.9 | 0 | 0 | 18.7 | 1.4 | 0 |
| `zig-c`, file 8 | 2 | 1.5 / 1.6 / 1.7 | 2 | 7.9 / 9.4 / 10.9 | 0 | 0 | - | 0.4 | 0 |
| `zig-c`, file 9 | 2 | 1.7 / 1.7 / 1.8 | 2 | 9.0 / 15.5 / 22.1 | 0 | 0 | - | 0.6 | 0 |
| `zig-c`, file 10 | 2 | 1.5 / 1.6 / 1.6 | 2 | 8.1 / 22.0 / 35.9 | 0 | 0 | - | 0.4 | 0 |
| `zig-c`, file 11 | 12 | 1.0 / 1.5 / 1.8 | 12 | 18.0 / 21.4 / 27.0 | 0 | 0 | 21.4 / 24.7 / 27.3 | 0.7 | 0 |
| `mcp-status` (cable jobs) | 0 | - | 0 | - | 0 | 0 | - | - | - |
| `mcp-faults` | 1 | 1.1 | 1 | 8.9 | 0 | 0 | - | 1.1 | 0 |

Outside B's four probes: 38 echoes, the longest 9.4 ms; it is `D_PGS`'s at 9600 baud, whose
format 3 echo time includes the paced write (open point 10). 34 replies, the longest first byte
35.9 ms after its echo. The gaps under 15 ms are all in `D_PGS`'s file, which has no reply:
each follows an empty receive, as trip E's finding 5 says of this column. After a reply the
shortest gap is 18.7 ms. The only empty receives are `D_PGS`'s four, and there is no short read;
the two late probes have one empty receive and one short read each.

## 72. Result

Against the plan's pass criteria, row by row.

| Row | Pass | Seen | |
|---|---|---|---|
| A. `IDENT`, Zig against .NET | `match` under `--exact`; every call, concept and byte the same | `match`; 11 calls a side, all the same | passed |
| A. Session C, outcomes | 20 sent; no error where trip E's Zig run had a result | 20 sent; 19 `ok`, `D_PGS FS_LESEN` IFH-0009 as then | passed |
| A. Session C, sends and line settings | the same as trip E's and trip BC's: 20 sessions, 35 sends, 210 line changes and sends | the same against both | passed |
| A. Line events | only 115200 8N1 under BMW-FAST and 9600 8E1 under KWP2000\* | 27 and 1, nothing else, over all 19 recordings | passed |
| A. Session C, results | equal to the .NET engine's on the same recording, `--exact` | `match 19`, `both_error 1` with the same code and message; all 316 calls the same | passed |
| A. Recording format | every recording `"v":3`, every send with its concept, no `sendfail` | 28 sessions format 3; 42 sends, each with its concept; none | passed |
| A. MCP reads (steps 9, 10) | `bridge_health` with no `WARNING` and no `Note:`; `Engine pin: matches` for the pin; no refusal by the Mac; four readings; `NVE_65`'s table equal to the .NET replay's | all as the row says | passed |
| A. Desktop (window 2) | the same health; the same table; exactly two tool calls in the Mac's audit log | **not run**: window 2 struck before the visit (section 67) | not run |
| A. Refusals, latches | none of the six codes; no latch afterwards; no stray `.latch-*.tmp` | none; none; none | passed |
| A. IFH-0003 | none outside B's probe steps | 0 outside them; 1 each in `zig-first` and `zig-replug` | passed |
| A. Echo time | every echo outside B's probes within 20 ms | 38 echoes, 9.4 ms the longest | passed |
| A. Reply time; gaps | first reply byte within 66 ms of the echo; no gap after a reply under 15 ms | 35.9 ms; 18.7 ms | passed |
| A. Time per run | each `IDENT` within 1 s; session C within 20 s | 412 and 517 ms; 14 s | passed |
| B. The probes | each of the four classified and recorded; any late echo met the four conditions and was handled as decision 5 says | all four recorded; two late, each meeting the four conditions and continued by the script; two on time | met |
| Conduct | ignition time recorded and under 600 s in all; every step typed by Ryan; no step run twice; charger on | 384 s, from the `.at` files; every step his; none twice; charger on by his answer | met |

**Window 1 meets every row it could show.** The hardened default build read the car through
the pinned worktree: the Zig engine's `IDENT` is the .NET engine's call for call, session C's
sends are trip E's and trip BC's and its results the .NET engine's on the same bytes, and the
two reads through the MCP server ran under the pin check, the second check and the Mac's
latch with no refusal. **The Desktop row was not run**, so the real path through Claude
Desktop at the car stays shown at the desk only (section 66, step 10). The verdict on the trip
as a whole is Ryan's.

**Ryan, 2026-12-13, asked for his verdict after the session's summary of this section: "its
fine".** Trip F stands on window 1; the Desktop row stays not run.

The hardening table of the plan, the rows with a step at the car:

| PR, item | Seen |
|---|---|
| #91, the line allow-list | only the two declared settings in 28 line events over 23 sessions, `D_PGS`'s 9600 8E1 among them; no `refused`; 20 jobs sent |
| #91, finding 7 (pre-flight verdicts from the file at the car) | fresh data folders at both MCP steps; no `job_would_latch` |
| #92, A1 and A2; #90 (groups) | `D_MOTOR`, `D_PGS`, `D_KBM` resolved and ran as on trip E; no `sgbd_unreadable`, no `job_not_allowed`; `D_PGS FS_LESEN` `both_error` with the .NET replay, same code and message |
| #94, B1 and B2 (`stateDir`) | `check`: both engines `ready` on the owner's state folder; the MCP calls not refused |
| #94, B3 and B4 (the Mac's latch) | `after`: no latch |
| #94, B5 (the engine pin) | `Engine pin: matches (commit c857bcf…)` at both MCP steps, `EDIABASD_PATH` unset; the engine started |
| #95, C1 (the sent log, format 3) | every recording format 3, every send with its concept, no `sendfail` |
| #95, C2 to C5 (`sent`, the second check) | the Mac did not refuse the engine; no `telegram_not_allowed`, no `telegram_check_unavailable`, on a record with no frame (`mcp-status`) and on `NVE_65`'s frames (`mcp-faults`); no latch |
| #93, D2 (the latch folder's write test) | every Zig open happened; no `.latch-*.tmp` left |
| #87 (the .NET finalizer) | the .NET steps ran |
| #83 (the Zig engine as the default) | `Engine: ediabasd-zig 0.15.0, libkline 0.1.0`; no `Note:`, no `WARNING` |

Findings:

1. **The late first echo came both times it was looked for, and the recorder caught how.**
   Two USB attaches, two late first exchanges, both on the Zig engine, each with echo and reply
   delivered together in one `read()` about 230 ms after the send and nothing queued or
   readable before (section 70). Of the spike's five causes that is the first one's
   observation; the third and fifth are answered no, the second was not seen (though not
   excluded as a part), and the car's part of the fourth is out. After a plug-in into the Mac
   it is now three late in three.
2. **The Zig engine's handling at the car is as the spike and R2 said**: 9007 IFH-0003, no
   retry, no latch, the next read fine. The message says the right thing for this case ("The
   first read after the cable is plugged in can fail this way with everything in order").
3. **`desktop-ready` counts processes the real Desktop does not have one of** (section 67). A
   fix is a change to the script, for a later visit; it was not rehearsed against the real
   application, which is how it got to the day of the trip.
4. **Claude Desktop was open on the day, and came back once after being quit.** `check` would
   have refused at the car (it names the trip worktree's server). The plan's "Claude Desktop
   quit" was caught by a look from the desk, not by a step.
5. **The time the USB end went in at the car was not noted**, and the port was typed in other
   words at the car than at the desk (the same port, by Ryan's word afterwards). `check` could
   ask for the first and offer the second.
6. **Window 1 took 384 s, 59 s over its plan**, all of it between steps. The margin held.
7. **Task 6's step 5 needs a `DOTNET_ROOT` wrapper since plan 7** (section 69).

What stays open:

- **What in the Mac's receive path holds the first delivery after an attach**, and whether
  anything should be done about it beyond failing the job. Decision 4 (no longer echo wait, no
  retry, no settle step) stands until Ryan says otherwise; the evidence for that decision is
  now sections 70 and 71.
- **Claude Desktop at the car on the Zig engine** (the row not run).
- Everything under "What stays open afterwards" in the plan but its third item, which this
  visit answered in part: a late echo was caught in the act, twice.
- Desktop's `bimmer-bridge` entry was put back on the main checkout's server after the visit (by the
  session, on Ryan's word; the file before it kept as a backup beside it). Desktop loads it at its
  next start.

## 73. Vehicle order from the car (plan 8, task 18)

2026-12-13, about 19:21, in a normal session of the owner's in Claude Desktop, after trip F and
apart from it: the main checkout's server (0.15.0, started 19:19:32, so with the key below
loaded), the native backend on `ediabasd-zig 0.15.0`, the engine pin matching `c857bcf`, job
policy 8 on both sides. `vehicleOrder.ecu` had been set to `CAS` in `config.local.json` the
same evening. Charger on the car. Ryan typed each prompt and pasted the answers into a Claude
Code session, which read them and the engine's audit log; it called nothing.

| Step | Expected | Seen |
|---|---|---|
| `bridge_health`, ignition off | no `WARNING`, cable `free` | as expected; no latch |
| 1. `ediabas_vehicle_status` | as always | ignition 1, the cable's four readings, the voltage source `OKAY`; no error |
| 2. `ediabas_job` `CAS` `C_FA_LESEN` | the answer ends with `Vehicle order stored: …` | job status `OKAY`, `SPEICHER_STATUS=BELEGT`, 1041 ms; **`Vehicle order stored:`** the series, the type and 59 option codes. The audit log: `CAS C_FA_LESEN`, then one `FA FA_STREAM2STRUCT` (237 ms, the offline decoder). `vehicle-order.json` written in the data folder, mode 0600 |
| 3. `ediabas_module_check` | the vehicle order line names the car as the source; the expected list as with the copied file; no latch | **`Vehicle order read from the car (CAS C_FA_LESEN) 2026-12-13 19:21:15`**: 59 option codes, 3 of them mapped. 43 modules expected: 40 answering, 3 not read in the sweep it checked (one started at 19:09 the same evening, before the key was loaded). Each of the five option checks: in the vehicle order, the car named as its source. The list was not set beside a copied-file run again; the desk check (task 17) had the decoded options equal to the copied file's |
| `bridge_health` after | no latch | no `WARNING`, no latch; cable `free`, latency 1 ms |

**Stored: yes. Backend: native, the Zig engine.** No refusal: the Mac's policy check and the
engine's took `FA FA_STREAM2STRUCT` with its byte argument under policy 8, and the second check
passed `CAS`'s frames. The raw stream is in the tool's answer, as for any job; it is not in
the stored file and not here.

One thing for the late first echo (section 70), an observation and one sample: the cable had
been plugged into the Mac minutes before, and the first read that sent a frame after it
(`NVE_65`, the voltage source, 475 ms) was **on time**. Unlike trip F's two probes it was not
the first open after the plug-in: `ediabas_vehicle_status` opens the cable for its own jobs
first (`UTILITY`, `TMODE`), which send nothing. Trip D's `nat-warm` was the same shape and also
on time (spike, section 1.2). So after a plug-in into the Mac: late three times of three when
the first open sent a frame, on time once of once when an open that sent nothing came first.
The owner's config has no `recordDir`, so there is no recording of this one.

