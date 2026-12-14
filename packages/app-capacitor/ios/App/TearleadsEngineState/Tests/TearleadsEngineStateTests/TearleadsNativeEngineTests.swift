import Darwin
import Foundation
import XCTest
@testable import TearleadsEngineState

private final class StubEngineBackend: TearleadsEngineBackend {
    var nextHandle: UInt64 = 1
    var openedMemoryHandles: [UInt64] = []
    var openedPersistent: [(handle: UInt64, dbFile: String, blobDir: String)] = []
    var closedHandles: [UInt64] = []
    var calledRequests: [(handle: UInt64, request: String)] = []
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

    func call(handle: UInt64, requestJson: Data) throws -> Data {
        let raw = String(data: requestJson, encoding: .utf8) ?? ""
        calledRequests.append((handle, raw))
        if raw.contains("\"installBlobKey\"") && failInstallBlobKey {
            return Data("{\"ok\":false,\"message\":\"blob key rejected\"}".utf8)
        }
        return Data("{\"ok\":true,\"result\":{\"version\":\"stub\"}}".utf8)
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
        XCTAssertTrue(backend.calledRequests.contains { $0.request.contains("installBlobKey") })

        let callRes = try parseResponse(
            manager.handleRequest(
                connectionId: "e1",
                method: "call",
                paramsJson: "{\"requestJson\":\"{\\\"method\\\":\\\"version\\\",\\\"params\\\":{}}\"}"
            )
        )
        XCTAssertEqual(callRes["ok"] as? Bool, true)
        XCTAssertTrue((callRes["responseJson"] as? String)?.contains("\"version\":\"stub\"") == true)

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

        func invoke(_ connId: String, _ method: String, _ params: [String: Any] = [:]) throws -> [String: Any] {
            let innerData = try JSONSerialization.data(withJSONObject: ["method": method, "params": params])
            let innerJson = try XCTUnwrap(String(data: innerData, encoding: .utf8))
            let outerData = try JSONSerialization.data(withJSONObject: ["requestJson": innerJson])
            let outerJson = try XCTUnwrap(String(data: outerData, encoding: .utf8))
            let rpcRes = try parseResponse(
                manager.handleRequest(connectionId: connId, method: "call", paramsJson: outerJson)
            )
            XCTAssertEqual(rpcRes["ok"] as? Bool, true)
            let respStr = try XCTUnwrap(rpcRes["responseJson"] as? String)
            return try parseResponse(respStr)
        }

        XCTAssertEqual(try invoke("r1", "migrateSchema")["ok"] as? Bool, true)
        XCTAssertEqual(
            try invoke("r1", "upsertContainer", [
                "id": "c-ios",
                "displayName": "iOS Vault",
                "organizationId": "org-ios"
            ])["ok"] as? Bool,
            true
        )
        let blobPayload = Data("ios-encrypted-blob".utf8).base64EncodedString()
        XCTAssertEqual(
            try invoke("r1", "writeBlob", ["storageKey": "ios/1", "dataBase64": blobPayload])["ok"] as? Bool,
            true
        )

        let snapRes = try invoke("r1", "getSliceSnapshot", ["slice": "explorer", "params": ["containerId": "c-ios"]])
        XCTAssertEqual(snapRes["ok"] as? Bool, true)

        _ = manager.handleRequest(connectionId: "r1", method: "close", paramsJson: nil)

        // Wrong ChaCha20 key must be rejected by real SQLite3MultipleCiphers.
        let wrongParams = "{\"dbName\":\"ios-real-vault\",\"cipher\":\"chacha20\",\"key\":\"\(wrongKey)\",\"persistence\":\"opfs-sahpool\",\"blobKeyBase64\":\"\(blobKey)\",\"blobNamespace\":\"ios-scope\"}"
        let wrongOpen = try parseResponse(manager.handleRequest(connectionId: "r2", method: "open", paramsJson: wrongParams))
        XCTAssertEqual(wrongOpen["ok"] as? Bool, false)

        // Correct key reopens and reads back encrypted disk blob cleanly.
        let reopen = try parseResponse(manager.handleRequest(connectionId: "r3", method: "open", paramsJson: openParams))
        XCTAssertEqual(reopen["ok"] as? Bool, true)
        let readBlob = try invoke("r3", "readBlob", ["storageKey": "ios/1"])
        let blobResult = try XCTUnwrap(readBlob["result"] as? [String: Any])
        XCTAssertEqual(blobResult["dataBase64"] as? String, blobPayload)

        let delRes = try parseResponse(manager.handleRequest(connectionId: "r3", method: "delete", paramsJson: nil))
        XCTAssertEqual(delRes["ok"] as? Bool, true)
    }
}
