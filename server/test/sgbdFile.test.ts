import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sgbdFileSha256 } from "../src/sgbdFile.js";

describe("sgbdFileSha256", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sgbd-file-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("hashes a plain file in the folder", () => {
    writeFileSync(join(dir, "CAS.prg"), "abc");
    expect(sgbdFileSha256(dir, "CAS.prg")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("is null for a link, a folder, a missing file, a name with a path, or a folder that is not absolute", () => {
    writeFileSync(join(dir, "CAS.prg"), "abc");
    symlinkSync(join(dir, "CAS.prg"), join(dir, "LINK.prg"));
    mkdirSync(join(dir, "DIR.prg"));
    expect(sgbdFileSha256(dir, "LINK.prg")).toBeNull();
    expect(sgbdFileSha256(dir, "DIR.prg")).toBeNull();
    expect(sgbdFileSha256(dir, "NONE.prg")).toBeNull();
    expect(sgbdFileSha256(dir, "../CAS.prg")).toBeNull();
    expect(sgbdFileSha256(dir, "")).toBeNull();
    expect(sgbdFileSha256("relative/Ecu", "CAS.prg")).toBeNull();
  });
});
