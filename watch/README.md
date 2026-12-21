# watch: the optional watch side

Watching mode (Claude reads a screenshot of a BMW tool in the Windows VM while the user presses
the keys) and the VM's trace files. The watch side is optional: the bridge does not need it, and
it is not part of a release (the source archive and the installed bridge leave it out). It reads
no car and runs no EDIABAS job.

| Folder | What |
|---|---|
| [`server/`](server/README.md) | `bimmer-vm-watch`, the second MCP server: the five `vm_*` tools |
| [`agent/`](agent/README.md) | the watch agent in the VM that the server asks, over six read-only HTTP paths ([api.md](agent/api.md)) |
| [`vm-scripts/`](vm-scripts/README.md) | the PowerShell scripts that discover, install, update and uninstall the agent in the VM |
| [`deploy/`](deploy/serve.py) | `serve.py`, the Mac-side deploy server that hands the scripts and the agent's zip to the VM ([deploy.md](agent/deploy.md)), and its tests |
