#!/usr/bin/env bash
# The source archive of a release: `git archive` of HEAD, under the folder bimmer-bridge-VERSION/,
# written to DIR/NAME.tar.gz (NAME is bimmer-bridge-VERSION unless given). The root .gitattributes
# marks export-ignore what a release does not hold (the watch side, the .NET reference's sources
# and build files); git archive never holds the submodule's files. The archive is then listed and
# refused (removed, exit 1) if it holds any of that all the same, a .ps1, an assembly or a BMW file.
# release.sh, CI ("Release build", "Homebrew formula") and .github/workflows/release.yml use it.
# Read-only git commands only. Prints the archive's path.
#
# Usage: scripts/make-source-archive.sh --out DIR [--name NAME]
# Exit 0 when written; 1 when VERSION is not x.y.z, git fails or the archive holds what a release
# must not; 2 on a usage error.
set -euo pipefail

usage() { echo "usage: scripts/make-source-archive.sh --out DIR [--name NAME]" >&2; exit 2; }
die() { echo "make-source-archive.sh: $*" >&2; exit 1; }

out=""
name=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || usage; out="$2"; shift 2 ;;
    --name) [ $# -ge 2 ] || usage; name="$2"; shift 2 ;;
    *) usage ;;
  esac
done
[ -n "$out" ] || usage
case "$name" in */*) usage ;; esac
unset CDPATH

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -f "$repo/VERSION" ] || die "no VERSION file at $repo"
version="$(tr -d '[:space:]' < "$repo/VERSION")"
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "VERSION is not x.y.z: '$version'"
[ -n "$name" ] || name="bimmer-bridge-$version"

mkdir -p "$out"
out="$(cd "$out" && pwd)"
archive="$out/$name.tar.gz"
rm -f "$archive"
git -C "$repo" archive --format=tar.gz "--prefix=bimmer-bridge-$version/" -o "$archive" HEAD \
  || die "git archive failed in $repo"

listing="$(tar -tzf "$archive")" || { rm -f "$archive"; die "$archive does not list"; }
outside="$(printf '%s\n' "$listing" | grep -v "^bimmer-bridge-$version/" || true)"
bad="$(printf '%s\n' "$listing" | sed "s|^bimmer-bridge-$version/||" \
  | grep -Ei '\.(cs|csproj|sln|ps1|dll|exe|prg|grp)$|^vm-|(^|/)watch/(server|agent|vm-scripts|deploy)(/|$)|(^|/)(serve\.py|test_serve\.py|global\.json|Directory\.Build\.props)$|^third_party/[^/]+/.' || true)"
if [ -n "$outside$bad" ]; then
  rm -f "$archive"
  die "the archive would hold what a release must not (the watch side, .NET sources or build files, a BMW file, the submodule's files, or a path outside bimmer-bridge-$version/): $(printf '%s\n%s\n' "$outside" "$bad" | grep -v '^$' | head -n 5 | paste -sd ' ' -)"
fi
echo "$archive"
