import Darwin
import Foundation

/// Low-level C ABI SQLite backend injected into `TearleadsNativeSqliteManager`.
protocol TearleadsSqliteBackend: AnyObject {
    func openMemory() throws -> UInt64
    func openPersistent(databaseFile: String, key: [UInt8]) throws -> UInt64
    func exec(handle: UInt64, requestJson: Data) throws -> Data
    func close(handle: UInt64)
}

private let expectedNativeAbiVersion: UInt32 = 4

/// Dynamic C-ABI adapter over `libtearleads_native` (`TearleadsNative.xcframework`
/// or `libtearleads_native.dylib`). Resolves exported symbols at runtime via
/// `dlsym` so iOS simulator builds without the Rust XCFramework compile cleanly
/// while builds linking the XCFramework (with `-force_load`) run native Rust SQLite.
final class TearleadsNativeDynamicSqliteBackend: TearleadsSqliteBackend {
    private typealias AbiVersionFn = @convention(c) () -> UInt32
    private typealias FreeFn = @convention(c) (UInt64, UInt64) -> Void
    private typealias OpenMemoryFn = @convention(c) (
        UnsafeMutablePointer<UInt64>?,
        UnsafeMutablePointer<UInt64>?,
        UnsafeMutablePointer<UInt64>?
    ) -> Int32
    private typealias OpenPersistentFn = @convention(c) (
        UnsafePointer<UInt8>?,
        UInt64,
        UnsafePointer<UInt8>?,
        UInt64,
        UInt64,
        UnsafeMutablePointer<UInt64>?,
        UnsafeMutablePointer<UInt64>?,
        UnsafeMutablePointer<UInt64>?
    ) -> Int32
    private typealias ExecFn = @convention(c) (
        UInt64,
        UnsafePointer<UInt8>?,
        UInt64,
        UnsafeMutablePointer<UInt64>?,
        UnsafeMutablePointer<UInt64>?
    ) -> Int32
    private typealias CloseFn = @convention(c) (UInt64) -> Int32

    private let freeFn: FreeFn
    private let openMemoryFn: OpenMemoryFn
    private let openPersistentFn: OpenPersistentFn
    private let execFn: ExecFn
    private let closeFn: CloseFn

    /// Resolves C-ABI symbols from `libraryHandle` (defaults to Darwin `RTLD_DEFAULT`).
    static func resolve(
        libraryHandle: UnsafeMutableRawPointer? = UnsafeMutableRawPointer(bitPattern: -2)
    ) -> TearleadsNativeDynamicSqliteBackend? {
        guard let abiPtr = dlsym(libraryHandle, "tearleads_native_abi_version"),
              let freePtr = dlsym(libraryHandle, "tearleads_native_free"),
              let openMemPtr = dlsym(libraryHandle, "tearleads_native_sqlite_open_memory"),
              let openPerPtr = dlsym(libraryHandle, "tearleads_native_sqlite_open_persistent"),
              let execPtr = dlsym(libraryHandle, "tearleads_native_sqlite_exec"),
              let closePtr = dlsym(libraryHandle, "tearleads_native_sqlite_close") else {
            return nil
        }
        let abiVersionFn = unsafeBitCast(abiPtr, to: AbiVersionFn.self)
        guard abiVersionFn() == expectedNativeAbiVersion else {
            return nil
        }
        return TearleadsNativeDynamicSqliteBackend(
            freeFn: unsafeBitCast(freePtr, to: FreeFn.self),
            openMemoryFn: unsafeBitCast(openMemPtr, to: OpenMemoryFn.self),
            openPersistentFn: unsafeBitCast(openPerPtr, to: OpenPersistentFn.self),
            execFn: unsafeBitCast(execPtr, to: ExecFn.self),
            closeFn: unsafeBitCast(closePtr, to: CloseFn.self)
        )
    }

    private init(
        freeFn: @escaping FreeFn,
        openMemoryFn: @escaping OpenMemoryFn,
        openPersistentFn: @escaping OpenPersistentFn,
        execFn: @escaping ExecFn,
        closeFn: @escaping CloseFn
    ) {
        self.freeFn = freeFn
        self.openMemoryFn = openMemoryFn
        self.openPersistentFn = openPersistentFn
        self.execFn = execFn
        self.closeFn = closeFn
    }

    private func takeNativeBuffer(ptrAddr: UInt64, len: UInt64) throws -> Data {
        guard ptrAddr != 0, len != 0 else {
            return Data()
        }
        defer { freeFn(ptrAddr, len) }
        guard len <= UInt64(Int.max),
              let addr = UInt(exactly: ptrAddr),
              let rawPtr = UnsafeRawPointer(bitPattern: addr) else {
            throw TearleadsEngineStorageError.io(
                "Native SQLite buffer pointer or length out of range."
            )
        }
        return Data(bytes: rawPtr, count: Int(len))
    }

    func openMemory() throws -> UInt64 {
        var handle: UInt64 = 0
        var errPtr: UInt64 = 0
        var errLen: UInt64 = 0
        let rc = openMemoryFn(&handle, &errPtr, &errLen)
        if rc != 0 {
            let errData = (try? takeNativeBuffer(ptrAddr: errPtr, len: errLen)) ?? Data()
            throw TearleadsEngineStorageError.io(
                extractNativeErrorMessage(errData, fallback: "Failed to open native memory SQLite.")
            )
        }
        return handle
    }

    func openPersistent(databaseFile: String, key: [UInt8]) throws -> UInt64 {
        let pathBytes = Array(databaseFile.utf8)
        var handle: UInt64 = 0
        var errPtr: UInt64 = 0
        var errLen: UInt64 = 0
        let rc: Int32 = pathBytes.withUnsafeBufferPointer { pathBuf in
            key.withUnsafeBufferPointer { keyBuf in
                openPersistentFn(
                    pathBuf.baseAddress,
                    UInt64(pathBuf.count),
                    keyBuf.baseAddress,
                    UInt64(keyBuf.count),
                    0,
                    &handle,
                    &errPtr,
                    &errLen
                )
            }
        }
        if rc != 0 {
            let errData = (try? takeNativeBuffer(ptrAddr: errPtr, len: errLen)) ?? Data()
            throw TearleadsEngineStorageError.io(
                extractNativeErrorMessage(
                    errData,
                    fallback: "Failed to open native persistent SQLite."
                )
            )
        }
        return handle
    }

    func exec(handle: UInt64, requestJson: Data) throws -> Data {
        var outPtr: UInt64 = 0
        var outLen: UInt64 = 0
        let rc: Int32 = requestJson.withUnsafeBytes { rawBuf in
            let ptr = rawBuf.bindMemory(to: UInt8.self).baseAddress
            return execFn(handle, ptr, UInt64(requestJson.count), &outPtr, &outLen)
        }
        let payload = try takeNativeBuffer(ptrAddr: outPtr, len: outLen)
        if rc != 0 {
            throw TearleadsEngineStorageError.io(
                extractNativeErrorMessage(payload, fallback: "Native SQLite execution failed.")
            )
        }
        return payload
    }

    func close(handle: UInt64) {
        _ = closeFn(handle)
    }
}

private struct ActiveSqliteConnection {
    let handle: UInt64
    let filePath: String?
}

private let sqliteKeyByteCount = 32
private let maxMemoryConnections = 16
private let databaseNotInitializedMessage = "Database has not been initialized."

/// Decodes a canonical 32-byte base64 (local keyring `sqliteKey`) or 64-char
/// hex key for `openPersistent`. Non-canonical passphrases are rejected rather
/// than silently weakened with an unsalted hash.
func deriveNativeSqliteKey(_ rawKey: String) throws -> [UInt8] {
    if let base64Data = Data(base64Encoded: rawKey),
       base64Data.count == sqliteKeyByteCount,
       base64Data.base64EncodedString() == rawKey {
        return Array(base64Data)
    }
    if rawKey.count == 64, let hexBytes = decodeHexBytes(rawKey), hexBytes.count == sqliteKeyByteCount {
        return hexBytes
    }
    throw TearleadsEngineStorageError.validation(
        "Persistent native SQLite key must be a 32-byte base64 or 64-character hex key."
    )
}

private func decodeHexBytes(_ hex: String) -> [UInt8]? {
    let utf8 = Array(hex.utf8)
    guard utf8.count % 2 == 0 else {
        return nil
    }
    var bytes: [UInt8] = []
    bytes.reserveCapacity(utf8.count / 2)
    var index = 0
    while index < utf8.count {
        guard let hi = hexNibble(utf8[index]), let lo = hexNibble(utf8[index + 1]) else {
            return nil
        }
        bytes.append((hi << 4) | lo)
        index += 2
    }
    return bytes
}

private func hexNibble(_ byte: UInt8) -> UInt8? {
    switch byte {
    case 48...57: return byte - 48
    case 65...70: return byte - 55
    case 97...102: return byte - 87
    default: return nil
    }
}

/// Extracts `"message"` from Rust's `write_error_json` payload if present.
func extractNativeErrorMessage(_ data: Data, fallback: String) -> String {
    if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       let message = obj["message"] as? String,
       !message.isEmpty {
        return message
    }
    if let text = String(data: data, encoding: .utf8), !text.isEmpty {
        return text
    }
    return fallback
}

private func encodeJsonError(_ message: String) -> String {
    let payload: [String: Any] = ["ok": false, "message": message]
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          let text = String(data: data, encoding: .utf8) else {
        return "{\"ok\":false,\"message\":\"Native SQLite error.\"}"
    }
    return text
}

private func parseJsonObject(_ json: String?, label: String) throws -> [String: Any] {
    guard let json, let data = json.data(using: .utf8) else {
        throw TearleadsEngineStorageError.validation("\(label) must be a JSON object.")
    }
    guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw TearleadsEngineStorageError.validation("\(label) must be a JSON object.")
    }
    return obj
}

private func unlinkSqliteFileIfPresent(_ path: String) throws {
    let rc = path.withCString { Darwin.unlink($0) }
    if rc != 0 && errno != ENOENT {
        let code = errno
        let detail = strerror(code).map { String(cString: $0) } ?? "errno \(code)"
        throw TearleadsEngineStorageError.io("Failed to delete native SQLite file: \(detail)")
    }
}

/// Manages native Rust `SQLite3MultipleCiphers` handles on iOS.
/// Must be accessed from a single serial queue.
final class TearleadsNativeSqliteManager {
    private let sqliteDir: URL
    private let backend: TearleadsSqliteBackend
    private let hasSiblingOpenPersistent: (() -> Bool)?
    private let onWipeBlobs: (() throws -> Void)?
    private var connections: [String: ActiveSqliteConnection] = [:]
    private var connectionOrder: [String] = []
    private var lastPersistentFileByConnection: [String: String] = [:]

    init(
        sqliteDir: URL,
        backend: TearleadsSqliteBackend,
        hasSiblingOpenPersistent: (() -> Bool)? = nil,
        onWipeBlobs: (() throws -> Void)? = nil
    ) {
        self.sqliteDir = sqliteDir
        self.backend = backend
        self.hasSiblingOpenPersistent = hasSiblingOpenPersistent
        self.onWipeBlobs = onWipeBlobs
    }

    func hasOpenPersistentConnection() -> Bool {
        connections.values.contains(where: { $0.filePath != nil })
    }

    deinit {
        closeAll()
    }

    func closeAll() {
        for connectionId in connectionOrder {
            closeConnection(connectionId)
        }
        connections.removeAll()
        connectionOrder.removeAll()
        lastPersistentFileByConnection.removeAll()
    }

    func wipeOwnStorage() throws {
        closeAll()
        if FileManager.default.fileExists(atPath: sqliteDir.path) {
            try FileManager.default.removeItem(at: sqliteDir)
        }
    }

    func wipeAllStorage() throws {
        try wipeOwnStorage()
        try onWipeBlobs?()
    }

    func handleRequest(connectionId: String, method: String, paramsJson: String?) -> String {
        guard !connectionId.isEmpty else {
            return encodeJsonError("Native SQLite request requires a non-empty connectionId.")
        }
        do {
            switch method {
            case "ping":
                return "{\"ok\":true,\"message\":\"pong\"}"
            case "init":
                return try handleInit(connectionId: connectionId, paramsJson: paramsJson)
            case "exec":
                return try handleExec(connectionId: connectionId, paramsJson: paramsJson)
            case "close":
                closeConnection(connectionId)
                return "{\"ok\":true}"
            case "prepareDelete":
                return "{\"ok\":true}"
            case "delete":
                return try handleDelete(connectionId: connectionId)
            case "wipeStorage":
                return try handleWipeStorage(connectionId: connectionId)
            default:
                return encodeJsonError("Unsupported SQLite method: \(method)")
            }
        } catch {
            return encodeJsonError(error.localizedDescription)
        }
    }

    @discardableResult
    private func closeConnection(_ connectionId: String) -> ActiveSqliteConnection? {
        guard let active = connections.removeValue(forKey: connectionId) else {
            return nil
        }
        connectionOrder.removeAll { $0 == connectionId }
        backend.close(handle: active.handle)
        return active
    }

    private func closeConnectionsForFile(_ filePath: String) {
        let matching = connections.compactMap { id, active in
            active.filePath == filePath ? id : nil
        }
        for connectionId in matching {
            closeConnection(connectionId)
        }
    }

    private func ensureMemoryCapacity(excluding connectionId: String) throws {
        let memoryCount = connectionOrder.filter {
            $0 != connectionId && connections[$0]?.filePath == nil
        }.count
        if memoryCount >= maxMemoryConnections {
            throw TearleadsEngineStorageError.validation(
                "Too many open in-memory SQLite connections."
            )
        }
    }

    private func handleInit(connectionId: String, paramsJson: String?) throws -> String {
        let obj = try parseJsonObject(paramsJson, label: "SQLite init params")
        guard let dbName = obj["dbName"] as? String,
              !dbName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw TearleadsEngineStorageError.validation("SQLite init requires a non-empty dbName.")
        }
        guard let cipher = obj["cipher"] as? String, !cipher.isEmpty else {
            throw TearleadsEngineStorageError.validation("SQLite init requires a cipher.")
        }
        guard let key = obj["key"] as? String else {
            throw TearleadsEngineStorageError.validation("SQLite init requires a string key.")
        }
        let persistence: String
        if let rawPersistence = obj["persistence"], !(rawPersistence is NSNull) {
            guard let parsed = rawPersistence as? String,
                  parsed == "memory" || parsed == "opfs-sahpool" else {
                throw TearleadsEngineStorageError.validation(
                    "SQLite init received an invalid persistence mode."
                )
            }
            persistence = parsed
        } else {
            persistence = "memory"
        }

        if persistence == "memory" {
            try ensureMemoryCapacity(excluding: connectionId)
            closeConnection(connectionId)
            lastPersistentFileByConnection.removeValue(forKey: connectionId)
            let handle = try backend.openMemory()
            connections[connectionId] = ActiveSqliteConnection(handle: handle, filePath: nil)
            connectionOrder.append(connectionId)
            return "{\"ok\":true}"
        }

        guard cipher == "chacha20" else {
            return encodeJsonError("Unsupported native SQLite cipher: \(cipher)")
        }
        guard !key.isEmpty else {
            return encodeJsonError("Persistent native SQLite requires a non-empty cipher key.")
        }
        var keyBytes = try deriveNativeSqliteKey(key)
        defer {
            for index in keyBytes.indices {
                keyBytes[index] = 0
            }
        }

        try tearleadsEnsurePrivateDirectory(sqliteDir)
        let fileUrl = sqliteDir.appendingPathComponent(
            "\(tearleadsSha256Hex(dbName)).sqlite3",
            isDirectory: false
        )
        let filePath = fileUrl.path
        // Validate cipher/key before closing any active handle on this connection.
        closeConnection(connectionId)
        lastPersistentFileByConnection.removeValue(forKey: connectionId)
        // Release any stale handle for the same file before reopening on reload.
        closeConnectionsForFile(filePath)

        let handle = try backend.openPersistent(databaseFile: filePath, key: keyBytes)
        tearleadsExcludeFromBackup(fileUrl)
        connections[connectionId] = ActiveSqliteConnection(handle: handle, filePath: filePath)
        connectionOrder.append(connectionId)
        lastPersistentFileByConnection[connectionId] = filePath
        return "{\"ok\":true}"
    }

    private func handleExec(connectionId: String, paramsJson: String?) throws -> String {
        guard let active = connections[connectionId] else {
            return encodeJsonError(databaseNotInitializedMessage)
        }
        let obj = try parseJsonObject(paramsJson, label: "SQLite exec params")
        guard let sql = obj["sql"] as? String, !sql.isEmpty else {
            throw TearleadsEngineStorageError.validation("SQLite exec requires a non-empty SQL string.")
        }
        if let rawRowMode = obj["rowMode"], !(rawRowMode is NSNull) {
            guard let rowMode = rawRowMode as? String,
                  rowMode == "object" || rowMode == "array" else {
                throw TearleadsEngineStorageError.validation("SQLite exec received an invalid rowMode.")
            }
        }
        guard let requestData = paramsJson?.data(using: .utf8) else {
            throw TearleadsEngineStorageError.validation("SQLite exec params must be valid UTF-8.")
        }
        let rowsData = try backend.exec(handle: active.handle, requestJson: requestData)
        guard let rowsJson = String(data: rowsData, encoding: .utf8),
              rowsJson.first == "[" else {
            throw TearleadsEngineStorageError.io("Native SQLite backend returned malformed rows JSON.")
        }
        return "{\"ok\":true,\"rows\":\(rowsJson)}"
    }

    private func handleDelete(connectionId: String) throws -> String {
        let closed = closeConnection(connectionId)
        let targetFilePath = closed?.filePath ?? lastPersistentFileByConnection[connectionId]
        lastPersistentFileByConnection.removeValue(forKey: connectionId)
        if let targetFilePath {
            closeConnectionsForFile(targetFilePath)
            let staleIds = lastPersistentFileByConnection.compactMap { id, remembered in
                remembered == targetFilePath ? id : nil
            }
            for staleId in staleIds {
                lastPersistentFileByConnection.removeValue(forKey: staleId)
            }
            try unlinkSqliteFileIfPresent(targetFilePath)
            try unlinkSqliteFileIfPresent("\(targetFilePath)-journal")
            try unlinkSqliteFileIfPresent("\(targetFilePath)-wal")
            try unlinkSqliteFileIfPresent("\(targetFilePath)-shm")
        }
        return "{\"ok\":true}"
    }

    private func handleWipeStorage(connectionId: String) throws -> String {
        if (connections[connectionId]?.filePath != nil) || hasSiblingOpenPersistent?() == true {
            return encodeJsonError(
                "Cannot wipe storage while this connection or a sibling native engine holds an open persistent database."
            )
        }
        try wipeAllStorage()
        return "{\"ok\":true}"
    }
}
