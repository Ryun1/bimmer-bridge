#!/usr/bin/env bash
# Lays an already built tree out under a prefix: the installed layout of a release tarball and of
# the Homebrew formula (docs/development.md, "Releasing"). It builds nothing: the engines
# (kline/ and ediabasd/, `zig build -Doptimize=ReleaseSafe`) and the MCP server (`npm ci && npm run
# build` in server/), and on macOS the obd-ble helper (obd-ble/build.sh), must be built first; the
# skill files (skills/install.sh --no-link) are copied when they are there.
#
#   <prefix>/bin/ediabasd                  the engine
#   <prefix>/bin/kline                     the cable CLI (probe)
#   <prefix>/bin/bimmer-bridge-mcp         the launcher: sets EDIABASD_PATH and EDIABAS_LOCAL_CONFIG,
#                                          and OBD_BLE_PATH when libexec/bimmer-bridge/obd-ble is
#                                          there, when unset, then execs node (or --node) on the MCP
#                                          server
#   <prefix>/bin/bimmer-bridge-obdlog      the same launcher for the OBD logger's CLI (dist/obdlog.js)
#   <prefix>/libexec/bimmer-bridge/obd-ble macOS only: the OBD reader's Bluetooth LE helper. Not in
#                                          bin/, which Homebrew links onto PATH: it relays bytes to
#                                          the reader, and only the server in front of it is the gate
#   <prefix>/libexec/bimmer-bridge/        VERSION, policy/ (the four files the server reads) and
#                                          server/ (dist/, package.json, node_modules/ without the
#                                          dev packages): the checkout's shape, so the server's
#                                          ../../policy/ and ../package.json lookups hold
#   <prefix>/share/bimmer-bridge/          config.local.example.json, skills/*.skill
#   <prefix>/share/doc/bimmer-bridge/      LICENSE, NOTICE.md, README.md
#
# Usage: scripts/stage-install.sh --prefix DIR [--absolute] [--node PATH] [--engine-prefix DIR]
#        scripts/stage-install.sh --check-only DIR
#        scripts/stage-install.sh --check-list < LISTING
#   --prefix DIR   where to lay it out: a folder that does not exist yet, or an empty one
#   --absolute     write the prefix into the launcher (for Homebrew's symlinked bin/); without it
#                  the launcher finds the prefix from its own resolved path, so the tree can be
#                  moved or unpacked anywhere
#   --node PATH    the launcher runs this node (an absolute path to an executable file) rather than
#                  the node on PATH: the Homebrew formula's, since Claude starts the launcher with a
#                  PATH that usually lacks Homebrew's bin/
#   --engine-prefix DIR  the engine is DIR/bin/ediabasd, built with zig build --prefix DIR, not
#                  ediabasd/zig-out/bin/ediabasd (release.sh's, which leaves the checkout's own alone)
#   --check-only DIR  write nothing: only hold an already staged tree to what a release must not
#                  hold (the one definition of it: release.sh, CI and the tests use this)
#   --check-list   the same, over the paths read from stdin, one per line, relative to the tree's
#                  top (a tarball's `tar -tzf` with its top folder taken off); an empty list fails
# Exit 0 when the tree is laid out (or passes the check); 1 when an input is not built, server/dist
# holds a file that is not the build of a source under server/src (a stale build), a tree cannot be
# listed whole, the prefix is not empty, --node is not an executable file by an absolute path, or
# the tree holds what a release must not (a prefix this run made is then removed, one that was there
# is emptied again); 2 on a usage error. It writes nothing outside the prefix (npm keeps its cache
# where npm's own settings say).
set -euo pipefail

usage() {
  echo "usage: scripts/stage-install.sh --prefix DIR [--absolute] [--node PATH] [--engine-prefix DIR] | --check-only DIR | --check-list < LISTING" >&2
  exit 2
}

prefix=""
absolute=0
check_only=""
check_list=0
node_path=""
engine_prefix=""
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) [ $# -ge 2 ] || usage; prefix="$2"; shift 2 ;;
    --absolute) absolute=1; shift ;;
    --node) [ $# -ge 2 ] || usage; node_path="$2"; shift 2 ;;
    --engine-prefix) [ $# -ge 2 ] && [ -n "$2" ] || usage; engine_prefix="$2"; shift 2 ;;
    --check-only) [ $# -ge 2 ] || usage; check_only="$2"; shift 2 ;;
    --check-list) check_list=1; shift ;;
    *) usage ;;
  esac
done
unset CDPATH
die() { echo "stage-install.sh: $*" >&2; exit 1; }

# What a release must not hold (Global Constraints), case-insensitive: no .NET assembly or symbols,
# no BMW file, no recording or golden file, nothing of third_party/, a build cache or the watch
# side, no owner file, no dev package, no test-run cache in node_modules/ (.vite, .vite-temp,
# .vitest-cache, .cache), and no fixture: inside node_modules/ the name "fixtures"
# alone is allowed, since runtime packages (fast-uri, json-schema-traverse) carry their own tests.
# forbidden_paths prints each path of its stdin (relative paths, one per line) that breaks it.
forbidden_paths() {
  local paths
  paths="$(cat)"
  {
    printf '%s\n' "$paths" \
      | grep -Ei '\.(dll|exe|prg|grp|lib|pdb|jsonl|gz)$|third_party|\.zig-cache|golden|vm-(watch|agent|setup)|(^|/)watch/(server|agent|vm-scripts|deploy)(/|$)|config\.local\.json$|engine-pin|node_modules/(vitest|typescript|@types)/|node_modules/\.(vite|vite-temp|vitest-cache|cache)/'
    printf '%s\n' "$paths" | grep -v '/node_modules/' | grep -Ei 'fixtures'
  } || true
}
# Every file and link under a folder, relative to it; fails (status 1) when find cannot list it whole.
files_in() {
  (cd "$1" && find . \( -type f -o -type l \) | sed 's|^\./||')
}
report_bad() {
  local what="$1" bad="$2"
  if [ -n "$bad" ]; then
    echo "stage-install.sh: $what holds what a release must not:" >&2
    printf '%s\n' "$bad" | sed 's/^/  /' >&2
    exit 1
  fi
  echo "stage-install.sh: $what holds nothing a release must not"
  exit 0
}

if [ -n "$check_only" ] || [ "$check_list" -eq 1 ]; then
  [ -z "$prefix" ] && [ "$absolute" -eq 0 ] && [ -z "$node_path" ] && [ -z "$engine_prefix" ] || usage
  [ -z "$check_only" ] || [ "$check_list" -eq 0 ] || usage
  if [ "$check_list" -eq 1 ]; then
    listing="$(grep -v '^$' || true)"
    [ -n "$listing" ] || die "the listing on stdin is empty"
    report_bad "the listing" "$(printf '%s\n' "$listing" | forbidden_paths)"
  fi
  [ -d "$check_only" ] || die "$check_only is not a folder"
  listing="$(files_in "$check_only")" || die "could not list every file under $check_only"
  report_bad "$check_only" "$(printf '%s\n' "$listing" | forbidden_paths)"
fi
[ -n "$prefix" ] || usage
if [ -n "$node_path" ]; then
  case "$node_path" in
    /*) ;;
    *) die "--node $node_path is not an absolute path" ;;
  esac
  [ -f "$node_path" ] && [ -x "$node_path" ] || die "--node $node_path is not an executable file"
  # The path is written into the launcher between single quotes: no quote, and no newline, tab or
  # other control character, which could end that line or hide what follows.
  case "$node_path" in *"'"*) die "--node $node_path holds a single quote, which the launcher cannot hold" ;; esac
  if LC_ALL=C printf '%s' "$node_path" | LC_ALL=C grep -q '[[:cntrl:]]' || [[ "$node_path" == *$'\n'* ]]; then
    die "--node's path holds a newline, tab or other control character, which the launcher cannot hold"
  fi
fi

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

engine="${engine_prefix:-$repo/ediabasd/zig-out}/bin/ediabasd"

# What the tree must hold, relative to the repo: each is checked before anything is written.
required=(
  kline/zig-out/bin/kline
  VERSION
  policy/policy.json
  policy/deny-reasons.json
  policy/telegrams.json
  policy/obd.json
  server/dist/index.js
  server/dist/obdlog.js
  server/dist/obdlogd.js
  server/package.json
  server/package-lock.json
  server/node_modules
  config.local.example.json
  LICENSE
  NOTICE.md
  README.md
)
# The obd-ble helper (CoreBluetooth) is macOS only: there it is required and staged; on Linux it is
# neither, and the launchers' OBD_BLE_PATH line does nothing, as libexec/bimmer-bridge/obd-ble is
# absent.
helper=0
if [ "$(uname -s)" = Darwin ]; then
  helper=1
  required+=(obd-ble/out/obd-ble)
fi
for f in "$engine" "${required[@]/#/$repo/}"; do
  [ -e "$f" ] || die "not built, or missing: $f (build first: zig build -Doptimize=ReleaseSafe in kline/ and ediabasd/, npm ci && npm run build in server/, obd-ble/build.sh on macOS)"
done
command -v npm >/dev/null 2>&1 || die "npm not found (it takes the dev packages out of the staged node_modules)"

# A build that left output of a removed source behind (tsc never clears dist/): every file in dist/
# must be what tsc makes of a .ts under src/ (.js, .js.map, .d.ts, .d.ts.map); any other file is
# not a build of this tree either. not_built_from_src prints each such path of its stdin.
not_built_from_src() {
  local f base
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      *.d.ts.map) base="${f%.d.ts.map}" ;;
      *.d.ts) base="${f%.d.ts}" ;;
      *.js.map) base="${f%.js.map}" ;;
      *.js) base="${f%.js}" ;;
      *) base="" ;;
    esac
    if [ -z "$base" ] || [ ! -f "$repo/server/src/$base.ts" ]; then printf '%s ' "server/dist/$f"; fi
  done
}
dist_files="$(files_in "$repo/server/dist")" || die "could not list every file under $repo/server/dist"
stale="$(printf '%s\n' "$dist_files" | sort | not_built_from_src)"
[ -z "$stale" ] || die "server/dist holds files that are not the build of a source under server/src (a stale build: delete server/dist and build again): $stale"

made_prefix=1
if [ -e "$prefix" ]; then
  [ -d "$prefix" ] || die "$prefix is not a folder"
  [ -z "$(ls -A "$prefix")" ] || die "$prefix is not empty: give a new or empty folder"
  made_prefix=0
fi
mkdir -p "$prefix"
prefix="$(cd "$prefix" && pwd -P)"
if [ "$absolute" -eq 1 ]; then
  case "$prefix" in *"'"*) die "$prefix holds a single quote, which the launcher cannot hold with --absolute" ;; esac
fi

# From here on a failure leaves a half-made prefix: remove it, so nothing half-made is shipped (a
# prefix folder that was there before, empty, is emptied again and kept).
cleanup() {
  local status=$?
  if [ "$status" -ne 0 ] && [ -n "$prefix" ] && [ -d "$prefix" ]; then
    if [ "$made_prefix" -eq 1 ]; then
      rm -rf "$prefix"
    else
      find "$prefix" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
    fi
  fi
}
trap cleanup EXIT

lib="$prefix/libexec/bimmer-bridge"
share="$prefix/share/bimmer-bridge"
doc="$prefix/share/doc/bimmer-bridge"
mkdir -p "$prefix/bin" "$lib/policy" "$lib/server" "$share" "$doc"

cp "$engine" "$repo/kline/zig-out/bin/kline" "$prefix/bin/"
chmod 755 "$prefix/bin/ediabasd" "$prefix/bin/kline"
cp "$repo/VERSION" "$lib/VERSION"
# The helper under libexec/, never bin/ (see the layout above).
if [ "$helper" -eq 1 ]; then
  cp "$repo/obd-ble/out/obd-ble" "$lib/obd-ble"
  chmod 755 "$lib/obd-ble"
fi
cp "$repo/policy/policy.json" "$repo/policy/deny-reasons.json" "$repo/policy/telegrams.json" "$repo/policy/obd.json" "$lib/policy/"

# The server: its build, its manifest and its runtime packages only. npm prune works offline on the
# copy: it removes what package-lock.json marks dev, and fetches nothing.
cp -R "$repo/server/dist" "$lib/server/dist"
cp "$repo/server/package.json" "$repo/server/package-lock.json" "$lib/server/"
cp -R "$repo/server/node_modules" "$lib/server/node_modules"
(cd "$lib/server" && npm prune --omit=dev --ignore-scripts --offline --no-audit --no-fund >/dev/null)
rm -f "$lib/server/package-lock.json"
# Caches a test run leaves in node_modules (vitest's results under .vite and .vitest-cache, vite's
# bundled config under .vite-temp), never shipped.
rm -rf "$lib/server/node_modules/.vite" "$lib/server/node_modules/.vite-temp" "$lib/server/node_modules/.vitest-cache" "$lib/server/node_modules/.cache"
# The scope folders prune leaves behind empty (@types, @vitest, ...).
find "$lib/server/node_modules" -mindepth 1 -type d -empty -delete

cp "$repo/config.local.example.json" "$share/"
shopt -s nullglob
skill_files=("$repo"/skills/dist/*.skill)
shopt -u nullglob
if [ ${#skill_files[@]} -gt 0 ]; then
  mkdir -p "$share/skills"
  cp "${skill_files[@]}" "$share/skills/"
else
  echo "stage-install.sh: no .skill file in skills/dist, so no skills were staged; build them first with skills/install.sh --no-link." >&2
fi
cp "$repo/LICENSE" "$repo/NOTICE.md" "$repo/README.md" "$doc/"

# The launchers. EDIABAS_LOCAL_CONFIG is bridge.json under XDG_CONFIG_HOME when that is an absolute
# path, else under ~/.config: outside the prefix, so an upgrade never replaces the owner's settings.
# With neither absolute it is left unset: a HOME that is set but relative then stops the server at
# its HOME check (B6); with HOME unset or empty, Node takes the home folder from the user database,
# nothing stops, and the server reads its default config.local.json under libexec/bimmer-bridge/
# (an edge case: Claude always passes HOME). OBD_BLE_PATH, when unset, is libexec/bimmer-bridge/obd-ble
# when that file is there (macOS); otherwise it stays unset. bimmer-bridge-obdlog, the OBD logger's CLI
# (server/src/obdlog.ts), reads the same settings, so it gets the same launcher.
# write_launcher NAME ENTRY WHAT: bin/NAME runs server/dist/ENTRY; WHAT names it in its messages.
write_launcher() {
  local name="$1" entry="$2" what="$3" launcher="$prefix/bin/$1"
  {
    echo '#!/bin/sh'
    echo "# $what, as installed by scripts/stage-install.sh. Sets EDIABASD_PATH,"
    echo '# EDIABAS_LOCAL_CONFIG and OBD_BLE_PATH (when libexec/bimmer-bridge/obd-ble is there) when'
    if [ -n "$node_path" ]; then
      echo '# they are unset, then runs it with the node named below.'
    else
      echo '# they are unset, then runs it with the node on PATH.'
    fi
    echo 'set -e'
    echo 'unset CDPATH'
    if [ -n "$node_path" ]; then echo "node='$node_path'"; fi
    if [ "$absolute" -eq 1 ]; then
      echo "prefix='$prefix'"
    else
      cat <<'FIND'
# The prefix from this script's own path, through any symlinks (Homebrew's bin/, a link in ~/bin).
self="$0"
hops=0
while [ -L "$self" ]; do
  hops=$((hops + 1))
  if [ "$hops" -gt 40 ]; then
FIND
      echo "    echo \"$name: too many symlinks to \$0 (a cycle?); $what did not start.\" >&2"
      cat <<'FIND'
    exit 1
  fi
  link="$(readlink "$self")"
  case "$link" in
    /*) self="$link" ;;
    *) self="$(dirname "$self")/$link" ;;
  esac
done
prefix="$(cd "$(dirname "$self")/.." && pwd -P)"
FIND
    fi
    cat <<'ENV'
if [ -z "${EDIABASD_PATH:-}" ]; then
  EDIABASD_PATH="$prefix/bin/ediabasd"
  export EDIABASD_PATH
fi
if [ -z "${EDIABAS_LOCAL_CONFIG:-}" ]; then
  case "${XDG_CONFIG_HOME:-}" in
    /*) EDIABAS_LOCAL_CONFIG="$XDG_CONFIG_HOME/bimmer-bridge/bridge.json"; export EDIABAS_LOCAL_CONFIG ;;
    *)
      case "${HOME:-}" in
        /*) EDIABAS_LOCAL_CONFIG="$HOME/.config/bimmer-bridge/bridge.json"; export EDIABAS_LOCAL_CONFIG ;;
      esac
      ;;
  esac
fi
if [ -z "${OBD_BLE_PATH:-}" ] && [ -x "$prefix/libexec/bimmer-bridge/obd-ble" ]; then
  OBD_BLE_PATH="$prefix/libexec/bimmer-bridge/obd-ble"
  export OBD_BLE_PATH
fi
ENV
    if [ -n "$node_path" ]; then
      echo 'if [ ! -x "$node" ]; then'
      echo "  echo \"$name: \$node was not found, so $what did not start: install Node.js 20 or later there again (brew install node).\" >&2"
      echo '  exit 127'
      echo 'fi'
      echo "exec \"\$node\" \"\$prefix/libexec/bimmer-bridge/server/dist/$entry\" \"\$@\""
    else
      echo 'if ! command -v node >/dev/null 2>&1; then'
      echo "  echo \"$name: node was not found on PATH, so $what did not start: install Node.js 20 or later (brew install node), or start it with node's folder on PATH.\" >&2"
      echo '  exit 127'
      echo 'fi'
      echo "exec node \"\$prefix/libexec/bimmer-bridge/server/dist/$entry\" \"\$@\""
    fi
  } > "$launcher"
  chmod 755 "$launcher"
}
write_launcher bimmer-bridge-mcp index.js "the bimmer-bridge MCP server"
write_launcher bimmer-bridge-obdlog obdlog.js "the bimmer-bridge OBD logger (bimmer-bridge-obdlog)"

staged="$(files_in "$prefix")" || die "could not list every file under $prefix"
bad="$(printf '%s\n' "$staged" | forbidden_paths)"
[ -z "$bad" ] || die "the staged tree holds what a release must not: $(printf '%s\n' "$bad" | head -n 5 | paste -sd ' ' -)"

echo "Staged $(tr -d '[:space:]' < "$lib/VERSION") in $prefix$([ "$absolute" -eq 1 ] && echo ' (launcher with the prefix written in)')"
