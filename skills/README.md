# skills: Claude skills and their evals

| Path | What |
|---|---|
| `bimmer-bridge/` | how to run a diagnostic session with the `ediabas_*` and `bridge_*` tools (and the optional `vm_*` tools of `bimmer-vm-watch`, and the `obd_*` tools of the Bluetooth OBD reader): health check first, short ignition-on time, finding jobs with `ediabas_describe`, what each error means. References hold only names and results confirmed by real sessions, recorded on a 2005 E61 550i: an example for other cars, whose ECUs and jobs differ |
| `bmw-standard-tools/` | helping the user drive INPA, Tool32, NCS Expert and WinKFP by hand in the Windows VM, with their risks; watching mode from screenshots (`bimmer-vm-watch`) |
| `evals/` | eight eval scenarios, run with and without the skills against the replay engine with a recording of the owner's (no car recording is committed). They are written around the E61 the bridge was built on (night vision, its battery drain, its INPA loader screen) |
| `install.sh` | links each skill into `~/.claude/skills/` and builds `skills/dist/<skill>.skill` (a zip) for claude.ai; `scripts/make-skill-files.sh` runs it with `--no-link` and copies the files a release uploads |

```sh
skills/install.sh        # [--dest <dir>] [--no-link] [--no-zip]
```

The skills are guidance; the limits are enforced by the code ([docs/safety.md](../docs/safety.md)).
Their reference files are filled only from real sessions, all on a 2005 E61 550i; on another car the skills tell Claude to
find ECUs and jobs with `ediabas_list_ecus` and `ediabas_describe` instead, and to treat the
E61 data as an example. Keep notes about your own car in your own copy or a git-ignored file,
not in these references. Evals 02, 05, 07 and 08 passed with the skills against the replay agent of the time
(2026-11-21; the replay agent and its fixtures were removed after release 0.15.0). Those passes
were for the earlier versions of the evals: 02 then expected `cable_in_use` from INPA in the VM,
and 08 was the VM agent unreachable; both scenarios have changed since and have not been run.
[PLAN.md](../docs/history/PLAN.md) also asks that each fails or does worse without the skills; for 07 and 08
that was not shown, so their acceptance is not met. Each eval now says on its first line how it
is run: against a replay build of the engine with a recording of the owner's, at the desk
([development.md](../docs/development.md#skills-and-evals)); no car recording is committed, so none has been run that way yet. Evals 02, 03 and 07 also need
`bimmer-vm-watch` registered. Installing the skills for Claude Code and the desktop app:
[install.md](../docs/install.md#the-skills).
[bmw-e61-skill-addition.md](bmw-e61-skill-addition.md) is optional: an example
section to paste into a car-specific skill of your own (it was written for a `bmw-e61` skill),
so that it hands over to this bridge.
