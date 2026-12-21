import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { BLE_SERVICE, isBleName } from "../../src/obd/bleRules.js";
import { parseDaemonConfig } from "../../src/obd/protocol.js";

const NAMES: [string, boolean][] = [
  ["VEEPEAK", true],
  ["A", true],
  ["A".repeat(40), true],
  ["OBD II", true],
  ["", false],
  ["A".repeat(41), false],
  ["VEE\nPEAK", false],
  ["VEE\u007fPEAK", false],
  ["VEE\u0085PEAK", false],
];
const SERVICES: [string, boolean][] = [
  ["FFF0", true],
  ["0000FFF0", true],
  ["0000FFF0-0000-1000-8000-00805F9B34FB", true],
  ["FFF", false],
  ["fff0", false],
  ["nonsense", false],
  ["0000FFF0-0000-1000-8000-00805F9B34F", false],
];

describe("the ble name and service rules, one copy for the settings and the recorder", () => {
  it("isBleName: 1 to 40 characters with no control characters", () => {
    for (const [name, ok] of NAMES) expect(isBleName(name), JSON.stringify(name)).toBe(ok);
  });

  it("BLE_SERVICE: 4 or 8 upper-case hex digits or a UUID", () => {
    for (const [service, ok] of SERVICES) expect(BLE_SERVICE.test(service), service).toBe(ok);
  });

  it("the settings (config.ts) and obdlogd's configuration (protocol.ts) agree with them", () => {
    const dir = mkdtempSync(join(tmpdir(), "blerules-"));
    try {
      const settings = join(dir, "config.local.json");
      const viaConfig = (name: string, service: string) => {
        writeFileSync(settings, JSON.stringify({ obdReader: { kind: "ble", name, service } }));
        return loadConfig({}, "/h", settings, "macos", "darwin").config.obdReader !== undefined;
      };
      const viaDaemon = (name: string, service: string) => {
        try {
          parseDaemonConfig(JSON.stringify({ dataDir: "/d", policyPath: "/p/obd.json", reader: { kind: "ble", name, service, helperPath: "/x/obd-ble" } }));
          return true;
        } catch {
          return false;
        }
      };
      for (const [name, ok] of NAMES) {
        expect(viaConfig(name, "FFF0"), JSON.stringify(name)).toBe(ok);
        expect(viaDaemon(name, "FFF0"), JSON.stringify(name)).toBe(ok);
      }
      // The settings upper-case a service before the test; the recorder gets it upper-cased.
      for (const [service, ok] of SERVICES.filter(([sv]) => sv === sv.toUpperCase())) {
        expect(viaConfig("VEEPEAK", service), service).toBe(ok);
        expect(viaDaemon("VEEPEAK", service), service).toBe(ok);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
