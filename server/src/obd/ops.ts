import { BridgeError, cleanText } from "../errors.js";
import { currentValue, decodeDtcs, decodeVin, pidValue, supportedPids } from "./decode.js";
import { PIDS, pidByKey, type PidDef } from "./pids.js";
import { buildRequest, type ObdPolicy, type ObdRequest } from "./policy.js";
import { lineRefused } from "./port.js";
import { answers, preferEngine, sourceHex, type Reply } from "./reply.js";
import { UnsentError, type ElmInfo, type ElmSession } from "./session.js";

/**
 * The recorder's one-shot reads (`read`, `dtcs`, `health`) as functions over an open session: whose
 * session it is, a log's or one opened for the read, is readerOwner.ts's to say. Every line is built
 * from numbers.
 */

export const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
/** The freeze-frame PIDs `dtcs` asks for after the DTC that stored the frame. */
const FREEZE_KEYS = ["fuel_status", "load", "coolant", "stft_b1", "ltft_b1", "stft_b2", "ltft_b2", "map", "rpm", "speed", "timing", "iat", "maf", "throttle"];

/** A PID by its key or its hex; anything else is `invalid_arguments`. */
export function pidDef(keyOrHex: string): PidDef {
  const def = pidByKey(keyOrHex);
  if (!def) throw new BridgeError("invalid_arguments", `Unknown OBD PID "${cleanText(keyOrHex, 20)}": use a key from the PID table (rpm, coolant, …) or its hex.`);
  return def;
}

/** Builds a line from numbers; a refusal is `[obd_line_refused]` with its rule, nothing sent. */
export function line(policy: ObdPolicy, r: ObdRequest): string {
  const built = buildRequest(policy, r);
  if ("refused" in built) throw lineRefused(describe(r), built.refused);
  return built.line;
}

function describe(r: ObdRequest): string {
  const s = Number.isInteger(r.service) && r.service >= 0 && r.service <= 0xff ? hex2(r.service) : "??";
  return `service ${s}${r.pid === undefined ? "" : ` PID ${Number.isInteger(r.pid) ? hex2(r.pid) : "??"}`}`;
}

/** `ATRV` at the start of an op (design §5.9): the port voltage, or null when the reader gave none in time. */
async function opVolts(s: ElmSession): Promise<number | null> {
  try {
    return await s.volts();
  } catch (e) {
    if (e instanceof BridgeError && e.code === "obd_timeout") return null;
    throw e;
  }
}

/** A PID to read and its line. */
export interface PidLine {
  def: PidDef;
  line: string;
}

/** Every line is built (and judged) before anything is sent: a refusal sends nothing. */
export function pidLines(policy: ObdPolicy, keys: string[], service: number): PidLine[] {
  return keys.map(pidDef).map((def) => ({ def, line: line(policy, { service, pid: def.pid }) }));
}

/** The port voltage, then one reading of each PID; one with no answer has a `status` in place of its value. */
export async function readPids(s: ElmSession, lines: PidLine[]): Promise<unknown> {
  const volts = await opVolts(s);
  const values = [];
  for (const r of lines) {
    let v: { value: number } | { status: string };
    try {
      v = currentValue(r.def, await s.send(r.line));
    } catch (e) {
      if (e instanceof BridgeError && e.code === "obd_timeout") v = { status: e instanceof UnsentError ? "reader_busy" : "timeout" };
      else throw e;
    }
    values.push({
      pid: hex2(r.def.pid),
      key: r.def.key,
      name: r.def.name,
      unit: r.def.unit,
      value: "value" in v ? v.value : null,
      ...("status" in v ? { status: v.status } : {}),
    });
  }
  return { volts, values };
}

/** The warning lamp and code count per module, the stored and pending codes, and the freeze frame with the module that holds it. */
export async function readDtcs(p: ObdPolicy, s: ElmSession, info: ElmInfo): Promise<unknown> {
  const protocol = info.protocol ?? "kwp";
  const frames = async (l: string) => {
    const r = await s.send(l);
    return r.kind === "frames" ? r.frames : [];
  };
  const perSource = (list: { source: number; codes: string[] }[]) => list.map((x) => ({ source: sourceHex(x.source), codes: x.codes }));

  const volts = await opVolts(s);
  const milDef = pidDef("dtc_count");
  const mil = await s.send(line(p, { service: 0x01, pid: milDef.pid }));
  // Bit 7 of the first byte is the module's MIL, the rest its stored-code count.
  const modules = answers(mil, { service: 0x01, pid: milDef.pid }).flatMap(({ source, data: [a] }) =>
    a === undefined ? [] : [{ source: sourceHex(source), mil: (a & 0x80) !== 0, count: a & 0x7f }],
  );
  const stored = perSource(decodeDtcs(await frames(line(p, { service: 0x03 })), protocol));
  const pending = perSource(decodeDtcs(await frames(line(p, { service: 0x07 })), protocol));

  // The freeze frame: PID 02 is the DTC that stored it; 0000 means that module has none.
  const ffReply = await s.send(line(p, { service: 0x02, pid: 0x02, frame: 0x00 }));
  const holders = answers(ffReply, { service: 0x02, pid: 0x02, frame: 0x00 }).filter(({ data: [hi, lo] }) => (hi ?? 0) !== 0 || (lo ?? 0) !== 0);
  const ff = preferEngine(holders, 2);
  let dtc: string | null = null;
  const values: { pid: string; key: string; name: string; unit: string; value: number | null; status?: string }[] = [];
  let incomplete = false;
  if (ff) {
    dtc = decodeDtcs([{ source: ff.source, bytes: [0x43, ...ff.data.slice(0, 2)] }], "kwp")[0]?.codes[0] ?? null;
    for (const key of FREEZE_KEYS) {
      const def = pidDef(key);
      let reply: Reply;
      try {
        reply = await s.send(line(p, { service: 0x02, pid: def.pid, frame: 0x00 }));
      } catch (e) {
        // A reader that stopped answering is not asked the other PIDs: each would wait a timeout, and the call would outlast the client.
        if (e instanceof BridgeError && e.code === "obd_timeout") {
          incomplete = true;
          break;
        }
        throw e;
      }
      // Only that module's: another's value is not from the moment this code was stored.
      const a = answers(reply, { service: 0x02, pid: def.pid, frame: 0x00 }).find((x) => x.source === ff.source && x.data.length >= def.bytes);
      if (a) values.push({ pid: hex2(def.pid), key: def.key, name: def.name, unit: def.unit, value: pidValue(def, a) });
    }
  }
  return {
    volts,
    mil: modules.length === 0 ? null : modules.some((m) => m.mil),
    count: modules.length === 0 ? null : modules.reduce((n, m) => n + m.count, 0),
    modules,
    stored,
    pending,
    freezeFrame: { dtc, ...(ff ? { source: sourceHex(ff.source) } : {}), values, ...(incomplete ? { incomplete: true } : {}) },
  };
}

/** What the reader says of itself, the voltage, the modules that answer, the supported PIDs and the VIN. */
export async function readHealth(p: ObdPolicy, s: ElmSession, info: ElmInfo): Promise<object> {
  const volts = await s.volts();
  const sources = new Set<number>();
  const supported = new Set<number>();
  // 0100, then 0120, 0140, … while the last PID of a bitmap says the next one is there.
  for (let base = 0x00; base <= 0x40; base += 0x20) {
    const r = await s.send(line(p, { service: 0x01, pid: base }));
    if (r.kind !== "frames") break;
    let next = false;
    for (const f of r.frames) {
      if (f.bytes[0] !== 0x41 || f.bytes[1] !== base || f.bytes.length < 6) continue;
      sources.add(f.source);
      for (const pid of supportedPids(base, f.bytes.slice(2, 6))) {
        if (pid === base + 0x20) next = true;
        else supported.add(pid);
      }
    }
    if (!next) break;
  }
  let vin: string | null = null;
  try {
    const r = await s.send(line(p, { service: 0x09, pid: 0x02 }));
    vin = r.kind === "frames" ? decodeVin(r.frames) : null;
  } catch (e) {
    if (!(e instanceof BridgeError && e.code === "obd_timeout")) throw e;
  }
  return {
    elm: info.elm,
    protocol: info.protocol,
    dpn: info.dpn,
    volts,
    sources: [...sources].map(sourceHex),
    supported: [...supported]
      .sort((x, y) => x - y)
      .map((pid) => {
        const def = PIDS.find((d) => d.pid === pid);
        return { pid: hex2(pid), key: def?.key ?? null, name: def?.name ?? null };
      }),
    vin,
  };
}
