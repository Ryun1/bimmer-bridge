# Older setups: the stateDir upgrade, the .NET engine and the formula's first sha256

> Historical record: passages moved from docs/development.md on 2026-12-21, for a setup made
> before the `stateDir` key, for running the .NET reference engine in place of the Zig one, and
> for the formula before release 0.16.0. For the current state, see
> [docs/development.md](../../development.md#running-the-bridge-from-a-checkout).

## Upgrading a setup from before `stateDir`

**Upgrading a setup from before `stateDir`.** An engine built before the key refuses it as an
unknown key and exits 78 at start, so every `ediabas_*` tool and `bridge_health` answer
`engine_unavailable` (`config: unknown key "stateDir"` on stderr). Such an engine reports no
`stateDirFrom`, and the Mac's `config_error` then says it is older than the key. Do it in this order:

1. Rebuild every engine that reads that config: the Zig engine through `scripts/update-mac.sh` (which
   also pins it), and the .NET reference engine if you keep it (the `dotnet build -c Release
   reference/engine/ediabasd-net` below; `scripts/update-mac.sh` does not build it).
2. Add `"stateDir"` to the config.
3. Restart Claude.

Any other build that reads the same config (a held branch or trip worktree built before the key)
stops on it the same way until it is rebuilt.

## Going back to the .NET engine

**Going back to the .NET engine.** The .NET engine (`reference/engine/ediabasd-net`) is kept as the reference.
Build it with the command `reference/reference-engine.sh` prints when it is not built
(`DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build -c Release <repo>/reference/engine/ediabasd-net`),
set `"ediabasdPath": "<repo>/reference/reference-engine.sh"` in `config.local.json` (an
`EDIABASD_PATH` in Claude Desktop's environment for the server overrides the file's
`ediabasdPath`, so leave it unset or point it there too; the script sets
`DOTNET_ROOT` itself; the Mac server passes the engine none), and restart Claude (Cmd+Q).
`bridge_health` then shows `Engine: ediabasd-net 0.1.0`, `Engine pin: not pinned` (only the
checkout's Zig build is pinned), and the line `Note: the engine is
ediabasd-net, not the default ediabasd-zig: ediabasdPath in config.local.json (or EDIABASD_PATH)
names it.` Both engines read the same `ediabasdConfig`, state directory and latch, so a latch set
under one holds under the other. Removing the key and restarting goes forward to the Zig engine
again. Warm the pre-flight cache after each switch.

## The formula's sha256 before 0.16.0

(Before 0.16.0, the first
release made by the workflow, `sha256` was 64 zeros.)
