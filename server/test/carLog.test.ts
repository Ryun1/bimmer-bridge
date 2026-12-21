import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CAR_LOG_FILE, CAR_LOG_MAX, CarLogStore, carLogList, eventLine, eventTime, eventsBetween, fusesOut, openLine, parseWhen, unpowered, type CarEvent } from "../src/carLog.js";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "car-log-"));
  path = join(dir, CAR_LOG_FILE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-21T00:40:11Z");
/** 2026-12-20 22:29 local: after every event of drainLog in any zone, and before NOW. */
const LATE = Math.min(new Date(2026, 11, 20, 22, 29).getTime(), NOW - 60_000);

/** Runs `body` with this process's time zone set to `tz`, then puts the old one back. */
function inZone<T>(tz: string, body: () => T): T {
  const old = process.env.TZ;
  process.env.TZ = tz;
  try {
    return body();
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
}

/** F36 out 30/11, in 15/12 21:26, out 16/12 12:46; F51 out 16/12 (day only). Local times, so the dates hold in any zone. */
function drainLog(): CarEvent[] {
  const store = new CarLogStore(path, () => NOW);
  store.add({ kind: "fuse_out", at: "2026-11-30 10:00", item: "F36", modules: ["PGS_65_2"] });
  store.add({ kind: "fuse_in", at: "2026-12-15 21:26", item: "F36" });
  store.add({ kind: "fuse_out", at: "2026-12-16 12:46", item: "F36", note: "drain test" });
  store.add({ kind: "fuse_out", at: "2026-12-16", item: "F51", modules: ["DWA_E65"] });
  return store.events();
}

describe("CarLogStore", () => {
  it("adds an event with the next id and reads it back oldest first", () => {
    const store = new CarLogStore(path, () => NOW);
    const a = store.add({ kind: "fuse_out", at: "2026-12-16T12:46:00Z", item: "f36", modules: ["pgs_65_2"], note: " drain test " });
    expect(a).toMatchObject({ id: "e1", at: "2026-12-16T12:46:00Z", day: false, item: "F36", modules: ["PGS_65_2"], note: "drain test", added: "2026-12-21T00:40:11Z" });
    store.add({ kind: "fuse_out", at: "2026-11-30", item: "F51", modules: ["DWA_E65"] });
    expect(store.events().map((e) => e.id)).toEqual(["e2", "e1"]);
  });

  it("writes through a temporary file in the same folder and leaves only the log", () => {
    const store = new CarLogStore(path, () => NOW);
    store.add({ kind: "locked" });
    expect(readdirSync(dir)).toEqual([CAR_LOG_FILE]);
    const data = JSON.parse(readFileSync(path, "utf8")) as CarEvent[];
    expect(data).toEqual([{ id: "e1", at: "2026-12-21T00:40:11Z", day: false, kind: "locked", added: "2026-12-21T00:40:11Z" }]);
  });

  it("numbers ids one more than the highest ever used, removed ones included", () => {
    const store = new CarLogStore(path, () => NOW);
    store.add({ kind: "locked" });
    const b = store.add({ kind: "unlocked" });
    store.remove(b.id);
    expect(store.add({ kind: "drive" }).id).toBe("e3");
    expect(store.events().map((e) => e.id)).toEqual(["e1", "e3"]);
  });

  it("remove marks the event removed, keeps it in the file and uses it nowhere", () => {
    const store = new CarLogStore(path, () => NOW);
    const a = store.add({ kind: "fuse_out", at: "2026-12-16T12:46:00Z", item: "F36" });
    const r = store.remove("e1");
    expect(r).toMatchObject({ id: a.id, removed: "2026-12-21T00:40:11Z" });
    expect(store.events()).toEqual([]);
    expect((JSON.parse(readFileSync(path, "utf8")) as CarEvent[])[0]!.removed).toBe("2026-12-21T00:40:11Z");
    expect(() => store.remove("e1")).toThrow(/already removed/);
  });

  it("refuses: a fuse kind without item, modules on locked, a time 6 minutes ahead, 2026-13-01, an unknown id", () => {
    const store = new CarLogStore(path, () => NOW);
    const refused = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        expect((e as { code?: string }).code).toBe("invalid_arguments");
        return (e as Error).message;
      }
      throw new Error("not refused");
    };
    expect(refused(() => store.add({ kind: "fuse_out" }))).toMatch(/item/);
    expect(refused(() => store.add({ kind: "fuse_in" }))).toMatch(/item/);
    expect(refused(() => store.add({ kind: "locked", modules: ["DWA_E65"] }))).toMatch(/modules/);
    expect(refused(() => store.add({ kind: "fuse_in", item: "F36", modules: ["DWA_E65"] }))).toMatch(/modules/);
    expect(refused(() => store.add({ kind: "locked", item: "F36" }))).toMatch(/item/);
    expect(refused(() => store.add({ kind: "locked", at: new Date(NOW + 6 * 60_000).toISOString() }))).toMatch(/ahead/);
    expect(store.add({ kind: "locked", at: new Date(NOW + 4 * 60_000).toISOString() }).id).toBe("e1");
    expect(refused(() => store.add({ kind: "locked", at: "2026-13-01" }))).toMatch(/2026-13-01/);
    expect(refused(() => store.add({ kind: "locked", at: "2026-02-30 10:00" }))).toMatch(/2026-02-30/);
    expect(refused(() => store.add({ kind: "locked", at: "yesterday" }))).toMatch(/yesterday/);
    expect(refused(() => store.add({ kind: "fuse_out", item: "36" }))).toMatch(/item/);
    expect(refused(() => store.add({ kind: "fuse_out", item: "F1234" }))).toMatch(/item/);
    expect(refused(() => store.add({ kind: "fuse_out", item: "F36", modules: ["DWA E65"] }))).toMatch(/modules/);
    expect(refused(() => store.add({ kind: "fuse_out", item: "F36", modules: Array.from({ length: 9 }, (_, i) => `M${i}`) }))).toMatch(/8/);
    expect(refused(() => store.add({ kind: "locked", note: "x".repeat(201) }))).toMatch(/200/);
    expect(refused(() => store.add({ kind: "note" }))).toMatch(/note/);
    expect(refused(() => store.add({ kind: "bogus" as never }))).toMatch(/kind/);
    expect(refused(() => store.remove("e99"))).toMatch(/e99/);
    expect(store.events()).toHaveLength(1);
  });

  it("leaves an unusable file untouched: add throws config_error, events() is []", () => {
    const logs: string[] = [];
    const store = new CarLogStore(path, () => NOW, (m) => logs.push(m));
    writeFileSync(path, "{ not json");
    expect(() => store.add({ kind: "locked" })).toThrow(/car-log\.json/);
    expect(readFileSync(path, "utf8")).toBe("{ not json");
    expect(store.events()).toEqual([]);
    expect(store.events()).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/car-log\.json.*not valid JSON/);
  });

  it("a file that is not a list, or holds a bad entry, is unusable too", () => {
    const store = new CarLogStore(path, () => NOW);
    for (const text of ['{"id":"e1"}', '[{"id":"e1","kind":"locked"}]', "null"]) {
      writeFileSync(path, text);
      let code: string | undefined;
      try {
        store.add({ kind: "locked" });
      } catch (e) {
        code = (e as { code?: string }).code;
      }
      expect(code).toBe("config_error");
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(store.events()).toEqual([]);
      expect(store.problem()).toMatch(/car-log\.json/);
    }
  });

  it("duplicate ids, or added / removed that are not times, make the file unusable and leave it untouched", () => {
    const store = new CarLogStore(path, () => NOW);
    const ok = { id: "e1", at: "2026-12-01T10:00:00Z", day: false, kind: "locked", added: "2026-12-01T10:00:00Z" };
    const cases: [unknown[], RegExp][] = [
      [[ok, { ...ok, kind: "unlocked" }], /id e1 is used twice/],
      [[{ ...ok, added: "yesterday" }], /added is not/],
      [[{ ...ok, added: "2026-12-01" }], /added is not/],
      [[{ ...ok, removed: "soon" }], /removed is not/],
      [[{ ...ok, at: "2026-12-01" }], /at is not an ISO 8601 time/],
      [[{ ...ok, day: true }], /at is not a date/],
      [[{ ...ok, day: true, at: "2026-02-30" }], /at is not a date/],
    ];
    for (const [data, why] of cases) {
      const text = JSON.stringify(data);
      writeFileSync(path, text);
      expect(() => store.add({ kind: "locked" })).toThrow(/car-log\.json/);
      expect(() => store.remove("e1")).toThrow(/car-log\.json/);
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(store.events()).toEqual([]);
      expect(store.problem()).toMatch(why);
    }
    writeFileSync(path, JSON.stringify([{ ...ok, day: true, at: "2026-12-01" }, { ...ok, id: "e2", removed: "2026-12-02T10:00:00Z" }]));
    expect(store.events().map((e) => e.id)).toEqual(["e1"]);
  });

  it("a full file refuses another event", () => {
    const store = new CarLogStore(path, () => NOW);
    const full = Array.from({ length: CAR_LOG_MAX }, (_, i) => ({ id: `e${i + 1}`, at: "2026-12-01T10:00:00Z", day: false, kind: "locked", added: "2026-12-01T10:00:00Z" }));
    writeFileSync(path, JSON.stringify(full));
    expect(() => store.add({ kind: "locked" })).toThrow(/2000/);
    expect(store.events()).toHaveLength(CAR_LOG_MAX);
  });
});

describe("parseWhen", () => {
  it("takes ISO with a zone, local date and time, a date only, or now", () => {
    expect(parseWhen("2026-12-16T12:46:00+01:00", NOW)).toEqual({ at: "2026-12-16T11:46:00Z", day: false });
    expect(parseWhen("2026-12-16T12:46Z", NOW)).toEqual({ at: "2026-12-16T12:46:00Z", day: false });
    expect(parseWhen(undefined, NOW)).toEqual({ at: "2026-12-21T00:40:11Z", day: false });
    expect(parseWhen("  ", NOW)).toEqual({ at: "2026-12-21T00:40:11Z", day: false });
    expect(parseWhen("2026-12-16 12:46", NOW)).toEqual({ at: new Date(2026, 11, 16, 12, 46).toISOString().replace(".000Z", "Z"), day: false });
    expect(parseWhen("2026-12-16", NOW)).toEqual({ at: "2026-12-16", day: true });
  });

  it("refuses a date-only event after today, but not today", () => {
    const local = new Date(NOW);
    const p = (n: number) => String(n).padStart(2, "0");
    const today = `${local.getFullYear()}-${p(local.getMonth() + 1)}-${p(local.getDate())}`;
    expect(parseWhen(today, NOW).day).toBe(true);
    expect(() => parseWhen("2026-12-22", NOW)).toThrow(/ahead/);
  });

  it("refuses a local time that does not exist (2026-03-29 01:30 in Europe/London)", () => {
    inZone("Europe/London", () => {
      // Only meaningful where the zone has the gap; skipped if this runtime ignores TZ.
      if (new Date(2026, 2, 29, 1, 30).getHours() === 1) return;
      expect(() => parseWhen("2026-03-29 01:30", NOW)).toThrow(/does not exist/);
      // The hour before and after are fine; an ambiguous time (clocks back) takes the first one.
      expect(parseWhen("2026-03-29 00:30", NOW).at).toBe("2026-03-29T00:30:00Z");
      expect(parseWhen("2026-03-29 02:30", NOW).at).toBe("2026-03-29T01:30:00Z");
      expect(parseWhen("2026-10-25 01:30", NOW).at).toBe("2026-10-25T00:30:00Z");
    });
  });
});

describe("derived state", () => {
  it("says which fuses are out and which modules that unpowers", () => {
    const events = drainLog();
    expect(fusesOut(events, new Date(2026, 11, 16, 0, 0).getTime()).map((f) => f.item)).toEqual([]);
    expect(fusesOut(events, new Date(2026, 11, 10).getTime()).map((f) => f.item)).toEqual(["F36"]);
    expect(unpowered(events, LATE)).toEqual([
      { ecu: "PGS_65_2", reason: expect.stringMatching(/^F36 out since 2026-12-16 \d\d:46 \(car log\)$/) },
      { ecu: "DWA_E65", reason: "F51 out since 2026-12-16 (car log)" },
    ]);
  });

  it("keeps a fuse's modules from its last fuse_out that named them", () => {
    const events = drainLog();
    const out = fusesOut(events, LATE);
    expect(out.map((f) => [f.item, f.since.id, f.modules])).toEqual([
      ["F36", "e3", ["PGS_65_2"]],
      ["F51", "e4", ["DWA_E65"]],
    ]);
    const store = new CarLogStore(path, () => NOW);
    store.add({ kind: "fuse_in", at: "2026-12-20T09:00:00Z", item: "F36" });
    store.add({ kind: "fuse_out", at: "2026-12-20T10:00:00Z", item: "F36", modules: ["NEW_MOD"] });
    expect(fusesOut(store.events(), NOW).find((f) => f.item === "F36")!.modules).toEqual(["NEW_MOD"]);
  });

  it("a fuse_in with no fuse_out, two fuse_out in a row and a removed event do not throw", () => {
    const store = new CarLogStore(path, () => NOW);
    store.add({ kind: "fuse_in", at: "2026-12-01T10:00:00Z", item: "F7" });
    store.add({ kind: "fuse_out", at: "2026-12-02T10:00:00Z", item: "F36", modules: ["PGS_65_2"] });
    store.add({ kind: "fuse_out", at: "2026-12-03T10:00:00Z", item: "F36" });
    const gone = store.add({ kind: "fuse_in", at: "2026-12-04T10:00:00Z", item: "F36" });
    store.remove(gone.id);
    const events = store.events();
    const out = fusesOut(events, NOW);
    expect(out.map((f) => [f.item, f.since.id, f.modules])).toEqual([["F36", "e3", ["PGS_65_2"]]]);
    expect(unpowered(events, NOW).map((u) => u.ecu)).toEqual(["PGS_65_2"]);
    // A removed event passed in by hand is still ignored.
    const all = [...events, { ...gone, removed: "2026-12-21T00:40:11Z" }];
    expect(fusesOut(all, NOW).map((f) => f.item)).toEqual(["F36"]);
    expect(unpowered([], NOW)).toEqual([]);
  });

  it("orders fuses by number, then modules by name", () => {
    const store = new CarLogStore(path, () => NOW);
    store.add({ kind: "fuse_out", at: "2026-12-02T10:00:00Z", item: "F51", modules: ["DWA_E65"] });
    store.add({ kind: "fuse_out", at: "2026-12-03T10:00:00Z", item: "F5", modules: ["ZZZ", "AAA"] });
    expect(unpowered(store.events(), NOW).map((u) => u.ecu)).toEqual(["AAA", "ZZZ", "DWA_E65"]);
  });

  it("eventsBetween takes events after from up to and including to", () => {
    const events = drainLog();
    const t = (id: string) => eventTime(events.find((e) => e.id === id)!);
    expect(eventsBetween(events, t("e1"), new Date(2026, 11, 18).getTime()).map((e) => e.id).sort()).toEqual(["e2", "e3", "e4"]);
    expect(eventsBetween(events, 0, t("e2")).map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(eventsBetween(events, 0, 1)).toEqual([]);
  });

  it("places a day event at 12:00 local of its date, stored as the date", () => {
    const e = new CarLogStore(path, () => NOW).add({ kind: "locked", at: "2026-12-16" });
    expect(e.at).toBe("2026-12-16");
    expect(eventTime(e)).toBe(new Date(2026, 11, 16, 12, 0).getTime());
  });

  it("a day event for today added at 09:00 counts at once: it is placed when it was added", () => {
    const nine = new Date(2026, 11, 21, 9, 0).getTime();
    const store = new CarLogStore(path, () => nine);
    const e = store.add({ kind: "fuse_out", at: "2026-12-21", item: "F51", modules: ["DWA_E65"] });
    expect(eventTime(e)).toBe(nine);
    expect(fusesOut(store.events(), nine).map((f) => f.item)).toEqual(["F51"]);
    expect(openLine(store.events(), nine)).toBe("Out now: F51 since 2026-12-21 (time not given) (DWA_E65).");
  });

  it("a day event added before the local start of its date (a zone change, a hand edit) is placed at the start of its date, in any zone", () => {
    for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      inZone(tz, () => {
        const start = new Date(2026, 11, 16, 0, 0).getTime();
        // Added the evening before the date, local time.
        const e: CarEvent = { id: "e1", at: "2026-12-16", day: true, kind: "locked", added: new Date(start - 3 * 3_600_000).toISOString() };
        expect(eventTime(e)).toBe(start);
        // Added during the date, before noon: when it was added; after noon or unreadable: noon.
        expect(eventTime({ ...e, added: new Date(start + 9 * 3_600_000).toISOString() })).toBe(start + 9 * 3_600_000);
        expect(eventTime({ ...e, added: new Date(start + 20 * 3_600_000).toISOString() })).toBe(new Date(2026, 11, 16, 12, 0).getTime());
        expect(eventTime({ ...e, added: "not a time" })).toBe(new Date(2026, 11, 16, 12, 0).getTime());
      });
    }
  });

  it("a day event's printed date does not move with the time zone", () => {
    const e = new CarLogStore(path, () => NOW).add({ kind: "fuse_out", at: "2026-12-16", item: "F51", modules: ["DWA_E65"] });
    for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      inZone(tz, () => {
        expect(eventLine(e)).toBe("2026-12-16 (time not given)  fuse out F51 (DWA_E65)  [e1]");
        expect(unpowered([e], NOW)).toEqual([{ ecu: "DWA_E65", reason: "F51 out since 2026-12-16 (car log)" }]);
      });
    }
  });
});

describe("lines", () => {
  it("eventLine prints the time, what, the note and the id", () => {
    const events = drainLog();
    const byId = (id: string) => events.find((e) => e.id === id)!;
    expect(eventLine(byId("e1"))).toMatch(/^2026-11-30 10:00  fuse out F36 \(PGS_65_2\)  \[e1\]$/);
    expect(eventLine(byId("e3"))).toMatch(/^2026-12-16 12:46  fuse out F36; drain test  \[e3\]$/);
    expect(eventLine(byId("e4"))).toBe("2026-12-16 (time not given)  fuse out F51 (DWA_E65)  [e4]");
    const store = new CarLogStore(path, () => NOW);
    expect(eventLine(store.add({ kind: "battery_registered", at: "2026-12-17" }))).toBe("2026-12-17 (time not given)  battery registered  [e5]");
    expect(eventLine(store.add({ kind: "note", at: "2026-12-17", note: "parked in the garage" }))).toBe("2026-12-17 (time not given)  note: parked in the garage  [e6]");
  });

  it("openLine names the fuses out now", () => {
    const events = drainLog();
    expect(openLine(events, LATE)).toMatch(/^Out now: F36 since 2026-12-16 \d\d:46 \(PGS_65_2\); F51 since 2026-12-16 \(time not given\) \(DWA_E65\)\.$/);
    expect(openLine([], NOW)).toBe("No fuse is logged as out.");
  });

  it("carLogList merges events with bridge spans and ends with what is open", () => {
    const events = drainLog();
    const spans = [
      { from: new Date(2026, 11, 16, 13, 0).toISOString(), to: new Date(2026, 11, 16, 13, 10).toISOString(), what: "cable session" as const },
      { from: new Date(2026, 10, 1, 13, 0).toISOString(), to: new Date(2026, 10, 1, 13, 10).toISOString(), what: "reader log" as const },
    ];
    const text = carLogList(events, spans, { last: 30 }, NOW);
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^Car log: 4 events/);
    const bridge = lines.findIndex((l) => /bridge: cable session/.test(l));
    expect(bridge).toBeGreaterThan(lines.findIndex((l) => l.includes("[e3]")));
    expect(text).not.toContain("bridge: reader log"); // before the oldest event shown
    expect(lines.at(-1)).toMatch(/^Out now: F36/);
    expect(text).not.toMatch(/Invalid Date|NaN/);
  });

  it("carLogList honours last and since", () => {
    const events = drainLog();
    const last = carLogList(events, [], { last: 2 }, NOW);
    expect(last).toMatch(/^Car log: 2 of 4 events/);
    expect(last).not.toContain("[e1]");
    const since = carLogList(events, [], { last: 30, since: "2026-12-16" }, NOW);
    expect(since).not.toContain("[e2]");
    expect(since).toContain("[e3]");
    expect(() => carLogList(events, [], { last: 30, since: "2026-13-01" }, NOW)).toThrow(/2026-13-01/);
    expect(carLogList([], [], { last: 30 }, NOW)).toMatch(/^The car log is empty/);
  });
});
