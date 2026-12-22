# Results: the review's fixes and architecture proposals 1 to 5

Plan: [review fixes and architecture](../plans/2026-12-21-review-fixes-and-architecture.md); the
review behind it: [the deep review](../research/2026-12-21-deep-review.md). Built on 2026-12-21
and 2026-12-22 as eleven tasks, each by its own implementer and checked by a separate reviewer,
then one review of the whole and one fix wave.

**Where it stands (2026-12-22).** All of it is on `main`. Every pull request was merged with CI
green on the exact commit whose tree became `main`. No release was made. Nothing was run at the
car or on the OBD reader; what has to be seen there is listed below.

## What was built

| Pull request | Task | What |
|---|---|---|
| #186 | B1 | car-path bugs |
| #187 | A1 | engine and cable-layer bugs (D76, D77, D78) |
| #188 | D1 | release, update and hook bugs |
| #189 | B2 | stored-view bugs |
| #190 | D2 | the engine builds without `reference/`; the parity job runs only when it can matter |
| #191 | B3 | proposal 1: a tool cannot send to the car without the checks; `server.ts` split up |
| #192 | A2 | proposal 5: error codes as a type, one opcode table, the engine's own words (D79) |
| #193 | C1 | OBD bugs; no request to a reader that may be busy |
| #194 | B4 | proposal 2: one model of the stored readings, and a store that only appends |
| #195 | A3 | proposal 4: the compiler holds that the cable is reached only through the gate |
| #196 | C2 | proposal 3: one owner for the reader; a log survives the reader's restart |

Not built: what the plan names as R1 to R6 (the review's sixth proposal, one release path, among
them), and the lower-ranked proposals of each area in the review. The skill's `errors.md` still
lacks four error codes (`bad_request`, `ecu_not_found`, `sgbd_unreadable`, `table_not_found`); the
server's own messages carry the advice.

## A safety hole found on the way

An ELM327 that is written to while it works stops, and can drop the start of the new line. What is
left of `0104` can be `04`, clear codes, past our gate. Release 0.17.0 can do that when a request
times out on a busy reader. That a reader drops characters is general knowledge of the ELM327, not
measured on this one. It took five rounds to close, as each review of a list of cases found one
more case; what ended it was one place that judges every answer, and a random test of a simulated
reader. In that test 14,000 seeded runs have no request written over a busy reader. The limits left
are in [safety.md](../../safety.md), row 5 of the OBD part.

## Decisions taken without the owner, and what each costs if wrong

| Decision | Cost if wrong |
|---|---|
| The plan was built without waiting for a review of it, in parallel lanes, merged one after the other | rework |
| The car log has no lock file, only a compare before the rename | one lost car-log event when two calls meet within microseconds |
| Two modules whose clocks are late by the same amount can still read "checked" | wake times late by that amount |
| `release.sh` still builds in place; the steps say to run it outside the live checkout | a release run in the live checkout disturbs the server |
| The latch file is put in place first and flushed after | a power cut leaves an unreadable latch, which refuses |
| The pre-flight still refuses a KWP2000* read it cannot place | such a read stays refused, as before |
| A stored read with one malformed set is refused whole, kept and logged | one odd read is missing from a view |
| After 12 s without a prompt the recorder writes `ATI`, never a request | one extra line in a rare case |
| A reader that answers `ATI` while its requests time out is not lost | up to 10 minutes of empty log |
| A running session has 6 s to find its reader again, so a dead one is noticed after about 18 s | noticed 3 s later than it could be |
| The privacy check has one more exception, the pinned tool list (argument names, no values) | a VIN field in that one file goes unflagged |
| D79 also covers the message of the jobs after a stuck one | one more sentence to reject with D79 |
| Two group names of one SGBD are two modules only when one visit read the same job by both | modules never read in one visit are compared, with both names shown |
| One module read by both of its names in one visit is then shown as two histories, with the reason | a doubled history; a list of aliases in the settings would cure it |
| A session file with no usable read does not count as a session | a view names an older session than the newest file |
| Nothing is subtracted between reads that two SGBDs answered, the CAS ring buffer among them | a "not compared" line where a number would have been right |
| A log start on an open reader asks the car once before it says it has started | about 0.2 s at a cold start |
| An open waits half a second after the reader's name before the first request | half a second an open |
| A stray `OK` can leave a single digit of a settings line; not closed | a one-digit line reaches a reader that runs one (`04` needs two) |
| Older ways round the cable gate were closed too, then the source rules stop: what a deliberate edit can still do is named in [safety.md](../../safety.md) | such an edit is seen by review only |

## Waiting for the owner

- **To confirm:** D74 to D79 in [DIFFERENCES.md](../../../ediabasd/DIFFERENCES.md) are "proposed";
  D76 to D79 are from this plan.
- **At the car**, by [the OBD checklist](../../at-the-car/obd-checklist.md): the time of `ATI` over
  Bluetooth LE (the pause of half a second rests on it), a log start with the ignition off, and one
  right after a health read.
- **To update a Mac:** the steps are in [CHANGELOG.md](../../../CHANGELOG.md), "Update from 0.17.0".
