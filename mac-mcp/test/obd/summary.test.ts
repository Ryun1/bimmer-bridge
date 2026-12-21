import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listSessions, readSession, summarise } from "../../src/obd/summary.js";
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
