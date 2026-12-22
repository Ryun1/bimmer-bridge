import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CarEvent } from "../src/carLog.js";
import { visitLogs } from "../src/obd/visitLogs.js";
import { storedVisit, trendUpTo } from "../src/sessionReportInputs.js";
import { SnapshotStore } from "../src/snapshotStore.js";
import { buildVisitReport, saveVisitReport, visitChanges, visitReportNote, type VisitLog, type VisitReport } from "../src/visitReport.js";
import { renderVisitReport } from "../src/visitReportHtml.js";
import { DRIVE_FIXTURE } from "./obd/driveFixture.js";

// Synthetic, no car's (the one scripts/check-public-tree.sh lets through).
const VIN = "WBASYNTH0TEST1234";
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "visit-"));
  await mkdir(join(dir, "sessions"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

type Read = [ecu: string, job: string, args: string, sets: Record<string, unknown>[]];
const session = (start: string, reads: Read[]) =>
  writeFile(
    join(dir, "sessions", `${start.replace(/:/g, "-")}.json`),
    JSON.stringify({ reads: Object.fromEntries(reads.map(([ecu, job, args, sets]) => [`${ecu}:${job}${args ? `:${args}` : ""}`, { ecu, job, args, at: start, variant: null, sets }])) }),
  );
const fault = (code: number, text: string, present = "Fehler momentan vorhanden") => ({ F_ORT_NR: code, F_ORT_TEXT: text, F_VORHANDEN_NR: 0x23, F_VORHANDEN_TEXT: present });
const volts = (v: number): Read => ["N62_TUE", "STATUS_IBS_MESSWERTE", "", [{ STAT_UBATT_IBS_WERT: v, STAT_UBATT_IBS_EINH: "V" }]];

function report(o: { session?: string; vin?: boolean; obdLogs?: VisitLog[] | string | null; events?: CarEvent[] } = {}): VisitReport {
  const store = new SnapshotStore(join(dir, "sessions"));
  const visit = storedVisit(store, o.session, {}, o.events ?? []);
  if ("none" in visit) throw new Error(visit.none);
  const { trend, reads } = trendUpTo(store, dir, visit.cur.start, 10, o.events ?? []);
  return buildVisitReport({
    cur: visit.cur,
    diff: visit.diff,
    prev: visit.prevStart,
    offsets: {},
    trend,
    obdLogs: o.obdLogs ?? null,
    reads: [visit.cur, ...(visit.prev ? [visit.prev] : []), ...reads].flatMap((s) => Object.values(s.reads)),
    showVin: o.vin ?? false,
    now: new Date("2026-12-22T10:00:00Z"),
  });
}

const headings = (html: string) => [...html.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]!.replace(/ since .*/, " since"));

/** Two visits: a fault still there, one gone, one new; a detail; a clean module; idents; a voltage. */
async function twoVisits() {
  await session("2026-12-13T19:00:00Z", [
    ["KGM_60", "FS_LESEN", "", [fault(0x93cc, "keine LIN-Kommunikation"), fault(0x9c7a, "Wasserventil rechts")]],
    ["CAS", "FS_LESEN", "", [{ F_VERSION: 2 }]],
    volts(12.3),
  ]);
  await session("2026-12-15T09:00:00Z", [
    ["KGM_60", "FS_LESEN", "", [fault(0x93cc, "keine LIN-Kommunikation"), { ...fault(0x2ded, "Ruhestrom <b>hoch</b>"), _TEL_ANTWORT: "82F1", F_HEX_CODE: "2DED23" }]],
    ["KGM_60", "FS_LESEN_DETAIL", String(0x2ded), [{ ...fault(0x2ded, "Ruhestrom <b>hoch</b>"), F_HFK: 3, F_UW_KM: 196968, _TEL_ANTWORT: "82F1" }]],
    ["CAS", "FS_LESEN", "", [{ F_VERSION: 2 }]],
    ["CAS", "IDENT", "", [{ ID_BMW_NR: "1234567" }]],
    volts(12.142),
  ]);
}

describe("the visit report", () => {
  it("from two visits, a car log and a drive: every section, in one offline document", async () => {
    await twoVisits();
    await mkdir(join(dir, "logs"));
    await copyFile(DRIVE_FIXTURE, join(dir, "logs", "drive.jsonl"));
    const events = [{ id: "e7", kind: "note", at: "2026-12-14T12:00:00.000Z", note: "new battery terminal", added: "2026-12-14T12:00:00.000Z" }] as unknown as CarEvent[];
    const r = report({ events, obdLogs: visitLogs(join(dir, "logs"), ["2026-12-15T09:00:00Z"]) });
    const html = renderVisitReport(r);
    expect(headings(html)).toEqual(["Faults", "Changes since", "Car log", "Battery and voltage", "OBD logs of the day"]);
    expect(html).toContain("new battery terminal");
    expect(html).not.toContain("[e7]");
    expect(html.match(/<figure>/g)).toHaveLength(3);
    expect(html).not.toMatch(/NaN|undefined|Infinity|\[object/);
    // Offline: nothing that loads, links or runs.
    expect(html).toContain(`content="default-src 'none'; style-src 'unsafe-inline'"`);
    expect(html).not.toMatch(/<script|<link|<img|<iframe|<a |\ssrc=|\shref=|url\(|@import|https?:|\son\w+=/i);
  });

  it("a fault: its code, text, state and detail; no telegram, the raw fields apart; markup is shown as text", async () => {
    await twoVisits();
    const r = report();
    expect(r.faults.empty).toEqual(["CAS"]);
    const [still, fresh] = r.faults.modules[0]!.faults;
    expect(still).toMatchObject({ code: "0x93CC", text: "keine LIN-Kommunikation" });
    // The state once, beside the text.
    expect(still!.state).toMatch(/^present now/);
    expect(still!.lines.join(" ")).not.toContain("present now");
    expect(fresh!.lines.join("\n")).toMatch(/frequency: 3[\s\S]*mi \(196,968 km\)/);
    expect(fresh!.raw).toEqual(["F_HEX_CODE=2DED23"]);
    const html = renderVisitReport(r);
    expect(html).not.toContain("_TEL_");
    expect(html).not.toContain("<b>hoch");
    expect(html).toContain("&#60;b&#62;hoch");
    expect(html).not.toContain("1234567");
    expect(r.otherReads).toBe(2);
  });

  it("the changes: new and gone listed, unchanged and empty modules counted", async () => {
    await twoVisits();
    const { sections } = report().changes;
    const faults = sections.find((s) => s.title === "Faults")!.lines.join("\n");
    expect(faults).toMatch(/^ {2}KGM_60\n {4}new: 0x2DED .*\n {4}gone: 0x9C7A .*\n {2}unchanged: 1 entry, listed above\n {2}nothing stored at either visit: CAS$/);
    expect(sections.at(-1)!.title).toBe("Not compared");
  });

  it("a text it does not know is kept as it is", () => {
    expect(visitChanges("Only this.")).toEqual({ intro: "Only this.", sections: [], carLog: null });
    expect(visitChanges("Intro\n\nMileage\n  Dash: 1 → 2").sections).toEqual([{ title: "Mileage", lines: ["  Dash: 1 → 2"] }]);
  });

  it("no VIN anywhere: from a detail, a note, a log label, another session's read or hex; shown when asked for", async () => {
    const h = [...VIN].map((c) => c.charCodeAt(0).toString(16).toUpperCase()).join(" ");
    await session("2026-12-13T19:00:00Z", [["CAS", "C_FG_LESEN", "", [{ FG_NR: VIN }]], ["CAS", "FS_LESEN", "", []]]);
    await session("2026-12-15T09:00:00Z", [["CAS", "FS_LESEN", "", [{ ...fault(1, `Fehler ${VIN}`), F_X: h, F_Y: "EST1234" }]]]);
    const events = [{ id: "e1", kind: "note", at: "2026-12-14T12:00:00.000Z", note: `car EST1234`, added: "2026-12-14T12:00:00.000Z" }] as unknown as CarEvent[];
    const obdLogs: VisitLog[] = [{ label: `drive ${VIN}`, started: "x", length: "1:00", ended: true, columns: [], points: [] }];
    const html = renderVisitReport(report({ events, obdLogs }));
    expect(html).toContain("[VIN removed]");
    expect(html).not.toMatch(/EST1234/i);
    expect(html).not.toContain(h.slice(-20));
    expect(renderVisitReport(report({ vin: true }))).toContain(`<dt>VIN</dt><dd>not in the stored reads</dd>`.replace("not in the stored reads", VIN));
  });

  it("asked for the VIN with none stored: says so", async () => {
    await twoVisits();
    expect(report({ vin: true }).facts).toContainEqual(["VIN", "not in the stored reads"]);
  });

  it("one visit with nothing stored, nothing to compare and no values: no crash, no empty table", async () => {
    await session("2026-12-15T09:00:00Z", [["CAS", "IDENT", "", [{ A: 1 }]]]);
    const r = report();
    expect(r.trend).toBeNull();
    const html = renderVisitReport(r);
    expect(headings(html)).toEqual(["Faults", "Changes"]);
    expect(html).toContain("No fault memory was read at this visit.");
    expect(html).toContain("No earlier visit is stored to compare with.");
  });

  it("an older visit: no later read and no later hand-kept row in it", async () => {
    await twoVisits();
    await writeFile(join(dir, "trend-seed.json"), JSON.stringify([{ date: "2026-12-10", restingV: 12.5, source: "notes" }, { date: "2026-12-14", restingV: 12.6, source: "notes" }]));
    const t = JSON.stringify(report({ session: "2026-12-13T19:00:00Z" }).trend);
    expect(t).toContain("2026-12-10 (by hand)");
    expect(t).toContain("12.3 V");
    expect(t).not.toMatch(/12\.6|12\.142/);
  });

  it("charts: a flat line, a single reading and a log of gaps only draw something valid or nothing; no line across a gap", async () => {
    await twoVisits();
    const log = (points: VisitLog["points"]): VisitLog => ({ label: "l", started: "s", length: "0:10", ended: false, columns: [{ name: "Coolant", unit: "°C" }], points });
    const pt = (sec: number, v: number | null, gap = false) => ({ sec, gap, values: [v] });
    const draw = (points: VisitLog["points"]) => renderVisitReport(report({ obdLogs: [log(points)] }));
    for (const html of [draw([pt(0, 5), pt(5, 5)]), draw([pt(0, 0)]), draw([pt(0, -40), pt(9, 1e6)])]) {
      expect(html).toContain('class="data"');
      expect(html).not.toMatch(/NaN|Infinity/);
    }
    expect(draw([pt(0, null, true)])).toContain("The log holds no readings to draw.");
    const path = (html: string) => /<path class="data" d="([^"]*)"/.exec(html)![1]!;
    expect(path(draw([pt(0, 1), pt(5, 2), pt(6, null, true), pt(9, 3), pt(10, 4)])).match(/M/g)).toHaveLength(2);
    // 0.2 V is drawn as a small move, not from edge to edge.
    const volts = renderVisitReport(report({ obdLogs: [{ ...log([pt(0, 13.8), pt(5, 14)]), columns: [{ name: "Volts", unit: "V" }] }] }));
    const ys = path(volts).slice(1).split("L").map((a) => Number(a.split(" ")[1]));
    expect(Math.abs(ys[0]! - ys[1]!)).toBeLessThan(20);
    // A bucket without this PID is no gap.
    expect(path(draw([pt(0, 1), pt(5, null), pt(9, 3)])).match(/M/g)).toHaveLength(1);
  });

  it("a logs folder that cannot be read, or a log that cannot, is said and does not fail the report", async () => {
    await writeFile(join(dir, "logs"), "a file");
    expect(visitLogs(join(dir, "logs"), ["2026-12-15T09:00:00Z"])).toMatch(/^The OBD logs could not be read/);
  });

  it("saved beside an existing file, never over it; the answer names what to check", async () => {
    await twoVisits();
    const r = report();
    const a = saveVisitReport(join(dir, "out"), "2026-12-15T09:00:00Z", "one");
    const b = saveVisitReport(join(dir, "out"), "2026-12-15T09:00:00Z", "two");
    expect(a).toMatch(/bridge-visit-2026-12-15-\d{4}\.html$/);
    expect(b).toMatch(/-2\.html$/);
    expect(await readFile(a, "utf8")).toBe("one");
    expect(await readdir(join(dir, "out"))).toHaveLength(2);
    expect(visitReportNote(r, false)).toMatch(/2 entries in 1 module[\s\S]*read the file through before passing it on/);
  });
});
