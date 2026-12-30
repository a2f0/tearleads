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

    private func makeRunner(
        label: String,
        backend: StubEngineBackend = StubEngineBackend(),
        keychain: StubKeychainStore = StubKeychainStore(),
        hasForeground: @escaping () -> Bool = { false },
        foregroundHandles: @escaping () -> [UInt64] = { [] }
    ) -> (URL, BackgroundSyncStore, StubEngineBackend, BackgroundSyncHeadlessRunner) {
        let engineDir = tempRoot.appendingPathComponent("engine-\(label)", isDirectory: true)
        let bgDir = tempRoot.appendingPathComponent("bg-sync-\(label)", isDirectory: true)
        let keystore = TearleadsNativeKeystore(
            service: "com.tearleads.test.runner.\(label)",
            store: keychain
        )
        let store = BackgroundSyncStore(bgSyncDir: bgDir, keystore: keystore)
        let runner = BackgroundSyncHeadlessRunner(
            engineDir: engineDir,
            backend: backend,
            store: store,
            hasActiveForegroundConnection: hasForeground,
            activeForegroundHandles: foregroundHandles
        )
        return (engineDir, store, backend, runner)
    }

    func testSkipsWhenDisabledForegroundActiveOrVaultMissing() throws {
        var foregroundOpen = false
        let (engineDir, store, backend, runner) = makeRunner(
            label: "skip",
            hasForeground: { foregroundOpen },
            foregroundHandles: { foregroundOpen ? [99] : [] }
        )

        XCTAssertEqual(runner.runHeadlessColdStart(taskKind: .refresh).outcome, .skipped)
        XCTAssertTrue(backend.openedPersistent.isEmpty)

        let profile = makeTestBackgroundSyncProfile()
        try store.save(profile)
        XCTAssertEqual(runner.runHeadlessColdStart(taskKind: .refresh).outcome, .skipped)
        XCTAssertTrue(backend.openedPersistent.isEmpty)

        try seedExistingVault(engineDir: engineDir, dbName: profile.dbName)
        foregroundOpen = true
        XCTAssertEqual(runner.runHeadlessColdStart(taskKind: .refresh).outcome, .skipped)
        XCTAssertTrue(backend.openedPersistent.isEmpty)

        // Waking a suspended app with foreground handle open runs drain via runScheduledSync.
        var drainedHandle: UInt64?
        backend.backgroundSyncHandler = { handle, _ in
            drainedHandle = handle
            return Data("{\"ok\":true,\"outcome\":\"settled\",\"invalidatedSlices\":[],\"httpRequestsCompleted\":2}".utf8)
        }
        let scheduled = runner.runScheduledSync(taskKind: .refresh)
        XCTAssertEqual(scheduled.outcome, .settled)
        XCTAssertEqual(drainedHandle, 99)
    }

    func testColdStartResealsRenewedTokenAndNeverResurrectsClearedProfile() throws {
        let (engineDir, store, backend, runner) = makeRunner(label: "cold")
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
                {"ok":true,"outcome":"settled","invalidatedSlices":[],"httpRequestsCompleted":1,"renewedAuthToken":"jwt-nope"}
                """.utf8
            )
        }
        let afterClear = runner.runHeadlessColdStart(taskKind: .refresh)
        XCTAssertEqual(afterClear.outcome, .settled)
        XCTAssertFalse(afterClear.renewedTokenPersisted)
        XCTAssertFalse(store.hasProfile())

        // Corrupt on-disk envelope reports .offlineOrError rather than .skipped.
        let bgDir = tempRoot.appendingPathComponent("bg-sync-cold", isDirectory: true)
        try FileManager.default.createDirectory(at: bgDir, withIntermediateDirectories: true)
        try Data("not-json".utf8).write(to: bgDir.appendingPathComponent("profile.sealed"))
        XCTAssertEqual(
            runner.runHeadlessColdStart(taskKind: .refresh).outcome,
            .offlineOrError
        )
    }

    func testColdStartReportsErrorWhenKeychainLoadFails() throws {
        let keychain = StubKeychainStore()
        let (engineDir, store, backend, runner) = makeRunner(label: "keychain-err", keychain: keychain)
        let profile = makeTestBackgroundSyncProfile()
        try seedExistingVault(engineDir: engineDir, dbName: profile.dbName)
        try store.save(profile)

        keychain.readError = TearleadsEngineStorageError.io("iOS Keychain locked")
        let summary = runner.runHeadlessColdStart(taskKind: .refresh)
        XCTAssertEqual(summary.outcome, .offlineOrError)
        XCTAssertTrue(backend.openedPersistent.isEmpty)
    }

    func testCancelBetweenHandleOpenAndRunAndStickyCancelRetry() throws {
        let (engineDir, store, backend, runner) = makeRunner(label: "cancel-races")
        let profile = makeTestBackgroundSyncProfile()
        try seedExistingVault(engineDir: engineDir, dbName: profile.dbName)
        try store.save(profile)

        // 1. Cancel arriving during installBlobKey (after openPersistent, before runBackgroundSync)
        // must abort before invoking runBackgroundSync and close the handle cleanly.
        var bgSyncInvoked = false
        backend.installBlobKeyHook = { _ in
            runner.cancelActiveRun()
        }
        backend.backgroundSyncHandler = { _, _ in
            bgSyncInvoked = true
            return Data("{\"ok\":true,\"outcome\":\"settled\"}".utf8)
        }
        let cancelledBeforeRun = runner.runHeadlessColdStart(taskKind: .refresh)
        XCTAssertEqual(cancelledBeforeRun.outcome, .cancelled)
        XCTAssertFalse(bgSyncInvoked)
        XCTAssertEqual(backend.closedHandles, [1])
        XCTAssertGreaterThanOrEqual(backend.cancelCount(for: 1), 1)

        // 2. Sticky cancel retry keeps re-sending cancelBackgroundSync until runBackgroundSync exits.
        backend.installBlobKeyHook = nil
        let runStarted = DispatchSemaphore(value: 0)
        let releaseRun = DispatchSemaphore(value: 0)
        backend.backgroundSyncHandler = { _, _ in
            runStarted.signal()
            _ = releaseRun.wait(timeout: .now() + 5.0)
            return Data("{\"ok\":true,\"outcome\":\"cancelled\"}".utf8)
        }
        let done = expectation(description: "sticky cancel finished")
        var stickySummary: BackgroundSyncRunSummary?
        DispatchQueue.global().async {
            stickySummary = runner.runHeadlessColdStart(taskKind: .refresh)
            done.fulfill()
        }
        XCTAssertEqual(runStarted.wait(timeout: .now() + 5.0), .success)
        runner.cancelActiveRun()
        // Wait for the 25ms sticky retry loop to fire at least once more.
        let retried = backend.waitForCancelCount(for: 2, atLeast: 2, timeout: 2.0)
        releaseRun.signal()
        XCTAssertTrue(retried)
        XCTAssertGreaterThanOrEqual(backend.cancelCount(for: 2), 2)
        wait(for: [done], timeout: 5.0)
        XCTAssertEqual(stickySummary?.outcome, .cancelled)
        XCTAssertEqual(runner.currentPhase, .idle)
    }

    func testForegroundReservationBlocksHeadlessAndThrowsOnTimeout() throws {
        let (engineDir, store, backend, runner) = makeRunner(label: "reservation")
        let profile = makeTestBackgroundSyncProfile()
        try seedExistingVault(engineDir: engineDir, dbName: profile.dbName)
        try store.save(profile)

        // Holding a foreground open reservation blocks headless start even before any handle is published.
        let token = try runner.acquireForegroundReservation(timeoutSeconds: 1.0)
        XCTAssertEqual(runner.runHeadlessColdStart(taskKind: .refresh).outcome, .skipped)
        XCTAssertTrue(backend.openedPersistent.isEmpty)
        runner.releaseForegroundReservation(token)

        // Active headless run that stops promptly lets acquireForegroundReservation succeed.
        let started = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        backend.backgroundSyncHandler = { _, _ in
            started.signal()
            _ = release.wait(timeout: .now() + 2.0)
            return Data("{\"ok\":true,\"outcome\":\"cancelled\"}".utf8)
        }
        let runDone = expectation(description: "headless exited")
        DispatchQueue.global().async {
            _ = runner.runHeadlessColdStart(taskKind: .refresh)
            runDone.fulfill()
        }
        XCTAssertEqual(started.wait(timeout: .now() + 2.0), .success)

        // First test timeout failure when headless does not release in time.
        XCTAssertThrowsError(try runner.acquireForegroundReservation(timeoutSeconds: 0.05))

        // Now let headless finish and verify reservation succeeds once closed.
        release.signal()
        wait(for: [runDone], timeout: 2.0)
        let acquired = try runner.acquireForegroundReservation(timeoutSeconds: 1.0)
        runner.releaseForegroundReservation(acquired)
    }

    func testSignInRequiredClearsProfileAndEnableNativeSyncCancelsOnClose() throws {
        let (engineDir, store, backend, runner) = makeRunner(
            label: "signin-close",
            foregroundHandles: { [55] }
        )
        let profile = makeTestBackgroundSyncProfile()
        try seedExistingVault(engineDir: engineDir, dbName: profile.dbName)
        try store.save(profile)

        backend.backgroundSyncHandler = { _, _ in
            Data("{\"ok\":true,\"outcome\":\"sign_in_required\",\"invalidatedSlices\":[],\"httpRequestsCompleted\":1}".utf8)
        }
        XCTAssertEqual(runner.runHeadlessColdStart(taskKind: .refresh).outcome, .signInRequired)
        XCTAssertFalse(store.hasProfile())

        let syncDir = tempRoot.appendingPathComponent("engine-native-sync", isDirectory: true)
        let syncBackend = StubEngineBackend()
        syncBackend.enableSyncResponses = [Data("{\"ok\":true,\"epoch\":7}".utf8)]
        syncBackend.pollResponses = [
            Data("{\"closed\":false,\"epoch\":7,\"events\":[{\"type\":\"invalidateSlices\",\"sliceKeys\":[\"explorer\"]}]}".utf8),
            Data("{\"closed\":true,\"epoch\":7,\"events\":[]}".utf8)
        ]

        let pushDelivered = expectation(description: "native push event delivered")
        var receivedConnectionId: String?
        var reserveCalls = 0
        var releaseCalls = 0

        let manager = TearleadsNativeEngineManager(
            engineDir: syncDir,
            backend: syncBackend,
            onPushEvents: { connectionId, _ in
                receivedConnectionId = connectionId
                pushDelivered.fulfill()
            },
            beginExclusiveVaultAccess: {
                reserveCalls += 1
                return UInt64(reserveCalls)
            },
            endExclusiveVaultAccess: { _ in
                releaseCalls += 1
            }
        )

        func parse(_ json: String) throws -> [String: Any] {
            let data = try XCTUnwrap(json.data(using: .utf8))
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let dbKey = Data([UInt8](repeating: 0x11, count: 32)).base64EncodedString()
        let blobKey = Data([UInt8](repeating: 0x22, count: 32)).base64EncodedString()
        let openParams = "{\"dbName\":\"sync-vault\",\"cipher\":\"chacha20\",\"key\":\"\(dbKey)\",\"persistence\":\"opfs-sahpool\",\"blobKeyBase64\":\"\(blobKey)\"}"
        XCTAssertEqual(try parse(manager.handleRequest(connectionId: "sync-1", method: "open", paramsJson: openParams))["ok"] as? Bool, true)
        XCTAssertEqual(reserveCalls, 1)
        XCTAssertEqual(releaseCalls, 1)
        XCTAssertEqual(manager.activePersistentHandles(), [1])

        let enableRes = try parse(
            manager.handleRequest(
                connectionId: "sync-1",
                method: "enableNativeSync",
                paramsJson: "{\"enabled\":true,\"apiOrigin\":\"https://api.example.test\"}"
            )
        )
        XCTAssertEqual((enableRes["epoch"] as? NSNumber)?.uint64Value, 7)
        wait(for: [pushDelivered], timeout: 2.0)
        XCTAssertEqual(receivedConnectionId, "sync-1")

        _ = manager.handleRequest(connectionId: "sync-1", method: "cancelBackgroundSync", paramsJson: nil)
        let cancelsBeforeClose = syncBackend.cancelCount(for: 1)
        _ = manager.handleRequest(connectionId: "sync-1", method: "close", paramsJson: nil)
        XCTAssertEqual(syncBackend.cancelCount(for: 1), cancelsBeforeClose + 1)
        XCTAssertEqual(manager.activePersistentHandles(), [])
    }

    func testClearProfileAndCancelStopsInFlightRunAndCancellationTokenScopesPerRun() throws {
        let (engineDir, store, backend, runner) = makeRunner(label: "clear-race")
        let profile = makeTestBackgroundSyncProfile()
        try seedExistingVault(engineDir: engineDir, dbName: profile.dbName)
        try store.save(profile)

        // Pre-cancelled token aborts before opening the vault.
        let preCancelled = BackgroundSyncCancellationToken()
        preCancelled.cancel()
        XCTAssertEqual(
            runner.runHeadlessColdStart(taskKind: .refresh, token: preCancelled).outcome,
            .cancelled
        )
        XCTAssertTrue(backend.openedPersistent.isEmpty)

        // Interleaving: run enters installBlobKey with loaded profile; clearProfileAndCancel
        // deletes the profile AND cancels the in-flight run so runBackgroundSync never runs.
        var bgSyncExecuted = false
        backend.installBlobKeyHook = { _ in
            try? runner.clearProfileAndCancel()
        }
        backend.backgroundSyncHandler = { _, _ in
            bgSyncExecuted = true
            return Data("{\"ok\":true,\"outcome\":\"settled\"}".utf8)
        }
        let raced = runner.runHeadlessColdStart(taskKind: .refresh)
        XCTAssertEqual(raced.outcome, .cancelled)
        XCTAssertFalse(bgSyncExecuted)
        XCTAssertFalse(store.hasProfile())

        // Token bound to an earlier finished run MUST NOT cancel a later active run.
        backend.installBlobKeyHook = nil
        try store.save(profile)
        let firstToken = BackgroundSyncCancellationToken()
        backend.backgroundSyncHandler = { _, _ in
            Data("{\"ok\":true,\"outcome\":\"settled\"}".utf8)
        }
        XCTAssertEqual(
            runner.runHeadlessColdStart(taskKind: .refresh, token: firstToken).outcome,
            .settled
        )
        let secondStarted = DispatchSemaphore(value: 0)
        let secondRelease = DispatchSemaphore(value: 0)
        backend.backgroundSyncHandler = { _, _ in
            secondStarted.signal()
            _ = secondRelease.wait(timeout: .now() + 2.0)
            return Data("{\"ok\":true,\"outcome\":\"settled\"}".utf8)
        }
        let secondDone = expectation(description: "second run unaffected by stale token")
        var secondSummary: BackgroundSyncRunSummary?
        DispatchQueue.global().async {
            secondSummary = runner.runHeadlessColdStart(taskKind: .refresh)
            secondDone.fulfill()
        }
        XCTAssertEqual(secondStarted.wait(timeout: .now() + 2.0), .success)
        let cancelsBeforeStale = backend.cancelCount(for: 3)
        firstToken.cancel()
        XCTAssertEqual(backend.cancelCount(for: 3), cancelsBeforeStale)
        secondRelease.signal()
        wait(for: [secondDone], timeout: 2.0)
        XCTAssertEqual(secondSummary?.outcome, .settled)
    }

    func testKeylessDeletePreservesTargetWhenReservationTimesOutAndDeletesOnRetry() throws {
        let engineDir = tempRoot.appendingPathComponent("engine-del-retry", isDirectory: true)
        let backend = StubEngineBackend()
        var shouldFailReservation = false
        var reserveCount = 0
        let manager = TearleadsNativeEngineManager(
            engineDir: engineDir,
            backend: backend,
            beginExclusiveVaultAccess: {
                reserveCount += 1
                if shouldFailReservation {
                    throw TearleadsEngineStorageError.io("headless sync busy")
                }
                return UInt64(reserveCount)
            },
            endExclusiveVaultAccess: { _ in }
        )

        func parse(_ json: String) throws -> [String: Any] {
            let data = try XCTUnwrap(json.data(using: .utf8))
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let dbKey = Data([UInt8](repeating: 0x31, count: 32)).base64EncodedString()
        let blobKey = Data([UInt8](repeating: 0x41, count: 32)).base64EncodedString()
        let openParams = "{\"dbName\":\"retry-vault\",\"cipher\":\"chacha20\",\"key\":\"\(dbKey)\",\"persistence\":\"opfs-sahpool\",\"blobKeyBase64\":\"\(blobKey)\"}"
        XCTAssertEqual(try parse(manager.handleRequest(connectionId: "c1", method: "open", paramsJson: openParams))["ok"] as? Bool, true)
        let dbFile = backend.openedPersistent[0].dbFile
        let blobDir = backend.openedPersistent[0].blobDir
        XCTAssertTrue(FileManager.default.fileExists(atPath: dbFile))

        // First keyless delete fails due to reservation timeout: files and target remain intact.
        shouldFailReservation = true
        let failedDel = try parse(manager.handleRequest(connectionId: "c1", method: "delete", paramsJson: nil))
        XCTAssertEqual(failedDel["ok"] as? Bool, false)
        XCTAssertTrue(FileManager.default.fileExists(atPath: dbFile))

        // Retrying keyless delete succeeds and removes both DB file and blob directory.
        shouldFailReservation = false
        let retryDel = try parse(manager.handleRequest(connectionId: "c1", method: "delete", paramsJson: nil))
        XCTAssertEqual(retryDel["ok"] as? Bool, true)
        XCTAssertFalse(FileManager.default.fileExists(atPath: dbFile))
        XCTAssertFalse(FileManager.default.fileExists(atPath: blobDir))
    }
}
