#!/usr/bin/env bash
# Builds a binary tarball of the installed layout from a source archive (scripts/make-source-archive.sh)
# on this machine, and proves it: OUT/bimmer-bridge-VERSION-OS-ARCH.tar.gz, OS linux or macos (from
# uname), ARCH x86_64 or aarch64. .github/workflows/release.yml makes the two Linux
# tarballs with it, and scripts/release.sh one for the machine it runs on; CI's "Release build" jobs
# run it on every pull request on Linux, and on macOS on main (whose tarball is not released: the
# formula builds from source there).
#
# In a temp folder it unpacks the archive (no submodule, no .NET, no owner file), builds kline/ and
# ediabasd/ with `zig build -Doptimize=ReleaseSafe` (each runs its tests first and installs nothing
# if one fails; the skipped counts are held to the kline-archive and ediabasd-archive pins of
# scripts/skips.json), the MCP server (npm ci --ignore-scripts, npm run build), the skill files and, on
# macOS only, the obd-ble helper (obd-ble/build.sh, which needs swiftc), lays them out with
# the archive's scripts/stage-install.sh under bimmer-bridge-VERSION-OS-ARCH/ and packs that folder.
# Then it holds the tarball's listing (tar -tzf) to what a release must not hold (stage-install.sh
# --check-list), unpacks it in another folder and checks the unpacked tree: every path of the
# layout, --check-only, the engine's `health` on a config that names no device (engine
# ediabasd-zig, this version, its gate matching) and the MCP server started as a user starts it
# (scripts/check-staged-server.mjs). Nothing talks to a cable. The temp folder is removed at the end;
# a tarball that failed a check is removed too.
#
# Usage: scripts/make-tarball.sh --source DIR/bimmer-bridge-x.y.z.tar.gz --out DIR
# Exit 0 when the tarball is written and passes; 1 on any failure (named); 2 on a usage error.
set -euo pipefail

usage() { echo "usage: scripts/make-tarball.sh --source DIR/bimmer-bridge-x.y.z.tar.gz --out DIR" >&2; exit 2; }
die() { echo "make-tarball.sh: $*" >&2; exit 1; }
step() { printf '\n==> %s\n' "$*"; }

source_archive=""
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --source) [ $# -ge 2 ] || usage; source_archive="$2"; shift 2 ;;
    --out) [ $# -ge 2 ] || usage; out="$2"; shift 2 ;;
    *) usage ;;
  esac
done
[ -n "$source_archive" ] && [ -n "$out" ] || usage
unset CDPATH

[ -f "$source_archive" ] || die "no source archive at $source_archive"
base="$(basename "$source_archive")"
version="${base#bimmer-bridge-}"
version="${version%.tar.gz}"
case "$base" in bimmer-bridge-*.tar.gz) ;; *) version="" ;; esac
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || die "$source_archive is not named bimmer-bridge-x.y.z.tar.gz (scripts/make-source-archive.sh names it so)"

# Homebrew's zig moves on; a newer one must not silently build a different engine. The version is
# scripts/zig-pin.json's (scripts/fetch-zig.sh fetches that Zig and checks its SHA-256).
zig_wanted="$(sed -n 's/^  "version": "\([^"]*\)",$/\1/p' "$(dirname "${BASH_SOURCE[0]}")/zig-pin.json")"
[ -n "$zig_wanted" ] || die "no version in scripts/zig-pin.json"
zig_found="$(zig version 2>/dev/null || echo "not found")"
[ "$zig_found" = "$zig_wanted" ] || die "zig is $zig_found; the release needs $zig_wanted"
for tool in node npm tar zip; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found"
done
case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=macos ;;
  *) die "no tarball for $(uname -s): linux and macos only" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x86_64 ;;
  aarch64 | arm64) arch=aarch64 ;;
  *) die "no tarball for $(uname -m): x86_64 and aarch64 only" ;;
esac
if [ "$os" = macos ]; then
  # As xcrun finds it: /usr/bin/swiftc is a shim that is there without the Command Line Tools.
  # xcrun's own stderr follows the message: it also fails with Xcode there but its licence not
  # accepted, and then says so.
  if ! xcrun_err="$(xcrun --find swiftc 2>&1 >/dev/null)"; then
    echo "make-tarball.sh: swiftc not found: the obd-ble helper needs it on macOS (install the Xcode Command Line Tools: xcode-select --install)" >&2
    [ -z "$xcrun_err" ] || echo "$xcrun_err" >&2
    exit 1
  fi
fi
if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | awk '{print $1}'; }
else
  sha256() { shasum -a 256 "$1" | awk '{print $1}'; }
fi

name="bimmer-bridge-$version-$os-$arch"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
tarball="$out/$name.tar.gz"
work="$(mktemp -d "${TMPDIR:-/tmp}/make-tarball.XXXXXX")"
work="$(cd "$work" && pwd -P)"
passed=0
cleanup() {
  rm -rf "$work"
  if [ "$passed" -ne 1 ]; then rm -f "$tarball"; fi
}
trap cleanup EXIT

step "Unpacking $source_archive"
tar -xzf "$source_archive" -C "$work"
src="$work/bimmer-bridge-$version"
[ -d "$src" ] || die "$source_archive holds no folder bimmer-bridge-$version/"
[ "$(tr -d '[:space:]' < "$src/VERSION")" = "$version" ] || die "the archive's VERSION is not $version"
if [ -n "$(ls -A "$src/third_party/ediabaslib" 2>/dev/null)" ]; then die "the archive holds the submodule's files"; fi

step "Building kline/ and ediabasd/ in ReleaseSafe (tests first; skipped counts held to their archive pins, $os)"
for component in kline ediabasd; do
  (cd "$src/$component" && zig build -Doptimize=ReleaseSafe --summary all) 2>&1 | tee "$work/$component.log"
  "$src/scripts/check-skips.sh" "$component-archive" "$os" < "$work/$component.log"
done

step "Building the MCP server and the skill files"
# No package's install script runs (only fsevents, a dev package, has one; release.sh's npm ci too).
(cd "$src/server" && npm ci --ignore-scripts --no-audit --no-fund && npm run build)
bash "$src/skills/install.sh" --no-link
if [ "$os" = macos ]; then
  step "Building the obd-ble helper (macOS only)"
  "$src/obd-ble/build.sh"
fi

step "Staging $name"
bash "$src/scripts/stage-install.sh" --prefix "$work/$name"

step "Packing $tarball"
rm -f "$tarball"
(cd "$work" && tar -czf "$tarball" "$name")

step "What the tarball holds (tar -tzf)"
listing="$(tar -tzf "$tarball")" || die "$tarball does not list"
outside="$(printf '%s\n' "$listing" | grep -v "^$name/" | grep -vx "$name" || true)"
[ -z "$outside" ] || die "$tarball holds paths outside $name/: $(printf '%s\n' "$outside" | head -n 5 | paste -sd ' ' -)"
printf '%s\n' "$listing" | sed "s|^$name/||" | grep -v '^$' | bash "$src/scripts/stage-install.sh" --check-list

step "The tarball unpacked in another folder"
mkdir "$work/unpacked"
tar -xzf "$tarball" -C "$work/unpacked"
u="$work/unpacked/$name"
for f in bin/ediabasd bin/kline bin/bimmer-bridge-mcp bin/bimmer-bridge-obdlog bin/bimmer-bridge-setup; do
  [ -x "$u/$f" ] || die "the unpacked tree has no executable $f"
done
if [ "$os" = macos ]; then
  [ -x "$u/libexec/bimmer-bridge/obd-ble" ] || die "the unpacked tree has no executable libexec/bimmer-bridge/obd-ble"
  [ ! -e "$u/bin/obd-ble" ] || die "the unpacked tree has bin/obd-ble: the helper belongs under libexec/bimmer-bridge/ only"
fi
for f in libexec/bimmer-bridge/VERSION libexec/bimmer-bridge/policy/policy.json libexec/bimmer-bridge/policy/deny-reasons.json \
  libexec/bimmer-bridge/policy/telegrams.json libexec/bimmer-bridge/policy/obd.json libexec/bimmer-bridge/server/dist/index.js libexec/bimmer-bridge/server/dist/obdlog.js libexec/bimmer-bridge/server/dist/obdlogd.js libexec/bimmer-bridge/server/dist/setup.js libexec/bimmer-bridge/server/package.json \
  share/bimmer-bridge/config.local.example.json share/doc/bimmer-bridge/LICENSE share/doc/bimmer-bridge/NOTICE.md \
  share/doc/bimmer-bridge/README.md; do
  [ -f "$u/$f" ] || die "the unpacked tree has no $f"
done
ls "$u"/share/bimmer-bridge/skills/*.skill >/dev/null 2>&1 || die "the unpacked tree has no share/bimmer-bridge/skills/*.skill"
bash "$src/scripts/stage-install.sh" --check-only "$u"

# On a config that names no device: health never opens the cable, and the bare environment shows
# the binary needs nothing from this one.
h="$work/health"
mkdir -p "$h/Ecu" "$h/state" "$h/config"
printf '{"ecuPath": "%s/Ecu", "port": "/dev/does-not-exist-ediabasd", "stateDir": "%s/state"}\n' "$h" "$h" > "$h/config.json"
env -i PATH=/usr/bin:/bin HOME="$h" XDG_CONFIG_HOME="$h/config" XDG_STATE_HOME="$h/state" \
  "$u/bin/ediabasd" health --config "$h/config.json" > "$h/health.json" || die "the unpacked bin/ediabasd health failed"
health_line="$(node -e '
  const h = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const bad = [];
  if (h.engine !== "ediabasd-zig") bad.push(`engine ${h.engine}`);
  if (h.version !== process.argv[2]) bad.push(`version ${h.version}`);
  if (h.gate?.matches !== true) bad.push(`gate ${JSON.stringify(h.gate)}`);
  if (bad.length) { console.error(bad.join(", ")); process.exit(1); }
  console.log(`${h.engine} ${h.version}, libkline ${h.kline}, policy v${h.policyVersion}, gate rule v${h.gate.ruleVersion} matching`);
' "$h/health.json" "$version")" || die "the unpacked engine's health is not this release's: $(cat "$h/health.json")"
echo "health: $health_line"
node "$src/scripts/check-staged-server.mjs" "$u"

passed=1
step "Done"
echo "Tarball: $tarball ($(du -h "$tarball" | awk '{print $1}'))"
echo "SHA-256: $(sha256 "$tarball")"
echo "Engine:  $health_line"
