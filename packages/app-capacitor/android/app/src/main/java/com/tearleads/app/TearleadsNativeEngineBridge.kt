package com.tearleads.app

import org.json.JSONObject

internal interface TearleadsEngineBackend {
    fun openMemory(): Long
    fun openPersistent(databaseFile: String, key: ByteArray, blobDirectory: String): Long
    fun callProto(handle: Long, requestBytes: ByteArray): ByteArray
    fun close(handle: Long)
    fun enableNativeSync(handle: Long, configJson: ByteArray): ByteArray
    fun pollEvents(handle: Long, expectedEpoch: Long, timeoutMs: Int): ByteArray
    fun runBackgroundSync(handle: Long, requestJson: ByteArray): ByteArray
    fun cancelBackgroundSync(handle: Long): Boolean
}

/**
 * JNI bridge for the full native Rust Tearleads engine (`libtearleads_native`,
 * C ABI v7). Loads gracefully inside `try/catch (UnsatisfiedLinkError)` so
 * builds without bundled Android native libraries compile and pass JVM unit
 * tests cleanly.
 */
internal object TearleadsNativeEngineBridge : TearleadsEngineBackend {
    private const val EXPECTED_ABI_VERSION = 7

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
    external fun nativeEngineProtoCall(handle: Long, requestBytes: ByteArray): ByteArray

    @JvmStatic
    external fun nativeEngineClose(handle: Long)

    @JvmStatic
    external fun nativeEngineEnableNativeSync(handle: Long, configJson: ByteArray): ByteArray

    @JvmStatic
    external fun nativeEnginePollEvents(handle: Long, expectedEpoch: Long, timeoutMs: Int): ByteArray

    @JvmStatic
    external fun nativeEngineRunBackgroundSync(handle: Long, requestJson: ByteArray): ByteArray

    @JvmStatic
    external fun nativeEngineCancelBackgroundSync(handle: Long): Boolean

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

    override fun callProto(handle: Long, requestBytes: ByteArray): ByteArray =
        wrapNativeCall("Native engine command failed.") {
            nativeEngineProtoCall(handle, requestBytes)
        }

    override fun close(handle: Long) {
        if (isAvailable) {
            nativeEngineClose(handle)
        }
    }

    override fun enableNativeSync(handle: Long, configJson: ByteArray): ByteArray =
        wrapNativeCall("Failed to configure native sync driver.") {
            nativeEngineEnableNativeSync(handle, configJson)
        }

    override fun pollEvents(handle: Long, expectedEpoch: Long, timeoutMs: Int): ByteArray =
        wrapNativeCall("Native engine event poll failed.") {
            nativeEnginePollEvents(handle, expectedEpoch, timeoutMs)
        }

    override fun runBackgroundSync(handle: Long, requestJson: ByteArray): ByteArray =
        wrapNativeCall("Native background sync failed.") {
            nativeEngineRunBackgroundSync(handle, requestJson)
        }

    override fun cancelBackgroundSync(handle: Long): Boolean =
        isAvailable && nativeEngineCancelBackgroundSync(handle)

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

internal fun tearleadsInstallEngineBlobKey(
    backend: TearleadsEngineBackend,
    handle: Long,
    blobKeyBytes: ByteArray,
    blobNamespace: String,
) {
    val reqBytes = encodeInstallBlobKeyRpcRequest(blobKeyBytes, blobNamespace)
    try {
        val respBytes = backend.callProto(handle, reqBytes)
        assertInstallBlobKeyRpcResponse(respBytes)
    } finally {
        reqBytes.fill(0)
    }
}

private const val NATIVE_SYNC_POLL_TIMEOUT_MS = 25_000

internal fun startNativeSyncEventPoller(
    backend: TearleadsEngineBackend,
    connectionId: String,
    handle: Long,
    expectedEpoch: Long,
    onPushEvents: (String, String) -> Unit,
) {
    val thread = Thread(
        {
            while (true) {
                val payloadBytes = try {
                    backend.pollEvents(handle, expectedEpoch, NATIVE_SYNC_POLL_TIMEOUT_MS)
                } catch (_: Throwable) {
                    break
                }
                val payloadText = String(payloadBytes, Charsets.UTF_8)
                val parsed = try {
                    JSONObject(payloadText)
                } catch (_: Exception) {
                    break
                }
                val events = parsed.optJSONArray("events")
                if (events != null && events.length() > 0) {
                    onPushEvents(connectionId, payloadText)
                }
                if (parsed.optBoolean("closed", false)) {
                    break
                }
            }
        },
        "tearleads-native-sync-events-$handle-$expectedEpoch",
    )
    thread.isDaemon = true
    thread.start()
}
