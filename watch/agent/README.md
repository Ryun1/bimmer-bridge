# watch/agent: the watch agent in the VM

`EdiabasAgent.exe`, the HTTP agent that runs in the Windows VM so that Claude can watch BMW
Standard Tools while the owner drives them by hand: it lists the desktop's windows, captures a
screenshot and reads the trace and log files of EDIABAS and NCS Expert. It has no EDIABAS path:
it never loads `api32.dll`, never runs a job and never uses the cable. Reading the car is the Mac's
engine's work ([ediabasd/README.md](../../ediabasd/README.md)). C# on .NET 10, published as a
self-contained win-x86 single file. Its HTTP contract is [api.md](api.md), and how its files reach the VM is
[deploy.md](deploy.md); how it fits with the rest is [docs/architecture.md](../../docs/architecture.md).
The MCP server that asks it is `bimmer-vm-watch` ([watch/server/README.md](../server/README.md)).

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
| `build.sh` | writes `release/EdiabasAgent.zip` (exe, `version.txt`, `commit.txt`) and its `.sha256`; stops on uncommitted changes, or on untracked files under a release input (`global.json`, `watch/agent/`, `watch/vm-scripts/`), unless `--allow-dirty` |

`EdiabasAgent.Core` here is the watch agent's half of the library the agent had until 0.15.0.
The other half, the EDIABAS service, job policy and description screen, is the .NET reference
engine's and lives in `reference/engine/Core` under the same name ([reference/engine/README.md](../../reference/engine/README.md));
nothing references both.

```sh
(cd watch/agent && dotnet test EdiabasAgent.Tests)   # tests, on the Mac
watch/agent/build.sh                                  # the release zip
```

Both find the .NET 10 SDK in the Homebrew folder if `dotnet` is not on `PATH`. To deploy, build
the zip, then run `python3 watch/deploy/serve.py` on the Mac: it serves the zip and prints the pinned
Install and Update lines to paste into PowerShell in the VM. The scripts they run are in
`watch/vm-scripts/` ([The scripts in the VM](#the-scripts-in-the-vm)).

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
| `conflictDefaultsOffered` | not read | written by `install.ps1` and `update.ps1`: the default `conflictProcesses` names this file has been offered, so Update never adds back one the owner removed ([What Update does](#what-update-does)); not an unknown key |

The keys of the EDIABAS path the agent had until 0.15.0 (`ecuPath`, `reviewedJobs`,
`jobTimeoutSeconds`, `maxJobTimeoutSeconds`, `ediabasIdleReleaseSeconds`, `telegramCheck`,
`ediabasInterface`, `requireGate`) are read no more. Each one still in the file is a warning,
whatever its value, and the agent starts:
`config: ecuPath is no longer used: this agent has no EDIABAS path. Remove the key.`

## After the bridge went native

**Not yet seen in a VM.** The agent of this version (its own version 0.16.0, not a release of
the bridge) and the `install.ps1` and `update.ps1` beside it have not yet been installed or run
in a VM. What follows is what the code and the scripts are written to print, read from them and
their tests, not output anyone has seen; report anything that differs.

For the owner of a VM that ran an agent of 0.15.0 or before.

**What an Update changes.** The Update line from `python3 watch/deploy/serve.py` replaces the agent's
exe and restarts it. `config.json` is kept as it is, so the EDIABAS keys above stay in it and
each becomes one warning in `agent.log` and in the self-test's config line; delete them when
convenient, nothing depends on them.

**What `--selftest` is written to print.** One line per check, PASS, SKIP or FAIL; SKIP is not a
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

INPA, Tool32 and NCS Expert always used `STD:OBD` and never loaded the gate, so none of this
affects hand work in the VM. To remove the gate, follow
[the old gate page, "Install"](../../docs/history/gate-xgate32-readme.md#install-in-the-vm-the-owners-call)
(Uninstall). Removing the
gate's files is the owner's choice. The trace setting is worth keeping: those traces are what
`vm_logs_read` shows.

## Install in the VM

**Not yet seen in a VM.** The agent of this version (its own version 0.16.0, not a release of
the bridge) and the `install.ps1` and `update.ps1` beside it have not yet been installed or run
in a VM. What follows is what the code and the scripts are written to print, read from them and
their tests, not output anyone has seen; report anything that differs.

The agent is only needed for watching mode, with `bimmer-vm-watch` registered on the Mac
([watch/server/README.md](../server/README.md)). It needs a checkout of this repository on the Mac
(the deploy server and the zip are not in a release), the .NET 10 SDK to build the zip, and a
Windows VM in UTM on the shared network.

1. On the Mac, build the zip: `watch/agent/build.sh`. It prints the zip's SHA-256.
2. Start the VM in UTM and log in to Windows. The agent runs in the logged-in session, so
   someone must be logged in for it to work at all.
3. On the Mac, start the deploy server so that it will accept the agent's token:

   ```sh
   python3 watch/deploy/serve.py --accept-token
   ```

   It binds to the Mac's UTM bridge address on port 8000, serves only the VM's address (the
   latest DHCP lease for the VM's MAC, or `--client <VM IPv4>`), and prints the lines to paste,
   with the address, the zip's SHA-256 and each script's SHA-256 filled in. Each line downloads
   its script, checks the script's SHA-256 and only then runs it ([deploy.md](deploy.md#the-pasted-lines)).
   If it says `error: no UTM shared-network interface (bridge1xx) ... is up`, the VM is not
   running yet. If it says `error: no DHCP lease for the VM's MAC`, start the VM, or pass
   `--client` with the address `ipconfig` shows in the VM. If it says
   `(release/EdiabasAgent.zip not built; install/update lines not shown)`, run step 1 first.
   Start `serve.py` after the build and after any change to `watch/vm-scripts/`: the hashes it prints
   are those of the files at start-up.
4. In the VM, open **Windows PowerShell** (not PowerShell 7) with **Run as administrator**, and
   paste the **Install** line (copy it from the terminal, do not type it).
5. What the script is written to print on success (blue `==>` lines, no red `ERROR:`): `SHA-256 OK: ...`;
   `Generating a new token` (first install) or `token.txt already exists; keeping it`;
   `Firewall: inbound TCP 8765 from <gateway> only`; `Agent is up.`, usually with the note that it
   answered 403 because the request came from the VM itself (expected: it proves the listener
   works); `token stored in the Mac's Keychain`; `Done. bimmer-bridge agent <version> listens on
   port 8765.` On the Mac, `serve.py` logs `PUT /token 204 token stored`: the token went straight
   into the Keychain (service `ediabas-bridge`, account `agent`); nobody copies it.
6. Stop `serve.py` with Ctrl-C. It should not run when you are not deploying.

What the installer did: it created `C:\ProgramData\EdiabasBridge\` (exe, `config.json`,
`token.txt`, `logs\`), a firewall rule and a scheduled task both named `ediabas-bridge agent` (at
log-on, and every 5 minutes in case the agent crashed), and turned off sleep on AC power. It did
not touch the screen lock. Re-running it is safe: it upgrades in place and keeps `config.json`
and `token.txt`.

Optional check in the VM (elevated Windows PowerShell), with the agent running:

```powershell
& 'C:\ProgramData\EdiabasBridge\EdiabasAgent.exe' --selftest
Get-Content 'C:\ProgramData\EdiabasBridge\logs\selftest.txt'
```

What each line is written to say is under [After the bridge went native](#after-the-bridge-went-native).
It sends no network traffic and does not use the cable.

## Updating

**Not yet seen in a VM** (as under Install). What the Update line is written to print, below, has not been seen.

1. On the Mac: `watch/agent/build.sh`. It prints the new SHA-256.
2. Start the VM and log in if it is not running, then on the Mac: `python3 watch/deploy/serve.py` (no
   `--accept-token` needed; the token does not change on an update).
3. In the VM, in **Windows PowerShell run as administrator**, paste the **Update** line. It
   verifies the hash, replaces the exe (keeping the old one as `EdiabasAgent.exe.bak`), adds the
   default BMW tools this `config.json` was never offered, makes the firewall rule again for the
   current gateway, restarts the agent and waits up to 60 s for it to answer `/health`. It ends
   with `Updated to bimmer-bridge agent <version>`. If the copy fails, or the new agent does not
   come up, it puts the backup back and says `Rolled back to <old version>`, then a red `ERROR:`.
   Each step, in order: [What Update does](#what-update-does). Running the same Update line a
   second time is a no-op update and must also succeed. If it says the agent is not installed,
   or the scheduled task is missing, use the Install line instead.
4. Stop `serve.py` with Ctrl-C.
5. Check with `vm_health`: the agent's version should be the new one.

## Uninstalling

Start `python3 watch/deploy/serve.py` on the Mac first, then in the VM, in **Windows PowerShell run as
administrator**, paste the **Uninstall** line `serve.py` printed. It stops and removes the
scheduled task, the firewall rule and the program files in `C:\ProgramData\EdiabasBridge`, and
keeps `config.json`, `token.txt` and `logs\` for a later reinstall. To remove those too, put
`$Purge=$true; ` at the start of that line (`$KeepData` is ignored). It leaves the sleep setting
as the installer set it, and prints how to restore it (for example
`powercfg /change standby-timeout-ac 30`).

On the Mac, remove the watch server ([watch/server/README.md](../server/README.md#install)) and,
unless you mean to reinstall with the kept `token.txt`, the token:
`security delete-generic-password -s ediabas-bridge -a agent`.

## The scripts in the VM

PowerShell scripts in `watch/vm-scripts/`, run in the VM by pasting one line that `watch/deploy/serve.py` prints
on the Mac. Each line downloads its script, checks its SHA-256 against the value printed on the
Mac, and only then runs it ([deploy.md](deploy.md#the-pasted-lines)). Install, Update and
Uninstall must run in an elevated **Windows PowerShell** (5.1) window, not PowerShell 7.

| Script | Does |
|---|---|
| `install.ps1` | installs or upgrades the agent in `C:\ProgramData\EdiabasBridge`: exe, `config.json` and `token.txt` (both kept if present), firewall rule and scheduled task `ediabas-bridge agent`, sleep on AC off; sends the token to the Mac on a first install or with `$SendToken=$true` (never prints it) |
| `update.ps1` | replaces the exe (previous one kept as `EdiabasAgent.exe.bak`, put back if the copy fails or the new agent does not answer `/health` within 60 s), adds to `config.json` the default conflict processes it was never offered, makes the firewall rule again for the current gateway, and restarts the scheduled task (disabled during the copy) |
| `uninstall.ps1` | removes the task, the firewall rule and the program files; keeps `config.json`, `token.txt` and `logs\` unless `$Purge=$true` |
| `discover.ps1` | read-only report of the VM; uploads it into `discovery/` on the Mac (not elevated) |

Install and Update download, check and expand the zip in a new folder
`C:\ProgramData\EdiabasBridge-staging-<guid>`, created with an ACL granting only SYSTEM and
Administrators, never in the user's `%TEMP%`. They hash `EdiabasAgent.exe` there, copy it into
place and hash the copy; if the two differ, Install deletes the copy and Update puts back the
previous exe. The staging folder is removed at the end, and each script first removes any
`EdiabasBridge-staging-*` folder an earlier run left behind (a link of that name is left alone).

Rules for editing the scripts: they must stay ASCII-only and Windows PowerShell 5.1 compatible,
because they run with `iex`; and `serve.py` must be restarted after any change, since the hashes
it prints are those of the files when it started.

### What Update does

In order: disable the scheduled task (its 5-minute trigger cannot start the exe mid-copy) and
stop the agent; copy the current exe to `EdiabasAgent.exe.bak` (hash-checked); copy the new exe
into place; add to `config.json`'s `conflictProcesses` each of the seven defaults (`INPALOAD`,
`TOOL32`, `NCSEXPER`, `WINKFPT`, `BMW Coding Tool`, `WINKFP`, `ISTAGUI`) that is neither on its
`conflictDefaultsOffered` list nor already on `conflictProcesses`, compared without case, print
the names added, and add every default to `conflictDefaultsOffered`, so one the owner removes
from `conflictProcesses` stays removed. A file without that key (written before 0.5.0) counts as
offered the five 0.4.0 defaults. Every other key is kept, the ones the agent no longer reads among
them; a file that does not parse is left alone with a warning, and the previous file is kept as
`config.json.bak`. Then make the firewall rule again from the current default gateway; enable
and start the task; ask `/health` from inside the VM for up to 60 s (200, or 403 with the agent's
`forbidden` error, counts as up). If the new exe cannot be copied, or the agent does not come up,
Update puts `EdiabasAgent.exe.bak` back (and `config.json.bak` if it rewrote `config.json`),
starts it, prints `Rolled back to <old version>`, and asks `/health` once more, saying so when
the restored agent does not answer either (the cause is then `config.json`'s `bindAddress` or
`port`, or the network, not the new exe). The task is enabled again on every way out.

## What lives in the VM

| Path | Purpose | Agent's access |
|---|---|---|
| `C:\ProgramData\EdiabasBridge\EdiabasAgent.exe` | the agent | read, execute |
| `C:\ProgramData\EdiabasBridge\EdiabasAgent.exe.bak` | the exe before the last update | not used |
| `C:\ProgramData\EdiabasBridge\config.json` | configuration | read |
| `C:\ProgramData\EdiabasBridge\config.json.bak` | `config.json` before Update last changed it | not used |
| `C:\ProgramData\EdiabasBridge\token.txt` | bearer token | read |
| `C:\ProgramData\EdiabasBridge\logs\agent.log` | the agent's start-up, bind decisions and errors | write |
| `C:\ProgramData\EdiabasBridge\logs\audit.log` | one line per request ([api.md](api.md#audit)) | write |
| `C:\ProgramData\EdiabasBridge\logs\selftest.txt` | the last `--selftest` report | write |

`agent.log` and `audit.log` each roll over to a `.1` file at 5 MB (one old file is kept). The
scheduled task and the firewall rule are both named `ediabas-bridge agent`. The project was
called ediabas-bridge before it became bimmer-bridge; the names an existing install depends on
keep the old name: the `EdiabasBridge` folder, the task and firewall rule, the Mac's Keychain
service `ediabas-bridge`, and the `ediabas-bridge-agent` / `ediabas-bridge-hello-v1` handshake.

## Troubleshooting

The `vm_*` tools' errors carry a code (in **bold**) and a message that already says what to do.

| Symptom | Cause | Fix |
|---|---|---|
| **vm_not_running** | The VM is off, UTM's shared network is not up, or the watch server is looking for a different VM (not named `Windows` and no `vmName`, or a `vmMac` that is not this VM's), or the VM has no DHCP lease yet | Start the VM and log in. If it runs, set `vmName` (or `vmMac`) in `config.local.json` and restart Claude |
| **agent_not_answering** | Nobody is logged in to Windows, the agent is not installed or has stopped, or its `config.json` is invalid (it then logs why and re-reads the file every 30 s) | Log in and wait about 30 s; read `agent.log`; re-run the Install line |
| **local_network_blocked**, or macOS asks whether node may find devices on the local network | macOS Local Network permission for `node` | System Settings > Privacy & Security > Local Network: allow `node`, then ask again |
| **wrong_service**, **unauthorized** or **no_token** | The Keychain token does not match the VM's `token.txt`, or there is none. The proof is checked before the token is sent, so a mismatch sends nothing | On the Mac `python3 watch/deploy/serve.py --accept-token`, then paste the Install line again |
| **forbidden** | The agent or its firewall refused the Mac's address (only the VM's default gateway is served) | Re-run the Install or Update line; both make the firewall rule again |
| **agent_outdated** | The agent in the VM is an older build that lacks that path | [Updating](#updating) |
| **desktop_unavailable** | Windows is locked, showing a secure desktop (a UAC prompt), or nobody is logged in | Log in to or unlock Windows |
| **window_minimized** | The window asked for is minimised; the agent never restores windows | Restore it in the VM, then ask again |
| Script says it must run in "Windows PowerShell" (5.1), or in an elevated PowerShell | Pasted into PowerShell 7, or not as administrator | Open Windows PowerShell as administrator and paste again. Nothing was changed |
| Script says `SHA-256 mismatch`, or `... is not the file serve.py checked; it was NOT run` | The zip or a script changed after `serve.py` started, or something else answered on the Mac's address | Restart `serve.py` and paste the line it prints now. If it happens again, stop: something else is answering on port 8000 |
| `iwr` cannot connect, or `download failed: the Mac did not serve <script>` | `serve.py` is not running, or the address is wrong | Start `serve.py` and copy its line exactly |
| `iwr` gets `403 Forbidden` (`only the VM's address is served`) | `serve.py` took a different address for the VM (an old lease) | `python3 watch/deploy/serve.py --client <VM address>` |
| Install prints `Could not send the token to the Mac (HTTP 403)` | `serve.py` was started without `--accept-token` | Restart it with `--accept-token` and paste the Install line again |
| Install prints `The agent did not answer within 20 s` | The agent could not start or bind | Read `agent.log`, run `--selftest` |
