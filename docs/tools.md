# MCP tools — contract

What the MCP server (`server/`) offers Claude: each tool's arguments, answer and errors. The
engine it starts is `ediabasd`, whose stdio contract is [api.md](api.md): every `ediabas_*` tool
that reads an SGBD file or the car goes to `ediabasd serve`, a child process the server starts on
this machine; the engine drives the K+DCAN cable through libkline, whose frame gate enforces the
telegram rule (`policy/telegrams.json`). Skills are written against this file, and the server code
follows it: change this file first.

There are 24 tools without `obdReader` in the settings file: `bridge_health`, `bridge_logs_list`,
`bridge_logs_read`, eighteen `ediabas_*` tools and the three `car_log_*` tools. With `obdReader`
set there are 33: the nine `obd_*` tools of the Bluetooth OBD reader are added
([below](#obd-bluetooth-reader)); without it they are not registered at all. The `vm_*` tools (a
screenshot of the Windows VM, its windows and its log files) are not this server's: they come from
the separate watch server `bimmer-vm-watch` ([watch/server/README.md](../watch/server/README.md)),
which has no job, no policy and no cable.

**Names.** `bridge_*` tools report on the bridge itself (the engine, the cable, the engine's log
files). `ediabas_*` tools read SGBD files or the car through the engine, or the Mac's own stored
reads of it. `car_log_*` tools keep the owner's log of what was done to the car. `obd_*` tools use
the Bluetooth OBD reader.

**Annotations.** Every tool has `readOnlyHint: true` except `car_log_add` and `car_log_remove`,
which write the Mac's car log file and send nothing to the car ([Car log](#car-log)); none is
destructive. The tools that send jobs to the car (`ediabas_job`, `ediabas_jobs`, `ediabas_watch`,
`ediabas_read_faults`, `ediabas_vehicle_status`, `ediabas_sweep`, `ediabas_census`,
`ediabas_drain_read`) have `idempotentHint: false`, so a client does not send one again by itself,
and so do the five `obd_*` tools that talk to the OBD reader (`obd_health`, `obd_read`,
`obd_read_dtcs`, `obd_log_start`, `obd_log_stop`), and so do `car_log_add` and `car_log_remove`;
every other tool has `idempotentHint: true`.

| Tool | What it does | Reads the car |
|---|---|---|
| [`bridge_health`](#bridge_health) | the engine, the cable, the frame gate, the latch, the policy and the approvals | no |
| [`bridge_logs_list`](#bridge_logs_list) | lists the engine's audit log, traces and recordings | no |
| [`bridge_logs_read`](#bridge_logs_read) | reads one of those files | no |
| [`ediabas_list_ecus`](#ediabas_list_ecus) | the SGBD names in the Ecu folder | no |
| [`ediabas_describe`](#ediabas_describe) | an SGBD's jobs, one job, or one of its tables, from the file | no |
| [`ediabas_fault_text`](#ediabas_fault_text) | the text of fault and info codes, from the SGBD files | no |
| [`ediabas_find_jobs`](#ediabas_find_jobs) | searches SGBDs for jobs by keyword | no |
| [`ediabas_vehicle_status`](#ediabas_vehicle_status) | ignition, the cable's voltages and configured voltage sources | yes |
| [`ediabas_job`](#ediabas_job) | runs one allowed read job | yes |
| [`ediabas_jobs`](#ediabas_jobs) | runs up to 20 allowed read jobs in one request | yes |
| [`ediabas_watch`](#ediabas_watch) | runs one job repeatedly and shows what changes | yes |
| [`ediabas_read_faults`](#ediabas_read_faults) | fault memory (and info memory) of up to 20 modules | yes |
| [`ediabas_sweep`](#ediabas_sweep) | fault memory of every expected module, a few per call | yes |
| [`ediabas_census`](#ediabas_census) | `IDENT` of every expected module, a few per call | yes |
| [`ediabas_drain_read`](#ediabas_drain_read) | the standard battery-drain read in three steps | yes |
| [`ediabas_changes`](#ediabas_changes) | what changed between two stored car sessions | no |
| [`ediabas_session_report`](#ediabas_session_report) | a stored car session as markdown | no |
| [`ediabas_visit_report`](#ediabas_visit_report) | a stored visit as one HTML file to hand over | no |
| [`ediabas_fault_history`](#ediabas_fault_history) | one timeline per fault code across stored sessions | no |
| [`ediabas_module_check`](#ediabas_module_check) | expected modules against the ones that answered | no |
| [`ediabas_trend`](#ediabas_trend) | a table of battery and wake-up values across stored reads | no |
| [`car_log_add`](#car_log_add) | records an event in the car log | no |
| [`car_log_list`](#car_log_list) | lists the car log | no |
| [`car_log_remove`](#car_log_remove) | marks a car log event removed | no |
| [`obd_health`](#obd_health) | the OBD reader, the port voltage, supported PIDs, the VIN | yes (OBD reader) |
| [`obd_read`](#obd_read) | reads up to 12 PIDs once | yes (OBD reader) |
| [`obd_read_dtcs`](#obd_read_dtcs) | the MIL, stored and pending codes, the freeze frame | yes (OBD reader) |
| [`obd_log_start`](#obd_log_start) | starts a log of PIDs on a drive | yes (OBD reader) |
| [`obd_log_status`](#obd_log_status) | the running log | no |
| [`obd_log_stop`](#obd_log_stop) | stops the running log | talks to the reader |
| [`obd_log_list`](#obd_log_list) | the stored OBD logs | no |
| [`obd_log_read`](#obd_log_read) | a stored OBD log's summary | no |
| [`obd_log_compare`](#obd_log_compare) | the fuel trims of two stored OBD logs, by engine speed and load | no |

## Tools

In the tables below, `ecu` and `job` names are at most 256 characters each: they are only
length-checked here, and the job policy decides ([Policy first](#policy-first)). Every failed call
answers with a code ([Errors](#errors)); a tool's section lists only the codes particular to it.

**Health and the engine's logs.**

### `bridge_health`

Reports the engine, the cable, the frame gate, the latch, the job policy, the checks around a
send and the approved jobs. Call it first, on its own. Engine request: `ediabasd` `health`.

**Arguments.** None.

**Returns** one line or block per item, in this order (each exact text:
[Messages of `bridge_health`](#messages-of-bridge_health)):

1. `MCP server {version}, started {local time}; backend: native`, then a `WARNING` when the server
   files on disk are another version (Claude was not restarted after an update).
2. The engine and libkline versions (`Engine: ediabasd-zig {version}, libkline …`), then, when the
   engine is not the default one (the .NET reference engine, `ediabasd-net`), a `Note:` line
   (information, not a warning).
3. The engine pin: matches, not pinned, or a `WARNING` that the next start of the engine is refused
   (when the engine at the path does not match `engine-pin.json` or the checkout's build has no
   pin).
4. The Ecu folder.
5. The cable: `free`, `absent` (with what to do), `locked`, `several` or `unsupported`.
6. The frame gate (`Frame gate: rule v{n}, list {12 hex}; Mac list {12 hex}.`), with a `WARNING`
   that every `ediabas_*` tool refuses with `[gate_mismatch]` when the lists differ, the gate's own
   check fails or the engine reports no gate.
7. The latch, once the gate has latched (`WARNING: LATCHED at {time}: …`), or the Mac's latch held
   in memory.
8. A `WARNING` for each of the user's other processes the engine finds holding the cable (at most 5,
   then a count), or one when the engine reports its holder lookup failed (`cable.holdersFailed`).
9. When the engine is `ediabasd-zig` and its version is not the Mac server's (a build that failed or
   was skipped), a `WARNING`; the .NET reference engine has its own version and gets no such line.
10. The engine's policy version and hash against the Mac's, with a `WARNING` when they differ or the
    engine reports none (and, when the policy file has one, `Policy revision: …`, the one line
    saying what changed in its content).
11. The checks around a send: `Second check: on (engine sent log v1).`, or a `WARNING` that the
    engine does not report what it sends; in place of the `Second check` line, a `WARNING` when
    this Mac's own telegram rule did not load.
12. `Pre-flight: enforce` or `Pre-flight: warn (a job it says would latch is still sent, with a
    warning first)`, with `; no exceptions.` or `; N exception(s) (preflightExceptions in
    config.local.json).` (information, not a warning).
13. A `WARNING` when the engine's last re-read of its config failed (the problem is cut to 300
    characters).
14. `Approved jobs: N pinned, M ignored.`, then each pinned entry on its own line (followed by
    ` — <note>` when `pinNotes` in `config.local.json` has one for its `ECU:JOB`; at most 20, each
    cut to 80 characters, then `... and N more`), and when M > 0
    `M approval entries are ignored (unpinned, malformed or not upper case); ediabas_describe prints the pinned entry for each.`

Engine text is cut to a bound per field, so the gate and latch warnings always fit. `bridge_health`
answers even when the gate does not match, and feeds the approvals watch
([Approvals changed](#approvals-changed)).

**A replay build.** A dev replay build (cable state `replay`) gets a `WARNING` in place of the cable
line; `bridge_health` still answers. Every `ediabas_*` tool that asks the engine then carries
`REPLAY BUILD: this answer comes from a recording, not from the car.` (its first line, or after the
error text, which keeps its leading `[code]`, on an error), and unless `EDIABAS_DATA_DIR`
and `EDIABAS_AUDIT_LOG` are both set, with any `capturesDir` in
config.local.json inside `EDIABAS_DATA_DIR`, each of those tools refuses with `[config_error]`
before sending anything, so a recording's reads never reach the owner's store or audit log (the
refusal's own `[config_error]` line is still audited).

**Errors and refusals.** `config_error` (see [Settings the server reads](#settings-the-server-reads)),
`engine_unavailable`.

### `bridge_logs_list`

Lists the engine's log files: the audit log, the variants file and the latch in the state folder,
traces and recordings. Engine request: `ediabasd` `health` (for `stateDir`, `traceDir`,
`recordDir`); the Mac lists the files itself.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `root` | integer, 0 to 2 | every folder | one folder: 0 state, 1 trace, 2 record |
| `glob` | string, 1 to 200 characters | none | file-name pattern with `*` and `?`, case-insensitive |
| `since` | ISO 8601 date or time, at most 40 characters | none | only files modified at or after it |
| `limit` | integer, 1 to 200 | 50 | most files to list |

**Returns** `Log folders:` then `[0] state: {folder}`, `[1] trace: …`, `[2] record: …` (`not
reported` when the engine reports no such folder: null, as for a folder not configured, or the .NET
engine's state folder with a latch kept in memory; an empty string is shown the same way; `(not
read: missing, not a folder, a link, or not a plain absolute path)` when it is not used), then
path / size / modified, newest first.

Only regular files directly in a folder with the engine's names: `audit.log`, `variants.json`,
`latch.json` in the state folder, `*.trc` in the trace folder, `kline-*.jsonl` in the record
folder; no subfolders, links, other files, the engine's config or the Mac's data folder. A reported
folder is used only when it is an absolute path with no `.` or `..` and is a folder, not a link; it
is never resolved against the server's working folder and `~` is not expanded.

**Errors and refusals.** An engine whose `health` has no folder keys (one older than this server) is
`config_error`:
`The engine is older than this Mac server: this ediabasd does not report its folders, … rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude (Cmd+Q). Nothing was read.`
A bad `root`, `limit`, `glob` or `since` is `invalid_arguments`.

### `bridge_logs_read`

Reads one file `bridge_logs_list` listed. Engine request: `ediabasd` `health`; the Mac reads the
file itself. Nothing is written, and nothing is sent to the car.

**Arguments.** At most 65536 bytes per call.

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `path` | string, 1 to 1024 characters | required | the file, exactly as `bridge_logs_list` gave it |
| `tailBytes` | integer, 1 to 65536 | 16384 | read this many bytes from the end; not with `offset` and `length` |
| `offset` | integer, 0 or more | none | start of the range in bytes; only with `length` |
| `length` | integer, 1 to 65536 | none | length of the range in bytes; only with `offset` |
| `grep` | string, 1 to 200 characters | none | a plain substring, case-insensitive, not a regular expression: only lines containing it |

**Returns** a header line (path, range, encoding `utf-8`, truncated), then a line saying the file's
own text follows up to the line `[end of file text <tag>]`, the text, and that closing line; the
tag is 32 random hex digits, new for each call, so text in the file cannot end the block or pass
for the bridge's words. An answer the 60 000-character limit cuts has no closing line and ends with
the `… cut at` line instead; a range with no text is the header and `(no text)`.

A file of the trace or record folder holds every byte the car answered, the VIN among them, and is
not masked: the answer starts with
`NOTE: this file holds what the car answered, byte for byte, the VIN among it. Keep it in this conversation.`
and a blank line; the state folder's files have no note. The note is decided by the folder the read
itself used, not by looking at the folders again.

**Errors and refusals.** `invalid_arguments`, and nothing is read: `tailBytes` with
`offset`/`length`, or only one of `offset` and `length`; no folder reported at all (the answer says
so); a path whose folder does not match. The path's folder is compared as text with each folder as
reported (doubled and trailing slashes dropped) and with its real path, never looked up on disk; any
other spelling, a link, a subfolder, a file with more than one hard link or another name is
`invalid_arguments`.

**SGBD files (no car).** These read the SGBD files through the engine on this Mac: no cable, nothing
sent to the car.

### `ediabas_list_ecus`

Lists the SGBD names in the engine's Ecu folder. Engine request: `ecus`.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `filter` | string, 1 to 64 characters | none | case-insensitive substring of the name |

**Returns** names with type (`prg` / `grp`); at most 500 names, then "N more; use filter to narrow
the list."

### `ediabas_describe`

Describes an SGBD's jobs, one job, or one of the file's tables. Engine request: `describeFile`;
with `fromFile: false`, `describe`. Nothing is sent to the car either way.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `ecu` | SGBD or group name | required | the file to describe |
| `job` | job name | none | one job to describe |
| `filter` | string, 1 to 64 characters | none | case-insensitive substring of job names (job list only); ignored with `job`; with `table`, matches any cell |
| `namesOnly` | boolean | false | job list only, and only with `fromFile: false`: names without descriptions (sent as `comments=false`); otherwise ignored, and the answer says `(namesOnly applies only with fromFile: false)` on its second line |
| `fromFile` | boolean | true | true reads the SGBD file (the engine's `describeFile`); false asks the engine's own `describe` |
| `table` | table name | none | that table's rows; needs `fromFile` (the default) and no `job` |

**Returns** a job list with description and whether each is runnable; or one job's description,
arguments and results.

*From the file* (the default). The engine on this Mac reads the `.prg` itself (no cable, nothing
sent; the same verdicts, every description read), with what each job sends, the file's tables and
`table`'s rows. It adds the file's `ECU`/`REVISION`/`ECUCOMMENT` lines and table names, and with
`table` returns that table's rows. Every answer from the file starts with the line "(read from the
SGBD file … by the engine on this Mac; nothing was sent to the car)", and the approval line names
`reviewedJobs` in ediabasd's config.

Each job also shows what its code sends, from the bridge's own analyser of the job's code:
`sends $22 ReadDataByCommonIdentifier (read)`; a send the analyser could not follow adds `; N
other sends not determined`; a service in the code but not seen sent reads `(read; in the code,
not seen sent)`, worst kind first; `sends nothing the code shows`; `sends: not determined from the
code`; `sends: code not returned`. A `! ` before `sends` (`    ! sends …` in the list, `Sends: !
…` for one job) and a line ending `: more than a read` mark that the code shows a write, control,
define or session service, whatever the verdict says. This is shown only: it changes no verdict,
and a clean result is not a proof. The verdict itself also asks the
[pre-flight telegram check](safety.md#the-pre-flight-telegram-check), on the job's code: a job it
would stop is not runnable, `would be refused before sending: sends $30 0E (…); the telegram gate
refuses it`, after a policy refusal and before the review. A job it cannot judge keeps its verdict
(a run checks it again), and `fromFile: false`, which gives no code, does not ask it. A job refused by `deny.ecuJob` shows the reason from
`policy/deny-reasons.json` (`not allowed (Mac policy rule deny.ecuJob: sends $31 2A (start routine); …)`;
`ediabas_find_jobs` likewise).

*Group files.* `fromFile: false` asks the engine's own `describe`, which sends nothing either and
shows no sends lines; it is how a group file (`.grp`) is described, through the variant the car
last resolved it to (`needs_car` until a job has run on it at the car). A group file asked for by
the default path (no `table`) goes there by itself, with `(a group file: described through the
variant the car last resolved it to; no sends lines)` as its second line.

*Approvals.* With `namesOnly` the answer adds the line "(names only: not screened, verdicts by
name)". With `job`, for a screened job (review is not `not_required`) it prints
`Description hash: <hash>` under the description, and when the job needs review also:
`To approve this job as it is described now, the user adds "ECU:JOB@<hash>" to reviewedJobs in ediabasd's config on this Mac (bridge_health shows the Ecu folder; the config is {config}). No restart needed.`
`{config}` is the config the server starts the engine with: `ediabasdConfig`, else
`$XDG_CONFIG_HOME/bimmer-bridge/config.json` when `XDG_CONFIG_HOME` is an absolute path, else
`~/.config/bimmer-bridge/config.json`.

**Errors and refusals.** `table` with `job` or `fromFile: false` is `invalid_arguments` ("…
Nothing was sent."). `table` on a group file is `sgbd_unreadable` saying a group file has no tables
of its own. `table_not_found`, `job_not_found`, `ecu_not_found`, `needs_car`. Its `ecu` is checked
against the job policy, and `job` for shape only ([Policy first](#policy-first)).

### `ediabas_fault_text`

The text of fault and info codes from the SGBD files: no EDIABAS, no cable, nothing sent to the
car. Engine request: `describeFile` (`table` `FORTTEXTE` or `IORTTEXTE`; one filtered read per code
the table's first 500 rows lack).

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `lookups` | 1 to 20 of `{ecu, codes, info?}` | required | one lookup per SGBD |
| `lookups[].ecu` | SGBD name | required | the file to read |
| `lookups[].codes` | 1 to 50 hex codes, each at most 12 characters | required | `0x` optional, any case |
| `lookups[].info` | boolean | false | true: info memory, `IORTTEXTE`, instead of `FORTTEXTE` |

**Returns** the text of each code. Every ECU name is shape-checked before anything is sent. A code
with no row in the asked table is looked up in the other table of the same file (`FORTTEXTE` for an
info code, `IORTTEXTE` for a fault code), then in up to 5 other `.prg` files whose name starts with
the SGBD's name up to the first `_` (`KGM*` for `KGM_60`); a text found that way is labelled `(from
FORTTEXTE)` or `(from <sibling>.prg)`. Only then `(no text in KGM_60.prg; it is the only KGM SGBD
in the Ecu folder)`, or `(no text in <each file tried>)`, or `(no text in X.prg)` when the Ecu
folder could not be listed in full; a bad code is reported on its own line. A group file or unknown
name tries up to 3 `.prg` files whose name contains it, each labelled `candidate for NAME; the car
picks the variant`. One ECU's error prints in its place; the others still print. Each section's
head says where the file was read: `(read from the SGBD file by the engine on this Mac; nothing
sent to the car)`.

### `ediabas_find_jobs`

Searches SGBDs for jobs whose name, description, arguments or results contain a term. No cable,
nothing sent to the car. Engine request: `describeFile` with `detail: true` and `code: true`, one
read per ECU.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `ecus` | 1 to 10 SGBD names | required | the files to search |
| `terms` | 1 to 8 keywords of 2 to 40 characters | required | case-insensitive substrings; the SGBD's words are mostly German |
| `allowedOnly` | boolean | false | hide jobs the policy or the telegram check refuses; needs-review jobs stay, marked |

**Returns**, per ECU, the matching jobs ranked by terms matched then name, at most 25 (`… N more;
add a term or narrow ecus`). Each shows the Mac policy verdict (then the engine's if it differs; or `would be
refused before sending: …`, as `ediabas_describe` says it, when the telegram check would stop the job),
the description's first line, `args:` and up to 6 `matching results:`; then `ediabas_describe ECU
job=<JOB> shows what a job sends.` Each ECU's first line ends `(read from the SGBD file; nothing
sent to the car)`. Every ECU name is shape-checked before anything is sent.

An engine from before `detail` is asked again without it, and the answer says (`results not
searched: …` for short)
`results not searched: this ediabasd's describeFile has no detail (rebuild or reinstall the bridge so the server and the engine come from the same build, from a source checkout with scripts/update-mac.sh, and restart Claude with Cmd+Q)`.

**Reads from the car.** Each of these goes through the job policy, the pre-flight and the checks of
[Before a request](#before-a-request), and ends with the car-session line
([Car session](#car-session)).

### `ediabas_vehicle_status`

Reads ignition (`UTILITY STATUS_ZUENDUNG`), the cable's supply (`UTILITY STATUS_UBATT`), the
interface's KL30/KL15 voltages (`TMODE`), and any `voltageSources` configured on the Mac. Engine
request: `jobs`: the four fixed readings, then a second `jobs` for the voltage sources.

**Arguments.** None.

**Returns** each reading's result fields as returned (`key=value`); the field names are not mapped
to "ignition on/off" or volts. It reads `UTILITY STATUS_ZUENDUNG`, `UTILITY STATUS_UBATT`,
`TMODE LESE_SPANNUNG_KL30` and `TMODE LESE_SPANNUNG_KL15`, then each `voltageSources` entry.
Readings are labelled "Cable supply (UTILITY STATUS_UBATT; from the cable, not a battery reading)"
and "Cable KL30 (TMODE LESE_SPANNUNG_KL30; from the cable, not a battery reading)". A failed
reading shows its `[code]` in its place.

It sends two requests, the four fixed readings, then the voltage sources, because the engine's
frame gate fails a whole request; a source the gate refuses (any `$30`/`$31` read not on
`policy/telegrams.json`; `NVE_65 STATUS_BORDNETZSPANNUNG` is on it) shows `[frame_refused]` in its
place and the other readings still print.

The result ends with two notes: IGNITION_NOTE (`STAT_ZUENDUNG` and the cable's KL15 as seen with
the ignition on at the car, 2026-11-23, and with no car connected, 2026-11-22; ignition off in the
car is not recorded yet) and CABLE_NOTE (`STAT_UBATT` and the cable's KL30 read the same with and
without the car, `STAT_UBATT=1` and KL30 `E02E0000`, so they show only that the cable is powered;
only a module reading, a voltage source, shows the car's supply voltage).

Voltage sources are car-specific extra readings in the Mac's git-ignored `config.local.json`, e.g.
`"voltageSources": [ { "ecu": "NVE_65", "job": "STATUS_BORDNETZSPANNUNG" } ]` (the E60/E61
night-vision module's supply voltage); none by default, and the result then says "Voltage sources:
none configured (voltageSources in config.local.json on the Mac)." At most 16 entries, each only
`ecu` and `job`; a malformed entry is a start-up warning and is not used. The server reads the file
at start-up: restart Claude after changing it.

**Errors and refusals.** An entry the job policy refuses is a start-up `config error` in the
server's log, and the tool then refuses with `job_not_allowed` naming the entry, sending nothing,
until it is fixed. The second request failing as a whole is shown against each voltage source. When
a fixed reading ends with a final-class error (the codes of [the sweep's final stop](#the-sweep)),
the second request is not sent: the fixed readings are shown and each voltage source reads
"[not_run] Not sent: a reading of this call's first request ended with [code], so nothing more was
sent."

### `ediabas_job`

Runs one read job the job policy allows. Engine request: `job`.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `ecu` | SGBD or group name | required | the module |
| `job` | job name | required | from `ediabas_describe` |
| `args` | string, at most 1000 characters | none | job arguments, semicolon-separated |
| `results` | string, at most 1000 characters | none | result names to return, semicolon-separated |
| `raw` | boolean | false | return the engine's JSON instead of formatted text |
| `timeoutSeconds` | integer, 1 to 60 | the engine's setting | seconds the job may run; the engine clamps it to its own maximum |

**Returns** formatted result sets ([Output](#output) has the views); the engine's JSON when `raw:
true` (warnings and notes, such as the vehicle-order line after a `C_FA_LESEN` read on
`vehicleOrder.ecu`, can precede or follow the JSON).

**Errors and refusals.** A decoder failure that latches or ends a run for good (`frame_refused`,
`ediabas_request_lost`, `job_timeout`, …) is not the vehicle-order line but the call's error,
`[code] The vehicle order decoder (FA FA_STREAM2STRUCT), run after the CAS C_FA_LESEN read, failed: …`,
with nothing stored. `variant_changed`: run the same call once more.

### `ediabas_jobs`

Runs up to 20 allowed read jobs in one request. Engine request: `jobs`.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `jobs` | 1 to 20 of `{ecu, job, args?, results?}` | required | as `ediabas_job`'s arguments of the same names |
| `raw` | boolean | false | the raw JSON for each job |
| `timeoutSeconds` | integer, 1 to 60 | the engine's setting | for each job |

**Returns** a header "N of M ran.", then one block per job in request order; a failed job as `ECU
JOB: [code] …`; with `raw: true`, warnings and notes can precede or follow the JSON.

**Errors and refusals.** Every item is policy-checked before anything is sent: one refused job and
nothing is sent. A would-latch job (`job_would_latch`) refuses the whole call. A `variant_changed`
item does not stop the others ([Errors](#errors)). When an item ends with a final-class error (the
codes of [the sweep's final stop](#the-sweep)), the vehicle order decoder is not sent after a
`C_FA_LESEN` read of the same call: the line reads "Vehicle order not stored: the decoder FA
FA_STREAM2STRUCT did not run ([not_run] Not sent: an earlier request of this call ended with [code],
so nothing more was sent.)."

### `ediabas_watch`

Runs one job repeatedly and shows only what changes. Engine request: `job`, once per run.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `ecu` | SGBD name of a module in the car | required | the module |
| `job` | job name | required | from `ediabas_describe` |
| `args` | string, at most 1000 characters | none | job arguments, semicolon-separated |
| `results` | string, at most 1000 characters | none | result names to return, semicolon-separated |
| `intervalSeconds` | integer, 1 to 10 | 2 | seconds from one run's start to the next |
| `durationSeconds` | integer, 1 to 45 | 30 | how long to watch |

**Returns** the first read whole, then only the fields that changed, `+mm:ss FIELD old → new` (`set
N` before the field when there are several result sets; `(none)` for a field that appears or
goes), unchanged reads collapsed into `(N reads without change)`, then `Ran N times in S s.`

Runs start at 0, interval, 2·interval … (run start to run start, one at a time) while under the
duration, at most 45 runs and 45 s. The duration is judged again as a run is written to the engine:
one that waited behind another tool's request until the time was up is not sent. If that was the
first run, the answer is `Stopped at +mm:ss: the watch's time was up while its first run waited
behind another request; nothing was sent.` Each run sends `timeoutSeconds: 10`. Policy checked and
`/health` read once; the pre-flight runs once before its first run. Every run extends the car
session; only the last read is stored ([The session log](#the-session-log)); a low battery in any read prints the
warning once at the top.

**Errors and refusals.** The first error ends it with `Stopped at +mm:ss: [code] …` after the lines
it had; an error on the first run is the tool's error. A read whose job status is not `OKAY` (the
first read included) is shown, then ends it with `Stopped at +mm:ss: job status <status>`; nothing
more is sent. Refused (`invalid_arguments`, nothing sent): the stored-history jobs by name on any
ECU (the `KGM_60` history blocks, `STATUS_SYSTEMCHECK_PM_INFO_1/2`; the `CAS` ring buffer logs as
it happens and may be watched), BMW's vehicle-order decoder, and `TMODE`/`UTILITY`.

### `ediabas_read_faults`

Reads the fault memory (and the info memory) of up to 20 modules. Engine request: `jobs`.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `ecus` | 1 to 20 SGBD or group names | required | the modules |
| `includeInfoMemory` | boolean | false | also read the info memory (`IS_LESEN`) |
| `details` | boolean | false | each fault's `FS_LESEN_DETAIL` under it, and with `includeInfoMemory` each info code's `IS_LESEN_DETAIL` (at most 20 in all, one more request) |

**Returns** one fault table per ECU ([Fault tables](#fault-tables)); with `details`, each fault's
`FS_LESEN_DETAIL` under it, and with `includeInfoMemory` each info code's `IS_LESEN_DETAIL`.

It sends `FS_LESEN` per ECU, plus `IS_LESEN` per ECU with `includeInfoMemory`, 20 items per request
at most (so at most two requests). With `details: true` it then sends one more request:
`FS_LESEN_DETAIL` (`F_CODE` as the decimal of `F_ORT_NR`) for each code an `FS_LESEN` that read
`OKAY` returned, and, with `includeInfoMemory`, `IS_LESEN_DETAIL` (the same decimal `F_CODE`) for
each info code an `IS_LESEN` returned. At most 20 details in all, fault details first in report
order, then info details (the rest are listed as "not detailed" or "info not detailed"); the policy
is checked for both detail jobs before anything is sent.

The conditions, frequency and mileage print under the fault or info row; a failed detail prints its
error there and the summary row stays. A detail with more than one environment set prints each as
"set i of n" with its own mileage and conditions; the sets are not called first or last occurrence
(the SGBD's own labels in `FS_LESEN_LANG` suggest it, but that is inferred). The mileage says
"module odometer, 8 km steps" for `N62_TUE` and `KGM_60`. A fault text that is the SGBD's default
"unbekannter Fehlerort" prints `(no text in <SGBD>.prg)` after it: the file has no row for that
code.

**Errors and refusals.** Every item is policy-checked before anything is sent; if any ECU is
refused, the whole call is refused and nothing is sent; so is a would-latch job. If the second
request of the call fails as a whole (any code), its ECUs show that error and the detail request is
not sent: the answer ends "Details not read: a request of this call failed as a whole ([code];
…)", with "the fault rows above have no details" only when a fault row is shown. If one module's
read ends with a final-class error (the codes of [the sweep's final stop](#the-sweep),
`job_timeout` say; an answer with neither a result nor an error counts as `ediabas_request_lost`, in
every tool, and prints as that error), the call sends nothing more either: what was read is kept,
that module shows its error, each read of a second request says "not read: an earlier request of
this call ended with [code]; this one was not sent.", and with `details` the answer ends "Details
not read: a request of this call ended with [code] (shown above), so nothing more was sent and the
fault rows above have no details." (the last part only when a fault row is shown).

### `ediabas_sweep`

Reads the fault memory (`FS_LESEN`) of each module in the expected list, one module at a time,
never the whole-car job, a few per call. With `census: true` it also reads each module's `IDENT`
in the same pass and ends with the census, so a separate `ediabas_census` is not needed. Engine
request: `jobs`, one request per group of up to six modules ([The sweep](#the-sweep)); a module's
info memory and detail reads are `job` requests, one per read.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `details` | boolean | false | also run the detail jobs for each code found |
| `includeInfoMemory` | boolean | false | also read the info memory (`IS_LESEN`) |
| `census` | boolean | false | also ask each module that is not silent or skipped for `IDENT` in the same pass, and store the census when the sweep is done; fixed when the sweep starts |
| `restart` | boolean | false | start a new sweep instead of continuing the stored one |
| `budgetSeconds` | integer, 10 to 30 | 25 | seconds this call may use |

**Returns** one line per module, then the progress and the stop, the battery readings and the
car-session line; when every module is done, the module check. The expected list is
`expectedModules` in `config.local.json` with the option codes of the vehicle order
([The vehicle order](#the-vehicle-order)). The exact lines:
[Messages of `ediabas_sweep` and `ediabas_census`](#messages-of-ediabas_sweep-and-ediabas_census).
Call it again to continue; how it runs and stops: [The sweep](#the-sweep). Full fault tables are in
`ediabas_session_report`. With `census: true` each module line ends with its `IDENT` text, and when
every module is done the module check is followed by the census table, the changes since the
previous stored census and the `Stored:` line, as `ediabas_census` ends.

**Errors and refusals.** Starts only in a car session and refuses (nothing sent) without
`battery.sweepStopBelowVolts` (`config_error`) or `expectedModules`. A changed module list is
`invalid_arguments` until `restart: true`; a sweep that stopped for good is refused until `restart:
true`; a call while a sweep or census runs is `ediabas_busy`. An engine that does not know `jobs`'
`startWithinSeconds` rejects the first `jobs` request (`bad_request`) and stops the sweep for good
([The sweep](#the-sweep)).

### `ediabas_census`

Reads `IDENT` of each module in the same expected list as `ediabas_sweep`, one module at a time,
and compares it with the previous stored census. It is for a census alone: `ediabas_sweep` with
`census: true` reads the same idents in the sweep's pass. Engine request: `jobs`, one request per
group of up to six modules, as the sweep ([The sweep](#the-sweep)).

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `restart` | boolean | false | start a new census instead of continuing the stored one |
| `budgetSeconds` | integer, 10 to 30 | 25 | seconds this call may use |

**Returns** one line per module, then the progress and the stop, the battery readings and the
car-session line. When every module is done: a table of the idents, the count of modules that
answered, the changes since the previous stored census and where it was stored. With
`vehicleOrder.ecu` set, a fresh run first reads the vehicle order from the car, as the sweep does
(a final-class failure of the read or its decoder ends the call as an error and stops the run for
good; the read's answer, `FAHRZEUGAUFTRAG` included, is stored with the car session and so in
`ediabas_session_report`'s readings, as when the owner reads it by hand). A fresh start first
prints where the vehicle order came from, as the sweep does. A module that does not answer is `no
answer`, never reported as missing. The exact lines:
[Messages of `ediabas_sweep` and `ediabas_census`](#messages-of-ediabas_sweep-and-ediabas_census);
how it runs: [The census](#the-census).

**Errors and refusals.** As the sweep: starts only in a car session and refuses (nothing sent)
without `battery.sweepStopBelowVolts` or `expectedModules`.

### `ediabas_drain_read`

The standard drain read in up to three steps, each with the checks of the tool whose code it runs
(policy, pre-flight, the telegram check, the silent list, the stores). Engine request: `jobs`,
through `ediabas_jobs`' and `ediabas_read_faults`' own code.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `ecus` | 0 to 5 more SGBD or group names | none | more modules whose fault memory step 2 reads; `N62_TUE` or `KGM_60` among them is not read twice |
| `budgetSeconds` | integer, 10 to 30 | 25 | seconds this call may use |

**The steps.**

1. One request of `KGM_60` `STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1` and `_BLOCK_3` and `N62_TUE`
   `STATUS_SYSTEMCHECK_PM_INFO_1`, `_PM_INFO_2` and `STATUS_IBS_MESSWERTE`.
2. `ediabas_read_faults` with `details` on `N62_TUE` and `ecus`.
3. `ediabas_read_faults` with `includeInfoMemory` and `details` on `KGM_60` alone.

A step is skipped when the current car session's stored reads already hold it (a read stored under
the name asked for or the variant that answered: step 1 every job of its request; step 2 `FS_LESEN`
of each module, step 3 `KGM_60` `FS_LESEN` and `IS_LESEN`, each fault list only with the stored
`FS_LESEN_DETAIL`/`IS_LESEN_DETAIL` of every code `ediabas_read_faults` with `details` would ask
for from it, fault details first and at most 20, so a list read without details, as a sweep reads
it, does not count; a list with no fault needs none), or when this server has already run it to its
end in this car session (remembered in the process, by car session; step 2 only with the same or
fewer `ecus`). A step that ran but did not store a read is not run again in that car session; a
step the client cancelled or that ended with a final-class error is not remembered, and the next
call runs it again. After its first step a call starts another only when 12 s more (a step's worst
case, measured at the car) still fits its budget, judged again as the step's first request is
written to the engine: a step that waited too long behind another tool's request is not sent and
stays a step left. A call with no step left sends nothing.

**Returns** one line per step done in the call, the reads it did not store, then the steps left;
when no step is left, a completion line, this call's step lines and warnings, the not-stored lines,
then `ediabas_changes`' text for this car session (or its text for nothing to compare) and `Full
views: ediabas_session_report.` The exact lines:
[Messages of `ediabas_drain_read`](#messages-of-ediabas_drain_read).

**Errors and refusals.** A step that throws (a policy refusal, `job_would_latch`, …) ends the call
with that error, and its reads are not held. A refusal is not retried: report it and do not call
again with the same `ecus`; the next call does a step again after a cancelled call or an error the
user has dealt with. After a final-class error in a step (a latch, `cable_in_use`, `job_timeout`,
`ediabas_request_lost`) no further step starts and the call ends with a `Stopped:` line. Starts
only in a car session: without one it refuses as the sweep does (`invalid_arguments`, nothing sent,
no health request). A second call while one runs is `ediabas_busy`.

**Stored reads (no car).** These read the Mac's own files and send nothing to the car. One model is
behind all of them (`server/src/readings.ts`), and behind the marks of
[what is new](#new-since-the-last-visit):

- **One module.** All reads one SGBD answered are one module's, whatever name they were sent to: the
  SGBD's own (`N62_TUE`) or a group's (`D_MOTOR`, `D_0012`). When the two reads compared were sent to
  two different groups, the line says so: `(asked as D_MOTOR, the earlier read as D_0012)`.
  The one exception: when one visit holds the same job with the same arguments sent to two groups
  (`D_A` and `D_B`, both answered by `SAME`), they are two modules, a left and a right one say. Each
  is then headed `SAME (asked as D_A)`, a read sent to `SAME` itself stands alone, and a look-up by
  `SAME` says `SAME was read as D_A and D_B, which are told apart: name one of them` (`told apart` in
  a trend cell, the sentence under the table; without `name one of them` where the view looks up a
  name of its own, as in the DME and KGM sections). That visit counts when the view looks at it: the
  visits compared, or shown; for the fault history every stored one.
  A name that another SGBD answered at the earlier read is still one module (replaced since); the
  line says `(the earlier read was answered by <SGBD>)`, and a code both hold prints `same code in both
  SGBDs: <code> <text>`, with no state or frequency compared: the number can mean another fault there.
  Nothing else is worked out between reads that two SGBDs answered (no counter, rate, distance, new
  row or new cycle), in any view: it prints `not compared: the earlier read was answered by <SGBD>`
  (`other SGBD` in a trend cell, the sentence under the table), and no older read stands in. SOC and
  IBS voltage give both states, each with its SGBD. A read whose SGBD the engine did not name counts
  as answered by the same one.
- **One visit.** Car sessions that started less than 6 h apart are one visit; the earlier read is the
  previous visit's, else the newest from a visit before that. A session file with no read that can
  be used (empty or cut off by a full disk, or unreadable) is not a session: it is never shown,
  counted or compared with, and named as `session` it is refused in words. When such a file is newer
  than the session shown, `ediabas_changes`, the two reports and the module check say `Passed over: the
  session file of <local start> holds no read that can be used.`
- **Details.** The detail read of a code is found by the module and by the code in its own set,
  whatever name it was sent to.

### `ediabas_changes`

Compares the newest stored car session (or the one named) with the previous one. Engine request:
none (reads the Mac's own stored sessions, `<dataDir>/sessions/`).

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `session` | a session start in UTC as stored, e.g. `2026-12-01T09:05:07Z`; at most 40 characters | the newest | the later session |

**Returns** `Comparing the car session of <local start> with <local start>.`: the previous session
is the newest that started at least 6 h earlier. Sessions that started less than 6 h before either
one are the same read split by a pause: they are merged into it (the newest read of each job wins),
the halves are never compared with each other, and that side reads `the read of <local start of the
earliest> (N car sessions merged)`. Every line names the two reads it compares (local times,
earlier first). Fewer than two usable sessions says so. Then, in order:

- **Car log** (with a car log, `<dataDir>/car-log.json`, any live event): `between the reads of
  <earliest read compared> and <latest read of the later session>:` with each event (`car_log_list`'s
  line, id included) or `no event logged`, then `out at <earlier read>:` and `out at <later read>:`,
  each fuse out then (`F51 since 2026-12-16 (time not given) (DWA_E65)`) or `no fuse logged as out`;
  a fuse out at the later read whose module answered in the later session adds ` — but DWA_E65
  answered in this session: log fuse_in if the fuse is back`.
- **`Faults` and `Info memory`** per module, under the name of the SGBD that answered (with the name asked where its groups are told apart, "One module" above) (`new`, `gone`, `still` with code and text; a still code's
  frequency when it changed: from the detail read when both sessions have one, else from the list
  read's `F_HFK`). A detail read of the session that states another state than the list is quoted on
  the line: `(the detail read says: …)`, or, when it was read before the list, `(a detail read at
  <local time>, before this list, says: …)`, since the state may have changed in between. A new
  entry whose state in the module's own words is "has not occurred", and for which no detail read of
  the session, earlier or later, states another, prints `new entry, has not occurred: <code> <text>`
  in place of `new:`, and its section (`Faults` or `Info memory`) then ends with a note that the
  entry is new but the module does not say the fault has happened.
- **`KGM wake-ups`** (block 3 rows not in the earlier read, by module; block 1 new records by
  address). A dated new wake-up row adds `; out: F36` for the fuses the car log has out at its time.
- **`Sleep cycles`** (`N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1`: `N new (count exact: K cycles
  overlap)`, then one numbered line per new completed cycle, decoded by its leading code (a value
  the table has no code for prints as stored), newest first, then `totals:` per code, largest
  first; `0 new`, or why the count cannot be told). Under the sleep cycles, when `KGM_60` block 3
  was read on both sides (from the same reads as `PM_INFO_1`), did not wrap, and the sleeps between
  dated wake-ups (rows under 60 min apart are one wake-up) since the earlier read number as many as
  the new cycles: `  estimate, paired in order (wake-up rows under 60 min apart are one wake-up):`,
  then per cycle `    1 <cycle text>: about <start> → <end>` (`no later than` each end when the
  times are upper bounds), `; out: F36, F51` for the fuses out at the sleep's start and `; then
  <event>` for each fuse event inside it; otherwise one line `  not paired with wake-ups: N new
  cycles, M sleeps between dated wake-ups` (or the wrap, or why no row is dated).
- **`Battery`** (`STAT_Q_SOC_AKTUELL_WERT` and `STAT_UBATT_IBS_WERT` old → new with the difference;
  the IBS voltage prints at most 3 decimals), then the charge counters and the engine-off average
  ([Messages of `ediabas_changes`](#messages-of-ediabas_changes)).
- **`Mileage`** (dash `KOMB60 STATUS_GWSZ_ANZEIGE` and the DME, on the dash scale with
  `odometerOffsets`, else marked `(module's own scale; no odometerOffsets entry)`; the distance
  driven, or `lower than the earlier read`).

A job the previous session lacks is compared with the newest stored session before it that holds it
(loaded only then), and that line adds ` (not read in the session of <previous session's start, to
the minute>)`; a read missing on a side otherwise prints `not compared: <SGBD JOB> not read in this
/ the previous / either session`, and for a fault or info memory read of a module a fuse out in the
car log unpowered at that read, ` (F51 out since 2026-12-16, car log)`.

### `ediabas_session_report`

A stored car session as markdown. Engine request: none (reads the Mac's own stored sessions,
`<dataDir>/sessions/`).

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `session` | a session start in UTC as stored, e.g. `2026-12-01T09:05:07Z`; at most 40 characters | the newest | the session |
| `save` | boolean | false | also save the report to the captures folder |

**Returns** `# Bridge session <local start>`, a line naming the car sessions merged into it when the
read was split by a pause (less than 6 h before it; their reads are shown too), then:

- `## Changes since <local time of the previous session>`: the text of `ediabas_changes`, or why
  there is none. It comes first, so a report cut to the text budget keeps it.
- `## Faults`: one `###` per ECU with `Read <local time>.`, the time of its `FS_LESEN`, and the fault
  table in a fenced block, each code's stored detail under its row. A detail read before the table
  is headed `detail (read <local time>, before this table):`, and a different state in it is not
  noted as a disagreement: the state may have changed in between.
- `## Info memory`: the same for `IS_LESEN`.
- `## Readings`: every other read in its usual view, in a fenced block; `KGM_60` block 3 checked
  against the earlier block-3 read the Changes section compares it with, and block 1 dated from the
  session's own block 3 with the same check, so both sections give one quality for one counter. A
  line under the heading names the reads whose [value meanings](#value-meanings) may be missing.
- `## OBD logs`: only with `obdReader` set, and only when a log was started on the same local day as
  the session or one merged into it: a line per log, oldest first, with its name, label, preset,
  start, length and whether it has an end line; the recorder is not asked.

No session stored says so.

With `save: true` the result starts `Saved to <path>.` (first, so a report cut to the text budget
keeps it; the file holds all of it): the file is `bridge-session-YYYY-MM-DD-HHmm.md` (the session
start, local time) in the captures folder (`capturesDir` in `config.local.json`, default
`<dataDir>/captures`), then `-2`, `-3` … when the name is taken; an existing file is never
overwritten and the folder is created.

**Errors and refusals.** A captures folder that cannot be created or written (permissions, a file in
its place) is a `config_error` naming the folder and the failing path.

### `ediabas_visit_report`

One HTML file of a stored visit, for a reader with neither Claude nor the bridge (a mechanic, the
owner a year later). Engine request: none (reads the Mac's own files: the stored sessions, the car
log, `trend-seed.json` and, with `obdReader` set, the OBD logs; no recorder is asked).

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `session` | a session start in UTC as stored; at most 40 characters | the newest | the session; those of its read are merged in, as in `ediabas_session_report` |
| `vin` | boolean | false | show the VIN, when a stored read holds it |

**The file** is `bridge-visit-YYYY-MM-DD-HHmm.html` (the session start, local time) in the captures
folder, then `-2`, `-3` … when the name is taken; never over a file. It opens offline in any
browser: no script, no link, no image, and a content policy under which nothing is loaded. In order:
the visit in figures; Faults and, when it was read, Info memory (each entry's code, the module's own
text, its state, frequency, mileage, conditions and stored detail; a detail read before the list
says so, with its state when that differs, and an entry the list calls "has not occurred" but a
detail read does not is counted apart in the figures); the changes since the visit before (new, gone
and changed entries; the unchanged ones as a count); the car log between the two; battery and
voltage over the last 10 stored reads up to this visit; and the OBD logs of the same local day (at
most the newest 10), each with up to three charts and their values. A section with nothing to show
says so or is left out. Other reads (idents, status jobs) are not in it; the file gives their
number. Readings only: no verdict and no advice.

**The VIN** is left out unless `vin: true`: raw telegrams are dropped, and every stored value, note
and label loses a VIN that any stored session holds, its last seven characters, anything shaped like
a VIN (a 17-character part number goes too) and any of them as hex bytes. The last seven alone are
not recognised when no stored read holds the whole. Names, plates and other text typed
into car log notes, hand-kept rows and log labels are shown as written.

**Returns** `Saved to <path>.`, then what the file holds, a line each, and what to check before it is
passed on. No session stored says so and writes nothing.

**Errors and refusals.** A captures folder that cannot be written is a `config_error`, as in
`ediabas_session_report`.

### `ediabas_fault_history`

One timeline per fault code across the hand-kept seed and the stored car sessions. Engine request:
none (reads the Mac's own files: `<dataDir>/fault-history-seed.json` and the stored sessions).

**Arguments.** At least one of `ecu` and `code`.

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `ecu` | SGBD or group name | none | the module: every read sent to the name or answered by it |
| `code` | hex, 1 to 6 digits, `0x` optional | none | one fault code |
| `includeInfoMemory` | boolean | false | also show the info memory (`IS_LESEN`) codes |

**Returns** one timeline per fault code, oldest first: `date time | source | state | frequency |
dash miles | note`. A row is hand-kept (the seed file) or a bridge car session; a session where the
module's `FS_LESEN` read OKAY and the code was not in it says `not in memory at this read` (and,
after a row in memory, `gone since <date>; cleared or self-healed — the read does not say which`); a
session where the module was not read is no row, only the count `not read in N sessions`. With only
`ecu`, one block for every code that module ever had; a module that was read but never had a fault
prints `<ECU>: read in N sessions, no faults stored; not read in M sessions (<dates>)`, one never
read `<ECU>: not read in any stored session`. A module counts by the variant that answered (a read
through `D_MOTOR` counts for `N62_TUE`), and a group name as `ecu` shows the modules that answered to
it, after a line `D_MOTOR: answered by N62_TUE; the history is kept under that name.` Two groups
told apart ("One module", above `ediabas_changes`) have a block each; asked for by their SGBD's name,
both are shown, also one without faults. A line above such blocks says why there are two, whatever
was asked for, and they say `not read under this name in N sessions`: such a session can hold a read
of the module under another name. A row of a session
where another SGBD answered the name ends `answered by <SGBD>`, and a code gone since then says `the
module was replaced, or answers under another SGBD`. The header of each code is `<ECU> <code> — <text>`: the
text from the newest bridge read that had the code, else the seed note, else `(no text)`
(`ediabas_fault_text` is not called). A frequency of -1 prints `not counted`. A bad seed file is
named in the first line and not used.

**Errors and refusals.** `invalid_arguments`: neither `ecu` nor `code`, or a `code` that is not hex.

### `ediabas_module_check`

The expected modules against the ones that answered. Engine request: none (reads the Mac's own
files: the stored order, the copy `vehicleOrder.file` names, the stored sessions and
`sweep.json`).

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `session` | a session start as `ediabas_changes` takes it, at most 40 characters; blank is not given | see below | the read to check |

The default is the sweep while it is not finished (not final) or while its newest session is in the
newest stored read, else the newest session with the sessions of its read. The default for a sweep
counts every car session the sweep read in.

**Returns**, in order:

1. What was checked: `Checked: sweep started <time> (sessions <times>)` or `Checked: car session
   <time>`.
2. The line for the vehicle order ([The vehicle order](#the-vehicle-order)): its source, written or
   read time, chassis, type, option codes and how many are mapped (`Vehicle order read from the car
   (CAS C_FA_LESEN) <time>: …` or `Vehicle order from the copied fa.trc (<path>), written <time>: …
   It is a copy: it does not change when the car is recoded.`; the order read from the car is the
   module's stream as EDIABAS returns it, decoded by BMW's `FA_STREAM2STRUCT`). When that order is
   the one read from the car, `vehicleOrder.file` is set too and the two option-code sets differ,
   `Vehicle order: the car's order and the copied fa.trc differ: +<codes only in the car's order>
   -<codes only in the copy>` (information, not a warning; silent when they are equal; when the copy
   cannot be read or is not a whole order, `Vehicle order: the copied fa.trc was not compared with
   the car's order: {why}.`).
3. The sections `Expected and answering`, `Expected but silent` (silent in the sweep only; the
   stored sessions hold no failures), `Expected, not read in this session`, `Answering but not expected`,
   `expectedSilent`, `Option codes with no byOption entry`; an empty section is left out.
4. One line per `optionChecks` entry in `config.local.json` (for example
   `[{ "code": "322", "label": "Comfort Access" }]`): `$322 Comfort Access: in the vehicle order
   (read from the car (CAS C_FA_LESEN) <time>)` (`copied fa.trc, written <time>` from the copy,
   which can be stale after a recode) or `… not in the vehicle order (…)` (`not checked (no vehicle
   order)` without one). The vehicle order is what was ordered: "not in the vehicle order" means not
   ordered, not "not fitted", and the bridge never maps an option code to a meaning (the label is
   the owner's).

No vehicle order: `No vehicle order (<each source tried and why it gave none>): only "always"
modules are expected.`, then what to do (with `vehicleOrder.ecu` set, read it from the car:
`ediabas_job <ecu> C_FA_LESEN` with the ignition on; or set `vehicleOrder.file`), and checks the
`always` modules only.

**Errors and refusals.** A `session` that matches no stored session is `invalid_arguments`, listing
the stored ones.

### `ediabas_trend`

A table of battery and wake-up values across the stored reads and the hand-kept rows. Engine
request: none (reads the Mac's own files: the stored sessions, `<dataDir>/sessions/`, and
`<dataDir>/trend-seed.json`).

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `last` | integer, 1 to 30 | 10 | how many of the newest stored reads |
| `save` | boolean | false | also save the table to the captures folder |

**Returns** `Trend: N stored reads (M older not shown) and K hand-kept rows, oldest first.`, then a
markdown table, one row per stored read (sessions less than 6 h apart merged, as `ediabas_changes`
merges them) and one per seed row, oldest first, then one source line per column. A value not read
prints `–`, never 0. The columns:

| Column | What |
|---|---|
| `Date` | the date |
| `Source` | `bridge <session start in UTC>` / `hand: <the seed's source>` |
| `Car-on` | first → last stored read, local |
| `Dash mi` | `KOMB60 STATUS_GWSZ_ANZEIGE`; an all-ones value is `no stamp` |
| `Q SOC (Ah)` | `N62_TUE STATUS_SYSTEMCHECK_PM_INFO_2` `STAT_Q_SOC_AKTUELL_WERT`, Ah in this module; bridge rows only |
| `SOC % (hand)` | the seed's `soc`; hand rows only, never a module value |
| `SOC fit` | `STAT_SOC_FIT_WERT`, % |
| `Sleep (newest 3)` | `PM_INFO_1` completed-cycle codes, newest first; a `Sleep codes:` line under the table gives each code seen with the module's stored text |
| `New cycles` | `PM_INFO_1` completed cycles new since the newest earlier bridge row that holds that read (the read before the first row, then older stored sessions), then the codes other than 0 with their counts, e.g. `2: 1× 80–200 mA`; the count alone, e.g. `2`, when every new cycle is code 0; `0`; `?` when either read is missing; `not compared` when either read has no completed-cycle values or the two have different counts; the not-countable text as `ediabas_changes` prints it, `N or more new cycles (the record repeats, so the count cannot be told)` or `more than 23 new cycles, or the record was reset` |
| `Off-drain mA (calc)` | the engine-off average since the same earlier read, calculated by the bridge as in `ediabas_changes`, whole mA; `–` when it cannot be calculated, `?` with no earlier row holding the read; hand rows `–` in both |
| `IBS V` | `STATUS_IBS_MESSWERTE` `STAT_UBATT_IBS_WERT` |
| `Resting V` | hand rows only |
| `Wake rows new` | `KGM_60` block 3 rows not in the previous bridge row's read, by module, `(buffer wrapped)` when rows are gone; `?` when either read is missing |
| one per `trend.codes` entry | `present` / `stored` / `absent` / `not read`, else the module's own state phrase; an `info` code adds the frequency from its `IS_LESEN_DETAIL` (`config.local.json` `trend.codes`) |
| `Notes` | bridge rows: the car log's events since the previous bridge row, without ids, `; ` between, cut at 200 characters with `…`; hand rows: the seed's note |

The seed file is a JSON list of `{date: "YYYY-MM-DD", dashMi?, soc?, restingV?, ibsV?, note?,
source}` (date and source required, numbers finite); a bad file is one line and the bridge rows
still print. With older reads not shown, seed rows before the first shown read are left out. With
`save: true` the text is also written to the captures folder as `bridge-trend-YYYY-MM-DD-HHmm.md`
(now, local; `-2`, `-3` … never overwriting) and the result starts with `Saved to <path>.`

<a id="car-log"></a>**Car log.** What the owner did to the car, dated: a fuse out or in, locked, a
drive. The three tools read or write one file on the Mac, `<dataDir>/car-log.json`; nothing is sent
to the car, no engine is started, and neither the job policy nor the pre-flight is involved. Every
call is audited. The file and how the views use it: [The car log file](#the-car-log-file).

### `car_log_add`

Records one event.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `kind` | `fuse_out`, `fuse_in`, `locked`, `unlocked`, `drive`, `battery_registered`, `faults_cleared`, `charger_on`, `charger_off`, `note` | required | what was done |
| `at` | ISO 8601 with a zone, `YYYY-MM-DD HH:MM` in the Mac's time, or `YYYY-MM-DD`; at most 40 characters | now | when |
| `item` | `F` and 1–3 digits | none | the fuse kinds only, and required there |
| `modules` | 0–8 SGBD names, each at most 64 characters | none | `fuse_out` only: the SGBDs the fuse powers |
| `note` | at most 200 characters | none | required for `note` |

**Returns** `Recorded: <event line>`, then the `Out now:` line.

**Errors and refusals.** `invalid_arguments`: a time more than 5 minutes ahead (a date: after
today), a local time that does not exist at a clock change (an ambiguous one takes the first), a
fuse kind without `item`, `item` or `modules` on another kind. `config_error` when the file exists
but is unusable or holds 2,000 events, or when another program keeps changing it; nothing is then
recorded.

### `car_log_list`

Lists the car log with the bridge's own sessions between the events.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `last` | integer, 1 to 200 | 30 | the newest events |
| `since` | `YYYY-MM-DD`, the Mac's time | none | only events from this date on |

**Returns** `Car log: N events, oldest first, …`, one line per event (`2026-12-16 12:46  fuse out
F36 (PGS_65_2); drain test  [e7]`; a date-only event prints `2026-12-16 (time not given)`), and
between them, from the oldest event shown on, the bridge's own cable sessions (first to last stored
read of a session in `<dataDir>/sessions/`) and reader logs (`<dataDir>/obd-logs/`) as `2026-12-16
13:00–13:10  bridge: cable session`; then the `Out now:` line (`Out now: F36 since 2026-12-16 12:46
(PGS_65_2); F51 since 2026-12-16 (time not given) (DWA_E65).` or `No fuse is logged as out.`). An
unusable file is named first and read as empty.

### `car_log_remove`

Marks one event removed.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `id` | at most 20 characters | required | as `car_log_list` prints it, e.g. `e7` |

**Returns** `Removed: <event line>`, then the `Out now:` line. The event stays in the file with
`removed` set and is used nowhere.

**Errors and refusals.** An unknown or already removed id is `invalid_arguments`; `config_error` as
for `car_log_add`.

<a id="obd-bluetooth-reader"></a>**OBD (Bluetooth reader).** An optional second way into the car: a
Bluetooth ELM327 OBD-II reader in the car's OBD port, read either over the Mac's serial device for
it (SPP) or over Bluetooth LE through the `obd-ble` helper (macOS only;
[obd-ble/README.md](../obd-ble/README.md); it has not been run against the real reader). It reads
generic OBD-II only (service 01 current data, 03/07 codes, 02 freeze frame, 09 VIN), and nothing of
it goes through `ediabasd`, the K+DCAN cable or the job policy. The tools are registered only when
the settings file has `obdReader` ([The `obdReader` setting](#the-obdreader-setting)). Each tool is
an op of the recorder, `obdlogd` ([The OBD recorder](#the-obd-recorder)). Every `obd_*` tool is
`readOnlyHint: true`; the five that talk to the reader (`obd_health`, `obd_read`, `obd_read_dtcs`,
`obd_log_start`, `obd_log_stop`) have `idempotentHint: false`.

### `obd_health`

Checks the reader. Recorder op: `health`.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `fullVin` | boolean | false | print the whole VIN |

**Returns** the reader's path, ELM version (`ATI`), protocol (`ATDPN`), the voltage at the OBD port
(`ATRV`; first a
`WARNING: battery {v} V (ATRV, at the OBD port) is below {warnBelowVolts} V: keep this read short; there is no charger at the car.`
line when it is below `battery.warnBelowVolts`), the modules answering `0100`, the supported PIDs by
key and name (then the supported ones not in the bridge's table, by hex, and, when one of 06 to 09
and 11 is not in the car's list,
`PIDs the car does not list are still read when asked: on this car the engine answers 06 to 09 and 11 though its list omits them.`),
the VIN (`09 02`), its last four characters only unless `fullVin` is true (`ends in 1234 (the rest is
not shown; fullVin: true prints it)`), or "no answer", whether a log runs; the last line is always
`Unplug the reader when the car is parked: it draws up to 15 mA with no power switch.`

### `obd_read`

Reads PIDs once. Recorder op: `read`.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `pids` | 1–12 keys such as `rpm`, `coolant`, or hex such as `0C` (each 1 to 16 letters, digits or `_`) | required | the PIDs |

**Returns** the port voltage (`ATRV`) is read first: below `battery.warnBelowVolts` the answer
starts with the same `WARNING: battery …` line as `obd_health`. Then one line per PID: name, key,
hex, value and unit, or `NO DATA` (with why when the reader said something else, or nothing in
time). Speed prints in mph with km/h in brackets, a distance in miles with km. `fuel_status` prints its
code and what it means: 1 open loop, engine not warm enough; 2 closed loop; 4 open loop, engine load or
fuel cut; 8 open loop, system fault; 16 closed loop, fault in an O2 sensor. When fuel trims are read
together with an open-loop status, a last line says that they say little about the mixture. The freeze
frame and `obd_log_status` print values the same way.

PIDs 34 to 3B (`lambda_i_b1s1` … `lambda_i_b2s4`) give the equivalence ratio of a wide-band O2 sensor
that reports a current; the current itself is not decoded. The owner's DME lists 34 and 38: that
they are the sensors before the cats of banks 1 and 2 is the standard's numbering, not yet checked at the car.

When several modules answer a PID the value is the engine module's (`12`), else the first one's.

**Errors and refusals.** An unknown PID is `invalid_arguments`. A PID that times out is `NO DATA`,
not `obd_timeout`.

### `obd_read_dtcs`

Reads the MIL, the stored and pending codes and the freeze frame. Recorder op: `dtcs`.

**Arguments.** None.

**Returns** `ATRV` first, with the same warning line; the MIL (bit 7 of `01 01`'s first data byte),
on when any module says so, and the stored-code count, all modules' together; a line for each module
that answered `01 01` with its own (`  module 12: on, 2 stored codes`); stored (`03`) and pending
(`07`) codes per module; the freeze frame (`02`, frame 00), `Freeze frame (02, frame 00) of module
12, stored with P0128:`: the module that holds one (the engine's, `12`, when more than one does), the
code that stored it and the PIDs that module answers (the first PID with no answer in time ends it,
said in a line, so a silent reader is not asked the other PIDs). Codes only, no code text.

In the recorder's result, `mil` (true, false, or null with no answer) and `count` are the car's;
`modules` (`[{source, mil, count}]`) and `freezeFrame.source` are optional: a recorder from an older
version leaves them out, and gave the first module's answer only. The text then has no module lines.

### `obd_log_start`

Starts a log. Recorder op: `logStart`.

**Arguments.** `preset` or `pids`, not both.

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `preset` | `drive`, `warmup`, `trims`, `coldstart`, `warmidle` | `drive` | a PID set; `coldstart` (key-on idle and warm-up): no `maxMinutes` means 10; `warmidle`: a warm engine at idle |
| `pids` | 1–12 keys or hex | none | your own PID list, weight 1 each |
| `label` | ≤ 40 characters | the preset | a label for the session file name |
| `maxMinutes` | integer, 1–600 | none | stop the log after this many minutes |

**Returns** the session name, preset and label, each PID with its weight and an estimated rate (from
5 requests a second, as the reader's own rate is not measured, said as an estimate), the voltage
every 10 s, and how the log ends (`obd_log_stop`, the time limit, or 10 minutes with the engine
off). With the live page on, one more line gives its address
([the live page](#the-obd-recorder)).

When the reader is still open from an earlier call or log ([The OBD recorder](#the-obd-recorder)), the car is asked once (`0100`) before
the log starts, as it is when the reader is opened: the ignition may be off since. With `NO DATA` it
is asked once more, as a reader whose bus went quiet may only then try to open it again.

**Errors and refusals.** `obd_busy` while a log runs. `obd_bus_init_failed` when no car answers, and
`obd_timeout` when the open reader does not: nothing is recorded. `cancelled` when `obd_log_stop` came while the
reader was still being opened or the car asked: no log was started and no session file is left. Both `preset` and `pids` is
`invalid_arguments`.

### `obd_log_status`

The running log. Recorder op: `logStatus`. Never starts a recorder.

**Arguments.** None.

**Returns** the running log: session, preset, label, start, time so far (with a time limit also `of 4 min; it stops by itself in 2 min 08 s,
so do not stop it before that unless the user asks`), samples, gaps, each PID's
rate and last value (the engine's; until it gives one, the first other module's that did, marked
`(module 18)`); else how the last one ended; with no recorder, "No OBD log is running (the OBD
recorder is not running)." While the live page is up, the running log's answer and the ended one's
end with the line that gives its address ([the live page](#the-obd-recorder)).

### `obd_log_stop`

Stops the running log. Recorder op: `logStop`. Never starts a recorder.

**Arguments.** None.

**Returns** `OBD log stopped: {session} ({reason}).` and the session's summary (a log stopped before its
time limit: `(stopped by the user at 1 min 52 s of 4 min)`, and the summary's end event says the same). The
reader stays open for the next call ([The OBD recorder](#the-obd-recorder)). With no log running,
`No OBD log was running, so nothing was stopped.` (then the last log's summary if the recorder ran
one), or `No OBD log was running (the OBD recorder is not running), so nothing was stopped.`; for a log that
was still starting, `The OBD log was still starting (the reader was being opened), so it was stopped
before it recorded anything.`, at once, without waiting for the reader (the waiting `obd_log_start`
answers `cancelled`); when a new log was waiting for a stopped one to close, the first line and `A new OBD log was
waiting to start after it: that one was stopped before it recorded anything.`; every answer ends with
`Unplug the reader when you are done: it keeps the engine and gearbox modules answering with the key out.`

### `obd_log_list`

The stored OBD logs. Recorder op: `logStatus` (only when a session has no end line, and only if a
recorder answers).

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `limit` | integer, 1–100 | 20 | at most this many sessions |

**Returns** the sessions in `<dataDir>/obd-logs/`, newest first: name, label, preset, start, length,
size, and `ended`, `recording now`, or `ended without an end line` (a recorder killed mid-log).

### `obd_log_read`

A stored log's summary. Recorder op: none (reads the file; `logStatus` only for a session with no
end line).

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `session` | 1 to 200 characters | required | a name as `obd_log_list` gives it; anything else, a path included, is `invalid_arguments` |
| `from` | an offset such as `+06:30` or an ISO time, at most 40 characters | the log's start | window start |
| `to` | as `from` | the log's end | window end |
| `bucketSec` | integer, 1–86400 | about 20 buckets (with `pids`, about 60) | bucket width in seconds |
| `pids` | 1–6 keys (`volts`: the port voltage) or hex | none | answer with these PIDs as a table to chart, in place of the summary |

**Returns** the summary: a header, a per-PID table, events (thresholds, with the port voltage's low
mark at `battery.warnBelowVolts`, else 12.2 V; steps; gaps; the end or its absence) and
min/mean/max per time bucket. Speed is in mph (the file, the `pids` table and the CLI's CSV hold km/h).
Under the table a log with `fuel_status` has a line that counts its readings by meaning, and, when it
holds fuel trims too, one that says when open loop was first and last read. Readings of a module other than the engine (`src` in the file) have a
row and a bucket column of their own, `rpm/18` for module `18`'s `rpm`; a log of 0.17.0 has no `src`,
so there another module's value can stand among the engine's ([The OBD recorder](#the-obd-recorder)). For a `coldstart` log, after the events, `Cold start (readings
only):` (then a `Modules:` line when another module's readings were left out or used) with idle speed per 10 s for 2 minutes, coolant per minute with its calculated rise and the
time to 80 °C (or the last value), and fuel trims per minute for both banks (the exact rules, what is cut and the 30-minute cap:
[obd.md](obd.md#a-cold-start-log)); "This log is still recording …" first when it is.

With `pids`, a series: the log and window, the bucket width, each column's name and unit, a PID with
no reading in the window (left out of the table), the gaps with their start and length, and a line
when the log has no end line; then a blank line and CSV with the columns `time` (the bucket's
start, ISO 8601 UTC), `offset_s` (seconds from the log's start) and one per PID by its key, each
value the PID's mean in the bucket to four significant figures (`fuel_status`, `o2_present` and
`obd_standard` are codes: the last reading). An empty cell is a bucket with no reading. A gap splits
the bucket it falls in and leaves a row with no values, however short it is, so no value mixes its
two sides and no line is joined across it; over 30 s with no reading does the same. The first row,
and the first after a gap, has the time of its first reading. After the Mac slept, `time` is the wall clock's and
`offset_s` the monotonic one's, which may have stood still: give `from` and `to` as offsets then. A column holds one module's readings: the engine's
when it has any in the window, else those of the module that answered first; a `Modules:` line then
says whose they are and how many were left out. No reading of any PID asked for: a line saying so and what the
window holds, no table.

**Errors and refusals.** `invalid_arguments`: a session that is not a name `obd_log_list` gives, a
file that is not an OBD log, a `from` or `to` that is neither an offset nor an ISO time, or a `to`
before `from`, or an unknown PID in `pids`.

### `obd_log_compare`

The fuel trims of two stored logs by operating cell. Recorder op: none (reads the two files;
`logStatus` only for a session with no end line). Never starts a recorder.

**Arguments.**

| Argument | Type and range | Default | Meaning |
|---|---|---|---|
| `a` | 1 to 200 characters | required | the first session (the earlier or baseline log): a name as `obd_log_list` gives it; anything else, a path included, is `invalid_arguments` |
| `b` | 1 to 200 characters | required | the second session, as `a`; the difference given is `b − a` |

**Returns** readings only, no verdict. A line per log: name, label, preset, start, length, and the
filters applied to it. The filters are warm (coolant at or above 80 °C) and closed loop (fuel
system status 2; the log holds the first fuel system's status only, so both banks are filtered on
it), each applied only when the log holds that PID and said when it does not; `Note: the two logs
are not filtered alike.` when they differ. Then the short-term trim samples each log had, how many
were used and why the others were not (`no RPM near`, `no load near`, `no coolant near`, `cold`,
`no fuel status near`, `open loop`, `no long-term trim near`). Then one table per bank: per cell
and per log n, mean short-term, mean long-term and mean total trim (short + long), then the
difference of the totals, `b − a`. The cells are an RPM band (under 1000, 1000 to 1999, 2000 to
2999, 3000 and over) and a load band (under 30, 30 to 59, 60 and over), or the RPM band alone
when either log has no load. A cell with fewer than 10 samples in either log has `too few` in
place of the difference; a bank where only one log has the long-term trim has `n/a`, since that
log's total is the short-term trim alone. Each short-term sample is joined to the nearest RPM and
load within 5 s, fuel system status within 15 s, and coolant and long-term trim within 60 s,
never across a gap. Each PID's readings are one module's: the engine's when the log has any, and an
`a, modules:` or `b, modules:` line says what was left out. A log with no short-term trim: one line saying so and no table. "Log … is
still recording; it is compared up to now." first when one is.

**Errors and refusals.** `invalid_arguments`: a session that is not a name `obd_log_list` gives, a
file that is not an OBD log, or the same session as both `a` and `b`.

## Rules the server enforces

### Policy first

`ediabas_job`, `ediabas_jobs`, `ediabas_watch`, `ediabas_read_faults`, `ediabas_sweep`,
`ediabas_census`, `ediabas_drain_read`, `ediabas_vehicle_status` (every reading) and
`ediabas_describe` (its `ecu`, and `job` for shape only) are checked against `policy/policy.json`
on the Mac before any request goes to the engine. A refusal never reaches the engine. If the policy
file is missing or invalid (including unknown or duplicate keys, which the engine also refuses),
every `ediabas_*` tool refuses with `policy_unavailable`. Each `ediabas_*` call also reads the
engine's `health` first and refuses with `policy_mismatch` when the engine's policy file hash
differs from this Mac's ([Before a request](#before-a-request)).

### Before a request

Each `ediabas_*` call that reads an SGBD file or the car first reads the engine's `health` and
refuses with `policy_mismatch` when its policy hash differs from the Mac's or it reports none, then
with `gate_mismatch` when the engine's frame gate is not built from this Mac's
`policy/telegrams.json` (its `gate.list` is not the first 12 hex digits of the Mac's SHA-256,
`gate.matches` is false, the engine reports no gate, or the Mac cannot read its own file). A tool
that sends jobs also checks the latch, that the engine's state folder comes from `stateDir` in its
config, that the latch can be kept on disk, that the engine reports what it sends and that this
Mac's own telegram rule loaded (`checkEngineHealth` in `server/src/engineHealth.ts`). When the engine was
started afresh for a request that runs a job (the first request, or after the engine exited), the
same checks run once more on the new engine's `health` before its first job line is written. The
checks feed the approvals watch, naming `reviewedJobs in ediabasd's config on this Mac`. `ediabasd`
takes one request at a time and the server never resends one; if the engine exits or stops
answering, the next call starts a fresh one.

### The pre-flight

After the policy and `health`, and before the job goes to the engine, every path that sends a job
(`ediabas_job`, `ediabas_jobs`, `ediabas_watch` once before its first run, `ediabas_read_faults`,
`ediabas_vehicle_status`, the drain read per step, and the sweep and census per module) judges the
job's code, read from its SGBD file, with the Mac's copy of the telegram rule. The pre-flight's job
code, value meanings, `ediabas_fault_text` and `ediabas_find_jobs` are the engine's `describeFile`
too, so the pre-flight checks every job against the same telegram rule the engine's frame gate
enforces, and refuses with `job_would_latch` before the gate would latch. A job whose code holds a
request the gate would refuse is not sent (`job_would_latch`, under [Errors](#errors)); one it
cannot read is sent as before. The verdict is cached per `ECU:JOB` in
`<data dir>/preflight-cache.json`, dropped when the engine's name and version, the `telegrams.json`
hash, the server's code analyser or the engine's Ecu folder changes;
a verdict is also judged again when its SGBD file's content
changes ([safety.md](safety.md#the-pre-flight-telegram-check)). `config.local.json`
`preflightExceptions` lets a named job run after a `WARNING: pre-flight would block this (…);
allowed by preflightExceptions: <reason>` line, and `"preflight": "warn"` lets every such job run
after `WARNING: pre-flight: <detail>` (in a batch the line names the job). The two settings are
`preflight` (`"enforce"`, the default, or `"warn"`) and `preflightExceptions`
(`[{ "job": "ECU:JOB", "reason" }]`), read at start-up. Details:
[safety.md](safety.md#the-pre-flight-telegram-check).

### The vehicle order

`ediabas_module_check`, `ediabas_sweep` and `ediabas_census` take the vehicle order from the order
last read from the car when `vehicleOrder.ecu` is set (`C_FA_LESEN` on that module, by
`ediabas_job` or at the start of a fresh sweep or census, decoded on this Mac and kept in
`<data dir>/vehicle-order.json`, used only while `vehicleOrder.ecu` is set), else from the copy
`vehicleOrder.file` names on the Mac; without either only `always` modules are expected. The source
and its written or read time are printed with every use. The copy says `copied fa.trc` and can be
stale after a recode.

### The sweep

`ediabas_sweep` sends `FS_LESEN` to each module with `timeoutSeconds: 10`, in groups (below),
never `FS_LESEN_FUNKTIONAL`. Every job is policy-checked first; a refused module is marked `error` with
the refusal and skipped, and the others go on (unlike `ediabas_read_faults`). It needs a car session
already running (a read from the car in the last 5 minutes, normally `ediabas_vehicle_status`),
`battery.sweepStopBelowVolts`, a non-empty `expectedModules` and a data folder, or it refuses and
sends nothing.

**State and resume.** The state is `<data dir>/sweep.json`, written after every module. A call
resumes a sweep that is not final, started under 12 h ago and has the same module list; a changed
list from the same source of the vehicle order (the state keeps the source it started with) is
refused (`invalid_arguments`, with what changed) until `restart: true`, and a resume whose order now
comes from another source keeps the sweep's own list and says so (`the vehicle order's source
changed since the sweep started (then: …; now: …)`); a sweep that stopped for good (final, not
done) is refused, nothing sent, with its reason and time until `restart: true`; a done or older
sweep starts a new one. Modules that were silent in the last sweep go last; `expectedSilent`
modules are not sent. A module the car log has unpowered now (a `fuse_out` naming it, no later
`fuse_in`) is still sent (the fuse may be back and not logged); when it does not answer its line
reads `DWA_E65: silent (no answer), expected: F51 out since 2026-12-16 (car log)`. A settings entry
for the same module wins.

**The start of a call**, in this order: the config checks and the refusal of a final stop (nothing
sent), the health check (latch, policy hash, gate; nothing sent), then on a fresh run with
`vehicleOrder.ecu` set and a car session open the one vehicle order read (`C_FA_LESEN`: policy,
pre-flight, then the job with `timeoutSeconds: 10`; a would-latch verdict sends nothing and is a
note; the 10 min car-session limit and the budget are checked first, as for every job, and when
either would stop it the call ends there with `Vehicle order not read from the car: <reason>.` and
the loop's `Stopped: …` line, saving no run, so the next call is still a fresh run and reads the
order first; it is stored and extends the session; a final-class failure
stops the run for good, as on the first voltage read) and its offline decode (BMW's offline decoder
`FA FA_STREAM2STRUCT` on this Mac, whose final-class failure does the same), then the expected list
and the resume-or-start decision; without a car session nothing is sent and the call is refused as
above. Never on a resumed call, and never twice in one car session: an order already read from that
module in the current car session (by `ediabas_job` or an earlier call) is used, with the line
`Vehicle order already read from the car in this car session (CAS C_FA_LESEN, <time>): not read again.`
A refusal after the read went out (the first voltage read refused, say) says `Only the vehicle
order read (CAS C_FA_LESEN) was sent.` in place of `Nothing was sent.`, and the order's lines follow
it. The order read is a car read like any other: its answer, `FAHRZEUGAUFTRAG` included, is stored
with the car session and so in `ediabas_session_report`'s readings, as when the owner reads it by
hand.

**Groups.** The modules go to the engine in groups of up to six, each group one `jobs` request
([api.md](api.md#jobs)) whose items each carry the 10 s job timeout. So the cable is opened once per
group, not once per module. The request carries `startWithinSeconds`: no item starts later than a
single request could have started under the call's time budget and the car-session limit. An item
not started (`not_run`) leaves its module to do, and the call stops with the time budget. A module's
info memory and detail reads (`IS_LESEN`, `FS_LESEN_DETAIL`, `IS_LESEN_DETAIL`) are `job` requests of
their own, sent while its group's answer is handled. A skipped (`expectedSilent`) or refused module
takes no place in a group: its line is printed while the group is put together, so before the
group's module lines, and so are the group's pre-flight warnings and a `Battery …` line read as the
group's last item.

The groups need an engine that knows `jobs`' `startWithinSeconds`: the Zig engine built from the
same version of the repo. An engine that does not know it refuses the first `jobs` request whole
with `bad_request` (the engine's message `Unknown property 'startWithinSeconds'.`, parameter
`startWithinSeconds`), and that stops the sweep for good (below). The .NET reference engine does not have `startWithinSeconds`.

**The battery voltage** (`N62_TUE STATUS_IBS_MESSWERTE`, `STAT_UBATT_IBS_WERT`) is read as a
request of its own before the call's first request to a module, whenever the call has one to send: a
group, a second try, an owed read, or only `IDENT` reads (with `census: true`, modules whose
`FS_LESEN` the policy refuses and whose `IDENT` it allows). A low first reading sends nothing more.
After that it is read at least every six modules sent: a later reading rides as the last item of a
request when more will be sent after that request in the call; when six modules have been sent since
the last reading and that request carried none, the read runs as a request of its own before the
next one.

**A stop in the middle of a group.** The answers of a group's request are all in before any module
is handled, in order. A module whose own further read (info memory, fault details) hits a stop is
marked, with its line and the note of what was not read (`info memory not read (budget)`, `not
detailed (budget): …`), as without groups. Once a stop is known (an item of the request forced it,
or the voltage item did, or an earlier module's further read did), each module handled after it is
kept and marked when it needs nothing more sent; a module that still wanted a further read stays to
do, with no line, and the next call reads it again with its further reads. One exception keeps a
call from making no progress: when the stop is only the time budget and the call has marked nothing
yet (no module, no skip or refusal, no ident), the first such module is kept and marked with its
note, and the rule above applies to the modules after it. A module whose item was not sent (a "not
sent" code) or not run stays to do. A final stop from any item of the request takes precedence over
a stop that is not final, and any stop an item forces over the time budget of an item not run.

**A request that fails whole.** When a group's request fails as a whole with a final code
(`bad_request` included), a "not sent" code or the client's cancel, no module of the group is
marked and the stop applies as below. With any other code, each module that was sent is marked
`error` with that code, in one line (`M1, M2, M3: [code] …`), and the sweep goes on; a module whose
job would latch was never sent and keeps its own `[job_would_latch]` line and mark in place of that
error.

**Stops**, checked before every request (each counted at its 10 s worst case against the budget,
and at 30 s, with the engine's break and `ENDE` graces, against the car session), and again just
before it is written to the engine, since it may have waited there behind another tool's request.
A request stopped then was not sent: the call ends with the same stop, its modules stay to do, and
`startWithinSeconds` is counted from the same moment. The voltage reading a request rests on is from
the same call, so the budget bounds its age too:

- the call's `budgetSeconds` is used, counted from the start of the call so the vehicle order read
  and the health check count (call again);
- the car session is at 10 min (ignition off; resume another day or after charging);
- the voltage is below `battery.sweepStopBelowVolts`, or a later gate read fails;
- a "not sent" error (`config_error`, `ediabas_busy`, `policy_mismatch`, `policy_unavailable`,
  `cable_not_found`, `engine_unavailable`, `gate_mismatch`, `cable_unsupported`,
  `cable_permission` and `variant_changed`), or the client's cancel (`cancelled`), pauses it
  without marking the module.

These stops are not final: call again. A **final** stop needs `restart: true` once the cause is
dealt with: `telegram_not_allowed`, `telegram_check_unavailable`, `ediabas_unavailable`,
`cable_in_use`, `ediabas_request_lost`, `job_timeout` and `frame_refused` (the bridge has latched),
including on the first voltage read (any other failure of that read refuses the call and sends
nothing more). A `jobs` request of the loop (a group's request, an `IDENT` request, a request of
owed reads) that the engine rejects whole with `bad_request` is final too: no module of it is
marked or given its ident, the call's audit outcome is `bad_request`, and the stop reads `Stopped:
[bad_request] <the server's text for it> (<modules> <job>) — final: the engine may be older than
this server: update both together, then call ediabas_sweep with restart: true.` (`ediabas_census` in
the census's stop). For an engine without `startWithinSeconds` that is `Stopped: [bad_request] The
engine rejected the request as malformed (parameter startWithinSeconds). The engine said: "Unknown
property 'startWithinSeconds'.". Check the arguments. (CAS, CDC_E65 FS_LESEN) — final: the engine
may be older than this server: update both together, then call ediabas_sweep with restart: true.` A single job's `bad_request`, or one item's, is not final. After a stop nothing
more is sent. A call while another `ediabas_sweep` call is still
running (Claude Desktop gave up waiting and called again) is refused (`ediabas_busy`, nothing sent;
the same while an `ediabas_census` call runs).

**Module results.** `IFH-0009` marks the module `silent` and goes on, and the module gets one second
try after the rest of the list (unless it was also silent in the run this one replaced); `SYS-0008`
or `job_not_found` (the SGBD has no such job) marks it `no_job` and goes on; any other module error
marks it `error` and goes on. With `details` and `includeInfoMemory` it also sends `IS_LESEN` once
the group's answer is in, while that module's answer is handled, and then the detail jobs
(`FS_LESEN_DETAIL` for fault codes, `IS_LESEN_DETAIL` for info codes); one cap of 20 details (fault
details first) is shared by a module's fault and info details, and the rest are listed as not
detailed. An `IS_LESEN` with no answer (`IFH-0009`) prints `no info memory (IS_LESEN not
answered)`; any other `IS_LESEN` error prints its code and text in the module's line. Every read is
stored and extends the car session.

**With `census: true`** the sweep reads the census in the same pass, so the list is gone through
once, not twice. After a group's request has been handled, and with no stop, one more request asks
`IDENT` of the group's modules that are done and were neither silent nor skipped (at most six per
request; a module whose `FS_LESEN` the policy refused is asked too). The group's own request then
carries no voltage item: the `IDENT` request carries it, last, when more will be sent after it. A
module that gave no answer to `FS_LESEN` is not asked `IDENT` in that try, so a silent module costs
one wait per try, not one per job; if it answers its second try, its `IDENT` follows that group. An
`IDENT` the policy refuses marks that read `[job_not_allowed]`, not sent. The `IDENT` answers are
judged as `ediabas_census` judges them, and an answer that came back is kept whatever stop the
request gives. A read not sent or not run is owed: the call's stop leaves it, and the next call asks
the owed reads first, after the first voltage read, without reading `FS_LESEN` of those modules
again. A request of `IDENT` reads that fails whole follows the rule above: a final code, a "not
sent" code or a cancel leaves every read owed; any other code marks each read `error` with that
code. The choice is fixed when the sweep starts and stored in `sweep.json`: a resumed sweep keeps
it, and a call that passes `census` with the other value gets a note and goes on as started
(`restart: true` changes it). When the sweep is done, the census is printed, compared with the
newest stored census and stored in `<data dir>/census/` as `ediabas_census` does; the census tool's
own state file, `census.json`, is not touched. `ediabas_census` stays for a census alone.

### The census

`ediabas_census` runs on the sweep's loop with the same rules: with `vehicleOrder.ecu` set, the
vehicle order read (and its offline decode) of a fresh run first, as the sweep does, then the
groups of up to six modules per `jobs` request, the voltage read before the first module and at
least every six modules sent, the stop in the middle of a group and the request that fails whole as the sweep
has them, the pre-flight before every send,
the budget, the 10 min car-session limit, the same stops and final codes (`restart: true`), state
in `<data dir>/census.json` resumed as `sweep.json` is. To the modules it sends `IDENT` only (policy
checked); an `expectedSilent` module is skipped (a car-log one is not: its `no answer` gets the
log's reason, as in the sweep), a would-latch `IDENT` marks that module `[job_would_latch]` (not
sent) and goes on, `IFH-0009` is `no answer` and gets one second try after the rest of the list
(unless it was also silent in the run this one replaced), `SYS-0008` or `job_not_found` is `no IDENT
job in the SGBD` (`no_job`). A sweep and a census never run at once: a call while either is running
is refused (`ediabas_busy`, nothing sent). The finished census is saved to
`<data dir>/census/<finished-at>.json` and compared with the newest one before it.

### Files only

`ediabas_fault_history`, `ediabas_trend`, `ediabas_module_check`, `ediabas_changes`,
`ediabas_session_report` and `ediabas_visit_report` send nothing to the car.

### Timeouts and one call at a time

- Timeouts: 90 s for a request to the engine (its longest request, 80 s, and 10 s to spare;
  [api.md](api.md#how-long-the-mac-waits)); past it the engine is stopped and a job request
  is `ediabas_request_lost`.
- EDIABAS calls (every `ediabas_*` tool) are sent to the engine one at a time, in the order they
  were made. The timeout starts when a call is sent, not while it waits. A call that waits more
  than 120 s behind another one is not sent (`ediabas_busy`). A second call of the same car tool
  while one runs (`ediabas_job`, `ediabas_jobs`, `ediabas_read_faults`, `ediabas_vehicle_status`,
  `ediabas_watch`, `ediabas_drain_read`) is refused at once with `ediabas_busy`, nothing sent; so is
  an `ediabas_sweep` or `ediabas_census` call while either of the two runs (one guard for both,
  naming the one running).

### Cancelling

A call the client cancels (MCP `notifications/cancelled`) stops before its next request, the first
included, never during one: a request already sent to the engine finishes and its result is kept,
and nothing more is sent. `ediabas_sweep` and `ediabas_census` save the stop ("the client cancelled
this call") once a run has started, and the next call goes on; a cancel before the vehicle order
read of a fresh run ends the call with nothing sent or saved, so the next call starts fresh.
`ediabas_read_faults` sends no later request (its items say so) and no detail request;
`ediabas_watch` starts no further run (a cancel during its wait between runs takes effect when the
wait ends, with nothing sent meanwhile).

Every car tool is held to it at one place, just before a job line is written to the engine: after a
cancel no job line of the call is written (code `cancelled`; "nothing was sent" when it was the
call's first request, else that the requests before it ran), so `ediabas_job` sends nothing,
`ediabas_jobs` sends no vehicle order decoder after its batch, and `ediabas_vehicle_status` no
voltage-source request after its fixed readings. A request refused there (it was waiting in the
queue, or for a fresh engine's health) reads exactly as the stop between requests: in a sweep or
census its module stays to do and the stop is saved, and a vehicle order read not sent leaves the
next call fresh. A call that answered after a cancel is audited `cancelled` (or with the
final-class code its run ended in).

### A lost request

A failure after a request that runs a job may have reached the engine (it exited, stopped answering
or answered in a form this server cannot read) is `ediabas_request_lost`, and the request is never
sent a second time; the Mac latches the bridge then, as what reached the car is unknown
(`frame_refused` under [Errors](#errors)).

No tool retries a refusal.

### Approvals changed

Every `ediabas_*` call that asks the engine, and `bridge_health`, reads the engine's `health` first
(if it fails, the tool fails as its own request would). The Mac server remembers the engine's
`approvals.hash`; when it differs from the last one seen, the result starts with `[approvals
changed] reviewedJobs in ediabasd's config on this Mac changed since <local time the old list was
last seen>: added <entries, or none>; removed <entries, or none>; now <n> pinned. Only the owner
should change it.` (on an error it follows the error's `[code]` text instead; at most 20 entries
are shown in each list, each cut to 80 characters, then `... and N more`), and the Mac audit line
gets the field `approvals_changed=1`. The engine re-reads its config before each request, so the
first call after an edit is the one flagged. A call that reads `health` more than once (the drain
read before each step, the vehicle order decoder) shows every change it saw, each once. The first
call after the server starts only sets the baseline.

### Car session

The results of `ediabas_job`, `ediabas_jobs`, `ediabas_watch`, `ediabas_read_faults` and
`ediabas_vehicle_status` (errors too) end with "Car session: X min Y s since the first read from the
car (aim to finish within 10 min)." The session starts at the first successful read from a module
other than `TMODE` or `UTILITY`, and ends after 5 minutes without one. It measures time since that
first read, not since the ignition was switched on. No line is printed when no session is running.
With `battery.ignitionOnAmps` set the line adds an Ah estimate, and with `battery.warnBelowVolts`
set `ediabas_vehicle_status`, `ediabas_job`, `ediabas_jobs` and `ediabas_watch` (once, for the
lowest of its reads) start with a WARNING when a `STAT_BORDNETZSPANNUNG_WERT` or
`STAT_UBATT_IBS_WERT` reading is below it.

**Keep-awake.** While a session is open the Mac server holds `caffeinate -i` (no idle sleep; it
cannot stop the lid closing), renewed by a read at most every 30 s (the new `caffeinate` starts
before the old one is stopped) and ending with the session, up to 30 s early (a `caffeinate` that
is missing or exits with an error is logged once). On Linux the server holds `systemd-inhibit
--what=idle:sleep --mode=block` the same way, logged once in the same cases; it has not been run on
a Linux machine. Three things about it are from memory and unconfirmed: what `idle:sleep` holds
off, including whether a suspend the user asks for is refused while the hold is up (`caffeinate -i`
does not refuse one), that stopping `systemd-inhibit` releases the hold, and whether closing the
lid suspends the machine regardless of the hold (on the Mac it does, as said above). The Mac also
needs to be on power and the Claude app open: see
[at-the-car/README.md](at-the-car/README.md#at-the-car-ignition-still-off).

### The car log file

The file is a JSON list, written whole through a temporary file and a rename in the same folder.
Just before the rename the file is read again: when another program (a second bridge server) changed
it meanwhile, the change is made again on the new list, up to 5 times, then refused with
`config_error` and nothing recorded:

```json
[{ "id": "e7", "at": "2026-12-16T12:46:00Z", "day": false, "kind": "fuse_out", "item": "F36",
   "modules": ["PGS_65_2"], "note": "drain test", "added": "2026-12-21T00:40:11Z" }]
```

`id` is `e<n>`, one more than the highest ever used, and unique in the file; `at` is ISO 8601 UTC
to the second, or with `day: true` (only the date was given) the date itself, `YYYY-MM-DD`, so it
does not move if the Mac's time zone changes. A date-only event is placed at 12:00 of its date in
the Mac's time, or at the time it was added when that is earlier (an event cannot happen after it
is recorded), but never before the start of its date in the Mac's time (an `added` before it, from
a time-zone change or a hand edit, places it at the start of its date). `added` is when it was
recorded; `removed`, when set, is when `car_log_remove` removed it (both ISO 8601). A fuse is out
from its newest live `fuse_out` while no later `fuse_in` of it is logged; its modules are those of
its newest `fuse_out` that named any. Fuses out are listed by fuse number (F5, F36, F51), each
fuse's modules by name. A file that is not valid JSON, not a list, has an entry that does not fit
this shape, or uses an id twice is unusable: it is never overwritten, adding and removing are
refused, and everything that reads the log reads it as empty (one warning in the server log).

The views use the log (`server/src/carLogViews.ts`): `ediabas_read_faults`, `ediabas_jobs`,
`ediabas_job`, `ediabas_vehicle_status`, `ediabas_sweep`, `ediabas_census`, `ediabas_drain_read` and
`ediabas_module_check` take the silent list from the settings' `expectedSilent`, then each module a
fuse out now unpowers that the settings do not name: such a module is still read, and when it gives
no answer the line reads `not answering, as expected: F51 out since 2026-12-16 (car log)` (the
module check lists it under `Expected but silent` with ` — expected: …`). `ediabas_changes` (and
the session report's changes) gains the `Car log` section, `ediabas_trend` its Notes, and a dated
wake-up row the fuses out at its time (`; out: F36`), in the block 3 and block 1 views, the session
report and `ediabas_changes`. With no log, or an unusable one, every view prints as without it.

### The OBD recorder

`obdlogd` (`server/src/obdlogd.ts`) owns the reader: one per user, holding a lock on
`<dataDir>/obd/obdlogd.lock` and listening on `<dataDir>/obd/obdlogd.sock` (mode 0600). Every
`obd_*` call opens its own connection to it. `obd_health`, `obd_read`, `obd_read_dtcs` and
`obd_log_start` start it (detached, so a log outlives Claude) when none answers; `obd_log_status`,
`obd_log_stop`, `obd_log_list`, `obd_log_read` and `obd_log_compare` never start one (no recorder means no log is
running). It is given the data folder, the reader, `policy/obd.json`, `battery.warnBelowVolts`, the
audit log and whether to serve the live page (and on which port), and writes its own audit lines
(`obdlogd:<op>`) beside the tools' own. It exits after five minutes with no log and no client.
Session files are `<dataDir>/obd-logs/<session>.jsonl`. A sample line is `{t, m, pid, v, lat}`, with
`src` (the module's address, `"18"`) only when the value is not the engine module's (`12`); files
from before it have none. Release 0.17.0 took the first module's answer and did not say whose it was,
so in a log of 0.17.0 any value can be another module's (the gearbox's, say), and the summary, the
series, `obd_log_compare`, the CSV and the reports take it for the engine's. After a line times out, the next
ones wait for its prompt and fail unsent, as a bus search can take over 10 s. Once 12 s have passed
since it was written, the recorder asks the reader its name (`ATI`, as after any answer that was not
its line's, also a late one, after anything the reader says between two lines, and at the start of each session): with an answer the session goes
on, and with none (about 18 s after the line) the reader has stopped answering. A log then writes a
gap (`reader stopped answering`) and reconnects. A reader that restarted by itself (a voltage dip while
the engine is cranked) has lost its settings, which its echo shows: once it answers to its name it is
given them again on the same link, with the protocol it had found, and asked its name once more, before the next request. A log
notes that as a gap `reader restarted` with no attempts (the link was not opened again), from the
first line that met the restart, and goes on. A reader that does not echo after a restart is not set
up again: nothing it says can be read as data then, and the log has none until the 10 minutes
without an answer from the car end it.
A reader that takes none of its settings counts as one that stopped answering.

*How long the reader stays open.* A call, a log that `obd_log_stop` ended and one that reached its time limit
leave the reader open for the next call. Its keep-alives on the K-line go on meanwhile, so the engine and
gearbox modules can stay awake that much longer with the key out; unplugging the reader ends it. Unused, it is closed after 5 minutes for `spp` and 1 minute for
`ble`, with `ATPC` first, and when the recorder exits. A log that ends by itself with the engine off
closes it at once, so that the car can sleep. On classic Bluetooth the Veepeak answers only on the
first open after a pairing, so a closed one needs a new pairing: when an `spp` reader opens and says nothing
at all, the `obd_timeout` says so in place of "ask again".

With no log running the session is closed after the
call, so the next one opens the reader afresh. In a log an unsent PID is an error line with status
`reader_busy`, one the reader did not answer in time `timeout`. A client that finds the
recorder on its way out starts a new one, trying again each second for up to 3 s.

**Read-only.** Tools pass PID keys or numbers, never a line: the recorder builds each line from
numbers, and every line written to the reader is judged by `policy/obd.json` inside the port's
write, default deny. Service 04 (clear codes) and every service the policy does not list is
`obd_line_refused`, never retried. Codes are given as codes only, with no code text.

**The LE helper.** For `ble` the recorder is given the helper's path: `OBD_BLE_PATH` (absolute or
`~/…`; another value is ignored with a start-up warning). Unset, it is this checkout's
`obd-ble/out/obd-ble`; an install's launchers set it to `<prefix>/libexec/bimmer-bridge/obd-ble`
when that file is there and the variable is unset. The helper's stdin and stdout are the byte link
to the reader, its stderr one JSON event per line, and its exit code why it ended. The open waits
for its `ready` event: the helper scans for up to 20 s, and the bridge stops it if `ready` has not
come 3 s after that. One helper runs at a time: the recorder waits for a closed one to exit before
it starts the next. `write` judges each line by `policy/obd.json` before it goes to the helper, as
for `spp`. Output names the reader `<name> (Bluetooth LE)` where it gives the path for `spp`; a
session file's header has `reader: {name, service, elm, transport: "bt-le"}` (`{path, elm,
transport: "bt-spp"}` for `spp`). A reconnect's failed open is kept on the gap line (`lastError`),
and the summary ends that gap's event with `; last open error: …`.

**The live page.** With `obdReader.dashboard` not `false` (the default), the recorder also serves
a live page of the log on `http://127.0.0.1:<port>/`: `obdReader.dashboardPort` when it is set and
free, else a free port. The listener starts at the recorder's first `logStart` (never for
`health`, `read` or `dtcs`), after the reader is open and before the log begins, and stays up until
the recorder exits. A listener that cannot start, or has not started within 2 s, is a line in the
recorder's log, and the log starts without it (a listener that comes later is closed); the next
`logStart` tries again. Each start is one audit line, tool `obdlogd:dashboard`: outcome `ok` with
`job` `127.0.0.1:<port>`, or for a failed start the error's code, with `job` `127.0.0.1:<port>` when
`dashboardPort` is set and no `job` otherwise. The `logStart`
and `logStatus` results carry `dashboardUrl` while the listener is up (after the log has ended
too), and `obd_log_start` and `obd_log_status` then end with this line (only for an address of the
form `http://127.0.0.1:<port>/`):

```
Live page, on this Mac only (for a passenger or a parked car, not for the driver to watch): http://127.0.0.1:<port>/
```

The page shows each of the log's PIDs, engine speed and the port voltage as a number, a dial where
it has a scale, and a rolling chart, with the link's state, the gaps and the thresholds of
`obd_log_read`'s summary. It is fed by a server-sent event stream (`/events`) of the lines the
logger writes to the session file (`sample`; `readfail` for an `error` line; `gap`; `end`, which is
sent even when a full disk did not take the line) and of
the link's changes (`link`, with `up`, the recorder's time and the reason). A new viewer gets the
log's last 20 000 events again; `hello`'s optional `before` counts the samples, gaps and failed
readings before those, so the page's counts are the whole log's. The listener binds
`127.0.0.1` only, answers `GET` only and never acts on a request body. It refuses a `Host` other
than `127.0.0.1:<port>` or `localhost:<port>`, an `Origin` other than `http://127.0.0.1:<port>` or
`http://localhost:<port>`, and a `Sec-Fetch-Site` other than `same-origin` or `none` unless the
request is a top-level navigation to the page (`/`, `Sec-Fetch-Mode: navigate`,
`Sec-Fetch-Dest: document`), so a link to it on another site opens it but another site cannot
load the stream. Nothing on the page or the stream can start, stop or change a log or send
anything to the reader. The page names an `spp` reader by its device's file name (`cu.OBDII`),
never its folder. A viewer does not keep the recorder up (the five-minute idle exit is
unchanged), and a viewer's failure never fails, stalls or changes the log. With
`"dashboard": false` there is no listener: the recorder listens on its Unix socket alone.

**The CLI.** `bimmer-bridge-obdlog health [--full-vin] | read <pid…> | dtcs | start [--preset P] [--label L]
[--max-minutes N] | status | stop | list | summary <session> | export <session> [--out FILE] |
compare <a> <b>` (`server/dist/obdlog.js`; an install's `bin/bimmer-bridge-obdlog`) reads the same
settings file and talks to the same recorder. `export` has no tool: it saves a log as CSV, one row
per line of the log (`time`, `offset_s`, `pid`, `key`, `name`, `value`, `unit`, `note`; a failed
reading, a gap and the end have a note and no value; a reading of a module other than the engine has
`module 18` as its note), as `<session>.csv` in the captures folder,
then `-2`, `-3` … when the name is taken, or as `--out` names it; a file that exists is never
overwritten (`invalid_arguments`).
It prints the same text as the tools; on failure the bracketed error on stderr and exit 1; a usage
error exits 2.

## Settings the server reads

Where the settings file lives and every key (`config.local.json` in a checkout, `bridge.json` in an
install): [install.md](install.md#the-bridges-settings). Below, "`config.local.json`" means
whichever of the two the server reads. What install.md does not say:

**Naming the file.** Every message that tells the user to set or fix a key names the file in use:
`config.local.json`, or the path `EDIABAS_LOCAL_CONFIG` gave. Three labels printed beside a reading
say "the settings file" instead (an odometer offset, a dash-scale stamp, a module expected to be
silent). An installed bridge's launcher sets `EDIABAS_LOCAL_CONFIG` (when it is unset) to
`bridge.json` in `$XDG_CONFIG_HOME/bimmer-bridge/` (else `~/.config/bimmer-bridge/`), beside the
engine's `config.json`. A relative `EDIABAS_LOCAL_CONFIG` is not read, no engine is started and
every `ediabas_*` tool and `bridge_health` answer `config_error`.

**The engine's paths.** `EDIABASD_PATH` (else `ediabasdPath` in the settings file) names the engine:
in a source checkout the default is `ediabasd/zig-out/bin/ediabasd`, which `scripts/update-mac.sh`
builds and pins; an installed bridge's launcher sets `EDIABASD_PATH` to the `ediabasd` beside it.
`ediabasdConfig` names the engine's config file (default `$XDG_CONFIG_HOME/bimmer-bridge/config.json`,
else `~/.config/bimmer-bridge/config.json`). The engine's paths must be absolute or start with `~/`,
as `capturesDir` must: a bare name would be looked up on the inherited `PATH` and a relative path
resolved against the server's working directory. Such a path is a start-up warning, no engine is
started (no default stands in for it), and `bridge_health` and every `ediabas_*` tool answer
`config_error` naming the key until it is fixed.

**Settings that ask for the VM are refused**
([install.md](install.md#if-you-used-the-vm-backend)). `"backend": "vm"` (any letter case) or
`EDIABAS_BACKEND=vm`, and a set `EDIABAS_AGENT_URL` with no backend named `native`, are each a
start-up warning, and `bridge_health` and every `ediabas_*` tool answer `config_error` saying the
setting asks for what was removed and to remove it; nothing is sent and no engine is started (the
cable on this machine is never used in its place). `"backend": "native"` and
`EDIABAS_BACKEND=native` are accepted; any other value is a `config_error`. The watch server's keys
(`vmName`, `vmMac`, `agentPort`) and variables (`EDIABAS_AGENT_PORT`, `EDIABAS_AGENT_TOKEN`,
`EDIABAS_VM_NAME`, `EDIABAS_VM_MAC`) are known and passed over in silence; none of them reaches the
engine.

**Retired settings.** `dotnetRoot` and `describeEnginePath` in `config.local.json` are each a
start-up warning and are otherwise ignored, whatever their value (a relative one is not a config
error):
`{file}: dotnetRoot is no longer used: the engine is the Zig ediabasd, which needs no .NET runtime. Remove the key.` and
`{file}: describeEnginePath is no longer used: the one engine (ediabasdPath) answers every request. Remove the key.`
`EDIABASD_DESCRIBE_PATH`, when set and not blank, gives `EDIABASD_DESCRIBE_PATH is no longer used: the
one engine (EDIABASD_PATH, else ediabasdPath) answers every request. Unset it.` The server still
starts, with one engine, and passes the child no `DOTNET_ROOT`. A developer can run the .NET
reference engine instead: `ediabasdPath` names `reference/reference-engine.sh`, which sets
`DOTNET_ROOT` itself ([development.md](development.md#running-the-bridge-from-a-checkout)).

### The `obdReader` setting

One of:

- `{"kind": "spp", "path": "/dev/cu.<reader>", "protocol"?: "3" | "4" | "5"}`: `path` absolute or
  starting with `~/`.
- `{"kind": "ble", "name": "VEEPEAK", "service"?: "FFF0", "protocol"?: "3" | "4" | "5"}`: `name`
  1 to 40 characters with no control characters, matched as "the advertised name contains it",
  case ignored; `service` 4 or 8 hex digits or a full UUID, upper-cased, default `FFF0`.

`protocol` is an ELM327 protocol number to use in place of the reader's own search. A relative
`path`, a `name` or `service` that breaks its rule, a key of the other kind (`path` with `ble`,
`name` or `service` with `spp`), `kind` `ble` anywhere but macOS, another `kind` or a value that
is not an object is a start-up warning and `obdReader` is ignored (no `obd_*` tools); an unknown
key in it, or another `protocol`, is a warning and that key is ignored.

Both kinds also take `dashboard` (`true` or `false`, default `true`: the recorder serves its live
page, in [the OBD recorder](#the-obd-recorder)) and `dashboardPort` (an integer, 1024 to 65535: the
page's port, when it is free; unset, a free port). A value that breaks its rule is a start-up
warning and that key is ignored, as for `protocol`.

## Output

The shared formatting rules. Where a rule names tools, it applies to those; a view of one job
applies wherever that job's result is shown (`ediabas_job`, `ediabas_jobs` and the session report).

- Text from the engine and from the SGBD files has control characters removed and is length-capped
  before it is shown.
- No result is longer than 60 000 characters. A longer one is cut at a line end, and a last line
  says how much was cut and how to narrow the call (for example "Use filter.").
- A job status matching `ERROR_ECU_*NOT_SUPPORTED*` is followed by a note that the module refused
  the job (a negative response; not a bridge, cable or policy fault).

### Fault tables

One row per result set: code in hex (`F_ORT_NR`), text (`F_ORT_TEXT`), the fault's state,
frequency, logged conditions. The state comes from the module's own `F_VORHANDEN` (present now /
stored, or still debouncing), `F_READY` (test conditions met or not yet met), `F_WARNUNG` (warning
lamp) and `F_SYMPTOM` fields, each shown as English with its number, e.g. `present now, stored
(F_VORHANDEN 0x23) | test conditions met (F_READY 0x10)`. The English is read from the module's
TEXT, never the number: across the SGBDs the numbers mean different things (0x21 is "stored, not
present" in most and "present and stored" in some). A text no rule knows, or one with a negation no
rule reads ("nicht mehr vorhanden"), prints as the module gave it, marked "not translated";
`ediabas_job` `FS_LESEN` with `raw: true` shows the module's words. A note under the tables (and in
`ediabas_session_report`) says so. `ediabas_changes` adds the state to its new/gone/still lines and
prints `still: <code> <text>; not present now, stored → present now, stored` when it changed. Field
names differ between SGBDs, so known names are mapped and every other field is passed through as
`key=value`. An ECU with no faults says so. A per-ECU error is shown in that ECU's place, with its
`[code]`; the others still print. An `IS_LESEN` that fails with `ediabas_error` after that ECU's
`FS_LESEN` read shows "Info memory: not read (...). Many modules have no info memory (no IS_LESEN
job); ediabas_describe <ECU> shows whether this one has it." Otherwise its error is shown like a
fault memory error.

**List vs detail.** When one read (a batch, a stored session) has both a code's list entry and its
detail and they give different present/stored states, the list line gets `(the detail read says:
<state>; the module sent status <xx> in the list and <yy> in the detail)`, in the read view, the
session report and `ediabas_changes`. Neither is called wrong: the module sent both.

### Whole-car jobs

The policy refuses `E60` `FS_LESEN_FUNKTIONAL` and `IDENT_FUNKTIONAL` (EDIABAS follows their request
with an empty telegram, which the gate refuses and latches on;
[safety.md](safety.md#the-job-policy-in-plain-words)). Their views below remain for recordings of
these jobs.

- **`FS_LESEN_FUNKTIONAL` (whole-car faults):** `ediabas_job` on `E60` prints one line per module
  with faults (address, each code in hex and its state), then the modules that could not be read,
  then `Without faults: ...`. Each code carries its raw status byte, `(status byte 0x61)`, not
  decoded: `E60.PRG` does not describe it and modules code fault states differently, so the view
  says that present/stored and test conditions come from `ediabas_read_faults` on the module; `raw:
  true` shows every field. A result with no `F_ANZ` field prints the generic view.
- **`IDENT_FUNKTIONAL` (whole-car module list):** `ediabas_job` on `E60` prints `N modules answered,
  M did not.` and one line per module (address, SGBD, group, name, BMW number, date); `raw: true`
  shows every field.

### Battery jobs

`STATUS_SYSTEMCHECK_PM_INFO_1`, `STATUS_SYSTEMCHECK_PM_INFO_2`, `STATUS_IBS_MESSWERTE` on
`N62_TUE`: `ediabas_job` and `ediabas_jobs` print sections: `Battery:`, the five-day history,
battery replacements (miles first), mileage history, charge balance, hours in charge bands, minutes
in temperature bands, the closed-circuit current over the last 32 cycles (decoded with the SGBD's
`STAT_RUHESTROM` table by each value's leading code, earlier cycles grouped, the raw sequence
shown), `Battery sensor:` and `Sensor error counters:` (non-zero ones by name, the zero ones counted). Every other field goes on
an `other:` line. The names come from the SGBD file. A job status other than `OKAY` prints the
generic view; `raw: true` shows every field.

**Comparison.** `PM_INFO_1` prints the sleep cycles new since the earlier read, found by aligning the
31 completed cycles (`VOR_1` … `VOR_31`) with today's; `AKTUELL` may be the cycle in progress and
change without a cycle completing, so it is printed but not aligned. A count needs at least 8 of
the 31 overlapping; a repeating or ambiguous record says "N or more new cycles"; no fit says "more
than 23 new cycles, or the record was reset"; reads with a different number of completed cycles
are not compared. `PM_INFO_2` is not marked: the view prints the previous read's time and its "now"
values beside today's, and says why when it cannot (the reasons under
[New since the last visit](#new-since-the-last-visit)).

### `KGM_60` history blocks

`STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1`, `_2`, `_3`: `ediabas_job` and `ediabas_jobs` print one
table per block, found by the result names (when the engine reports the variant that answered, it
must be `KGM_60`; a result without one is matched by job name). Block 3: a row per record (number,
module name or names, diag id, CAN id, km on the dash scale in 8 km steps, relative time) and then
`Wake-ups by module:`. Block 1: the causing address per record, with the module's name when block 3
is in the same call ("name from block 3"), else the address alone. Block 2: one row per record
(wake-ups, total km, trip counts, relative time at start). Block 3 then names the row (or rows)
with the highest relative time, `Highest rel. time (N): row 1 CAS, <km>. That is the most recent
wake-up if the counter only counts up.` (an all-ones value, 0xFF to 0xFFFFFFFF, is a placeholder
and never picked; a unit other than seconds is printed) Empty records and unused module slots are
counted, not shown; only an all-0 or all-255 block 2 slot is unused. The relative time is the
instrument cluster's seconds counter; the SGBD does not say what it counts from. System results
print on their own line, and any field the view does not place goes on an `other:` line. `raw:
true` shows every field.

**Block 3 wrap.** Block 3 is a ring of 26 rows. When the earlier read's used rows (by row identity)
are missing from the later one, the view (and `ediabas_changes`) adds `buffer wrapped since the
earlier read: <k> of its rows are gone (oldest first: …); rows written and pushed out in between
are lost too`; with none gone, a full later read in which every row is new adds `every row is new:
the buffer wrapped at least once; how many rows were lost is unknown`. In the read view each new
row's rel. time also carries `+N h of cluster time after the newest earlier row`. These lines
appear only when there are new rows.

**Wake-up row times.** No allowed job reads the cluster's counter now (checked in `KGM_60`,
`KOMB60`, `CAS`, `N62_TUE`), but block 3's newest row is the wake-up the read itself caused, so a
row's time is the read's time minus the counter difference (`server/src/wakeDating.ts`). The block
3 and block 1 tables get a `When` column; `ediabas_changes` lists each new block 3 row as `    about
2026-12-16 07:37  PGS`, and the session report dates each stored read from its own time, block 1
from the time block 3 was read (the two can be hours apart in one visit). The read view checks the
counter against the newest stored block 3 read at least 6 h older than this one, whichever visit it
is from, so a second read ten minutes after the first keeps the check (with none that old, against
the earlier visit's, and the note says why it does not do); `ediabas_changes` and the session report
check it against the read they compare with. When that read is at least 6 h older, its newest row is not this read's newest row too, and the newest row's
counter advanced within 15 minutes of the clock between the two, times print as `about …` and the
note under the table names the check (`Times: the cluster's counter, anchored on the newest row as
this read's own wake-up; checked against the read of 2026-12-04 20:13: 2 min apart over 16.1
days.`); otherwise (no earlier read, one less than 6 h before, the same newest row, a restart in
between, a larger gap) they print as `no later than …` and the note says why. The counter restarts:
going from the newest row to older ones, the first row with a higher counter than the row before it
and every older row print `–` ("Rows from row N on are older than a counter restart and are not
dated."), as do placeholder counters (0xFF…). Block 1 rows are dated from the same call's block 3
anchor (no block 3 in the call: no column, and the note says so), only when the row's km is at or
above the oldest dated block 3 row's (a row with no km is not dated), with the same check against
block 3's earlier stored read, so both tables say `about` or both say `no later than`. While the
table has times, the `Highest rel. time` line is left out (after a counter restart it can name an
old row). A view given no read time prints no times and keeps the `Highest rel. time` line.

### `CAS` `STATUS_ZVFH_RINGBUFFER`

The lock, window and Comfort Access log: the CAS's last 32 user actions, 2 bytes each, and
`BUFFER_POINTER` ("points at the next entry to be written"). `CAS.PRG` has no table for the codes
and the entries carry no time, so they are not decoded: the view lists `slot:entry` newest first
(16 per line) and says how it placed the pointer. Below 32 it is read as an entry count (the line
says the order is wrong if it counts bytes); 32 to 63, if even, is a byte offset; anything else, or
a buffer that is not 32 entries, prints in buffer order. When either of the two reads compared has
a pointer of 32 or more, both are read as byte offsets, so the pointer's move is always counted one
way. Any `CAS*` variant is stored under the one key `CAS:STATUS_ZVFH_RINGBUFFER`. Compared with the
**last stored read, even from the same visit** (a remote press with the ignition on adds an
entry): changed slots carry `*`, then one of `No change since the read of <time>: … the CAS logged
no new action between the two reads.`, `Since the read of <time>: N slots changed (…); the pointer
moved N slots (0x03 → 0x05).`, `no entry changed; the pointer moved …` (new actions wrote the same
codes), or `… The pointer is the same, so a full lap (32 or more actions) was logged.` The first
read prints `Not compared with an earlier read: no earlier read stored`. `ediabas_watch` may watch
it. Any other field goes on `other:`; `raw: true` shows every field.

### New since the last visit

The views of the history jobs (`KGM_60` blocks 1 to 3, `N62_TUE` `STATUS_SYSTEMCHECK_PM_INFO_1` and
`_2`, `CAS` `STATUS_ZVFH_RINGBUFFER`) mark what is new since an earlier read, from the stored car
sessions ([The session log](#the-session-log)). The earlier read is the one of the previous visit,
else the newest from a visit before that, as in `ediabas_changes`: car sessions that started less
than 6 h apart are one visit, so a read repeated after a pause or a restart of the server still
compares with the read from before the visit. A read through the module's group counts; when the two
were sent to two different groups the view ends `KGM_60: asked as D_KGM, the earlier read as D_0000.` The CAS ring
buffer alone compares with the last read stored, even from the same visit (see above). Rows of the
KGM blocks that were not in the earlier read carry a `*` after their number, with the line `* not in
the read of <time>` (every earlier-read time prints in the Mac's local time, `YYYY-MM-DD hh:mm:ss`,
as `bridge_health` does) (the (relative time, CAN id or address, km) of a row is its identity); the
battery view says how many sleep cycles shifted in.

What is not compared, and the line the view prints (`Not compared with an earlier read: …`): a read
trimmed with `results` (neither stored nor marked: "trimmed with results"); a job status other than
`OKAY`, or none ("job status not reported as OKAY"); `OKAY` with no result sets ("no result sets
returned"); no stored read from an earlier visit ("no read from an earlier visit stored"); a read sent
to an SGBD's own name whose groups are told apart ("One module" above `ediabas_changes`: "KGM_60 was read as …"); an earlier read that another SGBD answered ("the earlier read was answered
by …", also for the CAS ring buffer and for the check of the wake-up times); a read
that could not be written and has no earlier read ("the read could not be stored (see the server
log)"; with an earlier read it is still compared); and a result without the fields the view
compares. A `raw: true` read is stored and printed raw, not marked. KGM block 2 record 0 is the open
period: its counts grow during the day, so it shows as new on most reads.

`last-reads.json`, where 0.17.0 and earlier kept these reads a second time, is no longer read or
written; it stays on the disk. `EDIABAS_HISTORY_FILE`, which named it, is accepted, does nothing, and
gives one warning at the start.

### The session log

Every full car read of a car session is saved in `<EDIABAS_DATA_DIR>/sessions/` (default
`~/Library/Application Support/ediabas-bridge/sessions/`; on Linux
`$XDG_DATA_HOME/ediabas-bridge/sessions/`, or `~/.local/share/...`), one file per session named by
its start time (`YYYY-MM-DDTHH-mm-ssZ.jsonl`, UTC), one line of JSON per read, in the order they
were taken:

`{"v":1,"at":"2026-12-22T10:00:07.000Z","asked":"D_MOTOR","variant":"N62_TUE","job":"FS_LESEN","args":"","sets":[…]}`

`asked` is the name the job was sent to and `variant` the SGBD that answered (`null` when the engine
did not name one). A job read again in a session is another line, so the earlier read stays; the
views show the last. Saved: job status `OKAY` from a module in the car, from `ediabas_job`,
`ediabas_jobs`, `ediabas_read_faults` (including the detail reads), `ediabas_vehicle_status` and
`ediabas_watch` (its last read only). Not saved: `TMODE` and `UTILITY` reads, reads trimmed with
`results`, errors. The first read that opens a car session is saved.

**Nothing stored is changed.** A session file is only read or added to, one line in one write, so two
servers can use the folder at once. There is no limit on the number or the size of the files and none
is deleted. A line that is not whole (a write cut off by a crash or a full disk) is not used, and
neither is a line of another version (`v`) or shape; each stays where it is and is named once in the
server log, without its text. A write that fails goes to the server log only, and the read is shown
all the same. The files hold the VIN where a job returned it; a new one can be read by its owner only.

**Sessions stored by 0.17.0 and earlier** are `.json` files in the same folder, each with the last
read of each `ECU:JOB[:args]`. They are read as before and never written: one that is not valid JSON
or has another shape, or an entry the server does not recognise, stays as it is and is named once in
the server log. A session can be in both kinds of file. An older server does not see the `.jsonl`
files.

### Distances and mileage stamps

**Distances are miles first**, km in brackets: `100,000 mi (160,935 km)`. Miles are rounded down. A
module whose own odometer differs from the dash (the DME and PGS read about 4,796 mi high) is listed
in `config.local.json` `odometerOffsets`: its mileages then print dash first and the module's own
scale beside it, and an `ediabas_jobs` batch holding both the dash and `PM_INFO_1` reads ends with
the measured difference.

**No stamp and the dash scale.** A fault detail's `F_UW_KM` (or another `*_KM*` environment value
shown as a mileage) that is an all-ones value (65,535; 524,280 = 0xFFFF × 8; 655,350 = 0xFFFF × 10;
16,777,215 = 0xFFFFFF) prints `no stamp (raw <n> = all ones)` and is left out of mileage comparisons
and the fault history's miles. When the same read has the dash mileage, a module stamp above the
dash's current reading is labelled `(above the dash's current <x> mi: not on the dash scale)`; a
stamp at or below it is not labelled, since that proves nothing. An `odometerOffsets` entry with
`km: 0` declares a module dash-scale: its stamps print `dash scale (the settings file)`. Nothing is
learned automatically.

### Value meanings

In `ediabas_job`, `ediabas_jobs`, `ediabas_watch` and the session report, a numeric result whose
description in the SGBD lists its values (`Gültige Werte:`, `Werte:`, `Valid values:` with `n=text`
pairs, or a `table NAME` the file holds) prints the meaning beside the raw value: `KEY3=0 (=
freigeschaltet; SGBD)`; a value the list does not have prints `(not in the SGBD's list)`, never a
neighbour's text. The German is printed as the SGBD has it. Ten or more numbered results of one
shape (`KEY1`…`KEY10`, `FBD01_UBAT_*`…`FBD10_UBAT_*`) print as one small table, one row per slot,
with the description once in the heading. Raw values are never replaced; a meaning is only what the
SGBD says. The descriptions come with the pre-flight's file read (cached), plus one read per
referenced table per server life. The session report asks the engine nothing: a description or table
that is not cached gives no meaning there, and a line under `## Readings` names the reads this may
concern. A live read of the job (not `raw`) fetches both; `ediabas_describe` does not.

## Errors

A failed tool call returns `isError` and one message that says what happened and what to do. The
message starts with the code in brackets, e.g. `[cable_in_use] Another program on this Mac holds
the cable …`. Every message, a whole request's and each batch item's, is worded for the engine: it
names `ediabasd`, the cable on this Mac and `bridge_health` (the one mention of UTM is for a cable
the Windows VM still holds: `cable_not_found` and `bridge_health`'s cable lines). An error already
described once (the second request of `ediabas_vehicle_status` failing as a whole, shown against
each voltage source) is shown with that text, not described again. Messages that say what to
rebuild say to rebuild or reinstall the bridge so the server and the engine come from the same
build, and name `scripts/update-mac.sh` only as the way to do it from a source checkout; on an
installed bridge the step is the update of the install ([install.md](install.md#updating)). "From"
says who decides: the Mac server, or the engine (whose code the server passes on with its own
text). Codes (also the audit outcome):

| Code | From | Meaning for Claude |
|---|---|---|
| `ediabas_request_lost` | Mac | the engine exited, stopped answering or answered in a form this server cannot read during a request that runs a job (`ediabas_job`, `ediabas_jobs`, `ediabas_read_faults`, `ediabas_vehicle_status`, and the tools built on them), so the job may have run. It was not sent again, and the next call starts a fresh engine. The Mac also latches the bridge, as what reached the car is unknown: the message ends "This Mac has latched the bridge: every job is refused until the owner runs "{unlatch}" in a terminal." (or, when the latch could not be written, that it holds until the MCP server restarts). Run `bridge_health`; do not repeat the job unless the user asks |
| `engine_unavailable` | Mac | the native engine (`ediabasd`) could not be started (the message gives its path), or exited or stopped answering during a request that cannot reach the car (`ediabas_list_ecus`, `ediabas_describe`, `bridge_health`); when it exited before answering, the message carries its last line on stderr (cut to 300 characters), so a config error says what was wrong. Nothing reached the car. Do not retry in a loop. Hint and the engine pin: [below](#engine_unavailable-in-full) |
| `ediabas_busy` | Mac | another EDIABAS call on this Mac was still running after 120 s, or another call of the same car tool (`ediabas_job`, `ediabas_jobs`, `ediabas_read_faults`, `ediabas_vehicle_status`, `ediabas_watch`, `ediabas_drain_read`; for `ediabas_sweep` and `ediabas_census`, either of the two) was still running; this one was not sent. Wait for the other call's answer, then ask again once if the result is still needed |
| `cancelled` | Mac | the MCP client cancelled the call before this request was written to the engine; it was not sent, and nothing after it was. The client has dropped the call, so the text is seen only in the audit log and in the items of a call that had already run part of its requests ("The requests before it ran."). Also `obd_log_start`, from the recorder, when `obd_log_stop` ended it while the reader was still being opened: no log was started. Start it again only if the user wants one |
| `policy_unavailable` | Mac | the policy file could not be loaded; nothing is sent |
| `policy_mismatch` | Mac | the engine's policy file differs from the Mac's (the engine embeds it when it is built); nothing was sent. Do not look for another way. Messages: [below](#policy_mismatch-in-full) |
| `gate_mismatch` | Mac | the engine's frame gate (libkline) is not built from this Mac's `policy/telegrams.json`, or does not report its allow-list; nothing was sent. The message ends "Rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude. Do not retry." |
| `invalid_arguments` | Mac | the arguments were refused before anything was sent or read; the message says why. The causes: arguments that cannot go together (`tailBytes` with `offset`/`length`, or only one of `offset` and `length`; `table` with `job` or `fromFile: false`; `preset` with `pids`; neither `ecu` nor `code`); a value out of shape (a `bridge_logs_*` argument, a fault code that is not hex, an unknown OBD PID, an OBD log's `from`/`to`); a name that matches nothing stored (a `session`, a car log id, an OBD log); a file `bridge_logs_read` may not read; a job `ediabas_watch` does not watch; the car log's rules (a time ahead of now or that does not exist, a fuse kind without `item`, `item` or `modules` on another kind, an event already removed); and a call made at the wrong time (a sweep, census or drain read outside a car session; a sweep or census whose module list changed). Nothing is sent |
| `bad_response`, `config_error`, `internal_error` | Mac; engine (`internal_error`) | `bad_response`: the engine answered a request that runs no job in a form this server cannot read (the two may be different versions). `internal_error`: a fault in the server itself, or the engine failed inside a request (below). `config_error`: a setting or the engine's state that the user fixes, then restarts Claude; no engine was started or nothing was sent. Every case: [below](#config_error-and-internal_error-in-full) |
| `not_run` | engine, or Mac | the engine did not start the job, or stopped it: the request's time budget ran out (time spent waiting behind another request counts), an earlier job did not stop after the break, or the request was abandoned. The message passes on the engine's reason. From the Mac: a request its own call held back after a final-class error (a voltage source of `ediabas_vehicle_status`, the vehicle order decoder after `ediabas_jobs`). If the time limit was reached, ask again for that ECU on its own. Do not retry in a loop |
| `job_not_allowed` | Mac or engine | refused by name under the job policy; the message names the rule. Do not look for another way |
| `job_would_latch` | Mac | the pre-flight read the job's code from its SGBD file and found a request the engine's frame gate refuses (the message names each such job and what it sends); a refused telegram would latch the bridge until the owner clears it (`ediabasd unlatch`). Nothing was sent: in `ediabas_jobs`, `ediabas_read_faults` and `ediabas_vehicle_status` one such job refuses the whole call; `ediabas_sweep` and `ediabas_census` mark that module's line `[job_would_latch]` and go on. Never retry and never look for another way. A confirmed false alarm is the user's to allow: `preflightExceptions` (`[{"job": "ECU:JOB", "reason"}]`) or, as a last resort, `"preflight": "warn"` in `config.local.json`; the job then runs after a `WARNING: pre-flight …` line |
| `job_needs_review` | engine | the job's description, or the description of its arguments, suggests it may not be a pure read, or is empty or only a label such as `Jobbeschreibung`; or the description of an approved job has changed. The message quotes it. The user decides (approving one job: [safety.md](safety.md#approving-one-job)). A job whose description this engine and EdiabasLib read differently is refused whatever `reviewedJobs` says: the message says no approval can change that |
| `cable_in_use` | engine | another program on this Mac holds the cable (another `ediabasd` or `kline` session, or any process `bridge_health` lists), or the engine could not check which programs hold it (`bridge_health` warns); the message names it when it can. Ask the user to close it, then ask again once. Do not retry in a loop |
| `ecu_not_found`, `job_not_found` | engine | use `ediabas_list_ecus` / `ediabas_describe`; never guess names. `job_not_found` comes from `ediabas_describe` only; a run of a job the SGBD lacks gives `ediabas_error`. `ecu_not_found` names the engine's Ecu folder, which `bridge_health` shows |
| `table_not_found` | engine | `ediabas_describe` with `fromFile` and `table`: the SGBD file has no such table. A describe with `fromFile` and no `table` lists its tables |
| `sgbd_unreadable` | engine | the engine could not read the SGBD file, or it is not an SGBD file of the layout the engine knows (the message gives the reason). Nothing was sent. `table` on a group file gives reason `group_file`: a group file has no tables of its own (a group file without `table` is described through the variant the car last resolved it to; see [`ediabas_describe`](#ediabas_describe)) |
| `cable_not_found` | engine | no K+DCAN cable is attached to this machine. The message first says: "If the Windows VM may have the cable, first ask the user whether a tool there (WinKFP, NCS Expert) is flashing or coding with it: if so, or if the user is not sure, the cable and the VM are left alone until it has finished, as interrupting a flash can leave a module unusable." Only then, if the VM has it, the user unticks it in UTM's USB menu so the Mac gets it back, or else plugs it in. `bridge_health` says `absent` until then. Do not retry until the user says it is connected |
| `cable_unsupported`, `cable_permission` | engine | the serial device is not an FTDI FT232R (`0403:6001`), or it cannot be opened for lack of permission (on Linux, the udev rule in `kline/README.md`). Do not retry until the user has fixed it. |
| `frame_refused` | engine or Mac | the cable layer's frame gate refused a telegram the telegram rule does not allow (a write, an actuation, or a `$30`/`$31` read not yet reviewed); the whole request failed and nothing more was sent, but earlier jobs in the request may have run. The bridge is latched from then on: every job is refused until the owner runs `ediabasd unlatch` in a terminal; the message names the command and ends "Do not run it yourself." Do not look for another way. The file tools (`ediabas_fault_text`, `ediabas_find_jobs`, `ediabas_list_ecus`, `ediabas_describe`) still answer. Every case: [below](#frame_refused-in-full) |
| `variant_changed` | engine (the Mac rewords a batch item's message) | a job on a group file was screened against one variant, and the car now answers as another; the job was not run. For a single job (`ediabas_job`) the message is the engine's (the group, the new and the old variant), then "This is not a refusal: run the same call once more." In a batch it is one item's error and the other items are shown; the engine's "run the same call once more" is left out, and the item ends "This is not a refusal. The call's other jobs are not affected and are shown: do not send the whole call again. If this job's result is still needed, ask for it once more on its own (this ECU only)." |
| `needs_car` | engine | `ediabas_describe` of a group file whose variant is not known yet; a job on it, with the ignition on, finds it. Ask the user first |
| `ediabas_error` | engine | EDIABAS's own code and text, e.g. no response from the ECU. The hint depends on the code: [below](#ediabas_error-in-full) |
| `ediabas_unavailable` | engine | the engine could not start EDIABAS (the Ecu folder cannot be read, or initialisation failed; the message gives the reason and says to run `bridge_health` and check `ecuPath` in `ediabasd`'s config); with reason `no_interpreter` (an engine older than the Zig engine that runs jobs; today's engine never sends it), the engine that answered runs no jobs: "The engine that answered runs no jobs (no_interpreter): it is a Zig ediabasd built before it could run them. Nothing was sent. The user rebuilds or reinstalls the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restarts Claude (Cmd+Q). Tell the user; do not retry." Do not retry in a loop |
| `telegram_not_allowed` | Mac; engine | this Mac's own check of what the engine says it sent refused a frame; the job's result is not shown, the request fails as a whole and the Mac latches the bridge. Never retry and never look for another way; tell the user exactly what was refused. Every case: [below](#telegram_not_allowed-and-telegram_check_unavailable-in-full) |
| `telegram_check_unavailable` | engine; Mac | the engine found that its libkline is not its own (reason `gate_mismatch`), or this Mac had no usable record of what the engine sent (latched), or this Mac's own telegram rule did not load (unlatched, nothing sent). Every case: [below](#telegram_not_allowed-and-telegram_check_unavailable-in-full) |
| `job_timeout` | engine | the job did not finish in time and was stopped; the ECU may not be answering. Ask the user before trying again. A job that went stuck (it did not stop after the break) comes back as `telegram_check_unavailable`, latched, as the engine cannot list what it sent then. The Zig engine answers a frame-gate refusal `frame_refused` unless the job never stops (D69, one of the numbered differences from the .NET reference engine: [ediabasd/DIFFERENCES.md](../ediabasd/DIFFERENCES.md); [api.md](api.md#frame_refused)); the bridge is latched all the same, and `bridge_health` shows it |
| `bad_request` | engine | the engine rejected the request as malformed (the message names the parameter when the engine does). Check the arguments; do not retry it unchanged. In `ediabas_sweep` and `ediabas_census` a `jobs` request rejected whole is a final stop: the engine may be older than the server; update both together, then `restart: true` ([The sweep](#the-sweep)) |
| `obd_reader_unavailable` | Mac (recorder) | the Bluetooth OBD reader could not be opened, or its link closed. Nothing more was sent. For `spp`: not opened within 5 s (paired but switched off, out of range or asleep, or another program has it open); the user turns the ignition on, keeps the Mac near the car and closes any other OBD app, then asks again. For `ble` the message starts `The OBD reader "<name>" (Bluetooth LE) cannot be used:` and gives the cause and its fix: not found within 20 s (plugged in and lit? close the phone's OBD app or turn the phone's Bluetooth off), Bluetooth not allowed for the app that started the bridge (System Settings > Privacy & Security > Bluetooth), Bluetooth off on this Mac, its LE side not the expected kind (with what the helper found), the helper not there or not accepting the bridge's arguments (in a checkout, build or rebuild it: `scripts/update-mac.sh`; an installed bridge is reinstalled, or for a source install staged again into an empty `<prefix>`: [obd.md](obd.md#bluetooth-le-ble)), or no answer from the helper within 23 s. For either kind, `The OBD reader's answers are out of step with what it is sent …`: the reader opened, but its answers did not match the lines; the user unplugs it and plugs it back in. `The OBD reader answered "<name>" to ATI …`: the reader works, but its name is not one the bridge knows as an ELM327's (`ELM`, `OBD` or a version number such as `v1.5` in it); unplugging does not help, it takes another reader. Relay the fix; do not retry in a loop |
| `obd_bus_init_failed` | Mac (recorder) | the reader answered but found no car on the bus (`BUS INIT: ERROR`, `UNABLE TO CONNECT`; for a log start on a reader that was open before, also `NO DATA` twice): the user turns the ignition on (position 2, or the engine running) and asks again |
| `obd_line_refused` | Mac (recorder) | `policy/obd.json` refuses the line (service 04 clear codes, any service it does not list, a header command): nothing was sent. Never retry it or look for another way to send it |
| `obd_busy` | Mac (recorder) | a log is already running (stop it with `obd_log_stop` first); a log is still recording in a recorder of an earlier bridge version, which this version cannot talk to: it ends by itself when the engine has been off for 10 minutes or at its time limit, and only a Claude session that was open before the update and has not been restarted can stop it sooner (`obd_log_stop`); this session runs an earlier bridge version than the recorder: the user restarts Claude, and a log that is running goes on; or the recorder is connected but still working on the call (no answer within 60 s, 120 s for `obd_read_dtcs` and `obd_health`): the reader is slow or stopped answering. The recorder goes on with the call, so its lines may still be sent and a log being started may still start (`obd_log_status` says). Ask again shortly |
| `obd_no_daemon` | Mac | the OBD recorder (`obdlogd`) did not start or stopped answering; the message names its log, `<dataDir>/obd/obdlogd.log`. Or it was closing when the request came, and did not do it. Ask again once; if it keeps failing, the user restarts Claude |
| `obd_timeout` | Mac (recorder) | the reader did not answer one line in time; nothing more was sent to it (nothing is written "to unstick" it). Or it was still working on an earlier line (a bus search can take over 10 s), and this one was not sent; or it has stopped answering. Ask again once; if it keeps timing out, the car may have switched the bus off or the reader lost power. For an `spp` reader that opened and said nothing, not even to its reset (`ATZ`): do not ask again; the user forgets the reader in System Settings > Bluetooth, pairs it again (the Veepeak's PIN is 1234), then asks once. Inside `obd_read`, a PID that times out or was not sent is `NO DATA` instead, with which |
| `obd_version_mismatch` | recorder | between the server and a recorder of an earlier bridge version: the server replaces an idle one by itself; it does not reach a tool (a recording one, or one of a later version, is `obd_busy`) |

### `engine_unavailable` in full

The hint: "Rebuild or reinstall the bridge so the server and the engine come from the same build
(from a source checkout: scripts/update-mac.sh), or check EDIABASD_PATH, else ediabasdPath in the
settings file (config.local.json in a checkout, bridge.json in an install); in a source checkout,
an ediabasdPath of reference/reference-engine.sh runs the .NET reference engine"; do not retry in a
loop. It is also the answer when the engine binary is not the one `scripts/update-mac.sh` pinned
(`engine-pin.json`, [install.md](install.md#updating)): a pinned binary whose SHA-256 differs
("ediabasd at {path} is not the build scripts/update-mac.sh pinned: …"), or the checkout's Zig
build (`ediabasd/zig-out/bin/ediabasd`) with no pin for it ("… is the checkout's build, which only
scripts/update-mac.sh may pin, and there is no pin for it (…)"). No engine was started; the user
runs `scripts/update-mac.sh` and restarts Claude. An installed bridge's engine is not pinned and is
not checked so ([install.md](install.md#the-engine-pin)).

### `policy_mismatch` in full

The message ends "They must carry the same policy/policy.json: rebuild or reinstall the bridge so
the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh)
and restart Claude (Cmd+Q)." An engine that reports no policy hash (the Zig engine's built-in
policy did not load) is refused the same way: "The engine ({engine} {version}) reports no job
policy hash, so this Mac cannot check that it carries the same policy/policy.json as this Mac (an
engine whose built-in policy did not load reports none). Nothing was sent. Tell the user to rebuild
or reinstall the bridge so the server and the engine come from the same build (from a source
checkout: scripts/update-mac.sh) and restart Claude (Cmd+Q); do not retry."

### `config_error` and `internal_error` in full

- **From `bridge_health` and every `ediabas_*` tool:** a setting asks for the removed VM
  (`"backend": "vm"`, `EDIABAS_BACKEND=vm`, or `EDIABAS_AGENT_URL` with no backend named `native`;
  the message says to remove it, and to install release v0.15.0 to keep using the VM), `backend` or
  `EDIABAS_BACKEND` is neither `native` nor `vm`, `EDIABAS_LOCAL_CONFIG` is not an absolute path,
  or an engine path in `config.local.json` or the environment is not absolute (the message names
  the key and its value); no engine was started. The user fixes it and restarts Claude.
- **From a tool that sends jobs** (`ediabas_job`, `ediabas_jobs`, `ediabas_read_faults`,
  `ediabas_vehicle_status`, `ediabas_watch`, `ediabas_sweep`, `ediabas_census`,
  `ediabas_drain_read`), nothing sent in each case:
  - the engine is older than the `stateDir` key (`health` has no `stateDirFrom`), which it would
    refuse as unknown (exit 78): `This engine ({engine} {version}) is older than the stateDir key: it would refuse that key as unknown and not start. Nothing was sent. Tell the user to rebuild every engine that reads {config} (…), then add "stateDir": "{stateDir}" to {config} and restart Claude.`
  - the engine's state folder comes from its environment (`XDG_STATE_HOME`/`HOME`), not from
    `stateDir` in its config (`health` `stateDirFrom` is not `"config"`), so a terminal run with
    other settings would keep another latch for the same cable: `The engine's state folder ({stateDir}) comes from the environment, not from its config, … Tell the user to add "stateDir": "{stateDir}" to {config} and restart Claude (the engine reads stateDir only when it starts), then try again.`
    The other tools still answer, and a replay build is not refused for it.
  - the engine keeps its latch only in memory (`health` `latchPath` null: "The engine keeps its
    refusal latch only in memory …") or the latch folder cannot be written by this user ("The
    engine's latch folder {dir} cannot be written ({code}) … it is stateDir in {config}, and it
    must be a folder this user can write."), as a refusal could not outlast the engine. The user
    adds the line and restarts Claude (the engine reads `stateDir` when it starts).
  - the engine does not report what it sends (`health` has no `sentLog: 1`: one built before the
    engines returned their sent record, a replay build included), so this Mac cannot check it:
    `This engine ({engine} {version}) does not report what it sends, so this Mac cannot check it. Nothing was sent. Tell the user to rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude.`
- **Others:** `ediabas_sweep` and `ediabas_census` answer `config_error` without
  `battery.sweepStopBelowVolts`, and a replay build is refused with it unless the rehearsal's own
  store is set ([`bridge_health`](#bridge_health)); `ediabas_session_report` and `ediabas_trend`
  when the captures folder cannot be written; `car_log_add` and `car_log_remove` when the car log
  is unusable or full; `bridge_logs_list` and `bridge_logs_read` with an engine that does not
  report its folders.
- A `bad_response` never follows a job: when the engine answers a request that runs a job in a form
  this server cannot read, the job ran and the code is `ediabas_request_lost`, whose message says
  the two may be different versions.
- **`internal_error` from the engine.** The engine can answer `internal_error` itself when it fails
  inside a request; on a request that runs a job (`ediabas_job`, `ediabas_jobs`, and the job tools
  built on them) the message is `The native engine (ediabasd) failed while handling this request, so the job may have run on the car. The engine said: "…". It was not sent again. Do not repeat it unless the user asks; run bridge_health to see the engine and cable.`

### `frame_refused` in full

A send libkline could not log or record is refused too: the engine's `details.errorText` ends
`(libkline: not_recorded)`, and its message starts "The cable layer could not record a send, so it
refused it (not_recorded)." With `details.latched` true the bridge was already latched before this
call: the message is the engine's (since when, and the unlatch command), then "Do not retry. Tell
the user; only they can clear it. bridge_health shows the exact command. Do not run it yourself."

It also comes from the Mac itself, before anything is sent, when the bridge is latched (the
engine's latch, or the Mac's own latch: it latches when a job is answered `frame_refused`, when the
engine exits stuck, and when a job request is lost to the engine): "The bridge is latched since
{at}: {why}. Every job is refused until the owner runs "{unlatch}" in a terminal. Nothing was sent.
Do not retry. …"; when the Mac could not write its latch it holds it in memory until the MCP server
restarts and says so in place of the unlatch command.

### `telegram_not_allowed` and `telegram_check_unavailable` in full

**`telegram_not_allowed`** is this Mac's own check of what the engine says it sent (the answer's
`sent`, judged with the Mac's copy of the telegram rule): "This Mac's own telegram check refused a
frame the engine says it sent: {frame} under concept {concept} ({reason}). The job may have changed
something on the car; its result is not shown. The bridge has stopped: every job is refused until
the owner runs "{unlatch}" in a terminal. …". The request fails as a whole (a `jobs` batch too: no
item's result is shown; a tool that sends several requests, such as `ediabas_read_faults` or
`ediabas_vehicle_status`, keeps the earlier requests' checked results, shows this error in place of
the rest and sends nothing more) and the Mac latches the bridge (`latch.json`, `what` `mac_check`),
so every later car tool is `frame_refused` until the owner runs unlatch (in memory until the MCP
server restarts when the file cannot be written; the message then says so). No engine sends this
code today; one that did is passed on the same way ("The engine refused what this job would send
…").

**`telegram_check_unavailable`** from the engine (reason `gate_mismatch`): the engine found that its
libkline is not its own: the message is the engine's, then "Tell the user to rebuild or reinstall
the bridge so the server and the engine come from the same build (from a source checkout:
scripts/update-mac.sh) and restart Claude (Cmd+Q); nothing can be read until then."

It also comes from this Mac: after a `job` or `jobs` answer that gives no usable record of what the
engine sent ("The engine did not say what it sent for this request ({why}), so this Mac could not
check it; its result is not shown. The bridge has stopped: …"; `{why}` is `no record in its
answer`, `the record is incomplete` or `the record cannot be read: …`; a whole record that lists no
frame is not a finding, as a job that only reads the cable's lines writes none), the request fails
as for `telegram_not_allowed` (earlier requests of the same call keep their checked results) and
the Mac latches the bridge (`what` `mac`, `reason` `no_record`). When this Mac's check of the record
fails and recording its latch fails part-way too, the text says so in place of "The bridge has
stopped": "… its result is not shown. This Mac failed part-way while recording its own latch, so
the latch may or may not be set. Do not send anything more to the car and do not retry: tell the
user, and send nothing until bridge_health shows a latch or the user has restarted Claude (Cmd+Q).
Do not run anything yourself." A job that went stuck answers with an incomplete record, so its
`job_timeout` comes back as this code, and latched. Before anything is sent, every tool that sends
jobs answers it, unlatched, when this Mac's own telegram rule (`policy/telegrams.json`) did not
load: "This Mac's own telegram rule (policy/telegrams.json) did not load ({error}), so it could not
check what the engine sends. Nothing was sent. …"

### `ediabas_error` in full

The hint depends on the code (the `IFH-`/`SYS-` name in the text, else the number: IFH 10–59, BIP
60–89, SYS 90–119, API 120–149, NET 150–249):

- 17 `IFH-0007`, 25 `IFH-0015`, 47 `IFH-0037`: battery voltage wrong or low, check the charger and
  stop reading.
- 19 `IFH-0009`: the cable works but the ECU did not answer (ignition off, the module not fitted,
  asleep or unpowered (fuse pulled or supply fault), or the SGBD does not match the module; no
  SGBDs tried at random).
- 20 `IFH-0010`: the ECU's answer was disturbed.
- 26 `IFH-0016` and 42 `IFH-0032`: the cable sees the ignition as off.
- 100 `SYS-0010`: the SGBD could not start, some files need the module to answer even to load.
- Any other code: the ECU often did not answer.
- The cable codes point at the cable on this Mac: 12 `IFH-0002`, the cable did not answer (check
  the OBD port and that it is plugged into the Mac; `bridge_health` shows it); 13 `IFH-0003` and the
  engine's echo mismatch 9007 `IFH-0003`, no valid echo of the request came back from the cable in
  time, or the send failed (check its switch is set to K-line, the ignition is on and the cable is
  seated at both ends; the first read after the cable is plugged in can fail this way with
  everything in order; the request may have reached the car, so tell the user and do not repeat it
  unless they ask); 16 `IFH-0006` and 48 `IFH-0038`, the cable did not accept the command (check it
  is plugged into the Mac and the OBD port, run `bridge_health`), otherwise the ECU did not answer.

When the job finished but its results could not be read, the message says "The job finished but
its results could not be read…", without the "ECU did not answer" hint. The message then says to
ask the user whether the ignition is on ("ediabas_vehicle_status shows the car is awake only
through a configured voltage source (its battery and KL30 readings come from the cable)") and
before trying again, except for the cable, voltage and ignition codes (`IFH-0002`, `-0003`,
`-0006`, `-0007`, `-0015`, `-0016`, `-0032`, `-0037`, `-0038`), which say only "Ask the user before
trying again." (`ediabas_vehicle_status`'s battery and KL30 readings come from the cable and cannot
settle them). On a job run (`ediabas_job`, `ediabas_jobs`, `ediabas_read_faults`,
`ediabas_vehicle_status`) a code that is not `IFH-` ends with "If the job name may be wrong, check
it with ediabas_describe." (a wrong job name gives `SYS-0008`, never an `IFH-` code).

A module listed in `expectedSilent` in `config.local.json` (`{"ecu", "reason"}`, e.g. a fuse pulled
on purpose for a drain test) that answers `IFH-0009` prints `not answering, as expected: <reason>
(expectedSilent in the settings file)` instead of this error, as normal text in
`ediabas_read_faults`, `ediabas_jobs`, `ediabas_job` and a voltage source of
`ediabas_vehicle_status`; any other code from that module is unchanged.

## Messages

The exact text of the longer messages, word for word. `{…}` and `<…>` are filled in.

### Messages of `bridge_health`

| When | Text |
|---|---|
| the engine is not the default one | `Note: the engine is {engine}, not the default ediabasd-zig: EDIABASD_PATH, else ediabasdPath in config.local.json, names it.` |
| the engine pin matches | `Engine pin: matches (commit {commit}, pinned {time})` |
| an engine that is not the checkout's build | `Engine pin: not pinned ({path} is not the checkout's build)` |
| the engine does not match `engine-pin.json`, or the checkout's build has no pin | `WARNING: engine pin: the next start of the engine is refused: {why}` |
| the cable is free | `cable: free ({port}, latency {1ms\|16ms})` |
| the cable is `absent` | `the K+DCAN cable is not on this Mac. If the Windows VM may have the cable, first ask the user whether a tool there (WinKFP, NCS Expert) is flashing or coding with it: if so, or if the user is not sure, the cable and the VM are left alone until it has finished, as interrupting a flash can leave a module unusable. Only then, if the VM has it, untick it in UTM's USB menu so the Mac gets it back; if not, plug it in. Every read fails with [cable_not_found] until then.` |
| the gate has latched | `WARNING: LATCHED at {time}: the frame gate refused a {what} ({reason}) during {ecu} {job}, concept {c}, frame {hex}. Every job is refused until the owner runs "{ediabasdPath} --config {config} unlatch" in a terminal. Do not run it yourself. The latch file is {latchPath}.` |
| … a send libkline could not record, in place of `the frame gate refused a {what} ({reason})` | `the cable layer could not record a send, so it refused it (not_recorded)` |
| the Mac latched but could not write the engine's latch file | `WARNING: this Mac holds a latch in memory ({why}); every job is refused until the MCP server restarts.` |
| another of the user's processes holds the cable | `WARNING: {name} (pid {pid}) has the cable open. Close it before a session.` |
| more than 5 such processes | `WARNING: and N more programs have the cable open.` |
| the holder lookup failed (`cable.holdersFailed`) | `WARNING: the engine could not check which programs have the cable open, so this Mac cannot say whether another program holds it, and a car read is refused with [cable_in_use] while that check fails. If the Windows VM may have the cable, first ask the user whether a tool there (WinKFP, NCS Expert) is flashing or coding with it: if so, or if the user is not sure, the cable and the VM are left alone until it has finished, as interrupting a flash can leave a module unusable. Only then, if the VM has it, untick it in UTM's USB menu, and quit any other program on this Mac that may hold the cable. Then run bridge_health again; if this stays, restart Claude.` |
| the engine's version is not the server's | `WARNING: the engine is {version} but this Mac server is {mac version}: rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh), then quit Claude completely (Cmd+Q) and open it again.` |
| the policy files differ | `WARNING: the engine's policy file is not the same file as this Mac's, so every ediabas_* tool refuses with [policy_mismatch]. Rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh), or restart Claude.` |
| the engine reports no policy hash | `WARNING: the engine reports no job policy hash, so this Mac cannot check that it carries the same policy file, and every ediabas_* tool refuses with [policy_mismatch]. Rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh), then restart Claude.` |
| the engine does not report what it sends | `WARNING: the engine does not report what it sends (no sent log v1), so this Mac's second check cannot run and every car tool is refused. Rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh), then restart Claude.` |
| this Mac's telegram rule did not load | `WARNING: this Mac's own telegram rule (policy/telegrams.json) did not load ({why}), so every car tool is refused. Put the file back as the checkout has it, then restart Claude.` |
| the engine's last re-read of its config failed | `WARNING: ediabasd could not re-read its config ({problem}). The approved jobs below are the last good list; a removed approval is not applied until the file is valid.` |
| a replay build, in place of the cable line | `WARNING: this engine is a replay build: its cable is a recording ({source}), not the car. Nothing it reads comes from the car. It must never be the installed engine.` |

In the latch warning, `{config}` is the config the server starts the engine with: `ediabasdConfig`,
else the engines' default `$XDG_CONFIG_HOME/bimmer-bridge/config.json` or
`~/.config/bimmer-bridge/config.json`; its `stateDir` decides the folder whose latch `unlatch`
clears. Parts the engine does not know are left out, the latch file too when the engine does not
report it; a path the shell would split is in single quotes; the latch file's path is cut to 300
characters. `locked`, `several` and `unsupported` are the cable's other states.

### Messages of `ediabas_sweep` and `ediabas_census`

**The vehicle order read** (a fresh run with `vehicleOrder.ecu` set; [The sweep](#the-sweep)):

- `Vehicle order stored: …` or `Vehicle order not refreshed: <why>` (the run then goes on with the
  order it finds).
- `Vehicle order not read from the car: <reason>.` and the `Stopped: …` line, when the read would
  take the car session past 10 min or the call past its budget; no run is saved, so the next call
  starts fresh and reads the order first.
- A final-class failure of the read (`frame_refused`, `cable_in_use`, `ediabas_request_lost`,
  `job_timeout`, …) ends the call as an error,
  `The sweep did not start: the vehicle order read (CAS C_FA_LESEN) failed: …`, nothing more sent,
  and stops the run for good as a final failure of the first voltage read does (the next call is
  refused, nothing sent, until `restart: true`); a final-class failure of the decoder's run is the
  same error, not a note:
  `The sweep did not start: the vehicle order decoder (FA FA_STREAM2STRUCT), run after the vehicle order read (CAS C_FA_LESEN), failed: …`.
- An order already read from that module in this car session is used and not read again. A fresh
  start (not a resumed call) then prints where the vehicle order came from (the module check's
  line; without an order, what was tried and that only `always` modules are expected).

**The sweep's lines.** One line per module (`CAS: 2 faults (A0B4 present, A0C1 stored)`, `CDC_E65:
no faults`, `MPM_60: silent (no answer)`, or its `[code]`), then `Swept N of M (K left).` and
`Stopped: …` or `Sweep finished: every module on the list is done.` A module whose SGBD has no
`FS_LESEN` job gets `<module>: no fault memory read: the SGBD has no FS_LESEN job` and is not
counted as an error. A module line counts an entry whose state in the module's own words is "has
not occurred" apart from its faults (`M1: 1 fault (0x1111 present now); 1 entry that has not
occurred (0x2222)`, `M2: no faults; 2 entries that have not occurred (0x3333, 0x4444)`); the run
still stores its code with the module's faults.

**A group's request that fails whole** with a code that does not stop the sweep gives one line for
the modules sent: `M1, M2, M3: [<code>] <message>` (with
`second try: ` after the names in a second try's group). With `census: true` it is one line per
module instead, so each can end with its `IDENT` text. A `bad_request` answer to the whole request
is not one of these: it stops the run for good ([The sweep](#the-sweep)).

**The sweep's lines with `census: true`.** Each module line ends with the `IDENT` text, in the
census's words: `CAS: no faults; IDENT: answered, ID_BMW_NR 6943832`, `…; IDENT: no answer`, `…;
IDENT: no IDENT job in the SGBD`, or its `[code]`. A silent or skipped module's line has no `IDENT`
part. A read the call's stop left owed ends `; IDENT: not asked (<label>)` (`budget`, `cancelled`,
`stopped`, `no car session`, `car session limit`), and a call that stops with reads owed says `IDENT owed: A, B.`
before its `Stopped: …` line (after `Second try owed: …` when both are owed; neither after a final
stop). A read owed from an earlier call has a line of its own, `CAS: IDENT: answered, …`. A resumed
call that passes `census` with the other value has the note `This sweep was started with the
census. Call with restart: true to change that.` (or `without`) before the module lines. When every module is done: the module
check, then the census's table, its count, the changes since the previous stored census and the
`Stored:` line, as below.

**The census's lines.** One line per module (`CAS: answered, ID_BMW_NR 6943832`, `MPM_60: no
answer`, or its `[code]`), then `Census: N of M (K left).` and `Stopped: …` or `Census finished:
every module on the list is done.` A module whose SGBD has no `IDENT` job gets `<module>: no IDENT
job in the SGBD` and is not counted as an error. When every module is done: a table (module,
`ID_BMW_NR`, `ID_HW_NR`, `ID_SW_NR*`, `ID_DATUM*`, `ID_LIEF*` as the SGBD names them, the other
`ID_*` fields under `other:`, and `label <text> (<settings file>)` from `moduleLabels`, never
compared, where the settings file is `config.local.json`, or in an installed bridge the name of the
file `EDIABAS_LOCAL_CONFIG` names, whose full path follows the table once as `Labels from
<path>.`), `Answered N of M expected modules; no answer: …`, then the changes since the previous
stored census (`HKL_65_2 ID_BMW_NR 7188110 → 7188111`, `appeared: …`, `went silent: …`; the first
census says `no earlier census stored`) and `Stored: <dataDir>/census/<finished-at>.json`.

**Second tries, both.** A module that gives no answer is tried once more after the rest of the list
(`<module>: second try: …`), unless it was also silent in the run this one replaced; a call that
stops while second tries are owed names them (`Second try owed: …`) before its `Stopped: …` line.

### Messages of `ediabas_drain_read`

- One line per step done in the call (`Step 1 done: … (5 of 5 read).`; the reads the step did not
  store on the next line,
  `Not stored in step 2: IHKA60:FS_LESEN ([ediabas_error]); it is not run again in this car session.`),
  then `Steps left: 2, 3. Call ediabas_drain_read again.`
- When no step is left, first `Drain read complete (car session of <local start>).`, or, when a step
  run in this car session left reads unstored,
  `Drain read done, with reads missing (car session of <local start>).`; then this call's `Step N
  done: …` lines and warnings, then those `Not stored in step N: …` lines (on every such call).
- After a final-class error in a step:
  `Stopped: step N ended with [code]. Do not call ediabas_drain_read again until the cause is dealt with …`
  (the step's `Not stored in step N: …` line above it then ends with the codes, without `the next
  call runs this step again`, which only a cancelled step's line says).

### Messages of `ediabas_changes`

The charge counters, after the `Battery` values:
`Charge counters, N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 (<earlier> → <later>):` with total charge,
total discharge and discharge with the engine running, each old → new Ah with the difference, and
`calculated: discharge with the engine off <Ah> over <h> between the reads = <mA> mA on average (the hours include any time the engine ran; counters from the DME, the division is the bridge's)`:
the counters are the DME's, the subtraction and division the bridge's. No average, and a `not
calculated: …` line saying why, when a battery was registered between the reads (the DME's last
registration, `STAT_BATTERIETAUSCH_LETZTER_WERT`, differs; both are printed), a counter or the last
registration was not read in one of the reads, a counter is lower than in the earlier read (a
battery registration resets the counters), the reads are less than 6 h apart, or the engine-running
counter rose more than total discharge
(`not calculated: discharge with the engine running grew more than total discharge`).
