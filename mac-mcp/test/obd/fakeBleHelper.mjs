#!/usr/bin/env node
// A stand-in for the obd-ble helper (helper-contract.md): same arguments, stdin/stdout as the
// link, one JSON event per line on stderr, the contract's exit codes. Its behaviour comes from
// --name. FAKE_BLE_RECORD names a file that gets every byte received, as hex; FAKE_BLE_PID a file
// that gets this process's pid; FAKE_BLE_SENT a file that gets the time (Date.now()) at which the
// overcap/atcap ready line had been written.
import { appendFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const arg = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const name = arg("--name");
const service = arg("--service") ?? "FFF0";
if (!name) {
  process.stderr.write("usage: obd-ble --name <text> [--service <uuid>] [--timeout-ms <n>]\n");
  process.exit(64);
}
if (process.env.FAKE_BLE_PID) writeFileSync(process.env.FAKE_BLE_PID, String(process.pid));

const event = (o) => process.stderr.write(`${JSON.stringify(o)}\n`);
const end = (code, reason) => {
  event({ event: "end", reason });
  // Let stderr drain before exiting.
  process.stderr.write("", () => process.exit(code));
};

event({ event: "scanning" });

const failures = {
  notfound: [2, "the reader was not found within 20000 ms"],
  denied: [3, "Bluetooth is not allowed for this app"],
  off: [4, "Bluetooth is powered off"],
  wrongkind: [5, "no service FFF0; found 180A, 180F"],
};
/** A `ready` event padded to exactly `bytes` bytes (the newline not counted). */
const readyOf = (bytes) => {
  const base = JSON.stringify({ event: "ready", name, service, notify: "FFF1", write: "FFF2", writeBytes: 20, pad: "" });
  return base.replace('"pad":""', `"pad":"${"x".repeat(bytes - base.length)}"`);
};

if (failures[name]) {
  end(...failures[name]);
} else if (name === "lingers") {
  // Ready, then ignores the end of its input: it goes only on a signal.
  event({ event: "ready", name, service, notify: "FFF1", write: "FFF2", writeBytes: 20 });
  process.stdin.resume();
  setInterval(() => {}, 1000);
} else if (name === "nonewline") {
  // The last event has no newline before the exit.
  process.stderr.write('{"event":"end","reason":"the last line had no newline"}', () => process.exit(6));
} else if (name === "overcap" || name === "atcap") {
  // A ready line one byte over the 4096-byte cap (ignored, so it never opens), or exactly at it.
  process.stderr.write(`${readyOf(name === "overcap" ? 4097 : 4096)}\n`, () => {
    if (process.env.FAKE_BLE_SENT) writeFileSync(process.env.FAKE_BLE_SENT, String(Date.now()));
  });
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
} else if (name === "silent") {
  // Scans for ever (until stdin ends or a signal).
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
} else {
  if (name === "garbage") {
    process.stderr.write("this is not JSON\n");
    process.stderr.write(`${"x".repeat(99_999)}\n`);
    process.stderr.write(`[1,2,3]\n{"event":42}\n`);
  }
  event({ event: "ready", name, service, notify: "FFF1", write: "FFF2", writeBytes: 20 });

  if (name === "dies") setTimeout(() => end(6, "the link dropped: the reader went away"), 50);

  const answers = { "ATI\r": "ELM327 v2.2\r\r>", "ATRV\r": "12.2V\r\r>" };
  let pending = "";
  /** Writes `s` one byte at a time, each its own write. */
  const slowly = (s) => {
    let i = 0;
    const next = () => {
      if (i >= s.length) return;
      process.stdout.write(Buffer.from(s[i++], "latin1"), next);
    };
    next();
  };
  process.stdin.on("data", (chunk) => {
    if (process.env.FAKE_BLE_RECORD) appendFileSync(process.env.FAKE_BLE_RECORD, chunk.toString("hex"));
    if (name === "drop") {
      end(6, "the link dropped: the reader went away");
      return;
    }
    pending += chunk.toString("latin1");
    let cr;
    while ((cr = pending.indexOf("\r")) >= 0) {
      const line = pending.slice(0, cr + 1);
      pending = pending.slice(cr + 1);
      if (answers[line]) slowly(answers[line]);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
