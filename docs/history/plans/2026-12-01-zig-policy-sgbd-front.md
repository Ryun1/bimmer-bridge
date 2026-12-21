# Zig Engine, First Layers: Policy, SGBD File Reader and Front Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Zig `ediabasd` that lists ECUs, describes SGBD files, reports health and clears the latch with no .NET runtime, built from a Zig job policy and a Zig SGBD file reader that give the same answers as the C# ones; jobs stay on the .NET engine.

**Architecture:** A new Zig package `ediabasd/` beside `kline/` and `gate/`. Phase 1 is pure libraries (Windows-1252 text, pattern matcher, job policy, SGBD file reader, description screen), each tested against a fixture the C# reference also runs. Phase 2 puts the front on them (config, state files, describe service, health, JSON-lines stdio, CLI) and compares the Zig binary with the .NET one over a whole Ecu folder. The Mac server can then send `ecus` and `describe` to the Zig binary, opt-in, while `job` and `jobs` go to the .NET engine exactly as today.

**Tech Stack:** Zig 0.16 (`ediabasd/`, importing `kline/` as a path dependency), C# on .NET 10 (`engine/ediabasd-net`, `vm-agent/EdiabasAgent.Core` and its tests, as the reference), TypeScript on Node with vitest (`mac-mcp/`, `dev/`).

**Spec:** [docs/superpowers/specs/2026-11-22-native-engine-design.md](../specs/2026-11-22-native-engine-design.md), "Milestones and acceptance", M3 items 1 (service and policy) and 2 (SGBD parser), with its amendments of 2026-11-30. The wire shapes are [docs/api.md](../../api.md): "Job policy", "Approvals", "Describe from the file" (`/ediabas/describe-file`) and "`ediabasd` stdio". The spec does not say the front lands before the interpreter; that, and the decisions below, are this plan's and are the owner's to change before work starts.

## Decisions this plan makes (not in the spec)

- **D1. The Zig engine runs no job.** Its `job` and `jobs` methods answer `ediabas_unavailable` (503) with `details.reason` `no_interpreter` and send nothing. Nothing in it opens the cable, sets a line or writes a latch.
- **D2. The Mac routes; the Zig front does not proxy.** With `describeEnginePath` set, the Mac server starts the Zig binary for `ecus` and `describe` and keeps the .NET child for `job`, `jobs` and `health`. A Zig front forwarding jobs to a .NET grandchild was rejected: killing the front on a timeout would leave the grandchild running its job on the car. Default behaviour is unchanged (the key is unset).
- **D3. Zig `describe` reads the file, with no interpreter.** It must give the answer the .NET engine's `describe` gives (which runs `_JOBS` and `_JOBCOMMENTS` on EdiabasLib offline). Task 11 measures that over the owner's Ecu folder; every difference is explained or fixed before task 12.
- **D4. Patterns: a subset, failing closed.** Zig has no regular-expression library. The policy's `namePattern` and `allow.patterns` are read only in the form given in task 2; any other pattern makes the Zig policy unavailable (every verdict `policy_unavailable`). The C# and TypeScript parsers accept more; both patterns in `policy/policy.json` and every valid shared parse case are inside the subset.
- **D5. Policy text outside Windows-1252 is refused.** SGBD text is Windows-1252, so a screen term or ignore entry with any other character can never match. The Zig parser refuses a policy holding one (in any string it compares), and counts a `reviewedJobs` entry holding one as ignored. Casing, letters and white space inside the repertoire come from a table checked against .NET (task 1).
- **D6. Config: strict JSON.** The .NET engine reads `config.json` with comments and trailing commas; the Zig engine refuses both with a message that says so.
- **D7. Audit lines: printable ASCII only.** The Zig engine replaces every character outside `0x20`–`0x7E` with `_`; the .NET engine replaces only control and format characters.

## Global Constraints

- Nothing in this plan talks to a car. No task runs `ediabasd job` or `jobs` (either engine), the `kline` CLI against a device, or any `bimmer-bridge` MCP tool. Describe, `ecus`, `health` and `unlatch` never open the cable.
- Never `ssh ediabas-vm` for EDIABAS or BMW tools.
- `third_party/ediabaslib` stays unmodified at its pinned commit.
- No BMW file enters the repo (`dev/check-no-bmw-files.sh` before every commit). Tests use synthetic SGBD bytes built in the test, and upstream's test SGBDs in place from `third_party/ediabaslib/EdiabasLib/Test/Ecu/` (`cmd_test1.prg`, `cmd_test2.prg`, `base1.prg`, `base2.prg`, `cmd_ident.grp` only). The owner's Ecu folder (`~/ediabas-ecu/Ecu`) is read only by task 11's desk run; its output stays outside the repo.
- `policy/policy.json` and `policy/telegrams.json` do not change. This plan adds two shared fixtures (`policy/win1252-cases.json`, `policy/screen-cases.json`); each is run by a C# test and a Zig test, and the C# result is the reference.
- The C# code is the reference for behaviour and for every message text that reaches a response. Where a task says "as `<file>`", read that file and match it; where the Zig side deliberately differs, it is one of D1 to D7 and nothing else.
- No Zig artifact is installed when a test fails: every install step depends on the test step, as in `kline/build.zig`.
- For Zig 0.16 standard-library usage, follow what already compiles here: `gate/src/allowlist_json.zig` (strict `std.json`, duplicate keys as errors, numbers that must be numbers), `kline/src/recording.zig` (files, JSON lines), `kline/build.zig` (modules, embedded files, generated source).
- Zig is `/opt/homebrew/bin/zig` (0.16). .NET is `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec` with `/opt/homebrew/opt/dotnet@10/bin/dotnet` (called `$D` below).
- Branches `native/zig-1-policy-sgbd` (tasks 1 to 5) and `native/zig-2-front` (tasks 6 to 12) off `design/native-engine`; one pull request per phase. Commit messages follow the repo's style: a component, a colon, a plain sentence (`ediabasd: the job policy passes both shared case files`).
- Suite commands, used by every task's last step:

```sh
(cd ediabasd && zig build test --summary all)
(cd kline && zig build test --summary all)
(cd gate && zig build test --summary all)
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
$D test engine/EdiabasLib.Native.Tests && $D test engine/ediabasd-net.Tests && $D test vm-agent/EdiabasAgent.Tests
(cd mac-mcp && npx vitest run && npm run test:dev)
dev/check-no-bmw-files.sh
```

## Review Focus

Inputs the spec implies but does not spell out, most likely first. Each has its test in the task named.

1. **A damaged or truncated SGBD file** (an offset past the end, a count of two billion, a 2-byte file such as the owner's `00MDS410.prg`): `sgbd_unreadable` with the reference's reason, no crash, no unbounded allocation. Task 4.
2. **A policy the Zig engine cannot read** (a pattern outside D4, text outside D5): every verdict is `policy_unavailable`, `health` shows `policyVersion` null, and the Mac refuses on the hash it then cannot compare. Tasks 3, 10 and 12.
3. **A latch file that is not a latch** (empty, not JSON, a directory, unreadable): `health` shows the unreadable latch, and `unlatch` removes a file it cannot parse. Task 8.
4. **An Ecu folder as a real one looks**: `X.PRG` beside `x.grp`, an extension in mixed case, a directory named `foo.prg`, more than 5,000 files, a folder that cannot be read. Task 7.
5. **A request line that is not a request** (over 64 KiB, not JSON, an array, an unknown key, an `id` that is an object, end of input mid-line): `bad_request` with the `id` echoed where there was one, and the server carries on. Task 10.

---

## File structure

```
ediabasd/
  build.zig, build.zig.zon, .gitignore
  src/root.zig          re-exports; `test { }` block naming every module
  src/win1252.zig       Windows-1252 decode, casing, letter/white-space classes
  src/pattern.zig       the pattern subset (D4)
  src/policy.zig        policy.json: parse, evaluate, hash
  src/sgbd.zig          the SGBD file reader
  src/screen.zig        description screen, approvals list, description hash
  src/config.zig        config.json and the XDG paths
  src/ecu_folder.zig    listing and reading the Ecu folder
  src/latch.zig         latch.json: read and clear
  src/variants.zig      variants.json: lookup
  src/audit.zig         audit line and audit.log
  src/describe.zig      ecus, describe, describeFile
  src/health.zig        health
  src/front.zig         method dispatch and audit
  src/stdio.zig         JSON lines
  src/main.zig          CLI
  src/testing/sgbd_builder.zig   synthetic SGBD bytes for tests
policy/win1252-cases.json, policy/screen-cases.json     new shared fixtures
vm-agent/EdiabasAgent.Tests/Win1252CasesTests.cs, ScreenCasesTests.cs
engine/ediabasd-net/Front.cs, Cli.cs                    describeFile (task 6)
dev/engine-diff.ts, dev/engine-diff-lib.ts, dev/test/engine-diff.test.ts
mac-mcp/src/splitBackend.ts, config.ts, server.ts, format.ts
docs/native/m3-results.md
```

---

# Phase 1: the libraries

### Task 1: Package scaffold and the Windows-1252 table

**Files:**
- Create: `ediabasd/build.zig`, `ediabasd/build.zig.zon`, `ediabasd/.gitignore` (`zig-out/`, `.zig-cache/`), `ediabasd/src/root.zig`, `ediabasd/src/win1252.zig`
- Create: `policy/win1252-cases.json`, `vm-agent/EdiabasAgent.Tests/Win1252CasesTests.cs`
- Modify: `policy/README.md` (one table row for the new fixture)

**Interfaces:**
- Produces, in `win1252.zig`:

```zig
pub fn decodeByte(b: u8) u21;
pub fn decodeAlloc(gpa: std.mem.Allocator, bytes: []const u8) std.mem.Allocator.Error![]u8; // UTF-8
/// Null when cp is not one of the 256 code points the table holds.
pub fn upper(cp: u21) ?u21;
pub fn lower(cp: u21) ?u21;
pub fn isLower(cp: u21) ?bool;
pub fn isLetterOrDigit(cp: u21) ?bool;
pub fn isWhiteSpace(cp: u21) ?bool;
/// Valid UTF-8 whose every code point is in the table.
pub fn inRepertoire(utf8: []const u8) bool;
/// .NET OrdinalIgnoreCase: code point by code point on upper().
pub fn eqlIgnoreCase(a: []const u8, b: []const u8) bool;
pub fn containsIgnoreCase(haystack: []const u8, needle: []const u8) bool;
pub fn trim(utf8: []const u8) []const u8;   // .NET string.Trim()
pub fn isBlank(utf8: []const u8) bool;      // .NET string.IsNullOrWhiteSpace
```

- Fixture shape: `{"comment": "...", "bytes": [ {"byte": "80", "cp": "20AC", "upper": "20AC", "lower": "20AC", "isLower": false, "letterOrDigit": false, "whiteSpace": false}, … ]}`, 256 entries in byte order, hex upper-case without prefix.

- [ ] **Step 1: Write the C# reference test.** `Win1252CasesTests.Fixture_is_what_dotnet_gives`: for each byte, `cp` is `Win1252.Encoding.GetString([b])[0]`, `upper`/`lower` are `char.ToUpperInvariant`/`char.ToLowerInvariant`, and the three flags are `char.IsLower`, `char.IsLetterOrDigit`, `char.IsWhiteSpace`. It builds the JSON text and asserts it equals `policy/win1252-cases.json`; with `BIMMER_WRITE_FIXTURES=1` in the environment it writes the file instead and passes.
- [ ] **Step 2: Generate the fixture.** Run: `BIMMER_WRITE_FIXTURES=1 $D test vm-agent/EdiabasAgent.Tests --filter Win1252CasesTests`, then the same without the variable. Expected: PASS, and `policy/win1252-cases.json` has 256 entries.
- [ ] **Step 3: Scaffold the package.** `build.zig` defines module `ediabasd` (root `src/root.zig`), a `test` step, and anonymous imports `win1252_cases` → `../policy/win1252-cases.json`. No executable yet. `build.zig.zon` names Zig 0.16 as `kline/build.zig.zon` does.
- [ ] **Step 4: Write the failing Zig tests** in `win1252.zig`:
  - `every row of policy/win1252-cases.json`: each function equals the row.
  - `decodeAlloc(&.{0x80})` is `"\xE2\x82\xAC"`; `decodeAlloc("abc")` is `"abc"`.
  - `containsIgnoreCase("Jobbeschreibung", "BESCHREIBUNG")`, `containsIgnoreCase("LÖSCHEN", "lösch")`, and not `containsIgnoreCase("Masse", "ß")`.
  - `inRepertoire("ä€")` true; `inRepertoire("Ω")`, `inRepertoire("\xFF")` false.
  - `trim("\u{A0} x \t")` is `"x"`; `isBlank("\u{A0}\r\n")` true.
- [ ] **Step 5: Run to see them fail.** Run: `(cd ediabasd && zig build test --summary all)`. Expected: compile error, the functions are not defined.
- [ ] **Step 6: Implement `win1252.zig`.** One comptime table of 256 entries written out in the source (not parsed from the fixture at build time; the fixture test is what ties it to .NET).
- [ ] **Step 7: Run the suites.** Expected: ediabasd tests pass; the C# suite passes.
- [ ] **Step 8: Commit.** `ediabasd: Zig package and the Windows-1252 table, checked against .NET`

### Task 2: The pattern subset

**Files:**
- Create: `ediabasd/src/pattern.zig`

**Interfaces:**
- Produces:

```zig
pub const CompileError = error{ Unsupported, OutOfMemory };
pub const Pattern = struct {
    pub fn matches(self: *const Pattern, s: []const u8) bool; // the whole of s
};
pub fn compile(arena: std.mem.Allocator, text: []const u8) CompileError!Pattern;
```

- The grammar, all ASCII: `^` *item*\* `$`. An *item* is an *atom* with an optional *quantifier*. An *atom* is one literal character that is a letter, a digit or `_`, or a class `[` … `]` of single such characters and ranges `a-z` with the low end first. A *quantifier* is `?`, `*`, `+`, `{n}`, `{n,}` or `{n,m}` with `n ≤ m ≤ 1000`. Both anchors are required. Everything else is `error.Unsupported`: a missing anchor, `\`, `.`, `|`, `(`, a negated or empty class, a non-ASCII byte, a quantifier with nothing before it, an empty pattern.

- [ ] **Step 1: Write the failing tests.**
  - Compiles: `^[A-Za-z0-9_]{1,64}$`, `^STATUS_[A-Z0-9_]+$`, `^[A-Z_]+$`, `^STATUS_[A-Z]+$`.
  - `Unsupported`: `""`, `([`, `^STATUS\_[A-Z]+$`, `^STATUS_\d+$`, `^STATUS_\p{Lu}+$`, `^STATUS_[A-ZÄÖÜ]+$`, `STATUS_[A-Z]+`, `^A|B$`, `^.+$`, `^[^A]+$`, `^[Z-A]$`, `^A{2,1}$`, `^A{1,1001}$`, `^+A$`, `^[]$`.
  - `^STATUS_[A-Z0-9_]+$` matches `STATUS_X` and `STATUS__`; not `STATUS_`, `status_x`, `STATUS_X\n`, `XSTATUS_X`.
  - `^[A-Za-z0-9_]{1,64}$` matches 64 `A`s; not 65, not `""`, not `FS_LESEN;FS_LOESCHEN`, not `FS_LESEN ` (trailing space).
  - `^A?A?A?AAA$` matches `AAA` (a later item must be able to take what an earlier optional one could have).
  - A 1 MiB string of `A` against `^[A-Za-z0-9_]{1,64}$` is false and returns (no recursion on input length).
- [ ] **Step 2: Run to see them fail.** Expected: compile error.
- [ ] **Step 3: Implement.** Match by simulating the set of live positions in the item list per input byte (time proportional to input length times item count); no backtracking recursion.
- [ ] **Step 4: Run the ediabasd suite.** Expected: PASS.
- [ ] **Step 5: Commit.** `ediabasd: the policy's pattern subset, refusing what it does not read`

### Task 3: The job policy

**Files:**
- Create: `ediabasd/src/policy.zig`
- Modify: `ediabasd/build.zig` (anonymous imports `policy_json` → `../policy/policy.json`, `policy_cases` → `../policy/policy-cases.json`, `policy_parse_cases` → `../policy/policy-parse-cases.json`), `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: `pattern.compile`, `Pattern.matches`; `win1252.inRepertoire`, `upper`, `lower`, `isLower`.
- Produces:

```zig
pub const rule_unavailable = "policy_unavailable";
pub const Verdict = struct { allowed: bool, rule: []const u8, screen: bool, ecu: ?[]const u8, job: ?[]const u8 };
pub const Policy = struct {
    load_error: ?[]const u8,          // null when loaded
    version: ?u32,
    revision: ?[]const u8,
    sha256: ?[64]u8,                  // lower-case hex of the embedded bytes; null for parse()
    screen_terms: []const []const u8, // empty when not loaded
    screen_ignore: []const []const u8,
    pub fn loaded(self: *const Policy) bool;
    /// ecu and job in the verdict are the upper-cased names once the shape rule passed.
    pub fn evaluate(self: *const Policy, arena: std.mem.Allocator, ecu: ?[]const u8, job: ?[]const u8, args: ?[]const u8, results: ?[]const u8) std.mem.Allocator.Error!Verdict;
};
/// Never fails for bad input: a file that is not a valid policy gives a Policy with load_error.
pub fn parse(arena: std.mem.Allocator, json: []const u8) std.mem.Allocator.Error!Policy;
/// parse() of the policy.json built in, with sha256 set when it loaded.
pub fn embedded(arena: std.mem.Allocator) std.mem.Allocator.Error!Policy;
```

- Reference: `vm-agent/EdiabasAgent.Core/JobPolicy.cs` (`Build` for what a valid file is, `Evaluate` for the seven steps and the rule strings `shape.ecu`, `shape.job`, `shape.args`, `shape.results`, `deny.substring:<s>`, `deny.token:<t>`, `deny.ecuJob`, `allow.ecu`, `ecu_restricted`, `allow.global`, `allow.pattern`, `default_deny`).

- [ ] **Step 1: Write the failing tests.**
  - `every case in policy/policy-cases.json`: `embedded().evaluate(ecu, job, args, results)` gives the case's `allowed`, `rule` and `screen` (347 cases; an absent `args` or `results` is null). On a mismatch print the case's `ecu`, `job` and `note`.
  - `every case in policy/policy-parse-cases.json`: `parse(text).loaded()` equals `valid` (89 cases); print the case's `name` on a mismatch.
  - `the built-in policy`: loaded, `version` 6, `revision` starts with `2026-11-30`, `sha256` equals the SHA-256 of `@embedFile` of the same file.
  - `an unloaded policy refuses everything`: `parse("{}").evaluate("NVE_65", "IDENT", null, null)` is not allowed, rule `policy_unavailable`, `ecu` and `job` null.
  - D4: a minimal valid policy text with `allow.patterns` `["^(A|B)$"]` does not load, and its `load_error` contains the pattern.
  - D5: a minimal valid policy text with `deny.substrings` `["Ω"]`, and one with `descriptionScreen.terms` `["λ"]`, do not load.
  - Names upper-case with ASCII rules only: `evaluate("nve_65", "ident", …)` gives `ecu` `NVE_65`, `job` `IDENT`.
- [ ] **Step 2: Run to see them fail.** Expected: compile error.
- [ ] **Step 3: Implement `parse`, `embedded` and `evaluate`.** Parse with `std.json` into a typed struct, unknown and duplicate keys as errors, `version` and `maxArgLength` through a number-token-only integer type as `gate/src/allowlist_json.zig` does for `Version`; `allow.restrictedEcus` and `deny.ecuJobs` as string-keyed maps that also refuse a duplicate key. "Upper-case" for a name is: unchanged by `win1252.upper` and no `win1252.isLower` character; "lower-case" for an ignore entry is: unchanged by `win1252.lower`.
- [ ] **Step 4: Run the ediabasd suite.** Expected: PASS, both case-file tests included. If a parse case fails because `std.json` accepts what the case says is invalid (a lone surrogate written as `\ud800`, a duplicate key written with an escape), refuse it in `parse` before or after `std.json`; do not change the case file.
- [ ] **Step 5: Commit.** `ediabasd: the job policy passes both shared case files`

### Task 4: The SGBD file reader

**Files:**
- Create: `ediabasd/src/sgbd.zig`, `ediabasd/src/testing/sgbd_builder.zig`
- Modify: `ediabasd/build.zig` (a build option `test_ecu_dir`: the absolute path of `../third_party/ediabaslib/EdiabasLib/Test/Ecu`), `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: `win1252.decodeAlloc`.
- Produces:

```zig
pub const max_file_bytes = 32 * 1024 * 1024;
pub const Error = error{ NotSgbd, OutOfMemory };
/// Why parse() or table() gave NotSgbd, in the reference's words.
pub const Diagnostic = struct { message: []const u8 = "" };
pub const Parameter = struct { name: []const u8, type: ?[]const u8, comment: []const []const u8 };
pub const Job = struct { name: []const u8, comment: []const []const u8, arguments: []const Parameter, results: []const Parameter };
pub const InfoLine = struct { key: []const u8, value: []const u8 };
pub const Table = struct { name: []const u8, columns: []const []const u8, rows: []const []const []const u8 };
pub const File = struct {
    info: []const InfoLine,              // the file's own lines before the first job, in file order
    jobs: []const Job,                   // job-table order
    table_names: []const []const u8,     // file order, first of a repeated name only
    pub fn job(self: *const File, name: []const u8) ?*const Job;       // ASCII case-insensitive
    pub fn infoValue(self: *const File, key: []const u8) ?[]const u8;  // first of the key, case-insensitive
    pub fn jobCode(self: *const File, arena: std.mem.Allocator, name: []const u8) std.mem.Allocator.Error![]u8; // empty for an unknown name
    pub fn table(self: *const File, arena: std.mem.Allocator, name: []const u8, diag: *Diagnostic) Error!?Table;
};
/// All text is UTF-8, decoded from Windows-1252. data must outlive the File.
pub fn parse(arena: std.mem.Allocator, data: []const u8, diag: *Diagnostic) Error!File;
```

- Reference: `vm-agent/EdiabasAgent.Core/SgbdFile.cs`. Its class comment is the layout; its limits (`MaxJobs`, `MaxTables`, `MaxCells`), its order of checks and its messages are copied. The messages reach responses as `sgbd_unreadable`'s reason, so they are exact: `the file is larger than 33554432 bytes`, `not an EDIABAS object file`, `the <what> offset <v> is outside the file`, `the <what> is outside the file`, `job count <n> does not fit the file`, `job table entry <i> is not a job name`, `job table entry <i> is not a job`, `info length <n> does not fit the file`, `table count <n> does not fit the file`, `table index entry <i> is not a table`, `a field runs past the end of the file`, `table <name> runs past the end of the file`.
- `sgbd_builder.zig` is a port of `SgbdBuilder` in `vm-agent/EdiabasAgent.Tests/SgbdFileTests.cs:7` with the same methods (`job`, `table`, info lines, `build`).

- [ ] **Step 1: Port the builder and write the failing tests.** One Zig test per test in `SgbdFileTests` (`SgbdFileTests.cs:113` onward), same name in snake case, same assertions. Add:
  - `every prefix of a built file parses or is NotSgbd`: for each length 0 to the file's length, `parse` returns a `File` or `error.NotSgbd` with a non-empty message (run under the testing allocator: no leak, no crash).
  - `a count of 0x7FFFFFFF is refused`: once for the job count, once for the table count, once for a table's rows; each `NotSgbd`.
  - `a 2-byte file`: `NotSgbd`, message `not an EDIABAS object file`.
  - `upstream's test files parse`: under `test_ecu_dir`, `cmd_test1.prg` has 17 jobs and 1 table name, `cmd_test2.prg` 34 jobs, `base1.prg` and `base2.prg` 5 jobs each, `cmd_ident.grp` 2 jobs and no table; every job name is 1 to 64 characters of `[A-Za-z0-9_]`, and every table named in `table_names` reads with `table()`. A missing directory fails the test with `run: git submodule update --init third_party/ediabaslib`.
  - `text is decoded from Windows-1252`: a built file whose job comment holds byte `0xF6` gives a comment line containing `ö`.
- [ ] **Step 2: Run to see them fail.** Expected: compile error.
- [ ] **Step 3: Implement `sgbd.zig`.** Every read goes through one bounds-checked reader that applies the XOR, as the reference's `Reader` does; no slice of `data` is indexed outside it.
- [ ] **Step 4: Run the ediabasd suite.** Expected: PASS.
- [ ] **Step 5: Commit.** `ediabasd: the SGBD file reader, with the reference's tests and bounds`

### Task 5: The description screen and approvals

**Files:**
- Create: `ediabasd/src/screen.zig`, `policy/screen-cases.json`, `vm-agent/EdiabasAgent.Tests/ScreenCasesTests.cs`
- Modify: `ediabasd/build.zig` (anonymous import `screen_cases`), `ediabasd/src/root.zig`, `policy/README.md`

**Interfaces:**
- Consumes: `policy.Policy` (`screen_terms`, `screen_ignore`), `policy.Verdict`, `win1252` functions.
- Produces:

```zig
pub const hash_length = 12;
/// First 12 lower-case hex digits of the SHA-256 of the trimmed description's UTF-8 bytes.
pub fn descriptionHash(description: []const u8) [hash_length]u8;
pub const ApprovalList = struct {
    pinned_count: usize,
    ignored_count: usize,
    entries: []const []const u8,        // distinct pinned entries as written, sorted by bytes
    pub fn init(arena: std.mem.Allocator, reviewed_jobs: []const []const u8) std.mem.Allocator.Error!ApprovalList;
    pub fn entriesHash(self: *const ApprovalList) [hash_length]u8;
    /// The pinned hashes for ECU:JOB (upper-cased names from the verdict), or null.
    pub fn lookup(self: *const ApprovalList, ecu: []const u8, job: []const u8) ?[]const [hash_length]u8;
    pub fn sameAs(self: *const ApprovalList, other: *const ApprovalList) bool;
};
pub const ScreenResult = struct { passed: bool, matched: []const []const u8 };
pub fn screen(arena: std.mem.Allocator, p: *const policy.Policy, description: ?[]const u8) std.mem.Allocator.Error!ScreenResult;
pub const Fetch = enum { skipped, read, failed };
/// "not_required", "not_checked", "passed", "needs_review" or "reviewed".
pub fn review(arena: std.mem.Allocator, p: *const policy.Policy, approvals: *const ApprovalList, v: policy.Verdict, fetch: Fetch, comment: ?[]const u8) std.mem.Allocator.Error![]const u8;
```

- Reference: `vm-agent/EdiabasAgent.Core/CommentScreen.cs` (`ApprovalList`, `CommentScreen.Screen`, `DescriptionHash`) and `EdiabasService.ToJobVerdict` for `review`.
- Fixture shape, all judged with the repo's own `policy.json`:

```json
{ "comment": "...",
  "screen":    [ { "description": "…or null", "passed": true, "matched": [], "note": "…" } ],
  "hashes":    [ { "description": "…", "hash": "0123456789ab" } ],
  "approvals": [ { "reviewedJobs": ["…"], "pinned": 1, "ignored": 2, "entries": ["…"], "hash": "…",
                   "lookups": [ { "ecu": "NVE_65", "job": "STATUS_X", "hashes": ["…"] } ] } ] }
```

- [ ] **Step 1: Write the C# reference test and the inputs.** `ScreenCasesTests` runs every `screen` case through `new CommentScreen(JobPolicy.Embedded.ScreenTerms, JobPolicy.Embedded.ScreenIgnore, [])`, every `hashes` case through `CommentScreen.DescriptionHash`, and every `approvals` case through `ApprovalList`. With `BIMMER_WRITE_FIXTURES=1` it fills in the expected fields of the file's inputs and rewrites it. Write the inputs by hand:
  - `screen`: the descriptions used in `ScreenTermsV4Tests.cs` and `ApprovalTests.cs`, plus null, `""`, `"   "`, a no-break space alone, `"Jobbeschreibung:"`, `"Jobbeschreibung: Status lesen"`, `"Löschen des Fehlerspeichers"`, `"LÖSCHEN DES FEHLERSPEICHERS"`, a description where removing an ignore entry would join two fragments into a term, and one that is a single digit. At least 24 cases.
  - `hashes`: a plain line, the same with surrounding spaces and a trailing `\r\n`, one with `ö`, one of two lines.
  - `approvals`: a pinned entry; the same entry twice; an unpinned `NVE_65:STATUS_X`; lower-case names; upper-case hex in the hash; 11 and 13 hex digits; an entry with a space; two hashes for one job; an empty list.
- [ ] **Step 2: Generate and review the fixture.** Run the test with the variable, then without. Read every generated expectation against the note beside it: a case whose result surprises is a finding to raise, not to paper over.
- [ ] **Step 3: Write the failing Zig tests.** `every screen case`, `every hash case`, `every approvals case` from the fixture, and for `review`:
  - a verdict that is not allowed, or allowed without `screen` → `not_required`;
  - screened, `fetch` skipped → `not_checked`; `fetch` failed → `needs_review`;
  - screened, read, description passes → `passed`; mentions a term → `needs_review`;
  - pinned and the hash matches → `reviewed`; pinned and it does not, or the comment is null → `needs_review`; pinned and skipped → `not_checked`.
  - D5: `ApprovalList.init(&.{"NVE_65:STATUS_Ω@0123456789ab"})` has `pinned_count` 0, `ignored_count` 1.
- [ ] **Step 4: Run to see them fail.** Expected: compile error.
- [ ] **Step 5: Implement `screen.zig`.**
- [ ] **Step 6: Run all suites.** Expected: PASS.
- [ ] **Step 7: Commit, and open the phase 1 pull request.** `ediabasd: the description screen and approvals, on a fixture the agent's tests also run`

---

# Phase 2: the front

### Task 6: `describeFile` on the .NET engine (the reference to compare with)

**Files:**
- Modify: `engine/ediabasd-net/Front.cs`, `engine/ediabasd-net/Cli.cs`, `docs/api.md` ("`ediabasd` stdio": the method table and the unknown-method text)
- Test: `engine/ediabasd-net.Tests/FrontTests.cs`, `engine/ediabasd-net.Tests/CliTests.cs`

**Interfaces:**
- Produces: stdio method `describeFile`, params `{ "ecu", "job"?, "table"?, "filter"?, "code"?: bool }`, result as `GET /ediabas/describe-file` (docs/api.md): `EdiabasService.DescribeListFromFile`, `DescribeJobFromFile` or `ReadTableFromFile`. The `bad_request` cases are those of `EdiabasEndpoints.DescribeFile` (`vm-agent/EdiabasAgent/EdiabasEndpoints.cs`), parameter then text: `ecu`, `ecu is required.`; `table`, `Give job or table, not both.`; `code`, `code must be true or false.` (here: not a JSON boolean); `code`, `code applies to the job list or one job, not a table.`; and the filter rule of `RequestParsing.CheckFilter`. It sets `RequestMode.Offline` and answers while latched, as `describe` does. CLI: `ediabasd describe-file ECU [JOB] [--table T] [--filter X] [--code]`.

- [ ] **Step 1: Write the failing tests** in `FrontTests.cs`, on upstream's `cmd_test1` as the other front tests use it:
  - `describeFile` with `ecu` gives `source` `"file"`, `file` `cmd_test1.prg`, a non-empty `jobs` and a `tables` list;
  - with `job` set to the first job's name gives that job with `arguments` and `results`;
  - with `table` set to a name from `tables` gives `columns` and `rowCount`;
  - on `cmd_ident` (a group) gives `sgbd_unreadable` with `details.reason` `group_file`;
  - `job` and `table` together → `bad_request`, `details.parameter` `table`; `code: true` with `table` → `bad_request`, `details.parameter` `code`; an unknown param → `bad_request`;
  - the unknown-method text now lists `describeFile`.
- [ ] **Step 2: Run to see them fail.** Run: `$D test engine/ediabasd-net.Tests --filter FrontTests`. Expected: FAIL, unknown method.
- [ ] **Step 3: Implement** the method in `Front.Dispatch`, the command in `Cli.Run`, and the docs row.
- [ ] **Step 4: Run the .NET suites.** Expected: PASS.
- [ ] **Step 5: Commit.** `ediabasd: describeFile reads the SGBD file itself, as the agent's describe-file does`

### Task 7: Config and the Ecu folder

**Files:**
- Create: `ediabasd/src/config.zig`, `ediabasd/src/ecu_folder.zig`
- Modify: `ediabasd/src/root.zig`

**Interfaces:**
- Produces:

```zig
// config.zig
pub const app_dir = "bimmer-bridge";
pub const Env = struct { home: ?[]const u8 = null, xdg_config_home: ?[]const u8 = null, xdg_state_home: ?[]const u8 = null };
pub const Config = struct {
    ecu_path: []const u8,
    port: ?[]const u8,
    job_timeout_seconds: u32,       // default 30
    max_job_timeout_seconds: u32,   // default 60, at most 60
    reviewed_jobs: []const []const u8,
    trace_dir: ?[]const u8,
    record_dir: ?[]const u8,
    latency_ms: u32,                // 1 or 16, default 1
    config_path: []const u8,
    state_dir: []const u8,
    pub fn auditPath(self: *const Config, arena: std.mem.Allocator) ![]u8;    // <state_dir>/audit.log
    pub fn latchPath(self: *const Config, arena: std.mem.Allocator) ![]u8;    // <state_dir>/latch.json
    pub fn variantsPath(self: *const Config, arena: std.mem.Allocator) ![]u8; // <state_dir>/variants.json
};
pub const Loaded = union(enum) { ok: Config, errors: []const []const u8 };
pub fn defaultPath(arena: std.mem.Allocator, env: Env) ![]u8;
pub fn load(arena: std.mem.Allocator, path: ?[]const u8, env: Env) std.mem.Allocator.Error!Loaded;

// ecu_folder.zig
pub const max_entries = 5000;
pub const EcuFile = struct { name: []const u8, type: []const u8 }; // "prg" or "grp"
pub const Listing = struct { ecuPath: []const u8, count: usize, truncated: bool, files: []const EcuFile };
/// Null when the folder cannot be read.
pub fn list(arena: std.mem.Allocator, ecu_path: []const u8, filter: ?[]const u8, max: usize) std.mem.Allocator.Error!?Listing;
pub const SgbdBytes = struct { name: []const u8, type: []const u8, data: []u8 }; // name as on disk, no extension
pub const ReadError = error{ TooLarge, Unreadable, OutOfMemory };
/// name.prg, else name.grp, by ASCII case-insensitive name; null when neither exists.
pub fn readSgbd(arena: std.mem.Allocator, ecu_path: []const u8, ecu: []const u8) ReadError!?SgbdBytes;
```

- Reference: `engine/ediabasd-net/NativeConfig.cs` (keys, defaults, `Validate`, the XDG rule: an absolute `XDG_*` wins, else `HOME`; every error text) and `vm-agent/EdiabasAgent.Core/EcuFolder.cs` (`List` ordering: name without case, then type; `ReadSgbd`: one listing, `.prg` first). All eight keys are read and validated although the Zig engine uses only `ecuPath`, `port` and `reviewedJobs`: both engines read one file, and a file one accepts the other must accept, except D6.

- [ ] **Step 1: Write the failing tests**, each in a temp dir (the helper in `kline/src/testing/pty.zig` shows the pattern):
  - config: a file with only `ecuPath` loads with the defaults above; `state_dir` is `<XDG_STATE_HOME>/bimmer-bridge` for an absolute `XDG_STATE_HOME`, else `<HOME>/.local/state/bimmer-bridge` (a relative `XDG_STATE_HOME` is ignored);
  - each of these gives `errors` holding the reference's text: an unknown key, a key given twice, `ecuPath` missing, `ecuPath` not a folder, `maxJobTimeoutSeconds` 61, `jobTimeoutSeconds` above the maximum, `latencyMs` 8, a blank `reviewedJobs` entry, a top level that is an array, a file that does not exist;
  - D6: a file with a `//` comment, and one with a trailing comma, give one error containing `comments and trailing commas are not read by this engine`;
  - folder: `a.prg`, `B.PRG`, `c.Grp`, `notes.txt` and a directory `d.prg` list as `a`/prg, `B`/prg, `c`/grp in that order; `filter` `"b"` gives only `B`;
  - `X.PRG` beside `x.grp`: `readSgbd("X")` gives type `prg`, name `X`; with only `x.grp`, type `grp`, name `x`; `readSgbd("NOPE")` is null;
  - 5,001 empty `.prg` files with `max` 5000: `count` 5000, `truncated` true;
  - a path that does not exist: `list` is null; a file over `sgbd.max_file_bytes` (a sparse file): `error.TooLarge`.
- [ ] **Step 2: Run to see them fail.** Expected: compile error.
- [ ] **Step 3: Implement both modules.**
- [ ] **Step 4: Run the ediabasd suite.** Expected: PASS.
- [ ] **Step 5: Commit.** `ediabasd: config.json and the Ecu folder, as the .NET engine reads them`

### Task 8: The state files: latch, variants, audit

**Files:**
- Create: `ediabasd/src/latch.zig`, `ediabasd/src/variants.zig`, `ediabasd/src/audit.zig`
- Modify: `ediabasd/src/root.zig`

**Interfaces:**
- Produces:

```zig
// latch.zig  (no set(): this engine sends nothing, D1)
pub const Info = struct { at: []const u8, ecu: ?[]const u8 = null, job: ?[]const u8 = null, what: []const u8, reason: []const u8, concept: ?[]const u8 = null, frame: []const u8, frameLength: i64 = 0 };
pub const unreadable: Info = .{ .at = "", .what = "latch", .reason = "latch_file_unreadable", .frame = "" };
/// Null only when there is no file at path. Anything else that is not a latch is `unreadable`.
pub fn read(arena: std.mem.Allocator, path: []const u8) std.mem.Allocator.Error!?Info;
/// Removes the file; false when there was none.
pub fn clear(path: []const u8) error{Unremovable}!bool;

// variants.zig
/// The variant cached for the group (name upper-cased) when its sha256 matches without case; else null.
pub fn lookup(arena: std.mem.Allocator, path: []const u8, group: []const u8, grp_sha256: []const u8) std.mem.Allocator.Error!?[]const u8;

// audit.zig
pub fn status(code: []const u8) u16;                                     // ApiErrors.Status
pub fn neutralise(arena: std.mem.Allocator, s: []const u8) ![]u8;         // D7
pub fn formatLine(arena: std.mem.Allocator, unix_ms: i64, origin: []const u8, method: []const u8, http_status: u16, error_code: ?[]const u8, duration_ms: u64, ecu: ?[]const u8, job: ?[]const u8, rule: ?[]const u8) ![]u8;
/// Creates the directory 0700 and the file 0600 when missing; a failure goes to stderr and is not returned.
pub fn append(path: []const u8, line: []const u8) void;
```

- Reference: `engine/ediabasd-net/RefusalLatch.cs` (`Read`: a file missing `at`, `what`, `reason` or `frame` is unreadable; unknown fields are ignored), `VariantCache.cs` (`Lookup`, the file's shape; a file that cannot be read is empty), `vm-agent/EdiabasAgent.Core/AuditLine.cs` (`Format`: twelve tab-separated fields, `-` for an empty one, time as `yyyy-MM-ddTHH:mm:ss.fffZ`, a field cut at 512 characters with `...`) and `engine/ediabasd-net/AuditLog.cs` (the method goes in both the method and the path field; target and telegrams are `-`).

- [ ] **Step 1: Write the failing tests.**
  - latch: no file → null; a file written as the .NET engine writes it (copy one from `RefusalLatchTests.cs`) → its fields; an empty file, `not json`, `[]`, `{"at":"x"}` (fields missing), a directory at the path, and a file with mode 000 → `unreadable`; `clear` on each of those that is a file removes it and returns true; `clear` with no file returns false.
  - variants: a file as `VariantCacheTests.cs` writes it → the variant for the group in any case and the hash in any case; another hash → null; no file, an empty file, `not json` → null.
  - audit: `formatLine(1764583200123, "stdio", "describe", 403, "job_not_allowed", 12, "NVE_65", "FS_LOESCHEN", "deny.substring:LOESCH")` is exactly `2025-12-01T10:00:00.123Z\tstdio\tdescribe\tdescribe\t403\tjob_not_allowed\t12\tNVE_65\tFS_LOESCHEN\tdeny.substring:LOESCH\t-\t-`; null fields give `-`; an `ecu` of `"A\tB\nC"` gives `A_B_C`; `"Ä"` gives `_` (D7); a 600-character job gives 512 characters then `...`.
  - `status`: `bad_request` 400, `job_not_allowed` 403, `ecu_not_found` 404, `job_not_found` 404, `table_not_found` 404, `needs_car` 409, `sgbd_unreadable` 422, `ediabas_unavailable` 503, anything else 500.
  - `append` into a state directory that does not exist creates it with mode 0700 and the file with mode 0600; a second append adds a second line.
- [ ] **Step 2: Run to see them fail.** Expected: compile error.
- [ ] **Step 3: Implement the three modules.**
- [ ] **Step 4: Run the ediabasd suite.** Expected: PASS.
- [ ] **Step 5: Commit.** `ediabasd: reads the latch and the variant cache, writes the audit log`

### Task 9: The describe service

**Files:**
- Create: `ediabasd/src/describe.zig`
- Modify: `ediabasd/src/root.zig`

**Interfaces:**
- Consumes: everything from tasks 3 to 5, 7 and 8.
- Produces:

```zig
pub const Failure = struct { code: []const u8, message: []const u8, details: std.json.Value };
pub fn Outcome(comptime T: type) type { return union(enum) { ok: T, failure: Failure }; }
/// What the audit line needs; the service fills it as the reference's RequestAudit is filled.
pub const Audit = struct { ecu: ?[]const u8 = null, job: ?[]const u8 = null, rule: ?[]const u8 = null };
pub const Service = struct {
    policy: *const policy.Policy,
    approvals: *const screen.ApprovalList,
    ecu_path: []const u8,
    variants_path: []const u8,
    pub fn ecus(self: *const Service, arena: std.mem.Allocator, filter: ?[]const u8) !Outcome(std.json.Value);
    pub fn describe(self: *const Service, arena: std.mem.Allocator, ecu: ?[]const u8, job: ?[]const u8, filter: ?[]const u8, comments: bool, audit: *Audit) !Outcome(std.json.Value);
    pub fn describeFile(self: *const Service, arena: std.mem.Allocator, ecu: ?[]const u8, job: ?[]const u8, table: ?[]const u8, filter: ?[]const u8, code: bool, audit: *Audit) !Outcome(std.json.Value);
};
```

- Results are JSON values with the reference's field names (camelCase) and order. A null field is written as `null`, never left out (`ApiJson.Options` in `vm-agent/EdiabasAgent.Core/ApiModels.cs`: `JsonIgnoreCondition.Never`); task 11's comparison treats a missing key and a null as different.
- `describeFile` is `EdiabasService.DescribeListFromFile`, `DescribeJobFromFile` and `ReadTableFromFile` (`EdiabasService.cs`, "/ediabas/describe-file"), step for step: the policy verdict for `_JOBS`, `_JOBCOMMENTS` or `_TABLE` first, then the file; a group is `sgbd_unreadable` with reason `group_file`; at most 500 table rows.
- `describe` gives the shapes of `DescribeListResponse` and `DescribeJobResponse` from the file (D3):
  - the verdict for `(ecu, "_JOBS")` not allowed → `job_not_allowed` with its rule; for one job, a name failing the shape rule → `job_not_allowed` (describing a denied job of the right shape is allowed);
  - neither `<ECU>.prg` nor `<ECU>.grp` → `ecu_not_found`, message `There is no <ECU>.prg or <ECU>.grp in the Ecu folder.`;
  - a `.prg`: `variant` is the file's name upper-cased;
  - a `.grp` (no `.prg` of that name): `variants.lookup(group, sha256 of the .grp bytes)`; the variant's `.prg` is then read and `ecu` stays the group's name. No entry → `needs_car` (409), message `This is a group file: which variant it means is found only by asking the car. Run a job on it first, then describe it. (EDIABAS error 9006: <ECU> is a group file and its variant is not known yet (needs the car))`, details `{ errorCode: 9006, errorText: "<ECU> is a group file and its variant is not known yet (needs the car)" }`. A cached variant with no `.prg` → `ecu_not_found` naming the variant;
  - list: each job's `comment` is its lines joined by `\n`, null when blank or when `comments` is false; `verdict` is `{ allowed, rule, review }` with `screen.review` (`fetch` is `read`, or `skipped` when `comments` is false); `filter` keeps names containing it without case; `commentsCutOff` is always null;
  - one job: not in the file → `job_not_found`, message `<ECU> has no job <JOB>.`; else `comment`, `descriptionHash` (null with a null comment), `verdict`, `arguments` and `results` as `{ name, type, comment }`;
  - a file that does not parse → `sgbd_unreadable` as `describeFile` gives it.
  - `durationMs` is measured; tests do not compare it.

- [ ] **Step 1: Write the failing tests**, on a temp Ecu folder holding files from `sgbd_builder` (jobs `INFO`, `IDENT`, `STATUS_LESEN` with a harmless comment, `STATUS_AKTIV` with a comment holding a screen term, `STEUERN_X`; one table) and a policy from `policy.embedded`:
  - `ecus` lists the folder; a folder that cannot be read → `ediabas_unavailable`, reason `Ecu folder cannot be read`;
  - `describe` list: `jobCount` 5; `INFO` → `allow.global`/`not_required`; `STATUS_LESEN` → `allow.pattern`/`passed`; `STATUS_AKTIV` → `allow.pattern`/`needs_review`; `STEUERN_X` → not allowed, `deny.substring:STEUER`; with `comments` false every comment is null and `STATUS_LESEN` is `not_checked`; with `filter` `"status"` two jobs;
  - with `STATUS_AKTIV` pinned in the approvals at its description's hash → `reviewed`; pinned at another hash → `needs_review`;
  - `describe` one job: `STATUS_LESEN` has `descriptionHash` equal to `screen.descriptionHash` of its comment; `NOPE` → `job_not_found`; `FS LESEN` → `job_not_allowed`, rule `shape.job`;
  - `describe` with `ecu` null or `"../x"` → `job_not_allowed`, rule `shape.ecu`; `NOPE` → `ecu_not_found`;
  - a group `G.grp` with no cache entry → `needs_car` with the message above; with an entry for its SHA-256 naming `V` and `V.prg` present → `ecu` `G`, `variant` `V`; the entry present and `V.prg` missing → `ecu_not_found`; the `.grp` changed by one byte → `needs_car`;
  - `describeFile`: list has `source` `"file"`, `file`, `info`, `tables`; `table` gives `columns`, `rowCount`, `matched`, `rows`, `truncated`; a table of 501 rows gives 500 and `truncated` true; `G` → `sgbd_unreadable`, reason `group_file`; a file of 2 bytes → `sgbd_unreadable`, reason `not an EDIABAS object file`; `code` true gives each job's code as base64;
  - the audit: after a refused describe, `audit.rule` is the rule and `audit.ecu` the name as given; after an allowed one, `audit.ecu` is upper-case.
- [ ] **Step 2: Run to see them fail.** Expected: compile error.
- [ ] **Step 3: Implement `describe.zig`.**
- [ ] **Step 4: Run the ediabasd suite.** Expected: PASS.
- [ ] **Step 5: Commit.** `ediabasd: ecus, describe and describeFile from the SGBD file`

### Task 10: Health, the front, stdio and the CLI

**Files:**
- Create: `ediabasd/src/health.zig`, `ediabasd/src/front.zig`, `ediabasd/src/stdio.zig`, `ediabasd/src/main.zig`, `ediabasd/README.md`
- Modify: `ediabasd/build.zig` (the executable `ediabasd`; a path dependency on `../kline` for its module `kline`; anonymous imports `version` → `../VERSION` and `telegrams_json` → `../policy/telegrams.json`), `ediabasd/build.zig.zon`
- Modify: `kline/src/identity.zig`, `kline/src/root.zig`, `kline/src/capi.zig`: the cable finder and the version string live in `capi.zig` today, outside the module. Move them, behaviour unchanged: `pub fn findCable(buf: []u8) struct { count: usize, path: ?[]const u8 }` in `identity.zig` (the body of `kline_find_cable`, which then calls it) and `pub const version = "0.1.0";` in `root.zig` (which `kline_version` then returns). The kline suite is the check.
- Modify: `docs/api.md` ("`ediabasd` stdio": a paragraph on the Zig engine, its `engine` name and D1, D4 to D7), `docs/development.md` (the build and test lines)

**Interfaces:**
- Consumes: `describe.Service`, `config`, `latch`, `audit`, `screen.ApprovalList`, `policy`; from `kline`: `cable_state.cableState`, `identity.findCable`, `holders.list`, `gate.rule_version`, `gate.list_sha256_12`, `version`.
- Produces:

```zig
// health.zig
/// The shape docs/api.md gives for `health`, with engine "ediabasd-zig".
pub fn health(arena: std.mem.Allocator, cfg: *const config.Config, p: *const policy.Policy, approvals: *const screen.ApprovalList, approvals_problem: ?[]const u8) !std.json.Value;

// front.zig
pub const Response = union(enum) { ok: std.json.Value, failure: describe.Failure };
pub const Front = struct {
    pub fn init(gpa: std.mem.Allocator, cfg: config.Config, env: config.Env, origin: []const u8) !Front; // origin: "stdio" or "cli"
    /// Re-reads reviewedJobs, dispatches, appends the audit line.
    pub fn handle(self: *Front, arena: std.mem.Allocator, method: ?[]const u8, params: ?std.json.Value) !Response;
};

// stdio.zig
/// Serves until end of input; returns the process exit code (0).
pub fn run(gpa: std.mem.Allocator, front: *front.Front, in: anytype, out: anytype) !u8;
```

- Health fields: `engine` `"ediabasd-zig"`; `version` the `VERSION` file's text, trimmed; `kline` is `kline.version`; `ecuPath`; `cable` `{ state, port, latency: null, holders }` found as `Front.Health` in `engine/ediabasd-net/Front.cs` finds it (a configured `port`, else the single FTDI cable, else `absent` or `several`); `policyVersion` and `policySha256` (both null when the policy did not load); `latch` (`latch.read`) and `latchPath`; `gate` `{ ruleVersion, list, matches }` where `matches` is whether the linked kline's list equals the first 12 hex digits of the SHA-256 of the embedded `telegrams.json`; `approvals` `{ pinned, ignored, entries, hash }`; `approvalsProblem`. A holder's `name` is the process name (libproc's `proc_name` on macOS, `/proc/<pid>/comm` on Linux), or `"?"` when it cannot be read.
- Methods: `ecus`, `describe`, `describeFile`, `health` as the reference's `Front.Dispatch` checks their params (unknown param, wrong type, `ecu` required, `comments` a boolean, the filter rule: at most 64 printable ASCII characters), with its texts. `job` and `jobs`: D1, message `This engine (ediabasd-zig) describes SGBD files and runs no job; jobs go to the .NET engine. Nothing was sent.` Unknown method: the reference's text with `ecus, describe, describeFile, job, jobs or health`.
- `reviewedJobs` is re-read from the config before every request as `EdiabasdHost.RefreshApprovals` does: an invalid file keeps the previous list, sets `approvalsProblem` to `<path>: <errors joined by "; ">`, and warns on stderr once per distinct problem.
- stdio as `engine/ediabasd-net/StdioServer.cs`: one JSON object per line, keys `id`, `method`, `params` only; the response is `{"id", "ok", "result"}` or `{"id", "ok", "error": {"code", "message", "details"}}` on one line; a blank line is skipped; a line over 65,536 bytes is `bad_request` without being parsed.
- CLI as `engine/ediabasd-net/Cli.cs`: `serve`, `ecus [FILTER]`, `describe ECU [JOB] [--filter X] [--no-comments]`, `describe-file ECU [JOB] [--table T] [--filter X] [--code]`, `health`, `unlatch`, each with `--config PATH`; the response printed as indented JSON; exit 0 ok, 1 error response, 2 usage, 78 config error. `job` is a usage error naming the .NET engine. `unlatch` prints the latch as indented JSON and `ediabasd: removed <path>`, or `ediabasd: not latched (<path>)`, and exits 0; for an unreadable latch it prints the unreadable latch and removes the file.

- [ ] **Step 1: Write the failing tests.**
  - health, on a temp config and state directory: `engine` is `ediabasd-zig`; `policyVersion` 6; `policySha256` is the SHA-256 of `policy/policy.json`; `gate.matches` true and `gate.list` 12 hex digits; `latch` null, then the unreadable latch after `not json` is written to `latch.json`; `cable.state` is `absent` for a configured `port` that does not exist; `approvals.pinned` counts the config's pinned entries.
  - front: each method's happy path against task 9's fixture folder; `job` and `jobs` → `ediabas_unavailable`, `details.reason` `no_interpreter`; an unknown method, an unknown param, `comments: "yes"`, a 65-character filter → `bad_request` with `details.parameter` naming it; one audit line per request, with the rule for a refusal.
  - approvals re-read: after the config file gains a pinned entry, the next `describe` shows `reviewed`; after it is made invalid JSON, the list stays, `health` has `approvalsProblem` starting with the config's path, and after it is fixed the problem is null.
  - stdio, over in-memory streams: a request gets one line back with its `id` (try a number, a string and an object as `id`); `not json`, `[1]`, a line with a key `extra`, a line with no `method` each get `bad_request` (with `"id": null` where none could be read) and the next line is still answered; a 70,000-byte line gets `bad_request`; input ending without a newline after a full request still answers it; end of input returns 0.
  - CLI, as a child process of the test (the built executable): `ediabasd health --config <temp>` exits 0 and prints JSON; `ediabasd describe NOPE` exits 1; `ediabasd frobnicate` exits 2; a config that does not exist exits 78; `ediabasd job X Y` exits 2; `unlatch` with a latch file prints it, removes it and exits 0, and a second run prints `not latched`.
- [ ] **Step 2: Run to see them fail.** Expected: compile error.
- [ ] **Step 3: Implement** the four modules and the build's executable, its install step depending on the test step.
- [ ] **Step 4: Build and run the suites.** Run: `(cd ediabasd && zig build --summary all)`. Expected: tests pass and `ediabasd/zig-out/bin/ediabasd` exists. Then the kline and gate suites, unchanged.
- [ ] **Step 5: Check it by hand, with no cable use.** Run: `ediabasd/zig-out/bin/ediabasd health` and `ediabasd/zig-out/bin/ediabasd describe cmd_test1 --config <a config whose ecuPath is the submodule's Test/Ecu>`. Expected: health JSON with `"engine": "ediabasd-zig"`; a job list.
- [ ] **Step 6: Write `ediabasd/README.md`** (what it is, what it does not do, build, the commands, D1 and D4 to D7) and the docs changes.
- [ ] **Step 7: Commit.** `ediabasd: the Zig front serves ecus, describe, describeFile and health, and unlatches`

### Task 11: Compare the two engines

**Files:**
- Create: `dev/engine-diff.ts`, `dev/engine-diff-lib.ts`, `dev/test/engine-diff.test.ts`, `docs/native/m3-results.md`
- Modify: `dev/README.md`

**Interfaces:**
- Consumes: both binaries' `serve` (JSON lines), methods `ecus`, `describe`, `describeFile`. It never sends `job` or `jobs`: the lib's request function takes a method of type `"ecus" | "describe" | "describeFile" | "health"`.
- Produces: `node dev/engine-diff.ts --net <ediabasd-net> --zig <ediabasd-zig> --config <config.json> --out <file.jsonl> [--only NAME …] [--limit N] [--jobs N] [--tables N]`. For every file `ecus` lists (both engines must give the same listing first): `describeFile` list on both, compared whole; `describe` list on both, compared whole; for `--jobs N` jobs spread over the file, `describe` and `describeFile` of that job; for `--tables N` tables, `describeFile` with `table`. `durationMs` is dropped before comparing. One JSON line per ECU: `{ ecu, type, same: bool, differences: [ { request, path, net, zig } ] }` with at most 20 differences each; ECUs already in `--out` are skipped, so a run resumes. It ends with a tally and exits 1 when anything differed.
- In `engine-diff-lib.ts`: `diffValues(a: unknown, b: unknown, path?: string): { path: string; a: unknown; b: unknown }[]` (a missing key and `null` differ; arrays compare by index) and `spread<T>(items: T[], n: number): T[]`.

- [ ] **Step 1: Write the failing unit tests** for `diffValues` (equal objects; a changed leaf gives its path such as `jobs[3].verdict.review`; a missing key against null; arrays of different length) and `spread` (n above the length gives all; n 3 of 10 gives the first, the middle and the last), and one test that runs the tool against two fake engines (as `mac-mcp/test/fakeEdiabasd.ts` does) where one answers a different `review` for one job: the output line names that path and the exit code is 1.
- [ ] **Step 2: Run to see them fail.** Run: `(cd mac-mcp && npm run test:dev)`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the lib and the tool.**
- [ ] **Step 4: Run it on upstream's test files.** Run, with a scratch config whose `ecuPath` is `third_party/ediabaslib/EdiabasLib/Test/Ecu` copied to a temp folder holding only the five allowed files: `node dev/engine-diff.ts --net … --zig … --config … --out /tmp/…/upstream.jsonl --jobs 5 --tables 5`. Expected: every `describeFile` comparison the same. Fix the Zig side until it is. `describe` differences are recorded, not fixed blind: see step 6.
- [ ] **Step 5: Desk run on the owner's folder (the owner's go; no cable needed, nothing is sent).** Run with `--config` naming a config whose `ecuPath` is `~/ediabas-ecu/Ecu` and `--out ~/m3/engine-diff.jsonl --jobs 3 --tables 2`. It reads 1,251 `.prg` and 353 `.grp` files on both engines; groups compare as `needs_car` on `describe` and `group_file` on `describeFile`.
- [ ] **Step 6: Write `docs/native/m3-results.md`.** Sections: the commands and versions; the tally for `describeFile` (the acceptance is zero differences; any is a bug in `sgbd.zig` or `describe.zig`, fixed with a test in the task that owns the code); the tally for `describe` against the EdiabasLib path, with every class of difference named, counted and explained (which side is right, and why), and a decision per class: fix the Zig side, accept as a documented difference in `docs/api.md`, or stop and ask the owner. No BMW text beyond job and table names goes into the document.
- [ ] **Step 7: Run all suites and commit.** `dev: engine-diff compares the Zig and .NET engines' describes; M3 results for the policy and the SGBD reader`

### Task 12: The Mac server can use the Zig engine for describes (opt-in)

Do not start this task while task 11's results hold an unexplained difference.

**Files:**
- Create: `mac-mcp/src/splitBackend.ts`, `mac-mcp/test/splitBackend.test.ts`
- Modify: `mac-mcp/src/config.ts`, `mac-mcp/src/server.ts`, `mac-mcp/src/format.ts`, `config.local.example.json`, `docs/tools.md`, `docs/development.md`, `mac-mcp/README.md`, `skills/bimmer-bridge/SKILL.md` (one sentence), `docs/superpowers/specs/2026-11-22-native-engine-design.md` (an "Amendments (2026-12-01)" section holding D1 to D7)
- Test: `mac-mcp/test/config.test.ts`, `mac-mcp/test/nativeTools.test.ts`, `mac-mcp/test/format.test.ts`

**Interfaces:**
- Consumes: `NativeClient` (unchanged), `EdiabasBackend`.
- Produces:
  - config: `describeEnginePath?: string` from `EDIABASD_DESCRIBE_PATH`, else `config.local.json` key `describeEnginePath`; `~` expanded as for `ediabasdPath`; ignored on the VM backend.
  - `export class SplitBackend implements EdiabasBackend { readonly kind = "native"; constructor(jobs: EdiabasBackend, describes: EdiabasBackend) }`: `listEcus`, `describeJobs`, `describeJob` go to `describes`; `runJob`, `runJobs` to `jobs`.
  - server: with the key set, a second `NativeClient` on that binary with the same `configPath` and no `DOTNET_ROOT`; `buildServer` gets `ediabas: new SplitBackend(engine, describeEngine)`, `nativeHealth` from the job engine as now, and a new part `describeHealth?: () => Promise<NativeHealth>`. Closing the server stops both children.
  - preflight (where `policyMismatch` is thrown today): with `describeHealth`, the describe engine's `policySha256` must equal the Mac's own, else every `ediabas_*` tool refuses with `[policy_mismatch]`; a describe engine with no `policySha256` (its policy did not load) is a mismatch. A describe engine that cannot be started fails `ediabas_list_ecus` and `ediabas_describe` with the engine-unavailable error naming its path, and leaves the job tools working.
  - `bridge_health`: one more line, after the engine's own: `Describe engine: ediabasd-zig <version>, policy v<n>` or `Describe engine: not available (<why>)`; the mismatch warning names which engine's policy differs.

- [ ] **Step 1: Write the failing tests.**
  - config: the env var wins over the file; the key is absent by default; it is ignored with `backend: "vm"`.
  - `SplitBackend`: each of the five methods reaches the right side and only that side (two recording fakes).
  - tools, with two fake engines: `ediabas_describe` is answered by the describe engine and `ediabas_job` by the job engine; a describe engine whose `policySha256` differs makes `ediabas_job` refuse with `[policy_mismatch]` and sends nothing to either; a describe engine reporting `policySha256: null` does the same; a describe engine that exits at start makes `ediabas_describe` fail and `ediabas_job` still run; with the key unset no second child is started.
  - format: `bridge_health` shows the describe-engine line in each of its three forms.
- [ ] **Step 2: Run to see them fail.** Run: `(cd mac-mcp && npx vitest run)`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all suites.** Expected: PASS; `mac-mcp/test/errorCodesDoc.test.ts` still passes (no new error code).
- [ ] **Step 5: Write the docs**: the config key and what it changes in `docs/tools.md`, `config.local.example.json` and `mac-mcp/README.md`; the build line in `docs/development.md`; the spec amendment.
- [ ] **Step 6: Commit, and open the phase 2 pull request.** `Mac: ecus and describe can go to the Zig engine (describeEnginePath); jobs stay on the .NET engine`

---

## Not in this plan

- Running any job in Zig: the BEST/2 interpreter, the BMW-FAST transport, `EdiabasService`'s job and batch paths, the latch's `set`. They wait for trip BC's recordings (design spec, M3 items 3 and 4).
- `ediabas_describe`'s `table` on the native backend. `describeFile` now exists on both engines; wiring the Mac tool to it is a small follow-up once task 11 has shown the tables agree.
- Making D4 and D5 shared rules of `docs/api.md` "Job policy" (new parse cases, the C# and TypeScript parsers tightened, a policy version). Worth doing before the Zig policy enforces anything; here it only reports.
- Packaging the Zig binary, or making the Zig engine the default.
