import Darwin
import Foundation
import XCTest
@testable import TearleadsEngineState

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

private final class StubEngineBackend: TearleadsEngineBackend {
    var nextHandle: UInt64 = 1
    var openedMemoryHandles: [UInt64] = []
    var openedPersistent: [(handle: UInt64, dbFile: String, blobDir: String)] = []
    var closedHandles: [UInt64] = []
    var calledRequests: [(handle: UInt64, request: Data)] = []
    var failInstallBlobKey = false

    func openMemory() throws -> UInt64 {
        let handle = nextHandle
        nextHandle += 1
        openedMemoryHandles.append(handle)
        return handle
    }

    func openPersistent(databaseFile: String, key: [UInt8], blobDirectory: String) throws -> UInt64 {
        var isDir: ObjCBool = false
        XCTAssertTrue(FileManager.default.fileExists(atPath: blobDirectory, isDirectory: &isDir))
        XCTAssertTrue(isDir.boolValue)
        let handle = nextHandle
        nextHandle += 1
        openedPersistent.append((handle, databaseFile, blobDirectory))
        try Data("encrypted-engine-db".utf8).write(to: URL(fileURLWithPath: databaseFile))
        try Data("ciphertext".utf8).write(
            to: URL(fileURLWithPath: blobDirectory).appendingPathComponent("blob-marker")
        )
        return handle
    }

    func callProto(handle: UInt64, requestBytes: Data) throws -> Data {
        calledRequests.append((handle, requestBytes))
        let method = decodeProtoRpcMethod(requestBytes)
        if method == installBlobKeyProtoMethod {
            if failInstallBlobKey {
                var errBytes: [UInt8] = [0x08, 0x02]
                appendProtoBytesField(
                    fieldNumber: 2,
                    bytes: Array("blob key rejected".utf8),
                    to: &errBytes
                )
                var resp: [UInt8] = []
                appendProtoBytesField(fieldNumber: 2, bytes: errBytes, to: &resp)
                return Data(resp)
            }
            var resp: [UInt8] = []
            appendProtoBytesField(fieldNumber: 1, bytes: [0x08, 0x01], to: &resp)
            return Data(resp)
        }
        var resp: [UInt8] = []
        appendProtoBytesField(fieldNumber: 1, bytes: Array("proto-stub".utf8), to: &resp)
        return Data(resp)
    }

    func close(handle: UInt64) {
        closedHandles.append(handle)
    }
}

final class TearleadsNativeEngineTests: XCTestCase {
    private var tempRoot: URL!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("tearleads-native-engine-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let tempRoot {
            try? FileManager.default.removeItem(at: tempRoot)
        }
    }

    private func parseResponse(_ json: String) throws -> [String: Any] {
        let data = try XCTUnwrap(json.data(using: .utf8))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testDeriveNativeSqliteKeyRequiresCanonical32ByteBase64Or64Hex() throws {
        let rawBytes = [UInt8](0..<32)
        let base64Key = Data(rawBytes).base64EncodedString()
        XCTAssertEqual(try deriveNativeSqliteKey(base64Key), rawBytes)

        let hexKey = rawBytes.map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(try deriveNativeSqliteKey(hexKey), rawBytes)

        XCTAssertThrowsError(try deriveNativeSqliteKey("weak-passphrase"))
        XCTAssertThrowsError(try deriveNativeSqliteKey(" \(base64Key) "))
        XCTAssertThrowsError(try deriveNativeSqliteKey(String(repeating: "a", count: 63)))
    }

    func testEngineManagerHandlesOpenCallReloadDeleteAndWipe() throws {
        let engineDir = tempRoot.appendingPathComponent("engine", isDirectory: true)
        let backend = StubEngineBackend()
        var siblingWiped = false
        let manager = TearleadsNativeEngineManager(
            engineDir: engineDir,
            backend: backend,
            onWipeSiblingStorage: { siblingWiped = true }
        )
        let dbKey = Data([UInt8](repeating: 0xAB, count: 32)).base64EncodedString()
        let blobKey = Data([UInt8](repeating: 0xCD, count: 32)).base64EncodedString()

        let ping = try parseResponse(manager.handleRequest(connectionId: "e1", method: "ping", paramsJson: nil))
        XCTAssertEqual(ping["ok"] as? Bool, true)
        XCTAssertEqual(ping["message"] as? String, "pong")

        let openParams = "{\"dbName\":\"vault-ios\",\"cipher\":\"chacha20\",\"key\":\"\(dbKey)\",\"persistence\":\"opfs-sahpool\",\"blobKeyBase64\":\"\(blobKey)\",\"blobNamespace\":\"scope-ios\"}"
        let openRes = try parseResponse(
            manager.handleRequest(connectionId: "e1", method: "open", paramsJson: openParams)
        )
        XCTAssertEqual(openRes["ok"] as? Bool, true)
        XCTAssertEqual(backend.openedPersistent.count, 1)
        let dbFile = backend.openedPersistent[0].dbFile
        let blobDir = backend.openedPersistent[0].blobDir
        XCTAssertTrue(FileManager.default.fileExists(atPath: dbFile))
        XCTAssertTrue(FileManager.default.fileExists(atPath: blobDir))
        XCTAssertTrue(backend.calledRequests.contains {
            decodeProtoRpcMethod($0.request) == installBlobKeyProtoMethod
        })

        let protoReq = encodeProtoRpcRequest(
            method: "tearleads.engine.v1.EngineSystemService/GetVersion",
            payload: []
        )
        let callRes = try parseResponse(
            manager.handleRequest(
                connectionId: "e1",
                method: "callProto",
                paramsJson: "{\"requestBase64\":\"\(Data(protoReq).base64EncodedString())\"}"
            )
        )
        XCTAssertEqual(callRes["ok"] as? Bool, true)
        let respB64 = try XCTUnwrap(callRes["responseBase64"] as? String)
        let respData = try XCTUnwrap(Data(base64Encoded: respB64))
        let payload = try unwrapProtoRpcResponsePayload(respData, fallbackError: "stub call failed")
        XCTAssertEqual(String(bytes: payload, encoding: .utf8), "proto-stub")

        // Reload on a new connection ID evicts stale handle cleanly.
        let reloadRes = try parseResponse(
            manager.handleRequest(connectionId: "e2", method: "open", paramsJson: openParams)
        )
        XCTAssertEqual(reloadRes["ok"] as? Bool, true)
        XCTAssertEqual(backend.closedHandles, [1])

        // Close followed by delete removes both DB file and blob directory.
        _ = manager.handleRequest(connectionId: "e2", method: "close", paramsJson: nil)
        let delRes = try parseResponse(
            manager.handleRequest(connectionId: "e2", method: "delete", paramsJson: nil)
        )
        XCTAssertEqual(delRes["ok"] as? Bool, true)
        XCTAssertFalse(FileManager.default.fileExists(atPath: dbFile))
        XCTAssertFalse(FileManager.default.fileExists(atPath: blobDir))

        // Wipe refuses while open, succeeds after close.
        _ = manager.handleRequest(connectionId: "e3", method: "open", paramsJson: openParams)
        let denied = try parseResponse(
            manager.handleRequest(connectionId: "e3", method: "wipeStorage", paramsJson: nil)
        )
        XCTAssertEqual(denied["ok"] as? Bool, false)
        XCTAssertFalse(siblingWiped)

        _ = manager.handleRequest(connectionId: "e3", method: "close", paramsJson: nil)
        let wiped = try parseResponse(
            manager.handleRequest(connectionId: "e3", method: "wipeStorage", paramsJson: nil)
        )
        XCTAssertEqual(wiped["ok"] as? Bool, true)
        XCTAssertTrue(siblingWiped)
        XCTAssertFalse(FileManager.default.fileExists(atPath: engineDir.path))
    }

    func testEngineManagerClosesHandleOnInstallBlobKeyFailureAndCapsMemoryHandles() throws {
        let engineDir = tempRoot.appendingPathComponent("engine-fail", isDirectory: true)
        let backend = StubEngineBackend()
        let manager = TearleadsNativeEngineManager(engineDir: engineDir, backend: backend)

        backend.failInstallBlobKey = true
        let failMem = try parseResponse(
            manager.handleRequest(
                connectionId: "m-fail",
                method: "open",
                paramsJson: "{\"dbName\":\"m\",\"cipher\":\"chacha20\",\"key\":\"\",\"persistence\":\"memory\"}"
            )
        )
        XCTAssertEqual(failMem["ok"] as? Bool, false)
        XCTAssertEqual(backend.closedHandles, [1])

        backend.failInstallBlobKey = false
        for i in 1...16 {
            let res = try parseResponse(
                manager.handleRequest(
                    connectionId: "mem-\(i)",
                    method: "open",
                    paramsJson: "{\"dbName\":\"m\(i)\",\"cipher\":\"chacha20\",\"key\":\"\",\"persistence\":\"memory\"}"
                )
            )
            XCTAssertEqual(res["ok"] as? Bool, true)
        }
        let overflow = try parseResponse(
            manager.handleRequest(
                connectionId: "mem-17",
                method: "open",
                paramsJson: "{\"dbName\":\"m17\",\"cipher\":\"chacha20\",\"key\":\"\",\"persistence\":\"memory\"}"
            )
        )
        XCTAssertEqual(overflow["ok"] as? Bool, false)
    }

    func testDeletesUnopenedPersistentDatabaseByDbNameWithoutKeyAndRefusesWhileOpen() throws {
        let engineDir = tempRoot.appendingPathComponent("engine-unopened-delete", isDirectory: true)
        let backend = StubEngineBackend()
        let manager = TearleadsNativeEngineManager(engineDir: engineDir, backend: backend)
        let keyBase64 = Data([UInt8](repeating: 0x22, count: 32)).base64EncodedString()
        let blobKeyBase64 = Data([UInt8](repeating: 0x33, count: 32)).base64EncodedString()

        func openVault(_ connId: String, _ name: String) throws {
            let params = "{\"dbName\":\"\(name)\",\"cipher\":\"chacha20\",\"key\":\"\(keyBase64)\",\"persistence\":\"opfs-sahpool\",\"blobKeyBase64\":\"\(blobKeyBase64)\",\"blobNamespace\":\"ns-\(name)\"}"
            let res = try parseResponse(manager.handleRequest(connectionId: connId, method: "open", paramsJson: params))
            XCTAssertEqual(res["ok"] as? Bool, true)
        }

        try openVault("c-active", "active-ios")
        try openVault("c-inactive", "inactive-ios")
        _ = manager.handleRequest(connectionId: "c-inactive", method: "close", paramsJson: nil)

        let inactiveHash = tearleadsSha256Hex("inactive-ios")
        let inactiveDb = engineDir.appendingPathComponent("\(inactiveHash).sqlite3")
        let inactiveBlobs = engineDir.appendingPathComponent("\(inactiveHash).blobs", isDirectory: true)
        try Data("corrupt-db".utf8).write(to: inactiveDb)
        try Data("blob".utf8).write(to: inactiveBlobs.appendingPathComponent("b1"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: inactiveDb.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: inactiveBlobs.path))

        // Keyless delete by params.dbName removes closed/corrupt vault without touching active vault.
        let delInactive = try parseResponse(
            manager.handleRequest(
                connectionId: "c-purge",
                method: "delete",
                paramsJson: "{\"dbName\":\"inactive-ios\"}"
            )
        )
        XCTAssertEqual(delInactive["ok"] as? Bool, true)
        XCTAssertFalse(FileManager.default.fileExists(atPath: inactiveDb.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: inactiveBlobs.path))

        // Deleting an actively open database by params.dbName is refused cleanly.
        let delActive = try parseResponse(
            manager.handleRequest(
                connectionId: "c-purge-active",
                method: "delete",
                paramsJson: "{\"dbName\":\"active-ios\"}"
            )
        )
        XCTAssertEqual(delActive["ok"] as? Bool, false)

        // Empty dbName is rejected.
        let delEmpty = try parseResponse(
            manager.handleRequest(
                connectionId: "c-purge-empty",
                method: "delete",
                paramsJson: "{\"dbName\":\"\"}"
            )
        )
        XCTAssertEqual(delEmpty["ok"] as? Bool, false)
    }

    func testDynamicEngineBackendWorksAgainstRealNativeLibraryWhenPresent() throws {
        let sourceUrl = URL(fileURLWithPath: #filePath)
        let packagesDir = sourceUrl
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let dylibUrl = packagesDir.appendingPathComponent("core/pkg/native/libtearleads_native.dylib")
        guard FileManager.default.fileExists(atPath: dylibUrl.path) else {
            throw XCTSkip("libtearleads_native.dylib not built; run bun run --cwd packages/core build:native")
        }
        guard let dlHandle = dlopen(dylibUrl.path, RTLD_NOW | RTLD_LOCAL) else {
            XCTFail("Failed to dlopen \(dylibUrl.path)")
            return
        }
        defer { dlclose(dlHandle) }

        let backend = try XCTUnwrap(TearleadsNativeDynamicEngineBackend.resolve(libraryHandle: dlHandle))
        let engineDir = tempRoot.appendingPathComponent("real-native-engine", isDirectory: true)
        let manager = TearleadsNativeEngineManager(engineDir: engineDir, backend: backend)
        let dbKey = Data([UInt8](repeating: 0x42, count: 32)).base64EncodedString()
        let wrongKey = Data([UInt8](repeating: 0x99, count: 32)).base64EncodedString()
        let blobKey = Data([UInt8](repeating: 0x55, count: 32)).base64EncodedString()

        let openParams = "{\"dbName\":\"ios-real-vault\",\"cipher\":\"chacha20\",\"key\":\"\(dbKey)\",\"persistence\":\"opfs-sahpool\",\"blobKeyBase64\":\"\(blobKey)\",\"blobNamespace\":\"ios-scope\"}"
        let open1 = try parseResponse(manager.handleRequest(connectionId: "r1", method: "open", paramsJson: openParams))
        XCTAssertEqual(open1["ok"] as? Bool, true)

        func invokeProto(_ connId: String, _ method: String, _ payload: [UInt8] = []) throws -> [UInt8] {
            let rpcBytes = encodeProtoRpcRequest(method: method, payload: payload)
            let outerData = try JSONSerialization.data(
                withJSONObject: ["requestBase64": Data(rpcBytes).base64EncodedString()]
            )
            let outerJson = try XCTUnwrap(String(data: outerData, encoding: .utf8))
            let rpcRes = try parseResponse(
                manager.handleRequest(connectionId: connId, method: "callProto", paramsJson: outerJson)
            )
            XCTAssertEqual(rpcRes["ok"] as? Bool, true)
            let respB64 = try XCTUnwrap(rpcRes["responseBase64"] as? String)
            let respData = try XCTUnwrap(Data(base64Encoded: respB64))
            return try unwrapProtoRpcResponsePayload(respData, fallbackError: "proto call \(method) failed")
        }

        _ = try invokeProto("r1", "tearleads.engine.v1.EngineSystemService/MigrateSchema")

        var upsertPayload: [UInt8] = []
        appendProtoBytesField(fieldNumber: 1, bytes: Array("c-ios".utf8), to: &upsertPayload)
        appendProtoBytesField(fieldNumber: 2, bytes: Array("org-ios".utf8), to: &upsertPayload)
        appendProtoBytesField(fieldNumber: 5, bytes: Array("iOS Vault".utf8), to: &upsertPayload)
        _ = try invokeProto("r1", "tearleads.engine.v1.EngineContainerService/UpsertContainer", upsertPayload)

        let blobBytes = Array("ios-encrypted-blob".utf8)
        var writeBlobPayload: [UInt8] = []
        appendProtoBytesField(fieldNumber: 1, bytes: Array("ios/1".utf8), to: &writeBlobPayload)
        appendProtoBytesField(fieldNumber: 2, bytes: blobBytes, to: &writeBlobPayload)
        _ = try invokeProto("r1", "tearleads.engine.v1.EngineBlobService/WriteBlob", writeBlobPayload)

        // ExplorerSliceParams { container_id = "c-ios" } wrapped in GetSliceSnapshotRequest.explorer (field 2)
        var explorerParams: [UInt8] = []
        appendProtoBytesField(fieldNumber: 2, bytes: Array("c-ios".utf8), to: &explorerParams)
        var snapReq: [UInt8] = []
        appendProtoBytesField(fieldNumber: 2, bytes: explorerParams, to: &snapReq)
        let snapPayload = try invokeProto("r1", "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot", snapReq)
        XCTAssertFalse(snapPayload.isEmpty)

        _ = manager.handleRequest(connectionId: "r1", method: "close", paramsJson: nil)

        // Wrong ChaCha20 key must be rejected by real SQLite3MultipleCiphers.
        let wrongParams = "{\"dbName\":\"ios-real-vault\",\"cipher\":\"chacha20\",\"key\":\"\(wrongKey)\",\"persistence\":\"opfs-sahpool\",\"blobKeyBase64\":\"\(blobKey)\",\"blobNamespace\":\"ios-scope\"}"
        let wrongOpen = try parseResponse(manager.handleRequest(connectionId: "r2", method: "open", paramsJson: wrongParams))
        XCTAssertEqual(wrongOpen["ok"] as? Bool, false)

        // Correct key reopens and reads back encrypted disk blob cleanly.
        let reopen = try parseResponse(manager.handleRequest(connectionId: "r3", method: "open", paramsJson: openParams))
        XCTAssertEqual(reopen["ok"] as? Bool, true)
        var readBlobReq: [UInt8] = []
        appendProtoBytesField(fieldNumber: 1, bytes: Array("ios/1".utf8), to: &readBlobReq)
        let readBlobPayload = try invokeProto("r3", "tearleads.engine.v1.EngineBlobService/ReadBlob", readBlobReq)
        var readCursor = ProtoWireCursor(readBlobPayload)
        var readData: [UInt8]?
        while readCursor.hasMore {
            let tag = try readCursor.readVarint()
            if (tag >> 3) == 2 && (tag & 0x07) == 2 {
                readData = try readCursor.readLengthDelimited()
            } else {
                try readCursor.skipField(wireType: tag & 0x07)
            }
        }
        XCTAssertEqual(readData, blobBytes)

        let delRes = try parseResponse(manager.handleRequest(connectionId: "r3", method: "delete", paramsJson: nil))
        XCTAssertEqual(delRes["ok"] as? Bool, true)
    }
}
