import Foundation

/// Thread-safe native background sync runner driving `TearleadsEngineBackend`
/// for both foreground exit-grace (`mode: "drain"`) and headless OS wakeups
/// (`mode: "cold_start"`).
///
/// Enforces explicit foreground vault reservations (blocking headless opens
/// while foreground opens, deletes, wipes, or holds a vault), loads profiles
/// only after entering a cancellable run state, differentiates corrupt or
/// unreadable profiles (`.offlineOrError`) from absent profiles (`.skipped`),
/// and re-sends cancel signals until Rust exits so a cancel arriving right
/// before `begin_cold_start` or `begin_drain` can never be dropped.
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
    func runExitGraceDrain(
        budgetMs: UInt64 = 20_000,
        token: BackgroundSyncCancellationToken? = nil,
        wakeIfOffline: Bool = false,
        initialCrawl: Bool = false
    ) -> BackgroundSyncRunSummary {
        if token?.isCancelled == true {
            return .cancelled
        }
        let handles = activeForegroundHandles()
        guard let firstHandle = handles.first else {
            return .skipped
        }
        guard let runId = beginDrainRun(handle: firstHandle, token: token) else {
            return token?.isCancelled == true ? .cancelled : .skipped
        }
        defer {
            token?.unbind()
            finishRun(runId: runId)
        }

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
            var reqObj: [String: Any] = ["mode": "drain", "budgetMs": remainingMs]
            if wakeIfOffline { reqObj["wakeIfOffline"] = true }
            if initialCrawl { reqObj["initialCrawl"] = true }
            guard let reqData = try? JSONSerialization.data(withJSONObject: reqObj) else {
                finalOutcome = .offlineOrError
                break
            }
            let summary: BackgroundSyncRunSummary
            do {
                var responseData = try backend.runBackgroundSync(handle: handle, requestJson: reqData)
                defer { tearleadsZeroizeData(&responseData) }
                summary = parseBackgroundSyncRunSummary(
                    responseData: responseData,
                    signingFingerprint: nil,
                    store: store
                )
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
        budgetMs: UInt64? = nil,
        token: BackgroundSyncCancellationToken? = nil
    ) -> BackgroundSyncRunSummary {
        if token?.isCancelled == true {
            return .cancelled
        }
        let budget = budgetMs ?? taskKind.defaultBudgetMs
        if !activeForegroundHandles().isEmpty {
            return runExitGraceDrain(
                budgetMs: budget,
                token: token,
                wakeIfOffline: true,
                initialCrawl: taskKind.shouldCrawl
            )
        }
        return runHeadlessColdStart(taskKind: taskKind, budgetMs: budget, token: token)
    }

    /// Executes one headless `cold_start` background sync pass without WKWebView.
    /// Enters `.runningHeadless` BEFORE loading the sealed profile so any
    /// concurrent `clearProfile()` cancels the run rather than racing past it.
    func runHeadlessColdStart(
        taskKind: BackgroundSyncTaskKind,
        budgetMs: UInt64? = nil,
        token: BackgroundSyncCancellationToken? = nil
    ) -> BackgroundSyncRunSummary {
        if token?.isCancelled == true {
            return .cancelled
        }
        guard let runId = beginHeadlessRun(taskKind: taskKind, token: token) else {
            return token?.isCancelled == true ? .cancelled : .skipped
        }
        defer {
            token?.unbind()
            finishRun(runId: runId)
        }

        let profile: BackgroundSyncProfile
        do {
            guard let loaded = try store.load() else { return .skipped }
            profile = loaded
        } catch {
            return .error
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
        var sqliteKeyBytes: [UInt8] = []
        var blobKeyBytes: [UInt8] = []
        defer {
            tearleadsZeroizeBytes(&sqliteKeyBytes)
            tearleadsZeroizeBytes(&blobKeyBytes)
        }
        do {
            sqliteKeyBytes = try deriveNativeSqliteKey(profile.sqliteKey)
            blobKeyBytes = try deriveNativeSqliteKey(profile.blobKeyBase64)
        } catch {
            return .error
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

        guard var reqData = encodeBackgroundSyncColdStartRequest(
            profile: profile,
            taskKind: taskKind,
            budgetMs: budgetMs ?? taskKind.defaultBudgetMs
        ) else {
            return .error
        }
        defer { tearleadsZeroizeData(&reqData) }

        let summary: BackgroundSyncRunSummary
        do {
            var responseData = try backend.runBackgroundSync(handle: handle, requestJson: reqData)
            defer { tearleadsZeroizeData(&responseData) }
            summary = parseBackgroundSyncRunSummary(
                responseData: responseData,
                signingFingerprint: profile.signingFingerprint,
                store: store
            )
        } catch {
            summary = .error
        }
        markHandleStoppedRunning(runId: runId)
        return summary
    }

    func cancelActiveRun() {
        cancelMatchingRun(expectedRunId: nil)
    }

    /// Cancels only the run matching `runId` (used by per-task cancellation tokens).
    func cancelRun(runId: UInt64) {
        cancelMatchingRun(expectedRunId: runId)
    }

    /// Clears the sealed profile and guarantees any run that started before or
    /// during `store.clear()` is cancelled (preventing an idle->load->clear race
    /// from continuing with cleared credentials).
    func clearProfileAndCancel() throws {
        cancelActiveRun()
        defer { cancelActiveRun() }
        try store.clear()
    }

    private func cancelMatchingRun(expectedRunId: UInt64?) {
        let cancelTarget: (runId: UInt64, handle: UInt64)? = {
            condition.lock()
            defer { condition.unlock() }
            if let expectedRunId, !state.matches(runId: expectedRunId) {
                return nil
            }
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

    private func beginRun(
        token: BackgroundSyncCancellationToken?,
        requireNoForeground: Bool,
        makeEvent: (UInt64) -> BackgroundSyncRunnerEvent
    ) -> UInt64? {
        condition.lock()
        guard token?.isCancelled != true else {
            condition.unlock()
            return nil
        }
        if requireNoForeground, (!activeReservations.isEmpty || hasActiveForegroundConnection()) {
            condition.unlock()
            return nil
        }
        let runId = allocateRunIdUnlocked()
        let transition = transitionBackgroundSyncRunner(state: state, event: makeEvent(runId))
        state = transition.state
        condition.unlock()
        guard transition.effects.contains(.accepted) else {
            return nil
        }
        if let token, !token.bind({ [weak self] in self?.cancelRun(runId: runId) }) {
            finishRun(runId: runId)
            return nil
        }
        return runId
    }

    private func beginDrainRun(handle: UInt64, token: BackgroundSyncCancellationToken?) -> UInt64? {
        beginRun(token: token, requireNoForeground: false) { .beginDrain(runId: $0, handle: handle) }
    }

    private func beginHeadlessRun(
        taskKind: BackgroundSyncTaskKind,
        token: BackgroundSyncCancellationToken?
    ) -> UInt64? {
        beginRun(token: token, requireNoForeground: true) {
            .beginHeadless(runId: $0, taskKind: taskKind)
        }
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
        applyStoppingEvent(.handleStoppedRunning(runId: runId), runId: runId)
    }

    private func finishRun(runId: UInt64) {
        applyStoppingEvent(.runFinished(runId: runId), runId: runId)
    }

    private func applyStoppingEvent(_ event: BackgroundSyncRunnerEvent, runId: UInt64) {
        condition.lock()
        state = transitionBackgroundSyncRunner(state: state, event: event).state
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
}
