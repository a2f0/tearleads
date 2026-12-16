import Foundation
import XCTest
@testable import TearleadsEngineState

final class TearleadsEngineProtoWireTests: XCTestCase {
    private func decodeProtoRpcMethod(_ requestData: Data) -> String? {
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

    func testProtoWireEncodesInstallBlobKeyExactBytesAndRejectsMalformedResponses() throws {
        let key = [UInt8](repeating: 0x11, count: 32)
        let encoded = encodeInstallBlobKeyRpcRequest(blobKeyBytes: key, blobNamespace: "ns")
        let methodBytes = Array(installBlobKeyProtoMethod.utf8)
        let expectedPayload: [UInt8] = [0x0A, 32] + key + [0x12, 2, 0x6E, 0x73]
        let expected: [UInt8] = [0x0A, UInt8(methodBytes.count)]
            + methodBytes
            + [0x12, UInt8(expectedPayload.count)]
            + expectedPayload
        XCTAssertEqual(encoded, expected)
        XCTAssertEqual(decodeProtoRpcMethod(Data(encoded)), installBlobKeyProtoMethod)

        // Multi-byte varint payload length (>= 128 bytes).
        let longNs = String(repeating: "a", count: 160)
        let longEncoded = encodeInstallBlobKeyRpcRequest(blobKeyBytes: key, blobNamespace: longNs)
        XCTAssertEqual(decodeProtoRpcMethod(Data(longEncoded)), installBlobKeyProtoMethod)
        let payloadLenOffset = 2 + methodBytes.count + 1
        XCTAssertEqual(longEncoded[payloadLenOffset], 0xC5)
        XCTAssertEqual(longEncoded[payloadLenOffset + 1], 0x01)

        // Multi-byte UTF-8 namespace (240 UTF-8 bytes from 60 4-byte emoji code points).
        let unicodeNs = String(repeating: "\u{1F512}", count: 60)
        let unicodeEncoded = encodeInstallBlobKeyRpcRequest(blobKeyBytes: key, blobNamespace: unicodeNs)
        XCTAssertEqual(decodeProtoRpcMethod(Data(unicodeEncoded)), installBlobKeyProtoMethod)
        XCTAssertEqual(unicodeEncoded[payloadLenOffset], 0x95)
        XCTAssertEqual(unicodeEncoded[payloadLenOffset + 1], 0x02)

        // Valid installed=true passes; empty, installed=false, truncated, bad wire type, and ErrorResponse throw.
        XCTAssertNoThrow(try assertInstallBlobKeyRpcResponse(Data([0x0A, 0x02, 0x08, 0x01])))
        XCTAssertThrowsError(try assertInstallBlobKeyRpcResponse(Data()))
        XCTAssertThrowsError(try assertInstallBlobKeyRpcResponse(Data([0x0A, 0x02, 0x08, 0x00])))
        XCTAssertThrowsError(try assertInstallBlobKeyRpcResponse(Data([0x0A, 0x10, 0x08])))
        XCTAssertThrowsError(try assertInstallBlobKeyRpcResponse(Data([0x80])))
        XCTAssertThrowsError(try assertInstallBlobKeyRpcResponse(Data([0x0B])))

        let errMsg = Array("bad key".utf8)
        let errBody: [UInt8] = [0x08, 0x02, 0x12, UInt8(errMsg.count)] + errMsg
        let errResp = Data([0x12, UInt8(errBody.count)] + errBody)
        XCTAssertThrowsError(try assertInstallBlobKeyRpcResponse(errResp)) { error in
            XCTAssertEqual(error.localizedDescription, "bad key")
        }
    }
}
