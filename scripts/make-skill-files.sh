#!/usr/bin/env bash
# Builds the .skill files a release uploads into OUT: one NAME.skill per folder of skills/ with a
# SKILL.md, built by skills/install.sh --no-link (into skills/dist/, git-ignored) and copied by
# name, so a stale file left in skills/dist/ is never uploaded. Links nothing into ~/.claude.
# .github/workflows/release.yml's source job runs it; so do scripts/release.sh and CI's "Release
# build" job.
#
# Usage: scripts/make-skill-files.sh --out DIR
# Exit 0 with each file's path printed; 1 when a skill file was not built; 2 on a usage error.
set -euo pipefail

usage() { echo "usage: scripts/make-skill-files.sh --out DIR" >&2; exit 2; }
die() { echo "make-skill-files.sh: $*" >&2; exit 1; }
[ $# -eq 2 ] && [ "$1" = "--out" ] && [ -n "$2" ] || usage
unset CDPATH
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

bash "$repo/skills/install.sh" --no-link >&2
mkdir -p "$2"
out="$(cd "$2" && pwd)"
n=0
for d in "$repo"/skills/*/; do
  [ -f "$d/SKILL.md" ] || continue
  name="$(basename "$d")"
  [ -f "$repo/skills/dist/$name.skill" ] || die "skills/install.sh built no skills/dist/$name.skill"
  cp "$repo/skills/dist/$name.skill" "$out/$name.skill"
  echo "$out/$name.skill"
  n=$((n + 1))
done
[ "$n" -gt 0 ] || die "no skill in $repo/skills/"
