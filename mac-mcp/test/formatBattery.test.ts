import { describe, expect, it } from "vitest";
import type { JobResult } from "../src/agentClient.js";
import { formatBatteryResult, isBatteryResult } from "../src/formatBattery.js";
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
