import type { PidDef } from "./pids.js";
import { answers, preferEngine, type Answer, type Frame, type Protocol, type Reply } from "./reply.js";

/**
 * Decoders for the parsed frames: the supported-PID bitmap, DTCs, the VIN, the `ATRV` voltage and
 * the `ATDPN` protocol. Pitfalls: the transport spike's §5 #6, #7, #11, #13.
 */

/** A PID's value from one module's answer, to three decimals. */
export function pidValue(def: PidDef, a: Answer): number {
  return Math.round(def.decode(a.data.slice(0, def.bytes)) * 1000) / 1000;
}

/** A service-01 PID's value and the module it is from (the engine's when it answered, else the first), or why there is none. */
export function currentValue(def: PidDef, reply: Reply): { value: number; source: number } | { status: string } {
  if (reply.kind === "status") return { status: reply.status };
  if (reply.kind === "frames" && reply.frames.length === 0) return { status: "no_data" };
  const a = preferEngine(answers(reply, { service: 0x01, pid: def.pid }), def.bytes);
  return a === undefined ? { status: "mismatch" } : { value: pidValue(def, a), source: a.source };
}

/** PIDs set in a `41 <base>` bitmap: bit 7 of the first byte is `base + 1`. */
export function supportedPids(base: number, bytes: number[]): number[] {
  const out: number[] = [];
  bytes.forEach((byte, i) => {
    for (let bit = 0; bit < 8; bit++) if (byte & (0x80 >> bit)) out.push(base + i * 8 + bit + 1);
  });
  return out;
}

const DTC_LETTERS = ["P", "C", "B", "U"] as const;
const hex = (n: number, width: number) => n.toString(16).toUpperCase().padStart(width, "0");

function dtc(hi: number, lo: number): string {
  return `${DTC_LETTERS[hi >> 6]}${(hi >> 4) & 0x03}${hex(hi & 0x0f, 1)}${hex(lo, 2)}`;
}

/** Positive replies to services 03 (stored), 07 (pending) and 0A (permanent). */
const DTC_REPLIES = new Set([0x43, 0x47, 0x4a]);

/**
 * DTCs per source, in the order sources first answered. K-line: `43` then two bytes per code,
 * three per frame, padded with `00 00`. CAN: `43`, a count byte, then the codes. `0000` is skipped
 * either way. Negative replies and other frames are ignored; a source that answered with no codes
 * is listed with an empty list.
 */
export function decodeDtcs(frames: Frame[], protocol: Protocol): { source: number; codes: string[] }[] {
  const bySource = new Map<number, string[]>();
  for (const f of frames) {
    if (!DTC_REPLIES.has(f.bytes[0] ?? -1)) continue;
    const codes = bySource.get(f.source) ?? [];
    bySource.set(f.source, codes);
    let data = f.bytes.slice(1);
    if (protocol === "can") data = data.slice(1, 1 + 2 * (f.bytes[1] ?? 0));
    for (let i = 0; i + 1 < data.length; i += 2) {
      const hi = data[i] ?? 0;
      const lo = data[i + 1] ?? 0;
      if (hi === 0 && lo === 0) continue;
      const code = dtc(hi, lo);
      if (!codes.includes(code)) codes.push(code);
    }
  }
  return [...bySource].map(([source, codes]) => ({ source, codes }));
}

const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;

/**
 * The VIN from `49 02 <seq> <data…>` frames: per source, sorted by sequence number, `00` padding
 * dropped. K-line sends five frames of four bytes (the first padded with three `00`), CAN one
 * joined frame. The first source that gives 17 valid VIN characters wins; otherwise null.
 */
export function decodeVin(frames: Frame[]): string | null {
  const bySource = new Map<number, { seq: number; data: number[] }[]>();
  for (const f of frames) {
    if (f.bytes[0] !== 0x49 || f.bytes[1] !== 0x02 || f.bytes.length < 3) continue;
    const parts = bySource.get(f.source) ?? [];
    bySource.set(f.source, parts);
    parts.push({ seq: f.bytes[2] ?? 0, data: f.bytes.slice(3) });
  }
  for (const parts of bySource.values()) {
    parts.sort((a, b) => a.seq - b.seq);
    const text = String.fromCharCode(...parts.flatMap((p) => p.data).filter((b) => b !== 0));
    if (VIN.test(text)) return text;
  }
  return null;
}

/** `ATRV`'s `12.6V`, `12.6 V` or `12,6V` as a number; anything else is null. */
export function parseVolts(text: string): number | null {
  const m = /^\s*(\d{1,2})[.,](\d{1,3})\s*V\s*$/i.exec(text);
  if (!m) return null;
  return Number(`${m[1]}.${m[2]}`);
}

/** `ATDPN`'s protocol number (`A` = chosen by search): 3 is ISO 9141-2, 4–5 KWP, 6–9 CAN; others null. */
export function protocolFromDpn(dpn: string): Protocol | null {
  const m = /^A?([0-9A-C])$/.exec(dpn.trim().toUpperCase());
  switch (m?.[1]) {
    case "3":
      return "iso9141";
    case "4":
    case "5":
      return "kwp";
    case "6":
    case "7":
    case "8":
    case "9":
      return "can";
    default:
      return null;
  }
}
