/**
 * Whether a tool may write its one output file there (car-compare.ts run, mcp-call.ts). Shared so
 * that both refuse the same paths, before anything is started.
 */
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * Why --out cannot take the output, or null: anything at the path (a dangling link included) is
 * refused, and its folder must exist and be writable.
 */
export function outProblem(out: string): string | null {
  try {
    lstatSync(out);
    return `--out ${out} exists: it is never overwritten`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return `--out ${out} cannot be checked (${(e as Error).message})`;
  }
  const folder = dirname(resolve(out));
  try {
    if (!statSync(folder).isDirectory()) return `--out ${out}: ${folder} is not a folder`;
    accessSync(folder, constants.W_OK);
  } catch (e) {
    return `--out ${out}: its folder ${folder} does not exist or cannot be written (${(e as Error).message})`;
  }
  return null;
}
