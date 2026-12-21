import { eventLine, eventsBetween, fuseOutText, fusesOut, unpowered, type CarEvent } from "./carLog.js";
import { cycleText } from "./formatBattery.js";
import { localTime } from "./formatCommon.js";
import type { SilentEcu } from "./formatEdiabas.js";
import { WAKE_CLUSTER_GAP_MS, type Dating } from "./wakeDating.js";

/**
 * The car log (carLog.ts) in the other views: the silent list for a call, the Car log section of
 * ediabas_changes, the fuses out at a dated wake-up row, sleep windows paired with new sleep
 * cycles, and the trend's Notes cell. Pure functions over the events; nothing is sent to the car.
 */

/** `2026-12-16 12:46`, local time. */
const minute = (ms: number): string => localTime(new Date(ms)).slice(0, 16);

const up = (s: string): string => s.toUpperCase();

/**
 * The silent list for a call: the settings' `expectedSilent`, then each module a fuse out at `t`
 * unpowers (`unpowered`) that the settings do not name, marked `carLog`. A car-log entry never
 * skips a module (the owner may have put the fuse back without logging it); it only labels a
 * module that does not answer.
 */
export function silentFor(settings: readonly SilentEcu[], events: CarEvent[], t: number): SilentEcu[] {
  const named = new Set(settings.map((s) => up(s.ecu)));
  const logged = unpowered(events, t).filter((u) => !named.has(up(u.ecu)));
  return [...settings, ...logged.map((u) => ({ ecu: u.ecu, reason: u.reason, carLog: true as const }))];
}

/**
 * The sweep's and census's lines with a car-log module's no-answer line (`DWA_E65: silent (no
 * answer)`) labelled `, expected: F51 out since 2026-12-16 (car log)`; its second try's line too.
 */
export function labelLogged(lines: string[], silent: readonly SilentEcu[], noAnswerText: string): string[] {
  const logged = new Map(silent.filter((s) => s.carLog).map((s) => [up(s.ecu), s.reason]));
  if (!logged.size) return lines;
  const tail = `: ${noAnswerText}`;
  return lines.map((l) => {
    if (!l.endsWith(tail)) return l;
    // A second try's line is `NAME: second try: <no answer>` (carLoop).
    const reason = logged.get(up(l.slice(0, -tail.length).replace(/: second try$/, "")));
    return reason === undefined ? l : `${l}, expected: ${reason}`;
  });
}

/** `eventLine` without the `[e7]` id. */
export const eventText = (e: CarEvent): string => eventLine(e).replace(/ {2}\[[^\]]*\]$/, "");

/** `; out: F36, F51` for the fuses out at `t`, or nothing. */
export function outNote(events: CarEvent[], t: number): string {
  const out = fusesOut(events, t);
  return out.length ? `; out: ${out.map((f) => f.item).join(", ")}` : "";
}

/** ` (F51 out since 2026-12-16, car log)` when a fuse out at `t` unpowers `ecu`, or nothing. */
export function unpoweredNote(events: CarEvent[], ecu: string, t: number): string {
  const u = unpowered(events, t).find((x) => up(x.ecu) === up(ecu));
  return u ? ` (${u.reason.replace(/ \(car log\)$/, ", car log")})` : "";
}

const NOTES_MAX = 200;

/** The trend's Notes cell: the events in (from, to], without ids, `; ` between, cut at 200 characters with `…`. */
export function notesCell(events: CarEvent[], from: number, to: number): string {
  const text = eventsBetween(events, from, to).map(eventText).join("; ");
  return text.length > NOTES_MAX ? `${text.slice(0, NOTES_MAX - 1)}…` : text;
}

/**
 * ediabas_changes' Car log section: the events between the reads (`from` the earliest read any
 * line compared with, `to` the later session's latest), and the fuses out at each. A fuse out at
 * `to` whose module answered in the later session (`answered`) says so once.
 */
export function carLogSection(events: CarEvent[], from: number, to: number, answered: (ecu: string) => boolean): string {
  const out = ["Car log", `  between the reads of ${minute(from)} and ${minute(to)}:`];
  const between = eventsBetween(events, from, to);
  out.push(...(between.length ? between.map((e) => `    ${eventLine(e)}`) : ["    no event logged"]));
  for (const [t, later] of [[from, false], [to, true]] as const) {
    out.push(`  out at ${minute(t)}:`);
    const fuses = fusesOut(events, t);
    if (!fuses.length) out.push("    no fuse logged as out");
    for (const f of fuses) {
      const heard = later ? f.modules.filter(answered) : [];
      out.push(`    ${fuseOutText(f)}${heard.length ? ` — but ${heard.join(", ")} answered in this session: log fuse_in if the fuse is back` : ""}`);
    }
  }
  return out.join("\n");
}

/**
 * The new sleep cycles (`fresh`, newest first) paired in order with the sleeps between dated
 * wake-ups (`sleeps`, newest first): an estimate. Each line has the fuses out at the sleep's start
 * and the fuse events inside it. The counts must be equal (the caller checks).
 */
export function pairLines(fresh: unknown[], sleeps: { from: number; to: number }[], quality: Dating["quality"], events: CarEvent[]): string[] {
  const at = (ms: number) => (quality === "checked" ? minute(ms) : `no later than ${minute(ms)}`);
  const lines = [`  estimate, paired in order (wake-up rows under ${WAKE_CLUSTER_GAP_MS / 60_000} min apart are one wake-up):`];
  fresh.forEach((v, i) => {
    const s = sleeps[i]!;
    const then = eventsBetween(events, s.from, s.to).filter((e) => e.kind === "fuse_out" || e.kind === "fuse_in");
    const window = `${quality === "checked" ? "about " : ""}${at(s.from)} → ${at(s.to)}`;
    lines.push(`    ${i + 1} ${cycleText(v)}: ${window}${outNote(events, s.from)}${then.map((e) => `; then ${eventText(e)}`).join("")}`);
  });
  return lines;
}
