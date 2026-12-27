package com.tearleads.app

import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.security.SecureRandom
import java.util.Base64

private const val MAX_MEMORY_ENGINES = 16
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
 * Manages full native Rust Tearleads engine handles on Android.
 * Request methods must be called from a single serialized executor thread;
 * persistent-handle snapshots use an internal lock for background sync coordination.
 */
internal class TearleadsNativeEngineManager(
    private val engineDir: File,
    private val backend: TearleadsEngineBackend,
    private val onWipeSiblingStorage: (() -> Unit)? = null,
    private val onPushEvents: ((connectionId: String, payloadJson: String) -> Unit)? = null,
    private val beginExclusiveVaultAccess: (() -> Long)? = null,
    private val endExclusiveVaultAccess: ((Long) -> Unit)? = null,
) {
    private val connections = LinkedHashMap<String, ActiveEngineConnection>()
    private val lastPersistentTargetByConnection = HashMap<String, PersistentEngineTarget>()
    private val persistentHandlesLock = Any()
    private val persistentHandles = LinkedHashMap<String, Long>()
    private val secureRandom = SecureRandom()

    fun hasOpenPersistentConnection(): Boolean =
        synchronized(persistentHandlesLock) { persistentHandles.isNotEmpty() }

    fun activePersistentHandles(): List<Long> =
        synchronized(persistentHandlesLock) { persistentHandles.values.toList() }

    fun closeAll() {
        for (connectionId in connections.keys.toList()) {
            closeConnection(connectionId)
        }
        lastPersistentTargetByConnection.clear()
        synchronized(persistentHandlesLock) { persistentHandles.clear() }
    }

    fun wipeOwnStorage() {
        withExclusiveVaultAccess {
            closeAll()
            tearleadsDeleteDirectoryRecursively(engineDir)
        }
    }

    fun wipeAllStorage() {
        withExclusiveVaultAccess {
            closeAll()
            onWipeSiblingStorage?.invoke()
            tearleadsDeleteDirectoryRecursively(engineDir)
        }
    }

    fun handleRequest(connectionId: String, method: String, paramsJson: String?): String {
        if (connectionId.isEmpty()) {
            return encodeEngineJsonError("Native engine request requires a non-empty connectionId.")
        }
        return try {
            when (method) {
                "ping" -> "{\"ok\":true,\"message\":\"pong\"}"
                "open" -> handleOpen(connectionId, paramsJson)
                "callProto" -> handleCallProto(connectionId, paramsJson)
                "enableNativeSync" -> handleEnableNativeSync(connectionId, paramsJson)
                "cancelBackgroundSync" -> handleCancelBackgroundSync(connectionId)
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

    private inline fun <T> withExclusiveVaultAccess(block: () -> T): T {
        val token = beginExclusiveVaultAccess?.invoke()
        try {
            return block()
        } finally {
            if (token != null) {
                endExclusiveVaultAccess?.invoke(token)
            }
        }
    }

    private fun closeConnection(connectionId: String): ActiveEngineConnection? {
        val active = connections.remove(connectionId) ?: return null
        if (active.target != null) {
            synchronized(persistentHandlesLock) { persistentHandles.remove(connectionId) }
        }
        backend.cancelBackgroundSync(active.handle)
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
            throw TearleadsEngineStorageException(true, "Too many open in-memory native engine handles.")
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
                    tearleadsInstallEngineBlobKey(backend, handle, memBlobKey, blobNamespace)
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
            return withExclusiveVaultAccess {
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
                    tearleadsInstallEngineBlobKey(backend, handle, blobKeyBytes, blobNamespace)
                } catch (error: Throwable) {
                    backend.close(handle)
                    throw error
                }
                val target = PersistentEngineTarget(dbFile, blobDir)
                connections[connectionId] = ActiveEngineConnection(handle, target)
                lastPersistentTargetByConnection[connectionId] = target
                synchronized(persistentHandlesLock) { persistentHandles[connectionId] = handle }
                "{\"ok\":true}"
            }
        } finally {
            keyBytes.fill(0)
            blobKeyBytes.fill(0)
        }
    }

    private fun handleCallProto(connectionId: String, paramsJson: String?): String {
        val active = connections[connectionId]
            ?: return encodeEngineJsonError(ENGINE_NOT_OPEN_MESSAGE)
        val obj = parseJsonObject(paramsJson, "Engine callProto params")
        val requestBase64 = obj.opt("requestBase64") as? String
        if (requestBase64.isNullOrEmpty()) {
            throw TearleadsEngineStorageException(
                true,
                "Engine callProto requires a non-empty requestBase64 string.",
            )
        }
        val requestBytes = try {
            Base64.getDecoder().decode(requestBase64)
        } catch (error: IllegalArgumentException) {
            throw TearleadsEngineStorageException(
                true,
                "Engine callProto requestBase64 must be valid base64.",
                error,
            )
        }
        var responseBytes: ByteArray? = null
        try {
            if (requestBytes.isEmpty()) {
                throw TearleadsEngineStorageException(
                    true,
                    "Engine callProto requires a non-empty requestBase64 payload.",
                )
            }
            if (requestBytes.size > MAX_ENGINE_REQUEST_BYTES) {
                throw TearleadsEngineStorageException(
                    true,
                    "Engine callProto request exceeds $MAX_ENGINE_REQUEST_BYTES bytes.",
                )
            }
            responseBytes = backend.callProto(active.handle, requestBytes)
            val responseBase64 = Base64.getEncoder().encodeToString(responseBytes)
            return JSONObject().put("ok", true).put("responseBase64", responseBase64).toString()
        } finally {
            requestBytes.fill(0)
            responseBytes?.fill(0)
        }
    }

    private fun handleEnableNativeSync(connectionId: String, paramsJson: String?): String {
        val active = connections[connectionId]
            ?: return encodeEngineJsonError(ENGINE_NOT_OPEN_MESSAGE)
        parseJsonObject(paramsJson, "Engine enableNativeSync params")
        val responseBytes = backend.enableNativeSync(
            active.handle,
            (paramsJson ?: "{}").toByteArray(Charsets.UTF_8),
        )
        val responseText = String(responseBytes, Charsets.UTF_8)
        val parsed = try {
            JSONObject(responseText)
        } catch (error: Exception) {
            throw TearleadsEngineStorageException(
                false,
                "Native sync configuration returned invalid JSON.",
                error,
            )
        }
        val epoch = parsed.optLong("epoch", 0L)
        val listener = onPushEvents
        if (epoch > 0L && listener != null) {
            startNativeSyncEventPoller(backend, connectionId, active.handle, epoch, listener)
        }
        return responseText
    }

    private fun handleCancelBackgroundSync(connectionId: String): String {
        val active = connections[connectionId]
            ?: return encodeEngineJsonError(ENGINE_NOT_OPEN_MESSAGE)
        val cancelled = backend.cancelBackgroundSync(active.handle)
        return JSONObject().put("ok", true).put("cancelled", cancelled).toString()
    }

    private fun parseDeleteDbName(paramsJson: String?): String? {
        if (paramsJson.isNullOrBlank()) return null
        val obj = parseJsonObject(paramsJson, "Engine delete params")
        if (!obj.has("dbName") || obj.isNull("dbName")) return null
        val dbName = obj.opt("dbName") as? String
        if (dbName.isNullOrBlank()) {
            throw TearleadsEngineStorageException(true, "Engine delete dbName must be a non-empty string.")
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
        val target: PersistentEngineTarget? = if (explicitDbName != null) {
            val candidate = resolvePersistentTarget(explicitDbName)
            if (connections.values.any { it.target?.dbFile == candidate.dbFile }) {
                return encodeEngineJsonError(
                    "Cannot delete native Rust engine database \"$explicitDbName\" while it is currently open.",
                )
            }
            candidate
        } else {
            // Peek before closing so a reservation timeout preserves target for retry.
            connections[connectionId]?.target ?: lastPersistentTargetByConnection[connectionId]
        }
        if (target == null) {
            if (explicitDbName == null) {
                closeConnection(connectionId)
                lastPersistentTargetByConnection.remove(connectionId)
            }
            return "{\"ok\":true}"
        }
        withExclusiveVaultAccess {
            if (explicitDbName == null) {
                closeConnection(connectionId)
                lastPersistentTargetByConnection.remove(connectionId)
            }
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
        if (hasOpenPersistentConnection()) {
            return encodeEngineJsonError(
                "Cannot wipe storage while any connection holds an open persistent database or engine.",
            )
        }
        wipeAllStorage()
        return "{\"ok\":true}"
    }
}
