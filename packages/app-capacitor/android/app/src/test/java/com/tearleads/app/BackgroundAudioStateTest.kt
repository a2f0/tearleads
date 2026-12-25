package com.tearleads.app

import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.File

class BackgroundAudioStateTest {
    @Test
    fun resolveSnapshotMapsMedia3StatesAndAudioFocusSuppressionCleanly() {
        assertEquals(
            BackgroundAudioSnapshot.IDLE,
            resolveBackgroundAudioSnapshot(
                trackId = null,
                title = "",
                playbackState = MediaPlaybackState.IDLE,
                isPlaying = false,
                positionMs = 0L,
                durationMs = -1L,
                errorMessage = null,
            ),
        )

        val playing = resolveBackgroundAudioSnapshot(
            trackId = "track-1",
            title = "Voice memo",
            playbackState = MediaPlaybackState.READY,
            isPlaying = true,
            positionMs = 12_500L,
            durationMs = 90_000L,
            errorMessage = null,
        )
        assertEquals(BackgroundAudioPhase.PLAYING, playing.phase)
        assertEquals("track-1", playing.trackId)
        assertEquals("Voice memo", playing.title)
        assertEquals(12.5, playing.positionSeconds, 0.001)
        assertEquals(90.0, playing.durationSeconds!!, 0.001)

        // READY with isPlaying=false (including transient audio focus loss) surfaces as paused.
        val paused = resolveBackgroundAudioSnapshot(
            trackId = "track-1",
            title = "Voice memo",
            playbackState = MediaPlaybackState.READY,
            isPlaying = false,
            positionMs = 45_000L,
            durationMs = 90_000L,
            errorMessage = null,
        )
        assertEquals(BackgroundAudioPhase.PAUSED, paused.phase)

        val ended = resolveBackgroundAudioSnapshot(
            trackId = "track-1",
            title = "Voice memo",
            playbackState = MediaPlaybackState.ENDED,
            isPlaying = false,
            positionMs = 90_000L,
            durationMs = 90_000L,
            errorMessage = null,
        )
        assertEquals(BackgroundAudioPhase.ENDED, ended.phase)

        val failed = resolveBackgroundAudioSnapshot(
            trackId = "track-1",
            title = "Voice memo",
            playbackState = MediaPlaybackState.IDLE,
            isPlaying = false,
            positionMs = 0L,
            durationMs = -1L,
            errorMessage = "Decoder failure",
        )
        assertEquals(BackgroundAudioPhase.ERROR, failed.phase)
        assertEquals("Decoder failure", failed.message)
    }

    @Test
    fun seekAndSkipClampToValidRange() {
        assertEquals(0L, clampSeekPositionMs(-10.0, 60_000L))
        assertEquals(60_000L, clampSeekPositionMs(120.0, 60_000L))
        assertEquals(0L, clampSeekPositionMs(Double.NaN, 60_000L))
        assertEquals(45_000L, computeSkippedPositionMs(30_000L, 15.0, 60_000L))
        assertEquals(0L, computeSkippedPositionMs(5_000L, -15.0, 60_000L))
        assertEquals(60_000L, computeSkippedPositionMs(55_000L, 15.0, 60_000L))
        assertNull(sanitizeDurationSeconds(-1L))
        assertEquals(30.0, sanitizeDurationSeconds(30_000L)!!, 0.001)
        assertEquals("audio/mp4", normalizeAudioMimeType("audio/mp4; codecs=mp4a.40.2"))
        assertEquals("audio/mpeg", normalizeAudioMimeType(" audio/mpeg "))
        assertNull(normalizeAudioMimeType("  "))
        assertNull(normalizeAudioMimeType(null))
    }

    @Test
    fun cacheUriResolutionReturnsCanonicalFileAndRejectsTraversalOrRemoteUris() {
        val tempRoot = File(System.getProperty("java.io.tmpdir"), "tearleads-bg-audio-test")
        val cacheDir = File(tempRoot, "cache")
        val outsideDir = File(tempRoot, "files")
        cacheDir.mkdirs()
        outsideDir.mkdirs()
        try {
            val validFile = File(cacheDir, "bg_audio_1_memo.mp3")
            val traversalUri = "${cacheDir.toURI()}../files/secret.db"

            val resolved = resolveAllowedCacheAudioFile(validFile.toURI().toString(), cacheDir)
            assertNotNull(resolved)
            assertEquals(validFile.canonicalPath, resolved?.path)
            assertNull(resolveAllowedCacheAudioFile(traversalUri, cacheDir))
            assertNull(resolveAllowedCacheAudioFile("https://example.com/audio.mp3", cacheDir))
            assertNull(resolveAllowedCacheAudioFile("content://com.other/file", cacheDir))
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun pluginExposesExpectedCapacitorBridgeContract() {
        val pluginClass = BackgroundAudioPlugin::class.java
        val annotation = pluginClass.getAnnotation(CapacitorPlugin::class.java)
        assertEquals("BackgroundAudio", annotation?.name)

        val methods = pluginClass.declaredMethods
            .filter { it.isAnnotationPresent(PluginMethod::class.java) }
            .map { it.name }
            .toSet()
        assertEquals(
            setOf("getState", "loadAndPlay", "pause", "resume", "seek", "skipBy", "stop"),
            methods,
        )
    }
}
