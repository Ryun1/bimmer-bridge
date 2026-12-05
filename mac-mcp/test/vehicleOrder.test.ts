import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentClient, LogRead } from "../src/agentClient.js";
import { BridgeError } from "../src/errors.js";
import { parseFaTrc } from "../src/faTrc.js";
import { FA_TRC_PATH, orderLine, orderWhere, readVehicleOrder } from "../src/vehicleOrder.js";

// A made-up order: no file or value from a real car.
const TEXT = "E99_#0101&AAAA%0B00*ZZ11$1AA$2BB";
const file = (text: string) => async () => ({ text, modifiedAt: "2026-12-01T10:00:00Z" });
const vm = (answer: () => Promise<unknown>) => ({ readLog: answer }) as unknown as Pick<AgentClient, "readLog">;

function logRead(text: string, modifiedAt: string | null = "2026-11-29T14:02:00Z"): LogRead {
  return { path: FA_TRC_PATH, sizeBytes: text.length, modifiedAt, offset: 0, length: text.length, encoding: "utf-8", truncated: false, text };
}

describe("readVehicleOrder", () => {
  it("with no VM, reads the copied file", async () => {
    expect(await readVehicleOrder({ file: "/car/fa.trc", readFile: file(TEXT) })).toEqual({
      order: parseFaTrc(TEXT), source: "file", at: "2026-12-01T10:00:00Z", from: "/car/fa.trc" });
  });
  it("prefers the VM's fa.trc", async () => {
    const r = await readVehicleOrder({ vm: vm(async () => ({ text: "E99_$9ZZ", modifiedAt: "2026-12-02T10:00:00Z" })), file: "/car/fa.trc", readFile: file(TEXT) });
    expect(r).toEqual({ order: parseFaTrc("E99_$9ZZ"), source: "vm", at: "2026-12-02T10:00:00Z" });
  });
  it("falls back to the copied file when the VM gives none", async () => {
    const r = await readVehicleOrder({ vm: vm(async () => { throw new BridgeError("file_not_found", "no such file"); }), file: "/car/fa.trc", readFile: file(TEXT) });
    expect(r).toMatchObject({ source: "file" });
  });
  it("with nothing, names each source it tried", async () => {
    expect(await readVehicleOrder({})).toEqual({ missing: "there is no VM to read fa.trc from; vehicleOrder.file is not set" });
    const r = await readVehicleOrder({ file: "/car/fa.trc", readFile: async () => { throw new Error("ENOENT"); } });
    expect(r).toEqual({ missing: "there is no VM to read fa.trc from; /car/fa.trc could not be read (ENOENT)" });
  });
  it("an empty copied file is missing, not an order with no options", async () => {
    expect(await readVehicleOrder({ file: "/car/fa.trc", readFile: file("  \n") })).toEqual({
      missing: "there is no VM to read fa.trc from; /car/fa.trc is empty" });
  });

  it("a copied file that is not a whole vehicle order is not used, and says why", async () => {
    const read = async (text: string) => readVehicleOrder({ file: "/car/fa.trc", readFile: file(text) });
    expect(await read("$1AA$2BB")).toEqual({ missing: 'there is no VM to read fa.trc from; /car/fa.trc is not a vehicle order (no option codes)' });
    expect(await read("_$1AA")).toEqual({ missing: "there is no VM to read fa.trc from; /car/fa.trc is not a vehicle order (no chassis)" });
    expect(await read("E99_#0101")).toEqual({ missing: "there is no VM to read fa.trc from; /car/fa.trc is not a vehicle order (no option codes)" });
    expect(await read("E99_$1AA junk$2BB")).toEqual({ missing: 'there is no VM to read fa.trc from; /car/fa.trc is not a vehicle order (text it cannot place: "junk")' });
  });

  // The agent refuses length without offset (vm-agent LogService.cs): ask for both.
  it("returns the VM's order and when it was written", async () => {
    const r = await readVehicleOrder({ vm: { readLog: async (q) => { expect(q).toEqual({ path: FA_TRC_PATH, offset: 0, length: 4096 }); return logRead(TEXT); } } });
    expect(r).toEqual({ order: parseFaTrc(TEXT), source: "vm", at: "2026-11-29T14:02:00Z" });
  });

  it("reports why the VM gave no order", async () => {
    const bridge = await readVehicleOrder({ vm: { readLog: async () => { throw new BridgeError("agent_error", "no such file"); } } });
    expect(bridge).toEqual({ missing: "fa.trc in the VM could not be read (agent_error: no such file); vehicleOrder.file is not set" });
    const other = await readVehicleOrder({ vm: { readLog: async () => { throw new Error("boom"); } } });
    expect(other).toMatchObject({ missing: expect.stringMatching(/^fa\.trc in the VM could not be read \(internal_error: .*boom.*\); vehicleOrder\.file is not set$/) });
    expect(await readVehicleOrder({ vm: { readLog: async () => logRead("  \n") } })).toEqual({ missing: "fa.trc in the VM is empty; vehicleOrder.file is not set" });
  });

  it("the default reader reads the file and its modified time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vehicle-order-"));
    try {
      const path = join(dir, "fa.trc");
      writeFileSync(path, `${TEXT}\r\n`);
      // Windows-1252, as NCS Expert writes it: 0xE9 is "é", which UTF-8 would turn into U+FFFD.
      const odd = join(dir, "odd.trc");
      writeFileSync(odd, Buffer.concat([Buffer.from("E99_$1AA "), Buffer.from([0xe9])]));
      expect(await readVehicleOrder({ file: odd })).toEqual({ missing: `there is no VM to read fa.trc from; ${odd} is not a vehicle order (text it cannot place: "é")` });
      const when = new Date("2026-12-01T10:00:00Z");
      utimesSync(path, when, when);
      expect(await readVehicleOrder({ file: path })).toEqual({ order: parseFaTrc(TEXT), source: "file", at: "2026-12-01T10:00:00.000Z", from: path });
      expect(await readVehicleOrder({ file: join(dir, "none.trc") })).toEqual({
        missing: `there is no VM to read fa.trc from; ${join(dir, "none.trc")} could not be read (ENOENT)` });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Only 4096 bytes are read: a longer file would be cut, and a cut can still parse as a whole order.
  it("a copied file over 4096 bytes is not a vehicle order; one of 4096 bytes is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vehicle-order-"));
    try {
      // 1023 made-up three-character codes, "$" and the code: 4092 bytes.
      const options = Array.from({ length: 1023 }, (_, i) => `$${i.toString(36).toUpperCase().padStart(3, "0")}`).join("");
      const fits = join(dir, "fits.trc");
      writeFileSync(fits, `E99_${options}`);
      const big = join(dir, "big.trc");
      writeFileSync(big, `E990_${options}`);
      const ok = await readVehicleOrder({ file: fits });
      expect(ok).toMatchObject({ source: "file", order: { chassis: "E99" } });
      expect("order" in ok && ok.order.options).toHaveLength(1023);
      expect(await readVehicleOrder({ file: big })).toEqual({
        missing: `there is no VM to read fa.trc from; ${big} is not a vehicle order (4097 bytes, larger than the 4096 bytes the bridge reads; nothing from it is used)` });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("orderLine", () => {
  it("keeps the VM wording", () => {
    expect(orderLine({ order: parseFaTrc(TEXT), source: "vm", at: null }, 1)).toBe(
      "fa.trc from NCS Expert, written at an unknown time: E99, type ZZ11, 2 option codes (1 mapped).");
  });
  it("says a copied file is a copy", () => {
    const line = orderLine({ order: parseFaTrc(TEXT), source: "file", at: null, from: "/car/fa.trc" }, 1);
    expect(line).toBe("Vehicle order from the copied fa.trc (/car/fa.trc), written at an unknown time: E99, type ZZ11, 2 option codes (1 mapped). It is a copy: it does not change when the car is recoded.");
  });
  it("with no VM, says to set vehicleOrder.file and names no NCS Expert step", () => {
    const line = orderLine({ missing: "there is no VM to read fa.trc from; vehicleOrder.file is not set" }, 0);
    expect(line).toBe('No vehicle order (there is no VM to read fa.trc from; vehicleOrder.file is not set): only "always" modules are expected. Set vehicleOrder.file in config.local.json to a copy of fa.trc.');
  });
  it("when the VM was tried, keeps the advice to load the car in NCS Expert", () => {
    const line = orderLine({ missing: "fa.trc in the VM is empty; vehicleOrder.file is not set" }, 0);
    expect(line).toBe('No vehicle order (fa.trc in the VM is empty; vehicleOrder.file is not set): only "always" modules are expected. Load the car in NCS Expert, then read again, or set vehicleOrder.file in config.local.json to a copy of fa.trc.');
  });
});

describe("orderWhere", () => {
  it("names the source and its time", () => {
    expect(orderWhere({ order: parseFaTrc(TEXT), source: "vm", at: null })).toBe("fa.trc, written at an unknown time");
    expect(orderWhere({ order: parseFaTrc(TEXT), source: "file", at: null, from: "/car/fa.trc" })).toBe("copied fa.trc, written at an unknown time");
    expect(orderWhere({ order: parseFaTrc(TEXT), source: "car", at: null, from: "CAS" })).toBe("read from the car (CAS C_FA_LESEN) at an unknown time");
  });
});
