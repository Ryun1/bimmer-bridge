/**
 * The logger's PID presets with their scheduler weights (spike §3,
 * docs/history/spikes/2026-12-05-obd-logging-location-dashboard.md). Keys are `PIDS` keys (pids.ts).
 */
export type PresetName = "drive" | "warmup" | "trims";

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
  ],
  trims: [
    { key: "stft_b1", weight: 3 },
    { key: "stft_b2", weight: 3 },
    { key: "o2_b1s1", weight: 3 },
    { key: "o2_b2s1", weight: 3 },
    { key: "maf", weight: 2 },
    { key: "load", weight: 2 },
    { key: "ltft_b1", weight: 1 },
    { key: "ltft_b2", weight: 1 },
  ],
};

/** A preset as the `weights` record the logger and the scheduler take. */
export function presetWeights(name: PresetName): Record<string, number> {
  return Object.fromEntries(PRESETS[name].map((p) => [p.key, p.weight]));
}
