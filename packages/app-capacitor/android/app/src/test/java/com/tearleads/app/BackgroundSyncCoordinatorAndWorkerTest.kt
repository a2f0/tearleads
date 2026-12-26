package com.tearleads.app

import androidx.work.ListenableWorker
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

private class RecordingWorkScheduler : BackgroundSyncWorkScheduler {
    val events = CopyOnWriteArrayList<String>()

    override fun schedulePeriodic(intervalMinutes: Long) {
        events.add("schedulePeriodic:$intervalMinutes")
    }

    override fun enqueueExitDrain() {
        events.add("enqueueExitDrain")
    }

    override fun cancelExitDrain() {
        events.add("cancelExitDrain")
    }

    override fun cancelAll() {
        events.add("cancelAll")
    }
}

class BackgroundSyncCoordinatorAndWorkerTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun makeProfileJson(): String = JSONObject()
        .put("apiOrigin", "https://api.example.test")
        .put("appKind", "documents")
        .put("authToken", "jwt-token-1")
        .put("blobKeyBase64", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
        .put("blobNamespace", "ns-test")
        .put("credentialsProtoBase64", "AQID")
        .put("dbName", "vault-coord")
        .put("deviceId", "dev-1")
        .put("issuedAtMs", 1_700_000_000_000L)
        .put("signingFingerprint", "fp-alice")
        .put("sqliteKey", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
        .put("userId", "user-1")
        .toString()

    private fun makeCoordinator(
        label: String,
        backend: StubEngineBackend = StubEngineBackend(),
    ): Triple<BackgroundSyncCoordinator, RecordingWorkScheduler, File> {
        val engineDir = File(tempFolder.root, "engine-$label").apply { mkdirs() }
        val bgDir = File(tempFolder.root, "bg-sync-$label")
        val store = BackgroundSyncStore(bgDir, TearleadsNativeKeystore(InMemoryAndroidKeyBackend()))
        val scheduler = RecordingWorkScheduler()
        return Triple(BackgroundSyncCoordinator(engineDir, backend, store, scheduler), scheduler, engineDir)
    }

    @Test
    fun cancellingWorkerCoroutineImmediatelyCancelsBlockedRustBackgroundSync() = runBlocking {
        val entered = CountDownLatch(1)
        val unblocked = CountDownLatch(1)
        val backend = StubEngineBackend().apply {
            onCancelHook = { unblocked.countDown() }
        }
        backend.backgroundSyncHandler = { _, _ ->
            entered.countDown()
            val cancelledInTime = unblocked.await(3, TimeUnit.SECONDS)
            val outcome = if (cancelledInTime) "cancelled" else "settled"
            """{"ok":true,"outcome":"$outcome"}""".toByteArray(Charsets.UTF_8)
        }

        val (coordinator, _, _) = makeCoordinator("worker-cancel", backend)
        coordinator.attachEngineProvider(
            hasOpenPersistentConnection = { true },
            activePersistentHandles = { listOf(42L) },
        )
        coordinator.markAppBackgrounded()

        val sawCancellation = AtomicBoolean(false)
        val job = launch(Dispatchers.Default) {
            try {
                runCancellableBackgroundWork(BackgroundSyncTaskKind.PERIODIC) { kind, token ->
                    coordinator.executeWork(kind, token)
                }
            } catch (cancelled: CancellationException) {
                sawCancellation.set(true)
                throw cancelled
            }
        }

        assertTrue("worker never entered runBackgroundSync", entered.await(2, TimeUnit.SECONDS))
        job.cancel()
        job.join()

        assertTrue("expected CancellationException on worker cancel", sawCancellation.get())
        assertTrue("Rust cancelBackgroundSync must be called while blocked", backend.cancelCount(42L) >= 1)
    }

    @Test
    fun mapsOutcomesToWorkManagerResultsWithoutRetryingExitDrain() {
        val cases = listOf(
            Triple(BackgroundSyncTaskKind.PERIODIC, BackgroundSyncOutcome.SETTLED, ListenableWorker.Result.success()),
            Triple(BackgroundSyncTaskKind.PERIODIC, BackgroundSyncOutcome.SKIPPED, ListenableWorker.Result.success()),
            Triple(BackgroundSyncTaskKind.PERIODIC, BackgroundSyncOutcome.BUDGET_EXHAUSTED, ListenableWorker.Result.retry()),
            Triple(BackgroundSyncTaskKind.PERIODIC, BackgroundSyncOutcome.OFFLINE_OR_ERROR, ListenableWorker.Result.retry()),
            Triple(BackgroundSyncTaskKind.PERIODIC, BackgroundSyncOutcome.SIGN_IN_REQUIRED, ListenableWorker.Result.failure()),
            Triple(BackgroundSyncTaskKind.PERIODIC, BackgroundSyncOutcome.CANCELLED, ListenableWorker.Result.failure()),
            Triple(BackgroundSyncTaskKind.EXIT_DRAIN, BackgroundSyncOutcome.SETTLED, ListenableWorker.Result.success()),
            Triple(BackgroundSyncTaskKind.EXIT_DRAIN, BackgroundSyncOutcome.BUDGET_EXHAUSTED, ListenableWorker.Result.success()),
            Triple(BackgroundSyncTaskKind.EXIT_DRAIN, BackgroundSyncOutcome.OFFLINE_OR_ERROR, ListenableWorker.Result.success()),
            Triple(BackgroundSyncTaskKind.EXIT_DRAIN, BackgroundSyncOutcome.SIGN_IN_REQUIRED, ListenableWorker.Result.failure()),
            Triple(BackgroundSyncTaskKind.EXIT_DRAIN, BackgroundSyncOutcome.CANCELLED, ListenableWorker.Result.failure()),
        )
        for ((kind, outcome, expected) in cases) {
            assertEquals("$kind/$outcome", expected, mapBackgroundSyncOutcomeToWorkerResult(kind, outcome))
        }
    }

    @Test
    fun fencesStaleStopCallbacksCancelsQueuedExitDrainOnResumeAndSkipsForegroundExitDrain() {
        val backend = StubEngineBackend()
        val (coordinator, scheduler, _) = makeCoordinator("lifecycle", backend)
        coordinator.publishProfile(makeProfileJson())
        coordinator.attachEngineProvider(
            hasOpenPersistentConnection = { true },
            activePersistentHandles = { listOf(7L) },
        )
        scheduler.events.clear()

        // Rapid stop -> resume before async stop executes must ignore stale generation.
        val staleGen = coordinator.markAppBackgrounded()
        coordinator.onAppForegrounded()
        coordinator.scheduleOnAppBackgrounded(staleGen)
        assertEquals(listOf("cancelExitDrain"), scheduler.events.toList())

        // Exit drain starting while app is foregrounded skips immediately without calling Rust.
        val skipped = coordinator.executeWork(
            BackgroundSyncTaskKind.EXIT_DRAIN,
            BackgroundSyncCancellationToken(),
        )
        assertEquals(BackgroundSyncOutcome.SKIPPED, skipped.outcome)

        // Genuine backgrounding schedules periodic + exit drain, and resume cancels queued exit drain.
        scheduler.events.clear()
        val liveGen = coordinator.markAppBackgrounded()
        coordinator.scheduleOnAppBackgrounded(liveGen)
        assertEquals(listOf("schedulePeriodic:15", "enqueueExitDrain"), scheduler.events.toList())

        coordinator.onAppForegrounded()
        assertEquals("cancelExitDrain", scheduler.events.last())
    }

    @Test
    fun enforcesProviderTokenReplacementAndPublishVersusClear() {
        val backend = StubEngineBackend()
        val (coordinator, scheduler, engineDir) = makeCoordinator("tokens", backend)
        val profileJson = makeProfileJson()
        val hash = tearleadsSha256Hex("vault-coord")
        File(engineDir, "$hash.sqlite3").writeText("encrypted")

        // Replacing provider token prevents stale detach from dropping active foreground handle.
        val token1 = coordinator.attachEngineProvider(
            hasOpenPersistentConnection = { true },
            activePersistentHandles = { listOf(11L) },
        )
        val token2 = coordinator.attachEngineProvider(
            hasOpenPersistentConnection = { true },
            activePersistentHandles = { listOf(22L) },
        )
        coordinator.detachEngineProvider(token1)

        val drainedHandles = mutableListOf<Long>()
        backend.backgroundSyncHandler = { handle, _ ->
            drainedHandles.add(handle)
            """{"ok":true,"outcome":"settled"}""".toByteArray(Charsets.UTF_8)
        }
        coordinator.publishProfile(profileJson)
        coordinator.markAppBackgrounded()
        coordinator.executeWork(BackgroundSyncTaskKind.PERIODIC, BackgroundSyncCancellationToken())
        assertEquals(listOf(22L), drainedHandles)

        // Detaching active token2 switches scheduled periodic work to cold_start.
        coordinator.detachEngineProvider(token2)
        val coldReqs = mutableListOf<JSONObject>()
        backend.backgroundSyncHandler = { _, reqBytes ->
            coldReqs.add(JSONObject(String(reqBytes, Charsets.UTF_8)))
            """{"ok":true,"outcome":"settled"}""".toByteArray(Charsets.UTF_8)
        }
        coordinator.executeWork(BackgroundSyncTaskKind.PERIODIC, BackgroundSyncCancellationToken())
        assertEquals("cold_start", coldReqs.single().getString("mode"))

        // Clear cancels work and removes profile; subsequent publish re-schedules cleanly.
        scheduler.events.clear()
        coordinator.clearProfile()
        assertFalse(coordinator.statusPayload()["hasProfile"] as Boolean)
        assertTrue(scheduler.events.contains("cancelAll"))

        scheduler.events.clear()
        coordinator.publishProfile(profileJson)
        assertTrue(coordinator.statusPayload()["hasProfile"] as Boolean)
        assertEquals(listOf("schedulePeriodic:15"), scheduler.events.toList())
    }
}
