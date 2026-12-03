import { readFileSync } from "node:fs";

/** KGM_60 block 3 as read on 2026-12-02 (26 rows, slot 1 the newest), and "earlier read" variants of it. */
export const BLOCK3_JOB = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";
export const block3Sets = (): Record<string, unknown>[] =>
  JSON.parse(readFileSync(new URL("./data/kgm-block3-2026-12-02.json", import.meta.url), "utf8"));

const slotOf = (key: string): number | undefined => {
  const m = /_(\d+)(?:_\d+)?$/.exec(key);
  return m ? Number(m[1]) : undefined;
};

/**
 * The same buffer `k` writes earlier: slot i of the result is slot i+k of `sets`, and the last k
 * slots are rows that have since been pushed out (`lost`: made-up older rows).
 */
export function earlierRead(sets: Record<string, unknown>[], k: number, lost = true): Record<string, unknown>[] {
  const src = sets[0]!;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(src)) {
    const n = slotOf(key);
    if (n === undefined) out[key] = v;
    else if (n > k) out[key.replace(/_(\d+)((?:_\d+)?)$/, `_${n - k}$2`)] = v;
  }
  if (lost)
    for (const [key, v] of Object.entries(src)) {
      const n = slotOf(key);
      if (n === undefined || n <= 26 - k) continue;
      const rel = /RELATIVZEIT_BEGINN_WERT/.test(key);
      const km = /KM_STAND_WERT/.test(key);
      out[key] = rel ? Number(v) + 1 : km ? Number(v) - 8 : v;
    }
  return [out];
}

/** Every row replaced: other rel. times and km. */
export function allNew(sets: Record<string, unknown>[]): Record<string, unknown>[] {
  return [Object.fromEntries(Object.entries(sets[0]!).map(([k, v]) => [k, slotOf(k) === undefined ? v : /RELATIVZEIT_BEGINN_WERT/.test(k) ? Number(v) + 7 : /KM_STAND_WERT/.test(k) ? Number(v) - 16 : v]))];
}
