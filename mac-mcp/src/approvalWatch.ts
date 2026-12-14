import { localTime } from "./formatCommon.js";

/** Strips control characters from entries that came from the VM or the engine. */
function clean(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
}

/**
 * The notice's caps. The list comes from the VM (the notice exists because any program there can
 * edit it), so its length is not trusted: at most NOTICE_ENTRIES_MAX entries are shown, each cut
 * to NOTICE_ENTRY_MAX characters, then "... and N more". With the fixed words around them that
 * bounds the whole notice under NOTICE_MAX (about 3,500 characters at most: two lists).
 */
export const NOTICE_ENTRIES_MAX = 20;
export const NOTICE_ENTRY_MAX = 80;
export const NOTICE_MAX = 4000;

/** One entry, cleaned and cut to NOTICE_ENTRY_MAX characters ("..." marks a cut). */
function entry(s: string): string {
  const c = clean(s);
  return c.length <= NOTICE_ENTRY_MAX ? c : `${c.slice(0, NOTICE_ENTRY_MAX - 3)}...`;
}

/** A list of entries, capped (NOTICE_ENTRIES_MAX shown, then "... and N more"), or "none". */
function listOf(entries: string[]): string {
  if (entries.length === 0) return "none";
  const shown = entries.slice(0, NOTICE_ENTRIES_MAX).map(entry).join(", ");
  const more = entries.length - NOTICE_ENTRIES_MAX;
  return more > 0 ? `${shown} ... and ${more} more` : shown;
}

/** A pinned entry ends in @ and 12 hex digits; anything else is ignored by the agent. */
function isPinned(e: string): boolean {
  return /@[0-9a-f]{12}$/i.test(e.trim());
}

/**
 * Notices when the engine's approved-jobs list (`reviewedJobs`) changes while this server runs.
 * Any program running as the user can edit its config, so the Mac says so, and names what was added
 * and removed. In memory only: the first observation after a start is the baseline.
 */
export class ApprovalWatch {
  private hash: string | undefined;
  private entries: string[] = [];
  private seenAt: Date | undefined;
  /** Where reviewedJobs lives, as the notice says it (the server: "in ediabasd's config on this Mac"). */
  private readonly where: string;

  constructor(where: string) {
    this.where = where;
  }

  /**
   * The agent's (or engine's) health `approvals.hash` and `entries`, or undefined from an older
   * one; `at` is the time of this look, which the next notice quotes as the last time the old
   * list was seen.
   */
  observe(a: { hash: string; entries: string[] } | undefined, at: Date = new Date()): string | null {
    if (a === undefined) return null;
    const previous = this.hash;
    const before = this.entries;
    const since = this.seenAt;
    this.hash = a.hash;
    this.entries = a.entries;
    this.seenAt = at;
    if (previous === undefined || previous === a.hash || since === undefined) return null;
    const had = new Set(before.map(clean));
    const has = new Set(a.entries.map(clean));
    const added = [...has].filter((e) => !had.has(e));
    const removed = [...had].filter((e) => !has.has(e));
    const pinned = a.entries.filter(isPinned).length;
    return `[approvals changed] reviewedJobs ${this.where} changed since ${localTime(since)}: added ${listOf(added)}; removed ${listOf(removed)}; now ${pinned} pinned. Only the owner should change it.`;
  }
}
