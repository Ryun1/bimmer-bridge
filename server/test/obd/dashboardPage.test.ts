import { createContext, runInContext, Script } from "node:vm";
import { describe, expect, it } from "vitest";
import type { DashboardPid } from "../../src/obd/dashboard.js";
import { DASHBOARD_CORE, renderDashboardPage } from "../../src/obd/dashboardPage.js";

/**
 * The live page (spec 4.4, docs/history/specs/2026-12-21-obd-live-dashboard-design.md): `DASHBOARD_CORE`
 * run in a `node:vm` context with no DOM (the reducer, the rate, the chart window, the thresholds),
 * and the page as a whole (its script parses, it names no external URL, it never uses innerHTML).
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Core = any;

function core(): Core {
  const ctx = createContext({});
  runInContext(DASHBOARD_CORE, ctx);
  return (ctx as { DashCore: Core }).DashCore;
}

const PIDS: DashboardPid[] = [
  { pid: "05", key: "coolant", name: "Coolant temperature", unit: "°C", weight: 1, min: 0, max: 130, warnAbove: 110 },
  { pid: "06", key: "stft_b1", name: "Short-term fuel trim bank 1", unit: "%", weight: 2, min: -30, max: 30, warnAbove: 15, warnBelow: -15 },
  { pid: "03", key: "fuel_status", name: "Fuel system status", unit: "", weight: 1 },
  { pid: "0C", key: "rpm", name: "Engine speed", unit: "rpm", weight: 0, min: 0, max: 7000 },
  { pid: "ATRV", key: "volts", name: "Voltage at the OBD port (ATRV)", unit: "V", weight: 0, min: 10, max: 16, warnBelow: 12.2 },
];
const LOG = {
  session: "2026-12-21T10-00-00Z-demo",
  label: "demo",
  preset: "warmup",
  started: "2026-12-21T10:00:00.000Z",
  reader: "Veepeak (LE)",
  protocol: "ISO 15765-4 CAN",
  voltageEverySec: 10,
  pids: PIDS,
};
const sample = (pid: string, m: number, v: number) => ({ t: "2026-12-21T10:00:00.000Z", m, pid, v, lat: 40 });

/** A state with hello and log applied at `now`. */
function started(D: Core, now = 0, running = true): any {
  let s = D.newState();
  s = D.apply(s, "hello", { v: 1, running }, now);
  s = D.apply(s, "log", LOG, now);
  return s;
}

describe("DASHBOARD_CORE: the reducer", () => {
  it("defines DashCore with the functions 4.4 names", () => {
    const D = core();
    for (const f of ["newState", "apply", "rates", "windowSeries", "beyond", "fraction"]) expect(typeof D[f], f).toBe("function");
  });

  it("starts with no log; hello resets everything the state holds", () => {
    const D = core();
    let s = started(D);
    s = D.apply(s, "sample", sample("05", 1000, 40), 1000);
    expect(D.status(s, true).kind).toBe("recording");
    s = D.apply(s, "hello", { v: 1, running: false }, 2000);
    expect(s.log).toBeNull();
    expect(s.samples).toBe(0);
    expect(D.status(s, true)).toMatchObject({ kind: "none", text: "No log yet" });
  });

  it("lays the tiles out in log.pids' order and keeps each one's last value", () => {
    const D = core();
    let s = started(D);
    expect(s.order).toEqual(["05", "06", "03", "0C", "ATRV"]);
    s = D.apply(s, "sample", sample("05", 1000, 40), 1000);
    s = D.apply(s, "sample", sample("05", 2000, 41), 2000);
    s = D.apply(s, "sample", sample("ATRV", 2100, 14.1), 2100);
    expect(s.pids["05"].last).toBe(41);
    expect(s.pids["05"].lastM).toBe(2000);
    expect(s.samples).toBe(3);
    expect(D.portVolts(s)).toBe(14.1);
  });

  it("a sample for a pid that log.pids lacks gets a tile of its own at the end", () => {
    const D = core();
    let s = started(D);
    s = D.apply(s, "sample", sample("0D", 500, 30), 500);
    expect(s.order[s.order.length - 1]).toBe("0D");
    expect(s.pids["0D"].last).toBe(30);
  });

  it("a readfail counts as a request and is kept per pid, not as a value", () => {
    const D = core();
    let s = started(D);
    s = D.apply(s, "readfail", { t: "x", m: 1000, pid: "06", status: "NO DATA" }, 1000);
    expect(s.pids["06"].last).toBeNull();
    expect(s.pids["06"].fails).toBe(1);
    expect(s.pids["06"].lastFail).toBe("NO DATA");
    expect(D.rates(s, null, 1000)).toBeGreaterThan(0);
    expect(D.rates(s, "06", 1000)).toBe(0);
  });

  it("a PID that was not asked (reader_busy) is no failed reading of it and no request", () => {
    const D = core();
    let s = started(D);
    s = D.apply(s, "readfail", { t: "x", m: 1000, pid: "06", status: "reader_busy" }, 1000);
    expect(s.pids["06"].fails).toBe(0);
    expect(s.pids["06"].lastFail).toBeNull();
    expect(D.rates(s, null, 1000)).toBe(0);
    // The page's clock goes on.
    expect(D.nowM(s, 1000)).toBe(1000);
  });

  it("a tile shows one module: the engine's values once it answers, and never another's after that", () => {
    const D = core();
    const from = (m: number, v: number, src: string) => ({ ...sample("0C", m, v), src });
    const drawn = (s: { pids: Record<string, { vs: number[] }> }) => s.pids["0C"]?.vs;
    let s = started(D);
    s = D.apply(s, "sample", from(1000, 640, "18"), 1000);
    s = D.apply(s, "sample", from(1100, 5, "19"), 1100);
    expect(s.pids["0C"].last).toBe(640);
    expect(s.pids["0C"].src).toBe("18");
    s = D.apply(s, "sample", sample("0C", 2000, 750), 2000);
    s = D.apply(s, "sample", from(3000, 641, "18"), 3000);
    expect(s.pids["0C"].last).toBe(750);
    expect(s.pids["0C"].lastM).toBe(2000);
    expect(s.pids["0C"].src).toBeNull();
    expect(drawn(s)).toEqual([750]);
    // Each is still a sample of the log.
    expect(s.samples).toBe(4);
  });

  it("the status: recording, reconnecting with the reason, ended with the reason, not reachable", () => {
    const D = core();
    let s = started(D);
    s = D.apply(s, "sample", sample("05", 1000, 40), 1000);
    expect(D.status(s, true)).toMatchObject({ kind: "recording", text: "Recording" });
    expect(D.status(s, false)).toMatchObject({ kind: "down", text: "Recorder not reachable" });
    s = D.apply(s, "link", { up: false, t: "x", reason: "reader stopped answering" }, 2000);
    expect(D.status(s, true)).toMatchObject({ kind: "reconnecting", text: "Reconnecting to the reader", reason: "reader stopped answering" });
    s = D.apply(s, "end", { t: "x", m: 9000, reason: "stopped", samples: 120, gaps: 1 }, 9000);
    expect(D.status(s, true)).toMatchObject({ kind: "ended", text: "Ended", reason: "stopped" });
    expect(s.samples).toBe(120);
    expect(s.gapCount).toBe(1);
  });

  it("a reconnect's order (link down, link up, then gap) leaves the page recording, the gap recorded", () => {
    const D = core();
    let s = started(D);
    s = D.apply(s, "sample", sample("05", 10_000, 40), 10_000);
    s = D.apply(s, "link", { up: false, t: "x", reason: "timeout" }, 10_500);
    expect(D.status(s, true).kind).toBe("reconnecting");
    s = D.apply(s, "link", { up: true, t: "x" }, 16_000);
    expect(D.status(s, true).kind).toBe("recording");
    s = D.apply(s, "gap", { from: "a", to: "b", m0: 10_400, m1: 15_900, reason: "timeout", attempts: 2 }, 16_010);
    expect(D.status(s, true).kind).toBe("recording");
    expect(s.gapCount).toBe(1);
    const w = D.windowSeries(s, "05", 16_010, 60_000);
    expect(w.gaps).toEqual([{ m0: 10_400, m1: 15_900, open: false }]);
  });

  it("a log that ends with the link down keeps the open gap, closed at the end", () => {
    const D = core();
    let s = started(D);
    s = D.apply(s, "sample", sample("05", 10_000, 40), 10_000);
    s = D.apply(s, "link", { up: false, t: "x", reason: "timeout" }, 10_000);
    s = D.apply(s, "end", { t: "x", m: 14_000, reason: "stopped", samples: 1, gaps: 0 }, 14_000);
    expect(D.windowSeries(s, "05", 99_000, 60_000).gaps).toEqual([{ m0: 10_000, m1: 14_000, open: false }]);
  });

  it("a log that ends after link up but before its gap line keeps the provisional gap", () => {
    const D = core();
    let s = started(D);
    s = D.apply(s, "sample", sample("05", 10_000, 40), 10_000);
    s = D.apply(s, "link", { up: false, t: "x", reason: "timeout" }, 10_000);
    s = D.apply(s, "link", { up: true, t: "x" }, 13_000);
    s = D.apply(s, "end", { t: "x", m: 13_500, reason: "stopped", samples: 1, gaps: 0 }, 13_500);
    expect(D.windowSeries(s, "05", 99_000, 60_000).gaps).toEqual([{ m0: 10_000, m1: 13_000, open: false }]);
  });

  it("while the link is down the chart window shades an open gap up to now", () => {
    const D = core();
    let s = started(D);
    s = D.apply(s, "sample", sample("05", 10_000, 40), 10_000);
    s = D.apply(s, "link", { up: false, t: "x", reason: "timeout" }, 10_000);
    const w = D.windowSeries(s, "05", 14_000, 60_000);
    expect(w.to).toBe(14_000);
    expect(w.gaps).toEqual([{ m0: 10_000, m1: 14_000, open: true }]);
  });
});

describe("DASHBOARD_CORE: a log longer than the replay", () => {
  const before = { samples: 5000, gaps: 2, fails: { "05": { n: 3, last: "no_data" } } };

  it("hello's before is what the replay leaves out: the counts start from it", () => {
    const D = core();
    let s = D.apply(D.newState(), "hello", { v: 1, running: true, before }, 0);
    s = D.apply(s, "log", LOG, 0);
    expect([s.samples, s.gapCount, s.pids["05"].fails, s.pids["05"].lastFail]).toEqual([5000, 2, 3, "no_data"]);
    s = D.apply(s, "sample", sample("0C", 5_000_000, 800), 0);
    s = D.apply(s, "readfail", { m: 5_000_100, pid: "05", status: "timeout" }, 0);
    s = D.apply(s, "gap", { m0: 5_000_200, m1: 5_000_300, reason: "x" }, 0);
    expect([s.samples, s.gapCount, s.pids["05"].fails, s.pids["05"].lastFail]).toEqual([5001, 3, 4, "timeout"]);
  });

  it("the next log on the same stream starts from zero", () => {
    const D = core();
    let s = D.apply(D.newState(), "hello", { v: 1, running: true, before }, 0);
    s = D.apply(s, "log", LOG, 0);
    s = D.apply(s, "log", { ...LOG, session: "next" }, 0);
    expect([s.samples, s.gapCount, s.pids["05"].fails]).toEqual([0, 0, 0]);
  });
});

describe("DASHBOARD_CORE: hostile pid names", () => {
  it("events for pids named __proto__, constructor or toString neither throw nor touch Object.prototype", () => {
    const D = core();
    let s = started(D);
    for (const pid of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(() => {
        s = D.apply(s, "sample", sample(pid, 1000, 7), 1000);
        s = D.apply(s, "readfail", { t: "x", m: 1100, pid, status: "NO DATA" }, 1100);
      }, pid).not.toThrow();
      expect(s.pids[pid].last, pid).toBe(7);
      expect(s.pids[pid].fails, pid).toBe(1);
      expect(D.rates(s, pid, 1100), pid).toBeGreaterThan(0);
      expect(D.windowSeries(s, pid, 1100, 60_000).segments, pid).toHaveLength(1);
    }
    expect(s.order.slice(-4)).toEqual(["__proto__", "constructor", "toString", "hasOwnProperty"]);
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "last")).toBe(false);
    expect(({} as Record<string, unknown>).last).toBeUndefined();
    expect(Object.getPrototypeOf(s.pids)).toBeNull();
  });

  it("a log.pids entry named __proto__ gets a tile like any other", () => {
    const D = core();
    let s = D.apply(D.newState(), "hello", { v: 1, running: true }, 0);
    s = D.apply(s, "log", { ...LOG, pids: [{ pid: "__proto__", key: "x", name: "x", unit: "", weight: 1 }] }, 0);
    expect(s.order).toEqual(["__proto__"]);
    expect(s.pids["__proto__"].meta.name).toBe("x");
  });
});

describe("DASHBOARD_CORE: time", () => {
  it("now is the newest event's m plus the time since it arrived; an ended log stops at its end", () => {
    const D = core();
    let s = started(D, 50_000);
    // A replay: every event arrives at once, at the browser's 50 000.
    s = D.apply(s, "sample", sample("05", 1000, 40), 50_000);
    s = D.apply(s, "sample", sample("05", 7000, 41), 50_000);
    expect(D.nowM(s, 50_000)).toBe(7000);
    expect(D.nowM(s, 53_000)).toBe(10_000);
    s = D.apply(s, "end", { t: "x", m: 7500, reason: "stopped", samples: 2, gaps: 0 }, 50_000);
    expect(D.nowM(s, 90_000)).toBe(7500);
  });

  it("a value read every second is stale when older than 5 s", () => {
    const D = core();
    let s = started(D);
    s = D.apply(s, "sample", sample("05", 0, 40), 0);
    s = D.apply(s, "sample", sample("05", 1000, 40), 1000);
    expect(D.stale(s, "05", 6000)).toBe(false);
    expect(D.stale(s, "05", 6001)).toBe(true);
    expect(D.stale(s, "06", 1000)).toBe(false); // no value: nothing to call stale
  });

  it("a slow PID is not stale between two of its own readings: three of its intervals, at least 5 s", () => {
    const D = core();
    let s = started(D);
    // ATRV every 10 s: stale after 30 s.
    s = D.apply(s, "sample", sample("ATRV", 0, 14.1), 0);
    s = D.apply(s, "sample", sample("ATRV", 10_000, 14.1), 10_000);
    expect(D.staleAfterMs(s, "ATRV")).toBe(30_000);
    expect(D.stale(s, "ATRV", 19_000)).toBe(false);
    expect(D.stale(s, "ATRV", 35_000)).toBe(false);
    expect(D.stale(s, "ATRV", 41_000)).toBe(true);
    // A 250 ms PID: the 5 s floor.
    for (let m = 0; m <= 10_000; m += 250) s = D.apply(s, "sample", sample("0C", m, 800), m);
    expect(D.staleAfterMs(s, "0C")).toBe(5000);
    expect(D.stale(s, "0C", 16_000)).toBe(true);
  });

  it("a PID with one sample is stale after 30 s", () => {
    const D = core();
    let s = started(D);
    s = D.apply(s, "sample", sample("05", 1000, 40), 1000);
    expect(D.staleAfterMs(s, "05")).toBe(30_000);
    expect(D.stale(s, "05", 30_000)).toBe(false);
    expect(D.stale(s, "05", 32_000)).toBe(true);
  });
});

describe("DASHBOARD_CORE: rates", () => {
  it("counts a pid's samples a second over the last 30 s", () => {
    const D = core();
    let s = started(D);
    for (let m = 0; m <= 60_000; m += 500) s = D.apply(s, "sample", sample("05", m, 40), m);
    expect(D.rates(s, "05", 60_000)).toBeCloseTo(2, 1);
    expect(D.rates(s, null, 60_000)).toBeCloseTo(2, 1);
  });

  it("early in a log, divides by the time so far, not by 30 s", () => {
    const D = core();
    let s = started(D);
    for (let m = 250; m <= 10_000; m += 250) s = D.apply(s, "sample", sample("06", m, 1), m);
    expect(D.rates(s, "06", 10_000)).toBeCloseTo(4, 1);
  });

  it("is 0 for a pid with no samples and with no log", () => {
    const D = core();
    expect(D.rates(D.newState(), "05", 1000)).toBe(0);
    expect(D.rates(started(D), "05", 1000)).toBe(0);
  });
});

describe("DASHBOARD_CORE: the chart window", () => {
  it("holds the window's points (and one before it, so the line starts at the edge)", () => {
    const D = core();
    let s = started(D);
    for (let m = 0; m <= 100_000; m += 10_000) s = D.apply(s, "sample", sample("05", m, m / 1000), m);
    const w = D.windowSeries(s, "05", 100_000, 30_000);
    expect(w.from).toBe(70_000);
    expect(w.to).toBe(100_000);
    expect(w.segments).toHaveLength(1);
    expect(w.segments[0].map((p: number[]) => p[0])).toEqual([60_000, 70_000, 80_000, 90_000, 100_000]);
  });

  it("breaks the line at a gap and clips the gap to the window", () => {
    const D = core();
    let s = started(D);
    for (const m of [0, 1000, 2000, 9000, 10_000]) s = D.apply(s, "sample", sample("05", m, 50), m);
    s = D.apply(s, "gap", { from: "a", to: "b", m0: 2500, m1: 8500, reason: "timeout", attempts: 1 }, 10_000);
    const w = D.windowSeries(s, "05", 10_000, 9000);
    expect(w.gaps).toEqual([{ m0: 2500, m1: 8500, open: false }]);
    expect(w.segments.map((seg: number[][]) => seg.map((p) => p[0]))).toEqual([[0, 1000, 2000], [9000, 10_000]]);
    const narrow = D.windowSeries(s, "05", 10_000, 3000);
    expect(narrow.gaps).toEqual([{ m0: 7000, m1: 8500, open: false }]);
  });

  it("drops samples older than 15 minutes from memory", () => {
    const D = core();
    let s = started(D);
    for (let m = 0; m <= 20 * 60_000; m += 1000) s = D.apply(s, "sample", sample("05", m, 1), m);
    const p = s.pids["05"];
    expect(p.ms.length - p.start).toBeLessThanOrEqual(15 * 60 + 1);
    const w = D.windowSeries(s, "05", 20 * 60_000, 15 * 60_000);
    expect(w.segments[0][0][0]).toBeGreaterThanOrEqual(5 * 60_000 - 1000);
  });

  it("compacts what it drops: the arrays' real length stays near the window's", () => {
    const D = core();
    let s = started(D);
    // 10 a second for 40 minutes: 24 001 samples, of which 15 minutes (9001) are kept.
    for (let m = 0; m <= 40 * 60_000; m += 100) s = D.apply(s, "sample", sample("05", m, m), m);
    const kept = 15 * 60 * 10 + 1;
    const p = s.pids["05"];
    expect(p.ms.length - p.start).toBeLessThanOrEqual(kept);
    expect(p.ms.length).toBeLessThanOrEqual(2 * kept + 1);
    expect(p.vs.length).toBe(p.ms.length);
    expect(s.req.ms.length).toBeLessThanOrEqual(2 * kept + 1);
    // Values stay paired with their times after compaction.
    const w = D.windowSeries(s, "05", 40 * 60_000, 60_000);
    for (const seg of w.segments) for (const [m, v] of seg) expect(v).toBe(m);
  });
});

describe("DASHBOARD_CORE: thresholds and the dial", () => {
  const coolant = PIDS[0];
  const stft = PIDS[1];
  const volts = PIDS[4];
  const status = PIDS[2];

  it("beyond: strictly past a threshold, as the summary judges it", () => {
    const D = core();
    expect(D.beyond(coolant, 110)).toBeNull();
    expect(D.beyond(coolant, 110.5)).toBe("above");
    expect(D.beyond(stft, -15.1)).toBe("below");
    expect(D.beyond(stft, 14)).toBeNull();
    expect(D.beyond(volts, 12.1)).toBe("below");
    expect(D.beyond(status, 1e9)).toBeNull();
  });

  it("fraction: the dial position, clamped 0 to 1; null with no scale", () => {
    const D = core();
    expect(D.fraction(coolant, 65)).toBeCloseTo(0.5);
    expect(D.fraction(coolant, -40)).toBe(0);
    expect(D.fraction(coolant, 500)).toBe(1);
    expect(D.fraction(stft, 0)).toBeCloseTo(0.5);
    expect(D.fraction(status, 3)).toBeNull();
  });
});

describe("the page", () => {
  const page = renderDashboardPage("TESTNONCE");
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");

  it("carries DASHBOARD_CORE, and its whole script parses", () => {
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts.join("\n")).toContain(DASHBOARD_CORE);
    for (const src of scripts) expect(() => new Script(src)).not.toThrow();
  });

  it("puts the nonce on every script and style tag and has no inline style attribute", () => {
    for (const tag of page.match(/<(script|style)\b[^>]*>/g) ?? []) expect(tag).toContain('nonce="TESTNONCE"');
    expect(page).not.toMatch(/\sstyle\s*=/i);
  });

  it("names no external URL and loads nothing", () => {
    // The SVG namespace is a name, not a resource: createElementNS needs it, and nothing loads it.
    const rest = page.split('"http://www.w3.org/2000/svg"').join("");
    expect(rest).not.toMatch(/https?:\/\//i);
    expect(rest).not.toMatch(/\/\/[a-z0-9-]+\./i);
    expect(page).not.toMatch(/@import|url\(/i);
    expect(page).not.toMatch(/<(link|img|iframe|object|embed)\b/i);
    expect(page).not.toMatch(/\ssrc\s*=/i);
  });

  it("never uses innerHTML, outerHTML, insertAdjacentHTML or document.write, and no eval", () => {
    expect(page).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
  });

  it("opens the event stream and tells a failed reading from a lost stream", () => {
    expect(page).toContain('new EventSource("/events")');
    expect(page).toContain('"readfail"');
  });

  it("offers windows of 2, 5 and 15 minutes, 5 by default", () => {
    expect(page).toContain("var WINDOWS = [2, 5, 15];");
    expect(page).toContain("var windowMin = 5;");
  });
});
