# How the Zig engine differs from the .NET reference engine

The Zig engine (`ediabasd/`, `ediabasd-zig`) is a port of the .NET reference engine
(`reference/engine/ediabasd-net`, EdiabasLib on libkline), held to its answers by the golden files
([policy/cases/golden/README.md](../policy/cases/golden/README.md)). Where it answers otherwise
on purpose, the difference is listed here under a D number: a stable ID for that one difference.
Code comments, tests and other docs cite them as `README D<n>` (written when the list was part of
[README.md](README.md#how-it-differs-from-the-net-engine)) or `D<n>`; both mean the entry here.

A number is never reused. An entry that no longer applies says so and keeps its number, and the
numbers not in the list (D2, D3, D35 to D39, D49 to D59) are not in use. A new difference, a fuzz
finding that EdiabasLib lacks included, takes the next number after the highest. Each entry says
whether it is proposed or confirmed by the owner, and most say what it costs if it is rejected.

## The engine as a whole (D1 to D8)

- D1 is gone (plan 5, task 15): `job` and `jobs` run on the device, as the .NET engine's do.
  `serve` exits 3 after answering a request whose job did not stop (StdioServer's exit). The
  port is the config's `port`, else the one cable libkline finds; when it finds none or
  several, both engines write ResolvePort's warning to stderr and the job answers `no_device`.
  The .NET engine writes it each time it resolves the port (twice a request); this one once, at
  the open. A device open also refuses a `latencyMs` other than 1 or 16 (`unsupported`), as
  libkline does, beside the config's own check.
- D4: the job policy's patterns must be in the subset `src/pattern.zig` reads; any other
  pattern makes the policy unavailable, and every verdict is then `policy_unavailable`.
- D5: policy text outside Windows-1252 is refused, and a `reviewedJobs` entry holding such a
  character is counted as ignored.
- D6: `config.json` is read as strict JSON; comments and trailing commas are refused with a
  message that says so.
- D7: in audit lines every byte outside printable ASCII (0x20 to 0x7E) becomes `_`.
- D8: a table index entry with rows but no columns makes the file `sgbd_unreadable` ("table
  index entry N is not a table"); the .NET engine reads it as that many empty rows. None of the
  owner's 46,681 tables has no columns.

## The interpreter core (D9 to D40)

The interpreter core adds bounds EdiabasLib does not have, where their absence would be a crash or
unbounded memory in Zig. No reference run reaches one.

- D9: the stack holds at most 65,536 bytes. A push past it fails the job, where EdiabasLib's
  stack grows without end.
- D10: the program counter and every operand stay inside the file. A jump outside it, or an
  operand that runs past its end, fails the job, as EdiabasLib's `EndOfStreamException` does,
  with this engine's message.
- D11: a string register size above `Int32.MaxValue` fails the job at its start. EdiabasLib's
  allocation throws there too, but outside the job's `try`, so it logs no `executeJob Exception:`
  line.
- D12: an SGBD that uses more than 65,535 other files is not an SGBD (`NotSgbd`). EdiabasLib has
  no such limit.

- D13: a string register size (a header's 0x18) above 1 MiB fails the job at its start. EdiabasLib
  allocates up to 2 GiB for each of 16 registers. The largest of the owner's 1,603 SGBDs is 64 KiB.
- D14: the shared memory holds at most 1,024 keys and 16 MiB of keys and values. A `shmset` past
  either fails the job and changes nothing; EdiabasLib's dictionary grows without end.
- D15: a format whose width or digit count (`L1` or `L2`) is above 1,024 is null in
  `formatResult`. EdiabasLib pads to any width.
- D16: two files of one name and type that differ only by letter case (`nve_65.prg` beside
  `NVE_65.PRG`) are refused, never picked by directory order: `describe` and `describeFile` answer
  `sgbd_unreadable`, and an SGBD that uses such a file fails to open rather than running without its
  base jobs. EdiabasLib asks for the name lower-cased (an SGBD it runs and each file it uses) and
  opens the file of exactly that name if there is one, otherwise the first file of the folder's
  listing that matches without letter case (`MemoryStreamReader.GetRealFileName` and `GetDirDict`).
  It reads the file type first through the name as the caller spelled it (`GetFileType` in
  `ResolveSgbdFile`), which can be the other file. Which file runs would then depend on the names
  on disk and on listing order, while this engine's approvals are pinned to one file's contents. A
  Windows or default macOS folder cannot hold both; one file is found whatever the case of its name.
- D17 (proposed, to be confirmed by Ryan): a job holds at most 65,536 result sets besides set 0.
  The `enewset` that would close one more fails the job. So does a job that ends normally with
  the cap reached and results stored since the last `enewset`: closing that last set at the end
  of the job fails it with the same message, where EdiabasLib closes it without a check. Set 0
  is still built. EdiabasLib's list grows without end, so a job that calls `enewset` in a loop
  takes all the memory there is.
- D18 (proposed, to be confirmed by Ryan): a job stores at most 64 MiB of results: every name and
  value an `erg*` or `ergsysi` stores (a replaced value still counts), with each result's own
  bookkeeping. The store that would pass it fails the job and changes nothing. EdiabasLib's
  dictionaries grow without end.
- D19 (proposed, to be confirmed by Ryan): the config properties hold at most 1,024 names and
  1 MiB of names and values (`src/interp/props.zig`). A `cfgis` that would pass
  either fails the job and changes nothing; writing a name already there reuses its room, so a
  job that writes one name in a loop does not grow. EdiabasLib's dictionary grows without end.
- D20 (proposed, to be confirmed by Ryan): `tabsetex` opens only a file of the Ecu folder whose name
  is letters, digits, `_` and `-` (at most 64; D32's rule), `.prg` or `.grp`, matched without letter
  case; any other name (`..`, a path separator, an absolute path, a dot) is not found, SYS-0002.
  EdiabasLib joins the name to the Ecu path, so such a name opens a file outside the folder. A file
  found but too large or ambiguous (D16) is SYS-0002 too, as an open that fails inside `tabsetex`'s
  `try`. Each file is read once per open SGBD (`src/interp/ops_tables.zig`'s `Cache`), where
  EdiabasLib opens it again at each `tabsetex`; the answers differ only if the file changes on disk
  meanwhile.
- D21 (proposed, to be confirmed by Ryan): a single `wait` or `waitex` sleeps at most 60 s, the most
  a job is ever given (`maxJobTimeoutSeconds`' limit). A longer one, or `waitex $FFFFFFFF` (which
  EdiabasLib passes to `Thread.Sleep` as -1, a sleep without end), fails the job and sleeps
  nothing (`src/interp/clock.zig`'s `max_wait_ms`). EdiabasLib sleeps up to 24.8 days, and a wait
  is not interruptible, so the job's own timeout could not end it. The cap only bounds that. Under
  the job service (plan 5) a wait sleeps in slices and ends at the service's cancel (D65), so there
  the job's own timeout ends it; outside the job service (the dev runner) one wait can still hold a
  job up to 60 s. A sleep below -1 (`wait`'s
  seconds times 1000 wrap as a 32-bit unsigned number, then are read as signed) fails as
  EdiabasLib's does.
- D22 (the roadmap's decision C; the name rule and the size cap proposed, to be confirmed by Ryan):
  `fopen` opens a file read-only and only from the Ecu folder (`src/interp/files.zig`). The path a
  job gives must be the Ecu path as `EcuPath` holds it, a `/`, and a plain file name: `NAME` or
  `NAME.EXT`, each of ASCII letters, digits, `_` and `-` (at most 64; a non-ASCII name that
  EdiabasLib would open is refused). Anything else (`..`, either
  separator, a subfolder, an absolute path elsewhere, a drive letter, the folder itself, an empty
  name) opens nothing, BIP-0006. The name is found without letter case, through the lookup the SGBD
  loader uses, so two names that differ only by case are BIP-0006 (D16). A link inside the folder
  that resolves outside it is BIP-0006 after it is opened (its real path is checked on the handle
  read). The open does not block (`O_NONBLOCK`), and what it opened must be a regular file: a FIFO
  or a device swapped in after the lookup, or a link to one, is BIP-0006 (sweep M12). A file above 32 MiB (`sgbd.max_file_bytes`) is BIP-0006: the file is read whole into
  memory, where EdiabasLib maps it, so one job holds at most 5 handles times 32 MiB, 160 MiB of
  file bytes. EdiabasLib opens any path that exists, read-only; on Linux and
  the Mac it also takes a backslash as part of a name, so corpus a's `TEST_FILES`
  (`<ECU>\test_file1.txt`) fails there as here. The consequence: EDIABAS and EdiabasLib on Windows
  treat `\` as a separator, so an SGBD that builds `EcuPath\NAME` cannot open its file with this
  engine on any system, and the .NET engine on the Mac behaves the same (ruling R-backslash). The
  one reference record that differs is `fix_files`' `FILE_OUTSIDE`
  (policy/cases/golden/fixtures-offline.jsonl and the capture fixtures):
  EdiabasLib opens `/etc/hosts` (`HANDLE` 0, ok); this engine answers BIP-0006 and the job ends
  with that error. An empty file is BIP-0006, as in EdiabasLib (its memory map refuses one). A name
  is matched without case on every system, where EdiabasLib on Linux checks the name as given
  first and fails one of another case. Two gaps remain that need write access to the owner's Ecu
  folder, which an SGBD or a file's bytes do not have: a hard link in the folder to a file outside
  it is not detected (its real path is inside), and a FIFO swapped in between the listing and the
  open could block the open (the kind check that refuses it runs after the open returns).
- D23 (proposed, to be confirmed by Ryan): the capture interface (`src/interp/iface_capture.zig`,
  the Zig mirror of `reference/engine/EdiabasLib.Native/CaptureInterface.cs`) holds at most 65,536 calls
  (1 MiB of names), counted over its whole life, not per job: the runners make one Capture per
  run, so the cap is per run. Past it, a call it would record fails the job ("capture interface:
  more than 65536 calls recorded"), where the C# class's list grows without end: a job that loops
  on `xkeyb`, `xstate`, `xbatt`, `xignit` or `xstopf` would otherwise grow memory as long as it
  runs. A long run of short jobs that each record calls could reach it where the C# reference
  does not. No reference run comes near it (fix_iface's run records 16 calls).
- D24 (proposed, to be confirmed by Ryan): the engine (`src/interp/engine.zig`) serves the one
  Ecu folder it is made with. Upstream reads EcuPath at each open, so an EcuPath the API sets to
  another folder would open that folder's SGBDs and user files. Here one comparison decides:
  EcuPath (both the engine's `_ecuPath` and the config value a job's `cfgsg` reads, when there
  is one) must be byte-equal to the folder's path. A trailing separator or a case-only
  difference is not equal (upstream's setter compares without case and would keep the SGBD
  open while `cfgsg` gives the new spelling). While it is not, the open SGBD closes before the
  next job, no SGBD resolves ("GetFileType: File not found") or opens ("ExecuteJobPrivate: Open
  SGBD failed"), so no job runs and no user file opens; setting it back (or to "") serves the
  folder again. This covers the number a refused `cfgis EcuPath` leaves in the config: upstream
  would go on running jobs and fail each `fopen` (a folder named after the number); here the
  next job fails its open until EcuPath is the folder again. The ENDE the close runs still
  reads `tabsetex` tables from the engine's folder while its `fopen` opens nothing (upstream
  would look for both in the new EcuPath).
- D25 (proposed, to be confirmed by Ryan): a caller may bound the instructions one job runs
  (`max_steps`); a job that reaches the bound ends with the failure `step_limit`, which upstream
  lacks (a job that loops for ever runs for ever there).
- D26 (ruling R-tabfail, proposed, to be confirmed by Ryan): a failed SGBD open (the file, a
  file it uses, its job list, or its table list, which the engine reads at the open) leaves
  nothing open: the next job opens again and fails the same way, and no INITIALISIERUNG runs.
  Upstream keeps the half-read SGBD open after ReadAllJobs or ReadAllTables throws
  (EdiabasNet.cs:3937), so its next job may run without INITIALISIERUNG against the last SGBD's
  tables.
- D27 (ruling R-basecancel, proposed, to be confirmed by Ryan): a cancelled job of a used (base)
  file and a cancelled ENDE end cancelled. Upstream's abort is a plain exception ("executeJob
  aborted"), which a used file's job reports as "ExecuteJobPrivate: SGBD not found:
  <EcuPath>/<file>.prg" and ENDE as "ExecuteExitJob"; any other failure of those jobs is
  reported with those messages here too.
- D28 (ruling F16, proposed, to be confirmed by Ryan): the engine lists the Ecu folder at most
  once per open SGBD and answers the lookups of that open (the uses list, `tabsetex`) from the
  listing, so a file added to or removed from the folder after the listing is not seen until the
  next open. Upstream checks the disk at each lookup. User files (`fopen`) are looked up on disk
  each time, as before.
- D29 (the roadmap's decision D; ruling R-vjobnoinit, proposed, to be confirmed by Ryan): of
  upstream's seven virtual jobs (`src/interp/vjobs.zig`) the engine runs `_JOBS`, `_JOBCOMMENTS` and
  `_VERSIONINFO`, 1:1, quirks included (`_JOBS` fails on an SGBD with two jobs of one name,
  `_JOBCOMMENTS` never finds a job written in lower case after `JOBNAME:`). `_ARGUMENTS`,
  `_RESULTS`, `_TABLES` and `_TABLE` are not ported, and differ from upstream twice. First,
  upstream's ExecuteVJob (EdiabasNet.cs:5887) runs INITIALISIERUNG before them when it is due
  (unless NoInitForVJobs); here none runs: they fail as any job the SGBD does not have does, before
  any SGBD code runs, so they cause no cable traffic. The request for INITIALISIERUNG is left as it
  was, so it runs before the next job that runs (a job of the SGBD, or one of the three virtual jobs
  above). Second, they fail `EDIABAS_SYS_0008` where upstream answers them from the SGBD's info
  section and tables; the bridge describes SGBDs with `src/describe.zig` instead.
- D30 (proposed, to be confirmed by Ryan): a group's variant (IDENTIFIKATION's `VARIANTE`, an SGBD's
  result, lower-cased, with `.prg` appended) is looked up in the Ecu folder by the rule an SGBD name
  a caller gives follows too, D32's (and D20's): 1 to 64 ASCII letters, digits, `_` and `-`, then the one
  extension (letter case as D16; at most 32 MiB). Upstream opens `Path.Combine(EcuPath, variant +
  ".prg")` at the next job, whatever it names. So a variant that holds a path separator or `..`
  (`sub/x`, `../x`), an absolute path (which Path.Combine keeps as it is), a space, a
  non-ASCII letter, a second dot (`x.grp` becomes `x.grp.prg`) or more than 64 characters opens
  nothing here ("ExecuteJobPrivate: Open SGBD failed"), where upstream opens the file it names. A
  NUL ends the text, as it ends upstream's string, so the rest never reaches the name. As upstream,
  the variant is never resolved again: a variant that names a group (itself included) fails at its
  open, and nothing recurses. An offline job on a group opens the group's variant the same way in
  both engines, whether the variant comes from the variant cache (`variants.json`) or the car
  named it in this request: `<variant>.prg`, the name whole (a dot in it stays: `x.grp` is
  `x.grp.prg`) and found without letter case. With none (no file of that name, or only a
  `.grp`), the job, the screen's reads and `describe` answer SYS-0000, set directly, so no
  earlier job's error is answered instead (`NativeEdiabasApi.Run`,
  `src/service/engine_runner.zig`, `src/service/job_screen.zig`, `src/describe.zig`;
  `policy/cases/golden/job-cases.json`'s four cases added after PR #82). Before that the .NET engine
  resolved a variant name that was a `.grp` as a group again and ran its identification
  offline. A variant with both a `.prg` and a `.grp` runs on the `.prg`.
- D31 (ruling R-sgbdlink, proposed, to be confirmed by Ryan): the engine does not load an SGBD or
  group file whose entry in the Ecu folder is a symbolic link, wherever the link points: to a file
  of the folder, to a file outside it, to a folder, to a device such as `/dev/null`, or to nothing.
  It answers as it answers a file that is not there ("GetFileType: File not found", and a used file
  or a group's variant that is a link fails to open as a missing one does), so a link never counts
  towards two names that differ only by case (D16) either. The entry is taken from the folder's
  listing by its own kind, never followed (`src/ecu_folder.zig`'s `sgbdEntry`), and opened with
  `O_NOFOLLOW` on Linux and macOS alike, so a link swapped in after the listing fails the open
  (`ELOOP`) instead of being followed; that open is an unreadable file, as any other that fails.
  The open does not block (`O_NONBLOCK`), and what it opened must be a regular file (ruling
  R-sgbdkind): a FIFO or a device swapped in under an SGBD's name after the listing answers as a
  missing file, where an open that blocks would wait for a FIFO's writer for ever. On
  Linux and the Mac the reference reads a link wrongly too: EdiabasLib's `MemoryStreamReader` takes
  the link's own length (`FileInfo.Length`), not the file's. What a test shows (`reference/harness/census.Tests`,
  a short link to a file in the same folder) is that resolving the name then fails with an
  `ArgumentOutOfRangeException`, no EDIABAS error and nothing sent; other links (longer, or pointing
  elsewhere) are not tested, and no test shows what it does on Windows, its own system. A
  link is the one way a name inside the Ecu folder reaches a file outside it, and it needs write
  access to the folder. User files (`fopen`, D22) are unchanged: a link there is followed and
  refused only when it resolves outside the folder. `describe` and `ecus` (`src/describe.zig`, the
  agent's `EcuFolder.cs` port) still list and read a link to a file. The cost: an Ecu folder built
  of links must be copied.
- D32 (ruling R-namerule, proposed, to be confirmed by Ryan): an SGBD name a caller gives is 1 to
  64 ASCII letters, digits, `_` and `-` (`src/ecu_folder.zig`'s `plainName`; the hyphen since
  2026-12-08), then
  `.prg` or `.grp` found in the Ecu folder without letter case (D16). Any other name is not
  there: `describe` and `describeFile` answer as for a missing SGBD, and the engine's resolve
  fails "GetFileType: File not found". The same rule applies to a group's variant (D30) and to
  `tabsetex` (D20). Upstream takes any name: it reads the file type through `Path.Combine(EcuPath,
  name)` as given (`EdiabasNet.cs:5336`, so `..` or an absolute path leaves the folder) and opens
  the lower-cased name without its extension, so a name with a space, parentheses or a
  non-ASCII letter runs there. The rule decides which files run: on the owner's Ecu folder it
  accounted for the 5 of 1,251 `INITIALISIERUNG` census rows that differed between the two
  engines, files whose names hold a hyphen, a space or parentheses (`docs/history/results/m3-results.md`,
  section 24); with the hyphen let in, the 2 of those whose names hold a hyphen should now agree
  (not re-run), and the 3 with a space or parentheses still differ. The hyphen was let in on
  2026-12-08 (plan 5 task 14's screen): a group's variant
  names such a file (`A-SITZ_B.prg` style), the .NET engine opens it, and this engine failed the
  group's jobs with SYS-0000 where the reference ran them. A hyphen is no path syntax. Still out:
  a space, parentheses, a non-ASCII letter, a dot, a separator, `..`, an absolute path and NUL.
  The cost if rejected: a wider matcher that admits those characters too while still keeping
  separators, `..`, an absolute path and NUL out of the folder lookup.
- D33 (ruling R-tabtotal, proposed, to be confirmed by Ryan): the cells the engine indexes in one
  file's tables (`src/interp/tables.zig`'s `walkTable`, upstream's IndexTable) are counted over
  all that file's tables, each table once (an index once built is kept for the open SGBD, so a
  job that selects one table again and again counts it once), and a walk that takes the count
  past the file's length in bytes fails the job as a table walked past the file's end fails
  ("IndexTable: the table's cells do not fit the file, or name a column twice"). Upstream has no
  such bound: its table list may point any number of tables at the same cells, and each
  IndexTable allocates them again, so a file of S bytes could make it index (number of tables) x
  S cells. Tables that do not overlap hold no more cells than the file has bytes (each cell takes
  at least one), and no file in upstream's test folder or the fixtures comes near: counting every
  table of a file, the most is 3% of its length (`d60m47a0_dcan.prg`, 54,118 cells in 1,818,124
  bytes; upstream's five test SGBDs at most 1.7%, the fixtures have no tables). The cost if
  wrong: a file whose tables overlap by design fails a job the reference runs, and the bound
  becomes a multiple of the file's length.
- D34 (ruling R-simfile, proposed, to be confirmed by Ryan): the engine never loads a simulation
  file. Upstream's OpenSgbdFs calls the interface's `LoadSgbdSimFile` when `Simulation` is set
  (EdiabasNet.cs:3949), which in simulation mode (`SimulationPath` an existing folder) reads
  `<SimulationPath>/<sgbd>.sim`, lower-cased, a file outside the Ecu folder, and answers the
  job's telegrams from it; CloseSgbdFs calls `UnloadInterfaceSimFile` (:3984). `Simulation` and
  `SimulationPath` are config keys this engine accepts (`src/interp/props.zig`, through the API
  and a job list's config; a job's `cfgis` of either is refused, as upstream's throws), and a
  change closes the open SGBD as upstream's does, but the interface table
  (`src/interp/iface.zig`) has no simulation members and the engine calls none. With offline and
  capture nothing differs: their C# classes decline both loads. The cost if rejected: the
  interface table gains the two members, and plan 4's interface reads a simulation file from
  outside the Ecu folder at each open.
- D40 (ruling P4-R14, proposed, to be confirmed by Ryan): the live interface's parameter setter
  (`src/link/obd.zig`'s `setCommParameter`, the `xsetpar` opcode) refuses a block of more than 1,024
  elements with `IFH-0041`, before upstream's reset and before the concept is declared to libkline:
  nothing is copied, declared or reset, and the interface keeps the block, the answer lengths and
  the transmit the last setter left. Upstream takes a block of any length at least its concept's
  minimum; its setter (EdInterfaceObd.cs:390-850) reads at most index 33 (concept 0x010C; BMW-FAST
  at most 7) and ignores the rest, and the .NET binding clones the whole block and declares it to
  libkline at every setter and connect. Without the bound one `xsetpar` on a full register hands the
  link 1,048,576 elements (4 MiB), each time copied, declared and, when recording, written to the
  recording. 1,024 is above every index upstream reads anywhere (89, the EDIC simulation's, which is
  off here). With the bound, `src/interp/iface.zig`'s sentence that no implementation allocates to a
  size it was handed unchecked holds for the live interface as written. Two things the bound does
  not do. The block is refused before it is declared, so a block of more than 1,024 elements whose
  concept the gate would refuse (DS2, say) does not latch the interface here, and the rest of the
  request runs; the reference declares it, latches, and refuses the rest of the request. Nothing
  reaches the wire either way. And the bound is in elements, while libkline's recorder writes a
  block's parameter list through a 1,024-byte buffer (`kline/src/session.zig`), so a block of
  roughly 90 to 1,024 elements is still recorded cut, and a recording derived from it with
  `--record` fails a strict replay with a mismatch (`kline/` is not changed by plan 4). The cost if
  rejected: an SGBD that sets more than 1,024 parameter elements fails its job where the reference
  runs it. Measured on the owner's Ecu folder (plan 4's gate screen, 49 SGBDs): the longest block an
  `xsetpar` was handed is 30 elements, and 47 of the 49 SGBDs set one. That counts only the paths
  the screen reaches on an empty recording: `INITIALISIERUNG` and the jobs it screens, a group only
  through its identification, and no branch that needs an ECU's answer; a block set after a reply,
  or by a job that takes an argument, is not seen.

## The link (D41 to D48, D80)

The link adds these. Like D17 to D40, D41 to D48 are proposed, none confirmed; D80 was chosen by Ryan:

- D41 (decision J; ruling P4-R8 d; proposed, to be confirmed by Ryan): an `xsetpar` of concept
  `0x0110` (D-CAN) answers `IFH-0014` at every block length (`src/link/params.zig`). The block is
  declared to libkline first, as every block is; the gate accepts D-CAN, so nothing latches; then
  no line, DTR or RTS call is made, the link holds the state upstream's reset leaves (no transmit
  function), and a later BMW-FAST block works as before. Upstream on this cable answers `IFH-0041`
  to a D-CAN block shorter than 30 values (`policy/cases/golden/concept-cases.json`, "0x0110, short") and
  accepts one of 30 or more ("0x0110, full block"): it sets the line to 115200 8N1 with DTR on and
  runs `TransBmwFast`, the BMW-FAST transact this engine ports, with TelEnd 10 and TimeoutStd,
  RegenTime, TimeoutNr78 and RetryNr78 read from the block's indices 7 to 10
  (`EdInterfaceObd.cs:828-845`). Upstream has no separate D-CAN transmit on this path. So a D-CAN
  SGBD that the .NET engine runs fails here, nothing sent. Every other concept answers what
  upstream answers on this cable, block for block (`concept-cases.json`): `0x0000`, `0x010B` and
  any concept EdiabasLib does not name `IFH-0014`, `0x0001` to `0x0003` `IFH-0006`, and DS1, DS2
  and `0x010C` `IFH-0041`. The gate refuses every one of these concepts when it is declared, and
  the interface is latched from then on; DS1, DS2 and `0x010C` are the three whose own checks
  pass, so their answer comes from the latched line (D42). On the owner's Ecu folder this is the
  one row of 948 where the two engines' gate screens differ (its error only;
  `docs/history/results/m3-results.md`, section 33). The cost if rejected: a `0x0110` branch in the
  parameter table that hands the ported BMW-FAST transact those values at 115200 baud, with
  upstream's 30-value check and link cases of its own (the .NET test writes them); no new
  transport. Or, keeping `IFH-0014`, only upstream's 30-value check, so a shorter block answers
  `IFH-0041` as there.
- D42 (ruling P4-R9; proposed, to be confirmed by Ryan): this engine has no transport for DS1
  (`0x0005`), DS2 (`0x0006`) or `0x010C`. Their `xsetpar` answers what upstream's does on this
  cable: the gate refuses the declared concept, the transport latches, `IFH-0041`. What differs is
  what follows in the same job, if the SGBD masks that error. Here the link holds the state
  upstream's reset leaves, with no transmit function; upstream has already set that concept's
  transmit function and timeouts (`EdInterfaceObd.cs:692`, `:732`; also for a `0x010C` block
  refused for its telegram lengths). So:
  - `xsend`: here `IFH-0006`, no cable call; upstream runs that concept's transmit on the latched
    transport and answers the latched transport's error.
  - `xsendf`: here `IFH-0006`, no cable call; upstream's frequent mode is on for these concepts
    (`:708`, `:771`), so a request starts the frequent transmit, which answers the latched
    transport's error.
  - `xrequf`: here `IFH-0006`, no cable call; upstream makes one receive-only call, which the
    binding makes with no latch check (`KlineTransport.cs:336-344`), and answers that receive's
    error (`IFH-0009` on silence).
  - `xbatt`, `xignit` and `xstate` answer the same: they read the DSR line whatever the concept
    (`:1113`; for `xignit`, `:1150`, because the binding leaves `HasIgnitionStatus` false).

  No byte is sent in either engine: both are latched. Held by the test "a refused concept latches:
  the job gets IFH-0041 and the calls are the reference's" (`src/link/live.zig`). On the owner's
  Ecu folder no SGBD ran `xsetpar` with `IFH-0041` masked (0 of 49, counted on the paths plan 4's
  gate screen reaches, as D40 says). The cost if rejected: those three concepts' transmit
  functions ported far enough to make the one call each makes on a latched transport.
- D43 (ruling P4-R11 a; proposed, to be confirmed by Ryan): a BMW-FAST request whose header gives
  a telegram of 0x800 bytes or more (the 16-bit length form saying 0x7FA data bytes or more, any
  bytes the request lacks taken from earlier requests left in the 0x800-byte send buffer), with
  the checksum computed by the interface, fails the job with .NET's message ("Index was outside
  the bounds of the array."), sends nothing, waits for nothing, and leaves the interface usable
  (`src/link/obd.zig`'s `transKwp2000`). Upstream clamps the length to the buffer and writes the
  checksum one past its end; the `IndexOutOfRangeException` is thrown on its comm thread, where
  nothing catches it, so the .NET process ends. That was established by reading
  (`EdInterfaceObd.cs:4122` and `CommThreadFunc`, `:3074`), not by running it, since it would end
  the test host. With the checksum by-user both engines answer `IFH-0003` (the binding refuses the
  0x801-byte send). KWP2000\*'s length is at most 259, so it has no such case. Held by the test
  "transact: a header that says 0x800 or more is .NET's index exception, or with a by-user
  checksum a send the binding refuses". The cost if rejected: the only match is ending the
  process.
- D44 (ruling P4-R12 a, safety; proposed, to be confirmed by Ryan): one transmit makes at most
  256 attempts, whatever `CommRepeats` an SGBD set (`src/link/obd.zig`'s `max_attempts`).
  Upstream makes `CommRepeats + 1` attempts in a loop whose counter is an `int`: up to 255 repeats
  the count is the same here; from `0x7FFFFFFF` repeats upstream's loop has no end of its own, and
  at this layer no job timeout exists to end it. At the cap the transmit ends as upstream's loop
  ends after its last attempt: that attempt's answer, `IFH-0011` reported as `IFH-0010`. Upstream's
  wrap of `0xFFFFFFFF` repeats to no attempt at all (an empty answer, no error) is kept. A job's
  cancel is also looked at before each repeat (ruling P4-F2): under the job service that is the
  runner's break, which the link keeps until the next job starts (`cancel_pending`), since a
  job's `std.Thread` gets no std.Io cancel (sweep 2026-12-09 F1); a cancelled transmit then stops
  before its next send. Held by the tests "retries: one transmit makes at most 256 attempts,
  whatever CommRepeats is; at the cap it ends with the last attempt's answer" and "retries: at a silent module CommRepeats
  0x7FFFFFFF or 300 makes exactly 256 attempts and ends with the timeout's error; 255 is not cut
  short" (and its KWP2000\* twin). The cost if rejected: a module that never answers is polled
  until the job's timeout, or for ever where there is none; an SGBD that asks for more than 255
  repeats gets an error here where upstream would go on trying.
- D45 (ruling P4-R10 b, safety; proposed, to be confirmed by Ryan): the recording opener
  (`src/testing/replay.zig`, which every opener of a session there is opens through) opens a
  regular file only. A path that names a folder, a device node, a pipe, or a link to one is refused before libkline is
  asked (a link to a recording is followed and opened); a missing path is "no device". The dev
  runner's recording options inherit it (exit 1). Since the final fix wave `coverage run` makes the
  same check before it hands a recording to libkline. libkline's own replay open has no such check
  (`kline/src/recording.zig`; `kline/` is not changed by plan 4), nor has the .NET binding's, so any
  other caller that hands either a path naming a serial device would open it, and opening a tty
  moves DTR and RTS. The window between the kind check and the open is not closed. Held by "Replay:
  only a regular file is opened; a device node, a folder or a link to a device is refused before
  libkline" and "ediabasd-run run: a recording that is not a regular file is refused before anything
  opens it (ruling P4-R10 b)", and on the .NET side by "A recording that is not a regular file is
  refused before libkline opens it" (`reference/harness/coverage.Tests`). The cost if rejected: both runners open
  whatever path they are given, as the .NET binding does.
- D46 (ruling P4-R18; proposed, to be confirmed by Ryan): the SGBD reader `src/sgbd.zig` takes a job
  name that is not 1 to 64 ASCII letters, digits and `_` (a non-ASCII letter, a hyphen) as a sign
  that its offsets are wrong, and refuses the whole file: `describe` and `describeFile` answer
  `sgbd_unreadable`, and `ediabasd-run gate-screen`, which reads a job's arguments through it,
  counts every job of the file as taking an argument and screens only its `INITIALISIERUNG`. The
  .NET engine reads such a file and runs or screens its other jobs. It fails closed: fewer jobs
  described and screened, never more. A test pins it on the screen (`fix_gate_d46.prg`, test only,
  in `src/testing/fixtures.zig`), and `gate-screen` counts such files on stderr. None of the 49
  SGBDs plan 4 screened on the owner's folder has such a name. Nor does any of the folder's 1,604
  files: the rule has been the installed reader's since plan 1, and part 1 compared `describe` on
  every one of them with the .NET engine's and found
  one difference, of another class (`docs/history/results/m3-results.md`, part 1). The cost if rejected: the
  reader accepts such a name, which changes `describe`'s answer for those files and needs its own
  tests.
- D47 (task 9's review; proposed, to be confirmed by Ryan): `ediabasd-run run` departs from
  `coverage run`, which it otherwise mirrors byte for byte: its default interface is `offline`
  (`coverage run`'s is `replay`; a recording option or `--record` with no `--interface` implies
  `replay`, and a plain `run --out FILE` runs offline, as in plan 3); under a replay folder a run
  name must be ASCII and is compared ignoring ASCII case, where C# compares in Unicode form C
  ignoring case (this refuses more, never less; the names are checked with a replay folder and
  with `--trace`, as C# checks them); and
  three messages differ (a failed move names the Zig error, without `--jobs` a run-name refusal
  names the list's path, and the stale, move and "no recording" messages show the resolved path).
  The cost if rejected: `run`'s default becomes `replay`, so a plain `run --out FILE` runs on an
  empty replay, and the name rules follow C#'s.
- D48 (ruling P4-R22, safety; proposed, to be confirmed by Ryan): one transmit takes at most
  4,096 response-pending answers (`7F xx 78`), counted across every source address and every
  attempt (`src/link/obd.zig`'s `max_pending`). The 4,096th ends the transmit as a pending answer
  past `RetryNr78` ends it upstream: that telegram is the response. Upstream counts pending answers
  per source address against `RetryNr78` and drops an address past it, so its loop has no end once
  two addresses answer pending in turn, or with `RetryNr78` at `0x7FFFFFFF`, and at this layer no
  job timeout exists to end it. Below the cap nothing changes. Held by the tests "nr78: one
  transmit takes at most max_pending response-pending answers, across addresses and attempts; the
  last is the response" (BMW-FAST and KWP2000\*) and "nr78: with a second address pending, one
  address's pending answers do not end the transmit, at any RetryNr78 (upstream's loop)", which
  shows upstream's behaviour below the cap. The cost if rejected: a module that answers pending
  without end holds the job until its timeout, or for ever where there is none. Kept wrongly: a
  job whose module answers pending more than 4,096 times in one transmit gets the pending telegram
  as its answer where the reference would wait on.
- D80 (chosen by Ryan on 2026-12-28, issue #220; to be checked at the car): the first exchange after
  the port is opened waits longer for its echo. When upstream's echo read (`EchoTimeout` and
  `AddRecTimeout`, 120 ms) ends and no byte came, the same read is made once more with 180 ms
  (`src/link/obd.zig`'s `late_echo_timeout`), 300 ms in all; only then is the echo missing, and
  `IFH-0003` follows after the drain, as upstream. Nothing more is sent. An echo in time, a part of
  one, a wrong one, a read that failed for another reason, and every later exchange are as upstream,
  call for call. The reason: after the cable is plugged into the Mac the first echo came 226 to
  237 ms after the send ([the spike](../docs/history/spikes/2026-12-11-late-first-echo.md)). The cause
  is not known. Two cases of `link-cases.json` in which no echo comes hold the reference's calls;
  `src/testing/link_cases.zig` adds the second read to them. Held by the tests named "README D80"
  (`obd_test.zig`) and "receivedNothing" (`kline/src/session.zig`). The cost if rejected: the first
  read after a plug-in can fail with everything in order. Kept wrongly: a request with no echo at all
  takes 180 ms longer to fail; as many wrong bytes as the request has, in the second read, are a wrong
  echo, whose drain is the longer `TimeoutStd` one (`IFH-0003` all the same); and a recording in which
  the first read got nothing replays strictly only on an engine with the same rule: one made before
  D80 not on this engine, one made since not on the reference.

## The job service (D60 to D79)

- D60 (proposed, to be confirmed by Ryan): a stdio request line is measured in bytes, at most
  65,536; the .NET engine measures it in UTF-16 units (`StdioServer.cs`, `line.Length`). A line of
  non-ASCII text longer than 65,536 bytes but shorter than 65,536 UTF-16 units is read by the .NET
  engine and refused here with "a request line must be at most 65536 bytes.": this engine fails
  closed. `policy/cases/golden/stdio-cases.json` holds two such lines (`line: 40,000 é in args (80,000
  bytes)`, which the reference then refuses as a body larger than 64 KB, and `line: params of
  65,536 bytes, mostly é (65,569 bytes)`, which it parses and hands to the service). The cost if
  rejected: the line limit would be counted in UTF-16 units, so a line of up to about 196 KB of
  UTF-8 would be read whole. Kept wrongly: a caller that sends a long non-ASCII line gets a
  line-level refusal where the reference reads it.
- D61 (proposed for the owner, P5-R14, P5-R41, P5-R44; the job service is reachable since
  plan 5, task 15): the run-time screen refuses, whatever the agent config approves, a job whose description
  the info section lets two readers read differently. `src/sgbd.zig` reads a job's description
  and argument rows as the VM agent's `SgbdFile.cs` does, and `describe` shows that reading. The
  reference's run-time screen reads them through EdiabasLib's `_JOBCOMMENTS` and `_ARGUMENTS`
  (`EdiabasNet.ReadDescriptions`, `JobDescriptions.IgnoreCase`, the result getters), which read
  some shapes otherwise: a key such as `jobname:` or `arg:` in another case (it starts a block or
  a row but its value is not read), an `ARGCOMMENT` after `RESULT` lines (it joins the last
  argument), two blocks whose names differ only in case (the upper-case one wins, not the first),
  a `JOBNAME` line with a CR, NUL or space around the name (never found), a line past 1,097 bytes
  (cut, its rest read as a line of its own), a CR or NUL at a line's end (kept), and a last line
  without a newline (not read). `sgbd.zig` reads the info section a second time as EdiabasLib
  does and flags each job (`screen_differs`) whose description lines or argument rows differ;
  `describe` never reads the flag, and its own parse leaves that second reading out. A flagged job does not run through the job service, pinned or
  not: the screen refuses it before any approval is looked at (`job_needs_review`), with "JOB's
  description is written in a form this engine and EdiabasLib read differently, so it cannot be
  shown to be a read, and no approval in the agent config can change that.", details `{ ecu,
  job, description: null, matched: [], screenDiffers: true }`. `screenDiffers` is this engine's
  own field: the reference never sends it, and no other refusal carries it; the MCP server reads it to
  say that no approval can help (P5-R44). A pin of the hash `describe` shows matches nothing
  here, since `describe`'s reading is not the one the reference screens. Only a job the policy
  names exactly (not screened) runs. `policy/cases/golden/job-cases.json`'s `screen: shape:` cases hold
  the reference's answer for each shape on `fix_shapes.prg`: it refuses eleven, all named in
  `src/testing/fixtures.zig` and `src/testing/job_cases.zig` as refused with another message
  (P5-R36 b, widened by P5-R44 to `details.screenDiffers`): eight for what its own reading finds,
  three as having no description. It runs the two controls (a lower-case `jobcomment:` or
  `argcomment:`, which neither reads). The cost: a job in an oddly written SGBD cannot be run
  through the job service at all until the owner decides (task 14, when the flagged jobs on his
  files are counted), also where the reference runs it. Task 13's screen of the fixtures shows
  four such rows (`zig_refuses_more`): the flag covers description and argument rows alike, so
  the three jobs flagged only for their argument rows (a lower-case `arg:`, an `ARGCOMMENT` after
  `RESULT`, a last line without a newline) are refused also when called with no arguments, where
  the reference runs them; and a job whose two readings differ only by a CR at a comment line's
  end, which the reference's screen passes. Nothing is let through that the reference refuses.
  The fuller fix, for the owner: the screen reads a flagged job's description as EdiabasLib does,
  so a pin of that reading holds. The installed `describe` reads these shapes as the VM agent's
  static reader does, so it can show "passed" for a job the run-time screen refuses; its review
  is advisory.
- D62 (proposed, to be confirmed by Ryan): three answers of the screen's file reading
  (`src/service/job_screen.zig` `Files`, and the job service around it) are not the reference's.
  A group whose resolution at the car stored no variant fails closed as `sgbd_unreadable` ("a
  group file is not an SGBD; the screen reads its variant") before the screen reads anything:
  the reference always stores the variant it resolved, so it has no such answer. (A group's
  cached variant that is itself a `.grp` is the reference's SYS-0000, D30.) A file that is
  gone between the folder check and the read is `ecu_not_found`, where the reference's
  `_JOBCOMMENTS` fails with the engine's own error for a missing object file. A file `sgbd.zig`'s
  structural checks reject (a job name outside `[A-Za-z0-9_]`, D46; a table it judges not a
  table; the 32 MiB cap) is `sgbd_unreadable` with the parser's reason, where the reference's
  screen reads `_JOBCOMMENTS` through the engine that loaded the file. All three refuse the job.
  The cost if rejected: the screen would read descriptions through the interpreter, as the
  reference does, for these files too. Kept wrongly: a job of such a file is refused where the
  reference might screen and run it.
- D63 (proposed, to be confirmed by Ryan; P5-R8, P5-R9 c): a stdio line that holds ill-formed
  UTF-8 is not a request here: it is answered `bad_request` ("each line must be one JSON object
  …", `"id": null`). The .NET engine reads stdin as UTF-8 with each bad sequence replaced by
  U+FFFD and answers the line as a request. `policy/cases/golden/stdio-cases.json` holds seven such
  lines, each named in `src/stdio.zig`'s cases test: three inside `ecu`, with no `job` (the
  reference: "job is required and must be a string."), three inside `ecu` and one inside the
  `args` of an otherwise well-formed `job` (`line: C0 AF (ill-formed UTF-8) in the args of a
  well-formed job`; the reference: `job_not_allowed` by the shape rule, `shape.ecu` or
  `shape.args`, which no U+FFFD passes). On every line on file both refuse and nothing runs;
  the reference refuses by its shape rule after reading the line, this engine before. Off the
  file, for `ecus` or `describe` (P5-R36 a): an ill-formed `filter` or `ecu` is read by the
  reference as U+FFFD, and it answers a listing or `ecu_not_found` (a file read; nothing reaches
  the car), where this engine refuses the line. The cost
  if rejected: the line reader would read ill-formed UTF-8 as U+FFFD, and the shape rule alone
  would keep such a job from running. Kept wrongly: a caller that sends Latin-1 bytes gets a
  line-level refusal where the reference names the parameter.
- D64 (proposed, to be confirmed by Ryan; task 10, fix round 1): a lone surrogate escape
  (`\ud800`) is read as U+FFFD before the line is parsed (`src/stdio.zig`,
  `withoutLoneSurrogates`). Inside `job` and `jobs` params this is the reference's reading: their
  parser is given the line's own text and judges the escape as the reference's does, and the 12
  such cases on file match. Elsewhere it is not: the reference's process ends with an unhandled
  InvalidOperationException on a lone surrogate in `method`, in `id` or in a root key (nothing in
  `StdioServer` or `Program` catches it), and answers `internal_error` to one in `describe`'s
  `ecu` (the front's catch). This engine answers each line: an unknown method, the id as U+FFFD
  with the method's answer, an unknown key, and `job_not_allowed` (`shape.ecu`) for describe's
  U+FFFD ecu. `policy/cases/golden/stdio-cases.json` holds the four (`line: lone surrogate escape in …`),
  each named. Nothing runs on any of them. This changes the installed Zig engine's own answer,
  not only the comparison with the reference: before task 10 its `std.json` refused any line
  holding a lone surrogate escape as `bad_request` with `id: null`. The cost if rejected: the stdio front would have to
  end the process, or answer `internal_error`, where it now answers. Kept wrongly: a caller that
  relies on the process ending sees an answer instead.
- D65 (proposed, to be confirmed by Ryan; preflight P5-F7): under the job service, a job's
  `wait` or `waitex` sleeps in slices of at most 50 ms (`src/service/engine_runner.zig`,
  `sleep_slice_ms`, `slicedSleep`) and stops sleeping once the job is cancelled (the service's
  break at the job's timeout); the job then ends cancelled at its next instruction. The slices
  add up to the wait asked for. The reference's `Thread.Sleep` is never cut short, so a job in a
  wait longer than its timeout and the 10 s grace leaves the request stuck (exit 3). The cost if
  rejected: such a job makes the process exit 3 where it would have stopped. Kept wrongly: a
  cancelled job ends inside its wait, where the reference ends it only after the wait.
- D66 (proposed, to be confirmed by Ryan; preflight P5-F8): a request's `end` runs `ENDE` on the
  job's worker thread under the same 10 s grace as a job (`ende_grace_ms`); an `ENDE` that has
  not finished by then leaves the request stuck, as a job that did not stop does (the answer,
  the refusal latch checked, exit 3). The reference runs `ENDE` (`DisposeLive`,
  `_live.Dispose()`) on the request thread with no bound, so an `ENDE` that loops or waits
  blocks it for ever with the cable open, until the Mac kills the process at 90 s
  (`NATIVE_REQUEST_TIMEOUT_MS`, `server/src/nativeClient.ts`). A cancelled
  job's flag is cleared before `ENDE`, so `ENDE` keeps its full waits, as upstream's `Dispose`
  does. The cost if rejected: `ENDE` unbounded again, outside the grace and the stuck exit. Kept
  wrongly: an `ENDE` that needs more than 10 s is cut off, and the cable is closed by the exit.
- D67 (proposed, to be confirmed by Ryan; preflight P5-F9): with `traceDir` set, one job's trace
  in `ifh.trc` stops at 64 MiB (`trace_cap_bytes`), followed by one line, `ediabasd: the trace of
  this job was cut at 64 MiB`. EdiabasLib's trace has no bound, and a job that loops until its
  timeout writes gigabytes at interpreter speed. The cost if rejected: one such job with
  `traceDir` set can fill the disk. Kept wrongly: a trace longer than 64 MiB that someone needed
  is cut.
- D68 (proposed, to be confirmed by Ryan; P5-R43): when the job's worker thread cannot be started
  (a thread limit, no memory; `engine_runner.zig`, `spawn`), nothing runs on the request thread,
  where no timeout, cancel or grace could bound it. A job answers SYS-0000 and runs nothing; an
  `ENDE` that cannot start is skipped, and the request's end goes on to the refusal latch's read
  and the cable's close. The reference sets its state to busy before `Thread.Start`
  (`NativeEdiabasApi.cs`, `Job`), so a start that throws leaves `_api.Job` with the exception
  before the service's wait loop (`EdiabasService.cs`, no timeout, no stuck exit), and the front
  answers `internal_error`; its `End()` then throws at `EnsureIdle`, which the service catches and
  logs, so `ENDE` does not run, the latch is not read and the cable stays open; the state stays
  busy, so every later job fails the same way until a restart. The cost if rejected: a job or an
  `ENDE` would run inline, unbounded, with the cable open. Kept wrongly: the Zig engine answers
  SYS-0000 where the reference answers `internal_error`, and closes the cable where the reference
  leaves it open.
- D69 (confirmed by Ryan 2026-12-11; sweep 2026-12-09 I-1, safety): a request at whose end
  the cable is latched by a frame-gate refusal is answered `frame_refused` (403, `errorCode`
  9005), whatever its jobs answered: a refusal in the request's `ENDE`, or in a job that then ran
  out of time and stopped (`job_timeout` before); a refused job still busy after the break's grace
  is answered `job_timeout` and the process exits stuck, latched (`end` is not called). The
  runner's `end` reports it (`src/service/runner.zig`) and the service replaces the answer
  (`src/service/service.zig`, `endWith`); for `jobs` the whole request fails, as the VM's
  `InSession` fails it after a telegram check. The .NET engine answers such a request as its job ended, `ok` included (`NativeEdiabasApi.DisposeLive`), and latches
  all the same. Held by the job case "refused: during ENDE" (named `ende_refused`) and the
  service test "a cable latched at the request's end fails the whole request as frame_refused,
  unless it already does (README D69)". The cost if rejected: a request whose ENDE tried to
  write to the car reads as a success. Kept wrongly: results a job did read are dropped when a
  later ENDE is refused.
- D70 (confirmed by Ryan 2026-12-11; sweep M4, safety): The Zig engine applies `deny.ecuJobs` and restricted ECUs to the variant a group resolves to, before the job runs, and answers `job_not_allowed`; the .NET engine and the VM judge the requested name only. The
  engine runner checks the variant (`Policy.ecuRule`: `deny.ecuJobs`, then a restricted ECU's
  own list; upper-cased, no shape rule) once it knows it: the cached variant an underscore job
  runs on, or the variant the car names for a live job, after the `variant_changed` check. A
  refused job is not run (`refused` in `src/service/runner.zig`), and the service answers it
  `job_not_allowed` (403) with the variant in `details.ecu`, the rule in the audit, and the
  message followed by "({ecu} is {variant} on this car.)"; in `jobs` the batch goes on. The
  front points the runner at its policy before each request. Held by the tests named "D70" in
  `src/service/engine_runner.zig` and `src/service/service.zig`, and "ecuRule" in
  `src/policy.zig`. The cost if rejected: a job denied for an SGBD runs through any group not
  listed beside it. Kept wrongly: a job allowed under the group's name is refused for its
  variant.
- D71 (confirmed by Ryan 2026-12-11; sweep M5, safety): a `.prg` whose header gives file
  type 0 (a group) is refused wherever it is asked for by name, resolved, opened as a group's
  variant, or loaded as a file an SGBD uses (`sgbd_unreadable`; a job on it runs nothing). The
  .NET engine decides by extension, as before. The folder reader
  (`ecu_folder.readSgbdLinks`) answers `GroupAsPrg` for such a file of at least 0x14 bytes (a
  shorter one keeps its treatment: the parser and the interpreter refuse it), so `describe`,
  `describeFile` and the job screen answer "its header says it is a group file, but it is named
  .prg; rename it to .grp"; the engine runner's group check cannot decide and answers SYS-0000;
  the interpreter's `GetFileType` answers "Unable to read file" for a `.prg` of type 0, so no
  path resolves a group through a `.prg` name; and the interpreter's open of `SgbdFileName`
  answers the same when that `.prg`, or a `.prg` it uses, is of type 0, so a group whose
  variant's `.prg` holds a group's bytes, or an SGBD whose used file does, runs nothing, whether
  or not the job was screened (the engine runner answers SYS-0000). A used file shorter than
  0x14 bytes is left out of the open, as before. Before, the engine runner and the screen took the
  extension's word while the interpreter took the header's: a group's bytes under `X.prg` were
  screened as `X` and run as the variant its `IDENTIFIKATION` picked, with no `variant_changed`
  guard. Held by the tests named "a .prg whose header says group" (`engine_runner.zig`,
  `job_screen.zig`, `interp/engine.zig`) and "readSgbdLinks: a .prg with file type 0 is
  GroupAsPrg" (`ecu_folder.zig`). The cost if rejected: a job screened against one file runs
  another's code. Kept wrongly: a `.prg` that upstream would run as a group is refused. A
  further cost: an SGBD one of whose used files has a group header fails as a whole, its own
  jobs included, where upstream loads that file's jobs with the others and checks no file type
  (`ReadAllJobs`, `EdiabasNet.cs:4838`; here `openSgbdFs` in `interp/engine.zig`).
- D72 (confirmed by Ryan 2026-12-11; sweep item 6, safety): the Mac server latches the
  cable itself by writing the engines' own `latch.json`, at the `latchPath` the engine last
  reported in `health`, in the engines' format (`policy/cases/golden/mac-latch.json`, hand-written), never
  replacing a latch already there; it keeps the latch in memory only when it has no path or the
  write fails (then it holds until the MCP server restarts). Its `what` is `mac` (`reason`
  `frame_refused`, `stuck_exit`, `request_lost` or `no_record`) or `mac_check` (its own telegram
  check's reason, with `concept`, `frame` and `frameLength` of the refused frame). Both engines
  read it as any latch (every job refused, `health` shows it, `ediabasd unlatch` clears it) and
  word it as the Mac's: "the Mac server latched it ({reason})" or "the Mac's own telegram check
  refused a frame the engine sent ({reason})" in place of "the frame gate refused a {what}
  ({reason})" (`failure` in `src/latch.zig`, `LatchInfo.Failure` in
  `reference/engine/ediabasd-net/RefusalLatch.cs`; the Mac's writer is `server/src/macLatch.ts`). Held by
  the three tests that read `mac-latch.json`. The cost if rejected: a refusal only the Mac saw
  would last only as long as the Mac server, and a terminal run of the engine would use the cable.
  Kept wrongly: the engines' latch file has a second writer, so a Mac bug could latch the bridge
  until the owner runs `ediabasd unlatch`.
- D73 (confirmed by Ryan 2026-12-11; sweep item 4, safety): every `job` and `jobs` answer
  carries `sent` (docs/api.md, "`ediabasd` stdio"), and `health` gives `"sentLog": 1`. It holds
  every frame libkline logged as handed to the cable during the request (its in-memory sent
  log, kline/src/session.zig), for every session of the request in order (a reconnect within a
  job included), the screen's live resolution and `ENDE` included, each with its concept, its
  spaced hex and whether it was written whole. `Obd.disconnect` (`src/link/obd.zig`) copies a
  session's log before handing it back; the engine runner closes the request's Live at its end
  and copies the frames into the request's memory (`EngineRunner.sent`, `SentRecord`); the job
  service keeps the runner's record for the front (`Service.last_sent`). A request that went
  stuck answers `complete: false` with no frames (its job still owns the session); a request
  the front or the service refused before `begin`, or that ran no live job, answers
  `live: false`. Each request opens its own sessions and closes them at its end, so libkline's
  per-session caps (4096 frames, 1 MiB) never add up across requests; at most 4096 frames are
  listed per request, past which `complete` is false. A send libkline could not log or record
  (`not_recorded`, kline/README.md) wrote nothing: the link latches on it as on a gate
  refusal (nothing more is sent through that Live, `lastReason` is `not_recorded`), the job and
  the request answer `frame_refused` (errorCode 9005, "(libkline: not_recorded)"), and the latch
  file says `what` `send`, `reason` `not_recorded`, with no frame; both engines and the Mac word
  that latch "the cable layer could not record a send, so it refused it (not_recorded)" in place
  of "the frame gate refused a send (not_recorded)" (B25). The Mac checks the frames
  against its own telegram rule (PR C task 5). Held by the tests named "sent:" (`engine_runner.zig`,
  `stdio.zig`), "stdio: a job on the replay cable" (`testing/job_cases.zig`) and "a send libkline
  cannot log (not_recorded)" (`link/obd.zig`). The .NET reference gives the same `sent` (from
  libkline's log through `kline_sent_count`/`kline_sent_frame`, `KlineTransport.Sent`,
  `NativeEdiabasApi.LastSent`), so `stdio-cases.json` and `job-cases.json` hold it and both
  engines are held to it whole, `health`'s `sentLog` included, as the replay build's `job` test
  is; the replay build's `job` prints `sent` after the result's keys or `error`. The .NET
  reference latches on `not_recorded` the same way (`KlineTransport.LastReason` is
  `NotRecorded`, `Refusal` a send refused for `not_recorded` with no frame, nothing more reaches
  libkline; `NativeEdiabasApi` answers 9005 "(libkline: not_recorded)" and latches it). No
  golden case drives it: a replay whose `recordDir` cannot be written fails its open instead
  (kline/src/session.zig, `openReplayOpts`), and the 4096-frame cap needs a job that sends 4097
  frames, which no fixture does; each engine's own tests hold it (Zig: "sent: a send libkline
  cannot log"; .NET: `SendPastTheSentLogsCap_IsNotRecorded_AndNothingIsSent`,
  `ASendLibklineCannotRecord_FailsTheJobAsFrameRefused_LatchesItsOwnReason_AndNothingMoreIsSent`).
  The cost if rejected: the Mac
  cannot check what the engine sent, so a frame the engine's own gate wrongly let through goes
  unseen. Kept wrongly: each answer grows by up to 4096 frames.
- D74 (proposed, to be confirmed by Ryan; performance): the job service notices a finished job
  at once, not at its next 50 ms poll. Between two reads of the job's state it waits on the
  runner (`Runner.wait`, `src/service/runner.zig`), which the engine runner ends as soon as its
  worker publishes the job's outcome (`EngineRunner.wait` blocks on the worker's `done` event,
  for at most the 50 ms the poll slept). The reference sleeps `PollIntervalMs` between reads of
  `apiState` (`EdiabasService.Execute`, `BreakAndSettle`), as a job inside api32.dll could only
  be polled; on macOS each such sleep lasts 55 to 57 ms, so every job of a request, the group's
  resolution among them, and every item of a batch took at least one of them however quickly
  the car answered. Everything else stands as the reference has it: the job's timeout, the
  request's limit and the 10 s grace are checked between waits on the same clock, the cancel,
  the grace and the stuck exit are unchanged, and the order of the calls on the runner is the
  same; only the `durationMs` of an answer and of an audit item get shorter. A test's clock
  with no `std.Io` (every golden case's) is slept on as before, so `service-cases.json` and
  `job-cases.json` hold unchanged. The cost if rejected: every job pays up to a poll's sleep
  after it has finished. Kept wrongly: none known; a wake-up that is lost costs one poll's
  50 ms, as before, never a hang.
- D75 (confirmed by Ryan 2026-12-26; performance): `jobs` takes `startWithinSeconds`, a
  whole number of seconds, at least 1, read as `timeoutSeconds` is (`src/service/request.zig`,
  `wholeSeconds`). Once the request has run that long, each item not yet started is answered
  `not_run` with "The request reached its N s start limit before this job started."
  (`src/service/service.zig`, `runItem`); a job that is running is never cut by it, and absent or
  `null` is no limit. The reference has no such parameter: it refuses the key as an unknown
  property, as both engines do on `job`. It lets a client send several jobs as one request (one
  open of the cable) and still bound when the last one may start, which the server's sweep uses
  for its groups of modules. At the car on 2026-12-26 a sweep of 43 modules sent it with every group and
  finished in one call; no group reached the limit
  ([results](../docs/history/results/2026-12-26-car-session.md)). No golden case drives it (the golden files are shared with the
  reference); the Zig files' own tests hold it (`service.zig`
  "startWithinSeconds: no item starts once the request has run that long", `request.zig` "jobs:
  startWithinSeconds is absent, null or a whole number of seconds"). The cost if
  rejected: a client that must bound a request's end sends one job per request, and pays one open
  of the cable for each. Kept wrongly: none known; a request without the parameter runs as before.
- D76 (proposed, to be confirmed by Ryan; safety): a job the SGBD does not have is always
  `SYS-0008`, and an SGBD newer than the engine reads always `BIP-0009`, whatever errors the job
  before it masked. Upstream reports both through `SetError`, which honours the trap mask the
  last job left (`settmr`; only the start of the next job clears it): masked, `ExecuteJob`
  returns as if the job had run, and the caller reads the last job's results under the missing
  job's name. The reference does the same. `Engine.executeNamed` (`src/interp/engine.zig`,
  `notRun`) leaves the mask out for these two errors, for a caller's job and for a group's
  `IDENTIFIKATION` (whose `VARIANTE` upstream would then take from the last job's results). A
  re-entered `close()` whose reopened SGBD has no `ENDE` ignores the mask too: the close fails
  where upstream's would not, with no effect on an answer. A missing `INITIALISIERUNG`
  (upstream's recursive call), and every error raised while a job runs, keep upstream's trap. No
  golden case drives it. Held by the tests named "README D76"
  (`engine_runner.zig`, `engine.zig`) and "a missing job is SYS-0008" (`engine.zig`). The cost if
  rejected: within one request, one job's values can be answered as another's. Kept wrongly: none
  known; a request that names a missing job is told so.
- D77 (proposed, to be confirmed by Ryan; safety): `traceDir` never changes a job. Upstream
  builds each trace line by reading the operands as the opcode does, so an operand past the
  string's limit sets `BIP-0001` from the trace alone: it ends the job, or, masked, leaves a trap
  bit that `jt`, `jnt` and `eerr` read. The reference with `traceDir` set does the same. The
  engine runner's sink asks for quiet reads (`trace.Reads`, `JobSink.reads`): the text shows such
  an operand with no bytes (`{ }`), and one that cannot be read at all as `?`, with no `SetError`
  line for either, and the machine's trap and error state stay the job's. The sinks that are held
  to upstream's own trace (the golden follower, `ediabasd-run`) keep upstream's reads. Held by
  the tests "traceDir changes no job" (`engine_runner.zig`) and "logStep, quiet" (`trace.zig`).
  The cost if rejected: a job can fail, or answer otherwise, only because tracing is on. Kept
  wrongly: `ifh.trc` lacks the `SetError` lines the reference's trace of the same job has.
- D78 (proposed, to be confirmed by Ryan; safety): `describe` of a group judges each job by the
  variant too, as a run does (D70): `deny.ecuJobs` and a restricted ECU's own list, for the
  variant the cache names, after the group's own name has passed (`Service.onVariant`,
  `src/describe.zig`). Such a job shows `allowed: false` with the rule and `review`
  `not_required`. The reference judges the group's name only, in `describe` as in a run. It
  covers the variant known when `describe` answers: a car that names another at the next run is
  judged by that one. Held by the test named "README D78" (`describe.zig`). The cost if rejected:
  `describe` shows a job as runnable that the run then refuses. Kept wrongly: none known; the run
  refuses the job either way.
- D79 (proposed, to be confirmed by Ryan; wording): a stuck engine says what it is and what to
  do. Once a job has not stopped after its break, a later request's `ediabas_unavailable` names
  this engine, a restart of Claude, and that the bridge is latched until the owner runs `ediabasd
  unlatch`, which Claude is told not to run itself, in its message and in `details.reason` (which
  the Mac server shows). The later items of the same `jobs` request are `not_run` with "An earlier
  job did not stop after its break; no further jobs are started.", and the log lines speak of a
  job broken off, left running, and nothing more started. The reference's texts
  (`EdiabasService.StuckMessage`, `StuckReason`, and `RunItem`'s) tell of `apiBreak`, the VM's
  agent, `api32.dll` and a restart of Windows, none of which is there. The code, the status, the
  fields and what runs are unchanged. The golden file keeps the reference's texts, and
  `service.zig`'s tests compare through the mapping `d79`; the words are pinned by "once stuck, a
  further runJob or runJobs asks the runner for nothing". The cost if rejected: a user is told to
  restart a Windows that has nothing to do with it. Kept wrongly: "latched" is true because the
  MCP server writes the latch when the engine exits 3. An engine run by hand is not latched by a
  stuck job alone, only by a refusal of the frame gate, and its text says so all the same.
