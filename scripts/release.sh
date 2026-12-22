#!/usr/bin/env bash
# One command for a release (docs/development.md, "Releasing"): checks that the versions agree, the
# tree is clean and Zig is the pinned one (scripts/zig-pin.json), runs every suite with each skipped count held to its pin
# (scripts/check-skips.sh, scripts/skips.json), builds the engines in ReleaseSafe, on macOS the OBD
# reader's Bluetooth LE helper (obd-ble/test.sh: built and checked, never its Bluetooth checks), the
# MCP server and the skill files, lays them out under release/stage (scripts/stage-install.sh) and checks the staged
# engine's health, then writes the source archive release/bimmer-bridge-VERSION.tar.gz and its
# SHA-256 (scripts/make-source-archive.sh, the script .github/workflows/release.yml makes the release's
# own archive with, from a pushed tag). Stops at the first failure. It writes nothing outside
# release/ and the build folders, and never pushes, tags, uploads or deploys anything.
#
#   scripts/release.sh                 everything
#   scripts/release.sh --no-build      versions and suites only: no build, no stage, no archive
#   scripts/release.sh --no-reference  leave out the .NET reference's suites (not a release)
#   scripts/release.sh --dry-run       check the versions, the git tree and Zig, print every step, run
#                                      nothing else
#   scripts/release.sh --allow-dirty   build although the git tree has uncommitted changes, or untracked
#                                      files under a release input (not a release: the archive is HEAD's)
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
    -h|--help) sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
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
# (its cases/, cases/golden/ and cases/jobs/ too) and gate/, the stage and the archive take server/,
# policy/ and skills/ (and obd-ble/: the archive its sources, the stage on macOS its build), and the suites read
# reference/, scripts/ and tools/. Untracked scratch elsewhere (notes under docs/, say) does
# not count. Read-only git commands only, here and in the archive step.
RELEASE_INPUTS=(VERSION global.json policy gate kline ediabasd server obd-ble scripts tools skills reference)
CHANGED="$(git status --porcelain --untracked-files=no)" || die "not a git checkout"
UNTRACKED="$(git status --porcelain --untracked-files=normal -- "${RELEASE_INPUTS[@]}" | sed -n 's/^?? //p')" \
  || die "git status failed"
DIRTY="$CHANGED$UNTRACKED"
DIRTY_WHAT=""
if [ -n "$CHANGED" ]; then DIRTY_WHAT="uncommitted changes (git status)"; fi
if [ -n "$UNTRACKED" ]; then
  if [ -n "$DIRTY_WHAT" ]; then DIRTY_WHAT="$DIRTY_WHAT, and "; fi
  DIRTY_WHAT="${DIRTY_WHAT}untracked files under the release inputs, which the build would pick up: $(printf '%s\n' "$UNTRACKED" | head -n 5 | paste -sd ' ' -)"
  if [ "$(printf '%s\n' "$UNTRACKED" | grep -c '')" -gt 5 ]; then DIRTY_WHAT="$DIRTY_WHAT ..."; fi
fi
if [ -z "$DIRTY" ]; then
  echo "  clean at $(git rev-parse --short HEAD)"
elif [ "$ALLOW_DIRTY" -eq 1 ]; then
  echo "  $DIRTY_WHAT"
  echo "  --allow-dirty: the build and the stage hold these changes, the archive (HEAD) does not"
elif [ "$DRY_RUN" -eq 1 ]; then
  echo "  $DIRTY_WHAT"
  echo "  (dry run: a real run stops here; commit or delete them, or pass --allow-dirty)"
  DIRTY_STOP=1
else
  die "the git tree is not clean: $DIRTY_WHAT; commit or delete them, or pass --allow-dirty for a build that is not a release"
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
# macOS only, and only for a run that builds: the stage requires the OBD reader's Bluetooth LE
# helper there (scripts/stage-install.sh), and obd-ble/build.sh builds it with swiftc. Checked here,
# so a Mac without it stops before the suites and not at the build step after them. As xcrun finds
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
# npm ci first, so the packages tested are the ones built and staged (package-lock.json's). No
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
# ediabasd test; neither is staged (zig-out/dev/ and the fixtures are not release inputs).
run_line "(cd ediabasd && zig build replay fixtures -Drequire_test_ecu=true)"
suite tools "npm --prefix server run test:tools"
run scripts/check-no-bmw-files.sh
run scripts/check-public-tree.sh
# The golden rewrite check (scripts/check-golden-rewrite.sh) needs the five golden writers run in write
# mode (BIMMER_WRITE_FIXTURES=1), which this script does not do: CI's "Reference and parity harness"
# job runs both.

# ------------------------------------------------------------------------------ build
NOT_RELEASE=""
if [ "$NO_BUILD" -eq 1 ]; then NOT_RELEASE="$NOT_RELEASE --no-build"; fi
if [ "$NO_REFERENCE" -eq 1 ]; then NOT_RELEASE="$NOT_RELEASE --no-reference"; fi
if [ -n "$DIRTY" ]; then NOT_RELEASE="$NOT_RELEASE the git tree is not clean"; fi
# A run that is not a release writes no file named like one.
ARCHIVE="release/bimmer-bridge-$VERSION$([ -n "$NOT_RELEASE" ] && echo '-not-a-release' || true).tar.gz"
STAGE="release/stage"
ENGINE="release/engine"
HEALTH_DIR="release/health"
if [ "$NO_BUILD" -eq 0 ]; then
  step "Building the engines in ReleaseSafe (each runs its tests first and installs nothing if one fails)"
  run_line "(cd kline && zig build -Doptimize=ReleaseSafe)"
  # Not into ediabasd/zig-out: a checkout whose own server Claude runs has that engine pinned
  # (engine-pin.json, scripts/update-mac.sh), and another build there makes the server refuse it.
  run rm -rf "$ENGINE"
  run_line "(cd ediabasd && zig build -Doptimize=ReleaseSafe --prefix ../$ENGINE)"

  # macOS only: there the stage requires obd-ble/out/obd-ble (on Linux there is no helper).
  # obd-ble/test.sh builds it (obd-ble/build.sh) and checks it against its contract with no reader
  # present. OBD_BLE_BT_TESTS is emptied on the line itself, so the script's two Bluetooth checks
  # never run in a release, whatever the caller's environment holds.
  if [ "$PINS_OS" = macos ]; then
    step "Building and checking the OBD reader's Bluetooth LE helper (obd-ble/out/obd-ble; macOS only, no Bluetooth check)"
    run_line "OBD_BLE_BT_TESTS= obd-ble/test.sh"
  fi

  # tsc never clears dist/, so the output of a removed source would be staged: it is built afresh.
  # The path is the script's own root, never an argument (REPO is this script's folder's parent, checked).
  step "Building the MCP server (server/dist, from nothing)"
  [ -n "$REPO" ] && [ -f "$REPO/server/package.json" ] || die "no server/package.json under '$REPO'"
  run rm -rf "$REPO/server/dist"
  run_line "(cd server && npm run build)"

  # --no-link: build skills/dist/*.skill only; never touch ~/.claude/skills. install.sh never
  # clears skills/dist/, so a file for a renamed or removed skill would be listed.
  step "Building the skill files (skills/dist)"
  run_line "rm -f skills/dist/*.skill skills/dist/*.zip"
  run skills/install.sh --no-link

  step "Staging the installed layout ($STAGE)"
  run rm -rf "$STAGE"
  run scripts/stage-install.sh --prefix "$STAGE" --engine-prefix "$ENGINE"

  # On a config that names no device: health never opens the cable, and the bare environment
  # shows the binary needs nothing from this one.
  step "The staged engine's health (engine ediabasd-zig, version $VERSION, its gate matching)"
  echo "+ $STAGE/bin/ediabasd health --config $HEALTH_DIR/config.json > $HEALTH_DIR/health.json"
  if [ "$DRY_RUN" -eq 0 ]; then
    rm -rf "$HEALTH_DIR"
    mkdir -p "$HEALTH_DIR/Ecu" "$HEALTH_DIR/state" "$HEALTH_DIR/config"
    h="$REPO/$HEALTH_DIR"
    printf '{"ecuPath": "%s/Ecu", "port": "/dev/does-not-exist-ediabasd", "stateDir": "%s/state"}\n' "$h" "$h" > "$h/config.json"
    env -i PATH=/usr/bin:/bin HOME="$h" XDG_CONFIG_HOME="$h/config" XDG_STATE_HOME="$h/state" \
      "$STAGE/bin/ediabasd" health --config "$h/config.json" > "$h/health.json" \
      || die "$STAGE/bin/ediabasd health failed"
    HEALTH_LINE="$(node -e '
      const h = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      const bad = [];
      if (h.engine !== "ediabasd-zig") bad.push(`engine ${h.engine}`);
      if (h.version !== process.argv[2]) bad.push(`version ${h.version}`);
      if (h.gate?.matches !== true) bad.push(`gate ${JSON.stringify(h.gate)}`);
      if (bad.length) { console.error(bad.join(", ")); process.exit(1); }
      console.log(`${h.engine} ${h.version}, libkline ${h.kline}, policy v${h.policyVersion}, gate rule v${h.gate.ruleVersion} matching`);
    ' "$h/health.json" "$VERSION")" || die "the staged engine's health is not this release's (see $HEALTH_DIR/health.json)"
    echo "  $HEALTH_LINE"
  fi

  # The staged server as a user starts it: through a relative link from another folder, with a
  # scratch HOME, over MCP: initialize, tools/list and bridge_health only (no ediabas_* tool).
  step "The staged MCP server (its tools, and bridge_health on a config that names no device)"
  run node scripts/check-staged-server.mjs "$STAGE"

  # git archive of HEAD under bimmer-bridge-VERSION/; .gitattributes marks export-ignore what a
  # release does not hold, and the script lists the archive and refuses it if it holds any of that
  # (the same script makes the release's archive in .github/workflows/release.yml).
  step "The source archive ($ARCHIVE)"
  run scripts/make-source-archive.sh --out release --name "$(basename "$ARCHIVE" .tar.gz)"
  if [ "$DRY_RUN" -eq 0 ]; then
    LISTING="$(tar -tzf "$ARCHIVE")" || die "$ARCHIVE does not list"
    ARCHIVE_SHA="$(sha256 "$ARCHIVE")"
    printf '%s\n' "$ARCHIVE_SHA" > "$ARCHIVE.sha256"
    IN_ARCHIVE="$(printf '%s\n' "$LISTING" | grep -vc '/$' || true)"
    TRACKED="$(git ls-files | grep -c '' || true)"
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
  echo "Staged tree:    $STAGE ($(du -sh "$STAGE" | awk '{print $1}')), engine $HEALTH_LINE"
  echo "Staged server:  started through a relative link, every tool listed, bridge_health matching (above)"
fi

SKILL_FILES=()
for z in skills/dist/*.skill; do [ -f "$z" ] && SKILL_FILES+=("$z"); done
echo
if [ ${#SKILL_FILES[@]} -eq 0 ]; then
  echo "Skill files: none (no skills/dist/*.skill)"
else
  if [ "$NO_BUILD" -eq 0 ]; then
    echo "Skill files (attach to the GitHub release; upload to claude.ai):"
  else
    echo "Skill files from an earlier build, NOT rebuilt this run:"
  fi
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
