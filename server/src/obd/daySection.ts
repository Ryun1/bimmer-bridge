import { cleanText } from "../errors.js";
import { localTime, storedTime } from "../formatCommon.js";
import { clock, listSessions, type SessionListing } from "./summary.js";

/**
 * The OBD logs of a car session's day, as lines for ediabas_session_report's `## OBD logs`. Reads
 * the logs folder only: the recorder is not asked, so a log with no end line may still be running.
 */

/** The local date of an ISO time, or null. */
function day(iso: string): string | null {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : localTime(d).slice(0, 10);
}

/** The logs started on the local day of any of `starts`, oldest first. Throws when the folder cannot be read. */
export function logsOfDays(dir: string, starts: string[]): SessionListing[] {
  const days = new Set(starts.map(day).filter((d): d is string => d !== null));
  return listSessions(dir).filter((l) => days.has(day(l.started) ?? "")).reverse();
}

/** One line per log started on the local day of any of `starts`, oldest first; none: no lines. */
export function obdLogsSection(dir: string, starts: string[]): string[] {
  let shown: SessionListing[];
  try {
    shown = logsOfDays(dir, starts);
  } catch (e) {
    return [`The OBD logs could not be read (${cleanText((e as NodeJS.ErrnoException).code ?? "error", 20)}).`];
  }
  if (shown.length === 0) return [];
  return [
    ...shown.map((l) => {
      const end = l.ended ? "ended" : "no end line (still recording, or cut off)";
      return `- ${cleanText(l.name, 120)}: label ${cleanText(l.label, 40)}, preset ${cleanText(l.preset, 20)}, started ${storedTime(l.started)}, ${clock(l.lengthSec * 1000)} long, ${end}`;
    }),
    "",
    "Summaries: obd_log_read.",
  ];
}
