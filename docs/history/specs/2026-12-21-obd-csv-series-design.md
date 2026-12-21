# OBD logs: a CSV export, a series to chart, and a mention in the session report

Status: designed and built 2026-12-21. Issues: #163 (whole), and the item "a mention of OBD logs in the session report" left in #42. Both are what #166 (the report of a visit) waits for.

## 1. The CSV export (CLI only)

`bimmer-bridge-obdlog export <session> [--out <file>]`. The session is a name as `list` gives it, never a path. It reads the log's file only: no recorder is started, and one that runs is asked only whether it is writing this log, when the log has no end line.

**Where:** `<captures folder>/<session>.csv`, then `-2`, `-3` … when the name is taken. With `--out`, that file; one that exists is refused and left as it is. Not an MCP tool: a file on disk is for a person at a terminal, and Claude has the series below.

**Shape: one row per line of the log**, not one column per PID. K-line asks one PID per request, so no two PIDs share a time: a table with a column per PID would have to pair each value with another's time, which is an estimate. One row per reading holds only what was read; a spreadsheet filters or pivots on `key`.

| Column | Holds |
|---|---|
| `time` | the wall clock, ISO 8601 UTC, as in the log |
| `offset_s` | seconds since the log's start (monotonic), three decimals |
| `pid`, `key`, `name`, `unit` | the PID; empty on a gap and on the end |
| `value` | the number as logged; empty when there is none |
| `note` | empty for a reading; `no_data`, `timeout` … for a failed one; `gap 26 s: <reason>`; `end: <reason>` |

A gap is a row of its own with no value. UTF-8 with a byte order mark (Excel reads `°C` wrongly without one), `\n` line ends, fields quoted when they hold a comma, a quote or a line break. A text field that starts with `=`, `+`, `-` or `@` gets a leading `'`, so a spreadsheet never runs it as a formula.

## 2. A series Claude can chart

`obd_log_read` gains `pids` (1 to 6 keys or hex; `volts` for the port voltage). With it the answer is a series in place of the summary; `from`, `to` and `bucketSec` keep their meaning.

An argument, not a tool of its own: it is the same log, window and buckets.

**Shape:** a few lines of text, a blank line, then CSV with the columns `time` (ISO UTC), `offset_s`, and one per PID by its key. The chart tool of this setup takes a table with one ISO time column and number columns, and CSV is the smallest form of that. Each row is a bucket's start; each value the mean of the PID's readings in it, to four significant figures; an empty cell is a bucket with none.

**Buckets:** the smallest width of the summary's list that gives about 60 rows; `bucketSec` up to 240 rows, raised past that with a note, as the summary does. A coded value (`fuel_status`, `o2_present`, `obd_standard`) is the bucket's last reading: a mean of two codes is no code.

**Gaps:** a gap line splits the log, and a bucket never spans two parts. Between two parts is one row with no values, so no value mixes the two sides of a gap and no line is drawn across it, however short the gap and however rarely a PID is read. (The first build cut buckets on the monotonic clock alone and added rows afterwards; its review found a slow PID still joined, and a sleep averaged away.) Over 30 s with no reading breaks the line in the same way. The gaps are listed above the table with their times, so a chart can mark them.

**Time after a sleep:** the monotonic clock stands still while the Mac sleeps, so each part's `time` comes from its own readings, not from the start plus the offset. The parts are told apart by the order of the lines in the file.

**A PID with no reading** in the window: named in a line, and left out of the table. None at all: a line that says so and lists what the log holds.

## 3. The session report

`ediabas_session_report` gains `## OBD logs`, between Readings and Changes, when `obdReader` is set and a log was started on the same local day as the session (or as one of the sessions merged into it). One line per log, oldest first: name, label, preset, start, length and how it ended; then `Summaries: obd_log_read.` With no such log the section is left out: most reports have none, and the reader is optional.

Same day, as #166 asks. The report still reads files only: the recorder is not asked, so a log with no end line is `no end line (still recording, or cut off)`. A logs folder that cannot be read is said in the section and does not fail the report.

## Not built

A CLI command for the series; min and max per bucket (the summary has them); a chart drawn by the bridge; OBD logs in `ediabas_changes`.
