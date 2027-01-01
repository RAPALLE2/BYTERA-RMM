// Chan.swift - end-to-end encryption to the RMM server, same format as app/e2e.py:
// P-256 ECDH with the server's pinned key, HKDF-SHA256, AES-256-GCM with a counter per direction.
import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

struct RmmError: Error, LocalizedError {
    let text: String
    var status = 0
    init(_ text: String, status: Int = 0) { self.text = text; self.status = status }
    var errorDescription: String? { text }
}

func unb64(_ s: String) -> Data? {
    let n = s.count % 4
    return Data(base64Encoded: n == 0 ? s : s + String(repeating: "=", count: 4 - n))
}

func hex(_ d: some Sequence<UInt8>) -> String { d.map { String(format: "%02x", $0) }.joined() }

final class Chan {
    let kid: String
    let epk: Data
    let salt: Data
    private let out: SymmetricKey, inn: SymmetricKey
    private var sent: UInt64 = 0
    private var got: UInt64 = 0
    private let lock = NSLock()

    init(serverKey: String) throws {
        guard let raw = unb64(serverKey) else { throw RmmError("The stored server key is damaged") }
        let eph = P256.KeyAgreement.PrivateKey()
        let shared = try eph.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: raw))
        kid = String(hex(SHA256.hash(data: raw)).prefix(16))
        epk = eph.publicKey.x963Representation
        salt = SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) }
        let okm = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: salt, sharedInfo: Data("bytera-e2e-v1|\(kid)".utf8), outputByteCount: 64)
            .withUnsafeBytes { Data($0) }
        out = SymmetricKey(data: okm.prefix(32))
        inn = SymmetricKey(data: okm.suffix(32))
    }

    private static func nonce(_ dir: String, _ n: UInt64) -> Data {
        var d = Data(dir.utf8)
        d.append(0)
        withUnsafeBytes(of: n.bigEndian) { d.append(contentsOf: $0) }
        return d
    }

    /// Not thread-safe towards the order of sending: the caller seals and sends under one lock.
    func seal(_ plain: Data, aad: String = "") throws -> Data {
        lock.lock(); defer { lock.unlock() }
        let n = Chan.nonce("c2s", sent)
        sent += 1
        let box = try AES.GCM.seal(plain, using: out, nonce: AES.GCM.Nonce(data: n), authenticating: Data(aad.utf8))
        return n + box.ciphertext + box.tag
    }

    /// Only accepts strictly rising counters, so nothing can be replayed.
    func open(_ blob: Data, aad: String = "") throws -> Data {
        lock.lock(); defer { lock.unlock() }
        let b = Data(blob)
        guard b.count >= 28, b.prefix(4) == Data("s2c".utf8) + [0] else { throw RmmError("Unexpected message") }
        let n = b[4..<12].reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
        guard n >= got else { throw RmmError("Repeated message") }
        let plain = try AES.GCM.open(AES.GCM.SealedBox(combined: b), using: inn, authenticating: Data(aad.utf8))
        got = n + 1
        return plain
    }

    /// One request for POST /api/e2e.
    func envelope(method: String, path: String, headers: [String: String], body: Data?) throws -> Data {
        var r: [String: Any] = ["m": method, "p": path, "h": headers, "ts": Date().timeIntervalSince1970]
        if let body { r["b"] = body.base64EncodedString() }
        let id = stride(from: 0, to: 16, by: 2).map { i -> UInt8 in
            let s = kid.index(kid.startIndex, offsetBy: i)
            return UInt8(kid[s..<kid.index(s, offsetBy: 2)], radix: 16) ?? 0
        }
        return Data("BXE1".utf8) + id + epk + salt + (try seal(JSONSerialization.data(withJSONObject: r), aad: "req"))
    }
}
