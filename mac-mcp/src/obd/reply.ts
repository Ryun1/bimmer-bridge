/**
 * The ELM327 reply parser: turns everything the reader printed before its `>` prompt into frames
 * (OBD data, per source, checksum checked), text (AT/ST replies) or a status (`NO DATA`, `?`, …).
 * The pitfalls it handles are the transport spike's §5 "Tricky parts found"
 * (docs/history/spikes/2026-12-05-obd-reader-and-transport.md); each has a test in test/obd/reply.test.ts.
 */

export type Status =
  | "no_data"
  | "stopped"
  | "unknown_command"
  | "bus_init_error"
  | "unable_to_connect"
  | "bus_busy"
  | "bus_error"
  | "fb_error"
  | "data_error"
  | "buffer_full"
  | "can_error"
  | "low_voltage_reset"
  | "activity_alert"
  | "internal_error";

/** One module's answer: `source` is the K-line source address or the CAN id; `bytes` are the data after the header, checksum (K-line) or length byte (CAN) removed. */
export interface Frame {
  source: number;
  bytes: number[];
}

export type Reply =
  | { kind: "frames"; frames: Frame[]; searched: boolean }
  | { kind: "text"; lines: string[] }
  | { kind: "status"; status: Status; text: string; searched: boolean };

export type Protocol = "iso9141" | "kwp" | "can";

const STATUSES: readonly [RegExp, Status][] = [
  [/^NO DATA$/, "no_data"],
  [/^STOPPED$/, "stopped"],
  [/^\?$/, "unknown_command"],
  [/^BUS INIT:.*ERROR$/, "bus_init_error"],
  [/^UNABLE TO CONNECT$/, "unable_to_connect"],
  [/^BUS BUSY$/, "bus_busy"],
  [/^BUS ERROR$/, "bus_error"],
  [/^FB ERROR$/, "fb_error"],
  [/<?DATA ERROR>?$/, "data_error"],
  [/^BUFFER FULL$/, "buffer_full"],
  [/^CAN ERROR$/, "can_error"],
  [/^LV RESET$/, "low_voltage_reset"],
  [/^ACT ALERT$/, "activity_alert"],
  [/^ERR\d{2}$/, "internal_error"],
];

const SEARCHING = /^SEARCHING\.\.\.\s*/i;
const BUS_INIT_OK = /^BUS INIT:\s*\.*\s*OK\s*/i;
const HEX = /^[0-9A-F]+$/;

const compact = (s: string) => s.replace(/\s+/g, "").toUpperCase();

/**
 * Parses one reply. `sent` is the line that was written (it decides text versus frames, and its
 * echo is stripped); `raw` is everything the reader printed up to and excluding `>`; `protocol`
 * is from `ATDPN` (null before it is known: K-line frames are then recognised by their header).
 * A status anywhere in the reply wins. Lines that are neither a status nor a valid frame (bad
 * checksum, unknown header, stray text) are dropped from a frames reply.
 */
export function parseReply(sent: string, raw: string, protocol: Protocol | null): Reply {
  let lines = raw
    .replace(/\0/g, "")
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const sentKey = compact(sent);
  if (lines.length > 0 && compact(lines[0] ?? "") === sentKey) lines = lines.slice(1);

  let searched = false;
  const kept: string[] = [];
  for (let line of lines) {
    for (;;) {
      if (SEARCHING.test(line)) {
        searched = true;
        line = line.replace(SEARCHING, "");
      } else if (BUS_INIT_OK.test(line)) {
        line = line.replace(BUS_INIT_OK, "");
      } else break;
    }
    if (line !== "") kept.push(line);
  }

  for (const line of kept) {
    const upper = line.toUpperCase();
    for (const [re, status] of STATUSES) {
      if (re.test(upper)) return { kind: "status", status, text: line, searched };
    }
  }

  if (sentKey.startsWith("AT") || sentKey.startsWith("ST")) return { kind: "text", lines: kept };
  return { kind: "frames", frames: parseFrames(kept, protocol), searched };
}

function pairs(hex: string): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
  return out;
}

/** `48 6B <src> <data…> <cs>` (ISO 9141-2) or `8x F1 <src> <data…> <cs>` (ISO 14230-4), checksum = sum of the preceding bytes mod 256. */
function klineFrame(hex: string): Frame | null {
  if (hex.length % 2 !== 0) return null;
  const b = pairs(hex);
  if (b.length < 5) return null;
  const [h0 = 0, h1 = 0, src = 0] = b;
  const header = (h0 === 0x48 && h1 === 0x6b) || ((h0 & 0xc0) === 0x80 && h1 === 0xf1);
  if (!header) return null;
  const cs = b[b.length - 1];
  const sum = b.slice(0, -1).reduce((a, x) => a + x, 0) & 0xff;
  if (cs !== sum) return null;
  return { source: src, bytes: b.slice(3, -1) };
}

interface CanPending {
  frame: Frame;
  total: number;
}

function parseFrames(lines: string[], protocol: Protocol | null): Frame[] {
  const frames: Frame[] = [];
  const pending = new Map<number, CanPending>();
  const incomplete = new Set<Frame>();
  for (const line of lines) {
    const hex = compact(line);
    if (!HEX.test(hex)) continue;
    if (protocol !== "can") {
      const f = klineFrame(hex);
      if (f) {
        frames.push(f);
        continue;
      }
      if (protocol !== null) continue;
    }
    canLine(hex, frames, pending, incomplete);
  }
  for (const p of pending.values()) finishCan(p, incomplete);
  return frames.filter((f) => !incomplete.has(f));
}

/** A joined CAN message: cut to its announced length, or dropped if bytes are missing. */
function finishCan({ frame, total }: CanPending, incomplete: Set<Frame>): void {
  if (frame.bytes.length >= total) frame.bytes.length = total;
  else incomplete.add(frame);
}

/**
 * CAN 11-bit with headers on: `7E8 <PCI> <data…>`. Single frames (PCI 0L) keep L data bytes;
 * a first frame (PCI 1L LL) and its consecutive frames (PCI 2n) are joined per source. Minimal:
 * this car is K-line.
 */
function canLine(hex: string, frames: Frame[], pending: Map<number, CanPending>, incomplete: Set<Frame>): void {
  if (hex.length < 5 || hex.length % 2 !== 1) return;
  const source = parseInt(hex.slice(0, 3), 16);
  const b = pairs(hex.slice(3));
  const pci = b[0] ?? 0;
  switch (pci >> 4) {
    case 0: {
      const len = pci & 0x0f;
      if (len === 0 || b.length < 1 + len) return;
      frames.push({ source, bytes: b.slice(1, 1 + len) });
      return;
    }
    case 1: {
      const prev = pending.get(source);
      if (prev) finishCan(prev, incomplete);
      const total = ((pci & 0x0f) << 8) | (b[1] ?? 0);
      const frame = { source, bytes: b.slice(2) };
      frames.push(frame);
      pending.set(source, { frame, total });
      return;
    }
    case 2: {
      const p = pending.get(source);
      if (p) p.frame.bytes.push(...b.slice(1));
      return;
    }
    default:
      return;
  }
}
