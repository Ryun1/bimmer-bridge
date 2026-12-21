import { describe, expect, it } from "vitest";
import { CarSession } from "../src/carSession.js";

function clock(start = 1_000_000) {
  const c = { t: start, now: () => c.t, advance: (ms: number) => (c.t += ms) };
  return c;
}

describe("CarSession", () => {
  it("has no line before the first read from the car", () => {
    expect(new CarSession(clock().now).line()).toBeNull();
  });

  it("starts at the first read from the car and counts from it", () => {
    const c = clock();
    const s = new CarSession(c.now);
    s.record("NVE_65");
    expect(s.line()).toBe("Car session: 0 s since the first read from the car (aim to finish within 10 min).");
    c.advance(45_000);
    expect(s.line()).toBe("Car session: 45 s since the first read from the car (aim to finish within 10 min).");
    s.record("d_motor");
    c.advance(205_000);
    expect(s.line()).toBe("Car session: 4 min 10 s since the first read from the car (aim to finish within 10 min).");
  });

  it("ignores TMODE and UTILITY, which read the cable, not the car", () => {
    const s = new CarSession(clock().now);
    s.record("TMODE");
    s.record("utility");
    expect(s.line()).toBeNull();
  });

  // PE-R16: FA is BMW's vehicle-order decoder, run on this Mac's engine: not a module in the car.
  it("ignores FA, the vehicle-order decoder, which is not a module in the car", () => {
    const s = new CarSession(clock().now);
    expect(s.isCarEcu("FA")).toBe(false);
    expect(s.isCarEcu("fa")).toBe(false);
    expect(s.isOfflineDecoder("Fa")).toBe(true);
    expect(s.isOfflineDecoder("TMODE")).toBe(false);
    s.record("fa");
    expect(s.line()).toBeNull();
  });

  it("ends after 5 minutes without a read from the car, and the next read starts a new one", () => {
    const c = clock();
    const s = new CarSession(c.now);
    s.record("NVE_65");
    c.advance(4 * 60_000);
    s.record("NVE_65");
    c.advance(5 * 60_000);
    expect(s.line()).toBe("Car session: 9 min 0 s since the first read from the car (aim to finish within 10 min).");
    c.advance(1);
    expect(s.line()).toBeNull();
    s.record("NVE_65");
    expect(s.line()).toMatch(/^Car session: 0 s /);
  });
});

describe("CarSession.startedAt", () => {
  it("is null before a read, the first read's time during the session, and null after the 5 min gap", () => {
    const c = clock();
    const s = new CarSession(c.now);
    expect(s.startedAt()).toBeNull();
    s.record("TMODE");
    expect(s.startedAt()).toBeNull();
    s.record("NVE_65");
    const first = c.t;
    c.advance(60_000);
    s.record("d_motor");
    expect(s.startedAt()).toBe(first);
    c.advance(5 * 60_000);
    expect(s.startedAt()).toBe(first);
    c.advance(1);
    expect(s.startedAt()).toBeNull();
  });

  it("adds an Ah estimate when an amp figure is given", () => {
    const c = clock();
    const s = new CarSession(c.now);
    s.record("NVE_65");
    c.advance(3 * 60_000);
    expect(s.line()).toBe("Car session: 3 min 0 s since the first read from the car (aim to finish within 10 min).");
    expect(s.line(15)).toBe(
      "Car session: 3 min 0 s since the first read from the car (aim to finish within 10 min); about 0.8 Ah used at an assumed 15 A with the ignition on (battery.ignitionOnAmps).",
    );
  });
});
