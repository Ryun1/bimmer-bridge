import { open } from "node:fs/promises";
import type { AgentClient } from "./agentClient.js";
import { cleanText, toBridgeError } from "./errors.js";
import { parseFaTrc, type VehicleOrder } from "./faTrc.js";
import { storedTime } from "./formatCommon.js";

/** Where NCS Expert writes the vehicle order it last read from the car, in the VM. */
export const FA_TRC_PATH = "C:\\NCSEXPER\\WORK\\fa.trc";

/** fa.trc is a few hundred bytes: read no more than this from any source. */
const READ_BYTES = 4096;

/** Where an order came from: NCS Expert's fa.trc in the VM, a read from the car, or a copied fa.trc on this Mac. */
export type OrderSource = "vm" | "car" | "file";

/** `from`: the file's path (file) or the module (car); absent for vm. */
export type FaRead = { order: VehicleOrder; source: OrderSource; at: string | null; from?: string } | { missing: string };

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
  /** Config.vehicleOrder.file */
  file?: string | undefined;
  /** For tests; the default reads at most 4096 bytes, the file's mtime and its size. */
  readFile?: ((path: string) => Promise<FileHead>) | undefined;
}

/** The reason when there is no VM: its text starts every missing reason on the native backend. */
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

/** The first source that gives an order: vm, then (task 15) the store, then file. Never throws. */
export async function readVehicleOrder(s: OrderSources): Promise<FaRead> {
  const reasons: string[] = [];
  if (s.vm) {
    const r = await fromVm(s.vm);
    if (typeof r !== "string") return r;
    reasons.push(r);
  } else {
    reasons.push(NO_VM);
  }
  if (s.file !== undefined) {
    const r = await fromFile(s.file, s.readFile ?? readHead);
    if (typeof r !== "string") return r;
    reasons.push(r);
  } else {
    reasons.push("vehicleOrder.file is not set");
  }
  return { missing: reasons.join("; ") };
}

/** "<time>" or "at an unknown time". */
function when(at: string | null): string {
  return at ? storedTime(at) : "at an unknown time";
}

/** The module and job a car read came from, as task 15 stores it: "CAS C_FA_LESEN". */
function carJob(r: FoundOrder): string {
  return `${r.from ?? "unknown module"} C_FA_LESEN`;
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
    // Without a VM there is no NCS Expert step to suggest.
    const todo = r.missing.startsWith(NO_VM)
      ? "Set vehicleOrder.file in config.local.json to a copy of fa.trc."
      : "Load the car in NCS Expert, then read again, or set vehicleOrder.file in config.local.json to a copy of fa.trc.";
    return `No vehicle order (${r.missing}): only "always" modules are expected. ${todo}`;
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
