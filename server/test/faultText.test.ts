import { describe, expect, it } from "vitest";
import type { EcuList, FileTable } from "../src/apiTypes.js";
import { BridgeError, engineError } from "../src/errors.js";
import { lookupFaultTexts, ortNumber, parseCode } from "../src/faultText.js";

type TableQuery = { ecu: string; table: string; filter?: string | undefined };

function table(ecu: string, rows: string[][], o: Partial<FileTable> = {}): FileTable {
  return { ecu, file: `${ecu}.prg`, source: "file", table: "FORTTEXTE", columns: ["ORT", "ORTTEXT"], rowCount: rows.length, matched: rows.length, rows, truncated: false, ...o };
}

function stub(read: (q: TableQuery) => FileTable | Error, ecus: (f?: string) => EcuList = () => ({ ecuPath: null, count: 0, truncated: false, files: [] })) {
  const reads: TableQuery[] = [];
  const lists: (string | undefined)[] = [];
  return {
    reads,
    lists,
    deps: {
      policy: { checkShape: (ecu: string) => { if (!/^[A-Za-z0-9_]+$/.test(ecu)) throw new BridgeError("job_not_allowed", "refused"); } },
      client: {
        describeFileTable: async (q: TableQuery) => {
          reads.push(q);
          const r = read(q);
          if (r instanceof Error) throw r;
          return r;
        },
        listEcus: async (f?: string) => {
          lists.push(f);
          return ecus(f);
        },
      },
    },
  };
}

const HEADER = "(read from the SGBD file by the engine on this Mac; nothing sent to the car)";

describe("parseCode and ortNumber", () => {
  it("accepts 0x, any case and spaces; reports a bad code alone", async () => {
    expect(["0xA3A0", "a3a0", "A3A0 ", " 0Xa3a0"].map(parseCode)).toEqual([0xa3a0, 0xa3a0, 0xa3a0, 0xa3a0]);
    expect(["XYZ", "", "12345", "0x"].map(parseCode)).toEqual([null, null, null, null]);
    const s = stub((q) => table(q.ecu, [["0x9448", "MPM AUS CTR_CBR"]]));
    const text = await lookupFaultTexts(s.deps, [{ ecu: "KGM_60", codes: ["XYZ", "0x9448", "9448"] }]);
    expect(text.split("\n")).toEqual([
      `KGM_60.prg, FORTTEXTE ${HEADER}:`,
      "  9448  MPM AUS CTR_CBR",
      "  XYZ  (not a hex fault code: 1 to 4 hex digits, e.g. 944E or 0x944E)",
    ]);
    expect(s.reads).toHaveLength(1);
  });

  it("matches ORT numerically (0x2DED, 11757)", async () => {
    expect([ortNumber("0x2DED"), ortNumber("11757"), ortNumber("0x2ded"), ortNumber("x")]).toEqual([0x2ded, 11757, 0x2ded, null]);
    for (const cell of ["0x2DED", "11757"]) {
      const s = stub((q) => table(q.ecu, [["0xFFFF", "unbekannter Fehlerort"], [cell, "Powermanagement"]]));
      const text = await lookupFaultTexts(s.deps, [{ ecu: "N62_TUE", codes: ["2ded", "0xA000"] }]);
      expect(text).toContain("  2DED  Powermanagement");
      // The default row 0xFFFF is not a text for another code.
      expect(text).toContain("  A000  (no text in N62_TUE.prg)");
    }
  });
});

describe("lookupFaultTexts", () => {
  it("missing code prints (no text in X.prg)", async () => {
    const s = stub((q) => table(q.ecu, [["0x9448", "MPM AUS CTR_CBR"]], { table: "IORTTEXTE" }));
    const text = await lookupFaultTexts(s.deps, [{ ecu: "KGM_60", codes: ["9448", "944E"], info: true }]);
    expect(text.split("\n")).toEqual([`KGM_60.prg, IORTTEXTE ${HEADER}:`, "  9448  MPM AUS CTR_CBR", "  944E  (no text in KGM_60.prg)"]);
  });

  it("falls back to a filtered read when the table is truncated", async () => {
    const s = stub((q) =>
      q.filter === undefined ? table(q.ecu, [["0x0001", "eins"]], { truncated: true, rowCount: 900 }) : table(q.ecu, q.filter === "944E" ? [["0x944E", "Gefunden"], ["0x1944", "other"]] : [], { matched: 1 }),
    );
    const text = await lookupFaultTexts(s.deps, [{ ecu: "KGM_60", codes: ["0001", "944E", "9450"] }]);
    expect(text).toContain("  0001  eins");
    expect(text).toContain("  944E  Gefunden");
    expect(text).toContain("  9450  (no text in KGM_60.prg)");
    expect(s.reads.filter((r) => r.table === "FORTTEXTE").map((r) => r.filter)).toEqual([undefined, "944E", "9450", "37968"]);
  });

  it("falls back to the decimal form when the table is truncated and ORT is decimal", async () => {
    const s = stub((q) =>
      q.filter === undefined ? table(q.ecu, [["1", "eins"]], { truncated: true }) : table(q.ecu, q.filter === "11757" ? [["11757", "Dezimal"]] : []),
    );
    const text = await lookupFaultTexts(s.deps, [{ ecu: "N62_TUE", codes: ["2DED", "9450"] }]);
    expect(text).toContain("  2DED  Dezimal");
    expect(text).toContain("  9450  (no text in N62_TUE.prg)");
    expect(s.reads.filter((r) => r.table === "FORTTEXTE").map((r) => r.filter)).toEqual([undefined, "2DED", "11757", "9450", "37968"]);
  });

  it("info reads IORTTEXTE", async () => {
    const s = stub((q) => table(q.ecu, []));
    await lookupFaultTexts(s.deps, [{ ecu: "A", codes: ["1"] }, { ecu: "B", codes: ["1"], info: true }]);
    expect(s.reads.map((r) => `${r.ecu}:${r.table}`)).toEqual(["A:FORTTEXTE", "A:IORTTEXTE", "B:IORTTEXTE", "B:FORTTEXTE"]);
  });

  it("a group or unknown name looks up up to 3 .prg candidates, labelled", async () => {
    const group = engineError("sgbd_unreadable", "x", { ecu: "SINE", reason: "group_file" });
    const s = stub(
      (q) => (q.ecu === "SINE" ? group : table(q.ecu, [["0x0010", `text from ${q.ecu}`]])),
      () => ({
        ecuPath: null,
        count: 6,
        truncated: false,
        files: [
          { name: "SINE.grp", type: "grp" },
          { name: "SINE_A.prg", type: "prg" },
          { name: "SINE_B.PRG", type: "prg" },
          { name: "XSINE.prg", type: "prg" },
          { name: "SINE_D.prg", type: "prg" },
          { name: "OTHER.prg", type: "prg" },
        ],
      }),
    );
    const text = await lookupFaultTexts(s.deps, [{ ecu: "SINE", codes: ["10"] }]);
    expect(s.lists).toEqual(["SINE"]);
    expect(s.reads.map((r) => r.ecu)).toEqual(["SINE", "SINE_A", "SINE_B", "XSINE"]);
    expect(text).toContain(`SINE_A.prg, FORTTEXTE (read from the SGBD file by the engine on this Mac; nothing sent to the car; candidate for SINE; the car picks the variant):`);
    expect(text).toContain("  0010  text from XSINE");
    expect(text).not.toContain("SINE_D");

    const none = stub(() => new BridgeError("ecu_not_found", "no such"));
    expect(await lookupFaultTexts(none.deps, [{ ecu: "SINE", codes: ["10"] }])).toContain("  no .prg file found for SINE");
  });

  it("one ECU's error does not stop the others", async () => {
    const s = stub((q) => (q.ecu === "KGM_60" ? engineError("table_not_found", "x", { ecu: "KGM_60", job: "IORTTEXTE" }) : table(q.ecu, [["0x0010", "ok"]])));
    const text = await lookupFaultTexts(s.deps, [{ ecu: "KGM_60", codes: ["10"], info: true }, { ecu: "N62_TUE", codes: ["10"] }]);
    expect(text).toMatch(/^KGM_60\n  \[table_not_found\] KGM_60 has no table IORTTEXTE\./);
    expect(text).toContain("N62_TUE.prg, FORTTEXTE");
    expect(text).toContain("  0010  ok");
    expect(s.lists).toEqual([]);
  });

  it("a shape refusal stops the call before any read", async () => {
    const s = stub((q) => table(q.ecu, []));
    await expect(lookupFaultTexts(s.deps, [{ ecu: "KGM_60", codes: ["1"] }, { ecu: "bad!", codes: ["1"] }])).rejects.toThrow("refused");
    expect(s.reads).toEqual([]);
  });

  describe("codes with no row in the asked table (N14)", () => {
    const ecuList = (names: string[]) => (): EcuList => ({ ecuPath: null, count: names.length, truncated: false, files: names.map((name) => ({ name, type: "prg" })) as EcuList["files"] });

    it("IORTTEXTE miss, FORTTEXTE hit: the text, labelled with the other table", async () => {
      const s = stub((q) => (q.table === "IORTTEXTE" ? table(q.ecu, [["0x9448", "MPM AUS CTR_CBR"]], { table: "IORTTEXTE" }) : table(q.ecu, [["0x944D", "Text from fault table"]])));
      const text = await lookupFaultTexts(s.deps, [{ ecu: "KGM_60", codes: ["9448", "944D"], info: true }]);
      expect(text.split("\n")).toEqual([`KGM_60.prg, IORTTEXTE ${HEADER}:`, "  9448  MPM AUS CTR_CBR", "  944D  Text from fault table (from FORTTEXTE)"]);
      expect(s.reads.map((r) => r.table)).toEqual(["IORTTEXTE", "FORTTEXTE"]);
    });

    it("the reverse: a fault code found only in IORTTEXTE", async () => {
      const s = stub((q) => (q.table === "FORTTEXTE" ? table(q.ecu, []) : table(q.ecu, [["0x944D", "Info text"]], { table: "IORTTEXTE" })));
      expect(await lookupFaultTexts(s.deps, [{ ecu: "KGM_60", codes: ["944D"] }])).toContain("  944D  Info text (from IORTTEXTE)");
    });

    it("a sibling SGBD whose name starts with the base has the text; the file itself is not asked again", async () => {
      const s = stub(
        (q) => (q.ecu === "KGM_70" && q.table === "IORTTEXTE" ? table(q.ecu, [["0x944D", "Text in KGM_70"]], { table: "IORTTEXTE" }) : table(q.ecu, [])),
        ecuList(["KGM_60.prg", "KGM_70.prg", "KGMX.grp", "N62_TUE.prg"]),
      );
      const text = await lookupFaultTexts(s.deps, [{ ecu: "KGM_60", codes: ["944D"], info: true }]);
      expect(s.lists).toEqual(["KGM"]);
      expect(text).toContain("  944D  Text in KGM_70 (from KGM_70.prg)");
      expect(s.reads.filter((r) => r.ecu === "KGM_60").map((r) => r.table)).toEqual(["IORTTEXTE", "FORTTEXTE"]);
    });

    it("a miss everywhere with one KGM file says it is the only one", async () => {
      const s = stub((q) => table(q.ecu, []), ecuList(["KGM_60.prg"]));
      const text = await lookupFaultTexts(s.deps, [{ ecu: "KGM_60", codes: ["944D"], info: true }]);
      expect(text).toContain("  944D  (no text in KGM_60.prg; it is the only KGM SGBD in the Ecu folder)");
    });

    it("a truncated Ecu listing proves nothing: no claim that it is the only file", async () => {
      const s = stub((q) => table(q.ecu, []), () => ({ ...ecuList(["KGM_60.prg"])(), truncated: true }));
      const text = await lookupFaultTexts(s.deps, [{ ecu: "KGM_60", codes: ["944D"], info: true }]);
      expect(text).toContain("  944D  (no text in KGM_60.prg)");
      expect(text).not.toContain("only");
    });

    it("a miss everywhere with other KGM files lists the files tried", async () => {
      const s = stub((q) => table(q.ecu, []), ecuList(["KGM_60.prg", "KGM_61.prg"]));
      const text = await lookupFaultTexts(s.deps, [{ ecu: "KGM_60", codes: ["944D"], info: true }]);
      expect(text).toContain("  944D  (no text in KGM_60.prg, KGM_61.prg)");
    });
  });
});
