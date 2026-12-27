package com.tearleads.app

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * First-party Capacitor bridge exposing opt-in native Android background sync
 * (WorkManager periodic headless `cold_start` + exit-grace `drain`) backed by
 * `BackgroundSyncCoordinator`.
 */
@CapacitorPlugin(name = "BackgroundSync")
class BackgroundSyncPlugin : Plugin() {
    private val executor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "tearleads-bg-sync-plugin").apply { isDaemon = true }
    }

    override fun handleOnStop() {
        super.handleOnStop()
        val appContext = context?.applicationContext ?: return
        val coordinator = BackgroundSyncCoordinator.forContext(appContext)
        val bgGen = coordinator.markAppBackgrounded()
        try {
            executor.execute {
                coordinator.scheduleOnAppBackgrounded(bgGen)
            }
        } catch (_: RejectedExecutionException) {
            // Plugin shutting down.
        }
    }

    override fun handleOnResume() {
        super.handleOnResume()
        val appContext = context?.applicationContext ?: return
        val coordinator = BackgroundSyncCoordinator.forContext(appContext)
        coordinator.markAppForegrounded()
        try {
            executor.execute {
                coordinator.cancelQueuedExitDrainIfForegrounded()
            }
        } catch (_: RejectedExecutionException) {
            coordinator.cancelQueuedExitDrainIfForegrounded()
        }
    }

    override fun handleOnDestroy() {
        executor.shutdown()
    }

    @PluginMethod
    fun publishProfile(call: PluginCall) {
        val profileJson = call.getString("profileJson")
        if (profileJson.isNullOrEmpty()) {
            call.reject("profileJson is required.", "INVALID_ARGUMENT")
            return
        }
        runOnIo(call) { coordinator ->
            coordinator.publishProfile(profileJson)
            call.resolve()
        }
    }

    @PluginMethod
    fun clearProfile(call: PluginCall) {
        runOnIo(call) { coordinator ->
            coordinator.clearProfile()
            call.resolve()
        }
    }

    @PluginMethod
    fun setPendingWriteCount(call: PluginCall) {
        val count = call.getInt("count")
        if (count == null) {
            call.reject("count is required.", "INVALID_ARGUMENT")
            return
        }
        runOnIo(call) { coordinator ->
            coordinator.setPendingWriteCount(count)
            call.resolve()
        }
    }

    @PluginMethod
    fun getStatus(call: PluginCall) {
        runOnIo(call) { coordinator ->
            val result = JSObject()
            for ((key, value) in coordinator.statusPayload()) {
                result.put(key, value)
            }
            call.resolve(result)
        }
    }

    private fun runOnIo(call: PluginCall, block: (BackgroundSyncCoordinator) -> Unit) {
        val appContext = context?.applicationContext
        if (appContext == null) {
            call.reject("BackgroundSync plugin context is unavailable.", "PLUGIN_DESTROYED")
            return
        }
        try {
            executor.execute {
                try {
                    block(BackgroundSyncCoordinator.forContext(appContext))
                } catch (error: TearleadsEngineStorageException) {
                    val code = if (error.isValidation) "INVALID_ARGUMENT" else "STORAGE_ERROR"
                    call.reject(error.message ?: "Background sync error.", code)
                } catch (error: Throwable) {
                    call.reject(
                        error.message ?: "Background sync error.",
                        "STORAGE_ERROR",
                        error as? Exception,
                    )
                }
            }
        } catch (_: RejectedExecutionException) {
            call.reject("BackgroundSync plugin has been destroyed.", "PLUGIN_DESTROYED")
        }
    }
}
