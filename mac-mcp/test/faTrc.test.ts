import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { expectedList, parseFaTrc } from "../src/faTrc.js";

const OWNER = readFileSync(new URL("./data/fa.trc", import.meta.url), "utf8");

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
