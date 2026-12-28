# First-run setup: `bimmer-bridge-setup`

Status: designed 2026-12-28, approved by Ryan the same day. Issue: #168, part of the 1.0 plan (#223).

## Why

After an install, a new user writes the engine's config by hand, runs the checks, registers the launcher and
installs the skills, each from its own part of `docs/install.md`. The second person's install (#221) should not
depend on hand-written JSON.

One gap found at the desk: **`ediabasd health` accepts any folder that exists as `ecuPath`**, an empty one too
(tried 2026-12-28, 0.18.0). Someone who names `EDIABAS` instead of `EDIABAS/Ecu` gets a clean check, and finds out in
Claude. So setup looks inside the folder.

## Approaches

| | For | Against |
|---|---|---|
| **A. TypeScript in `server/`, its own launcher (picked)** | the settings loader and the engine checks of the server are reused, so `--check` and `bridge_health` cannot disagree; tested with vitest | needs Node, which the server needs anyway |
| B. A shell script | no Node | writes JSON badly, and copies the checks |
| C. `ediabasd setup` in Zig | one binary | the engine would write files, and it does not see the server's settings |

## The command

`bimmer-bridge-setup [--ecu PATH] [--state PATH] [--check] [--help]`

**Setup** (no `--check`):

1. The config file is the one the engine will read: `ediabasdConfig` in the bridge's settings, else the default
   (`$XDG_CONFIG_HOME` or `~/.config`, `bimmer-bridge/config.json`).
2. The SGBD folder: `--ecu`, else asked. `~` is expanded and the path made absolute. It must hold `.prg` or `.grp`
   files, in any letter case. When it holds none but has an `Ecu` subfolder that does, that one is offered (asked at a
   terminal; with `--ecu` it is named in the error, not taken).
3. The state folder: `--state`, else asked, with `$XDG_STATE_HOME/bimmer-bridge` or `~/.local/state/bimmer-bridge`
   offered. It is made if it is missing, for the user only (mode 700).
4. **No config there:** the new one is checked first, written beside the final name and passed to
   `ediabasd health --config`, then put in place without ever replacing a file. If the check fails, no config is left.
5. **A config there:** nothing is written. Setup says which of the two values differ from what was asked for, and
   goes on to the checks. It exits 1 when they differ.
6. The checks below, then the next steps.

Without a terminal, a question that would be asked is an error naming the option (exit 2).

**`--check`** changes nothing and asks nothing: the checks only. (Found while building: `ediabasd health` adds a line
to the engine's audit log, as every request does, and makes the state folder for it. That stays.) It is what a user who reports a problem is asked
to run. It cannot be given with `--ecu` or `--state`.

## The checks

One line each, `ok`, `FAIL` or `note`; a `FAIL` says its fix.

| Check | FAIL when |
|---|---|
| settings | the settings file cannot be used (`loadConfig`'s `fatal`); its warnings are `note` lines |
| engine | `ediabasd health` does not answer (its stderr is shown), or its version is not the server's |
| engine and server match, latch, state folder | `checkEngineHealth` refuses, with its own message, as for a car tool |
| SGBD files | the folder in the config holds no `.prg` or `.grp` file; else the count |
| cable | never: `absent`, `locked`, held by another program and an unusable adapter are `note` lines |

**It never opens the cable**: `health` looks the cable up and does not open it, and setup runs no `kline` command
(`health` already gives what `kline list` would). Nothing is sent, so it is safe with the cable in the car.

Exit codes: 0 all well, 1 a check failed or the config differs, 2 a usage error.

## The next steps it prints

The Claude Code line (`claude mcp add …`), the `mcpServers` entry for the desktop app (macOS only), the two `unzip`
commands for the skills, and "ask Claude: is the bridge up?". **It registers nothing and edits no Claude file.**

- The path is the launcher's own. **In Homebrew's Cellar the path holds the version**, and a registration with it
  breaks at the next upgrade: `<brew prefix>/opt/bimmer-bridge/bin/bimmer-bridge-mcp` is printed instead.
- From a checkout (`node server/dist/setup.js`) there is no launcher: `node <repo>/server/dist/index.js` is printed.
- Paths are quoted for the shell in the command, and as JSON in the entry.

## Not in it

`bridge.json` (optional; the example file is named), `recordDir` and `traceDir` (they hold the VIN), registering,
looking for SGBD files on the disk, fetching or naming a source of BMW files.

## Files and docs

- `server/src/setup.ts` (the entry) and `server/src/setup/` (the parts), tests in `server/test/`.
- `scripts/stage-install.sh`: a third launcher, `bin/bimmer-bridge-setup`; the lists of installed files that name the
  other two (`make-tarball.sh`, `docs/development.md`, `docs/architecture.md`).
- `docs/install.md` and the README's quick start lead with it, marked "from the next release" until that is out. The
  README's stale Homebrew wording goes at the same time.
- The formula builds the last release's archive, so its caveats name the command only in the commit that moves the
  formula to the release that has it.

## Done when

- With no config: the command leaves one that `ediabasd health` accepts, and prints a registration line that works as
  printed.
- With a config there: the file is byte for byte the same, and `--check` agrees with `bridge_health`.
- With `EDIABAS` named instead of `EDIABAS/Ecu`: it says so, and writes no such config.
