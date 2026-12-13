# vm-agent: the watch agent in the VM

`EdiabasAgent.exe`, the HTTP agent that runs in the Windows VM so that Claude can watch BMW
Standard Tools while the owner drives them by hand: it lists the desktop's windows, captures a
screenshot and reads the trace and log files of EDIABAS and NCS Expert. It has no EDIABAS path:
it never loads `api32.dll`, never runs a job and never uses the cable. Reading the car is the Mac's
engine's work ([ediabasd/README.md](../ediabasd/README.md)). C# on .NET 10, published as a
self-contained win-x86 single file. Its HTTP contract is [docs/api.md](../docs/api.md); how it
fits with the rest is [docs/architecture.md](../docs/architecture.md).

It answers six paths, all `GET`:

| Path | What |
|---|---|
| `/hello` | the agent's name and its proof of holding the token; no token needed |
| `/health` | version, uptime, Windows, the bind address and the BMW tools that are running (`conflictingProcesses`) |
| `/windows` | the desktop's top-level windows |
| `/screen/capture` | an image of the desktop or of one window |
| `/logs` | the files under `logRoots` |
| `/logs/read` | part of one of those files, with an optional `grep` |

| Path | What |
|---|---|
| `EdiabasAgent.Core/` | everything that can be tested on the Mac: config, token and hello proof, path rules, log reading, capture rules, process matching, bind address and firewall rules, audit line format |
| `EdiabasAgent/` | the Windows host: Kestrel, request pipeline, window capture, log access, the watchdog, `--selftest` |
| `EdiabasAgent.Tests/` | xUnit tests of `EdiabasAgent.Core` |
| `Directory.Build.props` | the version (`<Version>`) |
| `build.sh` | writes `release/EdiabasAgent.zip` (exe, `version.txt`, `commit.txt`) and its `.sha256`; stops on uncommitted changes, or on untracked files under a release input (`global.json`, `vm-agent/`, `vm-setup/`), unless `--allow-dirty` |

`EdiabasAgent.Core` here is the watch agent's half of the library the agent had until 0.15.0.
The other half, the EDIABAS service, job policy and description screen, is the .NET reference
engine's and lives in `engine/Core` under the same name ([engine/README.md](../engine/README.md));
nothing references both.

```sh
(cd vm-agent && dotnet test EdiabasAgent.Tests)   # tests, on the Mac
vm-agent/build.sh                                 # the release zip
```

Both find the .NET 10 SDK in the Homebrew folder if `dotnet` is not on `PATH`. To deploy, run
`python3 dev/serve.py` on the Mac: it builds the zip and prints the pinned Install and Update
lines to paste into PowerShell in the VM. The scripts they run are in `vm-setup/`
([docs/install.md](../docs/install.md#the-scripts-in-the-vm)).

## Command line

| | |
|---|---|
| no arguments | run the agent (the scheduled task does this) |
| `--selftest` | run the checks, print PASS/FAIL, write `logs\selftest.txt`; exit 0 or 1 |
| `--version` | print the version |
| `--config <path>` | use another config file |

## Config: `C:\ProgramData\EdiabasBridge\config.json`

Written by `install.ps1` on first install and never overwritten. Read at start-up: restart the
agent (restart Windows) after changing it. Missing keys take the defaults; comments and
trailing commas are allowed. An unknown top-level key is ignored with a warning in `agent.log`
(`config: unknown key "logRoot" is ignored (a typo?)`), and so is a `logRoots` entry the path
rules refuse (logged as not used, with the reason). Keys are matched in any case, so a
top-level key given twice (`port` and `PORT`) makes the config invalid, even with the same
value. An invalid config does not make the agent exit: it logs why in `agent.log` and re-reads
the file every 30 s.

| Key | Default | Meaning |
|---|---|---|
| `bindAddress` | `auto` | `auto` (the shared-network address) or one literal IPv4 address; never a wildcard |
| `port` | 8765 | |
| `tokenFile` | `C:\ProgramData\EdiabasBridge\token.txt` | |
| `ediabasDll` | `C:\EDIABAS\BIN\api32.dll` | only to report a process that has it loaded as a BMW tool in `/health`; the agent never loads it |
| `logDirectory` | `C:\ProgramData\EdiabasBridge\logs` | `agent.log`, `audit.log`, `selftest.txt` |
| `logRoots` | `C:\EDIABAS\TRACE`, `C:\NCSEXPER\WORK` | the only folders `/logs` may read |
| `conflictProcesses` | `INPALOAD`, `TOOL32`, `NCSEXPER`, `WINKFPT`, `BMW Coding Tool`, `WINKFP`, `ISTAGUI` | process names `/health` reports as BMW tools that are running (any process with `ediabasDll` loaded counts too) |
| `conflictDefaultsOffered` | not read | written by `install.ps1` and `update.ps1`: the default `conflictProcesses` names this file has been offered, so Update never adds back one the owner removed ([docs/install.md](../docs/install.md#what-update-does)); not an unknown key |

The keys of the EDIABAS path the agent had until 0.15.0 (`ecuPath`, `reviewedJobs`,
`jobTimeoutSeconds`, `maxJobTimeoutSeconds`, `ediabasIdleReleaseSeconds`, `telegramCheck`,
`ediabasInterface`, `requireGate`) are read no more. Each one still in the file is a warning,
whatever its value, and the agent starts:
`config: ecuPath is no longer used: this agent has no EDIABAS path. Remove the key.`

## After the bridge went native

For the owner of a VM that ran an agent of 0.15.0 or before.

**What an Update changes.** The Update line from `python3 dev/serve.py` replaces the agent's
exe and restarts it. `config.json` is kept as it is, so the EDIABAS keys above stay in it and
each becomes one warning in `agent.log` and in the self-test's config line; delete them when
convenient, nothing depends on them.

**What `--selftest` should print.** One line per check, PASS, SKIP or FAIL; SKIP is not a
failure, and the exit code is 0 unless a line is FAIL.

- `config`: PASS `<path> loads and validates`, with the count of warnings (one per EDIABAS
  key still in the file); FAIL with the errors if the file does not load.
- `token file`, `bind address`, `firewall rule`: PASS on a working install; FAIL with what is
  wrong; SKIP `no valid config` when `config` failed.
- `listener`: PASS `exactly one listener, on <address>:<port>` while the agent runs; SKIP
  `agent is not running` while it is stopped (FAIL if something else holds the port, or it
  listens on another address); SKIP `no valid config` when `config` failed.
- `log paths: …`: PASS for each path rule tried on the real file system; the symlink, device
  link, 8.3 name and hard-link checks are SKIP where Windows will not make what they need.
- `capture`: PASS `desktop <w>x<h> …` in the owner's session; SKIP when run in session 0 (for
  example over SSH) or while the screen is locked or a sign-in or UAC prompt is showing; FAIL
  if the capture itself fails.

There is no EDIABAS, job policy or telegram line any more; a self-test that prints one is an
older exe.

**What the removed path leaves behind.** Nothing loads these any more:

- `C:\EDIABAS\BIN\XGate32.dll` and `XGate.ini`, the telegram gate the agent opened with
  `GATE:OBD`;
- `C:\EDIABAS\TRACE\XGate.log`, the gate's log;
- the `IfhTrace` setting in `C:\EDIABAS\BIN\EDIABAS.INI`, set to 3 for the telegram check.

INPA, Tool32 and NCS Expert always used `STD:OBD` and never loaded the gate
([docs/install.md](../docs/install.md)), so none of this affects hand work in the VM. Removing the
gate's files is the owner's choice. The trace setting is worth keeping: those traces are what
`vm_logs_read` shows.
