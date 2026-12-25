import Foundation
import XCTest

@testable import BackgroundAudioState

final class BackgroundAudioStateTests: XCTestCase {
    func testLoadReadyPauseResumeSeekAndStopLifecycle() {
        var step = transitionBackgroundAudio(
            state: .idle,
            event: .loadRequested(trackId: "track-1", title: "Voice memo")
        )
        XCTAssertEqual(step.state, .loading(trackId: "track-1", title: "Voice memo"))
        XCTAssertEqual(
            step.actions,
            [.activateAudioSession, .enableRemoteCommands, .updateNowPlaying]
        )

        step = transitionBackgroundAudio(state: step.state, event: .itemReady(durationSeconds: 120))
        XCTAssertEqual(
            step.state,
            .playing(trackId: "track-1", title: "Voice memo", positionSeconds: 0, durationSeconds: 120)
        )
        XCTAssertEqual(step.actions, [.playerPlay, .updateNowPlaying])

        step = transitionBackgroundAudio(state: step.state, event: .seekRequested(positionSeconds: 999))
        XCTAssertEqual(
            step.state,
            .playing(trackId: "track-1", title: "Voice memo", positionSeconds: 120, durationSeconds: 120)
        )
        XCTAssertEqual(step.actions, [.playerSeek(120), .updateNowPlaying])

        step = transitionBackgroundAudio(state: step.state, event: .skipRequested(deltaSeconds: -15))
        XCTAssertEqual(
            step.state,
            .playing(trackId: "track-1", title: "Voice memo", positionSeconds: 105, durationSeconds: 120)
        )
        XCTAssertEqual(step.actions, [.playerSeek(105), .updateNowPlaying])

        step = transitionBackgroundAudio(state: step.state, event: .pauseRequested)
        XCTAssertEqual(
            step.state,
            .paused(
                trackId: "track-1",
                title: "Voice memo",
                positionSeconds: 105,
                durationSeconds: 120,
                resumeAfterInterruption: false
            )
        )
        XCTAssertEqual(step.actions, [.playerPause, .updateNowPlaying])

        step = transitionBackgroundAudio(state: step.state, event: .playRequested)
        XCTAssertEqual(step.state.phase, .playing)
        XCTAssertEqual(
            step.actions,
            [.activateAudioSession, .enableRemoteCommands, .playerPlay, .updateNowPlaying]
        )

        step = transitionBackgroundAudio(state: step.state, event: .stopRequested)
        XCTAssertEqual(step.state, .idle)
        XCTAssertEqual(
            step.actions,
            [.playerStop, .disableRemoteCommands, .clearNowPlaying, .deactivateAudioSession]
        )

        // Stopping when already idle must not disturb other apps' audio sessions or remote commands.
        let idleStop = transitionBackgroundAudio(state: .idle, event: .stopRequested)
        XCTAssertEqual(idleStop.state, .idle)
        XCTAssertEqual(idleStop.actions, [])
    }

    func testPlaybackFailureDisablesRemoteCommandsAndDeactivatesSession() {
        let loading = transitionBackgroundAudio(
            state: .idle,
            event: .loadRequested(trackId: "t1", title: "Memo")
        ).state
        let failed = transitionBackgroundAudio(
            state: loading,
            event: .playbackFailed(message: "Corrupt stream")
        )
        XCTAssertEqual(
            failed.state,
            .error(trackId: "t1", title: "Memo", message: "Corrupt stream")
        )
        XCTAssertEqual(
            failed.actions,
            [.playerStop, .disableRemoteCommands, .clearNowPlaying, .deactivateAudioSession]
        )
    }

    func testAudioInterruptionPausesAndResumesWhenAllowed() {
        let loaded = transitionBackgroundAudio(
            state: .idle,
            event: .loadRequested(trackId: "t1", title: "Memo")
        ).state
        let playing = transitionBackgroundAudio(
            state: loaded,
            event: .itemReady(durationSeconds: 60)
        ).state

        let interrupted = transitionBackgroundAudio(state: playing, event: .interruptionBegan)
        XCTAssertEqual(
            interrupted.state,
            .paused(
                trackId: "t1",
                title: "Memo",
                positionSeconds: 0,
                durationSeconds: 60,
                resumeAfterInterruption: true
            )
        )
        XCTAssertEqual(interrupted.actions, [.playerPause, .updateNowPlaying])

        let resumed = transitionBackgroundAudio(
            state: interrupted.state,
            event: .interruptionEnded(shouldResume: true)
        )
        XCTAssertEqual(
            resumed.state,
            .playing(trackId: "t1", title: "Memo", positionSeconds: 0, durationSeconds: 60)
        )
        XCTAssertEqual(resumed.actions, [.activateAudioSession, .playerPlay, .updateNowPlaying])
    }

    func testRouteAudioUnavailablePausesWithoutAutoResume() {
        let loaded = transitionBackgroundAudio(
            state: .idle,
            event: .loadRequested(trackId: "t1", title: "Memo")
        ).state
        let playing = transitionBackgroundAudio(
            state: loaded,
            event: .itemReady(durationSeconds: 60)
        ).state

        let unplugged = transitionBackgroundAudio(state: playing, event: .routeAudioUnavailable)
        XCTAssertEqual(
            unplugged.state,
            .paused(
                trackId: "t1",
                title: "Memo",
                positionSeconds: 0,
                durationSeconds: 60,
                resumeAfterInterruption: false
            )
        )
        XCTAssertEqual(unplugged.actions, [.playerPause, .updateNowPlaying])
    }

    func testPlayAfterEndedRestartsFromZero() {
        let loaded = transitionBackgroundAudio(
            state: .idle,
            event: .loadRequested(trackId: "t1", title: "Memo")
        ).state
        let playing = transitionBackgroundAudio(
            state: loaded,
            event: .itemReady(durationSeconds: 30)
        ).state
        let ended = transitionBackgroundAudio(state: playing, event: .playbackEnded).state
        XCTAssertEqual(ended, .ended(trackId: "t1", title: "Memo", durationSeconds: 30))

        let replayed = transitionBackgroundAudio(state: ended, event: .playRequested)
        XCTAssertEqual(
            replayed.state,
            .playing(trackId: "t1", title: "Memo", positionSeconds: 0, durationSeconds: 30)
        )
        XCTAssertEqual(
            replayed.actions,
            [.activateAudioSession, .enableRemoteCommands, .playerSeek(0), .playerPlay, .updateNowPlaying]
        )
    }

    func testCacheURLValidationRejectsTraversalAndNonFileURLs() {
        let caches = URL(fileURLWithPath: "/var/mobile/Caches", isDirectory: true)
        let valid = URL(fileURLWithPath: "/var/mobile/Caches/bg_audio_1_memo.mp3")
        let traversal = URL(fileURLWithPath: "/var/mobile/Caches/../Documents/secret.db")
        let remote = URL(string: "https://example.com/audio.mp3")!

        XCTAssertNotNil(resolveAllowedBackgroundAudioCacheURL(valid, cachesDirectory: caches))
        XCTAssertNil(resolveAllowedBackgroundAudioCacheURL(traversal, cachesDirectory: caches))
        XCTAssertNil(resolveAllowedBackgroundAudioCacheURL(remote, cachesDirectory: caches))
        XCTAssertEqual(normalizeAudioMimeType("audio/mp4; codecs=mp4a.40.2"), "audio/mp4")
        XCTAssertNil(normalizeAudioMimeType("; codecs=mp4a"))
        XCTAssertNil(normalizeAudioMimeType("  "))
        XCTAssertNil(normalizeAudioMimeType(nil))
    }

    func testPayloadSerializationMatchesWireContract() {
        let payload = backgroundAudioPayload(
            for: .playing(
                trackId: "blob-1",
                title: "Track 1",
                positionSeconds: 12.5,
                durationSeconds: 90
            )
        )
        XCTAssertEqual(payload["status"] as? String, "playing")
        XCTAssertEqual(payload["trackId"] as? String, "blob-1")
        XCTAssertEqual(payload["title"] as? String, "Track 1")
        XCTAssertEqual(payload["positionSeconds"] as? Double, 12.5)
        XCTAssertEqual(payload["durationSeconds"] as? Double, 90)
    }
}
