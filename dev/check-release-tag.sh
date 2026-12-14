#!/usr/bin/env bash
# The ref a release is built from must be the tag v + VERSION: every job of
# .github/workflows/release.yml runs this first, with $GITHUB_REF.
#
# Usage: dev/check-release-tag.sh REF      (REF as GITHUB_REF gives it: refs/tags/vX.Y.Z)
# Exit 0 when REF is refs/tags/v<VERSION>; 1 when it is anything else (another version, a branch,
# a bare name) or VERSION is not x.y.z; 2 on a usage error.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: dev/check-release-tag.sh REF" >&2; exit 2; }
die() { echo "check-release-tag.sh: $*" >&2; exit 1; }

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -f "$repo/VERSION" ] || die "no VERSION file at $repo"
version="$(tr -d '[:space:]' < "$repo/VERSION")"
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "VERSION is not x.y.z: '$version'"
want="refs/tags/v$version"
[ "$1" = "$want" ] || die "the ref is '$1': a release of VERSION $version is built from $want only"
echo "check-release-tag.sh: $1 is VERSION $version's tag"
