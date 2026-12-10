package com.tearleads.app

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.File
import java.util.Base64
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import kotlin.math.floor

/**
 * First-party Capacitor storage plugin backed by atomic native disk blobs and
 * (when `libtearleads_native_jni.so` is bundled) native Rust `SQLite3MultipleCiphers`.
 */
@CapacitorPlugin(name = "TearleadsEngine")
class TearleadsEnginePlugin : Plugin() {
    private val executor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "tearleads-engine-io").apply { isDaemon = true }
    }

    private lateinit var rootDir: File
    private lateinit var blobsDir: File
    private lateinit var engineDir: File
    private lateinit var sqliteDir: File
    private var initializedOnIo = false
    private lateinit var blobStore: TearleadsNativeBlobStore
    private var engineManager: TearleadsNativeEngineManager? = null
    private var sqliteManager: TearleadsNativeSqliteManager? = null

    override fun load() {
        rootDir = File(context.noBackupFilesDir, "tearleads")
        blobsDir = File(rootDir, "blobs")
        engineDir = File(rootDir, "engine")
        sqliteDir = File(rootDir, "sqlite")
    }

    private fun ensureInitializedOnIo() {
        if (initializedOnIo) return
        blobStore = TearleadsNativeBlobStore(blobsDir)
        sqliteManager = if (TearleadsNativeSqliteBridge.isAvailable) {
            TearleadsNativeSqliteManager(
                sqliteDir = sqliteDir,
                backend = TearleadsNativeSqliteBridge,
                hasSiblingOpenPersistent = { engineManager?.hasOpenPersistentConnection() == true },
                onWipeBlobs = {
                    engineManager?.wipeOwnStorage()
                        ?: tearleadsDeleteDirectoryRecursively(engineDir)
                    blobStore.wipeAll()
                },
            )
        } else {
            null
        }
        engineManager = if (TearleadsNativeEngineBridge.isAvailable) {
            TearleadsNativeEngineManager(
                engineDir = engineDir,
                backend = TearleadsNativeEngineBridge,
                hasSiblingOpenPersistent = { sqliteManager?.hasOpenPersistentConnection() == true },
                onWipeSiblingStorage = {
                    val sqlite = sqliteManager
                    if (sqlite != null) {
                        sqlite.wipeOwnStorage()
                    } else {
                        tearleadsDeleteDirectoryRecursively(sqliteDir)
                    }
                    blobStore.wipeAll()
                },
            )
        } else {
            null
        }
        initializedOnIo = true
    }

    override fun handleOnDestroy() {
        try {
            executor.execute {
                if (initializedOnIo) {
                    engineManager?.closeAll()
                    sqliteManager?.closeAll()
                    blobStore.closeAll()
                }
            }
        } catch (_: RejectedExecutionException) {
            // Already shutting down.
        }
        executor.shutdown()
    }

    @PluginMethod
    fun getCapabilities(call: PluginCall) {
        runOnIo(call) {
            val hasNativeData =
                tearleadsDirectoryHasFiles(engineDir) ||
                    tearleadsDirectoryHasFiles(sqliteDir) ||
                    tearleadsDirectoryHasFiles(blobsDir)
            call.resolve(
                JSObject()
                    .put("hasNativeData", hasNativeData)
                    .put("nativeBlobs", true)
                    .put("nativeEngine", engineManager != null)
                    .put("nativeSqlite", sqliteManager != null),
            )
        }
    }

    @PluginMethod
    fun blobStat(call: PluginCall) {
        val namespace = call.getString("namespace")
        val storageKey = call.getString("storageKey")
        if (namespace == null || storageKey == null) {
            call.reject("namespace and storageKey are required.", "INVALID_ARGUMENT")
            return
        }
        runOnIo(call) {
            val result = blobStore.stat(namespace, storageKey)
            call.resolve(
                JSObject()
                    .put("exists", result.exists)
                    .put("byteLength", result.byteLength),
            )
        }
    }

    @PluginMethod
    fun blobRead(call: PluginCall) {
        val namespace = call.getString("namespace")
        val storageKey = call.getString("storageKey")
        if (namespace == null || storageKey == null) {
            call.reject("namespace and storageKey are required.", "INVALID_ARGUMENT")
            return
        }
        val offset: Long?
        val byteLength: Long?
        try {
            offset = parseOptionalLong(call.data, "offset")
            byteLength = parseOptionalLong(call.data, "byteLength")
        } catch (error: TearleadsEngineStorageException) {
            rejectError(call, error)
            return
        }
        runOnIo(call) {
            val result = blobStore.readRange(namespace, storageKey, offset, byteLength)
            if (result == null) {
                call.resolve(
                    JSObject()
                        .put("exists", false)
                        .put("totalByteLength", 0L),
                )
            } else {
                call.resolve(
                    JSObject()
                        .put("exists", true)
                        .put("totalByteLength", result.totalByteLength)
                        .put("base64", Base64.getEncoder().encodeToString(result.bytes)),
                )
            }
        }
    }

    @PluginMethod
    fun blobWrite(call: PluginCall) {
        val namespace = call.getString("namespace")
        val storageKey = call.getString("storageKey")
        val encoded = call.getString("base64")
        if (namespace == null || storageKey == null || encoded == null) {
            call.reject("namespace, storageKey, and base64 are required.", "INVALID_ARGUMENT")
            return
        }
        val bytes = decodeBase64(call, encoded) ?: return
        runOnIo(call) {
            blobStore.writeBytes(namespace, storageKey, bytes)
            call.resolve()
        }
    }

    @PluginMethod
    fun blobWriteBegin(call: PluginCall) {
        val namespace = call.getString("namespace")
        val storageKey = call.getString("storageKey")
        if (namespace == null || storageKey == null) {
            call.reject("namespace and storageKey are required.", "INVALID_ARGUMENT")
            return
        }
        runOnIo(call) {
            val uploadId = blobStore.beginWrite(namespace, storageKey)
            call.resolve(JSObject().put("uploadId", uploadId))
        }
    }

    @PluginMethod
    fun blobWriteChunk(call: PluginCall) {
        val uploadId = call.getString("uploadId")
        val encoded = call.getString("base64")
        if (uploadId == null || encoded == null) {
            call.reject("uploadId and base64 are required.", "INVALID_ARGUMENT")
            return
        }
        val bytes = decodeBase64(call, encoded) ?: return
        runOnIo(call) {
            blobStore.appendChunk(uploadId, bytes)
            call.resolve()
        }
    }

    @PluginMethod
    fun blobWriteCommit(call: PluginCall) {
        val uploadId = call.getString("uploadId")
        if (uploadId == null) {
            call.reject("uploadId is required.", "INVALID_ARGUMENT")
            return
        }
        runOnIo(call) {
            blobStore.commitWrite(uploadId)
            call.resolve()
        }
    }

    @PluginMethod
    fun blobWriteAbort(call: PluginCall) {
        val uploadId = call.getString("uploadId")
        if (uploadId == null) {
            call.reject("uploadId is required.", "INVALID_ARGUMENT")
            return
        }
        runOnIo(call) {
            blobStore.abortWrite(uploadId)
            call.resolve()
        }
    }

    @PluginMethod
    fun blobDelete(call: PluginCall) {
        val namespace = call.getString("namespace")
        val storageKey = call.getString("storageKey")
        if (namespace == null || storageKey == null) {
            call.reject("namespace and storageKey are required.", "INVALID_ARGUMENT")
            return
        }
        runOnIo(call) {
            blobStore.deleteBytes(namespace, storageKey)
            call.resolve()
        }
    }

    @PluginMethod
    fun engineRpc(call: PluginCall) {
        val connectionId = call.getString("connectionId")
        val method = call.getString("method")
        if (connectionId == null || method == null) {
            call.reject("connectionId and method are required.", "INVALID_ARGUMENT")
            return
        }
        val paramsJson = call.getString("paramsJson")
        runOnIo(call) {
            val manager = engineManager
            if (manager == null) {
                call.reject(
                    "Native Rust engine library is not bundled in this Android build.",
                    "NATIVE_ENGINE_UNAVAILABLE",
                )
                return@runOnIo
            }
            val responseJson = manager.handleRequest(connectionId, method, paramsJson)
            call.resolve(JSObject().put("responseJson", responseJson))
        }
    }

    @PluginMethod
    fun sqliteRpc(call: PluginCall) {
        val connectionId = call.getString("connectionId")
        val method = call.getString("method")
        if (connectionId == null || method == null) {
            call.reject("connectionId and method are required.", "INVALID_ARGUMENT")
            return
        }
        val paramsJson = call.getString("paramsJson")
        runOnIo(call) {
            val manager = sqliteManager
            if (manager == null) {
                call.reject(
                    "Native Rust SQLite library is not bundled in this Android build.",
                    "NATIVE_SQLITE_UNAVAILABLE",
                )
                return@runOnIo
            }
            val responseJson = manager.handleRequest(connectionId, method, paramsJson)
            call.resolve(JSObject().put("responseJson", responseJson))
        }
    }

    @PluginMethod
    fun storageWipe(call: PluginCall) {
        runOnIo(call) {
            engineManager?.wipeOwnStorage()
                ?: tearleadsDeleteDirectoryRecursively(engineDir)
            val manager = sqliteManager
            if (manager != null) {
                manager.wipeAllStorage()
            } else {
                tearleadsDeleteDirectoryRecursively(sqliteDir)
                blobStore.wipeAll()
            }
            call.resolve()
        }
    }

    private fun runOnIo(call: PluginCall, block: () -> Unit) {
        try {
            executor.execute {
                try {
                    ensureInitializedOnIo()
                    block()
                } catch (error: Throwable) {
                    rejectError(call, error)
                }
            }
        } catch (_: RejectedExecutionException) {
            call.reject("TearleadsEngine plugin has been destroyed.", "PLUGIN_DESTROYED")
        }
    }

    private fun decodeBase64(call: PluginCall, raw: String): ByteArray? {
        return try {
            Base64.getDecoder().decode(raw)
        } catch (_: IllegalArgumentException) {
            call.reject("Invalid base64 payload.", "INVALID_ARGUMENT")
            null
        }
    }

    private fun rejectError(call: PluginCall, error: Throwable) {
        if (error is TearleadsEngineStorageException) {
            val code = if (error.isValidation) "INVALID_ARGUMENT" else "STORAGE_ERROR"
            call.reject(error.message ?: "Native storage error.", code)
        } else {
            call.reject(error.message ?: "Native storage error.", "STORAGE_ERROR", error as? Exception)
        }
    }
}

internal fun parseOptionalLong(data: JSONObject, key: String): Long? {
    if (!data.has(key) || data.isNull(key)) {
        return null
    }
    val value = data.get(key)
    return when (value) {
        is Int -> value.toLong()
        is Long -> value
        is Double -> {
            if (!value.isFinite() || floor(value) != value ||
                value < Long.MIN_VALUE.toDouble() || value >= Long.MAX_VALUE.toDouble()
            ) {
                throw TearleadsEngineStorageException(true, "$key must be an integer.")
            }
            value.toLong()
        }
        else -> throw TearleadsEngineStorageException(true, "$key must be an integer.")
    }
}
