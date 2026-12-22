import type { JobResult } from "./apiTypes.js";
import type { JobRequest } from "./backend.js";
import type { CarCall } from "./carCall.js";
import { cleanText, reworded, toBridgeError } from "./errors.js";
import { decodeOrder, DECODER, ORDER_JOB, orderText, type OrderOutcome, type VehicleOrderStore } from "./vehicleOrder.js";

/** Seconds the vehicle-order decoder may run (as SWEEP_JOB_TIMEOUT_SECONDS): a hung decoder must not hold a call for the engine's whole envelope. */
const DECODER_TIMEOUT_SECONDS = 10;

/**
 * The vehicle order read from the car: a C_FA_LESEN read on `ecu` (config vehicleOrder.ecu) is
 * decoded by BMW's offline FA job and kept in `<dataDir>/vehicle-order.json`.
 */
export interface OrderCapture {
  /** The module's name in upper case; undefined: not set, and nothing is captured. */
  readonly ecu: string | undefined;
  readonly store: VehicleOrderStore;
  /**
   * True when `req` reads the vehicle order on `ecu`: no argument (C_FA_LESEN takes none), and a
   * results filter, if any, keeps both fields the capture reads.
   */
  readsOrder(req: JobRequest): boolean;
  /**
   * After an ok read that `readsOrder`: decodes and stores it; null for any other read. The decoder
   * goes through the call's own guards with a short timeout; FA is not a module in the car, so it
   * opens no car session and is not kept as a read. Throws only a final-class failure of the
   * decoder's run (FINAL_CODES; PE-R32).
   */
  decode(car: CarCall, req: JobRequest, read: JobResult): Promise<{ warnings: string[]; outcome: OrderOutcome } | null>;
  /** `decode` as text to add to ediabas_job's and ediabas_jobs' answer; its error names the decoder. */
  textAfter(car: CarCall, req: JobRequest, read: JobResult): Promise<string | null>;
}

export function createOrderCapture(ecuSetting: string | undefined, store: VehicleOrderStore, now: () => number): OrderCapture {
  const ecu = ecuSetting?.toUpperCase();
  const readsOrder = (req: JobRequest): boolean => {
    if (ecu === undefined) return false;
    if (req.ecu.toUpperCase() !== ecu || req.job.toUpperCase() !== ORDER_JOB) return false;
    if (req.args !== undefined && req.args.trim() !== "") return false;
    if (req.results === undefined || req.results.trim() === "") return true;
    const names = req.results.split(";").map((n) => n.trim().toUpperCase());
    return names.includes("FAHRZEUGAUFTRAG") && names.includes("SPEICHER_STATUS");
  };
  const decode: OrderCapture["decode"] = async (car, req, read) => {
    // readsOrder checked `ecu` already; repeated only so the compiler narrows it.
    if (!readsOrder(req) || ecu === undefined) return null;
    const warnings: string[] = [];
    const run = async (dec: JobRequest): Promise<JobResult> => {
      const a = await car.admit([dec]);
      warnings.push(...a.warnings);
      return car.runJob(a.jobs[0]!, { timeoutSeconds: DECODER_TIMEOUT_SECONDS });
    };
    const outcome = await decodeOrder({ run, store, now }, ecu, read);
    return { warnings, outcome };
  };
  return {
    ecu,
    store,
    readsOrder,
    decode,
    async textAfter(car, req, read) {
      let c;
      try {
        c = await decode(car, req, read);
      } catch (e) {
        const err = toBridgeError(e);
        throw reworded(err, `The vehicle order decoder (${DECODER.ecu} ${DECODER.job}), run after the ${cleanText(req.ecu, 64)} ${ORDER_JOB} read, failed: ${cleanText(err.message, 300)}`);
      }
      if (c === null) return null;
      return [...c.warnings, orderText(c.outcome)].join("\n\n");
    },
  };
}
