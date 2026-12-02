/** Which side of the bridge (the Mac server or the agent in the VM) is the older one, from version numbers. */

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

export type OlderSide = "mac" | "agent" | "unknown";

/** The policy versions decide when both are known and differ; otherwise the server versions. */
export function olderSide(o: {
  macVersion: string;
  agentVersion: string;
  macPolicyVersion: number | null;
  agentPolicyVersion: number | null;
}): OlderSide {
  const { macPolicyVersion: mp, agentPolicyVersion: ap } = o;
  if (mp !== null && ap !== null && mp !== ap) return mp < ap ? "mac" : "agent";
  const c = compareVersions(o.macVersion, o.agentVersion);
  return c === -1 ? "mac" : c === 1 ? "agent" : "unknown";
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
