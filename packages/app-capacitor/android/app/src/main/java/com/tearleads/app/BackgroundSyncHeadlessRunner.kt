package com.tearleads.app

import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Thread-safe Android native background sync runner driving
 * `TearleadsEngineBackend` for both foreground exit-grace (`mode = "drain"`)
 * and WorkManager headless wakeups (`mode = "cold_start"`).
 *
 * Enforces explicit foreground vault reservations, loads profiles only after
 * entering a cancellable state, differentiates corrupt profiles (`.OFFLINE_OR_ERROR`)
 * from absent profiles (`.SKIPPED`), and re-sends cancel signals every 25ms
 * until Rust exits so a cancel arriving before `begin_cold_start`/`begin_drain`
 * is never lost.
 */
internal class BackgroundSyncHeadlessRunner(
    private val engineDir: File,
    private val backend: TearleadsEngineBackend,
    private val store: BackgroundSyncStore,
    private val hasActiveForegroundConnection: () -> Boolean,
    private val activeForegroundHandles: () -> List<Long>,
) {
    companion object {
        private const val CANCEL_RETRY_INTERVAL_MS = 25L
    }

    private val lock = ReentrantLock()
    private val condition = lock.newCondition()
    private var state: BackgroundSyncRunnerState = BackgroundSyncRunnerState.Idle
    private var nextRunId = 1L
    private var nextReservationToken = 1L
    private val activeReservations = HashSet<Long>()
    private var cancelLoopActiveRunId: Long? = null

    val currentPhase: BackgroundSyncPhase
        get() = lock.withLock { state.phase }

    fun acquireForegroundReservation(timeoutMs: Long = 3_000L): Long {
        val token = lock.withLock {
            val id = nextReservationToken++
            if (nextReservationToken <= 0L) nextReservationToken = 1L
            activeReservations.add(id)
            id
        }
        return try {
            cancelAndWaitForHeadlessRun(timeoutMs)
            token
        } catch (error: Throwable) {
            releaseForegroundReservation(token)
            throw error
        }
    }

    fun releaseForegroundReservation(token: Long) {
        lock.withLock {
            activeReservations.remove(token)
            condition.signalAll()
        }
    }

    fun runExitGraceDrain(
        budgetMs: Long = 20_000L,
        token: BackgroundSyncCancellationToken? = null,
        wakeIfOffline: Boolean = false,
        initialCrawl: Boolean = false,
    ): BackgroundSyncRunSummary {
        if (token?.isCancelled == true) return BackgroundSyncRunSummary.CANCELLED
        val handles = activeForegroundHandles()
        val firstHandle = handles.firstOrNull() ?: return BackgroundSyncRunSummary.SKIPPED
        val runId = beginRun(token, requireNoForeground = false) {
            BackgroundSyncRunnerEvent.BeginDrain(it, firstHandle)
        } ?: return if (token?.isCancelled == true) {
            BackgroundSyncRunSummary.CANCELLED
        } else {
            BackgroundSyncRunSummary.SKIPPED
        }
        try {
            val deadlineNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(budgetMs.coerceAtLeast(500L))
            var totalHttp = 0L
            val allInvalidated = LinkedHashSet<String>()
            var finalOutcome = BackgroundSyncOutcome.SETTLED
            for (handle in handles) {
                if (isCancelled(runId)) {
                    return BackgroundSyncRunSummary(
                        BackgroundSyncOutcome.CANCELLED,
                        totalHttp,
                        allInvalidated.sorted(),
                        false,
                    )
                }
                val remainingMs = TimeUnit.NANOSECONDS.toMillis(deadlineNs - System.nanoTime())
                if (remainingMs <= 0L) {
                    finalOutcome = BackgroundSyncOutcome.BUDGET_EXHAUSTED
                    break
                }
                setDrainHandle(runId, handle)
                val reqObj = JSONObject()
                    .put("mode", "drain")
                    .put("budgetMs", remainingMs.coerceAtLeast(500L))
                if (wakeIfOffline) {
                    reqObj.put("wakeIfOffline", true)
                }
                if (initialCrawl) {
                    reqObj.put("initialCrawl", true)
                }
                val reqBytes = reqObj.toString().toByteArray(Charsets.UTF_8)
                val summary = try {
                    val responseBytes = backend.runBackgroundSync(handle, reqBytes)
                    try {
                        parseBackgroundSyncRunSummary(responseBytes, null, store)
                    } finally {
                        responseBytes.fill(0)
                    }
                } catch (_: Throwable) {
                    BackgroundSyncRunSummary.ERROR
                } finally {
                    reqBytes.fill(0)
                }
                markHandleStoppedRunning(runId)
                totalHttp += summary.httpRequestsCompleted
                allInvalidated.addAll(summary.invalidatedSlices)
                if (summary.outcome != BackgroundSyncOutcome.SETTLED) {
                    finalOutcome = summary.outcome
                    if (summary.outcome == BackgroundSyncOutcome.CANCELLED ||
                        summary.outcome == BackgroundSyncOutcome.BUDGET_EXHAUSTED
                    ) {
                        break
                    }
                }
            }
            return BackgroundSyncRunSummary(finalOutcome, totalHttp, allInvalidated.sorted(), false)
        } finally {
            token?.unbind()
            finishRun(runId)
        }
    }

    fun runScheduledSync(
        taskKind: BackgroundSyncTaskKind,
        budgetMs: Long = taskKind.defaultBudgetMs,
        token: BackgroundSyncCancellationToken? = null,
    ): BackgroundSyncRunSummary {
        if (token?.isCancelled == true) return BackgroundSyncRunSummary.CANCELLED
        if (activeForegroundHandles().isNotEmpty()) {
            val wakeSuspended = taskKind == BackgroundSyncTaskKind.PERIODIC
            return runExitGraceDrain(
                budgetMs = budgetMs,
                token = token,
                wakeIfOffline = wakeSuspended,
                initialCrawl = wakeSuspended && taskKind.shouldCrawl,
            )
        }
        return runHeadlessColdStart(taskKind, budgetMs, token)
    }

    fun runHeadlessColdStart(
        taskKind: BackgroundSyncTaskKind,
        budgetMs: Long = taskKind.defaultBudgetMs,
        token: BackgroundSyncCancellationToken? = null,
    ): BackgroundSyncRunSummary {
        if (token?.isCancelled == true) return BackgroundSyncRunSummary.CANCELLED
        val runId = beginRun(token, requireNoForeground = true) {
            BackgroundSyncRunnerEvent.BeginHeadless(it, taskKind)
        } ?: return if (token?.isCancelled == true) {
            BackgroundSyncRunSummary.CANCELLED
        } else {
            BackgroundSyncRunSummary.SKIPPED
        }
        try {
            val profile = try {
                store.load()
            } catch (_: Throwable) {
                return BackgroundSyncRunSummary.ERROR
            } ?: return BackgroundSyncRunSummary.SKIPPED

            if (isCancelled(runId)) return BackgroundSyncRunSummary.CANCELLED
            if (hasActiveForegroundConnection() || hasActiveReservation()) {
                return BackgroundSyncRunSummary.SKIPPED
            }

            val hash = tearleadsSha256Hex(profile.dbName)
            val dbFile = File(engineDir, "$hash.sqlite3")
            val blobDirFile = File(engineDir, "$hash.blobs")
            if (!dbFile.isFile) return BackgroundSyncRunSummary.SKIPPED

            val sqliteKeyBytes = try {
                deriveNativeSqliteKey(profile.sqliteKey)
            } catch (_: Throwable) {
                return BackgroundSyncRunSummary.ERROR
            }
            val blobKeyBytes = try {
                deriveNativeSqliteKey(profile.blobKeyBase64)
            } catch (_: Throwable) {
                sqliteKeyBytes.fill(0)
                return BackgroundSyncRunSummary.ERROR
            }
            try {
                tearleadsEnsurePrivateDirectory(blobDirFile)
                val handle = try {
                    backend.openPersistent(dbFile.absolutePath, sqliteKeyBytes, blobDirFile.absolutePath)
                } catch (_: Throwable) {
                    return BackgroundSyncRunSummary.ERROR
                }
                try {
                    if (!registerOpenedHeadlessHandle(runId, handle)) {
                        return BackgroundSyncRunSummary.CANCELLED
                    }
                    try {
                        tearleadsInstallEngineBlobKey(backend, handle, blobKeyBytes, profile.blobNamespace)
                    } catch (_: Throwable) {
                        return BackgroundSyncRunSummary.ERROR
                    }
                    if (isCancelled(runId)) return BackgroundSyncRunSummary.CANCELLED

                    val reqBytes = encodeBackgroundSyncColdStartRequest(profile, taskKind, budgetMs)
                    val summary = try {
                        val responseBytes = backend.runBackgroundSync(handle, reqBytes)
                        try {
                            parseBackgroundSyncRunSummary(responseBytes, profile.signingFingerprint, store)
                        } finally {
                            responseBytes.fill(0)
                        }
                    } catch (_: Throwable) {
                        BackgroundSyncRunSummary.ERROR
                    } finally {
                        reqBytes.fill(0)
                    }
                    markHandleStoppedRunning(runId)
                    return summary
                } finally {
                    markHandleStoppedRunning(runId)
                    backend.close(handle)
                }
            } finally {
                sqliteKeyBytes.fill(0)
                blobKeyBytes.fill(0)
            }
        } finally {
            token?.unbind()
            finishRun(runId)
        }
    }

    fun cancelActiveRun() {
        cancelMatchingRun(expectedRunId = null)
    }

    fun cancelRun(runId: Long) {
        cancelMatchingRun(expectedRunId = runId)
    }

    fun clearProfileAndCancel() {
        cancelActiveRun()
        try {
            store.clear()
        } finally {
            cancelActiveRun()
        }
    }

    fun cancelAndWaitForHeadlessRun(timeoutMs: Long = 3_000L) {
        cancelActiveRun()
        var remainingNs = TimeUnit.MILLISECONDS.toNanos(timeoutMs.coerceAtLeast(0L))
        lock.withLock {
            while (state.isHeadlessActive) {
                if (remainingNs <= 0L) {
                    throw TearleadsEngineStorageException(
                        false,
                        "Background sync did not stop within timeout; retry shortly.",
                    )
                }
                remainingNs = try {
                    condition.awaitNanos(remainingNs)
                } catch (error: InterruptedException) {
                    Thread.currentThread().interrupt()
                    throw TearleadsEngineStorageException(
                        false,
                        "Interrupted while waiting for background sync to stop.",
                        error,
                    )
                }
            }
        }
    }

    private fun hasActiveReservation(): Boolean = lock.withLock { activeReservations.isNotEmpty() }

    private fun isCancelled(runId: Long): Boolean = lock.withLock { state.isCancelled(runId) }

    private fun beginRun(
        token: BackgroundSyncCancellationToken?,
        requireNoForeground: Boolean,
        makeEvent: (Long) -> BackgroundSyncRunnerEvent,
    ): Long? {
        val acceptedRunId = lock.withLock {
            if (token?.isCancelled == true) return null
            if (requireNoForeground && (activeReservations.isNotEmpty() || hasActiveForegroundConnection())) {
                return null
            }
            val runId = nextRunId++
            if (nextRunId <= 0L) nextRunId = 1L
            val transition = transitionBackgroundSyncRunner(state, makeEvent(runId))
            state = transition.state
            if (transition.effects.contains(BackgroundSyncRunnerEffect.Accepted)) runId else null
        } ?: return null

        if (token != null && !token.bind { cancelRun(acceptedRunId) }) {
            finishRun(acceptedRunId)
            return null
        }
        return acceptedRunId
    }

    private fun cancelMatchingRun(expectedRunId: Long?) {
        val target = lock.withLock {
            if (expectedRunId != null && !state.matches(expectedRunId)) return
            val transition = transitionBackgroundSyncRunner(state, BackgroundSyncRunnerEvent.RequestCancel)
            state = transition.state
            state.cancelTarget
        }
        if (target != null) {
            dispatchStickyCancel(target.first, target.second)
        }
    }

    private fun setDrainHandle(runId: Long, handle: Long) {
        val cancelTarget = lock.withLock {
            val transition = transitionBackgroundSyncRunner(
                state,
                BackgroundSyncRunnerEvent.DrainHandleChanged(runId, handle),
            )
            state = transition.state
            if (transition.effects.any { it is BackgroundSyncRunnerEffect.CancelHandle }) {
                runId to handle
            } else {
                null
            }
        }
        if (cancelTarget != null) {
            dispatchStickyCancel(cancelTarget.first, cancelTarget.second)
        }
    }

    private fun registerOpenedHeadlessHandle(runId: Long, handle: Long): Boolean {
        val shouldCancel = lock.withLock {
            val transition = transitionBackgroundSyncRunner(
                state,
                BackgroundSyncRunnerEvent.HeadlessHandleOpened(runId, handle),
            )
            state = transition.state
            transition.effects.any { it is BackgroundSyncRunnerEffect.CancelHandle }
        }
        if (shouldCancel) {
            backend.cancelBackgroundSync(handle)
            markHandleStoppedRunning(runId)
            return false
        }
        return true
    }

    private fun markHandleStoppedRunning(runId: Long) {
        lock.withLock {
            val transition = transitionBackgroundSyncRunner(
                state,
                BackgroundSyncRunnerEvent.HandleStoppedRunning(runId),
            )
            state = transition.state
            if (cancelLoopActiveRunId == runId) cancelLoopActiveRunId = null
            condition.signalAll()
        }
    }

    private fun finishRun(runId: Long) {
        lock.withLock {
            val transition = transitionBackgroundSyncRunner(
                state,
                BackgroundSyncRunnerEvent.RunFinished(runId),
            )
            state = transition.state
            if (cancelLoopActiveRunId == runId) cancelLoopActiveRunId = null
            condition.signalAll()
        }
    }

    private fun dispatchStickyCancel(runId: Long, handle: Long) {
        backend.cancelBackgroundSync(handle)
        val shouldSpawn = lock.withLock {
            val current = state.cancelTarget
            if (current == null || current.first != runId || current.second != handle ||
                cancelLoopActiveRunId == runId
            ) {
                false
            } else {
                cancelLoopActiveRunId = runId
                true
            }
        }
        if (!shouldSpawn) return

        val thread = Thread(
            {
                while (true) {
                    val targetHandle = lock.withLock {
                        try {
                            condition.awaitNanos(TimeUnit.MILLISECONDS.toNanos(CANCEL_RETRY_INTERVAL_MS))
                        } catch (_: InterruptedException) {
                            Thread.currentThread().interrupt()
                            if (cancelLoopActiveRunId == runId) cancelLoopActiveRunId = null
                            return@withLock null
                        }
                        val current = state.cancelTarget
                        if (current == null || current.first != runId) {
                            if (cancelLoopActiveRunId == runId) cancelLoopActiveRunId = null
                            null
                        } else {
                            current.second
                        }
                    } ?: break
                    backend.cancelBackgroundSync(targetHandle)
                }
            },
            "tearleads-bg-cancel-$runId",
        )
        thread.isDaemon = true
        thread.start()
    }
}
