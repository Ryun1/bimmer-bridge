import { describe, expect, it } from "vitest";
import { chargeBetween as between, chargeText, MIN_CHARGE_SPAN_MS } from "../src/chargeAccounting.js";
import { cycleShiftText } from "../src/formatBattery.js";
import { earlierFor, type Reading } from "../src/readings.js";
import { read as stored, reading } from "./stored.js";

interface Counters {
  charge?: number;
  discharge?: number;
  running?: number;
  /** The last registration's km (default 204,000); null: not in the read. */
  registeredKm?: number | null;
}

/** A stored N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 read with the three charge counters (Ah) given. */
function read(at: string, c: Counters): Reading {
  const set: Record<string, unknown> = c.registeredKm === null ? {} : { STAT_BATTERIETAUSCH_LETZTER_WERT: c.registeredKm ?? 204_000 };
  if (c.charge !== undefined) Object.assign(set, { STAT_BATTERIELADUNG_GESAMT_WERT: c.charge, STAT_BATTERIELADUNG_GESAMT_EINH: "Ah" });
  if (c.discharge !== undefined) Object.assign(set, { STAT_BATTERIEENTLADUNG_GESAMT_WERT: c.discharge, STAT_BATTERIEENTLADUNG_GESAMT_EINH: "Ah" });
  if (c.running !== undefined) Object.assign(set, { STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_WERT: c.running, STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_EINH: "Ah" });
  return reading(at, stored("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", [{}, set], at));
}

const chargeBetween = (prev: Reading, cur: Reading) => {
  const e = earlierFor(cur, prev);
  if (!("reading" in e)) throw new Error(e.why);
  return between(e.reading, cur);
};

// The owner's reads of 2026-12-04 and 2026-12-20.
const EARLIER = { charge: 832.744, discharge: 25.632, running: 0.878 };
const LATER = { charge: 936.437, discharge: 111.266, running: 4.078 };
const T1 = "2026-12-04T20:13:03Z";
const T2 = "2026-12-20T22:29:03Z";

describe("chargeBetween", () => {
  it("calculates the engine-off average between two reads", () => {
    const d = chargeBetween(read(T1, EARLIER), read(T2, LATER));
    expect(d.off).toEqual({ ah: expect.closeTo(82.434, 3), hours: expect.closeTo(386.267, 2), mA: 213 });
    expect(d.why).toBeUndefined();
    expect(d.lines).toEqual([
      "    total charge: 832.744 → 936.437 Ah (+103.693)",
      "    total discharge: 25.632 → 111.266 Ah (+85.634)",
      "    discharge with the engine running: 0.878 → 4.078 Ah (+3.2)",
    ]);
    expect(chargeText(d).at(-1)).toMatch(/^ *calculated: discharge with the engine off 82\.434 Ah over 386\.3 h between the reads = 213 mA on average/);
    expect(chargeText(d).at(-1)).toBe(
      "    calculated: discharge with the engine off 82.434 Ah over 386.3 h between the reads = 213 mA on average (the hours include any time the engine ran; counters from the DME, the division is the bridge's)",
    );
    expect(chargeText(d)).toHaveLength(4);
  });

  it("gives no average and says why: a counter lower than before, a counter missing, reads 5 h apart", () => {
    // A registration reset the counters between the reads.
    const reset = chargeBetween(read(T1, EARLIER), read(T2, { charge: 3.1, discharge: 1.2, running: 0.1 }));
    expect(reset.off).toBeUndefined();
    expect(reset.why).toBe("not calculated: total charge is lower than in the earlier read (a battery registration resets the counters)");
    expect(reset.lines).toHaveLength(3);
    const lowerDischarge = chargeBetween(read(T1, EARLIER), read(T2, { ...LATER, discharge: 20 }));
    expect(lowerDischarge.why).toBe("not calculated: total discharge is lower than in the earlier read (a battery registration resets the counters)");

    // A counter absent in the earlier read: no line for it, and the reason.
    const missing = chargeBetween(read(T1, { charge: 832.744, discharge: 25.632 }), read(T2, LATER));
    expect(missing.off).toBeUndefined();
    expect(missing.why).toBe("not calculated: discharge with the engine running was not read in the earlier read");
    expect(missing.lines).toEqual(["    total charge: 832.744 → 936.437 Ah (+103.693)", "    total discharge: 25.632 → 111.266 Ah (+85.634)"]);
    expect(chargeBetween(read(T1, EARLIER), read(T2, { charge: 936.437, running: 4.078 })).why).toBe("not calculated: total discharge was not read in the later read");

    // Reads 5 h apart.
    expect(MIN_CHARGE_SPAN_MS).toBe(6 * 3_600_000);
    const close = chargeBetween(read("2026-12-20T17:29:03Z", EARLIER), read(T2, LATER));
    expect(close.off).toBeUndefined();
    expect(close.why).toBe("not calculated: the reads are less than 6 h apart");

    for (const d of [reset, missing, close]) {
      const text = chargeText(d);
      expect(text.at(-1)).toBe(`    ${d.why}`);
      expect(text.join("\n")).not.toMatch(/mA/);
    }
  });

  it("no average when a battery was registered between the reads, though every counter is higher", () => {
    // Registered twice in a short time: the counters passed their old, small values before the later read.
    const d = chargeBetween(read(T1, { ...EARLIER, registeredKm: 204_000 }), read(T2, { ...LATER, registeredKm: 204_630 }));
    expect(d.off).toBeUndefined();
    expect(d.why).toBe("not calculated: a battery was registered between the reads, which resets the counters (the DME's last registration, on its own scale: 126,759 mi (204,000 km), then 127,151 mi (204,630 km))");
    expect(d.lines).toHaveLength(3);
    expect(chargeText(d).at(-1)).toBe(`    ${d.why}`);
    // Named before a lower or missing counter: it is the cause.
    const lower = chargeBetween(read(T1, EARLIER), read(T2, { charge: 3.1, discharge: 1.2, registeredKm: 204_630 }));
    expect(lower.why).toMatch(/^not calculated: a battery was registered between the reads/);
  });

  it("no average when only one read has the last registration, naming the read that lacks it; neither: as without the check", () => {
    const lacks = { registeredKm: null };
    const earlier = chargeBetween(read(T1, { ...EARLIER, ...lacks }), read(T2, LATER));
    expect(earlier.off).toBeUndefined();
    expect(earlier.why).toBe("not calculated: the last battery registration was not read in the earlier read");
    expect(earlier.lines).toHaveLength(3);
    const later = chargeBetween(read(T1, EARLIER), read(T2, { ...LATER, ...lacks }));
    expect(later.off).toBeUndefined();
    expect(later.why).toBe("not calculated: the last battery registration was not read in the later read");
    expect(chargeBetween(read(T1, { ...EARLIER, ...lacks }), read(T2, { ...LATER, ...lacks })).off?.mA).toBe(213);
  });

  it("no average when the engine-running counter rose more than the total discharge", () => {
    const d = chargeBetween(read(T1, EARLIER), read(T2, { ...LATER, running: 90 }));
    expect(d.off).toBeUndefined();
    expect(d.why).toBe("not calculated: discharge with the engine running grew more than total discharge");
  });

  it("exactly 6 h apart is enough", () => {
    expect(chargeBetween(read("2026-12-20T16:29:03Z", EARLIER), read(T2, LATER)).off?.hours).toBe(6);
  });
});

describe("cycleShiftText", () => {
  // 31 distinct completed-cycle values, newest first: only one shift can fit.
  const before = Array.from({ length: 31 }, (_, i) => (i * 7) % 31);
  it("numbers the new cycles newest first and totals them", () => {
    const cur = [0, 1, ...before.slice(0, 29)];
    expect(cycleShiftText(before, cur)).toBe(
      [
        "2 new (count exact: 29 cycles overlap)",
        "  1 no violation, no standing consumer",
        "  2 80–200 mA, no standing consumer",
        "  totals: 1× no violation, no standing consumer; 1× 80–200 mA, no standing consumer",
      ].join("\n"),
    );
  });
  it("totals largest first", () => {
    const cur = [1, 0, 1, ...before.slice(0, 28)];
    expect(cycleShiftText(before, cur).split("\n").at(-1)).toBe("  totals: 2× 80–200 mA, no standing consumer; 1× no violation, no standing consumer");
  });
  it("keeps the 0 new and not-countable texts", () => {
    expect(cycleShiftText(before, before)).toBe("0 new");
    expect(cycleShiftText(Array(31).fill(0), Array(31).fill(0))).toBe("0 or more new cycles (the record repeats, so the count cannot be told)");
    expect(cycleShiftText(before, Array(31).fill(15))).toBe("more than 23 new cycles, or the record was reset");
  });
});
