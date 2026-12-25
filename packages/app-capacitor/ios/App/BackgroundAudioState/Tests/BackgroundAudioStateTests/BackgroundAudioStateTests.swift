import Foundation
import XCTest

@testable import BackgroundAudioState

final class BackgroundAudioStateTests: XCTestCase {
    func testLoadReadyPauseResumeSeekAndStopLifecycle() {
        var step = transitionBackgroundAudio(
            state: .idle,
            event: .loadRequested(trackId: "track-1", title: "Voice memo")
        )
        XCTAssertEqual(step.state.phase, .loading)
        XCTAssertEqual(step.actions, [.activateAudioSession, .updateNowPlaying])

        step = transitionBackgroundAudio(state: step.state, event: .itemReady(durationSeconds: 120))
        XCTAssertEqual(step.state.phase, .playing)
        XCTAssertEqual(step.state.durationSeconds, 120)
        XCTAssertEqual(step.actions, [.playerPlay, .updateNowPlaying])

        step = transitionBackgroundAudio(state: step.state, event: .seekRequested(positionSeconds: 999))
        XCTAssertEqual(step.state.positionSeconds, 120)
        XCTAssertEqual(step.actions, [.playerSeek(120), .updateNowPlaying])

        step = transitionBackgroundAudio(state: step.state, event: .skipRequested(deltaSeconds: -15))
        XCTAssertEqual(step.state.positionSeconds, 105)
        XCTAssertEqual(step.actions, [.playerSeek(105), .updateNowPlaying])

        step = transitionBackgroundAudio(state: step.state, event: .pauseRequested)
        XCTAssertEqual(step.state.phase, .paused)
        XCTAssertEqual(step.actions, [.playerPause, .updateNowPlaying])

        step = transitionBackgroundAudio(state: step.state, event: .playRequested)
        XCTAssertEqual(step.state.phase, .playing)
        XCTAssertEqual(step.actions, [.activateAudioSession, .playerPlay, .updateNowPlaying])

        step = transitionBackgroundAudio(state: step.state, event: .stopRequested)
        XCTAssertEqual(step.state, .idle)
        XCTAssertEqual(step.actions, [.playerStop, .clearNowPlaying, .deactivateAudioSession])

        // Stopping when already idle must not disturb other apps' audio sessions.
        let idleStop = transitionBackgroundAudio(state: .idle, event: .stopRequested)
        XCTAssertEqual(idleStop.state, .idle)
        XCTAssertEqual(idleStop.actions, [])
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
        XCTAssertEqual(interrupted.state.phase, .paused)
        XCTAssertTrue(interrupted.state.resumeAfterInterruption)
        XCTAssertEqual(interrupted.actions, [.playerPause, .updateNowPlaying])

        let resumed = transitionBackgroundAudio(
            state: interrupted.state,
            event: .interruptionEnded(shouldResume: true)
        )
        XCTAssertEqual(resumed.state.phase, .playing)
        XCTAssertFalse(resumed.state.resumeAfterInterruption)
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
        XCTAssertEqual(unplugged.state.phase, .paused)
        XCTAssertFalse(unplugged.state.resumeAfterInterruption)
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
        XCTAssertEqual(ended.phase, .ended)

        let replayed = transitionBackgroundAudio(state: ended, event: .playRequested)
        XCTAssertEqual(replayed.state.phase, .playing)
        XCTAssertEqual(replayed.state.positionSeconds, 0)
        XCTAssertEqual(
            replayed.actions,
            [.activateAudioSession, .playerSeek(0), .playerPlay, .updateNowPlaying]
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
    }

    func testPayloadSerializationMatchesWireContract() {
        let payload = backgroundAudioPayload(for: BackgroundAudioState(
            phase: .playing,
            trackId: "blob-1",
            title: "Track 1",
            positionSeconds: 12.5,
            durationSeconds: 90,
            errorMessage: nil,
            resumeAfterInterruption: false
        ))
        XCTAssertEqual(payload["status"] as? String, "playing")
        XCTAssertEqual(payload["trackId"] as? String, "blob-1")
        XCTAssertEqual(payload["title"] as? String, "Track 1")
        XCTAssertEqual(payload["positionSeconds"] as? Double, 12.5)
        XCTAssertEqual(payload["durationSeconds"] as? Double, 90)
    }
}
