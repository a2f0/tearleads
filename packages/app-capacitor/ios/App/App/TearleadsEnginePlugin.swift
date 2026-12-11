import Capacitor
import Foundation

/// First-party Capacitor storage plugin backed by atomic native disk blobs and
/// (when `TearleadsNative.xcframework` is linked) native Rust `SQLite3MultipleCiphers`.
@objc(TearleadsEnginePlugin)
final class TearleadsEnginePlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "TearleadsEnginePlugin"
    let jsName = "TearleadsEngine"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getCapabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "blobStat", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "blobRead", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "blobWrite", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "blobWriteBegin", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "blobWriteChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "blobWriteCommit", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "blobWriteAbort", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "blobDelete", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "engineRpc", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keystoreDelete", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keystoreEnsure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keystoreUnwrap", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keystoreWrap", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sqliteRpc", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storageWipe", returnType: CAPPluginReturnPromise)
    ]

    private let queue = DispatchQueue(label: "com.tearleads.app.tearleads-engine", qos: .userInitiated)
    private let queueKey = DispatchSpecificKey<Void>()
    private let blobsDir: URL
    private let engineDir: URL
    private let sqliteDir: URL
    private let blobStore: TearleadsNativeBlobStore
    private let engineManager: TearleadsNativeEngineManager?
    private let keystore = TearleadsNativeKeystore()
    private let sqliteManager: TearleadsNativeSqliteManager?

    override init() {
        let baseDir = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first ?? FileManager.default.temporaryDirectory
        let rootDir = baseDir.appendingPathComponent("tearleads", isDirectory: true)
        let blobsDir = rootDir.appendingPathComponent("blobs", isDirectory: true)
        let engineDir = rootDir.appendingPathComponent("engine", isDirectory: true)
        let sqliteDir = rootDir.appendingPathComponent("sqlite", isDirectory: true)
        let blobStore = TearleadsNativeBlobStore(blobsDir: blobsDir)
        let engineManager: TearleadsNativeEngineManager?
        let sqliteManager: TearleadsNativeSqliteManager?
        weak var weakEngineManager: TearleadsNativeEngineManager?
        weak var weakSqliteManager: TearleadsNativeSqliteManager?
        if let sqliteBackend = TearleadsNativeDynamicSqliteBackend.resolve() {
            sqliteManager = TearleadsNativeSqliteManager(
                sqliteDir: sqliteDir,
                backend: sqliteBackend,
                hasSiblingOpenPersistent: { weakEngineManager?.hasOpenPersistentConnection() == true },
                onWipeBlobs: {
                    if let engine = weakEngineManager {
                        try engine.wipeOwnStorage()
                    } else if FileManager.default.fileExists(atPath: engineDir.path) {
                        try FileManager.default.removeItem(at: engineDir)
                    }
                    try blobStore.wipeAll()
                }
            )
            weakSqliteManager = sqliteManager
        } else {
            sqliteManager = nil
        }
        if let engineBackend = TearleadsNativeDynamicEngineBackend.resolve() {
            engineManager = TearleadsNativeEngineManager(
                engineDir: engineDir,
                backend: engineBackend,
                hasSiblingOpenPersistent: { weakSqliteManager?.hasOpenPersistentConnection() == true },
                onWipeSiblingStorage: {
                    if let sqlite = weakSqliteManager {
                        try sqlite.wipeOwnStorage()
                    } else if FileManager.default.fileExists(atPath: sqliteDir.path) {
                        try FileManager.default.removeItem(at: sqliteDir)
                    }
                    try blobStore.wipeAll()
                }
            )
            weakEngineManager = engineManager
        } else {
            engineManager = nil
        }
        self.blobsDir = blobsDir
        self.engineDir = engineDir
        self.sqliteDir = sqliteDir
        self.blobStore = blobStore
        self.engineManager = engineManager
        self.sqliteManager = sqliteManager
        super.init()
        queue.setSpecific(key: queueKey, value: ())
    }

    deinit {
        let engine = engineManager
        let manager = sqliteManager
        let store = blobStore
        if DispatchQueue.getSpecific(key: queueKey) != nil {
            engine?.closeAll()
            manager?.closeAll()
            store.closeAll()
        } else {
            queue.async {
                engine?.closeAll()
                manager?.closeAll()
                store.closeAll()
            }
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
            let hasNativeData =
                tearleadsDirectoryHasFiles(plugin.engineDir) ||
                tearleadsDirectoryHasFiles(plugin.sqliteDir) ||
                tearleadsDirectoryHasFiles(plugin.blobsDir)
            call.resolve([
                "hasNativeData": hasNativeData,
                "nativeBlobs": true,
                "nativeEngine": plugin.engineManager != nil,
                "nativeKeystore": true,
                "nativeSqlite": plugin.sqliteManager != nil
            ])
        }
    }

    @objc func blobStat(_ call: CAPPluginCall) {
        guard let namespace = call.getString("namespace"),
              let storageKey = call.getString("storageKey") else {
            call.reject("namespace and storageKey are required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            let result = try plugin.blobStore.stat(namespace: namespace, storageKey: storageKey)
            call.resolve([
                "exists": result.exists,
                "byteLength": NSNumber(value: result.byteLength)
            ])
        }
    }

    @objc func blobRead(_ call: CAPPluginCall) {
        guard let namespace = call.getString("namespace"),
              let storageKey = call.getString("storageKey") else {
            call.reject("namespace and storageKey are required.", "INVALID_ARGUMENT")
            return
        }
        let offset: Int64?
        let byteLength: Int64?
        do {
            offset = try Self.optionalInt64Param(call, key: "offset")
            byteLength = try Self.optionalInt64Param(call, key: "byteLength")
        } catch {
            rejectCall(call, error: error)
            return
        }
        runOnQueue(call) { plugin in
            guard let result = try plugin.blobStore.readRange(
                namespace: namespace,
                storageKey: storageKey,
                offset: offset,
                byteLength: byteLength
            ) else {
                call.resolve([
                    "exists": false,
                    "totalByteLength": 0
                ])
                return
            }
            call.resolve([
                "exists": true,
                "totalByteLength": NSNumber(value: result.totalByteLength),
                "base64": result.data.base64EncodedString()
            ])
        }
    }

    @objc func blobWrite(_ call: CAPPluginCall) {
        guard let namespace = call.getString("namespace"),
              let storageKey = call.getString("storageKey"),
              let encoded = call.getString("base64") else {
            call.reject("namespace, storageKey, and base64 are required.", "INVALID_ARGUMENT")
            return
        }
        guard let data = Data(base64Encoded: encoded) else {
            call.reject("Invalid base64 payload.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            try plugin.blobStore.writeBytes(namespace: namespace, storageKey: storageKey, data: data)
            call.resolve()
        }
    }

    @objc func blobWriteBegin(_ call: CAPPluginCall) {
        guard let namespace = call.getString("namespace"),
              let storageKey = call.getString("storageKey") else {
            call.reject("namespace and storageKey are required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            let uploadId = try plugin.blobStore.beginWrite(namespace: namespace, storageKey: storageKey)
            call.resolve(["uploadId": uploadId])
        }
    }

    @objc func blobWriteChunk(_ call: CAPPluginCall) {
        guard let uploadId = call.getString("uploadId"),
              let encoded = call.getString("base64") else {
            call.reject("uploadId and base64 are required.", "INVALID_ARGUMENT")
            return
        }
        guard let data = Data(base64Encoded: encoded) else {
            call.reject("Invalid base64 payload.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            try plugin.blobStore.appendChunk(uploadId: uploadId, chunk: data)
            call.resolve()
        }
    }

    @objc func blobWriteCommit(_ call: CAPPluginCall) {
        guard let uploadId = call.getString("uploadId") else {
            call.reject("uploadId is required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            try plugin.blobStore.commitWrite(uploadId: uploadId)
            call.resolve()
        }
    }

    @objc func blobWriteAbort(_ call: CAPPluginCall) {
        guard let uploadId = call.getString("uploadId") else {
            call.reject("uploadId is required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            plugin.blobStore.abortWrite(uploadId: uploadId)
            call.resolve()
        }
    }

    @objc func blobDelete(_ call: CAPPluginCall) {
        guard let namespace = call.getString("namespace"),
              let storageKey = call.getString("storageKey") else {
            call.reject("namespace and storageKey are required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) { plugin in
            try plugin.blobStore.deleteBytes(namespace: namespace, storageKey: storageKey)
            call.resolve()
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

    @objc func sqliteRpc(_ call: CAPPluginCall) {
        guard let connectionId = call.getString("connectionId"),
              let method = call.getString("method") else {
            call.reject("connectionId and method are required.", "INVALID_ARGUMENT")
            return
        }
        let paramsJson = call.getString("paramsJson")
        runOnQueue(call) { plugin in
            guard let manager = plugin.sqliteManager else {
                call.reject(
                    "Native Rust SQLite library is not linked in this iOS build.",
                    "NATIVE_SQLITE_UNAVAILABLE"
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

    @objc func storageWipe(_ call: CAPPluginCall) {
        runOnQueue(call) { plugin in
            if let engine = plugin.engineManager {
                try engine.wipeOwnStorage()
            } else if FileManager.default.fileExists(atPath: plugin.engineDir.path) {
                try FileManager.default.removeItem(at: plugin.engineDir)
            }
            if let manager = plugin.sqliteManager {
                try manager.wipeOwnStorage()
            } else if FileManager.default.fileExists(atPath: plugin.sqliteDir.path) {
                try FileManager.default.removeItem(at: plugin.sqliteDir)
            }
            try plugin.blobStore.wipeAll()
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

    private static func optionalInt64Param(_ call: CAPPluginCall, key: String) throws -> Int64? {
        guard let raw = call.options[key], !(raw is NSNull) else {
            return nil
        }
        guard let num = raw as? NSNumber,
              CFGetTypeID(num) != CFBooleanGetTypeID() else {
            throw TearleadsEngineStorageError.validation("\(key) must be an integer.")
        }
        let dbl = num.doubleValue
        guard dbl.isFinite, dbl.rounded() == dbl,
              dbl >= Double(Int64.min), dbl < Double(Int64.max) else {
            throw TearleadsEngineStorageError.validation("\(key) must be an integer.")
        }
        return num.int64Value
    }
}
