# ediabasd (Zig)

The read-only half of the native engine, in Zig: `ediabasd-zig`. It lists the Ecu folder,
describes SGBD files (their jobs, arguments, results, tables and verdicts under the job policy)
and reports its health, on the same JSON lines and command line as the .NET engine in
`engine/ediabasd-net` ([docs/api.md](../docs/api.md#ediabasd-stdio-native-engine)).

It reads the SGBD files themselves and has no interpreter, so it runs no job. It never opens the
cable, sets a line, sends anything or writes a latch. `health` asks the cable layer (`kline`)
only for the cable's state, its holders and the frame gate's identity, none of which opens the
device. `unlatch` removes a latch the .NET engine wrote.

## Build and test

Zig 0.16.0.

```sh
cd ediabasd
zig build test -Drequire_test_ecu=true   # every test; the CLI tests run the built executable
zig build        # runs the tests first, installs only if they pass: zig-out/bin/ediabasd
```

Some tests read upstream's test SGBDs in place from the submodule
(`third_party/ediabaslib/EdiabasLib/Test/Ecu`, or the folder `-Dtest_ecu_dir=` names). Without
the folder they print one line naming the submodule and are skipped, so a build only to install
needs no submodule. This checkout's suite command passes `-Drequire_test_ecu=true` (a CI, when
the repo has one, should too): then a missing folder fails those tests instead of skipping them
(`git submodule update --init third_party/ediabaslib` fetches it).

The test step embeds files of `dev/golden/` and `dev/coverage/jobs.json`, and the install
depends on the test step, so a plain `zig build` fails while a golden file and the counts the
Zig tests pin disagree (see [dev/golden/README.md](../dev/golden/README.md), "Changing the job
list").

Build Debug (the default) or ReleaseSafe (`zig build -Doptimize=ReleaseSafe`). ReleaseFast
removes the bounds checks of a parser that reads files from the Ecu folder: it is not for
anything shipped.

## Commands

```
ediabasd serve                                   JSON lines on stdin/stdout
ediabasd ecus [FILTER]
ediabasd describe ECU [JOB] [--filter X] [--no-comments]
ediabasd describe-file ECU [JOB] [--table T] [--filter X] [--code]
ediabasd health
ediabasd unlatch                                 prints the latch and removes it
  --config PATH on any command (default $XDG_CONFIG_HOME/bimmer-bridge/config.json)
```

Each prints the response as indented JSON. Exit 0 ok, 1 error response, 2 usage, 78 config
error. The config, the audit log and the state folder are the .NET engine's. Both engines append
to the same audit log; this one writes `zig-stdio` (serve) or `zig-cli` (a command) as a line's
origin where the .NET engine writes `stdio` or `cli`, so the two can be told apart.

## How it differs from the .NET engine

- D1: it runs no job. `job` and `jobs` answer `ediabas_unavailable` with `details.reason`
  `no_interpreter`; `ediabasd job` is a usage error naming the .NET engine.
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
