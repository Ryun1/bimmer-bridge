#!/usr/bin/env bash
# Lays an already built tree out under a prefix: the installed layout of a release tarball and of
# the Homebrew formula (docs/development.md, "Releasing"). It builds nothing: the engines
# (kline/ and ediabasd/, `zig build -Doptimize=ReleaseSafe`) and the MCP server (`npm ci && npm run
# build` in mac-mcp/) must be built first; the skill files (skills/install.sh --no-link) and
# NOTICE.md are copied when they are there.
#
#   <prefix>/bin/ediabasd                  the engine
#   <prefix>/bin/kline                     the cable CLI (probe)
#   <prefix>/bin/bimmer-bridge-mcp         the launcher: sets EDIABASD_PATH and EDIABAS_LOCAL_CONFIG
#                                          when unset, then execs node on the MCP server
#   <prefix>/libexec/bimmer-bridge/        VERSION, policy/ (the three files the server reads) and
#                                          mac-mcp/ (dist/, package.json, node_modules/ without the
#                                          dev packages): the checkout's shape, so the server's
#                                          ../../policy/ and ../package.json lookups hold
#   <prefix>/share/bimmer-bridge/          config.local.example.json, skills/*.skill
#   <prefix>/share/doc/bimmer-bridge/      LICENSE, NOTICE.md, README.md
#
# Usage: dev/stage-install.sh --prefix DIR [--absolute]
#   --prefix DIR   where to lay it out: a folder that does not exist yet, or an empty one
#   --absolute     write the prefix into the launcher (for Homebrew's symlinked bin/); without it
#                  the launcher finds the prefix from its own resolved path, so the tree can be
#                  moved or unpacked anywhere
# Exit 0 when the tree is laid out; 1 when an input is not built or the prefix is not empty (the
# prefix is then left as it was); 2 on a usage error. It writes nothing outside the prefix
# (npm keeps its cache where npm's own settings say).
set -euo pipefail

usage() {
  echo "usage: dev/stage-install.sh --prefix DIR [--absolute]" >&2
  exit 2
}

prefix=""
absolute=0
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) [ $# -ge 2 ] || usage; prefix="$2"; shift 2 ;;
    --absolute) absolute=1; shift ;;
    *) usage ;;
  esac
done
[ -n "$prefix" ] || usage

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
die() { echo "stage-install.sh: $*" >&2; exit 1; }

# What the tree must hold, relative to the repo: each is checked before anything is written.
required=(
  ediabasd/zig-out/bin/ediabasd
  kline/zig-out/bin/kline
  VERSION
  policy/policy.json
  policy/deny-reasons.json
  policy/telegrams.json
  mac-mcp/dist/index.js
  mac-mcp/package.json
  mac-mcp/package-lock.json
  mac-mcp/node_modules
  config.local.example.json
  LICENSE
  README.md
)
for f in "${required[@]}"; do
  [ -e "$repo/$f" ] || die "not built, or missing: $repo/$f (build first: zig build -Doptimize=ReleaseSafe in kline/ and ediabasd/, npm ci && npm run build in mac-mcp/)"
done
command -v npm >/dev/null 2>&1 || die "npm not found (it takes the dev packages out of the staged node_modules)"

if [ -e "$prefix" ]; then
  [ -d "$prefix" ] || die "$prefix is not a folder"
  [ -z "$(ls -A "$prefix")" ] || die "$prefix is not empty: give a new or empty folder"
fi
mkdir -p "$prefix"
prefix="$(cd "$prefix" && pwd -P)"
case "$prefix" in *"'"*) die "$prefix holds a single quote, which the launcher cannot hold" ;; esac

# From here on a failure leaves a half-made prefix: remove it, so nothing half-made is shipped.
trap 'status=$?; if [ "$status" -ne 0 ]; then rm -rf "$prefix"; fi' EXIT

lib="$prefix/libexec/bimmer-bridge"
share="$prefix/share/bimmer-bridge"
doc="$prefix/share/doc/bimmer-bridge"
mkdir -p "$prefix/bin" "$lib/policy" "$lib/mac-mcp" "$share" "$doc"

cp "$repo/ediabasd/zig-out/bin/ediabasd" "$repo/kline/zig-out/bin/kline" "$prefix/bin/"
chmod 755 "$prefix/bin/ediabasd" "$prefix/bin/kline"
cp "$repo/VERSION" "$lib/VERSION"
cp "$repo/policy/policy.json" "$repo/policy/deny-reasons.json" "$repo/policy/telegrams.json" "$lib/policy/"

# The server: its build, its manifest and its runtime packages only. npm prune works offline on the
# copy: it removes what package-lock.json marks dev, and fetches nothing.
cp -R "$repo/mac-mcp/dist" "$lib/mac-mcp/dist"
cp "$repo/mac-mcp/package.json" "$repo/mac-mcp/package-lock.json" "$lib/mac-mcp/"
cp -R "$repo/mac-mcp/node_modules" "$lib/mac-mcp/node_modules"
(cd "$lib/mac-mcp" && npm prune --omit=dev --ignore-scripts --offline --no-audit --no-fund >/dev/null)
rm -f "$lib/mac-mcp/package-lock.json"
# The scope folders prune leaves behind empty (@types, @vitest, ...).
find "$lib/mac-mcp/node_modules" -mindepth 1 -type d -empty -delete

cp "$repo/config.local.example.json" "$share/"
shopt -s nullglob
skill_files=("$repo"/skills/dist/*.skill)
shopt -u nullglob
if [ ${#skill_files[@]} -gt 0 ]; then
  mkdir -p "$share/skills"
  cp "${skill_files[@]}" "$share/skills/"
fi
cp "$repo/LICENSE" "$repo/README.md" "$doc/"
if [ -f "$repo/NOTICE.md" ]; then cp "$repo/NOTICE.md" "$doc/"; fi

# The launcher. EDIABAS_LOCAL_CONFIG is bridge.json under XDG_CONFIG_HOME when that is an absolute
# path, else under ~/.config: outside the prefix, so an upgrade never replaces the owner's settings.
# With neither absolute it is left unset (the server then stops on the HOME check, B6).
launcher="$prefix/bin/bimmer-bridge-mcp"
{
  echo '#!/bin/sh'
  echo '# bimmer-bridge MCP server (stdio), as installed by dev/stage-install.sh. Sets EDIABASD_PATH and'
  echo '# EDIABAS_LOCAL_CONFIG when they are unset, then runs the server with the node on PATH.'
  echo 'set -e'
  if [ "$absolute" -eq 1 ]; then
    echo "prefix='$prefix'"
  else
    cat <<'FIND'
# The prefix from this script's own path, through any symlinks (Homebrew's bin/, a link in ~/bin).
self="$0"
while [ -L "$self" ]; do
  link="$(readlink "$self")"
  case "$link" in
    /*) self="$link" ;;
    *) self="$(dirname "$self")/$link" ;;
  esac
done
prefix="$(cd "$(dirname "$self")/.." && pwd -P)"
FIND
  fi
  cat <<'REST'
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
exec node "$prefix/libexec/bimmer-bridge/mac-mcp/dist/index.js" "$@"
REST
} > "$launcher"
chmod 755 "$launcher"

# Nothing a release must not hold (Global Constraints): no .NET assembly, no BMW file, no recording
# and no dev package anywhere; and outside node_modules/ (whose runtime packages carry their own
# test fixtures, which are not ours) no golden file or fixture, nothing of third_party/ or the
# watch side, and no owner file.
staged="$(cd "$prefix" && find . \( -type f -o -type l \) | sed 's|^\./||')"
forbidden="$( { printf '%s\n' "$staged" | grep -Ei '\.(dll|exe|prg|grp|pdb|jsonl|gz)$|node_modules/(vitest|typescript|@types)/'
  printf '%s\n' "$staged" | grep -v '/node_modules/' \
    | grep -Ei 'third_party|\.zig-cache|golden|fixtures|vm-(watch|agent|setup)|config\.local\.json$|engine-pin'; } || true)"
[ -z "$forbidden" ] || die "the staged tree holds what a release must not: $(printf '%s\n' "$forbidden" | head -n 5 | paste -sd ' ' -)"

echo "Staged $(tr -d '[:space:]' < "$lib/VERSION") in $prefix$([ "$absolute" -eq 1 ] && echo ' (launcher with the prefix written in)')"
