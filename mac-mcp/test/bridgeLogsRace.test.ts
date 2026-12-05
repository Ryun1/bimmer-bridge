// What bridgeLogs.ts asks of node:fs. Its checks on the open handle, for what changes between its
// lstat and its open (races that cannot be staged on a real disk), and that it makes no disk call
// on folder text the caller names. The fs calls it uses are wrapped here; each still does the real
// thing unless a test says otherwise. Every file's content is made up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as realFs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const realpathSync = Object.assign(vi.fn(fs.realpathSync), { native: vi.fn(fs.realpathSync.native) });
  return {
    ...fs,
    openSync: vi.fn(fs.openSync),
    fstatSync: vi.fn(fs.fstatSync),
    closeSync: vi.fn(fs.closeSync),
    lstatSync: vi.fn(fs.lstatSync),
    statSync: vi.fn(fs.statSync),
    readdirSync: vi.fn(fs.readdirSync),
    realpathSync,
  };
});

const { holdsCarBytes, readBridgeLog } = await import("../src/bridgeLogs.js");

let dir: string;
let trace: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-logs-race-"));
  trace = join(dir, "trace");
  mkdirSync(trace);
  writeFileSync(join(trace, "ifh.trc"), "made-up trace\n");
  writeFileSync(join(trace, "other.trc"), "made-up other\n");
});

afterEach(() => {
  vi.mocked(realFs.openSync).mockReset();
  vi.mocked(realFs.fstatSync).mockReset();
  rmSync(dir, { recursive: true, force: true });
});

const roots = () => ({ stateDir: null, traceDir: trace, recordDir: null });

describe("readBridgeLog: the open handle", () => {
  it("a link swapped in after the check is refused at open (ELOOP), and nothing is read", () => {
    vi.mocked(realFs.openSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("too many levels of symbolic links"), { code: "ELOOP" });
    });
    expect(() => readBridgeLog(roots(), { path: join(trace, "ifh.trc") })).toThrow(/is a link/);
    expect(vi.mocked(realFs.fstatSync)).not.toHaveBeenCalled();
  });

  it("a file gone after the check is refused as missing", () => {
    vi.mocked(realFs.openSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    });
    expect(() => readBridgeLog(roots(), { path: join(trace, "ifh.trc") })).toThrow(/does not exist/);
  });

  it("another file swapped in after the check (other device and inode) is refused, and the handle is closed", () => {
    const fs = vi.mocked(realFs);
    const otherStats = realFs.lstatSync(join(trace, "other.trc"));
    fs.fstatSync.mockImplementationOnce(() => otherStats);
    expect(() => readBridgeLog(roots(), { path: join(trace, "ifh.trc") })).toThrow(/changed while it was being opened/);
    expect(fs.closeSync).toHaveBeenCalled();
  });
});

describe("no disk call on folder text the caller names", () => {
  /** Every path bridgeLogs.ts handed to a path-taking fs call. */
  function pathsAsked(): string[] {
    const fs = vi.mocked(realFs);
    const spies: { mock: { calls: unknown[][] } }[] = [fs.lstatSync, fs.statSync, fs.readdirSync, fs.openSync, fs.realpathSync, vi.mocked(realFs.realpathSync.native)];
    return spies.flatMap((f) => f.mock.calls.map((c) => String(c[0])));
  }

  beforeEach(() => {
    for (const f of [realFs.lstatSync, realFs.statSync, realFs.readdirSync, realFs.openSync, realFs.realpathSync, realFs.realpathSync.native]) vi.mocked(f).mockClear();
  });

  it.each(["/Volumes/x/ifh.trc", "/net/host/ifh.trc", "/Volumes/x//trace/ifh.trc"])("%s is refused without touching it", (p) => {
    expect(() => readBridgeLog(roots(), { path: p })).toThrow(/is not one of the engine's log files/);
    expect(holdsCarBytes(roots(), p)).toBe(false);
    const asked = pathsAsked();
    expect(asked.length).toBeGreaterThan(0); // the roots were looked at
    for (const a of asked) expect(a.startsWith("/Volumes") || a.startsWith("/net")).toBe(false);
    expect(asked.every((a) => a.startsWith(trace) || a.startsWith(realFs.realpathSync.native(trace)))).toBe(true);
  });

  it("an honest read looks only at the root and the file in the root's real folder", () => {
    const real = realFs.realpathSync.native(trace);
    vi.mocked(realFs.realpathSync.native).mockClear();
    readBridgeLog(roots(), { path: `${trace}//ifh.trc` });
    expect(pathsAsked().filter((a) => a !== trace && a !== real && a !== join(real, "ifh.trc"))).toEqual([]);
  });
});
