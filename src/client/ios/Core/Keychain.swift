// Keychain.swift - secrets (device token, agent key): only on this device, never in a backup.
#if canImport(UIKit)
import Foundation
import Security

enum Keychain {
    private static func query(_ name: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: Bundle.main.bundleIdentifier ?? "bytera", kSecAttrAccount as String: name]
    }

    static func get(_ name: String) -> String {
        var q = query(name)
        q[kSecReturnData as String] = true
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return "" }
        return String(decoding: d, as: UTF8.self)
    }

    static func set(_ name: String, _ value: String) {
        SecItemDelete(query(name) as CFDictionary)
        if value.isEmpty { return }
        var q = query(name)
        q[kSecValueData as String] = Data(value.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(q as CFDictionary, nil)
    }
}
#endif
