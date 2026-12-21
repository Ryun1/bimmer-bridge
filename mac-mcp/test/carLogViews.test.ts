import { describe, expect, it } from "vitest";
import type { CarEvent } from "../src/carLog.js";
import { labelLogged, notesCell, outNote, silentFor, unpoweredNote } from "../src/carLogViews.js";

const ev = (id: string, at: string, kind: CarEvent["kind"], extra: Partial<CarEvent> = {}): CarEvent => ({ id, at, day: false, kind, added: "2026-12-21T00:40:11Z", ...extra });
const F51 = ev("e1", "2026-12-16", "fuse_out", { day: true, item: "F51", modules: ["DWA_E65", "PGS_65_2"] });
const NOW = Date.parse("2026-12-20T22:30:00Z");

describe("silentFor", () => {
  it("the settings' entries first, then the log's for modules the settings do not name, marked carLog", () => {
    const settings = [{ ecu: "pgs_65_2", reason: "fuse F36 pulled" }];
    expect(silentFor(settings, [F51], NOW)).toEqual([
      { ecu: "pgs_65_2", reason: "fuse F36 pulled" },
      { ecu: "DWA_E65", reason: "F51 out since 2026-12-16 (car log)", carLog: true },
    ]);
    expect(silentFor(settings, [], NOW)).toEqual(settings);
    // Before the fuse went out: nothing from the log.
    expect(silentFor([], [F51], Date.parse("2026-12-15T12:00:00Z"))).toEqual([]);
  });
});

describe("labelLogged", () => {
  it("labels a car-log module's no-answer line only", () => {
    const silent = silentFor([{ ecu: "CAS", reason: "x" }], [F51], NOW);
    expect(labelLogged(["DWA_E65: silent (no answer)", "CAS: silent (no answer)", "PGS_65_2: no faults", "Swept 3 of 3 (0 left)."], silent, "silent (no answer)")).toEqual([
      "DWA_E65: silent (no answer), expected: F51 out since 2026-12-16 (car log)",
      "CAS: silent (no answer)",
      "PGS_65_2: no faults",
      "Swept 3 of 3 (0 left).",
    ]);
    expect(labelLogged(["DWA_E65: no answer"], silent, "no answer")).toEqual(["DWA_E65: no answer, expected: F51 out since 2026-12-16 (car log)"]);
  });

  it("labels the second try's line of a car-log module too", () => {
    const silent = silentFor([], [F51], NOW);
    expect(labelLogged(["DWA_E65: second try: silent (no answer)", "CAS: second try: silent (no answer)", "DWA_E65: second try: no faults"], silent, "silent (no answer)")).toEqual([
      "DWA_E65: second try: silent (no answer), expected: F51 out since 2026-12-16 (car log)",
      "CAS: second try: silent (no answer)",
      "DWA_E65: second try: no faults",
    ]);
  });
});

describe("notes and fuse notes", () => {
  it("outNote, unpoweredNote, notesCell; nothing for an empty log", () => {
    expect(outNote([F51], NOW)).toBe("; out: F51");
    expect(outNote([], NOW)).toBe("");
    expect(unpoweredNote([F51], "dwa_e65", NOW)).toBe(" (F51 out since 2026-12-16, car log)");
    expect(unpoweredNote([F51], "KGM_60", NOW)).toBe("");
    expect(notesCell([F51], Date.parse("2026-12-01T00:00:00Z"), NOW)).toBe("2026-12-16 (time not given)  fuse out F51 (DWA_E65, PGS_65_2)");
    expect(notesCell([F51], NOW, NOW + 1)).toBe("");
  });
});
