# `ediabasd` stdio — the engine's contract

The contract between the engine, `ediabasd`, and the MCP server (`server/`) that starts it. Both
sides are built against this file. Change it here first. The MCP tools built on it are
[tools.md](tools.md). <a id="get-health-additions"></a>The watch agent in the Windows VM, which has no EDIABAS path, has its own
HTTP contract: [watch/agent/api.md](../watch/agent/api.md) (the VM's `/health` fields, `remoteShells`
among them, are there).

The request and response lines, the methods and `health` are under
[`ediabasd` stdio](#ediabasd-stdio-native-engine); what each method's `result` holds is under
[Results](#results); the job policy, the approvals and the telegram rule the engine enforces come
first.

## Error codes

An error response is `{"id", "ok": false, "error": {"code", "message", "details"}}`. `details` is
`null` when there are none:

```json
{ "id": 7, "ok": false, "error": { "code": "job_not_allowed", "message": "…", "details": { "ecu": "NVE_65", "job": "FS_LOESCHEN", "rule": "deny.substring:LOESCH" } } }
```

| `code` | When | `details` |
|---|---|---|
| `bad_request` | a line that is not a request, a missing or malformed parameter, or an unknown one | `{ "parameter": "…" }` or `null` |
| `job_not_allowed` | the job policy refused the ECU/job/args | `{ ecu, job, rule }` |
| `job_needs_review` | a job allowed by the `STATUS_` pattern has a description that fails the screen, or has no description; or it is called with `args` and the description of its arguments fails the screen or is missing; or it has a pinned approval and its description has changed, is empty or could not be read (see "Approvals") | `{ ecu, job, description, matched: ["start"] }` (`matched` is `[]` when the description is empty or only labels, and for a pinned approval that no longer holds; see "Description screen"). For the argument screen `description` holds the argument text |
| `ecu_not_found` | no `.prg` or `.grp` of that name in the Ecu folder | `{ ecu }` |
| `table_not_found` | `describeFile` was asked for a table the SGBD file does not have | `{ ecu, job }` (`job` holds the table name) |
| `sgbd_unreadable` | `describeFile`: the name is a group file (reason `group_file`), or the file is not an SGBD of the known layout, too large, or cannot be read, or a `.prg` whose header says it is a group file (Zig engine) | `{ ecu, reason }` |
| `job_not_found` | `describe` was asked for a job the SGBD does not have. A run of a job the SGBD lacks gives `ediabas_error`. Message: "{ECU} has no job {JOB}." | `{ ecu, job }` |
| `cable_in_use` | another session holds the cable's lock, another process of this user has the device open, or the engine could not check which programs have it open. No override | `{ processes: [ { name, pid } ] }` when it can name them |
| `cable_not_found` | no K+DCAN cable was found (libkline's `no_device`, 9001), or EDIABAS error 28 (`IFH-0018`) | `{ errorCode, errorText }` |
| `ediabas_error` | EDIABAS reported an error for the job; or the job finished but its results could not be read (message "The job finished but its results could not be read.", with whatever EDIABAS reported in `details` and `resultsUnread: true` there) | `{ errorCode: 19, errorText: "IFH-0009: …" }`; plus `resultsUnread: true` only in the unread-results case |
| `ediabas_unavailable` | an earlier job in this process did not stop after the break, so no job starts until the process is replaced; or, with reason `no_interpreter`, a Zig engine built before it could run jobs | `{ reason }` |
| `not_run` | the engine did not start the job, or stopped it: the request's budget ran out, an earlier job did not stop after the break, or the request was abandoned. The message says which | `null` |
| `job_timeout` | the job was still busy at its timeout; it was broken off | `{ timeoutSeconds }` |

The codes only this engine gives (`cable_unsupported`, `cable_permission`, `frame_refused`,
`needs_car`, `variant_changed`, and `telegram_check_unavailable` with reason `gate_mismatch`) are
under "Errors only the native engine gives" below. What the Mac makes of each code:
[tools.md](tools.md#errors).

## Job policy
`policy/policy.json` is the single source. The Zig engine (and the .NET reference) embed it at
build time; the Mac server reads the same file. The three parsers (`server/src/policy.ts`,
`reference/engine/Core/JobPolicy.cs`, `ediabasd/src/policy.zig`) evaluate it the same way
and all run `policy/cases/policy-cases.json`. They also load it the same way: a file with an unknown or duplicate key, a `version` below 1, an
empty name, no `descriptionScreen.terms`, or a missing or bad `descriptionScreen.ignore` (it must
be a list of non-empty lower-case strings, none listed twice; it may be empty) is invalid. So is
a file with no `deny.ecuJobs` object, or where an allow name, a deny substring or token, a
restricted ECU key or one of its job names, or a `deny.ecuJobs` key or one of its job names, is
not upper-case; an `allow.patterns` entry has a backslash or a non-ASCII character;
`version`, `maxArgLength` or an `allow.byteArgs` length is not written as a plain integer
(`3.0` and `3e0` are refused); or any text has a lone surrogate. `allow.byteArgs` (version 8)
is optional, `{ "ECU": { "JOB": length } }`; a file without it means no job takes a byte
argument, and `{}` means the same. The file is invalid if `allow.byteArgs` is not an object, an
ECU in it is not a key of `allow.restrictedEcus` or has no jobs (`{}`), a job in it is not in
that ECU's `allow.restrictedEcus` list, a name in it is not upper-case, or a length is not an
integer from 1 to 1024. An optional `revision` (version 6) is a string of 1 to 300 characters that says what the last changes to the file were; it never affects a verdict. The Mac prints it in `bridge_health` after the `Job policy:` line as `Policy revision: …`, from its own copy of the file (the hashes on that line show the engine's copy is the same file). Deny entries are compared as written. The engine then refuses every job
(`job_not_allowed`, rule `policy_unavailable`) and the Mac every `ediabas_*` tool. All three
run `policy/cases/policy-parse-cases.json`, which lists policy texts each side must accept or refuse.

Evaluation, in this order. The first rule that decides wins; `rule` is the string returned.

1. **Shape.** `ecu` must fully match `namePattern`, else `shape.ecu`. `job` likewise, else
   `shape.job`. "Fully match" means the whole string: a trailing newline does not pass.
   For the ECU and job named in `allow.byteArgs` (looked up with both names upper-cased, as the
   exact pair: never by the ECU alone), `args`, when present, may be up to that many
   characters, each of which is one Windows-1252 byte from `0x01` to `0xFF`: U+0001 to U+007F,
   U+00A0 to U+00FF, the 27 characters Windows-1252 puts at `0x80` to `0x9F` (`€` and so on),
   and U+0081, U+008D, U+008F, U+0090 and U+009D for its five unassigned bytes; else
   `shape.args`. (U+0080 is not one of them: byte `0x80` decodes to `€`.) For every other job
   `args`, when present, must be at most `maxArgLength` characters, each in U+0020..U+007E,
   else `shape.args`. `results`, when present, is held to that same printable-ASCII rule for
   every job, the byte-argument job included, else `shape.results`. Lengths count characters
   (every allowed character is one UTF-16 unit and one code point; the Zig engine, which gets
   the text as UTF-8, refuses text that is not valid UTF-8 as `shape.args`).
2. Upper-case `ecu` and `job` (invariant culture). Everything below uses the upper-cased names.
3. **Deny.** For each entry of `deny.substrings`, in file order: if `job` contains it →
   `deny.substring:<entry>`. Then split `job` on `_`, dropping empty tokens; for each entry of
   `deny.tokens`, in file order: if it equals a token → `deny.token:<entry>`. Then, if `ecu` is
   a key of `deny.ecuJobs` and `job` is in its list → `deny.ecuJob`.
4. **Restricted ECU.** If `ecu` is a key of `allow.restrictedEcus`: allowed with `allow.ecu`
   if `job` is in that ECU's list, else `ecu_restricted`. Nothing else applies to that ECU.
5. `job` in `allow.globalExact` → `allow.global`.
6. `job` fully matches one of `allow.patterns` → `allow.pattern`, and the verdict is marked
   `screen: true`.
7. Otherwise `default_deny`.

The file is at `version` 8. Version 8 adds the optional `allow.byteArgs` and makes `FA` a
restricted ECU: the `_` info jobs and `INFO`, plus `FA_STREAM2STRUCT`, BMW's offline decoder of
a vehicle-order stream (`CAS` `C_FA_LESEN` reads the stream), which takes the stream as a byte
argument of up to 400 characters (`"byteArgs": { "FA": { "FA_STREAM2STRUCT": 400 } }`). It
sends nothing to the car; the frame gate judges it like any job if it ever did. Every other job
keeps the printable-ASCII rule. Version 7 (0.14.0) changes no shape: it adds `deny.ecuJobs` entries
for the CAS jobs that would latch the gate (`$31`, `$30`) or return key material, on every CAS
name, and `NVE_65` `STATUS_PAIRING` ([safety.md](safety.md#policy-version-7-the-cas-jobs-refused-and-why-0140)).
Version 6 adds the optional `revision`. The Mac also reads `policy/deny-reasons.json` (Mac only,
`{ "comment", "reasons": { "ECU:JOB" or "*:JOB": "text" } }`) to print why a `deny.ecuJob`
refusal was made; the engine never reads it, it decides nothing, and a file of the wrong shape
gives no reasons without stopping the policy from loading. Version 5 adds `deny.ecuJobs` (required, may be `{}`): jobs refused
under one ECU name only, because their names pass (all are `STATUS_` jobs, most with
descriptions that say they read) but the SGBD sends a write service: `$2E`/`$3B` write data,
`$14` clear fault memory, or a non-default session followed by a `$3B` of code and a routine
(`DSC_E65`). The key is the name as the caller gives it, so each SGBD is listed together with
every group (`.grp`) that can resolve to it: EDIABAS runs a group name as the variant it
identifies (`D_DSC` runs `DSC_E65`). The Zig engine applies `deny.ecuJobs` and restricted ECUs to the variant a group resolves to, before the job runs, and answers `job_not_allowed`; the .NET reference judges the requested name only. `tools/sgbd-sweep.ts` finds both by reading the SGBD and
group files ([policy/README.md](../policy/README.md)); its 2026-11-24 run over the owner's 1,251
SGBDs and 353 groups gave 18 jobs on 13 SGBDs, reachable through 13 groups. It also lists 11
jobs on the E61's own modules that actuate rather than read (`$30` with no report-current-state
byte in either layout, the `PGS_65_2` self-test and antenna test, and a non-default session in
`GS19B` `STATUS_RAUS`), and the five `$31` routine jobs of each `ALBV60B`/`ALBV60F` backrest
module, whose bytes cannot show they only read (`31 25` to `31 2A`, two tagged "Standard
Codierjob", one reading motor current), with their groups; a reviewed exact telegram can bring one back once the
telegram gate exists ([spikes/2026-11-24-write-gate.md](history/spikes/2026-11-24-write-gate.md)). Version 2 added `descriptionScreen.ignore`, which a version 1 file
does not have (so this build refuses it). Version 4 makes `E65`, `E70`, `E89X`, `F01` and `R56`
(the chassis SGBDs present in the owner's Ecu folder) restricted ECUs with the same list as `E60`,
and adds the screen terms `schaltet`, `einschalt`, `ausschalt`, `umschalt`, `ausloes`, `auslös`,
`trigger`, `oeffnen` and `öffnen`; a job whose description now matches becomes `job_needs_review`
(none of the recorded describe fixtures changes verdict). Version 3:
- makes `E60` a restricted ECU like `TMODE` and `UTILITY`: only `INFO`, `IDENT_FUNKTIONAL`,
  `FS_LESEN_FUNKTIONAL` (whole-car ident and fault reads, KWP $1A and $18; removed from every
  chassis SGBD in 0.9.1, still version 5, see [safety.md](safety.md#the-job-policy-in-plain-words)) and the `_` info jobs;
- allows `C_FA_LESEN` (vehicle order, KWP $22) by name on every ECU that is not restricted;
- changes the screen term `programm` to `program` and adds `einstell`, `verstell`, `aender`,
  `änder` and `adjust`. `steuer` and `control` are deliberately not terms: they match
  "Steuergerät" and "control unit". More `STATUS_` jobs need review than under version 2.

The engine's `health` reports its policy as `policyVersion` and `policySha256`; the Mac refuses
every `ediabas_*` call when the hash differs from its own file's (`policy_mismatch`).

**Description screen (engine).** For a verdict with `screen: true`, the engine reads the
job's description (`_JOBCOMMENTS`) and refuses with `job_needs_review` if:
- the description is empty or whitespace; or
- after every case-insensitive occurrence of a `descriptionScreen.ignore` entry is replaced by
  one space (a space, so that removing it cannot join the text around it into a term), it
  contains, case-insensitively, any entry of `descriptionScreen.terms`. `matched` lists the
  terms found in that text; or
- nothing else is left: once every whitespace-separated word that contains an ignore entry is
  set aside, no letter or digit remains (a description that is only `Jobbeschreibung:` is as
  good as none). `matched` is then `[]`.

The ignore entries are labels seen in real descriptions that only look like a term:
`beschreibung` (from `Jobbeschreibung:`, which starts every CAS description and contains
`schreib`) and `umsetzer` (`AD-Umsetzers`, an A/D converter, contains `setz`). Nothing broader
is ignored: `EEPROM beschreiben` still fails on `schreib`, `Zaehler zuruecksetzen` on `setz`, and
`Beschreibungschreiben` on `schreib`. A job pinned in the engine config's `reviewedJobs` skips
this screen while its description is unchanged, never the name rules or the argument screen
(see "Approvals").

**Argument screen (engine).** A job allowed only by the pattern and called with non-empty
`args` gets one more call after its description passed (or its pin matched): `_ARGUMENTS` for
that job. An approval does not skip it. Every `ARG` name and `ARGCOMMENT` goes through the same
screen. It fails with `job_needs_review` and one of these messages (the engine's messages say
"the agent config", words carried over from the VM agent it was ported from; the config they mean
is the engine's `config.json`):
- "The argument description of {JOB} mentions: {terms}. The user can approve it in the agent config."
- "{JOB} takes arguments but they are not described, so the call cannot be shown to be a read.
  The user can approve it in the agent config." (an EDIABAS error on `_ARGUMENTS`, or no rows)

`details.description` then holds the argument text. Call order: `_JOBCOMMENTS`, `_ARGUMENTS`,
the job.

## Approvals (`reviewedJobs`)
`reviewedJobs` in the engine's config (`config.json`) holds the owner's approvals of single jobs that the description
screen refuses. One entry form: `"ECU:JOB@hhhhhhhhhhhh"` (12 lower-case hex digits) approves
the job only while its description is unchanged.

ECU and JOB are matched exactly, upper case, with the ECU name as it is asked for. With several
pins for one job any matching one approves. An unpinned `"ECU:JOB"` entry (0.4.0 and before)
approves nothing since 0.5.0; neither does an entry of any other shape, or one whose ECU or JOB
is not upper case (it can never match). None of these stops the engine; all count as `ignored` in
`health`, and `bridge_health` says how many and that `ediabas_describe` prints the pinned entry
for each.
An approval only ever applies to a job the policy allows by the `STATUS_` pattern.

The hash is the first 12 hex digits (lower case) of the SHA-256 of the UTF-8 bytes of the
description, trimmed: every value of the `_JOBCOMMENTS` sets, one per line, joined by `\n`.
`describe` with `job` returns it as `descriptionHash`.

For a pinned job the engine reads `_JOBCOMMENTS`; a matching pin takes the place of the
description screen only. A call with arguments then goes through the argument screen as for any
screened job (`_ARGUMENTS`, then the job); a call without arguments runs the job. A pin that no
longer holds is `job_needs_review`:
(These texts are the engine's own words: "the agent config" in them means the engine's
`config.json`, where `reviewedJobs` is; the code keeps the older name.)
- "The description of {JOB} has changed since it was approved (now {hash}). The user can approve
  it again in the agent config."
- "{JOB} has no description now, so its approval cannot be checked. The user can approve it again
  in the agent config."

A description that cannot be read keeps its own failure, as for an unpinned job: an EDIABAS error
there (often a module that does not answer, e.g. IFH-0009) is `ediabas_error`, and the job is not
run.

**No restart.** Before every request, `health` included, the engine re-reads `reviewedJobs`, and
nothing else, from its config. A file that is missing, unreadable or not a valid config keeps the
previous list, and `health`'s `approvalsProblem` says why (`bridge_health` warns with it); a later
good read is picked up.

## Telegram rule

The job policy decides by name; the telegram rule decides by the bytes. `policy/telegrams.json`
is the single source, version 2. `gate/src/rule.zig` implements it and libkline builds it in as
the frame gate, which judges every frame before it is written to the cable; it runs
`policy/cases/telegram-cases.json`, and so does the .NET reference's port (`reference/engine/Core`). The Mac server
carries a TypeScript port (`server/src/telegramRule.ts`), tested against the same cases, for its
pre-flight: before it sends a job it judges the requests in the job's code (read with
`describeFile` and `code: true`) and refuses one the gate would refuse
(`job_would_latch`, nothing sent), and its second check judges each frame the engine reports
sending. A telegram is judged with the protocol (concept) last set for the interface:

1. **Concept.** None set → refused (`no_concept`). BMW-FAST `0x010F` and D-CAN `0x0110` use
   BMW-FAST framing; KWP2000\* `0x010D` its own; KWP2000 BMW `0x010C` → refused
   (`unknown_concept`): the interface sends telegrams of its own under it; DS2 `0x0006` →
   refused (`ds2`; DS2 commands are manufacturer-specific, so version 2 allows none); any
   other → refused (`unknown_concept`).
2. **Frame.** Byte 0's top two bits must be `10` (physical) or `11` (functional), byte 2 (the
   source) must be `F1` (the tester). BMW-FAST framing: the data length is byte 0's low six
   bits; if those are 0, it is byte 3; if that is 0 too, bytes 4–5 (big-endian). KWP2000\*:
   the length is always byte 3. The data starts after the length; the frame must end with the
   data or with one more (checksum) byte. Zero length or anything else → `malformed`.
3. **Adapter.** Target and source both `F1` (the cable itself): allowed only when the first
   data byte is in `adapterReads` (`FA`, `FD`, `FE`), else `adapter`.
4. **Read services.** The first data byte (the service) in `readServices` (`$12 $13 $17 $18
   $19 $1A $21 $22 $23 $3E`) → allowed. `$10` is allowed only as exactly `10 81` (the default
   session).
5. **Exact.** Otherwise allowed only when an `exact` entry has the frame's target address
   (byte 1) and exactly its data bytes (checksum excluded). Each entry is a reviewed telegram,
   for example `57` / `30 91 01 01` for `NVE_65` `STATUS_BORDNETZSPANNUNG`. The addressing
   mode (physical or functional, byte 0) is not part of the match.
6. Anything else → `service`.
7. **Both framings.** A frame allowed by steps 3–5 is read once more with the other framing
   (BMW-FAST ↔ KWP2000\*). If the frame is at least as long as that reading's header and data
   (it need not end there) and steps 3–6 would refuse it, the frame is refused (`ambiguous`).
   A real read seldom parses both ways (a crafted one does, for example `A3 12 F1 22 2E …`:
   `$22` to BMW-FAST, `$2E` to KWP2000\*), so this costs real reads nothing. It means a wrong
   idea of the concept, in the gate or a later check, cannot turn an allowed read into a
   write in a frame that both framings can read. A frame whose other reading gives no data
   (length 0), or that is shorter than that reading's header and data, is not read the other
   way, so this step does not cover it.

`$30` and `$31` are never allowed by service: BMW SGBDs use them for both reads and
actuation, and do not agree on where the "report current state" byte goes. Adding an `exact`
entry is the owner's decision, made with a case, like a policy change.


## Results

What each method answers in `result`, method by method.

### `ecus`
`params` `{ "filter"? }`. File listing of the Ecu folder; sends nothing. `filter` is a case-insensitive
substring of the name, optional.

```json
{ "ecuPath": "/Users/<you>/ediabas/Ecu", "count": 2, "truncated": false,
  "files": [ { "name": "NVE_65", "type": "prg" }, { "name": "D_MOTOR", "type": "grp" } ] }
```
Sorted by name. At most 5000 entries; `truncated` says whether more matched.

### `describe`
`params` `{ "ecu", "job"?, "filter"?, "comments"?: bool }`. The job list or one job as the SGBD's
own `_JOBS`, `_JOBCOMMENTS`, `_ARGUMENTS` and `_RESULTS` give them; the engine sends nothing for it
("Describe never touches the cable", below). A group file is described through the variant the
group last resolved to at the car (`needs_car` until it has).

Without `job`: the job list. `comments` defaults to `true`; `filter` narrows by name substring.
```json
{ "ecu": "NVE_65", "variant": "NVE_65", "jobCount": 2,
  "jobs": [
    { "name": "FS_LESEN", "comment": "Fehlerspeicher lesen",
      "verdict": { "allowed": true, "rule": "allow.global", "review": "not_required" } },
    { "name": "STEUERN_X", "comment": "…",
      "verdict": { "allowed": false, "rule": "deny.substring:STEUER", "review": "not_required" } } ],
  "durationMs": 412, "commentsCutOff": null }
```
`commentsCutOff` is always `null`: the engine reads every description from the file, so none is
cut off (the key stays for the clients that read it).
`review` is `not_required` (no screen applies), `passed`, `needs_review`, `reviewed` (a pinned
`reviewedJobs` entry that matches the description), or `not_checked`
(`comments: false`). A pin that does not match gives `needs_review`; a pin with
`comments: false` gives `not_checked`. Describe gives the same answer a run would. `comment` is `null` when not fetched or
absent. A job is runnable only when `allowed` is true and `review` is `not_required`,
`passed` or `reviewed`.

With `job` — one job. The job name passes shape rules only; describing a denied job is allowed.
```json
{ "ecu": "NVE_65", "variant": "NVE_65", "job": "FS_LESEN", "comment": "…",
  "descriptionHash": "3f1c0a9b2d4e",
  "verdict": { "allowed": true, "rule": "allow.global", "review": "not_required" },
  "arguments": [ { "name": "…", "type": "…", "comment": "…" } ],
  "results": [ { "name": "F_ORT_NR", "type": "long", "comment": "…" } ],
  "durationMs": 95 }
```
`descriptionHash` is the hash a pinned approval holds (see "Approvals"); `null` when the
description is empty or could not be read.

### `describeFile`
`params` `{ "ecu", "job"?, "table"?, "filter"?, "code"?: bool, "detail"?: bool }` (`code` and `detail`
are JSON booleans). The engine reads the SGBD file (`<ecu>.prg` in the Ecu folder) itself and
answers as `describe` would: nothing is sent, and neither the cable nor the car is needed. The
policy still decides: the list needs `_JOBS` allowed on that name, one job `_JOBCOMMENTS`, a table
`_TABLE`.

Why: describing through EDIABAS ran the SGBD's `INITIALISIERUNG` first, which sends telegrams,
and on the E61 one such run latched the old gate (desk, 2026-11-29). From the file there are no
telegrams. The Mac's `ediabas_describe` uses this method by default; `fromFile: false` asks `describe`.

- Without `job` or `table`: the job list, every description read (`commentsCutOff` is always
  `null`), `filter` on the job name. The verdicts are the ones a run gives, pinned approvals
  included: on 2026-11-29 every description, argument and result in the recorded describe
  fixtures (`NVE_65`, `KGM_60`, `TMODE`, 72 in all) read the same from the file, hashes too.
  ```json
  { "ecu": "N62_TUE", "variant": "N62_TUE", "file": "N62_TUE.prg", "source": "file",
    "info": { "ECU": "ME9.2.2 TUE fuer NG-Motoren", "REVISION": "5.003", "…": "…" },
    "jobCount": 240, "jobs": [ { "name": "…", "comment": "…", "verdict": { … } } ],
    "tables": [ "KONZEPT_TABELLE", "…" ], "durationMs": 40, "commentsCutOff": null }
  ```
- With `job`: as `describe` with `job`, plus `file` and `source`.
- `code: true` (default false; with the list or one job, not a table): each job also carries
  `code`, the base64 of its decoded code bytes (the list: only the jobs in the answer; else
  `null`). A full list with code can be a few MB (`N62_TUE`: about 1.3 MB of code). `code` with
  `table` is `bad_request`. The Mac reads one job with `code: true` before it sends that job (the
  pre-flight telegram check, [safety.md](safety.md#the-pre-flight-telegram-check)) and keeps the
  code's verdict and the job's result descriptions (for value meanings) in
  `<dataDir>/preflight-cache.json`, so each `ECU:JOB` is read once per engine version, and again
  whenever the SGBD file it was read from changes.
- `detail: true` (an engine from before it answers `bad_request` for the unknown key) (default
  false; the job list only): each listed job also carries `arguments` and
  `results`, as `?job=` gives them (`[ { name, type, comment } ]`); without `detail` both are
  left out of the JSON. `detail` with `job` or `table` is `bad_request`.
- With `table`: that table, the rows where any cell contains `filter` (case-insensitive), at most
  500. `rowCount` counts the table's rows, `matched` those that matched, `truncated` says
  whether more matched than were returned.
  ```json
  { "ecu": "N62_TUE", "file": "N62_TUE.prg", "source": "file", "table": "FORTTEXTE",
    "columns": [ "ORT", "ORTTEXT" ], "rowCount": 316, "matched": 1,
    "rows": [ [ "0x2DED", "CDKPMRUHV - Powermanagement, Ruhestromüberwachung" ] ],
    "truncated": false, "durationMs": 41 }
  ```
- `job` and `table` together are `bad_request`. A group file (`.grp`) is `sgbd_unreadable`
  with reason `group_file`: the car decides which SGBD a group stands for. A file that
  is not an SGBD of this layout, is larger than 32 MB or cannot be read is `sgbd_unreadable`
  with the reason; an unknown table `table_not_found` (details `{ ecu, job }` holding
  the table name); an unknown job `job_not_found`; no file `ecu_not_found`.

The file layout (`ediabasd/src/sgbd.zig`; the reference's `reference/engine/Core/SgbdFile.cs`): `@EDIABAS OBJECT` at the start, a plain
header up to `0xA0` and every later byte XOR `0xF7`. At `0x88` the offset of the job table (a
plain int32 count, then 0x44-byte entries: the name in 0x40 bytes, the code's offset); at
`0x90` the info section (a plain int32 length, then Windows-1252 text, one `KEY:value` a line:
the file's own lines, then `JOBNAME:`, `JOBCOMMENT:`, `ARG:`/`ARGTYPE:`/`ARGCOMMENT:`,
`RESULT:`/`RESULTTYPE:`/`RESULTCOMMENT:`; a negative offset there means the file has no info
section, and its jobs have no descriptions); at `0x84` the table index (an int32 count, XORed,
then 0x50-byte entries: name, cell offset, unused, columns, rows; the cells are NUL-terminated
strings, column names first). Empty comment lines are dropped, as EDIABAS drops empty values
of `_JOBCOMMENTS`. Checked on 2026-11-29 against seven of the E61's files, a group file among
them.

### `job`
`params` `{ "ecu": "NVE_65", "job": "FS_LESEN", "args": "", "results": "", "timeoutSeconds": 30 }`.
`args`, `results` and `timeoutSeconds` are optional. `timeoutSeconds` defaults to the config's
`jobTimeoutSeconds` and is clamped to `maxJobTimeoutSeconds` (at most 60: the engine refuses a
config above it).

`result`:
```json
{ "ecu": "NVE_65", "job": "FS_LESEN", "variant": "NVE_65", "jobStatus": "OKAY",
  "systemResults": { "VARIANTE": "NVE_65", "SAETZE": 1 },
  "sets": [ { "F_ORT_NR": 42834, "F_ORT_TEXT": "…" } ],
  "durationMs": 812 }
```
- `ecu` and `job` are the upper-cased request names. `variant` is the system result
  `VARIANTE` (the SGBD a group name resolved to), else `null`.
- `systemResults` is result set 0. `sets` are sets 1..n in order.
- `jobStatus` is the `JOB_STATUS` result of the first set that has one, else `null`.
- Values: text formats as strings; char, byte, integer, word, long, dword and real as JSON
  numbers; binary as an upper-case hex string with no separators. A result that cannot be read
  is `null`.
- A job that ran but reports `JOB_STATUS` other than `OKAY` is still `ok: true`.

### `jobs`
`params` `{ "items": [ { "ecu", "job", "args"?, "results"? } ], "timeoutSeconds"?: 30, "startWithinSeconds"?: 20 }`,
1 to 20 items. `timeoutSeconds` is per item. An item gets `not_run` (with `details: null` and a
message saying why) when it was not started, or was stopped, because:
- the request's `maxJobTimeoutSeconds` budget ran out;
- an earlier item's job did not stop after the break (see "A job that does not stop", below);
- the request had run for its `startWithinSeconds` (below).

`startWithinSeconds` (optional; absent or `null` is no limit; else a whole number of seconds, at
least 1, read as `timeoutSeconds` is) bounds when an item may start: once the request has run that
long, each item not yet started is `not_run` with the message `The request reached its 20 s start
limit before this job started.` A job already running is not cut by it: its `timeoutSeconds` and
the request's `maxJobTimeoutSeconds` apply as before. The limit is checked once per item, when
the engine turns to it and before its policy verdict: an item let through then runs its
description screen, a group's resolution at the car and the job under its own `timeoutSeconds`,
and those may begin after the limit has passed. Only the Zig engine has it; the .NET
reference refuses it as an unknown property, and on `job` it is an unknown property in both.

`result`:
```json
{ "items": [
    { "ok": true,  "result": { "ecu": "…", "job": "…", "variant": "…", "jobStatus": "OKAY", "systemResults": {}, "sets": [], "durationMs": 300 }, "error": null },
    { "ok": false, "result": null, "error": { "code": "job_not_allowed", "message": "…", "details": { } } } ],
  "durationMs": 1290 }
```
Items come back in request order. Each item is policy-checked and screened on its own; one
failure does not stop the rest. Per-item error codes: `job_not_allowed`, `job_needs_review`,
`ecu_not_found`, `job_not_found`, `cable_not_found`, `ediabas_error`, `job_timeout`, `not_run`. Whole-request failures
(`bad_request`, `cable_in_use`, `ediabas_unavailable`, `frame_refused`) are the response's `error`.

The Mac's `ediabas_vehicle_status` is two `jobs` requests: `UTILITY STATUS_ZUENDUNG`,
`UTILITY STATUS_UBATT`, `TMODE LESE_SPANNUNG_KL30` and `TMODE LESE_SPANNUNG_KL15`, then each
`voltageSources` entry from the Mac's settings ([tools.md](tools.md)). The engine has no
vehicle-status method of its own.

## `ediabasd` stdio (native engine)

Two engines answer these lines, and `health`'s `engine` says which: `ediabasd-zig` is
`ediabasd/`, the engine the bridge ships and starts; `ediabasd-net` is `reference/engine/ediabasd-net`, the
reference it was ported from, which runs the service in `reference/engine/Core` on EdiabasLib and the cable
layer `libkline` and is never installed. `ediabasd-zig` is a port of that engine to Zig, which reads SGBD files itself and calls libkline as a
Zig module. Both are called `ediabasd`, take the same command line and config, and share the
state directory. Where they differ is under "The Zig engine" below. Neither has a listener: the
MCP server starts the `ediabasd` its `ediabasdPath` names, as `ediabasd serve`, as a child
process (by default the Zig engine: the one beside the launcher in an installed bridge, which
sets `EDIABASD_PATH`, else `ediabasd/zig-out/bin/ediabasd` in a checkout; `reference/engine/ediabasd-net` is
the reference, which `reference/reference-engine.sh` starts when `ediabasdPath`, or `EDIABASD_PATH`, which wins, names that script) and speaks JSON lines on its stdin and stdout, one request at a time. A job is never
resent. Log lines go to stderr.

Request, one per line: `{"id": <any JSON value>, "method": "<name>", "params": {…}}`.
Response, one per line: `{"id": <the same>, "ok": true, "result": {…}}` or
`{"id": <the same>, "ok": false, "error": {"code", "message", "details"}}`. A line that is not a
request object gets `bad_request` with `"id": null`; the server carries on. Every answer to `job`
and `jobs`, ok or not (the engine's own refusals included), carries `"sent"` after `"result"` or
`"error"`: what the request handed to the cable (below); no other method's answer has it, and
neither has a `bad_request` for a line the server cannot read as a request (an unknown root key,
a bad `method` field; nothing was sent for it).

| `method` | `params` | `result` |
|---|---|---|
| `ecus` | `{ "filter"? }` | see [`ecus`](#ecus) |
| `describe` | `{ "ecu", "job"?, "filter"?, "comments"?: bool }` | see [`describe`](#describe) |
| `describeFile` | `{ "ecu", "job"?, "table"?, "filter"?, "code"?: bool, "detail"?: bool }` | see [`describeFile`](#describefile) (the SGBD file read directly) |
| `job` | see [`job`](#job) | see [`job`](#job) |
| `jobs` | see [`jobs`](#jobs) | see [`jobs`](#jobs) |
| `health` | `{}` | `{ "engine": "ediabasd-net" \| "ediabasd-zig", "version", "kline", "ecuPath", "cable": { "state": "absent" \| "free" \| "locked" \| "several" \| "unsupported" \| "unknown" \| "replay", "port", "latency", "holders": [ { "pid", "name" } ], "holdersFailed"?: true }, "policyVersion", "policySha256", "latch", "gate": { "ruleVersion", "list", "matches" }, "approvals": { "pinned", "ignored", "entries", "hash" }, "approvalsProblem", "latchPath", "stateDir", "stateDirFrom", "traceDir", "recordDir", "sentLog": 1 }` |

Unknown params are `bad_request`. `health` never opens the cable: it reads USB identities and
try-locks the cable's lock file in `/tmp`, releasing it at once. `locked` means another session
holds the cable; `unsupported`, that the device is not an FTDI FT232R. `latency` is what the
last live session in this process applied (`"1ms"`, `"16ms"`, `"unsupported"`), null before any.
`replay` is reported only by a dev replay build, whose cable is a recording (`port` is then its config's `replay` value as written, `latency` null, `holders` empty; [tools/README.md](../tools/README.md#the-replay-builds-ediabasd-replay));
no installed engine can report it.
`policySha256` is the lower-case hex SHA-256 of the embedded policy file's bytes.
- `cable.holders`: this user's other processes that have the cable's device open (libkline's
  `kline_cable_holders`; `name` is `"?"` when it cannot be read). Empty when there are none,
  when there is no single cable to check, or when the lookup failed (logged on stderr). libkline
  sees only processes of the user it runs as (all of them as root), so an empty list does not
  mean nobody.
- `cable.holdersFailed`: `true` when the holder lookup for the cable's port failed, so the empty
  `holders` says nothing about who has the cable open; absent when the lookup answered or was not
  made (no single cable, a cable that describes itself, or, in the .NET engine, a libkline that did
  not load). An engine from before it (0.15.0 and earlier) never gives it. A job's own holder check
  refuses with `cable_in_use` when it fails.
- `latch`: the frame-gate refusal that stops every job, or `null`. `{ "at", "ecu", "job", "what",
  "reason", "concept", "frame", "frameLength" }`: `at` is UTC, ISO 8601 to the second; `ecu`
  and `job` are the request's (`job` is `ENDE` for a refusal found as the live instance closed;
  either may be null); `what` is `send`, `concept`, `break` or `line`; `reason` is the rule's
  reason (as in `policy/cases/telegram-cases.json`), or `line_settings` for a line the concept does
  not use (`what` `line`) or a send with no line set for the concept declared (`what` `send`); `concept` is four hex digits or null; `frame` is the refused frame's first 64 bytes
  as spaced hex, checksum included (`""` for a concept, break or line);
  `frameLength` is its whole length. A latch file that cannot be read or parsed reads as
  `{ "at": "", "what": "latch", "reason": "latch_file_unreadable", "frame": "", "frameLength": 0 }`
  with the rest null, and is a latch all the same.
- `gate`: the rule version and the first 12 hex digits of the allow-list's SHA-256 that
  libkline's frame gate was built with (`kline_rule_version`, `kline_list_sha256_12`), both
  null when libkline could not be asked; `matches` is true when both are this engine's own
  (its embedded `policy/telegrams.json`).
- `approvals`: the `reviewedJobs` list in force, as the last request read it: `pinned` and
  `ignored` counts, the `entries` (the pinned ones as written, sorted) and a `hash` (the first 12
  hex digits of the SHA-256 of the entries joined by `\n`); the Mac remembers the hash and flags a
  change ([tools.md](tools.md)).
- `approvalsProblem`: why the last re-read of the config failed (the file's path, then what was
  wrong), or `null` when it was good or the config is never re-read (one built in code). While it
  is set, `approvals` is the last good list, and a removed approval is not applied yet.
  `bridge_health` warns with it before the approved jobs.
- `latchPath`: the latch file this process reads and writes, or `null` for a latch kept in
  memory. `bridge_health` prints it in the LATCHED line, so the owner can compare it with the path
  `ediabasd unlatch` prints.
- `stateDir`: the state folder `latchPath` is in, where the audit log is written too, as the
  engine's config holds it (not normalised): the config's `stateDir` as written, else
  `$XDG_STATE_HOME/bimmer-bridge`, else `$HOME/.local/state/bimmer-bridge`; an `XDG_STATE_HOME` or
  `HOME` that is not an absolute path is ignored, and with none of them the config is refused. `null` only with a latch kept in memory, which
  a real run cannot reach (the config reader always gives a state folder): a .NET config built in
  code, as in tests.
- `stateDirFrom`: `"config"` when the config's `stateDir` gave `stateDir`, `"environment"` when
  `XDG_STATE_HOME` or `HOME` did; `null` where `stateDir` is `null`.
- `traceDir` and `recordDir`: the config's `traceDir` (EdiabasLib's traces) and `recordDir`
  (libkline's recordings) exactly as written, or `null` when the key is absent, null or blank.
  They need not be absolute: a relative path is relative to the engine's working folder, and `~`
  is not expanded. The engine does not check that a folder exists. The Mac lists a reported
  folder that is not an absolute path as absent and reads nothing from it; it never resolves one
  against its own working folder.
- An engine older than one of these four keys (`stateDir`, `stateDirFrom`, `traceDir`, `recordDir`) leaves it out (absent is not `null`); `stateDirFrom` is the newest. Both engines give the same
  keys in the same order and the same strings for the same config and environment: their tests
  are held to one file, `policy/cases/golden/health-folders.json`.
- `sentLog`: `1` when every `job` and `jobs` answer carries `sent` (below). An engine without it
  does not say what it sends.

`sent`, on every `job` and `jobs` answer (both engines):

```json
{"id":3,"ok":true,"result":{…},"sent":{"live":true,"complete":true,"frames":[{"concept":271,"hex":"82 12 F1 1A 80 9F","status":"sent"}]}}
```

- `live`: a cable session was opened during this request.
- `complete`: false only when the frames cannot all be listed, for example: the request went
  stuck (its job still owns the session; `frames` is then `[]`), it sent more than 4096 frames
  (the first 4096 are listed), the engine ran out of memory copying the log (Zig), or a cable
  could not be closed cleanly or a frame could not be read from libkline (.NET). A whole record
  with no frames means nothing was written: a job that only reads the cable's lines (`UTILITY`
  `STATUS_ZUENDUNG`, `TMODE` `LESE_SPANNUNG_KL30`) opens the cable (`live: true`) and lists none.
- `frames`: every frame libkline logged as handed to the cable, for every session of the
  request in order (a hang-up and connect within a job included), the screen's live resolution
  of a group and `ENDE` included. `concept` is the concept in force (an integer) or `null`;
  `hex` the whole frame, checksum included, as spaced upper-case hex; `status` `sent` (written
  whole; on a replay, matched), `failed` (the write failed, perhaps part-way; on a replay,
  mismatched) or `cancelled` (cancelled part-way). A frame the gate refused, or one libkline
  could not log or record (`not_recorded`), was not written and is not listed.
- A request refused before it reached the job service (the latch, the gate identity, the
  params, the policy) or that ran no live job answers `{"live": false, "complete": true,
  "frames": []}`.
- Only the answer's top-level `sent` counts. The Mac server judges it with its own copy of the
  telegram rule after every answer and refuses every tool that sends jobs while `sentLog` is not
  `1` ([safety.md](safety.md), "The rules and what enforces them"; [tools.md](tools.md#errors)).

There is no `vehicle` method: the MCP server reads vehicle status as two `jobs` batches, the
voltage sources apart, so a gate refusal of one cannot fail the fixed readings.

**The Zig engine.** `ediabasd/` builds the `ediabasd` the bridge ships, whose `health` gives
`"engine": "ediabasd-zig"`. It serves `ecus`, `describe`, `describeFile` and `health`, reading SGBD
files directly, and the same command line (with `unlatch`). Its job service
(`ediabasd/src/service/`) runs `job` and `jobs` on the device: `ediabasd/src/service/device.zig`
opens it only when no latch is held, the frame gate is this engine's own, a port is configured
(`port`, else the one cable libkline finds; none is `no_device`) and no other process holds the
cable (`cable_in_use`). `ediabasd job` runs one from a terminal. Its rules, all failing closed:
- The job policy's patterns must be in a small subset (`ediabasd/src/pattern.zig`); any other
  pattern makes every verdict `policy_unavailable`.
- Policy text is Windows-1252 only: text outside it is refused, and a `reviewedJobs` entry holding
  such a character is counted as ignored.
- `config.json` must be strict JSON; comments and trailing commas are refused with a message
  that says so.
- In audit lines every byte outside printable ASCII becomes `_`.

Where it answers otherwise than the .NET reference (each a numbered difference in
[ediabasd/README.md](../ediabasd/README.md#how-it-differs-from-the-net-engine)):
- D69: a request at whose end the cable is latched by a frame-gate refusal, in its `ENDE` or in a
  job that ran out of time and stopped, is answered `frame_refused` (`errorCode` 9005), the whole
  request for `jobs`; a refused job that does not stop after the break is answered `job_timeout`
  and the process exits stuck, latched. The .NET engine answers it as its jobs ended and latches
  all the same.
- Its audit lines give `zig-stdio` or `zig-cli` as the remote address, so that the log both
  engines append to tells them apart. A replay build puts `replay-` before the address
  (`replay-zig-stdio`, and the .NET replay build's `replay-stdio`).
- `describe` of a file the Ecu folder's listing shows but that cannot be read or cannot be
  parsed as an SGBD file answers `sgbd_unreadable` (reason as `describeFile` gives it), where the
  .NET engine answers `ediabas_error` (EdiabasLib's error 90 for a file that is not an SGBD). Both refuse; the Zig
  answer is the one both engines' `describeFile` give. The not-an-SGBD case is the one difference
  in `describe`'s answers the M3 comparison found ([m3-results.md](history/results/m3-results.md),
  section 4); accepted 2026-12-01. An Ecu folder that cannot be listed is `ecu_not_found` from
  `describe` and `sgbd_unreadable` ("the file could not be read") from `describeFile`, as from
  the .NET engine.

- **The four virtual jobs.** `_ARGUMENTS`, `_RESULTS`, `_TABLES` and `_TABLE` sent as a client's
  `job` are allowed by the policy and answer `ediabas_error` (`SYS-0008`), where EdiabasLib
  answers them from the SGBD (D29). `_JOBS`, `_JOBCOMMENTS` and `_VERSIONINFO` run. The Mac
  server sends none of the four.
- **`traceDir`** holds `ifh.trc` only, one job's trace cut at 64 MiB (D67). The .NET engine sets
  EdiabasLib's `TracePath` there, which writes its API trace too.
- **The screen reads the SGBD file.** The run-time description and argument screen reads the
  job's description from the file, as `describe` does (`ediabasd/src/service/job_screen.zig`),
  where the .NET engine runs `_JOBCOMMENTS` and `_ARGUMENTS`. Both first evaluate those two names
  under the policy, so a policy that refuses them refuses the job on both. A job whose description
  the two readings read differently is refused whatever is approved (D61), and three file
  answers differ (D62).
- **A group with no cached variant** is resolved at the car before the screen, by the same
  `IDENTIFIKATION`, under the job's timeout, and stored; the screen then reads the variant's file.
  The .NET engine resolves it inside its `_JOBCOMMENTS` run.
- **The gate's identity is fixed when the engine is built.** libkline is a linked module, so it
  cannot fail to answer; `telegram_check_unavailable` (`gate_mismatch`) still fires when the
  `policy/telegrams.json` built into `ediabasd` is not the one built into its libkline.
- `not_run` has two reasons: an earlier job that did not stop, and the request's time budget.
- **Stdio lines and threads**: a line is measured in bytes (D60), ill-formed UTF-8 is not a
  request (D63), a lone surrogate escape reads as U+FFFD (D64); a job's waits end at a cancel
  (D65), `ENDE` has the same 10 s grace as a job (D66), and a worker thread that cannot start
  runs nothing (D68).

**Describe and the cable.**
- **Describe never touches the cable.** `_` jobs (`_JOBS`, `_JOBCOMMENTS`, `_ARGUMENTS`,
  `_RESULTS`, …) are answered from the SGBD file (the .NET reference runs them on an offline
  EdiabasLib instance), without `INITIALISIERUNG`. Real EDIABAS runs it first even for `_JOBS`;
  for an SGBD whose INIT sends a telegram, describe therefore works without the car. Deliberate.
- **Group files** (`.grp`): describe uses the variant the group last resolved to at the car,
  cached in `$XDG_STATE_HOME/bimmer-bridge/variants.json` and keyed by the `.grp` file's hash.
  With no entry it fails with `needs_car`. A `job` or `jobs` request on a group
  resolves it at the car (EdiabasLib runs its `IDENTIFIKATION`, as EDIABAS does) and stores it.
  A cache file that cannot be read or parsed, or that names a group twice in any ASCII case,
  counts as empty. A store that fails (an unwritable state directory, a full disk) is a warning
  on stderr, and the job goes on.
- No check of which programs run: the cable's lock (`flock` and exclusive open) does that job, and a
  cable held by another program is `cable_in_use`. Before a request opens the cable, `ediabasd`
  also asks libkline which of this user's other processes have it open; one that does fails the
  job with `cable_in_use`, its message naming it (`screen (pid 4242) has the cable open; close
  it first.`), and a lookup that fails refuses the job too. With no single cable to resolve
  there is nothing to check, and opening fails with its own reason.
- **`describe` runs no live job.** The Mac's `ediabas_describe` reads the SGBD file with
  `describeFile` by default: with what each job's code sends, the file's tables, and `table`'s rows. `fromFile: false` asks
  `describe` instead, which is how a group file is described (through the cached variant), and a
  group file asked for by the default path (`sgbd_unreadable`, reason `group_file`) falls back to
  `describe` by itself. Neither sends anything.

**Errors only the native engine gives** (the reason comes from `libkline`):

| `code` | When |
|---|---|
| `cable_unsupported` | the serial device is not an FTDI FT232R (USB `0403:6001`) |
| `cable_permission` | the device cannot be opened for lack of permission (on Linux, the udev rule) |
| `frame_refused` | the cable layer's frame gate refused a telegram the telegram rule does not allow (see "Telegram rule"), a concept it does not read, a line other than the concept's own, a telegram sent with no line set for its concept, or a break with no accepted concept. The whole request fails, whatever the SGBD made of the send error. Nothing more is sent, and no line is changed except to release a break. The refusal is then **latched** (below). `details` is `{ errorCode: 9005, errorText }`. While latched, every `job` and `jobs` request gets `frame_refused` before anything else, with `details` `{ what, reason, concept, frame, latched: true }` (`FrameRefusalDetails`; the fields as in `health`'s `latch`) and a message saying since when and that the owner must run `ediabasd unlatch`. The .NET engine answers a refusal in a job that then runs out of time `job_timeout`, and one in the request's `ENDE` as the job ended; the latch is set all the same, and `health` shows it. The Zig engine answers both `frame_refused` (D69), except a job that does not stop after the break: `job_timeout`, then a stuck exit, latched |
| `needs_car` | a describe on a group file whose variant is not cached yet |
| `variant_changed` | a job on a group file was screened against the variant cached from an earlier session, and at the car the group resolves to another. The job is not run, nor the new variant's `INITIALISIERUNG`; the cache now holds the new variant, so the same call then works. `details` is `{ errorCode: 9008, errorText }`; the text names the group, the new and the old variant. In `jobs` it is that item's error. The guard relies on the screen and the job running in one request, which the service always does |
| `telegram_check_unavailable`, `details.reason` `gate_mismatch` | libkline's frame gate is not this engine's own: its rule version or allow-list hash differs from the engine's embedded `policy/telegrams.json`, or it could not be asked (checked once, at start). Every `job` and `jobs` request is refused; `ecus`, `describe` and `health` still answer, and `health`'s `gate.matches` is false. The Mac server refuses every `ediabas_*` tool itself with its own `gate_mismatch` when `health` reports no `gate`, no `gate.list`, or `gate.matches` false, or when `gate.list` is not the first 12 hex digits of the SHA-256 of the Mac's own `policy/telegrams.json` (or the Mac cannot read that file) ([tools.md](tools.md)) |

**The latch.** A frame-gate refusal is written to `latch.json` in the state directory
(`$XDG_STATE_HOME/bimmer-bridge`, mode 0600) the moment the cable binding first meets it, while
the job is still running, so a kill before the job ends still leaves the file. It is set again
after the job, after the SGBD's `ENDE` at the end of a request, and before a stuck exit. A
refusal in the description screen's own read fails the whole request too. The first refusal is
kept. While the file exists, `job` and `jobs` are refused at once (above), in this process and
every later one; `ecus`, `describe` and `health` still answer. A file that exists but cannot be
read, parsed or reached is a latch. If the file cannot be written, or cannot be read when a
refusal is met (an unreadable file is left as it is), the process stays latched from memory and
says so on stderr; that latch ends with the process. So the Zig engine's installed binary opens
no device while the state folder cannot be written: before each open it makes and removes an
8 KiB temp file beside `latch.json` (more than any latch; the Mac's own check before a car tool
sends writes the same size), and when it cannot (or the latch has no file path, being kept in memory only) the open
answers `gate_refused` and stderr says `ediabasd: the latch folder of <path> cannot be written;
the cable is not opened` (`ediabasd/src/service/device.zig`). Its other `gate_refused` doors
say which they are too: `ediabasd: the latch <path> holds a refusal; the cable is not opened`,
`ediabasd: the latch <path> cannot be read, so it is taken as set; the cable is not opened`,
`ediabasd: the latch <path> could not be read for want of memory; the cable is not opened` and
`ediabasd: the frame gate is not this engine's own (<problem>); the cable is not opened`. There
is no stdio method
to clear it: the owner runs `ediabasd unlatch` in a terminal (below). Any other process of the
same user can remove the file too; the bridge does not stop that ([safety.md](safety.md#the-latch)).
The .NET engine keeps it in `reference/engine/ediabasd-net/RefusalLatch.cs`; the Zig engine in
`ediabasd/src/latch.zig`, written by its job service's engine runner
(`ediabasd/src/service/engine_runner.zig`: at the refusal, after the job, after `ENDE`) and once
more before a stuck exit (`ediabasd/src/stdio.zig`, `ediabasd/src/cli.zig`). The two
engines read and write one file, in one format (`policy/cases/golden/state-files.json` holds the bytes);
the installed Zig binary also reads it in `health` and removes it in `unlatch`. A replay build of either engine keeps its own latch in its own state folder.

**A latch the Mac server writes.** The Mac server latches the cable itself when it
decides the cable must stop: it writes this same `latch.json`, at the `latchPath` the engine last
reported in `health`, in the same format, through a temp file and a hard link (mode 0600, the
folder 0700), so a latch already there is never replaced. Its `what` is `mac` (`reason`
`frame_refused`, `stuck_exit`, `request_lost` or `no_record`) or `mac_check` (the reason of the
Mac's own telegram check, with the refused frame's `concept`, `frame` and `frameLength`).
`ecu` and `job` are the `job` request's, null for `jobs`. Both engines treat it as any latch:
every `job` and `jobs` is refused, `health` shows it, and `ediabasd unlatch` clears it. Their
`frame_refused` message names the Mac ("the Mac server latched it (stuck_exit)", "the Mac's own
telegram check refused a frame the engine sent (service)") in place of the frame gate
(`ediabasd/README.md` D72; `policy/cases/golden/mac-latch.json` holds the bytes and the messages). When
the engine reports no latch file, or the write fails, the Mac keeps the latch in memory only;
it then holds until the MCP server restarts.

An `ediabas_error` for IFH-0003 with no cable-layer reason (9007) says no valid echo of the request
came back from the cable in time; to check the cable switch is on K-line, the ignition is on and
the cable is seated at both ends; that the first read after the cable is plugged in can fail this
way with everything in order; and that the request was sent, so it is not repeated unless the
user asks. The MCP server shows its own text in its place, from `details` (`server/src/errors.ts`,
the native IFH-0003 advice), saying the same. In `details`, `errorCode` is EDIABAS's code, or one of 9001–9008 when the cable layer
or the engine gave the reason (`no_device`, `locked` or another process holding the cable,
`not_ftdi`, `permission`, `gate_refused`, a group with no cached variant, an echo mismatch, a
changed variant; `NativeErrorCodes` in `reference/engine/Core/EdiabasErrorMap.cs`, and
`ediabasd/src/service/error_map.zig` in the Zig engine, held to the same answers by
`policy/cases/golden/error-cases.json`).

**A job that does not stop.** If a job is still busy 10 s after it was broken off
(`EdiabasService.BreakGraceMs`; in the Zig engine `break_grace_ms` in
`ediabasd/src/service/service.zig`), `ediabasd` writes that request's response, latches any
refusal its cable holds, and exits with code 3 (`reference/engine/ediabasd-net/StdioServer.cs`;
`exit_stuck` in `ediabasd/src/stdio.zig`); the next request starts a fresh one.

**How long the Mac waits.** The MCP server waits 90 s for the answer to each request, counted from
when the line is written (`NATIVE_REQUEST_TIMEOUT_MS` in `server/src/nativeClient.ts`): the 60 s
`maxJobTimeoutSeconds` can be at most, the 10 s grace after a break, the Zig engine's 10 s grace
for `ENDE` (`ende_grace_ms` in `ediabasd/src/service/engine_runner.zig`), and 10 s to spare
(`server/test/engineTimeout.test.ts` reads the three from the engine's source). With no answer by
then it kills the process (`SIGKILL`); a request that runs a job is then `ediabas_request_lost`, and
the next request starts a fresh process. A `job` or `jobs` request lost this way (or to an exit or a
signal while in flight, or to the Mac's own kill when the MCP server shuts down, as when Claude quits
during a job) latches the bridge, as what reached the car is unknown: the Mac writes the
engine's `latch.json` with `what` `"mac"`, `reason` `"request_lost"` (an exit with code 3, at any
time, is `"stuck_exit"`; a `frame_refused` answer is `"frame_refused"`), and every later job is
refused until the owner runs `ediabasd unlatch`. There is no stdio message to cancel a request: the Mac
cannot ask for a break, only kill. The .NET engine bounds a job the same way but not its `ENDE`, so
for it the kill is what ends an `ENDE` that never returns.

**Config** (`$XDG_CONFIG_HOME/bimmer-bridge/config.json`, default `~/.config/…`): `ecuPath`
(required), `port` (optional when exactly one cable is present), `jobTimeoutSeconds` (30),
`maxJobTimeoutSeconds` (60, at most 60), `reviewedJobs`,
`traceDir`, `recordDir`, `latencyMs` (1 or 16, default 1: the FTDI latency timer set when the
cable opens; 16 is for M2's echo measurement), `stateDir` (the folder for `latch.json`,
`audit.log` and `variants.json`, an absolute path used as written; absent,
`$XDG_STATE_HOME/bimmer-bridge`, else `~/.local/state/bimmer-bridge`; a path that is not
absolute is a config error). These are both engines' keys
(`reference/engine/ediabasd-net/NativeConfig.cs`, `ediabasd/src/config.zig`). Unknown keys are errors, and
so is a key given twice. A dev replay build reads two more, `replay` (the recording, or a folder
of them) and `replayStrict`, and refuses to start unless its state folder (`stateDir`, else
`XDG_STATE_HOME`'s) is a folder of its own, not the default one under `HOME`; an installed engine of either kind refuses both as unknown keys (exit 78), so a
config that names a recording stops it. `reviewedJobs` is re-read from the file before every request, `health` included, so an
approval added or removed applies without a restart; nothing else is taken from the re-read.
The whole file must still be valid: if it is not (an `ecuPath` that does not exist, say), the
previous list stays in force, with a warning on stderr, until the file validates. The audit log is
`audit.log` in the state directory (`stateDir`, else `$XDG_STATE_HOME/bimmer-bridge`, default
`~/.local/state/…`), in the format below,
with `stdio` or `cli` as the remote address (`zig-stdio` or `zig-cli` from the Zig engine)
and the method as the request. The state directory
is created 0700 and `audit.log`, `variants.json` and `latch.json` 0600. A state directory or
`audit.log` from an older build keeps its mode; the other two are replaced whole at each write.
`XDG_CONFIG_HOME` and `XDG_STATE_HOME` are used only when they are absolute paths, and so is
`HOME` for the defaults; when neither gives the config path or the state directory (and the
config has no `stateDir`), that is a config error (exit 78 from the command line).

The same methods run from a shell: `ediabasd ecus [FILTER]`, `ediabasd describe ECU [JOB]
[--filter X] [--no-comments]`, `ediabasd job ECU JOB [--args A] [--results R] [--timeout N]`,
`ediabasd health`, `ediabasd describe-file ECU [JOB] [--table T] [--filter X] [--code]`, each with `--config PATH`.
Exit 0 ok, 1 error response, 2 usage, 3 stuck, 78 config error. Both engines have every one of
them, the Zig one since plan 5, task 15.

`ediabasd unlatch [--config PATH]` is a command line only, for the owner. It prints the latch as
JSON and `ediabasd: removed <path>`, or `ediabasd: not latched (<path>)`, and exits 0. A latch
file it cannot remove (a directory at that path, a read-only state directory) prints the latch,
then `ediabasd: cannot remove <path>: <why>` on stderr, and exits 1; the latch stays. It needs
neither the cable nor libkline. The config only has to load (a config error exits 78), and it
chooses the latch file when it has `stateDir`. The state directory is `stateDir` from the config,
else `XDG_STATE_HOME` (an absolute path), else an absolute `HOME`
(`~/.local/state/bimmer-bridge`); with none of them it is a config error (78), never a directory
relative to the current one. Without `stateDir` it must be run with those as the server's child
has them (the Mac server passes its own `XDG_STATE_HOME` and `HOME` to the child). The Mac's
`bridge_health` prints the command with the server's `ediabasd` and `--config`, not its
environment. A run that looks at another directory prints `not latched (<path>)` and the latch
stays: compare the path it prints with the latch file `bridge_health` names (`latchPath`).
