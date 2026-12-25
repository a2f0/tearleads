import AVFoundation
import Capacitor
import Foundation
import MediaPlayer

/// Native iOS background audio plugin backed by `AVAudioSession` (`.playback`),
/// `AVPlayer`, `MPNowPlayingInfoCenter`, and `MPRemoteCommandCenter`.
///
/// Playback continues when the user switches apps or locks the screen, with
/// lock-screen and Control Center transport controls. Calling `stop` pauses
/// playback, clears Now Playing metadata, and deactivates the audio session.
@objc(BackgroundAudioPlugin)
final class BackgroundAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "BackgroundAudioPlugin"
    let jsName = "BackgroundAudio"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "loadAndPlay", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seek", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "skipBy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise)
    ]

    private var controller: BackgroundAudioController?

    override func load() {
        Task { @MainActor [weak self] in
            guard let self else {
                return
            }
            let controller = self.ensureController()
            controller.installObserversAndCommands()
        }
    }

    deinit {
        let activeController = controller
        Task { @MainActor in
            activeController?.dispose()
        }
    }

    @MainActor
    private func ensureController() -> BackgroundAudioController {
        if let existing = controller {
            return existing
        }
        let created = BackgroundAudioController { [weak self] payload in
            self?.notifyListeners("stateChange", data: payload)
        }
        controller = created
        return created
    }

    @objc func getState(_ call: CAPPluginCall) {
        Task { @MainActor [weak self] in
            guard let self else {
                call.reject("BackgroundAudio plugin has been destroyed.", "PLUGIN_DESTROYED")
                return
            }
            call.resolve(self.ensureController().currentPayload())
        }
    }

    @objc func loadAndPlay(_ call: CAPPluginCall) {
        guard let trackId = call.getString("trackId"), !trackId.isEmpty,
              let fileUri = call.getString("fileUri"), !fileUri.isEmpty else {
            call.reject("trackId and fileUri are required.", "INVALID_ARGUMENT")
            return
        }
        let title = call.getString("title") ?? ""
        guard let fileURL = URL(string: fileUri),
              let cachesDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
              isAllowedBackgroundAudioCacheURL(fileURL, cachesDirectory: cachesDir) else {
            call.reject("fileUri must point to a local cached audio file.", "INVALID_ARGUMENT")
            return
        }

        Task { @MainActor [weak self] in
            guard let self else {
                call.reject("BackgroundAudio plugin has been destroyed.", "PLUGIN_DESTROYED")
                return
            }
            let payload = self.ensureController().loadAndPlay(
                trackId: trackId,
                title: title,
                fileURL: fileURL
            )
            call.resolve(payload)
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        Task { @MainActor [weak self] in
            guard let self else {
                call.reject("BackgroundAudio plugin has been destroyed.", "PLUGIN_DESTROYED")
                return
            }
            call.resolve(self.ensureController().applyAndRead(.pauseRequested))
        }
    }

    @objc func resume(_ call: CAPPluginCall) {
        Task { @MainActor [weak self] in
            guard let self else {
                call.reject("BackgroundAudio plugin has been destroyed.", "PLUGIN_DESTROYED")
                return
            }
            call.resolve(self.ensureController().applyAndRead(.playRequested))
        }
    }

    @objc func seek(_ call: CAPPluginCall) {
        guard let positionSeconds = call.getDouble("positionSeconds") else {
            call.reject("positionSeconds is required.", "INVALID_ARGUMENT")
            return
        }
        Task { @MainActor [weak self] in
            guard let self else {
                call.reject("BackgroundAudio plugin has been destroyed.", "PLUGIN_DESTROYED")
                return
            }
            call.resolve(self.ensureController().applyAndRead(.seekRequested(positionSeconds: positionSeconds)))
        }
    }

    @objc func skipBy(_ call: CAPPluginCall) {
        guard let deltaSeconds = call.getDouble("deltaSeconds") else {
            call.reject("deltaSeconds is required.", "INVALID_ARGUMENT")
            return
        }
        Task { @MainActor [weak self] in
            guard let self else {
                call.reject("BackgroundAudio plugin has been destroyed.", "PLUGIN_DESTROYED")
                return
            }
            call.resolve(self.ensureController().applyAndRead(.skipRequested(deltaSeconds: deltaSeconds)))
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        Task { @MainActor [weak self] in
            guard let self else {
                call.reject("BackgroundAudio plugin has been destroyed.", "PLUGIN_DESTROYED")
                return
            }
            call.resolve(self.ensureController().stop())
        }
    }
}

/// Main-actor controller owning the `AVPlayer`, `AVAudioSession`, Now Playing
/// metadata, and remote transport command registrations.
@MainActor
private final class BackgroundAudioController {
    private static let skipIntervalSeconds: Double = 15

    private let onStateChange: ([String: Any]) -> Void
    private var state: BackgroundAudioState = .idle
    private var player: AVPlayer?
    private var timeObserver: Any?
    private var itemStatusObservation: NSKeyValueObservation?
    private var notificationTokens: [NSObjectProtocol] = []
    private var remoteCommandTargets: [(MPRemoteCommand, Any)] = []
    private var activeGeneration: UInt64 = 0

    init(onStateChange: @escaping ([String: Any]) -> Void) {
        self.onStateChange = onStateChange
    }

    func currentPayload() -> [String: Any] {
        backgroundAudioPayload(for: state)
    }

    func installObserversAndCommands() {
        installSystemObservers()
        installRemoteCommands()
    }

    func loadAndPlay(trackId: String, title: String, fileURL: URL) -> [String: Any] {
        installObserversAndCommands()
        tearDownPlayer()

        activeGeneration &+= 1
        let generation = activeGeneration
        apply(event: .loadRequested(trackId: trackId, title: title))

        let item = AVPlayerItem(url: fileURL)
        let avPlayer = AVPlayer(playerItem: item)
        avPlayer.automaticallyWaitsToMinimizeStalling = true
        self.player = avPlayer

        observePlayerItem(item, generation: generation)
        installPeriodicTimeObserver(on: avPlayer, generation: generation)
        return backgroundAudioPayload(for: state)
    }

    func applyAndRead(_ event: BackgroundAudioEvent) -> [String: Any] {
        apply(event: event)
        return backgroundAudioPayload(for: state)
    }

    func stop() -> [String: Any] {
        activeGeneration &+= 1
        apply(event: .stopRequested)
        return backgroundAudioPayload(for: state)
    }

    func dispose() {
        for token in notificationTokens {
            NotificationCenter.default.removeObserver(token)
        }
        notificationTokens.removeAll()
        tearDownPlayer()
        removeRemoteCommands()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    private func apply(event: BackgroundAudioEvent) {
        let previous = state
        let transition = transitionBackgroundAudio(state: state, event: event)
        state = transition.state
        for action in transition.actions {
            execute(action)
        }
        if state != previous {
            onStateChange(backgroundAudioPayload(for: state))
        }
    }

    private func execute(_ action: BackgroundAudioAction) {
        switch action {
        case .activateAudioSession:
            let session = AVAudioSession.sharedInstance()
            try? session.setCategory(.playback, mode: .default)
            try? session.setActive(true)
        case .deactivateAudioSession:
            try? AVAudioSession.sharedInstance().setActive(
                false,
                options: [.notifyOthersOnDeactivation]
            )
        case .playerPlay:
            player?.play()
        case .playerPause:
            player?.pause()
        case let .playerSeek(seconds):
            let cmTime = CMTime(seconds: seconds, preferredTimescale: 600)
            player?.seek(to: cmTime, toleranceBefore: .zero, toleranceAfter: .zero)
        case .playerStop:
            tearDownPlayer()
        case .updateNowPlaying:
            refreshNowPlayingInfo()
        case .clearNowPlaying:
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        }
    }

    private func refreshNowPlayingInfo() {
        guard state.trackId != nil, state.phase != .idle, state.phase != .error else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: state.title,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: state.positionSeconds,
            MPNowPlayingInfoPropertyPlaybackRate: state.phase == .playing ? 1.0 : 0.0
        ]
        if let duration = state.durationSeconds {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func observePlayerItem(_ item: AVPlayerItem, generation: UInt64) {
        itemStatusObservation = item.observe(\.status, options: [.new, .initial]) { [weak self] observed, _ in
            Task { @MainActor [weak self] in
                guard let self, self.activeGeneration == generation else {
                    return
                }
                switch observed.status {
                case .readyToPlay:
                    let duration = sanitizeAudioDuration(observed.duration.seconds)
                    self.apply(event: .itemReady(durationSeconds: duration))
                case .failed:
                    let message = observed.error?.localizedDescription ?? "Audio playback failed."
                    self.apply(event: .playbackFailed(message: message))
                case .unknown:
                    break
                @unknown default:
                    break
                }
            }
        }
    }

    private func installPeriodicTimeObserver(on avPlayer: AVPlayer, generation: UInt64) {
        let interval = CMTime(seconds: 0.5, preferredTimescale: 600)
        timeObserver = avPlayer.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            Task { @MainActor [weak self] in
                guard let self, self.activeGeneration == generation else {
                    return
                }
                let duration = self.player?.currentItem?.duration.seconds
                self.apply(event: .progressUpdated(positionSeconds: time.seconds, durationSeconds: duration))
            }
        }
    }

    private func tearDownPlayer() {
        itemStatusObservation?.invalidate()
        itemStatusObservation = nil
        if let observer = timeObserver, let avPlayer = player {
            avPlayer.removeTimeObserver(observer)
        }
        timeObserver = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
    }

    private func installSystemObservers() {
        guard notificationTokens.isEmpty else {
            return
        }
        let center = NotificationCenter.default
        notificationTokens.append(
            center.addObserver(
                forName: .AVPlayerItemDidPlayToEndTime,
                object: nil,
                queue: .main
            ) { [weak self] notification in
                Task { @MainActor [weak self] in
                    guard let self,
                          let finishedItem = notification.object as? AVPlayerItem,
                          finishedItem === self.player?.currentItem else {
                        return
                    }
                    self.apply(event: .playbackEnded)
                }
            }
        )
        notificationTokens.append(
            center.addObserver(
                forName: .AVPlayerItemFailedToPlayToEndTime,
                object: nil,
                queue: .main
            ) { [weak self] notification in
                Task { @MainActor [weak self] in
                    guard let self,
                          let failedItem = notification.object as? AVPlayerItem,
                          failedItem === self.player?.currentItem else {
                        return
                    }
                    let error = notification.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
                    self.apply(event: .playbackFailed(message: error?.localizedDescription ?? "Audio playback failed."))
                }
            }
        )
        notificationTokens.append(
            center.addObserver(
                forName: AVAudioSession.interruptionNotification,
                object: nil,
                queue: .main
            ) { [weak self] notification in
                guard let userInfo = notification.userInfo,
                      let rawType = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
                      let type = AVAudioSession.InterruptionType(rawValue: rawType) else {
                    return
                }
                let rawOptions = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
                let shouldResume = AVAudioSession.InterruptionOptions(rawValue: rawOptions).contains(.shouldResume)
                Task { @MainActor [weak self] in
                    switch type {
                    case .began:
                        self?.apply(event: .interruptionBegan)
                    case .ended:
                        self?.apply(event: .interruptionEnded(shouldResume: shouldResume))
                    @unknown default:
                        break
                    }
                }
            }
        )
        notificationTokens.append(
            center.addObserver(
                forName: AVAudioSession.routeChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] notification in
                guard let rawReason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                      let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason),
                      reason == .oldDeviceUnavailable else {
                    return
                }
                Task { @MainActor [weak self] in
                    self?.apply(event: .routeAudioUnavailable)
                }
            }
        )
    }

    private func installRemoteCommands() {
        guard remoteCommandTargets.isEmpty else {
            return
        }
        let commandCenter = MPRemoteCommandCenter.shared()

        commandCenter.playCommand.isEnabled = true
        remoteCommandTargets.append((
            commandCenter.playCommand,
            commandCenter.playCommand.addTarget { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.apply(event: .playRequested)
                }
                return .success
            }
        ))

        commandCenter.pauseCommand.isEnabled = true
        remoteCommandTargets.append((
            commandCenter.pauseCommand,
            commandCenter.pauseCommand.addTarget { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.apply(event: .pauseRequested)
                }
                return .success
            }
        ))

        commandCenter.togglePlayPauseCommand.isEnabled = true
        remoteCommandTargets.append((
            commandCenter.togglePlayPauseCommand,
            commandCenter.togglePlayPauseCommand.addTarget { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else {
                        return
                    }
                    if self.state.phase == .playing {
                        self.apply(event: .pauseRequested)
                    } else {
                        self.apply(event: .playRequested)
                    }
                }
                return .success
            }
        ))

        commandCenter.changePlaybackPositionCommand.isEnabled = true
        remoteCommandTargets.append((
            commandCenter.changePlaybackPositionCommand,
            commandCenter.changePlaybackPositionCommand.addTarget { [weak self] event in
                guard let positionEvent = event as? MPChangePlaybackPositionCommandEvent else {
                    return .commandFailed
                }
                let target = positionEvent.positionTime
                Task { @MainActor [weak self] in
                    self?.apply(event: .seekRequested(positionSeconds: target))
                }
                return .success
            }
        ))

        commandCenter.skipForwardCommand.isEnabled = true
        commandCenter.skipForwardCommand.preferredIntervals = [NSNumber(value: Self.skipIntervalSeconds)]
        remoteCommandTargets.append((
            commandCenter.skipForwardCommand,
            commandCenter.skipForwardCommand.addTarget { [weak self] event in
                let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? Self.skipIntervalSeconds
                Task { @MainActor [weak self] in
                    self?.apply(event: .skipRequested(deltaSeconds: interval))
                }
                return .success
            }
        ))

        commandCenter.skipBackwardCommand.isEnabled = true
        commandCenter.skipBackwardCommand.preferredIntervals = [NSNumber(value: Self.skipIntervalSeconds)]
        remoteCommandTargets.append((
            commandCenter.skipBackwardCommand,
            commandCenter.skipBackwardCommand.addTarget { [weak self] event in
                let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? Self.skipIntervalSeconds
                Task { @MainActor [weak self] in
                    self?.apply(event: .skipRequested(deltaSeconds: -interval))
                }
                return .success
            }
        ))
    }

    private func removeRemoteCommands() {
        for (command, target) in remoteCommandTargets {
            command.removeTarget(target)
        }
        remoteCommandTargets.removeAll()
    }
}
