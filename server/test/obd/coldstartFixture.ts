import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Logger } from "../../src/obd/logger.js";
import { pidByKey } from "../../src/obd/pids.js";
import { defaultObdPolicyPath, loadObdPolicy } from "../../src/obd/policy.js";
import { COLDSTART_MAX_MINUTES } from "../../src/obd/presets.js";
import { ElmSession } from "../../src/obd/session.js";
import { SessionWriter } from "../../src/obd/sessionFile.js";
import { FakeElm, type FakeReply } from "./fakeElm.js";

/**
 * Generates test/data/obd/coldstart-10min.jsonl: the real Logger and FakeElm on a fake clock, the
 * coldstart preset for 10 minutes from key-on. The engine idles at 1,100 rpm falling to 750 by
 * 60 s; coolant starts at 10 °C and rises 2 °C a minute; bank 1's trims sit 3 % above bank 2's.
 * Deterministic: no randomness, every time from the fake clock. summary.test.ts checks the
 * committed file against a fresh run; `OBD_REGEN_FIXTURE=1 npx vitest run test/obd/summary.test.ts`
 * (in server/) rewrites it first.
 */

export const COLDSTART_FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "obd", "coldstart-10min.jsonl");

const START = Date.parse("2026-12-16T07:30:00.000Z");

class FakeClock {
  wall = START;
  m = 0;
  now(): Date {
    return new Date(this.wall);
  }
  mono(): number {
    return this.m;
  }
  advance(ms: number): void {
    this.wall += ms;
    this.m += ms;
  }
}

const hex = (b: number) => b.toString(16).toUpperCase().padStart(2, "0");
/** An ISO 14230-4 frame from the engine module (0x12), spaces on, checksum right. */
function kwp(data: number[]): string {
  const bytes = [0x80 | data.length, 0xf1, 0x12, ...data];
  return [...bytes, bytes.reduce((a, b) => a + b, 0) & 0xff].map(hex).join(" ");
}
/** Deterministic noise in [-1, 1]. */
const wobble = (s: number, k: number) => Math.sin(s * 1.7 + k) * Math.cos(s * 0.31 + 2 * k);
const trimByte = (pct: number) => Math.max(0, Math.min(255, Math.round((pct * 128) / 100 + 128)));
const pctByte = (pct: number) => Math.max(0, Math.min(255, Math.round((pct * 255) / 100)));

/** The car's values at `s` seconds since key-on. */
const rpmAt = (s: number) => (s < 60 ? 1100 - (350 * s) / 60 : 750) + 10 * wobble(s, 1);
const coolantAt = (s: number) => Math.round(10 + (2 * s) / 60);
const iatAt = (s: number) => Math.round(6 + s / 300);
const loadAt = (s: number) => 22 + 2 * wobble(s, 2);
/** Short-term trims: the same wobble on both banks, bank 1 3 % above bank 2. */
const stftB2At = (s: number) => -1.5 + 1.5 * wobble(s, 3);
const stftB1At = (s: number) => stftB2At(s) + 3;
const ltftB1At = () => 1.56;
const ltftB2At = () => -1.56;
const voltsAt = (s: number) => (14.1 + 0.1 * wobble(s, 5)).toFixed(1);

function replyFor(key: string, s: number): string {
  switch (key) {
    case "rpm": {
      const raw = Math.round(rpmAt(s)) * 4;
      return kwp([0x41, 0x0c, raw >> 8, raw & 0xff]);
    }
    case "coolant":
      return kwp([0x41, 0x05, coolantAt(s) + 40]);
    case "iat":
      return kwp([0x41, 0x0f, iatAt(s) + 40]);
    case "load":
      return kwp([0x41, 0x04, pctByte(loadAt(s))]);
    case "throttle":
      return kwp([0x41, 0x11, pctByte(3.1)]);
    case "stft_b1":
      return kwp([0x41, 0x06, trimByte(stftB1At(s))]);
    case "stft_b2":
      return kwp([0x41, 0x08, trimByte(stftB2At(s))]);
    case "ltft_b1":
      return kwp([0x41, 0x07, trimByte(ltftB1At())]);
    case "ltft_b2":
      return kwp([0x41, 0x09, trimByte(ltftB2At())]);
    default:
      throw new Error(`no fixture model for ${key}`);
  }
}

/**
 * The fixture's own PIDs and weights: the `coldstart` preset as it was when the file was generated
 * (before it gained the fuel system status), so the committed file and the summary tests that read
 * it do not move when a preset changes.
 */
const FIXTURE_PIDS: { key: string; weight: number }[] = [
  { key: "rpm", weight: 4 },
  { key: "stft_b1", weight: 3 },
  { key: "stft_b2", weight: 3 },
  { key: "load", weight: 2 },
  { key: "coolant", weight: 1 },
  { key: "iat", weight: 1 },
  { key: "ltft_b1", weight: 1 },
  { key: "ltft_b2", weight: 1 },
  { key: "throttle", weight: 1 },
];

/** Writes the fixture session into `dir` and returns its path. */
export async function generateColdstartSession(dir: string): Promise<string> {
  const clock = new FakeClock();
  const policy = loadObdPolicy(defaultObdPolicyPath());
  const preset = FIXTURE_PIDS;
  const header = {
    label: "cold start",
    preset: "coldstart",
    started: clock.now().toISOString(),
    clock: "mac (UTC, NTP); m = ms since start, monotonic",
    reader: { name: "fake ELM", service: "FFF0", elm: "ELM327 v1.5", transport: "ble" },
    protocol: "ISO 14230-4 KWP (fast init, 10.4 kbaud)",
    pids: preset.map((p) => {
      const def = pidByKey(p.key);
      return { pid: hex(def?.pid ?? 0), key: p.key, name: def?.name, unit: def?.unit, weight: p.weight };
    }),
    voltageEverySec: 10,
  };
  const writer = SessionWriter.create(dir, "cold start", header, clock.now());

  const script: Record<string, FakeReply> = {
    ATRV: () => {
      clock.advance(20);
      return `${voltsAt(clock.m / 1000)}V`;
    },
  };
  for (const p of preset) {
    const def = pidByKey(p.key);
    if (!def) throw new Error(p.key);
    script[`01${hex(def.pid)}`] = () => {
      const s = (clock.m + 80) / 1000;
      clock.advance(160);
      return replyFor(p.key, s);
    };
  }

  const logger = new Logger(
    {
      policy,
      writer,
      clock,
      sleep: async (ms) => {
        clock.advance(ms);
        await new Promise((r) => setImmediate(r));
      },
      session: async () => {
        const s = new ElmSession(new FakeElm(script), { timeoutMs: 50, firstTimeoutMs: 200 });
        await s.init();
        return s;
      },
    },
    { weights: Object.fromEntries(FIXTURE_PIDS.map((p) => [p.key, p.weight])), maxDurationMs: COLDSTART_MAX_MINUTES * 60_000 },
  );
  await logger.run();
  return writer.path;
}

/** What the committed fixture should hold: a fresh run of the generator, as text. */
export async function generateColdstartFixtureText(): Promise<string> {
  const tmp = mkdtempSync(join(tmpdir(), "obd-fixture-"));
  try {
    return readFileSync(await generateColdstartSession(tmp), "utf8");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
