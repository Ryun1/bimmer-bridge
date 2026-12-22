/**
 * How long Claude has been reading from the car, so a session at the car stays short. It counts
 * from the first successful read from the car, which is all the Mac can see: it does not know
 * when the ignition was switched on.
 */

/** A car session ends after this long without a read from the car. */
export const CAR_SESSION_GAP_MS = 5 * 60_000;

/** These SGBDs talk to the diagnostic interface (the cable), not to a module in the car. */
const INTERFACE_ECUS = new Set(["TMODE", "UTILITY"]);

/**
 * BMW's offline decoders, run on this Mac's engine: FA decodes a vehicle order read from the car.
 * Not a module in the car: a run opens no car session and is not kept as a read from the car.
 */
const OFFLINE_DECODERS = new Set(["FA"]);

/** A car-session start as the session log names its files: `YYYY-MM-DDTHH:mm:ssZ`. */
export function sessionStartText(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

function duration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(total / 60);
  return min > 0 ? `${min} min ${total % 60} s` : `${total} s`;
}

export class CarSession {
  private start: number | null = null;
  private last = 0;

  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** True when `ecu` is a module in the car, not the interface or an offline decoder. */
  isCarEcu(ecu: string): boolean {
    const e = ecu.toUpperCase();
    return !INTERFACE_ECUS.has(e) && !OFFLINE_DECODERS.has(e);
  }

  /** True when `ecu` is an offline decoder (FA), not a module in the car. */
  isOfflineDecoder(ecu: string): boolean {
    return OFFLINE_DECODERS.has(ecu.toUpperCase());
  }

  /** A successful read on `ecu`; starts a session unless one is running. */
  record(ecu: string): void {
    if (!this.isCarEcu(ecu)) return;
    const t = this.now();
    if (!this.active(t)) this.start = t;
    this.last = t;
  }

  /** When the current session started (ms since the epoch); null when none is active. */
  startedAt(): number | null {
    return this.active(this.now()) ? this.start : null;
  }

  /** The closing line for a car-facing result, or null when no session is running. */
  line(amps?: number): string | null {
    const t = this.now();
    if (!this.active(t)) return null;
    const used = amps === undefined ? "" : `; about ${(((t - this.start!) / 3_600_000) * amps).toFixed(1)} Ah used at an assumed ${amps} A with the ignition on (battery.ignitionOnAmps)`;
    return `Car session: ${duration(t - this.start!)} since the first read from the car (aim to finish within 10 min)${used}.`;
  }

  private active(t: number): boolean {
    return this.start !== null && t - this.last <= CAR_SESSION_GAP_MS;
  }
}
