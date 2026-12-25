package com.tearleads.app

import android.content.ComponentName
import android.net.Uri
import androidx.core.content.ContextCompat
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.common.util.concurrent.ListenableFuture
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Capacitor plugin bridging WebView audio controls to [BackgroundAudioService]
 * over a Media3 [MediaController]. All connection and playback state is
 * confined to `Dispatchers.Main` via the closed [ControllerConnection] union.
 */
@CapacitorPlugin(name = "BackgroundAudio")
class BackgroundAudioPlugin : Plugin() {
    companion object {
        private const val PROGRESS_POLL_INTERVAL_MS = 500L
    }

    private sealed interface ControllerConnection {
        data object Disconnected : ControllerConnection

        data class Connecting(
            val future: ListenableFuture<MediaController>,
            val waiters: MutableList<(Result<MediaController>) -> Unit>,
        ) : ControllerConnection

        data class Connected(val controller: MediaController) : ControllerConnection

        data object Destroyed : ControllerConnection
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var connection: ControllerConnection = ControllerConnection.Disconnected
    private var progressJob: Job? = null
    private var lastSnapshot: BackgroundAudioSnapshot = BackgroundAudioSnapshot.IDLE

    private val controllerListener = object : MediaController.Listener {
        override fun onDisconnected(controller: MediaController) {
            scope.launch(Dispatchers.Main) {
                val active = connection as? ControllerConnection.Connected ?: return@launch
                if (active.controller !== controller) {
                    return@launch
                }
                transitionConnection(ControllerConnection.Disconnected)
                emitIfChanged(BackgroundAudioSnapshot.IDLE)
            }
        }
    }

    private val playerListener = object : Player.Listener {
        override fun onPlaybackStateChanged(playbackState: Int) {
            syncAndNotify()
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            updateProgressTicker(isPlaying)
            syncAndNotify()
        }

        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            syncAndNotify()
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int,
        ) {
            syncAndNotify()
        }

        override fun onPlayerError(error: PlaybackException) {
            updateProgressTicker(false)
            syncAndNotify()
        }
    }

    override fun handleOnDestroy() {
        transitionConnection(ControllerConnection.Destroyed)
        scope.cancel()
    }

    @PluginMethod
    fun getState(call: PluginCall) {
        scope.launch {
            withActiveServiceController(call) { ctrl ->
                val snapshot = readSnapshot(ctrl)
                lastSnapshot = snapshot
                call.resolve(snapshot.toJSObject())
            }
        }
    }

    @PluginMethod
    fun loadAndPlay(call: PluginCall) {
        val trackId = call.getString("trackId")
        val fileUri = call.getString("fileUri")
        if (trackId.isNullOrEmpty() || fileUri.isNullOrEmpty()) {
            call.reject("trackId and fileUri are required.", "INVALID_ARGUMENT")
            return
        }
        val title = call.getString("title") ?: ""
        val mimeType = normalizeAudioMimeType(call.getString("mimeType"))
        val canonicalFile = resolveAllowedCacheAudioFile(fileUri, context.cacheDir)
        if (canonicalFile == null) {
            call.reject("fileUri must point to a local cached audio file.", "INVALID_ARGUMENT")
            return
        }

        scope.launch {
            withController(call) { ctrl ->
                val metadata = MediaMetadata.Builder()
                    .setTitle(title)
                    .build()
                val itemBuilder = MediaItem.Builder()
                    .setMediaId(trackId)
                    .setUri(Uri.fromFile(canonicalFile))
                    .setMediaMetadata(metadata)
                if (mimeType != null) {
                    itemBuilder.setMimeType(mimeType)
                }
                ctrl.setMediaItem(itemBuilder.build())
                ctrl.prepare()
                ctrl.play()
                val snapshot = readSnapshot(ctrl)
                emitIfChanged(snapshot)
                call.resolve(snapshot.toJSObject())
            }
        }
    }

    @PluginMethod
    fun pause(call: PluginCall) {
        scope.launch {
            withActiveServiceController(call) { ctrl ->
                ctrl.pause()
                val snapshot = readSnapshot(ctrl)
                emitIfChanged(snapshot)
                call.resolve(snapshot.toJSObject())
            }
        }
    }

    @PluginMethod
    fun resume(call: PluginCall) {
        scope.launch {
            withActiveServiceController(call) { ctrl ->
                if (ctrl.playbackState == Player.STATE_ENDED) {
                    ctrl.seekTo(0L)
                }
                ctrl.play()
                val snapshot = readSnapshot(ctrl)
                emitIfChanged(snapshot)
                call.resolve(snapshot.toJSObject())
            }
        }
    }

    @PluginMethod
    fun seek(call: PluginCall) {
        val positionSeconds = call.getDouble("positionSeconds")
        if (positionSeconds == null) {
            call.reject("positionSeconds is required.", "INVALID_ARGUMENT")
            return
        }
        scope.launch {
            withActiveServiceController(call) { ctrl ->
                val targetMs = clampSeekPositionMs(positionSeconds, ctrl.duration)
                ctrl.seekTo(targetMs)
                val snapshot = readSnapshot(ctrl)
                emitIfChanged(snapshot)
                call.resolve(snapshot.toJSObject())
            }
        }
    }

    @PluginMethod
    fun skipBy(call: PluginCall) {
        val deltaSeconds = call.getDouble("deltaSeconds")
        if (deltaSeconds == null) {
            call.reject("deltaSeconds is required.", "INVALID_ARGUMENT")
            return
        }
        scope.launch {
            withActiveServiceController(call) { ctrl ->
                val targetMs = computeSkippedPositionMs(ctrl.currentPosition, deltaSeconds, ctrl.duration)
                ctrl.seekTo(targetMs)
                val snapshot = readSnapshot(ctrl)
                emitIfChanged(snapshot)
                call.resolve(snapshot.toJSObject())
            }
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        scope.launch {
            when (val current = connection) {
                ControllerConnection.Destroyed -> {
                    call.reject("BackgroundAudio plugin has been destroyed.", "PLUGIN_DESTROYED")
                }
                ControllerConnection.Disconnected, is ControllerConnection.Connecting -> {
                    // Cancel any in-flight connect (preventing earlier queued loads
                    // from starting after stop) and stop any surviving in-process
                    // service without spawning one when playback is inactive.
                    transitionConnection(ControllerConnection.Disconnected)
                    BackgroundAudioService.stopPlaybackIfRunning()
                    emitIfChanged(BackgroundAudioSnapshot.IDLE)
                    call.resolve(BackgroundAudioSnapshot.IDLE.toJSObject())
                }
                is ControllerConnection.Connected -> {
                    updateProgressTicker(false)
                    if (current.controller.isConnected) {
                        current.controller.stop()
                        current.controller.clearMediaItems()
                    }
                    transitionConnection(ControllerConnection.Disconnected)
                    BackgroundAudioService.stopPlaybackIfRunning()
                    emitIfChanged(BackgroundAudioSnapshot.IDLE)
                    call.resolve(BackgroundAudioSnapshot.IDLE.toJSObject())
                }
            }
        }
    }

    /**
     * Single transition point for [connection], ensuring previous controller or
     * in-flight future resources are torn down cleanly when leaving a state.
     */
    private fun transitionConnection(next: ControllerConnection) {
        val previous = connection
        if (previous === next) {
            return
        }
        connection = next
        if (previous is ControllerConnection.Connected) {
            updateProgressTicker(false)
            previous.controller.removeListener(playerListener)
            previous.controller.release()
        } else if (previous is ControllerConnection.Connecting && next !is ControllerConnection.Connected) {
            val err = IllegalStateException("BackgroundAudio plugin connection closed.")
            val waiters = previous.waiters.toList()
            previous.waiters.clear()
            waiters.forEach { it(Result.failure(err)) }
            MediaController.releaseFuture(previous.future)
        }
        if (next is ControllerConnection.Connected) {
            next.controller.addListener(playerListener)
            updateProgressTicker(next.controller.isPlaying)
        } else if (next is ControllerConnection.Destroyed) {
            updateProgressTicker(false)
        }
    }

    private fun withActiveServiceController(call: PluginCall, action: (MediaController) -> Unit) {
        if (connection is ControllerConnection.Disconnected && !BackgroundAudioService.isRunning) {
            emitIfChanged(BackgroundAudioSnapshot.IDLE)
            call.resolve(BackgroundAudioSnapshot.IDLE.toJSObject())
            return
        }
        withController(call, action)
    }

    private fun withController(call: PluginCall, action: (MediaController) -> Unit) {
        when (val current = connection) {
            ControllerConnection.Destroyed -> {
                call.reject("BackgroundAudio plugin has been destroyed.", "PLUGIN_DESTROYED")
            }
            is ControllerConnection.Connected -> {
                if (current.controller.isConnected) {
                    action(current.controller)
                } else {
                    transitionConnection(ControllerConnection.Disconnected)
                    connectAndRun(call, action)
                }
            }
            is ControllerConnection.Connecting -> {
                current.waiters.add(wrapWaiter(call, action))
            }
            ControllerConnection.Disconnected -> {
                connectAndRun(call, action)
            }
        }
    }

    private fun connectAndRun(call: PluginCall, action: (MediaController) -> Unit) {
        val token = SessionToken(
            context,
            ComponentName(context, BackgroundAudioService::class.java),
        )
        val future = MediaController.Builder(context, token)
            .setListener(controllerListener)
            .buildAsync()
        val connecting = ControllerConnection.Connecting(
            future = future,
            waiters = mutableListOf(wrapWaiter(call, action)),
        )
        transitionConnection(connecting)

        future.addListener(
            {
                if (connection !== connecting) {
                    MediaController.releaseFuture(future)
                    return@addListener
                }
                val waiters = connecting.waiters.toList()
                connecting.waiters.clear()
                try {
                    val resolved = future.get()
                    if (connection !== connecting) {
                        resolved.release()
                        return@addListener
                    }
                    transitionConnection(ControllerConnection.Connected(resolved))
                    waiters.forEach { it(Result.success(resolved)) }
                } catch (error: Exception) {
                    if (connection === connecting) {
                        transitionConnection(ControllerConnection.Disconnected)
                    }
                    waiters.forEach { it(Result.failure(error)) }
                }
            },
            ContextCompat.getMainExecutor(context),
        )
    }

    private fun wrapWaiter(
        call: PluginCall,
        action: (MediaController) -> Unit,
    ): (Result<MediaController>) -> Unit = { result ->
        result.fold(
            onSuccess = { ctrl ->
                val active = connection as? ControllerConnection.Connected
                when {
                    connection is ControllerConnection.Destroyed -> {
                        call.reject("BackgroundAudio plugin has been destroyed.", "PLUGIN_DESTROYED")
                    }
                    active != null && active.controller === ctrl && ctrl.isConnected -> {
                        action(ctrl)
                    }
                    else -> {
                        call.reject(
                            "Background audio controller disconnected before command executed.",
                            "AUDIO_SERVICE_UNAVAILABLE",
                        )
                    }
                }
            },
            onFailure = { error ->
                call.reject(
                    error.localizedMessage ?: "Failed to connect to background audio service.",
                    "AUDIO_SERVICE_UNAVAILABLE",
                    error as? Exception,
                )
            },
        )
    }

    private fun readSnapshot(ctrl: MediaController): BackgroundAudioSnapshot {
        val item = ctrl.currentMediaItem
        val trackId = item?.mediaId?.takeIf { it.isNotEmpty() }
        val title = item?.mediaMetadata?.title?.toString() ?: ""
        val errorMessage = ctrl.playerError?.let { error ->
            error.localizedMessage ?: "Audio playback failed."
        }
        return resolveBackgroundAudioSnapshot(
            trackId = trackId,
            title = title,
            playbackState = ctrl.playbackState,
            isPlaying = ctrl.isPlaying,
            positionMs = ctrl.currentPosition,
            durationMs = ctrl.duration,
            errorMessage = errorMessage,
        )
    }

    private fun syncAndNotify() {
        val active = connection as? ControllerConnection.Connected ?: return
        if (!active.controller.isConnected) {
            return
        }
        emitIfChanged(readSnapshot(active.controller))
    }

    private fun emitIfChanged(next: BackgroundAudioSnapshot) {
        if (next != lastSnapshot) {
            lastSnapshot = next
            notifyListeners("stateChange", next.toJSObject())
        }
    }

    private fun updateProgressTicker(playing: Boolean) {
        if (!playing) {
            progressJob?.cancel()
            progressJob = null
            return
        }
        if (progressJob?.isActive == true) {
            return
        }
        progressJob = scope.launch {
            while (isActive) {
                delay(PROGRESS_POLL_INTERVAL_MS)
                syncAndNotify()
            }
        }
    }
}
