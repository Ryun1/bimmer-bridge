#!/usr/bin/env bash
# Fetches the pinned Zig (scripts/zig-pin.json) for this machine's platform into DIR, checks the
# tarball's SHA-256 against the pin before unpacking it, and prints the folder that holds the zig
# binary (one line on stdout; a workflow appends it to $GITHUB_PATH). A mismatch fails before
# anything is unpacked, and the download is removed. .github/workflows/release.yml gets its Zig
# this way (no third-party action), and so does CI's "Release build" job on every change.
#
# Usage: scripts/fetch-zig.sh DIR
# Needs curl, tar with xz, node (to read the pin) and sha256sum or shasum. It reads only the
# zig-pin.json beside it: nothing on the command line or in the environment names another (the
# tests run a copy beside a stand-in pin).
# Exit 0 with the folder printed; 1 on an unknown platform, a failed download, a checksum
# mismatch or a zig that does not report the pinned version; 2 on a usage error.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: scripts/fetch-zig.sh DIR" >&2; exit 2; }
die() { echo "fetch-zig.sh: $*" >&2; exit 1; }
unset CDPATH
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pin="$here/zig-pin.json"

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=macos ;;
  *) die "no pinned Zig for $(uname -s)" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x86_64 ;;
  aarch64 | arm64) arch=aarch64 ;;
  *) die "no pinned Zig for $(uname -m)" ;;
esac
platform="$arch-$os"

read_pin() {
  node -e '
    const p = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const t = p.tarballs?.[process.argv[2]];
    if (typeof p.version !== "string" || !t || typeof t.url !== "string" || !/^[0-9a-f]{64}$/.test(t.sha256 ?? "")) process.exit(1);
    console.log(`${p.version} ${t.url} ${t.sha256}`);
  ' "$pin" "$platform"
}
line="$(read_pin)" || die "$pin has no version, url and sha256 for $platform"
read -r version url want <<<"$line"

if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | awk '{print $1}'; }
else
  sha256() { shasum -a 256 "$1" | awk '{print $1}'; }
fi

mkdir -p "$1"
dir="$(cd "$1" && pwd)"
tarball="$dir/zig-$platform-$version.tar.xz"
rm -f "$tarball"
curl -fsSL --retry 3 -o "$tarball" "$url" || { rm -f "$tarball"; die "could not download $url"; }
got="$(sha256 "$tarball")"
if [ "$got" != "$want" ]; then
  rm -f "$tarball"
  die "SHA-256 of $url is $got, not the pinned $want: nothing was unpacked"
fi
tar -xJf "$tarball" -C "$dir"
rm -f "$tarball"
bin="$dir/zig-$platform-$version"
[ -x "$bin/zig" ] || die "$url holds no zig-$platform-$version/zig"
found="$("$bin/zig" version 2>/dev/null || echo unknown)"
[ "$found" = "$version" ] || die "$bin/zig reports $found, not $version"
echo "fetch-zig.sh: zig $version for $platform, SHA-256 $want checked" >&2
echo "$bin"
