// checkEnginePin against pin files and binaries in a temp folder. Nothing here runs an engine.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_ENGINE_PIN_PATH, PINNED_ENGINE_PATH, checkEnginePin } from "../src/enginePin.js";

let dir = "";
let pinned = "";
let pinPath = "";
const BYTES = "built engine";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "engine-pin-")));
  mkdirSync(join(dir, "ediabasd", "zig-out", "bin"), { recursive: true });
  pinned = join(dir, "ediabasd", "zig-out", "bin", "ediabasd");
  writeFileSync(pinned, BYTES);
  pinPath = join(dir, "engine-pin.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writePin(entries: { path: string; sha256: string; commit?: string; pinnedAt?: string }[]) {
  const engines = entries.map((e) => ({ commit: "abc1234", pinnedAt: "2026-12-09T10:00:00Z", ...e }));
  writeFileSync(pinPath, JSON.stringify({ version: 1, engines }, null, 2));
}

const check = (binary: string) => checkEnginePin(binary, { pinPath, pinnedPath: pinned });

describe("checkEnginePin", () => {
  it("the defaults are the checkout's Zig build and engine-pin.json at the repo root", () => {
    expect(PINNED_ENGINE_PATH).toMatch(/\/ediabasd\/zig-out\/bin\/ediabasd$/);
    expect(DEFAULT_ENGINE_PIN_PATH).toMatch(/\/engine-pin\.json$/);
    expect(join(PINNED_ENGINE_PATH, "..", "..", "..", "..", "engine-pin.json")).toBe(DEFAULT_ENGINE_PIN_PATH);
  });

  it("a pinned binary that hashes as pinned matches, with the pin's commit and date", () => {
    writePin([{ path: pinned, sha256: sha(BYTES), commit: "0123abc-dirty" }]);
    expect(check(pinned)).toEqual({ ok: true, pinned: { commit: "0123abc-dirty", pinnedAt: "2026-12-09T10:00:00Z" } });
  });

  it("a pinned binary that hashes differently is refused, naming both 12-digit prefixes", () => {
    const want = "a".repeat(64);
    writePin([{ path: pinned, sha256: want }]);
    const r = check(pinned);
    expect(r).toEqual({
      ok: false,
      message:
        `ediabasd at ${pinned} is not the build scripts/update-mac.sh pinned: its SHA-256 starts ${sha(BYTES).slice(0, 12)}, the pin (commit abc1234) says aaaaaaaaaaaa. ` +
        "Something rebuilt or replaced it since. Nothing was sent. Tell the user to run scripts/update-mac.sh and restart Claude.",
    });
  });

  it("the checkout's build with no pin file is refused", () => {
    expect(check(pinned)).toEqual({
      ok: false,
      message:
        `ediabasd at ${pinned} is the checkout's build, which only scripts/update-mac.sh may pin, and there is no pin for it (no file at ${pinPath}). ` +
        "Nothing was sent. Tell the user to run scripts/update-mac.sh and restart Claude.",
    });
  });

  it("the checkout's build with a pin file that does not parse is refused (fails closed)", () => {
    for (const text of ["{not json", JSON.stringify({ version: 2, engines: [] }), JSON.stringify({ version: 1, engines: [{ path: pinned, sha256: "XYZ", commit: "c", pinnedAt: "t" }] })]) {
      writeFileSync(pinPath, text);
      const r = check(pinned);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.message).toContain("there is no pin for it (it does not parse)");
    }
  });

  it("the checkout's build with a pin for another path only is refused", () => {
    const other = join(dir, "other");
    writeFileSync(other, "x");
    writePin([{ path: other, sha256: sha("x") }]);
    const r = check(pinned);
    expect(!r.ok && r.message).toContain("there is no pin for it (it has no entry for this path)");
  });

  it("another engine path with no pin entry runs, not pinned, whatever the pin file says", () => {
    const other = join(dir, "dotnet-ediabasd");
    writeFileSync(other, "reference");
    expect(check(other)).toEqual({ ok: true, pinned: null });
    writeFileSync(pinPath, "{not json");
    expect(check(other)).toEqual({ ok: true, pinned: null });
  });

  it("a symlink to the pinned binary is judged as the binary", () => {
    const link = join(dir, "link-ediabasd");
    symlinkSync(pinned, link);
    expect(check(link).ok).toBe(false);
    writePin([{ path: pinned, sha256: "b".repeat(64) }]);
    const r = check(link);
    expect(!r.ok && r.message).toContain(`ediabasd at ${pinned} is not the build scripts/update-mac.sh pinned`);
    writePin([{ path: link, sha256: sha(BYTES) }]);
    expect(check(pinned)).toEqual({ ok: true, pinned: { commit: "abc1234", pinnedAt: "2026-12-09T10:00:00Z" } });
  });

  it("a path that differs from the disk only in letter case is judged as the binary (case-insensitive volumes)", (ctx) => {
    const upper = join(dir, "EDIABASD", "zig-out", "bin", "EDIABASD");
    if (!existsSync(upper)) ctx.skip();
    expect(check(upper).ok).toBe(false);
    writePin([{ path: pinned, sha256: "c".repeat(64) }]);
    const r = check(upper);
    expect(!r.ok && r.message).toContain(`ediabasd at ${pinned} is not the build scripts/update-mac.sh pinned`);
    writePin([{ path: upper, sha256: sha(BYTES) }]);
    expect(check(pinned).ok).toBe(true);
    // The pinned path itself given in another case still names the checkout's build.
    rmSync(pinPath);
    expect(checkEnginePin(pinned, { pinPath, pinnedPath: upper }).ok).toBe(false);
  });

  it("a missing binary is not judged here: the spawn reports it", () => {
    expect(check(join(dir, "missing"))).toEqual({ ok: true, pinned: null });
  });
});
