package com.tearleads.app

import java.io.ByteArrayOutputStream

internal const val INSTALL_BLOB_KEY_PROTO_METHOD =
    "tearleads.engine.v1.EngineSystemService/InstallBlobKey"

private class ZeroizingByteArrayOutputStream(initialCapacity: Int) :
    ByteArrayOutputStream(initialCapacity) {
    fun zeroize() {
        buf.fill(0)
        count = 0
    }
}

private fun writeVarint(out: ByteArrayOutputStream, value: Long) {
    var remaining = value
    while ((remaining and 0x7FL.inv()) != 0L) {
        out.write(((remaining.toInt() and 0x7F) or 0x80))
        remaining = remaining ushr 7
    }
    out.write(remaining.toInt() and 0x7F)
}

internal fun writeProtoBytesField(out: ByteArrayOutputStream, fieldNumber: Int, data: ByteArray) {
    if (data.isEmpty()) return
    writeVarint(out, ((fieldNumber shl 3) or 2).toLong())
    writeVarint(out, data.size.toLong())
    out.write(data)
}

internal fun encodeProtoRpcRequest(method: String, payload: ByteArray): ByteArray {
    val out = ZeroizingByteArrayOutputStream(method.length + payload.size + 16)
    return try {
        writeProtoBytesField(out, 1, method.toByteArray(Charsets.UTF_8))
        writeProtoBytesField(out, 2, payload)
        out.toByteArray()
    } finally {
        out.zeroize()
    }
}

internal fun encodeInstallBlobKeyRpcRequest(
    blobKeyBytes: ByteArray,
    blobNamespace: String,
): ByteArray {
    val payloadOut = ZeroizingByteArrayOutputStream(blobKeyBytes.size + blobNamespace.length + 12)
    val payload = try {
        writeProtoBytesField(payloadOut, 1, blobKeyBytes)
        writeProtoBytesField(payloadOut, 2, blobNamespace.toByteArray(Charsets.UTF_8))
        payloadOut.toByteArray()
    } finally {
        payloadOut.zeroize()
    }
    return try {
        encodeProtoRpcRequest(INSTALL_BLOB_KEY_PROTO_METHOD, payload)
    } finally {
        payload.fill(0)
    }
}

private class ProtoCursor(private val bytes: ByteArray) {
    var pos: Int = 0

    fun hasMore(): Boolean = pos < bytes.size

    fun readVarint(): Long {
        var result = 0L
        var shift = 0
        while (shift < 64) {
            if (pos >= bytes.size) {
                throw TearleadsEngineStorageException(false, "Truncated protobuf varint.")
            }
            val b = bytes[pos++].toInt() and 0xFF
            result = result or ((b and 0x7F).toLong() shl shift)
            if ((b and 0x80) == 0) return result
            shift += 7
        }
        throw TearleadsEngineStorageException(false, "Malformed protobuf varint.")
    }

    fun readLengthDelimited(): ByteArray {
        val lenLong = readVarint()
        if (lenLong < 0 || lenLong > (bytes.size - pos).toLong()) {
            throw TearleadsEngineStorageException(false, "Truncated protobuf length-delimited field.")
        }
        val len = lenLong.toInt()
        val slice = bytes.copyOfRange(pos, pos + len)
        pos += len
        return slice
    }

    fun skipField(wireType: Int) {
        when (wireType) {
            0 -> readVarint()
            1 -> {
                if (bytes.size - pos < 8) {
                    throw TearleadsEngineStorageException(false, "Truncated protobuf fixed64 field.")
                }
                pos += 8
            }
            2 -> {
                val lenLong = readVarint()
                if (lenLong < 0 || lenLong > (bytes.size - pos).toLong()) {
                    throw TearleadsEngineStorageException(false, "Truncated protobuf bytes field.")
                }
                pos += lenLong.toInt()
            }
            5 -> {
                if (bytes.size - pos < 4) {
                    throw TearleadsEngineStorageException(false, "Truncated protobuf fixed32 field.")
                }
                pos += 4
            }
            else -> throw TearleadsEngineStorageException(
                false,
                "Unsupported protobuf wire type: $wireType",
            )
        }
    }
}

private fun decodeErrorResponseMessage(errorBytes: ByteArray): String? {
    val cursor = ProtoCursor(errorBytes)
    var message: String? = null
    while (cursor.hasMore()) {
        val tag = cursor.readVarint()
        val fieldNumber = (tag ushr 3).toInt()
        val wireType = (tag and 0x07).toInt()
        if (fieldNumber == 2 && wireType == 2) {
            message = String(cursor.readLengthDelimited(), Charsets.UTF_8)
        } else {
            cursor.skipField(wireType)
        }
    }
    return message?.takeIf { it.isNotEmpty() }
}

internal fun decodeProtoRpcMethod(requestBytes: ByteArray): String? {
    val cursor = ProtoCursor(requestBytes)
    return try {
        while (cursor.hasMore()) {
            val tag = cursor.readVarint()
            val fieldNumber = (tag ushr 3).toInt()
            val wireType = (tag and 0x07).toInt()
            if (fieldNumber == 1 && wireType == 2) {
                return String(cursor.readLengthDelimited(), Charsets.UTF_8)
            }
            cursor.skipField(wireType)
        }
        null
    } catch (_: TearleadsEngineStorageException) {
        null
    }
}

internal fun assertInstallBlobKeyRpcResponse(responseBytes: ByteArray) {
    val cursor = ProtoCursor(responseBytes)
    var payload: ByteArray? = null
    var errorBytes: ByteArray? = null
    while (cursor.hasMore()) {
        val tag = cursor.readVarint()
        val fieldNumber = (tag ushr 3).toInt()
        val wireType = (tag and 0x07).toInt()
        when {
            fieldNumber == 1 && wireType == 2 -> payload = cursor.readLengthDelimited()
            fieldNumber == 2 && wireType == 2 -> errorBytes = cursor.readLengthDelimited()
            else -> cursor.skipField(wireType)
        }
    }
    if (errorBytes != null) {
        val message = decodeErrorResponseMessage(errorBytes)
            ?: "Failed to install native engine blob key."
        throw TearleadsEngineStorageException(false, message)
    }
    val okPayload = payload ?: throw TearleadsEngineStorageException(
        false,
        "Native engine InstallBlobKey returned empty RpcResponse.",
    )
    val inner = ProtoCursor(okPayload)
    var installed = false
    while (inner.hasMore()) {
        val tag = inner.readVarint()
        val fieldNumber = (tag ushr 3).toInt()
        val wireType = (tag and 0x07).toInt()
        if (fieldNumber == 1 && wireType == 0) {
            installed = inner.readVarint() != 0L
        } else {
            inner.skipField(wireType)
        }
    }
    if (!installed) {
        throw TearleadsEngineStorageException(false, "Failed to install native engine blob key.")
    }
}
