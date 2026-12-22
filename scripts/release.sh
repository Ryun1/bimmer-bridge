#!/usr/bin/env bash
# One command for a release (docs/development.md, "Releasing"): checks that the versions agree, the
# tree is clean and Zig is the pinned one (scripts/zig-pin.json), runs every suite with each skipped
# count held to its pin (scripts/check-skips.sh, scripts/skips.json) and, on macOS, checks the OBD
# reader's Bluetooth LE helper (obd-ble/test.sh, never its Bluetooth checks). Then it makes the
# release's files with the three scripts .github/workflows/release.yml makes them with, from a pushed
# tag: the source archive (scripts/make-source-archive.sh), from that archive a tarball for this
# machine, built and checked in a temp folder (scripts/make-tarball.sh), and the skill files
# (scripts/make-skill-files.sh). They go into release/, or into release/not-a-release/ for a run that
# is not a release. Stops at the first failure. In the checkout it writes only git-ignored files:
# release/, server/node_modules, the suites' build folders (ediabasd/zig-out/dev/ among them, never the
# engine in ediabasd/zig-out/bin/), obd-ble/out/ and skills/dist/. It never pushes, tags, uploads or
# deploys anything.
#
#   scripts/release.sh                 everything
#   scripts/release.sh --no-build      versions and suites only: no archive, no tarball, no skill files
#   scripts/release.sh --no-reference  leave out the .NET reference's suites (not a release)
#   scripts/release.sh --dry-run       check the versions, the git tree and Zig, print every step, run
#                                      nothing else
#   scripts/release.sh --allow-dirty   go on although the git tree has uncommitted changes, or untracked
#                                      files under a release input (not a release: the suites and the
#                                      skill files hold them; the archive, and so the tarball, is HEAD)
#
# It runs from any folder: the repo is the parent of this script's folder.
#
# Versions that must agree: VERSION, server/package.json and both of server/package-lock.json's.
# ediabasd embeds VERSION when it is built; libkline's own version is printed, not compared. The
# watch side (watch/: its server, the agent in the VM, its installer and deploy server) has its own versions
# and its own build and CI job, and is not part of this release.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"

NO_BUILD=0
NO_REFERENCE=0
DRY_RUN=0
ALLOW_DIRTY=0
for arg in "$@"; do
  case "$arg" in
    --no-build) NO_BUILD=1 ;;
    --no-reference) NO_REFERENCE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    -h|--help) sed -n '2,/^set -e/p' "$0" | sed -n 's/^# \{0,1\}//p'; exit 0 ;;
    *) echo "release.sh: unknown argument $arg (see --help)" >&2; exit 2 ;;
  esac
done

die() { echo "release.sh: FAILED: $*" >&2; exit 1; }
step() { printf '\n==> %s\n' "$*"; }
# Run a command, or only show it with --dry-run. With set -e, a failing command ends the script.
run() {
  echo "+ $*"
  if [ "$DRY_RUN" -eq 1 ]; then return 0; fi
  "$@"
}
# The same for a command line (a cd in it, or several commands), shown as written. It runs in its
# own bash with -e and pipefail, so a failing command anywhere in the line fails it: the caller's
# `|| die` would switch set -e off inside an eval.
run_line() {
  echo "+ $1"
  if [ "$DRY_RUN" -eq 1 ]; then return 0; fi
  bash -e -o pipefail -c "$1" || die "$1"
}

for tool in node npm git tar; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found"
done
if command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | awk '{print $1}'; }
elif command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | awk '{print $1}'; }
else
  die "neither shasum nor sha256sum was found"
fi
case "$(uname -s)" in
  Darwin) PINS_OS=macos ;;
  Linux) PINS_OS=linux ;;
  *) die "no skip pins for $(uname -s) (scripts/skips.json has macos and linux)" ;;
esac

# ------------------------------------------------------------------------------ versions
step "Checking versions"
[ -f VERSION ] || die "no VERSION file at the repo root"
VERSION="$(tr -d '[:space:]' < VERSION)"
printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "VERSION is not x.y.z: '$VERSION'"

PKG_VERSION="$(node -p 'require("./server/package.json").version')"
LOCK_VERSION="$(node -p 'require("./server/package-lock.json").version')"
LOCK_ROOT_VERSION="$(node -p 'require("./server/package-lock.json").packages[""].version')"

VERSIONS_OK=1
check_version() {
  if [ "$2" = "$VERSION" ]; then
    printf '  %-48s %s\n' "$1" "$2"
  else
    printf '  %-48s %s   <-- differs from VERSION (%s)\n' "$1" "${2:-(none)}" "$VERSION"
    VERSIONS_OK=0
  fi
}
check_version "VERSION" "$VERSION"
check_version "server/package.json" "$PKG_VERSION"
check_version "server/package-lock.json" "$LOCK_VERSION"
check_version "server/package-lock.json packages[\"\"]" "$LOCK_ROOT_VERSION"
KLINE_VERSION="$(sed -n 's/^pub const version = "\([^"]*\)";.*/\1/p' kline/src/core.zig 2>/dev/null | head -n 1)"
echo "  (libkline ${KLINE_VERSION:-unknown}, its own version: printed, not compared)"
if [ "$VERSIONS_OK" -ne 1 ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "  (dry run: a real run stops here)"
  else
    die "versions do not agree"
  fi
fi

# ------------------------------------------------------------------------------ git tree
step "Checking the git tree"
DIRTY_STOP=0
# The tree is dirty if a tracked file anywhere has uncommitted changes, or if an untracked file
# that .gitignore does not cover sits under a path the release reads: the Zig builds read policy/
# (its cases/, cases/golden/ and cases/jobs/ too) and gate/, the skill files are made from skills/, the
# helper's check builds obd-ble/, and the suites read server/, reference/, scripts/ and tools/.
# Untracked scratch elsewhere (notes under docs/, say) does not count. Read-only git commands only,
# here and in the archive step.
RELEASE_INPUTS=(VERSION global.json policy gate kline ediabasd server obd-ble scripts tools skills reference)
CHANGED="$(git status --porcelain --untracked-files=no)" || die "not a git checkout"
UNTRACKED="$(git status --porcelain --untracked-files=normal -- "${RELEASE_INPUTS[@]}" | sed -n 's/^?? //p')" \
  || die "git status failed"
DIRTY="$CHANGED$UNTRACKED"
DIRTY_WHAT=""
if [ -n "$CHANGED" ]; then DIRTY_WHAT="uncommitted changes (git status)"; fi
if [ -n "$UNTRACKED" ]; then
  if [ -n "$DIRTY_WHAT" ]; then DIRTY_WHAT="$DIRTY_WHAT, and "; fi
  DIRTY_WHAT="${DIRTY_WHAT}untracked files under the release inputs, which the suites or the skill files would pick up: $(printf '%s\n' "$UNTRACKED" | head -n 5 | paste -sd ' ' -)"
  if [ "$(printf '%s\n' "$UNTRACKED" | grep -c '')" -gt 5 ]; then DIRTY_WHAT="$DIRTY_WHAT ..."; fi
fi
if [ -z "$DIRTY" ]; then
  echo "  clean at $(git rev-parse --short HEAD)"
elif [ "$ALLOW_DIRTY" -eq 1 ]; then
  echo "  $DIRTY_WHAT"
  echo "  --allow-dirty: the suites and the skill files hold these changes; the archive, and so the tarball built from it, is HEAD without them"
elif [ "$DRY_RUN" -eq 1 ]; then
  echo "  $DIRTY_WHAT"
  echo "  (dry run: a real run stops here; commit or delete them, or pass --allow-dirty)"
  DIRTY_STOP=1
else
  die "the git tree is not clean: $DIRTY_WHAT; commit or delete them, or pass --allow-dirty for a run that is not a release"
fi

# ------------------------------------------------------------------------------ Zig
# Homebrew's zig moves on; a newer one must not silently build a different engine.
step "Checking Zig"
ZIG_WANTED="$(sed -n 's/^  "version": "\([^"]*\)",$/\1/p' scripts/zig-pin.json || true)"
[ -n "$ZIG_WANTED" ] || die "could not read the Zig version from scripts/zig-pin.json"
ZIG_STOP=0
if command -v zig >/dev/null 2>&1; then ZIG_FOUND="$(zig version 2>/dev/null || echo unknown)"; else ZIG_FOUND="not found"; fi
if [ "$ZIG_FOUND" = "$ZIG_WANTED" ]; then
  echo "  zig $ZIG_FOUND ($(command -v zig))"
else
  ZIG_PROBLEM="zig is $ZIG_FOUND; the release needs $ZIG_WANTED"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "  $ZIG_PROBLEM"
    echo "  (dry run: a real run stops here)"
    ZIG_STOP=1
  else
    die "$ZIG_PROBLEM"
  fi
fi

# ------------------------------------------------------------------------------ swiftc
# macOS only, and only for a run that builds: the tarball holds the OBD reader's Bluetooth LE helper
# there, and obd-ble/build.sh builds it with swiftc. Checked here, so a Mac without it stops before
# the suites and not at the step after them. As xcrun finds
# it: /usr/bin/swiftc is a shim that is there without the Command Line Tools. xcrun's own words
# follow the message: it also fails with Xcode there but its licence not accepted, and says so.
SWIFTC_STOP=0
if [ "$PINS_OS" = macos ] && [ "$NO_BUILD" -eq 0 ]; then
  step "Checking swiftc"
  if XCRUN_OUT="$(xcrun --find swiftc 2>&1)"; then
    echo "  swiftc ($XCRUN_OUT)"
  else
    SWIFTC_PROBLEM="swiftc not found: the OBD helper (obd-ble/) needs it on macOS (xcode-select --install)"
    if [ "$DRY_RUN" -eq 1 ]; then
      echo "  $SWIFTC_PROBLEM"
      [ -z "$XCRUN_OUT" ] || printf '%s\n' "$XCRUN_OUT" | sed 's/^/  /'
      echo "  (dry run: a real run stops here)"
      SWIFTC_STOP=1
    else
      [ -z "$XCRUN_OUT" ] || printf '%s\n' "$XCRUN_OUT" >&2
      die "$SWIFTC_PROBLEM"
    fi
  fi
fi

# ------------------------------------------------------------------------------ where the files go
NOT_RELEASE=""
if [ "$NO_BUILD" -eq 1 ]; then NOT_RELEASE="$NOT_RELEASE --no-build"; fi
if [ "$NO_REFERENCE" -eq 1 ]; then NOT_RELEASE="$NOT_RELEASE --no-reference"; fi
if [ -n "$DIRTY" ]; then NOT_RELEASE="$NOT_RELEASE the git tree is not clean"; fi
# A run that is not a release writes no file that looks like a release's. By folder, not by name:
# scripts/make-tarball.sh takes only an archive named as a release's is.
OUT="release"
if [ -n "$NOT_RELEASE" ]; then OUT="release/not-a-release"; fi
ARCHIVE="$OUT/bimmer-bridge-$VERSION.tar.gz"
remove_output() { run_line "rm -f $ARCHIVE $ARCHIVE.sha256 $OUT/bimmer-bridge-$VERSION-*.tar.gz $OUT/*.skill"; }
if [ "$NO_BUILD" -eq 0 ]; then
  # First of all, so that a run that fails leaves no older file that reads as this run's.
  step "Removing what an earlier run left in $OUT/"
  remove_output
fi

# ------------------------------------------------------------------------------ suites
# Each suite's output is kept in release/logs/NAME.log and its skipped count held to its pin.
SUITES_RUN=()
suite() {
  local name="$1" line="$2" log="release/logs/$1.log"
  echo "+ $line 2>&1 | tee $log"
  echo "+ scripts/check-skips.sh $name $PINS_OS < $log"
  if [ "$DRY_RUN" -eq 1 ]; then return 0; fi
  mkdir -p release/logs
  # Its own bash with -e and pipefail, as run_line: `if !` would switch set -e off inside an eval.
  if ! bash -e -o pipefail -c "$line" 2>&1 | tee "$log"; then die "the $name suite failed (its output: $log)"; fi
  scripts/check-skips.sh "$name" "$PINS_OS" < "$log" || die "the $name suite's skipped count is not its pin (scripts/skips.json)"
  SUITES_RUN+=("$name")
}

step "Zig suites (kline, gate, ediabasd)"
suite kline "(cd kline && zig build test --summary all)"
suite gate "(cd gate && zig build test --summary all)"
suite ediabasd "(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)"

if [ "$NO_REFERENCE" -eq 0 ]; then
  # The .NET 10 SDK: the Homebrew keg first (Homebrew's plain `dotnet` may be a newer major, which
  # global.json refuses), then PATH.
  if [ -x /opt/homebrew/opt/dotnet@10/bin/dotnet ]; then
    export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec
    export PATH="/opt/homebrew/opt/dotnet@10/bin:$PATH"
  elif ! command -v dotnet >/dev/null 2>&1 && [ "$DRY_RUN" -eq 0 ]; then
    die "dotnet not found (need the .NET 10 SDK: brew install dotnet@10; or --no-reference, which is not a release)"
  fi
  if [ "$DRY_RUN" -eq 0 ]; then
    SDK="$(dotnet --version 2>/dev/null)" || die "no .NET SDK that global.json allows (10.0.x) is installed for $(command -v dotnet): brew install dotnet@10"
    case "$SDK" in 10.*) echo "  .NET SDK $SDK" ;; *) die "dotnet $SDK is not a .NET 10 SDK (global.json pins 10.0.x)" ;; esac
  fi
  export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
  step "The .NET reference's suites (reference/engine/, the parity harness in reference/harness/)"
  suite core "dotnet test reference/engine/Core.Tests"
  suite native "dotnet test reference/engine/EdiabasLib.Native.Tests"
  suite ediabasd-net "dotnet test reference/engine/ediabasd-net.Tests"
  suite coverage "dotnet test reference/harness/coverage.Tests"
  suite census "dotnet test reference/harness/census.Tests"
fi

step "MCP server and desk tools: typecheck and tests"
# npm ci first, so the packages tested are the ones the tarball's build installs (package-lock.json's). No
# package's install script runs: the one package that has one is fsevents, a dev package that
# ships its binary.
run_line "(cd server && npm ci --ignore-scripts)"
run npm --prefix server run typecheck
# With a scratch HOME under release/, as on a CI runner: one test reads the SGBDs in ~/ediabas-ecu
# when they are there, and a release run reads none of the owner's files (it is the suite's one
# pinned skip).
if [ "$DRY_RUN" -eq 0 ]; then mkdir -p release/home; fi
suite mcp "HOME=\"\$PWD/release/home\" npm --prefix server test"
run npm --prefix server run typecheck:tools
# tools/test/mcp-session.test.ts runs the real MCP server on ediabasd's replay build and the fixture
# SGBDs, and skips without them, which the tools pin (0) refuses: a clean worktree has neither, so
# both are built first, as CI's "MCP server, dev tools" job does. Each install waits for every
# ediabasd test; neither reaches the tarball, which is built elsewhere.
run_line "(cd ediabasd && zig build replay fixtures -Drequire_test_ecu=true)"
suite tools "npm --prefix server run test:tools"
run scripts/check-no-bmw-files.sh
run scripts/check-public-tree.sh
# The golden rewrite check (scripts/check-golden-rewrite.sh) needs the five golden writers run in write
# mode (BIMMER_WRITE_FIXTURES=1), which this script does not do: CI's "Reference and parity harness"
# job runs both.

# ------------------------------------------------------------------------------ the release's files
if [ "$NO_BUILD" -eq 0 ]; then
  # macOS only (on Linux there is no helper). make-tarball.sh builds the helper but does not hold it to
  # its contract; obd-ble/test.sh does, with no reader present. OBD_BLE_BT_TESTS is emptied on the
  # line itself, so the script's two Bluetooth checks never run in a release, whatever the caller's
  # environment holds.
  if [ "$PINS_OS" = macos ]; then
    step "Checking the OBD reader's Bluetooth LE helper (macOS only, no Bluetooth check)"
    run_line "OBD_BLE_BT_TESTS= obd-ble/test.sh"
  fi

  # A run that fails in these steps leaves none of its files: an archive whose tarball failed would
  # read as a release's.
  if [ "$DRY_RUN" -eq 0 ]; then trap remove_output EXIT; fi
  # From here on only what .github/workflows/release.yml runs: what is checked here is what a tag ships.
  step "The source archive ($ARCHIVE)"
  run scripts/make-source-archive.sh --out "$OUT" || die "scripts/make-source-archive.sh"
  step "The tarball, built from that archive in a temp folder, unpacked and checked"
  run scripts/make-tarball.sh --source "$ARCHIVE" --out "$OUT" || die "scripts/make-tarball.sh"
  step "The skill files"
  run scripts/make-skill-files.sh --out "$OUT" || die "scripts/make-skill-files.sh"

  if [ "$DRY_RUN" -eq 0 ]; then
    LISTING="$(tar -tzf "$ARCHIVE")" || die "$ARCHIVE does not list"
    IN_ARCHIVE="$(printf '%s\n' "$LISTING" | grep -vc '/$' || true)"
    TRACKED="$(git ls-files | grep -c '' || true)"
    # The one tarball there: an earlier run's was removed before the suites.
    TARBALL="$(find "$OUT" -maxdepth 1 -name "bimmer-bridge-$VERSION-$PINS_OS-*.tar.gz")"
    [ -f "$TARBALL" ] || die "scripts/make-tarball.sh left no single $PINS_OS tarball in $OUT"
    SKILL_FILES=("$OUT"/*.skill)
    [ -f "${SKILL_FILES[0]}" ] || die "scripts/make-skill-files.sh left no .skill file in $OUT"
    ARCHIVE_SHA="$(sha256 "$ARCHIVE")"
    printf '%s\n' "$ARCHIVE_SHA" > "$ARCHIVE.sha256"
    trap - EXIT
  fi
fi

# ------------------------------------------------------------------------------ summary
step "Release $VERSION"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "Dry run: nothing was run after the version, tree and Zig checks."
  if [ -n "$NOT_RELEASE" ]; then echo "A real run would be NOT a release:$NOT_RELEASE."; fi
  echo "Nothing was pushed, tagged or deployed."
  [ "$VERSIONS_OK" -eq 1 ] && [ "$DIRTY_STOP" -eq 0 ] && [ "$ZIG_STOP" -eq 0 ] && [ "$SWIFTC_STOP" -eq 0 ] || exit 1
  exit 0
fi

echo "Suites (each skipped count as pinned in scripts/skips.json, $PINS_OS):"
for name in "${SUITES_RUN[@]}"; do
  # Zig's Build Summary, vitest's Tests line or dotnet's result lines: the line that has the counts.
  counts="$(sed $'s/\x1b\\[[0-9;]*m//g' "release/logs/$name.log" \
    | grep -E 'Build Summary: .*tests passed|^[[:space:]]*Tests[[:space:]]+[0-9]+ |(Passed|Failed)![[:space:]]+-' \
    | sed -e 's/^[[:space:]]*//' -e 's/ - [^ ]*\.dll.*$//' | paste -sd ';' - || true)"
  printf '  %-14s %s\n' "$name" "${counts:-(no count line)}"
done

if [ "$NO_BUILD" -eq 0 ]; then
  echo
  echo "Source archive: $ARCHIVE (HEAD $(git rev-parse --short HEAD))"
  echo "SHA-256:        $ARCHIVE_SHA (also in $ARCHIVE.sha256)"
  echo "It holds $IN_ARCHIVE files of the $TRACKED git tracks; .gitattributes leaves out:"
  sed -n 's/^\([^#[:space:]][^[:space:]]*\)[[:space:]]\{1,\}export-ignore.*/\1/p' .gitattributes | paste -sd ' ' - | sed 's/^/  /'
  echo "  (and the submodule's files: git archive never holds them). Checked: no .cs, .csproj, .sln, .ps1,"
  echo "  vm- path, watch-side folder, serve.py, global.json, MSBuild props file, assembly or BMW file."
  echo
  echo "Tarball: $TARBALL"
  echo "SHA-256: $(sha256 "$TARBALL")"
  echo "scripts/make-tarball.sh built it from that archive, unpacked it in another folder and checked the"
  echo "engine's health and the MCP server there (above)."
  if [ "$PINS_OS" = macos ]; then
    echo "It is a check, not an asset: on macOS Homebrew builds from the source archive."
  fi
  echo
  echo "Skill files (for the GitHub release, and to upload to claude.ai):"
  for z in "${SKILL_FILES[@]}"; do
    printf '  %s  %s\n' "$(sha256 "$z")" "$z"
  done
fi

echo
if [ -z "$NOT_RELEASE" ]; then
  echo "Release $VERSION built and tested."
else
  echo "Checks passed, but this is NOT a release:$NOT_RELEASE."
fi
echo "Nothing was pushed, tagged or deployed."
