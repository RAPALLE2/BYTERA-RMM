// Net.swift - HTTP and WebSocket with the server's certificate: valid for the system OR exactly the pinned one.
import Foundation
#if canImport(CryptoKit)
import CryptoKit
import Security

final class Net: NSObject, URLSessionDelegate {
    static let shared = Net()
    /// SHA-256 of the server's own certificate, per host. Learned from the server, stored in the settings.
    private var pins: [String: String] = [:]
    private var insecure: Set<String> = []
    private let lock = NSLock()

    func trust(_ host: String, pin: String) { lock.lock(); pins[host] = pin; lock.unlock() }
    /// "Do not verify the certificate", chosen by the user for this server.
    func skipCheck(_ host: String, _ on: Bool) { lock.lock(); if on { insecure.insert(host) } else { insecure.remove(host) }; lock.unlock() }

    lazy var session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 60
        c.waitsForConnectivity = false
        return URLSession(configuration: c, delegate: self, delegateQueue: nil)
    }()

    func check(_ ch: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard ch.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = ch.protectionSpace.serverTrust
        else { return (.performDefaultHandling, nil) }
        let host = ch.protectionSpace.host
        lock.lock()
        let skip = insecure.contains(host), known = pins[host] ?? ""
        lock.unlock()
        if skip { return (.useCredential, URLCredential(trust: trust)) }
        if !known.isEmpty, let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
           hex(SHA256.hash(data: SecCertificateCopyData(leaf) as Data)) == known.lowercased() {
            return (.useCredential, URLCredential(trust: trust))
        }
        return (.performDefaultHandling, nil)
    }

    func urlSession(_ s: URLSession, didReceive ch: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let r = check(ch)
        completionHandler(r.0, r.1)
    }

    func http(_ method: String, _ url: String, headers: [String: String] = [:], body: Data? = nil) async throws -> (Int, Data) {
        guard let u = URL(string: url) else { throw RmmError("Invalid address: \(url)") }
        var r = URLRequest(url: u)
        r.httpMethod = method
        r.httpBody = body
        for (k, v) in headers { r.setValue(v, forHTTPHeaderField: k) }
        let (d, a) = try await session.data(for: r)
        return ((a as? HTTPURLResponse)?.statusCode ?? 0, d)
    }
}

/// WebSocket of iOS.
final class SystemWire: Wire {
    private let task: URLSessionWebSocketTask

    init(url: URL, agent: String) {
        var r = URLRequest(url: url)
        r.setValue(agent, forHTTPHeaderField: "User-Agent")
        task = Net.shared.session.webSocketTask(with: r)
        task.maximumMessageSize = 64 << 20
        task.resume()
    }

    func send(_ m: WireMessage) async throws {
        switch m {
        case .text(let s): try await task.send(.string(s))
        case .data(let d): try await task.send(.data(d))
        }
    }

    func receive() async throws -> WireMessage {
        switch try await task.receive() {
        case .string(let s): return .text(s)
        case .data(let d): return .data(d)
        @unknown default: throw RmmError("Unexpected message")
        }
    }

    func close() { task.cancel(with: .goingAway, reason: nil) }
}
#endif

enum WireMessage { case text(String), data(Data) }

/// A WebSocket. (A protocol, so the connection can be tested without an iPhone, see tests/.)
protocol Wire: AnyObject {
    func send(_ m: WireMessage) async throws
    func receive() async throws -> WireMessage
    func close()
}
