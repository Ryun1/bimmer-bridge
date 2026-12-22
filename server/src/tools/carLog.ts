import { z } from "zod";
import { CAR_EVENT_KINDS, carLogList, eventLine, openLine, type BridgeSpan } from "../carLog.js";
import { sessionsDir as obdSessionsDir } from "../obd/protocol.js";
import { listSessions as listObdSessions } from "../obd/summary.js";
import { tool, type Tool } from "../toolDef.js";
import type { ToolDeps } from "./deps.js";

/** The owner's car log: what was done to the car, kept in a file on this Mac. */
export function carLogTools(d: ToolDeps): Tool[] {
  const { carLog } = d;
  /** The bridge's own spans for car_log_list: each stored cable session (first to last read) and each reader log. */
  const bridgeSpans = (): BridgeSpan[] => {
    const spans: BridgeSpan[] = [];
    for (const s of d.snapshots.sessions()) {
      const times = Object.values(d.snapshots.load(s.start)?.reads ?? {})
        .map((r) => Date.parse(r.at))
        .filter(Number.isFinite);
      if (times.length) spans.push({ from: new Date(Math.min(...times)).toISOString(), to: new Date(Math.max(...times)).toISOString(), what: "cable session" });
    }
    try {
      for (const l of listObdSessions(obdSessionsDir(d.dataDir))) {
        const from = Date.parse(l.started);
        if (Number.isFinite(from)) spans.push({ from: l.started, to: new Date(from + l.lengthSec * 1000).toISOString(), what: "reader log" });
      }
    } catch (e) {
      d.log(`warning: could not list the reader logs for the car log (${(e as Error).message}); they are left out.`);
    }
    return spans;
  };
  const audit = () => ({ job: "(car log)" });

  return [
    tool({
      name: "car_log_add",
      reach: "local",
      writes: true,
      title: "Record what was done to the car",
      description:
        "Adds one dated event to the car log (car-log.json in the data folder): a fuse out or in, locked, unlocked, a drive, battery registered, faults cleared, charger on or off, or a note. " +
        "Fuse kinds need `item` (e.g. F36); `modules` (fuse_out only) are the SGBDs the fuse powers, kept for later fuse_out of the same fuse. " +
        "`at`: ISO 8601 with a zone, YYYY-MM-DD HH:MM in this Mac's time, or YYYY-MM-DD (time not given); default now; more than 5 minutes ahead is refused. " +
        "Prints the event and the fuses out now. Writes a file on this Mac: no cable, no car and nothing sent.",
      input: {
        kind: z.enum(CAR_EVENT_KINDS).describe("What was done."),
        at: z.string().max(40).optional().describe("When: 2026-12-16T12:46:00Z, 2026-12-16 12:46 (this Mac's time) or 2026-12-16; default now."),
        item: z.string().max(10).optional().describe("The fuse, for fuse_out and fuse_in: F and 1 to 3 digits, e.g. F36."),
        modules: z.array(z.string().max(64)).max(8).optional().describe("fuse_out only: the SGBDs the fuse powers, e.g. [\"DWA_E65\"]."),
        note: z.string().max(400).optional().describe("A short note, at most 200 characters."),
      },
      audit,
      run: async (a) => {
        const e = carLog.add({ kind: a.kind, at: a.at, item: a.item, modules: a.modules, note: a.note });
        return `Recorded: ${eventLine(e)}\n\n${openLine(carLog.events(), d.now())}`;
      },
    }),
    tool({
      name: "car_log_list",
      reach: "local",
      title: "The car log, with the bridge's own sessions",
      description:
        "The car log's events oldest first with their ids, and between them the bridge's own cable sessions (first to last stored read) and reader logs, marked bridge; then the fuses out now. " +
        "`last` (1-200, default 30) is how many of the newest events; `since` (YYYY-MM-DD) starts at that date. Reads the Mac's own files: no cable, no car and nothing sent. Read-only.",
      input: {
        last: z.number().int().min(1).max(200).optional().describe("How many of the newest events, 1-200 (default 30)."),
        since: z.string().max(20).optional().describe("Only events from this date on, YYYY-MM-DD (this Mac's time)."),
      },
      narrow: "Use a smaller last, or since.",
      audit,
      run: async (a) => {
        const problem = carLog.problem();
        const text = carLogList(carLog.events(), bridgeSpans(), { last: a.last ?? 30, since: a.since }, d.now());
        return problem === null ? text : `The car log file is not usable: ${problem}. Fix it by hand or move it aside; it is read as empty until then.\n\n${text}`;
      },
    }),
    tool({
      name: "car_log_remove",
      reach: "local",
      writes: true,
      title: "Remove a car log event",
      description: "Marks one car log event removed (its id from car_log_list): it stays in the file and is used nowhere. Writes a file on this Mac: no cable, no car and nothing sent.",
      input: {
        id: z.string().max(20).describe("The event's id, e.g. e7."),
      },
      audit,
      run: async (a) => {
        const e = carLog.remove(a.id);
        return `Removed: ${eventLine(e)}\n\n${openLine(carLog.events(), d.now())}`;
      },
    }),
  ];
}
