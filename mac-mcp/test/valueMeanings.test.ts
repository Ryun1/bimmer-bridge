import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { meaningText, parseMeaning, resolveTables } from "../src/valueMeanings.js";
import { readResultComments } from "./prgResults.js";

const ECU = join(homedir(), "ediabas-ecu", "Ecu");

describe("parseMeaning", () => {
  it("comma pairs", () => {
    expect(parseMeaning("Beschreibung: Status Schlüssel 1 Datenlänge: 1 Byte Gültige Werte: 0=freigeschaltet,1=gesperrt Einheit: keine").table)
      .toEqual(new Map([[0, "freigeschaltet"], [1, "gesperrt"]]));
  });
  it("space separated pairs", () => {
    expect(parseMeaning("Gültige Werte: 0=Batteriespannung OK 1=Unterspannung sicher erkannt Einheit: keine").table!.get(1)).toBe("Unterspannung sicher erkannt");
  });
  it("a leading 1/2 is not a pair", () => {
    expect(parseMeaning("Gültige Werte: 1/2 1=Cas is not going to sleep 2=Cas is waking up frequently Einheit: keine").table!.get(2)).toBe("Cas is waking up frequently");
  });
  it("ranges have no table", () => {
    expect(parseMeaning("Gültige Werte: Bereich 0-255 Einheit: keine").table).toBeUndefined();
    expect(parseMeaning("Gültige Werte: 0x00-0xFF Einheit: keine").table).toBeUndefined();
    expect(parseMeaning("Gültige Werte: Analogeingang 0=x Einheit: keine").table).toBeUndefined();
  });
  it("table reference", () => {
    expect(parseMeaning("Gültige Werte: table WAKE_UP_EVENT, if x Einheit: keine").tableRef).toBe("WAKE_UP_EVENT");
  });
  it("English and semicolons", () => {
    expect(parseMeaning("Valid values: 0=off; 1=on").table).toEqual(new Map([[0, "off"], [1, "on"]]));
  });
  it("gloss", () => {
    expect(parseMeaning("Beschreibung: Zähler der LOW-/OK-Batteriestatusmeldungen des FBD-Schlüssels 1 Datenlänge: Byte0").gloss)
      .toBe("Zähler der LOW-/OK-Batteriestatusmeldungen des FBD-Schlüssels 1");
    expect(parseMeaning("x".repeat(200)).gloss).toHaveLength(80);
  });
});

describe("meaningText", () => {
  const m = parseMeaning("Gültige Werte: 0=freigeschaltet,1=gesperrt");
  it("known value", () => expect(meaningText(m, 1)).toBe("= gesperrt; SGBD"));
  it("value outside table", () => expect(meaningText(m, 7)).toBe("not in the SGBD's list"));
  it("non-number outside table", () => expect(meaningText(m, "abc")).toBe("not in the SGBD's list"));
  it("no table", () => expect(meaningText(parseMeaning("Beschreibung: x"), 1)).toBeNull());
});

describe("resolveTables", () => {
  const m = parseMeaning("Gültige Werte: table WAKE_UP_EVENT");
  it("fills from TEXT column", async () => {
    const r = await resolveTables(m, async () => ({ columns: ["NR", "NAME", "TEXT"], rows: [["0", "A", "none"], ["1", "B", "door"]] }));
    expect(r.table).toEqual(new Map([[0, "none"], [1, "door"]]));
    expect(meaningText(r, 1)).toBe("= door; SGBD");
  });
  it("falls back to the column after the number", async () => {
    const r = await resolveTables(m, async () => ({ columns: ["ID", "WERT"], rows: [["0x01", "x"]] }));
    expect(r.table!.get(1)).toBe("x");
  });
  it("missing table stays unresolved", async () => {
    expect((await resolveTables(m, async () => null)).table).toBeUndefined();
  });
});

describe("real SGBD", () => {
  it.skipIf(!existsSync(ECU))("parses every result comment of CAS, KGM_60, N62_TUE", () => {
    let cas = 0;
    let key1 = false;
    for (const base of ["CAS", "KGM_60", "N62_TUE"]) {
      const f = readdirSync(ECU).find((x) => x.toLowerCase() === `${base.toLowerCase()}.prg`);
      expect(f).toBeDefined();
      for (const [, results] of readResultComments(join(ECU, f!))) {
        for (const r of results) {
          const t = parseMeaning(r.comment).table;
          if (base === "CAS" && t) cas++;
          if (base === "CAS" && r.name === "KEY1") {
            expect(t?.get(1)).toBe("gesperrt");
            key1 = true;
          }
        }
      }
    }
    expect(cas).toBeGreaterThan(0);
    expect(key1).toBe(true);
  });
});
