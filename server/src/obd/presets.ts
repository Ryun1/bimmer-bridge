/**
 * The logger's PID presets with their scheduler weights (spike §3,
 * docs/history/spikes/2026-12-05-obd-logging-location-dashboard.md). Keys are `PIDS` keys (pids.ts).
 * A preset that logs fuel trims also logs what `obd_log_compare` joins them to (compare.ts): rpm,
 * load, coolant and the fuel system status (docs/history/specs/2026-12-21-obd-log-compare-design.md §5).
 */
/** Every preset's name, for the tools', the recorder's and the CLI's checks. */
export const PRESET_NAMES = ["drive", "warmup", "trims", "coldstart", "warmidle"] as const;
export type PresetName = (typeof PRESET_NAMES)[number];

/** A `coldstart` log with no `maxMinutes` stops after this many minutes (spec §9: key-on to about ten minutes of idle). */
export const COLDSTART_MAX_MINUTES = 10;

export const PRESETS: Record<PresetName, { key: string; weight: number }[]> = {
  drive: [
    { key: "rpm", weight: 4 },
    { key: "speed", weight: 4 },
    { key: "load", weight: 3 },
    { key: "throttle", weight: 3 },
    { key: "maf", weight: 2 },
    { key: "timing", weight: 2 },
    { key: "coolant", weight: 1 },
    { key: "iat", weight: 1 },
  ],
  warmup: [
    { key: "rpm", weight: 2 },
    { key: "coolant", weight: 1 },
    { key: "iat", weight: 1 },
    { key: "stft_b1", weight: 2 },
    { key: "stft_b2", weight: 2 },
    { key: "ltft_b1", weight: 1 },
    { key: "ltft_b2", weight: 1 },
    { key: "load", weight: 2 },
    { key: "fuel_status", weight: 1 },
  ],
  trims: [
    { key: "stft_b1", weight: 3 },
    { key: "stft_b2", weight: 3 },
    { key: "o2_b1s1", weight: 3 },
    { key: "o2_b2s1", weight: 3 },
    { key: "maf", weight: 2 },
    { key: "load", weight: 2 },
    { key: "rpm", weight: 2 },
    { key: "ltft_b1", weight: 1 },
    { key: "ltft_b2", weight: 1 },
    { key: "coolant", weight: 1 },
    { key: "fuel_status", weight: 1 },
  ],
  coldstart: [
    { key: "rpm", weight: 4 },
    { key: "stft_b1", weight: 3 },
    { key: "stft_b2", weight: 3 },
    { key: "load", weight: 2 },
    { key: "coolant", weight: 1 },
    { key: "iat", weight: 1 },
    { key: "ltft_b1", weight: 1 },
    { key: "ltft_b2", weight: 1 },
    { key: "throttle", weight: 1 },
    { key: "fuel_status", weight: 1 },
  ],
  // A warm engine left at idle: the trims with what they are read against, and the O2 sensors after the cats.
  warmidle: [
    { key: "rpm", weight: 2 },
    { key: "stft_b1", weight: 2 },
    { key: "stft_b2", weight: 2 },
    { key: "load", weight: 1 },
    { key: "coolant", weight: 1 },
    { key: "ltft_b1", weight: 1 },
    { key: "ltft_b2", weight: 1 },
    { key: "maf", weight: 1 },
    { key: "timing", weight: 1 },
    { key: "o2_b1s2", weight: 1 },
    { key: "o2_b2s2", weight: 1 },
    { key: "fuel_status", weight: 1 },
  ],
};

/** A preset as the `weights` record the logger and the scheduler take. */
export function presetWeights(name: PresetName): Record<string, number> {
  return Object.fromEntries(PRESETS[name].map((p) => [p.key, p.weight]));
}
