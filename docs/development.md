# Development

How to build, test and release the bridge on the Mac with no VM and no car. Deploying a build
to the VM: [install.md](install.md#updating).

## Prerequisites

- **Node 24 or later** (`brew install node`). The MCP server itself needs Node 20+, but the dev
  tools (`dev/replay-agent.ts`, `dev/scrub-fixtures.ts`, `dev/record-server.ts`) are run directly by Node through type
  stripping, which needs 24+.
- **.NET 10 SDK** (`brew install dotnet@10`). It is keg-only; `release.sh` and
  `vm-agent/build.sh` use it from the Homebrew folder by themselves, ahead of any other `dotnet`
  on `PATH`. `global.json` pins the SDK to 10.0.x (any 10.0 feature band), so a newer major is
  refused, not silently used. To run `dotnet` by hand, see
  [install.md](install.md#1-prerequisites-on-the-mac).
- **Python 3** (the macOS one is enough), for `dev/serve.py` and its tests.
- The MCP server's dependencies, once: `(cd mac-mcp && npm ci)`. `dev/` has none of its own; its
  tests run from `mac-mcp` and use its packages. The watch server (`vm-watch/`) has its own:
  `(cd vm-watch && npm ci)`.

## Test suites

| Suite | Command (from the repo root) | Covers |
|---|---|---|
| agent | `(cd vm-agent && dotnet test EdiabasAgent.Tests)` | xUnit tests of `EdiabasAgent.Core` against fakes: config, policy (every shared case), description screen, path rules, conflict matching, EDIABAS service against a fake API, result shaping, audit lines |
| MCP server | `(cd mac-mcp && npm run typecheck && npm test)` | vitest: every tool against a stub agent, policy (every shared case), VM lookup, token, formatting (km to miles), audit |
| deploy server | `python3 -m unittest dev/test_serve.py` | routes, address rules, upload caps, token hand-off, the pasted lines |
| watch server | `(cd vm-watch && npm run typecheck && npm test)` | vitest: the `vm-watch/` server's five `vm_*` tools, its VM client, config, token and VM finder against a fake agent, and its boundary test (no EDIABAS path, only GETs, networking only through the client). Not run by CI or `release.sh` yet: run it by hand, or let the pre-push hook run it |
| dev tools | `(cd mac-mcp && npm run typecheck:dev && npm run test:dev)` | replay agent, scrubber, and a session of the real MCP server answering tool calls from the replay agent, all on synthetic recordings in temporary folders; and a check that every committed fixture needs no scrubbing; `dev/test/update-mac.test.ts`: `dev/update-mac.sh` and `dev/reference-engine.sh` run from a copy in a temporary tree against a stub `zig`, so nothing is built |
| cable layer | `(cd kline && zig build test --summary all)` | `libkline` and the `kline` CLI on ptys, replay recordings and paths that do not exist: the frame gate (every case in `policy/telegram-cases.json`), the latch, the lock file, cable holders, the recorder and replay |
| Zig engine | `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)` | `ediabasd-zig`: the job policy and description screen (every shared case), the SGBD reader on synthetic files and upstream's test SGBDs, config, the Ecu folder, latch, variants, audit, describe, health, the front, stdio, and the CLI run as a child process. The interpreter core (`src/interp/`), followed step by step against the .NET engine's trace of corpus a and the fixtures. BESTDIS's listing in Zig, and the dev runner `ediabasd-run` run as a child process |
| telegram gate | `(cd gate && zig build test --summary all)` | `XGate32.dll`'s rule and handler, every case in `policy/telegram-cases.json` |
| Zig suites on Linux | `dev/linux-suite.sh [kline\|gate\|ediabasd]` (needs Docker) | the cable layer, Zig engine and telegram gate suites above, run on Linux (Debian, aarch64 by default, `LINUX_SUITE_PLATFORM=linux/amd64` for x86_64) in a container with no network and no device, as an ordinary user; the ediabasd suite may skip nothing there, so its case-sensitive folder tests run. `zig build check-linux` in `kline/` and `ediabasd/` only compiles the Linux tests from the Mac ([dev/README.md](../dev/README.md#zig-suites-on-linux-linux-suitesh-p9)) |
| native engine | `$D test engine/EdiabasLib.Native.Tests && $D test engine/ediabasd-net.Tests` (with `D` and `DOTNET_ROOT` below) | the libkline binding, `ediabasd`'s API, config, latch, front, stdio and CLI, on upstream's test SGBDs and replay recordings; the BMW-FAST and KWP2000\* link cases (`dev/golden/link-cases.json`) and every concept's answer (`dev/golden/concept-cases.json`) |
| parity harness | `$D test dev/coverage.Tests && $D test dev/census.Tests` | the `coverage` runner and comparison, and the golden files of the .NET engine's answers (`dev/golden/`): corpus a offline and on an empty replay, its level-3 trace and the fixtures' as steps files, the opcode table, the numeric cases, the fixture SGBDs. `census`, and BESTDIS's listings of upstream's test SGBDs ([dev/README.md](../dev/README.md#parity-harness-m3)) |
| everything | `./release.sh --no-build` | the four VM-side suites above (agent, MCP server, deploy server, dev tools) plus the version check, the git tree check (it stops on uncommitted changes, or on untracked files under a release input; add `--allow-dirty`) and, when `pwsh` is installed, a parse check of the `vm-setup/*.ps1` scripts |

The native suites need Zig 0.16 (`/opt/homebrew/bin/zig`) and the .NET 10 SDK; `release.sh`
does not run them. For `dotnet` by hand:

```sh
(cd kline && zig build test --summary all)
(cd gate && zig build test --summary all)
(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)
(cd kline && zig build check-linux) && (cd ediabasd && zig build check-linux)
dev/linux-suite.sh   # needs Docker
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
$D test engine/EdiabasLib.Native.Tests && $D test engine/ediabasd-net.Tests && $D test vm-agent/EdiabasAgent.Tests && $D test dev/coverage.Tests && $D test dev/census.Tests
(cd mac-mcp && npx vitest run && npm run test:dev)
dev/check-no-bmw-files.sh && dev/check-public-tree.sh
python3 -m unittest dev/test_serve.py
```

`-Drequire_test_ecu=true` makes a missing `third_party/ediabaslib` submodule a failure. Without
it, the one test that reads upstream's test SGBDs is skipped, which suits a build made only to
install. `$D test dev/coverage.Tests` and `$D test dev/census.Tests` run `zig build fixtures` in
`ediabasd/` first, which runs the ediabasd Zig tests (all but the dev runner's CLI tests).
Under `BIMMER_WRITE_FIXTURES=1` they pass `-Dfixtures_untested=true`, which skips those tests, so
that a changed fixture can get its new golden trace ([dev/golden/README.md](../dev/golden/README.md)).

### The watch server's copies

`vm-watch/src` holds cut copies of the MCP server's VM code, not imports of it, so the watch
server stays its own package. Until the VM side leaves `mac-mcp/` (plan 11) both are live, and a
change to the shared part of one is made in both: the proof before the token is sent, the token
reader, the VM finder and the file-text fence above all. Each source's first comment line names
its copy; files in `vm-watch/` cannot name the other package (its boundary test refuses the
name), so this table is the way back.

| `vm-watch/src/` | Cut from `mac-mcp/src/` | What was kept |
|---|---|---|
| `client.ts` | `agentClient.ts` | the `/hello` proof, the request and the six watch paths; no EDIABAS path, no queue |
| `locate.ts` | `vmAddress.ts` | all of it, with the config type renamed |
| `token.ts` | `token.ts` | all of it, with the finder's module renamed |
| `config.ts` | `config.ts` | `vmName`, `vmMac`, `agentPort`, the five environment variables and the Keychain item; other keys are passed over |
| `errors.ts` | `errors.ts` | the errors the client, the finder, the token reader and the server can raise |
| `format.ts` | `format.ts`, `textBudget.ts` | the agent lines of `formatHealth`, the windows, caption and log formatters (the VM's), the file-text fence (`fileTextTag`, `formatLogRead`), and `fitText` |
| `server.ts` | `server.ts`, `bridgeLogs.ts` | the five `vm_*` tools and `run()`, without audit, notice or footer; `logRange` |
| `index.ts` | `index.ts`, `deps.ts` | the stdio start-up and `execFile`, with no shell |

`dev/test/vm-watch-copies.test.ts` checks that each source names its copy, that `token.ts` and
the VM finder are the same file but for one name, and that the proof functions
(`helloProof`, `proofMatches`, `definedQuery`), the text cleaning, the fence and `fitText` are the
same functions in both. It does not compare the rest (the client's class methods, the formatters
that were cut): a change there needs a reader who checks the other copy.

### CI and git hooks

CI (`.github/workflows/ci.yml`) runs every suite above except `release.sh` and the watch server
on each push to `main` and each pull request, as parallel jobs. The MCP server, dev tools and
deploy server suites run on Linux. The Zig suites, the agent with the native engine, and the parity harness each run
in their own macOS job, with the submodule checked out. One more job runs the Zig suites on Linux
through `dev/linux-suite.sh` on x86_64; it fails if any ediabasd test is skipped. A second
workflow, `.github/workflows/fuzz.yml`, fuzzes the Zig engine's SGBD reader and interpreter on
Linux weekly and by hand; no pull request waits for it
([ediabasd/README.md](../ediabasd/README.md#mutation-and-fuzzing)).

The hooks in `.githooks/` are turned on once per clone with
`git config core.hooksPath .githooks`. `pre-commit` runs `dev/check-no-bmw-files.sh`, then
`dev/check-public-tree.sh` (no BMW or Windows binary by name, VIN, owner path, car recording, local
config or `docs/local/` in what the commit holds; its allow list gives each exception's reason, and
`--history` reads every ref instead). `pre-push` runs the BMW-file check plus the MCP server, watch
server, dev tools and deploy server suites, in parallel, which take about 10 seconds.
`--no-verify` skips a hook once.

`zig build` in `kline/` runs the tests first and installs nothing (`zig-out/`) if one fails;
building `engine/` runs it, so a failing kline test fails the engine build too. `zig build` in
`ediabasd/` likewise runs its tests first and installs `ediabasd/zig-out/bin/ediabasd` (the Zig
engine) only if they pass. It does not build the dev runner: `zig build runner` runs every test
and installs `ediabasd/zig-out/dev/ediabasd-run` ([dev/README.md](../dev/README.md#ediabasd-run-the-zig-runner)).

The agent tests cover only `EdiabasAgent.Core`, which has no Windows dependencies. The Windows
host (`vm-agent/EdiabasAgent/`: Kestrel, P/Invoke into `api32.dll`, window capture, file
handles) is built by `vm-agent/build.sh` but can only be exercised in the VM, by
`EdiabasAgent.exe --selftest` and the desk checks recorded in
[history/phase-results.md](history/phase-results.md).

## The `dev/` folder

| File | What |
|---|---|
| `serve.py` | the Mac-side deploy server: serves `vm-setup/*.ps1` and `release/EdiabasAgent.zip` to the VM's address only, takes the agent token into the Keychain with `--accept-token` (and then puts `$SendToken=$true` on the Install line), prints the hash-checked lines to paste. Contract: [deploy.md](deploy.md) |
| `test_serve.py` | its tests: `python3 -m unittest dev/test_serve.py` |
| `replay-agent.ts` | a stand-in VM agent that answers only from recorded fixtures, on 127.0.0.1 |
| `record-server.ts`, `recorder.ts`, `ts-resolve.mjs` | the MCP server with a recording `fetch`: writes every agent exchange to `EDIABAS_RECORD_DIR` ([Recording and scrubbing](#recording-and-scrubbing)) |
| `sgbd-sweep.ts` | reads copies of the VM's SGBD and group files (`.prg`, `.grp`), decodes each job's code (instruction format and registers as in EdiabasLib) and replays it to its sends, then lists every job the job policy allows, under the SGBD's name or any group that resolves to it, that sends something other than a read: how `deny.ecuJobs` was found ([policy/README.md](../policy/README.md)) |
| `scrub-fixtures.ts` | copies a raw recording (`EDIABAS_RECORD_DIR`) into `fixtures/<scenario>/` with identifiers removed |
| `fixtures/` | recorded scenarios (`idle`, `inpa-open`): [dev/fixtures/README.md](../dev/fixtures/README.md) |
| `coverage/`, `coverage.Tests/`, `golden/` | the parity harness's runner (`coverage run`, `compare`, `opcodes`), its tests, and the golden files: [dev/README.md](../dev/README.md#parity-harness-m3) |
| `census/`, `census.Tests/` | offline surveys of an SGBD folder (`census concepts`, `opcodes`), and upstream BESTDIS's listing of an SGBD and its hash per file (`listing`, `listing-hashes`), the reference for the Zig decoder: [dev/README.md](../dev/README.md#census-listing-and-listing-hashes) |
| `trace-diff.ts`, `trace-opcodes.ts`, `trace-lib.ts` | the first instruction two level-3 job traces disagree on; the opcodes a set of traces ran ([dev/README.md](../dev/README.md#trace-diffts)) |
| `test/` | vitest tests for the replay agent, scrubber and SGBD sweep, run from `mac-mcp`; `fixtures-clean.test.ts` checks that every committed fixture needs no scrubbing; `doc-links.test.ts` checks that every relative link in the repo's markdown resolves |

```sh
python3 dev/serve.py [--accept-token] [--client <VM IPv4>] [--bind <Mac IPv4>] [--port 8000]
EDIABAS_AGENT_TOKEN=<any> node dev/replay-agent.ts --scenario idle [--port 8765] [--fixtures <dir>]
node dev/scrub-fixtures.ts <raw-folder> <scenario> [--fixtures <dir>] [--dry-run]
(cd mac-mcp && npm run typecheck:dev && npm run test:dev)
```

`serve.py` needs only Python 3's standard library. It refuses to start without the VM running
(no UTM bridge address) or without a DHCP lease for the VM's MAC (or pass `--client`). It finds
the MAC as the MCP server does: `EDIABAS_VM_MAC`, else `vmMac` in `config.local.json` at the repo
root (git-ignored; see `config.local.example.json`), else the first network card in UTM's
`~/Library/Containers/com.utmapp.UTM/Data/Documents/<name>.utm/config.plist`, where the name is
`EDIABAS_VM_NAME`, else `vmName` in `config.local.json`, else `Windows`. With no MAC from any of
these it stops and says to set `EDIABAS_VM_MAC` or `EDIABAS_VM_NAME`. A broken
`config.local.json` is a warning, not an error. The TypeScript tools have no dependencies and
need Node 24+ (they run through type stripping).

## The native backend

Native is the default backend, and the engine it starts is the Zig `ediabasd`
(`ediabasd/zig-out/bin/ediabasd`). To use it from Claude, with the cable on the Mac (unticked in
UTM's USB menu):

1. Build it: `dev/update-mac.sh` (it builds `kline/`, then `ediabasd/`, each with
   `zig build -Doptimize=ReleaseSafe`, then the Mac server, and pins the engine it built; it
   needs Zig 0.16.0).
2. Give `ediabasd` a config (`~/.config/bimmer-bridge/config.json`, at least `"ecuPath"` and
   `"stateDir"`, an absolute folder for the latch and audit log, such as
   `"/Users/<you>/.local/state/bimmer-bridge"`, the folder used before the key existed; see
   [api.md](api.md#ediabasd-stdio-native-engine)), and check it with `ediabasd health`
   (`stateDirFrom` is `config`). Without `stateDir` every tool that sends jobs answers
   `config_error` naming the line to add (add it, then restart Claude). The Zig engine reads the
   config as strict JSON (decision D6): a comment or a trailing comma stops it. It then exits 78
   at start, with the reason in `engine_unavailable`, or, while running, keeps its previous
   `reviewedJobs` and says why in `bridge_health`.
3. In `config.local.json`: `ediabasdPath` / `ediabasdConfig` if they are not the defaults. For the
   VM instead, `"backend": "vm"` (or `EDIABAS_BACKEND=vm` in the MCP server's environment); a
   server with `EDIABAS_AGENT_URL` set uses the VM unless a backend is named. Keys left from the .NET
   engine are a start-up warning each until removed ([tools.md](tools.md), "Retired settings").
4. Restart Claude. `bridge_health` replaces `vm_health`; there are no `vm_*` tools. It shows
   `Engine: ediabasd-zig {version}`, an `Engine pin:` line, and a `WARNING` when that version is
   not the Mac server's.

**Upgrading a setup from before `stateDir`.** An engine built before the key refuses it as an
unknown key and exits 78 at start, so every `ediabas_*` tool and `bridge_health` answer
`engine_unavailable` (`config: unknown key "stateDir"` on stderr). Such an engine reports no
`stateDirFrom`, and the Mac's `config_error` then says it is older than the key. Do it in this order:

1. Rebuild every engine that reads that config: the Zig engine through `dev/update-mac.sh` (which
   also pins it), and the .NET reference engine if you keep it (the `dotnet build -c Release
   engine/ediabasd-net` below; `dev/update-mac.sh` does not build it).
2. Add `"stateDir"` to the config.
3. Restart Claude.

Any other build that reads the same config (a held branch or trip worktree built before the key)
stops on it the same way until it is rebuilt.

The pre-flight cache is stamped with the engine's name and version, so it empties after a change of
engine (or a new version): refill it with `node --import ./dev/ts-resolve.mjs dev/preflight-check.ts warm`
([dev/README.md](../dev/README.md)), which on native asks the engine to read SGBD files and opens no
cable.

**Going back to the .NET engine.** The .NET engine (`engine/ediabasd-net`) is kept as the reference.
Build it with the command `dev/reference-engine.sh` prints when it is not built
(`DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build -c Release <repo>/engine/ediabasd-net`),
set `"ediabasdPath": "<repo>/dev/reference-engine.sh"` in `config.local.json` (an
`EDIABASD_PATH` in Claude Desktop's environment for the server overrides the file's
`ediabasdPath`, so leave it unset or point it there too; the script sets
`DOTNET_ROOT` itself; the Mac server passes the engine none), and restart Claude (Cmd+Q).
`bridge_health` then shows `Engine: ediabasd-net 0.1.0`, `Engine pin: not pinned` (only the
checkout's Zig build is pinned), and the line `Note: the engine is
ediabasd-net, not the default ediabasd-zig: ediabasdPath in config.local.json (or EDIABASD_PATH)
names it.` Both engines read the same `ediabasdConfig`, state directory and latch, so a latch set
under one holds under the other. Removing the key and restarting goes forward to the Zig engine
again. Warm the pre-flight cache after each switch.

A frame-gate refusal latches until the owner runs `ediabasd unlatch` in a terminal. The server
always starts the engine with `--config` (`ediabasdConfig`, else the engines' default), and that
config's `stateDir` chooses the state directory, so `bridge_health` prints the command with the
server's `ediabasd` and `--config` and it clears the same latch from any terminal; a run that
prints `not latched (<path>)` looked at another directory ([engine/README.md](../engine/README.md#the-latch-and-the-state-files)).

The frame gate enforces the shared telegram rule ([api.md "Telegram rule"](api.md#telegram-rule)):
a `$30`/`$31` read runs natively only once its exact telegram is on `policy/telegrams.json`
(`NVE_65 STATUS_BORDNETZSPANNUNG` and `IHKA60 STATUS_VERBRAUCHERREDUZIERUNG` are; `NVE_65
STATUS_PAIRING` was from 2026-11-24 and was taken off on 2026-11-29). The others stay on the VM backend; `dev/m2/gate-refused.json`
lists the refused first telegrams (regenerated with policy version 5 and the new rule:
253 pairs). The M1 results ([m1-results.md](native/m1-results.md), section 2) record the
earlier deny-list gate.

## Policy fixtures: both sides must agree

`policy/policy.json` is read by two parsers and two evaluators, one in C# and one in
TypeScript. Two shared files keep them identical:

- `policy/policy-cases.json`: ECU, job, and the expected `allowed`, `rule` and `screen`. Both
  `vm-agent/EdiabasAgent.Tests/JobPolicyTests.cs` and `mac-mcp/test/policy.test.ts` run every
  case.
- `policy/policy-parse-cases.json`: whole policy texts each parser must accept or refuse
  (unknown or duplicate keys, bad `descriptionScreen.ignore`, ...).

Change `policy.json` and the cases in the same commit; a policy change without a case change
is a bug. If the file's meaning changes, raise its `version`, and update
[api.md "Job policy"](api.md#job-policy) first: both sides are built against it. See
[policy/README.md](../policy/README.md).

## The replay agent and fixtures

`dev/replay-agent.ts` stands in for the VM agent and answers only from recorded exchanges in
`dev/fixtures/<scenario>/`; it never makes up an answer. Two scenarios exist, both recorded
at the desk on 2026-11-21: `idle` (the agent up, no BMW tool open) and `inpa-open` (an overlay
on `idle`: INPA open, every EDIABAS call refused with `cable_in_use`, and a screenshot of the
INPA menu).

```sh
EDIABAS_AGENT_TOKEN=replay-dev-token node dev/replay-agent.ts --scenario idle   # 127.0.0.1:8765
```

Then point an MCP server at it with `EDIABAS_AGENT_URL=http://127.0.0.1:8765` and the same
`EDIABAS_AGENT_TOKEN` (the Keychain is never read when `EDIABAS_AGENT_URL` is set). The
registration for an eval session, the scenario format and the matching rules are in
[dev/fixtures/README.md](../dev/fixtures/README.md).

## Recording and scrubbing

Fixtures come only from real sessions; nothing is written by hand.

1. Register the recording server in place of the production one for the session, with
   `EDIABAS_RECORD_DIR` set to a folder **outside the repo** (it holds real vehicle data):
   command `node` (the same binary as the production registration, so macOS's Local Network
   permission carries over), arguments `--import /path/to/repo/dev/ts-resolve.mjs
   /path/to/repo/dev/record-server.ts`, and the same `env`
   as the production registration plus `EDIABAS_RECORD_DIR`. `claude mcp` registers it for Claude Code only;
   Claude Desktop reads `~/Library/Application Support/Claude/claude_desktop_config.json`
   (`mcpServers`), where the entry is
   `"bimmer-bridge": { "command": "/opt/homebrew/bin/node", "args": ["--import", "<repo>/dev/ts-resolve.mjs", "<repo>/dev/record-server.ts"], "env": { "EDIABAS_RECORD_DIR": "<recordings folder>" } }`;
   quit Desktop with Cmd+Q and reopen it, and restore the production entry
   (`"args": ["<repo>/mac-mcp/dist/index.js"]`) afterwards. From a shell:
   `EDIABAS_RECORD_DIR=~/ediabas-recordings/x node --import ./dev/ts-resolve.mjs dev/record-server.ts`. It is the production server
   (`mac-mcp/src`) with a recording `fetch` (`dev/recorder.ts`); the production server itself
   never writes exchanges. Every agent exchange except `GET /hello` is written as one JSON file
   named `<UTC time>-<sequence>-<METHOD>-<path>[-<ECU>-<JOB>].json`, screenshots beside it; the
   token and request headers never are. No build and no extra dependency: Node 22.18+ strips
   the types without a flag (`erasableSyntaxOnly` in both tsconfigs keeps `mac-mcp/src` and
   `dev/` within what it can strip; Node 26 removed `--experimental-transform-types`), and
   `dev/ts-resolve.mjs` maps its `./x.js` imports to `./x.ts` and the MCP SDK to
   `mac-mcp/node_modules`.
2. Scrub into the fixtures folder, first with `--dry-run`:
   `node dev/scrub-fixtures.ts <raw-folder> <scenario> --dry-run`, then without it.
3. Review every file and every screenshot before committing (screenshots are copied
   unchanged).

Besides fields named for a chassis number, VIN or serial number, the scrubber replaces any
17-character VIN-shaped text, and a BMW VIN (`WB…`) in any case whatever touches it. In hex
results (binary values) any 17-character run of the VIN alphabet with a letter and a digit is
scrubbed in place. Percent-encoded strings (such as the `X-Window-Title` header) are checked
decoded too. `dev/test/fixtures-clean.test.ts` runs the scrubber over every committed fixture
and fails if it would change anything: an identifier was committed, or the rules grew and the
fixture needs scrubbing again.

The full procedure, and which scenarios the evals still need, are in
[dev/fixtures/README.md](../dev/fixtures/README.md#recording-a-scenario).

## Skills and evals

The skills are instruction files with their own rules (see [skills/README.md](../skills/README.md)).
The evals in `skills/evals/` run in a fresh Claude Code session against the replay agent, once
with the skills and once without.

## Releasing

```sh
./release.sh                 # everything
./release.sh --no-build      # versions and tests only
./release.sh --skip-dotnet   # without the .NET tests and agent build (not a release)
./release.sh --dry-run       # check the versions and the git tree, and print the steps
./release.sh --allow-dirty   # build from a tree that is not clean (not a release)
```

`release.sh`:
1. checks that these versions are the same and are `x.y.z`: `VERSION`, `<Version>` in
   `vm-agent/Directory.Build.props`, and `version` in `mac-mcp/package.json` and
   `mac-mcp/package-lock.json`. To bump a version, change all of them (for the lock file,
   `npm --prefix mac-mcp version <x.y.z> --no-git-tag-version` updates both `mac-mcp` files);
2. refuses a git tree that is not clean unless `--allow-dirty` is given (the zip's
   `commit.txt` then ends in `-dirty`, and it ends with "Checks passed, but this is NOT a
   release: … the git tree is not clean."). Not clean means a tracked file with uncommitted
   changes anywhere, or an untracked file that `.gitignore` does not cover under a release
   input: `VERSION`, `global.json`, `vm-agent/`, `policy/`, `mac-mcp/`, `vm-setup/`, `dev/` or `skills/` (the
   .NET build compiles every `.cs` it finds, so an untracked one would ship in an exe that the
   commit cannot rebuild). The message names the untracked files. Untracked scratch elsewhere,
   such as notes under `docs/`, does not count. `vm-agent/build.sh` checks the tree the same
   way, with the same list;
3. if `pwsh` is installed, checks that the four `.ps1` files parse (syntax only; skipped
   otherwise, with a note);
4. runs the agent tests (`dotnet test vm-agent/EdiabasAgent.Tests`), the MCP server's
   typecheck and tests, the deploy server's tests (`python3 -m unittest dev/test_serve.py`) and
   the dev tools' typecheck and tests;
5. builds `release/EdiabasAgent.zip` and `release/EdiabasAgent.zip.sha256`
   (`vm-agent/build.sh`), one `.skill` file per skill in `skills/dist/` (`skills/install.sh --no-link`,
   which does not touch `~/.claude/skills`) and `mac-mcp/dist` (`npm --prefix mac-mcp run build`);
6. checks that the zip's `version.txt` is the release version, that it holds `commit.txt` and
   that the `.sha256` file matches the zip, then prints the commit, the SHA-256 and the Update
   line, and lists each `skills/dist/*.skill` with its SHA-256. The summary prints the zip's
   version and commit.

It stops at the first failure and never pushes, tags or deploys anything.

To publish: tag `vX.Y.Z` on the commit `release.sh` built and push the tag, then create a
GitHub release from it with the files `release.sh` printed attached (`release/EdiabasAgent.zip`,
`release/EdiabasAgent.zip.sha256` and each `skills/dist/*.skill`) and notes from the README's
[Status](../README.md#status) section. The `.sha256` checks that the download is intact, not who made it.

To run one part by hand:

```sh
(cd vm-agent && dotnet test EdiabasAgent.Tests)
vm-agent/build.sh
(cd mac-mcp && npm test && npm run build)
python3 -m unittest dev/test_serve.py
(cd mac-mcp && npm run test:dev)
```

`serve.py` also prints a **Discovery** line: it runs `vm-setup/discover.ps1`, which only reads,
and uploads its report into `discovery/` (git-ignored). It was used once, for Phase 0
([history/phase-results.md](history/phase-results.md)).

## Working rules

From [PLAN.md section 12](history/PLAN.md#12-working-agreements-for-claude-code), still in force:

- Nothing that talks to the car runs unattended. Claude Code may run only jobs that cannot
  reach a module (`TMODE`/`UTILITY` info jobs, `ediabas_describe` and the `_JOBS` family) and only
  after the owner confirms the cable is not plugged into the car.
- Contracts first: change [api.md](api.md) or [tools.md](tools.md), then the code on both
  sides.
- Skill reference files hold only what a real session returned, committed with the fixtures
  they came from.
