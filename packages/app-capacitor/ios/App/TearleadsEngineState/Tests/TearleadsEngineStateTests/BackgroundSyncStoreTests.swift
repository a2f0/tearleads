import Foundation
import XCTest
@testable import TearleadsEngineState

func makeTestBackgroundSyncProfile(
    signingFingerprint: String = "fp-alice",
    authToken: String = "jwt-secret-token-v1",
    dbName: String = "/app-identity-fp-alice.db",
    transparencyTrustManifestJson: String? = nil
) -> BackgroundSyncProfile {
    BackgroundSyncProfile(
        apiOrigin: "https://api.example.test",
        appKind: "documents",
        authToken: authToken,
        blobKeyBase64: Data((0..<32).map { UInt8(($0 + 0x40) & 0xFF) }).base64EncodedString(),
        blobNamespace: "scope-\(signingFingerprint)",
        credentialsProtoBase64: Data("sync-creds-proto-bytes".utf8).base64EncodedString(),
        dbName: dbName,
        deviceId: "dev-ios-1",
        issuedAtMs: 1_700_000_000_000,
        signingFingerprint: signingFingerprint,
        sqliteKey: Data((0..<32).map { UInt8(($0 + 0x10) & 0xFF) }).base64EncodedString(),
        userId: "user-alice",
        transparencyTrustManifestJson: transparencyTrustManifestJson
    )
}

final class BackgroundSyncStoreTests: XCTestCase {
    private var tempRoot: URL!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("tearleads-bg-sync-store-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let tempRoot {
            try? FileManager.default.removeItem(at: tempRoot)
        }
    }

    func testSealsUnsealsUpdatesRenewedTokensAndClearsWithoutWritingPlaintext() throws {
        let keychain = StubKeychainStore()
        let keystore = TearleadsNativeKeystore(service: "com.tearleads.test.bg-sync", store: keychain)
        let bgDir = tempRoot.appendingPathComponent("bg-sync", isDirectory: true)
        let store = BackgroundSyncStore(bgSyncDir: bgDir, keystore: keystore)

        XCTAssertFalse(store.hasProfile())
        XCTAssertNil(try store.load())

        let profile = makeTestBackgroundSyncProfile()
        try store.save(profile)
        XCTAssertTrue(store.hasProfile())

        // On-disk envelope MUST be ciphertext only: zero plaintext secrets.
        let sealedPath = bgDir.appendingPathComponent("profile.sealed")
        let onDiskText = try String(contentsOf: sealedPath, encoding: .utf8)
        XCTAssertFalse(onDiskText.contains(profile.authToken))
        XCTAssertFalse(onDiskText.contains(profile.sqliteKey))
        XCTAssertFalse(onDiskText.contains(profile.blobKeyBase64))
        XCTAssertFalse(onDiskText.contains(profile.credentialsProtoBase64))

        let loaded = try store.load()
        XCTAssertEqual(loaded, profile)

        // Renewed token updates matching identity cleanly.
        let updated = try store.updateRenewedAuthToken(
            signingFingerprint: "fp-alice",
            authToken: "jwt-secret-token-v2",
            nowMs: 1_700_000_050_000
        )
        XCTAssertTrue(updated)
        let afterRenew = try XCTUnwrap(try store.load())
        XCTAssertEqual(afterRenew.authToken, "jwt-secret-token-v2")
        XCTAssertEqual(afterRenew.issuedAtMs, 1_700_000_050_000)

        // Mismatched fingerprint is rejected without modifying stored profile.
        let wrongFp = try store.updateRenewedAuthToken(
            signingFingerprint: "fp-bob",
            authToken: "jwt-bob"
        )
        XCTAssertFalse(wrongFp)
        XCTAssertEqual(try store.load()?.authToken, "jwt-secret-token-v2")

        // Clear destroys both sealed file and wrapping key; subsequent token update cannot resurrect it.
        try store.clear()
        XCTAssertFalse(store.hasProfile())
        XCTAssertNil(try store.load())
        XCTAssertTrue(keychain.entries.isEmpty)

        let afterClear = try store.updateRenewedAuthToken(
            signingFingerprint: "fp-alice",
            authToken: "jwt-resurrected"
        )
        XCTAssertFalse(afterClear)
        XCTAssertFalse(store.hasProfile())
    }

    func testRejectsMalformedProfilesAndSymlinks() throws {
        let keychain = StubKeychainStore()
        let keystore = TearleadsNativeKeystore(service: "com.tearleads.test.bg-sync-sec", store: keychain)
        let bgDir = tempRoot.appendingPathComponent("bg-sync-sec", isDirectory: true)
        let store = BackgroundSyncStore(bgSyncDir: bgDir, keystore: keystore)

        var badKeyProfile = makeTestBackgroundSyncProfile()
        badKeyProfile = BackgroundSyncProfile(
            apiOrigin: badKeyProfile.apiOrigin,
            appKind: badKeyProfile.appKind,
            authToken: "",
            blobKeyBase64: badKeyProfile.blobKeyBase64,
            blobNamespace: badKeyProfile.blobNamespace,
            credentialsProtoBase64: badKeyProfile.credentialsProtoBase64,
            dbName: badKeyProfile.dbName,
            deviceId: badKeyProfile.deviceId,
            issuedAtMs: badKeyProfile.issuedAtMs,
            signingFingerprint: badKeyProfile.signingFingerprint,
            sqliteKey: badKeyProfile.sqliteKey,
            userId: badKeyProfile.userId
        )
        XCTAssertThrowsError(try store.save(badKeyProfile))
        XCTAssertThrowsError(
            try store.save(makeTestBackgroundSyncProfile(transparencyTrustManifestJson: "   "))
        )
        let withManifest = makeTestBackgroundSyncProfile(
            transparencyTrustManifestJson: "{\"version\":1,\"tier\":\"local\"}"
        )
        try store.save(withManifest)
        XCTAssertEqual(try store.load(), withManifest)
        let reqData = try XCTUnwrap(
            encodeBackgroundSyncColdStartRequest(profile: withManifest, taskKind: .processing, budgetMs: 30_000)
        )
        let reqObj = try XCTUnwrap(JSONSerialization.jsonObject(with: reqData) as? [String: Any])
        XCTAssertEqual(reqObj["transparencyTrustManifestJson"] as? String, withManifest.transparencyTrustManifestJson)

        // Pre-manifest v1 sealed envelopes are rejected on upgrade; re-saving recovers cleanly.
        let envelopeUrl = bgDir.appendingPathComponent("profile.sealed")
        let v2Json = try String(contentsOf: envelopeUrl, encoding: .utf8)
        let v1Json = v2Json.replacingOccurrences(of: "\"version\":2", with: "\"version\":1")
        XCTAssertNotEqual(v1Json, v2Json)
        try Data(v1Json.utf8).write(to: envelopeUrl)
        XCTAssertThrowsError(try store.load())
        try store.save(withManifest)
        XCTAssertEqual(try store.load(), withManifest)

        // Seed a wrapping key, then replace profile.sealed with a symlink:
        // clear() must refuse to delete the symlink target AND still delete the Keychain key.
        try store.save(makeTestBackgroundSyncProfile())
        let sealedPath = bgDir.appendingPathComponent("profile.sealed")
        try FileManager.default.removeItem(at: sealedPath)
        let outside = tempRoot.appendingPathComponent("outside.sealed")
        try Data("{}".utf8).write(to: outside)
        try FileManager.default.createSymbolicLink(
            at: sealedPath,
            withDestinationURL: outside
        )
        XCTAssertThrowsError(try store.load())
        XCTAssertThrowsError(try store.save(makeTestBackgroundSyncProfile()))
        XCTAssertThrowsError(try store.clear())
        XCTAssertTrue(FileManager.default.fileExists(atPath: outside.path))
        XCTAssertTrue(
            keychain.entries.isEmpty,
            "Keychain wrapping key must be deleted even when profile unlink throws"
        )
    }

    func testWipeAllDeletesKeychainKeyEvenWhenDirectoryRemovalFails() throws {
        let keychain = StubKeychainStore()
        let keystore = TearleadsNativeKeystore(service: "com.tearleads.test.bg-sync-wipe", store: keychain)
        let lockedParent = tempRoot.appendingPathComponent("locked-parent", isDirectory: true)
        let bgDir = lockedParent.appendingPathComponent("bg-sync", isDirectory: true)
        let store = BackgroundSyncStore(bgSyncDir: bgDir, keystore: keystore)

        try store.save(makeTestBackgroundSyncProfile())
        XCTAssertFalse(keychain.entries.isEmpty)

        // Make bgDir read-only so FileManager.removeItem cannot unlink profile.sealed inside it.
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: bgDir.path)
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: bgDir.path)
        }

        XCTAssertThrowsError(try store.wipeAll())
        XCTAssertTrue(
            keychain.entries.isEmpty,
            "Keychain wrapping key must be deleted even when directory wipe throws"
        )

        // Restore permissions and verify keystore delete failure is still surfaced after cleanup.
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: bgDir.path)
        try store.save(makeTestBackgroundSyncProfile())
        let expectedDeleteError = TearleadsEngineStorageError.io("simulated keychain delete failure")
        keychain.deleteError = expectedDeleteError
        XCTAssertThrowsError(try store.wipeAll()) { error in
            XCTAssertEqual(error as? TearleadsEngineStorageError, expectedDeleteError)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: bgDir.path))

        // When both file cleanup and Keychain deletion fail, clear() attempts both
        // and preserves the first (file cleanup) error rather than masking it.
        keychain.deleteError = nil
        try store.save(makeTestBackgroundSyncProfile())
        let sealedPath = bgDir.appendingPathComponent("profile.sealed")
        try FileManager.default.removeItem(at: sealedPath)
        let outside = tempRoot.appendingPathComponent("outside-dual.sealed")
        try Data("{}".utf8).write(to: outside)
        try FileManager.default.createSymbolicLink(at: sealedPath, withDestinationURL: outside)
        keychain.deleteError = expectedDeleteError
        XCTAssertThrowsError(try store.clear()) { error in
            XCTAssertNotEqual(error as? TearleadsEngineStorageError, expectedDeleteError)
        }
        XCTAssertTrue(FileManager.default.fileExists(atPath: outside.path))
    }
}
