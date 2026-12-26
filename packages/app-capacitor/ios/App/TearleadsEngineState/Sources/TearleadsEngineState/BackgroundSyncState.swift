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

    static let cancelled = BackgroundSyncRunSummary(
        outcome: .cancelled,
        httpRequestsCompleted: 0,
        invalidatedSlices: [],
        renewedTokenPersisted: false
    )

    static let error = BackgroundSyncRunSummary(
        outcome: .offlineOrError,
        httpRequestsCompleted: 0,
        invalidatedSlices: [],
        renewedTokenPersisted: false
    )
}

enum BackgroundSyncTaskKind: String, Equatable {
    case refresh
    case processing

    var defaultBudgetMs: UInt64 {
        switch self {
        case .refresh:
            return 22_000
        case .processing:
            return 120_000
        }
    }

    var shouldCrawl: Bool {
        self == .processing
    }
}

enum BackgroundSyncActiveMode: String, Equatable {
    case drain
    case headless
}

enum BackgroundSyncPhase: String, Equatable {
    case idle
    case draining
    case runningHeadless
    case cancelling
}

/// Closed explicit state machine governing active iOS native background sync
/// execution (foreground exit-grace `drain` vs headless `cold_start`).
enum BackgroundSyncRunnerState: Equatable {
    case idle
    case draining(runId: UInt64, activeHandle: UInt64?)
    case runningHeadless(runId: UInt64, taskKind: BackgroundSyncTaskKind, handle: UInt64?)
    case cancelling(runId: UInt64, mode: BackgroundSyncActiveMode, handle: UInt64?)

    var phase: BackgroundSyncPhase {
        switch self {
        case .idle:
            return .idle
        case .draining:
            return .draining
        case .runningHeadless:
            return .runningHeadless
        case .cancelling:
            return .cancelling
        }
    }

    var isHeadlessActive: Bool {
        switch self {
        case .runningHeadless, .cancelling(_, .headless, _):
            return true
        case .idle, .draining, .cancelling(_, .drain, _):
            return false
        }
    }

    var cancelTarget: (runId: UInt64, handle: UInt64)? {
        if case let .cancelling(runId, _, .some(handle)) = self {
            return (runId, handle)
        }
        return nil
    }

    func isCancelled(runId: UInt64) -> Bool {
        if case let .cancelling(activeId, _, _) = self {
            return activeId == runId
        }
        return false
    }
}

enum BackgroundSyncRunnerEvent: Equatable {
    case beginDrain(runId: UInt64, handle: UInt64)
    case drainHandleChanged(runId: UInt64, handle: UInt64?)
    case beginHeadless(runId: UInt64, taskKind: BackgroundSyncTaskKind)
    case headlessHandleOpened(runId: UInt64, handle: UInt64)
    case handleStoppedRunning(runId: UInt64)
    case requestCancel
    case runFinished(runId: UInt64)
}

enum BackgroundSyncRunnerEffect: Equatable {
    case accepted
    case rejectedBusy
    case cancelHandle(UInt64)
}

struct BackgroundSyncRunnerTransition: Equatable {
    let state: BackgroundSyncRunnerState
    let effects: [BackgroundSyncRunnerEffect]
}

/// Pure state transition function for `BackgroundSyncRunnerState`.
func transitionBackgroundSyncRunner(
    state: BackgroundSyncRunnerState,
    event: BackgroundSyncRunnerEvent
) -> BackgroundSyncRunnerTransition {
    switch event {
    case let .beginDrain(runId, handle):
        guard state == .idle else {
            return BackgroundSyncRunnerTransition(state: state, effects: [.rejectedBusy])
        }
        return BackgroundSyncRunnerTransition(
            state: .draining(runId: runId, activeHandle: handle),
            effects: [.accepted]
        )

    case let .drainHandleChanged(runId, handle):
        switch state {
        case let .draining(activeId, _) where activeId == runId:
            return BackgroundSyncRunnerTransition(
                state: .draining(runId: activeId, activeHandle: handle),
                effects: []
            )
        case let .cancelling(activeId, .drain, _) where activeId == runId:
            let effects: [BackgroundSyncRunnerEffect] = handle.map { [.cancelHandle($0)] } ?? []
            return BackgroundSyncRunnerTransition(
                state: .cancelling(runId: activeId, mode: .drain, handle: handle),
                effects: effects
            )
        default:
            return BackgroundSyncRunnerTransition(state: state, effects: [])
        }

    case let .beginHeadless(runId, taskKind):
        guard state == .idle else {
            return BackgroundSyncRunnerTransition(state: state, effects: [.rejectedBusy])
        }
        return BackgroundSyncRunnerTransition(
            state: .runningHeadless(runId: runId, taskKind: taskKind, handle: nil),
            effects: [.accepted]
        )

    case let .headlessHandleOpened(runId, handle):
        switch state {
        case let .runningHeadless(activeId, taskKind, _) where activeId == runId:
            return BackgroundSyncRunnerTransition(
                state: .runningHeadless(runId: activeId, taskKind: taskKind, handle: handle),
                effects: []
            )
        case let .cancelling(activeId, .headless, _) where activeId == runId:
            return BackgroundSyncRunnerTransition(
                state: .cancelling(runId: activeId, mode: .headless, handle: handle),
                effects: [.cancelHandle(handle)]
            )
        default:
            return BackgroundSyncRunnerTransition(state: state, effects: [])
        }

    case let .handleStoppedRunning(runId):
        switch state {
        case let .draining(activeId, _) where activeId == runId:
            return BackgroundSyncRunnerTransition(
                state: .draining(runId: activeId, activeHandle: nil),
                effects: []
            )
        case let .runningHeadless(activeId, taskKind, _) where activeId == runId:
            return BackgroundSyncRunnerTransition(
                state: .runningHeadless(runId: activeId, taskKind: taskKind, handle: nil),
                effects: []
            )
        case let .cancelling(activeId, mode, _) where activeId == runId:
            return BackgroundSyncRunnerTransition(
                state: .cancelling(runId: activeId, mode: mode, handle: nil),
                effects: []
            )
        default:
            return BackgroundSyncRunnerTransition(state: state, effects: [])
        }

    case .requestCancel:
        switch state {
        case .idle:
            return BackgroundSyncRunnerTransition(state: .idle, effects: [])
        case let .draining(runId, handle):
            let effects: [BackgroundSyncRunnerEffect] = handle.map { [.cancelHandle($0)] } ?? []
            return BackgroundSyncRunnerTransition(
                state: .cancelling(runId: runId, mode: .drain, handle: handle),
                effects: effects
            )
        case let .runningHeadless(runId, _, handle):
            let effects: [BackgroundSyncRunnerEffect] = handle.map { [.cancelHandle($0)] } ?? []
            return BackgroundSyncRunnerTransition(
                state: .cancelling(runId: runId, mode: .headless, handle: handle),
                effects: effects
            )
        case let .cancelling(_, _, handle):
            let effects: [BackgroundSyncRunnerEffect] = handle.map { [.cancelHandle($0)] } ?? []
            return BackgroundSyncRunnerTransition(state: state, effects: effects)
        }

    case let .runFinished(runId):
        switch state {
        case let .draining(activeId, _) where activeId == runId,
             let .runningHeadless(activeId, _, _) where activeId == runId,
             let .cancelling(activeId, _, _) where activeId == runId:
            return BackgroundSyncRunnerTransition(state: .idle, effects: [])
        default:
            return BackgroundSyncRunnerTransition(state: state, effects: [])
        }
    }
}

struct BackgroundSyncSchedulePlan: Equatable {
    let scheduleRefreshAfterSeconds: TimeInterval?
    let scheduleProcessingAfterSeconds: TimeInterval?
    let cancelAllScheduledTasks: Bool
}

/// Pure scheduling policy: never schedules OS background work unless a sealed
/// profile is present on disk (disabled by default & cleared on PIN lock).
func resolveBackgroundSyncSchedulePlan(hasSealedProfile: Bool) -> BackgroundSyncSchedulePlan {
    guard hasSealedProfile else {
        return BackgroundSyncSchedulePlan(
            scheduleRefreshAfterSeconds: nil,
            scheduleProcessingAfterSeconds: nil,
            cancelAllScheduledTasks: true
        )
    }
    return BackgroundSyncSchedulePlan(
        scheduleRefreshAfterSeconds: 15 * 60,
        scheduleProcessingAfterSeconds: 60 * 60,
        cancelAllScheduledTasks: false
    )
}
