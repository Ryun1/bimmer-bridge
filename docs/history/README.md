# History

The record of how the bridge was built: what was planned, what was decided, and what was found at
the desk and at the car.

| Folder or file | What it holds |
|---|---|
| [plans/](plans/) | the build plans, one per piece of work |
| [specs/](specs/) | the designs and reviews the plans were written from |
| [results/](results/) | the results of each milestone (M0 to M4), at the desk and at the car |
| [spikes/](spikes/) | short investigations of one question; [spikes/obd-policy-draft/](spikes/obd-policy-draft/) only says where the OBD reader's draft policy went |
| [research/](research/) | the research done before the native engine was built |
| the files in this folder | the older records, one row each under [The files in this folder](#the-files-in-this-folder) |

These are point-in-time records, left as written: the paths, commands and folder names in them are
the ones the repo had when they were written. Only link targets are updated, so links still
resolve. Release notes are in [CHANGELOG.md](../../CHANGELOG.md).

## Find it

Where each car session's result and each main decision is written down. The trip letters are the
names the records use.

| Looking for | Where it is |
|---|---|
| The first session at the car, 2026-11-23 (trip A, Phase 6, the VM only) | [results/m2-results.md, section 2](results/m2-results.md#2-trip-a-phase-6-the-vm-only-done-2026-11-23); the evals graded against it: [evals-2026-11-23.md](evals-2026-11-23.md#summary) |
| Trip B/C: `NVE_65 IDENT` with telegrams and echo timing, then session C | [results/m2-results.md, section 3](results/m2-results.md#3-trip-bc-nve_65-ident-with-telegrams-and-echo-timing-then-session-c-ryan-at-the-car) and [section 4](results/m2-results.md#4-session-c-fault-memory-vehicle-status-and-the-whole-car-reads-from-trip-bc) |
| Trip D: the first exchange after the cable moves | [results/m2-results.md, section 7](results/m2-results.md#7-trip-d-the-first-exchange-after-the-cable-moves-planned-2026-12-04) |
| Trip E: the Zig engine at the car | [results/m3-results.md, part 7](results/m3-results.md#part-7-trip-e); its result: [section 60](results/m3-results.md#60-result) |
| Trip F: the Zig engine as the default, at the car | [results/m3-results.md, part 8](results/m3-results.md#part-8-trip-f); its result: [section 72](results/m3-results.md#72-result) |
| The OBD reader's first run, 2026-12-20 | [results/2026-12-20-obd-first-run.md](results/2026-12-20-obd-first-run.md) |
| The car session of 2026-12-26: first drain read and one-pass sweep, INPA's requests for PR #201 | [results/2026-12-26-car-session.md](results/2026-12-26-car-session.md) |
| Decision: the bridge's own engine becomes the default | [specs/2026-12-04-native-default-design.md](specs/2026-12-04-native-default-design.md#intent) |
| The deep review's fixes and architecture proposals 1 to 5, 2026-12-22: what was built, the decisions taken and what waits for the owner | [results/2026-12-22-review-fixes-and-architecture.md](results/2026-12-22-review-fixes-and-architecture.md) |
| Decision: the Zig engine replaces the .NET engine | [the roadmap's P7](specs/2026-12-04-native-engine-remaining-roadmap.md#p7-switch-over), [plans/2026-12-05-zig-switch-over.md](plans/2026-12-05-zig-switch-over.md); the desk check: [results/m3-results.md, section 65](results/m3-results.md#65-the-switch-over-at-the-desk-plan-7-task-8) |
| Decision: the VM route is removed from the bridge | [the roadmap's P11](specs/2026-12-04-native-engine-remaining-roadmap.md#p11-publish-m4), [plans/2026-12-05-publish.md](plans/2026-12-05-publish.md); what was removed: [results/m4-results.md, section 2](results/m4-results.md#2-the-inventory-as-removed) |
| Decision: no Linux bench or trip | [the roadmap's "Decisions of 2026-12-11"](specs/2026-12-04-native-engine-remaining-roadmap.md#decisions-of-2026-12-11); the dropped plan: [plans/2026-12-05-linux.md](plans/2026-12-05-linux.md) |
| Decision: the OBD reader over Bluetooth LE | [specs/2026-12-20-obd-ble-helper-design.md, "Why"](specs/2026-12-20-obd-ble-helper-design.md#1-why) |
| Open: the late first echo after a cable move | [spikes/2026-12-11-late-first-echo.md](spikes/2026-12-11-late-first-echo.md#summary) |

## The files in this folder

Each opens with a banner that says what it is.

| File | Date | What it is |
|---|---|---|
| [plan-v1-original.md](plan-v1-original.md) | 2026-11-21 | the first plan, built on ISTA; the project was then called `ista-bridge` |
| [plan-review.md](plan-review.md) | 2026-11-21 | the review of that first plan |
| [PLAN.md](PLAN.md) | 2026-11-21 | the build plan v2 (then `ediabas-bridge`), written from that review, before and during the build |
| [phase-results.md](phase-results.md) | 2026-11-21 | the results of Phases 0 to 5 |
| [plan-review-fixes.md](plan-review-fixes.md) | 2026-11-22 | the plan for the 0.3.0 review fixes; despite its name, a plan, not a review |
| [evals-2026-11-23.md](evals-2026-11-23.md) | 2026-11-23 | the first runs of evals 01, 03 and 06 against the fixtures recorded at the car that day, and a grading of the live session |
| [gate-xgate32-readme.md](gate-xgate32-readme.md) | up to 0.15.0 | `gate/README.md` as it was when `gate/` also built `XGate32.dll` for the VM backend |

## Moved out of the live docs (2026-12-21)

Passages moved here word for word from the live docs when they were tidied.

| File | Moved from | What it is |
|---|---|---|
| [policy-versions.md](policy-versions.md) | `docs/api.md`, "Job policy" | what each version of the job policy changed, versions 2 to 8 |
| [research/2026-12-03-cas-key-material-audit.md](research/2026-12-03-cas-key-material-audit.md) | `docs/safety.md`, "Policy version 7: the CAS jobs refused, and why" | the audit of the `CAS` jobs that return key material, and the pre-flight's regression numbers |
| [research/2026-11-29-n62-tue-sgbd.md](research/2026-11-29-n62-tue-sgbd.md) | `docs/sgbd/N62_TUE.md` | the DME's battery and power-management jobs, read from its SGBD |
| [results/2026-12-20-obd-first-run.md](results/2026-12-20-obd-first-run.md) | `docs/at-the-car/obd-checklist.md` | the OBD reader's first-run checklist (parts A and B) and its results |
| [research/2026-12-older-setups.md](research/2026-12-older-setups.md) | `docs/development.md` | upgrading a setup from before `stateDir`, going back to the .NET engine, the formula's `sha256` before 0.16.0 |
| [research/2026-12-desk-tools-notes.md](research/2026-12-desk-tools-notes.md) | `tools/README.md` | the trip and ruling notes behind the desk tools' flags |
| [research/2026-12-ediabasd-build-and-fuzz-notes.md](research/2026-12-ediabasd-build-and-fuzz-notes.md) | `ediabasd/README.md` | the `memset` build account and the first mutation and fuzz runs |

## Old names

The records use these names for folders and files that have since moved or been deleted:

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
| `dev/fixtures/` (the recorded sessions: `battery`, `idle`, `inpa-open`, `needs-review`, `no-car`, `nve-faults`) | deleted in commit `87f25a3c` (2026-12-13, in 0.16.0); in git history only, at `87f25a3c^:dev/fixtures/` |
| `dev/replay-agent.ts` (the replay agent) | deleted in the same commit; in git history only |
| `dev/recorder.ts`, `dev/record-server.ts` (the recorder), `dev/scrub-fixtures.ts` | deleted in the same commit; in git history only |
