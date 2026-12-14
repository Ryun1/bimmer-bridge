#!/usr/bin/env bash
# The ref a release is built from must be the tag v + VERSION, on a commit of main: every job of
# .github/workflows/release.yml runs this first, with $GITHUB_REF.
#
# Usage: dev/check-release-tag.sh REF      (REF as GITHUB_REF gives it: refs/tags/vX.Y.Z)
# Exit 0 when REF is refs/tags/v<VERSION> and the commit it names is origin/main's last commit or
# one before it; 1 when REF is anything else (another version, a branch, a bare name), VERSION is
# not x.y.z, the tag is not in this checkout, the checkout has no refs/remotes/origin/main, or the
# tag's commit is not on it; 2 on a usage error.
#
# The second half reads this checkout only (no fetch): it needs the whole history, which
# release.yml's checkouts fetch (fetch-depth: 0, which also brings every branch). In a shallow
# checkout a commit of main can look as if it were not on main, so the check fails there: closed.
# It does not ask whether CI passed on the commit: `./release.sh` green on the commit, then the
# tag, is the owner's order at the desk (docs/development.md, "Releasing").
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: dev/check-release-tag.sh REF" >&2; exit 2; }
die() { echo "check-release-tag.sh: $*" >&2; exit 1; }

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -f "$repo/VERSION" ] || die "no VERSION file at $repo"
version="$(tr -d '[:space:]' < "$repo/VERSION")"
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "VERSION is not x.y.z: '$version'"
want="refs/tags/v$version"
[ "$1" = "$want" ] || die "the ref is '$1': a release of VERSION $version is built from $want only"

main="refs/remotes/origin/main"
git -C "$repo" rev-parse --git-dir >/dev/null 2>&1 || die "$repo is not a git checkout, so $want cannot be looked up"
commit="$(git -C "$repo" rev-parse --verify --quiet "$want^{commit}")" || die "$want is not in this checkout"
git -C "$repo" rev-parse --verify --quiet "$main^{commit}" >/dev/null \
  || die "this checkout has no $main to hold $want against: it must fetch the whole history (actions/checkout with fetch-depth: 0)"
git -C "$repo" merge-base --is-ancestor "$commit" "$main" \
  || die "$want names commit ${commit:0:12}, which is not on origin/main: a release is built from a commit of main only (in a shallow checkout a commit of main fails here too: fetch-depth: 0)"
echo "check-release-tag.sh: $1 is VERSION $version's tag, on commit ${commit:0:12} of origin/main"
