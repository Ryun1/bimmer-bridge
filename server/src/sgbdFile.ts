import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

/** The largest SGBD file the engine reads (sgbd.max_file_bytes in ediabasd/src/sgbd.zig). */
export const SGBD_MAX_BYTES = 32 * 1024 * 1024;

/**
 * The SHA-256 (lower-case hex) of the SGBD file `file` in the engine's Ecu folder `folder`, as this
 * Mac reads it now; null when it cannot be read as a plain file there. `file` is the name the
 * engine reported (describeFile's `file`), so anything but a plain name is refused. The open
 * follows no link and does not wait on a FIFO, as the engine's own reader (ecu_folder.zig).
 */
export function sgbdFileSha256(folder: string, file: string): string | null {
  if (!isAbsolute(folder) || file === "" || file === "." || file === ".." || basename(file) !== file) return null;
  let fd: number | undefined;
  try {
    fd = openSync(join(folder, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > SGBD_MAX_BYTES) return null;
    return createHash("sha256").update(readFileSync(fd)).digest("hex");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
