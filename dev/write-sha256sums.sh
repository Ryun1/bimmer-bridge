#!/usr/bin/env bash
# Writes DIR/SHA256SUMS: one line per file in DIR (every one but SHA256SUMS itself), sorted by name,
# in sha256sum's format ("<sha256>  <name>"), then checks the files against it. A release's assets
# are flat: a subfolder is refused. .github/workflows/release.yml runs it on the assets before
# the draft release is made; `sha256sum -c SHA256SUMS` (or `shasum -a 256 -c`) checks a download.
#
# Usage: dev/write-sha256sums.sh DIR
# Exit 0 when written and checked; 1 when DIR is not a folder, holds no file or holds a folder;
# 2 on a usage error.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: dev/write-sha256sums.sh DIR" >&2; exit 2; }
die() { echo "write-sha256sums.sh: $*" >&2; exit 1; }
dir="$1"
[ -d "$dir" ] || die "$dir is not a folder"
unset CDPATH
cd "$dir"

if command -v sha256sum >/dev/null 2>&1; then
  sum() { sha256sum "$@"; }
elif command -v shasum >/dev/null 2>&1; then
  sum() { shasum -a 256 "$@"; }
else
  die "neither sha256sum nor shasum was found"
fi

rm -f SHA256SUMS.partial
folders="$(find . -mindepth 1 -maxdepth 1 ! -type f | sed 's|^\./||')"
[ -z "$folders" ] || die "$dir holds more than files (release assets are flat): $(printf '%s\n' "$folders" | paste -sd ' ' -)"
files="$(find . -mindepth 1 -maxdepth 1 -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort)"
[ -n "$files" ] || die "$dir holds no file"

printf '%s\n' "$files" | while IFS= read -r f; do
  sum -- "$f" | awk -v f="$f" '{ printf "%s  %s\n", $1, f }'
done > SHA256SUMS.partial
mv SHA256SUMS.partial SHA256SUMS
sum -c SHA256SUMS >/dev/null || die "$dir/SHA256SUMS does not check"
cat SHA256SUMS
