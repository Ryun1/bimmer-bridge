import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeError } from "../../src/errors.js";
import { Logger } from "../../src/obd/logger.js";
import { pidByKey } from "../../src/obd/pids.js";
import { defaultObdPolicyPath, loadObdPolicy } from "../../src/obd/policy.js";
import { ElmSession } from "../../src/obd/session.js";
import { SessionWriter } from "../../src/obd/sessionFile.js";
import { FakeElm, type FakeReply } from "./fakeElm.js";

/**
 * Generates test/data/obd/drive-10min.jsonl: the real Logger and FakeElm on a fake clock, the
 * warm-up preset for 10 minutes, a lean event (stft_b1 18–21 % from +07:01 to +07:12, peak 21.1
 * at +07:06), an LTFT bank 1 step at +03:08 and the link dropping at +05:00 for 26 s (three
 * failed reconnects, the fourth works). Deterministic: no randomness, every time from the fake clock.
 * summary.test.ts checks the committed file against a fresh run; `OBD_REGEN_FIXTURE=1 npx vitest run
 * test/obd/summary.test.ts` (in server/) rewrites it first.
 */

export const DRIVE_FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "obd", "drive-10min.jsonl");

const START = Date.parse("2026-12-15T09:00:00.000Z");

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

/** The car's values at `s` seconds since the start. */
function rpmAt(s: number): number {
  if (s < 60) return 760 + 20 * wobble(s, 1);
  return Math.max(700, 1800 + 900 * Math.sin(s / 23) + 150 * wobble(s, 2));
}
const coolantAt = (s: number) => Math.round(20 + 65 * (1 - Math.exp(-s / 200)));
const iatAt = (s: number) => Math.round(14 + s / 150);
function stftB1At(s: number): number {
  if (s >= 421 && s <= 432) return 18 + 3.1 * Math.sin(((s - 421) / 11) * Math.PI);
  return 2 * wobble(s, 3);
}
const stftB2At = (s: number) => 2 * wobble(s, 4);
const ltftB1At = (s: number) => (s < 188 ? 0 : 3.13);
const ltftB2At = () => -1.56;
const voltsAt = (s: number) => (13.9 + 0.1 * wobble(s, 5)).toFixed(1);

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
    case "stft_b1":
      return kwp([0x41, 0x06, trimByte(stftB1At(s))]);
    case "stft_b2":
      return kwp([0x41, 0x08, trimByte(stftB2At(s))]);
    case "ltft_b1":
      return kwp([0x41, 0x07, trimByte(ltftB1At(s))]);
    case "ltft_b2":
      return kwp([0x41, 0x09, trimByte(ltftB2At())]);
    default:
      throw new Error(`no fixture model for ${key}`);
  }
}

const DROP_AT_MS = 300_000;

/**
 * The fixture's own PIDs and weights: the `warmup` preset as it was when the file was generated
 * (before it gained load and the fuel system status), so the committed file and the summary tests
 * that read it do not move when a preset changes.
 */
const FIXTURE_PIDS: { key: string; weight: number }[] = [
  { key: "rpm", weight: 2 },
  { key: "coolant", weight: 1 },
  { key: "iat", weight: 1 },
  { key: "stft_b1", weight: 2 },
  { key: "stft_b2", weight: 2 },
  { key: "ltft_b1", weight: 1 },
  { key: "ltft_b2", weight: 1 },
];

/** Writes the fixture session into `dir` and returns its path. */
export async function generateDriveSession(dir: string): Promise<string> {
  const clock = new FakeClock();
  const policy = loadObdPolicy(defaultObdPolicyPath());
  const preset = FIXTURE_PIDS;
  const header = {
    label: "cold start",
    preset: "warmup",
    started: clock.now().toISOString(),
    clock: "mac (UTC, NTP); m = ms since start, monotonic",
    reader: { name: "fake ELM", elm: "ELM327 v1.5", transport: "bt-spp" },
    protocol: "ISO 14230-4 KWP (fast init, 10.4 kbaud)",
    pids: preset.map((p) => {
      const def = pidByKey(p.key);
      return { pid: hex(def?.pid ?? 0), key: p.key, name: def?.name, unit: def?.unit, weight: p.weight };
    }),
    voltageEverySec: 10,
  };
  const writer = SessionWriter.create(dir, "cold start", header, clock.now());
  const elms: FakeElm[] = [];
  let dropped = false;
  let failsLeft = 3;

  const script = (): Record<string, FakeReply> => {
    const out: Record<string, FakeReply> = {
      ATRV: () => {
        clock.advance(20);
        return `${voltsAt(clock.m / 1000)}V`;
      },
    };
    for (const p of preset) {
      const def = pidByKey(p.key);
      if (!def) throw new Error(p.key);
      out[`01${hex(def.pid)}`] = () => {
        const s = (clock.m + 80) / 1000;
        clock.advance(160);
        if (!dropped && clock.m >= DROP_AT_MS) {
          dropped = true;
          const elm = elms[elms.length - 1];
          queueMicrotask(() => elm?.drop("bluetooth link dropped"));
        }
        return replyFor(p.key, s);
      };
    }
    return out;
  };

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
        if (dropped && failsLeft > 0) {
          failsLeft--;
          clock.advance(3000); // the open times out
          throw new BridgeError("obd_reader_unavailable", "fixture: reader out of range");
        }
        if (elms.length > 0) clock.advance(2000); // pairing and ATZ
        const elm = new FakeElm(script());
        elms.push(elm);
        const s = new ElmSession(elm, { timeoutMs: 50, firstTimeoutMs: 200 });
        await s.init();
        return s;
      },
    },
    { weights: Object.fromEntries(FIXTURE_PIDS.map((p) => [p.key, p.weight])), maxDurationMs: 600_000 },
  );
  await logger.run();
  return writer.path;
}

/** What the committed fixture should hold: a fresh run of the generator, as text. */
export async function generateDriveFixtureText(): Promise<string> {
  const tmp = mkdtempSync(join(tmpdir(), "obd-fixture-"));
  try {
    return readFileSync(await generateDriveSession(tmp), "utf8");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
