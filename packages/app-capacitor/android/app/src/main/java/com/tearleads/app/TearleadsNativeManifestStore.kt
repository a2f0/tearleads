package com.tearleads.app

import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.nio.file.Path

internal data class TearleadsManifestCreateResult(
    val created: Boolean,
    val manifestJson: String,
)

/**
 * Native file-backed persistence for encrypted local keyring manifests.
 *
 * Stores each manifest under `<keyringDir>/<scopeHash>.json` inside Android's
 * `noBackupFilesDir` with `0700`/`0600` POSIX permissions, symlink refusal,
 * and crash-safe temp-file write + `FileChannel.force(true)` + atomic move.
 */
internal class TearleadsNativeManifestStore(
    private val keyringDir: File,
) {
    companion object {
        const val MAX_MANIFEST_BYTES = 64 * 1024
        private const val FILE_LABEL = "native keyring manifest"
        private val SCOPE_HASH_REGEX = Regex("^[0-9a-f]{64}$")
    }

    private val lock = Any()

    fun load(scopeHash: String): String? {
        validateScopeHash(scopeHash)
        return synchronized(lock) {
            loadUnlocked(scopeHash)
        }
    }

    fun createIfAbsent(scopeHash: String, manifestJson: String): TearleadsManifestCreateResult {
        validateScopeHash(scopeHash)
        val payload = validateManifestPayload(manifestJson)
        return synchronized(lock) {
            val existing = loadUnlocked(scopeHash)
            if (existing != null) {
                return@synchronized TearleadsManifestCreateResult(
                    created = false,
                    manifestJson = existing,
                )
            }
            TearleadsPrivateFileIO.writeAtomicallyNoFollow(
                payload = payload,
                toPath = manifestPath(scopeHash),
                inDir = keyringDir,
                tmpPrefix = scopeHash,
                requireAbsent = true,
                label = FILE_LABEL,
            )
            TearleadsManifestCreateResult(created = true, manifestJson = manifestJson)
        }
    }

    fun save(scopeHash: String, manifestJson: String) {
        validateScopeHash(scopeHash)
        val payload = validateManifestPayload(manifestJson)
        synchronized(lock) {
            TearleadsPrivateFileIO.writeAtomicallyNoFollow(
                payload = payload,
                toPath = manifestPath(scopeHash),
                inDir = keyringDir,
                tmpPrefix = scopeHash,
                requireAbsent = false,
                label = FILE_LABEL,
            )
        }
    }

    fun delete(scopeHash: String) {
        validateScopeHash(scopeHash)
        synchronized(lock) {
            TearleadsPrivateFileIO.deleteRegularFileNoFollow(
                targetPath = manifestPath(scopeHash),
                inDir = keyringDir,
                label = FILE_LABEL,
            )
        }
    }

    fun wipeAll() {
        synchronized(lock) {
            TearleadsPrivateFileIO.wipeDirectoryOrSymlink(keyringDir, "native keyring")
        }
    }

    private fun manifestPath(scopeHash: String): Path =
        keyringDir.toPath().resolve("$scopeHash.json")

    private fun loadUnlocked(scopeHash: String): String? {
        val bytes = TearleadsPrivateFileIO.readRegularFileNoFollow(
            targetPath = manifestPath(scopeHash),
            inDir = keyringDir,
            maxBytes = MAX_MANIFEST_BYTES,
            label = FILE_LABEL,
        ) ?: return null
        val text = try {
            Charsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes))
                .toString()
        } catch (error: CharacterCodingException) {
            throw TearleadsEngineStorageException(
                false,
                "Stored native keyring manifest is not valid UTF-8.",
                error,
            )
        }
        assertValidJsonObject(text, isValidation = false)
        return text
    }

    private fun validateScopeHash(scopeHash: String) {
        if (!SCOPE_HASH_REGEX.matches(scopeHash)) {
            throw TearleadsEngineStorageException(
                true,
                "scopeHash must be a 64-character lowercase hex digest.",
            )
        }
    }

    private fun validateManifestPayload(manifestJson: String): ByteArray {
        val bytes = manifestJson.toByteArray(Charsets.UTF_8)
        if (bytes.isEmpty()) {
            throw TearleadsEngineStorageException(
                true,
                "manifestJson must be a non-empty UTF-8 JSON object.",
            )
        }
        if (bytes.size > MAX_MANIFEST_BYTES) {
            throw TearleadsEngineStorageException(
                true,
                "manifestJson exceeds $MAX_MANIFEST_BYTES bytes.",
            )
        }
        assertValidJsonObject(manifestJson, isValidation = true)
        return bytes
    }

    private fun assertValidJsonObject(text: String, isValidation: Boolean) {
        try {
            JSONObject(text)
        } catch (error: JSONException) {
            throw TearleadsEngineStorageException(
                isValidation,
                if (isValidation) {
                    "manifestJson must be a valid JSON object."
                } else {
                    "Stored native keyring manifest is corrupt JSON."
                },
                error,
            )
        }
    }
}
