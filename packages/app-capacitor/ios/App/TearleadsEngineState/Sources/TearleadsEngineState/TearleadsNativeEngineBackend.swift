import Darwin
import Foundation

/// Low-level C ABI engine backend injected into `TearleadsNativeEngineManager`.
protocol TearleadsEngineBackend: AnyObject {
    func openMemory() throws -> UInt64
    func openPersistent(databaseFile: String, key: [UInt8], blobDirectory: String) throws -> UInt64
    func call(handle: UInt64, requestJson: Data) throws -> Data
    func close(handle: UInt64)
}

private let expectedNativeEngineAbiVersion: UInt32 = 4

/// Dynamic C-ABI adapter over `libtearleads_native` (`TearleadsNative.xcframework`
/// or `libtearleads_native.dylib`) for the full Rust Tearleads engine command bus.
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
    private typealias CallFn = @convention(c) (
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
    private let callFn: CallFn
    private let closeFn: CloseFn

    /// Resolves engine C-ABI symbols from `libraryHandle` (defaults to Darwin `RTLD_DEFAULT`).
    static func resolve(
        libraryHandle: UnsafeMutableRawPointer? = UnsafeMutableRawPointer(bitPattern: -2)
    ) -> TearleadsNativeDynamicEngineBackend? {
        guard let abiPtr = dlsym(libraryHandle, "tearleads_native_abi_version"),
              let freePtr = dlsym(libraryHandle, "tearleads_native_free"),
              let openMemPtr = dlsym(libraryHandle, "tearleads_native_engine_open_memory"),
              let openPerPtr = dlsym(libraryHandle, "tearleads_native_engine_open_persistent"),
              let callPtr = dlsym(libraryHandle, "tearleads_native_engine_call"),
              let closePtr = dlsym(libraryHandle, "tearleads_native_engine_close") else {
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
            callFn: unsafeBitCast(callPtr, to: CallFn.self),
            closeFn: unsafeBitCast(closePtr, to: CloseFn.self)
        )
    }

    private init(
        freeFn: @escaping FreeFn,
        openMemoryFn: @escaping OpenMemoryFn,
        openPersistentFn: @escaping OpenPersistentFn,
        callFn: @escaping CallFn,
        closeFn: @escaping CloseFn
    ) {
        self.freeFn = freeFn
        self.openMemoryFn = openMemoryFn
        self.openPersistentFn = openPersistentFn
        self.callFn = callFn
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
                "Native engine buffer pointer or length out of range."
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

    func call(handle: UInt64, requestJson: Data) throws -> Data {
        var outPtr: UInt64 = 0
        var outLen: UInt64 = 0
        let rc: Int32 = requestJson.withUnsafeBytes { rawBuf in
            let ptr = rawBuf.bindMemory(to: UInt8.self).baseAddress
            return callFn(handle, ptr, UInt64(requestJson.count), &outPtr, &outLen)
        }
        let payload = try takeNativeBuffer(ptrAddr: outPtr, len: outLen)
        if rc != 0 {
            throw TearleadsEngineStorageError.io(
                extractNativeErrorMessage(payload, fallback: "Native engine command failed.")
            )
        }
        return payload
    }

    func close(handle: UInt64) {
        _ = closeFn(handle)
    }
}
