# History

The record of how the bridge was built: what was planned, what was decided, and what was found at
the desk and at the car.

| Folder or file | What it holds |
|---|---|
| [plans/](plans/) | the build plans, one per piece of work |
| [specs/](specs/) | the designs and reviews the plans were written from |
| [results/](results/) | the results of each milestone (M0 to M4), at the desk and at the car |
| [spikes/](spikes/) | short investigations of one question |
| [research/](research/) | the research done before the native engine was built |
| the files in this folder | the older records: the first plan (`PLAN.md`), its reviews, the phase results, an evals run, the gate's old README |

These are point-in-time records, left as written: the paths, commands and folder names in them are
the ones the repo had when they were written. Only link targets are updated, so links still
resolve. Release notes are in [CHANGELOG.md](../../CHANGELOG.md).

## Old names

The records use these names for folders and files that have since moved:

| Name in the records | Where it is now |
|---|---|
| `docs/superpowers/plans/`, `docs/superpowers/specs/` | [`docs/history/plans/`](plans/), [`docs/history/specs/`](specs/) |
| `docs/native/` | [`docs/history/results/`](results/) |
| `docs/spikes/` | [`docs/history/spikes/`](spikes/) |
| `docs/research/` | [`docs/history/research/`](research/) |
| `docs/at-the-car.md` | [`docs/at-the-car/README.md`](../at-the-car/README.md) |
| `docs/obd-at-car-checklist.md` | [`docs/at-the-car/obd-checklist.md`](../at-the-car/obd-checklist.md) |
| `docs/history/changes.md` | [`CHANGELOG.md`](../../CHANGELOG.md) |
| `vm-watch/` | [`watch/server/`](../../watch/server/) |
| `vm-agent/` | [`watch/agent/`](../../watch/agent/) |
| `vm-agent/BimmerBridge.sln` | [`watch/agent/EdiabasAgent.sln`](../../watch/agent/EdiabasAgent.sln) |
| `vm-setup/` | [`watch/vm-scripts/`](../../watch/vm-scripts/) |
| `dev/serve.py`, `dev/test_serve.py` | [`watch/deploy/serve.py`](../../watch/deploy/serve.py), [`watch/deploy/test_serve.py`](../../watch/deploy/test_serve.py) |
| `engine/` | [`reference/engine/`](../../reference/engine/) |
| `dev/coverage/`, `dev/coverage.Tests/`, `dev/census/`, `dev/census.Tests/`, `dev/ediabasd-replay/`, `dev/gate-screen/` | [`reference/harness/`](../../reference/harness/) (the same folder names) |
| `dev/reference-engine.sh`, `dev/reference-replay.sh` | [`reference/reference-engine.sh`](../../reference/reference-engine.sh), [`reference/reference-replay.sh`](../../reference/reference-replay.sh) |
| `dev/README.md`'s "Parity harness (M3)" and "Gate screen" sections | [`reference/harness/README.md`](../../reference/harness/README.md) |
| `policy/obd-cases.json`, `policy/policy-cases.json`, `policy/policy-parse-cases.json`, `policy/screen-cases.json`, `policy/telegram-cases.json`, `policy/telegrams-parse-cases.json`, `policy/win1252-cases.json` | [`policy/cases/`](../../policy/cases/) (the same file names) |
| `dev/golden/` | [`policy/cases/golden/`](../../policy/cases/golden/) |
| `dev/update-mac.sh`, `dev/stage-install.sh`, `dev/make-source-archive.sh`, `dev/make-tarball.sh`, `dev/make-skill-files.sh`, `dev/write-sha256sums.sh`, `dev/formula-for-archive.mjs`, `dev/check-staged-server.mjs`, `dev/check-no-bmw-files.sh`, `dev/check-public-tree.sh`, `dev/check-release-assets.sh`, `dev/check-release-tag.sh`, `dev/check-golden-rewrite.sh`, `dev/check-skips.sh`, `dev/skips.json`, `dev/fetch-zig.sh`, `dev/zig-pin.json`, `dev/linux-suite.sh`, `dev/fuzz-progress.sh` | [`scripts/`](../../scripts/) (the same file names) |
| `release.sh`, `./release.sh` (at the root) | [`scripts/release.sh`](../../scripts/release.sh) |
| `dev/*.ts`, `dev/ts-resolve.mjs`, `dev/tsconfig.json`, `dev/vitest.config.ts`, `dev/package.json`, `dev/test/` | [`tools/`](../../tools/) (the same names; the package is `bimmer-bridge-tools`, was `bimmer-bridge-dev`) |
| `dev/m2/` | [`tools/sessions/`](../../tools/sessions/) |
| `dev/README.md` | [`tools/README.md`](../../tools/README.md); its "Zig suites on Linux" and "The engine's fuzz targets" sections and the `update-mac.sh` lines are in [`scripts/README.md`](../../scripts/README.md) |
| `npm run typecheck:dev`, `npm run test:dev` (in `mac-mcp/`); the suite `dev` (`skips.json`, `release.sh`, CI) | `npm run typecheck:tools`, `npm run test:tools`; the suite `tools` |
| `docs/development.md`'s "The `dev/` folder" | [its "The `scripts/`, `tools/` and `reference/harness/` folders"](../development.md#the-scripts-tools-and-referenceharness-folders) |
| `mac-mcp/` (the MCP server; installed as `libexec/bimmer-bridge/mac-mcp/`) | [`server/`](../../server/) (installed as `libexec/bimmer-bridge/server/`) |
