import type { VisitFault, VisitLog, VisitMemory, VisitReport } from "./visitReport.js";

/**
 * A VisitReport as one HTML document: inline CSS, no script, no link and no image, and a policy
 * under which a browser loads nothing. Every text goes through `esc`.
 */

const esc = (t: string): string => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const p = (t: string, cls = ""): string => `<p${cls ? ` class="${cls}"` : ""}>${esc(t)}</p>`;
const table = (head: string[], rows: string[][]): string =>
  `<div class="scroll"><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td${c.length <= 12 ? ' class="short"' : ""}>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
const section = (title: string, body: string[]): string => `<section>\n<h2>${esc(title)}</h2>\n${body.join("\n")}\n</section>`;
/** Lines indented by two spaces a level, as the bridge's text views print them. */
const indented = (lines: string[]): string =>
  `<div class="lines">${lines.map((l) => `<div class="in${Math.min(4, Math.floor((/^ */.exec(l)?.[0].length ?? 0) / 2))}">${esc(l.trim()).replace(/^(new entry|new|gone|still)(?=[:,])/, "<b>$1</b>")}</div>`).join("")}</div>`;

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--ink:#191919;--soft:#666;--line:#e2e2e2;--tint:#f5f5f5;--series:#257de0}
@media (prefers-color-scheme:dark){:root{--bg:#191919;--ink:#efefef;--soft:#9c9c9c;--line:#3a3a3a;--tint:#242424;--series:#338ced}}
*{box-sizing:border-box}
body{margin:0 auto;max-width:52rem;padding:2rem 1.25rem 4rem;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;overflow-wrap:anywhere}
h1{font-size:1.6rem;line-height:1.25;margin:0 0 1rem}
h2{font-size:1.2rem;margin:2.5rem 0 .75rem;padding-top:1rem;border-top:1px solid var(--line)}
h3{font-size:1rem;margin:1.5rem 0 .25rem}
p{margin:.5rem 0}
.soft,h3 span,figcaption span,summary{color:var(--soft)}
.soft,summary,details,h3 span{font-size:.875rem;font-weight:400}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1.25rem;margin:0}
dt{color:var(--soft)}dd{margin:0}
ul.faults{list-style:none;margin:0;padding:0}
ul.faults>li{padding:.6rem 0;border-bottom:1px solid var(--line);break-inside:avoid}
code{font:.9em ui-monospace,Menlo,Consolas,monospace}
.state{display:inline-block;margin-left:.4rem;padding:0 .5rem;border:1px solid var(--line);border-radius:1rem;font-size:.8rem;color:var(--soft)}
.state.now{border-color:var(--ink);color:var(--ink);font-weight:600}
.lines{font-size:.9rem}
.in2{margin-left:1rem}.in3{margin-left:2rem}.in4{margin-left:3rem}
.scroll{overflow-x:auto}
table{border-collapse:collapse;font-size:.875rem;font-variant-numeric:tabular-nums;overflow-wrap:normal}
th,td{text-align:left;vertical-align:top;padding:.3rem .9rem .3rem 0;border-bottom:1px solid var(--line)}
th{color:var(--soft);font-weight:400}
figure{margin:1rem 0;break-inside:avoid}
figcaption{font-size:.875rem}
svg{display:block;width:100%;max-width:40rem;height:auto}
svg text{font:11px system-ui,-apple-system,"Segoe UI",sans-serif;fill:var(--soft)}
svg .last{fill:var(--ink);font-weight:600}
.grid{stroke:var(--line);stroke-width:1}
.data{fill:none;stroke:var(--series);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.hit{fill:transparent}.hit:hover{fill:var(--series)}
td:first-child{min-width:6.5rem}td.short{white-space:nowrap}
h3+details>summary{margin:.25rem 0}
@media print{:root{--bg:#fff;--ink:#000;--soft:#444;--line:#ccc;--series:#257de0}body{max-width:none;padding:0;font-size:11pt}.screen{display:none}details::details-content{display:block;content-visibility:visible}}
`;

// ---------------------------------------------------------------------------
// Charts
// ---------------------------------------------------------------------------

const W = 640;
const H = 150;
const LEFT = 46;
const RIGHT = 60;
const TOP = 10;
const BOTTOM = 22;
/** The least a voltage chart spans. */
const MIN_VOLTS = 2;

/** `m:ss`, or `h:mm:ss` from an hour. */
function clock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const two = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** About three round steps that hold `min` to `max`. */
function ticks(min: number, max: number): number[] {
  const span = max - min || Math.max(1, Math.abs(max) * 0.1);
  const raw = span / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5, 10].find((k) => k * mag >= raw) ?? 10) * mag;
  const from = Math.floor(min / step);
  const to = Math.max(from + 1, Math.ceil(max / step));
  return Array.from({ length: to - from + 1 }, (_, i) => Number(((from + i) * step).toPrecision(10)));
}

const short = (v: number): string => String(Number(v.toPrecision(4)));

function chart(log: VisitLog, column: number): string {
  const { name, unit } = log.columns[column]!;
  /** A bucket without this PID is no break; a gap is. */
  const parts: { sec: number; v: number }[][] = [[]];
  for (const pt of log.points) {
    const v = pt.values[column];
    if (pt.gap) parts.push([]);
    else if (typeof v === "number" && Number.isFinite(v) && Number.isFinite(pt.sec)) parts.at(-1)!.push({ sec: pt.sec, v });
  }
  const pts = parts.flat();
  const last = pts.at(-1);
  if (last === undefined) return "";
  const vs = pts.map((x) => x.v);
  // Tenths of a volt would fill the height and look like swings.
  const spare = unit === "V" ? Math.max(0, MIN_VOLTS - (Math.max(...vs) - Math.min(...vs))) / 2 : 0;
  const ys = ticks(Math.min(...vs) - spare, Math.max(...vs) + spare);
  const [y0, y1] = [ys[0]!, ys.at(-1)!];
  const end = Math.max(1, ...log.points.map((x) => x.sec).filter(Number.isFinite));
  const x = (sec: number) => (LEFT + (Math.max(0, sec) / end) * (W - LEFT - RIGHT)).toFixed(1);
  const y = (v: number) => (TOP + (1 - (v - y0) / (y1 - y0)) * (H - TOP - BOTTOM)).toFixed(1);
  const grid = ys.map((t) => `<line class="grid" x1="${LEFT}" x2="${W - RIGHT}" y1="${y(t)}" y2="${y(t)}"/><text x="${LEFT - 6}" y="${Number(y(t)) + 4}" text-anchor="end">${short(t)}</text>`).join("");
  const times = [0, end / 2, end].map((t, i) => `<text x="${x(t)}" y="${H - 6}" text-anchor="${["start", "middle", "end"][i]}">${clock(t)}</text>`).join("");
  // A part of one reading is a line of no length: its round cap draws a dot.
  const path = parts.filter((q) => q.length > 0).map((q) => `M${q.map((a) => `${x(a.sec)} ${y(a.v)}`).join("L")}${q.length === 1 ? "h0" : ""}`).join("");
  const hits = pts.map((a) => `<circle class="hit" cx="${x(a.sec)}" cy="${y(a.v)}" r="4"><title>${clock(a.sec)}: ${esc(`${short(a.v)} ${unit}`.trim())}</title></circle>`).join("");
  const label = `${name}${unit ? `, ${unit}` : ""}`;
  return `<figure><figcaption>${esc(name)}${unit ? ` <span>${esc(unit)}</span>` : ""}</figcaption><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${label}: ${short(Math.min(...vs))} to ${short(Math.max(...vs))}`)}">${grid}${times}<path class="data" d="${path}"/>${hits}<text class="last" x="${Number(x(last.sec)) + 7}" y="${Number(y(last.v)) + 4}">${esc(short(last.v))}</text></svg></figure>`;
}

function obdLog(l: VisitLog): string {
  const head = `<h3>${esc(l.label)} <span>started ${esc(l.started)}, ${esc(l.length)} long${l.ended ? "" : "; no end line: cut off, or still running when this was made"}</span></h3>`;
  const charts = l.columns.map((_, i) => chart(l, i)).filter((c) => c !== "");
  if (charts.length === 0) return `${head}\n${p("The log holds no readings to draw.")}`;
  const rows = l.points.map((pt) => [clock(pt.sec), ...pt.values.map((v) => (pt.gap ? "gap" : v === null ? "" : short(v)))]);
  return `${head}\n${charts.join("\n")}\n<details class="screen"><summary>The values (averages over time)</summary>${table(["Time", ...l.columns.map((c) => `${c.name}${c.unit ? `, ${c.unit}` : ""}`)], rows)}</details>`;
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/** Changes that run to a line per wake-up or sleep: folded under their first line. */
const LONG = new Set(["KGM wake-ups", "Sleep cycles"]);

function fault(f: VisitFault): string {
  const state = f.state === undefined ? "" : `<span class="state${f.now ? " now" : ""}">${esc(f.state)}</span>`;
  const lines = f.lines.map((l) => `<div class="soft">${esc(l)}</div>`).join("");
  const raw = f.raw.length === 0 ? "" : `<details class="screen"><summary>The module's other fields</summary>${f.raw.map((r) => `<code>${esc(r)}</code>`).join("<br>")}</details>`;
  return `<li><code>${esc(f.code)}</code> ${esc(f.text)}${state}${lines}${raw}</li>`;
}

function memory(title: string, m: VisitMemory, none: string): string {
  const body = m.modules.map((x) => `<h3>${esc(x.name)} <span>read ${esc(x.readAt)}</span></h3>\n<ul class="faults">${x.faults.map(fault).join("\n")}</ul>`);
  if (m.modules.length === 0 && m.empty.length === 0) body.push(p(none));
  if (m.empty.length > 0) body.push(p(`Nothing stored in: ${m.empty.join(", ")}.`));
  return section(title, body);
}

export function renderVisitReport(r: VisitReport): string {
  const parts = [
    `<h1>${esc(r.title)}</h1>`,
    `<dl>${r.facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`,
    p("What the car's modules answered, read over the diagnostic socket. Readings only: nothing here is a diagnosis or advice, and nothing in the car was changed. Module names are those of BMW's diagnostic files; fault texts are the modules' own, mostly in German. Only modules that answered are listed.", "soft"),
    memory("Faults", r.faults, "No fault memory was read at this visit."),
  ];
  if (r.info !== null) parts.push(memory("Info memory", r.info, ""));
  parts.push(
    section(r.changes.since === null ? "Changes" : `Changes since ${r.changes.since}`, [
      p(r.changes.intro, "soft"),
      ...r.changes.sections.map((s) => `<h3>${esc(s.title)}</h3>\n${LONG.has(s.title) ? `<details><summary>${esc((s.lines[0] ?? "").trim())}</summary>${indented(s.lines.slice(1))}</details>` : indented(s.lines)}`),
    ]),
  );
  if (r.carLog !== null) parts.push(section("Car log", [p("What the owner wrote down as done to the car.", "soft"), indented(r.carLog)]));
  if (r.trend !== null) parts.push(section("Battery and voltage", [table(r.trend.head, r.trend.rows), ...r.trend.notes.map((n) => p(n, "soft"))]));
  if (typeof r.obdLogs === "string") parts.push(section("OBD logs of the day", [p(r.obdLogs)]));
  else if (r.obdLogs !== null && r.obdLogs.length > 0) parts.push(section("OBD logs of the day", r.obdLogs.map(obdLog)));
  const others = r.otherReads === 0 ? "" : ` The visit has ${r.otherReads} more read${r.otherReads === 1 ? "" : "s"} (module data and status values), not shown here; the bridge keeps ${r.otherReads === 1 ? "it" : "them"}.`;
  parts.push(`<footer>${p(`Made ${r.made} by bimmer-bridge.${others}`, "soft")}</footer>`);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${esc(r.title)}</title>
<style>${CSS}</style>
</head>
<body>
${parts.join("\n")}
</body>
</html>
`;
}
