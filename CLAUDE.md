# bimmer-bridge: notes for working in this repo

A read-only bridge that lets Claude read diagnostics from a BMW through EDIABAS's SGBD files. The
MCP server (`server/`, TypeScript) starts the bridge's own engine, `ediabasd` (`ediabasd/`, Zig),
which talks to the car over a K+DCAN cable through the cable layer `libkline` (`kline/`), whose
frame gate judges every telegram before it is sent. Nothing in it can clear faults, code or flash.
Start with [README.md](README.md); how the pieces fit: [docs/architecture.md](docs/architecture.md);
each read-only guarantee and what enforces it: [docs/safety.md](docs/safety.md).

## Repo map

| Folder | What | In a release |
|---|---|---|
| `server/` | the MCP server | ships |
| `ediabasd/` | the Zig engine | ships |
| `kline/` | the cable layer `libkline`, its frame gate and the `kline` CLI | ships |
| `obd-ble/` | the OBD reader's Bluetooth LE helper (Swift, macOS only), built into the git-ignored `obd-ble/out/` | ships on macOS (`libexec/bimmer-bridge/obd-ble`) |
| `gate/` | the telegram rule's Zig generator and tests; `kline/` builds its gate from it | built from, not installed |
| `policy/` | the four rule files (job policy, telegram rule, OBD line policy, deny reasons) | ships |
| `policy/cases/`, `policy/cases/jobs/`, `policy/cases/golden/` | the shared case files every side runs; the parity harness's job lists; its golden files | tests only |
| `skills/` | the Claude skills and their evals | ships (one `.skill` file per skill) |
| `Formula/` | the Homebrew formula (this repo is its own tap) | install route |
| `scripts/` | build, install, release and check scripts | `stage-install.sh` lays out a release |
| `tools/` | TypeScript desk tools; `tools/test/` (every vitest test outside a package); `tools/sessions/` (job lists of car sessions) | development only |
| `reference/` | the .NET reference engine (`engine/`) and the parity harness (`harness/`) | reference only, never installed |
| `watch/` | the optional watch side: `server/` (`bimmer-vm-watch`), `agent/`, `vm-scripts/`, `deploy/` | optional, not in a release |
| `docs/` | the docs; `docs/at-the-car/` checklists; `docs/history/` the records | docs |
| `third_party/ediabaslib` | upstream EdiabasLib (submodule): the reference links it, tests read its test SGBDs | not in a release |

`config.local.example.json` (template for the git-ignored `config.local.json`, which the server
reads from the repo root) and `global.json` (the .NET SDK pin) stay at the root.

## Where things go

- A build, install, release or check script: `scripts/`, with one line in [scripts/README.md](scripts/README.md).
- A desk tool: `tools/` ([tools/README.md](tools/README.md)). Tests of a desk tool or a script, and
  repo-wide checks: `tools/test/`. A package's own tests stay in it (`server/test/`, `watch/server/test/`).
- A shared case file: `policy/cases/`; a golden file: `policy/cases/golden/`. Change a rule file and
  its cases in the same commit ([development.md](docs/development.md#policy-fixtures-both-sides-must-agree)).
- A plan, spec, result, spike or research note: `docs/history/plans/`, `specs/`, `results/`,
  `spikes/`, `research/` ([docs/history/README.md](docs/history/README.md)).
- Release notes: [CHANGELOG.md](CHANGELOG.md).

`docs/history/` and the released sections of `CHANGELOG.md` are records, left as written: their
paths and folder names are the ones the repo had then. Only a link target in them is updated, when
the file it names moves. Old names and where they are now: [docs/history/README.md](docs/history/README.md#old-names).

## Suites

Commands and what each covers: [docs/development.md](docs/development.md#test-suites); running one
test: [development.md](docs/development.md#running-one-test). `$D` is the .NET 10 `dotnet`: set
`export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet`
first (`global.json` pins SDK 10, and the `dotnet` on `PATH` may have only a newer one). Once per
clone: `git submodule update --init third_party/ediabaslib`.

| Suite | Command (from the repo root) |
|---|---|
| MCP server | `(cd server && npm run typecheck && npm test)` |
| desk tools | `(cd ediabasd && zig build replay fixtures)`, then `(cd server && npm run typecheck:tools && npm run test:tools)` |
| kline, gate | `(cd kline && zig build test --summary all)`, `(cd gate && zig build test --summary all)` |
| Zig engine | `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)` |
| reference engine | `$D test reference/engine/Core.Tests && $D test reference/engine/EdiabasLib.Native.Tests && $D test reference/engine/ediabasd-net.Tests` |
| parity harness | `$D test reference/harness/coverage.Tests && $D test reference/harness/census.Tests` |
| OBD LE helper (macOS) | `obd-ble/test.sh` (never its Bluetooth checks, `OBD_BLE_BT_TESTS=1`, unless the owner asks) |
| checks | `scripts/check-no-bmw-files.sh && scripts/check-public-tree.sh` |
| everything but the watch side and the OBD LE helper | `scripts/release.sh --no-build` (needs a clean tree) |
| watch side | `(cd watch/server && npm run typecheck && npm test)`, `$D test watch/agent/EdiabasAgent.Tests`, `python3 -m unittest watch/deploy/test_serve.py` |

Turn the hooks on once per clone: `git config core.hooksPath .githooks`.

## Working rules

Read [docs/development.md#working-rules](docs/development.md#working-rules) first. Never miss these:

- Nothing that talks to the car runs unattended. Claude Code may run only jobs that cannot reach a
  module, and only after the owner confirms the cable is not plugged into the car.
- Contracts first: change [docs/api.md](docs/api.md) or [docs/tools.md](docs/tools.md), then the
  code on both sides.
- No BMW software, SGBD files or headers in the repo, and no personal settings: those stay in the
  git-ignored `config.local.json` (a checkout) or `bridge.json` (an install).
- Skill reference files hold only what a real session returned.
