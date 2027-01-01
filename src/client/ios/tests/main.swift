// See Package.swift. Not part of the apps.
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Glibc

setvbuf(stdout, nil, _IOLBF, 0)

func call(_ method: String, _ url: String, _ headers: [String: String], _ body: Data?) async throws -> (Int, Data) {
    var r = URLRequest(url: URL(string: url)!)
    r.httpMethod = method
    r.httpBody = body
    headers.forEach { r.setValue($1, forHTTPHeaderField: $0) }
    return try await withCheckedThrowingContinuation { c in
        URLSession.shared.dataTask(with: r) { d, a, e in
            if let e { c.resume(throwing: e) } else { c.resume(returning: ((a as? HTTPURLResponse)?.statusCode ?? 0, d ?? Data())) }
        }.resume()
    }
}

/// Smallest possible WebSocket over plain TCP.
final class TestWire: Wire {
    private var fd: Int32 = -1
    private let url: URL
    private var open = false
    private let q = DispatchQueue(label: "read"), wq = DispatchQueue(label: "write")

    init(_ u: URL) { url = u }

    private func start() throws {
        if open { return }
        guard url.scheme == "ws" else { throw RmmError("no TLS in the test") }
        fd = socket(AF_INET, Int32(SOCK_STREAM.rawValue), 0)
        var a = sockaddr_in()
        a.sin_family = sa_family_t(AF_INET)
        a.sin_port = in_port_t(url.port ?? 80).bigEndian
        a.sin_addr.s_addr = inet_addr(url.host!)
        let ok = withUnsafePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
        guard ok == 0 else { throw RmmError("no connection") }
        try write(Data("GET \(url.path)/?\(url.query ?? "") HTTP/1.1\r\nHost: \(url.host!):\(url.port ?? 80)\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n".utf8))
        var h = Data()
        while !h.suffix(4).elementsEqual("\r\n\r\n".utf8) { h.append(try read(1)) }
        guard String(decoding: h, as: UTF8.self).contains(" 101 ") else { throw RmmError("no WebSocket") }
        open = true
    }

    private func read(_ n: Int) throws -> Data {
        var b = [UInt8](repeating: 0, count: n), got = 0
        while got < n {
            let k = b.withUnsafeMutableBytes { recv(fd, $0.baseAddress! + got, n - got, 0) }
            if k <= 0 { throw RmmError("closed") }
            got += k
        }
        return Data(b)
    }

    private func write(_ d: Data) throws {
        var off = 0
        let b = [UInt8](d)
        while off < b.count {
            let k = b.withUnsafeBytes { Glibc.send(fd, $0.baseAddress! + off, b.count - off, Int32(MSG_NOSIGNAL)) }
            if k <= 0 { throw RmmError("closed") }
            off += k
        }
    }

    func send(_ m: WireMessage) async throws {
        let (op, d): (UInt8, Data) = { if case .text(let s) = m { return (0x81, Data(s.utf8)) }; if case .data(let d) = m { return (0x82, d) }; return (0, Data()) }()
        var h = Data([op])
        if d.count < 126 { h.append(0x80 | UInt8(d.count)) }
        else if d.count < 65536 { h.append(contentsOf: [UInt8(0xFE), UInt8(d.count >> 8), UInt8(d.count & 255)]) }
        else { h.append(0x80 | 127); withUnsafeBytes(of: UInt64(d.count).bigEndian) { h.append(contentsOf: $0) } }
        h.append(contentsOf: [0, 0, 0, 0])                 // mask 0 = unchanged
        try wq.sync { try write(h + d) }
    }

    func receive() async throws -> WireMessage {
        try await withCheckedThrowingContinuation { c in
            q.async {
                do {
                    try self.start()
                    while true {
                        let h = [UInt8](try self.read(2))
                        var n = Int(h[1] & 127)
                        if n == 126 { n = try self.read(2).reduce(0) { $0 << 8 | Int($1) } } else if n == 127 { n = try self.read(8).reduce(0) { $0 << 8 | Int($1) } }
                        let d = n > 0 ? try self.read(n) : Data()
                        switch h[0] & 15 {
                        case 1: c.resume(returning: .text(String(decoding: d, as: UTF8.self))); return
                        case 2: c.resume(returning: .data(d)); return
                        case 8: throw RmmError("closed by the server")
                        default: continue
                        }
                    }
                } catch { c.resume(throwing: error) }
            }
        }
    }

    func close() { if fd >= 0 { shutdown(fd, Int32(SHUT_RDWR)) } }
}

final class TestHost: LinkHost {
    var p: [String: String]
    var link: Link!
    init(_ p: [String: String]) { self.p = p }
    func get(_ k: String) -> String { p[k] ?? "" }
    func put(_ k: String, _ v: String) { p[k] = v }
    func register() async -> [String: Any] {
        ["hostname": "iPhone-Test", "platform": "iOS", "arch": "arm64", "release": "iOS 18.2", "ip": "192.0.2.20", "device_kind": "phone", "device_type": "physical"]
    }
    func metrics() async -> [String: Any] {
        ["cpuLoad": NSNull(), "cpuPerCore": [Int](), "cpuCores": 6, "cpuThreads": 6, "memTotal": 8_000_000_000, "memUsed": 5_000_000_000,
         "diskTotal": 256_000_000_000, "diskUsed": 100_000_000_000, "disks": [Any](), "netIn": 0, "netOut": 0, "uptime": 5000,
         "battery": ["percent": 64, "plugged": true] as [String: Any]]
    }
    func event(_ n: String, _ d: [String: Any]) async {
        if let (ev, r) = Refuse.answer(n, d, id: get("id")) { await link.emit(ev, r) } else { print("event", n) }
    }
    func state(_ s: String, _ d: String) { print("state", s, d) }
    func log(_ s: String) { print(s) }
    func connect(_ u: URL) -> Wire { TestWire(u) }
    func fetch(_ u: String) async throws -> Data { try await call("GET", u, [:], nil).1 }
}

let a = CommandLine.arguments
switch a.count > 4 ? a[1] : "" {
case "agent":
    let h = TestHost(["url": a[2], "token": a[3], "enroll": a[4], "id": a.count > 5 ? a[5] : UUID().uuidString.lowercased()])
    h.link = Link(host: h, version: "1.0.0")
    await h.link.run()
case "login":
    let api = try Api(server: a[2], key: "", appVersion: "1.0.0", http: call)
    print("realms", await api.realms())
    do { _ = try await api.signIn(user: a[3], password: "wrong", realm: "", code: "", device: "x", os: "x") } catch { print("wrong password:", error.localizedDescription) }
    let t = try await api.signIn(user: a[3], password: a[4], realm: "", code: "", device: "iPhone-Test", os: "iOS 18.2")
    try await api.session(t)
    print("devices", (try await api.request("GET", "/api/client/devices") as? [String: Any])?["devices"] ?? "-")
    print(api.dashboard(solo: "terminal", client: "a&b")!.absoluteString.prefix(80))
default: print("see Package.swift")
}
