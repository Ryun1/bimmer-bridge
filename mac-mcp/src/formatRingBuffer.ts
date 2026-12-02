import type { JobResult } from "./agentClient.js";
import { fieldsInline, jobHeader, plural, storedTime, valueText, type ResultSet } from "./formatCommon.js";
import type { ViewContext } from "./historyStore.js";

/**
 * The view for CAS STATUS_ZVFH_RINGBUFFER (`21 0B`): the CAS's log of the last 32 central-locking,
 * window and Comfort Access user actions. CAS.PRG gives two results: ZVFH_RINGBUFFER, 64 bytes
 * "the last 32 user actions in coded form", and BUFFER_POINTER, one byte that "points at the next
 * entry to be written". No table in CAS.PRG decodes an entry and the entries carry no time, so the
 * view does not decode them: it lists them newest first and marks what changed since the last
 * stored read (historyStore.ts). That is enough to tell whether the CAS logged anything between
 * two reads (for example while the car slept and the remote was pressed).
 *
 * Whether BUFFER_POINTER counts entries or bytes is not stated. A value of 32 to 63 can only be a
 * byte offset; below 32 the view reads it as an entry count and says so.
 */

export const RING_JOB = "STATUS_ZVFH_RINGBUFFER";
const ENTRIES = 32;

export function isRingBufferResult(r: JobResult): boolean {
  if (r.job.toUpperCase() !== RING_JOB) return false;
  if (r.variant && !r.variant.toUpperCase().startsWith("CAS")) return false;
  if (r.jobStatus && r.jobStatus.toUpperCase() !== "OKAY") return false;
  return parse(r.sets) !== undefined;
}

interface Ring {
  entries: string[];
  /** The raw BUFFER_POINTER, when it is an integer. */
  pointer: number | undefined;
  /** The slot the next write goes to, when the pointer can be placed. */
  next: number | undefined;
  /** How the pointer was read. */
  pointerNote: string;
  keys: Set<string>;
  bytes: number;
}

const hex2 = (n: number): string => `0x${n.toString(16).toUpperCase().padStart(2, "0")}`;
const keyOf = (set: ResultSet, name: string): string | undefined => Object.keys(set).find((k) => k.toUpperCase() === name);

/**
 * `asBytes`: read the pointer as a byte offset even below 32, because the other read being
 * compared had one of 32 or more (two reads are always placed the same way).
 */
function parse(sets: ResultSet[], asBytes = false): Ring | undefined {
  for (const set of sets) {
    const bk = keyOf(set, "ZVFH_RINGBUFFER");
    if (bk === undefined) continue;
    const hex = set[bk];
    if (typeof hex !== "string" || !/^([0-9A-Fa-f]{2})+$/.test(hex) || hex.length % 4 !== 0) return undefined;
    const entries = (hex.toUpperCase().match(/.{4}/g) ?? []) as string[];
    const keys = new Set([bk]);
    const pk = keyOf(set, "BUFFER_POINTER");
    const p = pk !== undefined ? set[pk] : undefined;
    if (pk !== undefined) keys.add(pk);
    const pointer = typeof p === "number" && Number.isInteger(p) && p >= 0 ? p : undefined;
    let next: number | undefined;
    let pointerNote: string;
    const ph = pointer === undefined ? valueText(p, 20) : hex2(pointer);
    if (pointer === undefined) pointerNote = `BUFFER_POINTER ${pk === undefined ? "not returned" : ph}: entries in buffer order, newest not known`;
    else if (entries.length !== ENTRIES) pointerNote = `BUFFER_POINTER ${ph}: entries in buffer order (not the 32 the file describes, so the pointer is not placed)`;
    else if (asBytes && pointer < ENTRIES && pointer % 2 === 0) {
      next = pointer / 2;
      pointerNote = `BUFFER_POINTER ${ph}, read as a byte offset (the read it is compared with had 32 or more): next write at slot ${next}`;
    } else if (pointer < ENTRIES && !asBytes) {
      next = pointer;
      pointerNote = `BUFFER_POINTER ${ph}, read as an entry count: next write at slot ${pointer} (if it counts bytes, the order below is wrong; a value of 32 or more would show that)`;
    } else if (pointer < 2 * ENTRIES && pointer % 2 === 0) {
      next = pointer / 2;
      pointerNote = `BUFFER_POINTER ${ph}, a byte offset (32 or more): next write at slot ${next}`;
    } else pointerNote = `BUFFER_POINTER ${ph}: not a slot or an even byte offset, so entries are in buffer order and the newest is not known`;
    return { entries, pointer, next, pointerNote, keys, bytes: hex.length / 2 };
  }
  return undefined;
}

/** Slot numbers, newest first when the next write is known, else buffer order. */
function order(ring: Ring): number[] {
  const n = ring.entries.length;
  if (ring.next === undefined) return [...Array(n).keys()];
  return [...Array(n).keys()].map((i) => (ring.next! - 1 - i + 2 * n) % n);
}

export function formatRingBufferResult(r: JobResult, ctx: ViewContext = {}): string {
  let ring = parse(r.sets)!;
  let before = ctx.previous ? parse(ctx.previous.sets) : undefined;
  // One pointer of 32 or more shows it counts bytes: place both reads that way.
  if (before && [ring.pointer, before.pointer].some((p) => p !== undefined && p >= ENTRIES)) {
    ring = parse(r.sets, true)!;
    before = parse(ctx.previous!.sets, true);
  }
  const comparable = before !== undefined && before.entries.length === ring.entries.length;
  const changed = new Set<number>();
  if (comparable) ring.entries.forEach((e, i) => e !== before!.entries[i] && changed.add(i));

  const out = [jobHeader(r)];
  if (r.systemResults && Object.keys(r.systemResults).length) out.push(`System results: ${fieldsInline(r.systemResults)}`);
  out.push(
    `Lock, window and Comfort Access log (CAS ZV/FH/CA ring buffer): ${plural(ring.entries.length, "entry", "entries")} of 2 bytes${ring.bytes === 64 ? "" : ` (${ring.bytes} bytes, not the 64 the file describes)`}, as the module sent them. CAS.PRG has no table for the codes and the entries carry no time, so they are not decoded.`,
  );
  out.push(ring.pointerNote + ".");
  const slots = order(ring);
  const mark = comparable ? " (* changed since the read of " + storedTime(ctx.previous!.at) + ")" : "";
  out.push(`${ring.next === undefined ? "Buffer order" : "Newest first"}, slot:entry${mark}:`);
  for (let i = 0; i < slots.length; i += 16) {
    out.push("  " + slots.slice(i, i + 16).map((s) => `${s}:${ring.entries[s]}${changed.has(s) ? "*" : ""}`).join(" "));
  }

  if (ctx.previous) {
    const at = storedTime(ctx.previous.at);
    if (!before) out.push(`Not compared with the read of ${at}: that read has no ring buffer the view can place.`);
    else if (before.entries.length !== ring.entries.length) out.push(`Not compared with the read of ${at}: it had ${before.entries.length} entries, this one ${ring.entries.length}.`);
    else {
      const moved =
        ring.next !== undefined && before.next !== undefined && ring.pointer !== before.pointer
          ? `; the pointer moved ${plural((ring.next - before.next + ENTRIES) % ENTRIES, "slot")} (${hex2(before.pointer!)} → ${hex2(ring.pointer!)})`
          : ring.pointer !== before.pointer
            ? `; BUFFER_POINTER ${valueText(before.pointer, 20)} → ${valueText(ring.pointer, 20)}`
            : "";
      if (!changed.size && ring.pointer === before.pointer) {
        out.push(`No change since the read of ${at}: the same pointer and all ${ring.entries.length} entries the same, so the CAS logged no new action between the two reads.`);
      } else if (!changed.size) {
        out.push(`Since the read of ${at}: no entry changed${moved}. New actions may have written the same codes over the old ones.`);
      } else {
        const full = ring.pointer === before.pointer ? " The pointer is the same, so a full lap (32 or more actions) was logged." : "";
        out.push(`Since the read of ${at}: ${plural(changed.size, "slot")} changed (${[...changed].sort((a, b) => a - b).join(", ")})${moved}.${full}`);
      }
    }
  } else if (ctx.notCompared) out.push(`Not compared with an earlier read: ${ctx.notCompared}`);

  const left: string[] = [];
  r.sets.forEach((set) => {
    const keys = Object.keys(set).filter((k) => {
      if (ring.keys.has(k)) return false;
      const v = set[k];
      return !(k.toUpperCase() === "JOB_STATUS" && typeof v === "string" && v.toUpperCase() === "OKAY");
    });
    if (keys.length) left.push(fieldsInline(set, keys));
  });
  if (left.length) out.push(`other: ${left.join(" ")}`);
  return out.join("\n");
}
