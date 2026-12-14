package com.tearleads.app

import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.PosixFilePermissions
import java.security.MessageDigest
import java.util.Base64

internal class TearleadsEngineStorageException(
    val isValidation: Boolean,
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

internal fun tearleadsSha256Hex(value: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
    val sb = StringBuilder(digest.size * 2)
    for (b in digest) {
        sb.append(String.format("%02x", b.toInt() and 0xff))
    }
    return sb.toString()
}

internal fun tearleadsEnsurePrivateDirectory(dir: File) {
    val path = dir.toPath()
    Files.createDirectories(path)
    try {
        Files.setPosixFilePermissions(path, PosixFilePermissions.fromString("rwx------"))
    } catch (_: UnsupportedOperationException) {
        // Non-POSIX filesystem fallback.
    }
}

internal fun tearleadsDirectoryHasFiles(dir: File): Boolean {
    val path = dir.toPath()
    if (!Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS)) return false
    return try {
        Files.list(path).use { stream -> stream.findAny().isPresent }
    } catch (_: IOException) {
        false
    }
}

internal fun tearleadsDeleteDirectoryRecursively(dir: File) {
    val rootPath = dir.toPath()
    if (!Files.exists(rootPath, LinkOption.NOFOLLOW_LINKS)) return
    try {
        // Files.walkFileTree never follows symlinks unless FOLLOW_LINKS is passed.
        Files.walkFileTree(
            rootPath,
            object : SimpleFileVisitor<Path>() {
                override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
                    Files.deleteIfExists(file)
                    return FileVisitResult.CONTINUE
                }

                override fun postVisitDirectory(subDir: Path, exc: IOException?): FileVisitResult {
                    if (exc != null) throw exc
                    Files.deleteIfExists(subDir)
                    return FileVisitResult.CONTINUE
                }
            },
        )
    } catch (error: Throwable) {
        throw TearleadsEngineStorageException(
            false,
            "Failed to delete native storage path ${dir.name}: ${error.message ?: error}",
            error,
        )
    }
}

internal fun extractNativeErrorMessage(raw: String?, fallback: String): String {
    if (raw.isNullOrEmpty()) return fallback
    return try {
        val obj = JSONObject(raw)
        val message = obj.optString("message", "")
        if (message.isNotEmpty()) message else raw
    } catch (_: Exception) {
        raw
    }
}

private const val SQLITE_KEY_BYTES = 32
private val HEX_KEY_REGEX = Regex("^[0-9a-fA-F]{64}$")

/**
 * Decodes a canonical 32-byte base64 (local keyring `sqliteKey`) or 64-char
 * hex key for `openPersistent`. Non-canonical passphrases are rejected rather
 * than silently weakened with an unsalted hash.
 */
internal fun deriveNativeSqliteKey(rawKey: String): ByteArray {
    try {
        val decoded = Base64.getDecoder().decode(rawKey)
        if (decoded.size == SQLITE_KEY_BYTES && Base64.getEncoder().encodeToString(decoded) == rawKey) {
            return decoded
        }
    } catch (_: IllegalArgumentException) {
        // Fall through to hex check.
    }
    if (HEX_KEY_REGEX.matches(rawKey)) {
        val out = ByteArray(SQLITE_KEY_BYTES)
        for (i in 0 until SQLITE_KEY_BYTES) {
            val hi = Character.digit(rawKey[i * 2], 16)
            val lo = Character.digit(rawKey[i * 2 + 1], 16)
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }
    throw TearleadsEngineStorageException(
        true,
        "Persistent native SQLite key must be a 32-byte base64 or 64-character hex key.",
    )
}
