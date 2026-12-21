# Notices

## This project

bimmer-bridge is licensed under the GNU General Public License, version 3 only (GPL-3.0-only):
see [LICENSE](LICENSE).

## EdiabasLib

The Zig engine's interpreter (`ediabasd/src/interp/`) and its link to the cable for BMW-FAST and
KWP2000\* (`ediabasd/src/link/`) are ported from [EdiabasLib](https://github.com/uholeschak/ediabaslib)
(mostly its `EdiabasNet.cs`, `EdOperations.cs` and `EdInterfaceObd.cs`), at the commit this
repository pins as the submodule `third_party/ediabaslib`
(`5e9efc5322eb01ac9703cf1fcafd0b2c37571ca0`), and from this repository's .NET reference engine
(`reference/engine/`), which runs EdiabasLib. Their comments name, part by part, the source file and function
each part follows, most of them with its line. EdiabasLib is licensed under the GNU General Public
License, version 3 (its `license.md`).

The golden files under `policy/cases/golden/`, which the engine's tests read, are what the .NET reference
engine gives on EdiabasLib's own test SGBDs, on SGBDs this repository assembles
(`ediabasd/src/testing/fixtures.zig`) and on hand-written cases; two of them,
`health-folders.json` and `mac-latch.json`, are written by hand. `policy/cases/golden/README.md` says where
each file comes from.

## BMW

No BMW software, SGBD file or header file is in this repository's tracked files or in a release,
and none is needed to build it. The names BMW, EDIABAS and INPA are their owners'.

## Node packages

The MCP server's two runtime packages are `@modelcontextprotocol/sdk` and `zod`, both under the MIT
licence. An installed tree (a release tarball, or a Homebrew install) carries them and the packages
they depend on in `libexec/bimmer-bridge/mac-mcp/node_modules/`, each under its own licence, with
its licence file: 95 package folders with `mac-mcp/package-lock.json` as it was when this file was
written. By the `license` field of each package's own `package.json`:

| Licence | Packages |
|---|---|
| MIT | 85 |
| ISC | 7 |
| BSD-3-Clause | 2 |
| BSD-2-Clause | 1 |
