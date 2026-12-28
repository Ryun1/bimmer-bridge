import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { countSgbd, defaultStateDir, ecuSubfolder, typedPath } from "../../src/setup/folders.js";

let d = "";
beforeEach(() => {
  d = mkdtempSync(join(tmpdir(), "setup-folders-"));
});
afterEach(() => rmSync(d, { recursive: true, force: true }));

describe("typedPath: a path as a person types it, drags it into the terminal or passes it", () => {
  it.each([
    ["a dragged folder: escaped, with a space at its end", "/a/My\\ Ecu ", "/a/My Ecu"],
    ["single quotes", "'/a/My Ecu'", "/a/My Ecu"],
    ["double quotes, and a space after them", '"/a/My Ecu" ', "/a/My Ecu"],
    ["a space that is not escaped", "/a/My Ecu", "/a/My Ecu"],
    ["a backslash inside quotes is kept", "'/a/x\\y'", "/a/x\\y"],
    ["~/ and a slash at the end", "~/Ecu/", "/h/Ecu"],
    ["~ alone", "~", "/h"],
    ["a relative path", "Ecu", "/w/Ecu"],
  ])("%s", (_what, typed, path) => expect(typedPath(typed, "/h", "/w")).toBe(path));
});

describe("countSgbd", () => {
  it("counts .prg and .grp files directly in the folder, in any letter case", () => {
    for (const f of ["A.prg", "b.GRP", "c.txt"]) writeFileSync(join(d, f), "");
    mkdirSync(join(d, "x.prg"));
    expect(countSgbd(d)).toBe(2);
  });
  it("is null for a folder that is not there, and for a file", () => {
    writeFileSync(join(d, "f"), "");
    expect(countSgbd(join(d, "missing"))).toBeNull();
    expect(countSgbd(join(d, "f"))).toBeNull();
  });
});

describe("ecuSubfolder", () => {
  it("finds a subfolder named Ecu in any letter case that holds SGBD files", () => {
    mkdirSync(join(d, "ECU"));
    writeFileSync(join(d, "ECU", "A.prg"), "");
    expect(ecuSubfolder(d)).toBe(join(d, "ECU"));
  });
  it("is null when the subfolder holds none, or there is none", () => {
    expect(ecuSubfolder(d)).toBeNull();
    mkdirSync(join(d, "Ecu"));
    expect(ecuSubfolder(d)).toBeNull();
    expect(ecuSubfolder(join(d, "missing"))).toBeNull();
  });
});

describe("defaultStateDir: the engine's own default (ediabasd/src/config.zig)", () => {
  it("is under XDG_STATE_HOME when that is absolute, else under ~/.local/state", () => {
    expect(defaultStateDir({ XDG_STATE_HOME: "/s" }, "/h")).toBe("/s/bimmer-bridge");
    expect(defaultStateDir({ XDG_STATE_HOME: "rel" }, "/h")).toBe("/h/.local/state/bimmer-bridge");
    expect(defaultStateDir({}, "/h")).toBe("/h/.local/state/bimmer-bridge");
  });
});
