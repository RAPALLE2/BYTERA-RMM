// Api.swift - requests of the client app (same way as the desktop client, api.py): inside the encrypted
// envelope /api/e2e, with the server key remembered from the first contact.
import Foundation

typealias HttpCall = (_ method: String, _ url: String, _ headers: [String: String], _ body: Data?) async throws -> (Int, Data)

final class Api {
    let server: String
    let appVersion: String
    private let http: HttpCall
    /// server's public key ("" = not learned yet)
    private(set) var key: String
    private(set) var pin = ""
    var token = ""
    private(set) var deviceId = ""
    var learned: ((_ key: String, _ pin: String) -> Void)?

    init(server: String, key: String, appVersion: String, http: @escaping HttpCall) throws {
        self.server = try Api.normalize(server)
        self.key = key
        self.appVersion = appVersion
        self.http = http
    }

    static func normalize(_ s: String) throws -> String {
        var u = s.trimmingCharacters(in: .whitespacesAndNewlines)
        if u.isEmpty { throw RmmError("Please enter the server address") }
        if !u.contains("://") { u = "https://" + u }
        while u.hasSuffix("/") { u.removeLast() }
        guard let c = URLComponents(string: u), ["http", "https"].contains(c.scheme ?? ""), !(c.host ?? "").isEmpty else { throw RmmError("Invalid server address") }
        return u
    }

    private func learn() async throws {
        if !key.isEmpty { return }
        let (code, d) = try await http("GET", server + "/api/security/info", [:], nil)
        guard code == 200, let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let k = o["key"] as? String, !k.isEmpty
        else { throw RmmError(code == 0 ? "Server not reachable" : "This is not a BYTERA RMM server, or it is too old (HTTP \(code))") }
        key = k
        pin = o["tls_pin"] as? String ?? ""
        learned?(k, pin)
    }

    @discardableResult
    func request(_ method: String, _ path: String, _ body: [String: Any]? = nil, auth: Bool = true) async throws -> Any? {
        try await learn()
        var h = ["Accept": "application/json", "User-Agent": "ByteraClient/\(appVersion) (iOS)"]
        let raw = try body.map { try JSONSerialization.data(withJSONObject: $0) }
        if raw != nil { h["Content-Type"] = "application/json" }
        if auth && !token.isEmpty { h["Authorization"] = "Bearer " + token }
        let ch = try Chan(serverKey: key)
        let (code, d) = try await http("POST", server + "/api/e2e", ["Content-Type": "application/octet-stream", "User-Agent": h["User-Agent"]!],
                                       ch.envelope(method: method, path: path, headers: h, body: raw))
        if code == 409 { throw RmmError("The server presents a DIFFERENT key than the one remembered by this app. This can be an attack. If the server was reinstalled, choose \"Forget server\".", status: 409) }
        if code != 200 { throw RmmError("Encrypted request failed (HTTP \(code))", status: code) }
        guard let o = try JSONSerialization.jsonObject(with: ch.open(d, aad: "resp")) as? [String: Any] else { throw RmmError("Unexpected answer") }
        let out = (o["b"] as? String).flatMap { Data(base64Encoded: $0) } ?? Data()
        let value = out.isEmpty ? nil : try? JSONSerialization.jsonObject(with: out, options: .fragmentsAllowed)
        let status = o["s"] as? Int ?? 0
        if status >= 400 { throw RmmError((value as? [String: Any])?["detail"] as? String ?? "HTTP \(status)", status: status) }
        return value
    }

    func realms() async -> [(id: String, name: String)] {
        ((try? await request("GET", "/api/auth/realms", auth: false)) as? [[String: Any]] ?? []).compactMap {
            guard let id = $0["id"] as? String else { return nil }
            return (id, $0["name"] as? String ?? id)
        }
    }

    /// Sign in and register this device. -> device token (only this is stored, never the password)
    func signIn(user: String, password: String, realm: String, code: String, device: String, os: String) async throws -> String {
        let r = try await request("POST", "/api/auth/login", ["username": user, "password": password, "realm": realm.isEmpty ? "local" : realm, "code": code], auth: false)
        guard let t = (r as? [String: Any])?["token"] as? String else { throw RmmError("Unexpected answer") }
        token = t
        let d = try await request("POST", "/api/client/register", ["name": device, "platform": "ios", "os": os, "app_version": appVersion]) as? [String: Any]
        guard let dev = d?["device_token"] as? String, let a = d?["access_token"] as? String else { throw RmmError("Unexpected answer") }
        token = a
        deviceId = (d?["device"] as? [String: Any])?["id"] as? String ?? ""
        return dev
    }

    /// Exchange the device token for a fresh session.
    func session(_ deviceToken: String) async throws {
        let r = try await request("POST", "/api/client/session", ["device_token": deviceToken, "app_version": appVersion], auth: false) as? [String: Any]
        guard let a = r?["access_token"] as? String else { throw RmmError("Unexpected answer") }
        token = a
    }

    /// Address of the dashboard with the session (the page removes it from the address at once).
    func dashboard(solo: String = "", client: String = "") -> URL? {
        var q = CharacterSet.urlQueryAllowed
        q.remove(charactersIn: "&=+#")
        let e = { (s: String) in s.addingPercentEncoding(withAllowedCharacters: q) ?? "" }
        let part = solo.isEmpty ? "" : "?solo=\(e(solo))&client=\(e(client))"
        return URL(string: "\(server)/\(part)#client-token=\(token)")
    }
}
