import Capacitor
import Foundation

/// First-party Capacitor engine and keystore plugin backed by
/// `TearleadsNative.xcframework` (`libtearleads_native`) and iOS Keychain.
@objc(TearleadsEnginePlugin)
final class TearleadsEnginePlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "TearleadsEnginePlugin"
    let jsName = "TearleadsEngine"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getCapabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "engineRpc", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keystoreDelete", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keystoreEnsure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keystoreUnwrap", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keystoreWrap", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "manifestCreateIfAbsent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "manifestDelete", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "manifestLoad", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "manifestSave", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storageWipe", returnType: CAPPluginReturnPromise)
    ]

    private let queue = DispatchQueue(label: "com.tearleads.app.tearleads-engine", qos: .userInitiated)
    private let queueKey = DispatchSpecificKey<Void>()
    private let engineDir: URL
    private let legacyBlobsDir: URL
    private let legacySqliteDir: URL
    private var engineManager: TearleadsNativeEngineManager?
    private var engineProviderToken: UInt64?
    private let keystore = TearleadsNativeKeystore()
    private let manifestStore: TearleadsNativeManifestStore

    override init() {
        let baseDir = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first ?? FileManager.default.temporaryDirectory
        let rootDir = baseDir.appendingPathComponent("tearleads", isDirectory: true)
        let engineDir = rootDir.appendingPathComponent("engine", isDirectory: true)
        let keyringDir = rootDir.appendingPathComponent("keyring", isDirectory: true)
        let legacyBlobsDir = rootDir.appendingPathComponent("blobs", isDirectory: true)
        let legacySqliteDir = rootDir.appendingPathComponent("sqlite", isDirectory: true)
        let keystore = self.keystore
        let manifestStore = TearleadsNativeManifestStore(keyringDir: keyringDir)
        let engineBackend = TearleadsNativeDynamicEngineBackend.resolve()
        self.engineDir = engineDir
        self.legacyBlobsDir = legacyBlobsDir
        self.legacySqliteDir = legacySqliteDir
        self.manifestStore = manifestStore
        var createdManager: TearleadsNativeEngineManager?
        super.init()
        if let engineBackend {
            let manager = TearleadsNativeEngineManager(
                engineDir: engineDir,
                backend: engineBackend,
                onWipeSiblingStorage: {
                    try BackgroundSyncCoordinator.shared.clearForStorageWipe()
                    try Self.removeDirectoryIfPresent(legacySqliteDir)
                    try Self.removeDirectoryIfPresent(legacyBlobsDir)
                    try manifestStore.wipeAll()
                    try keystore.wipeAll()
                },
                onPushEvents: { [weak self] connectionId, payloadJson in
                    self?.notifyListeners(
                        "enginePush",
                        data: [
                            "connectionId": connectionId,
                            "payloadJson": payloadJson
                        ]
                    )
                },
                beginExclusiveVaultAccess: {
                    try BackgroundSyncCoordinator.shared.acquireForegroundReservation()
                },
                endExclusiveVaultAccess: { token in
                    BackgroundSyncCoordinator.shared.releaseForegroundReservation(token)
                }
            )
            self.engineProviderToken = BackgroundSyncCoordinator.shared.attachEngineProvider(
                hasOpenPersistentConnection: { manager.hasOpenPersistentConnection() },
                activePersistentHandles: { manager.activePersistentHandles() }
            )
            createdManager = manager
        }
        self.engineManager = createdManager
        queue.setSpecific(key: queueKey, value: ())
    }

    deinit {
        let token = engineProviderToken
        let engine = engineManager
        let cleanup = {
            engine?.closeAll()
            if let token {
                BackgroundSyncCoordinator.shared.detachEngineProvider(token: token)
            }
        }
        if DispatchQueue.getSpecific(key: queueKey) != nil {
            cleanup()
        } else {
            queue.async(execute: cleanup)
        }
    }

    private static func removeDirectoryIfPresent(_ url: URL) throws {
        if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }

    private func runOnQueue(_ call: CAPPluginCall, _ work: @escaping (TearleadsEnginePlugin) throws -> Void) {
        queue.async { [weak self] in
            guard let self else {
                call.reject("TearleadsEngine plugin has been destroyed.", "PLUGIN_DESTROYED")
                return
            }
            do {
                try work(self)
            } catch {
                self.rejectCall(call, error: error)
            }
        }
    }

    @objc func getCapabilities(_ call: CAPPluginCall) {
        runOnQueue(call) { plugin in
            let hasNativeData = tearleadsDirectoryHasFiles(plugin.engineDir)
            call.resolve([
                "hasNativeData": hasNativeData,
                "nativeEngine": plugin.engineManager != nil,
                "nativeKeystore": true
            ])
        }
    }

    @objc func engineRpc(_ call: CAPPluginCall) {
        guard let connectionId = call.getString("connectionId"),
              let method = call.getString("method") else {
            call.reject("connectionId and method are required.", "INVALID_ARGUMENT")
            return
        }
        let paramsJson = call.getString("paramsJson")
        runOnQueue(call) { plugin in
            guard let manager = plugin.engineManager else {
                call.reject(
                    "Native Rust engine library is not linked in this iOS build.",
                    "NATIVE_ENGINE_UNAVAILABLE"
                )
                return
            }
            let responseJson = manager.handleRequest(
                connectionId: connectionId,
                method: method,
                paramsJson: paramsJson
            )
            call.resolve(["responseJson": responseJson])
        }
    }

    @objc func keystoreEnsure(_ call: CAPPluginCall) {
        guard let scopeHash = call.getString("scopeHash") else {
            call.reject("scopeHash is required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            let result = try plugin.keystore.ensure(scopeHash: scopeHash)
            call.resolve([
                "keyId": result.keyId,
                "provider": result.provider
            ])
        }
    }

    @objc func keystoreWrap(_ call: CAPPluginCall) {
        guard let keyId = call.getString("keyId"),
              let aadBase64 = call.getString("aadBase64"),
              let plaintextBase64 = call.getString("plaintextBase64") else {
            call.reject("keyId, aadBase64, and plaintextBase64 are required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            let result = try plugin.keystore.wrap(
                keyId: keyId,
                aadBase64: aadBase64,
                plaintextBase64: plaintextBase64
            )
            call.resolve([
                "algorithm": result.algorithm,
                "ciphertextBase64": result.ciphertextBase64,
                "ivBase64": result.ivBase64,
                "keyId": result.keyId,
                "provider": result.provider
            ])
        }
    }

    @objc func keystoreUnwrap(_ call: CAPPluginCall) {
        guard let keyId = call.getString("keyId"),
              let aadBase64 = call.getString("aadBase64"),
              let ivBase64 = call.getString("ivBase64"),
              let ciphertextBase64 = call.getString("ciphertextBase64") else {
            call.reject(
                "keyId, aadBase64, ivBase64, and ciphertextBase64 are required.",
                "INVALID_ARGUMENT"
            )
            return
        }
        runOnQueue(call) { plugin in
            let plaintextBase64 = try plugin.keystore.unwrap(
                keyId: keyId,
                aadBase64: aadBase64,
                ivBase64: ivBase64,
                ciphertextBase64: ciphertextBase64
            )
            call.resolve(["plaintextBase64": plaintextBase64])
        }
    }

    @objc func keystoreDelete(_ call: CAPPluginCall) {
        guard let scopeHash = call.getString("scopeHash") else {
            call.reject("scopeHash is required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            try plugin.keystore.delete(scopeHash: scopeHash)
            call.resolve()
        }
    }

    @objc func manifestLoad(_ call: CAPPluginCall) {
        guard let scopeHash = call.getString("scopeHash") else {
            call.reject("scopeHash is required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            if let manifestJson = try plugin.manifestStore.load(scopeHash: scopeHash) {
                call.resolve(["manifestJson": manifestJson])
            } else {
                call.resolve(["manifestJson": NSNull()])
            }
        }
    }

    @objc func manifestCreateIfAbsent(_ call: CAPPluginCall) {
        guard let scopeHash = call.getString("scopeHash"),
              let manifestJson = call.getString("manifestJson") else {
            call.reject("scopeHash and manifestJson are required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            let result = try plugin.manifestStore.createIfAbsent(
                scopeHash: scopeHash,
                manifestJson: manifestJson
            )
            call.resolve([
                "created": result.created,
                "manifestJson": result.manifestJson
            ])
        }
    }

    @objc func manifestSave(_ call: CAPPluginCall) {
        guard let scopeHash = call.getString("scopeHash"),
              let manifestJson = call.getString("manifestJson") else {
            call.reject("scopeHash and manifestJson are required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            try plugin.manifestStore.save(scopeHash: scopeHash, manifestJson: manifestJson)
            call.resolve()
        }
    }

    @objc func manifestDelete(_ call: CAPPluginCall) {
        guard let scopeHash = call.getString("scopeHash") else {
            call.reject("scopeHash is required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            try plugin.manifestStore.delete(scopeHash: scopeHash)
            call.resolve()
        }
    }

    @objc func storageWipe(_ call: CAPPluginCall) {
        runOnQueue(call) { plugin in
            try BackgroundSyncCoordinator.shared.clearForStorageWipe()
            if let engine = plugin.engineManager {
                try engine.wipeOwnStorage()
            } else {
                try Self.removeDirectoryIfPresent(plugin.engineDir)
            }
            try Self.removeDirectoryIfPresent(plugin.legacySqliteDir)
            try Self.removeDirectoryIfPresent(plugin.legacyBlobsDir)
            try plugin.manifestStore.wipeAll()
            try plugin.keystore.wipeAll()
            call.resolve()
        }
    }

    private func rejectCall(_ call: CAPPluginCall, error: Error) {
        if let storageError = error as? TearleadsEngineStorageError {
            switch storageError {
            case .validation(let message):
                call.reject(message, "INVALID_ARGUMENT")
            case .io(let message):
                call.reject(message, "STORAGE_ERROR")
            }
        } else {
            call.reject(error.localizedDescription, "STORAGE_ERROR", error)
        }
    }
}
