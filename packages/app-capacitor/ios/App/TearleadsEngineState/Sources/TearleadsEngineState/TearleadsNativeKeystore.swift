import CryptoKit
import Foundation
import Security

protocol TearleadsKeychainStore {
    func read(service: String, account: String) throws -> Data?
    func addIfAbsent(service: String, account: String, secret: Data) throws -> Bool
    func delete(service: String, account: String) throws
    func deleteAll(service: String) throws
}

struct TearleadsKeystoreEnsureResult: Equatable {
    let keyId: String
    let provider: String
}

struct TearleadsKeystoreWrapResult: Equatable {
    let algorithm: String
    let ciphertextBase64: String
    let ivBase64: String
    let keyId: String
    let provider: String
}

/// Production iOS Keychain backing store storing non-synchronizable wrapping
/// keys accessible silently after first unlock on this device only.
final class TearleadsSystemKeychainStore: TearleadsKeychainStore {
    func read(service: String, account: String) throws -> Data? {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecAttrSynchronizable: kCFBooleanFalse as Any,
            kSecReturnData: kCFBooleanTrue as Any,
            kSecMatchLimit: kSecMatchLimitOne
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw TearleadsEngineStorageError.io(
                "iOS Keychain read failed (OSStatus \(status))."
            )
        }
        guard let data = result as? Data else {
            throw TearleadsEngineStorageError.io(
                "iOS Keychain returned unexpected item payload."
            )
        }
        return data
    }

    func addIfAbsent(service: String, account: String, secret: Data) throws -> Bool {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecAttrSynchronizable: kCFBooleanFalse as Any,
            kSecValueData: secret
        ]
        let status = SecItemAdd(query as CFDictionary, nil)
        if status == errSecSuccess {
            return true
        }
        if status == errSecDuplicateItem {
            return false
        }
        throw TearleadsEngineStorageError.io(
            "iOS Keychain add failed (OSStatus \(status))."
        )
    }

    func delete(service: String, account: String) throws {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecAttrSynchronizable: kCFBooleanFalse as Any
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw TearleadsEngineStorageError.io(
                "iOS Keychain delete failed (OSStatus \(status))."
            )
        }
    }

    func deleteAll(service: String) throws {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrSynchronizable: kCFBooleanFalse as Any
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw TearleadsEngineStorageError.io(
                "iOS Keychain wipe failed (OSStatus \(status))."
            )
        }
    }
}

/// Native iOS Keychain + CryptoKit AES-256-GCM wrapping-key keystore.
/// Raw wrapping-key bytes stay strictly inside Swift/Keychain and never cross
/// the Capacitor bridge into WKWebView JS.
final class TearleadsNativeKeystore {
    static let providerName = "ios-keychain"
    static let algorithmName = "aes-256-gcm"
    static let keyByteLength = 32
    static let ivByteLength = 12
    static let gcmTagByteLength = 16
    static let maxAadBytes = 16 * 1024
    static let maxPlaintextBytes = 64 * 1024

    private let service: String
    private let store: TearleadsKeychainStore
    private let keyPrefix = "\(TearleadsNativeKeystore.providerName):v1:"

    init(
        service: String = TearleadsNativeKeystore.defaultService(),
        store: TearleadsKeychainStore = TearleadsSystemKeychainStore()
    ) {
        self.service = service
        self.store = store
    }

    static func defaultService() -> String {
        let bundleId = Bundle.main.bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = (bundleId?.isEmpty == false) ? bundleId! : "com.tearleads.app"
        return "\(base).local-keyring"
    }

    func ensure(scopeHash: String) throws -> TearleadsKeystoreEnsureResult {
        try validateScopeHash(scopeHash)
        let keyId = "\(keyPrefix)\(scopeHash)"
        if var existing = try store.read(service: service, account: keyId) {
            defer { wipeData(&existing) }
            try validateStoredKey(existing)
            return TearleadsKeystoreEnsureResult(keyId: keyId, provider: Self.providerName)
        }

        let generated = SymmetricKey(size: .bits256)
        var rawKey = generated.withUnsafeBytes { Data($0) }
        defer { wipeData(&rawKey) }

        let inserted = try store.addIfAbsent(service: service, account: keyId, secret: rawKey)
        if !inserted {
            guard var raced = try store.read(service: service, account: keyId) else {
                throw TearleadsEngineStorageError.io(
                    "iOS Keychain reported duplicate key but item could not be read back."
                )
            }
            defer { wipeData(&raced) }
            try validateStoredKey(raced)
        }
        return TearleadsKeystoreEnsureResult(keyId: keyId, provider: Self.providerName)
    }

    func wrap(
        keyId: String,
        aadBase64: String,
        plaintextBase64: String
    ) throws -> TearleadsKeystoreWrapResult {
        try validateKeyId(keyId)
        let aad = try decodeBase64(aadBase64, label: "aad", maxBytes: Self.maxAadBytes)
        var plaintext = try decodeBase64(
            plaintextBase64,
            label: "plaintext",
            maxBytes: Self.maxPlaintextBytes
        )
        defer { wipeData(&plaintext) }

        var keyData = try readRequiredKey(keyId: keyId)
        defer { wipeData(&keyData) }

        let symmetricKey = SymmetricKey(data: keyData)
        let nonce = AES.GCM.Nonce()
        let sealed: AES.GCM.SealedBox
        do {
            sealed = try AES.GCM.seal(plaintext, using: symmetricKey, nonce: nonce, authenticating: aad)
        } catch {
            throw TearleadsEngineStorageError.io("Wrapped local secret could not be sealed.")
        }

        var combinedCiphertext = Data(capacity: sealed.ciphertext.count + sealed.tag.count)
        combinedCiphertext.append(sealed.ciphertext)
        combinedCiphertext.append(sealed.tag)

        return TearleadsKeystoreWrapResult(
            algorithm: Self.algorithmName,
            ciphertextBase64: combinedCiphertext.base64EncodedString(),
            ivBase64: Data(nonce).base64EncodedString(),
            keyId: keyId,
            provider: Self.providerName
        )
    }

    func unwrap(
        keyId: String,
        aadBase64: String,
        ivBase64: String,
        ciphertextBase64: String
    ) throws -> String {
        try validateKeyId(keyId)
        let aad = try decodeBase64(aadBase64, label: "aad", maxBytes: Self.maxAadBytes)
        let iv = try decodeBase64(ivBase64, label: "iv", maxBytes: Self.ivByteLength)
        guard iv.count == Self.ivByteLength else {
            throw TearleadsEngineStorageError.validation("Wrapped local secret IV must be 12 bytes.")
        }
        let ciphertextWithTag = try decodeBase64(
            ciphertextBase64,
            label: "ciphertext",
            maxBytes: Self.maxPlaintextBytes + Self.gcmTagByteLength
        )
        guard ciphertextWithTag.count >= Self.gcmTagByteLength else {
            throw TearleadsEngineStorageError.validation(
                "Wrapped local secret ciphertext is truncated."
            )
        }

        var keyData = try readRequiredKey(keyId: keyId)
        defer { wipeData(&keyData) }

        let symmetricKey = SymmetricKey(data: keyData)
        let splitIndex = ciphertextWithTag.count - Self.gcmTagByteLength
        let body = ciphertextWithTag.prefix(splitIndex)
        let tag = ciphertextWithTag.suffix(Self.gcmTagByteLength)
        do {
            let nonce = try AES.GCM.Nonce(data: iv)
            let sealedBox = try AES.GCM.SealedBox(nonce: nonce, ciphertext: body, tag: tag)
            var plaintext = try AES.GCM.open(sealedBox, using: symmetricKey, authenticating: aad)
            defer { wipeData(&plaintext) }
            return plaintext.base64EncodedString()
        } catch {
            throw TearleadsEngineStorageError.io("Wrapped local secret could not be unwrapped.")
        }
    }

    func delete(scopeHash: String) throws {
        try validateScopeHash(scopeHash)
        let keyId = "\(keyPrefix)\(scopeHash)"
        try store.delete(service: service, account: keyId)
    }

    func wipeAll() throws {
        try store.deleteAll(service: service)
    }

    private func readRequiredKey(keyId: String) throws -> Data {
        guard var keyData = try store.read(service: service, account: keyId) else {
            throw TearleadsEngineStorageError.io("Wrapping key is unavailable.")
        }
        do {
            try validateStoredKey(keyData)
        } catch {
            wipeData(&keyData)
            throw error
        }
        return keyData
    }

    private func validateStoredKey(_ keyData: Data) throws {
        guard keyData.count == Self.keyByteLength else {
            throw TearleadsEngineStorageError.io("Stored iOS Keychain wrapping key must be 32 bytes.")
        }
    }

    private func validateScopeHash(_ scopeHash: String) throws {
        guard scopeHash.count == 64,
              scopeHash.utf8.allSatisfy({ ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }) else {
            throw TearleadsEngineStorageError.validation(
                "scopeHash must be a 64-character lowercase hex digest."
            )
        }
    }

    private func validateKeyId(_ keyId: String) throws {
        guard keyId.hasPrefix(keyPrefix) else {
            throw TearleadsEngineStorageError.validation("Wrapping key id is malformed.")
        }
        let suffix = String(keyId.dropFirst(keyPrefix.count))
        try validateScopeHash(suffix)
    }

    private func decodeBase64(_ encoded: String, label: String, maxBytes: Int) throws -> Data {
        let maxEncodedChars = ((maxBytes + 2) / 3) * 4
        guard encoded.count <= maxEncodedChars else {
            throw TearleadsEngineStorageError.validation("\(label) exceeds \(maxBytes) bytes.")
        }
        guard let decoded = Data(base64Encoded: encoded),
              decoded.base64EncodedString() == encoded else {
            throw TearleadsEngineStorageError.validation("\(label) must be valid canonical base64.")
        }
        guard decoded.count <= maxBytes else {
            throw TearleadsEngineStorageError.validation("\(label) exceeds \(maxBytes) bytes.")
        }
        return decoded
    }

    private func wipeData(_ data: inout Data) {
        if !data.isEmpty {
            data.resetBytes(in: 0..<data.count)
        }
    }
}
