#!/usr/bin/env bash
# A release's checksums, in sha256sum's format ("<sha256>  <name>"). A release's assets are flat:
# a subfolder is refused in every mode.
#
#   DIR               writes DIR/SHA256SUMS: one line per file in DIR (every one but SHA256SUMS
#                     itself), sorted by name, then checks the files against it. Refused while a
#                     .sha256 is still in DIR. `sha256sum -c SHA256SUMS` (or `shasum -a 256 -c`)
#                     checks a download.
#   --each DIR        writes <file>.sha256 beside each file in DIR: a build job's artifact carries
#                     its own checksums to the jobs that download it.
#   --check-each DIR  checks every file in DIR against its .sha256 (which must name that file),
#                     and fails on a file without one or a .sha256 without its file.
#
# .github/workflows/release.yml: each build job runs --each on what it uploads; the linux job runs
# --check-each on the source archive it downloads; the last job runs scripts/check-release-assets.sh
# (which runs --check-each) and then this script on the assets, before the draft release is made.
#
# Usage: scripts/write-sha256sums.sh [--each | --check-each] DIR
# Exit 0 when written (and checked) or checked; 1 when DIR is not a folder, holds no file, holds a
# folder or a checksum does not hold (each named); 2 on a usage error.
set -euo pipefail

usage() { echo "usage: scripts/write-sha256sums.sh [--each | --check-each] DIR" >&2; exit 2; }
die() { echo "write-sha256sums.sh: $*" >&2; exit 1; }
mode=sums
case "${1-}" in
  --each) mode=each; shift ;;
  --check-each) mode=check; shift ;;
  -*) usage ;;
esac
[ $# -eq 1 ] || usage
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
hash_of() { sum -- "$1" | awk '{ print $1 }'; }

[ "$mode" != sums ] || rm -f SHA256SUMS.partial
folders="$(find . -mindepth 1 -maxdepth 1 ! -type f | sed 's|^\./||')"
[ -z "$folders" ] || die "$dir holds more than files (release assets are flat): $(printf '%s\n' "$folders" | paste -sd ' ' -)"
# The files a checksum is for: every one but SHA256SUMS and the .sha256 files.
files="$(find . -mindepth 1 -maxdepth 1 -type f ! -name SHA256SUMS ! -name '*.sha256' | sed 's|^\./||' | LC_ALL=C sort)"
sidecars="$(find . -mindepth 1 -maxdepth 1 -type f -name '*.sha256' | sed 's|^\./||' | LC_ALL=C sort)"
[ -n "$files" ] || die "$dir holds no file"

case "$mode" in
  each)
    printf '%s\n' "$files" | while IFS= read -r f; do
      printf '%s  %s\n' "$(hash_of "$f")" "$f" > "$f.sha256.partial"
      mv "$f.sha256.partial" "$f.sha256"
      echo "$f.sha256"
    done
    ;;
  check)
    bad=""
    while IFS= read -r f; do
      if [ ! -f "$f.sha256" ]; then
        bad="$bad$f: no $f.sha256 beside it"$'\n'
        continue
      fi
      want="$(cat "$f.sha256")"
      got="$(hash_of "$f")  $f"
      [ "$want" = "$got" ] || bad="$bad$f: does not match $f.sha256 (it holds \"$want\"; the file is \"$got\")"$'\n'
    done <<<"$files"
    if [ -n "$sidecars" ]; then
      while IFS= read -r s; do
        [ -f "${s%.sha256}" ] || bad="$bad$s: its file ${s%.sha256} is not there"$'\n'
      done <<<"$sidecars"
    fi
    [ -z "$bad" ] || die "in $dir:"$'\n'"$(printf '%s' "$bad" | sed 's/^/  /')"
    printf '%s\n' "$files" | sed 's/$/: checked against its .sha256/'
    ;;
  sums)
    [ -z "$sidecars" ] || die "$dir still holds .sha256 files (scripts/check-release-assets.sh removes them once checked): $(printf '%s\n' "$sidecars" | paste -sd ' ' -)"
    printf '%s\n' "$files" | while IFS= read -r f; do
      printf '%s  %s\n' "$(hash_of "$f")" "$f"
    done > SHA256SUMS.partial
    mv SHA256SUMS.partial SHA256SUMS
    sum -c SHA256SUMS >/dev/null || die "$dir/SHA256SUMS does not check"
    cat SHA256SUMS
    ;;
esac
