import Foundation

/// Self-contained background sync credentials and vault open parameters matching
/// `packages/app/src/host/BackgroundSyncController.ts`'s `BackgroundSyncProfile`.
struct BackgroundSyncProfile: Codable, Equatable {
    let apiOrigin: String
    let appKind: String
    var authToken: String
    let blobKeyBase64: String
    let blobNamespace: String
    let credentialsProtoBase64: String
    let dbName: String
    let deviceId: String
    var issuedAtMs: UInt64
    let signingFingerprint: String
    let sqliteKey: String
    let transparencyTrustManifestJson: String?
    let userId: String

    init(
        apiOrigin: String,
        appKind: String,
        authToken: String,
        blobKeyBase64: String,
        blobNamespace: String,
        credentialsProtoBase64: String,
        dbName: String,
        deviceId: String,
        issuedAtMs: UInt64,
        signingFingerprint: String,
        sqliteKey: String,
        userId: String,
        transparencyTrustManifestJson: String? = nil
    ) {
        self.apiOrigin = apiOrigin
        self.appKind = appKind
        self.authToken = authToken
        self.blobKeyBase64 = blobKeyBase64
        self.blobNamespace = blobNamespace
        self.credentialsProtoBase64 = credentialsProtoBase64
        self.dbName = dbName
        self.deviceId = deviceId
        self.issuedAtMs = issuedAtMs
        self.signingFingerprint = signingFingerprint
        self.sqliteKey = sqliteKey
        self.transparencyTrustManifestJson = transparencyTrustManifestJson
        self.userId = userId
    }

    func validate() throws {
        let required: [(String, String)] = [
            ("apiOrigin", apiOrigin),
            ("appKind", appKind),
            ("authToken", authToken),
            ("blobKeyBase64", blobKeyBase64),
            ("blobNamespace", blobNamespace),
            ("credentialsProtoBase64", credentialsProtoBase64),
            ("dbName", dbName),
            ("deviceId", deviceId),
            ("signingFingerprint", signingFingerprint),
            ("sqliteKey", sqliteKey),
            ("userId", userId)
        ]
        for (name, value) in required {
            if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                throw TearleadsEngineStorageError.validation(
                    "Background sync profile missing non-empty '\(name)'."
                )
            }
        }
        if let manifest = transparencyTrustManifestJson,
           manifest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw TearleadsEngineStorageError.validation(
                "Background sync profile transparencyTrustManifestJson must be non-empty when set."
            )
        }
        _ = try deriveNativeSqliteKey(sqliteKey)
        _ = try deriveNativeSqliteKey(blobKeyBase64)
        guard let credBytes = Data(base64Encoded: credentialsProtoBase64),
              !credBytes.isEmpty,
              credBytes.base64EncodedString() == credentialsProtoBase64 else {
            throw TearleadsEngineStorageError.validation(
                "Background sync profile credentialsProtoBase64 must be canonical base64."
            )
        }
    }
}

private struct SealedBackgroundSyncEnvelope: Codable {
    let version: Int
    let algorithm: String
    let keyId: String
    let ivBase64: String
    let ciphertextBase64: String
}

/// Seals and persists at most one `BackgroundSyncProfile` at
/// `<bgSyncDir>/profile.sealed` using `TearleadsNativeKeystore` (iOS Keychain
/// AES-256-GCM wrapping key with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
///
/// No plaintext SQLite key, blob key, auth token, or sync credentials are ever
/// written to disk. Wiped immediately on opt-out, PIN lock, sign-out, identity
/// switch, or device reset.
final class BackgroundSyncStore {
    static let maxEnvelopeBytes = 128 * 1024
    static let envelopeVersion = 1
    static let scopeHash = tearleadsSha256Hex("tearleads.bg-sync.profile.v1")
    private static let aadBase64 = Data("tearleads.bg-sync.profile.v1".utf8).base64EncodedString()
    private static let fileLabel = "background sync profile"

    private let bgSyncDir: URL
    private let keystore: TearleadsNativeKeystore
    private let lock = NSLock()

    init(bgSyncDir: URL, keystore: TearleadsNativeKeystore = TearleadsNativeKeystore()) {
        self.bgSyncDir = bgSyncDir
        self.keystore = keystore
    }

    func save(_ profile: BackgroundSyncProfile) throws {
        try profile.validate()
        try withLock {
            try saveUnlocked(profile)
        }
    }

    func load() throws -> BackgroundSyncProfile? {
        try withLock {
            try loadUnlocked()
        }
    }

    func hasProfile() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard (try? TearleadsPrivateFileIO.directoryExistsAndIsReal(
            bgSyncDir,
            label: Self.fileLabel
        )) == true else {
            return false
        }
        var st = stat()
        return Darwin.lstat(profileUrl().path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFREG
    }

    /// Re-seals a renewed auth token returned by a headless `cold_start` run
    /// ONLY if a profile is still stored and belongs to `signingFingerprint`,
    /// ensuring a concurrent `clear()` or identity switch is never resurrected.
    @discardableResult
    func updateRenewedAuthToken(
        signingFingerprint: String,
        authToken: String?,
        nowMs: UInt64 = UInt64(Date().timeIntervalSince1970 * 1000)
    ) throws -> Bool {
        guard let trimmedAuth = authToken?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmedAuth.isEmpty else {
            return false
        }
        return try withLock {
            guard var existing = try loadUnlocked(),
                  existing.signingFingerprint == signingFingerprint else {
                return false
            }
            existing.authToken = trimmedAuth
            existing.issuedAtMs = nowMs
            try saveUnlocked(existing)
            return true
        }
    }

    /// Clears the sealed profile ONLY if it still matches `signingFingerprint`.
    @discardableResult
    func clearIfMatching(signingFingerprint: String) throws -> Bool {
        try withLock {
            guard let existing = try loadUnlocked(),
                  existing.signingFingerprint == signingFingerprint else {
                return false
            }
            try clearUnlocked()
            return true
        }
    }

    func clear() throws {
        try withLock {
            try clearUnlocked()
        }
    }

    func wipeAll() throws {
        try withLock {
            try deleteKeychainAfter {
                try TearleadsPrivateFileIO.wipeDirectoryOrSymlink(bgSyncDir, label: "background sync")
            }
        }
    }

    private func withLock<T>(_ body: () throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body()
    }

    private func profileUrl() -> URL {
        bgSyncDir.appendingPathComponent("profile.sealed", isDirectory: false)
    }

    private func saveUnlocked(_ profile: BackgroundSyncProfile) throws {
        var plaintext = try JSONEncoder().encode(profile)
        defer { wipeData(&plaintext) }

        let ensured = try keystore.ensure(scopeHash: Self.scopeHash)
        let wrapped = try keystore.wrap(
            keyId: ensured.keyId,
            aadBase64: Self.aadBase64,
            plaintextBase64: plaintext.base64EncodedString()
        )
        let envelope = SealedBackgroundSyncEnvelope(
            version: Self.envelopeVersion,
            algorithm: wrapped.algorithm,
            keyId: wrapped.keyId,
            ivBase64: wrapped.ivBase64,
            ciphertextBase64: wrapped.ciphertextBase64
        )
        let envelopeBytes = try JSONEncoder().encode(envelope)
        guard envelopeBytes.count <= Self.maxEnvelopeBytes else {
            throw TearleadsEngineStorageError.validation(
                "Sealed background sync profile exceeds \(Self.maxEnvelopeBytes) bytes."
            )
        }
        try TearleadsPrivateFileIO.writeAtomicallyNoFollow(
            payload: envelopeBytes,
            to: profileUrl(),
            in: bgSyncDir,
            tmpPrefix: "profile",
            requireAbsent: false,
            label: Self.fileLabel
        )
    }

    private func loadUnlocked() throws -> BackgroundSyncProfile? {
        guard let raw = try TearleadsPrivateFileIO.readRegularFileNoFollow(
            profileUrl(),
            in: bgSyncDir,
            maxBytes: Self.maxEnvelopeBytes,
            label: Self.fileLabel
        ) else {
            return nil
        }
        let envelope: SealedBackgroundSyncEnvelope
        do {
            envelope = try JSONDecoder().decode(SealedBackgroundSyncEnvelope.self, from: raw)
        } catch {
            throw TearleadsEngineStorageError.io("Stored background sync envelope is corrupt.")
        }
        guard envelope.version == Self.envelopeVersion else {
            throw TearleadsEngineStorageError.io("Unsupported background sync envelope version.")
        }
        let plaintextBase64 = try keystore.unwrap(
            keyId: envelope.keyId,
            aadBase64: Self.aadBase64,
            ivBase64: envelope.ivBase64,
            ciphertextBase64: envelope.ciphertextBase64
        )
        guard var plaintext = Data(base64Encoded: plaintextBase64) else {
            throw TearleadsEngineStorageError.io("Unwrapped background sync payload is invalid.")
        }
        defer { wipeData(&plaintext) }
        do {
            let profile = try JSONDecoder().decode(BackgroundSyncProfile.self, from: plaintext)
            try profile.validate()
            return profile
        } catch let error as TearleadsEngineStorageError {
            throw error
        } catch {
            throw TearleadsEngineStorageError.io("Unwrapped background sync profile is corrupt.")
        }
    }

    private func clearUnlocked() throws {
        try deleteKeychainAfter {
            try TearleadsPrivateFileIO.deleteRegularFileNoFollow(
                profileUrl(),
                in: bgSyncDir,
                label: Self.fileLabel
            )
        }
    }

    private func deleteKeychainAfter(_ cleanup: () throws -> Void) throws {
        var firstError: Error?
        do {
            try cleanup()
        } catch {
            firstError = error
        }
        // Always delete the Keychain wrapping key even if file or directory
        // cleanup threw so sealed credentials cannot be decrypted afterward.
        do {
            try keystore.delete(scopeHash: Self.scopeHash)
        } catch {
            if firstError == nil {
                firstError = error
            }
        }
        if let firstError {
            throw firstError
        }
    }

    private func wipeData(_ data: inout Data) {
        if !data.isEmpty {
            data.resetBytes(in: 0..<data.count)
        }
    }
}
