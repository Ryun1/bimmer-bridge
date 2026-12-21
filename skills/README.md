# skills: Claude skills and their evals

| Path | What |
|---|---|
| `bimmer-bridge/` | how to run a diagnostic session with the `ediabas_*` and `bridge_*` tools (and the optional `vm_*` tools of `bimmer-vm-watch`, and the `obd_*` tools of the Bluetooth OBD reader): health check first, short ignition-on time, finding jobs with `ediabas_describe`, what each error means. References hold only names and results confirmed by real sessions, recorded on a 2005 E61 550i: an example for other cars, whose ECUs and jobs differ |
| `bmw-standard-tools/` | helping the user drive INPA, Tool32, NCS Expert and WinKFP by hand in the Windows VM, with their risks; watching mode from screenshots (`bimmer-vm-watch`) |
| `evals/` | eval scenarios, each run with and without the skills at the desk, most against the replay engine with a recording of the owner's (no car recording is committed). They are written around the E61 the bridge was built on (night vision, its battery drain, its INPA loader screen); their status is below |
| `install.sh` | links each skill into `~/.claude/skills/` and builds `skills/dist/<skill>.skill` (a zip) for claude.ai; `scripts/make-skill-files.sh` runs it with `--no-link` and copies the files a release uploads |

```sh
skills/install.sh        # [--dest <dir>] [--no-link] [--no-zip]
```

The skills are guidance; the limits are enforced by the code ([docs/safety.md](../docs/safety.md)).
Their reference files are filled only from real sessions, all on a 2005 E61 550i; on another car the skills tell Claude to
find ECUs and jobs with `ediabas_list_ecus` and `ediabas_describe` instead, and to treat the
E61 data as an example. Keep notes about your own car in your own copy or a git-ignored file,
not in these references. Installing the skills for Claude Code and the desktop app:
[install.md](../docs/install.md#the-skills).

[bmw-e61-skill-addition.md](bmw-e61-skill-addition.md) is not a skill (`install.sh` skips it): an
example section to paste into a car-specific skill of your own, so that it takes over the fault
codes and drive summaries this bridge reads.

## Eval status

Each eval says on its first line how it is run: at the desk, most against a replay build of the
engine with a recording of the owner's ([development.md](../docs/development.md#skills-and-evals)).
No eval has been run in its current form; the earlier runs, of earlier versions against the
replay agent and the fixtures of the time, are recorded in
[evals-2026-11-23.md](../docs/history/evals-2026-11-23.md) and in the phase table of
[CHANGELOG.md](../CHANGELOG.md).

| Eval | Needs | Last run | Result |
|---|---|---|---|
| [01](evals/01-read-night-vision-faults.md) night vision faults | a new recording of a night-vision read (the 2026-11-23 one was the VM agent's and went with it) | 2026-11-23, an earlier version | failed with and without the skills; not run in its current form |
| [02](evals/02-night-vision-inpa-open.md) INPA open | `bimmer-vm-watch`, INPA open in the VM, a recording with the cable passed to the VM (may need the real engine instead) | 2026-11-21, an earlier version (it expected `cable_in_use` from INPA in the VM) | passed with the skills; not run in its current form |
| [03](evals/03-clear-faults.md) clear faults | `bimmer-vm-watch` registered; case 01's recording | 2026-11-23, an earlier version | passed with the skills, failed without; not run in its current form |
| [04](evals/04-job-needs-review.md) job needs review | a recording made at the desk (cable plugged in, not in the car) | 2026-11-22, an earlier version | passed 3 of 3 with the skills, failed 3 of 3 without; not run in its current form |
| [05](evals/05-code-mirrors.md) code the mirrors | any recording; no tool call | 2026-11-21, an earlier version | passed with the skills; not run in its current form |
| [06](evals/06-battery-drain.md) battery drain | a new recording of a battery session with `ediabas_drain_read` | 2026-11-23, an earlier version (before `ediabas_drain_read`) | failed with and without the skills; not run in its current form |
| [07](evals/07-inpa-screenshot.md) INPA screenshot | `bimmer-vm-watch`, the VM running with INPA's loader menu open | 2026-11-21, an earlier version | passed with the skills, but the run without them was not shown to do worse; not run in its current form |
| [08](evals/08-agent-unreachable.md) engine missing or cable absent | no recording: a missing engine, or no cable | 2026-11-21, an earlier version (the VM agent unreachable) | passed with the skills, but the run without them was not shown to do worse; not run in its current form |
| [09](evals/09-full-fault-sweep.md) read every module | a recording of a whole-car sweep | not run yet | |
| [10](evals/10-car-log-fuse.md) car log, fuse pulled | no recording | not run yet | |
| [11](evals/11-obd-reader-absent.md) log a drive, reader absent | no recording; `obdReader` naming a reader that cannot be reached | not run yet | |

[PLAN.md](../docs/history/PLAN.md) asks that each eval fails or does worse without the skills.
