#!/usr/bin/env bash
# scripts/fuzz-progress.sh: whether a Zig 0.16 fuzz run is stuck or slow, for .github/workflows/fuzz.yml.
#
#   scripts/fuzz-progress.sh count CACHE_DIR           prints the fuzzer's run counter, or "-" before it exists
#   scripts/fuzz-progress.sh sample CACHE_DIR SAMPLES  every FUZZ_SAMPLE_SECONDS (60) appends "TIME COUNT" to
#                                                  SAMPLES and prints it; runs until it is sent TERM
#   scripts/fuzz-progress.sh verdict SAMPLES RUNS      prints the last samples and one line: "counter frozen
#                                                  at N since TIME" or "counter still moving ...: too slow
#                                                  for RUNS runs" (or that it never started counting)
#
# The counter (read in Zig 0.16.0's lib/zig/fuzzer.zig and std/Build/abi.zig): each fuzzed test
# binary maps CACHE_DIR/v/<its coverage digest in hex> shared, and the file starts with
# abi.SeenPcsHeader, whose first field, n_runs (a usize, native byte order), the fuzzer adds 1 to
# after every run. `count` sums the first 8 bytes of each file there, read with od as an unsigned
# 64-bit number, so it counts the runs of every fuzz process using that cache. It reads only; it
# opens nothing the fuzzer writes to for writing.
set -euo pipefail

count() {
  local dir="$1/v" total=0 any=0 f n
  if [ -d "$dir" ]; then
    for f in "$dir"/*; do
      [ -f "$f" ] || continue
      n=$(od -An -t u8 -N8 "$f" 2>/dev/null | tr -d ' ') || n=""
      [[ "$n" =~ ^[0-9]+$ ]] || continue
      total=$((total + n)); any=1
    done
  fi
  if [ "$any" -eq 1 ]; then echo "$total"; else echo "-"; fi
}

sample() {
  local cache="$1" out="$2" every="${FUZZ_SAMPLE_SECONDS:-60}" s="" line
  # A TERM or INT ends the wait at once and takes the sleep with it, so nothing is left behind
  # holding the step's output open.
  trap '[ -n "$s" ] && kill "$s" 2>/dev/null; exit 0' TERM INT
  while :; do
    line="$(date -u +%Y-%m-%dT%H:%M:%SZ) $(count "$cache")"
    echo "$line" >> "$out"
    echo "fuzz progress: $line"
    sleep "$every" & s=$!
    wait "$s" || true
    s=""
  done
}

verdict() {
  local samples="$1" runs="$2"
  if [ ! -s "$samples" ]; then echo "no progress samples: the sampler did not run"; return 0; fi
  echo "last progress samples (UTC time, runs counted):"
  tail -n 5 "$samples" | sed 's/^/  /'
  awk -v runs="$runs" '
    $2 ~ /^[0-9]+$/ { t[++n] = $1; c[n] = $2 }
    END {
      if (n == 0) { print "counter never started: no coverage file (still building, or the fuzzer never ran)"; exit }
      if (n == 1) { print "counter " c[1] " at " t[1] ", one sample only: cannot tell frozen from moving"; exit }
      if (c[n] == c[n-1]) {
        i = n; while (i > 1 && c[i-1] == c[n]) i--
        print "counter frozen at " c[n] " since " t[i]
      } else {
        print "counter still moving (" c[n-1] " at " t[n-1] ", " c[n] " at " t[n] "): too slow for " runs " runs"
      }
    }' "$samples"
}

case "${1:-}" in
  count) [ $# -eq 2 ] || { echo "usage: $0 count CACHE_DIR" >&2; exit 2; }; count "$2" ;;
  sample) [ $# -eq 3 ] || { echo "usage: $0 sample CACHE_DIR SAMPLES" >&2; exit 2; }; sample "$2" "$3" ;;
  verdict) [ $# -eq 3 ] || { echo "usage: $0 verdict SAMPLES RUNS" >&2; exit 2; }; verdict "$2" "$3" ;;
  *) echo "usage: $0 count|sample|verdict ..." >&2; exit 2 ;;
esac
