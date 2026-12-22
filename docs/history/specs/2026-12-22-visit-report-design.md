# The report of a visit: one HTML file to hand over

Status: designed 2026-12-22. Issue: #166. Builds on #163 (a log's series) and the OBD logs in the session report (#42).

## The reader

Someone with neither Claude nor the bridge: a mechanic, or the owner a year later. So the file is not the markdown report in HTML. A real one of those (2026-12-20) is over 1 500 lines, most of them module idents, raw telegrams and "none stored in either read".

## The tool

`ediabas_visit_report`, a tool of its own: it always writes a file and answers with the path and what the file holds, where `ediabas_session_report` answers with the report itself. It reads the Mac's own files only: no cable, no engine request, no recorder.

| Argument | Meaning |
|---|---|
| `session` | the car session, as `ediabas_session_report` takes it; default the newest |
| `vin` | `true`: the VIN is shown when a stored read holds it; default `false` |

**Where:** `<captures folder>/bridge-visit-YYYY-MM-DD-HHmm.html` (the session's start, local), then `-2`, `-3` …; never over a file.

## What the file holds

1. **The visit:** date, first and last read, dash mileage and battery voltage when they were read, how many modules answered, how many entries are stored and how many are present now.
2. **Faults**, then **info memory** when it was read: per module, each entry's code, the module's own text, its state in English, frequency, mileage and logged conditions, and its stored detail. The module's raw fields are folded away. Modules with nothing stored are one line of names. Only modules that answered are in a session, and the file says so.
3. **Changes since the last visit:** the text of `ediabas_changes`, shortened: entries that are new, gone or changed; the unchanged ones and the empty modules as counts; what could not be compared in one line. The wake-ups and sleep cycles run to a line each, so they are folded under their first line (a print shows them).
4. **Car log:** the events between the two visits, and the fuses out at each.
5. **Battery and voltage:** the rows of `ediabas_trend` up to this visit, only the battery and mileage columns, and only those with a value.
6. **OBD logs of the same day**, with `obdReader` set: a line per log, and up to three small charts (coolant, engine speed, port voltage; else the first PIDs it holds), with the values in a table below. A line is never drawn across a gap.

**Left out: every other read** (idents, status jobs, the vehicle order). They mean nothing to this reader, and idents carry serial numbers. The file says how many there are and that the bridge keeps them.

No verdict and no advice anywhere, and the file says that too.

## The VIN

Four things keep it out:

- **The stored values are cleaned before anything is formatted** (`visitStore`), with the car log's notes and the log labels. A view shortens long texts, and half a VIN would no longer be recognised: the first build cleaned the finished report only, and its review found 13 to 16 characters left at such a cut.
- What is removed: every VIN found in any stored session (a BMW VIN in any field, in text or hex, and what a VIN field holds) with its last seven characters; anything shaped like a VIN; and any of them written as hex bytes. It removes too much rather than too little: a 17-character part number would go as well.
- Raw telegrams (`_TEL_…`) are dropped, and the reads that return the VIN (`C_FG_LESEN`, `AIF_LESEN`) are not among the sections.
- The finished report goes through the same removal once more.

What it cannot do: recognise a VIN split over two fields, or the last seven characters alone, when no stored read holds the whole; or a plate or a name in a note. The tool's answer says to read the file through before passing it on.

## The file

One document: inline CSS, no script, no link, no image. A `Content-Security-Policy` of `default-src 'none'` with inline styles only, so a browser loads nothing even if text got past the escaping. Every text is escaped. Charts are inline SVG. Light and dark, and a print style.

## How it is built

- `visitReport.ts`: `buildVisitReport(inputs)` gives plain data (`VisitReport`: strings, numbers and lists, no snapshot).
- `visitReportHtml.ts`: `renderVisitReport(report)` gives the HTML and knows nothing of sessions or jobs.
- `vinMask.ts`: `vinsIn(reads)`, `maskVin(text, vins)`, `maskDeep(value, vins)`.
- `sessionReportInputs.ts`: collects a session, the one before and their changes from the store, for this tool and `ediabas_session_report`; `visitStore` is the cleaned store.

## Not built

A PDF (a browser prints one); translation of the modules' German texts; photos; a chart of the trend (a few rows at uneven dates read better as a table).
