import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { LogRead } from "../src/agentClient.js";
import { BridgeError } from "../src/errors.js";
import { expectedList, FA_TRC_PATH, orderLine, parseFaTrc, readVehicleOrder } from "../src/faTrc.js";

const OWNER = readFileSync(new URL("./data/fa.trc", import.meta.url), "utf8");

function logRead(text: string, modifiedAt: string | null = "2026-11-29T14:02:00Z"): LogRead {
  return { path: FA_TRC_PATH, sizeBytes: text.length, modifiedAt, offset: 0, length: text.length, encoding: "utf-8", truncated: false, text };
}

describe("parseFaTrc", () => {
  it("parses the owner's fa.trc", () => {
    const o = parseFaTrc(OWNER);
    expect(o.chassis).toBe("E61");
    expect(o.timeCriterion).toBe("0306");
    expect(o.paint).toBe("U6BA");
    expect(o.upholstery).toBe("0A43");
    expect(o.typeKey).toBe("NH52");
    expect(o.options).toHaveLength(59);
    expect(o.options[0]).toBe("205");
    expect(o.options).toEqual(expect.arrayContaining(["672", "8SA", "991"]));
    expect(o.eWords).toEqual(["B090"]);
    expect(o.hWords).toEqual([]);
    expect(o.unparsed).toEqual([]);
  });

  it("keeps text it cannot place", () => {
    const o = parseFaTrc("E61_#0306$205 junk$672");
    expect(o.options).toEqual(["205", "672"]);
    expect(o.unparsed).toEqual(["junk"]);
  });
});

describe("expectedList", () => {
  const cfg = { always: ["KGM_60"], byOption: { "672": ["CDC_E65"], "999": ["X"] } };
  const order = parseFaTrc("E61_#0306$672");

  it("lists always modules, then those the order's options add", () => {
    expect(expectedList(order, cfg)).toEqual([
      { ecu: "KGM_60", why: ["always"] },
      { ecu: "CDC_E65", why: ["$672"] },
    ]);
  });

  it("lists a module once with every reason", () => {
    const both = { always: ["CDC_E65"], byOption: { "672": ["CDC_E65"] } };
    expect(expectedList(order, both)).toEqual([{ ecu: "CDC_E65", why: ["always", "$672"] }]);
  });

  it("lists only always modules without an order, and nothing without config", () => {
    expect(expectedList(null, cfg)).toEqual([{ ecu: "KGM_60", why: ["always"] }]);
    expect(expectedList(order, undefined)).toEqual([]);
  });
});

describe("readVehicleOrder", () => {
  it("on the native backend (no agent) says there is no VM to read it from", async () => {
    expect(await readVehicleOrder(undefined)).toEqual({ missing: "the native backend has no VM to read it from" });
  });

  // The agent refuses length without offset (vm-agent LogService.cs): ask for both.
  it("returns the order and when it was written", async () => {
    const r = await readVehicleOrder({ readLog: async (q) => { expect(q).toEqual({ path: FA_TRC_PATH, offset: 0, length: 4096 }); return logRead(OWNER); } });
    expect(r).toMatchObject({ order: { chassis: "E61" }, writtenAt: "2026-11-29T14:02:00Z" });
  });

  it("reports why there is no order", async () => {
    const bridge = await readVehicleOrder({ readLog: async () => { throw new BridgeError("agent_error", "no such file"); } });
    expect(bridge).toEqual({ missing: "agent_error: no such file" });
    const other = await readVehicleOrder({ readLog: async () => { throw new Error("boom"); } });
    expect(other).toMatchObject({ missing: expect.stringMatching(/^internal_error: .*boom/) });
    expect(await readVehicleOrder({ readLog: async () => logRead("  \n") })).toEqual({ missing: "fa.trc is empty" });
  });
});

describe("orderLine", () => {
  it("describes the order", () => {
    const order = parseFaTrc(OWNER);
    const when = "2026-11-29T14:02:00Z";
    const line = orderLine({ order, writtenAt: when }, 2);
    expect(line).toMatch(/^fa\.trc from NCS Expert, written \d{4}-\d\d-\d\d \d\d:\d\d:\d\d: E61, type NH52, 59 option codes \(2 mapped\)\.$/);
  });

  it("explains a missing order", () => {
    expect(orderLine({ missing: "fa.trc is empty" }, 0)).toBe(
      'no fa.trc (fa.trc is empty): load the car in NCS Expert first, then read again; only "always" modules are expected.',
    );
  });
});
