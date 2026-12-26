import Foundation

enum BackgroundSyncOutcome: String, Equatable {
    case settled
    case budgetExhausted = "budget_exhausted"
    case cancelled
    case signInRequired = "sign_in_required"
    case offlineOrError = "offline_or_error"
    case skipped
}

struct BackgroundSyncRunSummary: Equatable {
    let outcome: BackgroundSyncOutcome
    let httpRequestsCompleted: UInt64
    let invalidatedSlices: [String]
    let renewedTokenPersisted: Bool

    static let skipped = BackgroundSyncRunSummary(
        outcome: .skipped,
        httpRequestsCompleted: 0,
        invalidatedSlices: [],
        renewedTokenPersisted: false
    )
}

private func zeroizeByteArray(_ bytes: inout [UInt8]) {
    for index in bytes.indices {
        bytes[index] = 0
    }
}

private func zeroizeDataBuffer(_ data: inout Data) {
    if !data.isEmpty {
        data.resetBytes(in: 0..<data.count)
    }
}

/// Thread-safe native background sync runner driving `TearleadsEngineBackend`
/// for both foreground exit-grace (`mode: "drain"`) and headless OS wakeups
/// (`mode: "cold_start"`).
///
/// Enforces mutual exclusion against an active foreground persistent SQLite
/// connection and guarantees zeroized secret buffers, fingerprint-verified
/// renewed-token persistence, and immediate cancellation on expiration or
/// foreground return.
final class BackgroundSyncHeadlessRunner {
    private let engineDir: URL
    private let backend: TearleadsEngineBackend
    private let store: BackgroundSyncStore
    private let hasActiveForegroundConnection: () -> Bool
    private let activeForegroundHandle: () -> UInt64?
    private let condition = NSCondition()
    private var state: BackgroundSyncRunnerState = .idle
    private var nextRunId: UInt64 = 1

    init(
        engineDir: URL,
        backend: TearleadsEngineBackend,
        store: BackgroundSyncStore,
        hasActiveForegroundConnection: @escaping () -> Bool,
        activeForegroundHandle: @escaping () -> UInt64?
    ) {
        self.engineDir = engineDir
        self.backend = backend
        self.store = store
        self.hasActiveForegroundConnection = hasActiveForegroundConnection
        self.activeForegroundHandle = activeForegroundHandle
    }

    var currentPhase: BackgroundSyncPhase {
        condition.lock()
        defer { condition.unlock() }
        return state.phase
    }

    /// Drains queued sync work on an already-open foreground engine handle
    /// inside a bounded exit-grace window (`UIApplication.beginBackgroundTask`).
    func runExitGraceDrain(budgetMs: UInt64 = 20_000) -> BackgroundSyncRunSummary {
        guard let handle = activeForegroundHandle() else {
            return .skipped
        }
        guard let runId = beginRun({ .beginDrain(runId: $0, handle: handle) }) else {
            return .skipped
        }
        defer { finishRun(runId: runId) }

        let reqObj: [String: Any] = [
            "mode": "drain",
            "budgetMs": budgetMs
        ]
        guard let reqData = try? JSONSerialization.data(withJSONObject: reqObj) else {
            return BackgroundSyncRunSummary(
                outcome: .offlineOrError,
                httpRequestsCompleted: 0,
                invalidatedSlices: [],
                renewedTokenPersisted: false
            )
        }
        do {
            var responseData = try backend.runBackgroundSync(handle: handle, requestJson: reqData)
            defer { zeroizeDataBuffer(&responseData) }
            return parseRunSummary(responseData: responseData, signingFingerprint: nil)
        } catch {
            return BackgroundSyncRunSummary(
                outcome: .offlineOrError,
                httpRequestsCompleted: 0,
                invalidatedSlices: [],
                renewedTokenPersisted: false
            )
        }
    }

    /// Executes one headless `cold_start` background sync pass without WKWebView.
    /// Skips cleanly if a foreground persistent handle is active, no profile is
    /// sealed, or the target encrypted SQLite vault does not exist on disk.
    func runHeadlessColdStart(
        taskKind: BackgroundSyncTaskKind,
        budgetMs: UInt64? = nil
    ) -> BackgroundSyncRunSummary {
        if hasActiveForegroundConnection() {
            return .skipped
        }
        guard let profile = try? store.load() else {
            return .skipped
        }
        guard let runId = beginRun({ .beginHeadless(runId: $0, taskKind: taskKind) }) else {
            return .skipped
        }
        defer { finishRun(runId: runId) }

        if hasActiveForegroundConnection() {
            return .skipped
        }
        let hash = tearleadsSha256Hex(profile.dbName)
        let dbUrl = engineDir.appendingPathComponent("\(hash).sqlite3", isDirectory: false)
        let blobDirUrl = engineDir.appendingPathComponent("\(hash).blobs", isDirectory: true)
        guard FileManager.default.fileExists(atPath: dbUrl.path) else {
            return .skipped
        }

        guard var sqliteKeyBytes = try? deriveNativeSqliteKey(profile.sqliteKey),
              var blobKeyBytes = try? deriveNativeSqliteKey(profile.blobKeyBase64) else {
            return .skipped
        }
        defer {
            zeroizeByteArray(&sqliteKeyBytes)
            zeroizeByteArray(&blobKeyBytes)
        }

        let handle: UInt64
        do {
            try tearleadsEnsurePrivateDirectory(blobDirUrl)
            handle = try backend.openPersistent(
                databaseFile: dbUrl.path,
                key: sqliteKeyBytes,
                blobDirectory: blobDirUrl.path
            )
        } catch {
            return BackgroundSyncRunSummary(
                outcome: .offlineOrError,
                httpRequestsCompleted: 0,
                invalidatedSlices: [],
                renewedTokenPersisted: false
            )
        }
        defer { backend.close(handle: handle) }

        if !registerOpenedHeadlessHandle(runId: runId, handle: handle) {
            return BackgroundSyncRunSummary(
                outcome: .cancelled,
                httpRequestsCompleted: 0,
                invalidatedSlices: [],
                renewedTokenPersisted: false
            )
        }

        do {
            try installBlobKey(
                handle: handle,
                blobKeyBytes: blobKeyBytes,
                blobNamespace: profile.blobNamespace
            )
        } catch {
            return BackgroundSyncRunSummary(
                outcome: .offlineOrError,
                httpRequestsCompleted: 0,
                invalidatedSlices: [],
                renewedTokenPersisted: false
            )
        }

        let reqObj: [String: Any] = [
            "mode": "cold_start",
            "apiOrigin": profile.apiOrigin,
            "appKind": profile.appKind,
            "userId": profile.userId,
            "deviceId": profile.deviceId,
            "authToken": profile.authToken,
            "issuedAtMs": profile.issuedAtMs,
            "credentialsProtoBase64": profile.credentialsProtoBase64,
            "budgetMs": budgetMs ?? taskKind.defaultBudgetMs,
            "initialCrawl": taskKind.shouldCrawl,
            "waitForRealtimeAck": false
        ]
        guard var reqData = try? JSONSerialization.data(withJSONObject: reqObj) else {
            return BackgroundSyncRunSummary(
                outcome: .offlineOrError,
                httpRequestsCompleted: 0,
                invalidatedSlices: [],
                renewedTokenPersisted: false
            )
        }
        defer { zeroizeDataBuffer(&reqData) }

        do {
            var responseData = try backend.runBackgroundSync(handle: handle, requestJson: reqData)
            defer { zeroizeDataBuffer(&responseData) }
            return parseRunSummary(
                responseData: responseData,
                signingFingerprint: profile.signingFingerprint
            )
        } catch {
            return BackgroundSyncRunSummary(
                outcome: .offlineOrError,
                httpRequestsCompleted: 0,
                invalidatedSlices: [],
                renewedTokenPersisted: false
            )
        }
    }

    func cancelActiveRun() {
        let handlesToCancel: [UInt64] = {
            condition.lock()
            defer { condition.unlock() }
            let transition = transitionBackgroundSyncRunner(state: state, event: .requestCancel)
            state = transition.state
            return transition.effects.compactMap { effect in
                if case let .cancelHandle(handle) = effect { return handle }
                return nil
            }
        }()
        for handle in handlesToCancel {
            backend.cancelBackgroundSync(handle: handle)
        }
    }

    /// Cancels any active headless `cold_start` run and waits briefly for its
    /// SQLite handle to close before a foreground persistent open proceeds.
    @discardableResult
    func cancelAndWaitForHeadlessRun(timeoutSeconds: TimeInterval = 3.0) -> Bool {
        cancelActiveRun()
        let deadline = Date().addingTimeInterval(max(0, timeoutSeconds))
        condition.lock()
        defer { condition.unlock() }
        while state.isHeadlessActive {
            if !condition.wait(until: deadline) {
                return !state.isHeadlessActive
            }
        }
        return true
    }

    private func beginRun(
        _ makeEvent: (UInt64) -> BackgroundSyncRunnerEvent
    ) -> UInt64? {
        condition.lock()
        defer { condition.unlock() }
        let runId = nextRunId
        nextRunId &+= 1
        if nextRunId == 0 { nextRunId = 1 }
        let transition = transitionBackgroundSyncRunner(state: state, event: makeEvent(runId))
        state = transition.state
        return transition.effects.contains(.accepted) ? runId : nil
    }

    private func registerOpenedHeadlessHandle(runId: UInt64, handle: UInt64) -> Bool {
        let shouldCancel: Bool = {
            condition.lock()
            defer { condition.unlock() }
            let transition = transitionBackgroundSyncRunner(
                state: state,
                event: .headlessHandleOpened(runId: runId, handle: handle)
            )
            state = transition.state
            return transition.effects.contains(.cancelHandle(handle))
        }()
        if shouldCancel {
            backend.cancelBackgroundSync(handle: handle)
            return false
        }
        return true
    }

    private func finishRun(runId: UInt64) {
        condition.lock()
        let transition = transitionBackgroundSyncRunner(state: state, event: .runFinished(runId: runId))
        state = transition.state
        condition.broadcast()
        condition.unlock()
    }

    private func installBlobKey(
        handle: UInt64,
        blobKeyBytes: [UInt8],
        blobNamespace: String
    ) throws {
        var reqBytes = encodeInstallBlobKeyRpcRequest(
            blobKeyBytes: blobKeyBytes,
            blobNamespace: blobNamespace
        )
        defer { zeroizeByteArray(&reqBytes) }
        var reqData = Data(reqBytes)
        defer { zeroizeDataBuffer(&reqData) }
        let respData = try backend.callProto(handle: handle, requestBytes: reqData)
        try assertInstallBlobKeyRpcResponse(respData)
    }

    private func parseRunSummary(
        responseData: Data,
        signingFingerprint: String?
    ) -> BackgroundSyncRunSummary {
        guard let obj = try? JSONSerialization.jsonObject(with: responseData) as? [String: Any] else {
            return BackgroundSyncRunSummary(
                outcome: .offlineOrError,
                httpRequestsCompleted: 0,
                invalidatedSlices: [],
                renewedTokenPersisted: false
            )
        }
        let rawOutcome = (obj["outcome"] as? String) ?? "offline_or_error"
        let outcome = BackgroundSyncOutcome(rawValue: rawOutcome) ?? .offlineOrError
        let httpCompleted = (obj["httpRequestsCompleted"] as? NSNumber)?.uint64Value ?? 0
        let invalidated = (obj["invalidatedSlices"] as? [String]) ?? []

        var renewedPersisted = false
        if let fingerprint = signingFingerprint {
            if outcome == .signInRequired {
                _ = try? store.clearIfMatching(signingFingerprint: fingerprint)
            } else {
                let renewedAuth = obj["renewedAuthToken"] as? String
                let renewedTwoFactor = obj["renewedTwoFactorDeviceToken"] as? String
                if let persisted = try? store.updateRenewedTokens(
                    signingFingerprint: fingerprint,
                    authToken: renewedAuth,
                    twoFactorDeviceToken: renewedTwoFactor
                ) {
                    renewedPersisted = persisted
                }
            }
        }
        return BackgroundSyncRunSummary(
            outcome: outcome,
            httpRequestsCompleted: httpCompleted,
            invalidatedSlices: invalidated,
            renewedTokenPersisted: renewedPersisted
        )
    }
}
