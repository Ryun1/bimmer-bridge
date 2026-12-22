// obd-ble: relays bytes between stdin/stdout and an OBD reader's Bluetooth LE characteristics.
// One process is one connection: it never reconnects. The contract (arguments, the three streams,
// exit codes) is in obd-ble/README.md. The pure parts and their self-test are in Core.swift.
import CoreBluetooth
import Foundation

signal(SIGPIPE, SIG_IGN)  // a closed stdout or stderr must not kill it before the end event

/// Writes every byte to a file descriptor; gives up quietly when the other end is gone.
func writeAll(_ fd: Int32, _ bytes: [UInt8]) {
    var offset = 0
    while offset < bytes.count {
        let n = bytes[offset...].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
        if n > 0 { offset += n } else if n < 0 && errno == EINTR { continue } else { return }
    }
}

/// One JSON event on stderr.
func emit(_ fields: [(String, JSONValue)]) {
    writeAll(2, Array((jsonEvent(fields) + "\n").utf8))
}

let options: Options
switch parseArguments(Array(CommandLine.arguments.dropFirst())) {
case .failure(let e):
    emit([("event", .text("end")), ("reason", .text("\(e.message); \(usageLine)"))])
    exit(64)
case .success(let o):
    options = o
}
switch options.mode {
case .version:
    print(contractLine)
    exit(0)
case .selfTest:
    exit(runSelfTest() ? 0 : 1)
case .run:
    break
}

final class Relay: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    let o: Options
    let serviceUUID: CBUUID
    var central: CBCentralManager!
    var reader: CBPeripheral?
    var readerName = ""
    var notifyChar: CBCharacteristic?
    var writeChar: CBCharacteristic?
    var writeType = CBCharacteristicWriteType.withoutResponse
    var writeBytes = 20
    var scanning = false
    var scanEventSent = false
    var ready = false
    var ending = false
    var endCode: Int32 = 0
    var lineGuard = LineGuard()
    var lines = LineQueue()           // passed the guard, waiting for ready or for room to write
    var chunkQueue: [[UInt8]] = []    // the line being written, split to the write size
    var writeGate = WriteGate()       // for writes without response
    var awaitingResponse = false      // a write-with-response is in flight

    init(_ o: Options) {
        self.o = o
        serviceUUID = CBUUID(string: o.service)
        super.init()
        central = CBCentralManager(delegate: self, queue: .main)
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(o.timeoutMs)) { [self] in
            if !ready { timedOut() }
        }
    }

    // MARK: Ending

    /// Every exit path comes here: the end event first, then the connection is cancelled.
    func finish(_ code: Int32, _ reason: String) {
        guard !ending else { return }
        ending = true
        endCode = code
        emit([("event", .text("end")), ("reason", .text(reason))])
        // Below powered-on, scanning has already stopped and every link is down, and CoreBluetooth
        // takes no commands (CBCentralManager.h, centralManagerDidUpdateState:).
        guard central.state == .poweredOn else { exit(code) }
        if scanning { central.stopScan() }
        if let r = reader, r.state != .disconnected {
            central.cancelPeripheralConnection(r)
            // didDisconnectPeripheral exits; this caps the wait if it never comes.
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { exit(code) }
        } else {
            exit(code)
        }
    }

    func timedOut() {
        let within = "within \(o.timeoutMs) ms"
        if reader != nil {
            finish(5, "the reader \(readerName) was found but was not ready \(within)")
        } else if central.state == .poweredOn {
            finish(2, "the reader was not found \(within)")
        } else if CBCentralManager.authorization == .notDetermined {
            finish(3, "Bluetooth permission was not given \(within)")
        } else {
            finish(4, "Bluetooth did not come on \(within)")
        }
    }

    // MARK: Input from the bridge

    func input(_ bytes: [UInt8]) {
        guard !ending else { return }
        let r = lineGuard.feed(bytes)
        for n in r.dropped { emit([("event", .text("dropped")), ("bytes", .number(n))]) }
        for line in r.send where !lines.push(line) {
            emit([("event", .text("dropped")), ("bytes", .number(line.count))])  // the queue is full
        }
        pump()
    }

    /// Writes queued lines to the one write characteristic, as fast as the link takes them.
    func pump() {
        guard ready, !ending, let p = reader, let w = writeChar else { return }
        while true {
            if chunkQueue.isEmpty {
                guard let line = lines.pop() else { return }
                chunkQueue = chunks(line, size: writeBytes)
            }
            if writeType == .withoutResponse {
                switch writeGate.ask(hasRoom: p.canSendWriteWithoutResponse) {
                case .wait: return  // peripheralIsReady resumes
                case .goWithoutRoom: emit([("event", .text("forced-write")), ("bytes", .number(chunkQueue[0].count))])
                case .go: break
                }
                p.writeValue(Data(chunkQueue.removeFirst()), for: w, type: .withoutResponse)
            } else {
                guard !awaitingResponse else { return }  // didWriteValueFor resumes
                awaitingResponse = true
                p.writeValue(Data(chunkQueue.removeFirst()), for: w, type: .withResponse)
                return
            }
        }
    }

    // MARK: Central

    func centralManagerDidUpdateState(_ c: CBCentralManager) {
        if c.state != .poweredOn { scanning = false }  // below powered-on the scan has stopped
        switch c.state {
        case .poweredOn:
            guard reader == nil, !scanning, !ending else { return }
            scanning = true
            if !scanEventSent {
                scanEventSent = true
                emit([("event", .text("scanning"))])
            }
            c.scanForPeripherals(withServices: nil, options: nil)  // the reader may not advertise its service
        case .unauthorized:
            finish(3, "Bluetooth is not allowed for this app (System Settings, Privacy & Security, Bluetooth)")
        case .poweredOff:
            finish(ready ? 6 : 4, ready ? "the link dropped: Bluetooth was turned off" : "Bluetooth is off")
        case .unsupported:
            finish(4, "this Mac has no Bluetooth LE")
        default:
            // Unknown or resetting (bluetoothd restarting). Any link is down and, as a rule, no
            // didDisconnectPeripheral follows, so a found reader is lost here. With no reader yet,
            // wait for the next state (a new scan starts when it is powered on again).
            if reader != nil {
                finish(ready ? 6 : 5, "the link dropped: Bluetooth reset")
            }
        }
    }

    func centralManager(_ c: CBCentralManager, didDiscover p: CBPeripheral,
                        advertisementData ad: [String: Any], rssi: NSNumber) {
        guard reader == nil, !ending else { return }
        let advertised = ad[CBAdvertisementDataLocalNameKey] as? String
        let name: String
        if nameMatches(advertised: p.name, wanted: o.name), let n = p.name {
            name = n
        } else if nameMatches(advertised: advertised, wanted: o.name), let n = advertised {
            name = n
        } else {
            return
        }
        reader = p
        readerName = name
        p.delegate = self
        c.stopScan()
        scanning = false
        c.connect(p, options: nil)
    }

    func centralManager(_ c: CBCentralManager, didConnect p: CBPeripheral) {
        guard !ending else { return }
        p.discoverServices([serviceUUID])
    }

    func centralManager(_ c: CBCentralManager, didFailToConnect p: CBPeripheral, error: Error?) {
        finish(5, "connecting to \(readerName) failed\(describe(error))")
    }

    func centralManager(_ c: CBCentralManager, didDisconnectPeripheral p: CBPeripheral, error: Error?) {
        if ending { exit(endCode) }
        if ready {
            finish(6, "the link dropped\(describe(error))")
        } else {
            finish(5, "\(readerName) disconnected before it was ready\(describe(error))")
        }
    }

    // MARK: Peripheral

    func peripheral(_ p: CBPeripheral, didDiscoverServices error: Error?) {
        guard !ending else { return }
        if let error { return finish(5, "finding the services of \(readerName) failed\(describe(error))") }
        guard let s = p.services?.first(where: { $0.uuid == serviceUUID }) else {
            return finish(5, "\(readerName) has no service \(o.service)")
        }
        p.discoverCharacteristics(nil, for: s)
    }

    func peripheral(_ p: CBPeripheral, didDiscoverCharacteristicsFor s: CBService, error: Error?) {
        guard !ending, s.uuid == serviceUUID else { return }
        if let error { return finish(5, "finding the characteristics of \(o.service) failed\(describe(error))") }
        let all = s.characteristics ?? []
        guard let n = all.first(where: { !$0.properties.isDisjoint(with: [.notify, .indicate]) }) else {
            return finish(5, "service \(o.service) has no notify or indicate characteristic")
        }
        guard let w = all.first(where: { !$0.properties.isDisjoint(with: [.write, .writeWithoutResponse]) }) else {
            return finish(5, "service \(o.service) has no write characteristic")
        }
        notifyChar = n
        writeChar = w
        writeType = w.properties.contains(.writeWithoutResponse) ? .withoutResponse : .withResponse
        writeBytes = max(p.maximumWriteValueLength(for: writeType), 1)
        p.setNotifyValue(true, for: n)
    }

    func peripheral(_ p: CBPeripheral, didUpdateNotificationStateFor ch: CBCharacteristic, error: Error?) {
        guard !ending, ch === notifyChar else { return }
        guard error == nil, ch.isNotifying else {
            return finish(ready ? 6 : 5, "notifications on \(ch.uuid.uuidString) are off\(describe(error))")
        }
        guard !ready, let w = writeChar else { return }
        ready = true
        emit([("event", .text("ready")), ("name", .text(readerName)), ("service", .text(o.service)),
              ("notify", .text(ch.uuid.uuidString)), ("write", .text(w.uuid.uuidString)),
              ("writeBytes", .number(writeBytes))])
        pump()
    }

    func peripheral(_ p: CBPeripheral, didUpdateValueFor ch: CBCharacteristic, error: Error?) {
        guard !ending, error == nil, ch === notifyChar, let d = ch.value, !d.isEmpty else { return }
        writeAll(1, [UInt8](d))
    }

    func peripheralIsReady(toSendWriteWithoutResponse p: CBPeripheral) { pump() }

    func peripheral(_ p: CBPeripheral, didModifyServices invalidatedServices: [CBService]) {
        // The write characteristic belongs to the one service with serviceUUID (see
        // didDiscoverCharacteristicsFor). Once it is withdrawn, writes would go nowhere.
        guard !ending, writeChar != nil, invalidatedServices.contains(where: { $0.uuid == serviceUUID }) else { return }
        finish(ready ? 6 : 5, "the reader withdrew its service \(o.service)")
    }

    func peripheral(_ p: CBPeripheral, didWriteValueFor ch: CBCharacteristic, error: Error?) {
        // Only with-response writes report here. A refused write is a faulty link: never hidden.
        if let error { return finish(6, "writing to \(ch.uuid.uuidString) failed: \(error.localizedDescription)") }
        awaitingResponse = false
        pump()
    }

    private func describe(_ error: Error?) -> String {
        error.map { ": \($0.localizedDescription)" } ?? ""
    }
}

// Set before dispatchMain, so every handler below that runs on the main queue finds it.
var relay: Relay?

// SIGTERM (and Ctrl-C by hand) ends it like the end of input: cancel the connection, exit 0.
// Installed before the Relay exists, so a signal from then on is never the default kill; it is
// handled once the main queue runs.
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    source.setEventHandler { relay?.finish(0, sig == SIGTERM ? "asked to stop (SIGTERM)" : "asked to stop (SIGINT)") }
    source.resume()
    signalSources.append(source)
}

relay = Relay(options)

// stdin is read on its own thread; each read is handed to the main queue, where CoreBluetooth runs.
Thread.detachNewThread {
    var buffer = [UInt8](repeating: 0, count: 4096)
    while true {
        let n = buffer.withUnsafeMutableBytes { read(0, $0.baseAddress, $0.count) }
        if n > 0 {
            let bytes = Array(buffer[0..<n])
            DispatchQueue.main.async { relay?.input(bytes) }
        } else if n < 0 && errno == EINTR {
            continue
        } else {
            let reason = n == 0 ? "input ended" : "input failed: errno \(errno)"
            DispatchQueue.main.async { relay?.finish(0, reason) }
            return
        }
    }
}

dispatchMain()
