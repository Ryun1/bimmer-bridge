#!/usr/bin/env bash
# After the golden writers have run under BIMMER_WRITE_FIXTURES=1, checks that every file under
# policy/cases/golden/ and policy/ says exactly what the commit (HEAD) says. Run from anywhere in the checkout.
# Usage: scripts/check-golden-rewrite.sh
#
# A .gz file is compared unpacked: the committed text against the rewritten text. Its bytes are
# not compared, because another machine's compressor (the .NET runtime's zlib on a CI runner) packs
# the same text into other bytes, at the same level and with no time stamp or name in the header.
# Every other file is compared byte for byte. A file git does not track there (a writer wrote a
# new one), or a committed file that is gone, fails too.
# Exit 0 when every file matches (it prints how many it compared); 1 naming each file that does
# not; 2 when it cannot check: policy/cases/golden or policy missing, no tracked file there, or git failed.
# Read-only towards git: rev-parse, ls-files, diff and show only (no add, checkout, stash, reset).
set -euo pipefail

if [ "$#" -ne 0 ]; then
  echo "usage: scripts/check-golden-rewrite.sh" >&2
  exit 2
fi
root="$(git rev-parse --show-toplevel)" || exit 2
cd "$root"
paths=(policy/cases/golden policy)
for p in "${paths[@]}"; do
  if [ ! -d "$p" ]; then
    echo "check-golden-rewrite: $p is not here: nothing to check" >&2
    exit 2
  fi
done

# Each listing is written to a file first, NUL-separated (a path that is not ASCII comes back as
# it is, not quoted), so a git failure stops the check instead of reading as an empty list.
lists="$(mktemp -d)"
trap 'rm -rf "$lists"' EXIT
listing() {
  local name="$1"
  shift
  if ! git "$@" > "$lists/$name"; then
    echo "check-golden-rewrite: git $* failed: nothing was checked" >&2
    exit 2
  fi
}
listing tracked ls-tree -r -z --name-only HEAD -- "${paths[@]}"
listing untracked ls-files -z --others --exclude-standard -- "${paths[@]}"
listing changed diff -z --name-only HEAD -- "${paths[@]}"
tracked="$(tr -cd '\0' < "$lists/tracked" | wc -c | tr -d ' ')"
if [ "$tracked" -eq 0 ]; then
  echo "check-golden-rewrite: HEAD has no tracked file under ${paths[*]}: nothing to check" >&2
  exit 2
fi

bad=0
report() { echo "check-golden-rewrite: $1" >&2; bad=1; }

while IFS= read -r -d '' f; do
  report "$f: a new file git does not track"
done < "$lists/untracked"

while IFS= read -r -d '' f; do
  if [ ! -e "$f" ]; then
    report "$f: committed, and gone"
  elif [[ "$f" == *.gz ]]; then
    committed="$lists/committed"
    written="$lists/written"
    if ! git show "HEAD:$f" | gzip -dc > "$committed"; then
      report "$f: the committed file does not unpack"
    elif ! gzip -dc < "$f" > "$written"; then
      report "$f: the rewritten file does not unpack"
    elif ! cmp -s "$committed" "$written"; then
      report "$f: its unpacked text differs from the commit's"
    else
      echo "check-golden-rewrite: $f: other gzip bytes, the same text" >&2
    fi
  else
    report "$f: differs from the commit"
  fi
done < "$lists/changed"

if [ "$bad" -ne 0 ]; then exit 1; fi
echo "check-golden-rewrite: $tracked files under ${paths[*]} say what HEAD says"
