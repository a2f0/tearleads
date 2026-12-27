package com.tearleads.app

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64

private fun decodeProtoRpcMethod(requestBytes: ByteArray): String? {
    val cursor = ProtoCursor(requestBytes)
    return try {
        while (cursor.hasMore()) {
            val tag = cursor.readVarint()
            val fieldNumber = (tag ushr 3).toInt()
            val wireType = (tag and 0x07).toInt()
            if (fieldNumber == 1 && wireType == 2) {
                return String(cursor.readLengthDelimited(), Charsets.UTF_8)
            }
            cursor.skipField(wireType)
        }
        null
    } catch (_: TearleadsEngineStorageException) {
        null
    }
}

internal class StubEngineBackend : TearleadsEngineBackend {
    var nextHandle = 1L
    val openedMemoryHandles = mutableListOf<Long>()
    val openedPersistent = mutableListOf<Triple<Long, String, String>>()
    val closedHandles = mutableListOf<Long>()
    val calledRequests = mutableListOf<Pair<Long, ByteArray>>()
    var failInstallBlobKey = false
    var failNextPersistentOpen = false
    val enableSyncResponses = ArrayDeque<ByteArray>()
    val pollResponses = ArrayDeque<ByteArray>()
    var backgroundSyncHandler: ((Long, ByteArray) -> ByteArray)? = null
    var installBlobKeyHook: ((Long) -> Unit)? = null
    var onCancelHook: ((Long) -> Unit)? = null
    val cancelledHandles = mutableListOf<Long>()
    private val lock = Any()

    override fun openMemory(): Long = synchronized(lock) {
        val handle = nextHandle++
        openedMemoryHandles.add(handle)
        handle
    }

    override fun openPersistent(
        databaseFile: String,
        key: ByteArray,
        blobDirectory: String,
    ): Long {
        if (failNextPersistentOpen) {
            failNextPersistentOpen = false
            throw TearleadsEngineStorageException(false, "Simulated engine open failure")
        }
        assertTrue("blobDirectory must exist before openPersistent", File(blobDirectory).isDirectory)
        val handle = synchronized(lock) {
            val h = nextHandle++
            openedPersistent.add(Triple(h, databaseFile, blobDirectory))
            h
        }
        File(databaseFile).writeText("encrypted-engine-db")
        File(blobDirectory, "blob-marker").writeText("ciphertext")
        return handle
    }

    override fun callProto(handle: Long, requestBytes: ByteArray): ByteArray {
        val copy = requestBytes.copyOf()
        synchronized(lock) { calledRequests.add(handle to copy) }
        if (decodeProtoRpcMethod(copy) == INSTALL_BLOB_KEY_PROTO_METHOD) {
            installBlobKeyHook?.invoke(handle)
            if (failInstallBlobKey) {
                val errMsg = "blob key rejected".toByteArray(Charsets.UTF_8)
                val errOut = java.io.ByteArrayOutputStream()
                errOut.write(0x08)
                errOut.write(0x02)
                writeProtoBytesField(errOut, 2, errMsg)
                val respOut = java.io.ByteArrayOutputStream()
                writeProtoBytesField(respOut, 2, errOut.toByteArray())
                return respOut.toByteArray()
            }
            val respOut = java.io.ByteArrayOutputStream()
            writeProtoBytesField(respOut, 1, byteArrayOf(0x08, 0x01))
            return respOut.toByteArray()
        }
        val respOut = java.io.ByteArrayOutputStream()
        writeProtoBytesField(respOut, 1, "proto-ok".toByteArray(Charsets.UTF_8))
        return respOut.toByteArray()
    }

    override fun close(handle: Long) {
        synchronized(lock) { closedHandles.add(handle) }
    }

    override fun enableNativeSync(handle: Long, configJson: ByteArray): ByteArray = synchronized(lock) {
        if (enableSyncResponses.isNotEmpty()) {
            enableSyncResponses.removeFirst()
        } else {
            """{"ok":true,"epoch":1}""".toByteArray(Charsets.UTF_8)
        }
    }

    override fun pollEvents(handle: Long, expectedEpoch: Long, timeoutMs: Int): ByteArray =
        synchronized(lock) {
            if (pollResponses.isNotEmpty()) {
                pollResponses.removeFirst()
            } else {
                """{"closed":true,"epoch":$expectedEpoch,"events":[]}""".toByteArray(Charsets.UTF_8)
            }
        }

    override fun runBackgroundSync(handle: Long, requestJson: ByteArray): ByteArray {
        val handler = backgroundSyncHandler
        if (handler != null) return handler(handle, requestJson)
        return """{"ok":true,"outcome":"settled","invalidatedSlices":[],"httpRequestsCompleted":0}"""
            .toByteArray(Charsets.UTF_8)
    }

    override fun cancelBackgroundSync(handle: Long): Boolean {
        synchronized(lock) { cancelledHandles.add(handle) }
        onCancelHook?.invoke(handle)
        return true
    }

    fun cancelCount(handle: Long): Int = synchronized(lock) {
        cancelledHandles.count { it == handle }
    }
}

class TearleadsNativeEngineManagerTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun managesPersistentOpenInstallBlobKeyCallReloadDeleteAndWipe() {
        val engineDir = File(tempFolder.root, "engine")
        val backend = StubEngineBackend()
        var siblingWiped = false
        val manager = TearleadsNativeEngineManager(
            engineDir = engineDir,
            backend = backend,
            onWipeSiblingStorage = { siblingWiped = true },
        )
        val dbKey = Base64.getEncoder().encodeToString(ByteArray(32) { 0xAB.toByte() })
        val blobKey = Base64.getEncoder().encodeToString(ByteArray(32) { 0xCD.toByte() })

        val ping = JSONObject(manager.handleRequest("e1", "ping", null))
        assertTrue(ping.getBoolean("ok"))
        assertEquals("pong", ping.getString("message"))

        val openParams = JSONObject()
            .put("dbName", "vault-android")
            .put("cipher", "chacha20")
            .put("key", dbKey)
            .put("persistence", "opfs-sahpool")
            .put("blobKeyBase64", blobKey)
            .put("blobNamespace", "scope-android")
            .toString()
        val openRes = JSONObject(manager.handleRequest("e1", "open", openParams))
        assertTrue(openRes.getBoolean("ok"))
        assertEquals(1, backend.openedPersistent.size)
        val dbFile = File(backend.openedPersistent[0].second)
        val blobDir = File(backend.openedPersistent[0].third)
        assertTrue(dbFile.exists())
        assertTrue(blobDir.isDirectory)
        assertTrue(
            backend.calledRequests.any {
                decodeProtoRpcMethod(it.second) == INSTALL_BLOB_KEY_PROTO_METHOD
            },
        )

        val protoReq = encodeProtoRpcRequest(
            "tearleads.engine.v1.EngineSystemService/GetVersion",
            ByteArray(0),
        )
        val callRes = JSONObject(
            manager.handleRequest(
                "e1",
                "callProto",
                JSONObject()
                    .put("requestBase64", Base64.getEncoder().encodeToString(protoReq))
                    .toString(),
            ),
        )
        assertTrue(callRes.getBoolean("ok"))
        val decodedResp = Base64.getDecoder().decode(callRes.getString("responseBase64"))
        assertTrue(String(decodedResp, Charsets.UTF_8).contains("proto-ok"))

        // Reload on a new connection ID evicts stale handle for the same DB file.
        assertTrue(JSONObject(manager.handleRequest("e2", "open", openParams)).getBoolean("ok"))
        assertEquals(listOf(1L), backend.closedHandles)

        // Close followed by delete removes both DB file and blob directory.
        assertTrue(JSONObject(manager.handleRequest("e2", "close", null)).getBoolean("ok"))
        assertEquals(listOf(1L, 2L), backend.closedHandles)
        assertTrue(JSONObject(manager.handleRequest("e2", "delete", null)).getBoolean("ok"))
        assertFalse(dbFile.exists())
        assertFalse(blobDir.exists())

        // wipeStorage refuses while persistent engine is open, succeeds after close.
        assertTrue(JSONObject(manager.handleRequest("e3", "open", openParams)).getBoolean("ok"))
        val deniedWipe = JSONObject(manager.handleRequest("e3", "wipeStorage", null))
        assertFalse(deniedWipe.getBoolean("ok"))
        assertFalse(siblingWiped)

        manager.handleRequest("e3", "close", null)
        val okWipe = JSONObject(manager.handleRequest("e3", "wipeStorage", null))
        assertTrue(okWipe.getBoolean("ok"))
        assertTrue(siblingWiped)
        assertFalse(engineDir.exists())
    }

    @Test
    fun closesHandleWhenInstallBlobKeyFailsAndEnforcesMemoryCap() {
        val engineDir = File(tempFolder.root, "engine-fail")
        val backend = StubEngineBackend()
        val manager = TearleadsNativeEngineManager(engineDir = engineDir, backend = backend)

        backend.failInstallBlobKey = true
        val failedMem = JSONObject(
            manager.handleRequest(
                "m-fail",
                "open",
                "{\"dbName\":\"m\",\"cipher\":\"chacha20\",\"key\":\"\",\"persistence\":\"memory\"}",
            ),
        )
        assertFalse(failedMem.getBoolean("ok"))
        assertEquals(listOf(1L), backend.closedHandles)

        backend.failInstallBlobKey = false
        for (i in 1..16) {
            val res = JSONObject(
                manager.handleRequest(
                    "mem-$i",
                    "open",
                    "{\"dbName\":\"m$i\",\"cipher\":\"chacha20\",\"key\":\"\",\"persistence\":\"memory\"}",
                ),
            )
            assertTrue(res.getBoolean("ok"))
        }
        val overflow = JSONObject(
            manager.handleRequest(
                "mem-17",
                "open",
                "{\"dbName\":\"m17\",\"cipher\":\"chacha20\",\"key\":\"\",\"persistence\":\"memory\"}",
            ),
        )
        assertFalse(overflow.getBoolean("ok"))
    }

    @Test
    fun deletesUnopenedPersistentDatabaseByDbNameWithoutKeyAndRefusesWhileOpen() {
        val engineDir = File(tempFolder.root, "engine-unopened-delete")
        val backend = StubEngineBackend()
        val manager = TearleadsNativeEngineManager(engineDir = engineDir, backend = backend)
        val key = Base64.getEncoder().encodeToString(ByteArray(32) { 0x22.toByte() })
        val blobKey = Base64.getEncoder().encodeToString(ByteArray(32) { 0x33.toByte() })

        fun openVault(connId: String, name: String) {
            val params = JSONObject()
                .put("dbName", name)
                .put("cipher", "chacha20")
                .put("key", key)
                .put("persistence", "opfs-sahpool")
                .put("blobKeyBase64", blobKey)
                .put("blobNamespace", "ns-$name")
                .toString()
            assertTrue(JSONObject(manager.handleRequest(connId, "open", params)).getBoolean("ok"))
        }

        openVault("c-active", "active-android")
        openVault("c-inactive", "inactive-android")
        assertTrue(JSONObject(manager.handleRequest("c-inactive", "close", null)).getBoolean("ok"))

        val inactiveHash = tearleadsSha256Hex("inactive-android")
        val inactiveDb = File(engineDir, "$inactiveHash.sqlite3")
        val inactiveBlobs = File(engineDir, "$inactiveHash.blobs")
        inactiveDb.writeText("corrupt-db")
        File(inactiveBlobs, "b1").writeText("blob")
        assertTrue(inactiveDb.exists())
        assertTrue(inactiveBlobs.exists())

        fun deleteByDbName(connId: String, name: String): Boolean =
            JSONObject(
                manager.handleRequest(
                    connId,
                    "delete",
                    JSONObject().put("dbName", name).toString(),
                ),
            ).getBoolean("ok")

        assertTrue(deleteByDbName("c-purge", "inactive-android"))
        assertFalse(inactiveDb.exists())
        assertFalse(inactiveBlobs.exists())

        assertFalse(deleteByDbName("c-purge-active", "active-android"))
        assertFalse(deleteByDbName("c-purge-empty", ""))
    }

    @Test
    fun protoWireEncodesInstallBlobKeyExactBytesAndRejectsMalformedResponses() {
        val key = ByteArray(32) { 0x11.toByte() }
        val ns = "ns"
        val encoded = encodeInstallBlobKeyRpcRequest(key, ns)
        val methodBytes = INSTALL_BLOB_KEY_PROTO_METHOD.toByteArray(Charsets.UTF_8)
        val expectedPayload = byteArrayOf(0x0A, 32) + key + byteArrayOf(0x12, 2, 'n'.code.toByte(), 's'.code.toByte())
        val expected = byteArrayOf(0x0A, methodBytes.size.toByte()) +
            methodBytes +
            byteArrayOf(0x12, expectedPayload.size.toByte()) +
            expectedPayload
        assertArrayEquals(expected, encoded)
        assertEquals(INSTALL_BLOB_KEY_PROTO_METHOD, decodeProtoRpcMethod(encoded))

        // Multi-byte varint payload length (>= 128 bytes).
        val longNs = "a".repeat(160)
        val longEncoded = encodeInstallBlobKeyRpcRequest(key, longNs)
        assertEquals(INSTALL_BLOB_KEY_PROTO_METHOD, decodeProtoRpcMethod(longEncoded))
        // Payload length = (1+1+32) + (1+2+160) = 197 -> varint [0xC5, 0x01].
        val payloadLenOffset = 2 + methodBytes.size + 1
        assertEquals(0xC5.toByte(), longEncoded[payloadLenOffset])
        assertEquals(0x01.toByte(), longEncoded[payloadLenOffset + 1])

        // Multi-byte UTF-8 namespace (240 UTF-8 bytes from 60 4-byte emoji code points)
        // must encode cleanly without buffer reallocation leaving raw key bytes behind.
        val unicodeNs = "\uD83D\uDD12".repeat(60)
        val unicodeEncoded = encodeInstallBlobKeyRpcRequest(key, unicodeNs)
        assertEquals(INSTALL_BLOB_KEY_PROTO_METHOD, decodeProtoRpcMethod(unicodeEncoded))
        val unicodeNsBytes = unicodeNs.toByteArray(Charsets.UTF_8)
        assertEquals(240, unicodeNsBytes.size)
        // Payload length = (1+1+32) + (1+2+240) = 277 -> varint [0x95, 0x02].
        assertEquals(0x95.toByte(), unicodeEncoded[payloadLenOffset])
        assertEquals(0x02.toByte(), unicodeEncoded[payloadLenOffset + 1])

        // Valid installed=true passes; empty, installed=false, error, truncated, and bad wire type throw.
        assertInstallBlobKeyRpcResponse(byteArrayOf(0x0A, 0x02, 0x08, 0x01))
        assertThrows(TearleadsEngineStorageException::class.java) {
            assertInstallBlobKeyRpcResponse(ByteArray(0))
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            assertInstallBlobKeyRpcResponse(byteArrayOf(0x0A, 0x02, 0x08, 0x00))
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            assertInstallBlobKeyRpcResponse(byteArrayOf(0x0A, 0x10, 0x08))
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            assertInstallBlobKeyRpcResponse(byteArrayOf(0x80.toByte()))
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            assertInstallBlobKeyRpcResponse(byteArrayOf(0x0B))
        }
        val errEx = assertThrows(TearleadsEngineStorageException::class.java) {
            val errMsg = "bad key".toByteArray(Charsets.UTF_8)
            val errBody = byteArrayOf(0x08, 0x02, 0x12, errMsg.size.toByte()) + errMsg
            assertInstallBlobKeyRpcResponse(byteArrayOf(0x12, errBody.size.toByte()) + errBody)
        }
        assertEquals("bad key", errEx.message)
    }
}
