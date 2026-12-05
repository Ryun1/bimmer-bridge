// readBridgeLog's checks on the open handle, for what changes between its lstat and its open.
// Those races cannot be staged on a real disk in a test, so node:fs's openSync and fstatSync are
// wrapped here; every other call is the real one. Every file's content is made up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as realFs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, openSync: vi.fn(fs.openSync), fstatSync: vi.fn(fs.fstatSync), closeSync: vi.fn(fs.closeSync) };
});

const { readBridgeLog } = await import("../src/bridgeLogs.js");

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
