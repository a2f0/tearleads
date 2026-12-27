package com.tearleads.app

import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.PosixFilePermissions
import java.util.UUID

/**
 * Crash-safe, symlink-refusing private file I/O helpers shared by
 * `TearleadsNativeManifestStore` and `BackgroundSyncStore`.
 *
 * Enforces `0700`/`0600` POSIX permissions, `LinkOption.NOFOLLOW_LINKS`,
 * `FileChannel.force(true)` + atomic rename + parent directory `fsync`.
 */
internal object TearleadsPrivateFileIO {
    private val FILE_PERMISSIONS = PosixFilePermissions.fromString("rw-------")
    private val DIR_PERMISSIONS = PosixFilePermissions.fromString("rwx------")

    fun directoryExistsAndIsReal(dir: File, label: String): Boolean {
        val dirPath = dir.toPath()
        if (!Files.exists(dirPath, LinkOption.NOFOLLOW_LINKS)) {
            return false
        }
        if (Files.isSymbolicLink(dirPath) ||
            !Files.isDirectory(dirPath, LinkOption.NOFOLLOW_LINKS)
        ) {
            throw TearleadsEngineStorageException(
                false,
                "$label directory path is not a real directory.",
            )
        }
        return true
    }

    fun ensureDirectory(dir: File, label: String) {
        if (!directoryExistsAndIsReal(dir, label)) {
            tearleadsEnsurePrivateDirectory(dir)
            if (!directoryExistsAndIsReal(dir, label)) {
                throw TearleadsEngineStorageException(
                    false,
                    "$label directory could not be verified after creation.",
                )
            }
        } else {
            try {
                Files.setPosixFilePermissions(dir.toPath(), DIR_PERMISSIONS)
            } catch (_: UnsupportedOperationException) {
                // Non-POSIX filesystem fallback.
            }
        }
    }

    fun readRegularFileNoFollow(
        targetPath: Path,
        inDir: File,
        maxBytes: Int,
        label: String,
    ): ByteArray? {
        if (!directoryExistsAndIsReal(inDir, label)) {
            return null
        }
        if (!Files.exists(targetPath, LinkOption.NOFOLLOW_LINKS)) {
            return null
        }
        if (Files.isSymbolicLink(targetPath) ||
            !Files.isRegularFile(targetPath, LinkOption.NOFOLLOW_LINKS)
        ) {
            throw TearleadsEngineStorageException(
                false,
                "Refusing to read non-regular $label path.",
            )
        }
        val bytes = try {
            val reportedSize = Files.size(targetPath)
            if (reportedSize <= 0L || reportedSize > maxBytes.toLong()) {
                throw TearleadsEngineStorageException(
                    false,
                    "Stored $label has an invalid size.",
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
                    if (out.size() + n > maxBytes) {
                        throw TearleadsEngineStorageException(
                            false,
                            "Stored $label exceeds $maxBytes bytes.",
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
                "Failed to read $label: ${error.message ?: error}",
                error,
            )
        }
        if (bytes.isEmpty()) {
            throw TearleadsEngineStorageException(false, "Stored $label is empty.")
        }
        return bytes
    }

    fun writeAtomicallyNoFollow(
        payload: ByteArray,
        toPath: Path,
        inDir: File,
        tmpPrefix: String,
        requireAbsent: Boolean,
        label: String,
    ) {
        ensureDirectory(inDir, label)
        val tmpPath = inDir.toPath().resolve(".$tmpPrefix.${UUID.randomUUID()}.tmp")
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

            if (Files.exists(toPath, LinkOption.NOFOLLOW_LINKS)) {
                if (requireAbsent) {
                    throw TearleadsEngineStorageException(false, "$label already exists.")
                }
                if (Files.isSymbolicLink(toPath) ||
                    !Files.isRegularFile(toPath, LinkOption.NOFOLLOW_LINKS)
                ) {
                    throw TearleadsEngineStorageException(
                        false,
                        "Refusing to overwrite non-regular $label path.",
                    )
                }
            }

            try {
                Files.move(
                    tmpPath,
                    toPath,
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(tmpPath, toPath, StandardCopyOption.REPLACE_EXISTING)
            }
            moved = true
            applyFilePermissionsBestEffort(toPath)
            fsyncDirectoryBestEffort(inDir.toPath())
        } catch (error: TearleadsEngineStorageException) {
            throw error
        } catch (error: Throwable) {
            throw TearleadsEngineStorageException(
                false,
                "Failed to write $label: ${error.message ?: error}",
                error,
            )
        } finally {
            if (!moved) {
                runCatching { Files.deleteIfExists(tmpPath) }
            }
        }
    }

    fun deleteRegularFileNoFollow(targetPath: Path, inDir: File, label: String) {
        if (!directoryExistsAndIsReal(inDir, label)) {
            return
        }
        if (!Files.exists(targetPath, LinkOption.NOFOLLOW_LINKS)) {
            return
        }
        if (Files.isSymbolicLink(targetPath) ||
            !Files.isRegularFile(targetPath, LinkOption.NOFOLLOW_LINKS)
        ) {
            throw TearleadsEngineStorageException(
                false,
                "Refusing to delete non-regular $label path.",
            )
        }
        try {
            Files.deleteIfExists(targetPath)
        } catch (error: Throwable) {
            throw TearleadsEngineStorageException(
                false,
                "Failed to delete $label: ${error.message ?: error}",
                error,
            )
        }
        fsyncDirectoryBestEffort(inDir.toPath())
    }

    fun wipeDirectoryOrSymlink(dir: File, label: String) {
        val dirPath = dir.toPath()
        if (!Files.exists(dirPath, LinkOption.NOFOLLOW_LINKS)) {
            return
        }
        if (Files.isSymbolicLink(dirPath)) {
            try {
                Files.deleteIfExists(dirPath)
            } catch (error: Throwable) {
                throw TearleadsEngineStorageException(
                    false,
                    "Failed to unlink $label symlink: ${error.message ?: error}",
                    error,
                )
            }
            return
        }
        tearleadsDeleteDirectoryRecursively(dir)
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
}
