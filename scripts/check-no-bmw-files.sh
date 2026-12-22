#!/usr/bin/env bash
# Fails if any path tracked in this repo (not recursing into submodules) is a BMW
# SGBD or library file: .prg, .grp or .lib, in any case. Run before every commit.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
# --cached includes staged additions; a submodule is one gitlink entry, never its contents.
# -z: without it git quotes a name that is not plain ASCII ("Pr\303\274f.prg"), and the closing
# quote hides the extension. In the C locale, tr and grep take a name that is not UTF-8 too.
found=$(git ls-files --cached -z | LC_ALL=C tr '\0' '\n' | LC_ALL=C grep -iE '\.(prg|grp|lib)$' || true)
if [ -n "$found" ]; then
  echo "BMW files are tracked; remove them before committing:" >&2
  printf '%s\n' "$found" >&2
  exit 1
fi
exit 0
