# CI speed-up Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A lone CI run takes about 7 minutes instead of 15.5, and a pull request needs at most 5 macOS runners (none when it changes only docs) instead of 8.

**Architecture:** Three changes to `.github/workflows/ci.yml`, each its own pull request, merged in this order. (1) The Reference and Parity harness jobs become one job that runs the five .NET suites once, in write mode, and holds the result to the commit. (2) The Zig cache is restored in every run and saved only on `main`. (3) A first job, `plan`, runs `scripts/ci-plan.mjs` on the list of changed paths and says whether the macOS jobs run and which Release build legs run; the obd-ble check moves into the macOS Zig leg. A fourth, docs-only pull request (this plan) proves the docs-only path.

**Tech Stack:** GitHub Actions, bash, Node 24 (`.mjs` script, vitest tests in `tools/test/`), .NET 10 and Zig 0.16.0 (unchanged, only how CI calls them).

**Spec:** none separate. The "Findings" section below is the measured basis; where a task and the findings disagree, the findings win.

## Findings (2026-12-21, from run 50789931290 and its neighbours)

- A lone run took 15.6 min. The Parity harness job took 13.7 min; every other job 6 min or less.
- Of the Parity harness's 752 s test step: about 290 s was `zig build fixtures` running the whole Zig engine suite twice (once per plain `dotnet test` of `coverage.Tests` and `census.Tests`); about 105 s was those two plain passes; about 315 s was the five write passes (`BIMMER_WRITE_FIXTURES=1`), which build the fixtures with `-Dfixtures_untested=true` and so do not run the Zig suite.
- The Reference job runs `Core.Tests`, `EdiabasLib.Native.Tests` and `ediabasd-net.Tests` plain (132 s); the Parity harness then runs the same three in write mode.
- A golden-backed test writes its file under `BIMMER_WRITE_FIXTURES=1` and otherwise asserts the file equals the text. `scripts/check-golden-rewrite.sh` then holds every file under `policy/` to HEAD. So a write pass followed by that check finds what the plain pass finds.
- A run has 8 macOS jobs (Zig, Zig ReleaseSafe, Reference, Parity harness, obd-ble helper, VM watch, Release build (macOS), Homebrew formula): 36 minutes of macOS runner time. Only 5 macOS jobs run at once for the account, so 3 always wait, and with several pull requests open runs took 45 to 65 min.
- The pinned `mlugg/setup-zig` (v2.2.1) reads one input, `use-cache`, for both its restore and its save. It exports `ZIG_GLOBAL_CACHE_DIR` and `ZIG_LOCAL_CACHE_DIR` (`.zig-cache` at the checkout's root) whatever `use-cache` says. Its save clears the folder first when it is over 2048 MiB.
- Each run saved about 1.4 GB of Zig cache under new keys; a pull request's caches cannot be read by another pull request. The repository held 10.2 GB.
- `main` has no branch protection, so a skipped job blocks no merge.
- No suite that runs only on macOS reads a `.md` file or a file under `docs/`. Thirteen test files of `server/test/` and `tools/test/` do; they run in the Linux job "MCP server, dev tools".

## Global Constraints

- Work only in the worktree `/Users/ryan/projects/bimmer-bridge/.worktrees/ci-speedup`. Do not push, open a pull request or merge: the controller does.
- Commit with explicit paths (`git add <path> ...`), never `git add -A` or `git add .`.
- `scripts/skips.json` is not edited: no suite's skipped count changes.
- Do not edit `docs/history/**` or `CHANGELOG.md`.
- Actions keep their pins: `actions/checkout@v5`, `actions/setup-node@v5`, `actions/setup-dotnet@v5`, `actions/cache@v4`, `mlugg/setup-zig@d1434d08867e3ee9daa34448df10607b98908d29`. New cache steps use `actions/cache/restore@v4` and `actions/cache/save@v4`.
- Every job and step changed keeps a comment in `ci.yml`'s existing voice: what it does and why, in plain sentences.
- `docs/development.md`'s "CI and git hooks" section is changed in the same commit as the workflow, so its job table always describes `ci.yml`.
- Nothing that talks to the car, and no Bluetooth check (`OBD_BLE_BT_TESTS`), is run.
- Tests: `tools/test/` (vitest). Focused run, from the worktree root: `(cd server && npx vitest run --root .. --config tools/vitest.config.ts tools/test/<file>)`. Before each commit: `npm --prefix server run typecheck:tools && npm --prefix server run test:tools`.
- Commit subjects start with `ci:`.

## Review Focus

- A pull request that moves a code file into `docs/` (a rename): the old path must count as changed, so the macOS jobs run. Task 4 lists paths with `--no-renames`; Task 3 has the test "a deleted code path beside a doc path".
- A changed path that holds a newline, a space or a non-ASCII letter: the list is NUL-separated. Task 3 has the test.
- A pull request event with an empty list of changed paths (the diff gave nothing): the macOS jobs run. Task 3 has the test.
- A Zig test that fails in the macOS Zig leg must not hide the obd-ble check's result: its step runs with `!cancelled()`. Task 4 has the test.
- A job that failed before Zig ran has no `.zig-cache` folder at save time: the step before the save makes it. Task 2 has the test.

---

### Task 1: One job for the reference and the parity harness (pull request 1, branch `ci/parity-one-pass`)

**Files:**
- Modify: `.github/workflows/ci.yml` (the header comment's last paragraph; the `native` matrix legs `Reference` and `Parity harness`)
- Modify: `docs/development.md` (the job table's `Reference` and `Parity harness` rows; the sentence in "Releasing" that names CI's "Parity harness" job)
- Modify: any other current doc or comment that names those two jobs (`grep -rn "Parity harness\|\"Reference\" job" --include='*.md' --include='*.sh' --include='*.json' --include='*.ts' . | grep -v "docs/history\|CHANGELOG\|node_modules\|\.worktrees"`)
- Test: `tools/test/packaging.test.ts` (a new `describe`)

**Interfaces:**
- Produces: the `native` matrix has four legs, keys `zig`, `zig-release`, `parity`, `obd-ble`. The leg with key `parity` is named `Reference and parity harness`. No leg has key `engine`.

- [ ] **Step 1: Audit the 13 write-mode switches.** For each line `grep -rn 'GetEnvironmentVariable("BIMMER_WRITE_FIXTURES")' --include='*.cs' reference` prints, read the method and write one table row in the report: the file it writes (and that its path is under `policy/`), what the other branch asserts, and whether a rewritten file compared with HEAD finds the same failure. Also confirm no test of the five projects behaves differently under the variable in any other way (`grep -rn BIMMER_WRITE_FIXTURES reference --include='*.cs' --include='*.csproj'`). If a row is not covered, stop and report BLOCKED with the row.

- [ ] **Step 2: Write the failing test** in `tools/test/packaging.test.ts`, a `describe(".github/workflows/ci.yml: the reference and the parity harness", ...)` that reads `ci.yml`, takes the `native` job's text (from `"\n  native:\n"` to `"\n  watch:\n"`) and asserts:
  - it holds `- name: Reference and parity harness\n` followed by `key: parity\n`, and holds neither `key: engine` nor a leg named `Reference` or `Parity harness` alone;
  - that leg's `run` text has `export BIMMER_WRITE_FIXTURES=1` before its first `dotnet test`;
  - each of `reference/harness/coverage.Tests`, `reference/harness/census.Tests`, `reference/engine/EdiabasLib.Native.Tests`, `reference/engine/Core.Tests`, `reference/engine/ediabasd-net.Tests` follows `dotnet test ` exactly once in all of `ci.yml`, in that order, each piped into `tee "$RUNNER_TEMP/<suite>.log"` and followed by `scripts/check-skips.sh <suite> macos < "$RUNNER_TEMP/<suite>.log"`, with suites `coverage`, `census`, `native`, `core`, `ediabasd-net`;
  - after the last `check-skips` line come, in order, `scripts/check-golden-rewrite.sh` and `git diff --stat --exit-code --ignore-submodules=dirty HEAD -- . ':(exclude)policy'`.

- [ ] **Step 3: Run it and see it fail** (`tools/test/packaging.test.ts`): the new tests fail because the leg does not exist.

- [ ] **Step 4: Change `ci.yml`.** Delete the `Reference` leg (key `engine`). Replace the `Parity harness` leg with:

```yaml
          - name: Reference and parity harness
            key: parity
            # <comment, see below>
            run: |
              export BIMMER_WRITE_FIXTURES=1
              dotnet test reference/harness/coverage.Tests 2>&1 | tee "$RUNNER_TEMP/coverage.log"
              scripts/check-skips.sh coverage macos < "$RUNNER_TEMP/coverage.log"
              dotnet test reference/harness/census.Tests 2>&1 | tee "$RUNNER_TEMP/census.log"
              scripts/check-skips.sh census macos < "$RUNNER_TEMP/census.log"
              dotnet test reference/engine/EdiabasLib.Native.Tests 2>&1 | tee "$RUNNER_TEMP/native.log"
              scripts/check-skips.sh native macos < "$RUNNER_TEMP/native.log"
              dotnet test reference/engine/Core.Tests 2>&1 | tee "$RUNNER_TEMP/core.log"
              scripts/check-skips.sh core macos < "$RUNNER_TEMP/core.log"
              dotnet test reference/engine/ediabasd-net.Tests 2>&1 | tee "$RUNNER_TEMP/ediabasd-net.log"
              scripts/check-skips.sh ediabasd-net macos < "$RUNNER_TEMP/ediabasd-net.log"
              git status --short --untracked-files=all -- policy/cases/golden policy
              scripts/check-golden-rewrite.sh
              git diff --stat --exit-code --ignore-submodules=dirty HEAD -- . ':(exclude)policy'
```

  The comment says: the .NET reference engine and the parity harness, the five suites, each run once, in write mode; a golden-backed test writes its file instead of comparing it, and `scripts/check-golden-rewrite.sh` then holds every file under `policy/cases/golden` and `policy` to the commit (keep the existing sentences about `.gz` files, new files, and the two hand-written files), which finds what a plain pass finds, in half the runs; the last line fails if a writer changed a tracked file anywhere else; under `BIMMER_WRITE_FIXTURES=1` the fixtures are built with `-Dfixtures_untested=true`, so this job does not run the Zig suite, which the Zig jobs of the same run do; the plain pass still runs at the desk (`scripts/release.sh`). Update the job-level comment above `native` if it names the legs, and the header's "as long as its slowest job (the parity harness)".

- [ ] **Step 5: Run the test and see it pass**; then the typecheck and the whole tools suite (Global Constraints).

- [ ] **Step 6: Update the docs** named under Files: one table row `Reference and parity harness | macOS | ...` in place of the two, saying what Step 4's comment says, and the new job name wherever the old ones are named.

- [ ] **Step 7: Commit** `ci: one job runs the reference and the parity harness, once, in write mode`.

### Task 2: The Zig cache is saved on main only (pull request 2, branch `ci/zig-cache-main-only`)

**Files:**
- Modify: `.github/workflows/ci.yml` (the `mcp` job and the `native` matrix's steps)
- Modify: `docs/development.md` (a short paragraph, "**Zig cache.**", after the job table's "**Skip pins.**" paragraph)
- Test: `tools/test/packaging.test.ts` (a new `describe`)

**Interfaces:**
- Consumes: Task 1's `native` matrix (keys `zig`, `zig-release`, `parity`, `obd-ble`; the setup steps skip `obd-ble`).
- Produces: cache keys `zig-cache-<runner.os>-<runner.arch>-<job key>-<run id>-<run attempt>`, job key `mcp` in the `mcp` job and `${{ matrix.key }}` in `native`.

- [ ] **Step 1: Write the failing test**, a `describe(".github/workflows/ci.yml: the Zig cache", ...)` asserting on `ci.yml`'s text:
  - every `mlugg/setup-zig@` step has `use-cache: false` in its `with`, and none has `cache-key:`;
  - there are as many `uses: actions/cache/restore@v4` steps with `path: .zig-cache` as `mlugg/setup-zig@` steps (two), each directly after its setup-zig step, with `key: zig-cache-${{ runner.os }}-${{ runner.arch }}-<job key>-${{ github.run_id }}-${{ github.run_attempt }}` and `restore-keys: zig-cache-${{ runner.os }}-${{ runner.arch }}-<job key>-`;
  - there are two `uses: actions/cache/save@v4` steps, each with `path: .zig-cache`, the same `key` as its job's restore step, and an `if` that holds `!cancelled()` and `github.ref == 'refs/heads/main'`;
  - the step before each save has the same two conditions and its `run` holds `mkdir -p .zig-cache` before `du -sm .zig-cache`, and `2048`;
  - in `native`, the restore, clear and save steps carry the same `matrix.key` condition as the setup-zig step.

- [ ] **Step 2: Run it and see it fail.**

- [ ] **Step 3: Change `ci.yml`.** In both jobs, the setup-zig step loses `cache-key` and gains `use-cache: false`, and is followed by:

```yaml
      - name: Zig cache (restore)
        uses: actions/cache/restore@v4
        with:
          path: .zig-cache
          key: zig-cache-${{ runner.os }}-${{ runner.arch }}-mcp-${{ github.run_id }}-${{ github.run_attempt }}
          restore-keys: zig-cache-${{ runner.os }}-${{ runner.arch }}-mcp-
```

  and the job's last steps are:

```yaml
      - name: Zig cache (cleared when over 2 GiB; main only)
        if: ${{ !cancelled() && github.ref == 'refs/heads/main' }}
        run: |
          set -euo pipefail
          mkdir -p .zig-cache
          mib="$(du -sm .zig-cache | cut -f1)"
          echo "The Zig cache holds $mib MiB"
          if [ "$mib" -gt 2048 ]; then
            find .zig-cache -mindepth 1 -delete
            echo "Over 2048 MiB: cleared, so an empty cache is saved and the next run starts over"
          fi
      - name: Zig cache (save; main only)
        if: ${{ !cancelled() && github.ref == 'refs/heads/main' }}
        uses: actions/cache/save@v4
        with:
          path: .zig-cache
          key: zig-cache-${{ runner.os }}-${{ runner.arch }}-mcp-${{ github.run_id }}-${{ github.run_attempt }}
```

  In `native`, `mcp` in the keys is `${{ matrix.key }}` and each `if` also holds the setup-zig step's `matrix.key` condition. The comment (once per job, above the restore step) says: setup-zig can only restore and save together, so it does neither; it still names the folder (`ZIG_GLOBAL_CACHE_DIR`, `ZIG_LOCAL_CACHE_DIR`: `.zig-cache` at the checkout's root); every run restores the newest cache `main` saved for this job; only a run on `main` saves, since a pull request's cache can be read by no other pull request and counts against the repository's 10 GB; the folder is emptied before a save once it passes 2048 MiB, as setup-zig did, since a cache only grows.

- [ ] **Step 4: Run the test and see it pass**; typecheck and the whole tools suite.

- [ ] **Step 5: Write the "Zig cache." paragraph** in `docs/development.md`: what the comment says, in three or four sentences.

- [ ] **Step 6: Commit** `ci: the Zig cache is restored in every run and saved on main only`.

### Task 3: `scripts/ci-plan.mjs` (pull request 3, branch `ci/macos-jobs`, first commit)

**Files:**
- Create: `scripts/ci-plan.mjs`
- Create: `tools/test/ci-plan.test.ts`
- Modify: `scripts/README.md` (one table row)

**Interfaces:**
- Produces: `node scripts/ci-plan.mjs EVENT < changed-paths`, where the paths on stdin are NUL-separated (`git diff --name-only -z`), possibly none. It prints exactly two lines, for `$GITHUB_OUTPUT`:
  - `macos=true` or `macos=false`
  - `release_legs=<one line of JSON: an array of {"os","runner"} objects>`
  Exit 0; exit 2 with a usage line on stderr when EVENT is missing or there is more than one argument.
- The rule:
  - EVENT other than `pull_request`: `macos=true`; legs, in this order, `{"os":"macOS","runner":"macos-latest"}`, `{"os":"Linux","runner":"ubuntu-latest"}`, `{"os":"Linux aarch64","runner":"ubuntu-24.04-arm"}`.
  - EVENT `pull_request`: the two Linux legs only. `macos=false` when there is at least one path and every path is a doc; otherwise `macos=true`.
  - A path is a doc when it starts with `docs/` or ends with `.md` (case as given).

- [ ] **Step 1: Write the failing tests** in `tools/test/ci-plan.test.ts`, running the script as a child process the way `tools/test/` tests the other scripts (see how `formula-for-archive.mjs` or `check-staged-server.mjs` is tested), with a helper `plan(event: string, paths: string[]): { macos: string; legs: { os: string; runner: string }[]; stdout: string }` that joins the paths with `\0`. Tests, by name:
  - "a push runs everything: the macOS jobs and all three Release build legs, macOS first" (`push`, no paths; also `workflow_dispatch`, and `push` with only `docs/api.md`)
  - "a pull request never builds the macOS Release leg" (legs equal the two Linux ones, for a docs-only and a code list)
  - "every event keeps the two Linux legs a tag releases" (`{os:"Linux",runner:"ubuntu-latest"}` and `{os:"Linux aarch64",runner:"ubuntu-24.04-arm"}` in `push`, `pull_request`, `workflow_dispatch`)
  - "a pull request that changes only docs skips the macOS jobs" (`["docs/tools.md", "README.md", "skills/bimmer-bridge/SKILL.md", "docs/at-the-car/obd-checklist.md", "docs/history/results/x.json"]` gives `macos=false`)
  - "one path that is not a doc runs them" (`["docs/api.md", "server/src/config.ts"]`; `["third_party/ediabaslib"]`; `[".github/workflows/ci.yml"]`; `["VERSION"]`)
  - "a deleted code path beside a doc path runs them" (`["ediabasd/src/health.zig", "docs/health.md"]`)
  - "a path that only looks like a doc runs them" (`["mydocs/x.txt"]`, `["watch/docs/x.png"]`, `["notes.md.sh"]`, `["docs"]`, `["x.MD"]`)
  - "a pull request with no changed path runs them" (`pull_request`, `[]`)
  - "paths are split at NUL only: a newline, a space or a non-ASCII letter stays in its path" (`["docs/a\nserver/b.ts", "docs/é x.md"]` gives `macos=false`: both paths start with `docs/`)
  - "prints two key=value lines and nothing else, the legs as one line of JSON" (stdout matches `/^macos=(true|false)\nrelease_legs=\[.*\]\n$/`)
  - "no event, or two arguments, is a usage error: exit 2, nothing on stdout"

- [ ] **Step 2: Run them and see them fail** (the script does not exist).

- [ ] **Step 3: Write `scripts/ci-plan.mjs`**, in the shape of `scripts/formula-for-archive.mjs`: a header comment (what it is, who calls it, usage, exits, the rule and why: the macOS runners are the scarce ones, no macOS-only suite reads a doc, the suites that do run on Linux in every run; the macOS Release leg is not a released tarball and the Homebrew job builds the same archive on macOS), then the code. Read all of stdin as bytes, split at NUL, drop empty entries.

- [ ] **Step 4: Run the tests and see them pass**; typecheck and the whole tools suite.

- [ ] **Step 5: Add the row** to `scripts/README.md`'s table, after `formula-for-archive.mjs`: `` `ci-plan.mjs` | says which CI jobs a change needs: the macOS jobs unless a pull request changes only docs, and the Release build's legs ``.

- [ ] **Step 6: Commit** `ci: scripts/ci-plan.mjs says which jobs a change needs`.

### Task 4: The plan job, five macOS jobs (pull request 3, second commit)

**Files:**
- Modify: `.github/workflows/ci.yml` (a new `plan` job; `native`, `watch`, `formula`, `release`; the header comment)
- Modify: `docs/development.md` (the "CI and git hooks" section: the sentence above the table, the table, a paragraph after it)
- Modify: `tools/test/packaging.test.ts` (the test "has its aarch64 tarball's build run on every change too", the `describe` for the obd-ble helper, a new `describe` for the plan job)

**Interfaces:**
- Consumes: Task 3's script and its two output lines; Task 1's and Task 2's `native` matrix.
- Produces: job `plan` with outputs `macos` and `release_legs`. The `native` matrix has three legs, keys `zig`, `zig-release`, `parity`.

- [ ] **Step 1: Change the tests first** in `tools/test/packaging.test.ts`:
  - the aarch64 test: CI's `release` job has `needs: plan` and `include: ${{ fromJSON(needs.plan.outputs.release_legs) }}`, still holds `scripts/make-tarball.sh --source`, and no longer lists its legs (no `runner: ubuntu-24.04-arm` in the `release` job's text); the legs themselves are held by `tools/test/ci-plan.test.ts`;
  - the obd-ble `describe`: `obd-ble/test.sh` is run by one step of the `native` job, named `obd-ble helper`, whose `if` holds `!cancelled()` and `matrix.key == 'zig'`, after the `Test` step; the matrix has no `key: obd-ble`; `ci.yml` still holds `obd-ble/test.sh` exactly once and never `OBD_BLE_BT_TESTS`; the leg with `key: zig` is named `Zig (kline, gate, ediabasd), obd-ble helper`;
  - a new `describe(".github/workflows/ci.yml: the plan job", ...)`: the `plan` job runs on `ubuntu-latest`, checks out with `fetch-depth: 2`, lists paths with `git diff --name-only --no-renames -z HEAD^1 HEAD` only when `$GITHUB_EVENT_NAME` is `pull_request`, runs `node scripts/ci-plan.mjs "$GITHUB_EVENT_NAME"` and appends its output to `$GITHUB_OUTPUT`, and has the outputs `macos` and `release_legs`; each of `native`, `watch` and `formula` has `needs: plan` and `if: ${{ needs.plan.outputs.macos == 'true' }}`; `mcp` and `zig-linux` have neither; exactly three jobs besides `release` say `runs-on: macos-latest`.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Change `ci.yml`.** The new first job:

```yaml
  plan:
    # <comment>
    name: Plan
    runs-on: ubuntu-latest
    timeout-minutes: 5
    outputs:
      macos: ${{ steps.plan.outputs.macos }}
      release_legs: ${{ steps.plan.outputs.release_legs }}
    steps:
      - uses: actions/checkout@v5
        with:
          # A pull request's merge commit and its first parent, the base branch's tip.
          fetch-depth: 2
      - name: Which jobs this change needs
        id: plan
        run: |
          set -euo pipefail
          if [ "$GITHUB_EVENT_NAME" = pull_request ]; then
            git diff --name-only --no-renames -z HEAD^1 HEAD > "$RUNNER_TEMP/changed"
          else
            : > "$RUNNER_TEMP/changed"
          fi
          node scripts/ci-plan.mjs "$GITHUB_EVENT_NAME" < "$RUNNER_TEMP/changed" | tee -a "$GITHUB_OUTPUT"
```

  Its comment says: only 5 macOS jobs run at once for the account, so they are the ones a run waits for; a pull request that changes only docs (`docs/`, any `.md`) skips them, since no macOS-only suite reads a doc and the ones that do run in "MCP server, dev tools"; a push to `main` and a manual run (Actions, CI, "Run workflow", on any branch) run everything; `--no-renames` so a file moved into `docs/` still counts under its old path; if this job fails, the jobs that need it are skipped and the run is red.

  `native`, `watch`, `formula`: add `needs: plan` and `if: ${{ needs.plan.outputs.macos == 'true' }}`. `release`: add `needs: plan`; its matrix is `include: ${{ fromJSON(needs.plan.outputs.release_legs) }}`; its comment's last sentences now say the two Linux legs run on every change and the macOS leg on pushes to `main` and manual runs only (it is not a released tarball; the Homebrew job builds the same archive on macOS in every run that has macOS jobs).

  `native`: remove the `obd-ble helper` leg and every `matrix.key != 'obd-ble'` condition; rename the `zig` leg `Zig (kline, gate, ediabasd), obd-ble helper`; after the `Test` step and before the Zig cache's clear and save steps, add:

```yaml
      - name: obd-ble helper
        # <the removed leg's comment, and: a step of the Zig leg, not a job of its own, so it
        # takes no macOS runner; !cancelled() so a failing Zig test does not hide its result>
        if: ${{ !cancelled() && matrix.key == 'zig' }}
        run: obd-ble/test.sh
```

  Update the header comment: the macOS jobs are five on a pull request (name them), none on a docs-only one.

- [ ] **Step 4: Run the tests and see them pass**; typecheck and the whole tools suite.

- [ ] **Step 5: Update `docs/development.md`**: a `Plan` row first in the table; the Zig row's name and its obd-ble sentence (the `obd-ble helper` row goes); the Release build row (macOS leg on `main` and manual runs only); the sentence above the table ("runs every suite ... on each push to main and each pull request") gains the two exceptions; a paragraph "**Which jobs run.**" after the table with the rule and how to run everything on a docs-only pull request.

- [ ] **Step 6: Commit** `ci: a plan job; five macOS jobs on a pull request, none on a docs-only one`.

### Task 5: Prove it (the controller, no code)

- [x] Pull request 1 (#160), run 50797259952: "Reference and parity harness" green in 5 min 30 s (the Parity harness alone took 13 min 41 s), five `check-skips: ... as pinned` lines, `check-golden-rewrite: 46 files ... say what HEAD says`. The run took 7.5 min, against 15.6.
- [x] Pull request 2 (#161), run 50799630501: the restore steps ran and found no cache (a cold build, once: the macOS Zig leg took 6 min 18 s); the clear and save steps were skipped. After its merge, `main`'s run 50801360346 saved four `zig-cache-` keys on `refs/heads/main`, 51 to 101 MB each (setup-zig's were 150 to 470 MB).
- [x] Pull request 3 (#171), run 50802908123: `Plan` took 5 s and gave two legs; five macOS jobs and no "Release build (macOS)"; the obd-ble step ran in the Zig leg; the restore steps hit `main`'s `zig-cache-` keys (the macOS Zig leg took 3 min 52 s). The longest job was the Homebrew formula, 6 min 31 s. The run itself took 15.8 min: its macOS jobs waited up to 11 min for a runner behind three other runs.
- [x] Pull request 4 (#178, this plan, docs only), run 50824589389: `Plan` printed `macos=false` and the two Linux legs; `native`, `watch` and `formula` were skipped, so no macOS job ran. The run took 4.7 min, its longest job "Zig on Linux" at 4 min 23 s. The skipped `native` job is listed under its unexpanded name, `matrix.name`.
- [x] `main`'s run after pull request 3 (50810266249): 8.9 min, against 15.6. It has six macOS jobs (the five and the macOS Release leg, its longest job at 7 min 20 s), and three of them waited about 80 s for a runner.

Changed while building: pull request 3 also corrects two sentences of `docs/development.md` outside its CI section (when the macOS Release leg and the Homebrew job run), and one existing test's pattern for first-party actions now accepts a sub-action (`actions/cache/restore@v4`).
