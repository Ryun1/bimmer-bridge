import type { AgentClient } from "./agentClient.js";
import type { ExpectedModules } from "./config.js";
import { toBridgeError } from "./errors.js";
import { storedTime } from "./formatCommon.js";

/** Where NCS Expert writes the vehicle order it last read from the car. */
export const FA_TRC_PATH = "C:\\NCSEXPER\\WORK\\fa.trc";

/** The vehicle order (FA) from fa.trc: chassis, build codes and the option list. */
export interface VehicleOrder {
  chassis: string;
  timeCriterion?: string;
  paint?: string;
  upholstery?: string;
  typeKey?: string;
  options: string[];
  eWords: string[];
  hWords: string[];
  /** Text that fits no field, kept so nothing is silently dropped. */
  unparsed: string[];
}

/** Parse fa.trc text such as `E61_#0306&U6BA%0A43*NH52$205$217-B090`. */
export function parseFaTrc(text: string): VehicleOrder {
  const t = text.trim();
  const us = t.indexOf("_");
  const order: VehicleOrder = { chassis: (us < 0 ? t : t.slice(0, us)).trim(), options: [], eWords: [], hWords: [], unparsed: [] };
  const rest = us < 0 ? "" : t.slice(us + 1);
  // Splitting on a capturing group keeps each marker: [lead, marker, segment, marker, segment, ...].
  const parts = rest.split(/([#&%*$+-])/);
  const lead = (parts[0] ?? "").trim();
  if (lead) order.unparsed.push(lead);
  for (let i = 1; i < parts.length; i += 2) {
    const marker = parts[i];
    const seg = parts[i + 1] ?? "";
    const token = /^[0-9A-Z]+/.exec(seg)?.[0] ?? "";
    const extra = seg.slice(token.length).trim();
    if (extra) order.unparsed.push(extra);
    if (!token) continue;
    switch (marker) {
      case "#": order.timeCriterion = token; break;
      case "&": order.paint = token; break;
      case "%": order.upholstery = token; break;
      case "*": order.typeKey = token; break;
      case "$": order.options.push(token.toUpperCase()); break;
      case "-": order.eWords.push(token); break;
      case "+": order.hWords.push(token); break;
    }
  }
  return order;
}

/** A module the car is expected to have, and why: "always" and/or "$672". */
export interface ExpectedModule {
  ecu: string;
  why: string[];
}

/** The configured always-modules, then those the order's options add; each module once. */
export function expectedList(order: VehicleOrder | null, cfg: ExpectedModules | undefined): ExpectedModule[] {
  if (!cfg) return [];
  const out = new Map<string, string[]>();
  const add = (ecu: string, why: string) => {
    const w = out.get(ecu);
    if (w) w.push(why);
    else out.set(ecu, [why]);
  };
  for (const ecu of cfg.always) add(ecu, "always");
  if (order) {
    for (const opt of order.options) for (const ecu of cfg.byOption[opt] ?? []) add(ecu, `$${opt}`);
  }
  return [...out].map(([ecu, why]) => ({ ecu, why }));
}

/** The order read from the VM (with when NCS Expert wrote it), or why there is none. */
export type FaRead = { order: VehicleOrder; writtenAt: string | null } | { missing: string };

/** Read and parse fa.trc through the agent; never throws. */
export async function readVehicleOrder(client: Pick<AgentClient, "readLog"> | undefined): Promise<FaRead> {
  // fa.trc is NCS Expert's trace in the VM: on the native backend there is no agent to read it.
  if (!client) return { missing: "the native backend has no VM to read it from" };
  try {
    // The agent needs offset and length together (LogService.cs); fa.trc is a few hundred bytes.
    const r = await client.readLog({ path: FA_TRC_PATH, offset: 0, length: 4096 });
    if (!r.text.trim()) return { missing: "fa.trc is empty" };
    return { order: parseFaTrc(r.text), writtenAt: r.modifiedAt };
  } catch (e) {
    const err = toBridgeError(e);
    return { missing: `${err.code}: ${err.message}` };
  }
}

/** One line saying where the expectation comes from; `mapped` is how many options map to modules. */
export function orderLine(r: FaRead, mapped: number): string {
  if ("missing" in r) {
    return `no fa.trc (${r.missing}): load the car in NCS Expert first, then read again; only "always" modules are expected.`;
  }
  const { order } = r;
  const when = r.writtenAt ? storedTime(r.writtenAt) : "at an unknown time";
  const type = order.typeKey ? `, type ${order.typeKey}` : "";
  return `fa.trc from NCS Expert, written ${when}: ${order.chassis}${type}, ${order.options.length} option codes (${mapped} mapped).`;
}
