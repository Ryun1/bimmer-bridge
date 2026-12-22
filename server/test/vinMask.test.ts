import { describe, expect, it } from "vitest";
import { maskDeep, maskVin, VIN_REMOVED, vinsIn } from "../src/vinMask.js";
import type { SnapshotRead } from "../src/snapshotStore.js";

// Synthetic, no car's (the one scripts/check-public-tree.sh lets through).
const VIN = "WBASYNTH0TEST1234";
const hex = (t: string, sep = "") => [...t].map((c) => c.charCodeAt(0).toString(16).toUpperCase()).join(sep);
const read = (set: Record<string, unknown>): SnapshotRead => ({ ecu: "CAS", job: "C_FG_LESEN", args: "", at: "2026-12-20T10:00:00Z", variant: null, sets: [set] });

describe("vinMask", () => {
  it("finds a VIN and a short VIN under a VIN field name only", () => {
    expect(vinsIn([read({ FG_NR: VIN.toLowerCase(), X: "ABCDEFG" }), read({ AIF_FG_NR: "EST1234", STAT_WERT: "1234567" })])).toEqual([VIN, "EST1234"]);
    expect(vinsIn([read({ FG_NR: "" }), read({ FG_NR: null }), read({ VIN_STATUS: "GUELTIG" }), read({ FG_NR: "0000000" }), read({ STAT_FINAL_TEIL: "6942345", STAT_FINGER_NR: "6942345" })])).toEqual([]);
    expect(vinsIn([read({ FIN: "6942345" })])).toEqual(["6942345"]);
    // Under another name, with a check digit, or in a raw telegram.
    for (const set of [{ ID_NR: VIN }, { FG_NR: `${VIN}7` }, { _TEL_ANTWORT: `80F1${hex(VIN)}00` }]) expect(vinsIn([read(set)])).toEqual([VIN]);
  });

  it.each([
    ["the VIN", `FG_NR=${VIN}.`],
    ["lower case", `x ${VIN.toLowerCase()} y`],
    ["its last seven", "car EST1234, key 2"],
    ["hex", `_X=${hex(VIN)}`],
    ["hex with spaces", `(not text; hex) 02 ${hex(VIN, " ")} 00`],
    ["the last seven in hex", hex("EST1234", " ")],
    ["hex with other separators", `${hex(VIN, ",")} ${hex(VIN, "_")} ${hex(VIN, "  ")} 0x${hex(VIN, " 0x")}`],
    ["a space inside it", "WBASYNTH0 TEST1234"],
    ["with characters against it", `A${VIN}B`],
  ])("removes %s when the VIN is known", (_n, text) => {
    const out = maskVin(text, [VIN]);
    expect(out).toContain(VIN_REMOVED);
    expect(out).not.toMatch(/EST1234/i);
    expect(out.replace(/ /g, "")).not.toContain(hex("EST1234"));
  });

  it("with no VIN known, still removes what is shaped like one, in text and in hex", () => {
    for (const t of [VIN, `note: ${VIN}`, hex(VIN), `0${hex(VIN)}`, `02 ${hex(VIN, " ")}`]) expect(maskVin(t, []), t).toContain(VIN_REMOVED);
  });

  it("leaves codes, times, km, telegram-free hex and long words alone", () => {
    const text = "0x93CC F_HEX_CODE=93CC61 2026-12-20 22:28:58 196,968 km 12345678901234567 Funktionsstoerungen Schraubwbelastungsgrenzen 02 41 34 16 95 64 7F BA 85 52 42 15 13 D5 68 A1 41 04";
    expect(maskVin(text, [VIN])).toBe(text);
  });

  it("a short VIN of digits only goes as it stands, and leaves numbers alone", () => {
    expect(maskVin("Nr 1234567.", ["1234567"])).toBe(`Nr ${VIN_REMOVED}.`);
    const numbers = "1 234 567 km, 12.34567 V, 123.4567";
    expect(maskVin(numbers, ["1234567"])).toBe(numbers);
  });

  it("a very long value is no problem", () => {
    const long = "3".repeat(900_000);
    expect(maskVin(long, [VIN])).toBe(long);
  });

  it("reaches every string at any depth and nothing else", () => {
    expect(maskDeep({ a: [VIN, 1, null], b: { c: `x ${VIN}`, d: true } }, [])).toEqual({ a: [VIN_REMOVED, 1, null], b: { c: `x ${VIN_REMOVED}`, d: true } });
  });
});
