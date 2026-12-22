import type { JobResult } from "./apiTypes.js";
import { mileageText, offsetFor } from "./mileage.js";
import { cleanName, fieldsInline, jobHeader, plural, storedTime, valueText, type ResultSet } from "./formatCommon.js";
import type { ViewContext } from "./historyStore.js";
import { anchorHead, dateBlock1, dateBlock3, upperText, whenText, type Dating, type DatedRow } from "./wakeDating.js";
import { outNote } from "./carLogViews.js";

/**
 * The wake-up view for KGM_60's history blocks (STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1/2/3;
 * docs/history/specs/2026-11-30-drain-read-feedback.md, A2). The result names were decoded from
 * KGM_60.prg; no raw car result has been seen, so the parser takes a record number from the name's
 * suffix (padded or not), or one set per record when the record's main field has no suffix, and
 * every field it cannot place goes on an `other:` line: nothing is dropped.
 */

export type Block = 1 | 2 | 3;

const JOBS: Record<string, Block> = {
  STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1: 1,
  STATUS_HISTORIENSPEICHER_LESEN_BLOCK_2: 2,
  STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3: 3,
};
const KEY_PREFIXES = ["STAT_WECKER_CAN_ID", "STAT_VERURSACHER", "STAT_ANZAHL_FAHRTEN_WECKER"];

/**
 * A KGM_60 history block: the job name, status OKAY (or none) and one of the key names. When the
 * agent reports the variant that answered, it must be KGM_60 (another SGBD's job of the same name
 * is not this layout); a result without a variant qualifies by the job name.
 */
export function isHistoryResult(r: JobResult): boolean {
  if (!JOBS[r.job.toUpperCase()]) return false;
  if (r.variant && r.variant.toUpperCase() !== "KGM_60") return false;
  if (r.jobStatus && r.jobStatus.toUpperCase() !== "OKAY") return false;
  return r.sets.some((s) => Object.keys(s).some((k) => KEY_PREFIXES.some((p) => k.toUpperCase().startsWith(p))));
}

// ---------------------------------------------------------------------------
// Parsing: result names → records
// ---------------------------------------------------------------------------

/** `re` is the name after `STAT_` and before the record suffix; `sender`: block 3's per-module fields (`_xx_i`). */
interface Spec {
  role: string;
  re: string;
  sender?: boolean;
}

const SPECS: Record<Block, Spec[]> = {
  1: [
    { role: "id", re: "VERURSACHER" },
    { role: "idHex", re: "VERURSACHER_HEX" },
    { role: "rel", re: "RELATIVZEIT(?:_WERT)?" },
    { role: "relUnit", re: "RELATIVZEIT_EINH" },
    { role: "km", re: "KM_STAND(?:_WERT)?" },
    { role: "kmUnit", re: "KM_STAND_EINH" },
  ],
  2: [
    { role: "id", re: "ANZAHL_FAHRTEN_WECKER" },
    { role: "km", re: "GESAMTE_KM(?:_WERT)?" },
    { role: "kmUnit", re: "GESAMTE_KM_EINH" },
    { role: "t0", re: "ANZAHL_FAHRTEN_0_5_KM" },
    { role: "t5", re: "ANZAHL_FAHRTEN_5_20_KM" },
    { role: "t20", re: "ANZAHL_FAHRTEN_20_100_KM" },
    { role: "t100", re: "ANZAHL_FAHRTEN_UEBER_100_KM" },
    { role: "rel", re: "RELATIVZEIT_BEGINN(?:_WERT)?" },
    { role: "relUnit", re: "RELATIVZEIT(?:_BEGINN)?_EINH" },
  ],
  3: [
    { role: "id", re: "WECKER_CAN_ID" },
    { role: "idHex", re: "WECKER_CAN_ID_HEX" },
    { role: "count", re: "WECKER_SG_ANZAHL" },
    { role: "sgId", re: "WECKER_SG_ID", sender: true },
    { role: "sgHex", re: "WECKER_SG_ID_HEX", sender: true },
    { role: "sgName", re: "WECKER_SG_NAME", sender: true },
    { role: "rel", re: "RELATIVZEIT_BEGINN(?:_WERT)?" },
    // The car's block 3 has one unnumbered STAT_RELATIVZEIT_EINH for all records.
    { role: "relUnit", re: "RELATIVZEIT(?:_BEGINN)?_EINH" },
    { role: "km", re: "KM_STAND(?:_WERT)?" },
    { role: "kmUnit", re: "KM_STAND_EINH" },
  ],
};

const COMPILED: Record<Block, { spec: Spec; re: RegExp }[]> = {
  1: SPECS[1].map((spec) => ({ spec, re: new RegExp(`^STAT_(?:${spec.re})((?:_\\d+){0,2})$`) })),
  2: SPECS[2].map((spec) => ({ spec, re: new RegExp(`^STAT_(?:${spec.re})((?:_\\d+){0,2})$`) })),
  3: SPECS[3].map((spec) => ({ spec, re: new RegExp(`^STAT_(?:${spec.re})((?:_\\d+){0,2})$`) })),
};

export interface Entry {
  key: string;
  value: unknown;
  /** The result set index. */
  from: number;
  used: boolean;
}

export type Fields = Map<string, Entry>;

export interface Rec {
  /** Sort order: suffix records by number, then one-set records by set index, then unnumbered fields. */
  order: [number, number];
  /** The record number as the SGBD names it, the running number of a one-set record, or `–`. */
  label: string;
  /** The unnumbered fields beside numbered records in one set (at the car: an all-0 template). */
  unnumbered: boolean;
  f: Fields;
  senders: Map<number, Fields>;
  /** Unnumbered units in the set of numbered records, shared by them (STAT_RELATIVZEIT_EINH at the car). */
  units: Fields;
}

interface Parsed {
  entries: Entry[];
  recs: Rec[];
}

function parse(r: JobResult, block: Block): Parsed {
  const entries: Entry[] = [];
  const recs = new Map<string, Rec>();
  r.sets.forEach((set, from) => {
    const matches: { e: Entry; spec: Spec; nums: number[] }[] = [];
    for (const [key, value] of Object.entries(set)) {
      const e: Entry = { key, value, from, used: false };
      entries.push(e);
      const up = key.toUpperCase();
      for (const { spec, re } of COMPILED[block]) {
        const m = re.exec(up);
        if (m) {
          matches.push({ e, spec, nums: m[1]!.split("_").filter(Boolean).map(Number) });
          break;
        }
      }
    }
    // One set per record when the record's main field (or its hex twin) has no suffix and none
    // has one; at the car, numbered fields sit beside an unnumbered all-0 copy in one set.
    const isId = (m: { spec: Spec }): boolean => m.spec.role === "id" || m.spec.role === "idHex";
    const setMode = matches.some((m) => isId(m) && m.nums.length === 0) && !matches.some((m) => isId(m) && m.nums.length > 0);
    const units: Fields = new Map();
    for (const { e, spec, nums } of matches) {
      let recNo: number | undefined;
      let sender = 0;
      let unnumbered = false;
      if (setMode) {
        if (nums.length === 0) sender = 0;
        else if (spec.sender && nums.length === 1) sender = nums[0]!;
        else continue;
      } else if (nums.length === 0) {
        if (spec.role.endsWith("Unit")) {
          if (!units.has(spec.role)) units.set(spec.role, e);
          continue;
        }
        unnumbered = true;
      } else {
        if (!spec.sender && nums.length > 1) continue;
        recNo = nums[0]!;
        sender = nums[1] ?? 0;
      }
      const id = unnumbered ? `u${from}` : recNo === undefined ? `s${from}` : `n${recNo}`;
      let rec = recs.get(id);
      if (!rec) {
        const order: [number, number] = unnumbered ? [2, from] : recNo === undefined ? [1, from] : [0, recNo];
        rec = { order, label: unnumbered ? "–" : "", unnumbered, f: new Map(), senders: new Map(), units };
        recs.set(id, rec);
      }
      let fields = rec.f;
      if (spec.sender) {
        fields = rec.senders.get(sender) ?? new Map();
        rec.senders.set(sender, fields);
      }
      // A second field for the same slot is not placed (other:).
      if (!fields.has(spec.role)) fields.set(spec.role, e);
    }
  });
  const sorted = [...recs.values()].sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1]);
  let running = 0;
  for (const rec of sorted) if (!rec.unnumbered) rec.label = rec.order[0] === 0 ? String(rec.order[1]) : String(++running);
  return { entries, recs: sorted };
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/** A whole number from a number, a decimal string, or (`hex`, or a `0x` prefix) a hex string. */
function num(v: unknown, hex = false): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t.slice(2), 16);
  if (hex && /^[0-9a-f]+h?$/i.test(t)) return parseInt(t.replace(/h$/i, ""), 16);
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return undefined;
}

function zeroish(e: Entry | undefined, hex = false): boolean {
  if (!e) return true;
  if (typeof e.value === "string" && e.value.trim() === "") return true;
  return num(e.value, hex) === 0;
}

function hexText(n: number, width: number): string {
  return `0x${n.toString(16).toUpperCase().padStart(width, "0")}`;
}

/** The number of an id and its hex twin: the number field, else the hex text. */
function idNumber(f: Fields, intRole: string, hexRole: string): number | undefined {
  return num(f.get(intRole)?.value) ?? num(f.get(hexRole)?.value, true);
}

/** An id as `0x..`, marking the fields shown; a hex twin that disagrees is left for other:. */
function idCell(f: Fields, intRole: string, hexRole: string, width: number): string {
  const n = f.get(intRole);
  const h = f.get(hexRole);
  if (n) {
    n.used = true;
    const v = num(n.value);
    if (h && v !== undefined && num(h.value, true) === v) h.used = true;
    return v !== undefined && Number.isInteger(v) && v >= 0 ? hexText(v, width) : valueText(n.value, 40);
  }
  if (h) {
    h.used = true;
    const v = num(h.value, true);
    return v !== undefined ? hexText(v, width) : valueText(h.value, 40);
  }
  return "–";
}

const SECONDS = new Set(["s", "sec", "sek", "sekunden", "seconds"]);

/** The record's own unit, else the one its set shares. */
function unitText(rec: Rec, role: string): string {
  const u = rec.f.get(role) ?? rec.units.get(role);
  if (!u) return "";
  u.used = true;
  return valueText(u.value, 20).trim();
}

function kmCell(rec: Rec, fmt: (km: number) => string): string {
  const e = rec.f.get("km");
  const unit = unitText(rec, "kmUnit");
  if (!e) return "–";
  e.used = true;
  if (typeof e.value === "number" && Number.isFinite(e.value) && (unit === "" || unit.toLowerCase() === "km")) return fmt(e.value);
  return unit ? `${valueText(e.value, 40)} ${unit}` : valueText(e.value, 40);
}

function relCell(rec: Rec): string {
  const e = rec.f.get("rel");
  const unit = unitText(rec, "relUnit");
  if (!e) return "–";
  e.used = true;
  return unit && !SECONDS.has(unit.toLowerCase()) ? `${valueText(e.value, 40)} ${unit}` : valueText(e.value, 40);
}

function plainCell(f: Fields, role: string): string {
  const e = f.get(role);
  if (!e) return "–";
  e.used = true;
  return valueText(e.value, 40);
}

function markAll(rec: Rec): void {
  for (const e of rec.f.values()) e.used = true;
  for (const s of rec.senders.values()) for (const e of s.values()) e.used = true;
}

const COUNTS = ["id", "t0", "t5", "t20", "t100"];

/**
 * Why a record is an unused slot, or undefined when it is data. The ruling: CAN id / address, km and
 * rel. time all 0. Block 2 has no id: km and rel. time 0 and every count 0, or every count 255 (the
 * car's slot 3, 2026-11-23); any other mix is printed.
 */
function emptyReason(rec: Rec, block: Block): string | undefined {
  const f = rec.f;
  if (block !== 2) {
    const roles = ["id", "idHex", "km", "rel"];
    if (!roles.some((r) => f.has(r))) return undefined;
    return roles.every((r) => zeroish(f.get(r), r === "idHex")) ? EMPTY_FIELDS[block] : undefined;
  }
  if (!f.has("km") && !f.has("rel")) return undefined;
  if (!zeroish(f.get("km")) || !zeroish(f.get("rel"))) return undefined;
  const counts = COUNTS.flatMap((r) => (f.has(r) ? [num(f.get(r)!.value)] : []));
  if (!counts.length) return undefined;
  if (counts.every((n) => n === 0)) return "km and rel. time 0, counts all 0";
  if (counts.every((n) => n === 255)) return "km and rel. time 0, counts all 255";
  return undefined;
}

const isEmpty = (rec: Rec, block: Block): boolean => emptyReason(rec, block) !== undefined;

/** The comparison tuple (rel. time, CAN id / address / wake-ups, km). */
export function rowKey(rec: Rec): string {
  const raw = (role: string): string => {
    const e = rec.f.get(role);
    return e ? JSON.stringify(num(e.value) ?? e.value) : "";
  };
  const id = idNumber(rec.f, "id", "idHex");
  return `${raw("rel")}|${id ?? raw("id")}|${raw("km")}`;
}

/** KGM block 3 holds 26 wake-up rows; when it is full, a new row pushes the oldest out. */
export const BLOCK3_CAPACITY = 26;

/** A record's rel. time (the cluster's seconds counter); a placeholder (0xFF…) or none is undefined. */
export const relOf = (rec: Rec): number | undefined => {
  const v = num(rec.f.get("rel")?.value);
  return v !== undefined && !PLACEHOLDERS.has(v) ? v : undefined;
};

/** A record's km as the module stores it (no offset applied), or undefined. */
export const kmOf = (rec: Rec): number | undefined => num(rec.f.get("km")?.value);

/** `<module> <km> km rel <s> s`; a placeholder or missing rel. time is left out. */
function rowText(rec: Rec): string {
  const km = num(rec.f.get("km")?.value);
  const rel = relOf(rec);
  return [moduleGroup(rec), km !== undefined ? `${km} km` : "", rel !== undefined ? `rel ${rel} s` : ""].filter(Boolean).join(" ");
}

/** A row that holds data: not an unused slot and with a real (not placeholder) rel. time. */
const used = (rec: Rec): boolean => !isEmpty(rec, 3) && relOf(rec) !== undefined;

/**
 * Block 3 is a rolling buffer of `capacity` rows. Over the used rows of both reads (unused slots
 * and placeholder rel. times left out): any earlier row absent from the later read is gone, which
 * means the buffer wrapped and rows written and pushed out in between are lost too. With none gone,
 * a full later read in which every row is new says the earlier read had no used row to compare.
 * Rows are in slot order, slot 1 the newest (km falls with the slot number), so gone rows are
 * listed from the highest slot.
 */
export function wrapLines(prev: Rec[], cur: Rec[], capacity: number): string[] {
  const before = prev.filter(used);
  const now = cur.filter(used);
  const nowKeys = new Set(now.map(rowKey));
  const gone = before.filter((r) => !nowKeys.has(rowKey(r)));
  // A later read with no used row says nothing about a wrap.
  if (gone.length && now.length) {
    const oldest = [...gone].reverse().map(rowText).join(", ");
    return [`buffer wrapped since the earlier read: ${gone.length} of its rows are gone (oldest first: ${oldest}); rows written and pushed out in between are lost too`];
  }
  const beforeKeys = new Set(before.map(rowKey));
  if (now.length >= capacity && now.every((r) => !beforeKeys.has(rowKey(r)))) {
    return ["every row is new: the buffer wrapped at least once; how many rows were lost is unknown"];
  }
  return [];
}

/** Hours of cluster time between the newest earlier row (highest rel. time) and `rec`, when later. */
function hoursAfterNewest(prev: Rec[], rec: Rec): number | undefined {
  const rel = relOf(rec);
  const rels = prev.map(relOf).filter((v): v is number => v !== undefined);
  if (rel === undefined || !rels.length) return undefined;
  const d = rel - Math.max(...rels);
  return d > 0 ? d / 3600 : undefined;
}

/** Block 3's senders of a record: shown ones, and the unused slots (id 0 and no name, or past SG_ANZAHL with id 0). */
function senderSlots(rec: Rec): { shown: Fields[]; unused: Fields[] } {
  const count = num(rec.f.get("count")?.value);
  const slots = [...rec.senders.entries()].sort((a, b) => a[0] - b[0]).map(([, s]) => s);
  const shown: Fields[] = [];
  const unused: Fields[] = [];
  slots.forEach((s, i) => {
    const idZero = zeroish(s.get("sgId")) && zeroish(s.get("sgHex"), true);
    const noName = zeroish(s.get("sgName"));
    if (idZero && (noName || (count !== undefined && i >= count))) unused.push(s);
    else shown.push(s);
  });
  return { shown, unused };
}

/** The module names of block 3's shown senders, cleaned, in slot order. */
function senderNames(shown: Fields[]): string[] {
  return shown.map((s) => {
    const n = s.get("sgName");
    return n ? cleanName(valueText(n.value, 40).trim()) : "?";
  });
}

/** A block 3 record's module(s) as the view's "Wake-ups by module" line groups them. */
export function moduleGroup(rec: Rec): string {
  const names = senderNames(senderSlots(rec).shown);
  return names.length ? names.join(" / ") : "(no module named)";
}

/** A block 1 record's causing address (STAT_VERURSACHER, or its hex twin). */
export function causerAddress(rec: Rec): number | undefined {
  return idNumber(rec.f, "id", "idHex");
}

/**
 * A history block's records that hold data (unused slots left out), the block taken from the job
 * name as the view takes it.
 */
export function parseBlock(r: JobResult): { block: Block; records: Rec[] } {
  const block = JOBS[r.job.toUpperCase()] ?? 3;
  return { block, records: parse(r, block).recs.filter((x) => !isEmpty(x, block)) };
}

/** Diagnostic address → module name, from block 3's SG_ID / SG_NAME pairs in a batch. */
export function addressNames(batch: JobResult[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const r of batch) {
    if (JOBS[r.job.toUpperCase()] !== 3 || !isHistoryResult(r)) continue;
    for (const rec of parse(r, 3).recs) {
      if (isEmpty(rec, 3)) continue;
      for (const s of senderSlots(rec).shown) {
        const id = idNumber(s, "sgId", "sgHex");
        const name = s.get("sgName");
        const text = name ? valueText(name.value, 40).trim() : "";
        if (id !== undefined && text && !out.has(id)) out.set(id, text);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

const HEADERS: Record<Block, string[]> = {
  1: ["#", "Caused by (address)", "km", "Rel. time (s)"],
  2: ["#", "Wake-ups", "Total km", "Trips 0–5 km", "5–20 km", "20–100 km", "over 100 km", "Rel. time at start (s)"],
  3: ["#", "Module(s)", "Diag id", "CAN id", "km (dash, 8 km steps)", "Rel. time (s)"],
};
const EMPTY_FIELDS: Record<1 | 3, string> = {
  1: "address, km and rel. time all 0",
  3: "CAN id, km and rel. time all 0",
};
const PLACEHOLDERS = new Set([0xff, 0xffff, 0xffffff, 0xffffffff]);
const REL_TIME_NOTE = "Rel. time: the instrument cluster's seconds counter; the SGBD does not say what it counts from.";

const tableRow = (cells: string[]): string => `| ${cells.join(" | ")} |`;

/**
 * The view's times (wakeDating.ts) for the records that hold data: block 3 from its own newest
 * row, block 1 from the same call's block 3 (`ctx.batch`); both checked against block 3's earlier
 * read (`ctx.previous`, `ctx.block3Previous`). Block 3's newest row is the wake-up of block 3's own
 * read, so block 1 is dated from that read's time (`ctx.block3ReadAt`), not its own. `rows`
 * is absent when block 1 has no block 3 to anchor on.
 */
function dating(block: 1 | 3, own: Rec[], readAt: number, ctx: ViewContext, prevRecs: Rec[] | undefined): { rows?: Map<Rec, DatedRow>; quality: Dating["quality"]; note: string } {
  const byRec = (rows: DatedRow[]) => new Map(rows.map((x) => [x.rec, x]));
  if (block === 3) {
    const check = ctx.previous && prevRecs ? { records: prevRecs, readAt: Date.parse(ctx.previous.at) } : undefined;
    const d = dateBlock3(own, readAt, check);
    return { rows: byRec(d.rows), quality: d.quality, note: d.note };
  }
  const b3 = (ctx.batch ?? []).find((r) => JOBS[r.job.toUpperCase()] === 3 && isHistoryResult(r));
  if (!b3) return { quality: "upper-bound", note: "Times: not dated: block 3 is not in this call (its newest row is the anchor)." };
  const p3 = ctx.block3Previous;
  const check = p3 ? { records: parseBlock({ ...b3, systemResults: null, sets: p3.sets }).records, readAt: Date.parse(p3.at) } : undefined;
  const d3 = dateBlock3(parseBlock(b3).records, ctx.block3ReadAt ?? readAt, check);
  const rows = dateBlock1(own, d3);
  // Block 3 dated nothing (no row, no counter on its newest row, no read time): its own note says why.
  if (d3.check === undefined) return { rows: byRec(rows), quality: d3.quality, note: d3.note.replace(/^Times: /, "Times, from block 3: ") };
  const notes = [`${anchorHead("block 3's newest row")}; ${d3.check}${upperText(d3.quality)}.`];
  if (rows.some((x) => x.why === "mileage below the dated rows")) notes.push("Rows below the oldest dated block-3 row's km are not dated (they may be older than a counter restart).");
  if (rows.some((x) => x.why === "restart")) {
    const early = ctx.block3ReadAt !== undefined && ctx.block3ReadAt < readAt;
    notes.push(early ? "Rows with a counter above the anchor's are not dated: they are newer than block 3's read or older than a counter restart." : "Rows with a counter above the anchor's are older than a counter restart and are not dated.");
  }
  if (rows.some((x) => x.why === "no counter")) notes.push("Rows without a counter (0xFF…) are not dated.");
  if (rows.some((x) => x.why === "no mileage")) notes.push("Rows without a km are not dated.");
  return { rows: byRec(rows), quality: d3.quality, note: notes.join(" ") };
}

export function formatHistoryResult(r: JobResult, ctx: ViewContext = {}): string {
  const block = JOBS[r.job.toUpperCase()] ?? 3;
  const { entries, recs } = parse(r, block);
  const out = [jobHeader(r)];
  // As in the generic view; set fields the view does not place (_TEL_*) go on other:.
  if (r.systemResults && Object.keys(r.systemResults).length) out.push(`System results: ${fieldsInline(r.systemResults)}`);
  // The header already says OKAY, so a JOB_STATUS=OKAY field is shown there.
  for (const e of entries) if (e.key.toUpperCase() === "JOB_STATUS" && typeof e.value === "string" && e.value.toUpperCase() === "OKAY") e.used = true;

  const prevRecs = ctx.previous ? parseBlock({ ...r, systemResults: null, sets: ctx.previous.sets }).records : undefined;
  const before = prevRecs ? new Set(prevRecs.map(rowKey)) : undefined;
  const offsets = ctx.offsets ?? {};
  const offsetEcu = offsetFor(offsets, r.variant ?? undefined, r.ecu)?.name;
  const km = (v: number): string => mileageText(v, offsetEcu, offsets);
  const names = block === 1 ? addressNames(ctx.batch ?? []) : new Map<number, string>();
  const own = recs.filter((x) => emptyReason(x, block) === undefined);
  const dated = ctx.readAt !== undefined && block !== 2 ? dating(block, own, ctx.readAt, ctx, prevRecs) : undefined;
  const datedRows = dated?.rows;
  /** The `When` cell; absent when the view prints no times. */
  const when = datedRows && dated
    ? (rec: Rec): string => {
        const d = datedRows.get(rec);
        return d ? `${whenText(d, dated.quality)}${d.at !== null && ctx.carLog?.length ? outNote(ctx.carLog, d.at) : ""}` : "–";
      }
    : undefined;
  const headers = when ? [...HEADERS[block], "When"] : HEADERS[block];

  const rows: string[] = [];
  const byModule = new Map<string, number>();
  /** Unused slots not shown, by reason. */
  const empty = new Map<string, number>();
  let emptyTemplate: string | undefined;
  let unusedSlots = 0;
  let newRows = 0;
  /** Block 3: the rows with the highest rel. time. */
  let latest: { rel: number; unit: string; rows: string[] } | undefined;
  for (const rec of recs) {
    const reason = emptyReason(rec, block);
    if (reason !== undefined) {
      markAll(rec);
      if (rec.unnumbered) emptyTemplate = reason;
      else empty.set(reason, (empty.get(reason) ?? 0) + 1);
      continue;
    }
    const isNew = before !== undefined && !before.has(rowKey(rec));
    if (isNew) newRows++;
    const no = `${rec.label}${isNew ? "*" : ""}`;
    const f = rec.f;
    if (block === 1) {
      const id = idNumber(f, "id", "idHex");
      const name = id !== undefined ? names.get(id) : undefined;
      const addr = idCell(f, "id", "idHex", 2);
      rows.push(tableRow([no, name ? `${addr} ${cleanName(name)} (name from block 3)` : addr, kmCell(rec, km), relCell(rec), ...(when ? [when(rec)] : [])]));
    } else if (block === 2) {
      rows.push(tableRow([no, plainCell(f, "id"), kmCell(rec, km), plainCell(f, "t0"), plainCell(f, "t5"), plainCell(f, "t20"), plainCell(f, "t100"), relCell(rec)]));
    } else {
      const { shown, unused } = senderSlots(rec);
      for (const s of unused) for (const e of s.values()) e.used = true;
      unusedSlots += unused.length;
      for (const s of shown) {
        const n = s.get("sgName");
        if (n) n.used = true;
      }
      const modNames = senderNames(shown);
      let modules = modNames.length ? modNames.join(" / ") : "(no module named)";
      const count = f.get("count");
      if (count) {
        count.used = true;
        if (num(count.value) !== shown.length) modules += ` (SG_ANZAHL ${valueText(count.value, 20)})`;
      }
      const diag = shown.length ? shown.map((s) => idCell(s, "sgId", "sgHex", 2)).join(" / ") : "–";
      const group = modNames.length ? modNames.join(" / ") : "(no module named)";
      byModule.set(group, (byModule.get(group) ?? 0) + 1);
      const rel = num(f.get("rel")?.value);
      const kmText = kmCell(rec, km);
      // An all-ones value (0xFF…) is a placeholder, not a time.
      if (rel !== undefined && !PLACEHOLDERS.has(rel)) {
        if (!latest || rel > latest.rel) {
          const unit = unitText(rec, "relUnit");
          latest = { rel, unit: unit && !SECONDS.has(unit.toLowerCase()) ? ` ${unit}` : "", rows: [] };
        }
        if (rel === latest.rel) latest.rows.push(`row ${no} ${group}, ${kmText}`);
      }
      const hours = isNew && prevRecs ? hoursAfterNewest(prevRecs, rec) : undefined;
      const relText = hours !== undefined ? `${relCell(rec)} (+${hours.toFixed(1)} h of cluster time after the newest earlier row)` : relCell(rec);
      rows.push(tableRow([no, modules, diag, idCell(f, "id", "idHex", 3), kmText, relText, ...(when ? [when(rec)] : [])]));
    }
  }

  if (rows.length) {
    out.push(tableRow(headers), tableRow(headers.map(() => "---")), ...rows);
  } else out.push(recs.length ? "No record holds data." : "No record could be read from the result names (the fields are on the other: line).");
  if (byModule.size) {
    const counts = [...byModule.entries()].sort((a, b) => b[1] - a[1]).map(([m, n]) => `${m} ${n}`);
    out.push(`Wake-ups by module: ${counts.join(", ")}`);
  }
  // With times in the table it would contradict them (a row older than a counter restart can hold the highest).
  const timed = [...(datedRows?.values() ?? [])].some((d) => d.at !== null || d.why === "restart");
  if (latest && !timed) out.push(`Highest rel. time (${latest.rel}${latest.unit}): ${latest.rows.join("; ")}. That is the most recent wake-up if the counter only counts up.`);
  for (const [reason, n] of empty) out.push(`${plural(n, block === 2 ? "unused record" : "empty record")} not shown (${reason}).`);
  if (emptyTemplate) out.push(`The unnumbered fields (${emptyTemplate}: the SGBD's template) are not shown.`);
  if (unusedSlots) out.push(`${plural(unusedSlots, "unused module slot")} not shown (diag id 0).`);
  out.push(REL_TIME_NOTE);
  if (dated) out.push(dated.note);
  if (ctx.previous) {
    const at = storedTime(ctx.previous.at);
    out.push(newRows ? `* not in the read of ${at}` : `No row new since the read of ${at}.`);
    if (block === 3 && prevRecs && newRows) out.push(...wrapLines(prevRecs, own, BLOCK3_CAPACITY));
  }
  else if (ctx.notCompared) out.push(`Not compared with an earlier read: ${ctx.notCompared}`);

  // Everything not placed above, with the generic view's distances.
  const left: string[] = [];
  for (const from of new Set(entries.filter((e) => !e.used).map((e) => e.from))) {
    const subset: ResultSet = {};
    for (const e of entries) if (!e.used && e.from === from) subset[e.key] = e.value;
    left.push(fieldsInline(subset));
  }
  if (left.length) out.push(`other: ${left.join(" ")}`);
  return out.join("\n");
}
