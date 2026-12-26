package com.tearleads.app

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.ListenableWorker
import androidx.work.WorkerParameters
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Maps a native background sync outcome to WorkManager's `Result`.
 *
 * `EXIT_DRAIN` is a one-shot best-effort exit grace window when leaving the
 * foreground, so `BUDGET_EXHAUSTED` and `OFFLINE_OR_ERROR` (for example when
 * the handle was already suspended) finish as `Result.success()` rather than
 * entering an exponential WorkManager retry loop; scheduled `PERIODIC` runs
 * still return `Result.retry()` on transient budget or offline outcomes.
 */
internal fun mapBackgroundSyncOutcomeToWorkerResult(
    taskKind: BackgroundSyncTaskKind,
    outcome: BackgroundSyncOutcome,
): ListenableWorker.Result = when (outcome) {
    BackgroundSyncOutcome.SETTLED,
    BackgroundSyncOutcome.SKIPPED,
    -> ListenableWorker.Result.success()
    BackgroundSyncOutcome.SIGN_IN_REQUIRED,
    BackgroundSyncOutcome.CANCELLED,
    -> ListenableWorker.Result.failure()
    BackgroundSyncOutcome.BUDGET_EXHAUSTED,
    BackgroundSyncOutcome.OFFLINE_OR_ERROR,
    -> if (taskKind == BackgroundSyncTaskKind.EXIT_DRAIN) {
        ListenableWorker.Result.success()
    } else {
        ListenableWorker.Result.retry()
    }
}

/**
 * Executes one blocking native background sync pass on [ioDispatcher] while
 * watching coroutine cancellation from a sibling coroutine so WorkManager stops
 * immediately invoke `cancelToken.cancel()` and wake Rust while
 * `runBackgroundSync` is still blocked in FFI.
 */
internal suspend fun runCancellableBackgroundWork(
    taskKind: BackgroundSyncTaskKind,
    ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    cancelDispatcher: CoroutineDispatcher = Dispatchers.Default,
    execute: (BackgroundSyncTaskKind, BackgroundSyncCancellationToken) -> BackgroundSyncRunSummary,
): ListenableWorker.Result {
    val cancelToken = BackgroundSyncCancellationToken()
    val summary = coroutineScope {
        var finished = false
        val cancelWatcher = launch(cancelDispatcher, start = CoroutineStart.UNDISPATCHED) {
            try {
                awaitCancellation()
            } finally {
                if (!finished) {
                    cancelToken.cancel()
                }
            }
        }
        try {
            withContext(ioDispatcher) {
                execute(taskKind, cancelToken)
            }
        } finally {
            finished = true
            cancelWatcher.cancel()
        }
    }
    return mapBackgroundSyncOutcomeToWorkerResult(taskKind, summary.outcome)
}

/**
 * WorkManager worker running bounded, cancellable native Rust background sync
 * (`mode = "drain"` on exit grace or live-process periodic wakeups, or headless
 * `mode = "cold_start"` when no foreground vault handle is open).
 */
class BackgroundSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): Result {
        val taskKind = BackgroundSyncTaskKind.fromWire(
            inputData.getString(BackgroundSyncCoordinator.KEY_TASK_KIND),
        )
        val coordinator = BackgroundSyncCoordinator.forContext(applicationContext)
        return runCancellableBackgroundWork(taskKind) { kind, token ->
            coordinator.executeWork(kind, token)
        }
    }
}
