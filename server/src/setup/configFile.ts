/**
 * The engine's config file as bimmer-bridge-setup writes it: checked under another name first, then
 * put in place without ever replacing a file.
 */
import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The config's text: strict JSON, as the engine reads it. */
export function configText(ecuPath: string, stateDir: string): string {
  return `${JSON.stringify({ ecuPath, stateDir }, null, 2)}\n`;
}

/** Whether anything has this name, a link whose target is missing included. */
export function configThere(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

export type Placed = { placed: true } | { placed: false; why: string };

/**
 * Writes `text` beside `path`, asks `accept` about that file (null: good, else why not), and gives
 * it the name `path` only when it is good and nothing has the name. No other file is left behind.
 */
export async function placeConfig(path: string, text: string, accept: (temp: string) => Promise<string | null>): Promise<Placed> {
  const dir = dirname(path);
  const temp = join(dir, `.config-new-${process.pid}-${randomBytes(6).toString("hex")}.json`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
  } catch (e) {
    remove(temp);
    return { placed: false, why: `could not write in ${dir} (${codeOf(e)})` };
  }
  try {
    const why = await accept(temp);
    if (why !== null) return { placed: false, why };
    try {
      linkSync(temp, path);
    } catch (e) {
      return { placed: false, why: codeOf(e) === "EEXIST" ? `${path} is there already; it was not changed` : `could not write ${path} (${codeOf(e)})` };
    }
    return { placed: true };
  } finally {
    remove(temp);
  }
}

function remove(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // It was never made.
  }
}

/** An error's code (ENOENT), else its text. */
export function codeOf(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : String(e);
}
