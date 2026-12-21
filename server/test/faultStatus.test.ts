import { describe, expect, it } from "vitest";
import { faultStatus, lampText, presenceText, readyText } from "../src/faultStatus.js";

describe("presenceText: from the module's own words", () => {
  it("reads the common FARTTEXTE wordings", () => {
    expect(presenceText("Fehler momentan vorhanden und bereits gespeichert")).toBe("present now, stored");
    expect(presenceText("Fehler momentan nicht vorhanden, aber bereits gespeichert")).toBe("not present now, stored");
    expect(presenceText("Fehler momentan vorhanden, aber noch nicht gespeichert (Entprellphase)")).toBe("present now, not yet stored (debouncing)");
    expect(presenceText("Fehler bisher nicht aufgetreten")).toBe("has not occurred");
    expect(presenceText("Fehler gespeichert")).toBe("stored");
    expect(presenceText("Fehler momentan nicht vorhanden")).toBe("not present now");
  });
  it("reads the OBD wordings without calling them stored", () => {
    expect(presenceText("Fehler momentan vorhanden, OBD-entprellt")).toBe("present now, OBD-debounced");
    expect(presenceText("Fehler momentan nicht vorhanden, nicht OBD-entprellt")).toBe("not present now, not yet OBD-debounced");
  });
  it("knows nothing else", () => {
    expect(presenceText("Recovery aufgetreten")).toBeUndefined();
    expect(presenceText("Fault currently present")).toBeUndefined();
    // Negations from other FARTTEXTE rows: not translated rather than read as "stored" / "present now".
    expect(presenceText("Kein Fehlerspeicher gespeichert")).toBeUndefined();
    expect(presenceText("kein EWS-Signal vorhanden")).toBeUndefined();
    expect(presenceText("Keine Adaptionen und Abgleichwerte gespeichert")).toBeUndefined();
    // A negation no rule reads is never turned into its positive.
    expect(presenceText("Fehler momentan vorhanden, aber nicht gespeichert")).toBeUndefined();
    expect(presenceText("Fehler nicht mehr vorhanden")).toBeUndefined();
    expect(presenceText("Fehler nicht entprellt")).toBe("not yet stored (debouncing)");
  });
});

describe("readyText and lampText", () => {
  it("test conditions, with or without umlauts", () => {
    expect(readyText("Testbedingungen erfüllt")).toBe("test conditions met");
    expect(readyText("Testbedingungen noch nicht erfuellt")).toBe("test conditions not yet met");
    expect(readyText("Testbedingung erfuellt")).toBe("test conditions met");
    expect(readyText("irgendwas")).toBeUndefined();
  });
  it("warning lamp", () => {
    expect(lampText("Fehler würde kein Aufleuchten einer Warnlampe verursachen")).toBe("would not light a warning lamp");
    expect(lampText("Fehler wuerde das Aufleuchten einer Warnlampe verursachen")).toBe("would light a warning lamp");
    expect(lampText("Fehler steuert MIL an")).toBe("would light a warning lamp");
    expect(lampText("Fehler würde nicht zum Aufleuchten der Warnlampe führen")).toBeUndefined();
  });
});

describe("faultStatus", () => {
  it("translates by text, whatever the number: 0x21 means different things in different SGBDs", () => {
    const a = faultStatus({ F_VORHANDEN_NR: 0x21, F_VORHANDEN_TEXT: "Fehler momentan nicht vorhanden, aber bereits gespeichert" });
    const b = faultStatus({ F_VORHANDEN_NR: 0x21, F_VORHANDEN_TEXT: "Fehler momentan vorhanden und bereits gespeichert" });
    expect(a.parts).toEqual(["not present now, stored (F_VORHANDEN 0x21)"]);
    expect(b.parts).toEqual(["present now, stored (F_VORHANDEN 0x21)"]);
    expect(a.presence).toBe("not present now, stored");
  });
  it("gives every part and the keys it used", () => {
    const s = faultStatus({
      F_VORHANDEN_NR: 0x23,
      F_VORHANDEN_TEXT: "Fehler momentan vorhanden und bereits gespeichert",
      F_READY_NR: 0x11,
      F_READY_TEXT: "Testbedingungen noch nicht erfüllt",
      F_WARNUNG_NR: 0x30,
      F_WARNUNG_TEXT: "Fehler würde kein Aufleuchten einer Warnlampe verursachen",
      F_SYMPTOM_NR: 0x02,
      F_SYMPTOM_TEXT: "Signal oder Wert unterhalb Schwelle",
    });
    expect(s.parts).toEqual([
      "present now, stored (F_VORHANDEN 0x23)",
      "test conditions not yet met (F_READY 0x11)",
      "would not light a warning lamp (F_WARNUNG 0x30)",
      'symptom: "Signal oder Wert unterhalb Schwelle" (F_SYMPTOM 0x02)',
    ]);
    expect(s.used.sort()).toEqual(["F_READY_NR", "F_READY_TEXT", "F_SYMPTOM_NR", "F_SYMPTOM_TEXT", "F_VORHANDEN_NR", "F_VORHANDEN_TEXT", "F_WARNUNG_NR", "F_WARNUNG_TEXT"]);
  });
  it("shows a text no rule knows as the module gave it", () => {
    const s = faultStatus({ F_VORHANDEN_NR: 1, F_VORHANDEN_TEXT: "Fault currently present" });
    expect(s.parts).toEqual(['present/stored: "Fault currently present" (F_VORHANDEN 0x01, the module\'s words, not translated)']);
    // For comparisons: the module's text alone, without the number.
    expect(s.presence).toBe('"Fault currently present"');
  });
  it("a number with no text, and a set with neither", () => {
    expect(faultStatus({ F_READY_NR: 0x10 }).parts).toEqual(["test conditions: F_READY 0x10, no text"]);
    expect(faultStatus({ F_ORT_NR: 1 })).toEqual({ parts: [], used: [] });
  });
});
