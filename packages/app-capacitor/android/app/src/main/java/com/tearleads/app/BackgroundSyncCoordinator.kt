package com.tearleads.app

import android.content.Context
import android.util.Log
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Process-wide Android coordinator owning `BackgroundSyncStore`,
 * `BackgroundSyncHeadlessRunner`, WorkManager periodic + exit-grace scheduling,
 * and tokenized foreground engine provider registration.
 *
 * Safe to instantiate from `BackgroundSyncWorker` on cold background launch
 * before `MainActivity` or Capacitor WebView initializes.
 */
internal class BackgroundSyncCoordinator private constructor(
    private val appContext: Context,
) {
    companion object {
        private const val TAG = "TearleadsBgSync"
        const val PERIODIC_WORK_NAME = "com.tearleads.app.bg-sync.periodic"
        const val EXIT_DRAIN_WORK_NAME = "com.tearleads.app.bg-sync.exit-drain"
        const val KEY_TASK_KIND = "taskKind"

        @Volatile
        private var instance: BackgroundSyncCoordinator? = null

        fun forContext(context: Context): BackgroundSyncCoordinator {
            val appCtx = context.applicationContext
            return instance ?: synchronized(this) {
                instance ?: BackgroundSyncCoordinator(appCtx).also { instance = it }
            }
        }
    }

    private val rootDir = File(appContext.noBackupFilesDir, "tearleads")
    private val engineDir = File(rootDir, "engine")
    private val bgSyncDir = File(rootDir, "bg-sync")
    private val keystore = TearleadsNativeKeystore()
    private val store = BackgroundSyncStore(bgSyncDir = bgSyncDir, keystore = keystore)

    private val stateLock = Any()
    private val scheduleLock = Any()
    private var pendingWriteCount = 0
    private var lastScheduleError: String? = null
    private var nextProviderToken = 1L
    private var currentProviderToken = 0L
    private var hasForegroundConnectionProvider: (() -> Boolean)? = null
    private var activeForegroundHandlesProvider: (() -> List<Long>)? = null
    private val activeTokens = LinkedHashSet<BackgroundSyncCancellationToken>()

    private val runner: BackgroundSyncHeadlessRunner? =
        if (TearleadsNativeEngineBridge.isAvailable) {
            BackgroundSyncHeadlessRunner(
                engineDir = engineDir,
                backend = TearleadsNativeEngineBridge,
                store = store,
                hasActiveForegroundConnection = { hasForegroundConnection() },
                activeForegroundHandles = { activeForegroundHandles() },
            )
        } else {
            null
        }

    fun attachEngineProvider(
        hasOpenPersistentConnection: () -> Boolean,
        activePersistentHandles: () -> List<Long>,
    ): Long = synchronized(stateLock) {
        val token = nextProviderToken++
        if (nextProviderToken <= 0L) nextProviderToken = 1L
        currentProviderToken = token
        hasForegroundConnectionProvider = hasOpenPersistentConnection
        activeForegroundHandlesProvider = activePersistentHandles
        token
    }

    fun detachEngineProvider(token: Long) {
        synchronized(stateLock) {
            if (currentProviderToken != token) return
            currentProviderToken = 0L
            hasForegroundConnectionProvider = null
            activeForegroundHandlesProvider = null
        }
    }

    fun acquireForegroundReservation(): Long {
        val activeRunner = runner ?: return 0L
        return activeRunner.acquireForegroundReservation(timeoutMs = 3_000L)
    }

    fun releaseForegroundReservation(token: Long) {
        if (token == 0L) return
        runner?.releaseForegroundReservation(token)
    }

    fun publishProfile(profileJson: String) {
        if (runner == null) {
            throw TearleadsEngineStorageException(
                false,
                "Native Rust engine library is not bundled in this Android build.",
            )
        }
        val profile = BackgroundSyncProfile.fromJson(profileJson)
        synchronized(scheduleLock) {
            store.save(profile)
            ensurePeriodicWorkScheduledUnlocked()
        }
    }

    fun clearProfile() {
        cancelAllTokens()
        synchronized(scheduleLock) {
            cancelAllWorkUnlocked()
            synchronized(stateLock) {
                pendingWriteCount = 0
                lastScheduleError = null
            }
            val activeRunner = runner
            if (activeRunner != null) {
                activeRunner.clearProfileAndCancel()
            } else {
                store.clear()
            }
            cancelAllWorkUnlocked()
        }
    }

    fun clearForStorageWipe() {
        cancelAllTokens()
        var waitError: Throwable? = null
        synchronized(scheduleLock) {
            cancelAllWorkUnlocked()
            synchronized(stateLock) {
                pendingWriteCount = 0
                lastScheduleError = null
            }
            try {
                runner?.cancelAndWaitForHeadlessRun(timeoutMs = 3_000L)
            } catch (error: Throwable) {
                waitError = error
            }
            // Always wipe sealed credentials and keystore key even if waiting timed out.
            try {
                store.wipeAll()
            } catch (error: Throwable) {
                if (waitError == null) waitError = error
            }
            cancelAllWorkUnlocked()
        }
        if (waitError != null) throw waitError
    }

    fun setPendingWriteCount(count: Int) {
        synchronized(stateLock) {
            pendingWriteCount = count.coerceAtLeast(0)
        }
    }

    fun onAppBackgrounded() {
        val hasProfile = store.hasProfile()
        val pending = synchronized(stateLock) { pendingWriteCount }
        if (runner == null) return
        synchronized(scheduleLock) {
            if (hasProfile) {
                ensurePeriodicWorkScheduledUnlocked()
            }
            if ((hasProfile || pending > 0) && activeForegroundHandles().isNotEmpty()) {
                enqueueExitDrainWorkUnlocked()
            }
        }
    }

    fun onAppForegrounded() {
        cancelAllTokens()
        runner?.cancelActiveRun()
    }

    fun executeWork(
        taskKind: BackgroundSyncTaskKind,
        token: BackgroundSyncCancellationToken,
    ): BackgroundSyncRunSummary {
        val activeRunner = runner ?: return BackgroundSyncRunSummary.ERROR
        synchronized(stateLock) { activeTokens.add(token) }
        return try {
            val summary = when (taskKind) {
                BackgroundSyncTaskKind.EXIT_DRAIN ->
                    activeRunner.runExitGraceDrain(taskKind.defaultBudgetMs, token)
                BackgroundSyncTaskKind.PERIODIC ->
                    activeRunner.runScheduledSync(taskKind, taskKind.defaultBudgetMs, token)
            }
            if (!store.hasProfile()) {
                synchronized(scheduleLock) { cancelAllWorkUnlocked() }
            }
            summary
        } finally {
            synchronized(stateLock) { activeTokens.remove(token) }
        }
    }

    fun statusPayload(): Map<String, Any> {
        val (pending, scheduleErr) = synchronized(stateLock) {
            pendingWriteCount to lastScheduleError
        }
        val payload = LinkedHashMap<String, Any>()
        payload["hasProfile"] = store.hasProfile()
        payload["pendingWriteCount"] = pending
        payload["phase"] = (runner?.currentPhase ?: BackgroundSyncPhase.IDLE).wireName
        if (scheduleErr != null) {
            payload["lastScheduleError"] = scheduleErr
        }
        return payload
    }

    private fun hasForegroundConnection(): Boolean {
        val provider = synchronized(stateLock) { hasForegroundConnectionProvider }
        return provider?.invoke() ?: false
    }

    private fun activeForegroundHandles(): List<Long> {
        val provider = synchronized(stateLock) { activeForegroundHandlesProvider }
        return provider?.invoke() ?: emptyList()
    }

    private fun cancelAllTokens() {
        val snapshot = synchronized(stateLock) { activeTokens.toList() }
        for (token in snapshot) {
            token.cancel()
        }
    }

    private fun ensurePeriodicWorkScheduledUnlocked() {
        val plan = resolveBackgroundSyncSchedulePlan(store.hasProfile())
        if (plan.cancelAllWork) {
            cancelAllWorkUnlocked()
            return
        }
        val intervalMinutes = plan.schedulePeriodicIntervalMinutes ?: return
        try {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val inputData = Data.Builder()
                .putString(KEY_TASK_KIND, BackgroundSyncTaskKind.PERIODIC.wireName)
                .build()
            val request = PeriodicWorkRequestBuilder<BackgroundSyncWorker>(
                intervalMinutes,
                TimeUnit.MINUTES,
            )
                .setConstraints(constraints)
                .setInputData(inputData)
                .build()
            WorkManager.getInstance(appContext).enqueueUniquePeriodicWork(
                PERIODIC_WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                request,
            )
            synchronized(stateLock) { lastScheduleError = null }
        } catch (error: Throwable) {
            val message = error.message ?: error.toString()
            Log.e(TAG, "WorkManager periodic schedule failed: $message", error)
            synchronized(stateLock) { lastScheduleError = message }
        }
    }

    private fun enqueueExitDrainWorkUnlocked() {
        try {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val inputData = Data.Builder()
                .putString(KEY_TASK_KIND, BackgroundSyncTaskKind.EXIT_DRAIN.wireName)
                .build()
            val request = OneTimeWorkRequestBuilder<BackgroundSyncWorker>()
                .setConstraints(constraints)
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .setInputData(inputData)
                .build()
            WorkManager.getInstance(appContext).enqueueUniqueWork(
                EXIT_DRAIN_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request,
            )
        } catch (error: Throwable) {
            val message = error.message ?: error.toString()
            Log.e(TAG, "WorkManager exit-drain enqueue failed: $message", error)
            synchronized(stateLock) { lastScheduleError = message }
        }
    }

    private fun cancelAllWorkUnlocked() {
        runCatching {
            val wm = WorkManager.getInstance(appContext)
            wm.cancelUniqueWork(PERIODIC_WORK_NAME)
            wm.cancelUniqueWork(EXIT_DRAIN_WORK_NAME)
        }
    }
}
