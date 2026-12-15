/**
 * Service 01 PIDs the reader reads, with their SAE J1979 formulas. `bytes` is the number of data
 * bytes after `41 <pid>`; `decode` takes those bytes (A, B, …). Keys are short snake names, used
 * by the tools and the CLI in place of hex.
 */

export interface PidDef {
  pid: number;
  name: string;
  key: string;
  unit: string;
  bytes: number;
  decode(b: number[]): number;
}

const A = (b: number[]) => b[0] ?? 0;
const B = (b: number[]) => b[1] ?? 0;
const AB = (b: number[]) => A(b) * 256 + B(b);

const percent = (b: number[]) => (A(b) * 100) / 255;
const temp = (b: number[]) => A(b) - 40;
const trim = (b: number[]) => ((A(b) - 128) * 100) / 128;

function o2(pid: number, bank: number, sensor: number): PidDef {
  return { pid, name: `O2 sensor voltage bank ${bank} sensor ${sensor}`, key: `o2_b${bank}s${sensor}`, unit: "V", bytes: 2, decode: (b) => A(b) / 200 };
}
/** PIDs 24–2B: the equivalence ratio from A, B (the sensor voltage in C, D is not decoded). */
function lambda(pid: number, bank: number, sensor: number): PidDef {
  return {
    pid,
    name: `Wideband O2 equivalence ratio bank ${bank} sensor ${sensor}`,
    key: `lambda_b${bank}s${sensor}`,
    unit: "λ",
    bytes: 4,
    decode: (b) => (AB(b) * 2) / 65536,
  };
}

export const PIDS: readonly PidDef[] = [
  { pid: 0x01, name: "Stored DTC count (MIL in bit 7 of A)", key: "dtc_count", unit: "", bytes: 4, decode: (b) => A(b) & 0x7f },
  { pid: 0x03, name: "Fuel system status (bank 1, bit-coded)", key: "fuel_status", unit: "", bytes: 2, decode: A },
  { pid: 0x04, name: "Calculated engine load", key: "load", unit: "%", bytes: 1, decode: percent },
  { pid: 0x05, name: "Coolant temperature", key: "coolant", unit: "°C", bytes: 1, decode: temp },
  { pid: 0x06, name: "Short-term fuel trim bank 1", key: "stft_b1", unit: "%", bytes: 1, decode: trim },
  { pid: 0x07, name: "Long-term fuel trim bank 1", key: "ltft_b1", unit: "%", bytes: 1, decode: trim },
  { pid: 0x08, name: "Short-term fuel trim bank 2", key: "stft_b2", unit: "%", bytes: 1, decode: trim },
  { pid: 0x09, name: "Long-term fuel trim bank 2", key: "ltft_b2", unit: "%", bytes: 1, decode: trim },
  { pid: 0x0b, name: "Intake manifold pressure", key: "map", unit: "kPa", bytes: 1, decode: A },
  { pid: 0x0c, name: "Engine speed", key: "rpm", unit: "rpm", bytes: 2, decode: (b) => AB(b) / 4 },
  { pid: 0x0d, name: "Vehicle speed", key: "speed", unit: "km/h", bytes: 1, decode: A },
  { pid: 0x0e, name: "Ignition timing advance", key: "timing", unit: "°", bytes: 1, decode: (b) => A(b) / 2 - 64 },
  { pid: 0x0f, name: "Intake air temperature", key: "iat", unit: "°C", bytes: 1, decode: temp },
  { pid: 0x10, name: "Mass air flow", key: "maf", unit: "g/s", bytes: 2, decode: (b) => AB(b) / 100 },
  { pid: 0x11, name: "Throttle position", key: "throttle", unit: "%", bytes: 1, decode: percent },
  { pid: 0x13, name: "O2 sensors present (bit-coded)", key: "o2_present", unit: "", bytes: 1, decode: A },
  o2(0x14, 1, 1),
  o2(0x15, 1, 2),
  o2(0x16, 1, 3),
  o2(0x17, 1, 4),
  o2(0x18, 2, 1),
  o2(0x19, 2, 2),
  o2(0x1a, 2, 3),
  o2(0x1b, 2, 4),
  { pid: 0x1c, name: "OBD standard (coded)", key: "obd_standard", unit: "", bytes: 1, decode: A },
  { pid: 0x1f, name: "Run time since engine start", key: "run_time", unit: "s", bytes: 2, decode: AB },
  { pid: 0x21, name: "Distance travelled with MIL on", key: "mil_distance", unit: "km", bytes: 2, decode: AB },
  lambda(0x24, 1, 1),
  lambda(0x25, 1, 2),
  lambda(0x26, 1, 3),
  lambda(0x27, 1, 4),
  lambda(0x28, 2, 1),
  lambda(0x29, 2, 2),
  lambda(0x2a, 2, 3),
  lambda(0x2b, 2, 4),
  { pid: 0x2f, name: "Fuel tank level", key: "fuel_level", unit: "%", bytes: 1, decode: percent },
  { pid: 0x33, name: "Barometric pressure", key: "baro", unit: "kPa", bytes: 1, decode: A },
  { pid: 0x42, name: "Control module voltage", key: "ecu_volts", unit: "V", bytes: 2, decode: (b) => AB(b) / 1000 },
  { pid: 0x46, name: "Ambient air temperature", key: "ambient", unit: "°C", bytes: 1, decode: temp },
];

/** A PID by its key (`rpm`) or its hex (`0C`, `0x0c`), case ignored. */
export function pidByKey(keyOrHex: string): PidDef | undefined {
  const s = keyOrHex.trim().toLowerCase();
  const byKey = PIDS.find((p) => p.key === s);
  if (byKey) return byKey;
  const m = /^(?:0x)?([0-9a-f]{1,2})$/.exec(s);
  if (!m?.[1]) return undefined;
  const pid = parseInt(m[1], 16);
  return PIDS.find((p) => p.pid === pid);
}
