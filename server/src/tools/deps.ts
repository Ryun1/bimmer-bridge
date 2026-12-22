import { z } from "zod";
import type { CarEvent, CarLogStore } from "../carLog.js";
import type { CarSession } from "../carSession.js";
import type { ExpectedModules, VoltageSource } from "../config.js";
import type { History } from "../faults.js";
import type { SilentEcu } from "../formatEdiabas.js";
import type { OdometerOffsets } from "../mileage.js";
import type { OrderCapture } from "../orderCapture.js";
import type { PolicyGuard } from "../policy.js";
import type { ReadStore } from "../readings.js";
import type { TrendCode } from "../trend.js";

/**
 * What the tool modules share, for the server's life: the settings and this Mac's own stores.
 * Nothing here reaches the engine; what does is given to a handler by its tool's `reach`
 * (toolDef.ts), or named by a module's own parameter.
 */
export interface ToolDeps {
  policy: PolicyGuard;
  log: (message: string) => void;
  now: () => number;
  /** How messages name the settings file (Config.settingsName). */
  settingsFile: string;
  /** Only CarCall records in it. */
  session: Pick<CarSession, "startedAt" | "isCarEcu" | "isOfflineDecoder">;
  /** The stored reads, to read only. */
  snapshots: ReadStore;
  history: History;
  carLog: CarLogStore;
  /** The car log's live events; [] when the file cannot be used (the store logs why). */
  logEvents: () => CarEvent[];
  /** The settings' silent modules: they skip a module in the sweep and census. */
  expectedSilent: readonly SilentEcu[];
  /** The silent list now: the settings', then the modules a fuse out now unpowers (carLogViews.ts). */
  silentNow: () => SilentEcu[];
  odometerOffsets: OdometerOffsets;
  battery: { warnBelowVolts?: number | undefined; sweepStopBelowVolts?: number | undefined };
  voltageSources: VoltageSource[];
  expectedModules: ExpectedModules | undefined;
  optionChecks: { code: string; label: string }[] | undefined;
  moduleLabels: Record<string, string>;
  trendCodes: TrendCode[];
  order: OrderCapture;
  /** A copy of fa.trc on this Mac, read when there is no order read from the car. */
  vehicleOrderFile: string | undefined;
  dataDir: string;
  capturesDir: string;
  /** The OBD reader's data folder when one is set: the reports add its logs of the day. */
  obdDataDir: string | undefined;
}

// Argument shapes. Names are only length-limited here: the job policy decides, so that a bad
// name gets the policy's refusal and an audit line.
export const Name = z.string().max(256);

/** The pre-flight's warning lines, then the answer. */
export const withWarnings = (warnings: string[], text: string): string => [...warnings, text].join("\n\n");
