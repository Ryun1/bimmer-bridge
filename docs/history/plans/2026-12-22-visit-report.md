# Visit report: implementation plan

**Goal:** `ediabas_visit_report` writes one offline HTML file of a visit, with no VIN by default (#166).

**Spec:** `docs/history/specs/2026-12-22-visit-report-design.md`

**Constraints:** files only, nothing sent; never over a file; no script and no network in the page; no verdict or advice; `sessionReport.ts` and the `ediabas_session_report` handler stay untouched: the stored-view fixes (task B2 of `2026-12-21-review-fixes-and-architecture.md`) change them.

## Review focus

1. A VIN in a fault's detail, a car log note, an OBD label or hex: not in the file.
2. Markup in a module's text or a note (`<script>`, `"`): shown as text.
3. A session with no faults, no earlier visit, no OBD log or no trend values: the section says so or is left out; no crash.
4. A log with one reading, a flat line, or only gaps: a chart or none, never `NaN`.
5. An older session chosen: the trend stops at it and holds no later row.

## Tasks

- [x] **1. Points of a log** (`obd/series.ts`): `chartSeries(s, prefer, max)` gives columns and rows with a `gap` flag; `seriesText` prints from the same rows, its output unchanged.
- [x] **2. Trend rows as data** (`trend.ts`): `trendRows(...)` gives the head and the rows; `trendTable` prints them, its output unchanged.
- [x] **3. VIN mask** (`vinMask.ts`).
- [x] **4. Report data** (`visitReport.ts`) and **5. HTML** (`visitReportHtml.ts`).
- [x] **6. The tool**: contract in `docs/tools.md`, handler, tool counts, skill, CHANGELOG, architecture and safety docs.
- [ ] **7. Shared inputs** (done in the B2 pull request, which lands after this one): `ediabas_session_report` takes its session, comparison and block-3 read from `sessionReportInputs.ts`.
- [x] **8. Checks**: the suites; the file opened in a browser from the fixtures and from a real stored visit; a review by a fresh reader.
