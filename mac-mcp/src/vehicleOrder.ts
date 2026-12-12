import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { AgentClient } from "./agentClient.js";
import type { JobResult } from "./apiTypes.js";
import { FINAL_CODES } from "./carLoop.js";
import { BridgeError, cleanText, toBridgeError } from "./errors.js";
import { parseFaTrc, type VehicleOrder } from "./faTrc.js";
import { storedTime } from "./formatCommon.js";

/** Where NCS Expert writes the vehicle order it last read from the car, in the VM. */
export const FA_TRC_PATH = "C:\\NCSEXPER\\WORK\\fa.trc";

/** fa.trc is a few hundred bytes: read no more than this from any source. */
const READ_BYTES = 4096;

/** Where an order came from: NCS Expert's fa.trc in the VM, a read from the car, or a copied fa.trc on this Mac. */
export type OrderSource = "vm" | "car" | "file";

/**
 * `from`: the file's path (file) or the module (car); absent for vm. When there is no order:
 * `vmTried` says whether a VM was asked (only then is there an NCS Expert step to suggest), and
 * `ecu` is vehicleOrder.ecu when it is set (the order can then be read from the car).
 */
export type FaRead =
  | { order: VehicleOrder; source: OrderSource; at: string | null; from?: string }
  | { missing: string; vmTried: boolean; ecu?: string };

type FoundOrder = Extract<FaRead, { order: VehicleOrder }>;

/** The start of a file: its text, when it was written and, when known, its whole size. */
export interface FileHead {
  text: string;
  modifiedAt: string;
  /** Larger than 4096 means `text` is cut, and the file is not used. */
  sizeBytes?: number | undefined;
}

export interface OrderSources {
  /** The VM backend's agent. Plan 11 removes this member and the code that reads it. */
  vm?: Pick<AgentClient, "readLog"> | undefined;
  /** The order last read from the car (the data folder's vehicle-order.json), used only with `ecu`; default none. */
  store?: VehicleOrderStore | undefined;
  /** Config.vehicleOrder.ecu: the module an order is read from; without it the store is not used. */
  ecu?: string | undefined;
  /** Config.vehicleOrder.file */
  file?: string | undefined;
  /** For tests; the default reads at most 4096 bytes, the file's mtime and its size. */
  readFile?: ((path: string) => Promise<FileHead>) | undefined;
}

/** The reason when there is no VM. */
const NO_VM = "there is no VM to read fa.trc from";

/** NCS Expert runs on Windows: its fa.trc is Windows-1252 text. */
const WINDOWS_1252 = new TextDecoder("windows-1252");

/** The first READ_BYTES of `path` as Windows-1252 text, its modified time as ISO text and its size. */
async function readHead(path: string): Promise<FileHead> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(READ_BYTES);
    const { bytesRead } = await fh.read(buf, 0, READ_BYTES, 0);
    const st = await fh.stat();
    return { text: WINDOWS_1252.decode(buf.subarray(0, bytesRead)), modifiedAt: st.mtime.toISOString(), sizeBytes: st.size };
  } finally {
    await fh.close();
  }
}

/** The order from the VM agent's fa.trc, or why there is none. */
async function fromVm(vm: Pick<AgentClient, "readLog">): Promise<FoundOrder | string> {
  try {
    // The agent needs offset and length together (LogService.cs).
    const r = await vm.readLog({ path: FA_TRC_PATH, offset: 0, length: READ_BYTES });
    if (!r.text.trim()) return "fa.trc in the VM is empty";
    return { order: parseFaTrc(r.text), source: "vm", at: r.modifiedAt };
  } catch (e) {
    const err = toBridgeError(e);
    return `fa.trc in the VM could not be read (${err.code}: ${err.message})`;
  }
}

/**
 * Why a parsed order is not a whole vehicle order, or null when it is: a chassis, at least one
 * option code and no text left unplaced (the rule a read from the car is held to). A partial order
 * would silently drop option modules, so it is not used at all.
 */
function notWhole(order: VehicleOrder): string | null {
  if (!order.chassis) return "no chassis";
  if (order.options.length === 0) return "no option codes";
  if (order.unparsed.length > 0) return `text it cannot place: ${order.unparsed.map((u) => JSON.stringify(cleanText(u, 40))).slice(0, 3).join(", ")}`;
  return null;
}

/** The order from the copied fa.trc on this Mac, or why there is none. */
async function fromFile(path: string, read: NonNullable<OrderSources["readFile"]>): Promise<FoundOrder | string> {
  try {
    const r = await read(path);
    // A cut file can still parse as a whole order, with every option after the cut dropped.
    if (r.sizeBytes !== undefined && r.sizeBytes > READ_BYTES) {
      return `${path} is not a vehicle order (${r.sizeBytes} bytes, larger than the ${READ_BYTES} bytes the bridge reads; nothing from it is used)`;
    }
    if (!r.text.trim()) return `${path} is empty`;
    const order = parseFaTrc(r.text);
    const why = notWhole(order);
    if (why !== null) return `${path} is not a vehicle order (${why})`;
    return { order, source: "file", at: r.modifiedAt, from: path };
  } catch (e) {
    // A Node error's code (ENOENT, EACCES) says it in one word; anything else gives its message.
    const code = (e as NodeJS.ErrnoException | null)?.code;
    const why = typeof code === "string" ? code : e instanceof Error ? e.message : String(e);
    return `${path} could not be read (${cleanText(why, 200)})`;
  }
}

/**
 * The order last read from the car, or why there is none. It is a source only while
 * vehicleOrder.ecu is set: with the key removed (to go back to fa.trc, say after a recode) the
 * stored file stays on disk and is not read.
 */
function fromStore(s: OrderSources): FoundOrder | string {
  if (s.ecu === undefined) return "vehicleOrder.ecu is not set";
  if (s.store === undefined) return "no data folder (EDIABAS_DATA_DIR) to keep an order read from the car";
  const stored = s.store.load();
  if (stored !== null) return { order: stored.order, source: "car", at: stored.readAt, from: stored.ecu };
  return "no vehicle order read from the car yet";
}

/** The first source that gives an order: vm, then the store (the order last read from the car), then file. Never throws. */
export async function readVehicleOrder(s: OrderSources): Promise<FaRead> {
  const reasons: string[] = [];
  if (s.vm) {
    const r = await fromVm(s.vm);
    if (typeof r !== "string") return r;
    reasons.push(r);
  } else {
    reasons.push(NO_VM);
  }
  const stored = fromStore(s);
  if (typeof stored !== "string") return stored;
  reasons.push(stored);
  if (s.file !== undefined) {
    const r = await fromFile(s.file, s.readFile ?? readHead);
    if (typeof r !== "string") return r;
    reasons.push(r);
  } else {
    reasons.push("vehicleOrder.file is not set");
  }
  return { missing: reasons.join("; "), vmTried: s.vm !== undefined, ...(s.ecu === undefined ? {} : { ecu: s.ecu }) };
}

/** "<time>" or "at an unknown time". */
function when(at: string | null): string {
  return at ? storedTime(at) : "at an unknown time";
}

/** The module and job a car read came from, as the store keeps it: "CAS C_FA_LESEN". */
function carJob(r: FoundOrder): string {
  return `${r.from ?? "unknown module"} ${ORDER_JOB}`;
}

/** For an option line: "fa.trc, written …" | "read from the car (CAS C_FA_LESEN) …" | "copied fa.trc, written …". */
export function orderWhere(r: FoundOrder): string {
  switch (r.source) {
    case "vm": return `fa.trc, written ${when(r.at)}`;
    case "car": return `read from the car (${carJob(r)}) ${when(r.at)}`;
    case "file": return `copied fa.trc, written ${when(r.at)}`;
  }
}

/** One line saying where the expectation comes from; `mapped` is how many options map to modules. */
export function orderLine(r: FaRead, mapped: number): string {
  if ("missing" in r) {
    // Without a VM there is no NCS Expert step to suggest; without vehicleOrder.ecu no car read.
    const steps = [
      ...(r.vmTried ? ["Load the car in NCS Expert, then read again"] : []),
      ...(r.ecu !== undefined ? [`read it from the car: ediabas_job ${cleanText(r.ecu, 64)} ${ORDER_JOB} with the ignition on`] : []),
      "set vehicleOrder.file in config.local.json to a copy of fa.trc.",
    ].join(", or ");
    return `No vehicle order (${r.missing}): only "always" modules are expected. ${steps.charAt(0).toUpperCase()}${steps.slice(1)}`;
  }
  const { order } = r;
  const type = order.typeKey ? `, type ${order.typeKey}` : "";
  const summary = `${order.chassis}${type}, ${order.options.length} option codes (${mapped} mapped).`;
  switch (r.source) {
    case "vm": return `fa.trc from NCS Expert, written ${when(r.at)}: ${summary}`;
    case "car": return `Vehicle order read from the car (${carJob(r)}) ${when(r.at)}: ${summary}`;
    case "file":
      return `Vehicle order from the copied fa.trc (${r.from ?? "vehicleOrder.file"}), written ${when(r.at)}: ${summary} It is a copy: it does not change when the car is recoded.`;
  }
}

// ---------------------------------------------------------------------------
// The vehicle order read from the car: CAS C_FA_LESEN gives the order as the car stores it (a
// packed stream), BMW's offline FA FA_STREAM2STRUCT decodes it, and this Mac keeps the decoded
// order. The stream is the car's own record: it is never stored, logged or shown here.
// ---------------------------------------------------------------------------

/** The job that reads the vehicle order from the module vehicleOrder.ecu names. */
export const ORDER_JOB = "C_FA_LESEN";

/** How every captureOrder line that stores nothing begins. */
export const NOT_STORED = "Vehicle order not stored: ";

/** BMW's offline decoder: one job on this Mac's engine, nothing sent to the car (job policy 8). */
export const DECODER = { ecu: "FA", job: "FA_STREAM2STRUCT", results: "JOB_STATUS;STANDARD_FA" } as const;

/** What `<dataDir>/vehicle-order.json` holds: the decoded order only, never the stream. */
export interface StoredOrder {
  version: 1;
  /** vehicleOrder.ecu when it was read. */
  ecu: string;
  /** When it was read (ISO). */
  readAt: string;
  order: VehicleOrder;
}

const OrderSchema = z.strictObject({
  chassis: z.string(),
  timeCriterion: z.string().optional(),
  paint: z.string().optional(),
  upholstery: z.string().optional(),
  typeKey: z.string().optional(),
  options: z.array(z.string()),
  eWords: z.array(z.string()),
  hWords: z.array(z.string()),
  unparsed: z.array(z.string()),
});

const StoredOrderSchema = z.strictObject({ version: z.literal(1), ecu: z.string(), readAt: z.string(), order: OrderSchema });

/** <dataDir>/vehicle-order.json, mode 0600, written whole. load() gives null for no file, a file it cannot read, or another version. */
export class VehicleOrderStore {
  private readonly path: string;
  private readonly log: (m: string) => void;

  constructor(path: string, log: (m: string) => void) {
    this.path = path;
    this.log = log;
  }

  /** The stored order, or null. Never throws; a file that is there but not a whole stored order is logged (by path only). */
  load(): StoredOrder | null {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code !== "ENOENT") this.log(`warning: ${this.path} could not be read; no vehicle order from the car is used.`);
      return null;
    }
    try {
      const parsed = StoredOrderSchema.safeParse(JSON.parse(text));
      if (parsed.success && notWhole(parsed.data.order) === null) return parsed.data as StoredOrder;
    } catch {
      // not JSON: as not a stored order
    }
    this.log(`warning: ${this.path} is not a stored vehicle order; no vehicle order from the car is used.`);
    return null;
  }

  /** Writes the order (temp file 0600, then rename, so a reader sees the old file or the new one); true when written. */
  save(o: StoredOrder): boolean {
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const dir = dirname(this.path);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stored: StoredOrder = { version: 1, ecu: o.ecu, readAt: o.readAt, order: o.order };
      writeFileSync(tmp, JSON.stringify(stored, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, this.path);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      this.log(`warning: could not save the vehicle order to ${this.path} (${typeof code === "string" ? code : "write failed"}); the earlier one, if any, is kept.`);
      try {
        rmSync(tmp, { force: true });
      } catch {
        // nothing more to do
      }
      return false;
    }
  }
}

/** The first set's value of `field`, among the sets that have it; undefined when none has it. */
function fieldOf(r: JobResult, field: string): unknown {
  const set = r.sets.find((st) => Object.hasOwn(st, field));
  return set === undefined ? undefined : set[field];
}

/** A job status other than OKAY (JOB_STATUS in the sets, or the engine's job status), cleaned; null when neither is. */
function otherStatus(r: JobResult): string | null {
  for (const status of [fieldOf(r, "JOB_STATUS"), r.jobStatus]) {
    if (status !== undefined && status !== null && status !== "OKAY") return cleanText(String(status), 40) || "an empty JOB_STATUS";
  }
  return null;
}

/** The stream of a C_FA_LESEN answer, or why there is none. */
export function streamOf(r: JobResult): { stream: string } | { problem: string } {
  const status = otherStatus(r);
  if (status !== null) return { problem: `the read answered ${status}` };
  const held = fieldOf(r, "SPEICHER_STATUS");
  if (held === undefined) return { problem: "the answer has no SPEICHER_STATUS" };
  if (held !== "BELEGT") return { problem: `${cleanText(r.ecu, 64)} holds no vehicle order (SPEICHER_STATUS ${cleanText(String(held), 40)})` };
  const stream = fieldOf(r, "FAHRZEUGAUFTRAG");
  if (typeof stream !== "string" || stream === "") return { problem: "the answer has no FAHRZEUGAUFTRAG" };
  return { stream };
}

/**
 * Decodes `read` with one offline job and stores the order. `run` is the server's guarded job call
 * (policy, health check, pre-flight, engine). Returns the line to add to the answer. It throws only
 * the decoder run's own error when its code ends a run for good (FINAL_CODES: a latch, a lost or
 * timed-out job, the cable in use): from a job that sends nothing that is never a note (PE-R32).
 * Nothing is stored unless the read says BELEGT, the decoder says OKAY and the decoded order is
 * whole (a chassis, at least one option code, no text left unplaced). No line is built from the
 * stream, the decoder's argument or its answer.
 */
export async function captureOrder(
  d: { run: (req: { ecu: string; job: string; args: string; results: string }) => Promise<JobResult>; store: VehicleOrderStore; now: () => number },
  ecu: string,
  read: JobResult,
): Promise<string> {
  const decoder = `the decoder ${DECODER.ecu} ${DECODER.job}`;
  let earlier = false;
  const notStored = (why: string) => `${NOT_STORED}${why}.${earlier ? " The earlier one is kept." : ""}`;
  try {
    earlier = d.store.load() !== null;
    const s = streamOf(read);
    if ("problem" in s) return notStored(s.problem);
    let decoded: JobResult;
    try {
      decoded = await d.run({ ecu: DECODER.ecu, job: DECODER.job, args: `1;${s.stream}`, results: DECODER.results });
    } catch (e) {
      const err = toBridgeError(e);
      if (FINAL_CODES.has(err.code)) throw new FinalDecoderFailure(err);
      return notStored(`${decoder} did not run ([${cleanText(err.code, 40)}] ${cleanText(err.message, 200)})`);
    }
    // The decoder must say OKAY: a missing status is not taken as one.
    const status = otherStatus(decoded) ?? (fieldOf(decoded, "JOB_STATUS") === "OKAY" || decoded.jobStatus === "OKAY" ? null : "no JOB_STATUS");
    if (status !== null) return notStored(`${decoder} answered ${status}`);
    const text = fieldOf(decoded, "STANDARD_FA");
    const order = typeof text === "string" ? parseFaTrc(text) : null;
    if (order === null || notWhole(order) !== null) return notStored("the decoder's answer was not understood");
    if (!d.store.save({ version: 1, ecu, readAt: new Date(d.now()).toISOString(), order })) return notStored("it could not be written to this Mac's store");
    const type = order.typeKey ? `, type ${order.typeKey}` : "";
    return `Vehicle order stored: ${cleanText(order.chassis, 40)}${type}, ${order.options.length} option codes.`;
  } catch (e) {
    if (e instanceof FinalDecoderFailure) throw e.error;
    return notStored("an internal error stopped it");
  }
}

/** Carries the decoder's final-class error past captureOrder's catch-all. */
class FinalDecoderFailure {
  readonly error: BridgeError;
  constructor(error: BridgeError) {
    this.error = error;
  }
}
