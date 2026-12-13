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
// Mobile Capacitor bridge cap matching TearleadsNativeBlobStore.maxReadBytes
// (16 MiB). Intentionally tighter than desktop/web's 360 MiB in-process limit
// to bound WebView-to-Swift JSON heap copies on constrained mobile devices.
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

private func unlinkEngineFileIfPresent(_ path: String) throws {
    let rc = path.withCString { Darwin.unlink($0) }
    if rc != 0 && errno != ENOENT {
        let code = errno
        let detail = strerror(code).map { String(cString: $0) } ?? "errno \(code)"
        throw TearleadsEngineStorageError.io("Failed to delete native engine file: \(detail)")
    }
}

private func randomBlobKeyBytes() throws -> [UInt8] {
    var bytes = [UInt8](repeating: 0, count: 32)
    let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    guard status == errSecSuccess else {
        throw TearleadsEngineStorageError.io("Failed to generate ephemeral native engine blob key.")
    }
    return bytes
}

private func zeroizeBytes(_ bytes: inout [UInt8]) {
    for index in bytes.indices {
        bytes[index] = 0
    }
}

/// Manages full native Rust Tearleads engine handles on iOS.
/// Must be accessed from a single serial queue.
final class TearleadsNativeEngineManager {
    private let engineDir: URL
    private let backend: TearleadsEngineBackend
    private let hasSiblingOpenPersistent: (() -> Bool)?
    private let onWipeSiblingStorage: (() throws -> Void)?
    private var connections: [String: ActiveEngineConnection] = [:]
    private var connectionOrder: [String] = []
    private var lastPersistentTargetByConnection: [String: PersistentEngineTarget] = [:]

    init(
        engineDir: URL,
        backend: TearleadsEngineBackend,
        hasSiblingOpenPersistent: (() -> Bool)? = nil,
        onWipeSiblingStorage: (() throws -> Void)? = nil
    ) {
        self.engineDir = engineDir
        self.backend = backend
        self.hasSiblingOpenPersistent = hasSiblingOpenPersistent
        self.onWipeSiblingStorage = onWipeSiblingStorage
    }

    func hasOpenPersistentConnection() -> Bool {
        connections.values.contains(where: { $0.target != nil })
    }

    func closeAll() {
        for connectionId in connectionOrder {
            closeConnection(connectionId)
        }
        connections.removeAll()
        connectionOrder.removeAll()
        lastPersistentTargetByConnection.removeAll()
    }

    func wipeOwnStorage() throws {
        closeAll()
        if FileManager.default.fileExists(atPath: engineDir.path) {
            try FileManager.default.removeItem(at: engineDir)
        }
    }

    func wipeAllStorage() throws {
        try wipeOwnStorage()
        try onWipeSiblingStorage?()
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
            case "call":
                return try handleCall(connectionId: connectionId, paramsJson: paramsJson)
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

    private func installBlobKey(handle: UInt64, blobKeyBytes: [UInt8], blobNamespace: String) throws {
        let encoded = Data(blobKeyBytes).base64EncodedString()
        let reqObj: [String: Any] = [
            "method": "installBlobKey",
            "params": [
                "blobKeyBase64": encoded,
                "blobNamespace": blobNamespace
            ]
        ]
        let reqData = try JSONSerialization.data(withJSONObject: reqObj)
        let respData = try backend.call(handle: handle, requestJson: reqData)
        guard let respObj = try JSONSerialization.jsonObject(with: respData) as? [String: Any],
              (respObj["ok"] as? Bool) == true else {
            let msg = extractNativeErrorMessage(
                respData,
                fallback: "Failed to install native engine blob key."
            )
            throw TearleadsEngineStorageError.io(msg)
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
        let blobNamespace: String
        if let ns = rawNamespace, !ns.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            blobNamespace = ns
        } else {
            blobNamespace = dbName
        }

        if persistence == "memory" {
            try ensureMemoryCapacity(excluding: connectionId)
            var memBlobKey = try randomBlobKeyBytes()
            defer { zeroizeBytes(&memBlobKey) }
            closeConnection(connectionId)
            lastPersistentTargetByConnection.removeValue(forKey: connectionId)
            let handle = try backend.openMemory()
            do {
                try installBlobKey(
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
        defer { zeroizeBytes(&keyBytes) }
        var blobKeyBytes = try deriveNativeSqliteKey(blobKeyBase64)
        defer { zeroizeBytes(&blobKeyBytes) }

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
            try installBlobKey(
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
        return "{\"ok\":true}"
    }

    private func handleCall(connectionId: String, paramsJson: String?) throws -> String {
        guard let active = connections[connectionId] else {
            return encodeEngineJsonError(engineNotOpenMessage)
        }
        let obj = try parseEngineJsonObject(paramsJson, label: "Engine call params")
        guard let requestJson = obj["requestJson"] as? String, !requestJson.isEmpty else {
            throw TearleadsEngineStorageError.validation(
                "Engine call requires a non-empty requestJson string."
            )
        }
        guard var requestData = requestJson.data(using: .utf8) else {
            throw TearleadsEngineStorageError.validation("Engine call requestJson must be valid UTF-8.")
        }
        defer {
            if !requestData.isEmpty {
                requestData.resetBytes(in: 0..<requestData.count)
            }
        }
        if requestData.count > maxEngineRequestBytes {
            throw TearleadsEngineStorageError.validation(
                "Engine call request exceeds \(maxEngineRequestBytes) bytes."
            )
        }
        let responseData = try backend.call(handle: active.handle, requestJson: requestData)
        guard let responseJson = String(data: responseData, encoding: .utf8) else {
            throw TearleadsEngineStorageError.io("Native engine returned non-UTF-8 response.")
        }
        return encodeEngineJson(["ok": true, "responseJson": responseJson])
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
            closeConnectionsForFile(target.dbFile)
            let staleIds = lastPersistentTargetByConnection.compactMap { id, remembered in
                remembered.dbFile == target.dbFile ? id : nil
            }
            for staleId in staleIds {
                lastPersistentTargetByConnection.removeValue(forKey: staleId)
            }
            try unlinkEngineFileIfPresent(target.dbFile)
            try unlinkEngineFileIfPresent("\(target.dbFile)-journal")
            try unlinkEngineFileIfPresent("\(target.dbFile)-wal")
            try unlinkEngineFileIfPresent("\(target.dbFile)-shm")
            if FileManager.default.fileExists(atPath: target.blobDir) {
                try FileManager.default.removeItem(atPath: target.blobDir)
            }
        }
        return "{\"ok\":true}"
    }

    private func handleWipeStorage() throws -> String {
        if hasOpenPersistentConnection() || hasSiblingOpenPersistent?() == true {
            return encodeEngineJsonError(
                "Cannot wipe storage while any connection holds an open persistent database or engine."
            )
        }
        try wipeAllStorage()
        return "{\"ok\":true}"
    }
}
