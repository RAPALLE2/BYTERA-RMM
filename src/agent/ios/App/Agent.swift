// Agent.swift - settings, connection and data of the device.
import CoreLocation
import UIKit

@MainActor
final class Agent: NSObject, CLLocationManagerDelegate {
    enum Place { case none, open, always }

    static let shared = Agent()
    private(set) var state = "offline"
    private(set) var detail = ""
    private(set) var lines: [String] = []
    var changed: (() -> Void)?
    private var link: Link?
    private var bridge: Bridge?
    private var console = false
    private let gps = CLLocationManager()
    private var waiting: [CheckedContinuation<CLLocation?, Never>] = []
    private var night = UIBackgroundTaskIdentifier.invalid

    override init() {
        super.init()
        gps.delegate = self
        gps.desiredAccuracy = kCLLocationAccuracyKilometer
        UIDevice.current.isBatteryMonitoringEnabled = true
        if get("id").isEmpty { put("id", UUID().uuidString.lowercased()) }
    }

    // ================================================================ settings (secrets in the keychain)
    nonisolated private static let secret: Set<String> = ["token", "agent_key", "enroll", "id", "last_key"]     // id: survives a new installation

    nonisolated func get(_ k: String) -> String { Agent.secret.contains(k) ? Keychain.get(k) : UserDefaults.standard.string(forKey: k) ?? "" }
    nonisolated func put(_ k: String, _ v: String) { if Agent.secret.contains(k) { Keychain.set(k, v) } else { UserDefaults.standard.set(v, forKey: k) } }

    var enrolled: Bool { !get("url").isEmpty }
    var name: String { UIDevice.current.name == UIDevice.current.model ? "\(UIDevice.current.model) (\(machine()))" : UIDevice.current.name }

    // ================================================================ control
    func start() {
        guard enrolled, link == nil else { return }
        if let h = URLComponents(string: get("url"))?.host { Net.shared.trust(h, pin: get("pin")) }
        let b = Bridge(self)
        let l = Link(host: b, version: appVersion())
        bridge = b
        link = l
        Task { await l.run() }
        stay()
    }

    func enroll(_ o: [String: Any], _ url: String) {
        if enrolled { forget() }
        let u = Link.base(url)
        put("agent_key", u == get("last_url") ? get("last_key") : "")
        for k in ["token", "key", "pin", "enroll"] { put(k, o[k] as? String ?? "") }
        put("tls_port", String(o["tls_port"] as? Int ?? 0))
        put("url", u)
        start()
        changed?()
    }

    /// Forget the server. Id and own key stay, so connecting to the same server again gives the same device.
    func forget() {
        put("last_url", get("url"))
        put("last_key", get("agent_key"))
        for k in ["url", "token", "agent_key", "key", "pin", "tls_port", "enroll"] { put(k, "") }
        if let l = link { Task { await l.stop() } }
        link = nil
        gps.stopUpdatingLocation()
        gps.stopMonitoringSignificantLocationChanges()
        set("offline", "")
    }

    /// App opened: the old connection did not survive the sleep.
    func wake() {
        if night != .invalid { UIApplication.shared.endBackgroundTask(night); night = .invalid }
        if link == nil { return start() }
        guard let l = link else { return }
        if locationState == .always && state == "connected" { return }
        Task { await l.reconnect() }
    }

    /// App closed: send the last values, then iOS stops the app (unless the location keeps it running).
    func sleep() {
        guard let l = link else { return }
        night = UIApplication.shared.beginBackgroundTask { [weak self] in
            guard let self else { return }
            UIApplication.shared.endBackgroundTask(self.night)
            self.night = .invalid
        }
        Task { await l.beat() }
    }

    /// iOS woke the app for a moment: connect, report, wait until it arrived.
    func report() async {
        start()
        guard let l = link else { return }
        await l.reconnect()
        for _ in 0..<40 {
            if await l.isConnected() { break }
            _ = try? await Task.sleep(nanoseconds: 500_000_000)
        }
        await l.beat()
        _ = try? await Task.sleep(nanoseconds: 2_000_000_000)
    }

    func set(_ s: String, _ d: String) { state = s; detail = d; changed?() }

    func note(_ s: String) {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss"
        let line = f.string(from: Date()) + " " + s
        lines.append(line)
        if lines.count > 300 { lines.removeFirst(lines.count - 300) }
        if console, let l = link { let id = get("id"); Task { await l.emit("agent-console", ["id": id, "data": line + "\r\n"]) } }
    }

    // ================================================================ events of the server
    func event(_ ev: String, _ d: [String: Any]) async {
        guard let l = link else { return }
        let id = get("id")
        switch ev {
        case "geo-locate":
            let p = await position()
            let os: Any = p.map { ["lat": $0.coordinate.latitude, "lon": $0.coordinate.longitude, "accuracy": $0.horizontalAccuracy] as [String: Any] } ?? NSNull()
            await l.emit("geo-result", ["requestId": d["requestId"] ?? NSNull(), "wifi": [Any](), "os": os, "public_ip": NSNull()])
        case "screen-users": await l.emit(ev, ["id": id, "users": [Any](), "multi": false, "platform": "iOS"])
        case "screen-start":
            await l.emit("screen-error", ["id": id, "error": "iOS does not let an app show or control the screen of the device."])
        case "agent-console-open":
            console = true
            await l.emit("agent-console-history", ["id": id, "data": lines.map { $0 + "\r\n" }.joined()])
        case "agent-console-close": console = false
        case "update-agent":
            await l.emit("agent-action-log", ["id": id, "kind": "update", "stage": "error", "agent_version": appVersion(),
                                              "detail": "iOS only installs updates through the App Store, TestFlight, an MDM or the invitation page."])
        case "uninstall-agent":
            await l.emit("agent-action-log", ["id": id, "kind": "uninstall", "stage": "launched", "agent_version": appVersion(),
                                              "detail": "Connection removed. The user has to delete the app itself."])
            _ = try? await Task.sleep(nanoseconds: 1_500_000_000)
            forget()
        default:
            if let (answer, r) = Refuse.answer(ev, d, id: id) { await l.emit(answer, r) }
        }
    }

    // ================================================================ data of the device
    func register() -> [String: Any] {
        #if targetEnvironment(simulator)
        let kind = "vm"
        #else
        let kind = "physical"
        #endif
        return ["hostname": name, "platform": "iOS", "arch": "arm64", "release": "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)",
                "ip": ip(), "device_type": kind, "device_kind": kind == "vm" ? "vm" : "phone"]
    }

    func metrics() -> [String: Any] {
        let p = ProcessInfo.processInfo
        // The processor load of the whole device is hidden from apps - so it is left out, not guessed.
        var r: [String: Any] = ["cpuLoad": NSNull(), "cpuPerCore": [Int](), "cpuCores": p.processorCount, "cpuThreads": p.processorCount, "cpuModel": machine(),
                                "arch": "arm64", "hostname": name, "uptime": Int(p.systemUptime), "memTotal": p.physicalMemory, "memUsed": p.physicalMemory - min(freeMemory(), p.physicalMemory)]
        if let v = try? URL(fileURLWithPath: NSHomeDirectory()).resourceValues(forKeys: [.volumeTotalCapacityKey, .volumeAvailableCapacityForImportantUsageKey]),
           let total = v.volumeTotalCapacity, let free = v.volumeAvailableCapacityForImportantUsage, total > 0 {
            let used = max(0, Int64(total) - free)
            r["diskTotal"] = total
            r["diskUsed"] = used
            r["disks"] = [["name": T("Internal storage", "Interner Speicher"), "mount": "/", "device": "/", "fstype": "apfs", "total": total, "used": used,
                           "percent": Int(100 * used / Int64(total))] as [String: Any]]
        }
        let b = UIDevice.current.batteryLevel
        if b >= 0 { r["battery"] = ["percent": Int((b * 100).rounded()), "plugged": UIDevice.current.batteryState != .unplugged] as [String: Any] }
        return r
    }

    private func freeMemory() -> UInt64 {
        var s = vm_statistics64()
        var n = mach_msg_type_number_t(MemoryLayout<vm_statistics64>.size / MemoryLayout<integer_t>.size)
        let ok = withUnsafeMutablePointer(to: &s) { $0.withMemoryRebound(to: integer_t.self, capacity: Int(n)) { host_statistics64(mach_host_self(), HOST_VM_INFO64, $0, &n) } }
        return ok == KERN_SUCCESS ? (UInt64(s.free_count) + UInt64(s.inactive_count)) * UInt64(sysconf(_SC_PAGESIZE)) : 0
    }

    private func ip() -> String {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0 else { return "" }
        defer { freeifaddrs(list) }
        var any = ""
        var i = list
        while let x = i?.pointee {
            i = x.ifa_next
            guard let a = x.ifa_addr, a.pointee.sa_family == UInt8(AF_INET), x.ifa_flags & UInt32(IFF_LOOPBACK) == 0 else { continue }
            var h = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(a, socklen_t(a.pointee.sa_len), &h, socklen_t(h.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
            let s = String(cString: h)
            if String(cString: x.ifa_name) == "en0" { return s }                 // Wi-Fi
            if !s.hasPrefix("169.254.") { any = s }
        }
        return any
    }

    // ================================================================ location
    var locationState: Place {
        switch gps.authorizationStatus {
        case .authorizedAlways: return .always
        case .authorizedWhenInUse: return .open
        default: return .none
        }
    }

    func askLocation() {
        if gps.authorizationStatus == .notDetermined { gps.requestAlwaysAuthorization() }
        else if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u, options: [:], completionHandler: nil) }
    }

    /// "Always" allowed: the running location service keeps the app - and so the connection - alive.
    private func stay() {
        guard enrolled, locationState == .always else { return }
        gps.allowsBackgroundLocationUpdates = true
        gps.pausesLocationUpdatesAutomatically = false
        gps.showsBackgroundLocationIndicator = true
        gps.startUpdatingLocation()
        gps.startMonitoringSignificantLocationChanges()              // starts the app again after iOS ended it
    }

    private func position() async -> CLLocation? {
        if locationState == .none { return nil }
        if let l = gps.location, Date().timeIntervalSince(l.timestamp) < 120 { return l }
        return await withCheckedContinuation { c in
            waiting.append(c)
            gps.requestLocation()
        }
    }

    private func answer(_ l: CLLocation?) {
        let w = waiting
        waiting = []
        for c in w { c.resume(returning: l) }
    }

    nonisolated func locationManager(_ m: CLLocationManager, didUpdateLocations l: [CLLocation]) { Task { @MainActor in self.answer(l.last) } }
    nonisolated func locationManager(_ m: CLLocationManager, didFailWithError e: Error) { Task { @MainActor in self.answer(self.gps.location) } }
    nonisolated func locationManagerDidChangeAuthorization(_ m: CLLocationManager) { Task { @MainActor in self.stay(); self.changed?() } }
}

/// Between the connection (own thread) and the agent (main thread).
final class Bridge: LinkHost, @unchecked Sendable {
    private let a: Agent
    init(_ a: Agent) { self.a = a }
    func get(_ k: String) -> String { a.get(k) }
    func put(_ k: String, _ v: String) {
        a.put(k, v)
        if k == "pin", let h = URLComponents(string: a.get("url"))?.host { Net.shared.trust(h, pin: v) }
    }
    func register() async -> [String: Any] { await a.register() }
    func metrics() async -> [String: Any] { await a.metrics() }
    func event(_ n: String, _ d: [String: Any]) async { let a = a; Task { @MainActor in await a.event(n, d) } }          // must not hold up the connection
    func state(_ s: String, _ d: String) { let a = a; Task { @MainActor in a.set(s, d) } }
    func log(_ s: String) { let a = a; Task { @MainActor in a.note(s) } }
    func connect(_ u: URL) -> Wire { SystemWire(url: u, agent: "Mozilla/5.0 (compatible; BYTERA-RMM-Agent/\(appVersion()))") }
    func fetch(_ u: String) async throws -> Data {
        let (code, d) = try await Net.shared.http("GET", u)
        if code != 200 { throw RmmError("HTTP \(code)") }
        return d
    }
}
