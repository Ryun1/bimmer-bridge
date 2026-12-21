# reference/harness: the parity harness

The .NET tools that hold the Zig engine (`ediabasd/`) to the .NET reference engine
(`reference/engine/`), and their tests. None of them is built by a release or installed, and none
opens a device. The golden files they write and check are in `policy/cases/golden/`
([policy/cases/golden/README.md](../../policy/cases/golden/README.md)); the desk tools beside them (comparisons,
traces, MCP calls on a replay build) are in `tools/` ([tools/README.md](../../tools/README.md)).

| Folder | What |
|---|---|
| `coverage/`, `coverage.Tests/` | the parity harness's runner (`coverage run`, `compare`, `opcodes`), its job lists (`jobs.json`, `tail-jobs.json`, `fixture-jobs.json`, `fixture-jobs-replay.json`, which `ediabasd/build.zig` also reads), and its tests, which hold the golden files |
| `census/`, `census.Tests/` | offline surveys of an SGBD folder (`census concepts`, `opcodes`, `ds2`), and upstream BESTDIS's listing of an SGBD and its hash per file (`listing`, `listing-hashes`), the reference for the Zig decoder |
| `ediabasd-replay/` | the .NET engine on a libkline recording in place of the cable ([tools/README.md](../../tools/README.md#the-replay-builds-ediabasd-replay)) |
| `gate-screen/` | the gate screen (below) |

Their tests, from the repo root, with the .NET 10 SDK as
[docs/development.md](../../docs/development.md#prerequisites) gives it:

```sh
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
$D test reference/harness/coverage.Tests && $D test reference/harness/census.Tests
```

Every other suite: [docs/development.md](../../docs/development.md#test-suites).

## Gate screen (`gate-screen/`)

Opens no device. For each SGBD named, runs every job the policy allows by name that takes no
argument through EdiabasLib and `KlineInterface` into an empty libkline replay, and reports what
libkline's frame gate did with the first telegram: refused (with its service byte), let through,
or nothing sent. An SGBD whose `INITIALISIERUNG` sends first is reported as not screened past
it; a group is screened by its identification telegram. `--with-args SGBD:JOB` also runs a job
whose arguments are optional. `--refused` writes the refused pairs for `tools/sessions/gate-refused.json`
(names and service bytes only), which the job-list test checks every trip job list in
`tools/sessions/` against. The first results: [m2-results.md](../../docs/history/results/m2-results.md),
section 2.

`--rows FILE` writes one JSON line per probe (format: [golden/README.md](../../policy/cases/golden/README.md),
`gate-rows.jsonl`); `ediabasd-run gate-screen --ecu DIR --rows FILE [--with-args SGBD:JOB]...
SGBD...` (`ediabasd/src/dev/gate_screen.zig`) writes the same rows for the Zig engine, so `diff`
compares the two engines. Where they differ by design: a row whose job sets D-CAN (D41 in
[ediabasd/DIFFERENCES.md](../../ediabasd/DIFFERENCES.md): the Zig engine answers IFH-0014), `nothing_sent` when nothing was sent before, else with the
first telegram's outcome. The Zig tool also prints, totals only, the longest parameter block
an `xsetpar` was handed and how many SGBDs ran `xsetpar` with IFH-0041 masked, counted on the
paths the probes reached. Each writes only its own files, and each refuses an output inside
DIR (exit 2).

```sh
DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build reference/harness/gate-screen
DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec reference/harness/gate-screen/bin/Debug/net10.0/gate-screen \
  --ecu ~/ediabas-ecu/Ecu --out ~/m2/gate-screen.json --refused tools/sessions/gate-refused.json \
  --with-args E60:IDENT_FUNKTIONAL --with-args E60:FS_LESEN_FUNKTIONAL NVE_65 CAS …
(cd ediabasd && zig build runner)
ediabasd/zig-out/dev/ediabasd-run gate-screen --ecu ~/ediabas-ecu/Ecu --rows ~/m3/d/zig.jsonl \
  --with-args E60:IDENT_FUNKTIONAL --with-args E60:FS_LESEN_FUNKTIONAL NVE_65 CAS …
```

<a id="parity-harness-m3"></a>

## Parity harness

These tools judge the Zig engine against the .NET engine (EdiabasLib on libkline), which is the
reference. **None of them opens a device**: every engine run uses the offline interface, the
capture interface (which connects in memory and stops a job at the first call that would reach a
car) or a libkline replay file. Results:
[m3-results.md](../../docs/history/results/m3-results.md#part-2-the-parity-harness), and for the interpreter
held to them, [part 3](../../docs/history/results/m3-results.md#part-3-the-interpreter-core) and
[part 4](../../docs/history/results/m3-results.md#part-4-jobs-and-the-outside). In the commands below,
`D=/opt/homebrew/opt/dotnet@10/bin/dotnet` with `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec`.

### `coverage run`

```sh
$D run --project reference/harness/coverage -- run --out FILE [--jobs FILE] [--ecu DIR] [--interface replay|offline|capture] \
  [--replay FILE | --strict-replay FILE | --replay-dir DIR | --strict-replay-dir DIR] [--record DIR] \
  [--trace DIR] [--calls FILE]
```

Runs a job list through the .NET engine, using a fresh EdiabasNet for each run of the list. It
writes one JSON line per job: run, index, SGBD, job, ok, error, and every result set. Each result
has its type, its value and the formatted text of each format the run asks for.

- `--out FILE`: required. An existing file is overwritten.
- `--jobs FILE`: the job list. The default is `reference/harness/coverage/jobs.json` (corpus a: 217 jobs in 125
  runs). `reference/harness/coverage/fixture-jobs.json` is the list for this repo's fixture SGBDs, and
  `reference/harness/coverage/tail-jobs.json` the reference for what corpus a's trace does not hold
  (`results11`'s jobs after `TEST_CFG_FLAGS`, and a group resolved twice). A run's keys:
  `run`, `sgbd`, `jobs`, and optionally `formats`, `config`, `note`, `volatile` and `trace` (a
  JSON boolean, default true; `false` runs and records the run but never traces it).
- `--ecu DIR`: the Ecu folder. The default is upstream's
  `third_party/ediabaslib/EdiabasLib/Test/Ecu`. In that folder, only upstream's five test SGBDs may
  run (`cmd_test1`, `cmd_test2`, `base1`, `base2`, `cmd_ident`); the BMW-derived files beside them
  may not. Any other folder lifts that guard.
- `--interface replay|offline|capture`: `offline` is EdiabasLib's offline interface: never
  connected, so every opcode that needs a connection sets IFH-0056 and every other one that
  reaches it (but xconnect and xhangup) throws. `capture` is `CaptureInterface`, a fresh one per
  run: it connects in memory, records what a job asks of it, reads the voltages as 12000 mV and
  key bytes and state as empty, and stops the job at the first call that would reach a car (any
  transmit, reset, boot, port, loop test, programming voltage or SI relay). `replay` (the
  default) is `KlineInterface` over a libkline replay. With no recording named, the replay is
  empty: an xconnect opens nothing, and every send fails.
- `--replay FILE`: a lenient replay of a libkline recording. Each send must match the next
  recorded send, and a receive returns what was recorded after it.
- `--strict-replay FILE`: a strict replay. Every cable call must be the recording's next event,
  with the same values. The rules are in [kline/README.md](../../kline/README.md). At the end of
  each run, the replay must have been opened, have had no mismatch, and have no event left over.
- `--replay-dir DIR`, `--strict-replay-dir DIR`: the same, but each run has its own recording:
  run `R` replays `DIR/R.jsonl`. A run whose file is missing is not run and writes no record;
  it is an error (exit 1 at the end), and the other runs still run. Every run name must be a plain
  file name (not empty, not `.` or `..`, no `/`, `\` or control character), and no two runs may
  claim one name, ignoring case and Unicode form: run `R` claims `R.jsonl` and `R`, so `a` and
  `A`, or `a` and `a.jsonl`, cannot be in one list. A list that breaks this is refused before any
  job (exit 1). The same rule holds with `--trace`, which names a file by the run too.
- `--record DIR`: record each replay session to `DIR/kline-<time>-<pid>.jsonl`. This is a
  version-2 recording, in which every receive has its `want` and timeouts. A missing DIR is
  created; a DIR that is a file is a usage error (exit 2, "could not record to DIR"), before any
  job. libkline refuses to open a replay it cannot record, so if the file cannot be created in
  DIR (a folder it may not write to), no session opens: a strict replay reports "never opened"
  (exit 3), and on a lenient one every job that connects fails. With `--replay-dir` or
  `--strict-replay-dir`, run `R`'s session is recorded under `DIR/R/` and, when that folder ends
  up holding exactly one file with one `open` event, moved to `DIR/R.jsonl` (the folder is
  removed). A run is only ever given a recording this command wrote: if, before any job, a run's
  `DIR/R.jsonl` exists, or its `DIR/R` is anything but an empty folder (an earlier command's
  recording, say), the command is refused (exit 1) and nothing is run or written; use an empty
  folder. When the folder does not end up holding one session (no session, several files, several
  sessions in one file) nothing moves, nothing is overwritten, and the run is reported with exit
  3. A run that never connects records no session, so a job list with such runs exits 3 here
  even when every replay went well: read the message, it says "holds 0 files".
- `--trace DIR`: write EdiabasLib's level-3 job trace (`IfhTrace 3`) for each run to
  `DIR/<run>.trc`, but for a run with `"trace": false` in the job list (it is run and recorded,
  not traced: `fix_clock`, whose steps would hold the clock).
- `--calls FILE`: with `--interface capture` only. One JSON line per job, in job order:
  `{"run","index","job","calls","parameterSets","lastCommParameter","lastCommAnswerLen"}`: the
  capture interface's calls since the previous job ended (a group's `IDENTIFIKATION` counts for
  the job that follows; calls by the `ENDE` at dispose are on no line), how many times `xsetpar`
  set the parameters in that time, the last parameter array once the job has ended, and the last
  answer-length array `xawlen` set, as given (each null before any).

At most one of `--replay`, `--strict-replay`, `--replay-dir` and `--strict-replay-dir` may be
given. None of them, nor `--record`, goes with `--interface offline` or `capture`. `--calls` with
any interface but `capture` is a usage error (exit 2), as are these. So is an output inside the Ecu
folder (as `ediabasd-run run` refuses it): `--out`, `--calls`, the `--trace`
folder, a traced run's trace file or the `--record` folder whose real path
(links resolved, ASCII case folded; `reference/harness/coverage/RealPaths.cs`) is the folder or under it,
checked before anything is made. `--out`, `--calls` and `--record` that are a link to nothing are
refused too (exit 1).

A lenient replay (`--replay`, `--replay-dir`) that mismatched in a run prints a warning to stderr
and leaves the exit code as it was: `coverage: <run>: the lenient replay mismatched: <text>`
(libkline's text for the first mismatch, which never holds `; `). With `--record`, the text is
followed on the same line by `; the recording written lacks this send and every later send of the
session (the other calls are written): do not replay it strictly`. That is what libkline does: a
broken lenient replay refuses every later send of the session before it is recorded, while every
other call, receives included, is still recorded; a session after a reconnect is a fresh replay,
recorded whole. The empty replay used when no recording is named does not warn.

The output holds no path and no time. The Ecu folder is written `<ECU>` in every text, and a
result named in its run's `volatile` list is written `<volatile>`. A real that is not finite is
written as the text `NaN`, `Infinity` or `-Infinity`.

Exit codes: 0 written; 1 an error (a missing recording, folder or job list, an SGBD outside
the guard, a run name that cannot name a file, a record folder holding an earlier recording, or a
run whose recording `--replay-dir` or `--strict-replay-dir` lacks);
2 usage; 3 a run's replay or recording is not as it must be: a strict replay did not go as
recorded, or a run's recording could not be moved to `DIR/R.jsonl`. With exit 3 the output is
still written; when a run has an error and another a problem, the exit is 1. Each error, problem
and warning is printed to stderr with its run's name, also when a later run ends the command
with an error. A strict replay's problems: the replay was
never opened, it mismatched (with the event's index), it opened the recording more than once
("opened the recording N times"), or events were left over, with the first one the engine did not
reach ("has 2 events left over, the first unused is event 7 (send)", numbered as a mismatch is). A
recording that was not moved: "its recording was not moved to DIR/R.jsonl: …; the files stay where
they are".

### `coverage compare`

```sh
$D run --project reference/harness/coverage -- compare A.jsonl B.jsonl [--labels a,b] [--exact]
```

Pairs two runs' records by run and index. For each pair it compares ok, the error code, and
every set's results by name: type, value, and each formatted text. Without `--exact`, the order
of results within a set and the case of their names are ignored. A real is compared as a number
(`1E+20` equals `1e20`). A real that is not finite is compared as its text. `--exact` also
compares the error text, and each set's names in order and as spelled. This is the mode for Zig
against .NET. Without it, a run of EDIABAS in the VM (the one of 2026-11-23) can be compared (EDIABAS and EdiabasLib word
errors differently). `--labels` names the two sides in the output (default `vm,mac`). Exit 0
when every job matches, 1 when any differs, 2 on a usage error.

### `coverage opcodes`

```sh
$D run --project reference/harness/coverage -- opcodes --out FILE
```

Writes upstream's opcode table as a JSON array in table order: code, mnemonic, and whether
EdiabasLib implements it. The table is EdiabasNet's private `OcList`, read by reflection. Exit
0; 1 if a member it reads is gone; 2 on a usage error. The committed copy is
`policy/cases/golden/opcodes.json`.

### `census listing` and `listing-hashes`

```sh
$D run --project reference/harness/census -- listing FILE
$D run --project reference/harness/census -- listing-hashes DIR --out FILE
```

The reference for the decoder: upstream's disassembler, BESTDIS (`Tools/BESTDIS`), run by
reflection on a copy of the file in a fresh temporary folder. `listing` writes one SGBD's listing
to stdout, its bytes as BESTDIS writes them (Windows-1252), exit 0, or exit 1 with the reason on
stderr. `listing-hashes` writes one line per `.prg` or `.grp` at the top of DIR (the extension in
any case) to FILE: `<sha256 of the listing>  <file name>`, or `error  <file name>` for a file
whose layout is refused or that BESTDIS throws on, the reason on stderr only. Lines are sorted by
the file name as on disk, ordinal. It prints `N files, M errors: FILE`. FILE inside DIR is exit 2.
BESTDIS cannot list a file with -1 at header 0x94, 0x7C or 0x84 (it seeks there unchecked), which
includes this repo's fixture SGBDs but the DS2 ones, which `SgbdBuilder.listable()` gives a version
info and an empty uses list. `census concepts` and `census opcodes` are the first census of the
owner's SGBD folder (milestone M0; milestones: [docs/history/README.md](../../docs/history/README.md)).

### `census concepts --rows`: corpus c

```sh
$D run --project reference/harness/census -- concepts DIR [--json OUT] --rows FILE
```

Runs the `INITIALISIERUNG` of each `.prg` at the top of DIR (the extension in any case) on the
capture interface, a fresh engine per file, with DIR's real path as EcuPath. It prints the
census table, as without `--rows`, and writes one JSON line per file to FILE:
`{"file","status","concept","params","calls","error","sets"}`, sorted by the bytes of the name.

- `status` is `ok`, `no_xsetpar`, `job_error` or `error`.
- `error` is null, the EDIABAS error's name, `"stopped: MEMBER"` (the capture interface stopped
  the job at that call), or `"failed"`.
- `sets` are written as `coverage run` writes them, the folder as `<ECU>`.
- An entry that is not a regular file of at least one byte, or is a symbolic link, is never
  opened: its row is `error`/`failed`.
- FILE must be outside DIR: real paths are compared, links resolved, without ASCII case, else
  exit 2.
- FILE's folder must exist, else exit 1.
- FILE is written whole beside its real path, then renamed over it, so nothing in DIR is written.

`ediabasd-run init-census` writes the same rows from the Zig engine
([ediabasd/README.md](../../ediabasd/README.md#ediabasd-run-the-zig-runner)). The golden file is
`policy/cases/golden/init-rows.jsonl`. For the owner's folder (corpus c), outputs stay outside the repo
and only totals are written down:

```sh
$D run --project reference/harness/census -c Release -- concepts ~/ediabas-ecu/Ecu --rows ~/m3/c/rows-net.jsonl
ediabasd/zig-out/dev/ediabasd-run init-census ~/ediabas-ecu/Ecu --out ~/m3/c/rows-zig.jsonl
cmp ~/m3/c/rows-net.jsonl ~/m3/c/rows-zig.jsonl
```

### `census ds2`: what the DS2 files' jobs send

```sh
$D run --project reference/harness/census -- ds2 DIR [--json OUT [--resume]] [--only a.prg,b.prg] [--run-seconds N]
```

The DS2 census ([the DS2 plan](../../docs/history/plans/2026-12-05-ds2.md)): the evidence for which
DS2 read jobs may ever be exact telegram entries. Only status `constant` can make a job eligible,
and every doubt keeps a job from it.

- The `.prg` entries at the top of DIR, as `concepts` reads them; a link, FIFO, folder or empty
  file is never opened, nor a file whose used SGBD is one. A file is a DS2 file when the first
  parameter block its `INITIALISIERUNG` sets has concept 6; the others are left out, counted by
  reason (`not_a_file`, `uses_not_a_file`, `unreadable`, `init_failed`, `no_xsetpar`, `not_ds2`).
- Every job but `INITIALISIERUNG` and `ENDE` runs four times without arguments, each on a fresh
  engine against `Ds2FakeModule`: fillers 00, 55 and FF with answer length 8, then 00 with 12. The
  fake opens nothing and stops nothing; it answers `A LEN A0 f … CS` and records every send
  (`transmit`, `frequent`, `raw`) and every call that would reach the car. It answers `xtype`,
  `xvers` and `xstate` as upstream's K+DCAN interface does (`OBD`, 209, `00 00`). Each run is cut
  at the engine's job starts: `INITIALISIERUNG`'s and `ENDE`'s sends are their own rows, never a
  job's.
- Each run is aborted after 10 s (`--run-seconds N`; 0 for none) or a million opcodes, whichever
  comes first. The engine asks for the abort between opcodes; a run that sleeps in a `wait` is
  interrupted on its thread at the clock limit, and that run's engine is not used
  again (no `ENDE` on it: its exit is recorded as skipped). A run also stops when it has recorded
  4,096 sends or 4,096 calls (`capped`). Every run opens the file on a fresh engine and
  runs `INITIALISIERUNG` first. The command prints `census: file N of M` on stderr before each
  file, counts only.
- With `--json OUT`, each finished file's row (or why it is left out) is added to
  `OUT.partial.jsonl` beside OUT as it finishes, and flushed. `--resume` goes on from it:
  the files it holds are not run again, a last line cut by a stop is dropped and its file run
  again. Without `--resume` an existing partial file is refused (exit 2), never written over. At
  the end the conflicts, possible conflicts and tally are computed over every row, resumed and
  new, OUT is written and the partial file removed. A file whose listing, run or dispose throws
  is left out as `failed` and the census goes on. Ctrl-C or SIGTERM stops it: the partial file is
  kept, the exit code is 130 (or 143). Two runs on one folder give the same bytes.
- A job's status is the first that holds: `args` (BESTDIS's listing reads an argument, or the job
  declares one), `reaches` (a raw send, reset, boot, loop test, port, programming voltage or SI
  relay, run or in the listing), `unlisted` (BESTDIS cannot list it), `error` or `incomplete` (a
  run ended in an error, an exception or a limit, before or after a send), `not_okay` (a run ended
  normally with a `JOB_STATUS` that is not `OKAY`), `no_send`, `variable` (the four runs sent
  different bytes), `constant`.
- A conflict is an address and data, cut as the telegram rule's step D2 cuts a DS2 frame (with or
  without the SGBD's own checksum, under concept 6 only), that a `constant` read, `INITIALISIERUNG`
  or `ENDE` sent and that any run of a job outside the read class sent: a job of class other, or
  an `INITIALISIERUNG` or `ENDE` that is not `constant`.
- A possible conflict: a `constant` read's address and first data byte,
  sent by a job of class other that is not `constant` (it takes arguments, its bytes varied, it
  stopped, ended not `OKAY`, reaches, or is unlisted), whatever the length. It moves no status; it
  is evidence for whoever decides the list.
- The tally's lines for the decisions: G1, "listed jobs that use frequent mode", "unlisted jobs
  (frequent mode unknown)" and the same for identification and fault-memory jobs ("jobs with
  UsesFrequent" counts every unlisted job as true: it is not G1's answer); G2, "files with an
  identification job", "files whose identification job is not constant", identification and
  fault-memory jobs by status; G3, "files whose init or exit job sends and is not constant"; G4,
  the `par[9]` lines; G5, "jobs that set another concept"; G6, "conflicts". A run over part of the
  folder (`--only`) says on its conflict lines that they are among the files run only.
- stdout and stderr carry counts only, always: no file name, job name or telegram. The rows go to
  OUT only, which must be outside DIR and outside any git work tree (a `.git` entry in its folder
  or above; exit 2), and not a link to nothing (exit 2); it is written whole beside its real
  path, then renamed over it.
- Limits: BESTDIS lists a job only up to two `eoj` in a row, so code past them, reached by a jump,
  is in no section: an argument read or a reaching opcode there is seen only if a run executes it.
  Class `read` is by job name only (`IDENT`, `FS_LESEN`, `STATUS_*`): a `STATUS_` job that writes
  is classed read. `constant` means the same bytes on the fake's four runs, not read-only. The
  fake never answers NAK or busy, gives only the lengths 8, 12 or the job's own `xawlen`, and 12 V;
  a branch on another answer value is unseen (the exact-telegram gate refuses what it then sends).
- BESTDIS lists a copy of each file in `$TMPDIR/census-bestdis-*`, removed as the listing ends
  (also on Ctrl-C). After a `kill -9`, or a crash, remove what is left:
  `rm -rf "$TMPDIR"/census-bestdis-*` (copies of the owner's SGBDs).

Before the desk run (the owner's folder):

- A stall shows as `census: file N of M` not moving for longer than a few clock limits; stop it
  with Ctrl-C and start it again with the same command and `--resume`: the files already finished
  are kept, the file in hand is run again.
- Conflicts are only among the files run: a run with `--only` is not evidence for the folder, and
  its counts must not be added to another part's. Use one run, resumed as often as needed.
- `read` is by job name, and `constant` means "the same bytes on the fake's runs", not read-only.
- Keep `--json` (and so its partial file) outside any synced folder (iCloud Desktop or Documents)
  as well as outside the repo; the census refuses only the Ecu folder and git work trees.
- After a `kill -9`, check `$TMPDIR` for `census-bestdis-*` folders, as above.

The tests run it on `fix_ds2.prg`, `fix_ds2i.prg`, `fix_ds2x.prg` and `fix_ds2w.prg`
(`ediabasd/src/testing/fixtures.zig`). On the owner's folder it runs only with the owner's go; OUT stays
outside the repo, and only counts are written down:

```sh
$D run --project reference/harness/census -c Release -- ds2 ~/ediabas-ecu/Ecu --json ~/ediabas-ds2-census.json
# after a stop: the same, with --resume
$D run --project reference/harness/census -c Release -- ds2 ~/ediabas-ecu/Ecu --json ~/ediabas-ds2-census.json --resume
```

### `ediabasd-run`: the Zig runner

`ediabasd-run` is the Zig side of these tools: `listing`, `listing-hashes`, `follow`, `run`,
`init-census` and `gate-screen` on the Zig engine, built by `zig build runner` in `ediabasd/`
(`ediabasd/src/dev/`). Its commands, flags, exit codes and the comparisons with the commands
above are in [ediabasd/README.md](../../ediabasd/README.md#ediabasd-run-the-zig-runner).

### Golden files (`policy/cases/golden/`)

What each golden file is, which test writes it, and the one command that regenerates them all
are in [policy/cases/golden/README.md](../../policy/cases/golden/README.md#regenerate-everything).

### `trace-diff.ts`

```sh
node tools/trace-diff.ts A.trc B.trc [--context N]
```

Finds the first instruction where two level-3 job traces disagree, for example the .NET engine
and the Zig interpreter running the same job. The steps are the `>` and `<` lines, compared by
phase, address and text; line numbers are not compared. A register holding another value after
an instruction is found at that instruction. A trace that is a prefix of the other differs at
its end. On a difference the tool prints the N steps before it (default 5) from A, then each
side's step as `FILE:LINE` and the line. Exit 0 the same (`same: N steps`), 1 different, 2 on a
usage error, a file that cannot be read, or a file with no instruction line. Two empty traces
are never "the same".

### `trace-opcodes.ts`

```sh
node tools/trace-opcodes.ts --table policy/cases/golden/opcodes.json [--json] TRACE...
```

Counts the opcodes a set of traces executed, most frequent first. It then lists the implemented
opcodes of the table that never ran, in table order, and then any mnemonic that ran but is not
in the table. `--json` writes one object: `traces`, `steps`, `counts`, `distinct`,
`neverExecuted`, `notInTable`. A trace with no instruction counts as a trace (corpus a has one:
job `MISSING`). A mnemonic not in the table is reported in `notInTable` with exit 0; it means a
line was misread or the table is incomplete. Exit 2 on a usage error, a file that cannot be
read, a table that is not a list of `{mnemonic, implemented}`, or when no trace at all has an
instruction. The account for corpus a:

```sh
$D run --project reference/harness/coverage -- run --interface offline --trace /tmp/trc-a --out /tmp/a.jsonl
node tools/trace-opcodes.ts --table policy/cases/golden/opcodes.json --json /tmp/trc-a/*.trc > /tmp/opcodes-a.json
```

### Make a strict recording from an old one

libkline refuses a strict replay of a recording made before 2026-12-04: its receives have no
`want`, and a receive that got nothing has no event. Instead, replay the old recording leniently
with `--record`, and then replay the new recording strictly. Use a job list of the one run the
recording belongs to, and `--ecu` naming the Ecu folder the recording was made with (a trip's
SGBDs are not upstream's test SGBDs, and the default folder's guard refuses them). `/tmp/rec`
must be an empty folder (or missing), so that the glob names only the new recording:

```sh
$D run --project reference/harness/coverage -- run --jobs ONE-RUN.json --ecu ECU --replay OLD.jsonl --record /tmp/rec --out /tmp/r1.jsonl
$D run --project reference/harness/coverage -- run --jobs ONE-RUN.json --ecu ECU --strict-replay /tmp/rec/kline-*.jsonl --out /tmp/r2.jsonl
```

If the old recording does not cover what the engine did, the first command says so: `coverage:
<run>: the lenient replay mismatched: <text>; the recording written lacks this send and every
later send of the session (the other calls are written): do not replay it strictly`, with
libkline's text for the first mismatch. Its exit code stays 0.

The glob must name one file. The new recording may be more than one file (one per second in
which a session opened), or one file with more than one session (several `open` events) if the
run connected more than once: a strict replay is one session (see "Known limits"), so split it
first (`node tools/telegrams.ts split`). The second command must exit 0. A send the old recording
does not hold is a mismatch: it is not written, and no later send of that session is either,
though the session's other calls and receives are. In that case the strict replay stops at the
first missing send (exit 3, `the strict replay did not go as recorded: event N …`). The old
recording did not cover what the engine did.

### Known limits

- A strict replay is one session. Every open of the recording starts again at its first event:
  each run of the job list opens it afresh, and so does a run whose SGBD hangs up and connects
  again. A run that opened it more than once exits 3 with "opened the recording N times"; on a job
  list of more than one run, every run that never connects reports "never opened" and the
  command exits 3. A strict recording is for a one-run job list whose run connects once. A
  recording file can also hold several sessions (libkline appends every session a process opens
  within the same second to one file, each beginning with an `open` event): split it into one
  file per session (`node tools/telegrams.ts split`) before replaying it strictly
  ([kline/README.md](../../kline/README.md), replay rule 7). For a job list of several runs, give
  each run its own recording with `--strict-replay-dir`.
- The SGBD guard of `--ecu` compares full paths without resolving symlinks. A symlink to
  upstream's folder lifts the guard.
