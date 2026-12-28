# First-run Setup Command Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `bimmer-bridge-setup` takes someone who has just installed the bridge to a config the engine accepts and a registration line that works, and `--check` tests an install without changing it.

**Architecture:** A third entry of the server package (`server/dist/setup.js`) with its own launcher, as `bimmer-bridge-obdlog` has. It reads the bridge's settings with `loadConfig`, runs `ediabasd health` as a child, and judges the answer with the server's own `checkEngineHealth`.

**Tech Stack:** TypeScript (Node 20 or later at run time), vitest, bash for the staging script. No new dependency.

**Spec:** [2026-12-28-setup-command-design.md](../specs/2026-12-28-setup-command-design.md)

## Global Constraints

- It never opens the cable: the only program it starts is `ediabasd health`. No `kline` command, no `serve`.
- It never replaces a file and edits no Claude file. `--check` writes nothing at all.
- Exit codes: 0 all well, 1 a check failed or the config differs, 2 a usage error.
- Lines of the checks start with `ok`, `FAIL` or `note`, padded to 6 columns; a `FAIL` says its fix.
- No BMW file is fetched, and no source of them is named. Tests make empty files with `.prg` names in a temp folder.
- Tests never read or write the real `~/.config`, `~/.local` or `~/Library`: every one passes its own `home` and `env`.
- Docs that lead with the command say "from the next release". `Formula/bimmer-bridge.rb` is not changed here.

## Review Focus

1. A folder dragged into the terminal arrives as `/Users/x/My\ Ecu ` (escaped, trailing space), or quoted: it is understood. (Task 1)
2. Ctrl-C or Ctrl-D at a question: no config and no temp file is left, exit 1. (Task 4)
3. A config that is there but is not valid JSON: byte for byte untouched, the engine's own message shown, exit 1. (Task 4)
4. The config's name is a dangling link (a dotfiles setup): treated as a config that is there, never written through. (Task 1)
5. `--state` names a file, or a folder that cannot be made: a message naming the path, and no config written. (Task 4)

---

### Task 1: The folders and the config file

**Files:**
- Create: `server/src/setup/folders.ts`, `server/src/setup/configFile.ts`
- Test: `server/test/setup/folders.test.ts`, `server/test/setup/configFile.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces, in `folders.ts`:
  - `typedPath(answer: string, home: string, cwd: string): string`: an absolute path from what a person typed, dragged or passed
  - `countSgbd(dir: string): number | null`: `.prg` and `.grp` files directly in `dir`, any letter case; null when it is not a readable folder
  - `ecuSubfolder(dir: string): string | null`: the subfolder named `Ecu` in any letter case, when `countSgbd` of it is over 0
  - `defaultStateDir(env: Env, home: string): string`
- Produces, in `configFile.ts`:
  - `configText(ecuPath: string, stateDir: string): string`: two-space JSON, keys in that order, a final newline
  - `configThere(path: string): boolean`: by `lstat`, so a dangling link counts
  - `placeConfig(path: string, text: string, accept: (temp: string) => Promise<string | null>): Promise<{ placed: true } | { placed: false; why: string }>`

- [ ] **Step 1: Write the failing tests**

```ts
// folders.test.ts (d = a temp folder; mk(name) makes an empty file)
expect(typedPath("/a/My\\ Ecu ", "/h", "/w")).toBe("/a/My Ecu");
expect(typedPath("'/a/My Ecu'", "/h", "/w")).toBe("/a/My Ecu");
expect(typedPath("~/Ecu/", "/h", "/w")).toBe("/h/Ecu");
expect(typedPath("Ecu", "/h", "/w")).toBe("/w/Ecu");
// A.prg, b.GRP, c.txt and a folder x.prg
expect(countSgbd(d)).toBe(2);
expect(countSgbd(join(d, "missing"))).toBeNull();
expect(ecuSubfolder(parentOf_ECU_with_one_prg)).toBe(join(parent, "ECU"));
expect(ecuSubfolder(parentOf_empty_Ecu)).toBeNull();
expect(defaultStateDir({ XDG_STATE_HOME: "/s" }, "/h")).toBe("/s/bimmer-bridge");
expect(defaultStateDir({ XDG_STATE_HOME: "rel" }, "/h")).toBe("/h/.local/state/bimmer-bridge");

// configFile.test.ts
// accept returns null: the file holds text, mode 0600, and the folder holds no other file
// accept returns "no good": { placed: false, why: "no good" }, and the folder is empty
// accept creates `path` itself (a race): placed false, the other file's bytes are unchanged
// `path` is a dangling link: configThere true; placeConfig is placed false, the link's target does not exist
// accept throws: the error passes through, and the folder is empty
```

- [ ] **Step 2: Run them.** `cd server && npx vitest run test/setup`. Expected: FAIL, the modules do not exist.
- [ ] **Step 3: Implement both files.** `placeConfig` makes the folder (mode 700), writes a temp file beside `path` (`wx`, mode 600), calls `accept(temp)`, then `linkSync(temp, path)` so an existing name is never replaced (`EEXIST` is `placed: false`), and always removes the temp file. `typedPath` unescapes backslashes only outside quotes.
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Commit.** `Setup: the SGBD folder, the state folder and the config file (#168)`

### Task 2: The checks, shared with the server

**Files:**
- Modify: `server/src/engineHealth.ts` (three exports), `server/src/server.ts:286,333-349` (uses them)
- Create: `server/src/setup/checks.ts`
- Test: `server/test/setup/checks.test.ts`

**Interfaces:**
- Consumes: `countSgbd` (Task 1); `checkEngineHealth`, `EngineChecks`, `NativeHealth`, `checkEnginePin`, `loadConfig`.
- Produces, in `engineHealth.ts`, moved out of `server.ts` unchanged in behaviour:
  - `shellQuote(word: string): string` (`server.ts` re-exports it, so its importers stay as they are; `engineHealth.ts` must not import `server.ts`)
  - `unlatchCommandFor(config: Config): string`
  - `engineChecksFor(config: Config, parts: { policy: PolicyGuard; telegramsSha256: string | null; telegramRule: TelegramRule; macLatch: MacLatch }): EngineChecks`
- Produces, in `checks.ts`:
  - `type Check = { level: "ok" | "FAIL" | "note"; text: string }`
  - `type HealthRun = { health: NativeHealth } | { failed: string }`
  - `runHealth(binary: string, configPath: string | undefined, env: Env): Promise<HealthRun>`: `execFile` with arguments, never a shell; 10 s limit; `failed` is the last stderr line without its `ediabasd: ` prefix, or why it did not start
  - `checksOf(loaded: ReturnType<typeof loadConfig>, run: HealthRun): Check[]`
  - `checkLines(checks: Check[]): string`

- [ ] **Step 1: Write the failing tests** for `checksOf`, on a health object built as `server/test/stubEngine.ts` builds its own, and a temp folder with two `.prg` files:

| Case | Expected line |
|---|---|
| all well, cable `free` | `ok` for the engine with its version, for the match, and `2 SGBD files`; no `FAIL` |
| cable `absent`; `locked`; a holder; an unusable adapter | one `note` each, no `FAIL` |
| the SGBD folder is empty | `FAIL` naming the folder; with a filled `Ecu` inside, naming that one too |
| `failed: "config: cannot read …"` | one `FAIL` holding that text and `bimmer-bridge-setup` |
| health version not the server's | `FAIL` naming both versions |
| `stateDirFrom: "environment"`; a latch; another policy hash | `FAIL` with the exact message `checkEngineHealth` throws for the same input |
| `loadConfig` gave `fatal`, or `config.backendError` | `FAIL` with that text |
| `loadConfig` gave a warning | `note` with that text |

  `runHealth` gets three: a fake binary that prints JSON; one that exits 78 with `ediabasd: config: …`; a path that does not exist.
- [ ] **Step 2: Run them.** `npx vitest run test/setup/checks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Move the three functions into `engineHealth.ts`**, call them from `server.ts`, and run `npx vitest run test/wiring.test.ts test/nativeTools.test.ts test/server.test.ts test/engineTimeout.test.ts`. Expected: PASS, with no test changed.
- [ ] **Step 4: Implement `checks.ts`.** `checkEngineHealth` is called with `sendsJobs: true`, and the thrown `BridgeError`'s message is the line. In a checkout the engine pin is checked too (`checkEnginePin`), as the server does before it starts the engine.
- [ ] **Step 5: Run `npm run typecheck && npx vitest run test/setup`.** Expected: PASS.
- [ ] **Step 6: Commit.** `Setup: the checks, with the server's own engine checks (#168)`

### Task 3: The next steps it prints

**Files:**
- Create: `server/src/setup/nextSteps.ts`
- Test: `server/test/setup/nextSteps.test.ts`

**Interfaces:**
- Consumes: `shellQuote` from `engineHealth.ts` (Task 2).
- Produces:
  - `type Install = { kind: "installed"; prefix: string } | { kind: "checkout"; repo: string }`
  - `installOf(entry: string, exists: (p: string) => boolean): Install`: `entry` is the real path of `setup.js`; under `libexec/bimmer-bridge/server/dist/` it is an install; a prefix `<b>/Cellar/bimmer-bridge/<version>` becomes `<b>/opt/bimmer-bridge` when `exists` finds the launcher there
  - `nextSteps(i: Install, platform: NodeJS.Platform): string`

- [ ] **Step 1: Write the failing tests**

```ts
const cellar = "/opt/homebrew/Cellar/bimmer-bridge/0.19.0/libexec/bimmer-bridge/server/dist/setup.js";
expect(installOf(cellar, () => true)).toEqual({ kind: "installed", prefix: "/opt/homebrew/opt/bimmer-bridge" });
expect(installOf(cellar, () => false)).toEqual({ kind: "installed", prefix: "/opt/homebrew/Cellar/bimmer-bridge/0.19.0" });
expect(installOf("/r/server/dist/setup.js", () => true)).toEqual({ kind: "checkout", repo: "/r" });

const text = nextSteps({ kind: "installed", prefix: "/a b/x" }, "darwin");
expect(text).toContain("claude mcp add --scope user bimmer-bridge -- '/a b/x/bin/bimmer-bridge-mcp'");
expect(text).toContain('"bimmer-bridge": { "command": "/a b/x/bin/bimmer-bridge-mcp" }');
expect(text).toContain("unzip -o '/a b/x/share/bimmer-bridge/skills/bimmer-bridge.skill' -d ~/.claude/skills");
expect(text).toContain("is the bridge up?");
expect(nextSteps({ kind: "installed", prefix: "/x" }, "linux")).not.toContain("claude_desktop_config.json");
// checkout: "claude mcp add --scope user bimmer-bridge -- node /r/server/dist/index.js",
// "command": "node" with "args" in the desktop entry, and skills/install.sh in place of unzip
```

- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement.** **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit.** `Setup: the registration lines, with Homebrew's stable path (#168)`

### Task 4: The command

**Files:**
- Create: `server/src/setup/cli.ts`, `server/src/setup.ts` (the entry, as `obdlog.ts` is for `obd/cli.ts`)
- Modify: `server/package.json` (`build`: `chmod +x dist/setup.js` too)
- Test: `server/test/setup/cli.test.ts`

**Interfaces:**
- Consumes: everything Tasks 1 to 3 produce.
- Produces: `runSetup(argv: string[], io: SetupIo): Promise<number>` and `USAGE`, with

```ts
interface SetupIo {
  env: Env; home: string; cwd: string; platform: NodeJS.Platform; entry: string;
  /** null at the end of input or Ctrl-C; undefined when there is no terminal to ask at. */
  ask: ((question: string) => Promise<string | null>) | undefined;
  health: typeof runHealth;
  out: (text: string) => void; err: (text: string) => void;
}
```

- [ ] **Step 1: Write the failing tests** (a temp home, a scripted `ask`, a fake `health`):
  - No config, `--ecu` and `--state` given: the config holds exactly `configText(...)`, the state folder has mode 700, exit 0, `Wrote <path>` and the next steps are printed.
  - No config, both asked, an empty answer for the state folder: the default is used.
  - The answer `EDIABAS` with a filled `EDIABAS/Ecu`: the question offers it, and Enter takes it; `n` asks for the folder again.
  - `--ecu EDIABAS` with a filled `Ecu` inside: exit 1, the message names `EDIABAS/Ecu`, no config.
  - `ediabasdConfig` set in `bridge.json`: that path is written, not the default.
  - `health` refuses the temp config: exit 1, its message, no config and no temp file.
  - A config there, no options: nothing asked, same bytes and mtime, the checks and next steps, exit 0.
  - A config there, `--ecu` with another folder: same bytes, both values shown, exit 1. With the same folder: exit 0.
  - A config there that is not JSON: same bytes, the engine's message, exit 1.
  - `ask` gives null: exit 1, nothing under the temp home. `ask` undefined and no `--ecu`: exit 2, the message names `--ecu`.
  - `--state` names a file: exit 1, the path named, no config.
  - `--check`: a snapshot of every path, size and mtime under the temp home is the same before and after; `ask` and next steps unused; exit 0 with only `ok` and `note`, 1 with a `FAIL`.
  - `--check --ecu x`, an unknown option, `--ecu` with no value: exit 2 with `USAGE`. `--help`: exit 0.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement `cli.ts` and `setup.ts`.** `setup.ts` passes `ask` from `node:readline/promises` only when stdin and stdout are both terminals. The config's place comes first: with one there, no question is asked.
- [ ] **Step 4: Run `npm run typecheck && npx vitest run test/setup && npm run build`.** Expected: PASS, and `dist/setup.js` is executable.
- [ ] **Step 5: Commit.** `Setup: the bimmer-bridge-setup command (#168)`

### Task 5: The launcher and the release's file lists

**Files:**
- Modify: `scripts/stage-install.sh` (header list, `required`, `write_launcher bimmer-bridge-setup setup.js "the bimmer-bridge first-run setup (bimmer-bridge-setup)"`), `scripts/make-tarball.sh:137,145`
- Test: `tools/test/stage-install.test.ts`, `tools/test/packaging.test.ts:257`

- [ ] **Step 1: Add the third launcher and `server/dist/setup.js` to the tests' lists** (every place that names `bimmer-bridge-obdlog` or `server/dist/obdlog.js`), and a test that `bin/bimmer-bridge-setup --check` passes `--check` on to `setup.js`.
- [ ] **Step 2: Run them.** `cd server && npx vitest run --root .. --config tools/vitest.config.ts tools/test/stage-install.test.ts tools/test/packaging.test.ts`. Expected: FAIL on the new names only.
- [ ] **Step 3: Change the two scripts.** **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Commit.** `Setup: staged as bin/bimmer-bridge-setup (#168)`

### Task 6: Docs, and the whole thing once for real

**Files:**
- Modify: `docs/install.md` (a "First-run setup" section before "The engine's config", `--check` at the top of Troubleshooting, the list of installed files), `README.md` (quick start steps 2 and 4), `docs/development.md` (the installed layout), `docs/architecture.md` (the component table), `docs/safety.md` (it starts only `ediabasd health`), `server/README.md`, `CHANGELOG.md` (Unreleased)

- [ ] **Step 1: Write the docs.** The hand-written config stays described, after the command. Check that no page still says that Homebrew waits for the formula's checksum.
- [ ] **Step 2: The acceptance, at the desk.** Build and stage into a temp prefix, then with a temp `HOME` run the staged command against the real engine and a temp folder of empty `.prg` files:
  - `bin/bimmer-bridge-setup --ecu <EDIABAS> --state <s>`: refused, names `EDIABAS/Ecu`, no config.
  - the same with `<EDIABAS>/Ecu`: exit 0; `bin/ediabasd health` accepts the config with `stateDirFrom` `config`.
  - the launcher the registration line names answers one MCP `initialize`.
  - `--check`: exit 0, and nothing under the temp `HOME` changed. Expected: all four hold; the output goes into the PR.
- [ ] **Step 3: Run the suites side by side**: `npm run typecheck`, `npm test`, `npm run typecheck:tools`, `npm run test:tools` in `server/`; `scripts/check-no-bmw-files.sh`, `scripts/check-public-tree.sh`. Expected: PASS. A test that times out on a loaded Mac is run again alone and reported as such.
- [ ] **Step 4: Commit.** `Docs: first-run setup (#168)`
- [ ] **Step 5: Push and open the PR**, with what is left for a person: the owner's run on this Mac with `--check`, and the clean install of #221.
