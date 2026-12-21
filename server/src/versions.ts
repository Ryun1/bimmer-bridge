/** Version numbers: comparing two, and the one in the server files on disk now. */

import { readFileSync } from "node:fs";

/** Compares `x.y.z` versions; null when either does not parse. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const parse = (v: string): number[] | null => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa === null || pb === null) return null;
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** The version in package.json (one level above src/ and dist/), read now; null when unreadable. */
export function diskVersion(
  readPkg: () => string = () => readFileSync(new URL("../package.json", import.meta.url), "utf8"),
): string | null {
  try {
    const pkg = JSON.parse(readPkg()) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}
