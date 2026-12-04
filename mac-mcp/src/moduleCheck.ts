import type { ExpectedModules, OptionCheck } from "./config.js";
import { expectedList, orderLine, type ExpectedModule, type FaRead } from "./faTrc.js";
import { storedTime } from "./formatCommon.js";
import type { SessionSnapshot } from "./snapshotStore.js";
import type { SweepState } from "./sweepState.js";

export interface CheckInput {
  fa: FaRead;
  cfg: ExpectedModules | undefined;
  snapshots: SessionSnapshot[];
  sweep: SweepState | null;
  expectedSilent: readonly { ecu: string; reason: string }[];
  /** Options asked about in config.local.json; answered from fa.trc alone. */
  optionChecks?: readonly OptionCheck[];
}

/** One line per option the owner asked about; the source is only fa.trc, and with none the answer is "not checked". */
function optionLines(fa: FaRead, checks: readonly OptionCheck[] | undefined): string[] {
  return (checks ?? []).map((c) => {
    const head = `$${c.code} ${c.label}`;
    if (!("order" in fa)) return `${head}: not checked (no fa.trc)`;
    const when = fa.writtenAt ? storedTime(fa.writtenAt) : "at an unknown time";
    return `${head}: ${fa.order.options.includes(c.code) ? "in" : "not in"} the vehicle order (fa.trc, written ${when})`;
  });
}

/** Interface ECUs, not car modules: never listed. */
const NOT_MODULES = new Set(["TMODE", "UTILITY"]);

const KGM_LINE = "KGM LIN devices (LCPA) are not checked: their reads are not allowed yet.";

function label(m: ExpectedModule): string {
  return `${m.ecu} (${m.why.join(", ")})`;
}

function section(title: string, items: string[], suffix = ""): string[] {
  return items.length ? [`${title} (${items.length}): ${items.join(", ")}${suffix}`] : [];
}

/** Expected against answering modules, as text; pure, sends nothing. */
export function moduleCheck(i: CheckInput): string {
  // Every name a read answers under: the ECU and, when known, the variant.
  const answeringNames = new Set<string>();
  // The name each answering read is listed under when it is not expected.
  const listedAs = new Map<string, string[]>();
  const noteRead = (ecu: string, variant: string | null | undefined) => {
    const e = ecu.toUpperCase();
    const v = variant ? variant.toUpperCase() : null;
    if (NOT_MODULES.has(e)) return;
    answeringNames.add(e);
    if (v) answeringNames.add(v);
    listedAs.set(v ?? e, [e, ...(v ? [v] : [])]);
  };
  for (const s of i.snapshots) for (const r of Object.values(s.reads)) noteRead(r.ecu, r.variant);
  for (const [ecu, d] of Object.entries(i.sweep?.done ?? {})) if (d.outcome === "read") noteRead(ecu, d.variant);

  const answeringOnly = [...listedAs.keys()].sort();

  const configured = i.cfg && (i.cfg.always.length > 0 || Object.keys(i.cfg.byOption).length > 0);
  if (!configured) {
    return [
      'expectedModules in config.local.json is empty: fill "always" and "byOption" first.',
      ...section("Answering", answeringOnly),
      ...optionLines(i.fa, i.optionChecks),
    ].join("\n");
  }
  const cfg = i.cfg as ExpectedModules;

  const order = "order" in i.fa ? i.fa.order : null;
  const list = expectedList(order, cfg);
  const silentNames = new Set(i.expectedSilent.map((s) => s.ecu.toUpperCase()));
  const expectedNames = new Set(list.map((m) => m.ecu));
  const done = i.sweep?.done ?? {};

  const answering: string[] = [];
  const silent: string[] = [];
  const notRead: string[] = [];
  for (const m of list) {
    if (silentNames.has(m.ecu)) continue;
    if (answeringNames.has(m.ecu)) answering.push(label(m));
    else if (done[m.ecu]?.outcome === "silent") silent.push(label(m));
    else {
      const d = done[m.ecu];
      const err = d?.outcome === "error" && d.code ? ` — last error: ${d.code}` : "";
      notRead.push(label(m) + err);
    }
  }
  const unexpected = answeringOnly.filter((n) => !listedAs.get(n)!.some((x) => expectedNames.has(x)));

  const optionCodes = order?.options ?? [];
  const mapped = optionCodes.filter((o) => cfg.byOption[o]).length;
  const unmapped = optionCodes.filter((o) => !cfg.byOption[o]);

  return [
    orderLine(i.fa, mapped),
    ...section("Expected and answering", answering),
    ...section("Expected but silent", silent),
    ...section("Expected, not read in this session", notRead),
    ...section("Answering but not expected", unexpected, " — add an always or byOption entry"),
    ...(i.expectedSilent.length
      ? [`expectedSilent: ${i.expectedSilent.map((s) => `${s.ecu} (${s.reason})`).join(", ")}`]
      : []),
    ...(unmapped.length ? [`Option codes with no byOption entry (${unmapped.length}): ${unmapped.join(" ")}`] : []),
    ...(expectedNames.has("KGM_60") ? [KGM_LINE] : []),
    ...optionLines(i.fa, i.optionChecks),
  ].join("\n");
}
