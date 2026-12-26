import CryptoKit
import Foundation
import XCTest
@testable import TearleadsEngineState

final class StubKeychainStore: TearleadsKeychainStore {
    var entries: [String: Data] = [:]
    var addCount = 0
    var simulateDuplicateRaceOnce = false
    var readError: Error?
    var deleteError: Error?

    private func slot(_ service: String, _ account: String) -> String {
        "\(service)\u{0000}\(account)"
    }

    func read(service: String, account: String) throws -> Data? {
        if let readError {
            throw readError
        }
        return entries[slot(service, account)]
    }

    func addIfAbsent(service: String, account: String, secret: Data) throws -> Bool {
        addCount += 1
        let key = slot(service, account)
        if simulateDuplicateRaceOnce {
            simulateDuplicateRaceOnce = false
            // Pretend a concurrent caller inserted a key before our SecItemAdd landed.
            entries[key] = Data(repeating: 0x5A, count: 32)
            return false
        }
        if entries[key] != nil {
            return false
        }
        entries[key] = secret
        return true
    }

    func delete(service: String, account: String) throws {
        if let deleteError {
            throw deleteError
        }
        entries.removeValue(forKey: slot(service, account))
    }

    func deleteAll(service: String) throws {
        let prefix = "\(service)\u{0000}"
        entries = entries.filter { !$0.key.hasPrefix(prefix) }
    }
}

final class TearleadsNativeKeystoreTests: XCTestCase {
    private let scopeHash = "709086f343d3a5f10993b132259165d4145ed9f23e89ac59be14e137c4d91734"

    func testEnsureWrapUnwrapDeleteAndWipeAll() throws {
        let store = StubKeychainStore()
        // Seed an unrelated service entry to verify wipeAll is service-scoped.
        store.entries["com.other.service\u{0000}keep"] = Data([1, 2, 3])
        let keystore = TearleadsNativeKeystore(
            service: "com.tearleads.app.test.local-keyring",
            store: store
        )

        let first = try keystore.ensure(scopeHash: scopeHash)
        XCTAssertEqual(first.provider, "ios-keychain")
        XCTAssertEqual(first.keyId, "ios-keychain:v1:\(scopeHash)")
        XCTAssertEqual(store.addCount, 1)

        // Calling ensure again reuses the existing key without overwriting it.
        let second = try keystore.ensure(scopeHash: scopeHash)
        XCTAssertEqual(second, first)
        XCTAssertEqual(store.addCount, 1)

        let aad = Data("{\"purpose\":\"account-root\",\"scope\":{\"accountId\":\"u1\",\"namespace\":\"ns\",\"signingFingerprint\":null}}".utf8)
        let plaintext = Data((0..<32).map { UInt8(($0 * 7 + 3) & 0xFF) })
        let wrapped = try keystore.wrap(
            keyId: first.keyId,
            aadBase64: aad.base64EncodedString(),
            plaintextBase64: plaintext.base64EncodedString()
        )
        XCTAssertEqual(wrapped.algorithm, "aes-256-gcm")
        XCTAssertEqual(wrapped.provider, "ios-keychain")
        XCTAssertEqual(Data(base64Encoded: wrapped.ivBase64)?.count, 12)
        // Ciphertext includes 16-byte GCM tag (ciphertext || tag).
        XCTAssertEqual(Data(base64Encoded: wrapped.ciphertextBase64)?.count, plaintext.count + 16)

        let unwrappedB64 = try keystore.unwrap(
            keyId: first.keyId,
            aadBase64: aad.base64EncodedString(),
            ivBase64: wrapped.ivBase64,
            ciphertextBase64: wrapped.ciphertextBase64
        )
        XCTAssertEqual(Data(base64Encoded: unwrappedB64), plaintext)

        // Wrong AAD fails GCM authentication.
        let wrongAad = Data("{\"purpose\":\"sqlite\"}".utf8)
        XCTAssertThrowsError(
            try keystore.unwrap(
                keyId: first.keyId,
                aadBase64: wrongAad.base64EncodedString(),
                ivBase64: wrapped.ivBase64,
                ciphertextBase64: wrapped.ciphertextBase64
            )
        )

        // Tampered ciphertext tag fails GCM authentication.
        var tamperedBytes = try XCTUnwrap(Data(base64Encoded: wrapped.ciphertextBase64))
        tamperedBytes[tamperedBytes.count - 1] ^= 0x01
        XCTAssertThrowsError(
            try keystore.unwrap(
                keyId: first.keyId,
                aadBase64: aad.base64EncodedString(),
                ivBase64: wrapped.ivBase64,
                ciphertextBase64: tamperedBytes.base64EncodedString()
            )
        )

        try keystore.delete(scopeHash: scopeHash)
        XCTAssertThrowsError(
            try keystore.unwrap(
                keyId: first.keyId,
                aadBase64: aad.base64EncodedString(),
                ivBase64: wrapped.ivBase64,
                ciphertextBase64: wrapped.ciphertextBase64
            )
        )

        _ = try keystore.ensure(scopeHash: scopeHash)
        try keystore.wipeAll()
        XCTAssertEqual(store.entries.keys.sorted(), ["com.other.service\u{0000}keep"])
    }

    func testUnwrapsCrossFormatWebCryptoAesGcmCiphertextPlusTagVector() throws {
        let store = StubKeychainStore()
        let service = "com.tearleads.app.kat.local-keyring"
        let keyId = "ios-keychain:v1:\(scopeHash)"
        let wrapKey = Data((0..<32).map { UInt8(($0 * 11 + 5) & 0xFF) })
        store.entries["\(service)\u{0000}\(keyId)"] = wrapKey

        let keystore = TearleadsNativeKeystore(service: service, store: store)
        let aad = Data("{\"purpose\":\"account-root\",\"scope\":{\"accountId\":\"user-42\",\"namespace\":\"tearleads.local-identity:default\",\"signingFingerprint\":\"abc123fingerprint\"}}".utf8)
        let iv = Data([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
        // Exact ciphertext || tag vector produced by TypeScript WebCrypto AES-256-GCM.
        let ciphertextB64 = "VnpcR5hSr74T+v4dZoLQ2xVQAX/55X3h9X2ihmkulrMeHbGT9/Nl4b5zUS9FvI45"
        let expectedRootKey = Data((0..<32).map { UInt8(($0 * 7 + 3) & 0xFF) })

        let unwrappedB64 = try keystore.unwrap(
            keyId: keyId,
            aadBase64: aad.base64EncodedString(),
            ivBase64: iv.base64EncodedString(),
            ciphertextBase64: ciphertextB64
        )
        XCTAssertEqual(Data(base64Encoded: unwrappedB64), expectedRootKey)
    }

    func testHandlesDuplicateItemRaceAndRejectsMalformedInputs() throws {
        let store = StubKeychainStore()
        store.simulateDuplicateRaceOnce = true
        let keystore = TearleadsNativeKeystore(
            service: "com.tearleads.app.race.local-keyring",
            store: store
        )

        let ensured = try keystore.ensure(scopeHash: scopeHash)
        XCTAssertEqual(ensured.keyId, "ios-keychain:v1:\(scopeHash)")
        XCTAssertEqual(
            store.entries["com.tearleads.app.race.local-keyring\u{0000}\(ensured.keyId)"],
            Data(repeating: 0x5A, count: 32)
        )

        XCTAssertThrowsError(try keystore.ensure(scopeHash: "not-a-hex-hash"))
        XCTAssertThrowsError(try keystore.wrap(keyId: "wrong-prefix", aadBase64: "", plaintextBase64: ""))
        XCTAssertThrowsError(try keystore.unwrap(keyId: ensured.keyId, aadBase64: "", ivBase64: "AAAA", ciphertextBase64: "AAAAAAAAAAAAAAAAAAAAAA=="))
        XCTAssertThrowsError(try keystore.unwrap(keyId: ensured.keyId, aadBase64: "", ivBase64: "AAAAAAAAAAAAAAAA", ciphertextBase64: "AAAA"))
        XCTAssertThrowsError(try keystore.delete(scopeHash: String(repeating: "G", count: 64)))
    }
}
