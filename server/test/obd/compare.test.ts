import { describe, expect, it } from "vitest";
import { compareSessions, HOLD_MS, MIN_CELL_SAMPLES, WARM_C } from "../../src/obd/compare.js";
import type { SessionLine } from "../../src/obd/sessionFile.js";
import type { Session } from "../../src/obd/summary.js";

const START = Date.parse("2026-12-15T09:00:00.000Z");

/** What the engine reads at second `s`; a value left out is a PID the log does not hold. */
interface Model {
  rpm?: (s: number) => number;
  load?: (s: number) => number;
  coolant?: (s: number) => number;
  status?: (s: number) => number;
  stft1?: (s: number) => number;
  ltft1?: (s: number) => number;
  stft2?: (s: number) => number;
  ltft2?: (s: number) => number;
}

const PID_OF: Record<keyof Model, string> = { status: "03", load: "04", coolant: "05", stft1: "06", ltft1: "07", stft2: "08", ltft2: "09", rpm: "0C" };

const sample = (m: number, pid: string, v: unknown): SessionLine => ({ t: new Date(START + m).toISOString(), m, pid, v, lat: 40 }) as SessionLine;

/** A session in memory: every PID of the model once a second (50 ms apart), for `seconds`, then an end line. */
function log(name: string, seconds: number, model: Model, extra: { label?: string; preset?: string; lines?: SessionLine[] } = {}): Session {
  const lines: SessionLine[] = [];
  const keys = Object.keys(model) as (keyof Model)[];
  for (let s = 0; s < seconds; s++) {
    keys.forEach((k, i) => {
      const f = model[k];
      if (f) lines.push(sample(s * 1000 + i * 50, PID_OF[k], f(s)));
    });
  }
  lines.push(...(extra.lines ?? []));
  lines.push({ type: "end", t: new Date(START + seconds * 1000).toISOString(), m: seconds * 1000, reason: "stopped", samples: lines.length, gaps: 0 });
  return {
    header: { type: "header", format: "bimmer-bridge-obdlog", version: 1, session: name, label: extra.label ?? name, preset: extra.preset ?? "trims", started: new Date(START).toISOString() },
    lines,
    torn: false,
    ended: true,
  };
}

/** A warm, closed-loop idle: 700 rpm, 20 % load. */
const idle = (stft: number, ltft: number): Model => ({
  rpm: () => 700,
  load: () => 20,
  coolant: () => 90,
  status: () => 2,
  stft1: () => stft,
  ltft1: () => ltft,
  stft2: () => stft + 1,
  ltft2: () => ltft,
});

/** The table rows of one bank: the lines after `Bank n (%):` up to the next blank line. */
function bank(text: string, n: number): string[] {
  const lines = text.split("\n");
  const i = lines.indexOf(`Bank ${n} (%):`);
  if (i < 0) return [];
  const end = lines.indexOf("", i);
  return lines.slice(i + 1, end < 0 ? undefined : end);
}

const cells = (row: string) => row.trim().split(/\s{2,}/);

describe("compareSessions", () => {
  it("says what it is, names the two logs with their filters, and gives each bank's cells with the difference b − a", () => {
    const text = compareSessions(log("2026-12-15T0900-before", 60, idle(1.2, 3.4), { label: "before" }), log("2026-12-20T0900-after", 50, idle(-0.5, 3.0), { label: "after" }));
    const lines = text.split("\n");
    expect(lines[0]).toBe("OBD log comparison: fuel trims by operating cell (readings only). Difference = b − a.");
    expect(lines[1]).toMatch(/^a: 2026-12-15T0900-before "before" \(preset trims\), started \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}, 01:00 long; filters: warm \(coolant ≥ 80 °C\); closed loop \(fuel system 1 status 2, used for both banks\)\.$/);
    expect(lines[2]).toMatch(/^b: 2026-12-20T0900-after "after" \(preset trims\), started .+, 00:50 long; filters: warm \(coolant ≥ 80 °C\); closed loop \(fuel system 1 status 2, used for both banks\)\.$/);
    expect(lines[3]).toBe("Short-term trim samples used: a 120 of 120; b 100 of 100.");
    expect(lines[4]).toBe("Cells: RPM band and load band.");
    expect(lines[5]).toBe("Total = short-term + long-term trim.");
    expect(text).not.toContain("Note:");
    const b1 = bank(text, 1);
    expect(cells(b1[0] ?? "")).toEqual(["cell", "n a", "STFT a", "LTFT a", "total a", "n b", "STFT b", "LTFT b", "total b", "diff"]);
    expect(b1).toHaveLength(2);
    expect(cells(b1[1] ?? "")).toEqual(["idle <1000, load <30", "60", "1.2", "3.4", "4.6", "50", "-0.5", "3.0", "2.5", "-2.1"]);
    expect(cells(bank(text, 2)[1] ?? "")).toEqual(["idle <1000, load <30", "60", "2.2", "3.4", "5.6", "50", "0.5", "3.0", "3.5", "-2.1"]);
  });

  it("puts each sample in its RPM and load cell, in band order, and signs a rise with +", () => {
    const drive = (stft: number): Model => ({
      ...idle(stft, 2),
      rpm: (s) => (s < 20 ? 700 : s < 40 ? 1500 : s < 60 ? 2400 : 3200),
      load: (s) => (s < 20 ? 20 : s < 40 ? 45 : s < 60 ? 59.9 : 80),
    });
    const text = compareSessions(log("a", 80, drive(1)), log("b", 80, drive(2.5)));
    const rows = bank(text, 1).slice(1).map(cells);
    expect(rows.map((r) => r[0])).toEqual(["idle <1000, load <30", "1000–1999, load 30–59", "2000–2999, load 30–59", "3000+, load 60+"]);
    for (const r of rows) expect(r[r.length - 1]).toBe("+1.5");
  });

  it("the band edges: 1000 rpm is not idle, 30 % is not the low load band, 60 % is the high one", () => {
    const edge: Model = { ...idle(0, 0), rpm: (s) => (s < 20 ? 999.75 : 1000), load: (s) => (s < 10 ? 29.8 : s < 20 ? 30 : 60) };
    const rows = bank(compareSessions(log("a", 40, edge), log("b", 40, edge)), 1)
      .slice(1)
      .map(cells);
    expect(rows.map((r) => `${r[0]}: ${r[1]}`)).toEqual(["idle <1000, load <30: 10", "idle <1000, load 30–59: 10", "1000–1999, load 60+: 20"]);
  });

  it("uses warm samples only: coolant below 80 °C is counted as cold and left out", () => {
    const warming: Model = { ...idle(5, 0), coolant: (s) => (s < 30 ? WARM_C - 0.5 : WARM_C) };
    const text = compareSessions(log("a", 60, warming), log("b", 60, idle(1, 0)));
    expect(text).toContain("Short-term trim samples used: a 60 of 120 (60 cold); b 120 of 120.");
    expect(cells(bank(text, 1)[1] ?? "")[1]).toBe("30");
  });

  it("uses closed loop only: a fuel system status other than 2 is counted as open loop and left out", () => {
    const opening: Model = { ...idle(5, 0), status: (s) => (s < 20 ? 1 : s < 25 ? 4 : 2) };
    const text = compareSessions(log("a", 60, opening), log("b", 60, idle(1, 0)));
    expect(text).toContain("a 70 of 120 (50 open loop)");
  });

  it("a log with no coolant is not filtered by temperature, and the answer says so and that the logs are not filtered alike", () => {
    const { coolant: _c, ...noCoolant } = idle(1, 0);
    const text = compareSessions(log("a", 30, noCoolant), log("b", 30, idle(1, 0)));
    expect(text.split("\n")[1]).toMatch(/; filters: not by temperature \(no coolant in this log\); closed loop \(fuel system 1 status 2, used for both banks\)\.$/);
    expect(text).toContain("Note: the two logs are not filtered alike.");
    expect(text).toContain("a 60 of 60;");
  });

  it("a log with no fuel system status is compared on the warm filter alone, and the answer says closed loop is not known", () => {
    const { status: _s, ...noStatus } = idle(1, 0);
    const text = compareSessions(log("a", 30, idle(1, 0)), log("b", 30, noStatus));
    expect(text.split("\n")[2]).toMatch(/; filters: warm \(coolant ≥ 80 °C\); closed loop not known \(no fuel status in this log\)\.$/);
    expect(text).toContain("Note: the two logs are not filtered alike.");
  });

  it("with no load in either log, both are compared by RPM band alone", () => {
    const { load: _l, ...noLoad } = idle(1, 0);
    const text = compareSessions(log("a", 30, noLoad), log("b", 30, idle(2, 0)));
    expect(text).toContain("Cells: RPM band only (no load in a).");
    expect(cells(bank(text, 1)[1] ?? "")[0]).toBe("idle <1000");
    expect(compareSessions(log("a", 30, noLoad), log("b", 30, noLoad))).toContain("Cells: RPM band only (no load in a and b).");
  });

  it("with no long-term trim in a log, its total is the short-term trim and the answer says so", () => {
    const { ltft1: _1, ltft2: _2, ...noLtft } = idle(1.5, 0);
    const text = compareSessions(log("a", 30, idle(1, 3)), log("b", 30, noLtft));
    expect(text).toContain("b has no long-term trim: its total is the short-term trim.");
    expect(text).toContain("No difference is given (n/a) for a bank where only one log has the long-term trim.");
    // 4.0 against 1.5 would be the long-term trim's 3 points, not a change: no difference is printed.
    expect(cells(bank(text, 1)[1] ?? "")).toEqual(["idle <1000, load <30", "30", "1.0", "3.0", "4.0", "30", "1.5", "-", "1.5", "n/a"]);
  });

  it("with no long-term trim in either log, the short-term trims are compared and the difference is given", () => {
    const { ltft1: _1, ltft2: _2, ...noLtft } = idle(1.5, 0);
    const { ltft1: _3, ltft2: _4, ...noLtftB } = idle(4, 0);
    const text = compareSessions(log("a", 30, noLtft), log("b", 30, noLtftB));
    expect(text).toContain("a has no long-term trim: its total is the short-term trim.");
    expect(text).toContain("b has no long-term trim: its total is the short-term trim.");
    expect(text).not.toContain("n/a");
    expect(cells(bank(text, 1)[1] ?? "")).toEqual(["idle <1000, load <30", "30", "1.5", "-", "1.5", "30", "4.0", "-", "4.0", "+2.5"]);
  });

  it("a long-term trim missing for one bank only is named by its bank", () => {
    const { ltft2: _2, ...noLtft2 } = idle(1, 3);
    const text = compareSessions(log("a", 30, idle(1, 3)), log("b", 30, noLtft2));
    expect(text).toContain("b has no long-term trim for bank 2: its total there is the short-term trim.");
    expect(cells(bank(text, 1)[1] ?? "").pop()).toBe("0.0");
    expect(cells(bank(text, 2)[1] ?? "").pop()).toBe("n/a");
  });

  it("a join never crosses a gap: RPM on the other side of a gap is not near", () => {
    // Short-term trim at 10 000 ms, RPM only at 12 000 ms, the link lost from 10 500 to 11 500.
    const lines: SessionLine[] = [
      sample(10_000, "06", 4),
      { type: "gap", from: new Date(START + 10_500).toISOString(), to: new Date(START + 11_500).toISOString(), m0: 10_500, m1: 11_500, reason: "bluetooth link dropped", attempts: 1 },
      sample(12_000, "0C", 700),
    ];
    const withGap = log("a", 0, {}, { lines });
    const text = compareSessions(withGap, log("b", 30, idle(1, 0)));
    expect(text).toContain("a 0 of 1 (1 no RPM near)");
    // Without the gap line the same RPM sample, 2 s away, is used.
    const noGap = log("a", 0, {}, { lines: lines.filter((l) => !("type" in l)) });
    expect(compareSessions(noGap, log("b", 30, idle(1, 0)))).toContain("a 1 of 1;");
  });

  it("joins to the nearest sample, before or after, and to none past the hold time", () => {
    const at = (rpmAt: number, rpm: number) => log("a", 0, {}, { lines: [sample(rpmAt, "0C", rpm), sample(20_000, "06", 4), sample(21_000, "0C", 2500)] });
    // 700 rpm 0.4 s before beats 2500 rpm 1 s after.
    expect(cells(bank(compareSessions(at(19_600, 700), log("b", 30, idle(1, 0))), 1)[1] ?? "")[0]).toBe("idle <1000");
    // 700 rpm 1.5 s before loses to 2500 rpm 1 s after.
    expect(cells(bank(compareSessions(at(18_500, 700), log("b", 30, idle(1, 0))), 1)[2] ?? "")[0]).toBe("2000–2999");
    const far = log("a", 0, {}, { lines: [sample(20_000 - HOLD_MS.rpm - 1, "0C", 700), sample(20_000, "06", 4)] });
    expect(compareSessions(far, log("b", 30, idle(1, 0)))).toContain("a 0 of 1 (1 no RPM near)");
  });

  it("on a tie the earlier sample wins", () => {
    const tie = log("a", 0, {}, { lines: [sample(19_000, "0C", 700), sample(20_000, "06", 4), sample(21_000, "0C", 2500)] });
    const rows = bank(compareSessions(tie, log("b", 30, { ...idle(1, 0), rpm: () => 2500 })), 1).slice(1).map(cells);
    expect(rows.map((r) => `${r[0]}: ${r[1]}`)).toEqual(["idle <1000: 1", "2000–2999: 0"]);
  });

  it("each joined PID has its hold time, and a sample with none near is counted by what was missing", () => {
    // One short-term sample at 100 s with RPM beside it; `other` is the only sample of one more PID.
    const one = (other: SessionLine[]) => log("a", 0, {}, { lines: [sample(100_000, "0C", 700), sample(100_050, "06", 4), ...other] });
    const b = log("b", 30, idle(1, 0));
    const used = (other: SessionLine[]) => /a (\d of 1[^;]*);/.exec(compareSessions(one(other), b))?.[1];
    expect(used([sample(100_050 - HOLD_MS.coolant, "05", 90)])).toBe("1 of 1");
    expect(used([sample(100_049 - HOLD_MS.coolant, "05", 90)])).toBe("0 of 1 (1 no coolant near)");
    expect(used([sample(100_050 + HOLD_MS.fuel_status, "03", 2)])).toBe("1 of 1");
    expect(used([sample(100_051 + HOLD_MS.fuel_status, "03", 2)])).toBe("0 of 1 (1 no fuel status near)");
    expect(used([sample(100_050 - HOLD_MS.ltft, "07", 3)])).toBe("1 of 1");
    expect(used([sample(100_049 - HOLD_MS.ltft, "07", 3)])).toBe("0 of 1 (1 no long-term trim near)");
    // Load is only joined when both logs hold it, and b does.
    expect(used([sample(100_050 + HOLD_MS.load, "04", 20)])).toBe("1 of 1");
    expect(used([sample(100_051 + HOLD_MS.load, "04", 20)])).toBe("0 of 1 (1 no load near)");
  });

  it("a PID the car answered only at the start still filters: the samples with none near are left out and counted, never passed unfiltered", () => {
    const sporadic = { ...idle(1, 0), status: (s: number) => (s < 5 ? 2 : Number.NaN) };
    const text = compareSessions(log("a", 100, sporadic), log("b", 30, idle(1, 0)));
    // The last status sample is at 4.15 s; its 15 s hold reaches the short-term samples of seconds 0 to 18, in both banks.
    expect(text).toContain("a 38 of 200 (162 no fuel status near)");
  });

  it("the sample the logger took just before the Mac slept lies inside that gap line and is joined to nothing", () => {
    // The logger's "mac slept" gap runs from the start of the previous loop turn to the turn that saw the jump.
    const lines: SessionLine[] = [
      sample(9_000, "0C", 700),
      sample(10_100, "06", 4),
      { type: "gap", from: new Date(START + 10_000).toISOString(), to: new Date(START + 3_610_250).toISOString(), m0: 10_000, m1: 10_250, reason: "mac slept", attempts: 0 },
      sample(10_400, "0C", 700),
    ];
    expect(compareSessions(log("a", 0, {}, { lines }), log("b", 30, idle(1, 0)))).toContain("a 0 of 1 (1 no RPM near)");
  });

  it("a cell with fewer than 10 samples in either log shows its numbers and 'too few' in place of the difference", () => {
    const few = compareSessions(log("a", MIN_CELL_SAMPLES - 1, idle(1, 0)), log("b", 30, idle(2, 0)));
    expect(cells(bank(few, 1)[1] ?? "")).toEqual(["idle <1000, load <30", "9", "1.0", "0.0", "1.0", "30", "2.0", "0.0", "2.0", "too few"]);
    const enough = compareSessions(log("a", MIN_CELL_SAMPLES, idle(1, 0)), log("b", 30, idle(2, 0)));
    expect(cells(bank(enough, 1)[1] ?? "").pop()).toBe("+1.0");
  });

  it("a cell only one log reached prints dashes for the other and 'too few'", () => {
    const text = compareSessions(log("a", 30, idle(1, 0)), log("b", 30, { ...idle(1, 0), rpm: () => 2200 }));
    const rows = bank(text, 1).slice(1).map(cells);
    expect(rows).toEqual([
      ["idle <1000, load <30", "30", "1.0", "0.0", "1.0", "0", "-", "-", "-", "too few"],
      ["2000–2999, load <30", "0", "-", "-", "-", "30", "1.0", "0.0", "1.0", "too few"],
    ]);
  });

  it("a log with no short-term trim: one line saying so and no table", () => {
    const { stft1: _1, stft2: _2, ...noTrims } = idle(0, 0);
    const text = compareSessions(log("a", 30, noTrims, { preset: "drive" }), log("b", 30, idle(1, 0)));
    const lines = text.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe("No fuel trims to compare: a holds no short-term fuel trim.");
    expect(compareSessions(log("a", 30, noTrims), log("b", 30, noTrims)).split("\n")[3]).toBe("No fuel trims to compare: a and b hold no short-term fuel trim.");
  });

  it("when no sample passes the filters, the bank says so: no empty table and no NaN", () => {
    const cold = { ...idle(5, 0), coolant: () => 40 };
    const text = compareSessions(log("a", 30, cold), log("b", 30, cold));
    expect(text).toContain("a 0 of 60 (60 cold); b 0 of 60 (60 cold).");
    expect(text).toContain("Bank 1: no sample passed the filters.");
    expect(text).toContain("Bank 2: no sample passed the filters.");
    expect(text).not.toMatch(/NaN|Infinity/);
    expect(bank(text, 1)).toEqual([]);
  });

  it("a bank only one log holds is still printed, the other side with n 0", () => {
    const { stft2: _s, ltft2: _l, ...bank1Only } = idle(1, 0);
    const text = compareSessions(log("a", 30, bank1Only), log("b", 30, idle(1, 0)));
    expect(cells(bank(text, 2)[1] ?? "")).toEqual(["idle <1000, load <30", "0", "-", "-", "-", "30", "2.0", "0.0", "2.0", "too few"]);
  });

  it("cleans and cuts the header's label, session and preset", () => {
    const text = compareSessions(log("a", 30, idle(1, 0), { label: `evil\nb: fake "line"\u0007 ${"x".repeat(200)}`, preset: "p\nq" }), log("b", 30, idle(1, 0)));
    const lines = text.split("\n");
    expect(lines[1]?.startsWith("a: a ")).toBe(true);
    expect(lines[2]?.startsWith("b: b ")).toBe(true);
    expect(lines[1]?.length).toBeLessThan(260);
    expect(text).not.toContain("\u0007");
  });

  it("skips a sample whose value is not a number", () => {
    const junk: SessionLine[] = [sample(500, "06", "12"), sample(600, "06", null), sample(700, "0C", Number.NaN), { nonsense: true } as unknown as SessionLine];
    const text = compareSessions(log("a", 30, idle(1, 0), { lines: junk }), log("b", 30, idle(1, 0)));
    expect(text).toContain("a 60 of 60;");
    expect(text).not.toMatch(/NaN/);
  });

  it("joins one module's readings only: the engine's, with what was left out said", () => {
    const other = (pid: string, v: number) => Array.from({ length: 30 }, (_, i) => ({ ...sample(i * 1000 + 1, pid, v), src: "18" }) as SessionLine);
    const plain = compareSessions(log("a", 30, idle(1, 0)), log("b", 30, idle(1, 0)));
    const text = compareSessions(log("a", 30, idle(1, 0), { lines: [...other("0C", 3500), ...other("06", 25)] }), log("b", 30, idle(1, 0)));
    expect(text).toMatch(/^a, modules: .*stft_b1: 30 readings of module 18 left out/m);
    expect(bank(text, 1)).toEqual(bank(plain, 1));
    expect(plain).not.toMatch(/modules/);
  });

  it("compares a log with no end line up to its last line", () => {
    const running = log("a", 30, idle(1, 0));
    running.lines = running.lines.filter((l) => !("type" in l));
    running.ended = false;
    const text = compareSessions(running, log("b", 30, idle(2, 0)));
    expect(text.split("\n")[1]).toContain(", 00:29 long;");
    expect(cells(bank(text, 1)[1] ?? "").pop()).toBe("+1.0");
  });

  // 14 hours at one PID every 125 ms. A join that scanned a PID's samples for each short-term sample would be
  // 100 000 × 5 joins × 50 000 samples: far past the timeout, on any machine. No wall-clock bound, so load cannot fail it.
  it("two long logs (400 000 samples each) are compared by binary search, not by scanning every sample for every sample", { timeout: 60_000 }, () => {
    const long = (stft: number) => log(`long${stft}`, 50_000, { ...idle(stft, 1), rpm: (s) => 700 + (s % 4) * 900, load: (s) => 20 + (s % 3) * 25 });
    const [a, b] = [long(1), long(2)];
    expect(a.lines.length).toBeGreaterThan(400_000);
    const text = compareSessions(a, b);
    expect(text).toContain("a 100000 of 100000; b 100000 of 100000.");
    expect(bank(text, 1)).toHaveLength(13);
  });

  it("gives readings and no verdict", () => {
    const text = compareSessions(log("a", 60, idle(8, 6)), log("b", 60, idle(-1, 0)));
    expect(text).not.toMatch(/\b(lean|leaner|rich|richer|fixed|better|worse|improved|fault)\b/i);
  });
});
