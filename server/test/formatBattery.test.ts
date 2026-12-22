import { describe, expect, it } from "vitest";
import type { JobResult } from "../src/apiTypes.js";
import { cyclesShift, formatBatteryResult, isBatteryResult } from "../src/formatBattery.js";
import { formatJobResult } from "../src/formatEdiabas.js";

const result = (job: string, set: Record<string, unknown>, jobStatus: string | null = "OKAY"): JobResult => ({
  ecu: "N62_TUE",
  job,
  variant: "N62_TUE",
  jobStatus,
  sets: [{}, { ...set, JOB_STATUS: "OKAY" }],
  durationMs: 120,
});

const days = (base: string, vals: number[], unit: string): Record<string, unknown> => {
  const o: Record<string, unknown> = {};
  vals.forEach((v, i) => {
    const k = i === 0 ? `${base}_AKTUELL` : `${base}_VOR_${i}_TAG`;
    o[`${k}_WERT`] = v;
    o[`${k}_EINH`] = unit;
  });
  return o;
};

const info2 = (): Record<string, unknown> => ({
  STAT_BATTERIE_KAPAZITAET_WERT: 90,
  STAT_BATTERIE_KAPAZITAET_EINH: "Ah",
  STAT_SOH_WERT: 87.5,
  STAT_SOH_EINH: "%",
  STAT_SOC_FIT_WERT: 76,
  STAT_SOC_FIT_EINH: "%",
  STAT_TEMP_SAISON_WERT: 11,
  STAT_TEMP_SAISON_EINH: "°C",
  STAT_KALIBRIER_EVENT_CNT_WERT: 4,
  ...days("STAT_Q_SOC", [60, 61, 62, 63, 64, 65], "Ah"),
  ...days("STAT_LADUNGSZUSTAND", [80, 81, 82, 83, 84, 85], "%"),
  ...days("STAT_STARTFAEHIGKEITSGRENZE", [30, 31, 32, 33, 34, 35], "%"),
  STAT_IBS_FEHLERZAEHLER_A_WERT: 0,
  STAT_IBS_FEHLERZAEHLER_B_WERT: 3,
  STAT_KT1_IBS_FEHLERZAEHLER_C_WERT: 0,
});

describe("isBatteryResult", () => {
  it("is true for a PM_INFO_2 set, any key case, status OKAY or absent", () => {
    expect(isBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_2", info2()))).toBe(true);
    expect(isBatteryResult(result("status_systemcheck_pm_info_2", { stat_soh_wert: 1, stat_batterie_kapazitaet_wert: 2 }, null))).toBe(true);
    expect(isBatteryResult(result("STATUS_IBS_MESSWERTE", { STAT_UBATT_IBS_WERT: 12 }, ""))).toBe(true);
  });
  it("is false for another job, another status, or none of the key fields", () => {
    expect(isBatteryResult(result("STATUS_UBATT", info2()))).toBe(false);
    expect(isBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_2", info2(), "ERROR_ECU_REQUEST_OUT_OF_RANGE"))).toBe(false);
    expect(isBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_2", { STAT_SOH_WERT: 1 }))).toBe(false);
  });
  it("leaves a failed job to the generic view, which prints the status", () => {
    const text = formatJobResult(result("STATUS_SYSTEMCHECK_PM_INFO_2", info2(), "ERROR_ECU_REQUEST_OUT_OF_RANGE"));
    expect(text).toContain("job status ERROR_ECU_REQUEST_OUT_OF_RANGE");
    expect(text).toContain("Set 1:");
  });
});

describe("PM_INFO_2", () => {
  const text = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_2", info2()));
  it("starts with the job header", () => {
    expect(text.split("\n")[0]).toBe("N62_TUE STATUS_SYSTEMCHECK_PM_INFO_2: job status OKAY, variant N62_TUE, 120 ms, 2 result sets");
  });
  it("prints the Battery line", () => {
    expect(text).toContain("Battery: capacity 90 Ah, SOH 87.5 %, SOC_FIT 76 %, TEMP_SAISON 11 °C, KALIBRIER_EVENT_CNT 4");
  });
  it("prints three five-day lines", () => {
    expect(text).toContain("Last 5 days (now, -1 … -5 days):");
    expect(text).toContain("  Q_SOC (Ah): 60, 61, 62, 63, 64, 65");
    expect(text).toContain("  LADUNGSZUSTAND (%): 80, 81, 82, 83, 84, 85");
    expect(text).toContain("  STARTFAEHIGKEITSGRENZE (%): 30, 31, 32, 33, 34, 35");
  });
  it("lists non-zero error counters by name and counts the zeros", () => {
    expect(text).toContain("Sensor error counters: IBS_FEHLERZAEHLER_B 3; 2 others 0 (raw: true lists them)");
  });
  it("says when all counters are zero", () => {
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_2", { STAT_SOH_WERT: 1, STAT_BATTERIE_KAPAZITAET_WERT: 2, STAT_IBS_FEHLERZAEHLER_A_WERT: 0, STAT_IBS_FEHLERZAEHLER_B_WERT: "0" }));
    expect(t).toContain("Sensor error counters: all 2 0");
  });
  it("leaves nothing out and no other line when everything is placed", () => {
    expect(text).not.toContain("other:");
    expect(text).not.toContain("Mileage");
  });
});

describe("PM_INFO_1", () => {
  const set = (): Record<string, unknown> => ({
    STAT_BATTERIETAUSCH_LETZTER_WERT: 160935,
    STAT_BATTERIETAUSCH_LETZTER_EINH: "km",
    STAT_BATTERIETAUSCH_ZWEITLETZTER_WERT: 80000,
    STAT_BATTERIETAUSCH_ZWEITLETZTER_EINH: "KM",
    STAT_KM_STAND_AKTUELL_WERT: 200000,
    STAT_KM_STAND_AKTUELL_EINH: "km",
    STAT_KM_STAND_VOR_1_TAG_WERT: 199900,
    STAT_KM_STAND_VOR_1_TAG_EINH: "km",
    STAT_BATTERIELADUNG_BILANZ_WERT: -5,
    STAT_BATTERIELADUNG_BILANZ_EINH: "Ah",
    STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_WERT: 7,
    STAT_ZEIT_IM_LADUNGSBEREICH_0_20_WERT: 2,
    STAT_ZEIT_IM_LADUNGSBEREICH_80_100_WERT: 900,
    STAT_ZEIT_IM_TEMPERATURBEREICH_KALT_WERT: 15,
    STAT_RUHESTROMANALYSE_MODE_WERT: 2,
    STAT_RUHESTROM_AKTUELL: "0x01",
    STAT_RUHESTROM_VOR_1_ZYKLUS: "0x00",
    ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`STAT_RUHESTROM_VOR_${i + 2}_ZYKLEN`, i < 6 ? "0x05" : "0x00"])),
  });
  const text = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", set()));
  it("shows registrations in miles then km", () => {
    expect(text).toContain("Battery replacements registered at: last 100,000 mi (160,935 km); 2nd 49,709 mi (80,000 km)");
  });
  it("shows the fifth field apart from the registrations", () => {
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", { ...set(), STAT_BATTERIETAUSCH_FUENFTLETZTER_WERT: 3780, STAT_BATTERIETAUSCH_FUENFTLETZTER_EINH: "km" }));
    expect(t).not.toMatch(/registered at:[^\n]*5th/);
    expect(t).toContain('FUENFTLETZTER (the SGBD\'s "5th registration"; not a registration: it counts up and resets to 0 at one; meaning unknown): 2,348 mi (3,780 km)');
  });
  it("shows mileage, balance and bands", () => {
    expect(text).toContain("Mileage (now, -1 … -5 days):");
    expect(text).toContain("124,274 mi (200,000 km)");
    expect(text).toContain("Charge balance: balance -5 Ah, discharge engine running 7");
    expect(text).toContain("Hours in charge bands (0–20 … 80–100 %): 0–20 2, 80–100 900");
    expect(text).toContain("Minutes in temperature bands: KALT 15");
  });
  it("prints a stored cycle's German text decoded, with the raw sequence as given", () => {
    const quiet = "0 keine Ruhestromverletzung, keine Standverbraucher aktiv";
    const other = "12 keine Ruhestromverletzung, Standverbraucher Sonstige aktiv";
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", { STAT_BATTERIETAUSCH_LETZTER_WERT: 1, STAT_RUHESTROM_AKTUELL: quiet, STAT_RUHESTROM_VOR_1_ZYKLUS: other, STAT_RUHESTROM_VOR_2_ZYKLEN: quiet, STAT_RUHESTROM_VOR_3_ZYKLEN: other }));
    expect(t).toContain("  now: no violation, no standing consumer\n");
    expect(t).toContain("  3 earlier cycles: 2× no violation, other consumer; 1× no violation, no standing consumer\n");
    expect(t).toContain(`  sequence (now first): ${quiet} ${other}`);
  });

  it("decodes the closed-circuit current and groups the earlier cycles", () => {
    expect(text).toContain("Closed-circuit current, last 32 cycles (mode 2):");
    expect(text).toContain("  now: 80–200 mA, no standing consumer");
    expect(text).toContain("25× no violation, no standing consumer; 6× 80–200 mA, lights");
    expect(text).toContain("  sequence (now first): 0x01 0x00 0x05");
    expect(text).toContain("(decoded with the SGBD's STAT_RUHESTROM table)");
  });
  it("shows a value it cannot decode as given, and decodes 0xFF and numbers", () => {
    const s = { ...set(), STAT_RUHESTROM_AKTUELL: "Ruhestrom aktiv", STAT_RUHESTROM_VOR_1_ZYKLUS: 255, STAT_RUHESTROM_VOR_2_ZYKLEN: "0x1F", STAT_RUHESTROM_VOR_3_ZYKLEN: 16 };
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", s));
    expect(t).toContain("  now: Ruhestrom aktiv");
    expect(t).toContain("1× status unknown");
    expect(t).toContain("1× 0x1F");
    expect(t).toContain("1× 16");
  });
  it("omits the mode when absent", () => {
    const s = set();
    delete s.STAT_RUHESTROMANALYSE_MODE_WERT;
    expect(formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", s))).toContain("Closed-circuit current, last 32 cycles:");
  });
  it("puts an unknown field on other:, and a JOB_STATUS other than OKAY too", () => {
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", { ...set(), STAT_NEU_WERT: 5 }));
    expect(t).toContain("other: STAT_NEU_WERT=5");
    expect(t).not.toContain("JOB_STATUS");
    const t2 = formatBatteryResult({ ...result("STATUS_SYSTEMCHECK_PM_INFO_1", set()), sets: [{ ...set(), JOB_STATUS: "ODD" }] });
    expect(t2).toContain("other: JOB_STATUS=ODD");
  });
});

describe("days whose fields are all ones", () => {
  const NOTE = "  no value: the DME's fields for that day are all ones (day -2, day -3)";
  it("PM_INFO_2: a day all three series hold at their all-ones value is no value in each, with one note", () => {
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_2", {
      ...info2(),
      ...days("STAT_Q_SOC", [60, 61, 1188.386139, 1188.386139, 64, 65], "Ah"),
      ...days("STAT_LADUNGSZUSTAND", [80, 81, 99.60810000000001, 99.60810000000001, 84, 85], "%"),
      ...days("STAT_STARTFAEHIGKEITSGRENZE", [30, 31, 99.60810000000001, 99.60810000000001, 34, 35], "%"),
    }));
    expect(t).toContain(
      [
        "Last 5 days (now, -1 … -5 days):",
        "  Q_SOC (Ah): 60, 61, no value, no value, 64, 65",
        "  LADUNGSZUSTAND (%): 80, 81, no value, no value, 84, 85",
        "  STARTFAEHIGKEITSGRENZE (%): 30, 31, no value, no value, 34, 35",
        NOTE,
        "",
      ].join("\n"),
    );
    expect(t.split(NOTE).length).toBe(2);
    expect(t).not.toContain("other:");
  });
  it("PM_INFO_2: one series at its top value while the others are ordinary prints the number", () => {
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_2", { ...info2(), ...days("STAT_LADUNGSZUSTAND", [80, 99.6081, 82, 83, 84, 85], "%") }));
    expect(t).toContain("  LADUNGSZUSTAND (%): 80, 99.6081, 82, 83, 84, 85");
    expect(t).not.toContain("no value");
  });
  it("PM_INFO_2: with only the LADUNGSZUSTAND series, a day at 99.6081 prints the number", () => {
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_2", { STAT_SOH_WERT: 1, ...days("STAT_LADUNGSZUSTAND", [80, 99.6081, 82], "%") }));
    expect(t).toContain("  LADUNGSZUSTAND (%): 80, 99.6081, 82");
    expect(t).not.toContain("no value");
  });
  it("PM_INFO_1: a mileage day at the all-ones value is no value, with the note", () => {
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", days("STAT_KM_STAND", [100000, 100000, 655350, 655350, 100000, 100000], "km")));
    const km = "62,137 mi (100,000 km)";
    expect(t).toContain(["Mileage (now, -1 … -5 days):", `  ${km}, ${km}, no value, no value, ${km}, ${km}`, NOTE].join("\n"));
  });
  it("PM_INFO_1 with no such day prints the mileage as before", () => {
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", { ...days("STAT_KM_STAND", [200000, 199900], "km"), STAT_BATTERIELADUNG_BILANZ_WERT: -5 }));
    expect(t).toBe(
      [
        "N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1: job status OKAY, variant N62_TUE, 120 ms, 2 result sets",
        "Mileage (now, -1 … -5 days):",
        "  124,274 mi (200,000 km), 124,212 mi (199,900 km)",
        "Charge balance: balance -5",
      ].join("\n"),
    );
  });
});

describe("IBS_MESSWERTE", () => {
  it("prints the Battery sensor line", () => {
    const t = formatBatteryResult(
      result("STATUS_IBS_MESSWERTE", {
        STAT_TBATT_IBS_WERT: 14,
        STAT_TBATT_IBS_EINH: "°C",
        STAT_UBATT_IBS_WERT: 12.4,
        STAT_UBATT_IBS_EINH: "V",
        STAT_IBATT_IBS_WERT: -0.3,
        STAT_IBATT_IBS_EINH: "A",
      }),
    );
    expect(t).toContain("Battery sensor: TBATT 14 °C, UBATT 12.4 V, IBATT -0.3 A");
  });
});

describe("against the previous car read", () => {
  const cyc = (vals: string[]): Record<string, unknown> =>
    Object.fromEntries(vals.map((v, i) => [i === 0 ? "STAT_RUHESTROM_AKTUELL" : i === 1 ? "STAT_RUHESTROM_VOR_1_ZYKLUS" : `STAT_RUHESTROM_VOR_${i}_ZYKLEN`, v]));
  const distinct = Array.from({ length: 32 }, (_, i) => `0x${(i % 16).toString(16)}`.replace(/^0x(\d|[a-f])$/, "0x0$1"));
  // Stored as ISO 8601; printed in this Mac's time zone like every other time in the output.
  const at = new Date(2026, 10, 29, 20, 0, 0).toISOString();
  const atLocal = "2026-11-29 20:00:00";
  const run = (prev: string[], cur: string[]): string =>
    formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", cyc(cur)), { previous: { at, sets: [{}, cyc(prev)] } });

  // Aligned on VOR_1 … VOR_31 only: AKTUELL is the cycle in progress and can change on its own.
  const vor = ["0x01", "0x02", "0x03", "0x04", ...Array(27).fill("0x00")];
  const unique = Array.from({ length: 31 }, (_, i) => `0x${((i * 7) % 31).toString(16).padStart(2, "0")}`);

  it("counts two new cycles", () => {
    const prev = ["0x0e", ...vor];
    const cur = ["0x0f", "0x05", "0x09", ...vor.slice(0, 29)];
    expect(run(prev, cur)).toContain(
      [
        `Sleep cycles since the read of ${atLocal}: 2 new (count exact: 29 cycles overlap)`,
        "  1 80–200 mA, lights",
        "  2 80–200 mA, auxiliary heater",
        "  totals: 1× 80–200 mA, lights; 1× 80–200 mA, auxiliary heater",
      ].join("\n"),
    );
  });
  it("decodes the stored values (code, then the module's German text) by their leading code", () => {
    const de = (c: number) => `${c} ${c ? "Ruhestromverletzung" : "keine Ruhestromverletzung, keine Standverbraucher aktiv"}`;
    const old = unique.map((_, i) => `${(i * 7) % 31} gespeichert`);
    const t = run(["0 jetzt", ...old], ["0 jetzt", de(0), de(1), "x99 kein Code", ...old.slice(0, 28)]);
    expect(t).toContain(
      [
        `Sleep cycles since the read of ${atLocal}: 3 new (count exact: 28 cycles overlap)`,
        "  1 no violation, no standing consumer",
        "  2 80–200 mA, no standing consumer",
        "  3 x99 kein Code",
        "  totals: 1× no violation, no standing consumer; 1× 80–200 mA, no standing consumer; 1× x99 kein Code",
      ].join("\n"),
    );
  });
  it("a change of AKTUELL alone is 0 new cycles", () => {
    expect(run(["0x01", ...unique], ["0x05", ...unique])).toContain(`Sleep cycles since the read of ${atLocal}: 0 new`);
  });
  it("still prints AKTUELL", () => {
    expect(run(["0x01", ...unique], ["0x05", ...unique])).toContain("  now: 80–200 mA, lights");
  });
  it("a repeating sequence gives the smallest shift and says it may be more", () => {
    const z = Array(32).fill("0x00");
    expect(run(z, z)).toContain("0 or more new cycles (the record repeats, so the count cannot be told)");
  });
  it("says so when nothing fits", () => {
    const prev = distinct.map((_, i) => `0x0${i % 7}`);
    const cur = Array.from({ length: 32 }, (_, i) => (i % 2 ? "0x0f" : "0x0e"));
    expect(run(prev, cur)).toContain("more than 23 new cycles, or the record was reset");
  });
  it("23 new cycles is the most that can be counted (8 of 31 overlapping)", () => {
    const fresh = Array.from({ length: 23 }, () => "0x0f");
    expect(run(["0x00", ...unique], ["0x00", ...fresh, ...unique.slice(0, 8)])).toContain(": 23 new (count exact: 8 cycles overlap)\n  1 over 1000 mA, other consumer\n");
    expect(run(["0x00", ...unique], ["0x00", ...fresh, ...unique.slice(0, 8)])).toContain("\n  23 over 1000 mA, other consumer\n  totals: 23× over 1000 mA, other consumer");
    expect(run(["0x00", ...unique], ["0x00", ...fresh, "0x0f", ...unique.slice(0, 7)])).toContain("more than 23 new cycles, or the record was reset");
  });
  it("prints the not-compared reason, and still the other: line", () => {
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", { ...cyc(distinct), STAT_NEU_WERT: 5 }), { notCompared: "no earlier read" });
    expect(t).toContain("Not compared with an earlier read: no earlier read");
    expect(t).toContain("other: STAT_NEU_WERT=5");
  });
  it("PM_INFO_2 shows the previous now values beside today's and no mark", () => {
    const old = { ...info2(), STAT_SOH_WERT: 80, STAT_Q_SOC_AKTUELL_WERT: 50 };
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_2", info2()), { previous: { at, sets: [{}, old] } });
    expect(t).toContain(`Previous car read (${atLocal}): capacity 90 Ah, SOH 80 %`);
    expect(t).toContain("Q_SOC 50 Ah");
    expect(t).not.toMatch(/\bnew\b/);
  });
  it("a weak overlap is not a count (fuse pull: all zero now, one zero before)", () => {
    const prev = ["0x00", "0x05", ...Array(30).fill("0x01")];
    const t = run(prev, Array(32).fill("0x00"));
    expect(t).toContain("more than 23 new cycles, or the record was reset");
    expect(t).not.toContain("31 new");
  });
  it("an overlap of one value is ambiguous; a clean two-new case still counts", () => {
    const z = Array(32).fill("0x00");
    expect(run(z, ["0x00", "0x07", ...Array(30).fill("0x00")])).toContain("1 or more new cycles (the record repeats, so the count cannot be told)");
    const prev2 = [...Array(10).fill("0x03"), ...Array(22).fill("0x00")];
    expect(run(prev2, ["0x05", "0x06", "0x07", ...prev2.slice(1, 30)])).toContain("2 new");
  });
  it("reads with different numbers of completed-cycle values are not compared", () => {
    expect(run(["0x00", "0x01"], distinct)).toContain(`Sleep cycles: not compared: the earlier read (${atLocal}) had 1 completed-cycle value, this one 31.`);
    expect(run([], distinct)).toContain("had 0 completed-cycle values, this one 31.");
  });
  it("a read with AKTUELL only is not compared", () => {
    expect(run(["0x00"], ["0x01"])).toContain("Sleep cycles: not compared: this read has no completed-cycle values (VOR_1 … VOR_31).");
  });
  it("PM_INFO_1 without cycle values still says it did not compare", () => {
    const set = { STAT_BATTERIE_KAPAZITAET_WERT: 90 };
    expect(formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", set), { previous: { at, sets: [{}, cyc(distinct)] } })).toContain(
      "Not compared with an earlier read: this read has no closed-circuit cycle values",
    );
    expect(formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_1", set), { notCompared: "no read from an earlier car session stored" })).toContain(
      "Not compared with an earlier read: no read from an earlier car session stored",
    );
  });
  it("PM_INFO_2 with no comparable fields in the previous read", () => {
    const t = formatBatteryResult(result("STATUS_SYSTEMCHECK_PM_INFO_2", info2()), { previous: { at, sets: [{}] }, notCompared: "x" });
    expect(t).toContain(`Previous car read (${atLocal}): no comparable fields.`);
    expect(t).not.toContain("Not compared");
  });
  it("cyclesShift", () => {
    const a = Array.from({ length: 32 }, (_, i) => `v${i}`);
    expect(cyclesShift(a, ["x", ...a.slice(0, 31)])).toEqual({ shift: 1, ambiguous: false });
    expect(cyclesShift(a, a.map((_, i) => `y${i}`))).toBeNull();
  });
});

describe("PM_INFO_1 with an odometer offset", () => {
  it("prints the mileage history dash first", () => {
    const r = result("STATUS_SYSTEMCHECK_PM_INFO_1", { STAT_KM_STAND_AKTUELL_WERT: 204627, STAT_KM_STAND_AKTUELL_EINH: "km" });
    const t = formatBatteryResult(r, { offsets: { N62_TUE: { km: 7718 } } });
    expect(t).toContain("Mileage (now, -1 … -5 days):\n  dash 122,353 mi (196,909 km); module 127,149 mi (offset 7,718 km from the settings file)");
    expect(formatBatteryResult(r)).toContain("  127,149 mi (204,627 km)");
  });
});
