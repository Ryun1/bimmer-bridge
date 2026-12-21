import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, linkSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  BRIDGE_LOG_MAX,
  BRIDGE_LOG_TAIL,
  globMatches,
  listBridgeLogs,
  logRange,
  readBridgeLog,
  ROOT_FILES,
  type LogRoots,
} from "../src/bridgeLogs.js";
import { BridgeError } from "../src/errors.js";

// Every file's content here is made up.
let dir: string;
let state: string;
let trace: string;
let record: string;
let roots: LogRoots;

/** A file whose modified time is `n` seconds after a fixed made-up moment. */
function touch(folder: string, name: string, n: number, text = `made-up ${name}\n`): string {
  const p = join(folder, name);
  writeFileSync(p, text);
  const t = new Date(Date.UTC(2026, 11, 1, 10, 0, n));
  utimesSync(p, t, t);
  return p;
}

beforeEach(() => {
  // mkdtemp under tmpdir(): on macOS that is reached through a link (/var -> /private/var), on Linux it is not.
  dir = mkdtempSync(join(tmpdir(), "bridge-logs-"));
  state = join(dir, "state");
  trace = join(dir, "trace");
  record = join(dir, "record");
  for (const d of [state, trace, record]) mkdirSync(d);
  roots = { stateDir: state, traceDir: trace, recordDir: record };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const refused = (f: () => unknown, re: RegExp): void => {
  let caught: unknown;
  try {
    f();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(BridgeError);
  expect((caught as BridgeError).code).toBe("invalid_arguments");
  expect((caught as BridgeError).message).toMatch(re);
};

describe("listBridgeLogs", () => {
  it("lists only the engine's files, directly in the three folders, newest first", () => {
    touch(state, "audit.log", 1); touch(state, "config.json", 2); touch(trace, "ifh.trc", 3);
    touch(record, "kline-20261201T100000Z-42.jsonl", 4); mkdirSync(join(record, "old")); touch(join(record, "old"), "kline-1-1.jsonl", 5);
    const l = listBridgeLogs(roots);
    expect(l.roots).toEqual([{ index: 0, path: state, exists: true }, { index: 1, path: trace, exists: true }, { index: 2, path: record, exists: true }]);
    expect(l.files.map((f) => basename(f.path))).toEqual(["kline-20261201T100000Z-42.jsonl", "ifh.trc", "audit.log"]);
    expect(l.files.map((f) => f.root)).toEqual([2, 1, 0]);
    expect(l.files[2]).toEqual({ path: join(state, "audit.log"), root: 0, sizeBytes: "made-up audit.log\n".length, modifiedAt: "2026-12-01T10:00:01Z" });
    expect(l.truncated).toBe(false);
  });

  it("a folder the engine does not have is listed as absent", () => {
    expect(listBridgeLogs({ stateDir: state, traceDir: null, recordDir: "/nonexistent" }).roots.map((r) => r.exists)).toEqual([true, false, false]);
  });

  it("a null folder is listed with an empty path; the other folders are still served", () => {
    touch(state, "audit.log", 1);
    const l = listBridgeLogs({ stateDir: null, traceDir: trace, recordDir: null });
    expect(l.roots).toEqual([{ index: 0, path: "", exists: false }, { index: 1, path: trace, exists: true }, { index: 2, path: "", exists: false }]);
    touch(trace, "a.trc", 1);
    expect(listBridgeLogs({ stateDir: null, traceDir: trace, recordDir: null }).files.map((f) => basename(f.path))).toEqual(["a.trc"]);
  });

  it.each([
    ["relative", "trace"],
    ["relative with ..", "rec/../rec"],
    ["relative with ./ and a trailing slash", "./record/"],
    ["under ~", "~/t"],
    ["absolute with a .. segment", "/tmp/../tmp"],
    ["absolute with a . segment", "/tmp/./x"],
    ["empty", ""],
    ["a NUL byte", "/tmp\u0000x"],
  ])("a folder reported %s is absent and nothing is read from it", (_n, folder) => {
    const l = listBridgeLogs({ stateDir: state, traceDir: folder, recordDir: null });
    expect(l.roots[1]).toEqual({ index: 1, path: folder, exists: false });
    expect(l.files).toEqual([]);
  });

  it("does not list a link, a folder or a FIFO that has a log file's name, or a file with two hard links", () => {
    touch(state, "audit.log", 1);
    symlinkSync(join(state, "audit.log"), join(trace, "x.trc"));
    mkdirSync(join(trace, "dir.trc"));
    mkfifoOrSkip(join(trace, "pipe.trc"));
    touch(record, "kline-1-1.jsonl", 2);
    linkSync(join(record, "kline-1-1.jsonl"), join(record, "kline-2-2.jsonl"));
    expect(listBridgeLogs(roots).files.map((f) => f.path)).toEqual([join(state, "audit.log")]);
  });

  it("filters by root, glob (case-insensitive, * and ?), since and limit", () => {
    touch(state, "audit.log", 1); touch(state, "latch.json", 2); touch(state, "variants.json", 3);
    touch(trace, "IFH.TRC", 4); touch(trace, "api.trc", 5);
    touch(record, "kline-1-1.jsonl", 6);
    const names = (q: Parameters<typeof listBridgeLogs>[1]): string[] => listBridgeLogs(roots, q).files.map((f) => basename(f.path));
    expect(names({ root: 1 })).toEqual(["api.trc", "IFH.TRC"]);
    expect(names({ glob: "ifh.*" })).toEqual(["IFH.TRC"]);
    expect(names({ glob: "?pi.trc" })).toEqual(["api.trc"]);
    expect(names({ glob: "a.i.trc" })).toEqual([]); // a dot is a dot, not any character
    expect(names({ since: "2026-12-01T10:00:05Z" })).toEqual(["kline-1-1.jsonl", "api.trc"]);
    const l = listBridgeLogs(roots, { limit: 2 });
    expect(l.files.map((f) => basename(f.path))).toEqual(["kline-1-1.jsonl", "api.trc"]);
    expect(l.truncated).toBe(true);
    expect(listBridgeLogs(roots).files).toHaveLength(6);
  });

  it("lists at most 50 by default", () => {
    for (let i = 0; i < 55; i++) touch(trace, `t${i}.trc`, i);
    const l = listBridgeLogs(roots);
    expect(l.files).toHaveLength(50);
    expect(l.truncated).toBe(true);
  });

  it.each([
    ["a root that is not 0, 1 or 2", { root: 3 }, /root/],
    ["a fractional root", { root: 0.5 }, /root/],
    ["limit 0", { limit: 0 }, /limit/],
    ["limit 201", { limit: 201 }, /limit/],
    ["an empty glob", { glob: "" }, /glob/],
    ["a glob over 200 characters", { glob: "*".repeat(201) }, /glob/],
    ["a since that is not a time", { since: "yesterday" }, /since/],
    ["a since that Date.parse takes but is not ISO 8601", { since: "Dec 1 2026" }, /since/],
    ["a since that is only a year", { since: "2026" }, /since/],
  ])("refuses %s", (_n, q, re) => {
    refused(() => listBridgeLogs(roots, q), re);
  });
});

describe("readBridgeLog", () => {
  beforeEach(() => {
    touch(state, "audit.log", 1); touch(state, "config.json", 2);
    mkdirSync(join(record, "old")); touch(join(record, "old"), "kline-1-1.jsonl", 3);
  });

  it.each([
    ["a path outside the folders", () => "/etc/hosts"],
    ["a subfolder's file", () => join(record, "old", "kline-1-1.jsonl")],
    ["a .. segment", () => `${state}/../state/audit.log`], // not join(): it would fold the .. away
    ["a . segment", () => `${state}/./audit.log`],
    ["another file name", () => join(state, "config.json")],
    ["a relative path", () => "audit.log"],
    ["an empty path", () => ""],
    ["a NUL byte", () => `${state}/audit.log\u0000.trc`],
    ["a file name of another folder", () => join(trace, "audit.log")],
    ["a path through a link to the folder", () => {
      symlinkSync(state, join(dir, "state2"));
      return join(dir, "state2", "audit.log");
    }],
    ["a path through a link inside the folder back to it", () => {
      symlinkSync(".", join(state, "self"));
      return join(state, "self", "audit.log");
    }],
    ["a path through a link out of the folder", () => {
      mkdirSync(join(dir, "elsewhere")); touch(join(dir, "elsewhere"), "audit.log", 1);
      symlinkSync(join(dir, "elsewhere"), join(state, "out"));
      return join(state, "out", "audit.log");
    }],
    ["a path over 1024 characters", () => `${state}/${"a".repeat(1100)}.trc`],
  ])("refuses %s", (_n, p) => {
    refused(() => readBridgeLog(roots, { path: p() }), /is not one of the engine's log files/);
  });

  it("refuses a link, whatever it points at, and does not list it", () => {
    symlinkSync(join(state, "audit.log"), join(trace, "x.trc"));
    refused(() => readBridgeLog(roots, { path: join(trace, "x.trc") }), /is a link/);
    expect(listBridgeLogs(roots).files.map((f) => f.path)).not.toContain(join(trace, "x.trc"));
  });

  it("refuses a link out of the folder that has a log file's name", () => {
    symlinkSync("/etc/hosts", join(trace, "hosts.trc"));
    refused(() => readBridgeLog(roots, { path: join(trace, "hosts.trc") }), /is a link/);
  });

  it("a folder that is itself a link grants nothing", () => {
    symlinkSync(state, join(dir, "state2"));
    const r = { ...roots, stateDir: join(dir, "state2") };
    expect(listBridgeLogs(r).roots[0]).toEqual({ index: 0, path: join(dir, "state2"), exists: false });
    expect(listBridgeLogs(r).files).toEqual([]);
    refused(() => readBridgeLog(r, { path: join(dir, "state2", "audit.log") }), /is not one of the engine's log files/);
    refused(() => readBridgeLog(r, { path: join(state, "audit.log") }), /is not one of the engine's log files/);
    // With a trailing slash lstat would follow the link: the folder is still a link.
    expect(listBridgeLogs({ ...roots, stateDir: `${join(dir, "state2")}/` }).roots[0]!.exists).toBe(false);
  });

  it("a relative or ~ folder grants nothing, even for an absolute path that names it", () => {
    const r: LogRoots = { stateDir: "state", traceDir: "~/trace", recordDir: "./record/" };
    refused(() => readBridgeLog(r, { path: join(state, "audit.log") }), /is not one of the engine's log files/);
    refused(() => readBridgeLog(r, { path: join(process.cwd(), "state", "audit.log") }), /is not one of the engine's log files/);
  });

  it("refuses a folder, a FIFO and a file with two hard links that have a log file's name", () => {
    mkdirSync(join(trace, "dir.trc"));
    refused(() => readBridgeLog(roots, { path: join(trace, "dir.trc") }), /is not a regular file/);
    if (mkfifoOrSkip(join(trace, "pipe.trc"))) refused(() => readBridgeLog(roots, { path: join(trace, "pipe.trc") }), /is not a regular file/);
    touch(record, "kline-1-1.jsonl", 2);
    linkSync(join(record, "kline-1-1.jsonl"), join(record, "kline-2-2.jsonl"));
    refused(() => readBridgeLog(roots, { path: join(record, "kline-1-1.jsonl") }), /more than one/);
  });

  it("a missing file of an allowed name is refused as missing", () => {
    refused(() => readBridgeLog(roots, { path: join(trace, "nothing.trc") }), /does not exist/);
  });

  it("an honest file is served under a doubled or trailing slash, in the folder or in the path", () => {
    writeFileSync(join(trace, "ifh.trc"), "made-up trace\n");
    const doubled: LogRoots = { ...roots, traceDir: `${dir}//trace/` };
    const l = listBridgeLogs(doubled, { root: 1 });
    expect(l.roots[1]).toEqual({ index: 1, path: `${dir}//trace/`, exists: true });
    expect(l.files.map((f) => f.path)).toEqual([join(trace, "ifh.trc")]);
    for (const p of [join(trace, "ifh.trc"), `${dir}//trace//ifh.trc`, `${dir}/trace///ifh.trc`]) {
      expect(readBridgeLog(doubled, { path: p }).text).toBe("made-up trace\n");
      expect(readBridgeLog(roots, { path: p }).text).toBe("made-up trace\n");
    }
  });

  it("refuses a slash after the file name, whatever the folder's spelling", () => {
    writeFileSync(join(trace, "ifh.trc"), "made-up trace\n");
    writeFileSync(join(state, "audit.log"), "made-up audit\n");
    const doubled: LogRoots = { ...roots, traceDir: `${dir}//trace/` };
    for (const r of [roots, doubled]) {
      for (const p of [`${join(trace, "ifh.trc")}/`, `${dir}//trace//ifh.trc//`, `${join(realpathSync(trace), "ifh.trc")}/`, `${join(state, "audit.log")}/`]) {
        refused(() => readBridgeLog(r, { path: p }), /is not one of the engine's log files/);
      }
    }
  });

  it("serves a file named by the folder's real path (macOS: /private/var for /var)", () => {
    writeFileSync(join(trace, "ifh.trc"), "made-up trace\n");
    const real = join(realpathSync(trace), "ifh.trc");
    expect(readBridgeLog(roots, { path: real }).text).toBe("made-up trace\n");
    expect(readBridgeLog(roots, { path: real }).root).toBe(1);
  });

  it("both spellings a root can be listed under round-trip: what the list gives, the read serves", () => {
    writeFileSync(join(trace, "ifh.trc"), "made-up trace\n");
    // mkdtemp under tmpdir(): on macOS reached through a link (/var -> /private/var), so the two differ there.
    for (const r of [roots, { ...roots, traceDir: realpathSync(trace) }, { ...roots, traceDir: `${trace}//` }]) {
      const listed = listBridgeLogs(r, { root: 1 }).files.map((f) => f.path);
      expect(listed).toHaveLength(1);
      expect(readBridgeLog(r, { path: listed[0]! }).text).toBe("made-up trace\n");
      expect(readBridgeLog(r, { path: listed[0]! }).path).toBe(listed[0]);
    }
  });

  it("an alias of a root that the list never gives is refused (/var/... for a root reported as /private/var/...)", () => {
    writeFileSync(join(trace, "ifh.trc"), "made-up trace\n");
    const real = realpathSync(trace);
    const r = { ...roots, traceDir: real };
    // A link of our own to the root's parent stands in for /var on Linux, where tmpdir() has none.
    symlinkSync(dir, join(dir, "..", `${basename(dir)}-alias`));
    try {
      refused(() => readBridgeLog(r, { path: join(`${dir}-alias`, "trace", "ifh.trc") }), /is not one of the engine's log files/);
      if (real !== trace) refused(() => readBridgeLog(r, { path: join(trace, "ifh.trc") }), /is not one of the engine's log files/);
    } finally {
      rmSync(`${dir}-alias`);
    }
  });

  it("reads the last 16384 bytes by default and never more than 65536", () => {
    writeFileSync(join(trace, "ifh.trc"), "a".repeat(100_000));
    expect(readBridgeLog(roots, { path: join(trace, "ifh.trc") })).toMatchObject({ offset: 100_000 - 16_384, length: 16_384, truncated: true });
    expect(readBridgeLog(roots, { path: join(trace, "ifh.trc"), offset: 0, length: 90_000 })).toMatchObject({ offset: 0, length: 65_536, truncated: true });
    expect(readBridgeLog(roots, { path: join(trace, "ifh.trc"), tailBytes: 90_000 })).toMatchObject({ offset: 100_000 - 65_536, length: 65_536, truncated: true });
    expect(BRIDGE_LOG_TAIL).toBe(16_384);
    expect(BRIDGE_LOG_MAX).toBe(65_536);
  });

  it("returns the whole of a short file, a range, and past the end nothing", () => {
    const p = touch(state, "latch.json", 7, "0123456789");
    expect(readBridgeLog(roots, { path: p })).toEqual({
      path: p, sizeBytes: 10, modifiedAt: "2026-12-01T10:00:07Z", offset: 0, length: 10, encoding: "utf-8", truncated: false, grep: null, text: "0123456789", root: 0,
    });
    expect(readBridgeLog(roots, { path: p, offset: 2, length: 3 })).toMatchObject({ offset: 2, length: 3, truncated: true, text: "234" });
    expect(readBridgeLog(roots, { path: p, offset: 7, length: 3 })).toMatchObject({ offset: 7, length: 3, truncated: false, text: "789" });
    expect(readBridgeLog(roots, { path: p, offset: 50, length: 3 })).toMatchObject({ offset: 10, length: 0, truncated: false, text: "" });
  });

  it("decodes as UTF-8, replacing what is not", () => {
    const p = join(trace, "bin.trc");
    writeFileSync(p, Buffer.from([0x61, 0xff, 0x62, 0xc3, 0xa9]));
    expect(readBridgeLog(roots, { path: p }).text).toBe("a�bé");
  });

  it("grep is a plain substring per line", () => {
    writeFileSync(join(state, "audit.log"), "one a.c\ntwo abc\nthree A.C\n");
    const r = readBridgeLog(roots, { path: join(state, "audit.log"), grep: "a.c" });
    expect(r.text).toBe("one a.c\nthree A.C");
    expect(r.grep).toEqual({ pattern: "a.c", matchedLines: 2 });
  });

  it.each([
    ["tailBytes with offset and length", { tailBytes: 10, offset: 0, length: 10 }, /either tailBytes, or offset and length/],
    ["offset without length", { offset: 0 }, /go together/],
    ["length without offset", { length: 5 }, /go together/],
    ["a negative offset", { offset: -1, length: 5 }, /offset/],
    ["a zero length", { offset: 0, length: 0 }, /length/],
    ["a fractional tailBytes", { tailBytes: 1.5 }, /tailBytes/],
    ["an empty grep", { grep: "" }, /grep/],
    ["a grep over 200 characters", { grep: "x".repeat(201) }, /grep/],
  ])("refuses %s", (_n, q, re) => {
    refused(() => readBridgeLog(roots, { path: join(state, "audit.log"), ...q }), re);
  });
});

describe("globMatches", () => {
  it.each([
    ["", "", true],
    ["", "a.trc", false],
    ["*", "", true],
    ["*", "a.trc", true],
    ["?", "", false],
    ["?", "a", true],
    ["?", "ab", false],
    ["*.trc", "IFH.TRC", true],
    ["ifh.*", "ifh.trc", true],
    ["i?h.trc", "ifh.trc", true],
    ["a.c", "abc", false], // a dot is a dot
    ["a.c", "a.c", true],
    ["[a].trc", "a.trc", false], // brackets, +, ( ) ^ $ | \\ are themselves
    ["[a].trc", "[a].trc", true],
    ["a+(b)|^$\\.trc", "a+(b)|^$\\.trc", true],
    ["a+.trc", "aa.trc", false],
    ["kline-*-42.jsonl", "kline-20261201T100000Z-42.jsonl", true],
    ["*-43.jsonl", "kline-20261201T100000Z-42.jsonl", false],
    ["ifh.trc.long", "ifh.trc", false], // a glob longer than the name
    ["**a**", "xxaxx", true],
    ["*?", "", false],
  ])("%j against %j is %s", (glob, name, want) => {
    expect(globMatches(glob, name)).toBe(want);
  });

  // A regex built from these backtracks for seconds to minutes. Counted in steps, not wall-clock time.
  it.each([
    ["*?".repeat(12) + "x", "kline-20261201T100000Z-42.jsonl"],
    ["*?".repeat(100) + "x", "kline-20261201T100000Z-42.jsonl"],
    ["*a".repeat(8) + "b", "a".repeat(40)],
    ["*a".repeat(100), "a".repeat(199) + "b"],
    ["?*".repeat(100), "x".repeat(150)],
  ])("hostile glob %# takes at most (name + 1) x (glob + 1) steps", (glob, name) => {
    const count = { steps: 0 };
    globMatches(glob, name, count);
    expect(count.steps).toBeGreaterThan(0);
    expect(count.steps).toBeLessThanOrEqual((name.length + 1) * (glob.length + 1));
  });

  it("listBridgeLogs with a hostile glob over many long names finishes and matches nothing", () => {
    for (let i = 0; i < 50; i++) touch(trace, `${"a".repeat(40)}${i}.trc`, i);
    const l = listBridgeLogs(roots, { glob: "*a".repeat(100) });
    expect(l.files).toEqual([]);
    expect(listBridgeLogs(roots, { glob: "*a*0.TRC" }).files.map((f) => basename(f.path)).sort()).toEqual(
      [`${"a".repeat(40)}0.trc`, `${"a".repeat(40)}10.trc`, `${"a".repeat(40)}20.trc`, `${"a".repeat(40)}30.trc`, `${"a".repeat(40)}40.trc`],
    );
  });
});

describe("logRange: the range rule vm_logs_read shares", () => {
  it("defaults to the tail, keeps a range, refuses a mix", () => {
    expect(logRange({})).toEqual({ tailBytes: BRIDGE_LOG_TAIL });
    expect(logRange({ tailBytes: 5 })).toEqual({ tailBytes: 5 });
    expect(logRange({ offset: 0, length: 5 })).toEqual({ offset: 0, length: 5 });
    refused(() => logRange({ tailBytes: 5, offset: 0, length: 5 }), /not both/);
    refused(() => logRange({ offset: 3 }), /offset and length go together/);
  });
});

describe("readBridgeLog's root: which folder a read came from (the VIN note's only input)", () => {
  it("0 for the state folder, 1 for the trace folder, 2 for the record folder", () => {
    const paths = [touch(state, "audit.log", 1), touch(trace, "ifh.trc", 2), touch(record, "kline-1-1.jsonl", 3)];
    expect(paths.map((p) => readBridgeLog(roots, { path: p }).root)).toEqual([0, 1, 2]);
  });

  it("one folder reported as all three: each name gets its own folder's index", () => {
    const one: LogRoots = { stateDir: trace, traceDir: trace, recordDir: trace };
    const paths = [touch(trace, "audit.log", 1), touch(trace, "ifh.trc", 2), touch(trace, "kline-1-1.jsonl", 3)];
    expect(paths.map((p) => readBridgeLog(one, { path: p }).root)).toEqual([0, 1, 2]);
  });

  it("a path that is not one of the engine's files gives no root: it is refused", () => {
    touch(trace, "audit.log", 1);
    refused(() => readBridgeLog(roots, { path: "/etc/hosts" }), /is not one of the engine's log files/);
    refused(() => readBridgeLog(roots, { path: join(trace, "audit.log") }), /is not one of the engine's log files/);
  });
});

describe("the module is read-only and never places a folder itself", () => {
  const src = readFileSync(new URL("../src/bridgeLogs.ts", import.meta.url), "utf8");
  it.each([
    "writeFile", "appendFile", "writeSync", "write(", "unlink", "rename", "rmSync", "rmdir", "mkdir", "copyFile", "truncateSync", "ftruncate", "chmod", "chown",
    "symlink", "utimes", "O_WRONLY", "O_RDWR", "O_CREAT", "O_APPEND", "O_TRUNC", "cwd(", "homedir", "resolve(", "createWriteStream",
  ])("bridgeLogs.ts does not contain %s", (word) => {
    expect(src).not.toContain(word);
  });

  it("opens files only with O_RDONLY | O_NOFOLLOW (and O_NONBLOCK)", () => {
    const opens = src.match(/openSync\([^)]*\)/g) ?? [];
    expect(opens.length).toBe(1);
    expect(opens[0]).toMatch(/O_RDONLY/);
    expect(opens[0]).toMatch(/O_NOFOLLOW/);
  });
});

describe("ROOT_FILES", () => {
  it("names the state, trace and record files", () => {
    expect(["audit.log", "variants.json", "latch.json", "config.json"].map((n) => ROOT_FILES[0]!.test(n))).toEqual([true, true, true, false]);
    expect(["IFH.TRC", "a_b-c.trc", ".trc", "a b.trc", "a.trc.bak"].map((n) => ROOT_FILES[1]!.test(n))).toEqual([true, true, false, false, false]);
    expect(["kline-20261201T100000Z-42.jsonl", "kline-.jsonl", "kline-1.json"].map((n) => ROOT_FILES[2]!.test(n))).toEqual([true, false, false]);
  });
});

/** mkfifo is POSIX; Node has no call for it, so use the system's. Returns false if it could not. */
function mkfifoOrSkip(p: string): boolean {
  try {
    execFileSync("mkfifo", [p]);
    return true;
  } catch {
    return false;
  }
}
