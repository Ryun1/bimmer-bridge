import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { obdLogsSection } from "../../src/obd/daySection.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "obd-day-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A local time as the ISO text a log's header holds, so the tests hold in any time zone. */
const local = (d: number, h: number, min = 0) => new Date(2026, 11, d, h, min).toISOString();

function log(name: string, started: string, end = true): void {
  const lines: object[] = [
    { type: "header", format: "bimmer-bridge-obdlog", version: 1, session: name, started, label: `label ${name}`, preset: "warmup" },
    { t: started, m: 0, pid: "0C", v: 700, lat: 40 },
    { t: started, m: 754_000, pid: "0C", v: 700, lat: 40 },
  ];
  if (end) lines.push({ type: "end", t: started, m: 754_000, reason: "stopped by the user", samples: 2, gaps: 0 });
  writeFileSync(join(dir, `${name}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
}

describe("obdLogsSection", () => {
  it("the logs of the session's local day, oldest first, with how each ended; other days are left out", () => {
    log("before", local(14, 23, 59));
    log("evening", local(15, 23, 30), false);
    log("morning", local(15, 0, 10));
    log("after", local(16, 0, 1));
    expect(obdLogsSection(dir, [local(15, 12)])).toEqual([
      "- morning: label label morning, preset warmup, started 2026-12-15 00:10:00, 12:34 long, ended",
      "- evening: label label evening, preset warmup, started 2026-12-15 23:30:00, 12:34 long, no end line (still recording, or cut off)",
      "",
      "Summaries: obd_log_read.",
    ]);
  });

  it("a log whose samples carry their module (src) is listed like any other", () => {
    const started = local(15, 9);
    writeFileSync(
      join(dir, "src.jsonl"),
      `${[
        { type: "header", format: "bimmer-bridge-obdlog", version: 1, session: "src", started, label: "x", preset: "drive" },
        { t: started, m: 60_000, pid: "0C", v: 700, lat: 40, src: "18" },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n")}\n`,
    );
    expect(obdLogsSection(dir, [local(15, 12)])[0]).toBe("- src: label x, preset drive, started 2026-12-15 09:00:00, 01:00 long, no end line (still recording, or cut off)");
  });

  it("a read split over midnight takes both days", () => {
    log("late", local(15, 23));
    log("early", local(16, 1));
    expect(obdLogsSection(dir, [local(16, 0, 30), local(15, 23, 30)]).filter((l) => l.startsWith("- "))).toHaveLength(2);
  });

  it("no log of the day, or no logs folder: no lines", () => {
    log("before", local(14, 12));
    expect(obdLogsSection(dir, [local(15, 12)])).toEqual([]);
    expect(obdLogsSection(join(dir, "none"), [local(15, 12)])).toEqual([]);
  });

  it("a logs folder that cannot be read is said, with its code and no path", () => {
    mkdirSync(join(dir, "x"));
    writeFileSync(join(dir, "x", "obd-logs"), "a file");
    expect(obdLogsSection(join(dir, "x", "obd-logs"), [local(15, 12)])).toEqual(["The OBD logs could not be read (ENOTDIR)."]);
  });
});
