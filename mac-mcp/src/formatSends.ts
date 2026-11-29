import { SEVERITY, analyseJob, worstKind, type ServiceKind, type Telegram } from "./sgbdCode.js";

const FLAGGED: ReadonlySet<ServiceKind> = new Set(["write", "control", "define", "session"]);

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
      return `$${hex} ${t.name} (${t.kind}${sentServices.has(t.service) ? ")" : "; in the code, not seen sent)"}`;
    });
  const worst = worstKind(all);
  const more = a.unresolved > 0 ? `; ${a.unresolved} other send${a.unresolved === 1 ? "" : "s"} not determined` : "";
  return { text: `sends ${parts.join(", ")}${more}`, flagged: worst !== null && FLAGGED.has(worst) };
}
