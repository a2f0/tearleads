package com.tearleads.app

import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.lang.reflect.Modifier
import java.util.Base64

private class StubSqliteBackend : TearleadsSqliteBackend {
    var nextHandle = 1L
    val openedMemoryHandles = mutableListOf<Long>()
    val openedPersistent = mutableListOf<Triple<Long, String, ByteArray>>()
    val closedHandles = mutableListOf<Long>()
    val lastExecJson = mutableMapOf<Long, String>()
    var nextExecRowsJson = "[{\"value\":42}]"
    var failNextPersistentOpen = false

    override fun openMemory(): Long {
        val handle = nextHandle++
        openedMemoryHandles.add(handle)
        return handle
    }

    override fun openPersistent(databaseFile: String, key: ByteArray): Long {
        if (failNextPersistentOpen) {
            failNextPersistentOpen = false
            throw TearleadsEngineStorageException(false, "Simulated persistent open failure")
        }
        val handle = nextHandle++
        openedPersistent.add(Triple(handle, databaseFile, key.copyOf()))
        File(databaseFile).writeText("encrypted-sqlite")
        return handle
    }

    override fun exec(handle: Long, requestJson: ByteArray): ByteArray {
        lastExecJson[handle] = String(requestJson, Charsets.UTF_8)
        return nextExecRowsJson.toByteArray(Charsets.UTF_8)
    }

    override fun close(handle: Long) {
        closedHandles.add(handle)
    }
}

class TearleadsEnginePluginTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun blobStoreWritesReadsRangesStreamsAndPreventsTraversal() {
        val blobsDir = File(tempFolder.root, "blobs")
        val store = TearleadsNativeBlobStore(blobsDir)

        assertEquals(TearleadsBlobStatResult(false, 0L), store.stat("ns", "missing"))
        assertNull(store.readRange("ns", "missing"))

        val payload = "hello native capacitor blob world".toByteArray(Charsets.UTF_8)
        store.writeBytes("../escape", "../../secret.bin", payload)

        val stat = store.stat("../escape", "../../secret.bin")
        assertEquals(TearleadsBlobStatResult(true, payload.size.toLong()), stat)
        assertEquals(listOf(tearleadsSha256Hex("../escape")), blobsDir.list()?.toList())

        val range = store.readRange("../escape", "../../secret.bin", 6L, 6L)
        assertNotNull(range)
        assertEquals(payload.size.toLong(), range!!.totalByteLength)
        assertArrayEquals("native".toByteArray(Charsets.UTF_8), range.bytes)

        val uploadId = store.beginWrite("stream", "big")
        store.appendChunk(uploadId, "part1-".toByteArray(Charsets.UTF_8))
        store.appendChunk(uploadId, "part2".toByteArray(Charsets.UTF_8))
        store.commitWrite(uploadId)

        val streamed = store.readRange("stream", "big")
        assertArrayEquals("part1-part2".toByteArray(Charsets.UTF_8), streamed?.bytes)

        store.deleteBytes("stream", "big")
        assertNull(store.readRange("stream", "big"))
    }

    @Test
    fun blobStoreEnforcesUploadLimitsIdleExpiryAndWipe() {
        var now = 1_000L
        val blobsDir = File(tempFolder.root, "blobs")
        val store = TearleadsNativeBlobStore(
            blobsDir = blobsDir,
            maxUploadBytes = 10L,
            uploadIdleTimeoutMs = 500L,
            nowMs = { now },
        )

        val uploadA = store.beginWrite("ns", "a")
        assertThrows(TearleadsEngineStorageException::class.java) {
            store.appendChunk(uploadA, ByteArray(11))
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            store.commitWrite(uploadA)
        }

        val uploadB = store.beginWrite("ns", "b")
        now += 600L
        assertThrows(TearleadsEngineStorageException::class.java) {
            store.appendChunk(uploadB, byteArrayOf(1))
        }

        store.writeBytes("ns", "small", "abc".toByteArray(Charsets.UTF_8))
        assertThrows(TearleadsEngineStorageException::class.java) {
            store.readRange("ns", "small", 0L, TearleadsNativeBlobStore.MAX_READ_BYTES + 1L)
        }

        store.wipeAll()
        assertFalse(blobsDir.exists())
        assertFalse(tearleadsDirectoryHasFiles(blobsDir))
    }

    @Test
    fun deriveNativeSqliteKeyRequiresCanonical32ByteBase64Or64Hex() {
        val raw = ByteArray(32) { it.toByte() }
        val base64Key = Base64.getEncoder().encodeToString(raw)
        assertArrayEquals(raw, deriveNativeSqliteKey(base64Key))

        val hexKey = raw.joinToString("") { String.format("%02x", it.toInt() and 0xff) }
        assertArrayEquals(raw, deriveNativeSqliteKey(hexKey))

        assertThrows(TearleadsEngineStorageException::class.java) {
            deriveNativeSqliteKey("weak-passphrase")
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            deriveNativeSqliteKey(" $base64Key ")
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            deriveNativeSqliteKey("a".repeat(63))
        }
    }

    @Test
    fun sqliteManagerHandlesCloseThenDeleteReloadEvictionAndWipe() {
        val sqliteDir = File(tempFolder.root, "sqlite")
        val backend = StubSqliteBackend()
        var blobsWiped = false
        val manager = TearleadsNativeSqliteManager(
            sqliteDir = sqliteDir,
            backend = backend,
            onWipeBlobs = { blobsWiped = true },
        )
        val key = Base64.getEncoder().encodeToString(ByteArray(32) { 0xAB.toByte() })

        val ping = JSONObject(manager.handleRequest("c1", "ping", null))
        assertTrue(ping.getBoolean("ok"))
        assertEquals("pong", ping.getString("message"))

        val initParams = JSONObject()
            .put("dbName", "vault-1")
            .put("cipher", "chacha20")
            .put("key", key)
            .put("persistence", "opfs-sahpool")
            .toString()
        assertTrue(JSONObject(manager.handleRequest("c1", "init", initParams)).getBoolean("ok"))
        assertEquals(1, backend.openedPersistent.size)
        val dbFile = File(backend.openedPersistent[0].second)
        assertTrue(dbFile.exists())

        val execRes = JSONObject(
            manager.handleRequest(
                "c1",
                "exec",
                "{\"sql\":\"SELECT 42 AS value\",\"rowMode\":\"object\"}",
            ),
        )
        assertTrue(execRes.getBoolean("ok"))
        assertEquals(42, execRes.getJSONArray("rows").getJSONObject(0).getInt("value"))

        // Reload on a new connection evicts the stale open handle for the same DB file.
        assertTrue(JSONObject(manager.handleRequest("c2", "init", initParams)).getBoolean("ok"))
        assertEquals(listOf(1L), backend.closedHandles)

        // Close followed by delete on the same connectionId still removes the encrypted DB file.
        manager.handleRequest("c2", "close", null)
        assertEquals(listOf(1L, 2L), backend.closedHandles)
        assertTrue(dbFile.exists())

        assertTrue(JSONObject(manager.handleRequest("c2", "delete", null)).getBoolean("ok"))
        assertFalse(dbFile.exists())

        // wipeStorage refuses if connection holds an open persistent database, succeeds after close.
        manager.handleRequest("c3", "init", initParams)
        val deniedWipe = JSONObject(manager.handleRequest("c3", "wipeStorage", null))
        assertFalse(deniedWipe.getBoolean("ok"))
        assertFalse(blobsWiped)

        manager.handleRequest("c3", "close", null)
        val okWipe = JSONObject(manager.handleRequest("c3", "wipeStorage", null))
        assertTrue(okWipe.getBoolean("ok"))
        assertTrue(blobsWiped)
        assertFalse(sqliteDir.exists())
    }

    @Test
    fun sqliteManagerRejectsMemoryHandlesOverCapAndPreservesOpenHandleOnInvalidInit() {
        val sqliteDir = File(tempFolder.root, "sqlite")
        val backend = StubSqliteBackend()
        val manager = TearleadsNativeSqliteManager(sqliteDir = sqliteDir, backend = backend)

        for (i in 1..16) {
            val res = JSONObject(
                manager.handleRequest(
                    "mem-$i",
                    "init",
                    "{\"dbName\":\"m$i\",\"cipher\":\"chacha20\",\"key\":\"\",\"persistence\":\"memory\"}",
                ),
            )
            assertTrue(res.getBoolean("ok"))
        }
        val overflow = JSONObject(
            manager.handleRequest(
                "mem-17",
                "init",
                "{\"dbName\":\"m17\",\"cipher\":\"chacha20\",\"key\":\"\",\"persistence\":\"memory\"}",
            ),
        )
        assertFalse(overflow.getBoolean("ok"))
        assertEquals(emptyList<Long>(), backend.closedHandles)

        val badInit = JSONObject(
            manager.handleRequest(
                "mem-1",
                "init",
                "{\"dbName\":\"bad\",\"cipher\":\"aes\",\"key\":\"bad\",\"persistence\":\"opfs-sahpool\"}",
            ),
        )
        assertFalse(badInit.getBoolean("ok"))
        assertEquals(emptyList<Long>(), backend.closedHandles)
        val stillWorks = JSONObject(manager.handleRequest("mem-1", "exec", "{\"sql\":\"SELECT 1\"}"))
        assertTrue(stillWorks.getBoolean("ok"))
    }

    @Test
    fun sqliteManagerDeleteSurfacesUnlinkFailure() {
        val sqliteDir = File(tempFolder.root, "sqlite-unlink-fail")
        val backend = StubSqliteBackend()
        val manager = TearleadsNativeSqliteManager(sqliteDir = sqliteDir, backend = backend)
        val key = Base64.getEncoder().encodeToString(ByteArray(32) { 0x11.toByte() })
        val initParams = JSONObject()
            .put("dbName", "stuck-db")
            .put("cipher", "chacha20")
            .put("key", key)
            .put("persistence", "opfs-sahpool")
            .toString()
        manager.handleRequest("c1", "init", initParams)
        val dbFile = File(backend.openedPersistent[0].second)
        manager.handleRequest("c1", "close", null)

        // Replace DB file with a non-empty directory so Files.deleteIfExists throws DirectoryNotEmptyException.
        assertTrue(dbFile.delete())
        assertTrue(dbFile.mkdirs())
        File(dbFile, "blocker").writeText("keep")

        val delRes = JSONObject(manager.handleRequest("c1", "delete", null))
        assertFalse(delRes.getBoolean("ok"))
    }

    @Test
    fun failedPersistentReinitClearsPreviousRememberedFilePath() {
        val sqliteDir = File(tempFolder.root, "sqlite-reinit-fail")
        val backend = StubSqliteBackend()
        val manager = TearleadsNativeSqliteManager(sqliteDir = sqliteDir, backend = backend)
        val key = Base64.getEncoder().encodeToString(ByteArray(32) { 0x22.toByte() })
        val initA = JSONObject()
            .put("dbName", "vault-a")
            .put("cipher", "chacha20")
            .put("key", key)
            .put("persistence", "opfs-sahpool")
            .toString()
        val initB = JSONObject()
            .put("dbName", "vault-b")
            .put("cipher", "chacha20")
            .put("key", key)
            .put("persistence", "opfs-sahpool")
            .toString()

        manager.handleRequest("shared-conn", "init", initA)
        val vaultAFile = File(backend.openedPersistent[0].second)
        assertTrue(vaultAFile.exists())

        backend.failNextPersistentOpen = true
        val failRes = JSONObject(manager.handleRequest("shared-conn", "init", initB))
        assertFalse(failRes.getBoolean("ok"))

        val delRes = JSONObject(manager.handleRequest("shared-conn", "delete", null))
        assertTrue(delRes.getBoolean("ok"))
        assertTrue(vaultAFile.exists())
    }

    @Test
    fun parseOptionalLongRejectsBooleansAndFractions() {
        assertNull(parseOptionalLong(JSONObject(), "offset"))
        assertEquals(123L, parseOptionalLong(JSONObject().put("offset", 123), "offset"))
        assertThrows(TearleadsEngineStorageException::class.java) {
            parseOptionalLong(JSONObject().put("offset", true), "offset")
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            parseOptionalLong(JSONObject().put("offset", 1.5), "offset")
        }
    }

    @Test
    fun exposesTheMethodsTheWebLayerCalls() {
        val plugin = TearleadsEnginePlugin::class.java
        assertEquals("TearleadsEngine", plugin.getAnnotation(CapacitorPlugin::class.java)?.name)
        val methods = plugin.declaredMethods
            .filter { it.isAnnotationPresent(PluginMethod::class.java) }
            .map { it.name }
            .sorted()
        assertEquals(
            listOf(
                "blobDelete",
                "blobRead",
                "blobStat",
                "blobWrite",
                "blobWriteAbort",
                "blobWriteBegin",
                "blobWriteChunk",
                "blobWriteCommit",
                "engineRpc",
                "getCapabilities",
                "keystoreDelete",
                "keystoreEnsure",
                "keystoreUnwrap",
                "keystoreWrap",
                "sqliteRpc",
                "storageWipe",
            ),
            methods,
        )
    }

    @Test
    fun nativeJniBridgesExposeStaticExternalEntrypointsExpectedByCShim() {
        assertEquals(
            "com.tearleads.app.TearleadsNativeSqliteBridge",
            TearleadsNativeSqliteBridge::class.java.name,
        )
        assertEquals(
            "com.tearleads.app.TearleadsNativeEngineBridge",
            TearleadsNativeEngineBridge::class.java.name,
        )
        val sqliteNativeMethods = TearleadsNativeSqliteBridge::class.java.declaredMethods
            .filter { Modifier.isStatic(it.modifiers) && Modifier.isNative(it.modifiers) }
            .map { it.name }
            .sorted()
        assertEquals(
            listOf(
                "nativeAbiVersion",
                "nativeSqliteClose",
                "nativeSqliteExec",
                "nativeSqliteOpenMemory",
                "nativeSqliteOpenPersistent",
            ),
            sqliteNativeMethods,
        )
        val engineNativeMethods = TearleadsNativeEngineBridge::class.java.declaredMethods
            .filter { Modifier.isStatic(it.modifiers) && Modifier.isNative(it.modifiers) }
            .map { it.name }
            .sorted()
        assertEquals(
            listOf(
                "nativeAbiVersion",
                "nativeEngineCall",
                "nativeEngineClose",
                "nativeEngineOpenMemory",
                "nativeEngineOpenPersistent",
            ),
            engineNativeMethods,
        )
    }
}
