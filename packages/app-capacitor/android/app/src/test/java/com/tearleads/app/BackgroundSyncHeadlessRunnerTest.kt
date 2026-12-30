package com.tearleads.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class BackgroundSyncHeadlessRunnerTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun seedVault(engineDir: File, dbName: String) {
        engineDir.mkdirs()
        val hash = tearleadsSha256Hex(dbName)
        File(engineDir, "$hash.sqlite3").writeText("encrypted-sqlite")
    }

    private fun makeRunner(
        label: String,
        backend: StubEngineBackend = StubEngineBackend(),
        hasForeground: () -> Boolean = { false },
        foregroundHandles: () -> List<Long> = { emptyList() },
    ): Triple<File, BackgroundSyncStore, BackgroundSyncHeadlessRunner> {
        val engineDir = File(tempFolder.root, "engine-$label")
        val bgDir = File(tempFolder.root, "bg-sync-$label")
        val store = BackgroundSyncStore(bgDir, TearleadsNativeKeystore(InMemoryAndroidKeyBackend()))
        val runner = BackgroundSyncHeadlessRunner(
            engineDir = engineDir,
            backend = backend,
            store = store,
            hasActiveForegroundConnection = hasForeground,
            activeForegroundHandles = foregroundHandles,
        )
        return Triple(engineDir, store, runner)
    }

    @Test
    fun skipsWhenEmptyForegroundActiveOrMissingVaultAndDrainsOpenForegroundOnScheduledWakeup() {
        val backend = StubEngineBackend()
        var foregroundOpen = false
        val (engineDir, store, runner) = makeRunner(
            label = "skip",
            backend = backend,
            hasForeground = { foregroundOpen },
            foregroundHandles = { if (foregroundOpen) listOf(99L, 100L) else emptyList() },
        )

        assertEquals(BackgroundSyncOutcome.SKIPPED, runner.runHeadlessColdStart(BackgroundSyncTaskKind.PERIODIC).outcome)
        val profile = makeTestBackgroundSyncProfile()
        store.save(profile)
        assertEquals(BackgroundSyncOutcome.SKIPPED, runner.runHeadlessColdStart(BackgroundSyncTaskKind.PERIODIC).outcome)

        seedVault(engineDir, profile.dbName)
        foregroundOpen = true
        assertEquals(BackgroundSyncOutcome.SKIPPED, runner.runHeadlessColdStart(BackgroundSyncTaskKind.PERIODIC).outcome)
        assertTrue(backend.openedPersistent.isEmpty())

        // Waking with open foreground handles drains all of them via runScheduledSync
        // with wakeIfOffline + initialCrawl so a suspended live process still syncs.
        val drainedHandles = mutableListOf<Long>()
        val capturedReqs = mutableListOf<JSONObject>()
        backend.backgroundSyncHandler = { handle, reqBytes ->
            drainedHandles.add(handle)
            capturedReqs.add(JSONObject(String(reqBytes, Charsets.UTF_8)))
            """{"ok":true,"outcome":"settled","invalidatedSlices":["explorer"],"httpRequestsCompleted":1}"""
                .toByteArray(Charsets.UTF_8)
        }
        val summary = runner.runScheduledSync(BackgroundSyncTaskKind.PERIODIC)
        assertEquals(BackgroundSyncOutcome.SETTLED, summary.outcome)
        assertEquals(2L, summary.httpRequestsCompleted)
        assertEquals(listOf(99L, 100L), drainedHandles)
        assertTrue(capturedReqs.all { it.optBoolean("wakeIfOffline") && it.optBoolean("initialCrawl") })

        // Exit-grace drain does NOT set wakeIfOffline or initialCrawl.
        capturedReqs.clear()
        assertEquals(BackgroundSyncOutcome.SETTLED, runner.runExitGraceDrain().outcome)
        assertTrue(capturedReqs.all { !it.optBoolean("wakeIfOffline") && !it.optBoolean("initialCrawl") })
    }

    @Test
    fun coldStartResealsRenewedTokenNeverResurrectsClearedProfileAndReturnsErrorOnCorruptProfile() {
        val backend = StubEngineBackend()
        val (engineDir, store, runner) = makeRunner(label = "cold", backend = backend)
        val manifestJson = """{"version":1,"tier":"staging"}"""
        val profile = makeTestBackgroundSyncProfile(transparencyTrustManifestJson = manifestJson)
        seedVault(engineDir, profile.dbName)
        store.save(profile)

        var capturedRequest: JSONObject? = null
        backend.backgroundSyncHandler = { _, reqBytes ->
            capturedRequest = JSONObject(String(reqBytes, Charsets.UTF_8))
            """{"ok":true,"outcome":"settled","invalidatedSlices":["explorer"],"httpRequestsCompleted":3,"renewedAuthToken":"jwt-v2"}"""
                .toByteArray(Charsets.UTF_8)
        }
        val summary = runner.runHeadlessColdStart(BackgroundSyncTaskKind.PERIODIC)
        assertEquals(BackgroundSyncOutcome.SETTLED, summary.outcome)
        assertTrue(summary.renewedTokenPersisted)
        val req = capturedRequest!!
        assertEquals("cold_start", req.getString("mode"))
        assertEquals(true, req.getBoolean("initialCrawl"))
        assertEquals(manifestJson, req.getString("transparencyTrustManifestJson"))
        assertEquals(listOf(1L), backend.closedHandles)
        assertEquals("jwt-v2", store.load()!!.authToken)

        // Clearing mid-run prevents renewed token from resurrecting the profile.
        backend.backgroundSyncHandler = { _, _ ->
            store.clear()
            """{"ok":true,"outcome":"settled","invalidatedSlices":[],"httpRequestsCompleted":1,"renewedAuthToken":"jwt-ghost"}"""
                .toByteArray(Charsets.UTF_8)
        }
        val afterClear = runner.runHeadlessColdStart(BackgroundSyncTaskKind.PERIODIC)
        assertFalse(afterClear.renewedTokenPersisted)
        assertFalse(store.hasProfile())

        // Corrupt on-disk envelope reports OFFLINE_OR_ERROR rather than SKIPPED.
        val bgDir = File(tempFolder.root, "bg-sync-cold").apply { mkdirs() }
        File(bgDir, "profile.sealed").writeText("not-json")
        assertEquals(
            BackgroundSyncOutcome.OFFLINE_OR_ERROR,
            runner.runHeadlessColdStart(BackgroundSyncTaskKind.PERIODIC).outcome,
        )
    }

    @Test
    fun enforcesCancelRacesStickyRetryForegroundReservationsAndClearProfileAndCancel() {
        val backend = StubEngineBackend()
        val (engineDir, store, runner) = makeRunner(label = "races", backend = backend)
        val profile = makeTestBackgroundSyncProfile()
        seedVault(engineDir, profile.dbName)
        store.save(profile)

        // Pre-cancelled token aborts before opening DB.
        val preCancelled = BackgroundSyncCancellationToken().apply { cancel() }
        assertEquals(
            BackgroundSyncOutcome.CANCELLED,
            runner.runHeadlessColdStart(BackgroundSyncTaskKind.PERIODIC, token = preCancelled).outcome,
        )
        assertTrue(backend.openedPersistent.isEmpty())

        // clearProfileAndCancel racing during installBlobKey aborts before runBackgroundSync.
        val bgSyncRan = AtomicBoolean(false)
        backend.installBlobKeyHook = { runner.clearProfileAndCancel() }
        backend.backgroundSyncHandler = { _, _ ->
            bgSyncRan.set(true)
            """{"ok":true,"outcome":"settled"}""".toByteArray(Charsets.UTF_8)
        }
        assertEquals(
            BackgroundSyncOutcome.CANCELLED,
            runner.runHeadlessColdStart(BackgroundSyncTaskKind.PERIODIC).outcome,
        )
        assertFalse(bgSyncRan.get())
        assertFalse(store.hasProfile())

        // Reservation blocks headless start and throws when headless refuses to stop in time.
        backend.installBlobKeyHook = null
        store.save(profile)
        val token = runner.acquireForegroundReservation(timeoutMs = 1_000L)
        assertEquals(BackgroundSyncOutcome.SKIPPED, runner.runHeadlessColdStart(BackgroundSyncTaskKind.PERIODIC).outcome)
        runner.releaseForegroundReservation(token)

        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        backend.backgroundSyncHandler = { _, _ ->
            started.countDown()
            release.await(2, TimeUnit.SECONDS)
            """{"ok":true,"outcome":"cancelled"}""".toByteArray(Charsets.UTF_8)
        }
        val summaryRef = AtomicReference<BackgroundSyncRunSummary>()
        val worker = Thread {
            summaryRef.set(runner.runHeadlessColdStart(BackgroundSyncTaskKind.PERIODIC))
        }.apply { start() }
        assertTrue(started.await(2, TimeUnit.SECONDS))

        // Sticky cancel retries while waiting and throws on short timeout.
        assertThrows(TearleadsEngineStorageException::class.java) {
            runner.acquireForegroundReservation(timeoutMs = 70L)
        }
        assertTrue(backend.cancelCount(2L) >= 2)
        release.countDown()
        worker.join(2_000L)
        assertEquals(BackgroundSyncOutcome.CANCELLED, summaryRef.get().outcome)
        assertEquals(BackgroundSyncPhase.IDLE, runner.currentPhase)
    }

    @Test
    fun nativeSyncPollerEmitsPushEventsCancelOnCloseAndKeylessDeletePreservesTargetOnTimeout() {
        val engineDir = File(tempFolder.root, "engine-sync-poller")
        val backend = StubEngineBackend()
        backend.enableSyncResponses.addLast("""{"ok":true,"epoch":7}""".toByteArray(Charsets.UTF_8))
        backend.pollResponses.addLast(
            """{"closed":false,"epoch":7,"events":[{"type":"invalidateSlices","sliceKeys":["explorer"]}]}"""
                .toByteArray(Charsets.UTF_8),
        )
        backend.pollResponses.addLast("""{"closed":true,"epoch":7,"events":[]}""".toByteArray(Charsets.UTF_8))

        val pushLatch = CountDownLatch(1)
        val pushed = AtomicReference<Pair<String, String>>()
        var failReserve = false
        var reserveSeq = 0L
        val manager = TearleadsNativeEngineManager(
            engineDir = engineDir,
            backend = backend,
            onPushEvents = { connId, payload ->
                pushed.set(connId to payload)
                pushLatch.countDown()
            },
            beginExclusiveVaultAccess = {
                if (failReserve) throw TearleadsEngineStorageException(false, "headless busy")
                ++reserveSeq
            },
            endExclusiveVaultAccess = {},
        )

        val dbKey = Base64.getEncoder().encodeToString(ByteArray(32) { 0x11 })
        val blobKey = Base64.getEncoder().encodeToString(ByteArray(32) { 0x22 })
        val openParams = JSONObject()
            .put("dbName", "sync-vault-android")
            .put("cipher", "chacha20")
            .put("key", dbKey)
            .put("persistence", "opfs-sahpool")
            .put("blobKeyBase64", blobKey)
            .toString()
        assertTrue(JSONObject(manager.handleRequest("s1", "open", openParams)).getBoolean("ok"))
        assertEquals(listOf(1L), manager.activePersistentHandles())

        val enableRes = JSONObject(
            manager.handleRequest("s1", "enableNativeSync", """{"enabled":true}"""),
        )
        assertEquals(7L, enableRes.getLong("epoch"))
        assertTrue(pushLatch.await(2, TimeUnit.SECONDS))
        assertEquals("s1", pushed.get().first)
        assertTrue(pushed.get().second.contains("invalidateSlices"))

        // Keyless delete timing out preserves target and succeeds cleanly on retry.
        val dbFile = File(backend.openedPersistent[0].second)
        val blobDir = File(backend.openedPersistent[0].third)
        failReserve = true
        assertFalse(JSONObject(manager.handleRequest("s1", "delete", null)).getBoolean("ok"))
        assertTrue(dbFile.exists())

        failReserve = false
        val cancelsBeforeDelete = backend.cancelCount(1L)
        assertTrue(JSONObject(manager.handleRequest("s1", "delete", null)).getBoolean("ok"))
        assertEquals(cancelsBeforeDelete + 1, backend.cancelCount(1L))
        assertFalse(dbFile.exists())
        assertFalse(blobDir.exists())
        assertEquals(emptyList<Long>(), manager.activePersistentHandles())
    }
}
