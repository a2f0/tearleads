import Foundation
import XCTest
@testable import TearleadsEngineState

func makeTestBackgroundSyncProfile(
    signingFingerprint: String = "fp-alice",
    authToken: String = "jwt-secret-token-v1",
    dbName: String = "/app-identity-fp-alice.db"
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
        twoFactorDeviceToken: nil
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
        let updated = try store.updateRenewedTokens(
            signingFingerprint: "fp-alice",
            authToken: "jwt-secret-token-v2",
            twoFactorDeviceToken: "2fa-dev-token-1",
            nowMs: 1_700_000_050_000
        )
        XCTAssertTrue(updated)
        let afterRenew = try XCTUnwrap(try store.load())
        XCTAssertEqual(afterRenew.authToken, "jwt-secret-token-v2")
        XCTAssertEqual(afterRenew.twoFactorDeviceToken, "2fa-dev-token-1")
        XCTAssertEqual(afterRenew.issuedAtMs, 1_700_000_050_000)

        // Mismatched fingerprint is rejected without modifying stored profile.
        let wrongFp = try store.updateRenewedTokens(
            signingFingerprint: "fp-bob",
            authToken: "jwt-bob",
            twoFactorDeviceToken: nil
        )
        XCTAssertFalse(wrongFp)
        XCTAssertEqual(try store.load()?.authToken, "jwt-secret-token-v2")

        // Clear destroys both sealed file and wrapping key; subsequent token update cannot resurrect it.
        try store.clear()
        XCTAssertFalse(store.hasProfile())
        XCTAssertNil(try store.load())
        XCTAssertTrue(keychain.entries.isEmpty)

        let afterClear = try store.updateRenewedTokens(
            signingFingerprint: "fp-alice",
            authToken: "jwt-resurrected",
            twoFactorDeviceToken: nil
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
            userId: badKeyProfile.userId,
            twoFactorDeviceToken: nil
        )
        XCTAssertThrowsError(try store.save(badKeyProfile))

        try FileManager.default.createDirectory(at: bgDir, withIntermediateDirectories: true)
        let outside = tempRoot.appendingPathComponent("outside.sealed")
        try Data("{}".utf8).write(to: outside)
        try FileManager.default.createSymbolicLink(
            at: bgDir.appendingPathComponent("profile.sealed"),
            withDestinationURL: outside
        )
        XCTAssertThrowsError(try store.load())
        XCTAssertThrowsError(try store.save(makeTestBackgroundSyncProfile()))
        XCTAssertThrowsError(try store.clear())
        XCTAssertTrue(FileManager.default.fileExists(atPath: outside.path))
    }
}
