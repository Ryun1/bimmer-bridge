import { describe, expect, it } from "vitest";
import { formatDuration, formatHealth, formatWindows } from "../src/format.js";
import { HealthSchema, WindowsSchema } from "../src/agentClient.js";
import { healthBody, windowsBody } from "./fixtures.js";

const health = (o: Record<string, unknown> = {}) => HealthSchema.parse(healthBody(o));

describe("formatDuration", () => {
  it("renders compact durations", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(512)).toBe("8m 32s");
    expect(formatDuration(3 * 86400 + 4 * 3600 + 5 * 60 + 6)).toBe("3d 4h 5m");
    expect(formatDuration(7200)).toBe("2h 0m");
  });
});

describe("formatHealth", () => {
  it("covers every field the tool promises", () => {
    const t = formatHealth(health());
    expect(t).toContain("0.1.0");
    expect(t).toContain("8m 32s");
    expect(t).toContain("Microsoft Windows 10.0.26100");
    expect(t).toContain("Arm64");
    expect(t).toContain("X86");
    expect(t).toMatch(/session 1/i);
    expect(t).toMatch(/elevated: no/i);
    expect(t).toContain("192.168.64.3:8765");
    expect(t).toContain("INPALOAD (pid 4312)");
    expect(t).toMatch(/cable is unavailable to the bridge/i);
    expect(t).toMatch(/EDIABAS DLL: found/);
    expect(t).toContain("C:\\EDIABAS\\BIN\\api32.dll");
    expect(t).toMatch(/last cable use \(bridge agent only; BMW tools are not counted\): never/i);
  });

  it("starts with the Mac server's version and start time, then the agent's", () => {
    const startedAt = new Date(2026, 10, 22, 9, 5, 7); // local time
    const lines = formatHealth(health({ version: "0.3.0" }), null, { version: "0.3.0", startedAt }).split("\n");
    expect(lines[0]).toBe("Mac server 0.3.0, started 2026-11-22 09:05:07");
    expect(lines[1]).toMatch(/^Agent: ediabas-bridge-agent 0\.3\.0, up /);
    expect(lines.join("\n")).not.toMatch(/different versions/);
  });

  it("warns when the Mac server and the agent are different versions", () => {
    const t = formatHealth(health({ version: "0.2.2" }), null, { version: "0.3.0", startedAt: new Date() });
    expect(t.split("\n")[2]).toMatch(/^WARNING: the Mac server \(0\.3\.0\) and the agent \(0\.2\.2\) are different versions\. The agent in the VM is the older side\./);
  });

  it("warns that screenshots will not work in session 0", () => {
    const t = formatHealth(health({ sessionId: 0 }));
    expect(t).toMatch(/not .*interactive/i);
    expect(t).toMatch(/screenshots will not work/i);
    expect(formatHealth(health())).not.toMatch(/screenshot/i);
  });

  it("says the cable is free when no BMW tools are running", () => {
    const t = formatHealth(health({ conflictingProcesses: [] }));
    expect(t).toContain("BMW tools running: none.");
    expect(t).not.toMatch(/unavailable|free for the bridge/);
  });

  it("reports a missing DLL, elevation and a last cable use", () => {
    const t = formatHealth(
      health({ elevated: true, ediabas: { dllPath: "C:\\EDIABAS\\BIN\\api32.dll", dllFound: false }, lastCableUseAt: "2026-11-21T16:00:00Z" }),
    );
    expect(t).toMatch(/elevated: yes/i);
    expect(t).toMatch(/EDIABAS DLL: NOT found/);
    expect(t).toContain("2026-11-21T16:00:00Z");
  });

  it("says whether EDIABAS is loaded, and nothing when an older agent does not report it", () => {
    const dll = { dllPath: "C:\\EDIABAS\\BIN\\api32.dll", dllFound: true };
    expect(formatHealth(health({ ediabas: { ...dll, loaded: true } }))).toMatch(/^EDIABAS: loaded now/m);
    const off = formatHealth(health({ ediabas: { ...dll, loaded: false } }));
    expect(off).toMatch(/^EDIABAS: not loaded \(released after idle\).*about 10 s longer.*normal/m);
    const old = formatHealth(health());
    expect(old).not.toMatch(/^EDIABAS: /m);
    expect(old).not.toMatch(/EDIABAS: (not )?loaded/);
  });

  it("says when EDIABAS is stuck after a job ignored apiBreak, and that the agent must be restarted", () => {
    const dll = { dllPath: "C:\\EDIABAS\\BIN\\api32.dll", dllFound: true };
    const t = formatHealth(health({ ediabas: { ...dll, loaded: true, stuck: true } }));
    expect(t).toMatch(/^EDIABAS: STUCK: .*did not stop after apiBreak.*restart/m);
    expect(t).not.toMatch(/loaded now/);
    expect(formatHealth(health({ ediabas: { ...dll, loaded: true, stuck: false } }))).not.toMatch(/STUCK/);
  });

  it("says when EDIABAS is held open after a failed apiEnd", () => {
    const dll = { dllPath: "C:\\EDIABAS\\BIN\\api32.dll", dllFound: true };
    const t = formatHealth(health({ ediabas: { ...dll, loaded: true, heldOpen: true } }));
    expect(t).toContain("EDIABAS: held open after a failed apiEnd; the interface stays in use until the agent restarts (restart Windows or the scheduled task).");
    expect(t).not.toMatch(/loaded now/);
    expect(formatHealth(health({ ediabas: { ...dll, loaded: true, heldOpen: false } }))).not.toMatch(/held open/);
  });

  it("prints the policy revision after the Job policy line, cleaned", () => {
    const lines = formatHealth(health({ policyVersion: 6, capabilities: [] }), 6, undefined, null, null, "2026-11-30 (0.11.0): CAS refused\u001b[2J.").split("\n");
    const i = lines.findIndex((l) => l.startsWith("Job policy:"));
    expect(lines[i + 1]).toBe("Policy revision: 2026-11-30 (0.11.0): CAS refused [2J.");
  });

  it("prints no revision line when the Mac's policy has none", () => {
    expect(formatHealth(health({ policyVersion: 6, capabilities: [] }), 6)).not.toMatch(/Policy revision/);
  });

  describe("approvals", () => {
    const after = (approvals: unknown) => {
      const lines = formatHealth(health({ policyVersion: 3, capabilities: [], ...(approvals === undefined ? {} : { approvals }) }), 3).split("\n");
      return lines.slice(lines.findIndex((l) => l.startsWith("Job policy:")) + 1);
    };

    it("0 pinned, 0 ignored", () => {
      expect(after({ pinned: 0, ignored: 0 })).toEqual(["Approved jobs: 0 pinned, 0 ignored."]);
    });

    it("2 pinned, 0 ignored", () => {
      expect(after({ pinned: 2, ignored: 0 })).toEqual(["Approved jobs: 2 pinned, 0 ignored."]);
    });

    it("1 pinned, 5 ignored: says they approve nothing and where the pinned entry comes from", () => {
      expect(after({ pinned: 1, ignored: 5 })).toEqual([
        "Approved jobs: 1 pinned, 5 ignored.",
        "5 approval entries are ignored (unpinned, malformed or not upper case); ediabas_describe prints the pinned entry for each.",
      ]);
    });

    it("1 ignored: singular grammar", () => {
      expect(after({ pinned: 0, ignored: 1 })[1]).toBe(
        "1 approval entry is ignored (unpinned, malformed or not upper case); ediabas_describe prints the pinned entry for each.",
      );
    });

    it("lists each entry on its own line under 'Approved jobs:'", () => {
      expect(after({ pinned: 2, ignored: 0, entries: ["A:B@b8ae0dd9d242", "C:D@7b69322a754f"], hash: "0123456789ab" })).toEqual([
        "Approved jobs: 2 pinned, 0 ignored.",
        "  A:B@b8ae0dd9d242",
        "  C:D@7b69322a754f",
      ]);
    });

    it("pin lines carry their note", () => {
      const lines = formatHealth(
        health({ policyVersion: 3, capabilities: [], approvals: { pinned: 2, ignored: 0, entries: ["CAS:STATUS_WUP@f6249b42e439", "C:D@7b69322a754f"], hash: "0123456789ab" } }),
        3, undefined, null, null, null, { "CAS:STATUS_WUP": "wake-up reasons for the drain" },
      ).split("\n");
      expect(lines).toContain("  CAS:STATUS_WUP@f6249b42e439 — wake-up reasons for the drain");
      expect(lines).toContain("  C:D@7b69322a754f");
    });

    it("a 0.4.0 agent's {pinned, unpinned}: still read, and says unpinned stops working in 0.5.0", () => {
      expect(after({ pinned: 0, unpinned: 0 })).toEqual(["Approved jobs: 0 pinned, 0 unpinned."]);
      expect(after({ pinned: 1, unpinned: 3 })).toEqual([
        "Approved jobs: 1 pinned, 3 unpinned.",
        "3 unpinned approvals skip the description screen on this older agent and approve nothing from 0.5.0; ediabas_describe prints the pinned entry for each.",
      ]);
    });

    it("an older agent without the field: nothing", () => {
      expect(after(undefined)).toEqual([]);
      expect(formatHealth(health())).not.toContain("Approved jobs");
    });
  });

  it("strips control characters from agent strings", () => {
    const t = formatHealth(health({ conflictingProcesses: [{ name: "EVIL\u001b[2J\nX", pid: 1 }] }));
    expect(t).not.toContain("\u001b");
    expect(t).toContain("EVIL [2J X");
  });

  describe("telegram rule and check", () => {
    const dll = { dllPath: "C:\\EDIABAS\\BIN\\api32.dll", dllFound: true };
    const sha = "ab".repeat(32);
    const tg = (o: Record<string, unknown> = {}, ediabas: Record<string, unknown> = { interface: null, requireGate: false }) =>
      health({ ediabas: { ...dll, ...ediabas }, telegramsVersion: 1, telegramsSha256: sha, telegramCheck: { mode: "enforce", latch: null }, ...o });

    it("says nothing for an agent that reports neither", () => {
      const t = formatHealth(health(), null, undefined, null, sha);
      expect(t).not.toMatch(/Telegram|EDIABAS interface/);
    });

    it("reports the version, the check and the interface", () => {
      const t = formatHealth(tg(), null, undefined, null, sha);
      expect(t).toContain(`Telegram rule: agent version 1 (sha256 ${sha.slice(0, 12)}); check: enforce.`);
      expect(t).toContain("EDIABAS interface: from EDIABAS.INI (apiInit).");
      expect(t).not.toMatch(/LATCHED/);
      expect(formatHealth(tg({}, { interface: "GATE:OBD", requireGate: true }))).toContain(
        "EDIABAS interface: GATE:OBD (apiInitExt); only a GATE: interface is allowed.",
      );
    });

    it("warns when the Mac's policy/telegrams.json is not the agent's file", () => {
      const t = formatHealth(tg(), null, undefined, null, "cd".repeat(32));
      expect(t).toMatch(/^WARNING: the agent's telegram rule \(sha256 abababababab\) is not the same file as this Mac's policy\/telegrams\.json \(cdcdcdcdcdcd\)\. The agent enforces its own copy\. /m);
      expect(formatHealth(tg(), null, undefined, null, null)).not.toMatch(/WARNING: the agent's telegram rule/);
    });

    it("shows a latch prominently, with what was refused and what to do", () => {
      const latch = {
        at: "2026-11-24T10:00:00Z",
        code: "telegram_not_allowed",
        reason: "service",
        function: "SENDECUTEL",
        concept: "010F",
        frame: "83 12 F1 14 FF FF",
        message: "EDIABAS sent 83 12 F1 14 FF FF under concept 010F, which the telegram rule refuses (service).",
      };
      const t = formatHealth(tg({ telegramCheck: { mode: "enforce", latch } }));
      expect(t).toMatch(
        /^TELEGRAM CHECK LATCHED at 2026-11-24T10:00:00Z \[telegram_not_allowed\] \(SENDECUTEL, telegram 83 12 F1 14 FF FF, concept 010F, reason service\): EDIABAS sent .*Every EDIABAS tool is refused until the user restarts the agent.*never retry/m,
      );
    });

    it("warns about off, explains report, and flags requireGate without a gate", () => {
      expect(formatHealth(tg({ telegramCheck: { mode: "off", latch: null } }))).toMatch(/^WARNING: the agent's telegram check is off/m);
      expect(formatHealth(tg({}, { interface: "STD:OBD", requireGate: true }))).toMatch(/^WARNING: requireGate is set but the interface is not a GATE: one/m);
    });

    it("says when the agent's rule did not load", () => {
      expect(formatHealth(tg({ telegramsVersion: null, telegramsSha256: null }))).toContain("Telegram rule: agent did not load one; check: enforce.");
    });
  });

  describe("telegram gate and remote shells", () => {
    const dll = { dllPath: "C:\\EDIABAS\\BIN\\api32.dll", dllFound: true };
    // The first 12 digits are the `loadedList` of the right DLL.
    const sha = "703efcbd63c0" + "ab".repeat(26);
    const goodGate = { iniMode: "enforce", loadedMode: "enforce", loadedRule: 2, loadedList: "703efcbd63c0" };
    const noneLoaded = { iniMode: "enforce", loadedMode: null, loadedRule: null, loadedList: null };
    const gated = (ediabas: Record<string, unknown> = {}, o: Record<string, unknown> = {}) =>
      formatHealth(
        health({
          ediabas: { ...dll, interface: "GATE:OBD", requireGate: true, gate: goodGate, ...ediabas },
          telegramsVersion: 2,
          telegramsSha256: sha,
          telegramCheck: { mode: "enforce", latch: null },
          remoteShells: [],
          ...o,
        }),
        null,
        undefined,
        null,
        sha,
      );
    const line = (s: string) => new RegExp(`^${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m");

    const UNGATED =
      "WARNING: EDIABAS is opened without the telegram gate (ediabasInterface is not a GATE: interface). Nothing stops a telegram before it is sent; do not read a car like this.";
    const REQUIRE_OFF = "WARNING: requireGate is off, so the agent does not insist on an enforcing telegram gate.";
    const REPORT = "WARNING: the telegram check is in report mode: what it finds is logged in the VM, and requests carry on.";
    const INI_LOG =
      "WARNING: XGate.ini says Mode=log: the telegram gate forwards every telegram. The user sets Mode=enforce in XGate.ini beside api32.dll before any read from a car.";
    const SSHD =
      "WARNING: sshd is running in the VM: a shell into the VM goes around every check of the bridge. Before a session at the car the user stops it (Stop-Service sshd).";
    const SHELLS_UNKNOWN = "WARNING: the agent could not check for a remote shell in the VM (sshd). The user looks at agent.log in the VM.";
    const wrongDll = (m: string, l: string) =>
      `WARNING: the loaded XGate32.dll reports mode=${m}, list ${l}; the agent's telegram rule is 703efcbd63c0. The user installs the XGate32.dll built from this release.`;

    it("an enforcing gate with the agent's list, requireGate on and no remote shell: no WARNING", () => {
      const t = gated();
      expect(t).toMatch(line("Telegram gate: XGate.ini Mode=enforce; last loaded: mode=enforce, rule v2, list 703efcbd63c0."));
      expect(t).not.toMatch(/^WARNING/m);
    });

    it("an interface that is null or not GATE: is ungated", () => {
      expect(gated({ interface: null, requireGate: false, gate: null })).toMatch(line(UNGATED));
      expect(gated({ interface: "STD:OBD", requireGate: false, gate: null })).toMatch(line(UNGATED));
      expect(gated()).not.toMatch(line(UNGATED));
    });

    it("a GATE: interface with requireGate off", () => {
      expect(gated({ requireGate: false })).toMatch(line(REQUIRE_OFF));
      expect(gated({ interface: null, requireGate: false, gate: null })).not.toMatch(line(REQUIRE_OFF));
    });

    it("the telegram check in report mode", () => {
      expect(gated({}, { telegramCheck: { mode: "report", latch: null } })).toMatch(line(REPORT));
    });

    it("a gate not loaded since the agent started", () => {
      const t = gated({ gate: noneLoaded });
      expect(t).toMatch(line("Telegram gate: XGate.ini Mode=enforce; not loaded since the agent started."));
      expect(t).not.toMatch(/^WARNING/m);
    });

    it("a loaded gate that does not report its mode (a DLL from before 0.10.0)", () => {
      const t = gated({ gate: { iniMode: "enforce", loadedMode: "unreported", loadedRule: null, loadedList: null } });
      expect(t).toMatch(line("Telegram gate: XGate.ini Mode=enforce; last loaded: mode=unreported, rule unknown, list unknown."));
      expect(t).toMatch(line(wrongDll("unreported", "unknown")));
      expect(t).not.toMatch(/not loaded since/);
    });

    it("XGate.ini at Mode=log", () => {
      expect(gated({ gate: { ...goodGate, iniMode: "log" } })).toMatch(line(INI_LOG));
    });

    it("a loaded DLL that is not enforcing, or has another list", () => {
      expect(gated({ gate: { ...goodGate, loadedMode: "log" } })).toMatch(line(wrongDll("log", "703efcbd63c0")));
      expect(gated({ gate: { ...goodGate, loadedList: "111111111111" } })).toMatch(line(wrongDll("enforce", "111111111111")));
      // Compared case-insensitively; skipped when the agent reports no telegramsSha256.
      expect(gated({ gate: { ...goodGate, loadedList: "703EFCBD63C0" } })).not.toMatch(/XGate32\.dll/);
      expect(gated({ gate: { ...goodGate, loadedList: "111111111111" } }, { telegramsSha256: null })).not.toMatch(/XGate32\.dll/);
    });

    it("a GATE: interface without `gate` (an agent before it): no gate line", () => {
      const t = gated({ gate: undefined });
      expect(t).not.toMatch(/Telegram gate|XGate/);
      expect(gated({ gate: null })).not.toMatch(/Telegram gate|XGate/);
    });

    it("remote shells: names, could not check, none, and an older agent", () => {
      expect(gated({}, { remoteShells: ["sshd"] })).toMatch(line(SSHD));
      expect(gated({}, { remoteShells: null })).toMatch(line(SHELLS_UNKNOWN));
      expect(gated({}, { remoteShells: [] })).not.toMatch(/remote shell|sshd/);
      expect(gated({}, { remoteShells: undefined })).not.toMatch(/remote shell|sshd/);
    });

    it("an sshd-session (OpenSSH 9.8+) is named, with how to close it", () => {
      const withSession = (names: string) =>
        `WARNING: ${names} is running in the VM: a shell into the VM goes around every check of the bridge. Before a session at the car the user stops it (Stop-Service sshd) and closes any open session (an sshd-session that stays listed: log that session out, or restart Windows in the VM).`;
      expect(gated({}, { remoteShells: ["sshd", "sshd-session"] })).toMatch(line(withSession("sshd, sshd-session")));
      expect(gated({}, { remoteShells: ["sshd-session"] })).toMatch(line(withSession("sshd-session")));
      expect(gated({}, { remoteShells: ["sshd"] })).not.toMatch(/closes any open session/);
    });

    it("an agent that reports no interface gets none of the gate lines", () => {
      const t = formatHealth(
        health({ ediabas: dll, telegramsVersion: 1, telegramsSha256: sha, telegramCheck: { mode: "enforce", latch: null } }),
        null,
        undefined,
        null,
        sha,
      );
      expect(t).not.toMatch(/WARNING|Telegram gate/);
    });
  });
});

describe("formatWindows", () => {
  it("renders a compact table, front-most first", () => {
    const t = formatWindows(WindowsSchema.parse(windowsBody()));
    const lines = t.split("\n");
    expect(lines[0]).toMatch(/2 windows.*front-most first/i);
    expect(t).toMatch(/title\s+\|?\s*process/i);
    const inpa = lines.findIndex((l) => l.includes("INPA - BMW Group"));
    const pm = lines.findIndex((l) => l.includes("Program Manager"));
    expect(inpa).toBeGreaterThan(0);
    expect(pm).toBeGreaterThan(inpa);
    expect(lines[inpa]).toContain("INPALOAD");
    expect(lines[inpa]).toContain("4312");
    expect(lines[inpa]).toContain("1280x800");
    expect(lines[inpa]).toMatch(/\bno\b/);
    expect(lines[pm]).toMatch(/\byes\b/);
    expect(lines[pm]).toContain("?"); // unknown process
  });

  it("says so when there are none", () => {
    expect(formatWindows({ windows: [] })).toMatch(/no visible windows/i);
  });

  it("truncates very long titles and strips control characters", () => {
    const t = formatWindows({
      windows: [{ handle: "0x1", title: "A".repeat(200) + "\tB\n", processName: "p", pid: 1, bounds: { x: 0, y: 0, width: 1, height: 1 }, minimized: false }],
    });
    expect(t).not.toContain("A".repeat(100));
    expect(t.split("\n").every((l) => !/[\u0000-\u0008\u000b-\u001f]/.test(l))).toBe(true);
  });
});

describe("formatHealth: the warning names the older side", () => {
  const stale = () => health({ version: "0.11.0", policyVersion: 6, policySha256: "a".repeat(64), capabilities: [] });
  const mac = { version: "0.9.1", startedAt: new Date("2026-12-01T09:00:00Z") };

  it("a Mac on policy 5 against an agent on 6 says the Mac is older in all three warnings, never the Update line", () => {
    const t = formatHealth(stale(), 5, mac, "b".repeat(64));
    const warnings = t.split("\n").filter((l) => l.startsWith("WARNING"));
    expect(warnings).toHaveLength(3);
    for (const w of warnings) {
      expect(w).toContain("The Mac server is the older side. Quit Claude completely (Cmd+Q)");
      expect(w).toContain("dev/update-mac.sh");
    }
    expect(t).not.toContain("Update line");
    expect(t).toContain("the Mac server (0.9.1) and the agent (0.11.0) are different versions");
  });

  it("an older agent gets the agent hint", () => {
    const t = formatHealth(stale(), 6, { ...mac, version: "0.12.0" }, "b".repeat(64));
    expect(t).toContain("The agent in the VM is the older side.");
    expect(t).toContain("Update line");
  });

  it("warns when the files on disk are not the running version", () => {
    expect(formatHealth(health(), null, { ...mac, diskVersion: "0.12.0" })).toContain(
      "WARNING: this Mac server is running 0.9.1, but the server files on disk are 0.12.0: quit Claude completely (Cmd+Q) and open it again.",
    );
    expect(formatHealth(health(), null, { ...mac, diskVersion: "0.9.1" })).not.toContain("on disk");
    expect(formatHealth(health(), null, { ...mac, diskVersion: null })).not.toContain("on disk");
  });
});
