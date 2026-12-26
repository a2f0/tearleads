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
    private static let fileLabel = "native keyring manifest"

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
            try TearleadsPrivateFileIO.writeAtomicallyNoFollow(
                payload: payload,
                to: manifestUrl(for: scopeHash),
                in: keyringDir,
                tmpPrefix: scopeHash,
                requireAbsent: true,
                label: Self.fileLabel
            )
            return TearleadsManifestCreateResult(created: true, manifestJson: manifestJson)
        }
    }

    func save(scopeHash: String, manifestJson: String) throws {
        try validateScopeHash(scopeHash)
        let payload = try validateManifestPayload(manifestJson)
        try withLock {
            try TearleadsPrivateFileIO.writeAtomicallyNoFollow(
                payload: payload,
                to: manifestUrl(for: scopeHash),
                in: keyringDir,
                tmpPrefix: scopeHash,
                requireAbsent: false,
                label: Self.fileLabel
            )
        }
    }

    func delete(scopeHash: String) throws {
        try validateScopeHash(scopeHash)
        try withLock {
            try TearleadsPrivateFileIO.deleteRegularFileNoFollow(
                manifestUrl(for: scopeHash),
                in: keyringDir,
                label: Self.fileLabel
            )
        }
    }

    func wipeAll() throws {
        try withLock {
            try TearleadsPrivateFileIO.wipeDirectoryOrSymlink(
                keyringDir,
                label: "native keyring"
            )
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

    private func loadUnlocked(scopeHash: String) throws -> String? {
        guard let data = try TearleadsPrivateFileIO.readRegularFileNoFollow(
            manifestUrl(for: scopeHash),
            in: keyringDir,
            maxBytes: Self.maxManifestBytes,
            label: Self.fileLabel
        ) else {
            return nil
        }
        guard let text = String(data: data, encoding: .utf8) else {
            throw TearleadsEngineStorageError.io(
                "Stored native keyring manifest is not valid UTF-8."
            )
        }
        try assertValidJsonObject(data: data, isValidation: false)
        return text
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
}
