# OBD recorder: a log start in flight can be stopped (issue #181) Implementation Plan

> **For agentic workers:** Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `logStart` that is still opening the reader is never left to start a log that nothing stops: not when the recorder closes (issue #181), and not when the user asks for `obd_log_stop`.

**Architecture:** `Daemon` (`server/src/obd/daemon.ts`) keeps the starts that have been asked for and have not become a log (`starts`). Closing and `logStop` both see them. `logStart` asks "was this start cancelled, or is the recorder closing?" before it opens the reader, after the reader is open, and after the live page's start, and from that last check to `this.log = run` nothing is awaited, so no close or stop can fall between.

**Source:** issue #181, from reading the code. The `logStop` half was found by another session on 2026-12-21 with a fake port whose open takes 500 ms: `logStop` answered `stopped: false`, then `logStatus` said `running: true`.

## Global Constraints

- Contracts first: `docs/tools.md` before the code.
- `PROTOCOL_VERSION` does not change: `logStop`'s new field is an addition, and only a recorder that has it sends it.
- After a refusal the reader is closed as always (`ATPC`, then the port), and no session file is left.
- No new error code: `obd_no_daemon` for a request met by a closing recorder ("ask again once" is right: the next call starts a new one), `cancelled` for a start ended by `logStop`.

## Decisions

1. **Refuse, not start-and-stop.** The issue offered both. A refused start leaves no file with no samples in it.
2. **The live page starts before the session file is created**, not after. That start is awaited (up to 2 s); with it in front, the file, the keep-awake and `this.log` are set in one synchronous run after the last check. If creating the file then fails, the page stays up until the recorder exits, as it does after any log.
3. **`logStop` answers at once** (`{ stopped: false, starting: true }`) and does not wait for the open: a Bluetooth LE scan can take 20 s. The same choice as `stopLog` for a reconnect.
4. **A start in flight counts as a log for a recorder of another version**: the `shutdown` op answers `obd_busy` and the version mismatch says `running: true`, so a second bridge version does not replace a recorder whose log is about to start.
5. **One-shot ops are refused too once the recorder is closing**, before a session is opened for them. One already on the reader finishes.

## Review Focus

1. A close while the open is pending, and the open then fails: the close still finishes, and the audit line holds the reader's error (the caller may see only its connection close, also `obd_no_daemon`).
2. Two starts asked for at once, then a stop: both are cancelled.
3. A start after a stopped start works: nothing stays cancelled.
4. A close during the live page's start: no log, no listener left.
5. A stop with a log running and a second start waiting: the running log is stopped, and the waiting start does not then start one.

---

### Task 1: The contract

**Files:** `docs/tools.md` (`obd_log_stop`; the rows for `cancelled` and `obd_no_daemon`), `skills/bimmer-bridge/references/errors.md` if its text no longer holds, `CHANGELOG.md` ("Unreleased").

- [x] `obd_log_stop` returns, for a start that was still opening the reader: `The OBD log was still starting (the reader was being opened), so it was stopped before it recorded anything.`
- [x] Commit.

### Task 2: The recorder

**Files:** `server/src/obd/daemon.ts`, `server/src/obd/format.ts` (`LogStopResult.starting?: boolean`), `server/test/obd/daemon.test.ts`, `server/test/obd/tools.test.ts`.

- [x] Failing tests, with an `openPort` the test holds: `close()` during a pending open refuses the start (`obd_no_daemon`), leaves no session file, sends `ATPC` last, holds no keep-awake and frees the lock; a `logStart` and a `read` sent on an open connection after `close()` never open the reader; `logStop` during a pending open answers `{ stopped: false, starting: true }` at once, the start rejects with `cancelled`, and `logStatus` says no log; Review Focus 1 to 5; `shutdown` during a pending open is `obd_busy`.
- [x] Run them: they fail on main's code.
- [x] Implement: `private readonly starts = new Set<{ cancelled: boolean }>()`, `private checkStart(start)`, `private refuseIfClosing()`.
- [x] `(cd server && npm run typecheck && npm test)` passes. Commit.
