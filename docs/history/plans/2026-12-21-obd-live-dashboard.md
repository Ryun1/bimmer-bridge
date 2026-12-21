# OBD live dashboard: plan (2026-12-21)

Spec: [../specs/2026-12-21-obd-live-dashboard-design.md](../specs/2026-12-21-obd-live-dashboard-design.md)
(issue #45). The spec is the authority; each task names the sections it builds.

## Global Constraints

- Work only in this worktree, on branch `feat/obd-live-dashboard`. Commit there; never push.
- Nothing may talk to a car, a reader or Bluetooth. Tests use the fake ELM
  (`server/test/obd/fakeElm.ts`) or no reader at all. Never run `obd-ble/test.sh` with
  `OBD_BLE_BT_TESTS=1`, and never start the real `obdlogd` against the configured reader.
- No new dependency: Node's own modules only (`node:http`, `node:crypto`, `node:vm`, …).
- The listener binds `127.0.0.1` only, answers `GET` only, reads no request body and has no
  control of any kind.
- A dashboard failure never fails, stalls or changes a log.
- Text from the stream reaches the page's DOM only through `textContent` or attribute setters.
- Follow the code's style as it is: strict TypeScript, `exactOptionalPropertyTypes`-style optional
  fields (`x?: T | undefined` where the neighbours do), doc comments that say what and why, plain
  British English in comments and docs, no em dashes.
- Suites that must pass before a task is reported done, from the worktree root:
  `(cd server && npm run typecheck && npm test)`; a task that touches `tools/` or any doc also
  runs `(cd server && npm run typecheck:tools && npm run test:tools)`. A test that fails only
  under load (a timeout while other suites run) is run again alone before it is called a failure.
- Tests are written first and seen to fail, then the code.

## Task 1: The logger's observer and the dashboard server

Spec sections 4.1, 4.2 and the first two bullets of 6.

Files: `server/src/obd/logger.ts` (the observer), new `server/src/obd/dashboard.ts`, new
`server/test/obd/dashboard.test.ts`, `server/test/obd/logger.test.ts`.

- Add `LoggerObserver` and `LoggerDeps.observer` exactly as 4.1 gives them.
- Build `Dashboard` exactly as 4.2 gives it: the listener, the request rules in the table's order,
  the headers, the stream's order, the ring (20 000), the stream cap (8), the slow-viewer rule
  (8 MiB), the heartbeat, `close()`, the port fallback.
- For this task the page is a placeholder: `Dashboard` takes the page from a function
  `renderDashboardPage(nonce: string): string` imported from a new
  `server/src/obd/dashboardPage.ts`, which for now returns a minimal valid HTML document whose
  `<script>` and `<style>` tags carry the nonce. Task 3 replaces its body.
- `DashboardLog` (the `log` event's data) and the type of a `log.pids` entry are exported from
  `dashboard.ts` with the fields of 4.2.
- Tests as section 6 lists for `dashboard.test.ts` and `logger.test.ts`. The slow-viewer rule may
  be tested through a small seam (a lower limit passed in options) if a real 8 MiB backlog is
  slow; say so in the report.

## Task 2: The recorder, the settings and the tool text

Spec sections 4.3, 4.5, 4.6 and the daemon, config, format and tool-doc bullets of 6.

Contract first: change `docs/tools.md` before the code (the `obd_log_start` and `obd_log_status`
sections' Returns, the section "The OBD recorder" with a paragraph on the live page, and "The
`obdReader` setting" with the two new keys), then the code on both sides.

Files: `docs/tools.md`, new `server/src/obd/dashboardMeta.ts`, `server/src/obd/daemon.ts`,
`server/src/obd/protocol.ts`, `server/src/obdlogd.ts`, `server/src/config.ts`,
`server/src/obd/tools.ts`, `server/src/obd/format.ts`, `config.local.example.json`, and the tests
beside them (`server/test/obd/daemon.test.ts`, `server/test/config.test.ts`,
`server/test/format.test.ts` or wherever the OBD formatters are tested, new
`server/test/obd/dashboardMeta.test.ts`).

- `dashboardPids` with the scale table and the thresholds of 4.3.
- The recorder as 4.5: the option, the config schema, the start at the first `logStart` only, the
  retry, the audit line, `beginLog`, the observer, `dashboardUrl` in both results, `shutdown()`.
- The settings and text as 4.6, the line's wording verbatim.
- The acceptance of issue #45, as daemon tests with the fake ELM: samples arrive on the stream; a
  dropped link shows `link` down, then `gap` and `link` up; the listener refuses a connect to a
  non-loopback address.

## Task 3: The page and the demo

Spec sections 4.4 and 4.7 and the `dashboardPage.test.ts` bullet of 6.

Files: `server/src/obd/dashboardPage.ts` (replace the placeholder), new
`server/test/obd/dashboardPage.test.ts`, new `tools/obd-dashboard-demo.ts`, one row in
`tools/README.md`'s "Every file" table and a short section there on running the demo.

- Before writing any chart or page code, load the `dataviz` skill and the
  `frontend-design:frontend-design` skill with the Skill tool, and follow them where they do not
  conflict with the spec (the spec wins: no external resource, nonce on every tag, light and dark).
- `DASHBOARD_CORE` and the view as 4.4, with `DashCore`'s functions under the names given.
- The demo as 4.7. It runs with
  `node --import ./tools/ts-resolve.mjs tools/obd-dashboard-demo.ts` (see `tools/README.md` and
  how `tools/preflight-check.ts` imports `server/src`).
- Check the page in a real browser against the demo before reporting: start the demo, open the
  address with the `playwright-cli` skill, and look at a screenshot at a laptop width and at a
  phone width, in light and in dark; confirm the tiles update, a link drop shows and the gap is
  shaded, and the browser console has no error and no CSP violation. Stop the demo afterwards
  (only the process you started). Put the screenshots' paths in the report.

## Task 4: The docs

Spec section 5 and the public docs.

Files: `docs/safety.md` (the OBD reader's table: rule 6 and any sentence that says the recorder
has only a Unix socket; rule 1 if its list of what reaches the recorder needs the page named),
`docs/obd.md` (a section "The live page": what it shows, who it is for, how to get its address,
the two settings, that it has no controls, how to try it with the demo), `docs/architecture.md`
(where the recorder is drawn or described), `CHANGELOG.md` (an entry under "Unreleased", in the
style of the entries there, ending "Not yet run at the car"), `skills/bimmer-bridge/SKILL.md`
(where it covers `obd_log_start` or `obd_log_status`: give the user the page's address, and say it
is not for the driver), `README.md` only if it lists what the OBD reader offers.

- Every claim in the docs is checked against the code as built in tasks 1 to 3: read the code,
  do not copy the spec.
- `skills/` reference files are not touched (they hold only what a real session returned). If the
  skill has a version or a packaged copy that a test checks, follow what the test asks.
- Run the doc checks: `(cd server && npm test && npm run test:tools)` (it holds
  `toolsDoc.test.ts` and `doc-links.test.ts`) and
  `scripts/check-no-bmw-files.sh && scripts/check-public-tree.sh`.
