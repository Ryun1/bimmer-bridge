import { readFileSync } from "node:fs";

/**
 * Test helper: the RESULT / RESULTCOMMENT strings of an SGBD's info section, per job
 * (same BEST2 reading as tools/sgbd-sweep.ts parsePrg: header, job table at 0x88, every byte
 * after it XOR 0xF7). Kept here because server/'s tsconfig cannot import tools/.
 */
const XOR = 0xf7;
const ENTRY = 0x44;
const unxor = (b: Buffer) => Buffer.from(b.map((v) => v ^ XOR));

export function parseResultComments(buf: Buffer): Map<string, { name: string; comment: string }[]> {
  if (buf.length < 0xa0 || buf.toString("latin1", 0, 15) !== "@EDIABAS OBJECT") throw new Error("not an EDIABAS object file");
  const tableOffset = buf.readInt32LE(0x88);
  if (tableOffset < 0xa0 || tableOffset + 4 > buf.length) throw new Error("job table offset is outside the file");
  const count = buf.readInt32LE(tableOffset);
  if (count < 0 || tableOffset + 4 + count * ENTRY > buf.length) throw new Error("job count does not fit the file");
  const info = unxor(buf.subarray(tableOffset + 4 + count * ENTRY)).toString("latin1");

  const out = new Map<string, { name: string; comment: string }[]>();
  let job: string | null = null;
  let cur: { name: string; comment: string } | null = null;
  for (const s of info.split(/[\0\r\n]/)) {
    if (s.startsWith("JOBNAME:")) {
      job = s.slice(8).toUpperCase();
      cur = null;
    } else if (s.startsWith("RESULT:") && job !== null) {
      cur = { name: s.slice(7), comment: "" };
      const list = out.get(job) ?? [];
      list.push(cur);
      out.set(job, list);
    } else if (s.startsWith("RESULTCOMMENT:") && cur !== null) {
      cur.comment += (cur.comment ? " " : "") + s.slice(14);
    }
  }
  return out;
}

export const readResultComments = (path: string) => parseResultComments(readFileSync(path));
