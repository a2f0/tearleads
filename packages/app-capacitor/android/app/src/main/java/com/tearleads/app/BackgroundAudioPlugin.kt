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
 * over a Media3 [MediaController].
 */
@CapacitorPlugin(name = "BackgroundAudio")
class BackgroundAudioPlugin : Plugin() {
    companion object {
        private const val PROGRESS_POLL_INTERVAL_MS = 500L
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var controllerFuture: ListenableFuture<MediaController>? = null
    private var controller: MediaController? = null
    private var progressJob: Job? = null
    private var lastSnapshot: BackgroundAudioSnapshot = BackgroundAudioSnapshot.IDLE
    private var lastErrorMessage: String? = null

    private val playerListener = object : Player.Listener {
        override fun onPlaybackStateChanged(playbackState: Int) {
            if (playbackState != Player.STATE_IDLE) {
                lastErrorMessage = null
            }
            syncAndNotify()
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            updateProgressTicker(isPlaying)
            syncAndNotify()
        }

        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            lastErrorMessage = null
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
            lastErrorMessage = error.localizedMessage ?: "Audio playback failed."
            updateProgressTicker(false)
            syncAndNotify()
        }
    }

    override fun handleOnDestroy() {
        progressJob?.cancel()
        progressJob = null
        controller?.removeListener(playerListener)
        controller = null
        controllerFuture?.let { MediaController.releaseFuture(it) }
        controllerFuture = null
        scope.cancel()
    }

    @PluginMethod
    fun getState(call: PluginCall) {
        withController(call) { ctrl ->
            val snapshot = readSnapshot(ctrl)
            lastSnapshot = snapshot
            call.resolve(snapshot.toJSObject())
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
        val mimeType = call.getString("mimeType")
        if (!isAllowedCacheAudioUri(fileUri, context.cacheDir)) {
            call.reject("fileUri must point to a local cached audio file.", "INVALID_ARGUMENT")
            return
        }

        withController(call) { ctrl ->
            lastErrorMessage = null
            val metadata = MediaMetadata.Builder()
                .setTitle(title)
                .build()
            val itemBuilder = MediaItem.Builder()
                .setMediaId(trackId)
                .setUri(Uri.parse(fileUri))
                .setMediaMetadata(metadata)
            if (!mimeType.isNullOrBlank()) {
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

    @PluginMethod
    fun pause(call: PluginCall) {
        withController(call) { ctrl ->
            ctrl.pause()
            val snapshot = readSnapshot(ctrl)
            emitIfChanged(snapshot)
            call.resolve(snapshot.toJSObject())
        }
    }

    @PluginMethod
    fun resume(call: PluginCall) {
        withController(call) { ctrl ->
            if (ctrl.playbackState == Player.STATE_ENDED) {
                ctrl.seekTo(0L)
            }
            ctrl.play()
            val snapshot = readSnapshot(ctrl)
            emitIfChanged(snapshot)
            call.resolve(snapshot.toJSObject())
        }
    }

    @PluginMethod
    fun seek(call: PluginCall) {
        val positionSeconds = call.getDouble("positionSeconds")
        if (positionSeconds == null) {
            call.reject("positionSeconds is required.", "INVALID_ARGUMENT")
            return
        }
        withController(call) { ctrl ->
            val targetMs = clampSeekPositionMs(positionSeconds, ctrl.duration)
            ctrl.seekTo(targetMs)
            val snapshot = readSnapshot(ctrl)
            emitIfChanged(snapshot)
            call.resolve(snapshot.toJSObject())
        }
    }

    @PluginMethod
    fun skipBy(call: PluginCall) {
        val deltaSeconds = call.getDouble("deltaSeconds")
        if (deltaSeconds == null) {
            call.reject("deltaSeconds is required.", "INVALID_ARGUMENT")
            return
        }
        withController(call) { ctrl ->
            val targetMs = computeSkippedPositionMs(ctrl.currentPosition, deltaSeconds, ctrl.duration)
            ctrl.seekTo(targetMs)
            val snapshot = readSnapshot(ctrl)
            emitIfChanged(snapshot)
            call.resolve(snapshot.toJSObject())
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        val existing = controller
        if (existing == null && controllerFuture == null) {
            lastErrorMessage = null
            emitIfChanged(BackgroundAudioSnapshot.IDLE)
            call.resolve(BackgroundAudioSnapshot.IDLE.toJSObject())
            return
        }
        withController(call) { ctrl ->
            lastErrorMessage = null
            updateProgressTicker(false)
            ctrl.stop()
            ctrl.clearMediaItems()
            emitIfChanged(BackgroundAudioSnapshot.IDLE)
            call.resolve(BackgroundAudioSnapshot.IDLE.toJSObject())
        }
    }

    private fun withController(call: PluginCall, action: (MediaController) -> Unit) {
        val existing = controller
        if (existing != null) {
            scope.launch { action(existing) }
            return
        }
        val future = controllerFuture ?: run {
            val token = SessionToken(
                context,
                ComponentName(context, BackgroundAudioService::class.java),
            )
            MediaController.Builder(context, token).buildAsync().also {
                controllerFuture = it
            }
        }
        future.addListener(
            {
                try {
                    val resolved = future.get()
                    if (controller !== resolved) {
                        controller?.removeListener(playerListener)
                        controller = resolved
                        resolved.addListener(playerListener)
                        updateProgressTicker(resolved.isPlaying)
                    }
                    action(resolved)
                } catch (error: Exception) {
                    controllerFuture = null
                    call.reject(
                        error.localizedMessage ?: "Failed to connect to background audio service.",
                        "AUDIO_SERVICE_UNAVAILABLE",
                        error,
                    )
                }
            },
            ContextCompat.getMainExecutor(context),
        )
    }

    private fun readSnapshot(ctrl: MediaController): BackgroundAudioSnapshot {
        val item = ctrl.currentMediaItem
        val trackId = item?.mediaId?.takeIf { it.isNotEmpty() }
        val title = item?.mediaMetadata?.title?.toString() ?: ""
        return resolveBackgroundAudioSnapshot(
            trackId = trackId,
            title = title,
            playbackState = ctrl.playbackState,
            isPlaying = ctrl.isPlaying,
            playWhenReady = ctrl.playWhenReady,
            positionMs = ctrl.currentPosition,
            durationMs = ctrl.duration,
            errorMessage = lastErrorMessage,
        )
    }

    private fun syncAndNotify() {
        val ctrl = controller ?: return
        emitIfChanged(readSnapshot(ctrl))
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
