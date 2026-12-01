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
