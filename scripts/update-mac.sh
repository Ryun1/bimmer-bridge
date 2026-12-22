#!/usr/bin/env bash
# Brings this Mac's bridge up to date in one step. In this order:
#   1. pull (unless --no-pull); when that moved the checkout, the update-mac.sh it brought does the
#      rest, with --no-pull and the same other flags;
#   2. the native engine: kline/, then ediabasd/, each `zig build -Doptimize=ReleaseSafe`, which runs
#      its tests first and installs nothing if one fails (skipped with --no-engine, which rebuilds
#      only the Mac server beside the engine built before); then pins the ediabasd it built in
#      engine-pin.json at the repo root (git-ignored: its real path, SHA-256 and commit), which the
#      Mac server checks before each engine start; then, on macOS only, the OBD reader's Bluetooth
#      LE helper: obd-ble/test.sh builds obd-ble/out/obd-ble and checks it, never its Bluetooth
#      checks (needs swiftc, from the Xcode Command Line Tools);
#   3. the Mac server: install, typecheck, test, build server/dist (skipped with --engine-only).
#      The packages are installed in server/.npm-update/ (git-ignored) and swapped in when they are
#      complete; if a later step fails, the old server/node_modules and server/dist are put back;
#   4. prints the version the engine's `health` reports beside the Mac server's (server/package.json).
# The Mac server is built last on purpose: a failed engine build stops the script before it, so a
# new Mac server never runs beside an old engine; the old server stays in place.
# One run at a time (.update-mac.lock at the repo root, git-ignored): a second one stops at once and
# changes nothing; the lock of a run that was killed is taken over.
# Usage: scripts/update-mac.sh [--no-pull] [--no-engine | --engine-only]
# Never edits any config; it prints how Claude Desktop runs the bridge from this checkout, and that a
# staged install (docs/install.md: skills/install.sh --no-link, then scripts/stage-install.sh) registers
# its launcher instead. When the checkout still holds the old mac-mcp/ folder, it says so at the end
# and deletes nothing.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  echo "usage: scripts/update-mac.sh [--no-pull] [--no-engine | --engine-only]" >&2
  exit 2
}

pull=1
engine=1
server=1
for arg in "$@"; do
  case "$arg" in
    --no-pull) pull=0 ;;
    --no-engine) engine=0 ;;
    --engine-only) server=0 ;;
    *) usage ;;
  esac
done
if [ "$engine" = 0 ] && [ "$server" = 0 ]; then usage; fi

# The live server is server/dist with server/node_modules, and Claude may start it at any time: the two
# are kept or replaced together. The server step moves the old ones into $work/previous, node_modules
# before the checks (which need the new packages) and dist before the build. One rule covers every
# failure: what is in $work/previous goes back, until the finished build renames that folder. The
# EXIT trap does it, on Ctrl-C too; after a kill -9 the next run does it, once it has
# the lock. Such a kill leaves, until that next run:
#   in npm ci          the old server, whole
#   in the checks      the old dist on the new packages (or on none, between the two renames)
#   in the build       the new packages with no dist or a part of one
#   after the build    the new server, whole; if $work/previous was not yet renamed, the old one is
#                      put back all the same
work="$repo/server/.npm-update"
swapping=0 # 1 while the server step runs: only then has a failure something to put back
put_back_server() {
  local part aside
  [ -d "$work" ] || return 0
  for part in node_modules dist; do
    [ -e "$work/previous/$part" ] || continue
    if [ -e "$repo/server/$part" ]; then
      aside="$(mktemp -d "$work/aside.XXXXXX")"
      mv "$repo/server/$part" "$aside/"
    fi
    mv "$work/previous/$part" "$repo/server/$part"
  done
  rm -rf "$work"
}

# One run at a time: a second one would take the first one's kept server back while that one builds.
# The lock is a symlink whose target is the run's pid, since ln makes it whole or not at all: no other
# run ever finds one without its pid. After the pull this script execs the copy it brought, which is the
# same process: it finds its own pid and goes on.
lock="$repo/.update-mac.lock"
taking_over=0
lock_failed() {
  echo "update-mac.sh: could not take the lock $lock; nothing was changed. Run this again; if it says the same with no other update running, delete $lock and $lock.takeover and run this again." >&2
  exit 1
}
take_lock() {
  local holder
  if ln -sn "$$" "$lock" 2>/dev/null; then return 0; fi
  holder="$(readlink "$lock" || true)"
  if [ "$holder" = "$$" ]; then return 0; fi
  case "$holder" in '' | *[!0-9]*) lock_failed ;; esac
  # ps too: kill -0 also fails on another user's process, which is there all the same.
  if kill -0 "$holder" 2>/dev/null || ps -p "$holder" >/dev/null 2>&1; then
    echo "update-mac.sh: another update of this checkout is running (process $holder); nothing was changed. If process $holder is some other program (ps -p $holder), the update was killed: delete $lock and run this again." >&2
    exit 1
  fi
  # The run that held it was killed. Only the run that makes this folder may remove a dead lock, and
  # only while it is still that one: two runs could else each remove it, the second one the first's new
  # lock. No signal ends the run in these few steps: the folder would stay, and stop every later run.
  trap '' INT TERM HUP
  if ! mkdir "$lock.takeover" 2>/dev/null; then lock_failed; fi
  taking_over=1
  if [ "$(readlink "$lock" || true)" = "$holder" ]; then rm -f "$lock"; fi
  if ! ln -sn "$$" "$lock" 2>/dev/null; then lock_failed; fi
  rmdir "$lock.takeover"
  taking_over=0
  signals_end_the_run
}
# The one EXIT trap: the server first, then the lock, so no other run starts in between. Should putting
# the server back fail, set -e ends the trap there; the next run takes over the lock and does it.
on_exit() {
  if [ "$swapping" = 1 ]; then put_back_server; fi
  if [ "$taking_over" = 1 ]; then rmdir "$lock.takeover"; fi
  if [ "$(readlink "$lock" 2>/dev/null || true)" = "$$" ]; then rm -f "$lock"; fi
}
trap on_exit EXIT
# With a trap of its own, a signal sent to this script alone waits for the running zig or npm to end;
# without one bash exits at once, and that npm would write into the dist just put back, or beside
# another run's.
signals_end_the_run() {
  trap - INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
}
signals_end_the_run
take_lock
put_back_server

if [ "$pull" = 1 ]; then
  if [ -n "$(git -C "$repo" status --porcelain --untracked-files=no)" ]; then
    echo "Refusing to pull: the working tree has uncommitted changes. Commit or stash them, or run with --no-pull." >&2
    exit 1
  fi
  before="$(git -C "$repo" rev-parse HEAD)"
  git -C "$repo" pull --ff-only
  # bash goes on with the file it opened, so the rest of this run would be the old script's.
  if [ "$(git -C "$repo" rev-parse HEAD)" != "$before" ]; then
    echo "The pull moved this checkout: going on with its scripts/update-mac.sh."
    rest=(--no-pull)
    if [ "$engine" = 0 ]; then rest+=(--no-engine); fi
    if [ "$server" = 0 ]; then rest+=(--engine-only); fi
    exec bash "$repo/scripts/update-mac.sh" "${rest[@]}"
  fi
fi

if [ "$engine" = 1 ]; then
  # Read after the pull, which may have brought another. sed, not node: the script needs no node before
  # the engine is built and pinned.
  zig_pin="$repo/scripts/zig-pin.json"
  zig_wanted="$(sed -n 's/^  "version": "\([^"]*\)",$/\1/p' "$zig_pin" || true)"
  if [ -z "$zig_wanted" ]; then
    echo "update-mac.sh: could not read the Zig version from $zig_pin; nothing was built." >&2
    exit 1
  fi
  if ! command -v zig >/dev/null 2>&1; then
    echo "update-mac.sh: zig not found. The engine needs Zig $zig_wanted exactly on PATH (https://ziglang.org/download/ keeps it), or pass --no-engine to rebuild only the Mac server." >&2
    exit 1
  fi
  zig_version="$(zig version)"
  if [ "$zig_version" != "$zig_wanted" ]; then
    echo "update-mac.sh: zig is $zig_version; the engine needs $zig_wanted." >&2
    exit 1
  fi
  obd_ble=0
  if [ "$(uname -s)" = Darwin ]; then
    obd_ble=1
    # As xcrun finds it: /usr/bin/swiftc is a shim that is there without the Command Line Tools.
    # xcrun's own stderr follows the message: it also fails with Xcode there but its licence not
    # accepted, and then says so.
    if ! xcrun_err="$(xcrun --find swiftc 2>&1 >/dev/null)"; then
      echo "update-mac.sh: swiftc not found. The OBD reader's Bluetooth helper (obd-ble/) needs it on macOS: install the Xcode Command Line Tools (xcode-select --install), or pass --no-engine to rebuild only the Mac server." >&2
      [ -z "$xcrun_err" ] || echo "$xcrun_err" >&2
      exit 1
    fi
  fi
  (cd "$repo/kline" && zig build -Doptimize=ReleaseSafe)
  (cd "$repo/ediabasd" && zig build -Doptimize=ReleaseSafe)
  echo
  echo "Built: $repo/ediabasd/zig-out/bin/ediabasd"

  # The pin (docs/install.md): the Mac server starts this binary only while it hashes as written
  # here, and refuses it when there is no pin. A failed build stopped the script above.
  bin="$repo/ediabasd/zig-out/bin/ediabasd"
  if [ ! -f "$bin" ]; then
    echo "update-mac.sh: the ediabasd build left no $bin; nothing was pinned." >&2
    exit 1
  fi
  real="$(cd "$(dirname "$bin")" && pwd -P)/ediabasd"
  # shasum on macOS; sha256sum where there is no shasum (a Linux runner).
  if command -v shasum >/dev/null 2>&1; then
    sha="$(shasum -a 256 "$bin" | cut -d' ' -f1)"
  elif command -v sha256sum >/dev/null 2>&1; then
    sha="$(sha256sum "$bin" | cut -d' ' -f1)"
  else
    echo "update-mac.sh: neither shasum nor sha256sum was found, so the engine cannot be pinned." >&2
    exit 1
  fi
  if commit="$(git -C "$repo" rev-parse HEAD 2>/dev/null)"; then
    if [ -n "$(git -C "$repo" status --porcelain --untracked-files=no)" ]; then commit="$commit-dirty"; fi
  else
    commit=unknown
  fi
  json_string() {
    local s="${1//\\/\\\\}"
    printf '"%s"' "${s//\"/\\\"}"
  }
  pin="$repo/engine-pin.json"
  tmp_pin="$pin.tmp.$$"
  (
    umask 077
    printf '{\n  "version": 1,\n  "engines": [\n    { "path": %s, "sha256": %s, "commit": %s, "pinnedAt": %s }\n  ]\n}\n' \
      "$(json_string "$real")" "$(json_string "$sha")" "$(json_string "$commit")" "$(json_string "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" > "$tmp_pin"
  )
  mv -f "$tmp_pin" "$pin"
  echo "Pinned: $real (sha256 ${sha:0:12})"

  # The OBD reader's Bluetooth LE helper, macOS only: test.sh builds it, then checks it with no
  # reader present and never its Bluetooth checks, whatever the caller exported, so an update is the
  # same with Bluetooth off. A failure stops the script here.
  if [ "$obd_ble" = 1 ]; then
    OBD_BLE_BT_TESTS="" "$repo/obd-ble/test.sh"
    echo "Built: $repo/obd-ble/out/obd-ble"
  fi
fi

if [ "$server" = 1 ]; then
  cd "$repo/server"
  swapping=1
  mkdir -p "$work/previous"
  cp package.json package-lock.json "$work/"
  (cd "$work" && npm ci)
  if [ ! -d "$work/node_modules" ]; then
    echo "update-mac.sh: npm ci left no $work/node_modules; server/node_modules is as it was." >&2
    exit 1
  fi
  mkdir -p node_modules # so that there is always one to put back, on a fresh clone an empty one
  mv node_modules "$work/previous/node_modules"
  mv "$work/node_modules" node_modules
  npm run typecheck
  npm test
  mkdir -p dist
  mv dist "$work/previous/dist"
  npm run build
  # The new server stands from this rename on.
  mv "$work/previous" "$work/replaced"
  put_back_server # nothing to put back now: it clears the folder
  swapping=0

  echo
  echo "Built: $repo/server/dist/index.js"
  echo "To run the bridge from this checkout, Claude Desktop starts \`node $repo/server/dist/index.js\` (claude_desktop_config.json, mcpServers.bimmer-bridge; docs/development.md)."
  echo "To stage an install instead (docs/install.md), run skills/install.sh --no-link, then scripts/stage-install.sh, and register its launcher, <prefix>/bin/bimmer-bridge-mcp."
  echo "Then quit Claude (Cmd+Q) and open it again."
fi

# The engine's own version (embedded from VERSION when it was built), from `health` on this Mac's
# engine config (health never opens the cable), beside the Mac server's.
engine_bin="$repo/ediabasd/zig-out/bin/ediabasd"
server_version="$(sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "$repo/server/package.json" 2>/dev/null | head -n 1 || true)"
if [ ! -x "$engine_bin" ]; then
  engine_version="not built"
elif health="$("$engine_bin" health 2>&1)"; then
  # The top-level "version" of the JSON answer, read as JSON (stderr lines, if any, come first).
  engine_version="$(printf '%s\n' "$health" | node -e '
    const text = require("node:fs").readFileSync(0, "utf8");
    try { const v = JSON.parse(text.slice(text.indexOf("{"))).version; process.stdout.write(typeof v === "string" ? v : ""); } catch {}
  ' 2>/dev/null || true)"
  engine_version="${engine_version:-unknown}"
else
  engine_version="unknown (health: $(printf '%s\n' "$health" | head -n 1))"
fi
echo
echo "Versions: engine ${engine_version} (ediabasd health), Mac server ${server_version:-unknown} (server/package.json)"

# A checkout from before the MCP server moved to server/ (the repo layout change) keeps a
# git-ignored mac-mcp/ folder (its old dist/ and node_modules/), which a Claude config may still
# start. A note only: the exit status is the run's.
if [ -d "$repo/mac-mcp" ]; then
  echo
  echo "Note: the MCP server moved from mac-mcp/ to server/. The leftover folder $repo/mac-mcp (an old build, git-ignored) can be deleted."
  echo "A Claude Desktop config (claude_desktop_config.json) or a claude mcp registration that names $repo/mac-mcp/dist/index.js must name $repo/server/dist/index.js instead."
fi
