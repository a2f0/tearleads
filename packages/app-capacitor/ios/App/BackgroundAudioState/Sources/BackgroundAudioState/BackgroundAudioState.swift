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
/// Each case carries only the data valid for that phase so invalid combinations
/// are unrepresentable.
public enum BackgroundAudioState: Equatable, Sendable {
    case idle
    case loading(trackId: String, title: String)
    case playing(
        trackId: String,
        title: String,
        positionSeconds: Double,
        durationSeconds: Double?
    )
    case paused(
        trackId: String,
        title: String,
        positionSeconds: Double,
        durationSeconds: Double?,
        resumeAfterInterruption: Bool
    )
    case ended(
        trackId: String,
        title: String,
        durationSeconds: Double?
    )
    case error(
        trackId: String,
        title: String,
        message: String
    )

    public var phase: BackgroundAudioPhase {
        switch self {
        case .idle: return .idle
        case .loading: return .loading
        case .playing: return .playing
        case .paused: return .paused
        case .ended: return .ended
        case .error: return .error
        }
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
    case enableRemoteCommands
    case disableRemoteCommands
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

/// Strips optional MIME parameters (such as `; codecs=...`), returning `nil`
/// when the base type is empty.
public func normalizeAudioMimeType(_ raw: String?) -> String? {
    guard let raw else {
        return nil
    }
    let base = raw.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
        .first
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
    guard let base, !base.isEmpty else {
        return nil
    }
    return base
}

/// Validates that a staged audio file URL resolves strictly inside the app's
/// Caches directory and returns its canonical URL, or `nil` when rejected.
public func resolveAllowedBackgroundAudioCacheURL(_ fileURL: URL, cachesDirectory: URL) -> URL? {
    guard fileURL.isFileURL else {
        return nil
    }
    let resolvedCache = cachesDirectory.resolvingSymlinksInPath().standardizedFileURL.path
    let resolvedURL = fileURL.resolvingSymlinksInPath().standardizedFileURL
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
        return BackgroundAudioTransition(
            state: .loading(trackId: trackId, title: title),
            actions: [.activateAudioSession, .enableRemoteCommands, .updateNowPlaying]
        )

    case let .itemReady(durationSeconds):
        guard case let .loading(trackId, title) = state else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        return BackgroundAudioTransition(
            state: .playing(
                trackId: trackId,
                title: title,
                positionSeconds: 0,
                durationSeconds: sanitizeAudioDuration(durationSeconds)
            ),
            actions: [.playerPlay, .updateNowPlaying]
        )

    case .playRequested:
        switch state {
        case let .paused(trackId, title, positionSeconds, durationSeconds, _):
            return BackgroundAudioTransition(
                state: .playing(
                    trackId: trackId,
                    title: title,
                    positionSeconds: positionSeconds,
                    durationSeconds: durationSeconds
                ),
                actions: [.activateAudioSession, .enableRemoteCommands, .playerPlay, .updateNowPlaying]
            )
        case let .ended(trackId, title, durationSeconds):
            return BackgroundAudioTransition(
                state: .playing(
                    trackId: trackId,
                    title: title,
                    positionSeconds: 0,
                    durationSeconds: durationSeconds
                ),
                actions: [.activateAudioSession, .enableRemoteCommands, .playerSeek(0), .playerPlay, .updateNowPlaying]
            )
        case .idle, .loading, .playing, .error:
            return BackgroundAudioTransition(state: state, actions: [])
        }

    case .pauseRequested:
        guard case let .playing(trackId, title, positionSeconds, durationSeconds) = state else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        return BackgroundAudioTransition(
            state: .paused(
                trackId: trackId,
                title: title,
                positionSeconds: positionSeconds,
                durationSeconds: durationSeconds,
                resumeAfterInterruption: false
            ),
            actions: [.playerPause, .updateNowPlaying]
        )

    case let .seekRequested(positionSeconds):
        switch state {
        case let .playing(trackId, title, _, durationSeconds):
            let clamped = clampAudioPosition(positionSeconds, durationSeconds: durationSeconds)
            return BackgroundAudioTransition(
                state: .playing(
                    trackId: trackId,
                    title: title,
                    positionSeconds: clamped,
                    durationSeconds: durationSeconds
                ),
                actions: [.playerSeek(clamped), .updateNowPlaying]
            )
        case let .paused(trackId, title, _, durationSeconds, resumeAfterInterruption):
            let clamped = clampAudioPosition(positionSeconds, durationSeconds: durationSeconds)
            return BackgroundAudioTransition(
                state: .paused(
                    trackId: trackId,
                    title: title,
                    positionSeconds: clamped,
                    durationSeconds: durationSeconds,
                    resumeAfterInterruption: resumeAfterInterruption
                ),
                actions: [.playerSeek(clamped), .updateNowPlaying]
            )
        case let .ended(trackId, title, durationSeconds):
            let clamped = clampAudioPosition(positionSeconds, durationSeconds: durationSeconds)
            return BackgroundAudioTransition(
                state: .paused(
                    trackId: trackId,
                    title: title,
                    positionSeconds: clamped,
                    durationSeconds: durationSeconds,
                    resumeAfterInterruption: false
                ),
                actions: [.playerSeek(clamped), .updateNowPlaying]
            )
        case .idle, .loading, .error:
            return BackgroundAudioTransition(state: state, actions: [])
        }

    case let .skipRequested(deltaSeconds):
        guard deltaSeconds.isFinite else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        let currentPosition: Double
        switch state {
        case let .playing(_, _, positionSeconds, _), let .paused(_, _, positionSeconds, _, _):
            currentPosition = positionSeconds
        case let .ended(_, _, durationSeconds):
            currentPosition = durationSeconds ?? 0
        case .idle, .loading, .error:
            return BackgroundAudioTransition(state: state, actions: [])
        }
        return transitionBackgroundAudio(
            state: state,
            event: .seekRequested(positionSeconds: currentPosition + deltaSeconds)
        )

    case let .progressUpdated(positionSeconds, durationSeconds):
        switch state {
        case let .playing(trackId, title, _, existingDuration):
            let resolvedDuration = sanitizeAudioDuration(durationSeconds) ?? existingDuration
            let clamped = clampAudioPosition(positionSeconds, durationSeconds: resolvedDuration)
            return BackgroundAudioTransition(
                state: .playing(
                    trackId: trackId,
                    title: title,
                    positionSeconds: clamped,
                    durationSeconds: resolvedDuration
                ),
                actions: [.updateNowPlaying]
            )
        case let .paused(trackId, title, _, existingDuration, resumeAfterInterruption):
            let resolvedDuration = sanitizeAudioDuration(durationSeconds) ?? existingDuration
            let clamped = clampAudioPosition(positionSeconds, durationSeconds: resolvedDuration)
            return BackgroundAudioTransition(
                state: .paused(
                    trackId: trackId,
                    title: title,
                    positionSeconds: clamped,
                    durationSeconds: resolvedDuration,
                    resumeAfterInterruption: resumeAfterInterruption
                ),
                actions: [.updateNowPlaying]
            )
        case .idle, .loading, .ended, .error:
            return BackgroundAudioTransition(state: state, actions: [])
        }

    case .playbackEnded:
        switch state {
        case let .loading(trackId, title):
            return BackgroundAudioTransition(
                state: .ended(trackId: trackId, title: title, durationSeconds: nil),
                actions: [.updateNowPlaying]
            )
        case let .playing(trackId, title, _, durationSeconds),
             let .paused(trackId, title, _, durationSeconds, _):
            return BackgroundAudioTransition(
                state: .ended(trackId: trackId, title: title, durationSeconds: durationSeconds),
                actions: [.updateNowPlaying]
            )
        case .idle, .ended, .error:
            return BackgroundAudioTransition(state: state, actions: [])
        }

    case let .playbackFailed(message):
        let cleanMessage = message.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedMessage = cleanMessage.isEmpty ? "Audio playback failed." : cleanMessage
        switch state {
        case let .loading(trackId, title),
             let .playing(trackId, title, _, _),
             let .paused(trackId, title, _, _, _),
             let .ended(trackId, title, _):
            return BackgroundAudioTransition(
                state: .error(trackId: trackId, title: title, message: resolvedMessage),
                actions: [.playerStop, .disableRemoteCommands, .clearNowPlaying, .deactivateAudioSession]
            )
        case .idle, .error:
            return BackgroundAudioTransition(state: state, actions: [])
        }

    case .interruptionBegan:
        guard case let .playing(trackId, title, positionSeconds, durationSeconds) = state else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        return BackgroundAudioTransition(
            state: .paused(
                trackId: trackId,
                title: title,
                positionSeconds: positionSeconds,
                durationSeconds: durationSeconds,
                resumeAfterInterruption: true
            ),
            actions: [.playerPause, .updateNowPlaying]
        )

    case let .interruptionEnded(shouldResume):
        guard case let .paused(trackId, title, positionSeconds, durationSeconds, true) = state else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        if shouldResume {
            return BackgroundAudioTransition(
                state: .playing(
                    trackId: trackId,
                    title: title,
                    positionSeconds: positionSeconds,
                    durationSeconds: durationSeconds
                ),
                actions: [.activateAudioSession, .playerPlay, .updateNowPlaying]
            )
        }
        return BackgroundAudioTransition(
            state: .paused(
                trackId: trackId,
                title: title,
                positionSeconds: positionSeconds,
                durationSeconds: durationSeconds,
                resumeAfterInterruption: false
            ),
            actions: []
        )

    case .routeAudioUnavailable:
        guard case let .playing(trackId, title, positionSeconds, durationSeconds) = state else {
            return BackgroundAudioTransition(state: state, actions: [])
        }
        return BackgroundAudioTransition(
            state: .paused(
                trackId: trackId,
                title: title,
                positionSeconds: positionSeconds,
                durationSeconds: durationSeconds,
                resumeAfterInterruption: false
            ),
            actions: [.playerPause, .updateNowPlaying]
        )

    case .stopRequested:
        if case .idle = state {
            return BackgroundAudioTransition(state: .idle, actions: [])
        }
        return BackgroundAudioTransition(
            state: .idle,
            actions: [.playerStop, .disableRemoteCommands, .clearNowPlaying, .deactivateAudioSession]
        )
    }
}

/// Serializes state into the Capacitor JS event/return payload.
public func backgroundAudioPayload(for state: BackgroundAudioState) -> [String: Any] {
    switch state {
    case .idle:
        return ["status": BackgroundAudioPhase.idle.rawValue]
    case let .loading(trackId, title):
        return [
            "status": BackgroundAudioPhase.loading.rawValue,
            "trackId": trackId,
            "title": title
        ]
    case let .playing(trackId, title, positionSeconds, durationSeconds):
        var payload: [String: Any] = [
            "status": BackgroundAudioPhase.playing.rawValue,
            "trackId": trackId,
            "title": title,
            "positionSeconds": positionSeconds
        ]
        if let durationSeconds {
            payload["durationSeconds"] = durationSeconds
        }
        return payload
    case let .paused(trackId, title, positionSeconds, durationSeconds, _):
        var payload: [String: Any] = [
            "status": BackgroundAudioPhase.paused.rawValue,
            "trackId": trackId,
            "title": title,
            "positionSeconds": positionSeconds
        ]
        if let durationSeconds {
            payload["durationSeconds"] = durationSeconds
        }
        return payload
    case let .ended(trackId, title, durationSeconds):
        var payload: [String: Any] = [
            "status": BackgroundAudioPhase.ended.rawValue,
            "trackId": trackId,
            "title": title
        ]
        if let durationSeconds {
            payload["durationSeconds"] = durationSeconds
        }
        return payload
    case let .error(trackId, title, message):
        return [
            "status": BackgroundAudioPhase.error.rawValue,
            "trackId": trackId,
            "title": title,
            "message": message
        ]
    }
}
