package com.tearleads.app

import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.util.Base64

internal interface TearleadsSqliteBackend {
    fun openMemory(): Long
    fun openPersistent(databaseFile: String, key: ByteArray): Long
    fun exec(handle: Long, requestJson: ByteArray): ByteArray
    fun close(handle: Long)
}

/**
 * JNI bridge backed by `libtearleads_native.so` + `libtearleads_native_jni.so`.
 * Loads gracefully inside `try/catch (UnsatisfiedLinkError)` so builds without
 * bundled Rust Android native libraries compile and pass JVM unit tests cleanly.
 */
internal object TearleadsNativeSqliteBridge : TearleadsSqliteBackend {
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
    external fun nativeSqliteOpenMemory(): Long

    @JvmStatic
    external fun nativeSqliteOpenPersistent(path: ByteArray, key: ByteArray): Long

    @JvmStatic
    external fun nativeSqliteExec(handle: Long, requestJson: ByteArray): ByteArray

    @JvmStatic
    external fun nativeSqliteClose(handle: Long)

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
        wrapNativeCall("Failed to open native memory SQLite.") { nativeSqliteOpenMemory() }

    override fun openPersistent(databaseFile: String, key: ByteArray): Long =
        wrapNativeCall("Failed to open native persistent SQLite.") {
            nativeSqliteOpenPersistent(databaseFile.toByteArray(Charsets.UTF_8), key)
        }

    override fun exec(handle: Long, requestJson: ByteArray): ByteArray =
        wrapNativeCall("Native SQLite execution failed.") {
            nativeSqliteExec(handle, requestJson)
        }

    override fun close(handle: Long) {
        if (isAvailable) {
            nativeSqliteClose(handle)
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

internal fun extractNativeErrorMessage(raw: String?, fallback: String): String {
    if (raw.isNullOrEmpty()) return fallback
    return try {
        val obj = JSONObject(raw)
        val message = obj.optString("message", "")
        if (message.isNotEmpty()) message else raw
    } catch (_: Exception) {
        raw
    }
}

private const val SQLITE_KEY_BYTES = 32
private const val MAX_MEMORY_CONNECTIONS = 16
private const val DATABASE_NOT_INITIALIZED_MESSAGE = "Database has not been initialized."
private val HEX_KEY_REGEX = Regex("^[0-9a-fA-F]{64}$")

/**
 * Decodes a canonical 32-byte base64 (local keyring `sqliteKey`) or 64-char
 * hex key for `openPersistent`. Non-canonical passphrases are rejected rather
 * than silently weakened with an unsalted hash.
 */
internal fun deriveNativeSqliteKey(rawKey: String): ByteArray {
    try {
        val decoded = Base64.getDecoder().decode(rawKey)
        if (decoded.size == SQLITE_KEY_BYTES && Base64.getEncoder().encodeToString(decoded) == rawKey) {
            return decoded
        }
    } catch (_: IllegalArgumentException) {
        // Fall through to hex check.
    }
    if (HEX_KEY_REGEX.matches(rawKey)) {
        val out = ByteArray(SQLITE_KEY_BYTES)
        for (i in 0 until SQLITE_KEY_BYTES) {
            val hi = Character.digit(rawKey[i * 2], 16)
            val lo = Character.digit(rawKey[i * 2 + 1], 16)
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }
    throw TearleadsEngineStorageException(
        true,
        "Persistent native SQLite key must be a 32-byte base64 or 64-character hex key.",
    )
}

private data class ActiveSqliteConnection(
    val handle: Long,
    val filePath: String?,
)

private fun encodeJsonError(message: String): String =
    JSONObject().put("ok", false).put("message", message).toString()

private fun unlinkSqliteFileIfPresent(path: String) {
    try {
        Files.deleteIfExists(File(path).toPath())
    } catch (error: Throwable) {
        throw TearleadsEngineStorageException(
            false,
            "Failed to delete native SQLite file: ${error.message ?: error}",
            error,
        )
    }
}

/**
 * Manages native Rust `SQLite3MultipleCiphers` handles on Android.
 * Must be called from a single serialized executor thread.
 */
internal class TearleadsNativeSqliteManager(
    private val sqliteDir: File,
    private val backend: TearleadsSqliteBackend,
    private val onWipeBlobs: (() -> Unit)? = null,
) {
    private val connections = LinkedHashMap<String, ActiveSqliteConnection>()
    private val lastPersistentFileByConnection = HashMap<String, String>()

    fun closeAll() {
        for (connectionId in connections.keys.toList()) {
            closeConnection(connectionId)
        }
        lastPersistentFileByConnection.clear()
    }

    fun wipeAllStorage() {
        closeAll()
        tearleadsDeleteDirectoryRecursively(sqliteDir)
        onWipeBlobs?.invoke()
    }

    fun handleRequest(connectionId: String, method: String, paramsJson: String?): String {
        if (connectionId.isEmpty()) {
            return encodeJsonError("Native SQLite request requires a non-empty connectionId.")
        }
        return try {
            when (method) {
                "ping" -> "{\"ok\":true,\"message\":\"pong\"}"
                "init" -> handleInit(connectionId, paramsJson)
                "exec" -> handleExec(connectionId, paramsJson)
                "close" -> {
                    closeConnection(connectionId)
                    "{\"ok\":true}"
                }
                "prepareDelete" -> "{\"ok\":true}"
                "delete" -> handleDelete(connectionId)
                "wipeStorage" -> handleWipeStorage(connectionId)
                else -> encodeJsonError("Unsupported SQLite method: $method")
            }
        } catch (error: Throwable) {
            encodeJsonError(error.message ?: error.toString())
        }
    }

    private fun closeConnection(connectionId: String): ActiveSqliteConnection? {
        val active = connections.remove(connectionId) ?: return null
        backend.close(active.handle)
        return active
    }

    private fun closeConnectionsForFile(filePath: String) {
        val matching = connections.entries.filter { it.value.filePath == filePath }.map { it.key }
        for (connectionId in matching) {
            closeConnection(connectionId)
        }
    }

    private fun ensureMemoryCapacity(excludingConnectionId: String) {
        val memoryCount = connections.entries.count {
            it.key != excludingConnectionId && it.value.filePath == null
        }
        if (memoryCount >= MAX_MEMORY_CONNECTIONS) {
            throw TearleadsEngineStorageException(
                true,
                "Too many open in-memory SQLite connections.",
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

    private fun handleInit(connectionId: String, paramsJson: String?): String {
        val obj = parseJsonObject(paramsJson, "SQLite init params")
        val dbName = obj.opt("dbName") as? String
        if (dbName == null || dbName.trim().isEmpty()) {
            throw TearleadsEngineStorageException(true, "SQLite init requires a non-empty dbName.")
        }
        val cipher = obj.opt("cipher") as? String
        if (cipher.isNullOrEmpty()) {
            throw TearleadsEngineStorageException(true, "SQLite init requires a cipher.")
        }
        val key = obj.opt("key") as? String
            ?: throw TearleadsEngineStorageException(true, "SQLite init requires a string key.")
        val rawPersistence = obj.opt("persistence")
        val persistence = when {
            rawPersistence == null || rawPersistence == JSONObject.NULL -> "memory"
            rawPersistence == "memory" || rawPersistence == "opfs-sahpool" -> rawPersistence as String
            else -> throw TearleadsEngineStorageException(
                true,
                "SQLite init received an invalid persistence mode.",
            )
        }

        if (persistence == "memory") {
            ensureMemoryCapacity(connectionId)
            closeConnection(connectionId)
            lastPersistentFileByConnection.remove(connectionId)
            val handle = backend.openMemory()
            connections[connectionId] = ActiveSqliteConnection(handle, null)
            return "{\"ok\":true}"
        }

        if (cipher != "chacha20") {
            return encodeJsonError("Unsupported native SQLite cipher: $cipher")
        }
        if (key.isEmpty()) {
            return encodeJsonError("Persistent native SQLite requires a non-empty cipher key.")
        }

        val keyBytes = deriveNativeSqliteKey(key)
        try {
            tearleadsEnsurePrivateDirectory(sqliteDir)
            val filePath = File(sqliteDir, "${tearleadsSha256Hex(dbName)}.sqlite3").absolutePath
            // Validate cipher/key before closing any active handle on this connection.
            closeConnection(connectionId)
            lastPersistentFileByConnection.remove(connectionId)
            // Release any stale handle for the same file before reopening on reload.
            closeConnectionsForFile(filePath)

            val handle = backend.openPersistent(filePath, keyBytes)
            connections[connectionId] = ActiveSqliteConnection(handle, filePath)
            lastPersistentFileByConnection[connectionId] = filePath
            return "{\"ok\":true}"
        } finally {
            keyBytes.fill(0)
        }
    }

    private fun handleExec(connectionId: String, paramsJson: String?): String {
        val active = connections[connectionId]
            ?: return encodeJsonError(DATABASE_NOT_INITIALIZED_MESSAGE)
        val obj = parseJsonObject(paramsJson, "SQLite exec params")
        val sql = obj.opt("sql") as? String
        if (sql.isNullOrEmpty()) {
            throw TearleadsEngineStorageException(true, "SQLite exec requires a non-empty SQL string.")
        }
        val rawRowMode = obj.opt("rowMode")
        if (rawRowMode != null && rawRowMode != JSONObject.NULL &&
            rawRowMode != "object" && rawRowMode != "array"
        ) {
            throw TearleadsEngineStorageException(true, "SQLite exec received an invalid rowMode.")
        }
        val requestBytes = (paramsJson ?: "").toByteArray(Charsets.UTF_8)
        val rowsBytes = backend.exec(active.handle, requestBytes)
        val rowsJson = String(rowsBytes, Charsets.UTF_8)
        if (!rowsJson.startsWith("[")) {
            throw TearleadsEngineStorageException(
                false,
                "Native SQLite backend returned malformed rows JSON.",
            )
        }
        return "{\"ok\":true,\"rows\":$rowsJson}"
    }

    private fun handleDelete(connectionId: String): String {
        val closed = closeConnection(connectionId)
        val targetFilePath = closed?.filePath ?: lastPersistentFileByConnection[connectionId]
        lastPersistentFileByConnection.remove(connectionId)
        if (targetFilePath != null) {
            closeConnectionsForFile(targetFilePath)
            val staleIds = lastPersistentFileByConnection.entries
                .filter { it.value == targetFilePath }
                .map { it.key }
            for (staleId in staleIds) {
                lastPersistentFileByConnection.remove(staleId)
            }
            unlinkSqliteFileIfPresent(targetFilePath)
            unlinkSqliteFileIfPresent("$targetFilePath-journal")
            unlinkSqliteFileIfPresent("$targetFilePath-wal")
            unlinkSqliteFileIfPresent("$targetFilePath-shm")
        }
        return "{\"ok\":true}"
    }

    private fun handleWipeStorage(connectionId: String): String {
        val active = connections[connectionId]
        if (active != null && active.filePath != null) {
            return encodeJsonError(
                "Cannot wipe storage while this connection holds an open persistent database.",
            )
        }
        wipeAllStorage()
        return "{\"ok\":true}"
    }
}
