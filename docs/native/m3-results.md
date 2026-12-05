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

This file has two parts: sections 1 to 5 are this comparison; sections 6 to 10,
[part 2](#part-2-the-parity-harness), are the parity harness (2026-12-05).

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
