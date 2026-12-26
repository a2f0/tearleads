import CryptoKit
import Darwin
import Foundation

/// Errors thrown by the native engine manager and keystore.
enum TearleadsEngineStorageError: LocalizedError, Equatable {
    case validation(String)
    case io(String)

    var errorDescription: String? {
        switch self {
        case .validation(let message), .io(let message):
            return message
        }
    }
}

func tearleadsSha256Hex(_ value: String) -> String {
    let digest = SHA256.hash(data: Data(value.utf8))
    return digest.map { String(format: "%02x", $0) }.joined()
}

func tearleadsExcludeFromBackup(_ url: URL) {
    var target = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? target.setResourceValues(values)
}

private func applyFileProtectionBestEffort(_ url: URL) {
    #if os(iOS)
    try? FileManager.default.setAttributes(
        [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
        ofItemAtPath: url.path
    )
    #endif
    tearleadsExcludeFromBackup(url)
}

func tearleadsEnsurePrivateDirectory(_ url: URL) throws {
    try FileManager.default.createDirectory(
        at: url,
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700]
    )
    try? FileManager.default.setAttributes(
        [.posixPermissions: 0o700],
        ofItemAtPath: url.path
    )
    applyFileProtectionBestEffort(url)
}

func tearleadsDirectoryHasFiles(_ url: URL) -> Bool {
    guard let entries = try? FileManager.default.contentsOfDirectory(atPath: url.path) else {
        return false
    }
    return !entries.isEmpty
}

private let sqliteKeyByteCount = 32

private func hexNibble(_ byte: UInt8) -> UInt8? {
    switch byte {
    case 48...57: return byte - 48
    case 65...70: return byte - 55
    case 97...102: return byte - 87
    default: return nil
    }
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

/// Low-level C ABI v7 engine backend injected into `TearleadsNativeEngineManager`
/// and `BackgroundSyncHeadlessRunner`.
protocol TearleadsEngineBackend: AnyObject {
    func openMemory() throws -> UInt64
    func openPersistent(databaseFile: String, key: [UInt8], blobDirectory: String) throws -> UInt64
    func callProto(handle: UInt64, requestBytes: Data) throws -> Data
    func close(handle: UInt64)
    func enableNativeSync(handle: UInt64, configJson: Data) throws -> Data
    func pollEvents(handle: UInt64, expectedEpoch: UInt64, timeoutMs: UInt32) throws -> Data
    func runBackgroundSync(handle: UInt64, requestJson: Data) throws -> Data
    @discardableResult
    func cancelBackgroundSync(handle: UInt64) -> Bool
}

private let expectedNativeEngineAbiVersion: UInt32 = 7

/// Dynamic C-ABI v7 adapter over `libtearleads_native`
/// (`TearleadsNative.xcframework` or `libtearleads_native.dylib`) for the full
/// Rust Tearleads engine command bus, native sync driver, and headless
/// background sync.
final class TearleadsNativeDynamicEngineBackend: TearleadsEngineBackend {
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
        UnsafePointer<UInt8>?,
        UInt64,
        UInt64,
        UnsafeMutablePointer<UInt64>?,
        UnsafeMutablePointer<UInt64>?,
        UnsafeMutablePointer<UInt64>?
    ) -> Int32
    private typealias BytesInOutFn = @convention(c) (
        UInt64,
        UnsafePointer<UInt8>?,
        UInt64,
        UnsafeMutablePointer<UInt64>?,
        UnsafeMutablePointer<UInt64>?
    ) -> Int32
    private typealias PollEventsFn = @convention(c) (
        UInt64,
        UInt64,
        UInt32,
        UnsafeMutablePointer<UInt64>?,
        UnsafeMutablePointer<UInt64>?
    ) -> Int32
    private typealias HandleOnlyFn = @convention(c) (UInt64) -> Int32

    private let freeFn: FreeFn
    private let openMemoryFn: OpenMemoryFn
    private let openPersistentFn: OpenPersistentFn
    private let callFn: BytesInOutFn
    private let closeFn: HandleOnlyFn
    private let enableNativeSyncFn: BytesInOutFn
    private let pollEventsFn: PollEventsFn
    private let runBackgroundSyncFn: BytesInOutFn
    private let cancelBackgroundSyncFn: HandleOnlyFn

    /// Resolves all 10 engine C-ABI v7 symbols from `libraryHandle` (defaults to Darwin `RTLD_DEFAULT`).
    static func resolve(
        libraryHandle: UnsafeMutableRawPointer? = UnsafeMutableRawPointer(bitPattern: -2)
    ) -> TearleadsNativeDynamicEngineBackend? {
        guard let abiPtr = dlsym(libraryHandle, "tearleads_native_abi_version"),
              let freePtr = dlsym(libraryHandle, "tearleads_native_free"),
              let openMemPtr = dlsym(libraryHandle, "tearleads_native_engine_open_memory"),
              let openPerPtr = dlsym(libraryHandle, "tearleads_native_engine_open_persistent"),
              let callPtr = dlsym(libraryHandle, "tearleads_native_engine_proto_call"),
              let closePtr = dlsym(libraryHandle, "tearleads_native_engine_close"),
              let enableSyncPtr = dlsym(libraryHandle, "tearleads_native_engine_enable_native_sync"),
              let pollPtr = dlsym(libraryHandle, "tearleads_native_engine_poll_events"),
              let runBgPtr = dlsym(libraryHandle, "tearleads_native_engine_run_background_sync"),
              let cancelBgPtr = dlsym(libraryHandle, "tearleads_native_engine_cancel_background_sync") else {
            return nil
        }
        let abiVersionFn = unsafeBitCast(abiPtr, to: AbiVersionFn.self)
        guard abiVersionFn() == expectedNativeEngineAbiVersion else {
            return nil
        }
        return TearleadsNativeDynamicEngineBackend(
            freeFn: unsafeBitCast(freePtr, to: FreeFn.self),
            openMemoryFn: unsafeBitCast(openMemPtr, to: OpenMemoryFn.self),
            openPersistentFn: unsafeBitCast(openPerPtr, to: OpenPersistentFn.self),
            callFn: unsafeBitCast(callPtr, to: BytesInOutFn.self),
            closeFn: unsafeBitCast(closePtr, to: HandleOnlyFn.self),
            enableNativeSyncFn: unsafeBitCast(enableSyncPtr, to: BytesInOutFn.self),
            pollEventsFn: unsafeBitCast(pollPtr, to: PollEventsFn.self),
            runBackgroundSyncFn: unsafeBitCast(runBgPtr, to: BytesInOutFn.self),
            cancelBackgroundSyncFn: unsafeBitCast(cancelBgPtr, to: HandleOnlyFn.self)
        )
    }

    private init(
        freeFn: @escaping FreeFn,
        openMemoryFn: @escaping OpenMemoryFn,
        openPersistentFn: @escaping OpenPersistentFn,
        callFn: @escaping BytesInOutFn,
        closeFn: @escaping HandleOnlyFn,
        enableNativeSyncFn: @escaping BytesInOutFn,
        pollEventsFn: @escaping PollEventsFn,
        runBackgroundSyncFn: @escaping BytesInOutFn,
        cancelBackgroundSyncFn: @escaping HandleOnlyFn
    ) {
        self.freeFn = freeFn
        self.openMemoryFn = openMemoryFn
        self.openPersistentFn = openPersistentFn
        self.callFn = callFn
        self.closeFn = closeFn
        self.enableNativeSyncFn = enableNativeSyncFn
        self.pollEventsFn = pollEventsFn
        self.runBackgroundSyncFn = runBackgroundSyncFn
        self.cancelBackgroundSyncFn = cancelBackgroundSyncFn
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
                "Native engine buffer pointer or length out of range."
            )
        }
        return Data(bytes: rawPtr, count: Int(len))
    }

    private func invokeBytesInOut(
        _ fn: BytesInOutFn,
        handle: UInt64,
        input: Data,
        fallbackError: String
    ) throws -> Data {
        var outPtr: UInt64 = 0
        var outLen: UInt64 = 0
        let rc: Int32 = input.withUnsafeBytes { rawBuf in
            let ptr = rawBuf.bindMemory(to: UInt8.self).baseAddress
            return fn(handle, ptr, UInt64(input.count), &outPtr, &outLen)
        }
        let payload = try takeNativeBuffer(ptrAddr: outPtr, len: outLen)
        if rc != 0 {
            throw TearleadsEngineStorageError.io(
                extractNativeErrorMessage(payload, fallback: fallbackError)
            )
        }
        return payload
    }

    func openMemory() throws -> UInt64 {
        var handle: UInt64 = 0
        var errPtr: UInt64 = 0
        var errLen: UInt64 = 0
        let rc = openMemoryFn(&handle, &errPtr, &errLen)
        if rc != 0 {
            let errData = (try? takeNativeBuffer(ptrAddr: errPtr, len: errLen)) ?? Data()
            throw TearleadsEngineStorageError.io(
                extractNativeErrorMessage(errData, fallback: "Failed to open native memory engine.")
            )
        }
        return handle
    }

    func openPersistent(databaseFile: String, key: [UInt8], blobDirectory: String) throws -> UInt64 {
        let pathBytes = Array(databaseFile.utf8)
        let blobDirBytes = Array(blobDirectory.utf8)
        var handle: UInt64 = 0
        var errPtr: UInt64 = 0
        var errLen: UInt64 = 0
        let rc: Int32 = pathBytes.withUnsafeBufferPointer { pathBuf in
            key.withUnsafeBufferPointer { keyBuf in
                blobDirBytes.withUnsafeBufferPointer { blobBuf in
                    openPersistentFn(
                        pathBuf.baseAddress,
                        UInt64(pathBuf.count),
                        keyBuf.baseAddress,
                        UInt64(keyBuf.count),
                        blobBuf.baseAddress,
                        UInt64(blobBuf.count),
                        0,
                        &handle,
                        &errPtr,
                        &errLen
                    )
                }
            }
        }
        if rc != 0 {
            let errData = (try? takeNativeBuffer(ptrAddr: errPtr, len: errLen)) ?? Data()
            throw TearleadsEngineStorageError.io(
                extractNativeErrorMessage(
                    errData,
                    fallback: "Failed to open native persistent engine."
                )
            )
        }
        return handle
    }

    func callProto(handle: UInt64, requestBytes: Data) throws -> Data {
        try invokeBytesInOut(
            callFn,
            handle: handle,
            input: requestBytes,
            fallbackError: "Native engine command failed."
        )
    }

    func close(handle: UInt64) {
        _ = closeFn(handle)
    }

    func enableNativeSync(handle: UInt64, configJson: Data) throws -> Data {
        try invokeBytesInOut(
            enableNativeSyncFn,
            handle: handle,
            input: configJson,
            fallbackError: "Failed to configure native sync driver."
        )
    }

    func pollEvents(handle: UInt64, expectedEpoch: UInt64, timeoutMs: UInt32) throws -> Data {
        var outPtr: UInt64 = 0
        var outLen: UInt64 = 0
        let rc = pollEventsFn(handle, expectedEpoch, timeoutMs, &outPtr, &outLen)
        let payload = try takeNativeBuffer(ptrAddr: outPtr, len: outLen)
        if rc != 0 {
            throw TearleadsEngineStorageError.io(
                extractNativeErrorMessage(payload, fallback: "Native engine event poll failed.")
            )
        }
        return payload
    }

    func runBackgroundSync(handle: UInt64, requestJson: Data) throws -> Data {
        try invokeBytesInOut(
            runBackgroundSyncFn,
            handle: handle,
            input: requestJson,
            fallbackError: "Native background sync failed."
        )
    }

    @discardableResult
    func cancelBackgroundSync(handle: UInt64) -> Bool {
        cancelBackgroundSyncFn(handle) == 0
    }
}

private let nativeSyncPollTimeoutMs: UInt32 = 25_000

/// Spawns a dedicated background `Thread` draining epoch-scoped native sync
/// push events until Rust returns `closed: true` (on disable, reconfigure, or
/// engine handle close).
func startNativeSyncEventPoller(
    backend: TearleadsEngineBackend,
    connectionId: String,
    handle: UInt64,
    expectedEpoch: UInt64,
    onPushEvents: @escaping (_ connectionId: String, _ payloadJson: String) -> Void
) {
    let thread = Thread {
        while true {
            let shouldContinue = autoreleasepool { () -> Bool in
                let payloadData: Data
                do {
                    payloadData = try backend.pollEvents(
                        handle: handle,
                        expectedEpoch: expectedEpoch,
                        timeoutMs: nativeSyncPollTimeoutMs
                    )
                } catch {
                    return false
                }
                guard let parsed = try? JSONSerialization.jsonObject(with: payloadData) as? [String: Any] else {
                    return false
                }
                if let events = parsed["events"] as? [Any],
                   !events.isEmpty,
                   let payloadText = String(data: payloadData, encoding: .utf8) {
                    onPushEvents(connectionId, payloadText)
                }
                return (parsed["closed"] as? Bool) != true
            }
            if !shouldContinue {
                break
            }
        }
    }
    thread.name = "tearleads-native-sync-events-\(handle)-\(expectedEpoch)"
    thread.qualityOfService = .utility
    thread.start()
}
