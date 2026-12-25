package com.tearleads.app

import android.app.PendingIntent
import android.content.Intent
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService

/**
 * Foreground media playback service (`foregroundServiceType="mediaPlayback"`)
 * backed by Media3 `ExoPlayer` and `MediaSession`.
 *
 * Keeps audio playing when the user switches apps or locks the screen, handles
 * Android audio focus and headphone disconnect ("becoming noisy"), and exposes
 * lock-screen / Quick Settings transport controls through the media session.
 */
class BackgroundAudioService : MediaSessionService() {
    companion object {
        private const val SKIP_INTERVAL_MS = 15_000L

        @Volatile
        private var activeInstance: BackgroundAudioService? = null

        val isRunning: Boolean
            get() = activeInstance != null

        /**
         * Stops any surviving in-process playback service on the main thread
         * without binding or spawning a new service when none is active.
         */
        fun stopPlaybackIfRunning(): Boolean {
            val service = activeInstance ?: return false
            service.stopPlaybackAndSelf()
            return true
        }
    }

    private var mediaSession: MediaSession? = null

    override fun onCreate() {
        super.onCreate()
        activeInstance = this
        val audioAttributes = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

        val player = ExoPlayer.Builder(this)
            .setAudioAttributes(audioAttributes, /* handleAudioFocus = */ true)
            .setHandleAudioBecomingNoisy(true)
            .setSeekBackIncrementMs(SKIP_INTERVAL_MS)
            .setSeekForwardIncrementMs(SKIP_INTERVAL_MS)
            .build()

        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val sessionActivity = PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        mediaSession = MediaSession.Builder(this, player)
            .setSessionActivity(sessionActivity)
            .build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? =
        mediaSession

    override fun onTaskRemoved(rootIntent: Intent?) {
        val player = mediaSession?.player
        if (
            player == null ||
            !player.playWhenReady ||
            player.mediaItemCount == 0 ||
            player.playbackState == Player.STATE_ENDED
        ) {
            stopSelf()
        }
    }

    private fun stopPlaybackAndSelf() {
        mediaSession?.player?.let { player ->
            player.stop()
            player.clearMediaItems()
        }
        stopSelf()
    }

    override fun onDestroy() {
        if (activeInstance === this) {
            activeInstance = null
        }
        mediaSession?.run {
            player.release()
            release()
        }
        mediaSession = null
        super.onDestroy()
    }
}
