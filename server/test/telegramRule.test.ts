import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TelegramRule, REASON_UNAVAILABLE, parseHex } from "../src/telegramRule.js";

const CASES_PATH = fileURLToPath(new URL("../../policy/cases/telegram-cases.json", import.meta.url));
const cases = JSON.parse(readFileSync(CASES_PATH, "utf8")).cases as {
  concept: string | null;
  frame: string;
  allowed: boolean;
  reason: string | null;
  note: string;
}[];

const good = {
  version: 2,
  readServices: ["22"],
  defaultSession: "81",
  adapterReads: ["FA"],
  exact: [{ address: "57", data: "30 91 01 01", note: "n" }],
};
const withEdit = (e: (o: Record<string, unknown>) => void): string => {
  const o = structuredClone(good) as Record<string, unknown>;
  e(o);
  return JSON.stringify(o);
};

describe("TelegramRule against policy/cases/telegram-cases.json", () => {
  const rule = TelegramRule.load();
  it("loads the repo rule", () => {
    expect(rule.loadError).toBeNull();
    expect(rule.version).toBe(2);
  });
  it("has cases", () => expect(cases.length).toBeGreaterThan(50));
  for (const [i, c] of cases.entries()) {
    it(`case ${i}: ${c.note}`, () => {
      const frame = parseHex(c.frame);
      expect(frame).not.toBeNull();
      expect(rule.evaluate(c.concept === null ? null : parseInt(c.concept, 16), frame!)).toEqual({ allowed: c.allowed, reason: c.reason });
    });
  }
});

describe("TelegramRule loading", () => {
  const frame = Uint8Array.from([0x82, 0x12, 0xf1, 0x1a, 0x80]);
  it("refuses everything when the version is 3", () => {
    const r = TelegramRule.parse(withEdit((o) => (o.version = 3)));
    expect(r.loadError).toContain("version 3 is not supported");
    expect(r.version).toBeNull();
    expect(r.evaluate(0x10f, frame)).toEqual({ allowed: false, reason: REASON_UNAVAILABLE });
  });
  it("refuses unknown and missing keys, duplicates, bad bytes", () => {
    expect(TelegramRule.parse(withEdit((o) => (o.extra = 1))).loadError).toContain("unknown key 'extra'");
    expect(TelegramRule.parse(withEdit((o) => delete o.exact)).loadError).toContain("missing 'exact'");
    expect(TelegramRule.parse(withEdit((o) => (o.readServices = ["22", "22"]))).loadError).toContain("twice");
    expect(TelegramRule.parse(withEdit((o) => (o.readServices = ["30"]))).loadError).toContain("never a read");
    expect(TelegramRule.parse(withEdit((o) => (o.adapterReads = ["fa"]))).loadError).toContain("upper-case");
    expect(TelegramRule.parse(withEdit((o) => (o.exact = [(o.exact as object[])[0], (o.exact as object[])[0]]))).loadError).toContain("listed twice");
    expect(TelegramRule.parse(withEdit((o) => (o.exact = [{ address: "57", data: "30 91", note: " " }]))).loadError).toContain("note");
    expect(TelegramRule.parse('{"version":2,"version":2}').loadError).not.toBeNull();
    expect(TelegramRule.parse("{").loadError).toContain("not valid JSON");
    expect(TelegramRule.parse('{"version":2.0}').loadError).not.toBeNull();
  });
  it("refuses an escaped lone surrogate in a note and in a key", () => {
    const base = JSON.stringify(good);
    const inNote = base.replace('"note":"n"', '"note":"n\\ud800"');
    expect(inNote).not.toBe(base);
    expect(TelegramRule.parse(inNote).loadError).toContain("lone surrogate");
    const inKey = base.replace('"exact"', '"ex\\udc00act"');
    expect(TelegramRule.parse(inKey).loadError).toContain("lone surrogate");
    expect(TelegramRule.parse(base.replace('"note":"n"', '"note":"n\\ud83d\\ude00"')).loadError).toBeNull();
  });
  it("refuses a file with a UTF-8 BOM", () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-"));
    const p = join(dir, "t.json");
    writeFileSync(p, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(good))]));
    expect(TelegramRule.load(p).loadError).not.toBeNull();
    writeFileSync(p, JSON.stringify(good));
    expect(TelegramRule.load(p).loadError).toBeNull();
  });
  it("a missing file does not load and refuses", () => {
    const r = TelegramRule.load("/nonexistent/telegrams.json");
    expect(r.loadError).not.toBeNull();
    expect(r.evaluate(0x10f, frame).reason).toBe(REASON_UNAVAILABLE);
  });
  it("exactEntries returns the parsed exact list", () => {
    const e = TelegramRule.parse(JSON.stringify(good)).exactEntries();
    expect(e).toEqual([{ address: 0x57, data: Uint8Array.from([0x30, 0x91, 1, 1]) }]);
  });
});
