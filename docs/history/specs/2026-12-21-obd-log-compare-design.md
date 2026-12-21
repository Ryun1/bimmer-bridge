# Comparing two OBD logs, and presets that hold what the comparison needs: design

2026-12-21. From issue #42 ("compare a session to an earlier one, for example fuel trims before
and after a repair"), the method of the logging spike
([2026-12-05](../spikes/2026-12-05-obd-logging-location-dashboard.md), "Comparing two sessions"),
and Ryan's answer the same day: "B, we want to read as much data as we can from the bluetooth
obd".

## 1. Why

Two drives never line up by time, so the fuel trims of two logs can only be compared by operating
condition. The summary (`obd_log_read`) gives time buckets, which cannot give a mean per
condition: that needs the file. The stage 1 design left comparing drives to Claude (its §5.10);
this moves the arithmetic into the bridge and leaves the reading of it to Claude.

## 2. Goals, non-goals, anti-goals

Goals:

1. `obd_log_compare`: two session names in, the fuel trims of both side by side per bank and per
   operating cell, with the difference. Files only; nothing is sent to the car.
2. The same from the CLI: `bimmer-bridge-obdlog compare <a> <b>`.
3. The presets hold what the comparison needs: `trims` gains RPM, coolant and the fuel system
   status; `warmup` gains load and the fuel system status; `coldstart` gains the fuel system
   status.

Non-goals: a window (`from`/`to`) for the comparison; comparing PIDs other than the fuel trims; a
chart; a mention in the session report; a change to `drive` (it logs no trims).

Anti-goals: a verdict ("leaner", "fixed"). The answer is readings only, as the cold-start section
is. A number printed for a cell with too few samples to mean anything.

## 3. Approaches

- **A. Comparison only**, using what each log holds. The recorder sends nothing new, but today's
  `trims` log has no coolant and RPM only every 10 s, and `warmup` has no load, so most
  comparisons would be by RPM alone with no warm filter.
- **B. A, plus the presets gain the missing PIDs.** Each added PID slows the others a little
  (about 250 ms a request on this car). **Chosen by Ryan**, who wants as much data from the
  reader as it can give. No real log exists yet, so no earlier log loses its match.
- A `compareWith` argument on `obd_log_read` instead of a tool: dropped. The answer has another
  shape and another purpose, and `ediabas_changes` is the precedent for a tool of its own.

## 4. The comparison

**Arguments.** `a` and `b`: session names exactly as `obd_log_list` gives them (anything else, a
path included, is `invalid_arguments`, as for `obd_log_read`). The same name twice is
`invalid_arguments`. The difference is always `b − a`; the answer says which is which.

**Joining.** Each short-term trim sample (`stft_b1`, `stft_b2`) is joined to the nearest sample,
before or after, of each other PID it needs, within a hold time: RPM and load 5 s, the fuel system
status 15 s, coolant and the long-term trim of the same bank 60 s. A join never crosses a gap
line. A short-term sample with no RPM near is not used.

**Filters**, each applied only when the log holds that PID, and named in the answer when it is
not:

- warm: coolant at or above 80 °C;
- closed loop: fuel system status 2 (closed loop). The log holds PID 03's first byte only, the
  first fuel system's status, so both banks are filtered on it and the answer says so (found in
  review; a status per bank needs the second byte in the file, which is not built). A log with no fuel-status sample (an older
  log, or a car that does not answer PID 03) is compared on the warm filter alone, and the answer
  says closed loop is not known.

**Cells.** RPM bands: under 1000 (idle), 1000 to 1999, 2000 to 2999, 3000 and over. Load bands:
under 30 %, 30 to 59 %, 60 % and over. When either log has no load, both are compared by RPM band
alone, and the answer says so. Only cells with a sample in either log are printed. (The spike
named four cells loosely; a grid needs no judgement about what "cruise" is. Claude's call.)

**Per bank and cell, for each log:** n, mean short-term trim, mean long-term trim, mean total
(short + long). Then the difference of the totals. With no long-term trim in a log, the total
column is the short-term trim and the answer says so; where only one log has it for a bank, no
difference is given for that bank (`n/a`), since the totals would differ by the long-term trim
itself (found in review). A cell with fewer than 10 samples in either
log prints its numbers and `too few` in place of the difference.

**The answer.** A line per log (name, label, preset, start, length, and which filters applied),
a line of how many short-term samples each log had and how many were used (and why the others
were not: cold, open loop, no RPM near), then one table per bank. A log still recording is
compared up to now, said first. A log with no fuel trims at all: one line saying so, no table.

## 5. The presets

| Preset | Gains | Weights after |
|---|---|---|
| `trims` | `rpm` 2, `coolant` 1, `fuel_status` 1 | 22 in all (was 18) |
| `warmup` | `load` 2, `fuel_status` 1 | 13 (was 10) |
| `coldstart` | `fuel_status` 1 | 18 (was 17) |

PID 03 is not in the engine's supported list, and neither are the trims it answers; whether it
answers 03 is not known until a log at the car. If it does not, each asking costs one request
slot with `NO DATA` (counted in the summary's header), and the comparison falls back as §4 says.

All are service 01 reads, which `policy/obd.json` already allows; the policy does not change.

## 6. What changes

- Contract first: `docs/tools.md` (the tool's row, the CLI line, the tool counts, the recorder
  paragraph's list of tools that never start a recorder), then `README.md`'s counts.
- `server/src/obd/compare.ts` (new), `tools.ts` (the action and the tool), `obdlog.ts` (the CLI
  command), `presets.ts`; the test fixtures generated from the presets.
- The `bimmer-bridge` skill's OBD section names the tool.
- `CHANGELOG.md`, Unreleased.

## 7. Only the car can prove

Whether the engine answers PID 03, and the real rates of the widened presets. Both wait for the
first log over Bluetooth LE.
