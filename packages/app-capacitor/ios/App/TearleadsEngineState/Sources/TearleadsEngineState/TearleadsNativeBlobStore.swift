import CryptoKit
import Darwin
import Foundation

/// Errors thrown by the native blob store and SQLite manager.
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

struct TearleadsBlobStatResult: Equatable {
    let exists: Bool
    let byteLength: Int64
}

struct TearleadsBlobReadResult: Equatable {
    let totalByteLength: Int64
    let data: Data
}

private final class ActiveBlobUpload {
    var bytesWritten: Int64 = 0
    var closed = false
    let dirUrl: URL
    let fileUrl: URL
    var fd: Int32
    var lastActivityMs: Int64
    let tmpUrl: URL

    init(dirUrl: URL, fileUrl: URL, fd: Int32, lastActivityMs: Int64, tmpUrl: URL) {
        self.dirUrl = dirUrl
        self.fileUrl = fileUrl
        self.fd = fd
        self.lastActivityMs = lastActivityMs
        self.tmpUrl = tmpUrl
    }

    deinit {
        if fd >= 0 {
            Darwin.close(fd)
            fd = -1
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

private func randomUploadIdHex() -> String {
    var generator = SystemRandomNumberGenerator()
    var bytes = [UInt8](repeating: 0, count: 16)
    for index in bytes.indices {
        bytes[index] = UInt8.random(in: 0...UInt8.max, using: &generator)
    }
    return bytes.map { String(format: "%02x", $0) }.joined()
}

private func posixErrorMessage(_ prefix: String, code: Int32) -> String {
    if let cStr = strerror(code) {
        return "\(prefix): \(String(cString: cStr))"
    }
    return "\(prefix): errno \(code)"
}

private func syncDirectoryBestEffort(_ dirUrl: URL) {
    let fd = dirUrl.path.withCString { pathPtr in
        Darwin.open(pathPtr, O_RDONLY | O_NOFOLLOW)
    }
    if fd >= 0 {
        _ = Darwin.fsync(fd)
        Darwin.close(fd)
    }
}

private func unlinkIfPresent(_ url: URL) {
    _ = url.path.withCString { pathPtr in
        Darwin.unlink(pathPtr)
    }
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

/// Atomic, SHA-256-keyed local disk blob store for Tearleads Capacitor apps.
/// Must be accessed from a single serial queue.
final class TearleadsNativeBlobStore {
    static let maxActiveUploads = 16
    static let maxReadBytes: Int64 = 16 * 1024 * 1024
    static let defaultMaxUploadBytes: Int64 = 512 * 1024 * 1024
    static let defaultUploadIdleTimeoutMs: Int64 = 5 * 60 * 1000

    private let blobsDir: URL
    private let maxUploadBytes: Int64
    private let nowMs: () -> Int64
    private let uploadIdleTimeoutMs: Int64
    private var uploads: [String: ActiveBlobUpload] = [:]

    init(
        blobsDir: URL,
        maxUploadBytes: Int64 = TearleadsNativeBlobStore.defaultMaxUploadBytes,
        uploadIdleTimeoutMs: Int64 = TearleadsNativeBlobStore.defaultUploadIdleTimeoutMs,
        nowMs: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) {
        self.blobsDir = blobsDir
        self.maxUploadBytes = maxUploadBytes
        self.uploadIdleTimeoutMs = uploadIdleTimeoutMs
        self.nowMs = nowMs
    }

    deinit {
        closeAll()
    }

    func stat(namespace: String, storageKey: String) throws -> TearleadsBlobStatResult {
        let (_, fileUrl) = try resolveBlobLocation(namespace: namespace, storageKey: storageKey)
        let fd = fileUrl.path.withCString { Darwin.open($0, O_RDONLY | O_NOFOLLOW) }
        if fd < 0 {
            if errno == ENOENT {
                return TearleadsBlobStatResult(exists: false, byteLength: 0)
            }
            throw TearleadsEngineStorageError.io(posixErrorMessage("Failed to stat native blob", code: errno))
        }
        defer { Darwin.close(fd) }

        var st = Darwin.stat()
        if Darwin.fstat(fd, &st) != 0 {
            throw TearleadsEngineStorageError.io(posixErrorMessage("Failed to inspect native blob", code: errno))
        }
        guard (st.st_mode & S_IFMT) == S_IFREG else {
            throw TearleadsEngineStorageError.io("Stored blob path is not a regular file.")
        }
        return TearleadsBlobStatResult(exists: true, byteLength: Int64(st.st_size))
    }

    func readRange(
        namespace: String,
        storageKey: String,
        offset: Int64? = nil,
        byteLength: Int64? = nil
    ) throws -> TearleadsBlobReadResult? {
        let (_, fileUrl) = try resolveBlobLocation(namespace: namespace, storageKey: storageKey)
        try validateOptionalRange(offset: offset, byteLength: byteLength)

        let fd = fileUrl.path.withCString { Darwin.open($0, O_RDONLY | O_NOFOLLOW) }
        if fd < 0 {
            if errno == ENOENT {
                return nil
            }
            throw TearleadsEngineStorageError.io(posixErrorMessage("Failed to open native blob", code: errno))
        }
        defer { Darwin.close(fd) }

        var st = Darwin.stat()
        if Darwin.fstat(fd, &st) != 0 {
            throw TearleadsEngineStorageError.io(posixErrorMessage("Failed to inspect native blob", code: errno))
        }
        guard (st.st_mode & S_IFMT) == S_IFREG else {
            throw TearleadsEngineStorageError.io("Stored blob path is not a regular file.")
        }

        let totalLength = Int64(st.st_size)
        let resolvedOffset = offset ?? 0
        let resolvedLength = byteLength ?? (totalLength - resolvedOffset)
        try validateOptionalRange(offset: resolvedOffset, byteLength: resolvedLength)
        if resolvedOffset > totalLength || resolvedLength > totalLength - resolvedOffset {
            throw TearleadsEngineStorageError.validation("Blob read range exceeds stored file length.")
        }
        if resolvedLength == 0 {
            return TearleadsBlobReadResult(totalByteLength: totalLength, data: Data())
        }

        let targetCount = Int(resolvedLength)
        var buffer = Data(count: targetCount)
        try buffer.withUnsafeMutableBytes { rawBuffer in
            guard let baseAddress = rawBuffer.baseAddress else {
                return
            }
            var readSoFar = 0
            while readSoFar < targetCount {
                let n = Darwin.pread(
                    fd,
                    baseAddress.advanced(by: readSoFar),
                    targetCount - readSoFar,
                    off_t(resolvedOffset + Int64(readSoFar))
                )
                if n < 0 {
                    if errno == EINTR {
                        continue
                    }
                    throw TearleadsEngineStorageError.io(
                        posixErrorMessage("Failed to read native blob", code: errno)
                    )
                }
                if n == 0 {
                    throw TearleadsEngineStorageError.io("Unexpected end of file while reading blob.")
                }
                readSoFar += n
            }
        }
        return TearleadsBlobReadResult(totalByteLength: totalLength, data: buffer)
    }

    func writeBytes(namespace: String, storageKey: String, data: Data) throws {
        let uploadId = try beginWrite(namespace: namespace, storageKey: storageKey)
        do {
            if !data.isEmpty {
                try appendChunk(uploadId: uploadId, chunk: data)
            }
            try commitWrite(uploadId: uploadId)
        } catch {
            abortWrite(uploadId: uploadId)
            throw error
        }
    }

    func beginWrite(namespace: String, storageKey: String) throws -> String {
        reapExpiredUploads()
        if uploads.count >= Self.maxActiveUploads {
            throw TearleadsEngineStorageError.validation("Too many concurrent native blob uploads.")
        }
        let (dirUrl, fileUrl) = try resolveBlobLocation(namespace: namespace, storageKey: storageKey)
        try tearleadsEnsurePrivateDirectory(blobsDir)
        try tearleadsEnsurePrivateDirectory(dirUrl)

        let uploadId = randomUploadIdHex()
        let tmpUrl = dirUrl.appendingPathComponent(".\(uploadId).tmp", isDirectory: false)
        let fd = tmpUrl.path.withCString { pathPtr in
            Darwin.open(pathPtr, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode_t(0o600))
        }
        if fd < 0 {
            throw TearleadsEngineStorageError.io(
                posixErrorMessage("Failed to create temporary native blob file", code: errno)
            )
        }
        uploads[uploadId] = ActiveBlobUpload(
            dirUrl: dirUrl,
            fileUrl: fileUrl,
            fd: fd,
            lastActivityMs: nowMs(),
            tmpUrl: tmpUrl
        )
        return uploadId
    }

    func appendChunk(uploadId: String, chunk: Data) throws {
        reapExpiredUploads()
        guard let upload = uploads[uploadId], !upload.closed else {
            throw TearleadsEngineStorageError.validation("Unknown or closed native blob upload.")
        }
        let chunkLen = Int64(chunk.count)
        if chunkLen > maxUploadBytes || upload.bytesWritten > maxUploadBytes - chunkLen {
            cleanupUpload(uploadId: uploadId, upload: upload)
            throw TearleadsEngineStorageError.validation(
                "Native blob upload exceeds maximum size (\(maxUploadBytes) bytes)."
            )
        }
        upload.lastActivityMs = nowMs()
        guard !chunk.isEmpty else {
            return
        }
        do {
            try chunk.withUnsafeBytes { rawBuffer in
                guard let baseAddress = rawBuffer.baseAddress else {
                    return
                }
                var written = 0
                while written < chunk.count {
                    let n = Darwin.write(
                        upload.fd,
                        baseAddress.advanced(by: written),
                        chunk.count - written
                    )
                    if n < 0 {
                        if errno == EINTR {
                            continue
                        }
                        throw TearleadsEngineStorageError.io(
                            posixErrorMessage("Failed to write native blob chunk", code: errno)
                        )
                    }
                    if n == 0 {
                        throw TearleadsEngineStorageError.io("Short write while writing native blob chunk.")
                    }
                    written += n
                    upload.bytesWritten += Int64(n)
                }
            }
        } catch {
            cleanupUpload(uploadId: uploadId, upload: upload)
            throw error
        }
    }

    func commitWrite(uploadId: String) throws {
        reapExpiredUploads()
        guard let upload = uploads[uploadId], !upload.closed else {
            throw TearleadsEngineStorageError.validation("Unknown or closed native blob upload.")
        }
        upload.closed = true
        uploads.removeValue(forKey: uploadId)

        let fd = upload.fd
        upload.fd = -1
        if Darwin.fsync(fd) != 0 {
            let code = errno
            Darwin.close(fd)
            unlinkIfPresent(upload.tmpUrl)
            throw TearleadsEngineStorageError.io(posixErrorMessage("Failed to sync native blob", code: code))
        }
        if Darwin.close(fd) != 0 {
            let code = errno
            unlinkIfPresent(upload.tmpUrl)
            throw TearleadsEngineStorageError.io(posixErrorMessage("Failed to close native blob", code: code))
        }
        let renamed = upload.tmpUrl.path.withCString { src in
            upload.fileUrl.path.withCString { dst in
                Darwin.rename(src, dst)
            }
        }
        if renamed != 0 {
            let code = errno
            unlinkIfPresent(upload.tmpUrl)
            throw TearleadsEngineStorageError.io(posixErrorMessage("Failed to commit native blob", code: code))
        }
        applyFileProtectionBestEffort(upload.fileUrl)
        syncDirectoryBestEffort(upload.dirUrl)
    }

    func abortWrite(uploadId: String) {
        guard let upload = uploads[uploadId] else {
            return
        }
        cleanupUpload(uploadId: uploadId, upload: upload)
    }

    func deleteBytes(namespace: String, storageKey: String) throws {
        let (_, fileUrl) = try resolveBlobLocation(namespace: namespace, storageKey: storageKey)
        let rc = fileUrl.path.withCString { Darwin.unlink($0) }
        if rc != 0 && errno != ENOENT {
            throw TearleadsEngineStorageError.io(posixErrorMessage("Failed to delete native blob", code: errno))
        }
    }

    func closeAll() {
        for (uploadId, upload) in uploads {
            cleanupUpload(uploadId: uploadId, upload: upload)
        }
    }

    func wipeAll() throws {
        closeAll()
        if FileManager.default.fileExists(atPath: blobsDir.path) {
            try FileManager.default.removeItem(at: blobsDir)
        }
    }

    private func resolveBlobLocation(namespace: String, storageKey: String) throws -> (URL, URL) {
        guard !namespace.isEmpty else {
            throw TearleadsEngineStorageError.validation("Blob namespace must be non-empty.")
        }
        guard !storageKey.isEmpty else {
            throw TearleadsEngineStorageError.validation("Blob storageKey must be non-empty.")
        }
        let dirUrl = blobsDir.appendingPathComponent(tearleadsSha256Hex(namespace), isDirectory: true)
        let fileUrl = dirUrl.appendingPathComponent("\(tearleadsSha256Hex(storageKey)).blob", isDirectory: false)
        return (dirUrl, fileUrl)
    }

    private func validateOptionalRange(offset: Int64?, byteLength: Int64?) throws {
        if let offset, offset < 0 {
            throw TearleadsEngineStorageError.validation(
                "Blob read range must use non-negative integers."
            )
        }
        if let byteLength, byteLength < 0 {
            throw TearleadsEngineStorageError.validation(
                "Blob read range must use non-negative integers."
            )
        }
        if let byteLength, byteLength > Self.maxReadBytes {
            throw TearleadsEngineStorageError.validation(
                "Blob read range exceeds \(Self.maxReadBytes) bytes; use chunked range reads."
            )
        }
    }

    private func cleanupUpload(uploadId: String, upload: ActiveBlobUpload) {
        if upload.closed {
            return
        }
        upload.closed = true
        uploads.removeValue(forKey: uploadId)
        if upload.fd >= 0 {
            Darwin.close(upload.fd)
            upload.fd = -1
        }
        unlinkIfPresent(upload.tmpUrl)
    }

    private func reapExpiredUploads() {
        let cutoff = nowMs() - uploadIdleTimeoutMs
        let expired = uploads.filter { $0.value.lastActivityMs <= cutoff }
        for (uploadId, upload) in expired {
            cleanupUpload(uploadId: uploadId, upload: upload)
        }
    }
}
