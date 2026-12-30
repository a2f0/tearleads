package com.tearleads.app

import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.util.Base64

internal data class BackgroundSyncProfile(
    val apiOrigin: String,
    val appKind: String,
    val authToken: String,
    val blobKeyBase64: String,
    val blobNamespace: String,
    val credentialsProtoBase64: String,
    val dbName: String,
    val deviceId: String,
    val issuedAtMs: Long,
    val signingFingerprint: String,
    val sqliteKey: String,
    val userId: String,
    val transparencyTrustManifestJson: String? = null,
) {
    fun validate() {
        val required = listOf(
            "apiOrigin" to apiOrigin,
            "appKind" to appKind,
            "authToken" to authToken,
            "blobKeyBase64" to blobKeyBase64,
            "blobNamespace" to blobNamespace,
            "credentialsProtoBase64" to credentialsProtoBase64,
            "dbName" to dbName,
            "deviceId" to deviceId,
            "signingFingerprint" to signingFingerprint,
            "sqliteKey" to sqliteKey,
            "userId" to userId,
        )
        for ((name, value) in required) {
            if (value.trim().isEmpty()) {
                throw TearleadsEngineStorageException(
                    true,
                    "Background sync profile missing non-empty '$name'.",
                )
            }
        }
        if (transparencyTrustManifestJson != null && transparencyTrustManifestJson.trim().isEmpty()) {
            throw TearleadsEngineStorageException(
                true,
                "Background sync profile transparencyTrustManifestJson must be non-empty when set.",
            )
        }
        val sqlKey = deriveNativeSqliteKey(sqliteKey)
        sqlKey.fill(0)
        val blobKey = deriveNativeSqliteKey(blobKeyBase64)
        blobKey.fill(0)
        val credBytes = try {
            Base64.getDecoder().decode(credentialsProtoBase64)
        } catch (_: IllegalArgumentException) {
            throw TearleadsEngineStorageException(
                true,
                "Background sync profile credentialsProtoBase64 must be canonical base64.",
            )
        }
        val canonical = Base64.getEncoder().encodeToString(credBytes)
        credBytes.fill(0)
        if (credBytes.isEmpty() || canonical != credentialsProtoBase64) {
            throw TearleadsEngineStorageException(
                true,
                "Background sync profile credentialsProtoBase64 must be canonical base64.",
            )
        }
    }

    fun toJsonBytes(): ByteArray {
        val json = JSONObject()
            .put("apiOrigin", apiOrigin)
            .put("appKind", appKind)
            .put("authToken", authToken)
            .put("blobKeyBase64", blobKeyBase64)
            .put("blobNamespace", blobNamespace)
            .put("credentialsProtoBase64", credentialsProtoBase64)
            .put("dbName", dbName)
            .put("deviceId", deviceId)
            .put("issuedAtMs", issuedAtMs)
            .put("signingFingerprint", signingFingerprint)
            .put("sqliteKey", sqliteKey)
            .put("userId", userId)
        if (transparencyTrustManifestJson != null) {
            json.put("transparencyTrustManifestJson", transparencyTrustManifestJson)
        }
        return json.toString().toByteArray(Charsets.UTF_8)
    }

    companion object {
        fun fromJson(rawJson: String): BackgroundSyncProfile {
            val obj = try {
                JSONObject(rawJson)
            } catch (error: JSONException) {
                throw TearleadsEngineStorageException(
                    true,
                    "Background sync profile JSON is malformed.",
                    error,
                )
            }
            fun req(name: String): String = obj.optString(name, "")
            val manifestRaw = obj.opt("transparencyTrustManifestJson")
            val transparencyTrustManifestJson = when {
                manifestRaw == null || manifestRaw === JSONObject.NULL -> null
                manifestRaw is String -> manifestRaw
                else -> throw TearleadsEngineStorageException(
                    true,
                    "Background sync profile transparencyTrustManifestJson must be a string.",
                )
            }
            val profile = BackgroundSyncProfile(
                apiOrigin = req("apiOrigin"),
                appKind = req("appKind"),
                authToken = req("authToken"),
                blobKeyBase64 = req("blobKeyBase64"),
                blobNamespace = req("blobNamespace"),
                credentialsProtoBase64 = req("credentialsProtoBase64"),
                dbName = req("dbName"),
                deviceId = req("deviceId"),
                issuedAtMs = obj.optLong("issuedAtMs", 0L),
                signingFingerprint = req("signingFingerprint"),
                sqliteKey = req("sqliteKey"),
                userId = req("userId"),
                transparencyTrustManifestJson = transparencyTrustManifestJson,
            )
            profile.validate()
            return profile
        }
    }
}

/**
 * Seals and persists at most one `BackgroundSyncProfile` at
 * `<bgSyncDir>/profile.sealed` using `TearleadsNativeKeystore` (Android
 * Keystore non-extractable AES-256-GCM key).
 *
 * No plaintext SQLite key, blob key, auth token, or sync credentials are ever
 * written to disk. Wiped immediately on opt-out, PIN lock, sign-out, identity
 * switch, `sign_in_required`, or device reset.
 */
internal class BackgroundSyncStore(
    private val bgSyncDir: File,
    private val keystore: TearleadsNativeKeystore = TearleadsNativeKeystore(),
) {
    companion object {
        const val ENVELOPE_VERSION = 2
        // Aligned with TearleadsNativeKeystore.MAX_PLAINTEXT_BYTES (64 KiB)
        // plus base64 + JSON envelope overhead.
        const val MAX_PLAINTEXT_BYTES = TearleadsNativeKeystore.MAX_PLAINTEXT_BYTES
        const val MAX_ENVELOPE_BYTES = 96 * 1024
        val SCOPE_HASH: String = tearleadsSha256Hex("tearleads.bg-sync.profile.v1")
        private val AAD_BASE64: String =
            Base64.getEncoder().encodeToString("tearleads.bg-sync.profile.v1".toByteArray(Charsets.UTF_8))
        private const val FILE_LABEL = "background sync profile"
    }

    private val lock = Any()

    fun save(profile: BackgroundSyncProfile) {
        profile.validate()
        synchronized(lock) {
            saveUnlocked(profile)
        }
    }

    fun load(): BackgroundSyncProfile? = synchronized(lock) { loadUnlocked() }

    fun hasProfile(): Boolean = synchronized(lock) {
        val dirOk = runCatching {
            TearleadsPrivateFileIO.directoryExistsAndIsReal(bgSyncDir, FILE_LABEL)
        }.getOrDefault(false)
        if (!dirOk) return@synchronized false
        val path = profilePath()
        Files.exists(path, LinkOption.NOFOLLOW_LINKS) &&
            !Files.isSymbolicLink(path) &&
            Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)
    }

    fun updateRenewedAuthToken(
        signingFingerprint: String,
        authToken: String?,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean {
        val trimmed = authToken?.trim()
        if (trimmed.isNullOrEmpty()) return false
        return synchronized(lock) {
            val existing = loadUnlocked() ?: return@synchronized false
            if (existing.signingFingerprint != signingFingerprint) {
                return@synchronized false
            }
            saveUnlocked(existing.copy(authToken = trimmed, issuedAtMs = nowMs))
            true
        }
    }

    fun clearIfMatching(signingFingerprint: String): Boolean = synchronized(lock) {
        val existing = loadUnlocked() ?: return@synchronized false
        if (existing.signingFingerprint != signingFingerprint) {
            return@synchronized false
        }
        clearUnlocked()
        true
    }

    fun clear() {
        synchronized(lock) {
            clearUnlocked()
        }
    }

    fun wipeAll() {
        synchronized(lock) {
            var firstError: Throwable? = null
            try {
                TearleadsPrivateFileIO.wipeDirectoryOrSymlink(bgSyncDir, "background sync")
            } catch (error: Throwable) {
                firstError = error
            }
            try {
                keystore.delete(SCOPE_HASH)
            } catch (error: Throwable) {
                if (firstError == null) firstError = error
            }
            if (firstError != null) throw firstError
        }
    }

    private fun profilePath(): Path = bgSyncDir.toPath().resolve("profile.sealed")

    private fun saveUnlocked(profile: BackgroundSyncProfile) {
        val plaintext = profile.toJsonBytes()
        try {
            if (plaintext.size > MAX_PLAINTEXT_BYTES) {
                throw TearleadsEngineStorageException(
                    true,
                    "Background sync profile exceeds $MAX_PLAINTEXT_BYTES bytes.",
                )
            }
            val ensured = keystore.ensure(SCOPE_HASH)
            val wrapped = keystore.wrap(
                keyId = ensured.keyId,
                aadBase64 = AAD_BASE64,
                plaintextBase64 = Base64.getEncoder().encodeToString(plaintext),
            )
            val envelopeBytes = JSONObject()
                .put("version", ENVELOPE_VERSION)
                .put("algorithm", wrapped.algorithm)
                .put("keyId", wrapped.keyId)
                .put("ivBase64", wrapped.ivBase64)
                .put("ciphertextBase64", wrapped.ciphertextBase64)
                .toString()
                .toByteArray(Charsets.UTF_8)
            if (envelopeBytes.size > MAX_ENVELOPE_BYTES) {
                throw TearleadsEngineStorageException(
                    true,
                    "Sealed background sync profile exceeds $MAX_ENVELOPE_BYTES bytes.",
                )
            }
            TearleadsPrivateFileIO.writeAtomicallyNoFollow(
                payload = envelopeBytes,
                toPath = profilePath(),
                inDir = bgSyncDir,
                tmpPrefix = "profile",
                requireAbsent = false,
                label = FILE_LABEL,
            )
        } finally {
            plaintext.fill(0)
        }
    }

    private fun loadUnlocked(): BackgroundSyncProfile? {
        val raw = TearleadsPrivateFileIO.readRegularFileNoFollow(
            targetPath = profilePath(),
            inDir = bgSyncDir,
            maxBytes = MAX_ENVELOPE_BYTES,
            label = FILE_LABEL,
        ) ?: return null
        val envelope = try {
            JSONObject(String(raw, Charsets.UTF_8))
        } catch (error: JSONException) {
            throw TearleadsEngineStorageException(
                false,
                "Stored background sync envelope is corrupt.",
                error,
            )
        }
        if (envelope.optInt("version", -1) != ENVELOPE_VERSION) {
            throw TearleadsEngineStorageException(false, "Unsupported background sync envelope version.")
        }
        val plaintextBase64 = keystore.unwrap(
            keyId = envelope.optString("keyId", ""),
            aadBase64 = AAD_BASE64,
            ivBase64 = envelope.optString("ivBase64", ""),
            ciphertextBase64 = envelope.optString("ciphertextBase64", ""),
        )
        val plaintext = try {
            Base64.getDecoder().decode(plaintextBase64)
        } catch (error: IllegalArgumentException) {
            throw TearleadsEngineStorageException(
                false,
                "Unwrapped background sync payload is invalid.",
                error,
            )
        }
        try {
            return BackgroundSyncProfile.fromJson(String(plaintext, Charsets.UTF_8))
        } catch (error: TearleadsEngineStorageException) {
            throw TearleadsEngineStorageException(
                false,
                "Unwrapped background sync profile is corrupt.",
                error,
            )
        } finally {
            plaintext.fill(0)
        }
    }

    private fun clearUnlocked() {
        var firstError: Throwable? = null
        try {
            TearleadsPrivateFileIO.deleteRegularFileNoFollow(profilePath(), bgSyncDir, FILE_LABEL)
        } catch (error: Throwable) {
            firstError = error
        }
        // Always delete the Keystore wrapping key even if file deletion threw so
        // sealed credentials cannot be decrypted after opt-out or PIN lock.
        try {
            keystore.delete(SCOPE_HASH)
        } catch (error: Throwable) {
            if (firstError == null) firstError = error
        }
        if (firstError != null) throw firstError
    }
}
