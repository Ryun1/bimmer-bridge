import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentClient, LogRead } from "../src/agentClient.js";
import type { JobResult } from "../src/apiTypes.js";
import { BridgeError } from "../src/errors.js";
import { parseFaTrc } from "../src/faTrc.js";
import { storedTime } from "../src/formatCommon.js";
import {
  DECODER,
  FA_TRC_PATH,
  ORDER_JOB,
  VehicleOrderStore,
  captureOrder,
  orderLine,
  orderWhere,
  readVehicleOrder,
  streamOf,
  type StoredOrder,
} from "../src/vehicleOrder.js";

// A made-up order: no file or value from a real car.
const TEXT = "E99_#0101&AAAA%0B00*ZZ11$1AA$2BB";
const file = (text: string) => async () => ({ text, modifiedAt: "2026-12-01T10:00:00Z" });
// Made up as well: a stream is any text with characters above 0x7F, and the decoder's answer is in its field order.
const STREAM = "A\u0081b\u00ff";
const DECODED = "E99_#0101*ZZ11%0B00&AAAA$1AA$2BB";
const T = Date.parse("2026-12-10T09:30:00Z");

/** A job answer as the engine shapes it: jobStatus is JOB_STATUS of the first set that has one as text. */
function job(sets: Record<string, unknown>[], ecu = "CAS"): JobResult {
  const status = sets.map((st) => st.JOB_STATUS).find((v) => typeof v === "string") as string | undefined;
  return { ecu, job: "J", variant: ecu, ...(status === undefined ? {} : { jobStatus: status }), systemResults: null, sets, durationMs: 1 };
}
const READ = job([{ FAHRZEUGAUFTRAG: STREAM, SPEICHER_STATUS: "BELEGT", JOB_STATUS: "OKAY" }]);
const DECODED_OK = async () => job([{ JOB_STATUS: "OKAY", STANDARD_FA: DECODED }], "FA");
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
    expect(await readVehicleOrder({})).toEqual({ missing: "there is no VM to read fa.trc from; vehicleOrder.ecu is not set; vehicleOrder.file is not set", vmTried: false });
    const r = await readVehicleOrder({ file: "/car/fa.trc", readFile: async () => { throw new Error("ENOENT"); } });
    expect(r).toEqual({ missing: "there is no VM to read fa.trc from; vehicleOrder.ecu is not set; /car/fa.trc could not be read (ENOENT)", vmTried: false });
  });
  it("an empty copied file is missing, not an order with no options", async () => {
    expect(await readVehicleOrder({ file: "/car/fa.trc", readFile: file("  \n") })).toEqual({
      missing: "there is no VM to read fa.trc from; vehicleOrder.ecu is not set; /car/fa.trc is empty", vmTried: false });
  });

  it("a copied file that is not a whole vehicle order is not used, and says why", async () => {
    const read = async (text: string) => readVehicleOrder({ file: "/car/fa.trc", readFile: file(text) });
    expect(await read("$1AA$2BB")).toEqual({ missing: 'there is no VM to read fa.trc from; vehicleOrder.ecu is not set; /car/fa.trc is not a vehicle order (no option codes)', vmTried: false });
    expect(await read("_$1AA")).toEqual({ missing: "there is no VM to read fa.trc from; vehicleOrder.ecu is not set; /car/fa.trc is not a vehicle order (no chassis)", vmTried: false });
    expect(await read("E99_#0101")).toEqual({ missing: "there is no VM to read fa.trc from; vehicleOrder.ecu is not set; /car/fa.trc is not a vehicle order (no option codes)", vmTried: false });
    expect(await read("E99_$1AA junk$2BB")).toEqual({ missing: 'there is no VM to read fa.trc from; vehicleOrder.ecu is not set; /car/fa.trc is not a vehicle order (text it cannot place: "junk")', vmTried: false });
  });

  // The agent refuses length without offset (vm-agent LogService.cs): ask for both.
  it("returns the VM's order and when it was written", async () => {
    const r = await readVehicleOrder({ vm: { readLog: async (q) => { expect(q).toEqual({ path: FA_TRC_PATH, offset: 0, length: 4096 }); return logRead(TEXT); } } });
    expect(r).toEqual({ order: parseFaTrc(TEXT), source: "vm", at: "2026-11-29T14:02:00Z" });
  });

  it("reports why the VM gave no order", async () => {
    const bridge = await readVehicleOrder({ vm: { readLog: async () => { throw new BridgeError("agent_error", "no such file"); } } });
    expect(bridge).toEqual({ missing: "fa.trc in the VM could not be read (agent_error: no such file); vehicleOrder.ecu is not set; vehicleOrder.file is not set", vmTried: true });
    const other = await readVehicleOrder({ vm: { readLog: async () => { throw new Error("boom"); } } });
    expect(other).toMatchObject({ missing: expect.stringMatching(/^fa\.trc in the VM could not be read \(internal_error: .*boom.*\); vehicleOrder\.ecu is not set; vehicleOrder\.file is not set$/), vmTried: true });
    expect(await readVehicleOrder({ vm: { readLog: async () => logRead("  \n") } })).toEqual({ missing: "fa.trc in the VM is empty; vehicleOrder.ecu is not set; vehicleOrder.file is not set", vmTried: true });
  });

  it("the default reader reads the file and its modified time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vehicle-order-"));
    try {
      const path = join(dir, "fa.trc");
      writeFileSync(path, `${TEXT}\r\n`);
      // Windows-1252, as NCS Expert writes it: 0xE9 is "é", which UTF-8 would turn into U+FFFD.
      const odd = join(dir, "odd.trc");
      writeFileSync(odd, Buffer.concat([Buffer.from("E99_$1AA "), Buffer.from([0xe9])]));
      expect(await readVehicleOrder({ file: odd })).toEqual({ missing: `there is no VM to read fa.trc from; vehicleOrder.ecu is not set; ${odd} is not a vehicle order (text it cannot place: "é")`, vmTried: false });
      const when = new Date("2026-12-01T10:00:00Z");
      utimesSync(path, when, when);
      expect(await readVehicleOrder({ file: path })).toEqual({ order: parseFaTrc(TEXT), source: "file", at: "2026-12-01T10:00:00.000Z", from: path });
      expect(await readVehicleOrder({ file: join(dir, "none.trc") })).toEqual({
        missing: `there is no VM to read fa.trc from; vehicleOrder.ecu is not set; ${join(dir, "none.trc")} could not be read (ENOENT)`, vmTried: false });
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
        missing: `there is no VM to read fa.trc from; vehicleOrder.ecu is not set; ${big} is not a vehicle order (4097 bytes, larger than the 4096 bytes the bridge reads; nothing from it is used)`, vmTried: false });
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
    const line = orderLine({ missing: "there is no VM to read fa.trc from; vehicleOrder.ecu is not set; vehicleOrder.file is not set", vmTried: false }, 0);
    expect(line).toBe('No vehicle order (there is no VM to read fa.trc from; vehicleOrder.ecu is not set; vehicleOrder.file is not set): only "always" modules are expected. Set vehicleOrder.file in config.local.json to a copy of fa.trc.');
  });
  it("when the VM was tried, keeps the advice to load the car in NCS Expert", () => {
    const line = orderLine({ missing: "fa.trc in the VM is empty; vehicleOrder.ecu is not set; vehicleOrder.file is not set", vmTried: true }, 0);
    expect(line).toBe('No vehicle order (fa.trc in the VM is empty; vehicleOrder.ecu is not set; vehicleOrder.file is not set): only "always" modules are expected. Load the car in NCS Expert, then read again, or set vehicleOrder.file in config.local.json to a copy of fa.trc.');
  });
  // PE-R12: the advice follows the flag, not the wording of the reason.
  it("the advice follows vmTried, whatever the reason's text", () => {
    expect(orderLine({ missing: "fa.trc in the VM is empty", vmTried: false }, 0)).toMatch(/expected\. Set vehicleOrder\.file/);
    expect(orderLine({ missing: "there is no VM to read fa.trc from", vmTried: true }, 0)).toMatch(/expected\. Load the car in NCS Expert/);
  });
  it("with vehicleOrder.ecu set, also says to read it from the car", () => {
    expect(orderLine({ missing: "m", vmTried: false, ecu: "CAS" }, 0)).toBe(
      'No vehicle order (m): only "always" modules are expected. Read it from the car: ediabas_job CAS C_FA_LESEN with the ignition on, or set vehicleOrder.file in config.local.json to a copy of fa.trc.');
    expect(orderLine({ missing: "m", vmTried: true, ecu: "CAS" }, 0)).toBe(
      'No vehicle order (m): only "always" modules are expected. Load the car in NCS Expert, then read again, or read it from the car: ediabas_job CAS C_FA_LESEN with the ignition on, or set vehicleOrder.file in config.local.json to a copy of fa.trc.');
  });
  it("names a stored order as read from the car", () => {
    const at = "2026-12-01T10:00:00.000Z";
    expect(orderLine({ order: parseFaTrc(DECODED), source: "car", at, from: "CAS" }, 1)).toBe(
      `Vehicle order read from the car (CAS C_FA_LESEN) ${storedTime(at)}: E99, type ZZ11, 2 option codes (1 mapped).`);
  });
});

describe("orderWhere", () => {
  it("names the source and its time", () => {
    expect(orderWhere({ order: parseFaTrc(TEXT), source: "vm", at: null })).toBe("fa.trc, written at an unknown time");
    expect(orderWhere({ order: parseFaTrc(TEXT), source: "file", at: null, from: "/car/fa.trc" })).toBe("copied fa.trc, written at an unknown time");
    expect(orderWhere({ order: parseFaTrc(TEXT), source: "car", at: null, from: "CAS" })).toBe("read from the car (CAS C_FA_LESEN) at an unknown time");
  });
});

describe("the vehicle order read from the car", () => {
  let dir: string;
  let path: string;
  let logged: string[];
  let store: VehicleOrderStore;
  // Another made-up order, stored earlier.
  const EARLIER: StoredOrder = { version: 1, ecu: "CAS", readAt: "2026-12-01T08:00:00.000Z", order: parseFaTrc("E99_#0101*ZZ11$3CC") };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vehicle-order-store-"));
    path = join(dir, "data", "vehicle-order.json");
    logged = [];
    store = new VehicleOrderStore(path, (m) => logged.push(m));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("names the read and the decoder", () => {
    expect(ORDER_JOB).toBe("C_FA_LESEN");
    expect(DECODER).toEqual({ ecu: "FA", job: "FA_STREAM2STRUCT", results: "JOB_STATUS;STANDARD_FA" });
  });

  it("parseFaTrc reads the decoder's field order", () => {
    expect(parseFaTrc(DECODED)).toMatchObject({ chassis: "E99", typeKey: "ZZ11", options: ["1AA", "2BB"], unparsed: [] });
  });

  it("decodes with one offline job and stores only the decoded order", async () => {
    const calls: unknown[] = [];
    const run = async (req: unknown) => {
      calls.push(req);
      return job([{ JOB_STATUS: "OKAY", STANDARD_FA: DECODED }], "FA");
    };
    const line = await captureOrder({ run, store, now: () => T }, "CAS", READ);
    expect(calls).toEqual([{ ecu: "FA", job: "FA_STREAM2STRUCT", args: `1;${STREAM}`, results: "JOB_STATUS;STANDARD_FA" }]);
    expect(store.load()).toEqual({ version: 1, ecu: "CAS", readAt: new Date(T).toISOString(), order: parseFaTrc(DECODED) });
    expect(readFileSync(path, "utf8")).not.toContain(STREAM);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(line).toBe("Vehicle order stored: E99, type ZZ11, 2 option codes.");
    expect(logged.join("\n")).not.toContain(STREAM);
  });

  it("keeps mode 0600 when it replaces a file, and writes the folder 0700 when it makes it", async () => {
    expect(store.save(EARLIER)).toBe(true);
    chmodSync(path, 0o644);
    await captureOrder({ run: DECODED_OK, store, now: () => T }, "CAS", READ);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "data")).mode & 0o777).toBe(0o700);
  });

  it.each([
    ["the module says it holds none", job([{ FAHRZEUGAUFTRAG: STREAM, SPEICHER_STATUS: "UNBELEGT", JOB_STATUS: "OKAY" }]), DECODED_OK, "CAS holds no vehicle order (SPEICHER_STATUS UNBELEGT)"],
    ["the answer has no SPEICHER_STATUS", job([{ FAHRZEUGAUFTRAG: STREAM, JOB_STATUS: "OKAY" }]), DECODED_OK, "the answer has no SPEICHER_STATUS"],
    ["the answer has no stream", job([{ SPEICHER_STATUS: "BELEGT", JOB_STATUS: "OKAY" }]), DECODED_OK, "the answer has no FAHRZEUGAUFTRAG"],
    ["the stream is empty", job([{ FAHRZEUGAUFTRAG: "", SPEICHER_STATUS: "BELEGT", JOB_STATUS: "OKAY" }]), DECODED_OK, "the answer has no FAHRZEUGAUFTRAG"],
    ["the read is not OKAY", job([{ FAHRZEUGAUFTRAG: STREAM, SPEICHER_STATUS: "BELEGT", JOB_STATUS: "ERROR_ECU" }]), DECODED_OK, "the read answered ERROR_ECU"],
    // PE-R15: the job status the engine reports counts too, when no set holds JOB_STATUS.
    ["the read's job status is not OKAY", { ...job([{ FAHRZEUGAUFTRAG: STREAM, SPEICHER_STATUS: "BELEGT" }]), jobStatus: "ERROR_ECU" }, DECODED_OK, "the read answered ERROR_ECU"],
    ["the decoder is not OKAY", READ, async () => job([{ JOB_STATUS: "ERROR_NO_FA" }], "FA"), "the decoder FA FA_STREAM2STRUCT answered ERROR_NO_FA"],
    ["the decoder's job status is not OKAY", READ, async () => ({ ...job([{ STANDARD_FA: DECODED }], "FA"), jobStatus: "ERROR_NO_FA" }), "the decoder FA FA_STREAM2STRUCT answered ERROR_NO_FA"],
    ["the decoder gives no job status", READ, async () => job([{ STANDARD_FA: DECODED }], "FA"), "the decoder FA FA_STREAM2STRUCT answered no JOB_STATUS"],
    ["the decoder cannot run", READ, async () => { throw new BridgeError("job_not_allowed", "refused"); }, "the decoder FA FA_STREAM2STRUCT did not run ([job_not_allowed] refused)"],
    ["the decoded text has a part that fits no field", READ, async () => job([{ JOB_STATUS: "OKAY", STANDARD_FA: "E99_#0101$1AA ??" }], "FA"), "the decoder's answer was not understood"],
    ["the decoded text has no option", READ, async () => job([{ JOB_STATUS: "OKAY", STANDARD_FA: "E99_#0101" }], "FA"), "the decoder's answer was not understood"],
    ["the decoded text has no chassis", READ, async () => job([{ JOB_STATUS: "OKAY", STANDARD_FA: "_$1AA" }], "FA"), "the decoder's answer was not understood"],
    ["the decoder gives no STANDARD_FA", READ, async () => job([{ JOB_STATUS: "OKAY" }], "FA"), "the decoder's answer was not understood"],
  ] as [string, JobResult, () => Promise<JobResult>, string][])("stores nothing and keeps the earlier order when %s", async (_n, read, run, why) => {
    store.save(EARLIER);
    const line = await captureOrder({ run, store, now: () => T }, "CAS", read);
    expect(store.load()).toEqual(EARLIER);
    expect(line).toBe(`Vehicle order not stored: ${why}. The earlier one is kept.`);
    // PE-R19: neither the line nor any log line carries the stream.
    expect(line).not.toContain(STREAM);
    expect(logged.join("\n")).not.toContain(STREAM);
  });

  it("stores nothing when there was no earlier order, and says so", async () => {
    const line = await captureOrder({ run: async () => job([{ JOB_STATUS: "ERROR_NO_FA" }], "FA"), store, now: () => T }, "CAS", READ);
    expect(line).toBe("Vehicle order not stored: the decoder FA FA_STREAM2STRUCT answered ERROR_NO_FA.");
    expect(store.load()).toBeNull();
  });

  // PE-R19: an error whose message quotes the stream (no backend does) still never reaches the line.
  it("a decoder error is named by its code and message only, cut short", async () => {
    const run = async () => { throw new BridgeError("ediabas_error", `x${"y".repeat(400)}`); };
    const line = await captureOrder({ run, store, now: () => T }, "CAS", READ);
    expect(line).toMatch(/^Vehicle order not stored: the decoder FA FA_STREAM2STRUCT did not run \(\[ediabas_error\] xy+…\)\.$/);
    expect(line.length).toBeLessThan(300);
  });

  // PE-R32 SAFETY: a final-class failure of the decoder's run is thrown, never turned into the line.
  it.each(["frame_refused", "ediabas_request_lost", "job_timeout"])("a %s from the decoder's run is thrown, and nothing is stored", async (code) => {
    const err = new BridgeError(code, "synthetic");
    await expect(captureOrder({ run: async () => { throw err; }, store, now: () => T }, "CAS", READ)).rejects.toBe(err);
    expect(store.load()).toBeNull();
  });

  it("the decoder's answer is never quoted, nor the read's other fields", async () => {
    const odd = `${STREAM}??`;
    const line = await captureOrder({ run: async () => job([{ JOB_STATUS: "OKAY", STANDARD_FA: `E99_$1AA ${odd}` }], "FA"), store, now: () => T }, "CAS", READ);
    expect(line).toBe("Vehicle order not stored: the decoder's answer was not understood.");
  });

  it("a store that cannot be written says so and keeps nothing new", async () => {
    writeFileSync(join(dir, "data"), "a file where the folder should be");
    const line = await captureOrder({ run: DECODED_OK, store, now: () => T }, "CAS", READ);
    expect(line).toBe("Vehicle order not stored: it could not be written to this Mac's store.");
    expect(logged.join("\n")).not.toContain(STREAM);
  });

  it("streamOf reads the first set that has the stream", () => {
    expect(streamOf(job([{ SPEICHER_STATUS: "BELEGT", JOB_STATUS: "OKAY" }, { FAHRZEUGAUFTRAG: STREAM }]))).toEqual({ stream: STREAM });
    expect(streamOf(job([{ SPEICHER_STATUS: "BELEGT" }, { FAHRZEUGAUFTRAG: 12 }]))).toEqual({ problem: "the answer has no FAHRZEUGAUFTRAG" });
  });

  it("load gives null for no file, a file it cannot read, another version or a partial order, and never throws", () => {
    expect(store.load()).toBeNull();
    expect(store.save(EARLIER)).toBe(true);
    expect(store.load()).toEqual(EARLIER);
    for (const text of [
      "not json",
      JSON.stringify({ ...EARLIER, version: 2 }),
      JSON.stringify({ ...EARLIER, extra: 1 }),
      JSON.stringify({ ...EARLIER, order: parseFaTrc("E99_#0101") }),
      JSON.stringify({ ...EARLIER, order: parseFaTrc("E99_$1AA ??") }),
      JSON.stringify({ ...EARLIER, ecu: 5 }),
      "null",
    ]) {
      writeFileSync(path, text);
      expect(store.load()).toBeNull();
    }
    rmSync(path);
    expect(() => new VehicleOrderStore(join(dir, "nowhere", "\u0000"), () => {}).load()).not.toThrow();
  });

  describe("readVehicleOrder", () => {
    const vmOrder = vm(async () => ({ text: "E99_$9ZZ", modifiedAt: "2026-12-02T10:00:00Z" }));
    it("the store comes after the VM's fa.trc and before the copied file", async () => {
      store.save({ version: 1, ecu: "CAS", readAt: "2026-12-03T10:00:00.000Z", order: parseFaTrc(DECODED) });
      expect(await readVehicleOrder({ vm: vmOrder, store, ecu: "CAS", file: "/car/fa.trc", readFile: file(TEXT) })).toMatchObject({ source: "vm" });
      expect(await readVehicleOrder({ store, ecu: "CAS", file: "/car/fa.trc", readFile: file(TEXT) })).toEqual({
        order: parseFaTrc(DECODED), source: "car", at: "2026-12-03T10:00:00.000Z", from: "CAS" });
      // The stored order names the module it was read from.
      expect(await readVehicleOrder({ store, ecu: "D_CAS" })).toMatchObject({ source: "car", from: "CAS" });
    });
    it("with an empty store, the copied file; with nothing, names the store's reason", async () => {
      expect(await readVehicleOrder({ store, ecu: "CAS", file: "/car/fa.trc", readFile: file(TEXT) })).toMatchObject({ source: "file" });
      expect(await readVehicleOrder({ store, ecu: "CAS" })).toEqual({
        missing: "there is no VM to read fa.trc from; no vehicle order read from the car yet; vehicleOrder.file is not set", vmTried: false, ecu: "CAS" });
      expect(await readVehicleOrder({ ecu: "CAS" })).toEqual({
        missing: "there is no VM to read fa.trc from; no data folder (EDIABAS_DATA_DIR) to keep an order read from the car; vehicleOrder.file is not set", vmTried: false, ecu: "CAS" });
      expect(await readVehicleOrder({ store })).toEqual({
        missing: "there is no VM to read fa.trc from; vehicleOrder.ecu is not set; vehicleOrder.file is not set", vmTried: false });
    });
    // PE-R24: the stored order is a source only while vehicleOrder.ecu is set; unset, the file stays on disk unused.
    it("without vehicleOrder.ecu a stored order is not used: the copied file, else no order", async () => {
      store.save(EARLIER);
      expect(await readVehicleOrder({ store, file: "/car/fa.trc", readFile: file(TEXT) })).toMatchObject({ source: "file", from: "/car/fa.trc" });
      expect(await readVehicleOrder({ store })).toEqual({
        missing: "there is no VM to read fa.trc from; vehicleOrder.ecu is not set; vehicleOrder.file is not set", vmTried: false });
      expect(store.load()).toEqual(EARLIER);
    });
  });
});
