#!/usr/bin/env bash
# Builds the obd-ble helper into obd-ble/out/obd-ble. macOS only (CoreBluetooth); needs swiftc
# (Xcode or the Command Line Tools). Run from anywhere.
# Usage: obd-ble/build.sh
set -euo pipefail

if [ "$(uname -s)" != "Darwin" ]; then
  echo "obd-ble/build.sh: the helper is macOS only (CoreBluetooth); this is $(uname -s)" >&2
  exit 1
fi
# As xcrun finds it: /usr/bin/swiftc is a shim that is there without the Command Line Tools.
if ! xcrun --find swiftc >/dev/null 2>&1; then
  echo "obd-ble/build.sh: swiftc not found; install the Xcode Command Line Tools (xcode-select --install)" >&2
  exit 1
fi

here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$here/out"
swiftc -swift-version 5 -O \
  "$here/Sources/Core.swift" "$here/Sources/main.swift" \
  -o "$here/out/obd-ble"
echo "built $here/out/obd-ble"
