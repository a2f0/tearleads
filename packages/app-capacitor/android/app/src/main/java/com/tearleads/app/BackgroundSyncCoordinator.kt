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

internal interface BackgroundSyncWorkScheduler {
    fun schedulePeriodic(intervalMinutes: Long)
    fun enqueueExitDrain()
    fun cancelExitDrain()
    fun cancelAll()
}

private class AndroidWorkManagerScheduler(
    private val appContext: Context,
) : BackgroundSyncWorkScheduler {
    override fun schedulePeriodic(intervalMinutes: Long) {
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val inputData = Data.Builder()
            .putString(BackgroundSyncCoordinator.KEY_TASK_KIND, BackgroundSyncTaskKind.PERIODIC.wireName)
            .build()
        val request = PeriodicWorkRequestBuilder<BackgroundSyncWorker>(
            intervalMinutes,
            TimeUnit.MINUTES,
        )
            .setConstraints(constraints)
            .setInputData(inputData)
            .build()
        WorkManager.getInstance(appContext).enqueueUniquePeriodicWork(
            BackgroundSyncCoordinator.PERIODIC_WORK_NAME,
            ExistingPeriodicWorkPolicy.KEEP,
            request,
        )
    }

    override fun enqueueExitDrain() {
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val inputData = Data.Builder()
            .putString(BackgroundSyncCoordinator.KEY_TASK_KIND, BackgroundSyncTaskKind.EXIT_DRAIN.wireName)
            .build()
        val request = OneTimeWorkRequestBuilder<BackgroundSyncWorker>()
            .setConstraints(constraints)
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .setInputData(inputData)
            .build()
        WorkManager.getInstance(appContext).enqueueUniqueWork(
            BackgroundSyncCoordinator.EXIT_DRAIN_WORK_NAME,
            ExistingWorkPolicy.REPLACE,
            request,
        )
    }

    override fun cancelExitDrain() {
        runCatching {
            WorkManager.getInstance(appContext).cancelUniqueWork(
                BackgroundSyncCoordinator.EXIT_DRAIN_WORK_NAME,
            )
        }
    }

    override fun cancelAll() {
        runCatching {
            val wm = WorkManager.getInstance(appContext)
            wm.cancelUniqueWork(BackgroundSyncCoordinator.PERIODIC_WORK_NAME)
            wm.cancelUniqueWork(BackgroundSyncCoordinator.EXIT_DRAIN_WORK_NAME)
        }
    }
}

/**
 * Process-wide Android coordinator owning `BackgroundSyncStore`,
 * `BackgroundSyncHeadlessRunner`, WorkManager periodic + exit-grace scheduling,
 * lifecycle generation fencing, and tokenized foreground engine provider
 * registration.
 *
 * Safe to instantiate from `BackgroundSyncWorker` on cold background launch
 * before `MainActivity` or Capacitor WebView initializes.
 */
internal class BackgroundSyncCoordinator internal constructor(
    engineDir: File,
    backend: TearleadsEngineBackend?,
    private val store: BackgroundSyncStore,
    private val scheduler: BackgroundSyncWorkScheduler,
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
                instance ?: createForContext(appCtx).also { instance = it }
            }
        }

        private fun createForContext(appContext: Context): BackgroundSyncCoordinator {
            val rootDir = File(appContext.noBackupFilesDir, "tearleads")
            val engineDir = File(rootDir, "engine")
            val bgSyncDir = File(rootDir, "bg-sync")
            val store = BackgroundSyncStore(bgSyncDir = bgSyncDir, keystore = TearleadsNativeKeystore())
            val backend = if (TearleadsNativeEngineBridge.isAvailable) TearleadsNativeEngineBridge else null
            return BackgroundSyncCoordinator(
                engineDir = engineDir,
                backend = backend,
                store = store,
                scheduler = AndroidWorkManagerScheduler(appContext),
            )
        }
    }

    private val stateLock = Any()
    private val scheduleLock = Any()
    private var pendingWriteCount = 0
    private var lastScheduleError: String? = null
    private var isInForeground = true
    private var lifecycleGeneration = 0L
    private var nextProviderToken = 1L
    private var currentProviderToken = 0L
    private var hasForegroundConnectionProvider: (() -> Boolean)? = null
    private var activeForegroundHandlesProvider: (() -> List<Long>)? = null
    private val activeTokens = LinkedHashSet<BackgroundSyncCancellationToken>()

    private val runner: BackgroundSyncHeadlessRunner? = backend?.let { nativeBackend ->
        BackgroundSyncHeadlessRunner(
            engineDir = engineDir,
            backend = nativeBackend,
            store = store,
            hasActiveForegroundConnection = { hasForegroundConnection() },
            activeForegroundHandles = { activeForegroundHandles() },
        )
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
            scheduler.cancelAll()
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
            scheduler.cancelAll()
        }
    }

    fun clearForStorageWipe() {
        cancelAllTokens()
        var waitError: Throwable? = null
        synchronized(scheduleLock) {
            scheduler.cancelAll()
            synchronized(stateLock) {
                pendingWriteCount = 0
                lastScheduleError = null
            }
            try {
                runner?.cancelAndWaitForHeadlessRun(timeoutMs = 3_000L)
            } catch (error: Throwable) {
                waitError = error
            }
            try {
                store.wipeAll()
            } catch (error: Throwable) {
                if (waitError == null) waitError = error
            }
            scheduler.cancelAll()
        }
        if (waitError != null) throw waitError
    }

    fun setPendingWriteCount(count: Int) {
        synchronized(stateLock) {
            pendingWriteCount = count.coerceAtLeast(0)
        }
    }

    /**
     * Records a background transition on the UI thread and returns the new
     * lifecycle generation so async scheduling ignores stale stop callbacks
     * that execute after a subsequent resume.
     */
    fun markAppBackgrounded(): Long = synchronized(stateLock) {
        isInForeground = false
        lifecycleGeneration += 1L
        lifecycleGeneration
    }

    fun scheduleOnAppBackgrounded(expectedGeneration: Long? = null) {
        if (runner == null) return
        synchronized(scheduleLock) {
            if (expectedGeneration != null && !isBackgroundGenerationCurrent(expectedGeneration)) {
                return
            }
            val hasProfile = store.hasProfile()
            val pending = synchronized(stateLock) { pendingWriteCount }
            if (hasProfile) {
                ensurePeriodicWorkScheduledUnlocked()
            }
            if ((hasProfile || pending > 0) && activeForegroundHandles().isNotEmpty()) {
                enqueueExitDrainWorkUnlocked()
            }
        }
    }

    fun onAppBackgrounded() {
        val gen = markAppBackgrounded()
        scheduleOnAppBackgrounded(gen)
    }

    /**
     * Non-blocking UI-thread foreground fence: advances lifecycle generation
     * and cancels any active background run immediately.
     */
    fun markAppForegrounded() {
        synchronized(stateLock) {
            isInForeground = true
            lifecycleGeneration += 1L
        }
        cancelAllTokens()
        runner?.cancelActiveRun()
    }

    /** Cancels any queued `EXIT_DRAIN` work if the app is still in foreground. */
    fun cancelQueuedExitDrainIfForegrounded() {
        synchronized(scheduleLock) {
            if (isCurrentlyForegrounded()) {
                scheduler.cancelExitDrain()
            }
        }
    }

    fun onAppForegrounded() {
        markAppForegrounded()
        cancelQueuedExitDrainIfForegrounded()
    }

    fun executeWork(
        taskKind: BackgroundSyncTaskKind,
        token: BackgroundSyncCancellationToken,
    ): BackgroundSyncRunSummary {
        val activeRunner = runner ?: return BackgroundSyncRunSummary.ERROR
        if (taskKind == BackgroundSyncTaskKind.EXIT_DRAIN && isCurrentlyForegrounded()) {
            return BackgroundSyncRunSummary.SKIPPED
        }
        synchronized(stateLock) { activeTokens.add(token) }
        return try {
            val summary = when (taskKind) {
                BackgroundSyncTaskKind.EXIT_DRAIN ->
                    activeRunner.runExitGraceDrain(taskKind.defaultBudgetMs, token)
                BackgroundSyncTaskKind.PERIODIC ->
                    activeRunner.runScheduledSync(taskKind, taskKind.defaultBudgetMs, token)
            }
            synchronized(scheduleLock) {
                if (!store.hasProfile()) {
                    scheduler.cancelAll()
                }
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

    private fun isCurrentlyForegrounded(): Boolean = synchronized(stateLock) { isInForeground }

    private fun isBackgroundGenerationCurrent(expectedGeneration: Long): Boolean =
        synchronized(stateLock) { !isInForeground && lifecycleGeneration == expectedGeneration }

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
            scheduler.cancelAll()
            return
        }
        val intervalMinutes = plan.schedulePeriodicIntervalMinutes ?: return
        try {
            scheduler.schedulePeriodic(intervalMinutes)
            synchronized(stateLock) { lastScheduleError = null }
        } catch (error: Throwable) {
            val message = error.message ?: error.toString()
            runCatching { Log.e(TAG, "WorkManager periodic schedule failed: $message", error) }
            synchronized(stateLock) { lastScheduleError = message }
        }
    }

    private fun enqueueExitDrainWorkUnlocked() {
        try {
            scheduler.enqueueExitDrain()
        } catch (error: Throwable) {
            val message = error.message ?: error.toString()
            runCatching { Log.e(TAG, "WorkManager exit-drain enqueue failed: $message", error) }
            synchronized(stateLock) { lastScheduleError = message }
        }
    }
}
