import { z } from "zod";
import { DRAIN_MAX_EXTRA, runDrain, type DrainMemory } from "../drainRead.js";
import { timelineOf } from "../readings.js";
import { changesText } from "../sessionReportInputs.js";
import { tool, type Tool } from "../toolDef.js";
import { Name, type ToolDeps } from "./deps.js";

/** The standard battery-drain read (drainRead.ts runs its steps). */
export function drainTool(d: ToolDeps): Tool {
  /** What ran in the current car session: in this process only, so after a restart a step may run once more. */
  const memory: DrainMemory = { ran: null };
  return tool({
    name: "ediabas_drain_read",
    reach: "car",
    title: "The standard battery-drain read",
    description:
      "The daily battery-drain read, in up to three steps, each through the same checks as ediabas_jobs and ediabas_read_faults: 1) KGM_60 history blocks 1 and 3 and N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1, PM_INFO_2 and STATUS_IBS_MESSWERTE in one request; " +
      "2) the fault memory of N62_TUE and of `ecus`, with details; 3) the fault and info memory of KGM_60, with details. Run ediabas_vehicle_status first, as it starts only in a car session. " +
      "A step whose reads the car session already holds (fault lists with the details of their codes) is skipped, and so is one it already ran in this car session (a read it did not store is listed, not tried again). A step that throws ends the call with its error: after a refusal, report it and do not call again with the same ecus (a refusal is never retried); the next call does a step again only after a cancelled call or an error the user has dealt with. A call starts no step that might not end within its time budget (budgetSeconds, default 25): call it again until it says complete. " +
      "When complete it prints what changed since the previous read (ediabas_changes' text); the full views are in ediabas_session_report. Read-only: it cannot clear faults.",
    input: {
      ecus: z.array(Name).max(DRAIN_MAX_EXTRA).optional().describe("Up to 5 more modules (SGBD or group names) whose fault memory step 2 reads."),
      budgetSeconds: z.number().int().min(10).max(30).optional().describe("Seconds this call may use, 10-30 (default 25)."),
    },
    narrow: "The comparison is in full in ediabas_changes; the full views are in ediabas_session_report.",
    audit: () => ({ job: "(drain read)" }),
    run: async (a, { car, signal }) => {
      // The budget runs from here, as the sweep's.
      const startedAt = d.now();
      d.policy.require();
      return runDrain(
        {
          car,
          signal,
          now: d.now,
          sessionStart: () => d.session.startedAt(),
          stored: (session) => timelineOf(d.snapshots).session(session),
          history: d.history,
          expectedSilent: d.silentNow(),
          odometerOffsets: d.odometerOffsets,
          warnBelowVolts: d.battery.warnBelowVolts,
          changes: (session) => changesText(d.snapshots, session, d.odometerOffsets, d.logEvents()),
        },
        memory,
        { ecus: a.ecus ?? [], budgetSeconds: a.budgetSeconds ?? 25, startedAt },
      );
    },
  });
}
