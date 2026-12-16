import Foundation

let installBlobKeyProtoMethod = "tearleads.engine.v1.EngineSystemService/InstallBlobKey"

private func appendProtoVarint(_ value: UInt64, to out: inout [UInt8]) {
    var remaining = value
    while (remaining & ~0x7F) != 0 {
        out.append(UInt8((remaining & 0x7F) | 0x80))
        remaining >>= 7
    }
    out.append(UInt8(remaining & 0x7F))
}

func appendProtoBytesField(fieldNumber: UInt64, bytes: [UInt8], to out: inout [UInt8]) {
    guard !bytes.isEmpty else { return }
    appendProtoVarint((fieldNumber << 3) | 2, to: &out)
    appendProtoVarint(UInt64(bytes.count), to: &out)
    out.append(contentsOf: bytes)
}

func encodeProtoRpcRequest(method: String, payload: [UInt8]) -> [UInt8] {
    var out: [UInt8] = []
    out.reserveCapacity(method.utf8.count + payload.count + 16)
    appendProtoBytesField(fieldNumber: 1, bytes: Array(method.utf8), to: &out)
    appendProtoBytesField(fieldNumber: 2, bytes: payload, to: &out)
    return out
}

func encodeInstallBlobKeyRpcRequest(blobKeyBytes: [UInt8], blobNamespace: String) -> [UInt8] {
    var payload: [UInt8] = []
    payload.reserveCapacity(blobKeyBytes.count + blobNamespace.utf8.count + 12)
    appendProtoBytesField(fieldNumber: 1, bytes: blobKeyBytes, to: &payload)
    appendProtoBytesField(fieldNumber: 2, bytes: Array(blobNamespace.utf8), to: &payload)
    defer {
        for index in payload.indices {
            payload[index] = 0
        }
    }
    return encodeProtoRpcRequest(method: installBlobKeyProtoMethod, payload: payload)
}

struct ProtoWireCursor {
    private let bytes: [UInt8]
    private var pos: Int = 0

    init(_ data: Data) {
        self.bytes = Array(data)
    }

    init(_ bytes: [UInt8]) {
        self.bytes = bytes
    }

    var hasMore: Bool { pos < bytes.count }

    mutating func readVarint() throws -> UInt64 {
        var result: UInt64 = 0
        var shift: UInt64 = 0
        while shift < 64 {
            guard pos < bytes.count else {
                throw TearleadsEngineStorageError.io("Truncated protobuf varint.")
            }
            let byte = bytes[pos]
            pos += 1
            result |= UInt64(byte & 0x7F) << shift
            if (byte & 0x80) == 0 {
                return result
            }
            shift += 7
        }
        throw TearleadsEngineStorageError.io("Malformed protobuf varint.")
    }

    mutating func readLengthDelimited() throws -> [UInt8] {
        let len64 = try readVarint()
        guard let len = Int(exactly: len64), len >= 0, len <= bytes.count - pos else {
            throw TearleadsEngineStorageError.io("Truncated protobuf length-delimited field.")
        }
        let slice = Array(bytes[pos..<(pos + len)])
        pos += len
        return slice
    }

    mutating func skipField(wireType: UInt64) throws {
        switch wireType {
        case 0:
            _ = try readVarint()
        case 1:
            guard bytes.count - pos >= 8 else {
                throw TearleadsEngineStorageError.io("Truncated protobuf fixed64 field.")
            }
            pos += 8
        case 2:
            let len64 = try readVarint()
            guard let len = Int(exactly: len64), len >= 0, len <= bytes.count - pos else {
                throw TearleadsEngineStorageError.io("Truncated protobuf bytes field.")
            }
            pos += len
        case 5:
            guard bytes.count - pos >= 4 else {
                throw TearleadsEngineStorageError.io("Truncated protobuf fixed32 field.")
            }
            pos += 4
        default:
            throw TearleadsEngineStorageError.io("Unsupported protobuf wire type: \(wireType)")
        }
    }
}

private func decodeErrorResponseMessage(_ errorBytes: [UInt8]) throws -> String? {
    var cursor = ProtoWireCursor(errorBytes)
    var message: String?
    while cursor.hasMore {
        let tag = try cursor.readVarint()
        let fieldNumber = tag >> 3
        let wireType = tag & 0x07
        if fieldNumber == 2 && wireType == 2 {
            let msgBytes = try cursor.readLengthDelimited()
            if let decoded = String(bytes: msgBytes, encoding: .utf8), !decoded.isEmpty {
                message = decoded
            }
        } else {
            try cursor.skipField(wireType: wireType)
        }
    }
    return message
}

func unwrapProtoRpcResponsePayload(_ responseData: Data, fallbackError: String) throws -> [UInt8] {
    var cursor = ProtoWireCursor(responseData)
    var payload: [UInt8]?
    var errorBytes: [UInt8]?
    while cursor.hasMore {
        let tag = try cursor.readVarint()
        let fieldNumber = tag >> 3
        let wireType = tag & 0x07
        if fieldNumber == 1 && wireType == 2 {
            payload = try cursor.readLengthDelimited()
        } else if fieldNumber == 2 && wireType == 2 {
            errorBytes = try cursor.readLengthDelimited()
        } else {
            try cursor.skipField(wireType: wireType)
        }
    }
    if let errorBytes {
        let message = (try? decodeErrorResponseMessage(errorBytes)) ?? fallbackError
        throw TearleadsEngineStorageError.io(message)
    }
    guard let payload else {
        throw TearleadsEngineStorageError.io(fallbackError)
    }
    return payload
}

func decodeProtoRpcMethod(_ requestData: Data) -> String? {
    var cursor = ProtoWireCursor(requestData)
    while cursor.hasMore {
        guard let tag = try? cursor.readVarint() else { return nil }
        let fieldNumber = tag >> 3
        let wireType = tag & 0x07
        if fieldNumber == 1 && wireType == 2 {
            guard let bytes = try? cursor.readLengthDelimited() else { return nil }
            return String(bytes: bytes, encoding: .utf8)
        }
        guard (try? cursor.skipField(wireType: wireType)) != nil else { return nil }
    }
    return nil
}

func assertInstallBlobKeyRpcResponse(_ responseData: Data) throws {
    let payload = try unwrapProtoRpcResponsePayload(
        responseData,
        fallbackError: "Failed to install native engine blob key."
    )
    var cursor = ProtoWireCursor(payload)
    var installed = false
    while cursor.hasMore {
        let tag = try cursor.readVarint()
        let fieldNumber = tag >> 3
        let wireType = tag & 0x07
        if fieldNumber == 1 && wireType == 0 {
            installed = (try cursor.readVarint()) != 0
        } else {
            try cursor.skipField(wireType: wireType)
        }
    }
    if !installed {
        throw TearleadsEngineStorageError.io("Failed to install native engine blob key.")
    }
}
