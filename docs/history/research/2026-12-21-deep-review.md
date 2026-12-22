# bimmer-bridge deep review, 2026-12-21 (main at 72ae53dc): the seven area reports

Seven read-only reviews, one per area, written by review agents and left as they were written but for paths. "CONFIRMED" and
"PLAUSIBLE" are the reviewers' own words. The controller re-ran or traced the findings numbered in
[the plan](../plans/2026-12-21-review-fixes-and-architecture.md); the plan decides what is built. `<scratch>` was a temporary folder and is gone.

---

# kline and gate

**1. How it is really structured**

The area is a pure rule (`gate/src/rule.zig`), a thin adapter over it (`kline/src/gate.zig`), an OS port (`port.zig`), and `Session`, which sequences gate → cancel → log → record → write.

- **Strongest idea:** the rule is a total function that refuses a frame if the *other* framing would read the same bytes as something refused (`rule.zig:62-74`). Gating the line rate per concept matches it in quality.
- **Main weakness:** the central guarantees are conventions, not types. `kline` exports the raw, ungated `Port` (`root.zig:9,19`), so "only the gate writes" is held by source-text scanning tests.
- `session.zig` is 836 lines of code and 1,983 of tests. The code half holds four things: the replay engine, the recording's write schema, receive diagnostics and the policy state machine.

**2. Proposals, ranked**

**P1. Check for other holders after `TIOCEXCL`, and delete the holder cache. (S/M, low risk)**
- Now: the holder check runs before the open. `device.zig:33-44, 129-182, 282-302` adds a one-shot 100 ms "none" cache to avoid a second scan.
- `TIOCEXCL` stops later opens only, so a process that opened in the gap stays on the line. safety.md's "Limits, accepted" says this. `device.zig:42-44` says the opposite ("still kept out").
- Instead: in `Port.open` (`port.zig:127`), run `holders.list` after `TIOCEXCL` and return `Locked` if it is non-empty or fails. Keep the runner's pre-request check, which avoids disturbing a busy cable. Delete `Remembered`, `remember`, `take`, `serves`, `holder_reuse_ms`, the clock hook and their tests.
- Buys: closes the race for processes the user can inspect. Root-owned holders stay invisible.
- Cost: one scan of about 10 ms per open, plus one open/close (and its modem-line effect) when a holder arrived in the gap.

**P2. Make the ungated port unreachable from the engine. (M, low risk)**
- Now: `ediabasd/src/root.zig` tokenises source and keeps allow-lists of names (`:445`, `:1034-1060`, `:1179`). `session.zig:2433` greps for `.write(` in three files.
- Instead: build two modules from `kline/`.
  - `kline`: `Session`, `Reason`, `RefusalInfo`, `LineSettings`, health queries, gate identity.
  - `kline_raw`: adds `Port` and `sys`, imported only by the CLI and tests.
  - Inside, `Port.write` takes a `gate.Cleared` value that only `gate.clear(concept, line, bytes)` returns. Loopback gets its own `writeBenchByte()`.
- Buys: outside `kline/`, naming `Port` becomes a compile error. Zig has no private fields, so `Cleared` is a strong convention inside the package, not a proof. The device-open and symbol checks stay; the port-related name lists can shrink.

**P3. One `Call` tagged union for recording, replay and session. (M, medium risk: the file format must stay byte-identical)**
- Now: `recording.Event` is a flat struct with about a dozen optional fields for 14 ops (`recording.zig:59-84`).
  - The reader's schema is in `load`. The writer's is format strings spread through `session.zig` (`:408, 542, 555, 625, 694, 807`).
  - Equality and printing are separate switches (`session.zig:238`, `:251`).
  - Seven methods repeat "switch device / build an Event / map the reason / record".
- Instead: `Call = union(enum){ line: LineSettings, dtr: bool, concept: []const u32, recv: RecvAsk, … }` with `write`, `parse`, `eql` and `format` in `recording.zig`. `Session` gets one `perform(call)` for the simple calls; `send` and `receive` stay explicit.
- Move `Replay` to `replay.zig`, and the tests to `session_test.zig` (as `obd_test.zig` already does).
- Buys: writer and reader cannot drift, and `session.zig` drops to roughly 400 lines of policy. Bug B2 is a product of the current shape.

**P4. Model the concept as a parsed value and the line as state. (S/M, medium risk)**
- Now: `concept: ?u32`, `line`, `line_concept: ?u32` and `latched` plus `refusal` are held together by checks (`session.zig:353-365, 661`).
  - The 16-bit check appears twice (`gate.zig:45, 54`).
  - `allowed_lines` repeats the rule's concept literals (`gate.zig:64-66`) and must be searched.
- Instead:
  - `gate.Concept = enum { bmw_fast, kwp2000_star, dcan }`, made only by `gate.parseConcept`, with an exhaustive `line()` method.
  - `latched` becomes `refusal != null`.
  - `line` and `line_concept` become `tuned: ?Concept`.
- Keep the caller's line request and its refusal. An SGBD asking for a wrong rate must still latch, so do not silently derive the line.
- Buys: a new concept without a line will not compile, and "latched without a refusal" cannot be expressed.

**P5. Fold `gate/` into `kline/`; keep the generator. (S, low risk)**
- A comptime parse does not pay. `std.json` needs an allocator, and a hand-written comptime parser would replace a strict, case-tested one. (I did not try `std.json` at comptime.)
- What does not pay is the separate package. libkline is its only build consumer. The generator wiring is written twice (`gate/build.zig:20-42`, `kline/build.zig:121-143`), and the case file runs twice in Zig (`cases_test.zig`, `gate.zig:81`).
- Instead: move `rule.zig`, `allowlist_json.zig` and the generator under `kline/src/gate/` and `kline/tools/`. Delete `gate/build.zig`, `build.zig.zon`, `tests.zig` and one case runner.
- While there: `never_by_service` holds only 10, 30 and 31 (`allowlist_json.zig:53`). Add the known write and actuation services (14, 27, 2E, 2F, 34–37, 3B, 3D), so a typo in the JSON fails the parse, not just a case.

**P6. Shrink what ships to what the engine uses. (S, low risk)**
- **C ABI:** its only user is the never-installed .NET reference, by P/Invoke. No code compiles `kline.h`, so nothing checks it against `capi.zig`. Move `capi.zig` behind a `-Dcapi` build option, and either delete the header or add a test that translates it and compares.
- **`Session.setBreak(true)`:** no caller in `ediabasd`; only the reference binds it. Put it behind the same option, so the engine's session has no break-on.
- **`kline probe`:** it holds a 25 ms break but has no opt-in, while `loopback` needs `--bench` (`cli.zig:35-39, 232`). It ships in `bin/`. Require `--desk`.

**A decision to revisit:** a `recordDir` that cannot be created lets the open succeed, then refuses every send (`session.zig:400-405`). The link treats that as a latch (`obd.zig` `latches`), so a folder problem writes `latch.json` and needs `ediabasd unlatch`. This is deliberate (hardening plan decision 6, D73). I would fail the open with `NotRecorded` instead, as replay already does. It is equally closed, `rec_failed` goes away, and the latch keeps one meaning. The cost is that DSR-only jobs would also fail. Keep the latch for a recording that fails mid-session.

**3. Bugs**

- **B1. `cableState` can block forever. CONFIRMED (reproduced on a scratch copy). Low–medium.** `cable_state.zig:43` opens `/tmp/kline-<device>.lock` read-only without `NONBLOCK`, and never checks that it is a regular file.
  - Trigger: a FIFO at that predictable path in shared `/tmp`.
  - Result: the call had not returned after 1.5 s, while `Port.open` correctly answered `Io`. The engine's `health` calls it (`health.zig:79, 88`), so health would hang.
  - Fix: `NONBLOCK`, plus the same `fileInfo` check `openLockFile` uses.
- **B2. A long concept block is recorded cut short, with no failure flagged. CONFIRMED (reproduced). Low.** `session.zig:619-625` formats into 1,024 bytes and stops with `catch break`.
  - Trigger: 200 ten-digit parameters. Result: `ok`, `failed=false`, 93 recorded. The engine accepts up to 1,024 (`obd.zig:53`).
  - A strict replay of that file then mismatches. Real blocks are far shorter.
- **B3. A process that opens the cable between the holder check and `TIOCEXCL` is not kept out. CONFIRMED in mechanism, on a pty only. Low likelihood.** `Port.open` succeeded with one other holder present. Two readers would then split the replies. This is an accepted limit in safety.md, but the `device.zig:42-44` comment is wrong. P1 fixes it.
- **B4. The Linux holder scan fails open where macOS fails closed. CONFIRMED by reading, not run. Low.** `holders.zig:249` and `:258` skip a process on any `opendir` or `readlink` error, `EMFILE`/`ENOMEM` included. The macOS branch returns `error.Io` for anything unexpected. Skip only `ACCES`, `PERM`, `NOENT` and `SRCH`.
- **B5. Two health checks at once can report "locked" with no session. CONFIRMED by reading, not reproduced. Trivial.** `cable_state.zig:52` probes with `LOCK_EX`; `LOCK_SH` would still detect a session without the probes colliding.

**4. Suspected and ruled out**

- Bytes written without the gate: only `writePaced` in the library, and the CLI's documented `loopback`.
- DTR, RTS or break after a latch: refused; only releasing a break passes.
- Purge or a cancelled paced send splicing two frames: possible on the wire, but it needs a gap short enough for the module to join them, a matching length and a matching checksum. From four bytes on, the service byte is still the approved one.
- Checksum byte not verified by the rule: a wrong one should only make the module drop the frame.
- 4,096-frame cap: per session, and each request opens its own.
- `write`: short writes, `EINTR` and `EAGAIN` are handled.
- Timeout arithmetic: `u64` nanoseconds from `u32` milliseconds, no overflow.
- `Port.open` error paths: they close the device, then the lock.
- Session freed under a cancel: the link's `handle_lock` covers it.
- Two sessions in one second sharing a recording file: documented (B31).
- Test quality: mostly behavioural over ptys. The exception is the `.write(` text scan, which P2 makes redundant.

**5. Not read**

- `sys/darwin.zig` and `sys/linux.zig` beyond the first constants, the fake-libproc tests in `holders.zig` (`:420` on), the later `capi.zig` tests, and `gate/README.md`'s "The version" section.
- `obd.zig` between roughly lines 460–585 and 640–1060; tests in `device.zig` and `live.zig`; most of `ediabasd/src/root.zig` (test names and three excerpts only).
- safety.md's OBD-reader rows and its later sections.
- No suites were run and no device was opened. Scratch reproductions are in `<scratch>/kline`. The repo is unchanged.

---

# Engine host and service

**Scope:** `ediabasd/`; paths below are relative to its `src/`. Read-only: I ran no tests and changed nothing. All findings come from reading and tracing code.

## 1. How the area is structured

`main` makes the Device. `cli` picks a command, `stdio` frames lines, and `front` handles approvals, latch, audit and dispatch. `service` holds job semantics, `runner` is a vtable, and `engine_runner` runs one worker thread per job. `device` is the only cable opener.

**Strongest idea:** "finished means joined". A job is published, joined, or declared stuck. When stuck, nothing the worker can reach is freed and the process exits 3. Ownership, cancellation and lock order are clear, and the checks fail closed.

**Main weakness:** the code is still shaped as a port. The API's error vocabulary has no home, the runner seam mimics `apiJob/apiState/apiBreak`, and invariants the build or type system could hold are held by about 3,750 lines that read source text. "What would a run decide?" is also implemented twice, and the copies have drifted (bug 1).

## 2. Proposals, ranked

**1. One decision function for describe and run. (M, medium risk)**
- **Now:** `screen.review` (screen.zig) claims "the same decision a run would make". The run's actual decision is spread over `service.runItem` (service.zig:~222-275), `job_screen.screenJobGated` (:136) and `engine_runner.refusedFor` (:~767, D70).
- **Do:** add `decision.zig` with `decide(policy, approvals, requested_ecu, variant: ?[]const u8, job, description) -> union { run, refuse: Rule, review: Reason, unknown_until_car }`. Describe renders it and the service acts on it. The argument screen stays a second step, because it needs a call. `refusedFor` stays as the last check once the car has named the variant.
- **Buys:** describe cannot promise what a run refuses. This also explains the layering: `policy` (names) and `screen` (text) are rightly separate and pure, while `job_screen` is the orchestrator and should call `decide`.

**2. An `api.zig` that owns the answer model. (M, low risk; golden files hold the output)**
- **Now:** `Failure`, `Outcome` and `Audit` live in describe.zig:28-35 but are used by front, stdio, latch, service, error_map and request. Describe in turn imports `service/error_map.zig` (:22), an upward dependency.
- Codes are strings that drive control flow: service.zig:257, 258, 267, 268, 542; job_screen.zig:227, 242.
- `audit.status` (audit.zig:14) maps strings to HTTP statuses and silently gives 500 for an unknown code.
- `bad_request` is built by hand in four places: front.zig:530, stdio.zig:244, service.zig:176, request.zig:270. `errorValue` exists twice (stdio.zig:326, service.zig:602) and the JSON `object` helper three times (front, health, describe).
- **Do:** `Code = enum`, an exhaustive `status(Code)`, `Failure`, `Outcome`, `badRequest`, `errorValue`, `object`. Make "fails the whole request" a property of the outcome rather than a comparison with `"frame_refused"`.
- **Buys:** a mistyped or new code becomes a compile error.

**3. Replace most of root.zig's source scanner with module boundaries. (L, medium risk)**
- **Now:** root.zig is a 117-line index followed by 28 tests with their own tokenizer, import follower and mutation suites. One test only keeps three copies of a needle list equal (:895); another bans a word from front.zig (:668). The scan's own comments list what it cannot see and defer to the symbol check (:445-456).
- **Do, step 1 (S):** move it all to `structure_test.zig`.
- **Do, step 2:** split libkline into `kline` (session, gate, identity) and `kline_device` (the `openDevice` entry point), and move `service/device.zig` into its own `device` module importing both. build.zig gives `device` only to the installed executable and device tests; `dev/`, `testing/` and the engine module then cannot name the open. This needs a narrow constructor in libkline, because `openDevice` is currently a `Session` method.
- **Keep:** the binary symbol check and the black-box tests. Delete only the scans the compiler makes redundant.
- **Note:** the scanner is deliberate (README.md, "The checks that hold it"). My argument is against the mechanism, not the guarantee. Modules cannot stop a hand-written OS open, but the README says neither existing check catches that either.

**4. Reshape the runner seam. (M-L, medium risk; touches cancellation)**
- **Now:** the vtable in runner.zig:68-98 has 11 functions, several returning state "valid until the next call" (`failure`, `sets`, `refused`, `sent`). The service polls `state()`/`wait()` and owns the break grace, while the runner owns the ENDE grace. "Stuck" is kept in three flags: service.zig:123, service.zig:476 and engine_runner.zig:191, OR-ed at front.zig:~209.
- **Do:** `begin()`, `run(call, timeout, grace) -> union { sets, failed, refused, timed_out, stuck }`, `end() -> { refused, sent }`. The runner becomes the sole owner of stuck.
- **Also:** drop the port wording. service.zig:108-111 tells the user to "restart Windows in the VM", and :405 logs that "api32.dll stays loaded". Neither applies to this engine. The golden files pin some of this text, so it needs a numbered difference.

**5. Split engine_runner.zig along its existing seams. (M, low risk once 4 is settled)**
- **Now:** ~1,095 lines of code and ~1,400 of tests hold thread lifecycle, engine boxes, group planning, refusal-to-latch mapping and the trace sink. Test-only fields are mixed into the production struct.
- **Do:** `worker.zig` (one-shot thread with publish, wait, join, stuck; testable with a dummy function), `plan.zig` (group and variant resolution), `trace_file.zig`. EngineRunner keeps the boxes and the latch.
- service.zig (610 code lines) needs no split.

**6. Build the object graph once, in place. (S, low risk)**
- **Now:** `Front.init` returns by value, so pointers to `self.policy` dangle and are re-patched per request (front.zig:~180-193, 309-311). A separate heap `Jobs` exists for the same reason. main.zig:46-52 makes a second `Latch` over the same file, which cannot see a refusal held only in memory; main.zig:37-45 and device.zig:22-26 explain this at length.
- **Do:** `Front.create` on the heap, one `Latch` made by the composition root and passed to both Front and Device. Delete the patching, `Jobs`, and the caveats. Both lock points stay; the second becomes stronger.

**7. Trim provenance from the shipped code. (S-M, no runtime risk)**
- A rough grep finds about 1,260 `D`/`P5-R`/`*.cs` references across all of `src` (interpreter included). Many header comments describe the .NET code rather than this code.
- Keep a `Dnn` where behaviour is surprising. Move the rest to DIFFERENCES.md.

**Inline tests:** about half of most files. That is idiomatic Zig; only root.zig and engine_runner.zig suffer from it.

## 3. Bugs

**1. `describe` on a group can say a job is allowed when a run refuses it. CONFIRMED by trace, not reproduced.**
- `describeList` evaluates `opened.ecu`, which is the group name (describe.zig:87; `describeJob` likewise at :112). It never applies `Policy.ecuRule` to `opened.variant`; the only production caller is engine_runner.zig:769.
- **Trigger:** variants.json maps a group to a variant that has a `deny.ecuJobs` or restricted entry the group lacks. `NVE_65:STATUS_PAIRING` is in the policy, and I saw no group entry carrying that job.
- **Outcome:** describe shows `allowed: true`, and `passed` if the description screens clean. The run answers `job_not_allowed` (D70). The run side is safe.
- docs/api.md:89 says "Describe gives the same answer a run would". D70 does not mention the gap.
- **Related, already accepted:** under D61 describe can also show `passed` for a job the screen refuses. DIFFERENCES.md calls that review advisory, so api.md:89 is wrong there too.

**2. Out of memory after a stuck job skips the latch backstop and exit 3. CONFIRMED by trace; very unlikely.**
- `front.handle` can return OutOfMemory from the audit lines or `sentValue` (front.zig:~275-288). `stdio.run` propagates it at :42, before the stuck check. `cli.answer` has the same shape at cli.zig:209.
- `Front.deinit` correctly frees nothing, but `main` then returns an error. Zig's start code exits 1 after freeing the process arena, which holds the Device and its latch, while the worker may still run.
- **Fix:** check `front.stuck()` on the error path too. Sweep M14 fixed only the write-error case.

**3. The refusal latch is not flushed to disk. PLAUSIBLE.**
- `state_files.Temp.create` writes, closes, then links or renames with no `fsync` of file or directory; I found no `fsync` in `src`.
- **Trigger:** power loss just after a refusal. An empty file fails closed (unreadable counts as latched); a missing one loses the latch.
- **Not checked:** actual APFS or ext4 behaviour.

**4. The engine does not notice its client dying mid-request. PLAUSIBLE, low.**
- One thread reads stdin and runs the job, so EOF is seen only after the request ends. A normal server close kills the child (`server/src/nativeClient.ts:549`). If the server itself crashes, an orphan can keep reading the car until the request budget (at most 60 s) runs out. I found no document calling this deliberate.

## 4. Suspected and ruled out

- **Normal stuck exit racing arena teardown:** `cli.exitStuck` calls `process.exit` directly.
- **Thread spawn failure hanging the wait:** `published` is checked first.
- **Cancel racing a freed box:** `box_lock` covers it.
- **Stale `done` signal between jobs:** handled.
- **SGBD parsing:** job, table and cell counts are capped at 20,000, 20,000 and 4 million, and files at 32 MB. Offsets are checked in i64, and the `unreachable`s sit behind those checks.
- **Pattern matcher blow-up:** linear, no backtracking, capped positions.
- **Symlink or FIFO swapped in for an SGBD on the run path:** `O_NOFOLLOW`, `O_NONBLOCK` and a file-type check.
- **Audit line forging:** everything outside printable ASCII is replaced.
- **Latch overwriting an earlier refusal:** link-first keeps the first; the rename fallback runs only when a re-read finds none.
- **Approvals re-read failing midway:** the old list stays in force.
- **variants.json lost update between processes:** last rename wins; documented, and it is only a cache.

## 5. Not read

- `interp/`, `link/`, `dev/` and `testing/`, beyond greps and one excerpt.
- Most inline test bodies, and most of root.zig after line 900 (test names and excerpts only).
- `win1252.zig` after line 130 and its table.
- docs/safety.md, beyond greps. README.md and DIFFERENCES.md only in the relevant sections.
- libkline internals, so the split in proposal 3 needs a feasibility check there.


---

# Interpreter and link

**Scope:** read-only; the repo is unchanged. To settle two bugs I ran two throwaway tests on a copy in `<scratch>/interp/repo` (recorded cable, no device; the copy is still there). Paths are under `ediabasd/src/`.

## 1. How it is structured
- `interp/run.zig` decodes and dispatches 184 opcodes onto `machine.zig` through C#-shaped operands.
- `host.zig` adds per-job services, and `engine.zig` the EdiabasNet lifecycle.
- `iface.zig` is a vtable. `link/live.zig` adapts it to `link/obd.zig`, which binds libkline and does framing and retries.

**Strongest idea:** upstream's quirks are ported deliberately, cited by line and held to golden traces. The opcodes I compared with the C# (move, swap, atsp, adds/addc/subc, mult, divs, shifts, scmp, spaste, strcat) match.

**Main weakness:** the code still has the shape of a port in progress: C#'s untyped operand fields, "not ported yet" plumbing, and upstream's mutable API surface that no production caller uses. Fidelity also extends to outcomes that are wrong for this product (bugs 1 and 2).

## 2. Proposals, ranked

**1. One typed dispatch table. (M, low risk)**
- *Now:* the 71 host opcodes in `run.zig`'s table say only `.host`, with the owning file in a comment. `host.zig:67-98` rebuilds the owner at comptime by matching mnemonics. Each of five ops files then has parallel `mnemonics` and `handlers` arrays and an `exec` that string-matches again at run time (`ops_iface.zig:39-50`, `ops_env.zig:28-39`, `ops_files.zig:26-38`, `ops_results.zig:33-43`, `ops_tables.zig:125-137`). Tests hold the comments to the lists.
- *Instead:* `Kind = union(enum){ core: CoreFn, results: ops_results.Fn, tables: …, env: …, files: …, iface: …, unimplemented }`, with each entry naming its handler. `JobHost.exec` becomes one switch that builds the context.
- *Deletes:* `Group`, `groups`, `listed`, five `exec`s, ten arrays, the list tests, and `NotPorted`/`not_ported` everywhere (`machine.zig:43`, `run.zig:85,115,143`, `engine.zig:589-590`, which says it cannot happen).
- *Buys:* a wrong mapping cannot compile.

**2. Make decoded operands a real union. (L, medium risk; the golden traces are the safety net)**
- *Now:* `Operand` is `mode` plus `data1/2/3: {none,reg,value,bytes}`. Accessors, `ops_string.startIndex`, and trace's `regName`/`immValue`/`rawValue` handle states that decode never produces (`operand.zig:112` and `:281` say so). About 149 "Invalid type" sites repeat the destination check.
- *Instead:* `union(enum){ none, reg, imm:{value,width}, str, indexed:{reg, index: ImmOrReg, offset: ?u16, len: ?ImmOrReg} }`, plus a table attribute `dest: ?[]const u8` (the failure message) checked once in `run.step`.
- *Keep:* the register-kind versus mode check, because file bytes can still mismatch there.

**3. Stop the interface depending on the interpreter. (M, low-medium risk)**
- *Now:* vtable members take `*Machine` so that they can call `setError` or `fail`, so `link/live.zig:49` imports the machine. Yet `obd.zig` already returns clean unions (`Transmit`, `SetResult`, `Dsr`, `StateBytes`), which `live.zig` unpacks into side effects (e.g. `transmitData`).
- *Instead:* `iface.Answer(T) = union(enum){ ok: T, raise: {code, otherwise: T}, failed: []const u8, canceled }`. `ops_iface.zig` applies it to the machine in one helper.
- *Buys:* `link/` needs only `errors` and `clock`, Live/Offline/Capture shrink, and link tests need no Machine.

**4. Split `obd.zig` where its own header already does. (M, medium risk: safety-critical, so move code without editing it)**
- *`link/transport.zig`:* session, latch, first reason, refusal hook, handle lock and cancel, sent log, and one checked method per cable call. This is the part `docs/safety.md` relies on, and it would become reviewable alone.
- *`link/transact.zig`:* parameters, framing, echo, NR78 and retries.
- *Remove in the same pass:*
  - the NR21/NR23 path, driven by four zero constants (`obd.zig:237-242`, used at about 879-900);
  - `comm_answer_len`, maintained in `live.zig` but never read by production code (its comment says so);
  - the second `params.parse` and length check (`live.zig:307-309` versus `obd.zig:480,497`): return the parsed kind from the setter instead.

**5. Make EcuPath and simulation immutable. (M, medium risk; goes against documented D24)**
- *Now:* I found no production caller that sets EcuPath or Simulation. Supporting changes still costs `clear_groups`/`close_sgbd` (`props.zig:74-77`), `servesEcuPath` and its checks (`engine.zig:392-401, 473, 782, 830, 904`), `host.ecu_folder` (`host.zig:63,195`) and `servesFolder` in `service/engine_runner.zig`.
- *The one SGBD-reachable path:* a refused `cfgis EcuPath`, which still changes the dictionary before failing.
- *Instead:* pass the folder once, and have a refused `cfgis` leave the dictionary alone, as a new D-number.
- *Cost:* the fixtures and tests that pin upstream's behaviour must change.

**6. One SGBD image reader. (M, low risk)**
- *Now:* bounds-checked XOR reading exists in `sgbd.zig:561`, `container.zig:64,382`, `tables.zig:369` and `vjobs.zig:328-385`. `container.zig` avoids `sgbd.parse` deliberately because the semantics differ.
- *Instead:* keep the semantics separate and share a small `sgbd_image.zig` (bounded byte/int/slice reads, header offsets, record sizes).
- *Also merge:* the two `stem`s (`engine.zig:1021`, `host.zig:415`), the entry copies (`engine.zig:965`, `host.zig:404`), and the Windows-1252 encoders (`engine.zig:1007`, `host.zig:374`).

**7. Retire port scaffolding by role. (M, low risk once the owner decides)** `dev/` and `testing/` total 17,836 lines.
- *Keep:* `best_asm`, `sgbd_builder`, `fixtures`, `replay`, `cable_rig`, `scripted_runner`, `mutate`/`fuzz`, `symbols`, `link_cases`, `job_cases`, `dev/replay_*`.
- *Candidates, only if the .NET engine is frozen:* `dev/listing.zig` (804 lines, a BESTDIS port), `dev/init_census.zig` (405), and the `run`/`follow` CLI paths whose purpose is comparison with .NET.
- *Keep `gate_screen`* if it is still used after policy changes; I did not establish that.
- *Untangle first:* `FilesLoader` and `EcuForms` live inside `trace_follow.zig` but are used by `host.zig`, `engine.zig` and `run_jobs.zig`. Move them to `testing/loaders.zig`.
- *Comments:* about 220 lines in `interp/` and `link/` cite rulings or plan tasks, and some are now false. `obd.zig:95` and `live.zig:60` say only the replay opener exists; `machine.zig:26` says "Left to plan 3". Keep the reason and drop the ticket.

**Your other questions**
- *`engine.zig`:* about 1,030 code lines and 2,280 test lines. Name resolution with the group map, and result retention, could move out. I would do that after proposal 5, which removes much of the coupling.
- *Errors:* codes are modelled once (`errors.Code`), but outcomes pass through `OpError`, `run.Outcome` and `engine.Failure`. Proposals 1 and 3 remove most of that.
- *Budgets:* cancel is checked before every instruction, waits are sliced, and NR78, retry and regeneration loops are capped. No opcode loop I read can ignore cancel without a bound. `max_steps` is null in production (`engine_runner.zig:200`), so a looping job ends only by the service's cancel. The memory caps are scattered; a `limits.zig` would help an audit.

## 3. Bugs

**1. A missing job can return the previous job's results as success. CONFIRMED (reproduced through `EngineRunner`).**
- *Where:* `interp/engine.zig:519` calls `setError(sys_0008)`, which honours the trap mask the previous job left. When masked it returns null, and `:475` returns `.ok = self.result_sets`, the old sets. `service/engine_runner.zig:760` passes them on. Line 510 (BIP-0009) has the same flaw.
- *Trigger:* within one request, job 1 runs `settmr` with bit 0 set and ends without restoring it; job 2 is not in that SGBD. My test ran TRAP then NOPE and got `state=ready`, with NOPE carrying TRAP's result.
- *Reachability:* the description screen stops missing `STATUS_*` jobs, but exact-allowed names (`IDENT`, `FS_LESEN`, `FS_LESEN_DETAIL`, …) skip it (`service/service.zig:253`). Not checked: whether any real BMW SGBD leaves that mask.
- *Outcome:* one job's data is reported under another job's name.
- *Note:* this matches upstream and is described at `executeNamed`, but it is not in DIFFERENCES.md, and `docs/api.md:373` promises SYS-0008.
- *Fix:* at top level, return these two errors as `.raised` whatever the mask, and give it a D-number. The engine test that expects "ok" after MASK must change.

**2. Turning on `traceDir` can change a job's result. CONFIRMED (reproduced).**
- *Where:* `interp/trace.zig:39` (`logStep`) reads operands through accessors that call `setError(BIP_0001)`. It runs before and after each opcode, only when tracing.
- *Trigger:* `move I0, S1[I0]` where the loaded value is past the string limit. Untraced: `ready`. Traced: `failed, BIP-0001: OUT OF RANGE`. By reading, with the trap masked it would instead change `trap_bit`, which `jt`/`jnt`/`eerr` read.
- *Note:* upstream does this too and the file header says so, but it is not in DIFFERENCES.md. A diagnostic switch should not alter live jobs.
- *Fix:* for the production sink, format from a non-raising read, or save and restore the trap state and discard the raise. Keep upstream's mode for the golden follower.

**3. `link/obd.zig:503` passes `block`, not `stored`, to `lineRefused`. CONFIRMED by reading; latent.** The comment above it says only the stored copy is read from there. If `block` aliased part of the stored buffer, the baud test could read a moved value and keep or drop reason `io` wrongly. No production caller aliases it. One-word fix.

## 4. Suspected and ruled out
- Retry double-send after a send or echo failure: only IFH-0009-class failures retry, and every resend passes the gate.
- A cancel lost to `transmitCancel(false)` at job start: the separate abort flag still ends the job.
- Endless NR78, retry or regeneration loops: capped and cancel-checked.
- Overflow or out-of-bounds from SGBD values in swap, serase, atsp, shifts, divs, indexed writes, jumps, table walks and the info section: bounded, or wrapping as in C#.
- Checksum index at the 0x800 buffer edge: handled (D43).
- 7-value KWP2000* block: upstream's exception, ported deliberately.

## 5. Not read
- `dev/` and `testing/` bodies (headers, imports and build wiring only), and most test bodies in `interp/` and `link/`.
- The middle of the `errors.zig` tables; `ediabasd/README.md` beyond its headings.
- `service/` and the top-level files, except where needed to trace bugs 1 and 2.
- The C# beyond the opcodes named above, `ObdTrans` and `TransKwp2000`.
- No full suite was run.


---

# MCP server car path

**Scope note.** Bugs 1–5 were reproduced with a scratch script driving `createAppServer`, `NativeClient` and `judgeCode` against the tests' stub engine. No real engine was started. The repo is unchanged. The scripts are `<scratch>/server/rep.ts`, `pf.ts` and `ex.ts`.

## 1. How it is really structured

The bottom is excellent. `NativeClient` is a FIFO with one choke point, `exchange` (nativeClient.ts:407). There every job line passes the Mac latch, the cancel check and the fresh-child health check, and every answer passes the second check. No tool can forget those.

That is the strongest idea: guards live where the line is written, with the call's context carried by `AsyncLocalStorage`.

The main weakness is that the layer above does not follow it. Policy, health, pre-flight, session recording and final-stop handling are conventions, re-assembled by hand in each handler inside one 1,530-line closure (`buildServer`, server.ts:537-2070). Four send styles result:
- hand-written: `ediabas_job` and `ediabas_watch`
- `BatchDeps`: jobs, faults, status, drain
- `runDeps` / `carLoop`: sweep and census
- `captureParts`: the vehicle order decoder

A new car tool that calls `ediabas.runJob` directly compiles and skips the Mac policy and pre-flight. The engine's policy and gate still hold, so this is lost defence in depth rather than a write path. Bugs 1, 2 and 4 come from this split.

## 2. Proposals, ranked

**1. A `CarCall` capability: make the unguarded send unreachable. (M, medium risk)**

*Now:* `ediabas` is in scope for every handler. The guard order is repeated at server.ts:1172-1186, 1224-1245, 1297-1299, 1333-1334, 1535-1574, 1746-1759 and 654-659.

*Instead:* split `EdiabasBackend` into `SgbdFiles` (list, describe*) and `JobPort` (`runJob`, `runJobs`). Only `carCall.ts` receives `JobPort`.
```ts
interface CarCall {
  admit(reqs: JobRequest[]): Promise<Admitted[]>;   // policy → health → pre-flight; collects warnings and notices
  send(a: Admitted[], o?: { timeoutSeconds?: number; startWithin?: () => number | Stop }): Promise<ItemOutcome[]>;
  readonly stopped: BridgeError | null;             // first final-class code; later sends refuse
}
type Admitted = JobRequest & { readonly [admitted]: true };  // unexported symbol
```
- `send` also does `onOk`, `onResult`, final-code noting and cancel.
- Sweep and census need per-item refusal instead of whole-call refusal, so `admit` takes a mode.
- *Deletes:* most of `BatchDeps`, `runDeps`, `guardedCarSend`'s wiring, and the `noteFinal` loops.
- *Buys:* "forgot a check" becomes a type error, and there is one stop rule.

**2. Declarative tool definitions, one module per family. (M, low risk)**

*Now:* a tool's nature is spread over its annotations, `CAR_TOOLS` (260), `ONE_CALL_TOOLS` (268), `NARROW_HINT` (233), the `sendsJobs: true` argument, and a separate `carRun` guard (1347, 1591).

*Instead:*
```ts
type ToolDef<S> =
  | { reach: "local"; run(a: Args<S>, c: LocalCtx): … }
  | { reach: "engine"; run(a: Args<S>, c: LocalCtx & { files: SgbdFiles }): … }
  | { reach: "car"; exclusive: string; run(a: Args<S>, c: LocalCtx & { car: CarCall }): … };
// common: name, title, description, input, narrow, audit(a)
```
- `reach` derives the annotations, health check, footer and exclusivity. Sweep and census share `exclusive: "module-run"`.
- *Files:* `tools/{health,files,car,moduleRun,drain,stored,carLog}.ts`, plus `callPipeline.ts` (today's `run`). `obd/tools.ts` fits the same shape.
- *Buys:* server.ts drops to wiring, and the contract test can also check docs/tools.md's "Reads the car" column.
- Do this together with proposal 1.

**3. Move run orchestration out of server.ts. (S–M, low risk)**

- *Module runs:* `prepareRun`, `readOrderFirst`, `startRun`, `beginRun` and `withOrderLines` (1373-1532) are a sweep/census start-up state machine. They belong in `moduleRun.ts`, returning a typed result.
- *Text surgery:* today `withOrderLines` edits English (`message.endsWith("Nothing was sent.")`, 1526), and `d.note.replace("the sweep's own list", …)` (1490) does the same. Give `BridgeError` a `sent: "nothing" | "some" | "unknown"` field rendered once, and pass `LoopWords` into `decide`.
- *Drain:* the 100-line handler (1725-1823) becomes `runDrain(car, snapshots, …)` in drainRead.ts.

**4. Collapse the two halves of `runModules`. (M, medium risk)**

*Now:* carLoop.ts is the right abstraction for sweep plus census, but the `also` feature duplicated it. `sendGroup` (783) and `sendAlso` (908) repeat the same compose, voltage item, whole-failure, pick-stop and count sequence. `runPass` and `alsoRequests` repeat the grouping and gate rule. "also" appears on 55 lines.

*Instead:* separate three things:
- `judgeItem(out): ItemVerdict` (read, silent, no_job, latched, error, owed), pure
- `sendWithVoltage(reqs, withVoltage): { items, stop }`, the only sender
- a planner that yields `{ kind: "main" | "ident", ecus, voltage }` from state

FS_LESEN and IDENT become two task kinds per module. Estimate: 200 to 250 lines fewer, with voltage rule D2 written once. The existing carLoop and sweep tests make this safe to try.

Do not force `watch` or `drainRead` onto this loop. Their shapes really differ; they should share only `CarCall`.

**5. One error-class table. (S, low risk)**

*Now:* whether a code ends a run is decided by `FINAL_CODES`, `NOT_SENT_CODES`, `BATCH_FINAL_CODES` and `"cancelled"` in carLoop.ts:143-203. vehicleOrder.ts and server.ts import those, and `readFaults` decides separately.

*Instead:* in errors.ts, `CODES: Record<Code, { effect: "final" | "not_sent" | "cancelled" | "item" }>`. Add `BridgeError.with(prefix)`, which keeps details and rule; five hand-copied `t.details = …; t.rule = …` blocks go (server.ts 642, 1440, 1528; carLoop.ts 418; and carLoop.ts 265, which rebuilds the same two fields for a batch item). A new code then cannot be left unclassified.

**6. config.ts: field readers, not a wholesale zod schema. (S–M, low risk)**

*Now:* the file is long because every key is "keep the good entries, warn about each bad one", hand-written in about ten `read*` functions, then a 70-line `if (key === …)` ladder (662-731), then mapped again in `Config`, `createAppServer`'s `common` and `ServerParts`. Zod's whole-object failure does not fit the per-entry leniency.

*Instead:* a table `FIELDS = { expectedSilent: listOf(20, entrySchema, usage), pinNotes: mapOf(50, keyRe, shortText, usage), … }`. Zod is used per entry, and the types and known-keys list are inferred from the table. Pass `config` whole to `buildServer` instead of about 20 optional copies. I estimate 300+ lines fewer across the two files.

**7. Build tests on one harness. (S, low risk)**

- tools.test.ts and nativeTools.test.ts each have their own `connect()`. The first still translates stdio methods back into the removed VM's HTTP routes (stubEngine.ts:1-8).
- `ServerParts` has optional safety inputs with fallbacks "(tests)", for example `engineChecks` and `macLatch`. Production should require them.
- Use one harness and split tests per tool module, following proposal 2.

## 3. Bugs

**1. The "[approvals changed]" notice is silently lost. CONFIRMED, reproduced.**
- *Drain read:* `ediabas_drain_read` calls `beforeSend` once per step, and each call overwrites `ctx.notice` (server.ts:1751). `ApprovalWatch.observe` reports a change once, so step 2 replaces it with null.
- *Trigger:* edit `reviewedJobs`, then run a drain read of two or more steps.
- *Result:* no notice, no `approvals_changed=1` audit field, and the next call does not show it either.
- *Same loss, by trace only:* `captureParts` discards `preflight()`'s return (server.ts:656).
- *Fix:* have `preflight` append to the call's notices.

**2. A module-run request can be sent after its budget, session and voltage checks have gone stale. CONFIRMED, reproduced.**
- *Cause:* `sendBatch` checks limits and computes `startWithinSeconds` (carLoop.ts:369-375), then waits in the FIFO behind any other tool's request, for up to 120 s. `send` has the same gap.
- *Reproduction:* a 25 s sweep with a parallel 60 s `ediabas_jobs` call sent its group at 60 s with `startWithinSeconds: 15`.
- *Result:* it can also pass the 10-minute car-session limit. This contradicts docs/tools.md, "Stops, checked before every request".
- *Fix:* re-evaluate limits in `beforeJobWrite`, where cancel is already re-checked. The start limit must be computed there too.

**3. The pre-flight can return a false `clear`. CONFIRMED on synthetic code, reproduced. Whether a real SGBD does this is not checked.**
- *Branches:* `analyseJob` ignores jumps but keeps straight-line register state. "Load `31 01 01`; jump over; load `21 01 01`; send" gives `clear`, though the taken path sends `$31`.
- *Undecodable code:* the loop `break`s (sgbdCode.ts:388-392) without marking anything unread. An unknown opcode first, or an empty job, gives `clear`, "0 requests checked".
- *Wrong outcome:* the frame gate refuses the frame and latches the bridge, which is what the pre-flight exists to avoid. Nothing unsafe is sent.
- *Docs:* safety.md:538 says ignoring jumps "errs toward blocking". That holds for the set of sends, not for their bytes.
- *Fix:* taint registers at jump targets, and return `not_checked` on incomplete decoding. Bump `ANALYSER_VERSION`.

**4. `ediabas_read_faults` keeps sending after an item-level final error. CONFIRMED, reproduced.**
- *Trigger:* `N62_TUE` answers, `CAS` gives `job_timeout`, `details: true`. The details request still goes out. By the same code a second chunk would too.
- *Inconsistency:* the sweep treats that code as final, and drain starts no further step. The comment at faults.ts:222 says it stops "as the sweep stops", but only whole-request failures do.
- `runVehicleSplit` behaves the same way, by trace. If deliberate, docs/tools.md should say so.

**5. `ediabas_session_report` contacts the engine. CONFIRMED, reproduced.**
- *Cause:* `cachedOnly` covers the descriptions, but `resolveTables` still calls `describeFileTable` (valueMeanings.ts:143 → server.ts:608).
- *Result:* this contradicts "Engine request: none" in docs/tools.md. It can start an engine with no health check, or wait behind a running sweep.
- *Related, by trace:* before any health call the pre-flight stamp is "unknown", so the same report prints without meanings. Output depends on call order.

## 4. Suspected and ruled out

- Answer lost when the engine answers then exits 3: 80 of 80 runs delivered it, including 300 KB answers.
- EPIPE on the child's stdin: swallowed, and the exit settles the request.
- Engine replaced mid-call: `onFreshChild` re-checks health before the first job line.
- A stale health answer clearing the Mac's latch: `observe` drops only the in-memory record; the file stands.
- Timed-out queue waiters breaking FIFO order: the tail still chains through them.
- Losing the cancel or tally context across the queue: the async context is preserved.
- Shutdown with a job in flight: the latch is written synchronously before the kill.
- Two calls of one car tool, or sweep plus census: refused before any request.

## 5. Not read

- `obd/` beyond tool registration.
- Formatters and stored-session views, except where called from here.
- The first half of vehicleOrder.ts.
- Most test bodies; I read harnesses, titles and selected cases.
- docs/api.md and docs/safety.md outside the relevant sections.
- The Zig engine and libkline, beyond a few greps.
- `watch/server`, which holds "cut copies" of several of these files, so proposals 2, 5 and 6 need a decision about it.
- I ran no vitest files.


---

# Stored views and formatters

## 1. How it is structured

There is one real fact here: at time T, module M answered job J(args) with these sets. `onResult` captures it in one place (`server.ts:569-572`) and all the stored views derive from it.

**Strongest idea:** every comparison names both reads and says why when it can't compare. Unknown fields fall through to `other:`, so a wrong assumption never hides data.

**Main weakness:** the views have no shared query layer or intermediate result.
- Each view finds reads, picks "the previous one", decides module identity and extracts numbers in its own way.
- Each then goes straight to strings, which other code parses again.
- Most of the bugs in section 3 come from this: the time, identity or visit of a read is lost between layers.

## 2. Proposals, by value

**P1. One reading model and query layer (M, low risk; do this first).**

*Now:*
- Read lookup has five variants with different semantics: `sessionDiff.ts:78`, `trend.ts:110`, `trend.ts:204`, `faultHistory.ts:101`, `faultHistory.ts:120`. Some take the first match, some the newest; some match name or variant, some variant only.
- Number extraction has four copies: `sessionDiff.ts:102`, `trend.ts:115`, `chargeAccounting.ts:30`, `mileage.ts:49`.
- Grouping sessions into 6 h visits happens inside tool handlers (`server.ts:282-306`, `1057-1080`, trend handler ~`1879-1897`).
- Stand-in reads are flagged through a module-level `WeakMap` (`sessionDiff.ts:86`).

*Instead*, a `readings.ts`:
```ts
interface Reading { at: number; session: string; asked: string; module: string /* variant ?? asked */; job: string; args: string; sets: ResultSet[] }
interface Visit { start: string; sessions: string[]; latest(module, job, args?): Reading | undefined }
interface Timeline { visits(): Visit[]; before(v: Visit, module, job, args?): { reading: Reading; standIn: boolean } | undefined }
```
*Deletes:* the lookup copies, the WeakMap, `loadRead`, `earlierReads`, `withEarlier` and `asJob`/`asResult`. Handlers shrink to `view(timeline, args)`. Fixes B4 and B5.

**P2. Drop `last-reads.json`; make sessions append-only (M, medium risk: migration).**

*Now:*
- `historyStore.ts` holds a second copy of six jobs that `sessions/` already has.
- It keys by variant; snapshots key by the requested name.
- It defines "previous" as the last car session (5 min gap, `carSession.ts:8`); the views use 6 h (`sessionDiff.ts:23`). After a 6 min pause, live `*` marks compare with 6 minutes ago and `ediabas_changes` with yesterday.
- A snapshot keeps only the last read per key, so an earlier read in the same session is overwritten.
- Every read rewrites the whole session file.

*Instead:* `sessions/<start>.jsonl`, one `{v:1, …Reading, outcome}` line per read, as `obd-logs/` already does. The live baseline becomes `timeline.before(...)`. Keep reading old `.json` files.

*Buys:*
- One meaning of "new".
- No read-modify-write, and a version field.
- Recording silent outcomes would let `moduleCheck` stop needing `sweep.json` for silence.

*Two cautions:*
- The CAS ring buffer deliberately compares with the last read even in the same session. `onResult` runs before formatting (`faults.ts:152-157`), so the baseline must exclude the current reading.
- The live rule is documented (tools.md "New since the last car session"), so this changes a contract.

I would **not** merge `car-log.json` or the seed files into this. They are owner-authored and editable.

**P3. Views return data; renderers print it (L, medium risk: exact-text tests).**

*Now*, code parses its own prose:
- `withFuse` regexes finished lines (`sessionDiff.ts:455-458`).
- `labelLogged` matches line endings (`carLogViews.ts:34`).
- `hasStatusPart` scans text (`formatEdiabas.ts:346`).
- `formatDescribeFileList` splits another formatter's output (`:691-704`).
- `note.replace(/^Times: /…)` appears in `formatHistory.ts:457` and `sessionDiff.ts:321`.
- Trend's `stateOf` regexes translated English (`trend.ts:217`).

*Instead:*
```ts
type Compared<T> = { kind: "compared"; prev: Ref; cur: Ref; standIn: boolean; value: T } | { kind: "notCompared"; why: Why; side: "this" | "previous" | "either" }
interface FaultState { present?: boolean; stored?: "stored" | "debouncing" | "obd" | …; occurred: boolean; raw?: string }
```
`diffSessions` returns `SessionDiff` and `renderDiff` prints it. No tool sets `outputSchema` or `structuredContent` today; this makes it cheap. Start with `faultStatus` and `sessionDiff`.

**P4. Module knowledge as profiles (M, low risk).**

*Now:*
- The `KGM_60`, `N62_TUE` and `KOMB60` job and field names are redeclared in about nine files: `sessionDiff`, `trend`, `sessionReport`, `drainRead`, `faults`, `historyStore`, `formatHistory`, `formatBattery`, `mileage`.
- The domain parsers live inside formatters: `parseBlock`, `rowKey`, `wrapLines`, `newCycles`.
- As a result `formatHistory` and `wakeDating` import each other, and `chargeAccounting` imports from `formatEdiabas`.

*Instead:* `modules/kgm60.ts`, `n62.ts`, `cas.ts` and `komb60.ts`, each holding job constants, field names, sentinels, odometer step and typed parsers (`parsePmInfo1(sets) → {cycles, counters, registrations, km}`). A new engine variant then means adding a profile.

**P5. Re-cut the `format*` files by subject (S after P3 and P4).** `formatEdiabas.ts` (811 lines) is really faults, generic job, whole-car, describe and vehicle status. `formatCommon`, `formatSends` and `formatRingBuffer` are good seams already.

**P6. One `jsonFile.ts` (S, very low risk).** Temp-and-rename is written seven times: `historyStore:151`, `snapshotStore:88`, `carLog:282`, `sweepState:123`, `vehicleOrder:253`, `preflight:414`, `census:163`. Of the five I read in full, only `carLog` and `vehicleOrder` remove the temp file on failure. Corrupt-file policy also differs: snapshots and last-reads are silently replaceable, the car log refuses. Suggest `readJson(path, schema)` and `writeJsonAtomic`, with corrupt files renamed aside. `realDate` also has three copies.

## 3. Bugs

I reproduced B1 to B7 with a scratch script on the repo's own modules, using synthetic reads or `server/test/data`. B8 is traced only.

**B1. Wake-up times marked "about … checked" with no real check. CONFIRMED.**
- *Where:* `wakeDating.ts:50-64`, fed by the 5 min baseline at `faults.ts:109`.
- *Trigger:* two live block-3 reads 5 to 15 min apart with the same newest row.
- *Result:* the counter advance is 0 and the clock advance 6 min, inside the 15 min tolerance. It prints `checked against the read of 11:54: 6 min apart over 0.0 days` and `about`.
- *Why it matters:* if the car had been awake for hours (the drain case), both reads share the wrong anchor, so every time is hours late but labelled verified.
- *Fix:* require a minimum span (6 h, say) and a newest row that differs.

**B2. Block 1 dated with the wrong read's clock; a false "no later than". CONFIRMED.**
- *Where:* `sessionReport.ts:45-46` passes block 3 without its time; `formatHistory.ts:450-455` anchors it on block 1's `readAt`.
- *Trigger:* block 1 read at 08:00 and block 3 at 12:00, merged into one visit.
- *Result:* the same counter value prints `no later than 12:00` in block 3 and `no later than 08:00` in block 1. The upper bound is 4 h too early.

**B3. Stale fault details shown as current in the session report. CONFIRMED.**
- *Where:* `sessionReport.ts:60-70`, `sessionDiff.ts:159-166`.
- *Trigger:* list and details at 07:00, list only at 12:00 (or a re-read later in one session).
- *Result:* the 07:00 detail sits under the 12:00 row, and the row says `(the detail read says: present now, stored)`, as if the module contradicted itself. The report prints no read times in the fault or generic views.
- *Fix:* print each read's `at`, and suppress the disagreement note when the detail is older than the list.

**B4. A module read via its group one day and by name the next is not compared, or skips a read. CONFIRMED.**
- *Where:* `sessionDiff.ts:175-181` and `384-402` key on the requested name.
- *Trigger:* `D_MOTOR` (answered by `N62_TUE`) yesterday, `N62_TUE` today.
- *Result:* two "not compared" lines. With an older `N62_TUE` read stored, it compares with that one, says `not read in the session of <yesterday>`, which is false, and marks a fault `new` that was present yesterday.

**B5. `ediabas_fault_history ecu=D_MOTOR` answers `not read in any stored session` when it was. CONFIRMED.**
- *Where:* `faultHistory.ts:98`, `221-223`.
- Counting by variant is documented; the flat negative is the defect. Resolve the group from stored `asked → module` pairs, or say which variant holds the reads.

**B6. Engine-off drain is wrong across a battery registration. CONFIRMED logic, narrow trigger.**
- *Where:* `chargeAccounting.ts:62-65` detects a reset only when a counter is lower.
- *Trigger:* a registration soon after an earlier one, so the counters pass their old values before the next read.
- *Result:* a confident but wrong mA figure in `ediabas_changes` and the trend.
- *Fix:* compare `STAT_BATTERIETAUSCH_LETZTER_WERT`, which is in the same `PM_INFO_1` read, and check the car log's `battery_registered`.

**B7. Two small display errors. CONFIRMED.**
- The live battery view prints raw German cycle text above "(decoded with the SGBD's STAT_RUHESTROM table)". `formatBattery.ts:380,384` call `ruhestromText` instead of `cycleText`; the repo's real fixture shows it.
- `faultHistory.ts:181` prints `frequency -1` where the other views say "not counted".

**B8. An older server can erase entries it doesn't recognise. CONFIRMED by trace, latent.**
- *Where:* `snapshotStore.ts:158` drops them without a log line, and `record` then rewrites the file without them. `historyStore.ts:189-195` does the same.
- It bites if the record shape changes while Claude Desktop still runs the old build. There is no version field.

**B9. Two servers adding to the car log at once can lose an event. PLAUSIBLE, tiny window.** `carLog.ts:193-197` is an unlocked read-modify-write. I did not race it.

**Design risk, not a bug:** the report puts `## Changes` last, so a whole-car report over 60,000 characters loses its most useful section first. The cut is announced; put Changes first.

## 4. Suspected and ruled out

- DST: arithmetic is in epoch ms; nonexistent local times are refused.
- Torn files with two servers: each write has its own temp name and a rename.
- Two servers shifting the live baseline: real, but documented. P2 removes it.
- Counter restart within block 3: detected when the older value is higher.
- KM/miles mixing in the trend: hand rows are in miles, bridge rows are converted.
- "Gone" from a failed read: only OKAY reads are stored.
- Unread shown as 0 or absent in the trend: it prints `–` or `not read`.
- `bridgeLogs` path handling: found nothing.

## 5. Not read

- Tests: only grepped, plus one fixture helper. I ran no vitest suites.
- `server.ts`: only the store wiring and the stored-view handlers.
- `census.ts`: first 120 lines. `preflight.ts`: grep only.
- `docs/tools.md`: the stored-view, storage and mileage sections, not all of "Output".
- The owner's real data folder was not opened, so I can't say how often B3, B4 or B6 has occurred.

Scratch files: `<scratch>/views/r.ts` and `<scratch>/views/hook.mjs`. From that folder, `node --import ./hook.mjs r.ts` reruns the B1 to B7 reproductions. Nothing in the repo was changed.


---

# OBD recorder and LE helper

**OBD area review (at 72ae53dc).** Nothing in the repo was changed. "Reproduced" means I drove the real `startDaemon` and `ObdClient` with a fake in-process port, using `<scratch>/obd/t.mjs`.

## 1. Structure

The layers are clean: Port → ElmSession → Logger → Daemon, with pure parsing, decoding and summary code beside them. The strongest idea is that a tool can never supply a line. Requests are built from numbers, and the exact bytes are judged inside the port's write.

There are two main weaknesses:
- **Nobody owns the reader.** Its state is spread over `own`, `log`, `run.opening`, `orphans`, `closings`, `queue`, `closing` and two timers (daemon.ts:399-410). #181 and bugs 2, 4 and 5 all come from that.
- **The answering module is dropped too early.** Frames carry `source`, but the PID, MIL and freeze-frame readers take the first match. On this car the gearbox answers first.

## 2. Proposals, ranked

**1. One `ReaderOwner` state machine (L, medium risk).**
daemon.ts does eight jobs: lock, socket server, dispatch, audit, dashboard start, reader lifecycle, ops and log lifecycle. Move the reader lifecycle to `readerOwner.ts`:
```ts
type ReaderState =
 | {s:"idle"} | {s:"opening"; for:"oneShot"|LogSpec; cancel:AbortController}
 | {s:"ready"; session:Session; idleAt:number}
 | {s:"logging"; run:LogRun; session:Session|null}
 | {s:"closing"; done:Promise<void>; then:"idle"|"shutdown"} | {s:"shutdown"};
```
- `stop()` and `shutdown()` act on `opening` as well as `logging`. After `shutdown` starts, nothing can enter `opening`.
- Deleted: `orphans`, `pending` and `run.opening`, plus the duplicate late-open cleanup in logger.ts:407-419 and daemon.ts:1090-1104.
- `dtcs` and `health` become functions over a session in `ops.ts`. The lock goes to `lock.ts`.
- This dissolves #181 and bugs 2, 4 and 5.

**2. Hand the open session to the log (S if done alone, low code risk; needs a car check).**
- `logStart` always closes the daemon's own session and reopens (daemon.ts:948-950). The 2026-12-20 record names that second open as why an SPP log cannot start on this reader: one working open per pairing.
- `pending = first.session` (line 972) is already an adoption path, so use `const first = this.own ?? await this.openSession()`, transferring ownership and its `onClose` handler.
- Result: `obd_health` then `obd_log_start` needs only one open. On LE it also saves a scan of up to 20 s. It does not fix reconnects after a drop.
- This is the best value for its size.

**3. Make replies source-aware (M, low risk).**
- Replace `pidValue` (daemon.ts:342), `Logger.valueOf` (logger.ts:335) and the ad hoc `find` calls (daemon.ts:843, 850) with one function: `answers(reply, {service,pid,frame?}): {source:number; data:number[]}[]`.
- Callers must then choose a policy: prefer the engine (`0x12`), or report per module. Record `src` on sample lines as an optional field.
- Fixes bug 1. Change docs/tools.md first.

**4. A signal table instead of a PID table plus satellites (M, low risk).** `PIDS` is not the single source today:
- `ATRV` is special-cased in daemon.ts:1115-1120, summary.ts:199 and dashboardMeta.ts:73.
- Scales and thresholds use key regexes (dashboardMeta.ts:18-52). Steps and thresholds use hex literals (summary.ts:68, 257-261). Decimals are in page JS (dashboardPage.ts:299).
- `WARM_C` is defined twice, `hex2` and `round3` repeatedly.

Use `Signal = {id, key, name, unit, kind:"analog"|"coded"|"counter", scale?, decimals?, step?, limit?, source: PidDef|"ATRV"}`. `kind` also stops the summary printing a mean for bit-coded `fuel_status`.

**5. Put the gate in one wrapper (S, low risk).**
- `SppPort.write` and `BlePort.write` each have to remember `judgeLine` (port.ts:168, blePort.ts:143), and an injected `openPort` bypasses it.
- Let transports implement `RawLink {writeBytes, onData, onClose, close, released}`, and make `gated(link, policy): Port` the only constructor of a `Port`.
- Make `released` mandatory, and replay `onClose` after close. `BlePort` does that; `SppPort` does not.
- Keep the second judging in `buildRequest`: it refuses before the reader is opened. A branded line type adds little once the wrapper exists.

**6. Make the live page real modules (M, medium risk).**
- Move `DASHBOARD_CORE` and the view to `obd/page/core.ts` and `view.ts`. The existing `tsc` already emits them, and the stage-install stale-file check already accepts `.ts`-backed files.
- Serve them as same-origin `<script type="module">` with `script-src 'self'`.
- Tests import the core instead of using `node:vm`, and the stream's events become one shared typed union.
- Costs: DOM types need their own tsconfig scope, and the source-run demo must use `dist`.

**7. Handshake with build and settings (S, low risk).**
- The handshake is `logStatus` plus a constant `PROTOCOL_VERSION = 1`. After an update or a settings change, an idle recorder keeps the old code and old reader. docs/obd.md:160 documents the wait as a workaround.
- Add a `hello` op returning `{protocol, build, configHash, running}`, and replace an idle recorder that differs.
- Risk: two installs sharing a data folder would keep replacing each other's idle recorder.

I would not make the recorder its own package. It shares the PID table, summary, config rules and audit with the server, so a split adds a boundary without removing a dependency.

## 3. Bugs, ranked

**1. `obd_read_dtcs` reports the gearbox's MIL and can hide the engine's freeze frame. CONFIRMED, reproduced.**
- daemon.ts:843 and 850 take the first `41 01` and `42 02` frame. The car's recorded `0101` reply has module `18` first, then `12`, both positive.
- With `18` = MIL off and `12` = MIL on with 2 codes, the tool returned `mil:false, count:0`. With `18` answering `42 02 00 00 00` first, it returned "none stored" although `12` held P0128.
- The first run recorded "No freeze frame" beside a stored P0128. That may be this bug; the raw `0202` reply is not in the record.
- The same first match makes logged `0C` and `0D` module `18`'s values whenever both answer. The file does not say so.

**2. `obd_log_stop` during a log start says nothing was running, then the log starts. CONFIRMED, reproduced.**
- `logStop` reads `this.log` outside the queue (daemon.ts:1071-1077). I got `{"stopped":false}`, then `running: true`.
- On LE the window is the scan, up to 20 s. By the code, a client that disconnects mid-start does not cancel the start either.
- It has the same root as #181 but needs no shutdown, so it is likelier.

**3. "mac slept" is never detected on this Mac. CONFIRMED for the clock; the logger path is traced, no real sleep was run.**
- logger.ts:252 needs wall time to outrun `performance.now()`. Node's hrtime here follows the clock that keeps counting in sleep: node 4,363,493 s, continuous clock 4,363,493 s, awake-only clock 2,097,027 s (Node 24.16 and 26.5).
- So sleep leaves no `mac slept` gap. The summary counts it as connected time, which lowers the rates, and `maxMinutes` runs through it.
- The logger test passes because its fake clock moves wall time only. summary.ts:129 and docs/obd.md:197 state the wrong assumption.
- Fix: treat a loop turn far longer than its possible timeouts, one-shots excluded, as sleep.

**4. A silent reader is never reopened for one-shot reads. CONFIRMED, reproduced.**
- The logger drops a session after 3 timeouts; the daemon's own session has no such rule. Every call re-arms the 60 s timer (daemon.ts:762-772).
- Five timed-out reads caused zero reopens. Asking again within a minute always hits the dead session.

**5. A client that arrives while a recorder is exiting can fail. PLAUSIBLE, not reproduced.**
- `server.close()` runs first and the lock is released last (daemon.ts:456-482). A new client spawns once (client.ts:121); that process finds the lock held and exits 0. The client then waits 3 s and reports `obd_no_daemon`.
- It needs a teardown longer than the new process's startup, such as SIGTERM while logging. Fix: respawn within the window.

**6. After a disk-full end, the live page keeps showing "Recording". CONFIRMED by trace.**
- `append` writes before it notifies the observer (logger.ts:470-473). If the `end` line also fails to write, no `end` event goes out.
- `hello.running` cannot correct it: the `log` event sets `running = true` (dashboardPage.ts:131).

**7. ELM replies can fall out of step after a long bus search. PLAUSIBLE, not checked on a real ELM.**
- After a 3 s timeout and a 3 s wait, `exchange` clears `owed` and writes (session.ts:112-116). If the ELM is still searching, that write aborts it with `STOPPED`.
- That reply resets the timeout count (logger.ts:317), so the 3-timeout reconnect may never happen.

**8. The LE helper may never send its first line. PLAUSIBLE, from memory of CoreBluetooth reports, not verified.**
- `pump()` returns when `canSendWriteWithoutResponse` is false and waits for `peripheralIsReady` (main.swift:126). I recall reports of it being false before the first write.
- The symptom would be `ready`, then a timeout naming `ATZ`. Worth checking before the visit; the usual workaround is to attempt the first write regardless.

**9. Minor, CONFIRMED by trace.**
- A page opened or reconnected after 20,000 events (about 80 minutes) shows too few samples and gaps until the end, because it counts replayed events.
- `stillBusy` says "Nothing more was sent for this call" (client.ts:63), but the recorder carries on with the op.

## 4. Suspected and ruled out

- PID formulas: all match J1979 as I know it. `14`–`1B` bank names assume the PID `13` layout.
- DNS rebinding and cross-site reads: Host, Origin and Sec-Fetch-Site checks are sound.
- Slow live-page viewers: cut off at 8 MiB, and they cannot stall the log.
- Two recorders at once: the lock covers it, and the old one removes its socket before releasing the lock.
- Torn last line, split prompt, `SEARCHING...`, late reply within the wait: handled.
- Per-sample means: acceptable, since the scheduler spaces each PID evenly.
- `compare.ts` joins: never cross a recorded gap.
- Swift threading: all state is on the main queue; stdin end and exit codes match the README.

## 5. Not read

- Most of `server/test/obd/` (only parts of the daemon, logger and page tests), and the individual cases in `obd-cases.json`.
- The second half of the demo tool, and the full text of safety.md's OBD rows (I read them cut off).
- `config.ts` and `server.ts` beyond their OBD lines.
- No suites were run, and `obd-ble` was neither built nor run.


---

# Tools, scripts, reference, watch

Paths are relative to the repo root. No suites were run. Two behaviours were reproduced in throwaway git repos under the scratchpad (`<scratch>/around`). Nothing in the repo was changed.

## 1. How the area is structured

There are three rings around the product:
- a **release ring**: stage-install, make-source-archive, make-tarball, formula, release.yml
- an **evidence ring**: golden files, reference engine, shared cases, skip pins
- a **history ring**: trip tools, tombstone tests, old-layout shims

**Strongest idea:** facts live in data files that every implementation replays, and release.yml ships only what a script that PRs also run has built.

**Main weakness:** things are added and then guarded by another test, rarely retired. Several tests exist only to hold two copies equal: `vm-watch-copies.test.ts`, `test_serve.py:544`, and the Zig-pin check in `packaging.test.ts`.

## 2. Proposals, ranked

**1. Set the .NET reference's exit now, and gate its CI job today.**

*Now:* `reference/` is about 31k lines of C#, 18k of them tests. The owner decided on 2026-12-14 to keep it "until DS2 is done" (`docs/history/results/m4-results.md:578`), so deleting it now goes against that. The evidence for narrowing it:
- Only the interpreter, link, trace, numeric and listing goldens carry upstream truth (EdiabasLib/BESTDIS). The request, service, stdio, error and state-file goldens compare our C# with our Zig.
- I found no commit since the 2026-12-11 switch-over that changed golden contents because of the reference. `a0c8af62` had to implement one health field in both engines.
- Zig replays every golden without .NET. Only CI's parity leg regenerates and compares them (`scripts/check-golden-rewrite.sh`).

*Do now (S, low risk):* run the parity leg only when `reference/`, `policy/`, `third_party/`, `global.json` or the engine's fixture files change, plus weekly. It takes 5–7 minutes of a scarce macOS runner.

*Do now (M, low risk):* move `jobs.json`, `tail-jobs.json` and `fixture-jobs*.json` out of `reference/harness/coverage`. `ediabasd/build.zig:26,93,95,161-164` reads them, so the shipped engine's build depends on the reference folder.

*At DS2 (L, medium risk):* tag `reference-final`, then delete:
- `reference/`
- `tools/engine-diff*.ts` and its test (about 2,460 lines)
- `kline/src/capi.zig`, `kline.h` and the shared library (`kline/build.zig:33-43`), whose only consumer I found is the .NET P/Invoke
- five skip pins and the `--no-reference` paths

*Lost by deleting:* generating expectations for new opcodes or fixtures, comparison on the owner's own SGBD files, and the back-out engine.
*Not saved:* the 123 MB submodule, because Zig tests need its five test SGBDs.

**2. Make `release.sh` "verify, then run the shipping path".**

*Now:* `release.sh:264-329` builds in place, stages, writes a health config, runs `env -i … health` and verifies it. `make-tarball.sh:111-168` does the same again. Nothing `release.sh` builds is shipped.

*Instead:* versions, suites, `make-source-archive.sh`, then `make-tarball.sh` in its temp folder. Delete `release.sh`'s build, stage and health half.

*Buys:* one implementation, the desk check exercises what ships, and bug 1 goes away. **M, low risk.**

**3. Plan CI by area.**

*Now:* `scripts/ci-plan.mjs:28` knows only docs versus everything else. A tools-only or watch-only PR takes all five macOS jobs. On PR run 50817976785 the parity job waited about 20 minutes for a runner. The ediabasd suite runs roughly 7–8 times per PR (Debug, ReleaseSafe, Linux, `replay fixtures`, two tarballs, formula).

*Instead:*
- Map paths to jobs in `ci-plan.mjs`, defaulting to everything for unknown paths. Main always runs everything.
- Drop the macOS Release leg on main, or justify it: the formula job builds the same archive on macOS.
- Put the Zig cache block, copied at `ci.yml:99-145` and `244-293`, in a composite action.

**M, low-to-medium risk** (a wrong map skips a needed job; the full run on main catches it).

**4. Use npm workspaces for `server`, `tools`, `watch/server` and a small shared package.**

*Now:* `tools/` has no package of its own. It works through `ts-resolve.mjs`, tsconfig `paths`, a vitest alias and scripts run from `server/`. `vm-watch-copies.test.ts` compares function bodies by regex because `clean`, `cleanLogText`, `fileTextTag`, `formatLogRead` and `fitText` are copied into `watch/server/src/format.ts`.

*Instead:* put those functions in one shared package, bundled or staged with the server. Give `tools/` its own manifest, and have the server export an explicit surface for tools. Today tools import about 14 server internals.

*Buys:* deletes the three resolution workarounds and the copy test, and server files can move freely. **M, medium risk:** `stage-install.sh` and the formula assume one lockfile in `server/`.

**5. Keep `watch/` in the repo, but make it independent.**

A separate repo would cost more than it saves. The real couplings are small. `watch/deploy/serve.py:66-74` copies the bridge's setting names only to warn about unknown ones, and `test_serve.py:544-567` regex-parses `server/src/config.ts` to keep them equal. So adding a bridge setting breaks the watch suite. `watch/server/src/config.ts:14-19` already does better: it ignores foreign keys and warns only on a case mismatch. Do the same in `serve.py`, delete the lists, and give watch its own path-filtered workflow. **S, low risk.**

**6. Retire finished-migration code.**
- `tools/test/removed.test.ts` (374 lines) lists removed paths under both old and new layouts. Replace it with one or two boundary rules, such as "server/src has no VM client".
- `Formula/bimmer-bridge.rb:64-72` keeps `mac-mcp`/`dev` fallbacks. Its comment says they go once `url` names a new-layout release, and `url` now names v0.17.0, which has that layout. `packaging.test.ts:583-602` asserts the shims, so delete both together.
- `car-compare.ts:126` still defaults to the .NET engine. It and `m2-corpus.ts` served finished trips: archive them, or default to Zig.

**S, low risk.**

**7. Use one toolchain pin and one BMW-file check.**

`scripts/zig-pin.json` is called the one place, yet `release.sh:31`, `update-mac.sh:23`, `ci.yml:91,242` and `fuzz.yml:49` repeat the version. Read it from the JSON. `check-public-tree.sh` covers everything `check-no-bmw-files.sh` does, and more robustly (bug 5), so delete the latter and call the former in pre-push. **S, low risk.**

**8. Give desk tools a structured health answer.**

`mcp-call-lib.ts` and `mcp-desk-lib.ts:44` decide whether a call may proceed by parsing `bridge_health` prose ("Engine: NAME", "WARNING", the replay sentence). Return MCP `structuredContent` beside the text and gate on that. Merge the two identical `connectBuiltServer` functions (`mcp-call.ts`, `mcp-desk.ts`). **M, low risk.**

**Skills:** error codes are explained in four places: `docs/api.md`, `docs/tools.md`, `docs/install.md` and the skill's `errors.md`. The only check I found (`api-errors-doc.test.ts`) covers `api.md` against the engine. Four of `api.md`'s 21 codes are absent from `errors.md`: `bad_request`, `ecu_not_found`, `sgbd_unreadable`, `table_not_found`. I did not check whether the server remaps them. A coverage test is cheaper than generating the text.

## 3. Bugs, ranked

**1. `release.sh` can disable the live bridge. CONFIRMED by trace, not run.**
- *Trigger:* a full run in the checkout Claude Desktop uses, at a commit whose engine differs from the pinned one. A version bump always does this.
- *Result:* `release.sh:268` overwrites `ediabasd/zig-out/bin/ediabasd` without updating `engine-pin.json`. The next engine start is refused with `engine_unavailable` until `update-mac.sh` runs.
- The refusal itself is by design. The script gives no warning, and `docs/development.md:425` asks only for "a clean tree". Proposal 2 fixes it.

**2. `brew install` is broken between the version bump and the sha commit. CONFIRMED from the documented steps and history; no brew run made.**
- Step 1 (`development.md:420`) changes the formula's `url` on main, which is the tap. The asset exists only after step 7, and `sha256` follows in step 8.
- For 0.17.0: `url` commit 13:24, release published 14:23:24, sha commit 14:23:50 (commit times, not merge times). In that window installs get a 404, then a checksum mismatch.
- *Fix:* change `url` and `sha256` together after publishing. CI already rewrites both for its own copy.

**3. `update-mac.sh` runs its pre-pull self. CONFIRMED: mechanism reproduced with a minimal script.**
- *Trigger:* `git pull` at line 48 brings a new `update-mac.sh`.
- *Result:* bash finishes with the old text, so a new build step is silently skipped until the second run.
- *Fix:* after pulling, `exec "$0" --no-pull` with the remaining flags.

**4. A release commit may never have had a complete CI run. CONFIRMED.**
- `ci.yml:31-33` cancels in-progress runs on main too. Runs 50826884106, 50729270029 and 50729149054 were cancelled this way.
- `check-release-tag.sh` does not ask whether CI passed, and `development.md:659` admits it.
- *Fix:* cancel only for pull requests, and have release.yml require a green CI run for the commit.

**5. `check-no-bmw-files.sh:7` misses non-ASCII names. CONFIRMED, reproduced.**
- `Prüf.prg` is listed as `"Pr\303\274f.prg"`, whose closing quote defeats the `$` anchor.
- Low impact: `check-public-tree.sh` catches it in pre-commit and CI. Pre-push runs only the weak check.

**6. A failed `npm ci` in `update-mac.sh:125` can leave the live server unstartable. PLAUSIBLE.**
- `npm ci` removes `node_modules` first, while the old `dist` stays registered. A network failure there would break the next Desktop start. I did not reproduce it.

## 4. Suspected and ruled out

- **Watch handshake:** fresh nonce, constant-time compare, token sent only to the address just proven, redirects not followed.
- **Agent log-path traversal:** textual check plus a final-path check on the open handle; reparse points and hard links refused.
- **`serve.py` exposure:** exact file names, one client IP, size caps, one token per run.
- **DHCP lease parsing:** Python and TypeScript differ on off-link leases on purpose, and it is documented.
- **CI flakiness:** the last 300 runs had 5 failures, all 13–14 December, on publish and fuzz branches.
- **Shell quality:** shellcheck at warning level gives one finding, an intentional empty assignment (`update-mac.sh:118`).
- **Pre-push:** unsetting `GIT_*`, the worktree redirect and the retry logic look correct.
- **CLAUDE.md's suite commands breaking the engine pin:** `zig build replay fixtures` does not install `ediabasd`.

## 5. Not read, or only sampled

- Most C# bodies in `reference/`; the agent's capture, self-test and Program code
- `install.ps1`, `discover.ps1`, `uninstall.ps1`, and the end of `update.ps1`
- Bodies of `engine-diff.ts`, `telegrams*.ts` and `m2-corpus.ts`, and the second half of `car-compare-lib.ts`
- Most of `tools/test/` beyond test names, and most of `test_serve.py`
- Skill text beyond structure and the error-code comparison
- CI cannot run the `.ps1` scripts for real; it only parse-checks them under pwsh 7
