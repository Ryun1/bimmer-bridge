import { meaningsFor } from "../src/valueMeanings.js";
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
  it("no pair after / - , or a leading minus", () => {
    expect(parseMeaning("Gültige Werte: 1/2=Foo").table).toBeUndefined();
    expect(parseMeaning("Gültige Werte: 0-3=Low").table).toBeUndefined();
    expect(parseMeaning("Gültige Werte: 1,2=Both").table).toBeUndefined();
    expect(parseMeaning("Gültige Werte: -1=x").table).toBeUndefined();
  });
  it("a label stops at a section word, a comma not before a pair stays", () => {
    expect(parseMeaning("Gültige Werte: 1=gesperrt Hinweis: foo bar").table).toEqual(new Map([[1, "gesperrt"]]));
    expect(parseMeaning("Gültige Werte: 0=Batterie, ok").table!.get(0)).toBe("Batterie, ok");
    expect(parseMeaning("Gültige Werte: 0=Batterie, ok; 1=leer,").table).toEqual(new Map([[0, "Batterie, ok"], [1, "leer"]]));
  });
  it("a sentence full stop before the next pair does not hide it", () => {
    expect(parseMeaning("Gültige Werte: 0=kein Schlüssel-Init. 1=Schlüssel-Init Einheit: keine").table)
      .toEqual(new Map([[0, "kein Schlüssel-Init."], [1, "Schlüssel-Init"]]));
  });
  it("per-bit lists and labels containing = give no table", () => {
    expect(parseMeaning('Gültige Werte: Bit0-1 "Klemme__R":  00=OFF/01=ON/11=ungueltig Bit2-3 "Klemme_15":  00=OFF').table).toBeUndefined();
    expect(parseMeaning("Gültige Werte: 0=OFF/1=ON").table).toBeUndefined();
  });
  it("Werte needs a word boundary", () => {
    expect(parseMeaning("Messwerte: 0=a 1=b").table).toBeUndefined();
    expect(parseMeaning("Werte: 0=a 1=b").table!.size).toBe(2);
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
  it("non-numeric values get no note", () => {
    expect(meaningText(m, "abc")).toBeNull();
    expect(meaningText(m, 1.5)).toBeNull();
  });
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
          if (t) for (const [k, v] of t) expect(Number.isInteger(k) && v !== "" && !v.includes("=")).toBe(true);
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

describe("meaningsFor", () => {
  const verdict = (results: { name: string; comment: string }[]) => ({ verdict: "clear" as const, detail: "", variant: "CAS", results });
  const none = async () => null;
  it("maps each result name (upper-case) to its parsed meaning, resolving named tables", async () => {
    const p = { check: async () => verdict([{ name: "Key1", comment: "Gültige Werte: 0=a,1=b" }, { name: "MODE", comment: "Gültige Werte: table TAB_MODE" }]), peek: () => undefined };
    const m = await meaningsFor(p, "CAS", "J", async () => ({ columns: ["WERT", "TEXT"], rows: [["0", "aus"], ["1", "an"]] }));
    expect(m.get("KEY1")?.table?.get(1)).toBe("b");
    expect(m.get("MODE")?.table?.get(1)).toBe("an");
  });
  it("any failure gives no meanings", async () => {
    expect((await meaningsFor({ check: async () => { throw new Error("agent down"); }, peek: () => undefined }, "CAS", "J", none)).size).toBe(0);
    expect((await meaningsFor({ check: async () => verdict([]), peek: () => undefined }, "CAS", "J", none)).size).toBe(0);
    const p = { check: async () => verdict([{ name: "X", comment: "Gültige Werte: table T" }]), peek: () => undefined };
    expect((await meaningsFor(p, "CAS", "J", async () => { throw new Error("x"); })).get("X")?.table).toBeUndefined();
  });
  it("cachedOnly reads nothing new", async () => {
    let checked = 0;
    const p = { check: async () => { checked++; return verdict([{ name: "A", comment: "Gültige Werte: 0=a" }]); }, peek: () => undefined };
    expect((await meaningsFor(p, "CAS", "J", none, true)).size).toBe(0);
    expect(checked).toBe(0);
  });
});
