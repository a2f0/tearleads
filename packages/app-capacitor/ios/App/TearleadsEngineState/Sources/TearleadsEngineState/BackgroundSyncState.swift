import Foundation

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
    case draining(runId: UInt64, handle: UInt64)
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
}

enum BackgroundSyncRunnerEvent: Equatable {
    case beginDrain(runId: UInt64, handle: UInt64)
    case beginHeadless(runId: UInt64, taskKind: BackgroundSyncTaskKind)
    case headlessHandleOpened(runId: UInt64, handle: UInt64)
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
            state: .draining(runId: runId, handle: handle),
            effects: [.accepted]
        )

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

    case .requestCancel:
        switch state {
        case .idle:
            return BackgroundSyncRunnerTransition(state: .idle, effects: [])
        case let .draining(runId, handle):
            return BackgroundSyncRunnerTransition(
                state: .cancelling(runId: runId, mode: .drain, handle: handle),
                effects: [.cancelHandle(handle)]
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
