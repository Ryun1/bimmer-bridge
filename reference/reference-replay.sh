#!/usr/bin/env bash
# The .NET replay build (reference/harness/ediabasd-replay) with DOTNET_ROOT set, as a value for
# `ediabasdPath` or EDIABASD_PATH, which take a path and no flag: `reference/reference-engine.sh
# --replay`. A desk tool's engine (mcp-desk.ts, mcp-call.ts on a recording), never the car's.
# Usage: reference/reference-replay.sh ARGS... (the engine's own arguments, e.g. serve --config FILE)
set -euo pipefail
exec "$(dirname "${BASH_SOURCE[0]}")/reference-engine.sh" --replay "$@"
