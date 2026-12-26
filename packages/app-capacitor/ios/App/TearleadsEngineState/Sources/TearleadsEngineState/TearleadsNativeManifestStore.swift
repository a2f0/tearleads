import Darwin
import Foundation

struct TearleadsManifestCreateResult: Equatable {
    let created: Bool
    let manifestJson: String
}

/// Native file-backed persistence for encrypted local keyring manifests.
///
/// Stores each manifest under `<keyringDir>/<scopeHash>.json` with `0700`/`0600`
/// POSIX permissions, `completeUntilFirstUserAuthentication` protection on iOS,
/// `isExcludedFromBackup = true`, symlink refusal, and crash-safe temp-file
/// write + `fsync` + atomic rename. Kept outside WKWebView IndexedDB so iOS
/// WebKit origin eviction cannot strand an encrypted SQLite vault or prevent
/// headless native background sync from resolving local storage metadata.
final class TearleadsNativeManifestStore {
    static let maxManifestBytes = 64 * 1024

    private let keyringDir: URL
    private let lock = NSLock()

    init(keyringDir: URL) {
        self.keyringDir = keyringDir
    }

    func load(scopeHash: String) throws -> String? {
        try validateScopeHash(scopeHash)
        return try withLock {
            try loadUnlocked(scopeHash: scopeHash)
        }
    }

    func createIfAbsent(
        scopeHash: String,
        manifestJson: String
    ) throws -> TearleadsManifestCreateResult {
        try validateScopeHash(scopeHash)
        let payload = try validateManifestPayload(manifestJson)
        return try withLock {
            if let existing = try loadUnlocked(scopeHash: scopeHash) {
                return TearleadsManifestCreateResult(created: false, manifestJson: existing)
            }
            try writeAtomicallyUnlocked(
                scopeHash: scopeHash,
                payload: payload,
                requireAbsent: true
            )
            return TearleadsManifestCreateResult(created: true, manifestJson: manifestJson)
        }
    }

    func save(scopeHash: String, manifestJson: String) throws {
        try validateScopeHash(scopeHash)
        let payload = try validateManifestPayload(manifestJson)
        try withLock {
            try writeAtomicallyUnlocked(
                scopeHash: scopeHash,
                payload: payload,
                requireAbsent: false
            )
        }
    }

    func delete(scopeHash: String) throws {
        try validateScopeHash(scopeHash)
        try withLock {
            guard try keyringDirExistsAndIsRealDirectory() else {
                return
            }
            let targetPath = manifestUrl(for: scopeHash).path
            var st = stat()
            if Darwin.lstat(targetPath, &st) != 0 {
                if errno == ENOENT {
                    return
                }
                throw ioError("Failed to inspect native keyring manifest", code: errno)
            }
            guard (st.st_mode & S_IFMT) == S_IFREG else {
                throw TearleadsEngineStorageError.io(
                    "Refusing to delete non-regular native keyring manifest path."
                )
            }
            if Darwin.unlink(targetPath) != 0 && errno != ENOENT {
                throw ioError("Failed to delete native keyring manifest", code: errno)
            }
            fsyncDirectoryBestEffort(keyringDir.path)
        }
    }

    func wipeAll() throws {
        try withLock {
            var st = stat()
            if Darwin.lstat(keyringDir.path, &st) != 0 {
                if errno == ENOENT {
                    return
                }
                throw ioError("Failed to inspect native keyring directory", code: errno)
            }
            if (st.st_mode & S_IFMT) == S_IFLNK {
                if Darwin.unlink(keyringDir.path) != 0 && errno != ENOENT {
                    throw ioError("Failed to unlink native keyring symlink", code: errno)
                }
                return
            }
            try FileManager.default.removeItem(at: keyringDir)
        }
    }

    private func withLock<T>(_ body: () throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body()
    }

    private func manifestUrl(for scopeHash: String) -> URL {
        keyringDir.appendingPathComponent("\(scopeHash).json", isDirectory: false)
    }

    private func keyringDirExistsAndIsRealDirectory() throws -> Bool {
        var st = stat()
        if Darwin.lstat(keyringDir.path, &st) != 0 {
            if errno == ENOENT {
                return false
            }
            throw ioError("Failed to inspect native keyring directory", code: errno)
        }
        guard (st.st_mode & S_IFMT) == S_IFDIR else {
            throw TearleadsEngineStorageError.io(
                "Native keyring directory path is not a real directory."
            )
        }
        return true
    }

    private func ensureKeyringDirectoryUnlocked() throws {
        let existed = try keyringDirExistsAndIsRealDirectory()
        if !existed {
            try tearleadsEnsurePrivateDirectory(keyringDir)
            guard try keyringDirExistsAndIsRealDirectory() else {
                throw TearleadsEngineStorageError.io(
                    "Native keyring directory could not be verified after creation."
                )
            }
        } else {
            try? FileManager.default.setAttributes(
                [.posixPermissions: 0o700],
                ofItemAtPath: keyringDir.path
            )
            tearleadsExcludeFromBackup(keyringDir)
        }
    }

    private func loadUnlocked(scopeHash: String) throws -> String? {
        guard try keyringDirExistsAndIsRealDirectory() else {
            return nil
        }
        let targetPath = manifestUrl(for: scopeHash).path
        let fd = Darwin.open(targetPath, O_RDONLY | O_NOFOLLOW)
        if fd < 0 {
            if errno == ENOENT {
                return nil
            }
            if errno == ELOOP {
                throw TearleadsEngineStorageError.io(
                    "Refusing to follow symlink at native keyring manifest path."
                )
            }
            throw ioError("Failed to open native keyring manifest", code: errno)
        }
        defer { _ = Darwin.close(fd) }

        var st = stat()
        if Darwin.fstat(fd, &st) != 0 {
            throw ioError("Failed to stat native keyring manifest", code: errno)
        }
        guard (st.st_mode & S_IFMT) == S_IFREG else {
            throw TearleadsEngineStorageError.io(
                "Native keyring manifest path is not a regular file."
            )
        }
        guard st.st_size > 0 && st.st_size <= off_t(Self.maxManifestBytes) else {
            throw TearleadsEngineStorageError.io(
                "Stored native keyring manifest has an invalid size."
            )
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
                throw ioError("Failed to read native keyring manifest", code: errno)
            }
            if n == 0 {
                break
            }
            if data.count + n > Self.maxManifestBytes {
                throw TearleadsEngineStorageError.io(
                    "Stored native keyring manifest exceeds \(Self.maxManifestBytes) bytes."
                )
            }
            data.append(contentsOf: buf[0..<n])
        }

        guard let text = String(data: data, encoding: .utf8) else {
            throw TearleadsEngineStorageError.io(
                "Stored native keyring manifest is not valid UTF-8."
            )
        }
        try assertValidJsonObject(data: data, isValidation: false)
        return text
    }

    private func writeAtomicallyUnlocked(
        scopeHash: String,
        payload: Data,
        requireAbsent: Bool
    ) throws {
        try ensureKeyringDirectoryUnlocked()
        let finalUrl = manifestUrl(for: scopeHash)
        let tmpUrl = keyringDir.appendingPathComponent(
            ".\(scopeHash).\(UUID().uuidString).tmp",
            isDirectory: false
        )

        let fd = Darwin.open(tmpUrl.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        if fd < 0 {
            throw ioError("Failed to create temporary native keyring manifest", code: errno)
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

        try writeAll(fd: fd, payload: payload)
        if Darwin.fsync(fd) != 0 {
            throw ioError("Failed to fsync temporary native keyring manifest", code: errno)
        }
        fdOpen = false
        if Darwin.close(fd) != 0 {
            throw ioError("Failed to close temporary native keyring manifest", code: errno)
        }

        applyManifestFileProtection(tmpUrl)

        var existingStat = stat()
        if Darwin.lstat(finalUrl.path, &existingStat) == 0 {
            if requireAbsent {
                throw TearleadsEngineStorageError.io(
                    "Native keyring manifest already exists."
                )
            }
            guard (existingStat.st_mode & S_IFMT) == S_IFREG else {
                throw TearleadsEngineStorageError.io(
                    "Refusing to overwrite non-regular native keyring manifest path."
                )
            }
        } else if errno != ENOENT {
            throw ioError("Failed to inspect target native keyring manifest", code: errno)
        }

        if Darwin.rename(tmpUrl.path, finalUrl.path) != 0 {
            throw ioError("Failed to replace native keyring manifest", code: errno)
        }
        tmpNeedsCleanup = false
        applyManifestFileProtection(finalUrl)
        fsyncDirectoryBestEffort(keyringDir.path)
    }

    private func writeAll(fd: Int32, payload: Data) throws {
        try payload.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            var written = 0
            while written < rawBuf.count {
                let n = Darwin.write(fd, base.advanced(by: written), rawBuf.count - written)
                if n < 0 {
                    if errno == EINTR {
                        continue
                    }
                    throw ioError("Failed to write native keyring manifest", code: errno)
                }
                written += n
            }
        }
    }

    private func applyManifestFileProtection(_ url: URL) {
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

    private func fsyncDirectoryBestEffort(_ dirPath: String) {
        let dirFd = Darwin.open(dirPath, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        if dirFd >= 0 {
            _ = Darwin.fsync(dirFd)
            _ = Darwin.close(dirFd)
        }
    }

    private func validateScopeHash(_ scopeHash: String) throws {
        guard scopeHash.count == 64,
              scopeHash.utf8.allSatisfy({ ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }) else {
            throw TearleadsEngineStorageError.validation(
                "scopeHash must be a 64-character lowercase hex digest."
            )
        }
    }

    private func validateManifestPayload(_ manifestJson: String) throws -> Data {
        guard let data = manifestJson.data(using: .utf8), !data.isEmpty else {
            throw TearleadsEngineStorageError.validation(
                "manifestJson must be a non-empty UTF-8 JSON object."
            )
        }
        guard data.count <= Self.maxManifestBytes else {
            throw TearleadsEngineStorageError.validation(
                "manifestJson exceeds \(Self.maxManifestBytes) bytes."
            )
        }
        try assertValidJsonObject(data: data, isValidation: true)
        return data
    }

    private func assertValidJsonObject(data: Data, isValidation: Bool) throws {
        let parsed: Any
        do {
            parsed = try JSONSerialization.jsonObject(with: data)
        } catch {
            if isValidation {
                throw TearleadsEngineStorageError.validation(
                    "manifestJson must be a valid JSON object."
                )
            }
            throw TearleadsEngineStorageError.io("Stored native keyring manifest is corrupt JSON.")
        }
        guard parsed is [String: Any] else {
            if isValidation {
                throw TearleadsEngineStorageError.validation(
                    "manifestJson must be a JSON object."
                )
            }
            throw TearleadsEngineStorageError.io(
                "Stored native keyring manifest is not a JSON object."
            )
        }
    }

    private func ioError(_ message: String, code: Int32) -> TearleadsEngineStorageError {
        let detail = strerror(code).map { String(cString: $0) } ?? "errno \(code)"
        return .io("\(message): \(detail)")
    }
}
