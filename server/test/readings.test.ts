import { describe, expect, it } from "vitest";
import { detailOf, readingIn, sameVisit, timelineOf, VISIT_GAP_MS } from "../src/readings.js";
import { read, snap, storeOf, timeline } from "./stored.js";

const D1 = "2026-12-01T09:00:00Z";
const D2 = "2026-12-02T09:00:00Z";
const D2B = "2026-12-02T09:20:00Z";
const D3 = "2026-12-03T09:00:00Z";
const at = (start: string, min: number) => new Date(Date.parse(start) + min * 60_000).toISOString();
/** A later read by this name, its SGBD not named. */
const by = (name: string) => ({ asked: name, module: name, variant: null });
const starts = (vs: { start: string }[]) => vs.map((v) => v.start);

describe("a visit", () => {
  it("is a session with those that started less than 6 h before it; exactly 6 h is another", () => {
    expect(VISIT_GAP_MS).toBe(6 * 3_600_000);
    const list = ["2026-12-02T09:00:00Z", "2026-12-02T08:50:00Z", "2026-12-02T03:00:01Z", "2026-12-02T03:00:00Z"].map((start) => ({ start }));
    expect(sameVisit(list, list[0]!.start)).toEqual(starts(list.slice(0, 3)));
    expect(sameVisit(list, list[1]!.start)).toEqual(starts(list.slice(1)));
  });

  it("holds the newest read of each name, job and arguments, in the order first stored", () => {
    const t = timeline(
      { start: D2B, reads: [read("A", "J", [{ N: 1 }], at(D2B, 1)), read("B", "J", [{ N: 2 }], at(D2B, 2)), read("A", "J", [{ N: 3 }], at(D2B, 3))] },
      { start: D2, reads: [read("B", "J", [{ N: 4 }], at(D2, 1)), read("C", "J", [{ N: 5 }], at(D2, 2), "7")] },
    );
    const v = t.visits()[0]!;
    expect(v.sessions).toEqual([D2B, D2]);
    expect(v.readings().map((r) => [r.asked, r.sets[0]!.N])).toEqual([["A", 3], ["B", 2], ["C", 5]]);
    expect(v.latest("c", "J")).toBeUndefined();
    expect(readingIn(v.latest("c", "J", "7"))?.at).toBe(Date.parse(at(D2, 2)));
    expect(t.session(D2).readings().map((r) => r.asked)).toEqual(["B", "C"]);
  });

  it("names a module by the variant that answered, and finds it by either name, the newest", () => {
    const v = timeline(snap(D1, [read("N62_TUE", "J", [{ N: 1 }], at(D1, 1)), read("D_MOTOR", "J", [{ N: 2 }], at(D1, 2), "", "N62_TUE")])).visits()[0]!;
    expect(v.readings().map((r) => r.module)).toEqual(["N62_TUE", "N62_TUE"]);
    expect(readingIn(v.latest("N62_TUE", "J"))?.sets).toEqual([{ N: 2 }]);
    expect(readingIn(v.latest("D_MOTOR", "J"))?.sets).toEqual([{ N: 2 }]);
  });

  it("a file with no usable read is no session, whichever it is of the visit", () => {
    const store = storeOf([snap(D2B, [read("A", "J", [], D2B)]), snap(D2, [read("B", "J", [], D2)]), snap(D1, [read("C", "J", [], D1)])]);
    const without = (...lost: string[]) => timelineOf({ sessions: store.sessions, readings: (s) => (lost.includes(s) ? null : store.readings(s)) });
    const newest = without(D2B);
    expect([newest.newestVisit!.start, newest.newestVisit!.sessions, newest.passedOver, starts([...newest.sessions])]).toEqual([D2, [D2], [D2B], [D2, D1]]);
    expect([newest.holds(D2B), newest.holds(D2), newest.holds(D3)]).toEqual(["nothing", "reads", "no file"]);
    expect(newest.previous({ start: D3 })!.start).toBe(D2);
    expect(newest.before({ start: D3 }, by("B"), "J")).toMatchObject({ standIn: false });
    const other = without(D2);
    expect([other.newestVisit!.sessions, other.passedOver]).toEqual([[D2B], []]);
    const none = without(D1, D2, D2B);
    expect([none.newestVisit, none.passedOver, none.sessions, none.visits()]).toEqual([undefined, [D2B, D2, D1], [], []]);
  });
});

describe("a timeline", () => {
  const t = timeline(
    snap(D1, [read("KGM_60", "B3", [{ N: 1 }], at(D1, 1)), read("NVE_65", "J", [{ N: 9 }], at(D1, 2))]),
    snap(D2, [read("D_MOTOR", "J", [{ N: 2 }], at(D2, 1), "", "N62_TUE")]),
    snap(D2B, [read("CAS", "J", [], at(D2B, 1))]),
    snap(D3, [read("N62_TUE", "J", [{ N: 3 }], at(D3, 1)), read("KGM_60", "B3", [{ N: 3 }], at(D3, 2))]),
  );

  it("lists the visits newest first, and as they were at a session", () => {
    expect(starts(t.visits())).toEqual([D3, D2B, D1]);
    expect(starts(t.visits(D2))).toEqual([D2, D1]);
    expect(starts([...t.earlier({ start: D3 })])).toEqual([D2B, D1]);
    // A car session not stored yet has visits before it all the same.
    expect(starts([...t.earlier({ start: "2026-12-02T10:00:00Z" })])).toEqual([D1]);
  });

  it("before: the previous visit's read by module, else an older one's, which stands in", () => {
    const v = t.visits()[0]!;
    expect(t.before(v, by("N62_TUE"), "J")).toMatchObject({ standIn: false, reading: { asked: "D_MOTOR", sets: [{ N: 2 }] } });
    expect(t.before(v, by("KGM_60"), "B3")).toMatchObject({ standIn: true, reading: { session: D1 } });
    expect(t.before(v, by("KGM_60"), "B3", { wanted: () => false })).toBeUndefined();
    expect(t.before(v, by("ACC2"), "J")).toBeUndefined();
  });

  const CAS = by("CAS");
  const earlier = (f: ReturnType<typeof t.newest>) => (f && "reading" in f ? f.reading.sets : f);
  it("newest: of every read, a repeat in one session included", () => {
    const r = timeline({ start: D1, reads: [read("CAS", "J", [{ N: 1 }], at(D1, 1)), read("CAS", "J", [{ N: 2 }], at(D1, 2)), read("CAS", "J", [{ N: 3 }], "no time")] });
    expect(earlier(r.newest(CAS, (x) => x.job === "J"))).toEqual([{ N: 2 }]);
    expect(earlier(r.newest(CAS, (x) => x.at < Date.parse(at(D1, 2))))).toEqual([{ N: 1 }]);
    expect(r.newest(CAS, () => false)).toBeUndefined();
  });

  it("loads a session once, and only when asked for", () => {
    const store = storeOf([snap(D3, [read("A", "J", [], D3)]), snap(D2, [read("A", "J", [], D2)]), snap(D1, [read("A", "J", [], D1)])]);
    const asked: string[] = [];
    const l = timelineOf({ sessions: store.sessions, readings: (s) => (asked.push(s), store.readings(s)) });
    expect(asked).toEqual([]);
    const v = l.newestVisit!;
    l.before(v, by("A"), "J");
    l.before(v, by("A"), "J");
    v.readings();
    // D1 is never come to.
    expect(asked).toEqual([D3, D2]);
  });
});

describe("detailOf", () => {
  const list = read("D_KGM", "IS_LESEN", [{ F_ORT_NR: 0x944d, F_ORT_TEXT: "x" }], at(D1, 1), "", "KGM_60");
  const detail = (ecu: string, min: number, args = String(0x944d), code = 0x944d, variant: string | null = null) => read(ecu, "IS_LESEN_DETAIL", [{ F_ORT_NR: code, F_ORT_TEXT: "x", MIN: min }], at(D1, min), args, variant);
  const found = (...details: ReturnType<typeof read>[]) => {
    const v = timeline({ start: D1, reads: [list, ...details] }).visits()[0]!;
    return detailOf(v, readingIn(v.latest("KGM_60", "IS_LESEN"))!, "IS_LESEN_DETAIL", 0x944d);
  };

  it("is found under another name of the module, by the code in its own set, the newest", () => {
    expect(found(detail("KGM_60", 2))?.set?.MIN).toBe(2);
    expect(found(detail("KGM_60", 2, "0x944D"))?.set?.MIN).toBe(2);
    expect(found(detail("KGM_60", 2), detail("D_KGM", 3, undefined, undefined, "KGM_60"))?.set?.MIN).toBe(3);
    // The engine did not name the variant: the name asked is all there is.
    expect(found(detail("D_KGM", 2))?.set?.MIN).toBe(2);
  });

  it("is not another module's, nor another code's; one asked for the code with another in its set has no set", () => {
    expect(found(detail("CAS", 2))).toBeUndefined();
    expect(found(detail("KGM_60", 2, "5", 5))).toBeUndefined();
    expect(found(detail("KGM_60", 2, undefined, 5))).toMatchObject({ set: undefined });
  });
});
