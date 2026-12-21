# reference/engine: the .NET reference engine

The .NET reference engine, `ediabasd-net` (GPL-3.0): EdiabasLib, linked unmodified from the pinned
submodule `third_party/ediabaslib`, on the Zig cable layer `kline/` (`libkline`), behind the
service and policy of `reference/engine/Core`. It is what the Zig engine in `ediabasd/` was ported
from, and the reference the parity harness (`reference/harness/`) compares the Zig engine
against: the golden files in `policy/cases/golden/` hold its answers. It is not installed and not
shipped in a release.

It is not what the MCP server starts: the server starts the Zig
`ediabasd` (`ediabasd/zig-out/bin/ediabasd`, built by `scripts/update-mac.sh`). To run this one from
Claude instead, build it in Release (`dotnet build -c Release reference/engine/ediabasd-net`, below) and set
`ediabasdPath` in `config.local.json` to `reference/reference-engine.sh` (an `EDIABASD_PATH` in the
server's environment overrides it): the script sets `DOTNET_ROOT` (its own value if set, else
Homebrew's dotnet@10; started from Claude it is always Homebrew's, as the server passes none), and execs
`reference/engine/ediabasd-net/bin/Release/net10.0/ediabasd` with the server's arguments; unbuilt, it exits 78
and prints the build command. `bridge_health` then names it in a `Note:` line
([docs/development.md](../../docs/development.md#running-the-bridge-from-a-checkout)).

| Project | What it is |
|---|---|
| `Core` | `EdiabasAgent.Core`, the EDIABAS service against an `IEdiabasApi`, the job policy (embeds `policy/policy.json` and `policy/telegrams.json`), the description screen, the SGBD file reader, result shaping, request parsing and the audit line format. The watch agent in the VM has its own library of the same name; nothing references both. Its tests, `Core.Tests`, write the shared case files in `policy/` and `policy/cases/golden/` that the Zig engine is held to |
| `EdiabasLib.Native` | EdiabasLib's interpreter and `EdInterfaceObd`, with `KlineInterface` binding its transport to `libkline`; `OfflineInterface` and `CaptureInterface` open nothing |
| `ediabasd-net` | `ediabasd`: `NativeEdiabasApi`, the `IEdiabasApi` over EdiabasLib, its config, the JSON-lines stdio front and the CLI (docs/api.md, "`ediabasd` stdio") |

The Zig engine (`ediabasd-zig`) answers the same stdio lines and command line
([ediabasd/README.md](../../ediabasd/README.md)); where it answers otherwise on purpose, the
difference is numbered in [ediabasd/DIFFERENCES.md](../../ediabasd/DIFFERENCES.md).

Building runs `zig build` in `kline/` (which runs libkline's tests first and installs nothing
if one fails) and copies `libkline` beside the assembly (Zig 0.16; `/opt/homebrew/bin/zig` if
present, else `zig` on the PATH; override with `-p:ZigExe=…`). `libkline` is loaded only from
beside the assembly: there is no `KLINE_LIB` override. At start `ediabasd` compares libkline's
telegram rule version and allow-list hash with its own copy of `policy/telegrams.json`, and
refuses every job when they differ (`gate_mismatch`), so build both from one checkout.

Its tests and a describe, from the repo root (the .NET 10 SDK as
[docs/development.md](../../docs/development.md#prerequisites) gives it; every other suite:
[docs/development.md](../../docs/development.md#test-suites)):

```sh
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec
DOTNET=/opt/homebrew/opt/dotnet@10/bin/dotnet
$DOTNET test reference/engine/Core.Tests
$DOTNET test reference/engine/EdiabasLib.Native.Tests
$DOTNET test reference/engine/ediabasd-net.Tests
$DOTNET run --project reference/engine/ediabasd-net -- describe NVE_65
```

Tests use upstream's test SGBDs in place (`cmd_test1`, `cmd_test2`, `base1`, `base2`,
`cmd_ident` only) and never open a real cable: they use replay recordings, fakes, or a device
path that does not exist. Never run `ediabasd job` or `jobs` with the cable in a car
unless you mean to read that car.

## The replay build's three seams

`reference/harness/ediabasd-replay` is this engine on a libkline recording in place of the cable, for golden
files and engine comparisons ([tools/README.md](../../tools/README.md#the-replay-builds-ediabasd-replay)).
It is not a project of this folder and is never installed. `ediabasd-net` has three seams that
only it uses:

- `NativeConfig.Load` takes a list of extra config keys (`devKeys`): the replay build's `replay`
  and `replayStrict`. With none, as `Program.Main` loads it, both are unknown keys and the
  config is refused (exit 78).
- `Cli.Run` takes a host factory (`makeHost`) and an audit origin prefix: the replay build's
  host has the recording as its cable and writes `replay-stdio` or `replay-cli`.
- `EdiabasdHost` takes the cable's `health` state (`cableHealth`): the replay build's is
  `replay`, with the recording as its port.

`Program.Main` passes none of them, so the installed `ediabasd` has no way to a recording.

## The latch and the state files

A frame-gate refusal latches: `ediabasd` writes it to `latch.json` in its state directory
(the config's `stateDir`, an absolute path used as written; absent, `$XDG_STATE_HOME/bimmer-bridge`,
default `~/.local/state/bimmer-bridge`), and every `job` and
`jobs` is refused until the owner clears it in a terminal:

```sh
$DOTNET run --project reference/engine/ediabasd-net -- unlatch [--config PATH]
```

It prints what was refused and `ediabasd: removed <path>`, or `ediabasd: not latched (<path>)`,
and exits 0. A latch file it cannot remove prints `ediabasd: cannot remove <path>: <why>` on
stderr and exits 1, and the latch stays. It needs neither the cable nor libkline; the config
must load, and it chooses the latch file when it has `stateDir`. Without `stateDir` the state
directory comes from `XDG_STATE_HOME` (an absolute path), else an absolute `HOME`; with neither it
is a config error (exit 78), never a directory relative to the current one. Without `stateDir`,
run it with those as the server's child has them (the Mac server passes its own `XDG_STATE_HOME` and
`HOME` to the child). `bridge_health` prints the command with the
server's `ediabasd` and `--config`, not its environment. A run that looks at another directory
prints `not latched (<path>)` and the latch stays, so compare the path it prints.

The state directory also holds `audit.log` and `variants.json`. A new state directory is
created 0700 and its files 0600. A state directory or `audit.log` from an older build keeps its
mode (`variants.json` and `latch.json` are replaced whole, 0600, at each write); the owner can
tighten them with `chmod 700` on the directory and `chmod 600` on the files.

`reviewedJobs` is re-read from the config before every request. A change, a removal included,
applies at the next request only if the whole config file is valid; otherwise the previous list
stays in force and a warning goes to stderr. docs/api.md, "`ediabasd` stdio", has the rest.
