import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { coldStart, listSessions, readSession, summarise } from "../../src/obd/summary.js";
import { COLDSTART_FIXTURE, generateColdstartFixtureText } from "./coldstartFixture.js";
import type { SessionLine } from "../../src/obd/sessionFile.js";
import { DRIVE_FIXTURE, generateDriveFixtureText } from "./driveFixture.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "obd-summary-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The fixture with its end line cut and a half-written sample in its place (the daemon killed mid-write). */
function tornCopy(name = "2026-12-15T0900-cold-start.jsonl"): string {
  const lines = readFileSync(DRIVE_FIXTURE, "utf8").trimEnd().split("\n");
  const body = lines.slice(0, -1).join("\n");
  const path = join(dir, name);
  writeFileSync(path, `${body}\n{"t":"2026-12-15T09:10:00.0`);
  return path;
}

/** A synthetic 2 h drive-preset session at about 6 samples per second, with ATRV every 10 s and two gaps. */
function twoHourSession(): string {
  const start = Date.parse("2026-12-14T18:00:00.000Z");
  const pids = ["0C", "0D", "04", "11", "10", "0E", "05", "0F"];
  const weights = [4, 4, 3, 3, 2, 2, 1, 1];
  const order: string[] = [];
  pids.forEach((p, i) => {
    for (let k = 0; k < (weights[i] ?? 0); k++) order.push(p);
  });
  const out: string[] = [
    JSON.stringify({ type: "header", format: "bimmer-bridge-obdlog", version: 1, session: "2026-12-14T1800-motorway", label: "motorway", preset: "drive", started: new Date(start).toISOString() }),
  ];
  const value = (pid: string, s: number) => {
    switch (pid) {
      case "0C":
        return Math.round(2000 + 800 * Math.sin(s / 37));
      case "0D":
        return Math.round(90 + 30 * Math.sin(s / 300));
      case "05":
        return s < 900 ? Math.round(20 + s / 13) : 90;
      default:
        return Math.round((50 + 40 * Math.sin(s / 11)) * 100) / 100;
    }
  };
  let samples = 0;
  let nextVolts = 0;
  let i = 0;
  for (let m = 0; m < 7_200_000; m += 162) {
    if ((m > 1_800_000 && m < 1_830_000) || (m > 5_000_000 && m < 5_040_000)) continue;
    if (m >= nextVolts) {
      out.push(JSON.stringify({ t: new Date(start + m).toISOString(), m, pid: "ATRV", v: 13.9, lat: 20 }));
      nextVolts = m + 10_000;
      samples++;
      continue;
    }
    const pid = order[i++ % order.length] ?? "0C";
    out.push(JSON.stringify({ t: new Date(start + m).toISOString(), m, pid, v: value(pid, m / 1000), lat: 160 }));
    samples++;
  }
  for (const [m0, m1] of [
    [1_800_000, 1_830_000],
    [5_000_000, 5_040_000],
  ] as const) {
    out.push(JSON.stringify({ type: "gap", from: new Date(start + m0).toISOString(), to: new Date(start + m1).toISOString(), m0, m1, reason: "bluetooth link lost (write failed)", attempts: 3 }));
  }
  out.push(JSON.stringify({ type: "end", t: new Date(start + 7_200_000).toISOString(), m: 7_200_000, reason: "duration reached", samples, gaps: 2 }));
  const path = join(dir, "2026-12-14T1800-motorway.jsonl");
  writeFileSync(path, `${out.join("\n")}\n`);
  return path;
}

describe("fixture", () => {
  it("test/data/obd/drive-10min.jsonl is what driveFixture.ts generates (OBD_REGEN_FIXTURE=1 rewrites it first)", async () => {
    const text = await generateDriveFixtureText();
    if (process.env.OBD_REGEN_FIXTURE === "1") writeFileSync(DRIVE_FIXTURE, text);
    expect(readFileSync(DRIVE_FIXTURE, "utf8")).toBe(text);
  }, 120_000);

  it("test/data/obd/coldstart-10min.jsonl is what coldstartFixture.ts generates (OBD_REGEN_FIXTURE=1 rewrites it first)", async () => {
    const text = await generateColdstartFixtureText();
    if (process.env.OBD_REGEN_FIXTURE === "1") writeFileSync(COLDSTART_FIXTURE, text);
    expect(readFileSync(COLDSTART_FIXTURE, "utf8")).toBe(text);
  }, 120_000);
});

describe("readSession", () => {
  it("reads the fixture: header, lines, ended, not torn", () => {
    const s = readSession(DRIVE_FIXTURE);
    expect(s.header).toMatchObject({ type: "header", label: "cold start", preset: "warmup" });
    expect(s.torn).toBe(false);
    expect(s.ended).toBe(true);
    expect(s.lines.length).toBeGreaterThan(3000);
  });

  it("a torn last line reads with torn: true and not ended; the complete lines are kept", () => {
    const s = readSession(tornCopy());
    expect(s.torn).toBe(true);
    expect(s.ended).toBe(false);
    expect(s.lines.length).toBeGreaterThan(3000);
  });

  it("refuses a file that is not an OBD session", () => {
    const p = join(dir, "x.jsonl");
    writeFileSync(p, '{"hello":1}\n');
    expect(() => readSession(p)).toThrow(/not an OBD log/);
  });
});

describe("summarise", () => {
  it("the fixture: header line with 1 gap(s), the lean event with peak and time, the gap, under 6000 characters", () => {
    const text = summarise(readSession(DRIVE_FIXTURE));
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^OBD log "cold start" \(preset warmup\), started .+, 10:0\d long, \d+ samples, [\d.]+ per second while connected; 1 gap\(s\), 26 s; 0 NO DATA\.$/);
    expect(text).toMatch(/\+07:0\d–\+07:1\d stft_b1 \(Short-term fuel trim bank 1\) past ±15 % \(peak 21\.\d at \+07:0\d\)/);
    expect(text).toMatch(/\+05:00–\+05:26 gap 26 s: bluetooth link lost .*\(4 reconnect attempts\)/);
    // The gap line's lastError says why the reconnect took that long.
    expect(text).toContain("gap 26 s: bluetooth link lost (obd_reader_unavailable) (4 reconnect attempts); last open error: fixture: reader out of range\n");
    expect(text).toMatch(/ltft_b1 .*step 0\.00 → 3\.13/);
    expect(text).toMatch(/end: duration reached/);
    expect(text).not.toMatch(/without an end line/);
    // The per-PID table names the PIDs by key and name.
    expect(text).toMatch(/^06 +stft_b1 +%/m);
    expect(text).toMatch(/^ATRV +volts +V/m);
    expect(text.length).toBeLessThanOrEqual(6000);
  });

  it("a 2 h session stays under 6000 characters", () => {
    const text = summarise(readSession(twoHourSession()));
    expect(text).toMatch(/2:00:00 long/);
    expect(text).toMatch(/2 gap\(s\), 70 s/);
    // The noisy synthetic iat is one line, not hundreds; the gaps and the end are still listed.
    expect(text).toMatch(/iat \(Intake air temperature\) \d+ steps of more than 8\.00 within 10 s/);
    expect(text).toMatch(/\+30:00–\+30:30 gap 30 s/);
    expect(text).toMatch(/\+1:23:20–\+1:24:00 gap 40 s/);
    // A gap without lastError prints as it always did.
    expect(text).toContain("+30:00–+30:30 gap 30 s: bluetooth link lost (write failed) (3 reconnect attempts)\n");
    expect(text).not.toContain("last open error");
    expect(text).toMatch(/\+2:00:00 end: duration reached/);
    expect(text.length).toBeLessThanOrEqual(6000);
  });

  it("a 'mac slept' gap is as long as the wall clock says (the monotonic clock stood still while the Mac slept)", () => {
    const start = Date.parse("2026-12-15T12:00:00.000Z");
    const slept = 25 * 60_000;
    const out = [JSON.stringify({ type: "header", format: "bimmer-bridge-obdlog", version: 1, session: "s", label: "slept", preset: "drive", started: new Date(start).toISOString() })];
    for (let m = 0; m <= 120_000; m += 1000) {
      const wall = start + m + (m > 60_000 ? slept : 0);
      out.push(JSON.stringify({ t: new Date(wall).toISOString(), m, pid: "0C", v: 800, lat: 100 }));
      if (m === 60_000) out.push(JSON.stringify({ type: "gap", from: new Date(wall).toISOString(), to: new Date(wall + slept).toISOString(), m0: 60_000, m1: 60_004, reason: "mac slept", attempts: 0 }));
    }
    out.push(JSON.stringify({ type: "end", t: new Date(start + 120_000 + slept).toISOString(), m: 120_000, reason: "stopped by the user", samples: 121, gaps: 1 }));
    const path = join(dir, "slept.jsonl");
    writeFileSync(path, `${out.join("\n")}\n`);
    const text = summarise(readSession(path));
    expect(text).toMatch(/\+01:00–\+01:00 gap 1500 s: mac slept/);
    expect(text.split("\n")[0]).toMatch(/1 gap\(s\), 1500 s;/);
    // The rate is per connected (monotonic) second: the sleep is not in it.
    expect(text.split("\n")[0]).toMatch(/121 samples, 1\.0 per second while connected/);
  });

  it("a gap's lastError is shown cleaned (no control characters) and cut to 160 characters", () => {
    const start = Date.parse("2026-12-15T12:00:00.000Z");
    const out = [JSON.stringify({ type: "header", format: "bimmer-bridge-obdlog", version: 1, session: "s", label: "lasterr", preset: "drive", started: new Date(start).toISOString() })];
    for (let m = 0; m <= 60_000; m += 1000) {
      if (m > 20_000 && m < 40_000) continue;
      out.push(JSON.stringify({ t: new Date(start + m).toISOString(), m, pid: "0C", v: 800, lat: 100 }));
    }
    const long = `not found\nin the scan ${"x".repeat(300)}`;
    out.push(JSON.stringify({ type: "gap", from: new Date(start + 20_000).toISOString(), to: new Date(start + 40_000).toISOString(), m0: 20_000, m1: 40_000, reason: "bluetooth link lost (obd_reader_unavailable)", attempts: 3, lastError: long }));
    out.push(JSON.stringify({ type: "end", t: new Date(start + 60_000).toISOString(), m: 60_000, reason: "stopped by the user", samples: 41, gaps: 1 }));
    const path = join(dir, "lasterr.jsonl");
    writeFileSync(path, `${out.join("\n")}\n`);
    const text = summarise(readSession(path));
    const line = text.split("\n").find((l) => l.includes("last open error")) ?? "";
    expect(line).toMatch(/gap 20 s: bluetooth link lost \(obd_reader_unavailable\) \(3 reconnect attempts\); last open error: not found in the scan x+/);
    const shown = line.slice(line.indexOf("last open error: ") + "last open error: ".length);
    expect(shown.length).toBeLessThanOrEqual(160);
    expect(shown).not.toMatch(/[\u0000-\u001f]/);
  });

  it("a torn file: the summary says the session ended without an end line", () => {
    const text = summarise(readSession(tornCopy()));
    expect(text).toMatch(/ended without an end line/);
    expect(text).toMatch(/1 gap\(s\)/);
  });

  it("from/to narrows to the window (offsets or ISO times)", () => {
    const s = readSession(DRIVE_FIXTURE);
    const all = summarise(s);
    const win = summarise(s, { from: "+06:30", to: "+08:00" });
    expect(win.split("\n")[0]).toMatch(/window \+06:30–\+08:00/);
    expect(win).toMatch(/stft_b1 \(Short-term fuel trim bank 1\) past ±15 %/);
    expect(win).not.toMatch(/gap 26 s/);
    expect(win).not.toMatch(/step 0\.00 → 3\.13/);
    const n = (t: string) => Number(/^06 +stft_b1 +% +(\d+)/m.exec(t)?.[1]);
    expect(n(win)).toBeLessThan(n(all) / 4);
    expect(n(win)).toBeGreaterThan(0);
    const iso = summarise(s, { from: "2026-12-15T09:06:30Z", to: "2026-12-15T09:08:00Z" });
    expect(n(iso)).toBe(n(win));
    expect(() => summarise(s, { from: "soon" })).toThrow(/from/);
  });

  it("thresholds can be changed: stft past ±25 % finds no lean event", () => {
    const text = summarise(readSession(DRIVE_FIXTURE), { thresholds: { stftAbsPct: 25 } });
    expect(text).not.toMatch(/past ±/);
  });

  /** 5 min of ATRV every 10 s at `volts`, RPM every 2 s at `rpm`. */
  function voltsSession(volts: number, rpm: number | null): string {
    const start = Date.parse("2026-12-15T12:00:00.000Z");
    const out = [JSON.stringify({ type: "header", format: "bimmer-bridge-obdlog", version: 1, session: "s", label: "parked", preset: "trims", started: new Date(start).toISOString() })];
    for (let m = 0; m < 300_000; m += 2000) {
      if (m % 10_000 === 0) out.push(JSON.stringify({ t: new Date(start + m).toISOString(), m, pid: "ATRV", v: volts, lat: 20 }));
      if (rpm !== null) out.push(JSON.stringify({ t: new Date(start + m + 100).toISOString(), m: m + 100, pid: "0C", v: rpm, lat: 160 }));
    }
    out.push(JSON.stringify({ type: "end", t: new Date(start + 300_000).toISOString(), m: 300_000, reason: "engine off, low voltage", samples: 0, gaps: 0 }));
    const path = join(dir, `volts-${volts}-${rpm}.jsonl`);
    writeFileSync(path, `${out.join("\n")}\n`);
    return path;
  }

  it("low port voltage is an event only with the engine running (RPM above 400 within 15 s)", () => {
    expect(summarise(readSession(voltsSession(11.8, 0)))).not.toMatch(/below 12\.2 V/);
    expect(summarise(readSession(voltsSession(11.8, null)))).not.toMatch(/below 12\.2 V/);
    const running = summarise(readSession(voltsSession(11.8, 800)));
    expect(running.match(/below 12\.2 V/g)).toHaveLength(1);
    expect(running).toMatch(/\+00:00–\+04:50 volts \(voltage at the reader's port \(ATRV\)\) below 12\.2 V with the engine running \(lowest 11\.8 at \+00:00\)/);
    expect(summarise(readSession(voltsSession(12.6, 800)))).not.toMatch(/below 12\.2 V/);
  });

  it("buckets: min/mean/max per bucket, the range shown where it is wide; bucketSec sets the width", () => {
    const text = summarise(readSession(DRIVE_FIXTURE), { bucketSec: 60 });
    const rows = text.split("\n").filter((l) => /^\+\d\d:\d\d /.test(l));
    // +00:00 … +10:00: the last sample is at +10:00.04.
    expect(rows).toHaveLength(11);
    const lean = rows.find((r) => r.startsWith("+07:00"));
    expect(lean).toMatch(/\.\.21\.\d/);
  });
});

describe("listSessions", () => {
  it("lists sessions newest first, a torn one as not ended, and skips other files", () => {
    copyFileSync(DRIVE_FIXTURE, join(dir, "2026-12-15T0900-cold-start.jsonl"));
    tornCopy("2026-12-15T1000-later.jsonl");
    writeFileSync(join(dir, "notes.txt"), "x");
    writeFileSync(join(dir, "junk.jsonl"), "not json\n");
    const list = listSessions(dir);
    expect(list.map((s) => s.name)).toEqual(["2026-12-15T1000-later", "2026-12-15T0900-cold-start"]);
    const [torn, full] = list;
    expect(full).toMatchObject({ label: "cold start", preset: "warmup", started: "2026-12-15T09:00:00.000Z", ended: true });
    expect(full?.lengthSec).toBeGreaterThanOrEqual(600);
    expect(full?.lengthSec).toBeLessThan(602);
    expect(full?.bytes).toBe(readFileSync(DRIVE_FIXTURE).length);
    expect(torn?.ended).toBe(false);
    expect(torn?.lengthSec).toBeGreaterThan(590);
  });

  it("a missing directory lists nothing", () => {
    expect(listSessions(join(dir, "nope"))).toEqual([]);
  });
});

describe("coldStart", () => {
  /** A coldstart-preset session from [m, pid, v] samples, with an end line. */
  function coldSession(name: string, samples: [number, string, number][], preset = "coldstart"): string {
    const start = Date.parse("2026-12-16T07:30:00.000Z");
    const out = [JSON.stringify({ type: "header", format: "bimmer-bridge-obdlog", version: 1, session: name, label: name, preset, started: new Date(start).toISOString() })];
    for (const [m, pid, v] of samples) out.push(JSON.stringify({ t: new Date(start + m).toISOString(), m, pid, v, lat: 160 }));
    const endM = samples.length === 0 ? 1000 : (samples[samples.length - 1]?.[0] ?? 0) + 100;
    out.push(JSON.stringify({ type: "end", t: new Date(start + endM).toISOString(), m: endM, reason: "stopped by the user", samples: samples.length, gaps: 0 }));
    const path = join(dir, `${name}.jsonl`);
    writeFileSync(path, `${out.join("\n")}\n`);
    return path;
  }

  it("the fixture: 12 idle buckets from 1,100 to 750 rpm, coolant rising 2 °C a minute, below 80 °C at the end, bank trims 3 % apart", () => {
    const c = coldStart(readSession(COLDSTART_FIXTURE).lines);
    expect(c).not.toBeNull();
    if (c === null) return;
    expect(c.idle).toHaveLength(12);
    expect(c.idle.map((b) => b.fromSec)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110]);
    expect(Math.abs((c.idle[0]?.mean ?? 0) - 1100)).toBeLessThan(40);
    expect(Math.abs((c.idle[11]?.mean ?? 0) - 750)).toBeLessThan(15);
    for (const b of c.idle) expect(b.n).toBeGreaterThan(5);
    expect(c.coolant.length).toBeGreaterThanOrEqual(10);
    expect(c.coolant[0]?.risePerMin).toBeNull();
    for (const row of c.coolant.slice(1, 10)) expect(Math.abs((row.risePerMin ?? 0) - 2)).toBeLessThan(0.6);
    expect(c.to80).toMatchObject({ lastC: 30 });
    expect(c.to80 !== null && "atSec" in c.to80 && c.to80.atSec).toBeGreaterThan(590);
    expect(c.trims.length).toBeGreaterThanOrEqual(10);
    for (const t of c.trims.slice(0, 10)) {
      expect(Math.abs((t.stftB1 ?? 0) - (t.stftB2 ?? 0) - 3)).toBeLessThan(0.5);
      expect(Math.abs((t.ltftB1 ?? 0) - (t.ltftB2 ?? 0) - 3)).toBeLessThan(0.5);
    }
  });

  it("a log with no rpm or coolant sample is null", () => {
    expect(coldStart(readSession(coldSession("trims-only", [[100, "06", 1.5]])).lines)).toBeNull();
  });

  it("a last minute holding under 50 s of log: its mean prints, its rise is –", () => {
    // +2.00 °C a minute, one sample a second; the log stops 20 s into minute 2.
    const samples: [number, string, number][] = [];
    for (let m = 0; m <= 140_000; m += 1000) samples.push([m, "05", 10 + (2 * m) / 60_000]);
    const path = coldSession("partial", samples);
    const c = coldStart(readSession(path).lines);
    expect(c?.coolant.map((r) => r.minute)).toEqual([0, 1, 2]);
    expect(Math.abs((c?.coolant[1]?.risePerMin ?? 0) - 2)).toBeLessThan(0.01);
    expect(c?.coolant[2]?.risePerMin).toBeNull();
    expect(Math.abs((c?.coolant[2]?.mean ?? 0) - (10 + (2 * 130_000) / 60_000))).toBeLessThan(0.01);
    const lines = summarise(readSession(path)).split("\n");
    const h = lines.indexOf("minute  mean  calculated rise per min");
    expect(lines.slice(h + 1, h + 4)).toEqual(["+00:00  11.0                        –", "+01:00  13.0                    +2.00", "+02:00  14.3                        –"]);
  });

  it("the time to 80 °C is the first coolant sample at or above 80 °C", () => {
    const c = coldStart(readSession(coldSession("warm", [[1000, "05", 70], [61_000, "05", 79], [65_500, "05", 80], [121_000, "05", 84]])).lines);
    expect(c?.to80).toEqual({ sec: 65.5 });
  });

  it("the fixture's stop and read summaries carry the section, readings only", () => {
    const text = summarise(readSession(COLDSTART_FIXTURE));
    expect(text).toContain("\n\nCold start (readings only):\n");
    const lines = text.split("\n");
    const at = (head: string) => lines[lines.indexOf(head) + 1];
    expect(at("time    mean   min   max   n")).toBe("+00:00  1073  1047  1096  14");
    const c = lines.indexOf("minute  mean  calculated rise per min");
    expect(lines.slice(c + 1, c + 3)).toEqual(["+00:00  11.0                        –", "+01:00  13.0                    +2.00"]);
    expect(lines).toContain("Coolant did not reach 80 °C in this log: last 30.0 °C at +09:57.");
    // The last few seconds of the log (+10:00 to its end) are not a minute of their own.
    const from = text.indexOf("Cold start (readings only):");
    expect(text.slice(from, text.indexOf("\n\n", from))).not.toMatch(/^\+10:00 /m);
    expect(text).not.toMatch(/normal|rich|lean|slow|fault|cause/i);
    expect(text).not.toContain("NaN");
    expect(text).not.toContain("undefined");
    expect(text.length).toBeLessThanOrEqual(6000);
  });

  it("a warmup log (the drive fixture) has no cold-start section", () => {
    expect(summarise(readSession(DRIVE_FIXTURE))).not.toContain("Cold start");
  });

  it("a coldstart log with no rpm or coolant sample says so in one line", () => {
    const text = summarise(readSession(coldSession("none", [[100, "06", 1.5], [200, "04", 20]])));
    const i = text.indexOf("Cold start");
    expect(text.slice(i).split("\n")[0]).toBe("Cold start (readings only): no rpm or coolant sample in this log.");
    expect(text.split("\n").filter((l) => /^(Idle|Coolant|Fuel trims)/.test(l))).toEqual([]);
  });

  it("no bank 2 sample: those columns print –, the section still prints; one sample each prints no NaN", () => {
    const text = summarise(readSession(coldSession("one", [[500, "0C", 1100], [900, "05", 12], [1300, "06", 2.34], [1700, "07", 0.78]])));
    expect(text).not.toContain("NaN");
    const from = text.indexOf("Cold start (readings only):");
    const to = text.indexOf("\n\n", from);
    expect(text.slice(from, to)).toBe(
      [
        "Cold start (readings only):",
        "Idle speed (rpm) per 10 s for 2 minutes from the first sample above 400 rpm:",
        "time    mean   min   max  n",
        "+00:00  1100  1100  1100  1",
        "Coolant (°C) per minute:",
        "minute  mean  calculated rise per min",
        "+00:00  12.0                        –",
        "Coolant did not reach 80 °C in this log: last 12.0 °C at +00:00.",
        "Fuel trims (%) per minute, mean:",
        "minute  stft_b1  stft_b2  ltft_b1  ltft_b2",
        "+00:00     2.34        –     0.78        –",
      ].join("\n"),
    );
  });
});

describe("readings of two modules", () => {
  const rd = (m: number, pid: string, v: number, src?: string) => ({ t: new Date(Date.parse("2026-12-15T09:00:00.000Z") + m).toISOString(), m, pid, v, lat: 40, ...(src === undefined ? {} : { src }) });
  const session = (lines: SessionLine[]) => ({
    header: { type: "header" as const, format: "bimmer-bridge-obdlog", version: 1, session: "s", preset: "drive", started: "2026-12-15T09:00:00.000Z" },
    lines,
    torn: false,
    ended: false,
  });

  it("the summary keeps them in rows and bucket columns of their own", () => {
    const text = summarise(session([rd(0, "0C", 800), rd(1000, "0C", 0, "18"), rd(2000, "0C", 900), rd(3000, "0D", 50, "18")]));
    const rows = text.split("\n").map((l) => l.trim().split(/\s{2,}/));
    expect(rows.find((r) => r[1] === "rpm")).toEqual(["0C", "rpm", "rpm", "2", expect.any(String), "800", "850", "900", "900", "Engine speed"]);
    expect(rows.find((r) => r[1] === "rpm/18")).toEqual(["0C", "rpm/18", "rpm", "1", expect.any(String), "0.00", "0.00", "0.00", "0.00", "Engine speed, module 18"]);
    expect(rows.find((r) => r[1] === "speed/18")?.at(-1)).toBe("Vehicle speed, module 18");
    expect(rows.find((r) => r[0] === "time")).toEqual(["time", "rpm", "rpm/18", "speed/18"]);
  });

  it("speed is in mph; the fuel system status is in words, with the open-loop stretch when trims were logged", () => {
    const lines = [rd(0, "03", 1), rd(500, "06", 0), rd(1000, "0D", 100), rd(9000, "03", 1), rd(60_000, "03", 2), rd(61_000, "0D", 50)];
    const text = summarise(session(lines));
    expect(text.split("\n").find((l) => l.startsWith("0D"))?.trim().split(/\s{2,}/)).toEqual(["0D", "speed", "mph", "2", expect.any(String), "31.1", "46.6", "62.1", "31.1", "Vehicle speed"]);
    expect(text).toContain("Fuel system status: 1.00 (open loop, engine not warm enough) 2 of 3 readings; 2.00 (closed loop) 1 of 3 readings.");
    expect(text).toContain("Open loop was read first at +00:00 and last at +00:09");
    expect(summarise(session(lines.filter((l) => l.pid !== "06")))).not.toContain("Open loop was read");
    expect(summarise(session(lines.filter((l) => l.pid !== "03")))).not.toContain("Fuel system status");
  });

  it("the cold-start tables are the engine's readings alone", () => {
    expect(coldStart([rd(0, "05", 20), rd(1000, "05", 90, "18"), rd(2000, "05", 22)])).toMatchObject({ coolant: [{ mean: 21 }], to80: { lastC: 22 } });
    const text = summarise({ ...session([rd(0, "05", 20), rd(1000, "05", 90, "18"), rd(2000, "05", 22), rd(3000, "0D", 5, "18")]), header: { type: "header", format: "bimmer-bridge-obdlog", version: 1, session: "s", preset: "coldstart", started: "2026-12-15T09:00:00.000Z" } });
    expect(text).toContain("Cold start (readings only):\nModules: coolant: 1 reading of module 18 left out.\n");
    const alone = summarise({ ...session([rd(0, "05", 20)]), header: { type: "header", format: "bimmer-bridge-obdlog", version: 1, session: "s", preset: "coldstart", started: "2026-12-15T09:00:00.000Z" } });
    expect(alone).not.toContain("Modules:");
  });
});
