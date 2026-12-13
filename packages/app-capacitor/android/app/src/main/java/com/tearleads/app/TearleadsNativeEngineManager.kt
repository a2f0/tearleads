package com.tearleads.app

import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.security.SecureRandom
import java.util.Base64

internal interface TearleadsEngineBackend {
    fun openMemory(): Long
    fun openPersistent(databaseFile: String, key: ByteArray, blobDirectory: String): Long
    fun call(handle: Long, requestJson: ByteArray): ByteArray
    fun close(handle: Long)
}

/**
 * JNI bridge for the full native Rust Tearleads engine (`libtearleads_native` ABI v4).
 * Loads gracefully inside `try/catch (UnsatisfiedLinkError)` so builds without bundled
 * Android native libraries compile and pass JVM unit tests cleanly.
 */
internal object TearleadsNativeEngineBridge : TearleadsEngineBackend {
    private const val EXPECTED_ABI_VERSION = 4

    val isAvailable: Boolean = loadLibraries()

    private fun loadLibraries(): Boolean {
        return try {
            runCatching { System.loadLibrary("tearleads_native") }
            System.loadLibrary("tearleads_native_jni")
            nativeAbiVersion() == EXPECTED_ABI_VERSION
        } catch (_: UnsatisfiedLinkError) {
            false
        }
    }

    @JvmStatic
    external fun nativeAbiVersion(): Int

    @JvmStatic
    external fun nativeEngineOpenMemory(): Long

    @JvmStatic
    external fun nativeEngineOpenPersistent(
        path: ByteArray,
        key: ByteArray,
        blobDir: ByteArray,
    ): Long

    @JvmStatic
    external fun nativeEngineCall(handle: Long, requestJson: ByteArray): ByteArray

    @JvmStatic
    external fun nativeEngineClose(handle: Long)

    override fun openMemory(): Long =
        wrapNativeCall("Failed to open native memory engine.") { nativeEngineOpenMemory() }

    override fun openPersistent(
        databaseFile: String,
        key: ByteArray,
        blobDirectory: String,
    ): Long =
        wrapNativeCall("Failed to open native persistent engine.") {
            nativeEngineOpenPersistent(
                databaseFile.toByteArray(Charsets.UTF_8),
                key,
                blobDirectory.toByteArray(Charsets.UTF_8),
            )
        }

    override fun call(handle: Long, requestJson: ByteArray): ByteArray =
        wrapNativeCall("Native engine command failed.") {
            nativeEngineCall(handle, requestJson)
        }

    override fun close(handle: Long) {
        if (isAvailable) {
            nativeEngineClose(handle)
        }
    }

    private fun <T> wrapNativeCall(fallback: String, block: () -> T): T {
        return try {
            block()
        } catch (error: IllegalStateException) {
            throw TearleadsEngineStorageException(
                false,
                extractNativeErrorMessage(error.message, fallback),
                error,
            )
        }
    }
}

private const val MAX_MEMORY_ENGINES = 16
// Mobile Capacitor bridge cap matching TearleadsNativeBlobStore.MAX_READ_BYTES
// (16 MiB). Intentionally tighter than desktop/web's 360 MiB in-process limit
// to bound WebView-to-JNI JSON heap copies on constrained mobile devices.
private const val MAX_ENGINE_REQUEST_BYTES = 16 * 1024 * 1024
private const val ENGINE_NOT_OPEN_MESSAGE = "Native engine has not been opened."

private data class PersistentEngineTarget(
    val dbFile: String,
    val blobDir: String,
)

private data class ActiveEngineConnection(
    val handle: Long,
    val target: PersistentEngineTarget?,
)

private fun encodeEngineJsonError(message: String): String =
    JSONObject().put("ok", false).put("message", message).toString()

private fun unlinkEngineFileIfPresent(path: String) {
    try {
        Files.deleteIfExists(File(path).toPath())
    } catch (error: Throwable) {
        throw TearleadsEngineStorageException(
            false,
            "Failed to delete native engine file: ${error.message ?: error}",
            error,
        )
    }
}

/**
 * Manages full native Rust Tearleads engine handles (encrypted SQLite + HMAC-named
 * encrypted disk blobs + Loro CRDTs + FTS5 + ViewModel slices) on Android.
 * Must be called from a single serialized executor thread.
 */
internal class TearleadsNativeEngineManager(
    private val engineDir: File,
    private val backend: TearleadsEngineBackend,
    private val hasSiblingOpenPersistent: (() -> Boolean)? = null,
    private val onWipeSiblingStorage: (() -> Unit)? = null,
) {
    private val connections = LinkedHashMap<String, ActiveEngineConnection>()
    private val lastPersistentTargetByConnection = HashMap<String, PersistentEngineTarget>()
    private val secureRandom = SecureRandom()

    fun hasOpenPersistentConnection(): Boolean = connections.values.any { it.target != null }

    fun closeAll() {
        for (connectionId in connections.keys.toList()) {
            closeConnection(connectionId)
        }
        lastPersistentTargetByConnection.clear()
    }

    fun wipeOwnStorage() {
        closeAll()
        tearleadsDeleteDirectoryRecursively(engineDir)
    }

    fun wipeAllStorage() {
        wipeOwnStorage()
        onWipeSiblingStorage?.invoke()
    }

    fun handleRequest(connectionId: String, method: String, paramsJson: String?): String {
        if (connectionId.isEmpty()) {
            return encodeEngineJsonError("Native engine request requires a non-empty connectionId.")
        }
        return try {
            when (method) {
                "ping" -> "{\"ok\":true,\"message\":\"pong\"}"
                "open" -> handleOpen(connectionId, paramsJson)
                "call" -> handleCall(connectionId, paramsJson)
                "close" -> {
                    closeConnection(connectionId)
                    "{\"ok\":true}"
                }
                "delete" -> handleDelete(connectionId, paramsJson)
                "wipeStorage" -> handleWipeStorage()
                else -> encodeEngineJsonError("Unsupported native engine method: $method")
            }
        } catch (error: Throwable) {
            encodeEngineJsonError(error.message ?: error.toString())
        }
    }

    private fun closeConnection(connectionId: String): ActiveEngineConnection? {
        val active = connections.remove(connectionId) ?: return null
        backend.close(active.handle)
        return active
    }

    private fun closeConnectionsForFile(dbFile: String) {
        val matching = connections.entries
            .filter { it.value.target?.dbFile == dbFile }
            .map { it.key }
        for (connectionId in matching) {
            closeConnection(connectionId)
        }
    }

    private fun ensureMemoryCapacity(excludingConnectionId: String) {
        val memoryCount = connections.entries.count {
            it.key != excludingConnectionId && it.value.target == null
        }
        if (memoryCount >= MAX_MEMORY_ENGINES) {
            throw TearleadsEngineStorageException(
                true,
                "Too many open in-memory native engine handles.",
            )
        }
    }

    private fun parseJsonObject(json: String?, label: String): JSONObject {
        if (json == null) {
            throw TearleadsEngineStorageException(true, "$label must be a JSON object.")
        }
        return try {
            JSONObject(json)
        } catch (error: Exception) {
            throw TearleadsEngineStorageException(true, "$label must be a JSON object.", error)
        }
    }

    private fun installBlobKey(handle: Long, blobKeyBytes: ByteArray, blobNamespace: String) {
        val encoded = Base64.getEncoder().encodeToString(blobKeyBytes)
        val reqObj = JSONObject()
            .put("method", "installBlobKey")
            .put(
                "params",
                JSONObject()
                    .put("blobKeyBase64", encoded)
                    .put("blobNamespace", blobNamespace),
            )
        val reqBytes = reqObj.toString().toByteArray(Charsets.UTF_8)
        try {
            val respBytes = backend.call(handle, reqBytes)
            val respObj = JSONObject(String(respBytes, Charsets.UTF_8))
            if (!respObj.optBoolean("ok", false)) {
                val errMsg = respObj.optString("message", "Failed to install native engine blob key.")
                throw TearleadsEngineStorageException(false, errMsg)
            }
        } finally {
            reqBytes.fill(0)
        }
    }

    private fun handleOpen(connectionId: String, paramsJson: String?): String {
        val obj = parseJsonObject(paramsJson, "Engine open params")
        val dbName = obj.opt("dbName") as? String
        if (dbName == null || dbName.trim().isEmpty()) {
            throw TearleadsEngineStorageException(true, "Engine open requires a non-empty dbName.")
        }
        val cipher = obj.opt("cipher") as? String
        if (cipher.isNullOrEmpty()) {
            throw TearleadsEngineStorageException(true, "Engine open requires a cipher.")
        }
        val key = obj.opt("key") as? String
            ?: throw TearleadsEngineStorageException(true, "Engine open requires a string key.")
        val rawPersistence = obj.opt("persistence")
        val persistence = when {
            rawPersistence == null || rawPersistence == JSONObject.NULL -> "memory"
            rawPersistence == "memory" || rawPersistence == "opfs-sahpool" -> rawPersistence as String
            else -> throw TearleadsEngineStorageException(
                true,
                "Engine open received an invalid persistence mode.",
            )
        }
        val rawBlobNamespace = obj.opt("blobNamespace") as? String
        val blobNamespace = if (!rawBlobNamespace.isNullOrBlank()) rawBlobNamespace else dbName

        if (persistence == "memory") {
            ensureMemoryCapacity(connectionId)
            val memBlobKey = ByteArray(32)
            secureRandom.nextBytes(memBlobKey)
            try {
                closeConnection(connectionId)
                lastPersistentTargetByConnection.remove(connectionId)
                val handle = backend.openMemory()
                try {
                    installBlobKey(handle, memBlobKey, blobNamespace)
                } catch (error: Throwable) {
                    backend.close(handle)
                    throw error
                }
                connections[connectionId] = ActiveEngineConnection(handle, null)
                return "{\"ok\":true}"
            } finally {
                memBlobKey.fill(0)
            }
        }

        if (cipher != "chacha20") {
            return encodeEngineJsonError("Unsupported native engine cipher: $cipher")
        }
        if (key.isEmpty()) {
            return encodeEngineJsonError("Persistent native engine requires a non-empty cipher key.")
        }
        val blobKeyBase64 = obj.opt("blobKeyBase64") as? String
        if (blobKeyBase64.isNullOrEmpty()) {
            return encodeEngineJsonError("Persistent native engine requires a 32-byte blobKeyBase64.")
        }

        val keyBytes = deriveNativeSqliteKey(key)
        val blobKeyBytes = try {
            deriveNativeSqliteKey(blobKeyBase64)
        } catch (error: Throwable) {
            keyBytes.fill(0)
            throw error
        }
        try {
            tearleadsEnsurePrivateDirectory(engineDir)
            val hash = tearleadsSha256Hex(dbName)
            val dbFile = File(engineDir, "$hash.sqlite3").absolutePath
            val blobDirFile = File(engineDir, "$hash.blobs")
            tearleadsEnsurePrivateDirectory(blobDirFile)
            val blobDir = blobDirFile.absolutePath

            closeConnection(connectionId)
            lastPersistentTargetByConnection.remove(connectionId)
            closeConnectionsForFile(dbFile)

            val handle = backend.openPersistent(dbFile, keyBytes, blobDir)
            try {
                installBlobKey(handle, blobKeyBytes, blobNamespace)
            } catch (error: Throwable) {
                backend.close(handle)
                throw error
            }
            val target = PersistentEngineTarget(dbFile, blobDir)
            connections[connectionId] = ActiveEngineConnection(handle, target)
            lastPersistentTargetByConnection[connectionId] = target
            return "{\"ok\":true}"
        } finally {
            keyBytes.fill(0)
            blobKeyBytes.fill(0)
        }
    }

    private fun handleCall(connectionId: String, paramsJson: String?): String {
        val active = connections[connectionId]
            ?: return encodeEngineJsonError(ENGINE_NOT_OPEN_MESSAGE)
        val obj = parseJsonObject(paramsJson, "Engine call params")
        val requestJson = obj.opt("requestJson") as? String
        if (requestJson.isNullOrEmpty()) {
            throw TearleadsEngineStorageException(true, "Engine call requires a non-empty requestJson string.")
        }
        val requestBytes = requestJson.toByteArray(Charsets.UTF_8)
        try {
            if (requestBytes.size > MAX_ENGINE_REQUEST_BYTES) {
                throw TearleadsEngineStorageException(
                    true,
                    "Engine call request exceeds $MAX_ENGINE_REQUEST_BYTES bytes.",
                )
            }
            val responseBytes = backend.call(active.handle, requestBytes)
            val responseJson = String(responseBytes, Charsets.UTF_8)
            return JSONObject()
                .put("ok", true)
                .put("responseJson", responseJson)
                .toString()
        } finally {
            requestBytes.fill(0)
        }
    }

    private fun parseDeleteDbName(paramsJson: String?): String? {
        if (paramsJson.isNullOrBlank()) {
            return null
        }
        val obj = parseJsonObject(paramsJson, "Engine delete params")
        if (!obj.has("dbName") || obj.isNull("dbName")) {
            return null
        }
        val dbName = obj.opt("dbName") as? String
        if (dbName.isNullOrBlank()) {
            throw TearleadsEngineStorageException(
                true,
                "Engine delete dbName must be a non-empty string.",
            )
        }
        return dbName
    }

    private fun resolvePersistentTarget(dbName: String): PersistentEngineTarget {
        val hash = tearleadsSha256Hex(dbName)
        val dbFile = File(engineDir, "$hash.sqlite3").absolutePath
        val blobDir = File(engineDir, "$hash.blobs").absolutePath
        return PersistentEngineTarget(dbFile, blobDir)
    }

    private fun handleDelete(connectionId: String, paramsJson: String?): String {
        val explicitDbName = parseDeleteDbName(paramsJson)
        val target: PersistentEngineTarget?
        if (explicitDbName != null) {
            val candidate = resolvePersistentTarget(explicitDbName)
            if (connections.values.any { it.target?.dbFile == candidate.dbFile }) {
                return encodeEngineJsonError(
                    "Cannot delete native Rust engine database \"$explicitDbName\" while it is currently open.",
                )
            }
            target = candidate
        } else {
            val closed = closeConnection(connectionId)
            target = closed?.target ?: lastPersistentTargetByConnection[connectionId]
            lastPersistentTargetByConnection.remove(connectionId)
        }
        if (target != null) {
            closeConnectionsForFile(target.dbFile)
            val staleIds = lastPersistentTargetByConnection.entries
                .filter { it.value.dbFile == target.dbFile }
                .map { it.key }
            for (staleId in staleIds) {
                lastPersistentTargetByConnection.remove(staleId)
            }
            unlinkEngineFileIfPresent(target.dbFile)
            unlinkEngineFileIfPresent("${target.dbFile}-journal")
            unlinkEngineFileIfPresent("${target.dbFile}-wal")
            unlinkEngineFileIfPresent("${target.dbFile}-shm")
            tearleadsDeleteDirectoryRecursively(File(target.blobDir))
        }
        return "{\"ok\":true}"
    }

    private fun handleWipeStorage(): String {
        if (hasOpenPersistentConnection() || hasSiblingOpenPersistent?.invoke() == true) {
            return encodeEngineJsonError(
                "Cannot wipe storage while any connection holds an open persistent database or engine.",
            )
        }
        wipeAllStorage()
        return "{\"ok\":true}"
    }
}
