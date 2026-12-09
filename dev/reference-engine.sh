#!/usr/bin/env bash
# The .NET reference engine, as a value for `ediabasdPath`: for going back to the .NET engine after
# the switch-over to the Zig engine, and for nothing else. It sets DOTNET_ROOT (its own value if it
# has one, else Homebrew's dotnet@10) and execs the Release build with its arguments; `exec`, so the
# process the Mac server started is the engine, and the server's kill reaches it.
# Usage: dev/reference-engine.sh ARGS... (the engine's own arguments, e.g. serve --config FILE)
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
engine="$repo/engine/ediabasd-net/bin/Release/net10.0/ediabasd"
export DOTNET_ROOT="${DOTNET_ROOT:-/opt/homebrew/opt/dotnet@10/libexec}"

if [ ! -x "$engine" ]; then
  echo "reference-engine.sh: $engine is not built. Build it: DOTNET_ROOT=$DOTNET_ROOT /opt/homebrew/opt/dotnet@10/bin/dotnet build -c Release $repo/engine/ediabasd-net" >&2
  exit 78
fi

exec "$engine" "$@"
