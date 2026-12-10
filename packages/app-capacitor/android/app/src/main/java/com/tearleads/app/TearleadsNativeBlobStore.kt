package com.tearleads.app

import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.PosixFilePermissions
import java.security.MessageDigest
import java.security.SecureRandom

internal class TearleadsEngineStorageException(
    val isValidation: Boolean,
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

internal data class TearleadsBlobStatResult(
    val exists: Boolean,
    val byteLength: Long,
)

internal data class TearleadsBlobReadResult(
    val totalByteLength: Long,
    val bytes: ByteArray,
)

private class ActiveBlobUpload(
    val filePath: Path,
    val tmpPath: Path,
    val channel: FileChannel,
    var lastActivityMs: Long,
    var bytesWritten: Long = 0L,
    var closed: Boolean = false,
)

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

/**
 * Atomic, SHA-256-keyed local disk blob store for Tearleads Capacitor Android.
 * Must be called from a single serialized executor thread.
 */
internal class TearleadsNativeBlobStore(
    private val blobsDir: File,
    private val maxUploadBytes: Long = DEFAULT_MAX_UPLOAD_BYTES,
    private val uploadIdleTimeoutMs: Long = DEFAULT_UPLOAD_IDLE_TIMEOUT_MS,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
) {
    private val random = SecureRandom()
    private val uploads = LinkedHashMap<String, ActiveBlobUpload>()

    companion object {
        const val MAX_ACTIVE_UPLOADS = 16
        const val MAX_READ_BYTES = 16L * 1024L * 1024L
        const val DEFAULT_MAX_UPLOAD_BYTES = 512L * 1024L * 1024L
        const val DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 5L * 60L * 1000L
    }

    fun stat(namespace: String, storageKey: String): TearleadsBlobStatResult {
        val (_, filePath) = resolveBlobLocation(namespace, storageKey)
        if (!Files.exists(filePath, LinkOption.NOFOLLOW_LINKS)) {
            return TearleadsBlobStatResult(exists = false, byteLength = 0L)
        }
        if (!Files.isRegularFile(filePath, LinkOption.NOFOLLOW_LINKS)) {
            throw TearleadsEngineStorageException(false, "Stored blob path is not a regular file.")
        }
        return TearleadsBlobStatResult(exists = true, byteLength = Files.size(filePath))
    }

    fun readRange(
        namespace: String,
        storageKey: String,
        offset: Long? = null,
        byteLength: Long? = null,
    ): TearleadsBlobReadResult? {
        val (_, filePath) = resolveBlobLocation(namespace, storageKey)
        validateOptionalRange(offset, byteLength)
        if (!Files.exists(filePath, LinkOption.NOFOLLOW_LINKS)) {
            return null
        }
        if (!Files.isRegularFile(filePath, LinkOption.NOFOLLOW_LINKS)) {
            throw TearleadsEngineStorageException(false, "Stored blob path is not a regular file.")
        }
        return try {
            FileChannel.open(filePath, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS).use { channel ->
                val totalLength = channel.size()
                val resolvedOffset = offset ?: 0L
                val resolvedLength = byteLength ?: (totalLength - resolvedOffset)
                validateOptionalRange(resolvedOffset, resolvedLength)
                if (resolvedOffset > totalLength || resolvedLength > totalLength - resolvedOffset) {
                    throw TearleadsEngineStorageException(
                        true,
                        "Blob read range exceeds stored file length.",
                    )
                }
                if (resolvedLength == 0L) {
                    return TearleadsBlobReadResult(totalLength, ByteArray(0))
                }
                val output = ByteArray(resolvedLength.toInt())
                val buffer = ByteBuffer.wrap(output)
                var position = resolvedOffset
                while (buffer.hasRemaining()) {
                    val n = channel.read(buffer, position)
                    if (n <= 0) {
                        throw TearleadsEngineStorageException(
                            false,
                            "Unexpected end of file while reading blob.",
                        )
                    }
                    position += n.toLong()
                }
                TearleadsBlobReadResult(totalLength, output)
            }
        } catch (_: NoSuchFileException) {
            null
        }
    }

    fun writeBytes(namespace: String, storageKey: String, bytes: ByteArray) {
        val uploadId = beginWrite(namespace, storageKey)
        try {
            if (bytes.isNotEmpty()) {
                appendChunk(uploadId, bytes)
            }
            commitWrite(uploadId)
        } catch (error: Throwable) {
            abortWrite(uploadId)
            throw error
        }
    }

    fun beginWrite(namespace: String, storageKey: String): String {
        reapExpiredUploads()
        if (uploads.size >= MAX_ACTIVE_UPLOADS) {
            throw TearleadsEngineStorageException(true, "Too many concurrent native blob uploads.")
        }
        val (dirPath, filePath) = resolveBlobLocation(namespace, storageKey)
        tearleadsEnsurePrivateDirectory(blobsDir)
        tearleadsEnsurePrivateDirectory(dirPath.toFile())

        val uploadId = randomUploadIdHex()
        val tmpPath = dirPath.resolve(".$uploadId.tmp")
        val channel = openExclusiveTempFile(tmpPath)
        uploads[uploadId] = ActiveBlobUpload(
            filePath = filePath,
            tmpPath = tmpPath,
            channel = channel,
            lastActivityMs = nowMs(),
        )
        return uploadId
    }

    fun appendChunk(uploadId: String, chunk: ByteArray) {
        reapExpiredUploads()
        val upload = uploads[uploadId]
        if (upload == null || upload.closed) {
            throw TearleadsEngineStorageException(true, "Unknown or closed native blob upload.")
        }
        val chunkLen = chunk.size.toLong()
        if (chunkLen > maxUploadBytes || upload.bytesWritten > maxUploadBytes - chunkLen) {
            cleanupUpload(uploadId, upload)
            throw TearleadsEngineStorageException(
                true,
                "Native blob upload exceeds maximum size ($maxUploadBytes bytes).",
            )
        }
        upload.lastActivityMs = nowMs()
        if (chunk.isEmpty()) return
        try {
            val buffer = ByteBuffer.wrap(chunk)
            while (buffer.hasRemaining()) {
                val n = upload.channel.write(buffer)
                if (n <= 0) {
                    throw IOException("Short write while writing native blob chunk.")
                }
                upload.bytesWritten += n.toLong()
            }
        } catch (error: Throwable) {
            cleanupUpload(uploadId, upload)
            throw error
        }
    }

    fun commitWrite(uploadId: String) {
        reapExpiredUploads()
        val upload = uploads[uploadId]
        if (upload == null || upload.closed) {
            throw TearleadsEngineStorageException(true, "Unknown or closed native blob upload.")
        }
        upload.closed = true
        uploads.remove(uploadId)
        try {
            upload.channel.force(true)
            upload.channel.close()
            try {
                Files.move(
                    upload.tmpPath,
                    upload.filePath,
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(
                    upload.tmpPath,
                    upload.filePath,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            }
        } catch (error: Throwable) {
            runCatching { upload.channel.close() }
            runCatching { Files.deleteIfExists(upload.tmpPath) }
            throw error
        }
    }

    fun abortWrite(uploadId: String) {
        val upload = uploads[uploadId] ?: return
        cleanupUpload(uploadId, upload)
    }

    fun deleteBytes(namespace: String, storageKey: String) {
        val (_, filePath) = resolveBlobLocation(namespace, storageKey)
        Files.deleteIfExists(filePath)
    }

    fun closeAll() {
        for (uploadId in uploads.keys.toList()) {
            val upload = uploads[uploadId] ?: continue
            cleanupUpload(uploadId, upload)
        }
    }

    fun wipeAll() {
        closeAll()
        tearleadsDeleteDirectoryRecursively(blobsDir)
    }

    private fun resolveBlobLocation(namespace: String, storageKey: String): Pair<Path, Path> {
        if (namespace.isEmpty()) {
            throw TearleadsEngineStorageException(true, "Blob namespace must be non-empty.")
        }
        if (storageKey.isEmpty()) {
            throw TearleadsEngineStorageException(true, "Blob storageKey must be non-empty.")
        }
        val dirPath = blobsDir.toPath().resolve(tearleadsSha256Hex(namespace))
        val filePath = dirPath.resolve("${tearleadsSha256Hex(storageKey)}.blob")
        return dirPath to filePath
    }

    private fun validateOptionalRange(offset: Long?, byteLength: Long?) {
        if (offset != null && offset < 0L) {
            throw TearleadsEngineStorageException(
                true,
                "Blob read range must use non-negative integers.",
            )
        }
        if (byteLength != null && byteLength < 0L) {
            throw TearleadsEngineStorageException(
                true,
                "Blob read range must use non-negative integers.",
            )
        }
        if (byteLength != null && byteLength > MAX_READ_BYTES) {
            throw TearleadsEngineStorageException(
                true,
                "Blob read range exceeds $MAX_READ_BYTES bytes; use chunked range reads.",
            )
        }
    }

    private fun openExclusiveTempFile(tmpPath: Path): FileChannel {
        val options = setOf(
            StandardOpenOption.WRITE,
            StandardOpenOption.CREATE_NEW,
            LinkOption.NOFOLLOW_LINKS,
        )
        return try {
            val attrs = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------"))
            FileChannel.open(tmpPath, options, attrs)
        } catch (_: UnsupportedOperationException) {
            FileChannel.open(tmpPath, options)
        }
    }

    private fun randomUploadIdHex(): String {
        val bytes = ByteArray(16)
        random.nextBytes(bytes)
        val sb = StringBuilder(32)
        for (b in bytes) {
            sb.append(String.format("%02x", b.toInt() and 0xff))
        }
        return sb.toString()
    }

    private fun cleanupUpload(uploadId: String, upload: ActiveBlobUpload) {
        if (upload.closed) return
        upload.closed = true
        uploads.remove(uploadId)
        runCatching { upload.channel.close() }
        runCatching { Files.deleteIfExists(upload.tmpPath) }
    }

    private fun reapExpiredUploads() {
        val cutoff = nowMs() - uploadIdleTimeoutMs
        val expired = uploads.entries.filter { it.value.lastActivityMs <= cutoff }.map { it.key }
        for (uploadId in expired) {
            val upload = uploads[uploadId] ?: continue
            cleanupUpload(uploadId, upload)
        }
    }
}
