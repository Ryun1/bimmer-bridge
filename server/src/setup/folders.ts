/**
 * The two folders bimmer-bridge-setup writes into the engine's config: what a person means by the
 * path they typed or dragged in, whether a folder holds SGBD files, and the state folder's default.
 * Names only: no SGBD file is opened.
 */
import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

type Env = Record<string, string | undefined>;

/**
 * An absolute path from what a person typed, dragged into the terminal (spaces escaped with a
 * backslash, a space at the end) or passed as an option. A path in quotes is taken as it is.
 */
export function typedPath(answer: string, home: string, cwd: string): string {
  const text = answer.replace(/^\s+/, "");
  const quoted = /^(['"])(.*)\1\s*$/s.exec(text);
  // An escaped space at the end belongs to the name; one that is not is the terminal's.
  const path = quoted ? quoted[2]! : text.replace(/((?:\\.|[^\\\s])?)\s*$/s, "$1").replace(/\\(.)/gs, "$1");
  if (path === "~") return home;
  return resolve(cwd, path.startsWith("~/") ? join(home, path.slice(2)) : path);
}

/** The .prg and .grp files directly in `dir`, in any letter case, as the engine lists them (ediabasd/src/ecu_folder.zig); null when it is not a folder that can be read. */
export function countSgbd(dir: string): number | null {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  return names.filter((n) => /\.(prg|grp)$/i.test(n) && isFile(join(dir, n))).length;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The subfolder named Ecu, in any letter case, when it holds SGBD files: BMW Standard Tools keep them in EDIABAS/Ecu. */
export function ecuSubfolder(dir: string): string | null {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  const found = names.filter((n) => n.toLowerCase() === "ecu").map((n) => join(dir, n));
  return found.find((p) => (countSgbd(p) ?? 0) > 0) ?? null;
}

/** The engine's own default state folder (ediabasd/src/config.zig): an XDG_STATE_HOME that is not absolute does not count. */
export function defaultStateDir(env: Env, home: string): string {
  const xdg = env.XDG_STATE_HOME;
  return join(xdg !== undefined && xdg.startsWith("/") ? xdg : join(home, ".local", "state"), "bimmer-bridge");
}
