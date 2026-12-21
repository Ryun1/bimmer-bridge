import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { framesDigest, judgeSent, SentLogSchema, sentFrames } from "../src/sentCheck.js";
import { REASON_UNAVAILABLE, TelegramRule } from "../src/telegramRule.js";

const CASES_PATH = fileURLToPath(new URL("../../policy/cases/telegram-cases.json", import.meta.url));
const cases = JSON.parse(readFileSync(CASES_PATH, "utf8")).cases as {
  concept: string | null;
  frame: string;
  allowed: boolean;
  reason: string | null;
  note: string;
}[];

const rule = TelegramRule.load();
const BMW_FAST = 0x010f;
const READ = "82 12 F1 1A 80 9F";
/** The sweep's K1 `$14` (ClearDiagnosticInformation) telegram. */
const CLEAR = "83 12 F1 14 FF FF";

type Status = "sent" | "failed" | "cancelled";
const frame = (hex: string, concept: number | null = BMW_FAST, status: Status = "sent") => ({ concept, hex, status });
const record = (frames: ReturnType<typeof frame>[], o: { live?: boolean; complete?: boolean } = {}) => ({
  live: o.live ?? true,
  complete: o.complete ?? true,
  frames,
});

describe("judgeSent against policy/cases/telegram-cases.json", () => {
  it("loads the repo rule and has cases", () => {
    expect(rule.loadError).toBeNull();
    expect(cases.length).toBeGreaterThan(50);
  });
  for (const [i, c] of cases.entries()) {
    it(`case ${i}: ${c.note}`, () => {
      const concept = c.concept === null ? null : parseInt(c.concept, 16);
      const finding = judgeSent(rule, record([frame(c.frame, concept)]));
      if (c.allowed) {
        expect(finding).toBeNull();
      } else if (c.frame.trim() === "") {
        // An empty frame is not judged: the record that lists it cannot be read (still a finding).
        expect(finding).toEqual({ kind: "unreadable", detail: "frame 0 is empty" });
      } else {
        expect(finding).toMatchObject({ kind: "refused", index: 0, concept, reason: c.reason });
        expect(finding?.kind === "refused" && [...finding.frame]).toEqual(c.frame.split(" ").map((b) => parseInt(b, 16)));
      }
    });
  }
});

describe("judgeSent: frames", () => {
  it("refuses the sweep's K1 $14 frame under 0x010F (service)", () => {
    const f = judgeSent(rule, record([frame(CLEAR)]));
    expect(f).toEqual({ kind: "refused", index: 0, concept: BMW_FAST, frame: Uint8Array.from([0x83, 0x12, 0xf1, 0x14, 0xff, 0xff]), reason: "service" });
  });

  for (const status of ["failed", "cancelled"] as const) {
    it(`judges a ${status} frame as a sent one`, () => {
      expect(judgeSent(rule, record([frame(CLEAR, BMW_FAST, status)]))).toMatchObject({ kind: "refused", reason: "service" });
      expect(judgeSent(rule, record([frame(READ, BMW_FAST, status)]))).toBeNull();
    });
  }

  it("names the first refused frame, after allowed ones", () => {
    const f = judgeSent(rule, record([frame(READ), frame(READ), frame("82 12 F1 1A 80", null), frame(CLEAR)]));
    expect(f).toMatchObject({ kind: "refused", index: 2, concept: null, reason: "no_concept" });
  });

  it("allows a record of allowed frames", () => {
    expect(judgeSent(rule, record([frame(READ), frame("84 12 F1 18 02 FF FF")]))).toBeNull();
  });

  it("refuses every frame when the rule did not load (fail closed)", () => {
    const broken = TelegramRule.parse("{}");
    expect(broken.loadError).not.toBeNull();
    expect(judgeSent(broken, record([frame(READ)]))).toMatchObject({ kind: "refused", index: 0, reason: REASON_UNAVAILABLE });
  });

  it("judges frames of a request that is not live", () => {
    expect(judgeSent(rule, record([frame(CLEAR)], { live: false }))).toMatchObject({ kind: "refused", reason: "service" });
  });

  it("finds a frame whose hex cannot be read unreadable, before a later refusal", () => {
    for (const hex of ["", "   ", "8212F1", "82 12 G1", "82  12", "823 12", "82 12 F1\u0000"]) {
      const f = judgeSent(rule, record([frame(READ), frame(hex), frame(CLEAR)]));
      if (hex === "82  12") {
        // parseHex reads a doubled space as one separator: the frame is two bytes and malformed.
        expect(f).toMatchObject({ kind: "refused", index: 1, reason: "malformed" });
        continue;
      }
      expect(f, JSON.stringify(hex)).toMatchObject({ kind: "unreadable" });
      expect(f?.kind === "unreadable" && f.detail).toContain("frame 1");
    }
  });

  it("finds a refused frame before a later unreadable one", () => {
    expect(judgeSent(rule, record([frame(CLEAR), frame("zz")]))).toMatchObject({ kind: "refused", index: 0 });
  });

  it("reads a frame of the engine's largest size (0x800 bytes, P21)", () => {
    const hex = Array.from({ length: 0x800 }, () => "FF").join(" ");
    expect(hex.length).toBe(3 * 2048 - 1);
    expect(SentLogSchema.safeParse(record([frame(hex)])).success).toBe(true);
    expect(judgeSent(rule, record([frame(hex)]))).toMatchObject({ kind: "refused", reason: "malformed" });
    expect(judgeSent(rule, record([frame(hex + " FF")]))).toMatchObject({ kind: "unreadable" });
  });
});

describe("judgeSent: the record", () => {
  it("no_record when the answer has no sent", () => {
    expect(judgeSent(rule, undefined)).toEqual({ kind: "no_record" });
  });

  it("unreadable when the record does not match the contract", () => {
    const bad: unknown[] = [
      null,
      "sent",
      {},
      { live: true, complete: true },
      { live: "yes", complete: true, frames: [] },
      record([{ concept: 271, hex: READ, status: "written" } as never]),
      record([{ concept: -1, hex: READ, status: "sent" }]),
      record([{ concept: 0x1_0000_0000, hex: READ, status: "sent" }]),
      record([{ concept: 1.5, hex: READ, status: "sent" }]),
      record([{ concept: "010F", hex: READ, status: "sent" } as never]),
      record([{ hex: READ, status: "sent" } as never]),
      record([{ concept: 271, hex: 7, status: "sent" } as never]),
      record(Array.from({ length: 4097 }, () => frame(READ))),
    ];
    for (const b of bad) {
      const f = judgeSent(rule, b);
      expect(f, JSON.stringify(b)?.slice(0, 80)).toMatchObject({ kind: "unreadable" });
      if (f?.kind === "unreadable") {
        expect(f.detail.length).toBeGreaterThan(0);
        expect(f.detail.length).toBeLessThanOrEqual(200);
        expect(f.detail).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      }
    }
  });

  it("unreadable when the record or a frame carries a key the Mac does not know", () => {
    expect(judgeSent(rule, { ...record([frame(READ)]), truncated: true })).toMatchObject({ kind: "unreadable" });
    expect(judgeSent(rule, record([{ ...frame(READ), len: 99 } as never]))).toMatchObject({ kind: "unreadable" });
    expect(judgeSent(rule, { ...record([]), truncated: true })).toMatchObject({ kind: "unreadable" });
  });

  it("reads every sent record both engines answer in the golden files, and passes every frame in them", () => {
    const records: unknown[] = [];
    const walk = (x: unknown): void => {
      if (Array.isArray(x)) x.forEach(walk);
      else if (typeof x === "object" && x !== null)
        for (const [k, v] of Object.entries(x)) {
          if (k === "sent" && typeof v === "object" && v !== null && !Array.isArray(v)) records.push(v);
          walk(v);
        }
    };
    for (const name of ["job-cases.json", "stdio-cases.json"])
      walk(JSON.parse(readFileSync(fileURLToPath(new URL(`../../policy/cases/golden/${name}`, import.meta.url)), "utf8")));
    expect(records.length).toBeGreaterThan(100);
    for (const r of records) expect(SentLogSchema.safeParse(r).error?.issues[0], JSON.stringify(r).slice(0, 200)).toBeUndefined();
    // The engines' gate let these frames go to the (simulated) car; the Mac's independent rule
    // must pass them too, or every native car call would latch the bridge.
    for (const r of records) expect(judgeSent(rule, r as never), JSON.stringify(r).slice(0, 200)).toBeNull();
    const frames = records.reduce<number>((n, r) => n + SentLogSchema.parse(r).frames.length, 0);
    expect(frames).toBeGreaterThan(0);
  });

  it("reads a record of 4096 frames", () => {
    expect(judgeSent(rule, record(Array.from({ length: 4096 }, () => frame(READ))))).toBeNull();
  });

  it("incomplete when the engine says the record is not complete, whatever it lists", () => {
    expect(judgeSent(rule, record([], { complete: false }))).toEqual({ kind: "incomplete" });
    expect(judgeSent(rule, record([frame(READ)], { complete: false }))).toEqual({ kind: "incomplete" });
    expect(judgeSent(rule, record([frame(CLEAR)], { complete: false, live: false }))).toEqual({ kind: "incomplete" });
  });

  it("nothing when a whole live record lists no frame: a job that only reads the cable's lines (UTILITY, TMODE) writes none", () => {
    expect(judgeSent(rule, record([]))).toBeNull();
  });

  it("nothing when a request that was not live lists no frame", () => {
    expect(judgeSent(rule, record([], { live: false }))).toBeNull();
  });
});

describe("sentFrames and framesDigest: what the audit line counts and hashes (B17 fix round 1)", () => {
  const rec = (frames: { hex: string; status: string }[]) => ({ live: true, complete: true, frames: frames.map((f) => ({ concept: 1, ...f })) });

  it("only frames with status sent are counted as sent; failed and cancelled ones are counted apart", () => {
    const got = sentFrames(rec([{ hex: "82 12 F1", status: "sent" }, { hex: "82 12 F2", status: "failed" }, { hex: "82 12 F3", status: "cancelled" }]));
    expect(got?.sent.map((b) => Buffer.from(b).toString("hex"))).toEqual(["8212f1"]);
    expect(got?.failed).toBe(2);
    expect(sentFrames({ live: true })).toBeNull();
    // A frame judgeSent cannot read (empty, or not spaced hex) makes the count unknown (fix round 2).
    expect(sentFrames(rec([{ hex: "82 12 F1", status: "sent" }, { hex: "", status: "sent" }]))).toBeNull();
    expect(sentFrames(rec([{ hex: "zz", status: "failed" }]))).toBeNull();
  });

  it("the hash keeps frame boundaries: two frame lists with the same bytes hash differently", () => {
    const h = (frames: number[][]) => {
      const hash = createHash("sha256");
      for (const f of frames) framesDigest(hash, Uint8Array.from(f));
      return hash.digest("hex");
    };
    expect(h([[0x82, 0x12], [0xf1]])).not.toBe(h([[0x82], [0x12, 0xf1]]));
    // Each frame is its 2-byte big-endian length, then its bytes.
    expect(h([[0x82, 0x12]])).toBe(createHash("sha256").update(Uint8Array.from([0, 2, 0x82, 0x12])).digest("hex"));
  });
});
