package com.tearleads.app

import com.getcapacitor.JSObject
import java.io.File
import java.net.URI
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong

/** Closed playback phase matching the Capacitor TypeScript wire contract. */
internal enum class BackgroundAudioPhase(val wireValue: String) {
    IDLE("idle"),
    LOADING("loading"),
    PLAYING("playing"),
    PAUSED("paused"),
    ENDED("ended"),
    ERROR("error"),
}

internal data class BackgroundAudioSnapshot(
    val phase: BackgroundAudioPhase,
    val trackId: String? = null,
    val title: String = "",
    val positionSeconds: Double = 0.0,
    val durationSeconds: Double? = null,
    val message: String? = null,
) {
    fun toJSObject(): JSObject {
        val obj = JSObject().put("status", phase.wireValue)
        if (!trackId.isNullOrEmpty()) {
            obj.put("trackId", trackId)
            obj.put("title", title)
        }
        when (phase) {
            BackgroundAudioPhase.PLAYING, BackgroundAudioPhase.PAUSED -> {
                obj.put("positionSeconds", positionSeconds)
                durationSeconds?.let { obj.put("durationSeconds", it) }
            }
            BackgroundAudioPhase.ENDED -> {
                durationSeconds?.let { obj.put("durationSeconds", it) }
            }
            BackgroundAudioPhase.ERROR -> {
                obj.put("message", message ?: "Audio playback failed.")
            }
            BackgroundAudioPhase.IDLE, BackgroundAudioPhase.LOADING -> Unit
        }
        return obj
    }

    companion object {
        val IDLE = BackgroundAudioSnapshot(phase = BackgroundAudioPhase.IDLE)
    }
}

/** Media3 `Player.STATE_*` numeric constants mirrored here for pure JVM tests. */
internal object MediaPlaybackState {
    const val IDLE = 1
    const val BUFFERING = 2
    const val READY = 3
    const val ENDED = 4
}

internal fun sanitizeDurationSeconds(durationMs: Long): Double? =
    if (durationMs > 0L) durationMs / 1000.0 else null

/** Strips optional MIME parameters (such as `; codecs=...`) for Media3. */
internal fun normalizeAudioMimeType(raw: String?): String? =
    raw?.substringBefore(';')?.trim()?.takeIf { it.isNotEmpty() }

internal fun clampSeekPositionMs(targetSeconds: Double, durationMs: Long): Long {
    if (!targetSeconds.isFinite()) {
        return 0L
    }
    val targetMs = max(0L, (targetSeconds * 1000.0).roundToLong())
    return if (durationMs > 0L) min(targetMs, durationMs) else targetMs
}

internal fun computeSkippedPositionMs(
    currentPositionMs: Long,
    deltaSeconds: Double,
    durationMs: Long,
): Long {
    if (!deltaSeconds.isFinite()) {
        return max(0L, currentPositionMs)
    }
    val deltaMs = (deltaSeconds * 1000.0).roundToLong()
    val raw = max(0L, max(0L, currentPositionMs) + deltaMs)
    return if (durationMs > 0L) min(raw, durationMs) else raw
}

/**
 * Validates that a `file://` URI resolves strictly inside the app's cache
 * directory and returns its canonical [File], or `null` when rejected.
 */
internal fun resolveAllowedCacheAudioFile(fileUri: String, cacheDir: File): File? {
    val parsed = try {
        URI(fileUri)
    } catch (_: Exception) {
        return null
    }
    if (!"file".equals(parsed.scheme, ignoreCase = true) || parsed.path.isNullOrEmpty()) {
        return null
    }
    return try {
        val canonicalCache = cacheDir.canonicalPath
        val prefix = if (canonicalCache.endsWith(File.separator)) {
            canonicalCache
        } else {
            canonicalCache + File.separator
        }
        val canonicalFile = File(parsed).canonicalFile
        val canonicalTarget = canonicalFile.path
        if (canonicalTarget.startsWith(prefix) && canonicalTarget.length > prefix.length) {
            canonicalFile
        } else {
            null
        }
    } catch (_: Exception) {
        null
    }
}

/**
 * Pure projection from Media3 `Player` state into our closed
 * [BackgroundAudioSnapshot].
 */
internal fun resolveBackgroundAudioSnapshot(
    trackId: String?,
    title: String,
    playbackState: Int,
    isPlaying: Boolean,
    positionMs: Long,
    durationMs: Long,
    errorMessage: String?,
): BackgroundAudioSnapshot {
    if (trackId.isNullOrEmpty()) {
        return BackgroundAudioSnapshot.IDLE
    }
    if (!errorMessage.isNullOrBlank()) {
        return BackgroundAudioSnapshot(
            phase = BackgroundAudioPhase.ERROR,
            trackId = trackId,
            title = title,
            message = errorMessage.trim(),
        )
    }
    val durationSeconds = sanitizeDurationSeconds(durationMs)
    val clampedPositionMs = clampSeekPositionMs(max(0L, positionMs) / 1000.0, durationMs)
    val positionSeconds = clampedPositionMs / 1000.0
    return when (playbackState) {
        MediaPlaybackState.IDLE -> BackgroundAudioSnapshot.IDLE
        MediaPlaybackState.BUFFERING -> BackgroundAudioSnapshot(
            phase = BackgroundAudioPhase.LOADING,
            trackId = trackId,
            title = title,
        )
        MediaPlaybackState.ENDED -> BackgroundAudioSnapshot(
            phase = BackgroundAudioPhase.ENDED,
            trackId = trackId,
            title = title,
            durationSeconds = durationSeconds,
        )
        MediaPlaybackState.READY -> BackgroundAudioSnapshot(
            phase = if (isPlaying) {
                BackgroundAudioPhase.PLAYING
            } else {
                BackgroundAudioPhase.PAUSED
            },
            trackId = trackId,
            title = title,
            positionSeconds = positionSeconds,
            durationSeconds = durationSeconds,
        )
        else -> BackgroundAudioSnapshot.IDLE
    }
}
