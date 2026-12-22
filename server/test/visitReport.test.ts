import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CarEvent } from "../src/carLog.js";
import { visitLogs } from "../src/obd/visitLogs.js";
import { timelineOf } from "../src/readings.js";
import { storedVisit, trendUpTo, visitStore } from "../src/sessionReportInputs.js";
import { SessionLog } from "../src/sessionLog.js";
import { buildVisitReport, saveVisitReport, visitChanges, visitReportNote, type VisitLog, type VisitReport } from "../src/visitReport.js";
import { renderVisitReport } from "../src/visitReportHtml.js";
import { maskDeep, maskVin } from "../src/vinMask.js";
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
  // As the tool does it (server.ts).
  const { store, vins } = visitStore(new SessionLog(join(dir, "sessions")), o.vin ?? false);
  const events = o.vin ? (o.events ?? []) : maskDeep(o.events ?? [], vins);
  const tl = timelineOf(store);
  const visit = storedVisit(tl, o.session, {}, events);
  if ("none" in visit) throw new Error(visit.none);
  return buildVisitReport({
    cur: visit.cur,
    diff: visit.changes ?? visit.diff,
    prev: visit.prevStart,
    offsets: {},
    trend: trendUpTo(tl, dir, visit.cur.start, 10, events),
    obdLogs: o.obdLogs ?? null,
    vins,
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
    expect(visitChanges({ intro: "Intro", carLog: null, sections: [{ title: "Mileage", lines: ["  Dash: 1 → 2"] }] }).sections).toEqual([{ title: "Mileage", lines: ["  Dash: 1 → 2"] }]);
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
    expect(renderVisitReport(report({ vin: true }))).toContain(`<dt>VIN</dt><dd>${VIN}</dd>`);
  });

  it("a VIN at a view's length limit is gone whole, and one known from another session only is found", async () => {
    await session("2026-12-15T09:00:00Z", [["CAS", "FS_LESEN", "", [{ ...fault(1, `${"x".repeat(283)} ${VIN}`), F_UW1_TEXT: "t", F_UW1_WERT: `${"y".repeat(43)} ${VIN}`, F_Z: `Schluessel ${VIN.slice(-7)}` }]]]);
    await session("2026-12-20T09:00:00Z", [["CAS", "STATUS_X", "", [{ OTHER_NAME: `${VIN}7` }]]]);
    await mkdir(join(dir, "logs"));
    await writeFile(join(dir, "logs", "a.jsonl"), `${JSON.stringify({ type: "header", format: "bimmer-bridge-obdlog", version: 1, session: "a", started: "2026-12-15T09:30:00.000Z", label: `${"z".repeat(44)} ${VIN}`, preset: "warmup" })}\n`);
    const obdLogs = visitLogs(join(dir, "logs"), ["2026-12-15T09:00:00Z"], (t) => maskVin(t, []));
    const events = [{ id: "e1", kind: "note", at: "2026-12-14T12:00:00.000Z", note: `${"n".repeat(180)} ${VIN}`, added: "2026-12-14T12:00:00.000Z" }] as unknown as CarEvent[];
    const html = renderVisitReport(report({ session: "2026-12-15T09:00:00Z", obdLogs, events }));
    expect(html).not.toMatch(/WBASY|EST1234/i);
  });

  it("a module read by its name and through its group is one; a repeated code is one entry", async () => {
    await session("2026-12-15T09:00:00Z", [["KGM_60", "FS_LESEN", "", [fault(1, "a"), fault(1, "a")]]]);
    const file = join(dir, "sessions", "2026-12-15T09-00-00Z.json");
    const s = JSON.parse(await readFile(file, "utf8")) as { reads: Record<string, unknown> };
    s.reads["KGM_60:FS_LESEN_DETAIL:1"] = { ecu: "KGM_60", job: "FS_LESEN_DETAIL", args: "1", at: "2026-12-15T09:00:00Z", variant: null, sets: [{ ...fault(1, "a"), F_HFK: 9 }] };
    s.reads["D_KGM:FS_LESEN"] = { ecu: "D_KGM", job: "FS_LESEN", args: "", at: "2026-12-15T09:01:00Z", variant: "KGM_60", sets: [fault(1, "a")] };
    await writeFile(file, JSON.stringify(s));
    expect(report().facts).toEqual(expect.arrayContaining([["Modules read for faults", "1"], ["Faults stored", "1 entry in 1 module: 1 present at the read"]]));
    // Its detail was read under the other name.
    expect(report().faults.modules[0]!.faults[0]!.lines.join()).toMatch(/its detail was read 2026-12-15 \d\d:00:00, before this list.*frequency: 9/);
  });

  it("the figures: not read is not none; an entry with no state, or one that has not occurred, is said", async () => {
    await session("2026-12-15T09:00:00Z", [["CAS", "IDENT", "", [{ A: 1 }]]]);
    expect(report().facts).toContainEqual(["Faults stored", "not read at this visit"]);
    await session("2026-12-15T09:00:00Z", [["CAS", "FS_LESEN", "", [{ F_ORT_NR: 1, F_ORT_TEXT: "a" }, fault(2, "b", "Fehler bisher nicht aufgetreten")]]]);
    expect(report().facts.find(([k]) => k === "Faults stored")![1]).toMatch(/^2 entries in 1 module: 0 present at the read, .*1 with no state given$/);
  });

  it("a fault its detail read stated before the list denied it is not counted or listed as one that has not occurred", async () => {
    await session("2026-12-01T09:00:00Z", [["KGM_60", "IS_LESEN", "", []], ["KGM_60", "FS_LESEN", "", []]]);
    await session("2026-12-15T09:00:00Z", [["KGM_60", "FS_LESEN", "", [fault(1, "a", "Fehler bisher nicht aufgetreten"), fault(2, "b", "Fehler bisher nicht aufgetreten")]]]);
    const file = join(dir, "sessions", "2026-12-15T09-00-00Z.json");
    const s = JSON.parse(await readFile(file, "utf8")) as { reads: Record<string, unknown> };
    const detail = (at: string) => ({ ecu: "KGM_60", job: "FS_LESEN_DETAIL", args: "1", at, variant: null, sets: [fault(1, "a", "Fehler momentan nicht vorhanden, aber gespeichert")] });
    for (const at of ["2026-12-15T08:59:00Z", "2026-12-15T09:01:00Z"]) {
      s.reads["KGM_60:FS_LESEN_DETAIL:1"] = detail(at);
      await writeFile(file, JSON.stringify(s));
      const r = report();
      expect(r.facts).toContainEqual(["Faults stored", "2 entries in 1 module: 0 present at the read, 1 the module lists as not having occurred, 1 listed so though the detail read says otherwise"]);
      const lines = r.changes.sections.find((x) => x.title === "Faults")!.lines.join("\n");
      expect(lines).toMatch(/ {4}new: 0x0001 a .*says: not present now, stored/);
      expect(lines).toContain("    new entry, has not occurred: 0x0002 b");
      const own = r.faults.modules[0]!.faults[0]!.lines.join("\n");
      if (at < "2026-12-15T09") expect(own).toMatch(/its detail was read 2026-12-15 \d\d:59:00, before this list, and says: not present now, stored/);
      else expect(own).toContain("the detail read says: not present now, stored");
    }
  });

  it("a stored visit gives the earlier block-3 read its changes were checked against, and why there are none", async () => {
    const block3: Read = ["KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3", "", [{ STAT_WECKER_CAN_ID_1: 0x4e0, STAT_RELATIVZEIT_BEGINN_WERT_1: 5000 }]];
    await session("2026-12-01T09:00:00Z", [block3]);
    await session("2026-12-13T19:00:00Z", [["CAS", "FS_LESEN", "", []]]);
    await session("2026-12-15T09:00:00Z", [block3]);
    const tl = timelineOf(new SessionLog(join(dir, "sessions")));
    // The visit before lacks it: the newest earlier one, as in the changes.
    const v = storedVisit(tl, undefined, {}, []);
    if ("none" in v) throw new Error(v.none);
    expect(v.prevStart).toBe("2026-12-13T19:00:00Z");
    expect(v.block3Previous!(v.cur.readings()[0]!)).toMatchObject({ reading: { at: Date.parse("2026-12-01T09:00:00Z") } });
    expect(storedVisit(tl, "2026-12-01T09:00:00Z", {}, [])).toMatchObject({ diff: "No earlier visit is stored to compare with.", why: expect.stringMatching(/^Only one car session is stored before this one/) });
  });

  it("a module the visit before did not read: says what it is compared with, or why it is not", async () => {
    await session("2026-12-01T09:00:00Z", [["KGM_60", "FS_LESEN", "", [fault(7, "old")]]]);
    await session("2026-12-13T19:00:00Z", [["CAS", "FS_LESEN", "", []]]);
    await session("2026-12-15T09:00:00Z", [["KGM_60", "FS_LESEN", "", [fault(1, "new one")]]]);
    const lines = report().changes.sections.find((s) => s.title === "Faults")!.lines;
    expect(lines).toContainEqual(expect.stringMatching(/^ {2}KGM_60 \(not read at the visit before; compared with 2026-12-01 \d\d:00:00\)$/));
    expect(lines).toContain("  not compared: CAS FS_LESEN not read in this session");
    const out = "  not compared: DWA FS_LESEN not read in this session (F51 out)";
    const only = visitChanges({ intro: "I", carLog: null, sections: [{ title: "Faults", lines: [out], memory: { modules: [out] } }] });
    expect(only.sections).toEqual([{ title: "Faults", lines: ["  not compared: DWA FS_LESEN not read in this session (F51 out)"] }]);
  });

  it("with two VINs in the store, a visit shows its own or none", async () => {
    const other = VIN.replace("1234", "5678");
    await session("2026-12-01T09:00:00Z", [["CAS", "FS_LESEN", "", []]]);
    await session("2026-12-13T19:00:00Z", [["CAS", "C_FG_LESEN", "", [{ FG_NR: other }]]]);
    await session("2026-12-15T09:00:00Z", [["CAS", "C_FG_LESEN", "", [{ FG_NR: VIN }]]]);
    expect(report({ vin: true, session: "2026-12-13T19:00:00Z" }).facts).toContainEqual(["VIN", other]);
    expect(report({ vin: true, session: "2026-12-01T09:00:00Z" }).facts).toContainEqual(["VIN", "not in this visit's reads"]);
  });

  it("asked for the VIN with none stored: says so", async () => {
    await twoVisits();
    expect(report({ vin: true }).facts).toContainEqual(["VIN", "not in this visit's reads"]);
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
    expect(visitReportNote(r, false)).toMatch(/2 entries in 1 module: 2 present at the read[\s\S]*read the file through before passing it on/);
  });
});
