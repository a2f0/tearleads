import Foundation

/// Closed playback phase for native iOS background audio.
public enum BackgroundAudioPhase: String, Equatable, Sendable {
    case idle
    case loading
    case playing
    case paused
    case ended
    case error
}

/// Complete state of the single active native background audio session.
public struct BackgroundAudioState: Equatable, Sendable {
    public let phase: BackgroundAudioPhase
    public let trackId: String?
    public let title: String
    public let positionSeconds: Double
    public let durationSeconds: Double?
    public let errorMessage: String?
    public let resumeAfterInterruption: Bool

    public static let idle = BackgroundAudioState(
        phase: .idle,
        trackId: nil,
        title: "",
        positionSeconds: 0,
        durationSeconds: nil,
        errorMessage: nil,
        resumeAfterInterruption: false
    )

    public init(
        phase: BackgroundAudioPhase,
        trackId: String?,
        title: String,
        positionSeconds: Double,
        durationSeconds: Double?,
        errorMessage: String?,
        resumeAfterInterruption: Bool
    ) {
        self.phase = phase
        self.trackId = trackId
        self.title = title
        self.positionSeconds = positionSeconds
        self.durationSeconds = durationSeconds
        self.errorMessage = errorMessage
        self.resumeAfterInterruption = resumeAfterInterruption
    }
}

/// Events driving the iOS background audio state machine.
public enum BackgroundAudioEvent: Equatable, Sendable {
    case loadRequested(trackId: String, title: String)
    case itemReady(durationSeconds: Double?)
    case playRequested
    case pauseRequested
    case seekRequested(positionSeconds: Double)
    case skipRequested(deltaSeconds: Double)
    case progressUpdated(positionSeconds: Double, durationSeconds: Double?)
    case playbackEnded
    case playbackFailed(message: String)
    case interruptionBegan
    case interruptionEnded(shouldResume: Bool)
    case routeAudioUnavailable
    case stopRequested
}

/// Side effects emitted when entering a new state.
public enum BackgroundAudioAction: Equatable, Sendable {
    case activateAudioSession
    case deactivateAudioSession
    case playerPlay
    case playerPause
    case playerSeek(Double)
    case playerStop
    case updateNowPlaying
    case clearNowPlaying
}

public struct BackgroundAudioTransition: Equatable, Sendable {
    public let state: BackgroundAudioState
    public let actions: [BackgroundAudioAction]
}

public func sanitizeAudioDuration(_ seconds: Double?) -> Double? {
    guard let seconds, seconds.isFinite, seconds > 0 else {
        return nil
    }
    return seconds
}

public func clampAudioPosition(_ seconds: Double, durationSeconds: Double?) -> Double {
    guard seconds.isFinite else {
        return 0
    }
    let nonNegative = max(0, seconds)
    if let duration = sanitizeAudioDuration(durationSeconds) {
        return min(nonNegative, duration)
    }
    return nonNegative
}

/// Validates that a staged audio file URL resolves strictly inside the app's
/// Caches directory and returns its canonical URL, or `nil` when rejected.
public func resolveAllowedBackgroundAudioCacheURL(_ fileURL: URL, cachesDirectory: URL) -> URL? {
    guard fileURL.isFileURL else {
        return nil
    }
    let resolvedCache = cachesDirectory.standardizedFileURL.resolvingSymlinksInPath().path
    let resolvedURL = fileURL.standardizedFileURL.resolvingSymlinksInPath()
    let resolvedFile = resolvedURL.path
    let prefix = resolvedCache.hasSuffix("/") ? resolvedCache : resolvedCache + "/"
    guard resolvedFile.hasPrefix(prefix), resolvedFile.count > prefix.count else {
        return nil
    }
    return resolvedURL
}

/// Pure transition function for the native iOS background audio state machine.
public func transitionBackgroundAudio(
    state: BackgroundAudioState,
    event: BackgroundAudioEvent
) -> BackgroundAudioTransition {
    switch event {
    case let .loadRequested(trackId, title):
        let next = BackgroundAudioState(
            phase: .loading,
            trackId: trackId,
            title: title,
            positionSeconds: 0,
            durationSeconds: nil,
            errorMessage: nil,
            resumeAfterInterruption: false
        )
        return BackgroundAudioTransition(
            state: next,
            actions: [.activateAudioSession, .updateNowPlaying]
        )

    case let .itemReady(durationSeconds):
        guard state.phase == .loading, let trackId = state.trackId else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        let next = BackgroundAudioState(
            phase: .playing,
            trackId: trackId,
            title: state.title,
            positionSeconds: 0,
            durationSeconds: sanitizeAudioDuration(durationSeconds),
            errorMessage: nil,
            resumeAfterInterruption: false
        )
        return BackgroundAudioTransition(
            state: next,
            actions: [.playerPlay, .updateNowPlaying]
        )

    case .playRequested:
        guard let trackId = state.trackId else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        switch state.phase {
        case .paused:
            let next = BackgroundAudioState(
                phase: .playing,
                trackId: trackId,
                title: state.title,
                positionSeconds: state.positionSeconds,
                durationSeconds: state.durationSeconds,
                errorMessage: nil,
                resumeAfterInterruption: false
            )
            return BackgroundAudioTransition(
                state: next,
                actions: [.activateAudioSession, .playerPlay, .updateNowPlaying]
            )
        case .ended:
            let next = BackgroundAudioState(
                phase: .playing,
                trackId: trackId,
                title: state.title,
                positionSeconds: 0,
                durationSeconds: state.durationSeconds,
                errorMessage: nil,
                resumeAfterInterruption: false
            )
            return BackgroundAudioTransition(
                state: next,
                actions: [.activateAudioSession, .playerSeek(0), .playerPlay, .updateNowPlaying]
            )
        case .idle, .loading, .playing, .error:
            return BackgroundAudioTransition(state: state, actions: [])
        }

    case .pauseRequested:
        guard state.phase == .playing, let trackId = state.trackId else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        let next = BackgroundAudioState(
            phase: .paused,
            trackId: trackId,
            title: state.title,
            positionSeconds: state.positionSeconds,
            durationSeconds: state.durationSeconds,
            errorMessage: nil,
            resumeAfterInterruption: false
        )
        return BackgroundAudioTransition(
            state: next,
            actions: [.playerPause, .updateNowPlaying]
        )

    case let .seekRequested(positionSeconds):
        guard let trackId = state.trackId,
              state.phase == .playing || state.phase == .paused || state.phase == .ended else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        let clamped = clampAudioPosition(positionSeconds, durationSeconds: state.durationSeconds)
        let nextPhase: BackgroundAudioPhase = state.phase == .ended ? .paused : state.phase
        let next = BackgroundAudioState(
            phase: nextPhase,
            trackId: trackId,
            title: state.title,
            positionSeconds: clamped,
            durationSeconds: state.durationSeconds,
            errorMessage: nil,
            resumeAfterInterruption: state.resumeAfterInterruption
        )
        return BackgroundAudioTransition(
            state: next,
            actions: [.playerSeek(clamped), .updateNowPlaying]
        )

    case let .skipRequested(deltaSeconds):
        guard deltaSeconds.isFinite else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        let target = state.positionSeconds + deltaSeconds
        return transitionBackgroundAudio(state: state, event: .seekRequested(positionSeconds: target))

    case let .progressUpdated(positionSeconds, durationSeconds):
        guard let trackId = state.trackId,
              state.phase == .playing || state.phase == .paused else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        let resolvedDuration = sanitizeAudioDuration(durationSeconds) ?? state.durationSeconds
        let clamped = clampAudioPosition(positionSeconds, durationSeconds: resolvedDuration)
        let next = BackgroundAudioState(
            phase: state.phase,
            trackId: trackId,
            title: state.title,
            positionSeconds: clamped,
            durationSeconds: resolvedDuration,
            errorMessage: nil,
            resumeAfterInterruption: state.resumeAfterInterruption
        )
        return BackgroundAudioTransition(state: next, actions: [.updateNowPlaying])

    case .playbackEnded:
        guard let trackId = state.trackId, state.phase != .idle else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        let next = BackgroundAudioState(
            phase: .ended,
            trackId: trackId,
            title: state.title,
            positionSeconds: state.durationSeconds ?? state.positionSeconds,
            durationSeconds: state.durationSeconds,
            errorMessage: nil,
            resumeAfterInterruption: false
        )
        return BackgroundAudioTransition(state: next, actions: [.updateNowPlaying])

    case let .playbackFailed(message):
        guard let trackId = state.trackId else {
            return BackgroundAudioTransition(state: .idle, actions: [.playerStop, .clearNowPlaying, .deactivateAudioSession])
        }
        let cleanMessage = message.trimmingCharacters(in: .whitespacesAndNewlines)
        let next = BackgroundAudioState(
            phase: .error,
            trackId: trackId,
            title: state.title,
            positionSeconds: 0,
            durationSeconds: nil,
            errorMessage: cleanMessage.isEmpty ? "Audio playback failed." : cleanMessage,
            resumeAfterInterruption: false
        )
        return BackgroundAudioTransition(
            state: next,
            actions: [.playerStop, .clearNowPlaying, .deactivateAudioSession]
        )

    case .interruptionBegan:
        guard state.phase == .playing, let trackId = state.trackId else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        let next = BackgroundAudioState(
            phase: .paused,
            trackId: trackId,
            title: state.title,
            positionSeconds: state.positionSeconds,
            durationSeconds: state.durationSeconds,
            errorMessage: nil,
            resumeAfterInterruption: true
        )
        return BackgroundAudioTransition(
            state: next,
            actions: [.playerPause, .updateNowPlaying]
        )

    case let .interruptionEnded(shouldResume):
        guard state.phase == .paused, state.resumeAfterInterruption, let trackId = state.trackId else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        if shouldResume {
            let next = BackgroundAudioState(
                phase: .playing,
                trackId: trackId,
                title: state.title,
                positionSeconds: state.positionSeconds,
                durationSeconds: state.durationSeconds,
                errorMessage: nil,
                resumeAfterInterruption: false
            )
            return BackgroundAudioTransition(
                state: next,
                actions: [.activateAudioSession, .playerPlay, .updateNowPlaying]
            )
        }
        let next = BackgroundAudioState(
            phase: .paused,
            trackId: trackId,
            title: state.title,
            positionSeconds: state.positionSeconds,
            durationSeconds: state.durationSeconds,
            errorMessage: nil,
            resumeAfterInterruption: false
        )
        return BackgroundAudioTransition(state: next, actions: [])

    case .routeAudioUnavailable:
        guard state.phase == .playing, let trackId = state.trackId else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        let next = BackgroundAudioState(
            phase: .paused,
            trackId: trackId,
            title: state.title,
            positionSeconds: state.positionSeconds,
            durationSeconds: state.durationSeconds,
            errorMessage: nil,
            resumeAfterInterruption: false
        )
        return BackgroundAudioTransition(
            state: next,
            actions: [.playerPause, .updateNowPlaying]
        )

    case .stopRequested:
        guard state.phase != .idle else {
            return BackgroundAudioTransition(state: .idle, actions: [])
        }
        return BackgroundAudioTransition(
            state: .idle,
            actions: [.playerStop, .clearNowPlaying, .deactivateAudioSession]
        )
    }
}

/// Serializes state into the Capacitor JS event/return payload.
public func backgroundAudioPayload(for state: BackgroundAudioState) -> [String: Any] {
    var payload: [String: Any] = ["status": state.phase.rawValue]
    if let trackId = state.trackId {
        payload["trackId"] = trackId
        payload["title"] = state.title
    }
    switch state.phase {
    case .playing, .paused:
        payload["positionSeconds"] = state.positionSeconds
        if let duration = state.durationSeconds {
            payload["durationSeconds"] = duration
        }
    case .ended:
        if let duration = state.durationSeconds {
            payload["durationSeconds"] = duration
        }
    case .error:
        if let errorMessage = state.errorMessage {
            payload["message"] = errorMessage
        }
    case .idle, .loading:
        break
    }
    return payload
}
