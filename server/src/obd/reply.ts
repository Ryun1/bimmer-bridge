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

/**
 * The engine module's (DME's) K-line address on the E61 this was built on: its replies carry source
 * `12`, the gearbox module's `18`, and the gearbox answers first (at the car, 2026-12-20:
 * docs/history/results/2026-12-20-obd-first-run.md).
 */
export const ENGINE_MODULE = 0x12;

/** One module's answer to a request: the data bytes after the service, the PID and any frame number. */
export interface Answer {
  source: number;
  data: number[];
}

/** Every positive answer in `reply` to `service` `pid` (and `frame`, for service 02), with the module it came from, in the order they came. */
export function answers(reply: Reply, q: { service: number; pid: number; frame?: number }): Answer[] {
  if (reply.kind !== "frames") return [];
  const head = [0x40 + q.service, q.pid, ...(q.frame === undefined ? [] : [q.frame])];
  return reply.frames.filter((f) => head.every((b, i) => f.bytes[i] === b)).map((f) => ({ source: f.source, data: f.bytes.slice(head.length) }));
}

/** The engine's answer when it gave one of at least `bytes` data bytes, else the first module's that did. */
export function preferEngine(list: Answer[], bytes: number): Answer | undefined {
  const whole = list.filter((a) => a.data.length >= bytes);
  return whole.find((a) => a.source === ENGINE_MODULE) ?? whole[0];
}

/** A module's address as the tools and the session file give it: `12`, or a CAN id's three digits. */
export function sourceHex(source: number): string {
  return source.toString(16).toUpperCase().padStart(source > 0xff ? 3 : 2, "0");
}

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

/** Whether `raw` starts with the line that was sent: the reader's echo is on. */
export function echoes(sent: string, raw: string): boolean {
  return compact(raw.split(/[\r\n\0]+/).find((l) => l.trim() !== "") ?? "") === compact(sent);
}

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

/** Whether a line of `raw` is hex data as long as the shortest K-line frame (five bytes): longer than any request's echo or an `AT` line's answer. */
export function holdsData(raw: string): boolean {
  return raw.split(/[\r\n]+/).some((l) => /^[0-9A-F]{10,}$/.test(compact(l.replace(/\0/g, "").trim().replace(SEARCHING, "").replace(BUS_INIT_OK, ""))));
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
