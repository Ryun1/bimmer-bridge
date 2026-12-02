import { describe, expect, it } from "vitest";
import type { JobResult } from "../src/agentClient.js";
import { storedTime } from "../src/formatCommon.js";
import { formatJobResult } from "../src/formatEdiabas.js";
import { isRingBufferResult } from "../src/formatRingBuffer.js";

const AT = "2026-12-02T08:00:00Z";
const res = (sets: Record<string, unknown>[], o: Partial<JobResult> = {}): JobResult => ({
  ecu: "CAS",
  job: "STATUS_ZVFH_RINGBUFFER",
  variant: "CAS",
  jobStatus: "OKAY",
  systemResults: null,
  sets,
  durationMs: 40,
  ...o,
});
/** 32 entries: slot i holds `10` + i as hex (1000, 1001, …), with overrides. */
function hex(over: Record<number, string> = {}): string {
  return [...Array(32).keys()].map((i) => over[i] ?? `10${i.toString(16).toUpperCase().padStart(2, "0")}`).join("");
}
const set = (p: unknown, h = hex()) => ({ BUFFER_POINTER: p, ZVFH_RINGBUFFER: h, JOB_STATUS: "OKAY", _TEL_ANTWORT: "AABB" });

describe("isRingBufferResult", () => {
  it("only CAS's job, status OKAY, with a whole number of 2-byte hex entries", () => {
    expect(isRingBufferResult(res([set(3)]))).toBe(true);
    expect(isRingBufferResult(res([set(3)], { variant: null }))).toBe(true);
    expect(isRingBufferResult(res([set(3)], { variant: "KGM_60" }))).toBe(false);
    expect(isRingBufferResult(res([set(3)], { jobStatus: "ERROR_ECU_NACK" }))).toBe(false);
    expect(isRingBufferResult(res([set(3, "ABC")]))).toBe(false);
    expect(isRingBufferResult(res([set(3, "ZZZZ")]))).toBe(false);
    expect(isRingBufferResult(res([{ JOB_STATUS: "OKAY" }]))).toBe(false);
  });
});

describe("the ring buffer view", () => {
  it("lists newest first from the pointer (an entry count), says it is not decoded, keeps other fields", () => {
    const t = formatJobResult(res([set(3)]));
    expect(t).toContain("32 entries of 2 bytes, as the module sent them. CAS.PRG has no table for the codes");
    expect(t).toContain("BUFFER_POINTER 0x03, read as an entry count: next write at slot 3");
    expect(t).toContain("Newest first, slot:entry:\n  2:1002 1:1001 0:1000 31:101F 30:101E");
    expect(t).toContain("other: _TEL_ANTWORT=");
    expect(t).not.toContain("JOB_STATUS");
  });

  it("a pointer of 32 to 63 is a byte offset", () => {
    expect(formatJobResult(res([set(0x22)]))).toContain("a byte offset (32 or more): next write at slot 17");
    expect(formatJobResult(res([set(0x22)]))).toContain("Newest first, slot:entry:\n  16:1010 15:100F");
  });

  it("buffer order when the pointer cannot be placed", () => {
    expect(formatJobResult(res([set(0x41)]))).toContain("not a slot or an even byte offset");
    expect(formatJobResult(res([set(0x41)]))).toContain("Buffer order, slot:entry:\n  0:1000 1:1001");
    expect(formatJobResult(res([{ ZVFH_RINGBUFFER: hex() }]))).toContain("BUFFER_POINTER not returned");
    expect(formatJobResult(res([set(3, "1234ABCD")]))).toContain("(4 bytes, not the 64 the file describes)");
  });

  it("no change since the last read: says the CAS logged nothing new", () => {
    const t = formatJobResult(res([set(3)]), { previous: { at: AT, sets: [set(3)] } });
    expect(t).toContain(`No change since the read of ${storedTime(AT)}: the same pointer and all 32 entries the same, so the CAS logged no new action between the two reads.`);
    expect(t).not.toMatch(/[0-9A-F]{4}\*/);
  });

  it("new entries: marked, counted, with the pointer's move", () => {
    const t = formatJobResult(res([set(5, hex({ 3: "2301", 4: "2101" }))]), { previous: { at: AT, sets: [set(3)] } });
    expect(t).toContain(`Newest first, slot:entry (* changed since the read of ${storedTime(AT)}):\n  4:2101* 3:2301* 2:1002`);
    expect(t).toContain(`Since the read of ${storedTime(AT)}: 2 slots changed (3, 4); the pointer moved 2 slots (0x03 → 0x05).`);
  });

  it("the pointer moved but every code is the same; the pointer the same but codes changed (a full lap)", () => {
    expect(formatJobResult(res([set(5)]), { previous: { at: AT, sets: [set(3)] } })).toContain("no entry changed; the pointer moved 2 slots (0x03 → 0x05). New actions may have written the same codes");
    expect(formatJobResult(res([set(3, hex({ 9: "FFFF" }))]), { previous: { at: AT, sets: [set(3)] } })).toContain("1 slot changed (9). The pointer is the same, so a full lap (32 or more actions) was logged.");
  });

  it("both reads placed the same way: one pointer of 32 or more makes both byte offsets", () => {
    // 0x1E then 0x22: as bytes, slot 15 → 17, 2 slots (not 30 → 17).
    const t = formatJobResult(res([set(0x22)]), { previous: { at: AT, sets: [set(0x1e)] } });
    expect(t).toContain("the pointer moved 2 slots (0x1E → 0x22)");
    expect(t).toContain("a byte offset (32 or more): next write at slot 17");
    // Now below 32, the earlier read at 32 or more: this read is a byte offset too.
    const u = formatJobResult(res([set(0x02)]), { previous: { at: AT, sets: [set(0x3e)] } });
    expect(u).toContain("BUFFER_POINTER 0x02, read as a byte offset (the read it is compared with had 32 or more): next write at slot 1");
    expect(u).toContain("the pointer moved 2 slots (0x3E → 0x02)");
  });

  it("not compared: an earlier read of a different length, or none", () => {
    const d = formatJobResult(res([set(3)]), { previous: { at: AT, sets: [set(3, "1234")] } });
    expect(d).toContain("it had 1 entries, this one 32");
    expect(d).not.toContain("* changed since");
    expect(formatJobResult(res([set(3)]), { notCompared: "no earlier read stored" })).toContain("Not compared with an earlier read: no earlier read stored");
  });
});
