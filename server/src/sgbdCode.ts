// Replays an SGBD job's BEST2 bytecode to find the diagnostic requests it sends.
// Erasable TypeScript only: tools/sgbd-sweep.ts runs this under Node type stripping.

/**
 * write: changes stored data or the ECU's state (write, clear, reset, security, download).
 * control: input/output control and routines. define: a dynamic read definition ($2C), which
 * sets what a later $21 reads and lasts until the session ends. session: a diagnostic session
 * other than the default.
 */
export type ServiceKind = "read" | "write" | "control" | "define" | "session" | "other";

/** KWP2000 (ISO 14230-3, BMW) and UDS (ISO 14229) request services. */
const SERVICES: Record<number, { name: string; kind: ServiceKind }> = {
  0x10: { name: "StartDiagnosticSession", kind: "session" },
  0x11: { name: "ECUReset", kind: "write" },
  0x12: { name: "ReadFreezeFrameData", kind: "read" },
  0x13: { name: "ReadDiagnosticTroubleCodes", kind: "read" },
  0x14: { name: "ClearDiagnosticInformation", kind: "write" },
  0x17: { name: "ReadStatusOfDiagnosticTroubleCodes", kind: "read" },
  0x18: { name: "ReadDiagnosticTroubleCodesByStatus", kind: "read" },
  0x19: { name: "ReadDTCInformation", kind: "read" },
  0x1a: { name: "ReadECUIdentification", kind: "read" },
  0x20: { name: "StopDiagnosticSession", kind: "session" },
  0x21: { name: "ReadDataByLocalIdentifier", kind: "read" },
  0x22: { name: "ReadDataByCommonIdentifier", kind: "read" },
  0x23: { name: "ReadMemoryByAddress", kind: "read" },
  0x27: { name: "SecurityAccess", kind: "write" },
  0x28: { name: "DisableNormalMessageTransmission", kind: "write" },
  0x29: { name: "EnableNormalMessageTransmission", kind: "write" },
  0x2c: { name: "DynamicallyDefineLocalIdentifier", kind: "define" },
  0x2e: { name: "WriteDataByCommonIdentifier", kind: "write" },
  0x2f: { name: "InputOutputControlByCommonIdentifier", kind: "control" },
  0x30: { name: "InputOutputControlByLocalIdentifier", kind: "control" },
  0x31: { name: "StartRoutineByLocalIdentifier", kind: "control" },
  0x32: { name: "StopRoutineByLocalIdentifier", kind: "control" },
  0x33: { name: "RequestRoutineResultsByLocalIdentifier", kind: "control" },
  0x34: { name: "RequestDownload", kind: "write" },
  0x35: { name: "RequestUpload", kind: "write" },
  0x36: { name: "TransferData", kind: "write" },
  0x37: { name: "RequestTransferExit", kind: "write" },
  0x38: { name: "StartRoutineByAddress", kind: "control" },
  0x39: { name: "StopRoutineByAddress", kind: "control" },
  0x3a: { name: "RequestRoutineResultsByAddress", kind: "control" },
  0x3b: { name: "WriteDataByLocalIdentifier", kind: "write" },
  0x3d: { name: "WriteMemoryByAddress", kind: "write" },
  0x3e: { name: "TesterPresent", kind: "read" },
  0x83: { name: "AccessTimingParameters", kind: "session" },
  0x85: { name: "ControlDTCSetting", kind: "write" },
  0x86: { name: "ResponseOnEvent", kind: "write" },
  0x87: { name: "LinkControl", kind: "session" },
};

/** Worst first: a job's kind is the worst kind among its requests. */
export const SEVERITY: ServiceKind[] = ["write", "control", "session", "define", "other", "read"];

export interface Telegram {
  hex: string;
  service: number;
  name: string;
  kind: ServiceKind;
  /** The length in the header matches the bytes present; false when the job appends the rest. */
  lengthOk: boolean;
}

/** A request seen at a send (`exact`: its format byte and service byte came from what the replay could follow). */
export interface SentTelegram extends Telegram {
  exact: boolean;
  /** The request as replayed; a byte the replay could not follow is 0 here and false in `known`. */
  bytes: number[];
  /** One flag per byte of `bytes`: the replay knew where that byte came from. */
  known: boolean[];
  /**
   * True when the request's length is unknown: a string the replay could not follow (an argument,
   * say) was copied, appended or pasted in, so more bytes than `bytes` may be sent.
   */
  tailUnknown: boolean;
}
const hexOf = (bytes: ArrayLike<number>) =>
  Array.from(bytes, (v) => v.toString(16).toUpperCase().padStart(2, "0")).join(" ");

/** The service of one request, and what kind of service it is. */
export function classifyService(t: ArrayLike<number>): Telegram {
  return classifyAt(t).telegram;
}

/**
 * classifyService, and the index the service byte was read from. With `known` (one flag per
 * byte, from the replay), a byte the replay could not follow is never taken as the service.
 */
function classifyAt(t: ArrayLike<number>, known?: boolean[]): { telegram: Telegram; at: number } {
  const bytes = Array.from(t);
  const isKnown = (i: number) => known === undefined || known[i] === true;
  // Short form: the format byte's low six bits are the length. Otherwise a length byte follows
  // the header (always when those bits are 0; 0xB8 always; some SGBDs set both).
  const shortLen = bytes[0]! & 0x3f;
  const shortOk = shortLen !== 0 && shortLen === bytes.length - 3;
  const longOk = bytes[3] === bytes.length - 4;
  const lengthByteForm = !shortOk && (shortLen === 0 || bytes[0] === 0xb8 || longOk);
  const read = (at: number, lengthOk: boolean) => {
    const service = bytes[at] ?? -1;
    const svc = SERVICES[service];
    let kind: ServiceKind = svc?.kind ?? "other";
    // The default session (KWP 0x81, UDS 0x01) changes nothing.
    if (service === 0x10 && (bytes[at + 1] === 0x81 || bytes[at + 1] === 0x01)) kind = "read";
    return { telegram: { hex: hexOf(bytes), service, name: svc?.name ?? "unknown", kind, lengthOk }, at };
  };
  if (!lengthByteForm) return read(3, shortOk);
  if (longOk && isKnown(3)) return read(4, true);
  // A length byte that does not fit: either it is inserted later and the service follows the
  // header (80 12 F1 2C 10), or it is there and the job appends its bytes (B8 21 F1 03 17).
  // A length byte can equal a service ID (0x12, 0x21, ...), so take the worse known reading.
  const readings = [read(3, false), read(4, false)].filter((r) => isKnown(r.at) && SERVICES[r.telegram.service] !== undefined);
  if (readings.length === 0) return read(4, false);
  return readings.sort((a, b) => SEVERITY.indexOf(a.telegram.kind) - SEVERITY.indexOf(b.telegram.kind))[0]!;
}

/** A request from the tester: format byte with the top bit set, source 0xF1. */
const looksLikeRequest = (d: ArrayLike<number>) => d.length >= 4 && (d[0]! & 0x80) !== 0 && d[2] === 0xf1;

// ---- BEST2 code: operands, registers and a straight-line replay ----

/** Operand modes (EdiabasNet.OpAddrMode). */
const M = { None: 0, RegS: 1, RegAb: 2, RegI: 3, RegL: 4, Imm8: 5, Imm16: 6, Imm32: 7, ImmStr: 8, IdxImm: 9, IdxReg: 10, IdxRegImm: 11, IdxImmLenImm: 12, IdxImmLenReg: 13, IdxRegLenImm: 14, IdxRegLenReg: 15 } as const;

interface Operand {
  mode: number;
  /** Register (Reg* and the string of Idx* modes). */
  r?: number;
  /** Index register (IdxReg, IdxRegImm, IdxRegLen*). */
  ri?: number;
  /** Length register (Idx*LenReg). */
  rl?: number;
  /** Immediate value, index (IdxImm*), increment (IdxRegImm). */
  imm?: number;
  /** Length (Idx*LenImm). */
  len?: number;
  str?: number[];
}

/** One operand at `pos`, as EdiabasNet.GetOpArg reads it; null past the end of the code. */
function readOperand(code: Buffer, pos: number, mode: number): [Operand, number] | null {
  const need = (n: number) => pos + n <= code.length;
  switch (mode) {
    case M.None:
      return [{ mode }, pos];
    case M.RegS:
    case M.RegAb:
    case M.RegI:
    case M.RegL:
      return need(1) ? [{ mode, r: code[pos]! }, pos + 1] : null;
    case M.Imm8:
      return need(1) ? [{ mode, imm: code[pos]! }, pos + 1] : null;
    case M.Imm16:
      return need(2) ? [{ mode, imm: code.readUInt16LE(pos) }, pos + 2] : null;
    case M.Imm32:
      return need(4) ? [{ mode, imm: code.readUInt32LE(pos) }, pos + 4] : null;
    case M.ImmStr: {
      if (!need(2)) return null;
      const n = code.readInt16LE(pos);
      if (n < 0 || !need(2 + n)) return null;
      return [{ mode, str: Array.from(code.subarray(pos + 2, pos + 2 + n)) }, pos + 2 + n];
    }
    case M.IdxImm:
      return need(3) ? [{ mode, r: code[pos]!, imm: code.readUInt16LE(pos + 1) }, pos + 3] : null;
    case M.IdxReg:
      return need(2) ? [{ mode, r: code[pos]!, ri: code[pos + 1]! }, pos + 2] : null;
    case M.IdxRegImm:
      return need(4) ? [{ mode, r: code[pos]!, ri: code[pos + 1]!, imm: code.readUInt16LE(pos + 2) }, pos + 4] : null;
    case M.IdxImmLenImm:
      return need(5) ? [{ mode, r: code[pos]!, imm: code.readUInt16LE(pos + 1), len: code.readUInt16LE(pos + 3) }, pos + 5] : null;
    case M.IdxImmLenReg:
      return need(4) ? [{ mode, r: code[pos]!, imm: code.readUInt16LE(pos + 1), rl: code[pos + 3]! }, pos + 4] : null;
    case M.IdxRegLenImm:
      return need(4) ? [{ mode, r: code[pos]!, ri: code[pos + 1]!, len: code.readUInt16LE(pos + 2) }, pos + 4] : null;
    case M.IdxRegLenReg:
      return need(3) ? [{ mode, r: code[pos]!, ri: code[pos + 1]!, rl: code[pos + 2]! }, pos + 3] : null;
    default:
      return null;
  }
}

/** The last opcode there is (EdiabasNet.OcList; the engine's run.zig). */
const LAST_OPCODE = 0xb7;
/**
 * Opcodes reading stops at, as at one that does not exist: the plugin calls (plink, pcall, plinkv,
 * pjtsr), which leave the job's own code, and xopen to xrecvex, which the engine does not run.
 */
const STOPS_READING = new Set([0x9f, 0xa0, 0xa2, 0xa9, 0xaf, 0xb0, 0xb1, 0xb2, 0xb3, 0xb4]);
/**
 * jtsr and ret: a subroutine changes registers the code after its call keeps, and the replay does
 * not go into one (the engine runs neither). Code with one is read on but is not followed.
 */
const SUBROUTINE = new Set([0x0c, 0x0d]);
const MAX_STR = 4096;
const OP = { move: 0x00, clear: 0x01, subb: 0x03, adds: 0x04, push: 0x1e, pop: 0x1f, scat: 0x21, scut: 0x22, spaste: 0x24, serase: 0x25, xsend: 0x2a, xsendf: 0x2b, xraw: 0x75, xsendr: 0x84 } as const;
/**
 * Opcodes whose first operand is a near address (EdiabasNet's Arg0IsNearAddress; the engine's
 * run.zig): an imm32 there is relative to the next instruction. The jumps, and etag, which jumps
 * over a result that was not asked for.
 */
const NEAR = new Set([0x0b, 0x0c, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x41, 0x47, 0x48, 0x5a, 0x5b, 0x5c, 0x5d, 0x5e, 0x5f]);
/** Opcodes the next instruction is never reached from: jump and eoj. */
const NO_NEXT = new Set([0x0b, 0x1d]);
/** Opcodes that never change their first operand: compares, jumps, results, push, sends that only read it. */
const KEEPS_ARG0 = new Set([
  0x02, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x1c, 0x1d, 0x1e, 0x20,
  0x2b, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3f, 0x41, 0x47, 0x48, 0x4b, 0x4c, 0x4d, 0x5a, 0x5b, 0x5c, 0x5d, 0x5e,
  0x5f, 0x6a, 0x6b, 0x81, 0x82,
  // ergsysi, iupdate, irange, iincpos, tabseeku, fcomp, ppush, ppushflt, ppushy, tabsetex, generr, waitex
  0x95, 0x97, 0x98, 0x99, 0x9a, 0xa1, 0xa3, 0xa5, 0xa7, 0xaa, 0xac, 0xae,
]);

/** String registers S0-S7 (0x1C-0x23) and S8-SF (0x2C-0x33). */
const isStr = (r: number) => (r >= 0x1c && r <= 0x23) || (r >= 0x2c && r <= 0x33);
const STR_REGISTERS = Array.from({ length: 256 }, (_, r) => r).filter(isStr);
/**
 * Byte offset and width of a byte/int/long register in the one 32-byte file they share (EdiabasLib):
 * B0-BF 00-0F, B10-B1F 80-8F (bytes 16-31); I0-I7 10-17, I8-IF 90-97; L0-L3 18-1B, L4-L7 98-9B.
 */
function numReg(r: number): { at: number; width: number } | null {
  if (r <= 0x0f) return { at: r, width: 1 };
  if (r >= 0x80 && r <= 0x8f) return { at: 16 + (r - 0x80), width: 1 };
  if (r >= 0x10 && r <= 0x17) return { at: (r - 0x10) * 2, width: 2 };
  if (r >= 0x90 && r <= 0x97) return { at: (8 + r - 0x90) * 2, width: 2 };
  if (r >= 0x18 && r <= 0x1b) return { at: (r - 0x18) * 4, width: 4 };
  if (r >= 0x98 && r <= 0x9b) return { at: (4 + r - 0x98) * 4, width: 4 };
  return null;
}

/** A string register's bytes, each with whether the replay could follow where it came from. */
interface Str {
  bytes: number[];
  known: boolean[];
  /** The length is unknown: bytes the replay could not see may follow (or be missing). */
  tail?: boolean;
}
const allKnown = (bytes: number[]): Str => ({ bytes, known: bytes.map(() => true) });
const noneKnown = (bytes: number[]): Str => ({ bytes, known: bytes.map(() => false) });

/**
 * The version of this file's analyser, part of the pre-flight cache stamp (`preflightStamp`): a
 * cache saved under another version is dropped. Any change to what `analyseJob` returns for a
 * job's code (and so to a verdict) must bump it.
 */
export const ANALYSER_VERSION = 2;

/** What one replay of the code sees at its sends. */
interface Sends {
  /** The request at each send, in code order. */
  sent: SentTelegram[];
  /** Sends whose request is not request-shaped (DS2) or whose service byte the replay could not follow. */
  unresolved: number;
}

export interface JobAnalysis extends Sends {
  /** Every request-shaped immediate string in the code, sent or not. */
  constants: Telegram[];
  /**
   * The same sends on every path: the replay again, with every register unknown at each jump
   * target, since the jump may bring other values there. `sent` holds the values of the code read
   * in order alone; only what stands here too may be taken as what is sent.
   */
  onEveryPath: Sends;
  /**
   * Every instruction that can be reached was read: there is code, it ends in one the next is
   * never reached from (an eoj or a jump), every jump goes to an instruction that was read, and
   * no subroutine is called.
   */
  followed: boolean;
}

interface Instruction {
  pc: number;
  op: number;
  x: Operand;
  y: Operand;
}

/** The code's instructions in order, up to the first that cannot be read; its jump targets; and `followed` (JobAnalysis). */
function decodeJob(code: Buffer): { instructions: Instruction[]; targets: ReadonlySet<number>; followed: boolean } {
  const instructions: Instruction[] = [];
  const starts = new Set<number>();
  const targets = new Set<number>();
  let known = true;
  let pc = 0;
  while (pc + 2 <= code.length) {
    const op = code[pc]!;
    if (op > LAST_OPCODE || STOPS_READING.has(op)) break;
    const a0 = readOperand(code, pc + 2, code[pc + 1]! >> 4);
    if (!a0) break;
    const a1 = readOperand(code, a0[1], code[pc + 1]! & 0x0f);
    if (!a1) break;
    starts.add(pc);
    instructions.push({ pc, op, x: a0[0], y: a1[0] });
    pc = a1[1];
    if (SUBROUTINE.has(op)) known = false;
    if (!NEAR.has(op)) continue;
    // A target taken from a register is not known here.
    if (a0[0].mode === M.Imm32) targets.add(pc + (a0[0].imm! | 0));
    else known = false;
  }
  // Whether the instruction where reading stopped can be reached from the one before it: bytes
  // after the last eoj (padding, the file's next part) are not the job's.
  let reached = true;
  for (const i of instructions) reached = (reached || targets.has(i.pc)) && !NO_NEXT.has(i.op);
  return { instructions, targets, followed: known && !reached && [...targets].every((t) => starts.has(t)) };
}

/**
 * What a job's code sends: its code replayed in order, jumps not followed (`sent`), and again with
 * nothing kept across a jump target (`onEveryPath`).
 */
export function analyseJob(code: Buffer): JobAnalysis {
  const { instructions, targets, followed } = decodeJob(code);
  const constants = instructions.flatMap(({ x, y }) => [x, y].flatMap((o) => (o.mode === M.ImmStr && looksLikeRequest(o.str!) ? [classifyService(o.str!)] : [])));
  return { ...replay(instructions, new Set()), constants, onEveryPath: replay(instructions, targets), followed };
}

/**
 * Replays instructions in order (jumps not followed) to see the request at each send: string
 * registers (each byte known or not), the shared byte/int/long register file, the stack,
 * `move`/`scat`/`clear` into whole or indexed strings, `spaste`/`serase`/`scut`, `adds`/`subb`
 * on known numbers, and the sends `xsend`/`xraw` (request in the second operand) and `xsendf`
 * (first). Anything else that may write a register makes it unknown, and at each address in
 * `forgetAt` every register and the stack are. A send is `exact` when its format byte and its
 * service byte are known.
 */
function replay(instructions: readonly Instruction[], forgetAt: ReadonlySet<number>): Sends {
  const file = new Uint8Array(32);
  const known = new Uint8Array(32);
  const S = new Map<number, Str>();
  const stack: (number | null)[] = [];
  const out: Sends = { sent: [], unresolved: 0 };

  const getNum = (r: number): number | null => {
    const n = numReg(r);
    if (!n) return null;
    let v = 0;
    for (let k = n.width - 1; k >= 0; k--) {
      if (!known[n.at + k]) return null;
      v = v * 256 + file[n.at + k]!;
    }
    return v;
  };
  const setNum = (r: number, v: number | null) => {
    const n = numReg(r);
    if (!n) return;
    for (let k = 0; k < n.width; k++) {
      file[n.at + k] = v === null ? 0 : Math.floor(v / 256 ** k) & 0xff;
      known[n.at + k] = v === null ? 0 : 1;
    }
  };
  const getStr = (r: number): Str => S.get(r) ?? { bytes: [], known: [] };
  const copy = (x: Str): Str => ({ bytes: [...x.bytes], known: [...x.known], ...(x.tail ? { tail: true } : {}) });
  const cap = (x: Str): Str => (x.bytes.length > MAX_STR ? { bytes: x.bytes.slice(0, MAX_STR), known: x.known.slice(0, MAX_STR), tail: true } : x);
  /** Every byte unknown and the length unknown too. */
  const lost = (bytes: number[]): Str => ({ ...noneKnown(bytes), tail: true });
  const taint = (r: number) => {
    if (isStr(r)) S.set(r, lost(getStr(r).bytes));
    else setNum(r, null);
  };
  /** Index and length of an indexed operand; null when a register they come from is unknown. */
  const span = (o: Operand): { idx: number; len: number | null } | null => {
    let idx: number | null = o.imm ?? 0;
    if (o.ri !== undefined) {
      const base = getNum(o.ri);
      idx = base === null ? null : base + (o.mode === M.IdxRegImm ? (o.imm ?? 0) : 0);
    }
    let len: number | null = o.len ?? null;
    if (o.rl !== undefined) len = getNum(o.rl);
    if (idx === null || (o.rl !== undefined && len === null)) return null;
    return { idx, len: o.mode === M.IdxImm || o.mode === M.IdxReg || o.mode === M.IdxRegImm ? 1 : len };
  };
  /** The bytes an operand gives as a source. */
  const value = (o: Operand): Str => {
    switch (o.mode) {
      case M.ImmStr:
        return allKnown(o.str!);
      case M.RegS:
        return copy(getStr(o.r!));
      case M.RegAb:
      case M.RegI:
      case M.RegL: {
        const n = numReg(o.r!);
        if (!n) return { bytes: [], known: [] };
        const v = getNum(o.r!);
        const bytes = Array.from({ length: n.width }, (_, k) => (v === null ? 0 : Math.floor(v / 256 ** k) & 0xff));
        return v === null ? noneKnown(bytes) : allKnown(bytes);
      }
      case M.Imm8:
        return allKnown([o.imm! & 0xff]);
      case M.Imm16:
        return allKnown([o.imm! & 0xff, (o.imm! >> 8) & 0xff]);
      case M.Imm32:
        return allKnown([0, 1, 2, 3].map((k) => Math.floor(o.imm! / 256 ** k) & 0xff));
      default: {
        if (o.r === undefined || !isStr(o.r)) return { bytes: [], known: [] };
        const src = getStr(o.r);
        const sp = span(o);
        if (!sp) return lost([0]);
        if (sp.idx > MAX_STR) return lost([0]);
        const end = sp.len === null ? src.bytes.length : sp.idx + Math.min(sp.len, MAX_STR);
        const bytes: number[] = [];
        const kn: boolean[] = [];
        for (let k = sp.idx; k < end; k++) {
          bytes.push(src.bytes[k] ?? 0);
          kn.push(src.known[k] ?? false);
        }
        // To the end of a string whose length is unknown, or past its known bytes: length unknown.
        return src.tail && (sp.len === null || end > src.bytes.length) ? { bytes, known: kn, tail: true } : { bytes, known: kn };
      }
    }
  };
  const num = (o: Operand): number | null => {
    if (o.mode === M.RegAb || o.mode === M.RegI || o.mode === M.RegL) return getNum(o.r!);
    if (o.mode === M.Imm8 || o.mode === M.Imm16 || o.mode === M.Imm32) return o.imm!;
    const v = value(o);
    if (v.bytes.length === 0 || v.bytes.length > 4 || v.known.some((k) => !k)) return null;
    return v.bytes.reduceRight((acc, b) => acc * 256 + b, 0);
  };
  /** Writes `v` into the first operand: a whole register or bytes of an indexed string. */
  const store = (dst: Operand, v: Str) => {
    if (dst.mode === M.RegS) {
      S.set(dst.r!, cap(copy(v)));
    } else if (dst.mode === M.RegAb || dst.mode === M.RegI || dst.mode === M.RegL) {
      const ok = v.bytes.length > 0 && v.known.slice(0, 4).every((k) => k);
      setNum(dst.r!, ok ? v.bytes.slice(0, 4).reduceRight((acc, b) => acc * 256 + b, 0) : null);
    } else if (dst.mode >= M.IdxImm && dst.r !== undefined && isStr(dst.r)) {
      const t = copy(getStr(dst.r));
      const sp = span(dst);
      if (!sp || sp.idx > 4096) {
        S.set(dst.r, lost(t.bytes));
        return;
      }
      if (v.tail) t.tail = true;
      const n = sp.len === null ? v.bytes.length : Math.min(sp.len, v.bytes.length);
      while (t.bytes.length < sp.idx) {
        t.bytes.push(0);
        t.known.push(false);
      }
      for (let k = 0; k < n; k++) {
        t.bytes[sp.idx + k] = v.bytes[k]!;
        t.known[sp.idx + k] = v.known[k]!;
      }
      S.set(dst.r, cap(t));
    }
  };
  /** spaste / serase: insert at or remove from the index of an indexed string operand. */
  const edit = (dst: Operand, f: (t: Str, idx: number) => Str) => {
    if (dst.r === undefined || !isStr(dst.r)) return;
    const t = copy(getStr(dst.r));
    const sp = span(dst);
    S.set(dst.r, sp ? cap(f(t, Math.min(sp.idx, t.bytes.length))) : lost(t.bytes));
  };
  const send = (req: Operand) => {
    const v = value(req);
    if (!looksLikeRequest(v.bytes)) {
      out.unresolved++;
      return;
    }
    const { telegram, at } = classifyAt(v.bytes, v.known);
    // A service byte the replay could not follow says nothing about the request: count it as
    // unresolved and leave the job to its constants (or to the unresolved list).
    if (v.known[at] !== true) {
      out.unresolved++;
      return;
    }
    out.sent.push({ ...telegram, exact: v.known[0] === true, bytes: [...v.bytes], known: v.bytes.map((_, i) => v.known[i] === true), tailUnknown: v.tail === true });
  };

  const forget = () => {
    known.fill(0);
    stack.length = 0;
    for (const r of STR_REGISTERS) taint(r);
  };

  for (const { pc, op, x, y } of instructions) {
    if (forgetAt.has(pc)) forget();
    if (op === OP.move) store(x, value(y));
    else if (op === OP.clear) {
      if (x.mode === M.RegS) S.set(x.r!, { bytes: [], known: [] });
      else if (x.r !== undefined) setNum(x.r, 0);
    } else if (op === OP.scat && x.mode === M.RegS) {
      const t = getStr(x.r!);
      const v = value(y);
      S.set(x.r!, cap({ bytes: [...t.bytes, ...v.bytes], known: [...t.known, ...v.known], ...(t.tail || v.tail ? { tail: true } : {}) }));
    } else if (op === OP.spaste) {
      const v = value(y);
      edit(x, (t, i) => ({ bytes: [...t.bytes.slice(0, i), ...v.bytes, ...t.bytes.slice(i)], known: [...t.known.slice(0, i), ...v.known, ...t.known.slice(i)], ...(t.tail || v.tail ? { tail: true } : {}) }));
    } else if (op === OP.serase) {
      const n = num(y);
      edit(x, (t, i) => (n === null ? lost(t.bytes) : { bytes: [...t.bytes.slice(0, i), ...t.bytes.slice(i + n)], known: [...t.known.slice(0, i), ...t.known.slice(i + n)], ...(t.tail ? { tail: true } : {}) }));
    } else if (op === OP.scut && x.mode === M.RegS) {
      const n = num(y);
      const t = getStr(x.r!);
      S.set(x.r!, n === null ? lost(t.bytes) : { bytes: t.bytes.slice(0, Math.max(0, t.bytes.length - n)), known: t.known.slice(0, Math.max(0, t.bytes.length - n)), ...(t.tail ? { tail: true } : {}) });
    } else if ((op === OP.adds || op === OP.subb) && x.r !== undefined && numReg(x.r) && x.mode !== M.RegS) {
      const a = getNum(x.r);
      const b = num(y);
      const size = 256 ** numReg(x.r)!.width;
      setNum(x.r, a === null || b === null ? null : ((((op === OP.adds ? a + b : a - b) % size) + size) % size));
    } else if (op === OP.push) stack.push(num(x));
    else if (op === OP.pop && x.r !== undefined) setNum(x.r, stack.pop() ?? null);
    else if (op === OP.xsend || op === OP.xraw) {
      send(y);
      if (x.r !== undefined) taint(x.r);
    } else if (op === OP.xsendf) send(x);
    else if (op === OP.xsendr) out.unresolved++;
    else if (!KEEPS_ARG0.has(op) && x.r !== undefined) taint(x.r);
  }
  return out;
}

/** A job's kind: the worst kind among the given requests; null when there are none. */
export const worstKind = (ts: Telegram[]): ServiceKind | null => SEVERITY.find((k) => ts.some((t) => t.kind === k)) ?? null;
