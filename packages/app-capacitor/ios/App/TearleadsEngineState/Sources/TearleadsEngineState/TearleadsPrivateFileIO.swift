import Darwin
import Foundation

/// Crash-safe, symlink-refusing private file I/O helpers shared by native
/// storage modules (`TearleadsNativeManifestStore`, `BackgroundSyncStore`).
///
/// Enforces `0700`/`0600` POSIX permissions, `O_NOFOLLOW`,
/// `completeUntilFirstUserAuthentication` on iOS, `isExcludedFromBackup = true`,
/// and atomic temp-file write + `fsync` + `rename` + parent-directory `fsync`.
enum TearleadsPrivateFileIO {
    static func directoryExistsAndIsReal(_ dirUrl: URL, label: String) throws -> Bool {
        var st = stat()
        if Darwin.lstat(dirUrl.path, &st) != 0 {
            if errno == ENOENT {
                return false
            }
            throw ioError("Failed to inspect \(label) directory", code: errno)
        }
        guard (st.st_mode & S_IFMT) == S_IFDIR else {
            throw TearleadsEngineStorageError.io("\(label) directory path is not a real directory.")
        }
        return true
    }

    static func ensureDirectory(_ dirUrl: URL, label: String) throws {
        let existed = try directoryExistsAndIsReal(dirUrl, label: label)
        if !existed {
            try tearleadsEnsurePrivateDirectory(dirUrl)
            guard try directoryExistsAndIsReal(dirUrl, label: label) else {
                throw TearleadsEngineStorageError.io(
                    "\(label) directory could not be verified after creation."
                )
            }
        } else {
            try? FileManager.default.setAttributes(
                [.posixPermissions: 0o700],
                ofItemAtPath: dirUrl.path
            )
            tearleadsExcludeFromBackup(dirUrl)
        }
    }

    static func readRegularFileNoFollow(
        _ fileUrl: URL,
        in dirUrl: URL,
        maxBytes: Int,
        label: String
    ) throws -> Data? {
        guard try directoryExistsAndIsReal(dirUrl, label: label) else {
            return nil
        }
        let fd = Darwin.open(fileUrl.path, O_RDONLY | O_NOFOLLOW)
        if fd < 0 {
            if errno == ENOENT {
                return nil
            }
            if errno == ELOOP {
                throw TearleadsEngineStorageError.io(
                    "Refusing to follow symlink at \(label) path."
                )
            }
            throw ioError("Failed to open \(label)", code: errno)
        }
        defer { _ = Darwin.close(fd) }

        var st = stat()
        if Darwin.fstat(fd, &st) != 0 {
            throw ioError("Failed to stat \(label)", code: errno)
        }
        guard (st.st_mode & S_IFMT) == S_IFREG else {
            throw TearleadsEngineStorageError.io("\(label) path is not a regular file.")
        }
        guard st.st_size > 0 && st.st_size <= off_t(maxBytes) else {
            throw TearleadsEngineStorageError.io("Stored \(label) has an invalid size.")
        }

        var data = Data()
        data.reserveCapacity(Int(st.st_size))
        var buf = [UInt8](repeating: 0, count: 4096)
        while true {
            let n = Darwin.read(fd, &buf, buf.count)
            if n < 0 {
                if errno == EINTR {
                    continue
                }
                throw ioError("Failed to read \(label)", code: errno)
            }
            if n == 0 {
                break
            }
            if data.count + n > maxBytes {
                throw TearleadsEngineStorageError.io(
                    "Stored \(label) exceeds \(maxBytes) bytes."
                )
            }
            data.append(contentsOf: buf[0..<n])
        }
        return data
    }

    static func writeAtomicallyNoFollow(
        payload: Data,
        to finalUrl: URL,
        in dirUrl: URL,
        tmpPrefix: String,
        requireAbsent: Bool,
        label: String
    ) throws {
        try ensureDirectory(dirUrl, label: label)
        let tmpUrl = dirUrl.appendingPathComponent(
            ".\(tmpPrefix).\(UUID().uuidString).tmp",
            isDirectory: false
        )
        let fd = Darwin.open(tmpUrl.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        if fd < 0 {
            throw ioError("Failed to create temporary \(label)", code: errno)
        }
        var fdOpen = true
        var tmpNeedsCleanup = true
        defer {
            if fdOpen {
                _ = Darwin.close(fd)
            }
            if tmpNeedsCleanup {
                _ = Darwin.unlink(tmpUrl.path)
            }
        }

        try writeAll(fd: fd, payload: payload, label: label)
        if Darwin.fsync(fd) != 0 {
            throw ioError("Failed to fsync temporary \(label)", code: errno)
        }
        fdOpen = false
        if Darwin.close(fd) != 0 {
            throw ioError("Failed to close temporary \(label)", code: errno)
        }
        applyFileProtection(tmpUrl)

        var existingStat = stat()
        if Darwin.lstat(finalUrl.path, &existingStat) == 0 {
            if requireAbsent {
                throw TearleadsEngineStorageError.io("\(label) already exists.")
            }
            guard (existingStat.st_mode & S_IFMT) == S_IFREG else {
                throw TearleadsEngineStorageError.io(
                    "Refusing to overwrite non-regular \(label) path."
                )
            }
        } else if errno != ENOENT {
            throw ioError("Failed to inspect target \(label)", code: errno)
        }

        if Darwin.rename(tmpUrl.path, finalUrl.path) != 0 {
            throw ioError("Failed to replace \(label)", code: errno)
        }
        tmpNeedsCleanup = false
        applyFileProtection(finalUrl)
        fsyncDirectoryBestEffort(dirUrl.path)
    }

    static func deleteRegularFileNoFollow(
        _ fileUrl: URL,
        in dirUrl: URL,
        label: String
    ) throws {
        guard try directoryExistsAndIsReal(dirUrl, label: label) else {
            return
        }
        var st = stat()
        if Darwin.lstat(fileUrl.path, &st) != 0 {
            if errno == ENOENT {
                return
            }
            throw ioError("Failed to inspect \(label)", code: errno)
        }
        guard (st.st_mode & S_IFMT) == S_IFREG else {
            throw TearleadsEngineStorageError.io(
                "Refusing to delete non-regular \(label) path."
            )
        }
        if Darwin.unlink(fileUrl.path) != 0 && errno != ENOENT {
            throw ioError("Failed to delete \(label)", code: errno)
        }
        fsyncDirectoryBestEffort(dirUrl.path)
    }

    static func wipeDirectoryOrSymlink(_ dirUrl: URL, label: String) throws {
        var st = stat()
        if Darwin.lstat(dirUrl.path, &st) != 0 {
            if errno == ENOENT {
                return
            }
            throw ioError("Failed to inspect \(label) directory", code: errno)
        }
        if (st.st_mode & S_IFMT) == S_IFLNK {
            if Darwin.unlink(dirUrl.path) != 0 && errno != ENOENT {
                throw ioError("Failed to unlink \(label) symlink", code: errno)
            }
            return
        }
        try FileManager.default.removeItem(at: dirUrl)
    }

    private static func writeAll(fd: Int32, payload: Data, label: String) throws {
        try payload.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            var written = 0
            while written < rawBuf.count {
                let n = Darwin.write(fd, base.advanced(by: written), rawBuf.count - written)
                if n < 0 {
                    if errno == EINTR {
                        continue
                    }
                    throw ioError("Failed to write \(label)", code: errno)
                }
                written += n
            }
        }
    }

    private static func applyFileProtection(_ url: URL) {
        try? FileManager.default.setAttributes(
            [.posixPermissions: 0o600],
            ofItemAtPath: url.path
        )
        #if os(iOS)
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: url.path
        )
        #endif
        tearleadsExcludeFromBackup(url)
    }

    private static func fsyncDirectoryBestEffort(_ dirPath: String) {
        let dirFd = Darwin.open(dirPath, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        if dirFd >= 0 {
            _ = Darwin.fsync(dirFd)
            _ = Darwin.close(dirFd)
        }
    }

    private static func ioError(_ message: String, code: Int32) -> TearleadsEngineStorageError {
        let detail = strerror(code).map { String(cString: $0) } ?? "errno \(code)"
        return .io("\(message): \(detail)")
    }
}

func tearleadsZeroizeBytes(_ bytes: inout [UInt8]) {
    for index in bytes.indices {
        bytes[index] = 0
    }
}

func tearleadsZeroizeData(_ data: inout Data) {
    if !data.isEmpty {
        data.resetBytes(in: 0..<data.count)
    }
}

func tearleadsUnlinkFileIfPresent(_ path: String) throws {
    let rc = path.withCString { Darwin.unlink($0) }
    if rc != 0 && errno != ENOENT {
        let code = errno
        let detail = strerror(code).map { String(cString: $0) } ?? "errno \(code)"
        throw TearleadsEngineStorageError.io("Failed to delete native engine file: \(detail)")
    }
}

func tearleadsInstallEngineBlobKey(
    backend: TearleadsEngineBackend,
    handle: UInt64,
    blobKeyBytes: [UInt8],
    blobNamespace: String
) throws {
    var reqBytes = encodeInstallBlobKeyRpcRequest(
        blobKeyBytes: blobKeyBytes,
        blobNamespace: blobNamespace
    )
    defer { tearleadsZeroizeBytes(&reqBytes) }
    var reqData = Data(reqBytes)
    defer { tearleadsZeroizeData(&reqData) }
    let respData = try backend.callProto(handle: handle, requestBytes: reqData)
    try assertInstallBlobKeyRpcResponse(respData)
}

func tearleadsEncodeEngineJson(_ payload: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          let text = String(data: data, encoding: .utf8) else {
        return "{\"ok\":false,\"message\":\"Native engine serialization error.\"}"
    }
    return text
}

func tearleadsEncodeEngineJsonError(_ message: String) -> String {
    tearleadsEncodeEngineJson(["ok": false, "message": message])
}

func tearleadsParseEngineJsonObject(_ json: String?, label: String) throws -> [String: Any] {
    guard let json, let data = json.data(using: .utf8),
          let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw TearleadsEngineStorageError.validation("\(label) must be a JSON object.")
    }
    return obj
}
