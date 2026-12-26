package com.tearleads.app

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * First-party Capacitor engine and keystore plugin backed by
 * `libtearleads_native.so` + `libtearleads_native_jni.so` and
 * Android Keystore.
 */
@CapacitorPlugin(name = "TearleadsEngine")
class TearleadsEnginePlugin : Plugin() {
    private val executor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "tearleads-engine-io").apply { isDaemon = true }
    }

    private lateinit var rootDir: File
    private lateinit var legacyBlobsDir: File
    private lateinit var engineDir: File
    private lateinit var keyringDir: File
    private lateinit var legacySqliteDir: File
    private var initializedOnIo = false
    private lateinit var keystore: TearleadsNativeKeystore
    private lateinit var manifestStore: TearleadsNativeManifestStore
    private var engineManager: TearleadsNativeEngineManager? = null
    private var engineProviderToken: Long? = null

    override fun load() {
        rootDir = File(context.noBackupFilesDir, "tearleads")
        legacyBlobsDir = File(rootDir, "blobs")
        engineDir = File(rootDir, "engine")
        keyringDir = File(rootDir, "keyring")
        legacySqliteDir = File(rootDir, "sqlite")
    }

    private fun ensureInitializedOnIo() {
        if (initializedOnIo) return
        keystore = TearleadsNativeKeystore()
        manifestStore = TearleadsNativeManifestStore(keyringDir)
        val coordinator = BackgroundSyncCoordinator.forContext(context)
        engineManager = if (TearleadsNativeEngineBridge.isAvailable) {
            val manager = TearleadsNativeEngineManager(
                engineDir = engineDir,
                backend = TearleadsNativeEngineBridge,
                onWipeSiblingStorage = {
                    coordinator.clearForStorageWipe()
                    tearleadsDeleteDirectoryRecursively(legacySqliteDir)
                    tearleadsDeleteDirectoryRecursively(legacyBlobsDir)
                    manifestStore.wipeAll()
                    keystore.wipeAll()
                },
                onPushEvents = { connectionId, payloadJson ->
                    val payload = JSObject()
                        .put("connectionId", connectionId)
                        .put("payloadJson", payloadJson)
                    notifyListeners("enginePush", payload)
                },
                beginExclusiveVaultAccess = {
                    coordinator.acquireForegroundReservation()
                },
                endExclusiveVaultAccess = { token ->
                    coordinator.releaseForegroundReservation(token)
                },
            )
            engineProviderToken = coordinator.attachEngineProvider(
                hasOpenPersistentConnection = { manager.hasOpenPersistentConnection() },
                activePersistentHandles = { manager.activePersistentHandles() },
            )
            manager
        } else {
            null
        }
        initializedOnIo = true
    }

    override fun handleOnDestroy() {
        val appContext = context?.applicationContext
        try {
            executor.execute {
                val token = engineProviderToken
                engineProviderToken = null
                try {
                    if (initializedOnIo) {
                        engineManager?.closeAll()
                    }
                } finally {
                    if (token != null && appContext != null) {
                        BackgroundSyncCoordinator.forContext(appContext).detachEngineProvider(token)
                    }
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
            val hasNativeData = tearleadsDirectoryHasFiles(engineDir)
            call.resolve(
                JSObject()
                    .put("hasNativeData", hasNativeData)
                    .put("nativeEngine", engineManager != null)
                    .put("nativeKeystore", true),
            )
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
    fun keystoreEnsure(call: PluginCall) = withScopeHash(call) { scopeHash ->
        val result = keystore.ensure(scopeHash)
        call.resolve(
            JSObject()
                .put("keyId", result.keyId)
                .put("provider", result.provider),
        )
    }

    @PluginMethod
    fun keystoreWrap(call: PluginCall) {
        val keyId = call.getString("keyId")
        val aadBase64 = call.getString("aadBase64")
        val plaintextBase64 = call.getString("plaintextBase64")
        if (keyId == null || aadBase64 == null || plaintextBase64 == null) {
            call.reject("keyId, aadBase64, and plaintextBase64 are required.", "INVALID_ARGUMENT")
            return
        }
        runOnIo(call) {
            val result = keystore.wrap(keyId, aadBase64, plaintextBase64)
            call.resolve(
                JSObject()
                    .put("algorithm", result.algorithm)
                    .put("ciphertextBase64", result.ciphertextBase64)
                    .put("ivBase64", result.ivBase64)
                    .put("keyId", result.keyId)
                    .put("provider", result.provider),
            )
        }
    }

    @PluginMethod
    fun keystoreUnwrap(call: PluginCall) {
        val keyId = call.getString("keyId")
        val aadBase64 = call.getString("aadBase64")
        val ivBase64 = call.getString("ivBase64")
        val ciphertextBase64 = call.getString("ciphertextBase64")
        if (keyId == null || aadBase64 == null || ivBase64 == null || ciphertextBase64 == null) {
            call.reject(
                "keyId, aadBase64, ivBase64, and ciphertextBase64 are required.",
                "INVALID_ARGUMENT",
            )
            return
        }
        runOnIo(call) {
            val plaintextBase64 = keystore.unwrap(keyId, aadBase64, ivBase64, ciphertextBase64)
            call.resolve(JSObject().put("plaintextBase64", plaintextBase64))
        }
    }

    @PluginMethod
    fun keystoreDelete(call: PluginCall) = withScopeHash(call) { scopeHash ->
        keystore.delete(scopeHash)
        call.resolve()
    }

    @PluginMethod
    fun manifestLoad(call: PluginCall) = withScopeHash(call) { scopeHash ->
        val manifestJson = manifestStore.load(scopeHash)
        call.resolve(JSObject().put("manifestJson", manifestJson ?: JSONObject.NULL))
    }

    @PluginMethod
    fun manifestCreateIfAbsent(call: PluginCall) =
        withScopeAndManifest(call) { scopeHash, manifestJson ->
            val result = manifestStore.createIfAbsent(scopeHash, manifestJson)
            call.resolve(
                JSObject()
                    .put("created", result.created)
                    .put("manifestJson", result.manifestJson),
            )
        }

    @PluginMethod
    fun manifestSave(call: PluginCall) =
        withScopeAndManifest(call) { scopeHash, manifestJson ->
            manifestStore.save(scopeHash, manifestJson)
            call.resolve()
        }

    @PluginMethod
    fun manifestDelete(call: PluginCall) = withScopeHash(call) { scopeHash ->
        manifestStore.delete(scopeHash)
        call.resolve()
    }

    @PluginMethod
    fun storageWipe(call: PluginCall) {
        runOnIo(call) {
            BackgroundSyncCoordinator.forContext(context).clearForStorageWipe()
            engineManager?.wipeOwnStorage()
                ?: tearleadsDeleteDirectoryRecursively(engineDir)
            tearleadsDeleteDirectoryRecursively(legacySqliteDir)
            tearleadsDeleteDirectoryRecursively(legacyBlobsDir)
            manifestStore.wipeAll()
            keystore.wipeAll()
            call.resolve()
        }
    }

    private fun withScopeHash(call: PluginCall, block: (String) -> Unit) {
        val scopeHash = call.getString("scopeHash")
        if (scopeHash == null) {
            call.reject("scopeHash is required.", "INVALID_ARGUMENT")
            return
        }
        runOnIo(call) { block(scopeHash) }
    }

    private fun withScopeAndManifest(
        call: PluginCall,
        block: (String, String) -> Unit,
    ) {
        val scopeHash = call.getString("scopeHash")
        val manifestJson = call.getString("manifestJson")
        if (scopeHash == null || manifestJson == null) {
            call.reject("scopeHash and manifestJson are required.", "INVALID_ARGUMENT")
            return
        }
        runOnIo(call) { block(scopeHash, manifestJson) }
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

    private fun rejectError(call: PluginCall, error: Throwable) {
        if (error is TearleadsEngineStorageException) {
            val code = if (error.isValidation) "INVALID_ARGUMENT" else "STORAGE_ERROR"
            call.reject(error.message ?: "Native storage error.", code)
        } else {
            call.reject(error.message ?: "Native storage error.", "STORAGE_ERROR", error as? Exception)
        }
    }
}
