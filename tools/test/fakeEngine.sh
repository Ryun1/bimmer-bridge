#!/bin/sh
# Starts tools/test/fakeEngine.ts for engine-diff's test, which runs this file through a symlink
# per fake engine (NAME -> this file), with that engine's settings in NAME.env next to the link:
# FAKE_ENGINE_NODE (the Node binary), FAKE_ENGINE_TS (fakeEngine.ts) and any FAKE_ENGINE_*
# setting fakeEngine.ts reads.
#
# Why a link and not a script written per test: macOS scans a newly written executable on its
# first exec (XprotectService), and that scan waits in a queue shared with every other new
# binary on the machine. Under load it took 0.5 to 1.7 s, which would sit inside the CLI tests'
# real-clock --timeout (2 s for the one that times out). This file is scanned once, when the
# test runs it with --warm before any timed request; the links and the sourced .env files are
# never scanned.
case "$1" in --warm) exit 0 ;; esac
set -a
. "$0.env"
set +a
exec "$FAKE_ENGINE_NODE" "$FAKE_ENGINE_TS" "$@"
