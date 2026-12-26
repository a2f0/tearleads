import Darwin
import Foundation
import Security

private struct PersistentEngineTarget {
    let dbFile: String
    let blobDir: String
}

private struct ActiveEngineConnection {
    let handle: UInt64
    let target: PersistentEngineTarget?
}

private let maxMemoryEngines = 16
// Mobile Capacitor bridge cap (16 MiB). Intentionally tighter than desktop/web's
// 360 MiB in-process limit to bound WebView-to-Swift JSON heap copies on
// constrained mobile devices.
private let maxEngineRequestBytes = 16 * 1024 * 1024
private let engineNotOpenMessage = "Native engine has not been opened."

private func encodeEngineJson(_ payload: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          let text = String(data: data, encoding: .utf8) else {
        return "{\"ok\":false,\"message\":\"Native engine serialization error.\"}"
    }
    return text
}

private func encodeEngineJsonError(_ message: String) -> String {
    encodeEngineJson(["ok": false, "message": message])
}

private func parseEngineJsonObject(_ json: String?, label: String) throws -> [String: Any] {
    guard let json, let data = json.data(using: .utf8) else {
        throw TearleadsEngineStorageError.validation("\(label) must be a JSON object.")
    }
    guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw TearleadsEngineStorageError.validation("\(label) must be a JSON object.")
    }
    return obj
}

private func randomBlobKeyBytes() throws -> [UInt8] {
    var bytes = [UInt8](repeating: 0, count: 32)
    let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    guard status == errSecSuccess else {
        throw TearleadsEngineStorageError.io("Failed to generate ephemeral native engine blob key.")
    }
    return bytes
}

/// Manages full native Rust Tearleads engine handles on iOS.
/// Request methods must be called from a single serial queue; persistent-handle
/// snapshots use an internal lock so background sync can inspect them without
/// blocking `engineRpc`.
final class TearleadsNativeEngineManager {
    private let engineDir: URL
    private let backend: TearleadsEngineBackend
    private let onWipeSiblingStorage: (() throws -> Void)?
    private let onPushEvents: ((_ connectionId: String, _ payloadJson: String) -> Void)?
    private let beginExclusiveVaultAccess: (() throws -> UInt64)?
    private let endExclusiveVaultAccess: ((UInt64) -> Void)?
    private var connections: [String: ActiveEngineConnection] = [:]
    private var connectionOrder: [String] = []
    private var lastPersistentTargetByConnection: [String: PersistentEngineTarget] = [:]
    private let persistentHandlesLock = NSLock()
    private var persistentHandles: [String: UInt64] = [:]
    private var persistentHandleOrder: [String] = []

    init(
        engineDir: URL,
        backend: TearleadsEngineBackend,
        onWipeSiblingStorage: (() throws -> Void)? = nil,
        onPushEvents: ((_ connectionId: String, _ payloadJson: String) -> Void)? = nil,
        beginExclusiveVaultAccess: (() throws -> UInt64)? = nil,
        endExclusiveVaultAccess: ((UInt64) -> Void)? = nil
    ) {
        self.engineDir = engineDir
        self.backend = backend
        self.onWipeSiblingStorage = onWipeSiblingStorage
        self.onPushEvents = onPushEvents
        self.beginExclusiveVaultAccess = beginExclusiveVaultAccess
        self.endExclusiveVaultAccess = endExclusiveVaultAccess
    }

    func hasOpenPersistentConnection() -> Bool {
        persistentHandlesLock.lock()
        defer { persistentHandlesLock.unlock() }
        return !persistentHandles.isEmpty
    }

    /// Thread-safe ordered snapshot of all open foreground persistent engine
    /// handles for exit-grace `drain` or cancellation.
    func activePersistentHandles() -> [UInt64] {
        persistentHandlesLock.lock()
        defer { persistentHandlesLock.unlock() }
        return persistentHandleOrder.compactMap { persistentHandles[$0] }
    }

    func closeAll() {
        for connectionId in connectionOrder {
            closeConnection(connectionId)
        }
        connections.removeAll()
        connectionOrder.removeAll()
        lastPersistentTargetByConnection.removeAll()
        persistentHandlesLock.lock()
        persistentHandles.removeAll()
        persistentHandleOrder.removeAll()
        persistentHandlesLock.unlock()
    }

    func wipeOwnStorage() throws {
        let token = try beginExclusiveVaultAccess?()
        defer {
            if let token {
                endExclusiveVaultAccess?(token)
            }
        }
        closeAll()
        if FileManager.default.fileExists(atPath: engineDir.path) {
            try FileManager.default.removeItem(at: engineDir)
        }
    }

    func wipeAllStorage() throws {
        let token = try beginExclusiveVaultAccess?()
        defer {
            if let token {
                endExclusiveVaultAccess?(token)
            }
        }
        closeAll()
        try onWipeSiblingStorage?()
        if FileManager.default.fileExists(atPath: engineDir.path) {
            try FileManager.default.removeItem(at: engineDir)
        }
    }

    func handleRequest(connectionId: String, method: String, paramsJson: String?) -> String {
        guard !connectionId.isEmpty else {
            return encodeEngineJsonError("Native engine request requires a non-empty connectionId.")
        }
        do {
            switch method {
            case "ping":
                return "{\"ok\":true,\"message\":\"pong\"}"
            case "open":
                return try handleOpen(connectionId: connectionId, paramsJson: paramsJson)
            case "callProto":
                return try handleCallProto(connectionId: connectionId, paramsJson: paramsJson)
            case "enableNativeSync":
                return try handleEnableNativeSync(connectionId: connectionId, paramsJson: paramsJson)
            case "cancelBackgroundSync":
                return handleCancelBackgroundSync(connectionId: connectionId)
            case "close":
                closeConnection(connectionId)
                return "{\"ok\":true}"
            case "delete":
                return try handleDelete(connectionId: connectionId, paramsJson: paramsJson)
            case "wipeStorage":
                return try handleWipeStorage()
            default:
                return encodeEngineJsonError("Unsupported native engine method: \(method)")
            }
        } catch {
            return encodeEngineJsonError(error.localizedDescription)
        }
    }

    @discardableResult
    private func closeConnection(_ connectionId: String) -> ActiveEngineConnection? {
        guard let active = connections.removeValue(forKey: connectionId) else {
            return nil
        }
        connectionOrder.removeAll { $0 == connectionId }
        if active.target != nil {
            persistentHandlesLock.lock()
            persistentHandles.removeValue(forKey: connectionId)
            persistentHandleOrder.removeAll { $0 == connectionId }
            persistentHandlesLock.unlock()
        }
        backend.cancelBackgroundSync(handle: active.handle)
        backend.close(handle: active.handle)
        return active
    }

    private func closeConnectionsForFile(_ dbFile: String) {
        let matching = connections.compactMap { id, active in
            active.target?.dbFile == dbFile ? id : nil
        }
        for connectionId in matching {
            closeConnection(connectionId)
        }
    }

    private func ensureMemoryCapacity(excluding connectionId: String) throws {
        let memoryCount = connectionOrder.filter {
            $0 != connectionId && connections[$0]?.target == nil
        }.count
        if memoryCount >= maxMemoryEngines {
            throw TearleadsEngineStorageError.validation(
                "Too many open in-memory native engine handles."
            )
        }
    }

    private func handleOpen(connectionId: String, paramsJson: String?) throws -> String {
        let obj = try parseEngineJsonObject(paramsJson, label: "Engine open params")
        guard let dbName = obj["dbName"] as? String,
              !dbName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw TearleadsEngineStorageError.validation("Engine open requires a non-empty dbName.")
        }
        guard let cipher = obj["cipher"] as? String, !cipher.isEmpty else {
            throw TearleadsEngineStorageError.validation("Engine open requires a cipher.")
        }
        guard let key = obj["key"] as? String else {
            throw TearleadsEngineStorageError.validation("Engine open requires a string key.")
        }
        let persistence: String
        if let rawPersistence = obj["persistence"], !(rawPersistence is NSNull) {
            guard let parsed = rawPersistence as? String,
                  parsed == "memory" || parsed == "opfs-sahpool" else {
                throw TearleadsEngineStorageError.validation(
                    "Engine open received an invalid persistence mode."
                )
            }
            persistence = parsed
        } else {
            persistence = "memory"
        }
        let rawNamespace = obj["blobNamespace"] as? String
        let blobNamespace = (rawNamespace?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? rawNamespace!
            : dbName

        if persistence == "memory" {
            try ensureMemoryCapacity(excluding: connectionId)
            var memBlobKey = try randomBlobKeyBytes()
            defer { tearleadsZeroizeBytes(&memBlobKey) }
            closeConnection(connectionId)
            lastPersistentTargetByConnection.removeValue(forKey: connectionId)
            let handle = try backend.openMemory()
            do {
                try tearleadsInstallEngineBlobKey(
                    backend: backend,
                    handle: handle,
                    blobKeyBytes: memBlobKey,
                    blobNamespace: blobNamespace
                )
            } catch {
                backend.close(handle: handle)
                throw error
            }
            connections[connectionId] = ActiveEngineConnection(handle: handle, target: nil)
            connectionOrder.append(connectionId)
            return "{\"ok\":true}"
        }

        guard cipher == "chacha20" else {
            return encodeEngineJsonError("Unsupported native engine cipher: \(cipher)")
        }
        guard !key.isEmpty else {
            return encodeEngineJsonError("Persistent native engine requires a non-empty cipher key.")
        }
        guard let blobKeyBase64 = obj["blobKeyBase64"] as? String, !blobKeyBase64.isEmpty else {
            return encodeEngineJsonError("Persistent native engine requires a 32-byte blobKeyBase64.")
        }

        var keyBytes = try deriveNativeSqliteKey(key)
        defer { tearleadsZeroizeBytes(&keyBytes) }
        var blobKeyBytes = try deriveNativeSqliteKey(blobKeyBase64)
        defer { tearleadsZeroizeBytes(&blobKeyBytes) }

        let reservationToken = try beginExclusiveVaultAccess?()
        defer {
            if let reservationToken {
                endExclusiveVaultAccess?(reservationToken)
            }
        }
        try tearleadsEnsurePrivateDirectory(engineDir)
        let hash = tearleadsSha256Hex(dbName)
        let dbUrl = engineDir.appendingPathComponent("\(hash).sqlite3", isDirectory: false)
        let blobDirUrl = engineDir.appendingPathComponent("\(hash).blobs", isDirectory: true)
        try tearleadsEnsurePrivateDirectory(blobDirUrl)

        closeConnection(connectionId)
        lastPersistentTargetByConnection.removeValue(forKey: connectionId)
        closeConnectionsForFile(dbUrl.path)

        let handle = try backend.openPersistent(
            databaseFile: dbUrl.path,
            key: keyBytes,
            blobDirectory: blobDirUrl.path
        )
        do {
            try tearleadsInstallEngineBlobKey(
                backend: backend,
                handle: handle,
                blobKeyBytes: blobKeyBytes,
                blobNamespace: blobNamespace
            )
        } catch {
            backend.close(handle: handle)
            throw error
        }
        tearleadsExcludeFromBackup(dbUrl)
        tearleadsExcludeFromBackup(blobDirUrl)
        let target = PersistentEngineTarget(dbFile: dbUrl.path, blobDir: blobDirUrl.path)
        connections[connectionId] = ActiveEngineConnection(handle: handle, target: target)
        connectionOrder.append(connectionId)
        lastPersistentTargetByConnection[connectionId] = target
        persistentHandlesLock.lock()
        persistentHandles[connectionId] = handle
        persistentHandleOrder.removeAll { $0 == connectionId }
        persistentHandleOrder.append(connectionId)
        persistentHandlesLock.unlock()
        return "{\"ok\":true}"
    }

    private func handleCallProto(connectionId: String, paramsJson: String?) throws -> String {
        guard let active = connections[connectionId] else {
            return encodeEngineJsonError(engineNotOpenMessage)
        }
        let obj = try parseEngineJsonObject(paramsJson, label: "Engine callProto params")
        guard let requestBase64 = obj["requestBase64"] as? String, !requestBase64.isEmpty else {
            throw TearleadsEngineStorageError.validation(
                "Engine callProto requires a non-empty requestBase64 string."
            )
        }
        guard var requestData = Data(base64Encoded: requestBase64) else {
            throw TearleadsEngineStorageError.validation(
                "Engine callProto requestBase64 must be valid base64."
            )
        }
        defer {
            if !requestData.isEmpty {
                requestData.resetBytes(in: 0..<requestData.count)
            }
        }
        if requestData.isEmpty {
            throw TearleadsEngineStorageError.validation(
                "Engine callProto requires a non-empty requestBase64 payload."
            )
        }
        if requestData.count > maxEngineRequestBytes {
            throw TearleadsEngineStorageError.validation(
                "Engine callProto request exceeds \(maxEngineRequestBytes) bytes."
            )
        }
        var responseData = try backend.callProto(handle: active.handle, requestBytes: requestData)
        defer {
            if !responseData.isEmpty {
                responseData.resetBytes(in: 0..<responseData.count)
            }
        }
        return encodeEngineJson(["ok": true, "responseBase64": responseData.base64EncodedString()])
    }

    private func handleEnableNativeSync(connectionId: String, paramsJson: String?) throws -> String {
        guard let active = connections[connectionId] else {
            return encodeEngineJsonError(engineNotOpenMessage)
        }
        _ = try parseEngineJsonObject(paramsJson, label: "Engine enableNativeSync params")
        let configData = Data((paramsJson ?? "{}").utf8)
        let responseData = try backend.enableNativeSync(handle: active.handle, configJson: configData)
        guard let responseText = String(data: responseData, encoding: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: responseData) as? [String: Any] else {
            throw TearleadsEngineStorageError.io("Native sync configuration returned invalid JSON.")
        }
        if let epochNum = parsed["epoch"] as? NSNumber,
           epochNum.uint64Value > 0,
           let onPushEvents {
            startNativeSyncEventPoller(
                backend: backend,
                connectionId: connectionId,
                handle: active.handle,
                expectedEpoch: epochNum.uint64Value,
                onPushEvents: onPushEvents
            )
        }
        return responseText
    }

    private func handleCancelBackgroundSync(connectionId: String) -> String {
        guard let active = connections[connectionId] else {
            return encodeEngineJsonError(engineNotOpenMessage)
        }
        let cancelled = backend.cancelBackgroundSync(handle: active.handle)
        return encodeEngineJson(["ok": true, "cancelled": cancelled])
    }

    private func parseDeleteDbName(_ paramsJson: String?) throws -> String? {
        guard let paramsJson, !paramsJson.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        let obj = try parseEngineJsonObject(paramsJson, label: "Engine delete params")
        guard let rawDbName = obj["dbName"], !(rawDbName is NSNull) else {
            return nil
        }
        guard let dbName = rawDbName as? String,
              !dbName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw TearleadsEngineStorageError.validation("Engine delete dbName must be a non-empty string.")
        }
        return dbName
    }

    private func resolvePersistentTarget(_ dbName: String) -> PersistentEngineTarget {
        let hash = tearleadsSha256Hex(dbName)
        let dbUrl = engineDir.appendingPathComponent("\(hash).sqlite3", isDirectory: false)
        let blobDirUrl = engineDir.appendingPathComponent("\(hash).blobs", isDirectory: true)
        return PersistentEngineTarget(dbFile: dbUrl.path, blobDir: blobDirUrl.path)
    }

    private func handleDelete(connectionId: String, paramsJson: String?) throws -> String {
        let explicitDbName = try parseDeleteDbName(paramsJson)
        let target: PersistentEngineTarget?
        if let explicitDbName {
            let candidate = resolvePersistentTarget(explicitDbName)
            if connections.values.contains(where: { $0.target?.dbFile == candidate.dbFile }) {
                return encodeEngineJsonError(
                    "Cannot delete native Rust engine database \"\(explicitDbName)\" while it is currently open."
                )
            }
            target = candidate
        } else {
            let closed = closeConnection(connectionId)
            target = closed?.target ?? lastPersistentTargetByConnection[connectionId]
            lastPersistentTargetByConnection.removeValue(forKey: connectionId)
        }
        if let target {
            let reservationToken = try beginExclusiveVaultAccess?()
            defer {
                if let reservationToken {
                    endExclusiveVaultAccess?(reservationToken)
                }
            }
            closeConnectionsForFile(target.dbFile)
            let staleIds = lastPersistentTargetByConnection.compactMap { id, remembered in
                remembered.dbFile == target.dbFile ? id : nil
            }
            for staleId in staleIds {
                lastPersistentTargetByConnection.removeValue(forKey: staleId)
            }
            try tearleadsUnlinkFileIfPresent(target.dbFile)
            try tearleadsUnlinkFileIfPresent("\(target.dbFile)-journal")
            try tearleadsUnlinkFileIfPresent("\(target.dbFile)-wal")
            try tearleadsUnlinkFileIfPresent("\(target.dbFile)-shm")
            if FileManager.default.fileExists(atPath: target.blobDir) {
                try FileManager.default.removeItem(atPath: target.blobDir)
            }
        }
        return "{\"ok\":true}"
    }

    private func handleWipeStorage() throws -> String {
        if hasOpenPersistentConnection() {
            return encodeEngineJsonError(
                "Cannot wipe storage while any connection holds an open persistent database or engine."
            )
        }
        try wipeAllStorage()
        return "{\"ok\":true}"
    }
}
