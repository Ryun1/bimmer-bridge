import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compareVersions, diskVersion } from "../src/versions.js";

describe("compareVersions", () => {
  it("compares numerically, not as text", () => {
    expect(compareVersions("0.9.1", "0.11.0")).toBe(-1);
    expect(compareVersions("0.11.0", "0.9.1")).toBe(1);
    expect(compareVersions("0.11.0", "0.11.0")).toBe(0);
  });
  it("is null when either side does not parse", () => {
    expect(compareVersions("garbage", "0.11.0")).toBeNull();
    expect(compareVersions("0.11.0", "1.2")).toBeNull();
  });
});

describe("diskVersion", () => {
  it("reads the version at call time", () => {
    let v = "0.9.1";
    const read = () => JSON.stringify({ version: v });
    expect(diskVersion(read)).toBe("0.9.1");
    v = "0.12.0";
    expect(diskVersion(read)).toBe("0.12.0");
  });
  it("is null when unreadable or without a version", () => {
    expect(diskVersion(() => "not json")).toBeNull();
    expect(diskVersion(() => "{}")).toBeNull();
    expect(diskVersion(() => { throw new Error("gone"); })).toBeNull();
  });
  it("reads the real package.json by default", () => {
    expect(diskVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it("equals the repo's VERSION, which the Zig engine embeds (bridge_health warns when they differ)", () => {
    expect(readFileSync(new URL("../../VERSION", import.meta.url), "utf8").trim()).toBe(diskVersion());
  });
});
