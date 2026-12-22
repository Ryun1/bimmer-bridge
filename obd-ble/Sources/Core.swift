// The pure parts of obd-ble: arguments, the name match, the line guard, the line queue and write chunks.
// No CoreBluetooth here, so `--self-test` checks all of it without a Bluetooth stack.

let contractLine = "obd-ble contract 1"
let usageLine = "usage: obd-ble --name <text> [--service <uuid>] [--timeout-ms <1000-120000>] | --version | --self-test"

// MARK: - Arguments

enum Mode { case run, version, selfTest }

struct Options: Equatable {
    var name = ""
    var service = "FFF0"
    var timeoutMs = 20000
    var mode = Mode.run
}

struct UsageError: Error { let message: String }

/// Parses the arguments after the program name. `--version` and `--self-test` need nothing else.
func parseArguments(_ args: [String]) -> Result<Options, UsageError> {
    var o = Options()
    var nameGiven = false
    var i = 0
    func value() -> String? {
        guard i + 1 < args.count else { return nil }
        i += 1
        return args[i]
    }
    while i < args.count {
        let a = args[i]
        switch a {
        case "--version": o.mode = .version
        case "--self-test": o.mode = .selfTest
        case "--name":
            guard let v = value() else { return .failure(UsageError(message: "--name needs a value")) }
            guard (1...40).contains(v.count) else {
                return .failure(UsageError(message: "--name must be 1 to 40 characters"))
            }
            o.name = v
            nameGiven = true
        case "--service":
            guard let v = value() else { return .failure(UsageError(message: "--service needs a value")) }
            guard isUUID(v) else {
                return .failure(UsageError(message: "--service must be a 16-bit, 32-bit or 128-bit UUID"))
            }
            o.service = v.uppercased()
        case "--timeout-ms":
            guard let v = value() else { return .failure(UsageError(message: "--timeout-ms needs a value")) }
            guard let n = Int(v), (1000...120000).contains(n) else {
                return .failure(UsageError(message: "--timeout-ms must be a whole number from 1000 to 120000"))
            }
            o.timeoutMs = n
        default:
            return .failure(UsageError(message: "unknown argument \(a)"))
        }
        i += 1
    }
    if o.mode == .run && !nameGiven { return .failure(UsageError(message: "--name is required")) }
    return .success(o)
}

/// 4 or 8 hex digits, or the 8-4-4-4-12 form (what CBUUID(string:) accepts without trapping).
private func isUUID(_ s: String) -> Bool {
    let hex = Set("0123456789abcdefABCDEF")
    func allHex(_ part: Substring) -> Bool { part.allSatisfy { hex.contains($0) } }
    if s.count == 4 || s.count == 8 { return allHex(Substring(s)) }
    let parts = s.split(separator: "-", omittingEmptySubsequences: false)
    return parts.map(\.count) == [8, 4, 4, 4, 12] && parts.allSatisfy(allHex)
}

// MARK: - Name match

/// True when the advertised name contains the wanted text, case ignored. No name never matches.
func nameMatches(advertised: String?, wanted: String) -> Bool {
    guard let advertised, !advertised.isEmpty, !wanted.isEmpty else { return false }
    return advertised.lowercased().contains(wanted.lowercased())
}

// MARK: - Line guard

/// A cheap second guard on what reaches the reader (the bridge's gate is the policy). Input is cut
/// into lines at CR; a line passes, CR included, only when it is at most 16 bytes with its CR and
/// every other byte is printable ASCII (0x20...0x7E), at least one of them not a space. A blank
/// line (a lone CR, or spaces only) is dropped: an ELM327 ignores spaces and repeats its last
/// command on an empty line, and that command need not have come from this helper. Any line
/// that does not pass is dropped whole and its length reported. A line that passes 16 bytes before its CR is reported once, as 17 (the count
/// when the limit was passed), and everything up to and including its CR is discarded, whichever
/// feeds it arrives in; the guard resumes with the byte after that CR.
struct LineGuard {
    static let maxLine = 16
    private var pending: [UInt8] = []
    private var discarding = false  // inside an over-long line, already reported

    mutating func feed(_ bytes: [UInt8]) -> (send: [[UInt8]], dropped: [Int]) {
        var send: [[UInt8]] = []
        var dropped: [Int] = []
        for b in bytes {
            if discarding {
                if b == 0x0D { discarding = false }
                continue
            }
            pending.append(b)
            if b != 0x0D {
                if pending.count > LineGuard.maxLine {
                    dropped.append(pending.count)
                    pending = []
                    discarding = true
                }
                continue
            }
            let line = pending
            pending = []
            let body = line.dropLast()
            if line.count <= LineGuard.maxLine && body.allSatisfy({ (0x20...0x7E).contains($0) })
                && body.contains(where: { (0x21...0x7E).contains($0) }) {
                send.append(line)
            } else {
                dropped.append(line.count)
            }
        }
        return (send, dropped)
    }
}

// MARK: - Line queue

/// The lines that passed the guard and wait for `ready` or for room to write, oldest first.
struct LineQueue {
    static let limit = 64
    private var lines: [[UInt8]] = []

    var count: Int { lines.count }
    var isEmpty: Bool { lines.isEmpty }

    /// Queues the line, or refuses it (false) when `limit` lines are already waiting; the caller
    /// reports a refused line as dropped. The stdin thread never blocks, so this bounds the memory
    /// a fast writer can take, above all before `ready`.
    mutating func push(_ line: [UInt8]) -> Bool {
        guard lines.count < LineQueue.limit else { return false }
        lines.append(line)
        return true
    }

    mutating func pop() -> [UInt8]? {
        lines.isEmpty ? nil : lines.removeFirst()
    }
}

// MARK: - Write chunks

/// Splits a line into pieces of at most `size` bytes (the link's write size), in order.
func chunks(_ line: [UInt8], size: Int) -> [[UInt8]] {
    let size = max(size, 1)
    return stride(from: 0, to: line.count, by: size).map { Array(line[$0..<min($0 + size, line.count)]) }
}

// MARK: - Write gate

/// Whether a write without response may go now. CoreBluetooth's `canSendWriteWithoutResponse` can be
/// false on a fresh connection until something has been written, and `peripheralIsReady` then never
/// comes: so the first write is tried whatever it says, and every later one waits for room.
struct WriteGate {
    enum Answer { case go, goWithoutRoom, wait }
    private var tried = false

    mutating func ask(hasRoom: Bool) -> Answer {
        guard hasRoom || !tried else { return .wait }
        tried = true
        return hasRoom ? .go : .goWithoutRoom
    }
}

// MARK: - Events

enum JSONValue { case text(String), number(Int) }

/// One stderr event as a JSON object, keys in the order given.
func jsonEvent(_ fields: [(String, JSONValue)]) -> String {
    func quote(_ s: String) -> String {
        var out = "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case _ where u.value < 0x20:
                let h = String(u.value, radix: 16)
                out += "\\u" + String(repeating: "0", count: 4 - h.count) + h
            default: out.unicodeScalars.append(u)
            }
        }
        return out + "\""
    }
    let body = fields.map { key, value -> String in
        switch value {
        case .text(let s): return "\(quote(key)):\(quote(s))"
        case .number(let n): return "\(quote(key)):\(n)"
        }
    }
    return "{" + body.joined(separator: ",") + "}"
}

// MARK: - Self-test

/// Runs every check, printing `ok <name>` or `FAIL <name>` per check. True when all pass.
func runSelfTest() -> Bool {
    var allPassed = true
    func check(_ name: String, _ passed: Bool) {
        print(passed ? "ok \(name)" : "FAIL \(name)")
        if !passed { allPassed = false }
    }
    func options(_ args: [String]) -> Options? {
        if case .success(let o) = parseArguments(args) { return o }
        return nil
    }
    func isUsageError(_ args: [String]) -> Bool {
        if case .failure = parseArguments(args) { return true }
        return false
    }
    func bytes(_ s: String) -> [UInt8] { Array(s.utf8) }

    let defaults = options(["--name", "VEEPEAK"])
    check("arguments: defaults",
          defaults?.name == "VEEPEAK" && defaults?.service == "FFF0"
              && defaults?.timeoutMs == 20000 && defaults?.mode == .run)
    check("arguments: no arguments is a usage error", isUsageError([]))
    check("arguments: empty name is a usage error", isUsageError(["--name", ""]))
    check("arguments: 41-character name is a usage error",
          isUsageError(["--name", String(repeating: "A", count: 41)]))
    check("arguments: 40-character name is allowed",
          options(["--name", String(repeating: "A", count: 40)]) != nil)
    check("arguments: timeout 999 is a usage error", isUsageError(["--name", "x", "--timeout-ms", "999"]))
    check("arguments: timeout 120001 is a usage error",
          isUsageError(["--name", "x", "--timeout-ms", "120001"]))
    check("arguments: timeout 1000 is allowed",
          options(["--name", "x", "--timeout-ms", "1000"])?.timeoutMs == 1000)
    check("arguments: service is upper-cased",
          options(["--name", "x", "--service", "fff0"])?.service == "FFF0")
    check("arguments: a service that is not a UUID is a usage error",
          isUsageError(["--name", "x", "--service", "nope"]))
    check("arguments: an unknown argument is a usage error", isUsageError(["--name", "x", "--bogus"]))
    check("arguments: --version", options(["--version"])?.mode == .version)
    check("arguments: --self-test", options(["--self-test"])?.mode == .selfTest)

    check("nameMatches: same name, other case", nameMatches(advertised: "VEEPEAK", wanted: "veepeak"))
    check("nameMatches: contained", nameMatches(advertised: "My VEEPEAK-2", wanted: "VEEPEAK"))
    check("nameMatches: nil is false", !nameMatches(advertised: nil, wanted: "VEEPEAK"))
    check("nameMatches: empty is false", !nameMatches(advertised: "", wanted: "VEEPEAK"))
    check("nameMatches: other name is false", !nameMatches(advertised: "OBDII", wanted: "VEEPEAK"))

    do {
        var g = LineGuard()
        let r = g.feed(bytes("ATI\r"))
        check("guard: one line passes", r.send == [bytes("ATI\r")] && r.dropped == [])
    }
    do {
        var g = LineGuard()
        let first = g.feed(bytes("AT"))
        let second = g.feed(bytes("I\r"))
        check("guard: a line split over two feeds passes on the second",
              first.send.isEmpty && first.dropped.isEmpty && second.send == [bytes("ATI\r")])
    }
    do {
        var g = LineGuard()
        let r = g.feed(bytes("ATI\r010C\r"))
        check("guard: two lines in one feed", r.send == [bytes("ATI\r"), bytes("010C\r")] && r.dropped == [])
    }
    do {
        var g = LineGuard()
        let r = g.feed(bytes(String(repeating: "A", count: 16) + "\r"))
        check("guard: a 17-byte line is dropped", r.send.isEmpty && r.dropped == [17])
        var g16 = LineGuard()
        let r16 = g16.feed(bytes(String(repeating: "A", count: 15) + "\r"))
        check("guard: a 16-byte line passes", r16.send.count == 1 && r16.dropped.isEmpty)
    }
    do {
        var g = LineGuard()
        let r = g.feed([0x41, 0x54, 0x01, 0x49, 0x0D])
        check("guard: a control byte drops the line", r.send.isEmpty && r.dropped == [5])
        var lf = LineGuard()
        let rlf = lf.feed(bytes("ATI\n\r"))
        check("guard: a line holding LF is dropped", rlf.send.isEmpty && rlf.dropped == [5])
        var hi = LineGuard()
        let rhi = hi.feed([0x41, 0xC3, 0xA9, 0x0D])
        check("guard: a byte above 0x7E drops the line", rhi.send.isEmpty && rhi.dropped == [4])
    }
    do {
        var g = LineGuard()
        let long = g.feed(bytes(String(repeating: "A", count: 40)))
        check("guard: 40 bytes with no CR are reported once (as 17), nothing sent",
              long.send.isEmpty && long.dropped == [17])
        let tail = g.feed(bytes("04\r"))
        check("guard: the over-long line's tail is discarded with no second report",
              tail.send.isEmpty && tail.dropped.isEmpty)
        let next = g.feed(bytes("ATI\r"))
        check("guard: the line after the over-long line's CR passes",
              next.send == [bytes("ATI\r")] && next.dropped.isEmpty)
    }
    do {
        var g = LineGuard()
        let r = g.feed(bytes(String(repeating: "x", count: 20) + "04\rATI\r"))
        check("guard: 20 junk bytes, 04, ATI in one feed sends only ATI, one report",
              r.send == [bytes("ATI\r")] && r.dropped == [17])
    }

    do {
        var g = LineGuard()
        let r = g.feed(bytes("\r"))
        check("guard: a lone CR is dropped as 1", r.send.isEmpty && r.dropped == [1])
        var sp = LineGuard()
        let rsp = sp.feed(bytes("  \r"))
        check("guard: a spaces-only line is dropped as 3", rsp.send.isEmpty && rsp.dropped == [3])
        var inner = LineGuard()
        let rin = inner.feed(bytes("AT I\r"))
        check("guard: a space inside a real line still passes", rin.send == [bytes("AT I\r")] && rin.dropped.isEmpty)
    }

    do {
        var q = LineQueue()
        var accepted = 0
        for i in 0..<LineQueue.limit where q.push(bytes("L\(i)\r")) { accepted += 1 }
        let overflow = q.push(bytes("X\r"))
        check("queue: 64 lines are taken, the 65th is refused", accepted == 64 && !overflow && q.count == 64)
        let first = q.pop()
        check("queue: lines come out in order", first == bytes("L0\r"))
        check("queue: a line is taken again once there is room", q.push(bytes("Y\r")) && q.count == 64)
        var e = LineQueue()
        check("queue: an empty queue pops nothing", e.isEmpty && e.pop() == nil)
    }

    check("chunks: size 4",
          chunks(bytes("0123456789\r"), size: 4) == [bytes("0123"), bytes("4567"), bytes("89\r")])
    check("chunks: size 20 is one chunk", chunks(bytes("0123456789\r"), size: 20) == [bytes("0123456789\r")])

    do {
        var g = WriteGate()
        check("write gate: the first write goes without room", g.ask(hasRoom: false) == .goWithoutRoom)
        check("write gate: the second waits for room", g.ask(hasRoom: false) == .wait)
        check("write gate: it goes once there is room", g.ask(hasRoom: true) == .go)
        check("write gate: then waits again", g.ask(hasRoom: false) == .wait)
        var h = WriteGate()
        check("write gate: a first write with room uses up the free one", h.ask(hasRoom: true) == .go && h.ask(hasRoom: false) == .wait)
    }

    check("json: event with escaped text",
          jsonEvent([("event", .text("end")), ("reason", .text("a \"b\"\\\n"))])
              == #"{"event":"end","reason":"a \"b\"\\\n"}"#)
    check("json: event with a number",
          jsonEvent([("event", .text("dropped")), ("bytes", .number(23))]) == #"{"event":"dropped","bytes":23}"#)

    return allPassed
}
