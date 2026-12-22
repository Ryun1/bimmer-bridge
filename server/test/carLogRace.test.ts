// The car log with a second server process writing between this one's read and its rename. That
// write is staged by wrapping writeFileSync: a hook runs just after the temporary file is written.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as realFs from "node:fs";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) };
});
const { writeFileSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
const { CAR_LOG_FILE, CarLogStore } = await import("../src/carLog.js");
type Stored = { id: string; kind: string; removed?: string };

const NOW = Date.parse("2026-12-21T00:40:11Z");
let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "car-log-race-"));
  path = join(dir, CAR_LOG_FILE);
});
afterEach(() => {
  vi.mocked(realFs.writeFileSync).mockReset();
  rmSync(dir, { recursive: true, force: true });
});

const stored = (): Stored[] => JSON.parse(readFileSync(path, "utf8")) as Stored[];
const event = (n: number, kind: string) => ({ id: `e${n}`, at: "2026-12-20T10:00:00Z", day: false, kind, added: "2026-12-20T10:00:00Z" });
/** The other process: adds a `drive` with the next id, straight to the file. */
function otherAdds(): void {
  let list: Stored[] = [];
  try {
    list = stored();
  } catch {
    // No file yet.
  }
  writeFileSync(path, JSON.stringify([...list, event(list.length + 1, "drive")]));
}
/** Runs `during` after each of the store's next `times` temporary writes. */
function whileWriting(times: number, during: () => void): void {
  vi.mocked(realFs.writeFileSync).mockImplementation((...a: Parameters<typeof writeFileSync>) => {
    writeFileSync(...a);
    if (times-- > 0) during();
  });
}

describe("CarLogStore with a second process writing", () => {
  it("add keeps the other's event and takes the id after it, also when the file is new", () => {
    whileWriting(1, otherAdds);
    const store = new CarLogStore(path, () => NOW);
    expect(store.add({ kind: "locked" }).id).toBe("e2");
    expect(stored().map((e) => [e.id, e.kind])).toEqual([["e1", "drive"], ["e2", "locked"]]);
    whileWriting(2, otherAdds);
    expect(store.add({ kind: "unlocked" }).id).toBe("e5");
    expect(stored().map((e) => e.kind)).toEqual(["drive", "locked", "drive", "drive", "unlocked"]);
    expect(readdirSync(dir)).toEqual([CAR_LOG_FILE]);
  });

  it("remove keeps the other's event, and refuses an event the other removed meanwhile", () => {
    writeFileSync(path, JSON.stringify([event(1, "locked"), event(2, "unlocked")]));
    const store = new CarLogStore(path, () => NOW);
    whileWriting(1, otherAdds);
    store.remove("e1");
    expect(stored().map((e) => [e.id, e.removed !== undefined])).toEqual([["e1", true], ["e2", false], ["e3", false]]);
    whileWriting(1, () => writeFileSync(path, JSON.stringify(stored().map((e) => (e.id === "e2" ? { ...e, removed: "2026-12-20T11:00:00Z" } : e)))));
    expect(() => store.remove("e2")).toThrow(/already removed/);
    expect(readdirSync(dir)).toEqual([CAR_LOG_FILE]);
  });

  it("gives up with config_error, nothing recorded, when the file keeps changing", () => {
    whileWriting(Infinity, otherAdds);
    const store = new CarLogStore(path, () => NOW);
    let error: { code?: string; message?: string } = {};
    try {
      store.add({ kind: "locked" });
    } catch (e) {
      error = e as Error;
    }
    expect(error.code).toBe("config_error");
    expect(error.message).toContain(path);
    expect(error.message).toMatch(/another program kept changing it.*Nothing was recorded.*again/);
    expect(stored().every((e) => e.kind === "drive")).toBe(true);
    expect(readdirSync(dir)).toEqual([CAR_LOG_FILE]);
  });

  it("does not replace a file that became unusable meanwhile", () => {
    whileWriting(1, () => writeFileSync(path, "{ half"));
    const store = new CarLogStore(path, () => NOW);
    expect(() => store.add({ kind: "locked" })).toThrow(/not valid JSON/);
    expect(readFileSync(path, "utf8")).toBe("{ half");
    expect(readdirSync(dir)).toEqual([CAR_LOG_FILE]);
  });
});
