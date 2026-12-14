#!/usr/bin/env bash
# After the golden writers have run under BIMMER_WRITE_FIXTURES=1, checks that every file under
# dev/golden/ and policy/ says exactly what the commit (HEAD) says. Run from anywhere in the checkout.
# Usage: dev/check-golden-rewrite.sh
#
# A .gz file is compared unpacked: the committed text against the rewritten text. Its bytes are
# not compared, because another machine's compressor (the .NET runtime's zlib on a CI runner) packs
# the same text into other bytes, at the same level and with no time stamp or name in the header.
# Every other file is compared byte for byte. A file git does not track there (a writer wrote a
# new one), or a committed file that is gone, fails too.
# Exit 0 when every file matches; 1 naming each file that does not; 2 when it cannot run.
# Read-only towards git: rev-parse, ls-files, diff and show only (no add, checkout, stash, reset).
set -euo pipefail

if [ "$#" -ne 0 ]; then
  echo "usage: dev/check-golden-rewrite.sh" >&2
  exit 2
fi
root="$(git rev-parse --show-toplevel)" || exit 2
cd "$root"
paths=(dev/golden policy)

bad=0
report() { echo "check-golden-rewrite: $1" >&2; bad=1; }

while IFS= read -r f; do
  [ -n "$f" ] && report "$f: a new file git does not track"
done < <(git ls-files --others --exclude-standard -- "${paths[@]}")

while IFS= read -r f; do
  [ -n "$f" ] || continue
  if [ ! -e "$f" ]; then
    report "$f: committed, and gone"
  elif [[ "$f" == *.gz ]]; then
    committed="$(mktemp)"
    written="$(mktemp)"
    if ! git show "HEAD:$f" | gzip -dc > "$committed"; then
      report "$f: the committed file does not unpack"
    elif ! gzip -dc < "$f" > "$written"; then
      report "$f: the rewritten file does not unpack"
    elif ! cmp -s "$committed" "$written"; then
      report "$f: its unpacked text differs from the commit's"
    else
      echo "check-golden-rewrite: $f: other gzip bytes, the same text" >&2
    fi
    rm -f "$committed" "$written"
  else
    report "$f: differs from the commit"
  fi
done < <(git diff --name-only HEAD -- "${paths[@]}")

if [ "$bad" -ne 0 ]; then exit 1; fi
echo "check-golden-rewrite: every file under ${paths[*]} says what HEAD says"
