#!/usr/bin/env bash
# Brings this Mac's bridge server up to date in one step: pull, install, check, build.
# Usage: dev/update-mac.sh [--no-pull]
# Never edits any config; it prints what Claude Desktop must run.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

pull=1
case "${1:-}" in
  "") ;;
  --no-pull) pull=0 ;;
  *) echo "usage: dev/update-mac.sh [--no-pull]" >&2; exit 2 ;;
esac

if [ "$pull" = 1 ]; then
  if [ -n "$(git -C "$repo" status --porcelain --untracked-files=no)" ]; then
    echo "Refusing to pull: the working tree has uncommitted changes. Commit or stash them, or run with --no-pull." >&2
    exit 1
  fi
  git -C "$repo" pull --ff-only
fi

cd "$repo/mac-mcp"
npm ci
npm run typecheck
npm test
npm run build

echo
echo "Built: $repo/mac-mcp/dist/index.js"
echo "Quit Claude (Cmd+Q) and open it again; Claude Desktop must start \`node $repo/mac-mcp/dist/index.js\` (claude_desktop_config.json, mcpServers.bimmer-bridge)."
