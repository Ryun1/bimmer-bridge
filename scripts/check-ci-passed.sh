#!/usr/bin/env bash
# The commit a release is built from must have a successful CI run: the first job of
# .github/workflows/release.yml runs this after scripts/check-release-tag.sh, with $GITHUB_REF.
#
# Usage: scripts/check-ci-passed.sh REF      (a ref of this checkout, as refs/tags/vX.Y.Z)
# Asks GitHub, with `gh` and its token (GH_TOKEN, which needs actions: read), for ci.yml's runs on the
# commit REF names, in the repository $GITHUB_REPOSITORY (owner/name).
# Exit 0 when one of them, from a push or a manual run, finished with success. A pull request's run
# does not count: it can leave jobs out (scripts/ci-plan.mjs), and it tests the merge into main, not this
# commit. Nor does the weekly scheduled run, which tests whatever main is that day; a failed one
# holds up no release. 1 when there is none (the runs found are named), REF is not in this checkout, or GitHub
# gives no answer or one that cannot be read; 2 on a usage error.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: scripts/check-ci-passed.sh REF" >&2; exit 2; }
die() { echo "check-ci-passed.sh: $*" >&2; exit 1; }

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -n "${GITHUB_REPOSITORY:-}" ] || die "GITHUB_REPOSITORY is not set (owner/name)"
commit="$(git -C "$repo" rev-parse --verify --quiet "$1^{commit}")" || die "$1 is not in this checkout"

answer="$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$commit&per_page=100")" \
  || die "could not ask GitHub for CI's runs on commit ${commit:0:12}, so nothing is released"

# Prints the successful run and exits 0, or prints what was found and exits 1; 3 when the answer is
# not what the API gives.
status=0
found="$(printf '%s' "$answer" | node -e '
  let runs;
  try { runs = JSON.parse(require("node:fs").readFileSync(0, "utf8")).workflow_runs; } catch {}
  if (!Array.isArray(runs)) process.exit(3);
  const here = runs.filter((r) => r?.head_sha === process.argv[1]);
  const passed = here.find((r) => ["push", "workflow_dispatch"].includes(r.event) && r.status === "completed" && r.conclusion === "success");
  if (passed) { console.log(`${passed.id} (${passed.event})`); process.exit(0); }
  console.log(here.map((r) => `${r.id} ${r.event} ${r.conclusion ?? r.status}`).join(", ") || "none");
  process.exit(1);
' "$commit")" || status=$?
case "$status" in
  0) echo "check-ci-passed.sh: CI run $found passed on commit ${commit:0:12}" ;;
  1) die "commit ${commit:0:12} has no successful CI run from a push to main or a manual run (found: $found): a release is built only from a commit CI passed on. If CI is still running, let it finish; then re-run this job" ;;
  *) die "GitHub's answer for commit ${commit:0:12} is not a list of runs, so nothing is released" ;;
esac
