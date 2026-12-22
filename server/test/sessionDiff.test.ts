import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { eventLine, type CarEvent } from "../src/carLog.js";
import { localTime } from "../src/formatCommon.js";
import { VISIT_GAP_MS } from "../src/readings.js";
import { pickPair } from "../src/sessionDiff.js";
import { allNew, BLOCK3_JOB, block3Sets, earlierRead } from "./kgmBlock3Fixture.js";
import { changes, read, snap, timeline, type SessionSnapshot } from "./stored.js";

const CUR = "2026-12-02T09:00:00Z";
const PREV = "2026-11-29T10:00:00Z";
const local = (iso: string) => localTime(new Date(iso));
const NOT_OCCURRED_NOTE = '  "has not occurred" is the module\'s own state for an entry in its list: the entry is new, but the module does not say the fault has happened.';

const fault = (code: number, text: string, extra: Record<string, unknown> = {}) => ({ F_ORT_NR: code, F_ORT_TEXT: text, ...extra });
const at = (start: string, min: number) => new Date(Date.parse(start) + min * 60_000).toISOString();

/** pickPair over sessions with these starts, each with one read: the starts it picks, or its error. */
function picked(starts: string[], chosen?: string): { cur: string; prev: string } | { error: string } {
  const p = pickPair(timeline(...starts.map((s) => snap(s, [read("CAS", "IDENT", [], s)]))), chosen);
  return "error" in p ? { error: p.error } : { cur: p.cur.start, prev: p.prev.start };
}

describe("pickPair", () => {
  it("compares with the newest session that started at least 6 h earlier", () => {
    expect(VISIT_GAP_MS).toBe(6 * 3_600_000);
    // A drain read split by a pause: two sessions 10 min apart, then one 5 h earlier, then three days.
    const sessions = [CUR, "2026-12-02T08:50:00Z", "2026-12-02T04:00:00Z", PREV, "2026-11-26T10:00:00Z"];
    expect(picked(sessions)).toEqual({ cur: CUR, prev: PREV });
    expect(picked(sessions, "2026-12-02T08:50:00Z")).toEqual({ cur: "2026-12-02T08:50:00Z", prev: PREV });
    // Exactly 6 h is far enough.
    expect(picked([CUR, "2026-12-02T03:00:00Z"])).toEqual({ cur: CUR, prev: "2026-12-02T03:00:00Z" });
    // The previous visit split by a pause too.
    expect(picked([CUR, PREV, "2026-11-29T09:40:00Z", "2026-11-29T03:00:00Z"])).toEqual({ cur: CUR, prev: PREV });

    const one = (s: string) => snap(s, [read("CAS", "IDENT", [], s)]);
    expect(changes(one(CUR), one(PREV), {}).split("\n")[0]).toBe(`Comparing the car session of ${local(CUR)} with ${local(PREV)}.`);
  });

  it("a read split by a pause is merged on each side, the halves never compared with each other", () => {
    const EARLY = "2026-12-02T08:50:00Z";
    const PREV_EARLY = "2026-11-29T09:40:00Z";
    // This read: faults only in the earlier half, KGM only in the later one.
    const curRead = [
      snap(CUR, [read("KGM_60", "FS_LESEN", [fault(0x9c, "Wake-up")], at(CUR, 1))]),
      snap(EARLY, [read("N62_TUE", "FS_LESEN", [fault(0x1234, "Coolant")], at(EARLY, 1)), read("KGM_60", "FS_LESEN", [fault(0x01, "Old")], at(EARLY, 2))]),
    ];
    const prevRead = [snap(PREV, [read("KGM_60", "FS_LESEN", [], at(PREV, 1))]), snap(PREV_EARLY, [read("N62_TUE", "FS_LESEN", [], at(PREV_EARLY, 1))])];
    // The newest read of a name and job wins: the later half's KGM_60 FS_LESEN.
    const text = changes(curRead[0]!, prevRead[0]!, {}, { earlier: [curRead[1]!, prevRead[1]!] });
    expect(text.split("\n")[0]).toBe(`Comparing the read of ${local(EARLY)} (2 car sessions merged) with the read of ${local(PREV_EARLY)} (2 car sessions merged).`);
    expect(text).toContain(`  N62_TUE FS_LESEN (${local(at(PREV_EARLY, 1))} → ${local(at(EARLY, 1))}):\n    new: 0x1234 Coolant`);
    expect(text).toContain(`  KGM_60 FS_LESEN (${local(at(PREV, 1))} → ${local(at(CUR, 1))}):\n    new: 0x009C Wake-up`);
    expect(text).not.toContain("0x0001 Old");
  });

  it("fewer than two usable sessions: says so", () => {
    expect(picked([])).toEqual({ error: expect.stringMatching(/^No car session is stored/) });
    expect(picked([CUR])).toEqual({ error: expect.stringMatching(/^Only one car session is stored/) });
    const near = picked([CUR, "2026-12-02T08:50:00Z"]);
    expect("error" in near && near.error).toContain(`No car session started at least 6 h before the session of ${local(CUR)}`);
    expect("error" in near && near.error).toContain("(1 session less than 6 h before it, part of the same read).");
    const unknown = picked([CUR, PREV], "2026-01-01T00:00:00Z");
    expect("error" in unknown && unknown.error).toContain("No car session started at 2026-01-01T00:00:00Z");
    expect("error" in unknown && unknown.error).toContain(`${CUR} (${local(CUR)})`);
  });
});

describe("diffVisits", () => {
  it("faults new, gone, still", () => {
    const prev = snap(PREV, [
      read("N62_TUE", "FS_LESEN", [fault(0x2ded, "Lambda"), fault(0x2ef4, "Throttle"), { JOB_STATUS: "OKAY" }], at(PREV, 1)),
      read("N62_TUE", "FS_LESEN_DETAIL", [fault(0x2ded, "Lambda", { F_HFK: 3 })], at(PREV, 2), "11757"),
    ]);
    const cur = snap(CUR, [
      read("N62_TUE", "FS_LESEN", [fault(0x2ded, "Lambda"), fault(0x1234, "Coolant")], at(CUR, 1)),
      read("N62_TUE", "FS_LESEN_DETAIL", [fault(0x2ded, "Lambda", { F_HFK: 5 })], at(CUR, 2), "11757"),
    ]);
    const text = changes(cur, prev, {});
    expect(text).toContain(`  N62_TUE FS_LESEN (${local(at(PREV, 1))} → ${local(at(CUR, 1))}):`);
    expect(text).toContain("    new: 0x1234 Coolant");
    expect(text).toContain("    gone: 0x2EF4 Throttle");
    expect(text).toContain(`    still: 0x2DED Lambda; frequency 3 → 5 (FS_LESEN_DETAIL ${local(at(PREV, 2))} → ${local(at(CUR, 2))})`);
    // Faults come before info memory, which was not read in either session.
    expect(text.indexOf("Faults")).toBeLessThan(text.indexOf("Info memory"));
    expect(text).toContain("Info memory\n  not compared: no IS_LESEN read in either session");
  });

  it("a fault's present/stored change, from the module's own words", () => {
    const now = { F_VORHANDEN_NR: 0x23, F_VORHANDEN_TEXT: "Fehler momentan vorhanden und bereits gespeichert" };
    const was = { F_VORHANDEN_NR: 0x21, F_VORHANDEN_TEXT: "Fehler momentan nicht vorhanden, aber bereits gespeichert" };
    const prev = snap(PREV, [read("ZGM_E65", "FS_LESEN", [fault(0x93b2, "Bus", was), fault(0x93cc, "Wake", now), fault(0xa3a0, "Tele", now)], at(PREV, 1))]);
    const cur = snap(CUR, [read("ZGM_E65", "FS_LESEN", [fault(0x93b2, "Bus", now), fault(0x93cc, "Wake", now), fault(0x2ef4, "Thermostat", was)], at(CUR, 1))]);
    const text = changes(cur, prev, {});
    expect(text).toContain("    still: 0x93B2 Bus; not present now, stored → present now, stored");
    expect(text).toContain("    still: 0x93CC Wake (present now, stored)");
    expect(text).toContain("    new: 0x2EF4 Thermostat (not present now, stored)");
    expect(text).toContain("    gone: 0xA3A0 Tele (present now, stored)");
    // No entry that has not occurred: no note.
    expect(text).not.toContain(NOT_OCCURRED_NOTE);
  });

  it("a new entry the module says has not occurred is not printed as new", () => {
    const none = { F_VORHANDEN_NR: 0x00, F_VORHANDEN_TEXT: "Fehler bisher nicht aufgetreten" };
    const prev = snap(PREV, [read("M1", "FS_LESEN", [fault(0x1111, "Old")], at(PREV, 1)), read("M1", "IS_LESEN", [], at(PREV, 2))]);
    const cur = snap(CUR, [
      read("M1", "FS_LESEN", [fault(0x1111, "Old"), fault(0x2222, "Quiet", none)], at(CUR, 1)),
      read("M1", "IS_LESEN", [fault(0x3333, "Info quiet", none)], at(CUR, 2)),
    ]);
    const text = changes(cur, prev, {});
    const [, faultsPart, infoPart] = text.split("\n\n");
    expect(faultsPart).toContain("    new entry, has not occurred: 0x2222 Quiet\n");
    expect(faultsPart).not.toContain("    new: 0x2222");
    expect(faultsPart!.split("\n").at(-1)).toBe(NOT_OCCURRED_NOTE);
    expect(infoPart).toContain("    new entry, has not occurred: 0x3333 Info quiet\n");
    expect(infoPart!.split("\n").at(-1)).toBe(NOT_OCCURRED_NOTE);
  });

  it("a new entry that has not occurred, with a detail read that agrees: the not-occurred line and the note", () => {
    const none = { F_VORHANDEN_NR: 0x00, F_VORHANDEN_TEXT: "Fehler bisher nicht aufgetreten" };
    const prev = snap(PREV, [read("M1", "FS_LESEN", [fault(0x1111, "Old")], at(PREV, 1))]);
    const cur = snap(CUR, [
      read("M1", "FS_LESEN", [fault(0x1111, "Old"), fault(0x2222, "Quiet", none)], at(CUR, 1)),
      read("M1", "FS_LESEN_DETAIL", [fault(0x2222, "Quiet", none)], at(CUR, 2), String(0x2222)),
    ]);
    const text = changes(cur, prev, {});
    const [, faultsPart] = text.split("\n\n");
    expect(faultsPart).toContain("    new entry, has not occurred: 0x2222 Quiet\n");
    expect(faultsPart).not.toContain("the detail read says");
    expect(faultsPart!.split("\n").at(-1)).toBe(NOT_OCCURRED_NOTE);
  });

  it("an entry that had not occurred and is present now is still, with its state change", () => {
    const none = { F_VORHANDEN_NR: 0x00, F_VORHANDEN_TEXT: "Fehler bisher nicht aufgetreten" };
    const now = { F_VORHANDEN_NR: 0x23, F_VORHANDEN_TEXT: "Fehler momentan vorhanden und bereits gespeichert" };
    const prev = snap(PREV, [read("M1", "FS_LESEN", [fault(0x2222, "Quiet", none)], at(PREV, 1))]);
    const cur = snap(CUR, [read("M1", "FS_LESEN", [fault(0x2222, "Quiet", now)], at(CUR, 1))]);
    const text = changes(cur, prev, {});
    expect(text).toContain("    still: 0x2222 Quiet; has not occurred → present now, stored");
    expect(text).not.toContain(NOT_OCCURRED_NOTE);
  });

  it("info frequency change", () => {
    const prev = snap(PREV, [read("KGM_60", "IS_LESEN", [fault(0x9300, "Bus wake", { F_HFK: 2 }), fault(0x9301, "Sleep", { F_HFK: 1 })], at(PREV, 3))]);
    const cur = snap(CUR, [read("KGM_60", "IS_LESEN", [fault(0x9300, "Bus wake", { F_HFK: 9 }), fault(0x9301, "Sleep", { F_HFK: 1 })], at(CUR, 3))]);
    const text = changes(cur, prev, {});
    expect(text).toContain(`  KGM_60 IS_LESEN (${local(at(PREV, 3))} → ${local(at(CUR, 3))}):`);
    expect(text).toContain("    still: 0x9300 Bus wake; frequency 2 → 9");
    expect(text).toContain("    still: 0x9301 Sleep\n");
  });

  it("KGM new rows by module", () => {
    const b3 = (rows: [number, number, string][]) => [
      Object.fromEntries(
        rows.flatMap(([rel, km, name], i) => [
          [`STAT_WECKER_CAN_ID_${i + 1}`, 0x100 + i],
          [`STAT_RELATIVZEIT_BEGINN_WERT_${i + 1}`, rel],
          [`STAT_KM_STAND_WERT_${i + 1}`, km],
          [`STAT_WECKER_SG_ANZAHL_${i + 1}`, 1],
          [`STAT_WECKER_SG_ID_${i + 1}_1`, 0x40],
          [`STAT_WECKER_SG_NAME_${i + 1}_1`, name],
        ]),
      ),
    ];
    const prev = snap(PREV, [read("KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3", b3([[100, 1000, "CAS"]]), at(PREV, 4))]);
    const cur = snap(CUR, [
      read("KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3", b3([[100, 1000, "CAS"], [200, 1008, "CAS"], [300, 1008, "DWA"]]), at(CUR, 4)),
    ]);
    const text = changes(cur, prev, {});
    expect(text).toContain(`  Block 3 (KGM_60, ${local(at(PREV, 4))} → ${local(at(CUR, 4))}): 2 new rows: CAS 1, DWA 1`);
    expect(text).toContain("  not compared: KGM_60 STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1 not read in either session");
  });

  it("sleep cycles new count", () => {
    const cycles = (values: number[]) => [
      Object.fromEntries([["STAT_RUHESTROM_AKTUELL_WERT", 0], ...values.map((v, i) => [i === 0 ? "STAT_RUHESTROM_VOR_1_ZYKLUS_WERT" : `STAT_RUHESTROM_VOR_${i + 1}_ZYKLEN_WERT`, v])]),
    ];
    const old = [0, 1, 0, 2, 0, 0, 1, 0, 3, 0, 1, 2];
    const prev = snap(PREV, [read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", cycles(old), at(PREV, 5))]);
    const cur = snap(CUR, [read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", cycles([2, 1, ...old.slice(0, -2)]), at(CUR, 5))]);
    const text = changes(cur, prev, {});
    expect(text).toContain(
      [
        "Sleep cycles",
        `  N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 (${local(at(PREV, 5))} → ${local(at(CUR, 5))}): 2 new (count exact: 10 cycles overlap)`,
        "    1 200–1000 mA, no standing consumer",
        "    2 80–200 mA, no standing consumer",
        "    totals: 1× 200–1000 mA, no standing consumer; 1× 80–200 mA, no standing consumer",
        "",
      ].join("\n"),
    );
  });

  it("sleep cycles stored as code and German text are decoded by the code", () => {
    const cycles = (values: string[]) => [Object.fromEntries(values.map((v, i) => [i === 0 ? "STAT_RUHESTROM_VOR_1_ZYKLUS" : `STAT_RUHESTROM_VOR_${i + 1}_ZYKLEN`, v]))];
    const old = Array.from({ length: 31 }, (_, i) => `${(i * 7) % 31} gespeichert`);
    const prev = snap(PREV, [read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", cycles(old), at(PREV, 5))]);
    const cur = snap(CUR, [read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", cycles(["1 Ruhestromverletzung 80-200 mA", "0 keine Ruhestromverletzung, keine Standverbraucher aktiv", ...old.slice(0, 29)]), at(CUR, 5))]);
    expect(changes(cur, prev, {})).toContain(
      [
        `  N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 (${local(at(PREV, 5))} → ${local(at(CUR, 5))}): 2 new (count exact: 29 cycles overlap)`,
        "    1 80–200 mA, no standing consumer",
        "    2 no violation, no standing consumer",
        "    totals: 1× 80–200 mA, no standing consumer; 1× no violation, no standing consumer",
      ].join("\n"),
    );
  });

  it("charge counters and the calculated engine-off average under Battery", () => {
    const counters = (charge: number, discharge: number, running: number) => [
      { STAT_BATTERIELADUNG_GESAMT_WERT: charge, STAT_BATTERIELADUNG_GESAMT_EINH: "Ah", STAT_BATTERIEENTLADUNG_GESAMT_WERT: discharge, STAT_BATTERIEENTLADUNG_GESAMT_EINH: "Ah", STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_WERT: running, STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_EINH: "Ah" },
    ];
    const T1 = "2026-12-04T20:13:03Z";
    const T2 = "2026-12-20T22:29:03Z";
    const prev = snap("2026-12-04T20:10:00Z", [read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", counters(832.744, 25.632, 0.878), T1)]);
    const cur = snap("2026-12-20T22:25:00Z", [read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", counters(936.437, 111.266, 4.078), T2)]);
    const text = changes(cur, prev, {});
    const battery = text.split("\n\n").find((s) => s.startsWith("Battery\n"))!;
    expect(battery.split("\n")).toEqual([
      "Battery",
      "  not compared: N62_TUE STATUS_SYSTEMCHECK_PM_INFO_2 not read in either session",
      "  not compared: N62_TUE STATUS_IBS_MESSWERTE not read in either session",
      `  Charge counters, N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 (${local(T1)} → ${local(T2)}):`,
      "    total charge: 832.744 → 936.437 Ah (+103.693)",
      "    total discharge: 25.632 → 111.266 Ah (+85.634)",
      "    discharge with the engine running: 0.878 → 4.078 Ah (+3.2)",
      "    calculated: discharge with the engine off 82.434 Ah over 386.3 h between the reads = 213 mA on average (the hours include any time the engine ran; counters from the DME, the division is the bridge's)",
    ]);

    // A registration between the reads: no average, and why.
    const reset = snap("2026-12-20T22:25:00Z", [read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", counters(2.5, 1.1, 0.2), T2)]);
    const after = changes(reset, prev, {});
    expect(after).toContain("    not calculated: total charge is lower than in the earlier read (a battery registration resets the counters)");
    expect(after).not.toContain("mA on average");
  });

  it("SOC and IBS delta", () => {
    const prev = snap(PREV, [
      read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_2", [{ STAT_Q_SOC_AKTUELL_WERT: 62.5, STAT_Q_SOC_AKTUELL_EINH: "%" }], at(PREV, 6)),
      read("N62_TUE", "STATUS_IBS_MESSWERTE", [{ STAT_UBATT_IBS_WERT: 12.61, STAT_UBATT_IBS_EINH: "V" }], at(PREV, 7)),
      read("KOMB60", "STATUS_GWSZ_ANZEIGE", [{ STAT_GWSZ_ANZEIGE_WERT: 196_900 }], at(PREV, 8)),
    ]);
    const cur = snap(CUR, [
      read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_2", [{ STAT_Q_SOC_AKTUELL_WERT: 55, STAT_Q_SOC_AKTUELL_EINH: "%" }], at(CUR, 6)),
      read("N62_TUE", "STATUS_IBS_MESSWERTE", [{ STAT_UBATT_IBS_WERT: 12.4, STAT_UBATT_IBS_EINH: "V" }], at(CUR, 7)),
      read("KOMB60", "STATUS_GWSZ_ANZEIGE", [{ STAT_GWSZ_ANZEIGE_WERT: 196_988 }], at(CUR, 8)),
    ]);
    const text = changes(cur, prev, {});
    expect(text).toContain(`  SOC, N62_TUE STATUS_SYSTEMCHECK_PM_INFO_2 (${local(at(PREV, 6))} → ${local(at(CUR, 6))}): 62.5 → 55 % (-7.5)`);
    expect(text).toContain(`  IBS voltage, N62_TUE STATUS_IBS_MESSWERTE (${local(at(PREV, 7))} → ${local(at(CUR, 7))}): 12.61 → 12.4 V (-0.21)`);
    expect(text).toContain(`  Dash, KOMB60 STATUS_GWSZ_ANZEIGE (${local(at(PREV, 8))} → ${local(at(CUR, 8))}): 122,347 mi (196,900 km) → 122,402 mi (196,988 km); driven 54 mi (88 km)`);
  });

  it("a read missing on one side says not compared", () => {
    const prev = snap(PREV, [read("N62_TUE", "FS_LESEN", [fault(0x2ded, "Lambda")], at(PREV, 1)), read("N62_TUE", "STATUS_IBS_MESSWERTE", [{ STAT_UBATT_IBS_WERT: 12.6 }], at(PREV, 7))]);
    const cur = snap(CUR, [read("NVE_65", "FS_LESEN", [], at(CUR, 1)), read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_2", [{ STAT_Q_SOC_AKTUELL_WERT: 55 }], at(CUR, 6))]);
    const text = changes(cur, prev, {});
    expect(text).toContain("  not compared: N62_TUE FS_LESEN not read in this session");
    expect(text).toContain("  not compared: NVE_65 FS_LESEN not read in the previous session");
    expect(text).toContain("  not compared: N62_TUE STATUS_SYSTEMCHECK_PM_INFO_2 not read in the previous session");
    expect(text).toContain("  not compared: N62_TUE STATUS_IBS_MESSWERTE not read in this session");
    expect(text).toContain("  not compared: KOMB60 STATUS_GWSZ_ANZEIGE not read in either session");
    expect(text).toContain("Battery\n  not compared: N62_TUE STATUS_SYSTEMCHECK_PM_INFO_2 not read in the previous session\n  not compared: N62_TUE STATUS_IBS_MESSWERTE not read in this session\n  not compared: N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 not read in either session\n");
  });

  it("mileage on the dash scale for a module with an offset", () => {
    const pm1 = (km: number, at: string) => read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", [{ STAT_KM_STAND_AKTUELL_WERT: km, STAT_KM_STAND_AKTUELL_EINH: "km" }], at);
    const text = changes(snap(CUR, [pm1(204_706, at(CUR, 5))]), snap(PREV, [pm1(204_618, at(PREV, 5))]), { N62_TUE: { km: 7718 } });
    expect(text).toContain(
      `  DME, N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 (${local(at(PREV, 5))} → ${local(at(CUR, 5))}): dash 122,347 mi (196,900 km); module 127,143 mi (offset 7,718 km from the settings file) → dash 122,402 mi (196,988 km); module 127,198 mi (offset 7,718 km from the settings file); driven 54 mi (88 km)`,
    );
  });

  it("a module mileage without an offset names its scale", () => {
    const pm1 = (km: number, at: string) => read("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", [{ STAT_KM_STAND_AKTUELL_WERT: km }], at);
    const text = changes(snap(CUR, [pm1(204_706, at(CUR, 5))]), snap(PREV, [pm1(204_618, at(PREV, 5))]), {});
    expect(text).toContain(
      `  DME, N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 (${local(at(PREV, 5))} → ${local(at(CUR, 5))}): 127,143 mi (204,618 km) → 127,198 mi (204,706 km) (module's own scale; no odometerOffsets entry); driven 54 mi (88 km)`,
    );
  });

  it("a newer reading lower than the earlier one is not a distance driven", () => {
    const dash = (km: number, at: string) => read("KOMB60", "STATUS_GWSZ_ANZEIGE", [{ STAT_GWSZ_ANZEIGE_WERT: km }], at);
    const text = changes(snap(CUR, [dash(196_900, at(CUR, 8))]), snap(PREV, [dash(196_988, at(PREV, 8))]), {});
    expect(text).toContain(`: 122,402 mi (196,988 km) → 122,347 mi (196,900 km); lower than the earlier read`);
    expect(text).not.toContain("driven -");
  });
});

describe("KGM block 3 wrap warning in ediabas_changes", () => {
  const sets = block3Sets();
  const run = (earlier: Record<string, unknown>[], now = sets) =>
    changes(snap(CUR, [read("KGM_60", BLOCK3_JOB, now, at(CUR, 4))]), snap(PREV, [read("KGM_60", BLOCK3_JOB, earlier, at(PREV, 4))]), {});

  it("3 rows lost: wrap line, each new row with its time, and the dating note", () => {
    const t = run(earlierRead(sets, 3));
    expect(t).toContain("3 new rows");
    expect(t).toContain("buffer wrapped since the earlier read: 3 of its rows are gone (oldest first: ");
    // The counter advanced 5.3 h against 71 h on the clock: the check fails, times are upper bounds.
    expect(t).toContain(`    no later than ${local(at(CUR, 4)).slice(0, 16)}  KBM\n`);
    expect(t).toContain(`    no later than ${localTime(new Date(Date.parse(at(CUR, 4)) - 135_000)).slice(0, 16)}  KGM\n`);
    expect(t).toContain(`the check against the read of ${local(at(PREV, 4)).slice(0, 16)} failed: `);
    expect(t).not.toContain("cannot be dated");
  });

  it("new rows dated from the stored reads of 04/12 and 20/12: about, and the check named", () => {
    const b3 = (rels: number[], names: string[]) => [
      Object.fromEntries(
        rels.flatMap((rel, i) => [
          [`STAT_WECKER_CAN_ID_${i + 1}`, 0x4e0],
          [`STAT_RELATIVZEIT_BEGINN_WERT_${i + 1}`, rel],
          [`STAT_KM_STAND_WERT_${i + 1}`, 190000 + Math.floor(rel / 1000)],
          [`STAT_WECKER_SG_ANZAHL_${i + 1}`, 1],
          [`STAT_WECKER_SG_ID_${i + 1}_1`, 0x27],
          [`STAT_WECKER_SG_NAME_${i + 1}_1`, names[i] ?? "PGS"],
        ]),
      ),
    ];
    const then = "2026-12-04T20:13:03Z";
    const now = "2026-12-20T22:29:03Z";
    const t = changes(
      snap("2026-12-20T22:20:00Z", [read("KGM_60", BLOCK3_JOB, b3([1759936, 1493916, 1360857, 1328692, 1324758, 369500, 368945], ["KGM", "KBM"]), now)]),
      snap("2026-12-04T20:00:00Z", [read("KGM_60", BLOCK3_JOB, b3([369500, 368945], []), then)]),
      {},
    );
    const m = (iso: string) => local(iso).slice(0, 16);
    expect(t).toContain("5 new rows: PGS 3, KGM 1, KBM 1");
    expect(t).toContain(`    about ${m("2026-12-16T07:37:44Z")}  PGS\n`);
    expect(t).toContain(`    about ${m("2026-12-15T22:41:39Z")}  PGS\n`);
    expect(t).toContain(`    about ${m("2026-12-15T21:36:05Z")}  PGS\n`);
    expect(t).toContain(`    about ${m(now)}  KGM\n`);
    expect(t).toContain(`    Times: the cluster's counter, anchored on the newest row as this read's own wake-up; checked against the read of ${m(then)}: 2 min apart over 16.1 days.`);
    expect(t).not.toContain("cannot be dated");
  });

  it("every earlier row replaced: the gone line", () => expect(run(allNew(sets))).toContain("buffer wrapped since the earlier read: 26 of its rows are gone (oldest first: "));

  it("no change: neither line", () => {
    const t = run(sets);
    expect(t).toContain("no new row");
    expect(t).not.toContain("wrapped");
    expect(t).not.toContain("cannot be dated");
  });
});

describe("one module under two names", () => {
  it("a read through the group and one by the variant's name are compared, under the module's name", () => {
    const prev = snap(PREV, [read("D_MOTOR", "FS_LESEN", [fault(0x2ded, "Lambda")], at(PREV, 1), "", "N62_TUE")]);
    const cur = snap(CUR, [read("N62_TUE", "FS_LESEN", [fault(0x2ded, "Lambda"), fault(0x1234, "Coolant")], at(CUR, 1), "", "N62_TUE")]);
    for (const [c, p, line] of [[cur, prev, "    new: 0x1234 Coolant"], [{ ...prev, start: CUR }, { ...cur, start: PREV }, "    gone: 0x1234 Coolant"]] as const) {
      const text = changes(c, p);
      expect(text).toMatch(/^  N62_TUE FS_LESEN \(/m);
      expect(text).toContain(line);
      expect(text).toContain("    still: 0x2DED Lambda");
      expect(text).not.toContain("D_MOTOR");
      expect(text).not.toMatch(/not compared: \w+ FS_LESEN/);
    }
  });

  it("read under both names in one visit: one section, from the later read", () => {
    const prev = snap(PREV, [read("N62_TUE", "FS_LESEN", [], at(PREV, 1), "", "N62_TUE")]);
    const cur = snap(CUR, [read("N62_TUE", "FS_LESEN", [fault(1, "one")], at(CUR, 1), "", "N62_TUE"), read("D_MOTOR", "FS_LESEN", [fault(2, "two")], at(CUR, 2), "", "N62_TUE")]);
    const text = changes(cur, prev);
    expect(text.match(/ FS_LESEN \(/g)).toHaveLength(1);
    expect(text).toContain("    new: 0x0002 two");
    expect(text).not.toContain("0x0001 one");
  });

  it("the frequency comes from a detail read under the other name", () => {
    const list = (ecu: string, start: string) => read(ecu, "FS_LESEN", [fault(0x2ded, "Lambda")], at(start, 1), "", "N62_TUE");
    const detail = (ecu: string, start: string, n: number) => read(ecu, "FS_LESEN_DETAIL", [fault(0x2ded, "Lambda", { F_HFK: n })], at(start, 2), String(0x2ded), "N62_TUE");
    const text = changes(snap(CUR, [list("D_MOTOR", CUR), detail("N62_TUE", CUR, 5)]), snap(PREV, [list("N62_TUE", PREV), detail("D_MOTOR", PREV, 3)]));
    expect(text).toContain("still: 0x2DED Lambda; frequency 3 → 5");
  });
});

describe("list vs detail note in ediabas_changes (N14)", () => {
  const fx = JSON.parse(readFileSync(new URL("./data/kgm-944d-2026-12-02.json", import.meta.url), "utf8")) as { list: { sets: Record<string, unknown>[] }; detail: { sets: Record<string, unknown>[] } };
  const NOTE = "(the detail read says: not present now, stored; the module sent status 00 in the list and 21 in the detail)";
  it("a detail read before the list read is no contradiction, but its state is printed with its time; new and still", () => {
    const cur = snap(CUR, [read("KGM_60", "IS_LESEN", fx.list.sets, at(CUR, 3)), read("KGM_60", "IS_LESEN_DETAIL", fx.detail.sets, at(CUR, 2), "37965")]);
    const older = `\\(has not occurred\\) \\(a detail read at ${localTime(new Date(at(CUR, 2)))}, before this list, says: not present now, stored\\)`;
    const isNew = changes(cur, snap(PREV, [read("KGM_60", "IS_LESEN", [], at(PREV, 1))]), {});
    expect(isNew).toMatch(new RegExp(`    new: 0x944D .* ${older}`));
    // The module did say it happened, earlier in the session: not a "has not occurred" entry.
    expect(isNew).not.toContain("new entry, has not occurred");
    expect(isNew).not.toContain("the module does not say the fault has happened");
    const still = changes(cur, snap(PREV, [read("KGM_60", "IS_LESEN", fx.list.sets, at(PREV, 1))]), {});
    expect(still).toMatch(new RegExp(`    still: 0x944D .* ${older}`));
    for (const t of [isNew, still]) expect(t).not.toContain("the detail read says");
    // An older detail in the same state says nothing more.
    const same = snap(CUR, [read("KGM_60", "IS_LESEN", fx.list.sets, at(CUR, 3)), read("KGM_60", "IS_LESEN_DETAIL", fx.list.sets, at(CUR, 2), "37965")]);
    expect(changes(same, snap(PREV, [read("KGM_60", "IS_LESEN", [], at(PREV, 1))]), {})).toContain("    new entry, has not occurred: 0x944D");
  });
  it("a list read through the group with its detail read by the module's name: not a \"has not occurred\" entry", () => {
    const cur = snap(CUR, [read("D_KGM", "IS_LESEN", fx.list.sets, at(CUR, 1), "", "KGM_60"), read("KGM_60", "IS_LESEN_DETAIL", fx.detail.sets, at(CUR, 2), "37965", "KGM_60")]);
    const text = changes(cur, snap(PREV, [read("KGM_60", "IS_LESEN", [], at(PREV, 1), "", "KGM_60")]));
    expect(text).toMatch(new RegExp(`    new: 0x944D .*${NOTE.replace(/[()]/g, "\\$&")}`));
    expect(text).not.toContain("new entry, has not occurred");
    expect(text).not.toContain("the module does not say the fault has happened");
  });
  it("a still code whose current list and detail disagree gets the note; new too", () => {
    const prev = snap(PREV, [read("KGM_60", "IS_LESEN", fx.list.sets, at(PREV, 1))]);
    const cur = snap(CUR, [read("KGM_60", "IS_LESEN", fx.list.sets, at(CUR, 1)), read("KGM_60", "IS_LESEN_DETAIL", fx.detail.sets, at(CUR, 2), "37965")]);
    expect(changes(cur, prev, {})).toMatch(new RegExp(`    still: 0x944D .*${NOTE.replace(/[()]/g, "\\$&")}`));
    const prev2 = snap(PREV, [read("KGM_60", "IS_LESEN", [{ F_ORT_NR: 1, F_ORT_TEXT: "x" }], at(PREV, 1))]);
    expect(changes(cur, prev2, {})).toContain(`    new: 0x944D`);
    expect(changes(cur, prev2, {})).toContain(NOTE);
    // The list says "bisher nicht aufgetreten" but the detail read states another state: a new fault, not a "has not occurred" entry.
    const text = changes(cur, prev2, {});
    expect(text).toMatch(new RegExp(`    new: 0x944D .*\\(has not occurred\\) ${NOTE.replace(/[()]/g, "\\$&")}`));
    expect(text).not.toContain("new entry, has not occurred: 0x944D");
    expect(text).not.toContain('"has not occurred" is the module\'s own state');
  });
});

describe("the car log and the earlier reads in ediabas_changes", () => {
  const T0 = "2026-12-04T20:13:03Z";
  const T1 = "2026-12-07T20:13:03Z"; // 3 days on
  const R0 = 369500;
  const DAY = 86_400;
  const m = (iso: string) => local(iso).slice(0, 16);
  const plus = (iso: string, s: number) => new Date(Date.parse(iso) + s * 1000).toISOString();
  const b3 = (rels: number[]) => [
    Object.fromEntries(
      rels.flatMap((rel, i) => [
        [`STAT_WECKER_CAN_ID_${i + 1}`, 0x4e0],
        [`STAT_RELATIVZEIT_BEGINN_WERT_${i + 1}`, rel],
        [`STAT_KM_STAND_WERT_${i + 1}`, 190000 + Math.floor(rel / 1000)],
        [`STAT_WECKER_SG_ANZAHL_${i + 1}`, 1],
        [`STAT_WECKER_SG_ID_${i + 1}_1`, 0x27],
        [`STAT_WECKER_SG_NAME_${i + 1}_1`, "PGS"],
      ]),
    ),
  ];
  const cycles = (values: number[]) => [Object.fromEntries(values.map((v, i) => [i === 0 ? "STAT_RUHESTROM_VOR_1_ZYKLUS_WERT" : `STAT_RUHESTROM_VOR_${i + 1}_ZYKLEN_WERT`, v]))];
  const OLD = [0, 1, 0, 2, 0, 0, 1, 0, 3, 0, 1, 2];
  const NEW3 = [2, 0, 1, ...OLD.slice(0, -3)];
  const PM1 = "STATUS_SYSTEMCHECK_PM_INFO_1";
  const prevReads = (rels = [R0, R0 - 555]) => [read("KGM_60", BLOCK3_JOB, b3(rels), T0), read("N62_TUE", PM1, cycles(OLD), T0), read("PGS_65_2", "FS_LESEN", [], T0)];
  const curReads = (rels = [R0 + 3 * DAY, R0 + 2 * DAY, R0 + DAY, R0, R0 - 555]) => [read("KGM_60", BLOCK3_JOB, b3(rels), T1), read("N62_TUE", PM1, cycles(NEW3), T1), read("DWA_E65", "FS_LESEN", [], T1)];
  const ev = (id: string, at: string, kind: CarEvent["kind"], extra: Partial<CarEvent> = {}): CarEvent => ({ id, at, day: false, kind, added: "2026-12-21T00:40:11Z", ...extra });
  const F51 = ev("e1", "2026-12-05", "fuse_out", { day: true, item: "F51", modules: ["DWA_E65"] });
  const F36 = ev("e2", plus(T0, 1.5 * DAY), "fuse_out", { item: "F36", modules: ["PGS_65_2"] });
  const LOG = [F51, F36];
  const strip = (e: CarEvent) => eventLine(e).replace(/ {2}\[e\d+\]$/, "");

  it("a Car log section after the first line: the events between the reads and the fuses out at each", () => {
    const t = changes(snap(T1, curReads()), snap(T0, prevReads()), {}, { carLog: LOG });
    const parts = t.split("\n\n");
    expect(parts[1]!.split("\n")).toEqual([
      "Car log",
      `  between the reads of ${m(T0)} and ${m(T1)}:`,
      `    ${eventLine(F51)}`,
      `    ${eventLine(F36)}`,
      `  out at ${m(T0)}:`,
      "    no fuse logged as out",
      `  out at ${m(T1)}:`,
      `    F36 since ${m(F36.at)} (PGS_65_2)`,
      "    F51 since 2026-12-05 (time not given) (DWA_E65) — but DWA_E65 answered in this session: log fuse_in if the fuse is back",
    ]);
    // The module the log has unpowered, not read in this session, carries the fuse.
    expect(t).toContain(`  not compared: PGS_65_2 FS_LESEN not read in this session (F36 out since ${m(F36.at)}, car log)\n`);
    // DWA_E65 was powered at the earlier read: nothing added.
    expect(t).toContain("  not compared: DWA_E65 FS_LESEN not read in the previous session\n");
    // A dated new row carries the fuses out at its time.
    expect(t).toContain(`    about ${m(T1)}  PGS; out: F36, F51\n`);
    expect(t).toContain(`    about ${m(plus(T0, DAY))}  PGS; out: F51\n`);
    expect(t).not.toMatch(/NaN|Invalid Date/);
  });

  it("sleep windows: 3 new cycles and 3 sleeps are paired in order, with the fuses out and the fuse events inside", () => {
    const t = changes(snap(T1, curReads()), snap(T0, prevReads()), {}, { carLog: LOG });
    const sleep = t.split("\n\n").find((s) => s.startsWith("Sleep cycles\n"))!;
    expect(sleep.split("\n").slice(-4)).toEqual([
      "  estimate, paired in order (wake-up rows under 60 min apart are one wake-up):",
      `    1 200–1000 mA, no standing consumer: about ${m(plus(T0, 2 * DAY))} → ${m(T1)}; out: F36, F51`,
      `    2 no violation, no standing consumer: about ${m(plus(T0, DAY))} → ${m(plus(T0, 2 * DAY))}; out: F51; then ${strip(F36)}`,
      `    3 80–200 mA, no standing consumer: about ${m(T0)} → ${m(plus(T0, DAY))}; then ${strip(F51)}`,
    ]);
    // Without a log: the same windows, no out or then part.
    const plain = changes(snap(T1, curReads()), snap(T0, prevReads()), {});
    expect(plain).toContain(`    1 200–1000 mA, no standing consumer: about ${m(plus(T0, 2 * DAY))} → ${m(T1)}\n`);
  });

  it("sleep windows: 3 new cycles and 2 sleeps are not paired; nor when block 3 wrapped", () => {
    const two = changes(snap(T1, curReads([R0 + 3 * DAY, R0 + 2 * DAY, R0, R0 - 555])), snap(T0, prevReads()), {});
    expect(two).toContain("  not paired with wake-ups: 3 new cycles, 2 sleeps between dated wake-ups");
    expect(two).not.toContain("paired in order");
    const wrapped = changes(snap(T1, curReads()), snap(T0, prevReads([R0, R0 - 555, R0 - 9999])), {});
    expect(wrapped).toContain("  not paired with wake-ups: block 3 wrapped since the earlier read (rows are missing)");
    expect(wrapped).not.toContain("paired in order");
  });

  it("the shape of the owner's reads: drain lines compare with the newest earlier session holding the read, and say so; faults with the previous", () => {
    const S1 = "2026-12-04T20:12:38Z";
    const S2 = "2026-12-13T19:09:51Z";
    const S3 = "2026-12-20T22:28:58Z";
    const counters = (d: number) => ({ STAT_BATTERIEENTLADUNG_GESAMT_WERT: d, STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_WERT: 1, STAT_BATTERIELADUNG_GESAMT_WERT: 900 });
    const s1 = snap(S1, [
      read("KGM_60", BLOCK3_JOB, b3([R0, R0 - 555]), at(S1, 1)),
      read("N62_TUE", PM1, [{ ...cycles(OLD)[0], ...counters(20) }], at(S1, 1)),
      read("N62_TUE", "FS_LESEN", [fault(0x2ded, "Lambda")], at(S1, 2)),
    ]);
    const s2 = snap(S2, [read("N62_TUE", "FS_LESEN", [fault(0x2ded, "Lambda"), fault(0x1234, "Coolant")], at(S2, 2))]);
    const s3 = snap(S3, [
      read("KGM_60", BLOCK3_JOB, b3([R0 + 10 * DAY, R0]), at(S3, 1)),
      read("N62_TUE", PM1, [{ ...cycles(NEW3)[0], ...counters(100) }], at(S3, 1)),
      read("N62_TUE", "FS_LESEN", [fault(0x2ded, "Lambda")], at(S3, 2)),
    ]);
    const t = changes(s3, s2, {}, { earlier: [s1] });
    const note = ` (not read in the session of ${m(S2)})`;
    expect(t).toContain(`  N62_TUE FS_LESEN (${local(at(S2, 2))} → ${local(at(S3, 2))}):\n    gone: 0x1234 Coolant`);
    expect(t).toContain(`  Block 3 (KGM_60, ${local(at(S1, 1))} → ${local(at(S3, 1))})${note}: 1 new row: PGS 1`);
    expect(t).toContain(`  N62_TUE ${PM1} (${local(at(S1, 1))} → ${local(at(S3, 1))})${note}: 3 new (count exact`);
    expect(t).toContain(`  Charge counters, N62_TUE ${PM1} (${local(at(S1, 1))} → ${local(at(S3, 1))})${note}:`);
    expect(t).not.toContain("not read in the previous session");
    // Without earlier: as before.
    expect(changes(s3, s2, {})).toContain(`  not compared: N62_TUE ${PM1} not read in the previous session`);
  });

  it("a module not read in the previous session is checked at that session's time, not at an older stand-in's", () => {
    const S1 = "2026-12-04T20:12:38Z";
    const S2 = "2026-12-13T19:09:51Z";
    const S3 = "2026-12-20T22:28:58Z";
    const s1 = snap(S1, [read("N62_TUE", PM1, cycles(OLD), at(S1, 1))]);
    const s2 = snap(S2, [read("N62_TUE", "FS_LESEN", [], at(S2, 1))]);
    const s3 = snap(S3, [read("N62_TUE", PM1, cycles(NEW3), at(S3, 1)), read("N62_TUE", "FS_LESEN", [], at(S3, 2)), read("DWA_E65", "FS_LESEN", [], at(S3, 3))]);
    // Pulled after the stand-in read of 04/12, before the previous session of 13/12.
    const pulled = ev("e1", "2026-12-12T10:00:00Z", "fuse_out", { item: "F51", modules: ["DWA_E65"] });
    const t = changes(s3, s2, {}, { carLog: [pulled], earlier: [s1] });
    expect(t).toContain(`  between the reads of ${m(at(S1, 1))} and ${m(at(S3, 3))}:`);
    expect(t).toContain(`  not compared: DWA_E65 FS_LESEN not read in the previous session (F51 out since ${m(pulled.at)}, car log)\n`);
  });

  it("a one-off job read whose only earlier copy is 60 days old does not move the Car log section's start", () => {
    const S0 = "2026-10-14T19:09:51Z";
    const S2 = "2026-12-13T19:09:51Z";
    const S3 = "2026-12-20T22:28:58Z";
    const s0 = snap(S0, [read("NVE_65", "IDENT", [{ ID_SG_ADR: 0x5e }], at(S0, 1))]);
    const s2 = snap(S2, [read("N62_TUE", "FS_LESEN", [], at(S2, 1))]);
    const s3 = snap(S3, [read("N62_TUE", "FS_LESEN", [], at(S3, 1)), read("NVE_65", "IDENT", [{ ID_SG_ADR: 0x5e }], at(S3, 2))]);
    const pulled = ev("e1", "2026-12-15T10:00:00Z", "fuse_out", { item: "F51", modules: ["DWA_E65"] });
    const t = changes(s3, s2, {}, { carLog: [pulled], earlier: [s0] });
    expect(t).toContain(`  between the reads of ${m(at(S2, 1))} and ${m(at(S3, 2))}:`);
    expect(t).not.toContain(m(at(S0, 1)));
  });

  it("sleep windows: not paired when block 3 and PM_INFO_1 come from different reads, or when no row is dated", () => {
    const late = [read("KGM_60", BLOCK3_JOB, b3([R0, R0 - 555]), T0), read("N62_TUE", PM1, cycles(OLD), plus(T0, 7 * 3600))];
    expect(changes(snap(T1, curReads()), snap(T0, late), {})).toContain(`\n  not paired with wake-ups: block 3 and ${PM1} come from different reads\n`);
    // The newest row, the anchor, holds a placeholder counter: nothing is dated.
    const undated = changes(snap(T1, curReads([0xffffffff, R0, R0 - 555])), snap(T0, prevReads()), {});
    expect(undated).toContain("\n  not paired with wake-ups: 3 new cycles; not dated: the newest row, the anchor, has no counter.\n");
  });

  it("with an empty log the text is the same as without one", () => {
    const pairs: [SessionSnapshot, SessionSnapshot][] = [
      [snap(T1, curReads()), snap(T0, prevReads())],
      [snap(T1, curReads([R0 + 3 * DAY, R0])), snap(T0, prevReads([R0, R0 - 555, R0 - 9999]))],
      [snap(CUR, [read("N62_TUE", "FS_LESEN", [fault(0x2ded, "Lambda")], at(CUR, 1))]), snap(PREV, [read("PGS_65_2", "FS_LESEN", [], at(PREV, 1))])],
    ];
    for (const [c, p] of pairs) {
      expect(changes(c, p, {}, { carLog: [] })).toBe(changes(c, p, {}));
    }
  });

  it("the IBS voltage prints at most 3 decimals", () => {
    const ibs = (v: number, when: string) => read("N62_TUE", "STATUS_IBS_MESSWERTE", [{ STAT_UBATT_IBS_WERT: v, STAT_UBATT_IBS_EINH: "V" }], when);
    const t = changes(snap(CUR, [ibs(11.955, at(CUR, 7))]), snap(PREV, [ibs(12.068000000000001, at(PREV, 7))]), {});
    expect(t).toContain(`  IBS voltage, N62_TUE STATUS_IBS_MESSWERTE (${local(at(PREV, 7))} → ${local(at(CUR, 7))}): 12.068 → 11.955 V (-0.113)`);
  });
});
