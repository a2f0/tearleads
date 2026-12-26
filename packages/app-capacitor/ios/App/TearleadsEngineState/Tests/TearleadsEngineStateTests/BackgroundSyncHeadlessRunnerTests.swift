import Foundation
import XCTest
@testable import TearleadsEngineState

final class BackgroundSyncHeadlessRunnerTests: XCTestCase {
    private var tempRoot: URL!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("tearleads-bg-runner-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let tempRoot {
            try? FileManager.default.removeItem(at: tempRoot)
        }
    }

    private func seedExistingVault(engineDir: URL, dbName: String) throws {
        try FileManager.default.createDirectory(at: engineDir, withIntermediateDirectories: true)
        let hash = tearleadsSha256Hex(dbName)
        let dbFile = engineDir.appendingPathComponent("\(hash).sqlite3")
        try Data("encrypted-sqlite".utf8).write(to: dbFile)
    }

    func testSkipsWhenDisabledForegroundActiveOrVaultMissing() throws {
        let engineDir = tempRoot.appendingPathComponent("engine", isDirectory: true)
        let bgDir = tempRoot.appendingPathComponent("bg-sync", isDirectory: true)
        let keystore = TearleadsNativeKeystore(service: "com.tearleads.test.runner", store: StubKeychainStore())
        let store = BackgroundSyncStore(bgSyncDir: bgDir, keystore: keystore)
        let backend = StubEngineBackend()
        var foregroundOpen = false

        let runner = BackgroundSyncHeadlessRunner(
            engineDir: engineDir,
            backend: backend,
            store: store,
            hasActiveForegroundConnection: { foregroundOpen },
            activeForegroundHandle: { foregroundOpen ? 99 : nil }
        )

        // 1. No sealed profile -> skipped.
        XCTAssertEqual(runner.runHeadlessColdStart(taskKind: .refresh).outcome, .skipped)
        XCTAssertTrue(backend.openedPersistent.isEmpty)

        // 2. Sealed profile exists, but DB file missing -> skipped (never creates empty DB).
        let profile = makeTestBackgroundSyncProfile()
        try store.save(profile)
        XCTAssertEqual(runner.runHeadlessColdStart(taskKind: .refresh).outcome, .skipped)
        XCTAssertTrue(backend.openedPersistent.isEmpty)

        // 3. Vault exists, but foreground holds persistent handle -> skipped.
        try seedExistingVault(engineDir: engineDir, dbName: profile.dbName)
        foregroundOpen = true
        XCTAssertEqual(runner.runHeadlessColdStart(taskKind: .refresh).outcome, .skipped)
        XCTAssertTrue(backend.openedPersistent.isEmpty)
    }

    func testColdStartRunsInstallsBlobKeyResealsRenewedTokenAndNeverResurrectsClearedProfile() throws {
        let engineDir = tempRoot.appendingPathComponent("engine-cold", isDirectory: true)
        let bgDir = tempRoot.appendingPathComponent("bg-sync-cold", isDirectory: true)
        let keystore = TearleadsNativeKeystore(service: "com.tearleads.test.runner-cold", store: StubKeychainStore())
        let store = BackgroundSyncStore(bgSyncDir: bgDir, keystore: keystore)
        let backend = StubEngineBackend()
        let profile = makeTestBackgroundSyncProfile()
        try seedExistingVault(engineDir: engineDir, dbName: profile.dbName)
        try store.save(profile)

        var capturedRequest: [String: Any]?
        backend.backgroundSyncHandler = { _, reqData in
            capturedRequest = try JSONSerialization.jsonObject(with: reqData) as? [String: Any]
            return Data(
                """
                {"ok":true,"outcome":"settled","invalidatedSlices":["explorer"],"httpRequestsCompleted":3,"renewedAuthToken":"jwt-renewed-99"}
                """.utf8
            )
        }

        let runner = BackgroundSyncHeadlessRunner(
            engineDir: engineDir,
            backend: backend,
            store: store,
            hasActiveForegroundConnection: { false },
            activeForegroundHandle: { nil }
        )

        let summary = runner.runHeadlessColdStart(taskKind: .processing)
        XCTAssertEqual(summary.outcome, .settled)
        XCTAssertEqual(summary.httpRequestsCompleted, 3)
        XCTAssertEqual(summary.invalidatedSlices, ["explorer"])
        XCTAssertTrue(summary.renewedTokenPersisted)
        XCTAssertEqual(capturedRequest?["mode"] as? String, "cold_start")
        XCTAssertEqual(capturedRequest?["initialCrawl"] as? Bool, true)
        XCTAssertEqual(capturedRequest?["credentialsProtoBase64"] as? String, profile.credentialsProtoBase64)
        XCTAssertEqual(backend.closedHandles, [1])
        XCTAssertEqual(try store.load()?.authToken, "jwt-renewed-99")

        // If clear() runs mid-cold_start, returning a renewed token MUST NOT resurrect the profile.
        backend.backgroundSyncHandler = { _, _ in
            try store.clear()
            return Data(
                """
                {"ok":true,"outcome":"settled","invalidatedSlices":[],"httpRequestsCompleted":1,"renewedAuthToken":"jwt-should-not-resurrect"}
                """.utf8
            )
        }
        let afterClear = runner.runHeadlessColdStart(taskKind: .refresh)
        XCTAssertEqual(afterClear.outcome, .settled)
        XCTAssertFalse(afterClear.renewedTokenPersisted)
        XCTAssertFalse(store.hasProfile())
    }

    func testSignInRequiredClearsProfileAndDrainRespectsCancel() throws {
        let engineDir = tempRoot.appendingPathComponent("engine-cancel", isDirectory: true)
        let bgDir = tempRoot.appendingPathComponent("bg-sync-cancel", isDirectory: true)
        let keystore = TearleadsNativeKeystore(service: "com.tearleads.test.runner-cancel", store: StubKeychainStore())
        let store = BackgroundSyncStore(bgSyncDir: bgDir, keystore: keystore)
        let backend = StubEngineBackend()
        let profile = makeTestBackgroundSyncProfile()
        try seedExistingVault(engineDir: engineDir, dbName: profile.dbName)
        try store.save(profile)

        backend.backgroundSyncHandler = { _, _ in
            Data("{\"ok\":true,\"outcome\":\"sign_in_required\",\"invalidatedSlices\":[],\"httpRequestsCompleted\":1}".utf8)
        }
        let runner = BackgroundSyncHeadlessRunner(
            engineDir: engineDir,
            backend: backend,
            store: store,
            hasActiveForegroundConnection: { false },
            activeForegroundHandle: { 55 }
        )

        let revoked = runner.runHeadlessColdStart(taskKind: .refresh)
        XCTAssertEqual(revoked.outcome, .signInRequired)
        XCTAssertFalse(store.hasProfile())

        // Exit-grace drain runs on handle 55 and forwards cancelActiveRun() to backend.cancelBackgroundSync(55).
        let started = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        backend.backgroundSyncHandler = { handle, reqData in
            let obj = try JSONSerialization.jsonObject(with: reqData) as? [String: Any]
            XCTAssertEqual(obj?["mode"] as? String, "drain")
            XCTAssertEqual(handle, 55)
            started.signal()
            _ = release.wait(timeout: .now() + 2.0)
            return Data("{\"ok\":true,\"outcome\":\"cancelled\",\"invalidatedSlices\":[],\"httpRequestsCompleted\":0}".utf8)
        }

        let drainDone = expectation(description: "drain finished")
        var drainSummary: BackgroundSyncRunSummary?
        DispatchQueue.global().async {
            drainSummary = runner.runExitGraceDrain(budgetMs: 5_000)
            drainDone.fulfill()
        }
        XCTAssertEqual(started.wait(timeout: .now() + 2.0), .success)
        runner.cancelActiveRun()
        release.signal()
        wait(for: [drainDone], timeout: 2.0)

        XCTAssertEqual(drainSummary?.outcome, .cancelled)
        XCTAssertTrue(backend.cancelledHandles.contains(55))
        XCTAssertEqual(runner.currentPhase, .idle)
    }

    func testEnableNativeSyncStartsEpochPollerAndCancelsOnClose() throws {
        let engineDir = tempRoot.appendingPathComponent("engine-native-sync", isDirectory: true)
        let backend = StubEngineBackend()
        backend.enableSyncResponses = [Data("{\"ok\":true,\"epoch\":7}".utf8)]
        backend.pollResponses = [
            Data("{\"closed\":false,\"epoch\":7,\"events\":[{\"type\":\"invalidateSlices\",\"sliceKeys\":[\"explorer\"]}]}".utf8),
            Data("{\"closed\":true,\"epoch\":7,\"events\":[]}".utf8)
        ]

        let pushDelivered = expectation(description: "native push event delivered")
        var receivedConnectionId: String?
        var receivedPayload: String?
        var prepareCalls = 0

        let manager = TearleadsNativeEngineManager(
            engineDir: engineDir,
            backend: backend,
            onPushEvents: { connectionId, payload in
                receivedConnectionId = connectionId
                receivedPayload = payload
                pushDelivered.fulfill()
            },
            prepareForPersistentOpen: {
                prepareCalls += 1
            }
        )

        func parse(_ json: String) throws -> [String: Any] {
            let data = try XCTUnwrap(json.data(using: .utf8))
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let dbKey = Data([UInt8](repeating: 0x11, count: 32)).base64EncodedString()
        let blobKey = Data([UInt8](repeating: 0x22, count: 32)).base64EncodedString()
        let openParams = "{\"dbName\":\"sync-vault\",\"cipher\":\"chacha20\",\"key\":\"\(dbKey)\",\"persistence\":\"opfs-sahpool\",\"blobKeyBase64\":\"\(blobKey)\"}"
        let openRes = try parse(
            manager.handleRequest(connectionId: "sync-1", method: "open", paramsJson: openParams)
        )
        XCTAssertEqual(openRes["ok"] as? Bool, true)
        XCTAssertEqual(prepareCalls, 1)
        XCTAssertEqual(manager.activePersistentHandle(), 1)

        let enableRes = try parse(
            manager.handleRequest(
                connectionId: "sync-1",
                method: "enableNativeSync",
                paramsJson: "{\"enabled\":true,\"apiOrigin\":\"https://api.example.test\"}"
            )
        )
        XCTAssertEqual(enableRes["ok"] as? Bool, true)
        XCTAssertEqual((enableRes["epoch"] as? NSNumber)?.uint64Value, 7)

        wait(for: [pushDelivered], timeout: 2.0)
        XCTAssertEqual(receivedConnectionId, "sync-1")
        XCTAssertTrue(receivedPayload?.contains("invalidateSlices") == true)

        let cancelRes = try parse(
            manager.handleRequest(connectionId: "sync-1", method: "cancelBackgroundSync", paramsJson: nil)
        )
        XCTAssertEqual(cancelRes["ok"] as? Bool, true)
        XCTAssertEqual(cancelRes["cancelled"] as? Bool, true)

        _ = manager.handleRequest(connectionId: "sync-1", method: "close", paramsJson: nil)
        XCTAssertNil(manager.activePersistentHandle())
        XCTAssertTrue(backend.cancelledHandles.contains(1))
    }
}
