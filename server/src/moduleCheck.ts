import type { ExpectedModules, OptionCheck } from "./config.js";
import { expectedList, type ExpectedModule } from "./faTrc.js";
import type { SessionSnapshot } from "./snapshotStore.js";
import type { SweepState } from "./sweepState.js";
import type { VehicleOrder } from "./faTrc.js";
import { cleanText } from "./errors.js";
import { orderLine, orderWhere, type FaRead } from "./vehicleOrder.js";

export interface CheckInput {
  fa: FaRead;
  cfg: ExpectedModules | undefined;
  snapshots: SessionSnapshot[];
  sweep: SweepState | null;
  /** The settings' entries (left out of the check) and the car log's (`carLog`: checked, a silent one labelled). */
  expectedSilent: readonly { ecu: string; reason: string; carLog?: true }[];
  /** Options asked about in config.local.json; answered from the vehicle order alone. */
  optionChecks?: readonly OptionCheck[];
  /** The copied fa.trc's order (vehicleOrder.file), compared with an order read from the car, or why it gave none; default none. */
  copiedOrder?: VehicleOrder | string | null | undefined;
  /** How messages name the settings file (Config.settingsName); default config.local.json. */
  settingsName?: string | undefined;
}

/**
 * Information, not a warning: when the order is the car's and the copied fa.trc's option codes
 * differ, the codes only in the car's order (+) and only in the copy (-); when the copy gave no
 * order, that it was not compared. Both are on this Mac
 * already; nothing is read from the car.
 */
function copyDiffers(fa: FaRead, copied: VehicleOrder | string | null | undefined): string[] {
  if (!("order" in fa) || fa.source !== "car" || !copied) return [];
  // The owner set the file and would take it as compared: say that it was not, and why.
  if (typeof copied === "string") return [`Vehicle order: the copied fa.trc was not compared with the car's order: ${cleanText(copied, 300)}.`];
  const car = new Set(fa.order.options);
  const file = new Set(copied.options);
  const plus = [...car].filter((o) => !file.has(o)).sort();
  const minus = [...file].filter((o) => !car.has(o)).sort();
  if (plus.length === 0 && minus.length === 0) return [];
  const parts = [...(plus.length ? [plus.map((o) => `+${o}`).join(" ")] : []), ...(minus.length ? [minus.map((o) => `-${o}`).join(" ")] : [])];
  return [`Vehicle order: the car's order and the copied fa.trc differ: ${parts.join(", ")}`];
}

/** One line per option the owner asked about; the source is only the vehicle order, and with none the answer is "not checked". */
function optionLines(fa: FaRead, checks: readonly OptionCheck[] | undefined): string[] {
  return (checks ?? []).map((c) => {
    const head = `$${c.code} ${c.label}`;
    if (!("order" in fa)) return `${head}: not checked (no vehicle order)`;
    return `${head}: ${fa.order.options.includes(c.code) ? "in" : "not in"} the vehicle order (${orderWhere(fa)})`;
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
      `expectedModules in ${i.settingsName ?? "config.local.json"} is empty: fill "always" and "byOption" first.`,
      ...section("Answering", answeringOnly),
      ...optionLines(i.fa, i.optionChecks),
    ].join("\n");
  }
  const cfg = i.cfg as ExpectedModules;

  const order = "order" in i.fa ? i.fa.order : null;
  const list = expectedList(order, cfg);
  const settingsSilent = i.expectedSilent.filter((s) => !s.carLog);
  const silentNames = new Set(settingsSilent.map((s) => s.ecu.toUpperCase()));
  const logged = new Map(i.expectedSilent.filter((s) => s.carLog).map((s) => [s.ecu.toUpperCase(), s.reason]));
  const expectedNames = new Set(list.map((m) => m.ecu));
  const done = i.sweep?.done ?? {};

  const answering: string[] = [];
  const silent: string[] = [];
  const notRead: string[] = [];
  for (const m of list) {
    if (silentNames.has(m.ecu)) continue;
    if (answeringNames.has(m.ecu)) answering.push(label(m));
    else if (done[m.ecu]?.outcome === "silent") silent.push(label(m) + (logged.has(m.ecu) ? ` — expected: ${logged.get(m.ecu)}` : ""));
    else {
      const d = done[m.ecu];
      const why = d?.outcome === "no_job" ? " — no fault memory job in its SGBD" : d?.outcome === "error" && d.code ? ` — last error: ${d.code}` : "";
      notRead.push(label(m) + why);
    }
  }
  const unexpected = answeringOnly.filter((n) => !listedAs.get(n)!.some((x) => expectedNames.has(x)));

  const optionCodes = order?.options ?? [];
  const mapped = optionCodes.filter((o) => cfg.byOption[o]).length;
  const unmapped = optionCodes.filter((o) => !cfg.byOption[o]);

  return [
    orderLine(i.fa, mapped, i.settingsName),
    ...copyDiffers(i.fa, i.copiedOrder),
    ...section("Expected and answering", answering),
    ...section("Expected but silent", silent),
    ...section("Expected, not read in this session", notRead),
    ...section("Answering but not expected", unexpected, " — add an always or byOption entry"),
    ...(settingsSilent.length
      ? [`expectedSilent: ${settingsSilent.map((s) => `${s.ecu} (${s.reason})`).join(", ")}`]
      : []),
    ...(unmapped.length ? [`Option codes with no byOption entry (${unmapped.length}): ${unmapped.join(" ")}`] : []),
    ...(expectedNames.has("KGM_60") ? [KGM_LINE] : []),
    ...optionLines(i.fa, i.optionChecks),
  ].join("\n");
}
