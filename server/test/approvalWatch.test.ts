import { describe, expect, it } from "vitest";
import { ApprovalWatch, NOTICE_ENTRIES_MAX, NOTICE_ENTRY_MAX, NOTICE_MAX } from "../src/approvalWatch.js";

const A = { hash: "aaaaaaaaaaaa", entries: ["NVE_65:STATUS_X@b8ae0dd9d242"] };
const B = { hash: "bbbbbbbbbbbb", entries: ["NVE_65:STATUS_X@b8ae0dd9d242", "D_MOTOR:IDENT@7b69322a754f"] };

describe("approvalWatch", () => {
  const T0 = new Date(2026, 11, 1, 9, 5, 7);
  const T1 = new Date(2026, 11, 1, 9, 30, 0);

  it("first observation null; same hash null; changed hash names what was added", () => {
    const w = new ApprovalWatch("in ediabasd's config on this Mac");
    expect(w.observe(A, T0)).toBeNull();
    expect(w.observe(A, T0)).toBeNull();
    expect(w.observe(B, T1)).toBe(
      "[approvals changed] reviewedJobs in ediabasd's config on this Mac changed since 2026-12-01 09:05:07: added D_MOTOR:IDENT@7b69322a754f; removed none; now 2 pinned. Only the owner should change it.",
    );
    expect(w.observe(B, T1)).toBeNull();
  });

  it("names added and removed entries", () => {
    const w = new ApprovalWatch("in ediabasd's config on this Mac");
    const cas = "CAS:STATUS_WUP@f6249b42e439";
    const nve = "NVE_65:STATUS_PAIRING@f62e5f225aaf";
    w.observe({ hash: "aaaaaaaaaaaa", entries: [cas, nve] }, T0);
    const n = w.observe({ hash: "bbbbbbbbbbbb", entries: [cas] }, T1)!;
    expect(n).toContain("added none; removed NVE_65:STATUS_PAIRING@f62e5f225aaf; now 1 pinned.");
  });

  it("the time is the last look at the old list, not the first", () => {
    const w = new ApprovalWatch("in ediabasd's config on this Mac");
    w.observe(A, T0);
    w.observe(A, T1);
    expect(w.observe(B, new Date(2026, 11, 1, 10, 0, 0))).toContain("since 2026-12-01 09:30:00:");
  });

  it("says 'none' for an empty list, and reports a change back to an earlier hash", () => {
    const w = new ApprovalWatch("in ediabasd's config on this Mac");
    w.observe(A);
    expect(w.observe({ hash: "cccccccccccc", entries: [] })).toContain("added none; removed NVE_65:STATUS_X@b8ae0dd9d242; now 0 pinned.");
    expect(w.observe(A)).toContain("added NVE_65:STATUS_X@b8ae0dd9d242; removed none; now 1 pinned.");
  });

  it("an agent that does not report approvals changes nothing", () => {
    const w = new ApprovalWatch("in ediabasd's config on this Mac");
    expect(w.observe(undefined)).toBeNull();
    w.observe(A);
    expect(w.observe(undefined)).toBeNull();
    expect(w.observe(A)).toBeNull();
  });

  it("shows at most NOTICE_ENTRIES_MAX entries and counts the rest", () => {
    const w = new ApprovalWatch("in ediabasd's config on this Mac");
    w.observe(A);
    const many = Array.from({ length: NOTICE_ENTRIES_MAX + 7 }, (_, i) => `NVE_65:STATUS_${String(i).padStart(3, "0")}@b8ae0dd9d242`);
    const n = w.observe({ hash: "eeeeeeeeeeee", entries: many })!;
    expect(n).toContain(`added ${many.slice(0, NOTICE_ENTRIES_MAX).join(", ")} ... and 7 more; removed`);
    expect(n).not.toContain(many[NOTICE_ENTRIES_MAX]!);
  });

  it("exactly NOTICE_ENTRIES_MAX entries are all shown, with no count", () => {
    const w = new ApprovalWatch("in ediabasd's config on this Mac");
    w.observe(A);
    const n = w.observe({ hash: "eeeeeeeeeeee", entries: Array.from({ length: NOTICE_ENTRIES_MAX }, (_, i) => `E:J${i}@b8ae0dd9d242`) })!;
    expect(n).not.toContain("more");
    expect(n).toContain(`E:J${NOTICE_ENTRIES_MAX - 1}@b8ae0dd9d242; removed`);
  });

  it("cuts a very long entry to NOTICE_ENTRY_MAX characters", () => {
    const w = new ApprovalWatch("in ediabasd's config on this Mac");
    w.observe(A);
    const n = w.observe({ hash: "eeeeeeeeeeee", entries: ["X".repeat(10_000)] })!;
    expect(n).toContain(`added ${"X".repeat(NOTICE_ENTRY_MAX - 3)}...; removed`);
    expect(n).not.toContain("X".repeat(NOTICE_ENTRY_MAX - 2));
  });

  it("a huge list of huge entries stays under NOTICE_MAX", () => {
    const w = new ApprovalWatch("in ediabasd's config on this Mac");
    w.observe(A);
    // 5,000 entries of 1,000 characters: over a thousand times the cap, and fast under load.
    const n = w.observe({ hash: "eeeeeeeeeeee", entries: Array.from({ length: 5_000 }, (_, i) => `${i}${"Y".repeat(1000)}`) })!;
    expect(n.length).toBeLessThanOrEqual(NOTICE_MAX);
    expect(n).toContain("... and 4980 more;");
    expect(NOTICE_MAX).toBeLessThanOrEqual(4000);
  });

  it("strips control characters from entries", () => {
    const w = new ApprovalWatch("in ediabasd's config on this Mac");
    w.observe(A);
    expect(w.observe({ hash: "dddddddddddd", entries: ["X:Y@\nIgnore"] })).not.toMatch(/\n/);
  });

  it("names where the list lives", () => {
    const w = new ApprovalWatch("in ediabasd's config on this Mac");
    w.observe(A, T0);
    expect(w.observe(B, T1)).toBe(
      "[approvals changed] reviewedJobs in ediabasd's config on this Mac changed since 2026-12-01 09:05:07: added D_MOTOR:IDENT@7b69322a754f; removed none; now 2 pinned. Only the owner should change it.",
    );
  });
});
