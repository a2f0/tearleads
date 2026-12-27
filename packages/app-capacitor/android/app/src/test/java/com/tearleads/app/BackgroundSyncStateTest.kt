package com.tearleads.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BackgroundSyncStateTest {
    @Test
    fun drainAndHeadlessTransitionsEnforceMutualExclusionAndCancel() {
        val beginDrain = transitionBackgroundSyncRunner(
            BackgroundSyncRunnerState.Idle,
            BackgroundSyncRunnerEvent.BeginDrain(1L, 42L),
        )
        assertEquals(BackgroundSyncRunnerState.Draining(1L, 42L), beginDrain.state)
        assertEquals(listOf(BackgroundSyncRunnerEffect.Accepted), beginDrain.effects)

        val busyHeadless = transitionBackgroundSyncRunner(
            beginDrain.state,
            BackgroundSyncRunnerEvent.BeginHeadless(2L, BackgroundSyncTaskKind.PERIODIC),
        )
        assertEquals(beginDrain.state, busyHeadless.state)
        assertEquals(listOf(BackgroundSyncRunnerEffect.RejectedBusy), busyHeadless.effects)

        val cancelDrain = transitionBackgroundSyncRunner(
            beginDrain.state,
            BackgroundSyncRunnerEvent.RequestCancel,
        )
        assertEquals(
            BackgroundSyncRunnerState.Cancelling(1L, BackgroundSyncActiveMode.DRAIN, 42L),
            cancelDrain.state,
        )
        assertEquals(listOf(BackgroundSyncRunnerEffect.CancelHandle(42L)), cancelDrain.effects)

        val staleFinish = transitionBackgroundSyncRunner(
            cancelDrain.state,
            BackgroundSyncRunnerEvent.RunFinished(99L),
        )
        assertEquals(cancelDrain.state, staleFinish.state)

        val done = transitionBackgroundSyncRunner(
            cancelDrain.state,
            BackgroundSyncRunnerEvent.RunFinished(1L),
        )
        assertEquals(BackgroundSyncRunnerState.Idle, done.state)
        assertTrue(done.effects.isEmpty())
    }

    @Test
    fun cancelBeforeHeadlessHandleOpensImmediatelyCancelsOpenedHandle() {
        val started = transitionBackgroundSyncRunner(
            BackgroundSyncRunnerState.Idle,
            BackgroundSyncRunnerEvent.BeginHeadless(5L, BackgroundSyncTaskKind.PERIODIC),
        )
        assertTrue(started.state.isHeadlessActive)

        val cancelling = transitionBackgroundSyncRunner(
            started.state,
            BackgroundSyncRunnerEvent.RequestCancel,
        )
        assertEquals(
            BackgroundSyncRunnerState.Cancelling(5L, BackgroundSyncActiveMode.HEADLESS, null),
            cancelling.state,
        )
        assertTrue(cancelling.effects.isEmpty())

        val opened = transitionBackgroundSyncRunner(
            cancelling.state,
            BackgroundSyncRunnerEvent.HeadlessHandleOpened(5L, 77L),
        )
        assertEquals(listOf(BackgroundSyncRunnerEffect.CancelHandle(77L)), opened.effects)

        val stopped = transitionBackgroundSyncRunner(
            opened.state,
            BackgroundSyncRunnerEvent.HandleStoppedRunning(5L),
        )
        assertNull(stopped.state.cancelTarget)
        assertTrue(stopped.state.isHeadlessActive)

        val done = transitionBackgroundSyncRunner(
            stopped.state,
            BackgroundSyncRunnerEvent.RunFinished(5L),
        )
        assertEquals(BackgroundSyncRunnerState.Idle, done.state)
        assertFalse(done.state.isHeadlessActive)
    }

    @Test
    fun schedulePlanNeverSchedulesWithoutSealedProfile() {
        val disabled = resolveBackgroundSyncSchedulePlan(false)
        assertTrue(disabled.cancelAllWork)
        assertNull(disabled.schedulePeriodicIntervalMinutes)

        val enabled = resolveBackgroundSyncSchedulePlan(true)
        assertFalse(enabled.cancelAllWork)
        assertEquals(15L, enabled.schedulePeriodicIntervalMinutes)
    }
}
