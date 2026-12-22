import { join } from "node:path";
import { z } from "zod";
import type { HeldMeanings } from "../engineGuard.js";
import { cleanText, configError, invalidArguments } from "../errors.js";
import { faultHistory, readSeed, SEED_FILE } from "../faultHistory.js";
import { storedTime } from "../formatCommon.js";
import { moduleCheck } from "../moduleCheck.js";
import { obdLogsSection } from "../obd/daySection.js";
import { sessionsDir as obdSessionsDir } from "../obd/protocol.js";
import { visitLogs } from "../obd/visitLogs.js";
import { sameRead, type MergedSnapshot } from "../sessionDiff.js";
import { missesMeaning, saveReport, sessionMarkdown } from "../sessionReport.js";
import { changesText, earlierReads, loadRead, loadSessions, storedVisit, trendUpTo, visitStore } from "../sessionReportInputs.js";
import type { SessionSnapshot } from "../snapshotStore.js";
import { SweepStore } from "../sweepState.js";
import { tool, type Tool } from "../toolDef.js";
import { readTrendSeed, saveTrend, TREND_SEED_FILE, trendTable } from "../trend.js";
import type { Meaning } from "../valueMeanings.js";
import { copiedOrderBeside, readVehicleOrder } from "../vehicleOrder.js";
import { maskDeep } from "../vinMask.js";
import { buildVisitReport, saveVisitReport, visitReportNote } from "../visitReport.js";
import { renderVisitReport } from "../visitReportHtml.js";
import { Name, type ToolDeps } from "./deps.js";

/**
 * The views of what is stored on this Mac: they are `local` tools, so none of them can ask the
 * engine for a request or send a job.
 */

const Session = z.string().max(40).optional().describe("A session start in UTC, e.g. 2026-12-01T09:05:07Z (default: the newest session).");

/** The stored session's views: what changed, the markdown report and the file to hand over. `held`: the value meanings this server already holds. */
export function reportTools(d: ToolDeps, held: HeldMeanings): Tool[] {
  const { policy, odometerOffsets, settingsFile, snapshots, capturesDir: dir } = d;
  return [
    tool({
      name: "ediabas_changes",
      reach: "local",
      title: "What changed since the previous car session",
      description:
        "Compares a car session's stored reads with the previous session's: faults and info memory new / gone / still per ECU (frequency changes), KGM wake-up rows new by module, " +
        "sleep cycles new, SOC and IBS voltage, and mileage. The previous session is the newest that started at least 6 h earlier (a read split by a pause is one read); a job it lacks is compared with the newest earlier session that has it, and the line says so. " +
        "With a car log (car_log_add), a Car log section lists the events between the reads and the fuses out at each. " +
        "Reads the Mac's own session files: no cable, no car and nothing sent. `session` picks another session (its start as the error lists it, e.g. 2026-12-01T09:05:07Z). Read-only.",
      input: { session: Session },
      narrow: "It compares every module read in both sessions; use ediabas_read_faults for one module in full.",
      audit: () => ({ job: "(changes)" }),
      run: async (a) => {
        policy.require();
        return changesText(snapshots, a.session, odometerOffsets, d.logEvents());
      },
    }),
    tool({
      name: "ediabas_session_report",
      reach: "local",
      title: "A car session as a markdown report",
      description:
        "Renders a stored car session as markdown: what changed since the previous session, faults per ECU with their details, info memory, every other read in its usual view, and the OBD logs of the same day (with an OBD reader set). " +
        "Reads the Mac's own session files: no cable, no car and nothing sent. `session` picks a session (its start as ediabas_changes lists it; default the newest). " +
        "With `save: true` the report is also written to the captures folder as bridge-session-YYYY-MM-DD-HHmm.md (never overwriting an existing file) and the result starts with its path. Read-only.",
      input: {
        session: Session,
        save: z.boolean().optional().describe("Also save the report to the captures folder."),
      },
      narrow: "The saved file holds the whole report; use `session` for another session, or ediabas_read_faults for one module in full.",
      audit: () => ({ job: "(session report)" }),
      run: async (a) => {
        policy.require();
        const events = d.logEvents();
        const visit = storedVisit(snapshots, a.session, odometerOffsets, events);
        if ("none" in visit) return visit.none;
        const { cur } = visit;
        // Descriptions the pre-flight already holds only: a stored session reads nothing new.
        const meanings = new Map<string, Map<string, Meaning>>();
        const leftOut = new Set<string>();
        for (const r of Object.values(cur.reads)) {
          if (/^[FI]S_LESEN/.test(r.job)) continue;
          const m = await held(r.ecu, r.job, (result) => {
            if (missesMeaning(r, result)) leftOut.add(`${r.ecu} ${r.job}`);
          });
          if (m.size) meanings.set(`${r.ecu}:${r.job}`, m);
        }
        const obdLogs = d.obdDataDir === undefined ? [] : obdLogsSection(obdSessionsDir(d.obdDataDir), [cur.start, ...(cur.merged ?? [])]);
        const text = sessionMarkdown(cur, visit.why ?? visit.diff, odometerOffsets, visit.prevStart, meanings, events, visit.block3Previous, obdLogs, [...leftOut]);
        // First: a report over the text budget is cut at its tail, and the path must survive.
        if (!a.save) return text;
        let path: string;
        try {
          path = saveReport(dir, new Date(cur.start), text);
        } catch (e) {
          throw configError(
            `The report could not be saved in the captures folder ${dir} (capturesDir in ${settingsFile}): ${cleanText((e as Error).message, 300)}. ` +
              "Fix capturesDir or the folder's permissions on the Mac, or ask again without save.",
          );
        }
        return `Saved to ${path}.\n\n${text}`;
      },
    }),
    tool({
      name: "ediabas_visit_report",
      reach: "local",
      title: "A visit to the car as one HTML file to hand over",
      description:
        "Writes one offline HTML file of a stored car session for someone with neither Claude nor the bridge, a mechanic for example: faults with their details, what changed since the visit before, the car log between the two, battery and voltage over the visits, and the OBD logs of the same day with small charts (with an OBD reader set). " +
        "Readings only, no verdict. The VIN is left out unless `vin: true`. Reads the Mac's own files: no cable, no car and nothing sent. `session` picks a session (its start as ediabas_changes lists it; default the newest). " +
        "Saved to the captures folder as bridge-visit-YYYY-MM-DD-HHmm.html, never over a file; the answer is the path and what the file holds. For the report as text here, use ediabas_session_report.",
      input: {
        session: Session,
        vin: z.boolean().optional().describe("Show the VIN, when a stored read holds it. Only when the user asks for it (default false)."),
      },
      audit: () => ({ job: "(visit report)" }),
      run: async (a) => {
        policy.require();
        // Before any view shortens a text: half a VIN would not be recognised.
        const { store, vins } = visitStore(snapshots, a.vin === true);
        const mask = <T>(v: T): T => (a.vin === true ? v : maskDeep(v, vins));
        const events = mask(d.logEvents());
        const visit = storedVisit(store, a.session, odometerOffsets, events);
        if ("none" in visit) return visit.none;
        const { cur } = visit;
        const report = buildVisitReport({
          cur,
          diff: visit.diff,
          prev: visit.prevStart,
          offsets: odometerOffsets,
          trend: trendUpTo(store, d.dataDir, cur.start, 10, events),
          obdLogs: d.obdDataDir === undefined ? null : visitLogs(obdSessionsDir(d.obdDataDir), [cur.start, ...(cur.merged ?? [])], mask),
          vins,
          showVin: a.vin === true,
          now: new Date(d.now()),
        });
        let path: string;
        try {
          path = saveVisitReport(dir, cur.start, renderVisitReport(report));
        } catch (e) {
          throw configError(
            `The visit report could not be saved in the captures folder ${dir} (capturesDir in ${settingsFile}): ${cleanText((e as Error).message, 300)}. ` +
              "Fix capturesDir or the folder's permissions on the Mac.",
          );
        }
        return `Saved to ${path}.\n\n${visitReportNote(report, a.vin === true)}`;
      },
    }),
  ];
}

/** The views over every stored session: one fault code's history, and the trend table. */
export function historyTools(d: ToolDeps): Tool[] {
  const { policy, odometerOffsets, settingsFile, snapshots: store, capturesDir: dir } = d;
  return [
    tool({
      name: "ediabas_fault_history",
      reach: "local",
      title: "One fault code's history across car sessions",
      description:
        "Shows a fault code's timeline: the hand-kept seed file (fault-history-seed.json in the data folder) and every stored car session where the module's fault memory was read, " +
        "each row in memory (present/stored, frequency, dash miles from a detail read) or not in memory at that read. " +
        "Give `ecu`, `code` (hex, e.g. 9317) or both; with only `ecu`, every code that module ever had. " +
        "Reads the Mac's own files: no cable, no car and nothing sent. Read-only.",
      input: {
        ecu: Name.optional().describe("SGBD name, e.g. N62_TUE (a read through its group counts by the variant that answered)."),
        code: z.string().regex(/^(0x)?[0-9A-Fa-f]{1,6}$/, "a hex fault code, e.g. 9317").optional().describe("Fault code in hex, e.g. 9317 or 0x9317."),
        includeInfoMemory: z.boolean().optional().describe("Also show the info memory (IS_LESEN) codes."),
      },
      narrow: "Ask for one code, or one ECU.",
      audit: (a) => ({ ecu: a.ecu, job: "(fault history)" }),
      run: async (a) => {
        if (!a.ecu?.trim() && !a.code?.trim()) throw invalidArguments("Give an ecu, a code, or both.");
        const seedPath = join(d.dataDir, SEED_FILE);
        const sessions = loadSessions(store, store.sessions().map((s) => s.start));
        return faultHistory({ ecu: a.ecu, code: a.code, includeInfoMemory: a.includeInfoMemory === true }, readSeed(seedPath), seedPath, sessions, odometerOffsets);
      },
    }),
    tool({
      name: "ediabas_trend",
      reach: "local",
      title: "Chosen values across stored car sessions",
      description:
        "One row per stored read (sessions under 6 h apart merged, as ediabas_changes does), oldest first, with hand-kept rows from trend-seed.json in the data folder marked hand: " +
        `dash miles, SOC, sleep cycles, IBS voltage, KGM wake-up rows new, and the codes in trend.codes in ${settingsFile}. A value not read prints –. ` +
        "Reads the Mac's own files: no cable, no car and nothing sent. `last` (1-30, default 10) is how many stored reads; " +
        "with `save: true` the table is also written to the captures folder as bridge-trend-YYYY-MM-DD-HHmm.md (never overwriting). Read-only.",
      input: {
        last: z.number().int().min(1).max(30).optional().describe("How many of the newest stored reads to show, 1-30 (default 10)."),
        save: z.boolean().optional().describe("Also save the table to the captures folder."),
      },
      narrow: "Use a smaller last.",
      audit: () => ({ job: "(trend)" }),
      run: async (a) => {
        policy.require();
        // Group the sessions into reads, newest first: a session and those less than 6 h before it.
        const sessions = store.sessions();
        const groups: string[][] = [];
        for (let rest = sessions; rest.length; ) {
          const read = sameRead(rest, rest[0]!.start);
          groups.push(read);
          rest = rest.filter((x) => !read.includes(x.start));
        }
        const last = a.last ?? 10;
        // One more than shown: the oldest shown row's wake-up rows compare with the read before it.
        const loaded = groups.slice(0, last + 1).map((g) => loadRead(store, g));
        const shown = loaded.slice(0, last).filter((x): x is MergedSnapshot => x !== null).reverse();
        const before = loaded.length > last ? (loaded[last] ?? undefined) : undefined;
        const seedPath = join(d.dataDir, TREND_SEED_FILE);
        // Past the read before the first row: the sessions older than it, for a job it lacks.
        const oldest = groups[Math.min(last, groups.length - 1)];
        const earlier = oldest ? earlierReads(store, sessions, oldest) : undefined;
        const text = trendTable(shown, readTrendSeed(seedPath), d.trendCodes, odometerOffsets, { before, olderReads: Math.max(0, groups.length - last), seedPath, earlier, carLog: d.logEvents() });
        if (!a.save) return text;
        let path: string;
        try {
          path = saveTrend(dir, new Date(d.now()), text);
        } catch (e) {
          throw configError(
            `The trend could not be saved in the captures folder ${dir} (capturesDir in ${settingsFile}): ${cleanText((e as Error).message, 300)}. ` +
              "Fix capturesDir or the folder's permissions on the Mac, or ask again without save.",
          );
        }
        return `Saved to ${path}.\n\n${text}`;
      },
    }),
  ];
}

/** The modules that answered against those the car should have. */
export function moduleCheckTool(d: ToolDeps): Tool {
  const { settingsFile, snapshots: store } = d;
  return tool({
    name: "ediabas_module_check",
    reach: "local",
    title: "Expected modules against answering ones",
    description:
      "Compares the modules the car should have (config expectedModules: always, plus byOption for the option codes in NCS Expert's fa.trc) with the modules that answered: " +
      "expected and answering, expected but silent, expected but not read, answering but not expected, and option codes with no entry. " +
      "By default it checks the sweep (all its car sessions) while it is not finished or its newest session is the newest stored, else the newest car session; `session` picks one (its start as ediabas_changes lists it). The first line says what was checked. " +
      `The vehicle order is the one last read from the car (C_FA_LESEN on the module vehicleOrder.ecu names, by ediabas_job or at the start of a fresh sweep or census), else the copied fa.trc that vehicleOrder.file in ${settingsFile} names; without either only "always" modules are expected. Reads the stored order, that file and the Mac's own session files: no car and nothing sent. Read-only.`,
    input: {
      session: z.string().max(40).optional().describe("A session start in UTC, e.g. 2026-12-01T09:05:07Z (default: the sweep while it is not finished or still the newest read, else the newest session)."),
    },
    narrow: "Use session for one session.",
    audit: () => ({ job: "(module check)" }),
    run: async (a) => {
      const given = a.session?.trim() || undefined;
      const sessions = store.sessions();
      // Without `session`: the sweep while it is not finished, or while its newest session is in the newest read.
      let sweep = given === undefined ? new SweepStore(join(d.dataDir, "sweep.json"), d.log).load() : null;
      if (sweep && sweep.stopped?.final === true) {
        const newest = sessions[0] ? sameRead(sessions, sessions[0].start).map(Date.parse) : [];
        if (!sweep.sessions.some((st) => newest.includes(Date.parse(st)))) sweep = null;
      }
      let snapshots: SessionSnapshot[] = [];
      let checked = "Checked: no stored car session";
      if (sweep) {
        snapshots = loadSessions(store, sweep.sessions);
        checked = `Checked: sweep started ${storedTime(sweep.startedAt)} (sessions ${sweep.sessions.map(storedTime).join(", ") || "none yet"})`;
      } else {
        const start = given ?? sessions[0]?.start;
        if (start !== undefined) {
          if (!sessions.some((s) => s.start === start)) {
            const list = sessions.slice(0, 10).map((s) => s.start);
            throw invalidArguments(`No car session started at ${start}. Stored sessions, newest first: ${list.join(", ") || "none"}${sessions.length > 10 ? ", …" : ""}.`);
          }
          const read = loadRead(store, sameRead(sessions, start));
          if (read) snapshots = [read];
          checked = `Checked: car session ${storedTime(start)}`;
        }
      }
      const fa = await readVehicleOrder({ store: d.order.store, ecu: d.order.ecu, file: d.vehicleOrderFile });
      const copiedOrder = await copiedOrderBeside(fa, { file: d.vehicleOrderFile });
      return `${checked}\n${moduleCheck({ fa, cfg: d.expectedModules, snapshots, sweep, expectedSilent: d.silentNow(), optionChecks: d.optionChecks, copiedOrder, settingsName: settingsFile })}`;
    },
  });
}
