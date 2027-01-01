// Link.swift - connection of the agent to the RMM server (Socket.IO 5 over a WebSocket, namespace /agent).
// Every event travels inside the encrypted event "x"; a server without encryption is refused.
import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

protocol LinkHost: AnyObject {
    // settings: url, token, key (server's public key), pin, tls_port, id, enroll, agent_key
    func get(_ key: String) -> String
    func put(_ key: String, _ value: String)
    func register() async -> [String: Any]
    func metrics() async -> [String: Any]
    func event(_ name: String, _ data: [String: Any]) async
    func state(_ state: String, _ detail: String)            // connected | waiting | offline
    func log(_ line: String)
    func connect(_ url: URL) -> Wire
    func fetch(_ url: String) async throws -> Data
}

actor Link {
    private let host: LinkHost
    private let version: String
    private var wire: Wire?
    private var chan: Chan?
    private var registered = false
    private var stopped = false
    private var tlsBadUntil = Date.distantPast
    private var queue: [(String, [String: Any])] = []
    private var sending = false
    private var back = 3.0
    private var pause: Task<Void, Never>?

    init(host: LinkHost, version: String) { self.host = host; self.version = version }

    nonisolated static func base(_ url: String) -> String {
        var u = url.trimmingCharacters(in: .whitespacesAndNewlines)
        while u.hasSuffix("/") { u.removeLast() }
        return u
    }

    /// Stay connected until stop().
    func run() async {
        let beat = Task { await self.heartbeat() }
        while !stopped {
            let t0 = Date()
            var why = ""
            host.state("waiting", "")
            do { try await session() } catch { why = error.localizedDescription }
            registered = false
            chan = nil
            queue = []
            wire?.close()
            wire = nil
            if stopped { break }
            if Date().timeIntervalSince(t0) > 60 { back = 3 }
            host.log("[agent] disconnected: \(why)")
            host.state("offline", why)
            let wait = back + Double.random(in: 0...min(30, back))
            back = min(300, back * 1.6)
            let p = Task { _ = try? await Task.sleep(nanoseconds: UInt64(wait * 1e9)) }
            pause = p
            await p.value
        }
        beat.cancel()
        host.state("offline", "")
    }

    func stop() { stopped = true; wire?.close(); pause?.cancel() }

    /// Try again now (app in the foreground, network is back).
    func kick() { back = 3; pause?.cancel() }

    /// The app was asleep: the old connection is most likely dead.
    func reconnect() { wire?.close(); kick() }

    func isConnected() -> Bool { registered }

    private func heartbeat() async {
        while !stopped && !Task.isCancelled {
            _ = try? await Task.sleep(nanoseconds: 5_500_000_000)
            if registered { await beat() }
        }
    }

    func beat() async { emit("heartbeat", ["id": host.get("id"), "metrics": await host.metrics()]) }

    // ================================================================ connection
    private func json(_ d: Data) -> [String: Any] { (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] ?? [:] }

    private func learnTls(_ o: [String: Any]) {
        if let p = o["tls_pin"] as? String, !p.isEmpty { host.put("pin", p.lowercased()) }
        host.put("tls_port", String(o["tls_port"] as? Int ?? 0))
    }

    private func session() async throws {
        let url = Link.base(host.get("url"))
        if host.get("key").isEmpty {                         // first contact without a built-in key: keep it from then on
            let o = json(try await host.fetch(url + "/api/security/info"))
            guard let k = o["key"] as? String, !k.isEmpty else { throw RmmError("The server offers no encryption - please update the server") }
            host.put("key", k)
            learnTls(o)
        }
        guard var c = URLComponents(string: url), let name = c.host else { throw RmmError("Invalid address: \(url)") }
        let https = c.scheme == "https"
        c.scheme = https ? "wss" : "ws"
        c.path = "/socket.io/"
        c.query = "transport=websocket&EIO=4"
        var first: String?
        // The server's own TLS port with its pinned certificate first, then the normal address.
        if !https, let port = Int(host.get("tls_port")), port > 0, !host.get("pin").isEmpty, Date() > tlsBadUntil {
            var t = c
            t.scheme = "wss"
            t.port = port
            let w = host.connect(t.url!)
            do { first = try await text(w); wire = w } catch {
                w.close()
                tlsBadUntil = Date().addingTimeInterval(3600)
                host.log("[agent] TLS port not usable (\(error.localizedDescription)) - using \(name), still end-to-end encrypted")
            }
        }
        if wire == nil { let w = host.connect(c.url!); wire = w; first = try await text(w) }
        guard let w = wire, first?.hasPrefix("0") == true else { throw RmmError("Unexpected answer from the server") }

        let ch = try Chan(serverKey: host.get("key"))
        var inner: [String: Any] = ["token": host.get("token"), "ts": Date().timeIntervalSince1970]
        if !host.get("agent_key").isEmpty { inner["cid"] = host.get("id"); inner["key"] = host.get("agent_key") }
        let box = try ch.seal(JSONSerialization.data(withJSONObject: inner), aad: "auth")
        let auth: [String: Any] = ["e2e": ["v": 1, "kid": ch.kid, "epk": ch.epk.base64EncodedString(), "n": ch.salt.base64EncodedString(),
                                           "t": box.base64EncodedString()] as [String: Any]]
        try await w.send(.text("40/agent," + String(decoding: JSONSerialization.data(withJSONObject: auth), as: UTF8.self)))
        while true {
            let m = try await text(w)
            if m == "2" { try await w.send(.text("3")); continue }
            if m.hasPrefix("40/agent") { break }
            if m.hasPrefix("44/agent") {
                let raw = String(m[(m.firstIndex(of: ",").map { m.index(after: $0) } ?? m.startIndex)...])
                let d = json(Data(raw.utf8))["message"] as? String ?? raw
                throw RmmError(d.contains("unknown server key") ? "The server has a DIFFERENT key than the stored one. If it was reinstalled, please connect this device again." : d)
            }
        }
        chan = ch
        var r = await host.register()
        for (k, v) in ["id": host.get("id"), "enrollment_token": host.get("enroll"), "agent_version": version, "agent_code_hash": "mobile-ios-" + version,
                       "agent_keys": 1, "patch_protocol": 0, "patch_sources": [String](), "screen_flow": 1] as [String: Any] { r[k] = v }
        emit("register", r)
        try await loop(w, ch)
    }

    private func text(_ w: Wire) async throws -> String {
        guard case .text(let s) = try await w.receive() else { throw RmmError("Unexpected binary message") }
        return s
    }

    private func loop(_ w: Wire, _ ch: Chan) async throws {
        var attachment = false
        while !stopped {
            switch try await w.receive() {
            case .data(let d):
                guard attachment else { continue }
                attachment = false
                let plain: Data
                do { plain = try ch.open(d) } catch { host.log("[agent] message rejected: \(error.localizedDescription)"); continue }
                try await incoming(plain)
            case .text(let m):
                if m == "2" { try await w.send(.text("3")); continue }
                if m.hasPrefix("1") || m.hasPrefix("41") { throw RmmError("The server ended the connection") }
                // Everything that is not encrypted is ignored - it cannot come from the server.
                attachment = m.hasPrefix("451-/agent,") && m.contains("[\"x\"")
            }
        }
    }

    // ================================================================ events
    func emit(_ event: String, _ data: [String: Any]) {
        guard chan != nil else { return }
        queue.append((event, data))
        if !sending { sending = true; Task { await self.flush() } }
    }

    /// One after the other: the counter of the encryption must arrive in order.
    private func flush() async {
        while !queue.isEmpty, let w = wire, let ch = chan {
            let (event, data) = queue.removeFirst()
            do {
                let head = try JSONSerialization.data(withJSONObject: ["e": event, "a": [data], "b": [Int]()] as [String: Any])
                var body = Data()
                withUnsafeBytes(of: UInt32(head.count).bigEndian) { body.append(contentsOf: $0) }
                let sealed = try ch.seal(body + head)
                try await w.send(.text("451-/agent,[\"x\",{\"_placeholder\":true,\"num\":0}]"))
                try await w.send(.data(sealed))
            } catch {
                host.log("[agent] sending '\(event)' failed: \(error.localizedDescription)")
                w.close()
                break
            }
        }
        sending = false
    }

    private func incoming(_ raw: Data) async throws {
        let b = Data(raw)
        guard b.count > 4 else { return }
        let n = Int(b[0]) << 24 | Int(b[1]) << 16 | Int(b[2]) << 8 | Int(b[3])
        guard b.count >= 4 + n else { return }
        let head = json(b.subdata(in: 4..<4 + n))
        guard let ev = head["e"] as? String else { return }
        let d = (head["a"] as? [Any])?.first as? [String: Any] ?? [:]
        switch ev {
        case "register-ack":
            if d["ok"] as? Bool ?? true {
                registered = true
                host.put("enroll", "")
                host.log("[agent] registered")
                host.state("connected", "")
                await beat()
            } else { throw RmmError("Registration rejected: \(d["reason"] as? String ?? "?")") }
        case "agent-key":
            guard let k = (d["key"] as? String)?.trimmingCharacters(in: .whitespaces), !k.isEmpty else { return }
            host.put("agent_key", k)                         // store first, then confirm
            if let t = d["token"] as? String, !t.isEmpty { host.put("token", t) }
            let hint = String(hex(SHA256.hash(data: Data("bytera-agent-key:\(k)".utf8))).prefix(16))
            emit("agent-key-ack", ["id": host.get("id"), "hint": hint])
        case "security": learnTls(d)
        default: await host.event(ev, d)
        }
    }
}
