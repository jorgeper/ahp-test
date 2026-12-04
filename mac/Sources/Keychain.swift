import Foundation
import Security

/// Where the host's address and the tunnel's access token are kept between runs. Both are secrets (the
/// address carries the host's connection token), so they live in the login keychain and nowhere else.
enum Keychain {
    private static let service = Bundle.main.bundleIdentifier ?? "com.jorgeper.agents"

    private static func query(_ name: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: name]
    }

    static func read(_ name: String) -> String? {
        var search = query(name)
        search[kSecReturnData as String] = true
        search[kSecMatchLimit as String] = kSecMatchLimitOne
        var found: CFTypeRef?
        guard SecItemCopyMatching(search as CFDictionary, &found) == errSecSuccess, let data = found as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// Keeps the value, or forgets it when given nothing.
    /// False when the value could not be kept.
    @discardableResult
    static func write(_ name: String, _ value: String?) -> Bool {
        SecItemDelete(query(name) as CFDictionary)
        guard let value, !value.isEmpty else { return true }
        var item = query(name)
        item[kSecValueData as String] = Data(value.utf8)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }
}
