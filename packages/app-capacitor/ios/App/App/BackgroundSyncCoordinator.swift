import BackgroundTasks
import Foundation
import os
import UIKit

/// Coordinates iOS `BGTaskScheduler` (`BGAppRefreshTask` + `BGProcessingTask`),
/// app-backgrounding exit grace (`UIApplication.beginBackgroundTask`), sealed
/// profile storage, and headless `libtearleads_native` background sync.
///
/// Safe to initialize on cold background launch before WKWebView or Capacitor
/// plugins load.
final class BackgroundSyncCoordinator {
    static let shared = BackgroundSyncCoordinator()
    private static let logger = Logger(
        subsystem: Bundle.main.bundleIdentifier ?? "com.tearleads.app",
        category: "BackgroundSync"
    )

    let refreshTaskIdentifier: String
    let processingTaskIdentifier: String

    private let store: BackgroundSyncStore
    private let runner: BackgroundSyncHeadlessRunner?
    // Non-blocking queue for BGTaskScheduler launch callbacks so expiration
    // handlers are always installed immediately even while `workQueue` is busy.
    private let callbackQueue = DispatchQueue(
        label: "com.tearleads.app.background-sync-cb",
        qos: .utility
    )
    private let workQueue = DispatchQueue(
        label: "com.tearleads.app.background-sync",
        qos: .utility
    )
    private let stateLock = NSLock()
    private let scheduleLock = NSLock()
    private var scheduleGeneration: UInt64 = 0
    private var pendingWriteCount = 0
    private var registered = false
    private var lastScheduleError: String?
    private var nextProviderToken: UInt64 = 1
    private var currentProviderToken: UInt64 = 0
    private var hasForegroundConnectionProvider: (() -> Bool)?
    private var activeForegroundHandlesProvider: (() -> [UInt64])?
    private var notificationTokens: [NSObjectProtocol] = []

    private init() {
        let bundleId = Bundle.main.bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines)
        let baseId = (bundleId?.isEmpty == false) ? bundleId! : "com.tearleads.app"
        self.refreshTaskIdentifier = "\(baseId).bg-sync.refresh"
        self.processingTaskIdentifier = "\(baseId).bg-sync.processing"

        let baseDir = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first ?? FileManager.default.temporaryDirectory
        let rootDir = baseDir.appendingPathComponent("tearleads", isDirectory: true)
        let engineDir = rootDir.appendingPathComponent("engine", isDirectory: true)
        let bgSyncDir = rootDir.appendingPathComponent("bg-sync", isDirectory: true)
        let keystore = TearleadsNativeKeystore()
        let store = BackgroundSyncStore(bgSyncDir: bgSyncDir, keystore: keystore)
        self.store = store

        if let backend = TearleadsNativeDynamicEngineBackend.resolve() {
            weak var coordinatorRef: BackgroundSyncCoordinator?
            self.runner = BackgroundSyncHeadlessRunner(
                engineDir: engineDir,
                backend: backend,
                store: store,
                hasActiveForegroundConnection: {
                    coordinatorRef?.hasForegroundConnection() ?? false
                },
                activeForegroundHandles: {
                    coordinatorRef?.activeForegroundHandles() ?? []
                }
            )
            coordinatorRef = self
        } else {
            self.runner = nil
        }
    }

    func registerBackgroundTasks() {
        let shouldRegister: Bool = {
            stateLock.lock()
            defer { stateLock.unlock() }
            if registered { return false }
            registered = true
            return true
        }()
        guard shouldRegister else { return }

        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: refreshTaskIdentifier,
            using: callbackQueue
        ) { [weak self] task in
            self?.handleScheduledTask(task, kind: .refresh)
        }
        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: processingTaskIdentifier,
            using: callbackQueue
        ) { [weak self] task in
            self?.handleScheduledTask(task, kind: .processing)
        }
        installLifecycleObservers()
    }

    @discardableResult
    func attachEngineProvider(
        hasOpenPersistentConnection: @escaping () -> Bool,
        activePersistentHandles: @escaping () -> [UInt64]
    ) -> UInt64 {
        stateLock.lock()
        defer { stateLock.unlock() }
        let token = nextProviderToken
        nextProviderToken &+= 1
        if nextProviderToken == 0 { nextProviderToken = 1 }
        currentProviderToken = token
        hasForegroundConnectionProvider = hasOpenPersistentConnection
        activeForegroundHandlesProvider = activePersistentHandles
        return token
    }

    func detachEngineProvider(token: UInt64) {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard currentProviderToken == token else { return }
        currentProviderToken = 0
        hasForegroundConnectionProvider = nil
        activeForegroundHandlesProvider = nil
    }

    func acquireForegroundReservation() throws -> UInt64 {
        guard let runner else { return 0 }
        return try runner.acquireForegroundReservation(timeoutSeconds: 3.0)
    }

    func releaseForegroundReservation(_ token: UInt64) {
        guard token != 0 else { return }
        runner?.releaseForegroundReservation(token)
    }

    func publishProfile(profileJson: String) throws {
        guard var data = profileJson.data(using: .utf8), !data.isEmpty else {
            throw TearleadsEngineStorageError.validation(
                "Background sync profile JSON must be non-empty UTF-8."
            )
        }
        defer { data.resetBytes(in: 0..<data.count) }
        let profile: BackgroundSyncProfile
        do {
            profile = try JSONDecoder().decode(BackgroundSyncProfile.self, from: data)
        } catch {
            throw TearleadsEngineStorageError.validation(
                "Background sync profile JSON is malformed."
            )
        }
        try store.save(profile)
        ensureTasksScheduled(forceKind: nil)
    }

    func clearProfile() throws {
        cancelScheduledTasksAndBumpGeneration()
        stateLock.lock()
        pendingWriteCount = 0
        lastScheduleError = nil
        stateLock.unlock()
        if let runner {
            try runner.clearProfileAndCancel()
        } else {
            try store.clear()
        }
    }

    func clearForStorageWipe() throws {
        cancelScheduledTasksAndBumpGeneration()
        try runner?.cancelAndWaitForHeadlessRun(timeoutSeconds: 3.0)
        stateLock.lock()
        pendingWriteCount = 0
        lastScheduleError = nil
        stateLock.unlock()
        try store.wipeAll()
    }

    func setPendingWriteCount(_ count: Int) {
        stateLock.lock()
        pendingWriteCount = max(0, count)
        stateLock.unlock()
    }

    func statusPayload() -> [String: Any] {
        stateLock.lock()
        let pending = pendingWriteCount
        let scheduleError = lastScheduleError
        stateLock.unlock()
        var payload: [String: Any] = [
            "hasProfile": store.hasProfile(),
            "pendingWriteCount": pending,
            "phase": (runner?.currentPhase ?? .idle).rawValue
        ]
        if let scheduleError {
            payload["lastScheduleError"] = scheduleError
        }
        return payload
    }

    private func hasForegroundConnection() -> Bool {
        stateLock.lock()
        let provider = hasForegroundConnectionProvider
        stateLock.unlock()
        return provider?() ?? false
    }

    private func activeForegroundHandles() -> [UInt64] {
        stateLock.lock()
        let provider = activeForegroundHandlesProvider
        stateLock.unlock()
        return provider?() ?? []
    }

    private func installLifecycleObservers() {
        let center = NotificationCenter.default
        let bgToken = center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.handleDidEnterBackground()
        }
        let fgToken = center.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.runner?.cancelActiveRun()
        }
        stateLock.lock()
        notificationTokens.append(contentsOf: [bgToken, fgToken])
        stateLock.unlock()
    }

    private func handleDidEnterBackground() {
        let hasProfile = store.hasProfile()
        ensureTasksScheduled(forceKind: nil)

        stateLock.lock()
        let pending = pendingWriteCount
        stateLock.unlock()

        guard let runner,
              hasProfile || pending > 0,
              !activeForegroundHandles().isEmpty else {
            return
        }

        let endLock = NSLock()
        var taskId: UIBackgroundTaskIdentifier = .invalid
        let finishTask: () -> Void = {
            endLock.lock()
            let current = taskId
            taskId = .invalid
            endLock.unlock()
            if current != .invalid {
                DispatchQueue.main.async {
                    UIApplication.shared.endBackgroundTask(current)
                }
            }
        }

        let cancelToken = BackgroundSyncCancellationToken()
        let started = UIApplication.shared.beginBackgroundTask(
            withName: "TearleadsBackgroundDrain"
        ) {
            cancelToken.cancel()
            finishTask()
        }
        guard started != .invalid else {
            return
        }
        endLock.lock()
        taskId = started
        endLock.unlock()

        workQueue.async {
            _ = runner.runExitGraceDrain(budgetMs: 20_000, token: cancelToken)
            finishTask()
        }
    }

    private func handleScheduledTask(_ task: BGTask, kind: BackgroundSyncTaskKind) {
        let completionLock = NSLock()
        var completed = false
        let completeOnce: (Bool) -> Void = { success in
            completionLock.lock()
            if completed {
                completionLock.unlock()
                return
            }
            completed = true
            completionLock.unlock()
            task.setTaskCompleted(success: success)
        }

        // Install expirationHandler immediately on the non-blocking callbackQueue
        // with a per-task token so expiring tasks cancel only their own work,
        // even if queued behind another run on workQueue.
        let cancelToken = BackgroundSyncCancellationToken()
        task.expirationHandler = {
            cancelToken.cancel()
            completeOnce(false)
        }

        // Schedule the next wakeup up front so an expiration handler calling
        // setTaskCompleted never lets iOS suspend the app before rescheduling.
        ensureTasksScheduled(forceKind: kind)

        guard let runner else {
            completeOnce(false)
            return
        }

        workQueue.async { [weak self] in
            guard let self else {
                completeOnce(false)
                return
            }
            let summary = runner.runScheduledSync(taskKind: kind, token: cancelToken)
            self.cancelScheduledTasksIfProfileCleared()
            let succeeded = summary.outcome == .settled || summary.outcome == .skipped
            completeOnce(succeeded)
        }
    }

    /// Submits missing `BGTaskScheduler` requests without replacing already
    /// pending requests for other task kinds, guarded by `scheduleGeneration`
    /// under `scheduleLock` so a stale callback can never resubmit after clear.
    private func ensureTasksScheduled(forceKind: BackgroundSyncTaskKind?) {
        let expectedGen: UInt64 = {
            scheduleLock.lock()
            defer { scheduleLock.unlock() }
            scheduleGeneration &+= 1
            return scheduleGeneration
        }()
        guard store.hasProfile() else {
            cancelScheduledTasksAndBumpGeneration()
            return
        }
        BGTaskScheduler.shared.getPendingTaskRequests { [weak self] pending in
            guard let self else { return }
            self.scheduleLock.lock()
            defer { self.scheduleLock.unlock() }
            guard self.scheduleGeneration == expectedGen else { return }
            let plan = resolveBackgroundSyncSchedulePlan(hasSealedProfile: self.store.hasProfile())
            if plan.cancelAllScheduledTasks {
                self.cancelScheduledTasksUnlocked()
                return
            }
            let pendingIds = Set(pending.map(\.identifier))
            var errors: [String] = []
            if let refreshDelay = plan.scheduleRefreshAfterSeconds,
               forceKind == .refresh || !pendingIds.contains(self.refreshTaskIdentifier) {
                let request = BGAppRefreshTaskRequest(identifier: self.refreshTaskIdentifier)
                request.earliestBeginDate = Date(timeIntervalSinceNow: refreshDelay)
                if let err = self.submitTaskRequest(request) {
                    errors.append(err)
                }
            }
            if let processingDelay = plan.scheduleProcessingAfterSeconds,
               forceKind == .processing || !pendingIds.contains(self.processingTaskIdentifier) {
                let request = BGProcessingTaskRequest(identifier: self.processingTaskIdentifier)
                request.requiresNetworkConnectivity = true
                request.requiresExternalPower = false
                request.earliestBeginDate = Date(timeIntervalSinceNow: processingDelay)
                if let err = self.submitTaskRequest(request) {
                    errors.append(err)
                }
            }
            self.stateLock.lock()
            self.lastScheduleError = errors.isEmpty ? nil : errors.joined(separator: "; ")
            self.stateLock.unlock()
        }
    }

    private func submitTaskRequest(_ request: BGTaskRequest) -> String? {
        do {
            try BGTaskScheduler.shared.submit(request)
            return nil
        } catch {
            let detail = "\(request.identifier): \(error.localizedDescription)"
            Self.logger.error("BGTaskScheduler submit failed: \(detail, privacy: .public)")
            return detail
        }
    }

    private func cancelScheduledTasksIfProfileCleared() {
        scheduleLock.lock()
        defer { scheduleLock.unlock() }
        if !store.hasProfile() {
            scheduleGeneration &+= 1
            cancelScheduledTasksUnlocked()
        }
    }

    private func cancelScheduledTasksAndBumpGeneration() {
        scheduleLock.lock()
        scheduleGeneration &+= 1
        cancelScheduledTasksUnlocked()
        scheduleLock.unlock()
    }

    private func cancelScheduledTasksUnlocked() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: refreshTaskIdentifier)
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: processingTaskIdentifier)
    }
}
