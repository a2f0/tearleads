import BackgroundTasks
import Foundation
import UIKit

/// Coordinates iOS `BGTaskScheduler` (`BGAppRefreshTask` + `BGProcessingTask`),
/// app-backgrounding exit grace (`UIApplication.beginBackgroundTask`), sealed
/// profile storage, and headless `libtearleads_native` background sync.
///
/// Safe to initialize on cold background launch before WKWebView or Capacitor
/// plugins load.
final class BackgroundSyncCoordinator {
    static let shared = BackgroundSyncCoordinator()

    let refreshTaskIdentifier: String
    let processingTaskIdentifier: String

    private let store: BackgroundSyncStore
    private let runner: BackgroundSyncHeadlessRunner?
    private let workQueue = DispatchQueue(
        label: "com.tearleads.app.background-sync",
        qos: .utility
    )
    private let stateLock = NSLock()
    private var pendingWriteCount = 0
    private var registered = false
    private var hasForegroundConnectionProvider: (() -> Bool)?
    private var activeForegroundHandleProvider: (() -> UInt64?)?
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
                activeForegroundHandle: {
                    coordinatorRef?.activeForegroundHandle()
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
            using: workQueue
        ) { [weak self] task in
            self?.handleScheduledTask(task, kind: .refresh)
        }
        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: processingTaskIdentifier,
            using: workQueue
        ) { [weak self] task in
            self?.handleScheduledTask(task, kind: .processing)
        }
        installLifecycleObservers()
    }

    func attachEngineProvider(
        hasOpenPersistentConnection: @escaping () -> Bool,
        activePersistentHandle: @escaping () -> UInt64?
    ) {
        stateLock.lock()
        hasForegroundConnectionProvider = hasOpenPersistentConnection
        activeForegroundHandleProvider = activePersistentHandle
        stateLock.unlock()
    }

    func detachEngineProvider() {
        stateLock.lock()
        hasForegroundConnectionProvider = nil
        activeForegroundHandleProvider = nil
        stateLock.unlock()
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
        applySchedulePlan()
    }

    func clearProfile() throws {
        runner?.cancelActiveRun()
        cancelScheduledTasks()
        stateLock.lock()
        pendingWriteCount = 0
        stateLock.unlock()
        try store.clear()
    }

    func clearForStorageWipe() throws {
        _ = runner?.cancelAndWaitForHeadlessRun(timeoutSeconds: 3.0)
        cancelScheduledTasks()
        stateLock.lock()
        pendingWriteCount = 0
        stateLock.unlock()
        try store.wipeAll()
    }

    func setPendingWriteCount(_ count: Int) {
        stateLock.lock()
        pendingWriteCount = max(0, count)
        stateLock.unlock()
    }

    func cancelAndWaitForHeadlessRun() {
        _ = runner?.cancelAndWaitForHeadlessRun(timeoutSeconds: 3.0)
    }

    func statusPayload() -> [String: Any] {
        stateLock.lock()
        let pending = pendingWriteCount
        stateLock.unlock()
        return [
            "hasProfile": store.hasProfile(),
            "pendingWriteCount": pending,
            "phase": (runner?.currentPhase ?? .idle).rawValue
        ]
    }

    private func hasForegroundConnection() -> Bool {
        stateLock.lock()
        let provider = hasForegroundConnectionProvider
        stateLock.unlock()
        return provider?() ?? false
    }

    private func activeForegroundHandle() -> UInt64? {
        stateLock.lock()
        let provider = activeForegroundHandleProvider
        stateLock.unlock()
        return provider?()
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
        applySchedulePlan()

        stateLock.lock()
        let pending = pendingWriteCount
        stateLock.unlock()

        guard let runner,
              hasProfile || pending > 0,
              activeForegroundHandle() != nil else {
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

        let started = UIApplication.shared.beginBackgroundTask(
            withName: "TearleadsBackgroundDrain"
        ) {
            runner.cancelActiveRun()
            finishTask()
        }
        guard started != .invalid else {
            return
        }
        endLock.lock()
        taskId = started
        endLock.unlock()

        workQueue.async {
            _ = runner.runExitGraceDrain(budgetMs: 20_000)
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

        guard let runner else {
            completeOnce(false)
            return
        }

        task.expirationHandler = {
            runner.cancelActiveRun()
            completeOnce(false)
        }

        let summary = runner.runHeadlessColdStart(taskKind: kind)
        applySchedulePlan()
        let succeeded = summary.outcome == .settled || summary.outcome == .skipped
        completeOnce(succeeded)
    }

    private func applySchedulePlan() {
        let plan = resolveBackgroundSyncSchedulePlan(hasSealedProfile: store.hasProfile())
        if plan.cancelAllScheduledTasks {
            cancelScheduledTasks()
            return
        }
        if let refreshDelay = plan.scheduleRefreshAfterSeconds {
            let request = BGAppRefreshTaskRequest(identifier: refreshTaskIdentifier)
            request.earliestBeginDate = Date(timeIntervalSinceNow: refreshDelay)
            try? BGTaskScheduler.shared.submit(request)
        }
        if let processingDelay = plan.scheduleProcessingAfterSeconds {
            let request = BGProcessingTaskRequest(identifier: processingTaskIdentifier)
            request.requiresNetworkConnectivity = true
            request.requiresExternalPower = false
            request.earliestBeginDate = Date(timeIntervalSinceNow: processingDelay)
            try? BGTaskScheduler.shared.submit(request)
        }
    }

    private func cancelScheduledTasks() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: refreshTaskIdentifier)
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: processingTaskIdentifier)
    }
}
