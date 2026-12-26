import Foundation

/// Thread-safe native background sync runner driving `TearleadsEngineBackend`
/// for both foreground exit-grace (`mode: "drain"`) and headless OS wakeups
/// (`mode: "cold_start"`).
///
/// Enforces explicit foreground vault reservations (blocking headless opens
/// while foreground opens, deletes, wipes, or holds a vault), loads profiles
/// only after entering a cancellable run state, and re-sends cancel signals
/// until Rust exits so a cancel arriving right before `begin_cold_start` or
/// `begin_drain` can never be dropped.
final class BackgroundSyncHeadlessRunner {
    private static let cancelRetryIntervalSeconds: TimeInterval = 0.025

    private let engineDir: URL
    private let backend: TearleadsEngineBackend
    private let store: BackgroundSyncStore
    private let hasActiveForegroundConnection: () -> Bool
    private let activeForegroundHandles: () -> [UInt64]
    private let condition = NSCondition()
    private var state: BackgroundSyncRunnerState = .idle
    private var nextRunId: UInt64 = 1
    private var nextReservationToken: UInt64 = 1
    private var activeReservations: Set<UInt64> = []
    private var cancelLoopActiveRunId: UInt64?

    init(
        engineDir: URL,
        backend: TearleadsEngineBackend,
        store: BackgroundSyncStore,
        hasActiveForegroundConnection: @escaping () -> Bool,
        activeForegroundHandles: @escaping () -> [UInt64]
    ) {
        self.engineDir = engineDir
        self.backend = backend
        self.store = store
        self.hasActiveForegroundConnection = hasActiveForegroundConnection
        self.activeForegroundHandles = activeForegroundHandles
    }

    var currentPhase: BackgroundSyncPhase {
        condition.lock()
        defer { condition.unlock() }
        return state.phase
    }

    /// Reserves exclusive foreground vault access (for open, delete, or wipe):
    /// blocks any new headless run immediately, cancels any active headless run,
    /// and waits up to `timeoutSeconds` for its SQLite handle to close. Throws
    /// a retryable storage error if headless sync does not stop in time.
    func acquireForegroundReservation(timeoutSeconds: TimeInterval = 3.0) throws -> UInt64 {
        let token: UInt64 = {
            condition.lock()
            defer { condition.unlock() }
            let id = nextReservationToken
            nextReservationToken &+= 1
            if nextReservationToken == 0 { nextReservationToken = 1 }
            activeReservations.insert(id)
            return id
        }()

        do {
            try cancelAndWaitForHeadlessRun(timeoutSeconds: timeoutSeconds)
            return token
        } catch {
            releaseForegroundReservation(token)
            throw error
        }
    }

    func releaseForegroundReservation(_ token: UInt64) {
        condition.lock()
        activeReservations.remove(token)
        condition.broadcast()
        condition.unlock()
    }

    /// Drains queued sync work across all currently open foreground persistent
    /// engine handles inside a bounded exit-grace window.
    func runExitGraceDrain(budgetMs: UInt64 = 20_000) -> BackgroundSyncRunSummary {
        let handles = activeForegroundHandles()
        guard let firstHandle = handles.first else {
            return .skipped
        }
        guard let runId = beginDrainRun(handle: firstHandle) else {
            return .skipped
        }
        defer { finishRun(runId: runId) }

        let deadline = Date().addingTimeInterval(Double(budgetMs) / 1000.0)
        var totalHttp: UInt64 = 0
        var allInvalidated: Set<String> = []
        var finalOutcome: BackgroundSyncOutcome = .settled

        for handle in handles {
            if isCancelled(runId: runId) {
                return BackgroundSyncRunSummary(
                    outcome: .cancelled,
                    httpRequestsCompleted: totalHttp,
                    invalidatedSlices: allInvalidated.sorted(),
                    renewedTokenPersisted: false
                )
            }
            let remainingMs = UInt64(max(500.0, deadline.timeIntervalSinceNow * 1000.0))
            if deadline.timeIntervalSinceNow <= 0 {
                finalOutcome = .budgetExhausted
                break
            }
            setDrainHandle(runId: runId, handle: handle)
            let reqObj: [String: Any] = ["mode": "drain", "budgetMs": remainingMs]
            guard let reqData = try? JSONSerialization.data(withJSONObject: reqObj) else {
                finalOutcome = .offlineOrError
                break
            }
            let summary: BackgroundSyncRunSummary
            do {
                var responseData = try backend.runBackgroundSync(handle: handle, requestJson: reqData)
                defer { tearleadsZeroizeData(&responseData) }
                summary = parseRunSummary(responseData: responseData, signingFingerprint: nil)
            } catch {
                summary = .error
            }
            markHandleStoppedRunning(runId: runId)
            totalHttp &+= summary.httpRequestsCompleted
            allInvalidated.formUnion(summary.invalidatedSlices)
            if summary.outcome != .settled {
                finalOutcome = summary.outcome
                if summary.outcome == .cancelled || summary.outcome == .budgetExhausted {
                    break
                }
            }
        }
        return BackgroundSyncRunSummary(
            outcome: finalOutcome,
            httpRequestsCompleted: totalHttp,
            invalidatedSlices: allInvalidated.sorted(),
            renewedTokenPersisted: false
        )
    }

    /// Runs one scheduled OS background sync wakeup. If the suspended app still
    /// holds a foreground persistent vault open, drains those handles directly;
    /// otherwise opens the vault headlessly and runs `cold_start`.
    func runScheduledSync(
        taskKind: BackgroundSyncTaskKind,
        budgetMs: UInt64? = nil
    ) -> BackgroundSyncRunSummary {
        let budget = budgetMs ?? taskKind.defaultBudgetMs
        if !activeForegroundHandles().isEmpty {
            return runExitGraceDrain(budgetMs: budget)
        }
        return runHeadlessColdStart(taskKind: taskKind, budgetMs: budget)
    }

    /// Executes one headless `cold_start` background sync pass without WKWebView.
    /// Enters `.runningHeadless` BEFORE loading the sealed profile so any
    /// concurrent `clearProfile()` cancels the run rather than racing past it.
    func runHeadlessColdStart(
        taskKind: BackgroundSyncTaskKind,
        budgetMs: UInt64? = nil
    ) -> BackgroundSyncRunSummary {
        guard let runId = beginHeadlessRun(taskKind: taskKind) else {
            return .skipped
        }
        defer { finishRun(runId: runId) }

        guard let profile = try? store.load() else {
            return .skipped
        }
        if isCancelled(runId: runId) {
            return .cancelled
        }
        if hasActiveForegroundConnection() || hasActiveReservation() {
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
            tearleadsZeroizeBytes(&sqliteKeyBytes)
            tearleadsZeroizeBytes(&blobKeyBytes)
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
            return .error
        }
        defer { backend.close(handle: handle) }

        guard registerOpenedHeadlessHandle(runId: runId, handle: handle) else {
            return .cancelled
        }

        do {
            try tearleadsInstallEngineBlobKey(
                backend: backend,
                handle: handle,
                blobKeyBytes: blobKeyBytes,
                blobNamespace: profile.blobNamespace
            )
        } catch {
            return .error
        }

        if isCancelled(runId: runId) {
            return .cancelled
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
            return .error
        }
        defer { tearleadsZeroizeData(&reqData) }

        let summary: BackgroundSyncRunSummary
        do {
            var responseData = try backend.runBackgroundSync(handle: handle, requestJson: reqData)
            defer { tearleadsZeroizeData(&responseData) }
            summary = parseRunSummary(
                responseData: responseData,
                signingFingerprint: profile.signingFingerprint
            )
        } catch {
            summary = .error
        }
        markHandleStoppedRunning(runId: runId)
        return summary
    }

    func cancelActiveRun() {
        let cancelTarget: (runId: UInt64, handle: UInt64)? = {
            condition.lock()
            defer { condition.unlock() }
            let transition = transitionBackgroundSyncRunner(state: state, event: .requestCancel)
            state = transition.state
            return state.cancelTarget
        }()
        if let target = cancelTarget {
            dispatchStickyCancel(runId: target.runId, handle: target.handle)
        }
    }

    /// Cancels any active headless `cold_start` run and waits for its SQLite
    /// handle to close. Throws a retryable error on timeout.
    func cancelAndWaitForHeadlessRun(timeoutSeconds: TimeInterval = 3.0) throws {
        cancelActiveRun()
        let deadline = Date().addingTimeInterval(max(0, timeoutSeconds))
        condition.lock()
        defer { condition.unlock() }
        while state.isHeadlessActive {
            if !condition.wait(until: deadline) {
                if state.isHeadlessActive {
                    throw TearleadsEngineStorageError.io(
                        "Background sync did not stop within timeout; retry shortly."
                    )
                }
            }
        }
    }

    private func hasActiveReservation() -> Bool {
        condition.lock()
        defer { condition.unlock() }
        return !activeReservations.isEmpty
    }

    private func isCancelled(runId: UInt64) -> Bool {
        condition.lock()
        defer { condition.unlock() }
        return state.isCancelled(runId: runId)
    }

    private func beginDrainRun(handle: UInt64) -> UInt64? {
        condition.lock()
        defer { condition.unlock() }
        let runId = allocateRunIdUnlocked()
        let transition = transitionBackgroundSyncRunner(
            state: state,
            event: .beginDrain(runId: runId, handle: handle)
        )
        state = transition.state
        return transition.effects.contains(.accepted) ? runId : nil
    }

    private func beginHeadlessRun(taskKind: BackgroundSyncTaskKind) -> UInt64? {
        condition.lock()
        defer { condition.unlock() }
        guard activeReservations.isEmpty, !hasActiveForegroundConnection() else {
            return nil
        }
        let runId = allocateRunIdUnlocked()
        let transition = transitionBackgroundSyncRunner(
            state: state,
            event: .beginHeadless(runId: runId, taskKind: taskKind)
        )
        state = transition.state
        return transition.effects.contains(.accepted) ? runId : nil
    }

    private func allocateRunIdUnlocked() -> UInt64 {
        let runId = nextRunId
        nextRunId &+= 1
        if nextRunId == 0 { nextRunId = 1 }
        return runId
    }

    private func setDrainHandle(runId: UInt64, handle: UInt64) {
        let cancelTarget: (runId: UInt64, handle: UInt64)? = {
            condition.lock()
            defer { condition.unlock() }
            let transition = transitionBackgroundSyncRunner(
                state: state,
                event: .drainHandleChanged(runId: runId, handle: handle)
            )
            state = transition.state
            return transition.effects.contains(.cancelHandle(handle)) ? (runId, handle) : nil
        }()
        if let target = cancelTarget {
            dispatchStickyCancel(runId: target.runId, handle: target.handle)
        }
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
            markHandleStoppedRunning(runId: runId)
            return false
        }
        return true
    }

    private func markHandleStoppedRunning(runId: UInt64) {
        condition.lock()
        let transition = transitionBackgroundSyncRunner(
            state: state,
            event: .handleStoppedRunning(runId: runId)
        )
        state = transition.state
        if cancelLoopActiveRunId == runId {
            cancelLoopActiveRunId = nil
        }
        condition.broadcast()
        condition.unlock()
    }

    private func finishRun(runId: UInt64) {
        condition.lock()
        let transition = transitionBackgroundSyncRunner(state: state, event: .runFinished(runId: runId))
        state = transition.state
        if cancelLoopActiveRunId == runId {
            cancelLoopActiveRunId = nil
        }
        condition.broadcast()
        condition.unlock()
    }

    /// Sends `cancelBackgroundSync(handle)` immediately and keeps re-sending
    /// every 25ms until `markHandleStoppedRunning` or `finishRun` fires so a
    /// cancel arriving in the gap before Rust's `begin_cold_start`/`begin_drain`
    /// is never dropped.
    private func dispatchStickyCancel(runId: UInt64, handle: UInt64) {
        backend.cancelBackgroundSync(handle: handle)
        let shouldSpawnLoop: Bool = {
            condition.lock()
            defer { condition.unlock() }
            guard state.cancelTarget?.runId == runId,
                  state.cancelTarget?.handle == handle,
                  cancelLoopActiveRunId != runId else {
                return false
            }
            cancelLoopActiveRunId = runId
            return true
        }()
        guard shouldSpawnLoop else { return }

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            while true {
                let targetHandle: UInt64? = {
                    self.condition.lock()
                    defer { self.condition.unlock() }
                    let until = Date().addingTimeInterval(Self.cancelRetryIntervalSeconds)
                    _ = self.condition.wait(until: until)
                    guard let target = self.state.cancelTarget,
                          target.runId == runId else {
                        if self.cancelLoopActiveRunId == runId {
                            self.cancelLoopActiveRunId = nil
                        }
                        return nil
                    }
                    return target.handle
                }()
                guard let currentHandle = targetHandle else { break }
                self.backend.cancelBackgroundSync(handle: currentHandle)
            }
        }
    }

    private func parseRunSummary(
        responseData: Data,
        signingFingerprint: String?
    ) -> BackgroundSyncRunSummary {
        guard let obj = try? JSONSerialization.jsonObject(with: responseData) as? [String: Any] else {
            return .error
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
                if let persisted = try? store.updateRenewedAuthToken(
                    signingFingerprint: fingerprint,
                    authToken: renewedAuth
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
