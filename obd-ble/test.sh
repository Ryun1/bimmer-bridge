#!/usr/bin/env bash
# Builds obd-ble and checks it against its contract, with no reader present.
# Usage: obd-ble/test.sh
#        OBD_BLE_BT_TESTS=1 obd-ble/test.sh   also runs the two checks that use Bluetooth
#                                             (it must be on and allowed for the calling app)
# Exit 0 when every check passes; 1 when any fails (each failure is named on stderr).
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
bin="$here/out/obd-ble"
failed=0
pass() { echo "ok   $1"; }
fail() { echo "FAIL $1" >&2; failed=1; }

"$here/build.sh" || { echo "FAIL build" >&2; exit 1; }

# --version: exactly the contract line.
out="$("$bin" --version)"; code=$?
if [ "$code" -eq 0 ] && [ "$out" = "obd-ble contract 1" ]; then pass "--version"; else fail "--version (exit $code, printed '$out')"; fi

# --self-test: exit 0, no FAIL line.
out="$("$bin" --self-test 2>&1)"; code=$?
if [ "$code" -eq 0 ] && ! grep -q '^FAIL' <<<"$out"; then
  pass "--self-test ($(grep -c '^ok' <<<"$out") checks)"
else
  echo "$out" | grep '^FAIL' >&2
  fail "--self-test (exit $code)"
fi

# No arguments: usage, exit 64, one line on stderr.
err="$("$bin" 2>&1 >/dev/null </dev/null)"; code=$?
if [ "$code" -eq 64 ] && [ "$(printf '%s\n' "$err" | wc -l | tr -d ' ')" = 1 ]; then
  pass "no arguments exits 64"
else
  fail "no arguments (exit $code, stderr '$err')"
fi

if [ "${OBD_BLE_BT_TESTS:-}" = "1" ]; then
  tmp="$(mktemp -d /tmp/obd-ble-test.XXXXXX)"

  # A reader that is not there, stdin held open and nothing sent: exit 2 within 6 s, with an end event.
  # Timed inside the pipeline: the pipeline itself lasts as long as sleep does.
  sleep 8 | {
    start=$(date +%s)
    "$bin" --name NOSUCHREADER-zz --timeout-ms 3000 >"$tmp/out" 2>"$tmp/err"
    echo "$? $(( $(date +%s) - start ))" >"$tmp/result"
  }
  read -r code took <"$tmp/result"
  if [ "$code" -eq 2 ] && [ "$took" -le 6 ] && grep -q '"event":"end"' "$tmp/err" && [ ! -s "$tmp/out" ]; then
    pass "reader not found exits 2 in ${took} s"
  else
    fail "reader not found (exit $code after ${took} s; stderr: $(cat "$tmp/err"))"
  fi

  # The same with stdin ended at once: exit 0 within 3 s, with an end event.
  start=$(date +%s)
  "$bin" --name NOSUCHREADER-zz --timeout-ms 3000 </dev/null >"$tmp/out" 2>"$tmp/err"; code=$?
  took=$(( $(date +%s) - start ))
  if [ "$code" -eq 0 ] && [ "$took" -le 3 ] && grep -q '"event":"end"' "$tmp/err" && [ ! -s "$tmp/out" ]; then
    pass "stdin ended exits 0 in ${took} s"
  else
    fail "stdin ended (exit $code after ${took} s; stderr: $(cat "$tmp/err"))"
  fi
  rm -f "$tmp/out" "$tmp/err" "$tmp/result"; rmdir "$tmp"
else
  echo "skip the Bluetooth checks (set OBD_BLE_BT_TESTS=1 to run them)"
fi

if [ "$failed" -ne 0 ]; then echo "obd-ble/test.sh: FAILED" >&2; exit 1; fi
echo "obd-ble/test.sh: all checks passed"
