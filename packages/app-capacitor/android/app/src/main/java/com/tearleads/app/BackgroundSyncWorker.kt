package com.tearleads.app

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * WorkManager worker running bounded, cancellable native Rust background sync
 * (`mode = "drain"` on exit grace, or headless `mode = "cold_start"` on
 * periodic wakeups).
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
        val cancelToken = BackgroundSyncCancellationToken()
        return try {
            val summary = withContext(Dispatchers.IO) {
                coordinator.executeWork(taskKind, cancelToken)
            }
            when (summary.outcome) {
                BackgroundSyncOutcome.SETTLED,
                BackgroundSyncOutcome.SKIPPED,
                -> Result.success()
                BackgroundSyncOutcome.SIGN_IN_REQUIRED -> Result.failure()
                BackgroundSyncOutcome.BUDGET_EXHAUSTED,
                BackgroundSyncOutcome.OFFLINE_OR_ERROR,
                -> Result.retry()
                BackgroundSyncOutcome.CANCELLED -> Result.failure()
            }
        } catch (cancelled: CancellationException) {
            cancelToken.cancel()
            throw cancelled
        }
    }
}
