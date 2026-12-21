/**
 * The engine pin (docs/install.md): scripts/update-mac.sh writes engine-pin.json at the repo root after
 * it builds the Zig ediabasd, with that binary's real path and SHA-256. Before each start of an
 * engine the Mac checks the binary against it: a pinned path that hashes differently is refused,
 * and so is the checkout's Zig build output when there is no pin for it (any other `zig build` in
 * ediabasd/ makes the bridge refuse until scripts/update-mac.sh runs again). Every other engine path
 * (the .NET reference, a replay build, a rehearsal engine) is not pinned and runs.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** The one binary scripts/update-mac.sh builds and pins: the checkout's Zig build output. */
export const PINNED_ENGINE_PATH = fileURLToPath(new URL("../../ediabasd/zig-out/bin/ediabasd", import.meta.url));

/** Where scripts/update-mac.sh writes the pin (git-ignored). */
export const DEFAULT_ENGINE_PIN_PATH = fileURLToPath(new URL("../../engine-pin.json", import.meta.url));

const PIN = z.object({
  version: z.literal(1),
  engines: z.array(
    z.object({
      path: z.string(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      commit: z.string(),
      pinnedAt: z.string(),
    }),
  ),
});

export type EnginePinCheck = { ok: true; pinned: { commit: string; pinnedAt: string } | null } | { ok: false; message: string };

const RUN_UPDATE = "Nothing was sent. Tell the user to run scripts/update-mac.sh and restart Claude.";

/** The real path, or null when there is nothing there (or it cannot be resolved). */
function realPath(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

/** The pin file's engines, or why there are none to use. */
function readPin(pinPath: string): z.infer<typeof PIN>["engines"] | { why: string } {
  let text: string;
  try {
    text = readFileSync(pinPath, "utf8");
  } catch {
    return { why: `no file at ${pinPath}` };
  }
  try {
    const parsed = PIN.safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data.engines;
  } catch {
    // not JSON
  }
  return { why: "it does not parse" };
}

/**
 * Judges `binary` (as the engine would be started) against the pin. A binary that does not exist is
 * not judged here (`pinned: null`): the spawn reports it as it always has. Read fresh on every call,
 * so a pin scripts/update-mac.sh writes while the server runs counts at the next start.
 */
export function checkEnginePin(binary: string, o: { pinPath?: string; pinnedPath?: string } = {}): EnginePinCheck {
  const real = realPath(binary);
  if (real === null) return { ok: true, pinned: null };
  const pinPath = o.pinPath ?? DEFAULT_ENGINE_PIN_PATH;
  const pin = readPin(pinPath);
  const entry = Array.isArray(pin) ? pin.find((e) => realPath(e.path) === real) : undefined;
  if (entry) {
    let got: string;
    try {
      got = createHash("sha256").update(readFileSync(real)).digest("hex");
    } catch {
      // A file that cannot be read cannot be the pinned build.
      got = "unreadable";
    }
    if (got === entry.sha256) return { ok: true, pinned: { commit: entry.commit, pinnedAt: entry.pinnedAt } };
    return {
      ok: false,
      message:
        `ediabasd at ${real} is not the build scripts/update-mac.sh pinned: its SHA-256 starts ${got.slice(0, 12)}, the pin (commit ${entry.commit}) says ${entry.sha256.slice(0, 12)}. ` +
        `Something rebuilt or replaced it since. ${RUN_UPDATE}`,
    };
  }
  if (real === realPath(o.pinnedPath ?? PINNED_ENGINE_PATH)) {
    const why = Array.isArray(pin) ? "it has no entry for this path" : pin.why;
    return { ok: false, message: `ediabasd at ${real} is the checkout's build, which only scripts/update-mac.sh may pin, and there is no pin for it (${why}). ${RUN_UPDATE}` };
  }
  return { ok: true, pinned: null };
}
