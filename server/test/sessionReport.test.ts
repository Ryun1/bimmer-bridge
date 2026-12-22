import { readFileSync } from "node:fs";
import { parseMeaning } from "../src/valueMeanings.js";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localTime } from "../src/formatCommon.js";
import { missesMeaning, saveReport, sessionMarkdown } from "../src/sessionReport.js";
import { STATUS_NOTE } from "../src/faultStatus.js";
import type { Visit } from "../src/readings.js";
import type { SnapshotRead } from "../src/snapshotStore.js";
import { reading, snap as stored, visit } from "./stored.js";

const START = "2026-12-02T09:00:00Z";

function read(ecu: string, job: string, sets: Record<string, unknown>[], args = ""): SnapshotRead {
  return { ecu, job, args, at: START, variant: null, sets };
}
const snap = (reads: SnapshotRead[]): Visit => visit(stored(START, reads));
const fault = (code: number, text: string) => ({ F_ORT_NR: code, F_ORT_TEXT: text });

describe("sessionMarkdown", () => {
  it("sections in order, one per ECU", () => {
    const s = snap([
      read("N62_TUE", "FS_LESEN", [fault(0x2dee, "Injector")]),
      read("N62_TUE", "FS_LESEN_DETAIL", [fault(0x2dee, "Injector"), { F_UW_ZEIT: 42 }], String(0x2dee)),
      read("KGM_60", "FS_LESEN", [fault(0x9, "Wake")]),
      read("KGM_60", "IS_LESEN", [fault(0x7, "Info seven")]),
      read("NVE_65", "IDENT", [{ ID_BMW_NR: "1234567" }]),
    ]);
    const md = sessionMarkdown(s, "Comparing the car session of A with B.", {}, "2026-11-29T10:00:00Z");
    const at = (t: string) => md.indexOf(t);
    expect(md.startsWith(`# Bridge session ${localTime(new Date(START))}\n`)).toBe(true);
    expect([at("## Faults"), at("### N62_TUE"), at("### KGM_60"), at("## Info memory"), at("## Readings"), at("### NVE_65 IDENT"), at("## Changes since ")].every((i) => i >= 0)).toBe(true);
    // First, so a report cut to the text budget keeps it.
    expect(at("## Changes since ")).toBeLessThan(at("## Faults"));
    expect(at("## Faults")).toBeLessThan(at("### N62_TUE"));
    expect(at("### N62_TUE")).toBeLessThan(at("### KGM_60"));
    expect(at("### KGM_60")).toBeLessThan(at("## Info memory"));
    expect(at("## Info memory")).toBeLessThan(at("## Readings"));
    // Details sit under their fault row, inside the fence; the detail read is not a reading of its own.
    expect(md).toMatch(/```\n[\s\S]*Injector[\s\S]*detail:[\s\S]*```/);
    expect(md).not.toContain("FS_LESEN_DETAIL");
    expect(md).toContain("Info seven");
    expect(md).toContain("Comparing the car session of A with B.");
  });

  it("translated fault states carry the note; a report without any does not", () => {
    const withState = sessionMarkdown(snap([read("ZGM_E65", "FS_LESEN", [{ ...fault(0x93cc, "Wake"), F_VORHANDEN_NR: 0x23, F_VORHANDEN_TEXT: "Fehler momentan vorhanden und bereits gespeichert" }])]), null);
    expect(withState).toContain("present now, stored (F_VORHANDEN 0x23)");
    expect(withState).toContain(STATUS_NOTE);
    expect(sessionMarkdown(snap([read("N62_TUE", "FS_LESEN", [fault(1, "x")])]), null)).not.toContain(STATUS_NOTE);
  });

  it("the note on fault states is for the tables, not for the changes' text", () => {
    const line = "    new: 0x93CC Wake (present now, stored (F_VORHANDEN 0x23))";
    expect(sessionMarkdown(snap([read("N62_TUE", "FS_LESEN", [fault(1, "x")])]), line)).not.toContain(STATUS_NOTE);
  });

  it("names the reads whose meanings may be missing, once, under Readings", () => {
    const s = snap([read("NVE_65", "STATUS_TASTE", [{ STAT_MODE: 1 }])]);
    const names = ["A X", "B X", "C X", "D X", "E X", "F X", "G X"];
    expect(sessionMarkdown(s, null, {}, undefined, undefined, [], undefined, [], names)).toContain("## Readings\n\nValue meanings may be missing for A X, B X, C X, D X, E X and 2 more: ");
    expect(sessionMarkdown(s, null)).not.toContain("Value meanings may be missing");
  });

  it("a meaning can be missing only for a number in the plain view", () => {
    const of = (...r: Parameters<typeof read>) => reading(START, read(...r));
    const r = of("NVE_65", "STATUS_TASTE", [{ STAT_MODE: 1, STAT_TEXT: "an", JOB_STATUS: "OKAY" }]);
    expect(missesMeaning(r)).toBe(true);
    expect(missesMeaning(r, "stat_mode")).toBe(true);
    expect(missesMeaning(r, "STAT_TEXT")).toBe(false);
    expect(missesMeaning(r, "STAT_OTHER")).toBe(false);
    expect(missesMeaning(of("NVE_65", "STATUS_TASTE", [{ JOB_STATUS: "OKAY" }]))).toBe(false);
    // The block views decode their fields themselves.
    expect(missesMeaning(of("KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1", [{ STAT_VERURSACHER_1: 0x27, STAT_RELATIVZEIT_WERT_1: 5000, STAT_KM_STAND_WERT_1: 197000 }]))).toBe(false);
  });

  it("each fault table says when it was read", () => {
    const at = "2026-12-02T12:00:00Z";
    const md = sessionMarkdown(snap([read("N62_TUE", "FS_LESEN", [fault(1, "x")]), { ...read("KGM_60", "IS_LESEN", [fault(7, "y")]), at }]), null);
    expect(md).toContain(`### N62_TUE\n\nRead ${localTime(new Date(START))}.\n\n\`\`\`\n`);
    expect(md).toContain(`### KGM_60\n\nRead ${localTime(new Date(at))}.\n\n\`\`\`\n`);
  });

  it("without a comparison the changes section says why", () => {
    const md = sessionMarkdown(snap([read("N62_TUE", "FS_LESEN", [])]), "Only one car session is stored.");
    expect(md).toContain("## Changes\n\nOnly one car session is stored.");
    expect(sessionMarkdown(snap([]), null)).toContain("No comparison is available");
  });
});

describe("saveReport", () => {
  let dir: string;
  beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "report-"))));
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("a stored KGM block 3 read gets times from its own time", () => {
    const b3 = { STAT_WECKER_CAN_ID_1: 0x4e0, STAT_WECKER_SG_ANZAHL_1: 1, STAT_WECKER_SG_ID_1_1: 0x27, STAT_WECKER_SG_NAME_1_1: "PGS", STAT_RELATIVZEIT_BEGINN_WERT_1: 5000, STAT_KM_STAND_WERT_1: 197000 };
    const md = sessionMarkdown(snap([read("KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3", [b3])]), null);
    expect(md).toContain(`| no later than ${localTime(new Date(START)).slice(0, 16)} |`);
    const bad = sessionMarkdown(snap([{ ...read("KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3", [b3]), at: "not a time" }]), null);
    expect(bad).not.toContain("When");
    expect(bad).not.toMatch(/NaN|Invalid Date/);
  });

  it("block 1 is dated from block 3's own read, taken hours after or before it", () => {
    const b1 = { STAT_VERURSACHER_1: 0x27, STAT_RELATIVZEIT_WERT_1: 5000, STAT_KM_STAND_WERT_1: 197000 };
    const b3 = { STAT_WECKER_CAN_ID_1: 0x4e0, STAT_WECKER_SG_ANZAHL_1: 1, STAT_WECKER_SG_ID_1_1: 0x27, STAT_WECKER_SG_NAME_1_1: "PGS", STAT_RELATIVZEIT_BEGINN_WERT_1: 5000, STAT_KM_STAND_WERT_1: 197000 };
    const minute = (ms: number) => localTime(new Date(ms)).slice(0, 16);
    const block1 = (hours: number, row = b1): string => {
      const at = new Date(Date.parse(START) + hours * 3_600_000).toISOString();
      const md = sessionMarkdown(snap([read("KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1", [row]), { ...read("KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3", [b3]), at }]), null);
      return md.split("### KGM_60 STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1")[1]!.split("\n### ")[0]!;
    };
    // The same counter value as block 3's newest row: the same time as there.
    for (const hours of [4, -4]) expect(block1(hours)).toContain(`| no later than ${minute(Date.parse(START) + hours * 3_600_000)} |`);
    // A row written after block 3 was read has a higher counter: not said to be older than a restart.
    const later = block1(-4, { ...b1, STAT_RELATIVZEIT_WERT_1: 9000 });
    expect(later).toContain("| – |");
    expect(later).toContain("Rows with a counter above the anchor's are not dated: they are newer than block 3's read or older than a counter restart.");
  });

  it("save never overwrites (-2 suffix), and creates the folder", async () => {
    const folder = join(dir, "a", "captures");
    const start = new Date(2026, 11, 2, 9, 5);
    const one = saveReport(folder, start, "one");
    const two = saveReport(folder, start, "two");
    const three = saveReport(folder, start, "three");
    expect([one, two, three].map((p) => p.slice(folder.length + 1))).toEqual(["bridge-session-2026-12-02-0905.md", "bridge-session-2026-12-02-0905-2.md", "bridge-session-2026-12-02-0905-3.md"]);
    expect(await readFile(one, "utf8")).toBe("one");
    expect(await readdir(folder)).toHaveLength(3);
  });
});

describe("sessionMarkdown value meanings", () => {
  it("shows the meanings of a read when given, and is unchanged without", () => {
    const s = snap([read("CAS", "STATUS_X", [{ MODE: 1 }])]);
    const meanings = new Map([["CAS:STATUS_X", new Map([["MODE", parseMeaning("Gültige Werte: 0=aus,1=an")]])]]);
    const plain = sessionMarkdown(s, "d");
    expect(plain).toContain("MODE=1\n");
    expect(sessionMarkdown(s, "d", {}, undefined, meanings)).toContain("MODE=1 (= an; SGBD)");
    expect(sessionMarkdown(s, "d", {}, undefined, new Map())).toBe(plain);
  });
});

describe("list vs detail note (N14)", () => {
  const fx = JSON.parse(readFileSync(new URL("./data/kgm-944d-2026-12-02.json", import.meta.url), "utf8")) as { list: { sets: Record<string, unknown>[] }; detail: { sets: Record<string, unknown>[] } };
  it("a detail read before its list read is labelled with its time and is no contradiction", () => {
    const early = "2026-12-02T07:00:00Z";
    const list = read("KGM_60", "IS_LESEN", fx.list.sets);
    const detail = read("KGM_60", "IS_LESEN_DETAIL", fx.detail.sets, "37965");
    const old = sessionMarkdown(snap([list, { ...detail, at: early }]), "d");
    expect(old).toContain(`     detail (read ${localTime(new Date(early))}, before this table):\n`);
    expect(old).not.toContain("the detail read says");
    const after = sessionMarkdown(snap([list, { ...detail, at: "2026-12-02T09:00:01Z" }]), "d");
    expect(after).toContain("     detail:\n");
    expect(after).toContain("the detail read says");
  });
  it("the report's list line carries the note", () => {
    const s = snap([read("KGM_60", "IS_LESEN", fx.list.sets), read("KGM_60", "IS_LESEN_DETAIL", fx.detail.sets, "37965")]);
    expect(sessionMarkdown(s, "d")).toContain("(the detail read says: not present now, stored; the module sent status 00 in the list and 21 in the detail)");
    // The list read through the group: the detail is still the module's.
    const g = snap([{ ...read("D_KGM", "IS_LESEN", fx.list.sets), variant: "KGM_60" }, { ...read("KGM_60", "IS_LESEN_DETAIL", fx.detail.sets, "37965"), variant: "KGM_60" }]);
    expect(sessionMarkdown(g, "d")).toContain("(the detail read says: not present now, stored; the module sent status 00 in the list and 21 in the detail)");
    expect(sessionMarkdown(g, "d")).toContain("detail:");
  });
});
