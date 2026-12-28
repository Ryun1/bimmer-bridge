# Install, update and uninstall

Setting the bridge up, keeping it up to date, removing it, and what to do when something goes
wrong. The bridge is one chain of programs on one machine: Claude starts the MCP server
(`bimmer-bridge-mcp`), the server starts the
engine (`ediabasd`), and the engine drives the K+DCAN cable through its cable layer (libkline).
How the pieces fit: [architecture.md](architecture.md). What it refuses and why:
[safety.md](safety.md).

## What you need

- **A K+DCAN USB cable with an FTDI FT232R chip** (USB `0403:6001`). No other adapter is
  supported (no ENET, ICOM or Bluetooth adapter).
- **Your own EDIABAS `Ecu` folder**: the SGBD files (`.prg`, `.grp`) for your car, from your own
  copy of BMW Standard Tools. This project holds no BMW file and cannot give you one.
- **Node.js** for the MCP server (`brew install node` on a Mac). Two facts: the server's
  `package.json` asks for Node 20 or later (`"engines": { "node": ">=20" }`), and CI builds and
  tests it on Node 24, as the dev tools need (they run TypeScript directly).
- **A Mac** (tested on Apple Silicon, at the car), or Linux (below: it has never been on a cable).
- Claude Code or the Claude desktop app.
- **On a Mac, building from source: the Xcode Command Line Tools** (`xcode-select --install`).
  `scripts/update-mac.sh` builds the Bluetooth OBD reader's LE helper, a small Swift program
  ([obd.md](obd.md#bluetooth-le-ble)), beside the engine, and stops without them.

**On Linux.** The suites pass on Linux x86_64 in CI, and the Zig suites on Linux aarch64 in a Docker
container at the desk (`scripts/linux-suite.sh`, [m3-results](history/results/m3-results.md)); CI builds and
checks both Linux tarballs (x86_64 and aarch64) on every change. No Linux machine
has ever been on a cable. The cable needs a udev rule so that your user can open it without root:
the rule is in [kline/README.md](../kline/README.md#linux-permissions) (it tags the cable
`uaccess`; where that does not reach your session, membership of the group that owns serial
devices, `dialout` on Debian and Ubuntu, is the usual alternative). The udev rule and the group are
written from documentation and have never been tried on a machine. Without either, every read
answers `cable_permission`.

## Install

Three ways: Homebrew (the usual one on a Mac), a release tarball (Linux), or from source. Each
ends with the same layout under a folder, `<prefix>`:

- `bin/` holds the launcher `bimmer-bridge-mcp`, the engine `ediabasd`, the cable test `kline`,
  the OBD logger's CLI `bimmer-bridge-obdlog` and, from the next release, the first-run setup
  `bimmer-bridge-setup`;
- `libexec/bimmer-bridge/` holds the server, its runtime packages and the policy files, and on
  macOS the OBD reader's Bluetooth LE helper, `obd-ble`;
- `share/bimmer-bridge/` holds `config.local.example.json` and the two `.skill` files, and
  `share/doc/bimmer-bridge/` holds `LICENSE`, `NOTICE.md` and `README.md`.

Below, `<prefix>` is `$(brew --prefix)/opt/bimmer-bridge` for Homebrew, the unpacked folder for a
tarball, and the folder you staged into from source. The OBD reader's parts (`obd_*`,
`bimmer-bridge-obdlog`, the LE helper), the car log (`car_log_*`) and `ediabas_drain_read` come
with every way from release 0.17.0.

### With Homebrew

**From release 0.16.0.** The formula is `Formula/bimmer-bridge.rb` in this repository, which is
its own tap, tapped by its URL:

```sh
brew tap ryun1/bimmer-bridge https://github.com/Ryun1/bimmer-bridge
brew install bimmer-bridge
```

The formula on `main` names one release's source archive and its SHA-256, which one commit sets
together after that release is published. Until that commit, `brew install` installs the release
before it.

The formula builds from the release's source archive with its own pinned Zig 0.16.0 (not
Homebrew's `zig`), runs the cable layer's and the engine's tests first (it installs nothing if
one fails), and depends on Homebrew's `node`. It installs:

| Path (under `$(brew --prefix)`) | What |
|---|---|
| `bin/bimmer-bridge-mcp` | the launcher Claude starts: it sets `EDIABASD_PATH` to the `ediabasd` beside it and `EDIABAS_LOCAL_CONFIG` to `bridge.json` (below) when they are unset, then runs the server with Homebrew's `node` by its path |
| `bin/ediabasd`, `bin/kline` | the engine, and the cable CLI (`kline probe`) |
| `bin/bimmer-bridge-obdlog` | from release 0.17.0: the Bluetooth OBD logger's CLI (`health`, `read`, `dtcs`, `start`, `status`, `stop`, `list`, `summary`), with the same settings handling as `bimmer-bridge-mcp`; it needs `obdReader` in `bridge.json` ([tools.md](tools.md#obd-bluetooth-reader)) |
| `bin/bimmer-bridge-setup` | from the next release: [the first-run setup](#first-run-setup) and the install check |
| `share/bimmer-bridge/` | `config.local.example.json` (every key of the bridge's settings) and `skills/*.skill` |

`brew info bimmer-bridge` prints the same next steps as below (the formula's caveats). The
formula also builds on Linux; the Linux words above hold for it. On macOS the formula also builds
the OBD reader's Bluetooth LE helper, into the formula's own folder as
`$(brew --prefix bimmer-bridge)/libexec/bimmer-bridge/obd-ble` (not linked into `bin/`; the
launchers set `OBD_BLE_PATH` to it, by its versioned path in Homebrew's Cellar), from release
0.17.0; an install from an older release has no LE reader kind.

### From a release tarball (Linux)

**From release 0.16.0.** A release carries `bimmer-bridge-<version>-linux-x86_64.tar.gz`
and `bimmer-bridge-<version>-linux-aarch64.tar.gz`, with `SHA256SUMS` beside them. The Linux words
above hold for both: neither has been on a cable.

```sh
sha256sum -c --ignore-missing SHA256SUMS
tar -xzf bimmer-bridge-<version>-linux-<arch>.tar.gz
```

The folder it makes, `bimmer-bridge-<version>-linux-<arch>/`, can live anywhere: its
`bin/bimmer-bridge-mcp` finds the folder from its own path (through symlinks too) and runs the
`node` on `PATH`. It holds `bin/` (`bimmer-bridge-mcp`, `ediabasd`, `kline`,
`bimmer-bridge-obdlog`, and from the next release `bimmer-bridge-setup`), `libexec/` (the server, its runtime packages and the policy files) and
`share/` (as above). `SHA256SUMS` checks
that a download is intact, not who made it. The `PATH` Claude starts the launcher with can be
shorter than your shell's, so a `node` that only your shell profile adds (nvm's, for one) may not
be found: the launcher then exits 127 saying what to install. Use a Node 24 in a system folder
such as `/usr/local/bin`, or set `PATH` in the registration (`claude mcp add -e PATH=…`).

### From source

You need git, Node 24 (as CI uses), Zig 0.16.0 exactly
(`zig version`; a newer Homebrew `zig` is refused by the scripts below, and
[ziglang.org](https://ziglang.org/download/) keeps 0.16.0), on a Mac the Xcode Command Line
Tools (`xcode-select --install`, for the OBD reader's Swift helper), and `zip` and `unzip` (the
skills step packs the `.skill` files with `zip`, and [the skills](#the-skills) are unpacked with
`unzip`; a minimal Linux may lack both).

```sh
git clone https://github.com/Ryun1/bimmer-bridge && cd bimmer-bridge
scripts/update-mac.sh --no-pull
skills/install.sh --no-link
scripts/stage-install.sh --prefix <prefix> --node "$(command -v node)"
```

`scripts/update-mac.sh` builds the cable layer (`kline/`), then the engine (`ediabasd/`), each with
`zig build -Doptimize=ReleaseSafe`, which runs its tests first and installs nothing if one fails
(`Built: <repo>/ediabasd/zig-out/bin/ediabasd`). It then pins the engine it built
([the engine pin](#the-engine-pin)): `Pinned: <path> (sha256 <first 12 digits>)`. On a Mac it
then builds and checks the OBD reader's Bluetooth LE helper
(`Built: <repo>/obd-ble/out/obd-ble`); without the Xcode Command Line Tools it stops before
building anything, and says to install them. Last it installs, typechecks, tests and builds the
MCP server (`Built: <repo>/server/dist/index.js`) and prints the
engine's and the server's versions, which must be the same. On a first install the engine's
config does not exist yet ([next section](#the-engines-config)), so the engine's version reads
`unknown (health: …)` until it does; that is expected. It never edits a config. The tests
that need the git submodule `third_party/ediabaslib` skip without it; nothing else needs it.

`skills/install.sh --no-link` builds the two `.skill` files into `skills/dist/` (without them
`scripts/stage-install.sh` stages no skills and says so on stderr). Last,
`scripts/stage-install.sh` copies what was built into `<prefix>`, the same layout as a tarball: give
it an absolute folder that does not exist yet, or an empty one (for example
`"$HOME/.local/opt/bimmer-bridge"`). It builds nothing and prints `Staged <version> in <prefix>`.
`--node` writes into the launcher the absolute path of the `node` it runs, since Claude starts the
launcher with a short `PATH`; `command -v node` prints the one on your `PATH`. Pick a `node` that
stays where it is: one inside an nvm version folder breaks when that version is removed, so give
another node's absolute path in that case. From here on a source install is used as a tarball
is: the launcher `<prefix>/bin/bimmer-bridge-mcp`, settings in `bridge.json`, and its engine is
a copy, so `bridge_health` says `Engine pin: not pinned` ([the engine pin](#the-engine-pin)). On
a Mac the helper is staged as `<prefix>/libexec/bimmer-bridge/obd-ble`, out of `bin/` on
purpose, and the launchers set `OBD_BLE_PATH` to it unless it is already set.

If you already ran the checkout's own server, or `scripts/stage-install.sh` refuses with "a stale
build", see [Coming from an older checkout](#coming-from-an-older-checkout).

To run the checkout's own server without staging (when working on the bridge), see
[development.md](development.md#running-the-bridge-from-a-checkout).

## First-run setup

**From the next release** (0.18.0 does not have it: write [the engine's config](#the-engines-config)
by hand). In a terminal:

```sh
<prefix>/bin/bimmer-bridge-setup
```

With Homebrew also plain `bimmer-bridge-setup`; in a checkout `node server/dist/setup.js`. It asks for
your SGBD folder and for a folder for the engine's latch and audit log, writes
[the engine's config](#the-engines-config), checks the install, and prints the lines that register it with Claude
and install the skills. A folder can be dragged into the terminal. `--ecu PATH` and `--state PATH`
answer the two questions beforehand.

- **It changes nothing that is there.** With a config in place it writes nothing: it says which folder
  differs from the one you gave, and goes on to the checks. It registers nothing with Claude.
- **It looks inside the SGBD folder.** `ediabasd health` accepts any folder that exists, so naming
  `EDIABAS` in place of `EDIABAS/Ecu` would show only at the first read. Setup counts the `.prg` and
  `.grp` files, and offers the `Ecu` folder inside.
- **The cable is not opened and nothing is sent**, so it can be run with the cable in the car.

`bimmer-bridge-setup --check` only checks: it asks nothing and changes nothing, but for the line the
engine adds to its audit log, as for every request. Each line starts with
`ok`, `note` or `FAIL`, and a `FAIL` says what to do. A cable that is not there is a `note`. The exit
code is 0 when nothing failed, 1 when something did (or a config there differs from what you asked
for), and 2 for a wrong option.

## The engine's config

[The first-run setup](#first-run-setup) writes this file for you. By hand: `ediabasd` needs a config file before its first read. Its default place is
`~/.config/bimmer-bridge/config.json` (`$XDG_CONFIG_HOME/bimmer-bridge/config.json` when
`XDG_CONFIG_HOME` is an absolute path); `ediabasdConfig` in the bridge's settings names another.
It is strict JSON: a comment or a trailing comma stops the engine, with a message that says so.

```json
{
  "ecuPath": "/Users/<you>/ediabas/Ecu",
  "stateDir": "/Users/<you>/.local/state/bimmer-bridge"
}
```

| Key | What |
|---|---|
| `ecuPath` | required: the folder holding your `.prg` and `.grp` files, an absolute path |
| `stateDir` | the folder for the engine's latch (`latch.json`), audit log (`audit.log`) and group variants (`variants.json`), an absolute path. The engine runs without it (it then uses `$XDG_STATE_HOME/bimmer-bridge`, else `~/.local/state/bimmer-bridge`), but every tool that sends jobs refuses with `config_error` naming the line to add: a run from a terminal with other settings would keep another latch for the same cable |
| `port` | the cable's device (`/dev/cu.usbserial-…` on a Mac, `/dev/ttyUSB…` on Linux); optional when exactly one FTDI cable is plugged in |
| `latencyMs` | the FTDI latency timer set at open: `1` (the default) or `16` |
| `jobTimeoutSeconds`, `maxJobTimeoutSeconds` | a job's time limit, default 30 s, and the most a call may ask for, default 60 (1 to 60) |
| `reviewedJobs` | jobs the owner approved one by one ([safety.md](safety.md#approving-one-job)); none by default |
| `traceDir`, `recordDir` | optional folders for EDIABAS-style job traces and for recordings of every byte on the cable. Both hold the VIN; `bridge_logs_read` reads them |

Check it without the cable in the car: `<prefix>/bin/ediabasd health` (with Homebrew also plain
`ediabasd health`; in a checkout `ediabasd/zig-out/bin/ediabasd health`; `--config PATH` for
another file). It prints one JSON object: `ecuPath` your folder,
`stateDirFrom` `config`, `gate.matches` true. A config error is printed instead, with exit code 78.

## The cable

**The switch.** A K+DCAN cable has a switch between K-line and D-CAN. Set it to **K-line**: the
engine speaks BMW-FAST and KWP2000\* on the K-line, and D-CAN (concept `0x0110`) answers
`IFH-0014`.

**`kline probe`, at a desk, never in the car.** `probe` toggles DTR and holds a 25 ms break on
the K-line, which is how a wake-up starts, so run it only with the cable unplugged from the car.
`<prefix>/bin/kline list` (with Homebrew also plain `kline list`; in a checkout
`kline/zig-out/bin/kline list`) prints the cables it sees and sends nothing;
`<prefix>/bin/kline probe <device>` opens one and prints one `ok` or
`FAIL` line per check (identity `0403:6001`, the lock, three line settings, latency, DTR, DSR and
the break) and exits 0 only when identity, lock and the line settings pass
([kline/README.md](../kline/README.md#kline-probe-device)). On a Mac a cable passed through to a
UTM virtual machine is not on the Mac. Before you take it back from the VM, make sure nothing in
the VM is flashing or coding with it (WinKFP, NCS Expert, any progress bar): if something is, or
you are not sure, leave the cable and the VM alone until it has finished, since interrupting a
flash can leave a module unusable. Then untick the cable in UTM's USB menu. What `probe` drives on
the line: [safety.md](safety.md#what-is-outside-these-layers).

## Register the MCP server

The command Claude runs is the launcher, `<prefix>/bin/bimmer-bridge-mcp`, the same for all three
ways (an absolute path; with Homebrew, `"$(brew --prefix)/opt/bimmer-bridge/bin/bimmer-bridge-mcp"`).

**Claude Code** (all projects):

```sh
claude mcp add --scope user bimmer-bridge -- <prefix>/bin/bimmer-bridge-mcp
```

**Claude desktop app (macOS):** quit the app, then add a `bimmer-bridge` entry under `mcpServers`
in `~/Library/Application Support/Claude/claude_desktop_config.json`, keeping every other key as
it is (create `mcpServers` if it is not there). The path must be absolute, written out (no `~`,
no `$(…)`):

```json
{
  "mcpServers": {
    "bimmer-bridge": { "command": "<prefix>/bin/bimmer-bridge-mcp" }
  }
}
```

Start the app again.

### Watching the VM (optional)

If you also drive BMW Standard Tools (INPA, Tool32, NCS Expert) by hand in a Windows VM in UTM,
a second, small MCP server, `bimmer-vm-watch`, lets Claude look at it: a screenshot, the open
windows, the VM's log and trace files (the `vm_*` tools). It has no job, no policy and no cable,
it talks only to a small agent installed in the VM, and it is not part of a release: it is built
from a checkout. Setup: [watch/server/README.md](../watch/server/README.md) (the server) and
[watch/agent/README.md](../watch/agent/README.md) (the agent in the VM). The cable cannot be in the VM
and on the Mac at once: give it to the VM only while a BMW tool there uses it, and take it back
only as [The cable](#the-cable) says.

## The skills

Two skills come with the bridge: `bimmer-bridge` (how to read the car with these tools) and
`bmw-standard-tools` (driving INPA, Tool32 and NCS Expert by hand in the VM, with `bimmer-vm-watch`).

The files are `<prefix>/share/bimmer-bridge/skills/bimmer-bridge.skill` and
`bmw-standard-tools.skill` (with Homebrew,
`$(brew --prefix)/opt/bimmer-bridge/share/bimmer-bridge/skills/`). A `.skill` file is a zip whose
top folder is the skill's name.

- **Claude desktop app and cloud sessions:** upload each `.skill` file on claude.ai (Plugins,
  then Add).
- **Claude Code:** unpack each into your skills folder:

  ```sh
  mkdir -p ~/.claude/skills
  unzip -o <prefix>/share/bimmer-bridge/skills/bimmer-bridge.skill -d ~/.claude/skills
  unzip -o <prefix>/share/bimmer-bridge/skills/bmw-standard-tools.skill -d ~/.claude/skills
  ```

  `-o` replaces the files of an earlier unpack; run it again after an update. When working in a
  checkout, `skills/install.sh` links each skill folder into `~/.claude/skills/` instead, so edits
  in the repo take effect at once (it refuses, and leaves alone, anything already there under the
  same name that is not its own link).

Optional: if you keep a car-specific skill of your own (one that interprets fault codes and keeps
a fault log), [skills/bmw-e61-skill-addition.md](../skills/bmw-e61-skill-addition.md) is a short
section to paste into it by hand so that it hands over to this bridge.

## First check

Start a new Claude Code session (in Claude Code, `/mcp` shows whether `bimmer-bridge` is
connected) or a new chat in the desktop app, with the cable plugged into this machine and not
into the car. Ask "is the bridge up?". Claude should call `bridge_health` and report, after every
install or update and before every session at the car:

- `MCP server <version>, started <time>; backend: native`;
- `Engine: ediabasd-zig <version>, libkline …`, the same version as the server's (otherwise
  `WARNING: the engine is … but this Mac server is …`);
- the `Engine pin:` line ([the engine pin](#the-engine-pin)): `Engine pin: not pinned (…)` for an
  installed or staged bridge; `Engine pin: matches (commit …, pinned …)` for the checkout's own
  server, with the commit you meant to install.
  `WARNING: engine pin: the next start of the engine is refused: …` means the binary changed
  after it was pinned (another `zig build` in `ediabasd/`): run `scripts/update-mac.sh` again
  and restart Claude;
- `Ecu folder:` the folder with the car's SGBD files;
- `cable: free (<port>, …)`: on a fresh engine
  `cable: free (<port>, latency not applied yet (no session since the engine started))`, and
  `latency 1ms` after its first session;
- `Frame gate: rule v2, list <12 hex digits>; Mac list <the same 12 hex digits>.`;
- `Job policy: engine version N (sha256 …); Mac version N (sha256 …).`, the same on both sides;
- **no `WARNING` line at all.** A `WARNING` says what to fix before any read.

If it answers an error instead (`[config_error]`, `[engine_unavailable]`), the message says what
to do; [Troubleshooting](#troubleshooting) has the common cases.

## The bridge's settings

<a id="optional-keys-in-configlocaljson-0120-to-0150"></a>

All optional. The checkout's own server ([development.md](development.md#running-the-bridge-from-a-checkout))
reads `config.local.json` at the repo root; the launcher of every install (a staged source install
included) points the server at `bridge.json` in the engine's config folder
(`~/.config/bimmer-bridge/bridge.json`, or under `$XDG_CONFIG_HOME/bimmer-bridge/`), through
`EDIABAS_LOCAL_CONFIG`, so an upgrade never replaces it. `EDIABAS_LOCAL_CONFIG` set by hand must be
an absolute path: a relative one is a `config_error`, and no file is read. A missing file means
every setting has its default. The file is one JSON object; keys starting with `_` are comments.
A mistyped value gives a start-up warning naming the key and is ignored, and every other key
still loads; an unknown or retired key, or a file that is not valid JSON, gives one too. Start-up
warnings go only to the server's stderr, as lines starting `[bimmer-bridge] warning:`: for the
desktop app that is `~/Library/Logs/Claude/mcp-server-bimmer-bridge.log`. With no settings file
the server says there where it looks for one. Restart Claude after editing. `config.local.example.json` (in an install,
`share/bimmer-bridge/config.local.example.json`) shows each key.

| Key | What it does |
|---|---|
| `ediabasdPath`, `ediabasdConfig` | the engine to start and its config file, each absolute or `~/…`. The defaults are the launcher's `ediabasd` (an install) or this checkout's `ediabasd/zig-out/bin/ediabasd` (the checkout's own server), and the engine's own default config path. `EDIABASD_PATH` wins over `ediabasdPath`, and the launcher always sets `EDIABASD_PATH` (to its own `ediabasd`) unless it is already set, so under the launcher `ediabasdPath` takes no effect: set `EDIABASD_PATH` in the registration instead. A relative path is a `config_error` and no engine is started |
| `odometerOffsets` | `{ "<SGBD>": { "km": n, "note"?: "…" } }`: module minus dash, in km (the module reads this much higher than the dash; negative allowed), e.g. after a cluster swap; mileage prints the dash scale first with the module's own beside it. `km: 0` declares the module dash-scale: its stamps print `dash scale (config.local.json)` |
| `battery` | `warnBelowVolts` (10 to 14): reads that carry the battery voltage start with a WARNING below it; `ignitionOnAmps` (0.1 to 100): the assumed current draw with the ignition on, used only for the Ah estimate on the car-session line; `sweepStopBelowVolts` (10 to 14): `ediabas_sweep` and `ediabas_census` stop below this `N62_TUE` `STAT_UBATT_IBS_WERT`, and refuse to run without it |
| `voltageSources` | up to 16 `{ "ecu", "job" }`: extra voltage readings `ediabas_vehicle_status` runs; an entry the job policy refuses makes that tool refuse until it is fixed |
| `expectedSilent` | up to 20 `{ "ecu", "reason" }`: an `IFH-0009` from a listed module prints as expected, with the reason |
| `pinNotes` | `{ "ECU:JOB": "note" }` (note 1 to 120 characters, at most 50): shown beside that approved job in `bridge_health` |
| `expectedModules` | `{ "always": [SGBD names], "byOption": { "<3-character option code>": [names] }, "note"?: "…" }`: the modules the car should have, for `ediabas_sweep`, `ediabas_census` and `ediabas_module_check`; `byOption` entries count when the option is in the vehicle order. At most 80 names and 100 option codes; the owner fills it, the bridge never guesses a mapping |
| `vehicleOrder` | `{ "file": "~/car/fa.trc", "ecu": "CAS" }`, either key alone or both. **`ecu`** (an SGBD name of 1 to 64 letters, digits or `_`): the module the vehicle order is read from. A `C_FA_LESEN` read on it (`ediabas_job`, `ediabas_jobs`, or the first job of a fresh `ediabas_sweep` or `ediabas_census`, sent only after the health check and in a car session) is decoded by BMW's offline `FA_STREAM2STRUCT` on this machine and the decoded order kept in `<data dir>/vehicle-order.json` (mode 0600, never the raw stream); the answer says `Vehicle order stored: …` or why not. That order is used before the copy, and only while `ecu` is set. With `ecu` set, every fresh sweep and census sends `C_FA_LESEN` first, once per car session. **`file`** (absolute or `~/…`): a copy of NCS Expert's `fa.trc` (Windows-1252 text, as NCS Expert writes it), used when no order read from the car gives one. It does not change when the car is recoded: copy it again after a recode. Without either key only the `always` modules are expected |
| `moduleLabels` | `{ "<SGBD>": "label" }` (1 to 120 characters, at most 80): printed beside that module's ident in `ediabas_census` and in a sweep's census (`census: true`); never compared with the ident |
| `optionChecks` | up to 20 `{ "code": "<3 letters or digits>", "label": "…" }`: `ediabas_module_check` says whether each is in the vehicle order. "Not in the vehicle order" means not ordered, not "not fitted"; the bridge never maps codes to meanings |
| `preflight` | `"enforce"` (the default) or `"warn"`: with `warn`, a job the pre-flight finds would latch the bridge runs after `WARNING: pre-flight: <detail>` instead of being refused (`job_would_latch`). Only for a false positive at the car; set it back afterwards ([safety.md](safety.md#the-pre-flight-telegram-check)) |
| `preflightExceptions` | up to 50 `{ "job": "ECU:JOB", "reason": "…" }`: that job runs although the pre-flight would block it, after a `WARNING` line naming the reason. For one confirmed false alarm; none by default |
| `trend` | `{ "codes": [ { "ecu", "code" (hex), "info"?: true, "label" (1 to 20 characters) } ] }`, at most 8: one `ediabas_trend` column per code |
| `capturesDir` | where `ediabas_session_report` and `ediabas_trend` save (absolute or `~/…`); default `<data dir>/captures` |
| `backend` | only `"native"` is accepted. `"vm"` is refused ([below](#if-you-used-the-vm-backend)) |
| `obdReader` | the Bluetooth OBD reader for the `obd_*` tools: `{"kind": "spp", "path": "/dev/cu.<reader>"}` (its serial port, once paired) or, on macOS, `{"kind": "ble", "name": "VEEPEAK"}` (Bluetooth LE through the `obd-ble` helper, not yet run against the reader); optional `protocol`, and `service` for `ble`. Without it there are no `obd_*` tools ([obd.md](obd.md#settings)) |
| `vmName`, `vmMac`, `agentPort` | read only by `bimmer-vm-watch` and `watch/deploy/serve.py`; this server passes over them |

Not a key: `ediabas_trend`'s hand-kept rows go in `<data dir>/trend-seed.json`, a JSON list of
`{ "date": "YYYY-MM-DD", "dashMi"?, "soc"?, "restingV"?, "ibsV"?, "note"?, "source": "…" }`, and
`ediabas_fault_history`'s in `<data dir>/fault-history-seed.json`.

**Where the server keeps its files.** The data directory (`<data dir>`: the stored car sessions, the
sweep and census state, captures, the pre-flight cache, the stored vehicle order, the car log
`car-log.json`, the OBD reader's session files in `obd-logs/` and its recorder's socket, lock and
log in `obd/`) is
`~/Library/Application Support/ediabas-bridge/` on a Mac and `$XDG_DATA_HOME/ediabas-bridge/`
(else `~/.local/share/ediabas-bridge/`) on Linux; `EDIABAS_DATA_DIR` moves it. A `last-reads.json`
there is left over from 0.17.0 and earlier and is not used. The server's audit
log is `~/Library/Logs/ediabas-bridge/audit.log` on a Mac and `$XDG_STATE_HOME/ediabas-bridge/audit.log`
(else `~/.local/state/ediabas-bridge/audit.log`) on Linux; `EDIABAS_AUDIT_LOG` moves it. The
folders keep the project's old name so that existing installs carry over. With a `HOME` that is
empty or not an absolute path the server does not start (one `fatal:` line on stderr, nothing
written) unless every path it would derive from `HOME` is set absolutely.

## Updating

- **Homebrew:** `brew upgrade bimmer-bridge`.
- **Tarball:** unpack the new one beside the old, point the registration at its launcher, and
  remove the old folder.
- **Source:** in the checkout, `scripts/update-mac.sh`, then `skills/install.sh --no-link`, then
  remove the old `<prefix>` and run the same `scripts/stage-install.sh` line as at install
  (`scripts/stage-install.sh` refuses a folder that is not empty).

Stop a running OBD log first (`obd_log_stop`): the recorder goes on with the old version until its
log has ended, and after an update that changed it a restarted Claude cannot stop it.

`scripts/update-mac.sh` pulls (it refuses on a tree with uncommitted changes; `--no-pull` skips
the pull; when the pull brought something, the script it brought does the rest), builds and pins
the engine, then builds the server, last on purpose, so a failed engine build never leaves a new
server beside an old engine. The server's packages are installed in `server/.npm-update/` and
swapped in when they are complete. If a later step fails, `server/node_modules` and `server/dist`
are both put back as they were, so the old server can still start; after a kill that leaves no time
for that, the next run does it first. Only one update runs at a time: a second one stops at once,
changes nothing and names the first one's process. The lock is `.update-mac.lock` at the repo root; the
next run takes over a killed run's by itself, and the message says what to delete when it cannot.
`--no-engine` skips the engine (and on a Mac the LE helper) and leaves the pin as it is; `--engine-only` builds only the engine (and
the helper); the two together are a usage error. With no `zig`, or one that is not 0.16.0, it
stops before building anything. Coming from a checkout whose own server you ran, see
[Coming from an older checkout](#coming-from-an-older-checkout).

Then **restart Claude** so it starts the new server: quit the desktop app with Cmd+Q and open it
again, and start a new Claude Code session. A server that was not restarted keeps the old code,
and `bridge_health` says so (`WARNING: this Mac server is running …, but the server files on disk
are …`). The engine's version must be the server's: `bridge_health` warns when it is not.
Re-upload a changed skill on claude.ai with **Upload new version** in its menu (Plugins), using
the new `.skill` file; do not upload a `SKILL.md` on its own, which drops its references. Your
settings and the engine's config are outside the install and are never replaced.

### The engine pin

An installed or staged bridge (Homebrew, tarball, or a source install staged into `<prefix>`)
runs a copy of the engine, which is never pinned: `bridge_health` shows
`Engine pin: not pinned (<path> is not the checkout's build)`, and there is nothing to do. The
pin matters only when Claude runs a checkout's own server.

In a source checkout, `scripts/update-mac.sh` pins the engine it built: it writes `engine-pin.json`
at the repo root (git-ignored, mode 0600) with the real path of `ediabasd/zig-out/bin/ediabasd`,
its SHA-256 and the commit it was built from (`-dirty` when the tree had changes). Before each
start of the engine the server checks that binary against it: a pinned binary that hashes
differently, or the checkout's build with no pin for it, is refused with `engine_unavailable` and
nothing starts. So any other `zig build` in `ediabasd/` (a test build, a branch you checked out)
makes the bridge refuse until you run `scripts/update-mac.sh` again and restart Claude.
`bridge_health` shows `Engine pin: matches (commit …, pinned …)` when Claude runs the checkout's
own server ([development.md](development.md#running-the-bridge-from-a-checkout)). Only a checkout's build is
pinned: an engine at any other path runs unpinned.

## The latch and `ediabasd unlatch`

When the engine's frame gate refuses a telegram (a write, an actuation, or any request the
telegram rule does not allow), or this machine's own check of what the engine says it sent finds
one, or a job request is lost so that what reached the car is unknown, the bridge **latches**:
every later job is refused with `frame_refused` until the owner clears it. The file tools
(`ediabas_list_ecus`, `ediabas_describe`, `ediabas_fault_text`, `ediabas_find_jobs`) still answer.
`bridge_health` shows `WARNING: LATCHED at <time>: …` with what was refused and the exact command
to clear it, with the server's own `ediabasd` and `--config`, in this form:

```sh
<the ediabasd bridge_health names> --config <the engine's config> unlatch
```

Run it yourself, in a terminal, at the desk, after you have read what was refused; never let
Claude run it. It prints `ediabasd: removed <path>`. `ediabasd: not latched (<path>)` means it
looked in another state folder than the engine's: use the command `bridge_health` prints. Whether
a refused telegram should ever be allowed is a reviewed change to `policy/telegrams.json`, never a
quick fix. When the server could not write its latch to disk it holds it in memory and
`bridge_health` says so; it then lasts until the server restarts.

## Uninstalling

- **Homebrew:** `brew uninstall bimmer-bridge` (and `brew untap ryun1/bimmer-bridge`).
- **Tarball:** remove the folder.
- **Source:** remove `<prefix>` and the checkout.

Then:

```sh
claude mcp remove --scope user bimmer-bridge     # Claude Code
rm -r ~/.claude/skills/bimmer-bridge ~/.claude/skills/bmw-standard-tools   # the unpacked skills, or a checkout's links
```

For the desktop app, delete the `bimmer-bridge` entry from `mcpServers` in
`~/Library/Application Support/Claude/claude_desktop_config.json` and restart the app. Remove the
uploaded skills on claude.ai if you uploaded them. Your own files stay until you remove them: the
engine's config and `bridge.json` (`~/.config/bimmer-bridge/`), the engine's state folder
(`stateDir`), the server's data directory and audit log (above), and any `traceDir` or
`recordDir`, which hold the VIN.

## Troubleshooting

Start with `<prefix>/bin/bimmer-bridge-setup --check` (from the next release): it checks the settings,
the engine, its config, the SGBD folder and the cable, and changes nothing. When you report a problem,
include what it prints. It holds the paths of your folders, and no VIN.

Tool errors carry a code (in **bold** below) and a message that already says what to do. Every
code is listed in [tools.md](tools.md#errors).

| Symptom | Cause | Fix |
|---|---|---|
| `bimmer-bridge` is not connected (`/mcp`), or the desktop app shows the server failed | the launcher's `node` is missing, the path in the registration is wrong, or the server stopped at start-up | Read the server's stderr: in the desktop app `~/Library/Logs/Claude/mcp-server-bimmer-bridge.log`. A `fatal:` line says what to fix |
| **engine_unavailable**, its last line on stderr `config: cannot read … create config.json with at least "ecuPath"` | the engine's config does not exist yet | [The engine's config](#the-engines-config), then ask again |
| **engine_unavailable** with any other `config:` line | the engine's config is not valid (strict JSON, the keys above) | Fix what the line names; `ediabasd health` shows the same message |
| **engine_unavailable**: "… is not the build scripts/update-mac.sh pinned" or "… there is no pin for it" | a checkout's engine was rebuilt outside `scripts/update-mac.sh` | `scripts/update-mac.sh`, then restart Claude ([the engine pin](#the-engine-pin)) |
| **config_error** naming `stateDir` | the engine's config has no `stateDir` | Add the line the message gives, then restart Claude |
| **config_error** naming a setting that asks for the VM, "… which was removed after 0.15.0" | a setting left from the VM | [the last section](#if-you-used-the-vm-backend) |
| **policy_mismatch** or **gate_mismatch** | the engine and the server were built from different `policy/` files | Update so both come from one build ([Updating](#updating)), then restart Claude |
| `bridge_health`: `cable: absent` / **cable_not_found** | the cable is not plugged into this machine, or a UTM virtual machine has it | Plug it in. If the VM has it, take it back only as [The cable](#the-cable) says: nothing in the VM may be flashing or coding with it |
| **cable_in_use**, or `WARNING: <name> (pid <n>) has the cable open` | another program holds the cable: another `ediabasd`, a `kline` command, a terminal, another Claude session | Close it, then ask once more. Do not retry in a loop |
| **cable_permission** | Linux: no udev rule or group for the cable | [On Linux](#what-you-need) |
| **cable_unsupported** | the adapter is not an FTDI FT232R | Only that cable is supported |
| **ediabas_error** `IFH-0003`, or 13 | no valid echo came back from the cable: its switch, the ignition, or the plug at either end. The first read after the cable is plugged in can fail this way with everything in order, also when `ediabas_vehicle_status` ran first | Check the switch is on K-line, the ignition is on and the cable is seated; the request may have reached the car, so do not repeat it without deciding to |
| **ediabas_error** `IFH-0009` | the ECU did not answer: ignition off, module not fitted or asleep, or the SGBD does not match it | Check `ediabas_vehicle_status`, then decide before trying again |
| **frame_refused** | the bridge is latched | [The latch](#the-latch-and-ediabasd-unlatch). Never retry |
| **job_not_allowed**, **job_would_latch** | the job policy or the pre-flight refused the job | By design: the bridge only reads. Writes are done by hand in INPA or NCS Expert |
| **job_needs_review** | the job's description does not show it only reads | The owner decides ([safety.md](safety.md#approving-one-job)); never make it routine |
| **ediabas_busy** | another call was still running | Wait for its answer, then ask once more |
| A setting seems to have no effect, or there are no `obd_*` tools with `obdReader` set | the server did not read the file you edited, it refused the value with a start-up warning, or Claude was not restarted | Read the server's stderr ([the settings](#the-bridges-settings) say where): a `warning:` line names the file and the key. Fix it and restart Claude |
| A tool you expect is not offered, after an update | Claude is still running the old server | Quit and reopen the desktop app; start a new Claude Code session |

### Logs and audit files

| File | What |
|---|---|
| `~/Library/Logs/ediabas-bridge/audit.log` (Linux: `$XDG_STATE_HOME/ediabas-bridge/audit.log`, else `~/.local/state/ediabas-bridge/audit.log`) | the server's: one line per tool call (tool, outcome, duration, ECU and job, and the frames the second check saw) |
| `<stateDir>/audit.log` | the engine's: one line per request |
| `<stateDir>/latch.json` | the latch, while the bridge is latched |
| `traceDir`, `recordDir` | job traces and cable recordings, when the engine's config names them (they hold the VIN) |
| `~/Library/Logs/Claude/mcp-server-bimmer-bridge.log` | the server's stderr when the desktop app runs it |

`bridge_logs_list` and `bridge_logs_read` read the engine's files from Claude. What each audit
line holds: [architecture.md](architecture.md#logs-and-audit).

## Coming from an older checkout

**Your settings.** If you ran the checkout's own server, your settings are in the checkout's
`config.local.json`, which an install never reads: copy it to `bridge.json` in the engine's config
folder (`~/.config/bimmer-bridge/bridge.json`, or under `$XDG_CONFIG_HOME/bimmer-bridge/` when that
is an absolute path), as it is (the two files have the same keys and format), or the install starts
with every setting at its default.

**The old `mac-mcp/` folder.** A checkout from before the MCP server moved from `mac-mcp/` to
`server/` keeps a git-ignored `mac-mcp/` folder (its old build); `scripts/update-mac.sh` then ends
with a note saying so. Delete that folder, and change a Claude Desktop config or `claude mcp`
registration that names `<repo>/mac-mcp/dist/index.js` to name `<repo>/server/dist/index.js`.

**A stale build.** `scripts/update-mac.sh` builds `server/dist` afresh, but `npm run build` on its
own never clears it, so the build of a source file that was later removed stays there, and
`scripts/stage-install.sh` then refuses with "server/dist holds files that are not the build of a
source under server/src (a stale build: delete server/dist and build again)". Run
`scripts/update-mac.sh --no-pull` in the checkout, then stage again.

## If you used the VM backend

Release 0.15.0 was the last whose bridge could send the `ediabas_*` tools to EDIABAS in the
Windows VM (the VM backend); it was removed after it. The bridge now reads the car only through
the cable on the machine it runs on, and a setting that still asks for the VM is refused, never
quietly sent to the cable instead: every `ediabas_*` tool and `bridge_health` answer `config_error`
until it is gone. Delete:

- `"backend": "vm"` from `config.local.json` (or `bridge.json`), and `EDIABAS_BACKEND=vm` from
  the server's environment (a `-e` on `claude mcp add`, or `env` in the desktop app's config);
- `EDIABAS_AGENT_URL` from the server's environment, or name `"backend": "native"` beside it.

`vmName`, `vmMac` and `agentPort`, and the variables `EDIABAS_AGENT_PORT`, `EDIABAS_AGENT_TOKEN`,
`EDIABAS_VM_NAME` and `EDIABAS_VM_MAC`, may stay: they are `bimmer-vm-watch`'s, and this server
passes over them. Nothing here touches the VM: the agent installed there, EDIABAS, INPA, Tool32,
NCS Expert and the rest of BMW Standard Tools are as you left them, and you can still use them by
hand (with `bimmer-vm-watch` if you like). To keep using the VM backend itself, install release
v0.15.0.

The bridge now needs, on this machine, what the VM had: the engine's config with your Ecu folder
([The engine's config](#the-engines-config)) and the cable plugged in here
([The cable](#the-cable)).

<a id="upgrading-to-060"></a><a id="upgrading-to-050"></a>The notes on updating an agent of
0.4.x or 0.5.x, and the VM agent's own setup as it was, are in release v0.15.0's `docs/install.md`.
The watch agent's setup now is [watch/agent/README.md](../watch/agent/README.md).
