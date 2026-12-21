#!/usr/bin/env bash
# The .NET reference engine, as a value for `ediabasdPath`: for going back to the .NET engine after
# the switch-over to the Zig engine, and for nothing else. It sets DOTNET_ROOT (its own value if it
# has one, else Homebrew's dotnet@10) and execs the Release build with its arguments; `exec`, so the
# process the Mac server started is the engine, and the server's kill reaches it.
# With --replay first, it execs the .NET replay build (reference/harness/ediabasd-replay) instead,
# with the rest: a desk tool's engine, never the car's. `ediabasdPath` takes no flag:
# reference/reference-replay.sh is this with --replay, as a value for it (m3-results section 69).
# Usage: reference/reference-engine.sh [--replay] ARGS... (the engine's own arguments, e.g. serve --config FILE)
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
engine="$repo/reference/engine/ediabasd-net/bin/Release/net10.0/ediabasd"
project="$repo/reference/engine/ediabasd-net"
if [ "${1-}" = --replay ]; then
  shift
  engine="$repo/reference/harness/ediabasd-replay/bin/Release/net10.0/ediabasd-replay"
  project="$repo/reference/harness/ediabasd-replay"
fi
export DOTNET_ROOT="${DOTNET_ROOT:-/opt/homebrew/opt/dotnet@10/libexec}"

if [ ! -x "$engine" ]; then
  echo "reference-engine.sh: $engine is not built. Build it: DOTNET_ROOT=$DOTNET_ROOT /opt/homebrew/opt/dotnet@10/bin/dotnet build -c Release $project" >&2
  exit 78
fi

exec "$engine" "$@"
