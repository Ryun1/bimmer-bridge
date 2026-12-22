import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Port } from "../../src/obd/port.js";
import { ElmSession } from "../../src/obd/session.js";
import { simulate } from "./simReader.js";
import { VirtualTime } from "./virtualTime.js";

/**
 * `ElmSession` against a simulated reader that misbehaves in every way known of an ELM327, on
 * virtual time, seeded: a run that fails names its seed, and `simulate(time, open, { seed })` runs it
 * again. Unsafe is what could become `04`, clear codes: a request written over a reader at work, or
 * a request run that was not written whole.
 */
const open = (port: Port) => new ElmSession(port);

/** The first 300, and four in which a set-up after a restart let a request out over a reader at work: a stray `OK` (6553, 8021), and a banner taken for the answer to `ATI` (5685, 9689). */
const SEEDS = [...Array.from({ length: 300 }, (_, i) => i + 1), 6553, 8021, 5685, 9689];

describe("ElmSession, fuzzed", () => {
  let time: VirtualTime;
  beforeEach(() => {
    time = new VirtualTime();
    vi.stubGlobal("setTimeout", time.setTimeout);
    vi.stubGlobal("clearTimeout", time.clearTimeout);
    vi.spyOn(performance, "now").mockImplementation(() => time.now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("no request reaches a reader at work, whatever the reader does, and every answer is its own", async () => {
    let answers = 0;
    for (const seed of SEEDS) {
      const r = await simulate(time, open, { seed });
      expect(r.unsafe, `seed ${seed}:\n${r.log.join("\n")}`).toEqual([]);
      expect(r.wrong, `seed ${seed}: answers of another PID`).toBe(0);
      expect(r.longestMs, `seed ${seed}: the longest send`).toBeLessThanOrEqual(12_000);
      answers += r.answers;
    }
    // Most requests are answered, those after a restart too: a session that wrote nothing would be safe as well.
    expect(answers).toBeGreaterThan(3000);
  }, 60_000);

  it("a reader in good health is never asked its name again", async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = await simulate(time, open, { seed, healthy: true });
      expect(r.unsafe, `seed ${seed}`).toEqual([]);
      expect(r.resyncs, `seed ${seed}`).toBe(0);
      expect(r.answers, `seed ${seed}`).toBeGreaterThan(5);
    }
  }, 60_000);
});
