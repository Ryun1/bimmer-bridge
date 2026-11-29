import { SEVERITY, analyseJob, worstKind, type ServiceKind, type Telegram } from "./sgbdCode.js";

const FLAGGED: ReadonlySet<ServiceKind> = new Set(["write", "control", "define", "session"]);

/**
 * The control parameter of a `$30` InputOutputControlByLocalIdentifier request (the byte after
 * the local identifier), or null when the request does not hold it.
 */
function ioControlParameter(t: Telegram): number | null {
  const b = t.hex.split(" ").map((h) => parseInt(h, 16));
  if (b.length < 4) return null;
  // As classifyService: the short form's low six bits are the length, else a length byte follows
  // the header. A length byte of 0x30 must not be taken for the service.
  const shortLen = b[0]! & 0x3f;
  const at = shortLen !== 0 && shortLen === b.length - 3 ? 3 : b[3] === b.length - 4 ? 4 : -1;
  return at < 0 || b[at] !== 0x30 || b.length <= at + 2 ? null : b[at + 2]!;
}

/**
 * What a job's code sends, as a line of text, and whether it shows more than a read. Display
 * only: it decides nothing, and a clean result is not a proof.
 */
export function sendsText(codeBase64: string | null | undefined): { text: string; flagged: boolean } {
  if (codeBase64 === null || codeBase64 === undefined) return { text: "sends: code not returned", flagged: false };
  let a;
  try {
    a = analyseJob(Buffer.from(codeBase64, "base64"));
  } catch {
    return { text: "sends: not determined from the code", flagged: false };
  }
  const all: Telegram[] = [...a.sent, ...a.constants];
  if (all.length === 0) {
    return a.unresolved > 0
      ? { text: "sends: not determined from the code", flagged: false }
      : { text: "sends nothing the code shows", flagged: false };
  }
  const sentServices = new Set(a.sent.map((t) => t.service));
  const byService = new Map<number, Telegram>();
  for (const t of all) {
    const seen = byService.get(t.service);
    if (!seen || SEVERITY.indexOf(t.kind) < SEVERITY.indexOf(seen.kind)) byService.set(t.service, t);
  }
  const parts = [...byService.values()]
    .sort((x, y) => SEVERITY.indexOf(x.kind) - SEVERITY.indexOf(y.kind) || x.service - y.service)
    .map((t) => {
      const hex = t.service.toString(16).toUpperCase().padStart(2, "0");
      // $30 with parameter 01 asks the module to report its current state. Still flagged: the
      // flag is about the service, but the reader sees what the parameter asks.
      const io = all.filter((x) => x.service === 0x30);
      const report = t.service === 0x30 && io.every((x) => ioControlParameter(x) === 0x01) ? ", parameter 01 = report current state" : "";
      return `$${hex} ${t.name} (${t.kind}${report}${sentServices.has(t.service) ? ")" : "; in the code, not seen sent)"}`;
    });
  const worst = worstKind(all);
  const more = a.unresolved > 0 ? `; ${a.unresolved} other send${a.unresolved === 1 ? "" : "s"} not determined` : "";
  return { text: `sends ${parts.join(", ")}${more}`, flagged: worst !== null && FLAGGED.has(worst) };
}
