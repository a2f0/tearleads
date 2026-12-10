import Capacitor
import Darwin
import Foundation

private let expectedNativeAbiVersion: UInt32 = 3

/// Dynamic C-ABI adapter over `libtearleads_native` (`TearleadsNative.xcframework`).
/// Resolves exported symbols at runtime via `dlsym(RTLD_DEFAULT, ...)` so iOS
/// simulator builds without the Rust XCFramework compile cleanly while release
/// builds linking the XCFramework (with `-force_load`) run native Rust SQLite.
private final class TearleadsNativeDynamicSqliteBackend: TearleadsSqliteBackend {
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

    static func resolve() -> TearleadsNativeDynamicSqliteBackend? {
        // Darwin RTLD_DEFAULT is ((void *) -2).
        let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
        guard let abiPtr = dlsym(rtldDefault, "tearleads_native_abi_version"),
              let freePtr = dlsym(rtldDefault, "tearleads_native_free"),
              let openMemPtr = dlsym(rtldDefault, "tearleads_native_sqlite_open_memory"),
              let openPerPtr = dlsym(rtldDefault, "tearleads_native_sqlite_open_persistent"),
              let execPtr = dlsym(rtldDefault, "tearleads_native_sqlite_exec"),
              let closePtr = dlsym(rtldDefault, "tearleads_native_sqlite_close") else {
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
            throw TearleadsEngineStorageError.io("Native SQLite buffer pointer or length out of range.")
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
                extractNativeErrorMessage(errData, fallback: "Failed to open native persistent SQLite.")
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
        CAPPluginMethod(name: "sqliteRpc", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storageWipe", returnType: CAPPluginReturnPromise)
    ]

    private let queue = DispatchQueue(label: "com.tearleads.app.tearleads-engine", qos: .userInitiated)
    private let blobsDir: URL
    private let sqliteDir: URL
    private let blobStore: TearleadsNativeBlobStore
    private let sqliteManager: TearleadsNativeSqliteManager?

    override init() {
        let baseDir = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first ?? FileManager.default.temporaryDirectory
        let rootDir = baseDir.appendingPathComponent("tearleads", isDirectory: true)
        let blobsDir = rootDir.appendingPathComponent("blobs", isDirectory: true)
        let sqliteDir = rootDir.appendingPathComponent("sqlite", isDirectory: true)
        let blobStore = TearleadsNativeBlobStore(blobsDir: blobsDir)
        self.blobsDir = blobsDir
        self.sqliteDir = sqliteDir
        self.blobStore = blobStore
        if let backend = TearleadsNativeDynamicSqliteBackend.resolve() {
            self.sqliteManager = TearleadsNativeSqliteManager(
                sqliteDir: sqliteDir,
                backend: backend,
                onWipeBlobs: { try blobStore.wipeAll() }
            )
        } else {
            self.sqliteManager = nil
        }
        super.init()
    }

    deinit {
        let manager = sqliteManager
        let store = blobStore
        queue.sync {
            manager?.closeAll()
            store.closeAll()
        }
    }

    @objc func getCapabilities(_ call: CAPPluginCall) {
        call.resolve([
            "nativeBlobs": true,
            "nativeSqlite": sqliteManager != nil
        ])
    }

    @objc func blobStat(_ call: CAPPluginCall) {
        guard let namespace = call.getString("namespace"),
              let storageKey = call.getString("storageKey") else {
            call.reject("namespace and storageKey are required.", "INVALID_ARGUMENT")
            return
        }
        queue.async { [weak self] in
            guard let self else { return }
            do {
                let result = try self.blobStore.stat(namespace: namespace, storageKey: storageKey)
                call.resolve([
                    "exists": result.exists,
                    "byteLength": NSNumber(value: result.byteLength)
                ])
            } catch {
                self.rejectCall(call, error: error)
            }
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
        queue.async { [weak self] in
            guard let self else { return }
            do {
                guard let result = try self.blobStore.readRange(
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
            } catch {
                self.rejectCall(call, error: error)
            }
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
        queue.async { [weak self] in
            guard let self else { return }
            do {
                try self.blobStore.writeBytes(namespace: namespace, storageKey: storageKey, data: data)
                call.resolve()
            } catch {
                self.rejectCall(call, error: error)
            }
        }
    }

    @objc func blobWriteBegin(_ call: CAPPluginCall) {
        guard let namespace = call.getString("namespace"),
              let storageKey = call.getString("storageKey") else {
            call.reject("namespace and storageKey are required.", "INVALID_ARGUMENT")
            return
        }
        queue.async { [weak self] in
            guard let self else { return }
            do {
                let uploadId = try self.blobStore.beginWrite(namespace: namespace, storageKey: storageKey)
                call.resolve(["uploadId": uploadId])
            } catch {
                self.rejectCall(call, error: error)
            }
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
        queue.async { [weak self] in
            guard let self else { return }
            do {
                try self.blobStore.appendChunk(uploadId: uploadId, chunk: data)
                call.resolve()
            } catch {
                self.rejectCall(call, error: error)
            }
        }
    }

    @objc func blobWriteCommit(_ call: CAPPluginCall) {
        guard let uploadId = call.getString("uploadId") else {
            call.reject("uploadId is required.", "INVALID_ARGUMENT")
            return
        }
        queue.async { [weak self] in
            guard let self else { return }
            do {
                try self.blobStore.commitWrite(uploadId: uploadId)
                call.resolve()
            } catch {
                self.rejectCall(call, error: error)
            }
        }
    }

    @objc func blobWriteAbort(_ call: CAPPluginCall) {
        guard let uploadId = call.getString("uploadId") else {
            call.reject("uploadId is required.", "INVALID_ARGUMENT")
            return
        }
        queue.async { [weak self] in
            guard let self else { return }
            self.blobStore.abortWrite(uploadId: uploadId)
            call.resolve()
        }
    }

    @objc func blobDelete(_ call: CAPPluginCall) {
        guard let namespace = call.getString("namespace"),
              let storageKey = call.getString("storageKey") else {
            call.reject("namespace and storageKey are required.", "INVALID_ARGUMENT")
            return
        }
        queue.async { [weak self] in
            guard let self else { return }
            do {
                try self.blobStore.deleteBytes(namespace: namespace, storageKey: storageKey)
                call.resolve()
            } catch {
                self.rejectCall(call, error: error)
            }
        }
    }

    @objc func sqliteRpc(_ call: CAPPluginCall) {
        guard let connectionId = call.getString("connectionId"),
              let method = call.getString("method") else {
            call.reject("connectionId and method are required.", "INVALID_ARGUMENT")
            return
        }
        let paramsJson = call.getString("paramsJson")
        queue.async { [weak self] in
            guard let self else { return }
            guard let manager = self.sqliteManager else {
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

    @objc func storageWipe(_ call: CAPPluginCall) {
        queue.async { [weak self] in
            guard let self else { return }
            do {
                if let manager = self.sqliteManager {
                    try manager.wipeAllStorage()
                } else {
                    if FileManager.default.fileExists(atPath: self.sqliteDir.path) {
                        try FileManager.default.removeItem(at: self.sqliteDir)
                    }
                    try self.blobStore.wipeAll()
                }
                call.resolve()
            } catch {
                self.rejectCall(call, error: error)
            }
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
