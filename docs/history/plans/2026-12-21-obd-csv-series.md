# OBD CSV export, chart series and report mention Implementation Plan

> **For agentic workers:** Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A log exports to a CSV, Claude gets a few PIDs of a log as a table it can chart, and the session report names the day's OBD logs.

**Architecture:** Two pure modules take a parsed `Session` and return text: `server/src/obd/export.ts` and `server/src/obd/series.ts`. `ObdActions` finds the log by its listed name, as `logRead` does. The report's section is `server/src/obd/daySection.ts`, handed to `sessionMarkdown` as lines.

**Spec:** [docs/history/specs/2026-12-21-obd-csv-series-design.md](../specs/2026-12-21-obd-csv-series-design.md)

## Global Constraints

- Contracts first: `docs/tools.md` before the code.
- Files only. No recorder is started; `logStatus` only for a log with no end line, and never by the report.
- A log is named exactly as `obd_log_list` gives it; a path is `invalid_arguments`.
- An existing file is never overwritten.
- Readings only: no verdict.
- `server/src/obd/daemon.ts`, `policy/` and the session file's format do not change.

## Review Focus

1. A gap shorter than a bucket, and a `mac slept` gap of 0 ms on the monotonic clock: both leave an empty row. Task 2.
2. A long log (2 h, 40 000 readings): the default series stays under the text budget with 6 PIDs. Task 2.
3. A torn last line, a log with no end line, a reading whose `v` is not a number: exported or bucketed up to the last whole line, never `NaN`. Tasks 1 and 2.
4. A label or reason with a comma, a quote, a line break or a leading `=`. Task 1.
5. A session that started before local midnight with a merged half after it: logs of both days. Task 3.

### Task 1: The export

**Files:** create `server/src/obd/export.ts`, `server/test/obd/export.test.ts`; modify `server/src/obd/{tools,cli,summary}.ts`, `server/src/obdlog.ts`, `server/src/sessionReport.ts` (its free-name loop becomes `saveNew(dir, base, ext, text): string`), `server/src/server.ts` (`capturesDir` in the obd deps), `docs/obd.md`, `docs/tools.md` (the CLI paragraph).

**Produces:** `sessionCsv(s: Session): { text: string; readings: number; gaps: number }`; `ObdActions.logExport(a: { session: string; out?: string }): Promise<string>`; `ObdToolDeps.capturesDir: string`.

- [x] Failing tests: the header row and one row per line of the drive fixture, with its gap; every value equal to the log's; Review Focus 3 and 4; default name, then `-2`; `--out` on an existing file is `invalid_arguments` and leaves it unchanged; a path as the session is refused; `export` with no session or a bad option is a usage error (exit 2).
- [x] Implement; tests pass; commit.

### Task 2: The series

**Files:** create `server/src/obd/series.ts`, `server/test/obd/series.test.ts`; modify `server/src/obd/tools.ts`, `docs/tools.md`, `docs/obd.md`, `skills/bimmer-bridge/SKILL.md`.

**Produces:** `seriesText(s: Session, o: { pids: string[]; from?: string; to?: string; bucketSec?: number }): string`.

- [x] Failing tests: columns and means against hand-worked numbers; the drive fixture's 26 s gap; Review Focus 1 to 3; an unknown PID is `invalid_arguments`; a PID the log does not hold; hex, upper case and a PID given twice; `bucketSec` past 240 rows.
- [x] Implement; tests pass; commit.
- [x] Draw the drive fixture's series with the chart tool: it takes the table as it is.

### Task 3: The report

**Files:** create `server/src/obd/daySection.ts`, `server/test/obd/daySection.test.ts`; modify `server/src/sessionReport.ts`, `server/src/server.ts` (the `ediabas_session_report` handler), `docs/tools.md`, `CHANGELOG.md`, `docs/architecture.md` (the module list).

**Produces:** `obdLogsSection(dir: string, starts: string[]): string[]`; `sessionMarkdown(..., obdLogs: string[] = [])`.

- [x] Failing tests: a log of the day is listed, one of another day is not; Review Focus 5; no log or no `obdReader`: no section; a folder that cannot be read; nothing is sent and no recorder is started.
- [x] Implement; the full server and tools suites pass; commit.
