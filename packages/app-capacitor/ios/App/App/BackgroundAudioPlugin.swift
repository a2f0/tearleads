import AVFoundation
import Capacitor
import Foundation
import MediaPlayer
import os

/// Native iOS background audio plugin backed by `AVAudioSession` (`.playback`),
/// `AVPlayer`, `MPNowPlayingInfoCenter`, and `MPRemoteCommandCenter`.
///
/// Playback continues when the user switches apps or locks the screen, with
/// lock-screen and Control Center transport controls enabled only while a track
/// is active. Calling `stop` pauses playback, disables remote commands, clears
/// Now Playing metadata, and deactivates the audio session.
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
            self?.ensureController().installSystemObservers()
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

    private func runOnMain(
        _ call: CAPPluginCall,
        _ action: @MainActor @escaping (BackgroundAudioController) -> [String: Any]
    ) {
        Task { @MainActor [weak self] in
            guard let self else {
                call.reject("BackgroundAudio plugin has been destroyed.", "PLUGIN_DESTROYED")
                return
            }
            call.resolve(action(self.ensureController()))
        }
    }

    @objc func getState(_ call: CAPPluginCall) {
        runOnMain(call) { $0.currentPayload() }
    }

    @objc func loadAndPlay(_ call: CAPPluginCall) {
        guard let trackId = call.getString("trackId"), !trackId.isEmpty,
              let fileUri = call.getString("fileUri"), !fileUri.isEmpty else {
            call.reject("trackId and fileUri are required.", "INVALID_ARGUMENT")
            return
        }
        let title = call.getString("title") ?? ""
        let mimeType = call.getString("mimeType")?
            .split(separator: ";")
            .first
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }
        guard let fileURL = URL(string: fileUri),
              let cachesDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
              let canonicalURL = resolveAllowedBackgroundAudioCacheURL(fileURL, cachesDirectory: cachesDir) else {
            call.reject("fileUri must point to a local cached audio file.", "INVALID_ARGUMENT")
            return
        }
        runOnMain(call) {
            $0.loadAndPlay(trackId: trackId, title: title, fileURL: canonicalURL, mimeType: mimeType)
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        runOnMain(call) { $0.applyAndRead(.pauseRequested) }
    }

    @objc func resume(_ call: CAPPluginCall) {
        runOnMain(call) { $0.applyAndRead(.playRequested) }
    }

    @objc func seek(_ call: CAPPluginCall) {
        guard let positionSeconds = call.getDouble("positionSeconds") else {
            call.reject("positionSeconds is required.", "INVALID_ARGUMENT")
            return
        }
        runOnMain(call) { $0.applyAndRead(.seekRequested(positionSeconds: positionSeconds)) }
    }

    @objc func skipBy(_ call: CAPPluginCall) {
        guard let deltaSeconds = call.getDouble("deltaSeconds") else {
            call.reject("deltaSeconds is required.", "INVALID_ARGUMENT")
            return
        }
        runOnMain(call) { $0.applyAndRead(.skipRequested(deltaSeconds: deltaSeconds)) }
    }

    @objc func stop(_ call: CAPPluginCall) {
        runOnMain(call) { $0.stop() }
    }
}

/// Main-actor controller owning the `AVPlayer`, `AVAudioSession`, Now Playing
/// metadata, and scoped remote transport command registrations.
@MainActor
private final class BackgroundAudioController {
    private static let skipIntervalSeconds: Double = 15

    private let onStateChange: ([String: Any]) -> Void
    private let remoteCommandsActive = OSAllocatedUnfairLock(initialState: false)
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

    func loadAndPlay(trackId: String, title: String, fileURL: URL, mimeType: String?) -> [String: Any] {
        installSystemObservers()
        tearDownPlayer()

        activeGeneration &+= 1
        let generation = activeGeneration
        apply(event: .loadRequested(trackId: trackId, title: title))

        let assetOptions: [String: Any] = mimeType.map { [AVURLAssetOverrideMIMETypeKey: $0] } ?? [:]
        let asset = AVURLAsset(url: fileURL, options: assetOptions)
        let item = AVPlayerItem(asset: asset)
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
        disableRemoteCommands()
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
        case .enableRemoteCommands:
            enableRemoteCommands()
        case .disableRemoteCommands:
            disableRemoteCommands()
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
        let title: String
        let elapsed: Double
        let rate: Double
        let duration: Double?
        switch state {
        case let .loading(_, trackTitle):
            title = trackTitle
            elapsed = 0
            rate = 0
            duration = nil
        case let .playing(_, trackTitle, positionSeconds, durationSeconds):
            title = trackTitle
            elapsed = positionSeconds
            rate = 1.0
            duration = durationSeconds
        case let .paused(_, trackTitle, positionSeconds, durationSeconds, _):
            title = trackTitle
            elapsed = positionSeconds
            rate = 0
            duration = durationSeconds
        case let .ended(_, trackTitle, durationSeconds):
            title = trackTitle
            elapsed = durationSeconds ?? 0
            rate = 0
            duration = durationSeconds
        case .idle, .error:
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: elapsed,
            MPNowPlayingInfoPropertyPlaybackRate: rate
        ]
        if let duration {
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

    func installSystemObservers() {
        guard notificationTokens.isEmpty else {
            return
        }
        let center = NotificationCenter.default
        notificationTokens.append(
            center.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: nil, queue: .main) { [weak self] notification in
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
            center.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: nil, queue: .main) { [weak self] notification in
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
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] notification in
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
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] notification in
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

    private func enableRemoteCommands() {
        remoteCommandsActive.withLock { $0 = true }
        guard remoteCommandTargets.isEmpty else {
            return
        }
        let commandCenter = MPRemoteCommandCenter.shared()
        let activeLock = remoteCommandsActive

        func register(_ command: MPRemoteCommand, handler: @escaping (MPRemoteCommandEvent) -> MPRemoteCommandHandlerStatus) {
            command.isEnabled = true
            let token = command.addTarget { event in
                guard activeLock.withLock({ $0 }) else {
                    return .noSuchContent
                }
                return handler(event)
            }
            remoteCommandTargets.append((command, token))
        }

        register(commandCenter.playCommand) { [weak self] _ in
            Task { @MainActor [weak self] in self?.apply(event: .playRequested) }
            return .success
        }
        register(commandCenter.pauseCommand) { [weak self] _ in
            Task { @MainActor [weak self] in self?.apply(event: .pauseRequested) }
            return .success
        }
        register(commandCenter.togglePlayPauseCommand) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.apply(event: self.state.phase == .playing ? .pauseRequested : .playRequested)
            }
            return .success
        }
        register(commandCenter.changePlaybackPositionCommand) { [weak self] event in
            guard let positionEvent = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            let target = positionEvent.positionTime
            Task { @MainActor [weak self] in self?.apply(event: .seekRequested(positionSeconds: target)) }
            return .success
        }
        commandCenter.skipForwardCommand.preferredIntervals = [NSNumber(value: Self.skipIntervalSeconds)]
        register(commandCenter.skipForwardCommand) { [weak self] event in
            let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? Self.skipIntervalSeconds
            Task { @MainActor [weak self] in self?.apply(event: .skipRequested(deltaSeconds: interval)) }
            return .success
        }
        commandCenter.skipBackwardCommand.preferredIntervals = [NSNumber(value: Self.skipIntervalSeconds)]
        register(commandCenter.skipBackwardCommand) { [weak self] event in
            let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? Self.skipIntervalSeconds
            Task { @MainActor [weak self] in self?.apply(event: .skipRequested(deltaSeconds: -interval)) }
            return .success
        }
    }

    private func disableRemoteCommands() {
        remoteCommandsActive.withLock { $0 = false }
        for (command, target) in remoteCommandTargets {
            command.removeTarget(target)
            command.isEnabled = false
        }
        remoteCommandTargets.removeAll()
    }
}
