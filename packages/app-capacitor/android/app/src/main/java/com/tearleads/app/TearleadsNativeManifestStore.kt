package com.tearleads.app

import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.PosixFilePermissions
import java.util.UUID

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
 * Kept outside WebView IndexedDB so WebView storage clears cannot strand an
 * encrypted SQLite vault or prevent headless native background sync from
 * resolving local storage metadata.
 */
internal class TearleadsNativeManifestStore(
    private val keyringDir: File,
) {
    companion object {
        const val MAX_MANIFEST_BYTES = 64 * 1024
        private val SCOPE_HASH_REGEX = Regex("^[0-9a-f]{64}$")
        private val FILE_PERMISSIONS = PosixFilePermissions.fromString("rw-------")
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
            writeAtomicallyUnlocked(scopeHash, payload, requireAbsent = true)
            TearleadsManifestCreateResult(created = true, manifestJson = manifestJson)
        }
    }

    fun save(scopeHash: String, manifestJson: String) {
        validateScopeHash(scopeHash)
        val payload = validateManifestPayload(manifestJson)
        synchronized(lock) {
            writeAtomicallyUnlocked(scopeHash, payload, requireAbsent = false)
        }
    }

    fun delete(scopeHash: String) {
        validateScopeHash(scopeHash)
        synchronized(lock) {
            if (!keyringDirExistsAndIsRealDirectory()) {
                return
            }
            val targetPath = manifestPath(scopeHash)
            if (!Files.exists(targetPath, LinkOption.NOFOLLOW_LINKS)) {
                return
            }
            if (Files.isSymbolicLink(targetPath) ||
                !Files.isRegularFile(targetPath, LinkOption.NOFOLLOW_LINKS)
            ) {
                throw TearleadsEngineStorageException(
                    false,
                    "Refusing to delete non-regular native keyring manifest path.",
                )
            }
            try {
                Files.deleteIfExists(targetPath)
            } catch (error: Throwable) {
                throw TearleadsEngineStorageException(
                    false,
                    "Failed to delete native keyring manifest: ${error.message ?: error}",
                    error,
                )
            }
            fsyncDirectoryBestEffort(keyringDir.toPath())
        }
    }

    fun wipeAll() {
        synchronized(lock) {
            val dirPath = keyringDir.toPath()
            if (!Files.exists(dirPath, LinkOption.NOFOLLOW_LINKS)) {
                return
            }
            if (Files.isSymbolicLink(dirPath)) {
                try {
                    Files.deleteIfExists(dirPath)
                } catch (error: Throwable) {
                    throw TearleadsEngineStorageException(
                        false,
                        "Failed to unlink native keyring symlink: ${error.message ?: error}",
                        error,
                    )
                }
                return
            }
            tearleadsDeleteDirectoryRecursively(keyringDir)
        }
    }

    private fun manifestPath(scopeHash: String): Path =
        keyringDir.toPath().resolve("$scopeHash.json")

    private fun keyringDirExistsAndIsRealDirectory(): Boolean {
        val dirPath = keyringDir.toPath()
        if (!Files.exists(dirPath, LinkOption.NOFOLLOW_LINKS)) {
            return false
        }
        if (Files.isSymbolicLink(dirPath) ||
            !Files.isDirectory(dirPath, LinkOption.NOFOLLOW_LINKS)
        ) {
            throw TearleadsEngineStorageException(
                false,
                "Native keyring directory path is not a real directory.",
            )
        }
        return true
    }

    private fun ensureKeyringDirectoryUnlocked() {
        if (!keyringDirExistsAndIsRealDirectory()) {
            tearleadsEnsurePrivateDirectory(keyringDir)
            if (!keyringDirExistsAndIsRealDirectory()) {
                throw TearleadsEngineStorageException(
                    false,
                    "Native keyring directory could not be verified after creation.",
                )
            }
        } else {
            try {
                Files.setPosixFilePermissions(
                    keyringDir.toPath(),
                    PosixFilePermissions.fromString("rwx------"),
                )
            } catch (_: UnsupportedOperationException) {
                // Non-POSIX filesystem fallback.
            }
        }
    }

    private fun loadUnlocked(scopeHash: String): String? {
        if (!keyringDirExistsAndIsRealDirectory()) {
            return null
        }
        val targetPath = manifestPath(scopeHash)
        if (!Files.exists(targetPath, LinkOption.NOFOLLOW_LINKS)) {
            return null
        }
        if (Files.isSymbolicLink(targetPath) ||
            !Files.isRegularFile(targetPath, LinkOption.NOFOLLOW_LINKS)
        ) {
            throw TearleadsEngineStorageException(
                false,
                "Refusing to read non-regular native keyring manifest path.",
            )
        }
        val bytes = try {
            val reportedSize = Files.size(targetPath)
            if (reportedSize <= 0L || reportedSize > MAX_MANIFEST_BYTES.toLong()) {
                throw TearleadsEngineStorageException(
                    false,
                    "Stored native keyring manifest has an invalid size.",
                )
            }
            FileChannel.open(
                targetPath,
                StandardOpenOption.READ,
                LinkOption.NOFOLLOW_LINKS,
            ).use { channel ->
                val out = ByteArrayOutputStream(reportedSize.toInt())
                val buf = ByteBuffer.allocate(4096)
                while (true) {
                    buf.clear()
                    val n = channel.read(buf)
                    if (n < 0) break
                    if (out.size() + n > MAX_MANIFEST_BYTES) {
                        throw TearleadsEngineStorageException(
                            false,
                            "Stored native keyring manifest exceeds $MAX_MANIFEST_BYTES bytes.",
                        )
                    }
                    out.write(buf.array(), 0, n)
                }
                out.toByteArray()
            }
        } catch (error: TearleadsEngineStorageException) {
            throw error
        } catch (error: Throwable) {
            throw TearleadsEngineStorageException(
                false,
                "Failed to read native keyring manifest: ${error.message ?: error}",
                error,
            )
        }
        if (bytes.isEmpty()) {
            throw TearleadsEngineStorageException(
                false,
                "Stored native keyring manifest is empty.",
            )
        }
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

    private fun writeAtomicallyUnlocked(
        scopeHash: String,
        payload: ByteArray,
        requireAbsent: Boolean,
    ) {
        ensureKeyringDirectoryUnlocked()
        val finalPath = manifestPath(scopeHash)
        val tmpPath = keyringDir.toPath().resolve(".$scopeHash.${UUID.randomUUID()}.tmp")
        var moved = false
        try {
            FileChannel.open(
                tmpPath,
                StandardOpenOption.CREATE_NEW,
                StandardOpenOption.WRITE,
                LinkOption.NOFOLLOW_LINKS,
            ).use { channel ->
                val buffer = ByteBuffer.wrap(payload)
                while (buffer.hasRemaining()) {
                    channel.write(buffer)
                }
                channel.force(true)
            }
            applyFilePermissionsBestEffort(tmpPath)

            if (Files.exists(finalPath, LinkOption.NOFOLLOW_LINKS)) {
                if (requireAbsent) {
                    throw TearleadsEngineStorageException(
                        false,
                        "Native keyring manifest already exists.",
                    )
                }
                if (Files.isSymbolicLink(finalPath) ||
                    !Files.isRegularFile(finalPath, LinkOption.NOFOLLOW_LINKS)
                ) {
                    throw TearleadsEngineStorageException(
                        false,
                        "Refusing to overwrite non-regular native keyring manifest path.",
                    )
                }
            }

            try {
                Files.move(
                    tmpPath,
                    finalPath,
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(tmpPath, finalPath, StandardCopyOption.REPLACE_EXISTING)
            }
            moved = true
            applyFilePermissionsBestEffort(finalPath)
            fsyncDirectoryBestEffort(keyringDir.toPath())
        } catch (error: TearleadsEngineStorageException) {
            throw error
        } catch (error: Throwable) {
            throw TearleadsEngineStorageException(
                false,
                "Failed to write native keyring manifest: ${error.message ?: error}",
                error,
            )
        } finally {
            if (!moved) {
                runCatching { Files.deleteIfExists(tmpPath) }
            }
        }
    }

    private fun applyFilePermissionsBestEffort(path: Path) {
        try {
            Files.setPosixFilePermissions(path, FILE_PERMISSIONS)
        } catch (_: UnsupportedOperationException) {
            // Non-POSIX filesystem fallback.
        }
    }

    private fun fsyncDirectoryBestEffort(dirPath: Path) {
        runCatching {
            FileChannel.open(
                dirPath,
                StandardOpenOption.READ,
                LinkOption.NOFOLLOW_LINKS,
            ).use { channel ->
                channel.force(true)
            }
        }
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
