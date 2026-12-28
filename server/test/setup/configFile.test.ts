import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configText, configThere, placeConfig } from "../../src/setup/configFile.js";

let d = "";
let dir = "";
let path = "";
beforeEach(() => {
  d = mkdtempSync(join(tmpdir(), "setup-config-"));
  dir = join(d, "bimmer-bridge");
  path = join(dir, "config.json");
});
afterEach(() => rmSync(d, { recursive: true, force: true }));

describe("configText", () => {
  it("is JSON of the two keys, two spaces, with a newline at the end", () => {
    expect(configText('/a "b"/Ecu', "/s")).toBe('{\n  "ecuPath": "/a \\"b\\"/Ecu",\n  "stateDir": "/s"\n}\n');
  });
});

describe("placeConfig", () => {
  it("puts the checked text in place, for the user only, and leaves no other file", async () => {
    let seen = "";
    const r = await placeConfig(path, "text\n", async (temp) => {
      seen = readFileSync(temp, "utf8");
      expect(existsSync(path)).toBe(false);
      return null;
    });
    expect(r).toEqual({ placed: true });
    expect(seen).toBe("text\n");
    expect(readFileSync(path, "utf8")).toBe("text\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });
  it("leaves nothing when the check says why not", async () => {
    expect(await placeConfig(path, "text\n", async () => "no good")).toEqual({ placed: false, why: "no good" });
    expect(readdirSync(dir)).toEqual([]);
  });
  it("leaves nothing when the check throws, and passes the error on", async () => {
    await expect(placeConfig(path, "text\n", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(readdirSync(dir)).toEqual([]);
  });
  it("never replaces a file that appears meanwhile", async () => {
    const r = await placeConfig(path, "mine\n", async () => { writeFileSync(path, "theirs\n"); return null; });
    expect(r).toEqual({ placed: false, why: `${path} is there already; it was not changed` });
    expect(readFileSync(path, "utf8")).toBe("theirs\n");
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });
  it("takes a link whose target is missing for a config that is there, and never writes through it", async () => {
    mkdirSync(dir);
    const target = join(d, "dotfiles-config.json");
    symlinkSync(target, path);
    expect(configThere(path)).toBe(true);
    expect((await placeConfig(path, "text\n", async () => null)).placed).toBe(false);
    expect(existsSync(target)).toBe(false);
  });
  it("says why when the folder cannot be made", async () => {
    writeFileSync(dir, "a file");
    const r = await placeConfig(path, "text\n", async () => null);
    expect(r.placed).toBe(false);
    expect((r as { why: string }).why).toContain(dir);
  });
});

describe("configThere", () => {
  it("is false when nothing has the name", () => expect(configThere(path)).toBe(false));
});
