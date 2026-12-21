#!/usr/bin/env bash
# Runs the Zig suites (kline, gate, ediabasd) on Linux, in a Docker container (from the Mac, or CI).
# Usage: scripts/linux-suite.sh [kline|gate|ediabasd|all]     (no argument: all)
#
# Platform linux/arm64 unless LINUX_SUITE_PLATFORM says otherwise (linux/amd64 runs emulated on an
# Apple Silicon Mac, slowly, and there kline's test build stops in Zig's translate-c with "rosetta
# error: bss_size overflow", an emulator fault; gate and ediabasd pass). Zig 0.16.0 is fetched once
# into the Docker volume bimmer-bridge-zig and its SHA-256 checked against scripts/zig-pin.json's.
# The suites run with no network, on a copy of the repo inside the container (a case-sensitive
# folder; nothing is written to the host's checkout), as an ordinary user, not root (root reads a file of mode
# 0, which a latch test relies on not). The ediabasd suite fails if any of its tests is skipped: on
# Linux none may be, and its case-sensitive folder tests run nowhere else. No USB device is passed
# in: Docker Desktop cannot (docs/history/results/m0-results.md, section 7). CI runs this script too.
# Exit 0 when every suite it ran passed, 1 when one failed, 2 when it could not run them.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
image="debian:bookworm"
volume="bimmer-bridge-zig"
platform="${LINUX_SUITE_PLATFORM:-linux/arm64}"

# The version, URL and SHA-256 from scripts/zig-pin.json (ziglang.org's index), the one place they are pinned.
case "$platform" in
  linux/arm64) zig_arch="aarch64" ;;
  linux/amd64) zig_arch="x86_64" ;;
  *) echo "linux-suite: LINUX_SUITE_PLATFORM must be linux/arm64 or linux/amd64, not $platform" >&2; exit 2 ;;
esac
zig_pin="$(node -e '
  const p = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const t = p.tarballs[process.argv[2]];
  console.log(`${p.version} ${t.url} ${t.sha256}`);
' "$repo/scripts/zig-pin.json" "$zig_arch-linux")" \
  || { echo "linux-suite: scripts/zig-pin.json has no $zig_arch-linux tarball" >&2; exit 2; }
read -r zig_version zig_url zig_sha256 <<<"$zig_pin"
zig_stem="zig-$zig_arch-linux-$zig_version"

case "${1:-all}" in
  all) suites="kline gate ediabasd" ;;
  kline | gate | ediabasd) suites="$1" ;;
  *) echo "usage: scripts/linux-suite.sh [kline|gate|ediabasd|all]" >&2; exit 2 ;;
esac
if [ "$#" -gt 1 ]; then echo "usage: scripts/linux-suite.sh [kline|gate|ediabasd|all]" >&2; exit 2; fi

if ! command -v docker >/dev/null 2>&1; then
  echo "linux-suite: docker is not on PATH" >&2
  exit 2
fi
if [ ! -d "$repo/third_party/ediabaslib/EdiabasLib/Test/Ecu" ]; then
  echo "linux-suite: third_party/ediabaslib/EdiabasLib/Test/Ecu is missing: run git submodule update --init third_party/ediabaslib" >&2
  exit 2
fi

# Fetch Zig into the volume once. The marker beside it holds the SHA-256 the tarball had, so a
# volume filled from another tarball is fetched again.
have_zig() {
  docker run --rm --platform "$platform" -v "$volume:/zig:ro" "$image" \
    sh -c "test -x /zig/$zig_stem/zig && test \"\$(cat /zig/$zig_stem.sha256 2>/dev/null)\" = $zig_sha256"
}
if ! have_zig; then
  echo "linux-suite: fetching $zig_stem into the Docker volume $volume" >&2
  status=0
  docker run --rm --platform "$platform" -v "$volume:/zig" \
    -e ZIG_URL="$zig_url" -e ZIG_STEM="$zig_stem" -e ZIG_SHA256="$zig_sha256" "$image" bash -c '
      set -euo pipefail
      apt-get update -qq >/dev/null
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates curl xz-utils >/dev/null
      curl -fsSL -o /tmp/zig.tar.xz "$ZIG_URL"
      got="$(sha256sum /tmp/zig.tar.xz | cut -d" " -f1)"
      if [ "$got" != "$ZIG_SHA256" ]; then
        echo "linux-suite: SHA-256 of $ZIG_STEM.tar.xz is $got, expected $ZIG_SHA256" >&2
        exit 3
      fi
      rm -rf "/zig/$ZIG_STEM" "/zig/$ZIG_STEM.sha256" "/zig/.partial"
      mkdir /zig/.partial
      tar -C /zig/.partial -xJf /tmp/zig.tar.xz
      mv "/zig/.partial/$ZIG_STEM" "/zig/$ZIG_STEM"
      rmdir /zig/.partial
      echo "$ZIG_SHA256" > "/zig/$ZIG_STEM.sha256"
    ' || status=$?
  if [ "$status" -ne 0 ]; then
    echo "linux-suite: could not fetch Zig $zig_version (exit $status)" >&2
    exit 2
  fi
fi

# The suites, each from its folder of the copy at /work. The ediabasd command is the one in
# docs/development.md, so the tests that need upstream's test SGBDs fail rather than skip.
status=0
docker run --rm --network none --platform "$platform" \
  -v "$repo:/src:ro" -v "$volume:/zig:ro" -e SUITES="$suites" -e ZIG="/zig/$zig_stem/zig" "$image" bash -c '
    set -uo pipefail
    mkdir /work
    tar -C /src --exclude=.git --exclude=node_modules --exclude=.zig-cache --exclude=zig-out \
      --exclude=.worktrees --exclude=.claude -cf - . | tar -C /work -xf - || exit 2
    # .cache made here too: under emulation (linux/amd64 on Apple Silicon) the emulator, run as
    # root with this HOME, creates it root-owned before setpriv drops to uid 1000.
    mkdir -p /home/suite/.cache && chown -R 1000:1000 /work /home/suite
    echo "$(uname -srm), $("$ZIG" version), as uid 1000"
    failed=0
    for suite in $SUITES; do
      case "$suite" in
        ediabasd) args=(build test -Drequire_test_ecu=true --summary all) ;;
        *) args=(build test --summary all) ;;
      esac
      log="/tmp/$suite.log"
      if (cd "/work/$suite" && HOME=/home/suite setpriv --reuid=1000 --regid=1000 --clear-groups "$ZIG" "${args[@]}") >"$log" 2>&1; then
        result=pass
      else
        result=FAIL
        failed=1
        echo "--- $suite: last 80 lines ---"
        tail -n 80 "$log"
      fi
      summary="$(grep "Build Summary" "$log" | tail -n 1)"
      # On Linux every ediabasd test runs: the ones that skip elsewhere need a case-sensitive
      # folder (or the submodule, which -Drequire_test_ecu=true already requires). A skip here
      # means they did not run, so it fails the suite. kline skips its macOS-only tests.
      if [ "$suite" = ediabasd ] && [ "$result" = pass ]; then
        counts="$(printf "%s\n" "$summary" | grep -oE "[0-9]+/[0-9]+ tests passed" || true)"
        rest="${counts#*/}"
        if [ -z "$counts" ] || [ "${counts%%/*}" != "${rest%% *}" ]; then
          result="FAIL (a test was skipped, or no test count; every ediabasd test must run on Linux)"
          failed=1
        fi
      fi
      echo "$suite: $result: ${summary:-no build summary}"
    done
    exit "$failed"
  ' || status=$?
exit "$status"
