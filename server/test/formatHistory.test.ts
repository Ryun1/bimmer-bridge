import { describe, expect, it } from "vitest";
import type { CarEvent } from "../src/carLog.js";
import type { JobResult } from "../src/apiTypes.js";
import { formatJobResult } from "../src/formatEdiabas.js";
import { addressNames, BLOCK3_CAPACITY, formatHistoryResult, isHistoryResult, parseBlock, wrapLines } from "../src/formatHistory.js";
import { localTime } from "../src/formatCommon.js";
import { allNew, BLOCK3_JOB, block3Sets, earlierRead } from "./kgmBlock3Fixture.js";

/**
 * Fixtures built from the result names decoded offline from KGM_60.prg (docs/history/specs/
 * 2026-11-30-drain-read-feedback.md); no raw car output has been seen, so the parser is tolerant
 * and these can be replaced with a real read.
 */

const B1 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1";
const B2 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_2";
const B3 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";

const result = (job: string, sets: Record<string, unknown>[], jobStatus: string | null = "OKAY"): JobResult => ({
  ecu: "KGM_60",
  job,
  variant: "KGM_60",
  jobStatus,
  sets,
  durationMs: 90,
});

const hex = (n: number, w = 2): string => n.toString(16).toUpperCase().padStart(w, "0");

interface W {
  can: number;
  senders: [number, string][];
  km: number;
  rel: number;
}

/** One block 3 record `xx` (suffix as given) with its senders `_xx_i`. */
function wecker(xx: string, w: W, slots = 2): Record<string, unknown> {
  const o: Record<string, unknown> = {
    [`STAT_WECKER_CAN_ID_${xx}`]: w.can,
    [`STAT_WECKER_CAN_ID_HEX_${xx}`]: `0x${hex(w.can, 3)}`,
    [`STAT_WECKER_SG_ANZAHL_${xx}`]: w.senders.length,
    [`STAT_RELATIVZEIT_BEGINN_WERT_${xx}`]: w.rel,
    [`STAT_RELATIVZEIT_BEGINN_EINH_${xx}`]: "s",
    [`STAT_KM_STAND_WERT_${xx}`]: w.km,
    [`STAT_KM_STAND_EINH_${xx}`]: "km",
  };
  for (let i = 1; i <= slots; i++) {
    const s = w.senders[i - 1];
    o[`STAT_WECKER_SG_ID_${xx}_${i}`] = s ? s[0] : 0;
    o[`STAT_WECKER_SG_ID_HEX_${xx}_${i}`] = `0x${hex(s ? s[0] : 0)}`;
    o[`STAT_WECKER_SG_NAME_${xx}_${i}`] = s ? s[1] : "";
  }
  return o;
}

const PGS: [number, string] = [0x27, "PGS"];
const KBM: [number, string] = [0x72, "KBM"];
const CAS: [number, string] = [0x40, "CAS"];

/** 26 records: 9 PGS, 3 KBM, 1 PGS/CAS shared, the rest unused (all zero). */
function block3Records(shift = 0): W[] {
  const out: W[] = [];
  for (let i = 0; i < 26; i++) {
    const n = i + shift;
    if (i < 9) out.push({ can: 0x4e0, senders: [PGS], km: 160000 + n * 8, rel: 100000 + n * 600 });
    else if (i < 12) out.push({ can: 0x4f2, senders: [KBM], km: 160000 + n * 8, rel: 100000 + n * 600 });
    else if (i === 12) out.push({ can: 0x130, senders: [PGS, CAS], km: 160000 + n * 8, rel: 100000 + n * 600 });
    else out.push({ can: 0, senders: [], km: 0, rel: 0 });
  }
  return out;
}

const block3 = (records: W[], pad = true): JobResult =>
  result(B3, [Object.assign({}, ...records.map((w, i) => wecker(pad ? String(i + 1).padStart(2, "0") : String(i + 1), w))), { JOB_STATUS: "OKAY" }]);

function block1(addrs: number[]): JobResult {
  const o: Record<string, unknown> = {};
  addrs.forEach((a, i) => {
    const n = i + 1;
    o[`STAT_DATENSATZ_${n}`] = `Datensatz ${n}`;
    o[`STAT_VERURSACHER_${n}`] = a;
    o[`STAT_VERURSACHER_HEX_${n}`] = `0x${hex(a)}`;
    o[`STAT_RELATIVZEIT_WERT_${n}`] = a ? 200000 + n : 0;
    o[`STAT_RELATIVZEIT_EINH_${n}`] = "s";
    o[`STAT_KM_STAND_WERT_${n}`] = a ? 160100 + n : 0;
    o[`STAT_KM_STAND_EINH_${n}`] = "km";
  });
  return result(B1, [o]);
}

function block2(): JobResult {
  const o: Record<string, unknown> = {};
  for (let n = 0; n <= 5; n++) {
    o[`STAT_ANZAHL_FAHRTEN_WECKER_${n}`] = 10 + n;
    o[`STAT_GESAMTE_KM_WERT_${n}`] = 300 + n;
    o[`STAT_GESAMTE_KM_EINH_${n}`] = "km";
    o[`STAT_ANZAHL_FAHRTEN_0_5_KM_${n}`] = 4;
    o[`STAT_ANZAHL_FAHRTEN_5_20_KM_${n}`] = 3;
    o[`STAT_ANZAHL_FAHRTEN_20_100_KM_${n}`] = 2;
    o[`STAT_ANZAHL_FAHRTEN_UEBER_100_KM_${n}`] = 1;
    o[`STAT_RELATIVZEIT_BEGINN_WERT_${n}`] = 50000 + n;
    o[`STAT_RELATIVZEIT_BEGINN_EINH_${n}`] = "s";
  }
  return result(B2, [o]);
}

const FOOTER = "Rel. time: the instrument cluster's seconds counter; the SGBD does not say what it counts from.";

describe("isHistoryResult", () => {
  it("is true for the three blocks with their key names, status OKAY", () => {
    expect(isHistoryResult(block3(block3Records()))).toBe(true);
    expect(isHistoryResult(block1([0x27]))).toBe(true);
    expect(isHistoryResult(block2())).toBe(true);
  });
  it("accepts a missing job status, as the battery view does", () => {
    expect(isHistoryResult({ ...block1([0x27]), jobStatus: null })).toBe(true);
    expect(isHistoryResult({ ...block1([0x27]), jobStatus: "" })).toBe(true);
  });
  it("prints system results on their own line, not on other:", () => {
    const r = { ...block1([0x27]), systemResults: { OBJECT: "kgm_60", SAETZE: 1 } };
    r.sets[0]!._TEL_AUFTRAG = "8300F122EFE0";
    const t = formatHistoryResult(r);
    expect(t.split("\n")[1]).toBe("System results: OBJECT=kgm_60 SAETZE=1");
    expect(t).toMatch(/^other: (?!.*OBJECT).*_TEL_AUFTRAG=8300F122EFE0/m);
  });
  it("is false when the variant that answered is not KGM_60; no variant qualifies by job name", () => {
    expect(isHistoryResult({ ...block1([0x27]), variant: "KOMB60" })).toBe(false);
    expect(isHistoryResult({ ...block1([0x27]), ecu: "D_KOMBI", variant: "kgm_60" })).toBe(true);
    expect(isHistoryResult({ ...block1([0x27]), ecu: "D_KOMBI", variant: null })).toBe(true);
    expect(isHistoryResult({ ...block1([0x27]), variant: undefined })).toBe(true);
    const b3 = block3(block3Records());
    expect(addressNames([{ ...b3, variant: "OTHER_SGBD" }]).size).toBe(0);
    expect(addressNames([{ ...b3, variant: null }]).get(0x27)).toBe("PGS");
  });
  it("is false for another job, a failed job, or none of the key names", () => {
    expect(isHistoryResult({ ...block1([0x27]), job: "STATUS_UBATT" })).toBe(false);
    expect(isHistoryResult({ ...block1([0x27]), jobStatus: "ERROR_ECU_REQUEST_OUT_OF_RANGE" })).toBe(false);
    expect(isHistoryResult(result(B1, [{ STAT_KM_STAND_WERT_1: 5 }]))).toBe(false);
  });
});

describe("block 3", () => {
  it("block 3 prints one row per record", () => {
    const t = formatHistoryResult(block3(block3Records()));
    expect(t.split("\n")[0]).toBe("KGM_60 STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3: job status OKAY, variant KGM_60, 90 ms, 2 result sets");
    expect(t).toContain("| # | Module(s) | Diag id | CAN id | km (dash, 8 km steps) | Rel. time (s) |");
    expect(t).toContain("| 1 | PGS | 0x27 | 0x4E0 | 99,419 mi (160,000 km) | 100000 |");
    expect(t).toContain("| 10 | KBM | 0x72 | 0x4F2 | 99,464 mi (160,072 km) | 105400 |");
    expect(t).toContain("Wake-ups by module: PGS 9, KBM 3, PGS / CAS 1");
    expect(t).toContain("13 empty records not shown (CAN id, km and rel. time all 0).");
    expect(t).toContain(FOOTER);
    expect(t).not.toMatch(/^other:/m);
    expect(t.match(/^\| \d+/gm)).toHaveLength(13);
  });

  it("block 3 with two modules for one CAN id names both", () => {
    const t = formatHistoryResult(block3(block3Records()));
    expect(t).toContain("| 13 | PGS / CAS | 0x27 / 0x40 | 0x130 |");
  });

  it("reads unpadded suffixes, one record per set, and `_xx` without a sender index", () => {
    const unpadded = formatHistoryResult(block3(block3Records(), false));
    expect(unpadded).toContain("| 1 | PGS | 0x27 | 0x4E0 |");
    // One set per record, no suffix on the record fields; the senders carry only `_i`.
    const perSet = result(B3, [
      { STAT_WECKER_CAN_ID: 0x4e0, STAT_WECKER_SG_ANZAHL: 1, STAT_WECKER_SG_ID_1: 0x27, STAT_WECKER_SG_NAME_1: "PGS", STAT_KM_STAND_WERT: 8, STAT_RELATIVZEIT_BEGINN_WERT: 5 },
      { STAT_WECKER_CAN_ID: 0x4f2, STAT_WECKER_SG_ANZAHL: 1, STAT_WECKER_SG_ID_1: 0x72, STAT_WECKER_SG_NAME_1: "KBM", STAT_KM_STAND_WERT: 16, STAT_RELATIVZEIT_BEGINN_WERT: 6 },
    ]);
    const p = formatHistoryResult(perSet);
    expect(p).toContain("| 1 | PGS | 0x27 | 0x4E0 | 4 mi (8 km) | 5 |");
    expect(p).toContain("| 2 | KBM | 0x72 | 0x4F2 | 9 mi (16 km) | 6 |");
    // The names a Desktop session reported: `STAT_WECKER_SG_ID_n`, `_NAME_n`, `_CAN_ID_HEX_n`.
    const flat = result(B3, [
      { STAT_WECKER_CAN_ID_HEX_1: "0x4E0", STAT_WECKER_SG_ID_1: 0x27, STAT_WECKER_SG_NAME_1: "PGS", STAT_KM_STAND_WERT_1: 160000, STAT_RELATIVZEIT_BEGINN_WERT_1: 77 },
    ]);
    const f = formatHistoryResult(flat);
    expect(f).toContain("| 1 | PGS | 0x27 | 0x4E0 | 99,419 mi (160,000 km) | 77 |");
    expect(f).not.toContain("other:");
  });
});

describe("the layout in the car recording (dev/fixtures/battery, 2026-11-23)", () => {
  // Block 3 there: one set, `_n` unpadded, one sender per record with no `_i`, SG_ID as a decimal
  // string, an unnumbered all-0 template (SG_NAME "Sendername") and one shared STAT_RELATIVZEIT_EINH.
  const template = {
    STAT_WECKER_SG_ID: 0,
    STAT_KM_STAND_EINH: "KM",
    STAT_KM_STAND_WERT: 0,
    STAT_WECKER_CAN_ID: 0,
    STAT_WECKER_SG_NAME: "Sendername",
    STAT_RELATIVZEIT_EINH: "SEKUNDEN",
    STAT_WECKER_SG_ANZAHL: 0,
    STAT_WECKER_SG_ID_HEX: "0x00",
    STAT_WECKER_CAN_ID_HEX: "0x00",
    STAT_RELATIVZEIT_BEGINN_WERT: 0,
  };
  const rec = (n: number, id: string, idHex: string, name: string, can: number, canHex: string, km: number, rel: number) => ({
    [`STAT_WECKER_SG_ID_${n}`]: id,
    [`STAT_KM_STAND_WERT_${n}`]: km,
    [`STAT_WECKER_CAN_ID_${n}`]: can,
    [`STAT_WECKER_SG_NAME_${n}`]: name,
    [`STAT_WECKER_SG_ANZAHL_${n}`]: 1,
    [`STAT_WECKER_SG_ID_HEX_${n}`]: idHex,
    [`STAT_WECKER_CAN_ID_HEX_${n}`]: canHex,
    [`STAT_RELATIVZEIT_BEGINN_WERT_${n}`]: rel,
  });
  const car3 = result(B3, [
    {
      JOB_STATUS: "OKAY",
      ...template,
      ...rec(1, "0", "0x0", "KGM", 1152, "0x0480", 196904, 549895),
      ...rec(2, "39", "0x27", "PGS", 600, "0x0258", 196904, 454758),
      ...rec(8, "114", "0x72", "KBM", 253, "0x00fd", 196904, 381469),
    },
  ]);

  it("block 3: the numbered records as rows; the unnumbered template and the shared unit are placed", () => {
    const t = formatHistoryResult(car3);
    expect(t).toContain("| 1 | KGM | 0x00 | 0x480 | 122,350 mi (196,904 km) | 549895 |");
    expect(t).toContain("| 2 | PGS | 0x27 | 0x258 | 122,350 mi (196,904 km) | 454758 |");
    expect(t).toContain("| 8 | KBM | 0x72 | 0x0FD | 122,350 mi (196,904 km) | 381469 |");
    expect(t).toContain("Wake-ups by module: KGM 1, PGS 1, KBM 1");
    expect(t).toContain("Highest rel. time (549895): row 1 KGM, 122,350 mi (196,904 km). That is the most recent wake-up if the counter only counts up.");
    // An all-ones relative time is a placeholder, never the most recent.
    const ph = formatHistoryResult(result(B3, [{ JOB_STATUS: "OKAY", ...template, ...rec(1, "0", "0x0", "KGM", 1152, "0x0480", 196904, 549895), ...rec(2, "39", "0x27", "PGS", 600, "0x0258", 196904, 0xffffffff) }]));
    expect(ph).toContain("Highest rel. time (549895): row 1 KGM");
    expect(t).toContain("The unnumbered fields (CAN id, km and rel. time all 0: the SGBD's template) are not shown.");
    expect(t).not.toContain("SEKUNDEN");
    expect(t).not.toContain("other:");
  });

  it("block 1: SEKUNDEN is seconds; the address is named from that block 3", () => {
    const b1 = result(B1, [
      {
        JOB_STATUS: "OKAY",
        STAT_DATENSATZ_1: "DATENSATZ",
        STAT_VERURSACHER_1: 39,
        STAT_VERURSACHER_HEX_1: "0x0027",
        STAT_KM_STAND_EINH_1: "KM",
        STAT_KM_STAND_WERT_1: 196638,
        STAT_RELATIVZEIT_EINH_1: "SEKUNDEN",
        STAT_RELATIVZEIT_WERT_1: 22548,
      },
    ]);
    const t = formatHistoryResult(b1, { batch: [b1, car3] });
    expect(t).toContain("| 1 | 0x27 PGS (name from block 3) | 122,185 mi (196,638 km) | 22548 |");
    expect(t).not.toContain("STAT_VERURSACHER_HEX_1");
  });

  const slot = (n: number, counts: number[]): Record<string, unknown> => ({
    [`STAT_ANZAHL_FAHRTEN_WECKER_${n}`]: counts[0],
    [`STAT_GESAMTE_KM_WERT_${n}`]: 0,
    [`STAT_GESAMTE_KM_EINH_${n}`]: "KM",
    [`STAT_ANZAHL_FAHRTEN_0_5_KM_${n}`]: counts[1],
    [`STAT_ANZAHL_FAHRTEN_5_20_KM_${n}`]: counts[2],
    [`STAT_ANZAHL_FAHRTEN_20_100_KM_${n}`]: counts[3],
    [`STAT_ANZAHL_FAHRTEN_UEBER_100_KM_${n}`]: counts[4],
    [`STAT_RELATIVZEIT_BEGINN_WERT_${n}`]: 0,
    [`STAT_RELATIVZEIT_BEGINN_EINH_${n}`]: "SEKUNDEN",
  });

  it("block 2: the car's slot 3 (km and rel. time 0, every count 255) is an unused record", () => {
    const o: Record<string, unknown> = {
      ...slot(3, [255, 255, 255, 255, 255]),
      ...slot(4, [0, 0, 0, 0, 0]),
      STAT_ANZAHL_FAHRTEN_WECKER_1: 13,
      STAT_GESAMTE_KM_WERT_1: 343,
      STAT_RELATIVZEIT_BEGINN_WERT_1: 522102990,
    };
    const t = formatHistoryResult(result(B2, [o]));
    expect(t).toContain("| 1 | 13 | 213 mi (343 km) | – | – | – | – | 522102990 |");
    expect(t).not.toMatch(/^\| [34] /m);
    expect(t).toContain("1 unused record not shown (km and rel. time 0, counts all 255).");
    expect(t).toContain("1 unused record not shown (km and rel. time 0, counts all 0).");
    expect(t).not.toContain("other:");
  });

  it("block 2: km and rel. time 0 with mixed counts is printed", () => {
    const t = formatHistoryResult(result(B2, [slot(2, [3, 255, 0, 0, 0])]));
    expect(t).toContain("| 2 | 3 | 0 mi (0 km) | 255 | 0 | 0 | 0 | 0 |");
    expect(t).not.toContain("not shown");
  });
});

describe("block 1", () => {
  it("block 1 names the address from block 3 in the same batch", () => {
    const b1 = block1([0x27, 0x72, 0x55, 0, 0]);
    const b3 = block3(block3Records());
    const t = formatHistoryResult(b1, { batch: [b1, b3] });
    expect(t).toContain("| # | Caused by (address) | km | Rel. time (s) |");
    expect(t).toContain("| 1 | 0x27 PGS (name from block 3) | 99,482 mi (160,101 km) | 200001 |");
    expect(t).toContain("| 2 | 0x72 KBM (name from block 3) |");
    expect(t).toContain("| 3 | 0x55 |");
    expect(t).toContain("2 empty records not shown (address, km and rel. time all 0).");
    expect(t).toContain(FOOTER);
    // DATENSATZ is the SGBD's constant record label; kept on other:, not dropped.
    expect(t).toMatch(/^other: .*STAT_DATENSATZ_1="Datensatz 1"/m);
    expect(addressNames([b1, b3]).get(0x27)).toBe("PGS");
    expect(addressNames([b1, b3]).get(0x40)).toBe("CAS");
  });

  it("without block 3 the address prints alone", () => {
    const t = formatHistoryResult(block1([0x27]));
    expect(t).toContain("| 1 | 0x27 | 99,482 mi (160,101 km) | 200001 |");
    expect(t).not.toContain("name from block 3");
  });
});

describe("block 2", () => {
  it("block 2 prints one row per record", () => {
    const t = formatHistoryResult(block2());
    expect(t).toContain("| # | Wake-ups | Total km | Trips 0–5 km | 5–20 km | 20–100 km | over 100 km | Rel. time at start (s) |");
    expect(t).toContain("| 0 | 10 | 186 mi (300 km) | 4 | 3 | 2 | 1 | 50000 |");
    expect(t).toContain("| 5 | 15 | 189 mi (305 km) | 4 | 3 | 2 | 1 | 50005 |");
    expect(t).toContain(FOOTER);
    expect(t).not.toContain("other:");
  });
});

describe("new since the previous car read", () => {
  it("rows not in the previous car read are marked", () => {
    const prev = block3(block3Records(1));
    const now = block3(block3Records());
    const at = new Date(2026, 10, 29, 18, 0, 0).toISOString();
    const t = formatHistoryResult(now, { previous: { at, sets: prev.sets } });
    // Shifted by one: record n of now equals record n-1 of prev, except record 1 (n=0) of each group…
    // the rows built with n = i are in prev only when i >= 1 within the same group.
    expect(t).toContain("| 1* | PGS | 0x27 | 0x4E0 |");
    expect(t).toContain("| 2 | PGS | 0x27 | 0x4E0 |");
    expect(t).toContain("* not in the read of 2026-11-29 18:00:00");
    const same = formatHistoryResult(now, { previous: { at, sets: now.sets } });
    expect(same).not.toMatch(/^\| \d+\*/m);
    expect(same).toContain("No row new since the read of 2026-11-29 18:00:00");
    // A stored time that does not parse is shown as stored.
    expect(formatHistoryResult(now, { previous: { at: "yesterday", sets: now.sets } })).toContain("No row new since the read of yesterday.");
  });

  it("with notCompared the legend line is that text", () => {
    const t = formatHistoryResult(block1([0x27]), { notCompared: "no read from an earlier car session stored" });
    expect(t).toContain("Not compared with an earlier read: no read from an earlier car session stored");
    expect(t).not.toContain("*");
  });

  it("block 1 rows compare by address, km and rel. time", () => {
    const prev = block1([0x27]);
    const now = block1([0x72, 0x27]);
    const t = formatHistoryResult(now, { previous: { at: "x", sets: prev.sets } });
    // Record 1 of now (0x72, n=1) has prev's record 1 time and km but another address: new.
    expect(t).toContain("| 1* | 0x72 |");
    expect(t).toContain("| 2* | 0x27 |");
  });
});

describe("unknown names", () => {
  it("unknown names go to other: and the generic set lines", () => {
    const none = result(B3, [{ STAT_SOMETHING_1: 3 }]);
    expect(isHistoryResult(none)).toBe(false);
    expect(formatJobResult(none)).toContain("Set 1:");
    const extra = block3([{ can: 0x4e0, senders: [PGS], km: 8, rel: 1 }]);
    extra.sets[0]!.STAT_WECKER_FOO_01 = 7;
    extra.sets[0]!.STAT_KM_STAND_WERT = 9;
    const t = formatJobResult(extra);
    expect(t).toContain("| 1 | PGS |");
    expect(t).toMatch(/^other: .*STAT_WECKER_FOO_01=7/m);
    // An unnumbered field beside numbered records that is not 0 prints as its own row.
    expect(t).toContain("| – | (no module named) | – | – | 5 mi (9 km) | – |");
  });

  it("a hex twin that disagrees with its number stays on other:", () => {
    const r = block3([{ can: 0x4e0, senders: [PGS], km: 8, rel: 1 }]);
    r.sets[0]!.STAT_WECKER_CAN_ID_HEX_01 = "0x999";
    const t = formatHistoryResult(r);
    expect(t).toContain("| 1 | PGS | 0x27 | 0x4E0 |");
    expect(t).toMatch(/^other: .*STAT_WECKER_CAN_ID_HEX_01=0x999/m);
  });

  it("formatJobResult dispatches with the context", () => {
    const b1 = block1([0x27]);
    const t = formatJobResult(b1, { batch: [b1, block3(block3Records())] });
    expect(t).toContain("0x27 PGS (name from block 3)");
  });
});

describe("history km with an odometer offset", () => {
  it("block 1 prints the dash scale first when the SGBD has an offset", () => {
    const t = formatHistoryResult(block1([0x27]), { offsets: { KGM_60: { km: 100 } } });
    expect(t).toContain("dash 99,420 mi (160,001 km); module 99,482 mi (offset 100 km from the settings file)");
    expect(formatHistoryResult(block1([0x27]))).not.toContain("dash ");
  });
});

describe("block 3 wrap warning (2026-12-02 read)", () => {
  const sets = block3Sets();
  const rows = (s: Record<string, unknown>[]) => parseBlock(result(BLOCK3_JOB, s)).records;
  const cur = rows(sets);
  /** An unused slot: the record with id, km and rel. time all 0. */
  const zeroed = (rec: ReturnType<typeof rows>[number]) => {
    const f = new Map(rec.f);
    for (const k of ["id", "idHex", "km", "rel"]) if (f.has(k)) f.set(k, { ...f.get(k)!, value: 0 });
    return { ...rec, f };
  };

  it("the fixture is a full buffer", () => expect(cur).toHaveLength(BLOCK3_CAPACITY));

  it("3 oldest gone and 3 new: says 3 rows are gone, oldest first", () => {
    const lines = wrapLines(rows(earlierRead(sets, 3)), cur, BLOCK3_CAPACITY);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^buffer wrapped since the earlier read: 3 of its rows are gone \(oldest first: PGS 196896 km rel 443649 s, /);
    expect(lines[0]).toContain("; rows written and pushed out in between are lost too");
  });

  it("every earlier row replaced: the gone rule applies, listing all of them", () => {
    const earlier = rows(allNew(sets));
    const lines = wrapLines(earlier, cur, BLOCK3_CAPACITY);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`buffer wrapped since the earlier read: ${earlier.length} of its rows are gone (oldest first: `);
  });

  it("every row is new: the earlier read has no used row, the later one is full", () => {
    expect(wrapLines([], cur, BLOCK3_CAPACITY)).toEqual([
      "every row is new: the buffer wrapped at least once; how many rows were lost is unknown",
    ]);
    expect(wrapLines(cur.slice(0, 20).map(zeroed), cur, BLOCK3_CAPACITY)).toHaveLength(1);
  });

  it("unused all-zero slots in the earlier read are not lost rows", () => {
    const earlier = [...cur.slice(3), ...cur.slice(0, 3).map(zeroed)];
    expect(wrapLines(earlier, cur, BLOCK3_CAPACITY)).toEqual([]);
  });

  it("no change, or no row in the later read: no wrap line", () => {
    expect(wrapLines(cur, cur, BLOCK3_CAPACITY)).toEqual([]);
    expect(wrapLines(cur, [], BLOCK3_CAPACITY)).toEqual([]);
  });

  it("rows added into free slots are not a wrap", () => {
    const short = cur.slice(3);
    expect(wrapLines(short, cur, BLOCK3_CAPACITY)).toEqual([]);
  });

  it("the view: wrap line and hours after the newest earlier row; no read time, no times", () => {
    const at = new Date(2026, 11, 1, 9, 0, 0).toISOString();
    const t = formatHistoryResult(result(BLOCK3_JOB, sets), { previous: { at, sets: earlierRead(sets, 3) } });
    expect(t).toContain("buffer wrapped since the earlier read: 3 of its rows are gone");
    // Without the read's time (an old caller) the view prints no times and no dating note.
    expect(t).not.toContain("cannot be dated");
    expect(t).not.toContain("When");
    expect(t).not.toContain("Times:");
    // Newest earlier row has rel 860075 (the made-up lost PGS row); the new rows are all lower: no hours claim.
    expect(t).not.toContain("h of cluster time");
  });

  it("a new row with a later rel. time gets the hours since the newest earlier row", () => {
    const earlier = earlierRead(sets, 3);
    const at = new Date(2026, 11, 1, 9, 0, 0).toISOString();
    // Lower every earlier rel. time so the new rows (slots 1-3) are later: newest earlier = 199714 - 3600*2.
    const lowered = [Object.fromEntries(Object.entries(earlier[0]!).map(([k, v]) => [k, /RELATIVZEIT_BEGINN_WERT/.test(k) && Number(v) > 199714 ? 1000 : v]))];
    const t = formatHistoryResult(result(BLOCK3_JOB, sets), { previous: { at, sets: lowered } });
    expect(t).toMatch(/\(\+\d+\.\d h of cluster time after the newest earlier row\)/);
  });

  it("no wrap or dating line when nothing is new", () => {
    const at = new Date(2026, 11, 1, 9, 0, 0).toISOString();
    const t = formatHistoryResult(result(BLOCK3_JOB, sets), { previous: { at, sets } });
    expect(t).not.toContain("wrapped");
    expect(t).not.toContain("cannot be dated");
  });
});

describe("wake-up row times (wakeDating.ts)", () => {
  const sets = block3Sets();
  const minute = (ms: number): string => localTime(new Date(ms)).slice(0, 16);
  // The 2026-12-02 read: slot 1 rel 199849, slot 2 199714 … slot 13 rel 5, slot 14 1558 (a restart).
  const readAt = Date.parse("2026-12-02T09:00:00Z");

  it("block 3 prints a When column, upper bounds without an earlier read, nothing past the restart", () => {
    const t = formatHistoryResult(result(BLOCK3_JOB, sets), { readAt });
    expect(t).toContain("| # | Module(s) | Diag id | CAN id | km (dash, 8 km steps) | Rel. time (s) | When |");
    expect(t).toMatch(new RegExp(`^\\| 1 \\| .* \\| 199849 \\| no later than ${minute(readAt)} \\|$`, "m"));
    expect(t).toMatch(new RegExp(`^\\| 2 \\| .* \\| 199714 \\| no later than ${minute(readAt - 135_000)} \\|$`, "m"));
    expect(t).toMatch(new RegExp(`^\\| 13 \\| .* \\| 5 \\| no later than ${minute(readAt - 199844_000)} \\|$`, "m"));
    expect(t).toMatch(/^\| 14 \| .* \| 1558 \| – \|$/m);
    expect(t).toMatch(/^\| 26 \| .* \| – \|$/m);
    expect(t).toContain(`${FOOTER}\nTimes: the cluster's counter, anchored on the newest row as this read's own wake-up; not checked: no earlier read to check the counter against; times are upper bounds ("no later than"). Rows from row 14 on are older than a counter restart and are not dated.`);
    expect(t).not.toContain("cannot be dated");
    expect(t).not.toMatch(/NaN|Invalid Date/);
  });

  it("a dated row carries the fuses the car log has out at its time", () => {
    const out: CarEvent = { id: "e1", at: new Date(readAt - 60_000).toISOString(), day: false, kind: "fuse_out", item: "F36", modules: ["PGS_65_2"], added: "2026-12-21T00:00:00Z" };
    const t = formatHistoryResult(result(BLOCK3_JOB, sets), { readAt, carLog: [out] });
    expect(t).toMatch(new RegExp(`^\\| 1 \\| .* \\| 199849 \\| no later than ${minute(readAt)}; out: F36 \\|$`, "m"));
    expect(t).toMatch(new RegExp(`^\\| 2 \\| .* \\| 199714 \\| no later than ${minute(readAt - 135_000)} \\|$`, "m"));
    expect(t).toMatch(/^\| 14 \| .* \| 1558 \| – \|$/m);
    expect(formatHistoryResult(result(BLOCK3_JOB, sets), { readAt, carLog: [] })).toBe(formatHistoryResult(result(BLOCK3_JOB, sets), { readAt }));
  });

  it("the Highest rel. time line is left out when the view dates rows, kept without a read time", () => {
    expect(formatHistoryResult(result(BLOCK3_JOB, sets), { readAt })).not.toContain("Highest rel. time");
    expect(formatHistoryResult(result(BLOCK3_JOB, sets))).toContain("Highest rel. time (860075): row 19 PGS");
  });

  it("one call with blocks 1 and 3 and an earlier block-3 read inside the tolerance: about in both, the same check", () => {
    const b3 = block3([{ can: 0x4e0, senders: [PGS], km: 160100, rel: 200010 }, { can: 0x4e0, senders: [KBM], km: 160092, rel: 173000 }]);
    const b1 = block1([0x27, 0x72]); // rel 200001, 200002; km 160101, 160102
    const earlier = block3([{ can: 0x4e0, senders: [KBM], km: 160092, rel: 173000 }]);
    const prevAt = readAt - 27_010_000 - 120_000; // the counter 27010 s on, the clock 27130 s: 2 min apart
    const previous = { at: new Date(prevAt).toISOString(), sets: earlier.sets };
    const check = `checked against the read of ${minute(prevAt)}: 2 min apart over 0.3 days.`;
    const t3 = formatHistoryResult(b3, { batch: [b1, b3], readAt, previous });
    const t1 = formatHistoryResult(b1, { batch: [b1, b3], readAt, block3Previous: previous });
    expect(t3).toContain(`| about ${minute(readAt)} |`);
    expect(t3).toContain(check);
    expect(t1).toMatch(new RegExp(`^\\| 1 \\| .* \\| 200001 \\| about ${minute(readAt - 9_000)} \\|$`, "m"));
    expect(t1).toContain(`Times: the cluster's counter, anchored on block 3's newest row as this read's own wake-up; ${check}`);
    // Marked against a read minutes ago, block 3 is still checked against the older one.
    const recent = { at: new Date(readAt - 600_000).toISOString(), sets: b3.sets };
    const again = formatHistoryResult(b3, { batch: [b1, b3], readAt, previous: recent, block3Previous: previous });
    expect(again).toContain(check);
    expect(again).toContain("No row new since the read of");
    // Without an earlier block-3 read both tables are upper bounds.
    expect(formatHistoryResult(b1, { batch: [b1, b3], readAt })).toContain(`| no later than ${minute(readAt - 9_000)} |`);
  });

  it("block 1 is dated from block 3's own read time when block 3 was read at another time", () => {
    const b3 = block3([{ can: 0x4e0, senders: [PGS], km: 160100, rel: 200010 }]);
    const b1 = block1([0x27]); // rel 200001, 9 s before block 3's newest row
    const block3ReadAt = readAt + 4 * 3_600_000;
    const t = formatHistoryResult(b1, { batch: [b1, b3], readAt, block3ReadAt });
    expect(t).toMatch(new RegExp(`^\\| 1 \\| .* \\| 200001 \\| no later than ${minute(block3ReadAt - 9_000)} \\|$`, "m"));
    // Its time not known: nothing dated from block 1's time instead.
    const unknown = formatHistoryResult(b1, { batch: [b1, b3], readAt, block3ReadAt: Number.NaN });
    expect(unknown).toContain("Times, from block 3: not dated: the read's time is not known.");
    expect(unknown).not.toContain("no later than");
  });

  it("block 1 with block 3 in the call but no row in it: block 3's own note", () => {
    const b1 = block1([0x27]);
    const empty = block3([{ can: 0, senders: [], km: 0, rel: 0 }]);
    const t = formatHistoryResult(b1, { batch: [b1, empty], readAt });
    expect(t).toContain("Times, from block 3: no row to date.");
    expect(t).not.toContain("no counter or time");
  });

  it("block 3 checked against the earlier read: about, and the check named", () => {
    // Its newest row is the first one at least 6 h before slot 1.
    const rels = sets.flatMap((s) => Object.entries(s)).filter(([k]) => /^STAT_RELATIVZEIT_BEGINN_WERT_\d+$/.test(k)).map(([k, v]) => [Number(/\d+$/.exec(k)![0]), Number(v)] as const).sort((a, b) => a[0] - b[0]);
    const lost = rels.findIndex(([, rel]) => rels[0]![1] - rel >= 6 * 3600);
    const advance = rels[0]![1] - rels[lost]![1];
    const earlier = earlierRead(sets, lost, false);
    const prevAt = readAt - advance * 1000 - 60_000;
    const t = formatHistoryResult(result(BLOCK3_JOB, sets), { readAt, previous: { at: new Date(prevAt).toISOString(), sets: earlier } });
    expect(t).toMatch(new RegExp(`^\\| 1\\* \\| .* \\| about ${minute(readAt)} \\|$`, "m"));
    expect(t).toContain(`checked against the read of ${minute(prevAt)}: 1 min apart over ${((advance + 60) / 86_400).toFixed(1)} days.`);
    expect(t).not.toContain("cannot be dated");
  });

  it("block 3 with placeholder counters, one row, or no row: no NaN", () => {
    const one = block3([{ can: 0x4e0, senders: [PGS], km: 160000, rel: 0xffffffff }, { can: 0x4e0, senders: [PGS], km: 159992, rel: 5000 }]);
    const t = formatHistoryResult(one, { readAt });
    expect(t).toContain("Times: not dated: the newest row, the anchor, has no counter.");
    expect(t).not.toMatch(/NaN|Invalid Date/);
    const single = formatHistoryResult(block3([{ can: 0x4e0, senders: [PGS], km: 160000, rel: 5000 }]), { readAt });
    expect(single).toContain(`| no later than ${minute(readAt)} |`);
    const none = formatHistoryResult(block3([{ can: 0, senders: [], km: 0, rel: 0 }]), { readAt });
    expect(none).toContain("Times: no row to date.");
    expect(none).not.toMatch(/NaN|Invalid Date/);
  });

  it("block 3's unused all-zero slots do not lower block 1's km floor", () => {
    // Two used rows, then 24 unused slots (CAN id, km and rel. time all 0).
    const b3 = block3([
      { can: 0x4e0, senders: [PGS], km: 160100, rel: 200010 },
      { can: 0x4e0, senders: [KBM], km: 160092, rel: 199000 },
      ...Array.from({ length: 24 }, () => ({ can: 0, senders: [] as [number, string][], km: 0, rel: 0 })),
    ]);
    expect(parseBlock(b3).records).toHaveLength(2);
    // Address 0x55 at km 150000 is below the oldest dated block-3 row (160092): not dated.
    const b1 = result(B1, [{ STAT_VERURSACHER_1: 0x27, STAT_RELATIVZEIT_WERT_1: 200001, STAT_KM_STAND_WERT_1: 160101, STAT_VERURSACHER_2: 0x55, STAT_RELATIVZEIT_WERT_2: 1000, STAT_KM_STAND_WERT_2: 150000 }]);
    const t = formatHistoryResult(b1, { batch: [b1, b3], readAt });
    expect(t).toMatch(new RegExp(`^\\| 1 \\| .* \\| 200001 \\| no later than ${minute(readAt - 9_000)} \\|$`, "m"));
    expect(t).toMatch(/^\| 2 \| 0x55 \| .* \| 1000 \| – \|$/m);
    expect(t).toContain("Rows below the oldest dated block-3 row's km are not dated");
  });

  it("block 1 dated from the same call's block 3; without block 3, a reason and no column", () => {
    const b3 = block3(block3Records()); // slot 1 rel 100000, km 160000 … slot 13 rel 107200, km 160096: a restart from slot 2
    const b1 = block1([0x27, 0x72]); // rel 200001, 200002 (above the anchor), km 160101, 160102
    const t = formatHistoryResult(b1, { batch: [b1, b3], readAt });
    expect(t).toContain("| # | Caused by (address) | km | Rel. time (s) | When |");
    expect(t).toMatch(/^\| 1 \| 0x27 PGS \(name from block 3\) \| .* \| 200001 \| – \|$/m);
    expect(t).toContain("Rows with a counter above the anchor's are older than a counter restart and are not dated.");
    const anchor = block3([{ can: 0x4e0, senders: [PGS], km: 160100, rel: 200010 }, { can: 0x4e0, senders: [KBM], km: 160092, rel: 199000 }]);
    const t2 = formatHistoryResult(b1, { batch: [b1, anchor], readAt });
    expect(t2).toMatch(new RegExp(`^\\| 1 \\| .* \\| 200001 \\| no later than ${minute(readAt - 9_000)} \\|$`, "m"));
    expect(t2).toContain("anchored on block 3's newest row as this read's own wake-up");
    const alone = formatHistoryResult(b1, { batch: [b1], readAt });
    expect(alone).toContain("| # | Caused by (address) | km | Rel. time (s) |\n");
    expect(alone).toContain("Times: not dated: block 3 is not in this call (its newest row is the anchor).");
  });
});
