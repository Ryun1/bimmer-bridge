#!/usr/bin/env bash
# Checks what the last job of .github/workflows/release.yml downloaded, before SHA256SUMS is
# written: DIR must hold exactly the assets of VERSION (this tree's), each beside the .sha256 its
# build job wrote (scripts/write-sha256sums.sh --each), and nothing else:
#
#   bimmer-bridge-VERSION.tar.gz                   the source archive (scripts/make-source-archive.sh)
#   bimmer-bridge-VERSION-linux-x86_64.tar.gz      the Linux tarballs (scripts/make-tarball.sh)
#   bimmer-bridge-VERSION-linux-aarch64.tar.gz
#   NAME.skill                                     one per skill: each folder of skills/ with a
#                                                  SKILL.md (scripts/make-skill-files.sh)
#
# Each file is checked against its .sha256 (scripts/write-sha256sums.sh --check-each); a missing,
# extra or empty (0 bytes) file is named. When everything holds, the .sha256 files are removed, leaving only the
# assets for scripts/write-sha256sums.sh DIR. On a failure nothing is removed.
#
# Usage: scripts/check-release-assets.sh DIR
# Exit 0 when DIR holds exactly the assets and each matches; 1 otherwise (named); 2 on a usage error.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: scripts/check-release-assets.sh DIR" >&2; exit 2; }
die() { echo "check-release-assets.sh: $*" >&2; exit 1; }
unset CDPATH
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="$1"
[ -d "$dir" ] || die "$dir is not a folder"

version="$(tr -d '[:space:]' < "$repo/VERSION")"
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "VERSION is \"$version\", not x.y.z"

wanted="bimmer-bridge-$version.tar.gz
bimmer-bridge-$version-linux-x86_64.tar.gz
bimmer-bridge-$version-linux-aarch64.tar.gz"
skills=0
for d in "$repo"/skills/*/; do
  [ -f "$d/SKILL.md" ] || continue
  wanted="$wanted
$(basename "$d").skill"
  skills=$((skills + 1))
done
[ "$skills" -gt 0 ] || die "no skill in $repo/skills/"
wanted="$(printf '%s\n' "$wanted" | LC_ALL=C sort)"

bash "$repo/scripts/write-sha256sums.sh" --check-each "$dir" >/dev/null

found="$(cd "$dir" && find . -mindepth 1 -maxdepth 1 -type f ! -name '*.sha256' | sed 's|^\./||' | LC_ALL=C sort)"
missing="$(LC_ALL=C comm -23 <(printf '%s\n' "$wanted") <(printf '%s\n' "$found"))"
extra="$(LC_ALL=C comm -13 <(printf '%s\n' "$wanted") <(printf '%s\n' "$found"))"
[ -z "$missing" ] || die "missing from $dir: $(printf '%s\n' "$missing" | paste -sd ' ' -)"
[ -z "$extra" ] || die "not a release asset, in $dir: $(printf '%s\n' "$extra" | paste -sd ' ' -)"
# A build job that wrote an empty file also wrote a .sha256 that matches it: refused here by name.
empty="$(printf '%s\n' "$wanted" | while IFS= read -r f; do [ -s "$dir/$f" ] || printf '%s\n' "$f"; done)"
[ -z "$empty" ] || die "empty (0 bytes) in $dir: $(printf '%s\n' "$empty" | paste -sd ' ' -)"

printf '%s\n' "$wanted" | while IFS= read -r f; do
  rm -f "$dir/$f.sha256"
done
printf '%s\n' "$wanted" | sed 's/$/: present, and as its build job wrote it/'
