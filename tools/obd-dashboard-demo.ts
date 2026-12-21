#!/usr/bin/env node
/**
 * The OBD live page with made-up data (spec 4.7, docs/history/specs/2026-12-21-obd-live-dashboard-design.md),
 * so the page can be seen and checked at the desk. Talks to nothing: no reader, no recorder, no
 * Bluetooth, no session file. It starts the recorder's own `Dashboard` on 127.0.0.1 and feeds it an
 * invented warm-up and drive.
 *
 *   node --import ./tools/ts-resolve.mjs tools/obd-dashboard-demo.ts [--port N] [--end-after SECONDS]
 *
 * The log is the `warmup` preset's PIDs and the port voltage (`log.pids` from `dashboardPids`, so
 * the tiles are the real ones), labelled `demo`. About four requests a second; the voltage every
 * 10 s; now and then a failed reading; a link drop about once a minute (`link` down, `link` up, then
 * its `gap`, the recorder's order); coolant passes its 110 °C threshold once, from about two
 * minutes for half a minute, and comes back. With `--end-after` it sends `end` after that many
 * seconds and keeps serving. It prints the address and runs until Ctrl-C.
 */
import { Dashboard } from "../server/src/obd/dashboard.ts";
import { dashboardPids } from "../server/src/obd/dashboardMeta.ts";
import { pidByKey, type PidDef } from "../server/src/obd/pids.ts";
import { PRESETS } from "../server/src/obd/presets.ts";

const USAGE = "usage: obd-dashboard-demo.ts [--port N] [--end-after SECONDS]";
const TICK_MS = 250;
const VOLTS_EVERY_MS = 10_000;

interface Args {
  port?: number | undefined;
  endAfterSec?: number | undefined;
}

function parseArgs(argv: string[]): Args | string {
  const out: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === "--port" && v !== undefined && /^\d+$/.test(v) && Number(v) >= 1024 && Number(v) <= 65535) {
      out.port = Number(v);
      i++;
    } else if (a === "--end-after" && v !== undefined && /^\d+(\.\d+)?$/.test(v) && Number(v) > 0) {
      out.endAfterSec = Number(v);
      i++;
    } else return `${USAGE}\n(--port is 1024 to 65535; --end-after is a number of seconds above 0)`;
  }
  return out;
}

const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
const noise = (amp: number) => (Math.random() * 2 - 1) * amp;
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const smooth = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

/** The invented engine at `e` seconds since the start; coolant peaks at 116 °C at 150 s (above 110 for about 30 s), then settles at 92. */
function value(key: string, e: number): number {
  const coolant = e < 150 ? 12 + (116 - 12) * smooth(e / 150) : 92 + 24 * Math.exp(-(e - 150) / 40);
  const warm = smooth((coolant - 12) / 80);
  // A drive: after the first minute, a rise in revs for 15 s of every 45.
  const phase = e > 60 ? (e - 60) % 45 : 99;
  const rev = phase < 15 ? Math.sin((Math.PI * phase) / 15) : 0;
  const rpm = 1150 - 430 * warm + 2200 * rev;
  switch (key) {
    case "coolant":
      return Math.round(coolant + noise(0.4));
    case "rpm":
      return Math.round((rpm + noise(25)) * 4) / 4;
    case "iat":
      return Math.round(11 + 17 * (1 - Math.exp(-e / 200)) + noise(0.6));
    case "load":
      return round3(Math.max(0, 19 + 8 * (1 - warm) + 45 * rev + noise(2)));
    case "fuel_status":
      return e < 30 ? 1 : 2;
    case "stft_b1":
    case "stft_b2": {
      if (e < 30) return 0;
      // Bank 2 runs lean for a few seconds at about 100 s.
      const excursion = key === "stft_b2" && e > 98 && e < 106 ? 17 : 0;
      return round3(noise(3) + 2 * Math.sin(e / 3) + excursion);
    }
    case "ltft_b1":
      return round3(2.3 + noise(0.4));
    case "ltft_b2":
      return round3(-1.6 + noise(0.4));
    case "volts":
      return round3(e < 4 ? 12.4 + noise(0.05) : 14.15 + noise(0.08));
    default:
      return 0;
  }
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (typeof args === "string") {
    console.error(args);
    return 2;
  }
  const defs = PRESETS.warmup.map(({ key, weight }) => {
    const def = pidByKey(key);
    if (def === undefined) throw new Error(`no PID ${key}`);
    return { def, weight };
  });
  const dash = await Dashboard.start({ port: args.port, log: (m) => console.error(`dashboard: ${m}`) });
  const startedWall = Date.now();
  const startedMono = performance.now();
  const mNow = () => Math.round(performance.now() - startedMono);
  const iso = (m: number) => new Date(startedWall + m).toISOString();
  dash.beginLog({
    session: `${iso(0).replace(/[:.]/g, "-")}-demo`,
    label: "demo",
    preset: "warmup",
    started: iso(0),
    reader: "made-up reader (demo)",
    protocol: "ISO 15765-4 (CAN 11/500)",
    voltageEverySec: VOLTS_EVERY_MS / 1000,
    pids: dashboardPids(defs),
  });

  console.log("MADE-UP DATA. This demo talks to no reader, no car and no recorder: every value it serves is invented.");
  console.log(`Live page (demo): ${dash.url}`);
  console.log(args.endAfterSec === undefined ? "Ctrl-C to stop." : `It ends the log after ${args.endAfterSec} s and keeps serving; Ctrl-C to stop.`);

  // Smooth weighted round robin over the preset's weights, as the logger's scheduler spreads them.
  const credit = new Map<PidDef, number>(defs.map((d) => [d.def, 0]));
  const total = defs.reduce((n, d) => n + d.weight, 0);
  const next = (): PidDef => {
    let best = defs[0]!.def;
    for (const d of defs) {
      credit.set(d.def, (credit.get(d.def) ?? 0) + d.weight);
      if ((credit.get(d.def) ?? 0) > (credit.get(best) ?? 0)) best = d.def;
    }
    credit.set(best, (credit.get(best) ?? 0) - total);
    return best;
  };

  let samples = 0;
  let gaps = 0;
  let lastVolts = -VOLTS_EVERY_MS;
  let nextDrop = 40_000;
  let down: { m0: number; until: number; reason: string } | null = null;
  let ended = false;
  const reasons = ["the reader stopped answering", "the link to the reader dropped"];

  const sample = (pid: string, key: string, m: number) => {
    samples++;
    dash.publish("sample", { t: iso(m), m, pid, v: value(key, m / 1000), lat: Math.round(30 + Math.random() * 40) });
  };

  const tick = () => {
    if (ended) return;
    const m = mNow();
    if (args.endAfterSec !== undefined && m >= args.endAfterSec * 1000) {
      ended = true;
      clearInterval(timer);
      dash.publish("end", { t: iso(m), m, reason: "stopped (demo --end-after)", samples, gaps });
      console.log(`Ended the made-up log at ${Math.round(m / 1000)} s; still serving ${dash.url}`);
      return;
    }
    if (down !== null) {
      if (m < down.until) return;
      // The recorder's order: link up when the reconnect has a session, then the gap line.
      dash.publish("link", { up: true, t: iso(m) });
      gaps++;
      dash.publish("gap", { from: iso(down.m0), to: iso(m), m0: down.m0, m1: m, reason: down.reason, attempts: 1 + Math.floor(Math.random() * 3) });
      down = null;
      nextDrop = m + 50_000 + Math.random() * 20_000;
      return;
    }
    if (m >= nextDrop) {
      const reason = reasons[gaps % reasons.length]!;
      down = { m0: m, until: m + 4000 + Math.random() * 5000, reason };
      dash.publish("link", { up: false, t: iso(m), reason });
      return;
    }
    if (m - lastVolts >= VOLTS_EVERY_MS) {
      lastVolts = m;
      sample("ATRV", "volts", m);
      return;
    }
    const def = next();
    const pid = hex2(def.pid);
    if (Math.random() < 0.01) {
      dash.publish("readfail", { t: iso(m), m, pid, status: "NO DATA" });
      return;
    }
    sample(pid, def.key, m);
  };
  const timer = setInterval(tick, TICK_MS);

  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  clearInterval(timer);
  await dash.close();
  console.log("Stopped the demo.");
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
