/**
 * How a dev script that is also imported by its tests (car-compare.ts, mcp-call.ts, telegrams.ts) knows it is
 * the script. Shared so that neither does nothing and exits 0 when the check cannot be made.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Whether this file runs as the script. A Node without import.meta.main (before 24.2) must not
 * exit 0 having done nothing: run as the script there, it is refused (ruling P6-R4).
 */
export function entryMode(isMain: boolean | undefined, argv1: string | undefined, self: string): "run" | "imported" | "unsupported" {
  if (isMain !== undefined) return isMain ? "run" : "imported";
  // Real paths on both sides: a symbolic link to the script is the script.
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return argv1 !== undefined && real(argv1) === real(self) ? "unsupported" : "imported";
}

/**
 * Runs `main` with the command line when the module whose `import.meta` this is runs as the
 * script; sets the exit code from what it returns (1 for anything thrown, printed to stderr).
 */
export function startScript(meta: ImportMeta, name: string, main: (argv: string[]) => Promise<number>): void {
  const mode = entryMode((meta as { main?: boolean }).main, process.argv[1], fileURLToPath(meta.url));
  if (mode === "unsupported") {
    console.error(`${name} needs Node 24.2 or later (import.meta.main); nothing was run`);
    process.exitCode = 1;
  } else if (mode === "run") {
    main(process.argv.slice(2)).then(
      (code) => (process.exitCode = code),
      (e: unknown) => {
        console.error(e instanceof Error ? e.message : String(e));
        process.exitCode = 1;
      },
    );
  }
}
