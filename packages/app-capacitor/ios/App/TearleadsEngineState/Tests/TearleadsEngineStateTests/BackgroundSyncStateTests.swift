import XCTest
@testable import TearleadsEngineState

final class BackgroundSyncStateTests: XCTestCase {
    func testDrainAndHeadlessTransitionsEnforceMutualExclusionAndCancel() {
        // Idle -> draining -> cancelling -> idle.
        let beginDrain = transitionBackgroundSyncRunner(
            state: .idle,
            event: .beginDrain(runId: 1, handle: 42)
        )
        XCTAssertEqual(beginDrain.state, .draining(runId: 1, activeHandle: 42))
        XCTAssertEqual(beginDrain.effects, [.accepted])

        // Concurrent headless request while draining is rejected.
        let busyHeadless = transitionBackgroundSyncRunner(
            state: beginDrain.state,
            event: .beginHeadless(runId: 2, taskKind: .refresh)
        )
        XCTAssertEqual(busyHeadless.state, beginDrain.state)
        XCTAssertEqual(busyHeadless.effects, [.rejectedBusy])

        // Cancelling an active drain emits cancelHandle(42).
        let cancelDrain = transitionBackgroundSyncRunner(
            state: beginDrain.state,
            event: .requestCancel
        )
        XCTAssertEqual(cancelDrain.state, .cancelling(runId: 1, mode: .drain, handle: 42))
        XCTAssertEqual(cancelDrain.effects, [.cancelHandle(42)])

        // Stale runFinished is ignored; matching runFinished returns to idle.
        let staleFinish = transitionBackgroundSyncRunner(
            state: cancelDrain.state,
            event: .runFinished(runId: 99)
        )
        XCTAssertEqual(staleFinish.state, cancelDrain.state)

        let finished = transitionBackgroundSyncRunner(
            state: cancelDrain.state,
            event: .runFinished(runId: 1)
        )
        XCTAssertEqual(finished.state, .idle)
        XCTAssertEqual(finished.effects, [])
    }

    func testCancelBeforeHeadlessHandleOpensImmediatelyCancelsOpenedHandle() {
        let started = transitionBackgroundSyncRunner(
            state: .idle,
            event: .beginHeadless(runId: 5, taskKind: .processing)
        )
        XCTAssertEqual(started.state, .runningHeadless(runId: 5, taskKind: .processing, handle: nil))
        XCTAssertTrue(started.state.isHeadlessActive)

        // Cancel arrives while SQLite handle is still opening: no handle to cancel yet.
        let cancelling = transitionBackgroundSyncRunner(state: started.state, event: .requestCancel)
        XCTAssertEqual(cancelling.state, .cancelling(runId: 5, mode: .headless, handle: nil))
        XCTAssertEqual(cancelling.effects, [])
        XCTAssertTrue(cancelling.state.isHeadlessActive)

        // Once the handle opens, transition immediately emits cancelHandle(77).
        let opened = transitionBackgroundSyncRunner(
            state: cancelling.state,
            event: .headlessHandleOpened(runId: 5, handle: 77)
        )
        XCTAssertEqual(opened.state, .cancelling(runId: 5, mode: .headless, handle: 77))
        XCTAssertEqual(opened.effects, [.cancelHandle(77)])

        let stopped = transitionBackgroundSyncRunner(
            state: opened.state,
            event: .handleStoppedRunning(runId: 5)
        )
        XCTAssertEqual(stopped.state, .cancelling(runId: 5, mode: .headless, handle: nil))
        XCTAssertNil(stopped.state.cancelTarget)
        XCTAssertTrue(stopped.state.isHeadlessActive)

        let done = transitionBackgroundSyncRunner(state: stopped.state, event: .runFinished(runId: 5))
        XCTAssertEqual(done.state, .idle)
        XCTAssertFalse(done.state.isHeadlessActive)
    }

    func testSchedulePlanNeverSchedulesWithoutSealedProfile() {
        let disabled = resolveBackgroundSyncSchedulePlan(hasSealedProfile: false)
        XCTAssertTrue(disabled.cancelAllScheduledTasks)
        XCTAssertNil(disabled.scheduleRefreshAfterSeconds)
        XCTAssertNil(disabled.scheduleProcessingAfterSeconds)

        let enabled = resolveBackgroundSyncSchedulePlan(hasSealedProfile: true)
        XCTAssertFalse(enabled.cancelAllScheduledTasks)
        XCTAssertEqual(enabled.scheduleRefreshAfterSeconds, 15 * 60)
        XCTAssertEqual(enabled.scheduleProcessingAfterSeconds, 60 * 60)
    }
}
