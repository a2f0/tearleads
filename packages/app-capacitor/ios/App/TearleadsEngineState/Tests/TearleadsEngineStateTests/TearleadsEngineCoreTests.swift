import Darwin
import Foundation
import XCTest
@testable import TearleadsEngineState

private final class StubSqliteBackend: TearleadsSqliteBackend {
    var nextHandle: UInt64 = 1
    var openedMemoryHandles: [UInt64] = []
    var openedPersistent: [(handle: UInt64, file: String, key: [UInt8])] = []
    var closedHandles: [UInt64] = []
    var lastExecJson: [UInt64: String] = [:]
    var nextExecRowsJson = "[{\"value\":42}]"
    var failNextPersistentOpen = false

    func openMemory() throws -> UInt64 {
        let handle = nextHandle
        nextHandle += 1
        openedMemoryHandles.append(handle)
        return handle
    }

    func openPersistent(databaseFile: String, key: [UInt8]) throws -> UInt64 {
        if failNextPersistentOpen {
            failNextPersistentOpen = false
            throw TearleadsEngineStorageError.io("Simulated persistent open failure")
        }
        let handle = nextHandle
        nextHandle += 1
        openedPersistent.append((handle, databaseFile, key))
        // Touch the file so delete / wipe assertions prove the file is actually removed.
        try Data("encrypted-sqlite".utf8).write(to: URL(fileURLWithPath: databaseFile))
        return handle
    }

    func exec(handle: UInt64, requestJson: Data) throws -> Data {
        lastExecJson[handle] = String(data: requestJson, encoding: .utf8)
        return Data(nextExecRowsJson.utf8)
    }

    func close(handle: UInt64) {
        closedHandles.append(handle)
    }
}

final class TearleadsEngineCoreTests: XCTestCase {
    private var tempRoot: URL!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("tearleads-engine-tests-\(UUID().uuidString)", isDirectory: true)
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

    func testBlobStoreWritesReadsRangesStreamsAndPreventsTraversal() throws {
        let blobsDir = tempRoot.appendingPathComponent("blobs", isDirectory: true)
        let store = TearleadsNativeBlobStore(blobsDir: blobsDir)

        let missing = try store.stat(namespace: "ns", storageKey: "missing")
        XCTAssertEqual(missing, TearleadsBlobStatResult(exists: false, byteLength: 0))
        XCTAssertNil(try store.readRange(namespace: "ns", storageKey: "missing"))

        let payload = Data("hello native capacitor blob world".utf8)
        try store.writeBytes(namespace: "../escape", storageKey: "../../secret.bin", data: payload)

        // Ensure SHA-256 hashing prevents path traversal outside blobsDir.
        let stat = try store.stat(namespace: "../escape", storageKey: "../../secret.bin")
        XCTAssertEqual(stat, TearleadsBlobStatResult(exists: true, byteLength: Int64(payload.count)))
        let subdirs = try FileManager.default.contentsOfDirectory(atPath: blobsDir.path)
        XCTAssertEqual(subdirs, [tearleadsSha256Hex("../escape")])

        let range = try store.readRange(
            namespace: "../escape",
            storageKey: "../../secret.bin",
            offset: 6,
            byteLength: 6
        )
        XCTAssertEqual(range?.totalByteLength, Int64(payload.count))
        XCTAssertEqual(range?.data, Data("native".utf8))

        // Streaming chunked write
        let uploadId = try store.beginWrite(namespace: "stream", storageKey: "big")
        try store.appendChunk(uploadId: uploadId, chunk: Data("part1-".utf8))
        try store.appendChunk(uploadId: uploadId, chunk: Data("part2".utf8))
        try store.commitWrite(uploadId: uploadId)

        let streamed = try store.readRange(namespace: "stream", storageKey: "big")
        XCTAssertEqual(streamed?.data, Data("part1-part2".utf8))

        try store.deleteBytes(namespace: "stream", storageKey: "big")
        XCTAssertNil(try store.readRange(namespace: "stream", storageKey: "big"))
    }

    func testBlobStoreEnforcesUploadLimitsIdleExpiryAndWipe() throws {
        var now: Int64 = 1_000
        let blobsDir = tempRoot.appendingPathComponent("blobs", isDirectory: true)
        let store = TearleadsNativeBlobStore(
            blobsDir: blobsDir,
            maxUploadBytes: 10,
            uploadIdleTimeoutMs: 500,
            nowMs: { now }
        )

        let uploadA = try store.beginWrite(namespace: "ns", storageKey: "a")
        XCTAssertThrowsError(try store.appendChunk(uploadId: uploadA, chunk: Data(repeating: 1, count: 11)))
        // Upload must be cleaned up after overflow.
        XCTAssertThrowsError(try store.commitWrite(uploadId: uploadA))

        // Idle expiry reaps stale upload.
        let uploadB = try store.beginWrite(namespace: "ns", storageKey: "b")
        now += 600
        XCTAssertThrowsError(try store.appendChunk(uploadId: uploadB, chunk: Data("x".utf8)))

        // Read cap > 16 MiB rejected.
        try store.writeBytes(namespace: "ns", storageKey: "small", data: Data("abc".utf8))
        XCTAssertThrowsError(
            try store.readRange(
                namespace: "ns",
                storageKey: "small",
                offset: 0,
                byteLength: TearleadsNativeBlobStore.maxReadBytes + 1
            )
        )

        try store.wipeAll()
        XCTAssertFalse(FileManager.default.fileExists(atPath: blobsDir.path))
        XCTAssertFalse(tearleadsDirectoryHasFiles(blobsDir))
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

    func testSqliteManagerHandlesCloseThenDeleteReloadEvictionAndWipe() throws {
        let sqliteDir = tempRoot.appendingPathComponent("sqlite", isDirectory: true)
        let backend = StubSqliteBackend()
        var blobsWiped = false
        let manager = TearleadsNativeSqliteManager(
            sqliteDir: sqliteDir,
            backend: backend,
            onWipeBlobs: { blobsWiped = true }
        )
        let key = Data([UInt8](repeating: 0xAB, count: 32)).base64EncodedString()

        let ping = try parseResponse(manager.handleRequest(connectionId: "c1", method: "ping", paramsJson: nil))
        XCTAssertEqual(ping["ok"] as? Bool, true)
        XCTAssertEqual(ping["message"] as? String, "pong")

        let initParams = "{\"dbName\":\"vault-1\",\"cipher\":\"chacha20\",\"key\":\"\(key)\",\"persistence\":\"opfs-sahpool\"}"
        let initRes = try parseResponse(
            manager.handleRequest(connectionId: "c1", method: "init", paramsJson: initParams)
        )
        XCTAssertEqual(initRes["ok"] as? Bool, true)
        XCTAssertEqual(backend.openedPersistent.count, 1)
        let dbFile = backend.openedPersistent[0].file
        XCTAssertTrue(FileManager.default.fileExists(atPath: dbFile))

        let execRes = try parseResponse(
            manager.handleRequest(
                connectionId: "c1",
                method: "exec",
                paramsJson: "{\"sql\":\"SELECT 42 AS value\",\"rowMode\":\"object\"}"
            )
        )
        XCTAssertEqual(execRes["ok"] as? Bool, true)
        let rows = try XCTUnwrap(execRes["rows"] as? [[String: Any]])
        XCTAssertEqual(rows.first?["value"] as? Int, 42)

        // Reload on a new connection ID evicts the prior open handle for the same file.
        let reloadRes = try parseResponse(
            manager.handleRequest(connectionId: "c2", method: "init", paramsJson: initParams)
        )
        XCTAssertEqual(reloadRes["ok"] as? Bool, true)
        XCTAssertEqual(backend.closedHandles, [1])

        // Close followed by delete on the same connectionId still removes the encrypted DB file.
        _ = manager.handleRequest(connectionId: "c2", method: "close", paramsJson: nil)
        XCTAssertEqual(backend.closedHandles, [1, 2])
        XCTAssertTrue(FileManager.default.fileExists(atPath: dbFile))

        let delRes = try parseResponse(
            manager.handleRequest(connectionId: "c2", method: "delete", paramsJson: nil)
        )
        XCTAssertEqual(delRes["ok"] as? Bool, true)
        XCTAssertFalse(FileManager.default.fileExists(atPath: dbFile))

        // Wipe storage refuses if connection holds an open persistent database, succeeds otherwise.
        _ = manager.handleRequest(connectionId: "c3", method: "init", paramsJson: initParams)
        let deniedWipe = try parseResponse(
            manager.handleRequest(connectionId: "c3", method: "wipeStorage", paramsJson: nil)
        )
        XCTAssertEqual(deniedWipe["ok"] as? Bool, false)
        XCTAssertFalse(blobsWiped)

        _ = manager.handleRequest(connectionId: "c3", method: "close", paramsJson: nil)
        let okWipe = try parseResponse(
            manager.handleRequest(connectionId: "c3", method: "wipeStorage", paramsJson: nil)
        )
        XCTAssertEqual(okWipe["ok"] as? Bool, true)
        XCTAssertTrue(blobsWiped)
        XCTAssertFalse(FileManager.default.fileExists(atPath: sqliteDir.path))
    }

    func testSqliteManagerRejectsMemoryHandlesOverCapAndPreservesOpenHandleOnInvalidInit() throws {
        let sqliteDir = tempRoot.appendingPathComponent("sqlite", isDirectory: true)
        let backend = StubSqliteBackend()
        let manager = TearleadsNativeSqliteManager(sqliteDir: sqliteDir, backend: backend)

        for i in 1...16 {
            let res = try parseResponse(
                manager.handleRequest(
                    connectionId: "mem-\(i)",
                    method: "init",
                    paramsJson: "{\"dbName\":\"m\(i)\",\"cipher\":\"chacha20\",\"key\":\"\",\"persistence\":\"memory\"}"
                )
            )
            XCTAssertEqual(res["ok"] as? Bool, true)
        }
        // The 17th memory handle is rejected rather than closing an active handle.
        let overflow = try parseResponse(
            manager.handleRequest(
                connectionId: "mem-17",
                method: "init",
                paramsJson: "{\"dbName\":\"m17\",\"cipher\":\"chacha20\",\"key\":\"\",\"persistence\":\"memory\"}"
            )
        )
        XCTAssertEqual(overflow["ok"] as? Bool, false)
        XCTAssertEqual(backend.closedHandles, [])

        // Rejected persistent init must not close the connection's existing handle.
        let badInit = try parseResponse(
            manager.handleRequest(
                connectionId: "mem-1",
                method: "init",
                paramsJson: "{\"dbName\":\"bad\",\"cipher\":\"aes\",\"key\":\"bad\",\"persistence\":\"opfs-sahpool\"}"
            )
        )
        XCTAssertEqual(badInit["ok"] as? Bool, false)
        XCTAssertEqual(backend.closedHandles, [])
        let stillWorks = try parseResponse(
            manager.handleRequest(
                connectionId: "mem-1",
                method: "exec",
                paramsJson: "{\"sql\":\"SELECT 1\"}"
            )
        )
        XCTAssertEqual(stillWorks["ok"] as? Bool, true)
    }

    func testSqliteManagerTreatsExplicitNullPersistenceAndRowModeAsOmitted() throws {
        let sqliteDir = tempRoot.appendingPathComponent("sqlite-null-fields", isDirectory: true)
        let backend = StubSqliteBackend()
        let manager = TearleadsNativeSqliteManager(sqliteDir: sqliteDir, backend: backend)

        let initRes = try parseResponse(
            manager.handleRequest(
                connectionId: "null-1",
                method: "init",
                paramsJson: "{\"dbName\":\"m1\",\"cipher\":\"chacha20\",\"key\":\"\",\"persistence\":null}"
            )
        )
        XCTAssertEqual(initRes["ok"] as? Bool, true)
        XCTAssertEqual(backend.openedMemoryHandles, [1])

        let execRes = try parseResponse(
            manager.handleRequest(
                connectionId: "null-1",
                method: "exec",
                paramsJson: "{\"sql\":\"SELECT 1\",\"rowMode\":null}"
            )
        )
        XCTAssertEqual(execRes["ok"] as? Bool, true)
    }

    func testSqliteManagerDeleteSurfacesUnlinkFailure() throws {
        let sqliteDir = tempRoot.appendingPathComponent("sqlite-unlink-fail", isDirectory: true)
        let backend = StubSqliteBackend()
        let manager = TearleadsNativeSqliteManager(sqliteDir: sqliteDir, backend: backend)
        let key = Data([UInt8](repeating: 0x11, count: 32)).base64EncodedString()
        let initParams = "{\"dbName\":\"stuck-db\",\"cipher\":\"chacha20\",\"key\":\"\(key)\",\"persistence\":\"opfs-sahpool\"}"
        _ = manager.handleRequest(connectionId: "c1", method: "init", paramsJson: initParams)
        let dbFile = backend.openedPersistent[0].file
        _ = manager.handleRequest(connectionId: "c1", method: "close", paramsJson: nil)

        // Replace the file with a directory so POSIX unlink() returns EPERM/EISDIR.
        try FileManager.default.removeItem(atPath: dbFile)
        try FileManager.default.createDirectory(atPath: dbFile, withIntermediateDirectories: true)

        let delRes = try parseResponse(
            manager.handleRequest(connectionId: "c1", method: "delete", paramsJson: nil)
        )
        XCTAssertEqual(delRes["ok"] as? Bool, false)
    }

    func testFailedPersistentReinitClearsPreviousRememberedFilePath() throws {
        let sqliteDir = tempRoot.appendingPathComponent("sqlite-reinit-fail", isDirectory: true)
        let backend = StubSqliteBackend()
        let manager = TearleadsNativeSqliteManager(sqliteDir: sqliteDir, backend: backend)
        let key = Data([UInt8](repeating: 0x22, count: 32)).base64EncodedString()
        let initA = "{\"dbName\":\"vault-a\",\"cipher\":\"chacha20\",\"key\":\"\(key)\",\"persistence\":\"opfs-sahpool\"}"
        let initB = "{\"dbName\":\"vault-b\",\"cipher\":\"chacha20\",\"key\":\"\(key)\",\"persistence\":\"opfs-sahpool\"}"

        _ = manager.handleRequest(connectionId: "shared-conn", method: "init", paramsJson: initA)
        let vaultAFile = backend.openedPersistent[0].file
        XCTAssertTrue(FileManager.default.fileExists(atPath: vaultAFile))

        backend.failNextPersistentOpen = true
        let failRes = try parseResponse(
            manager.handleRequest(connectionId: "shared-conn", method: "init", paramsJson: initB)
        )
        XCTAssertEqual(failRes["ok"] as? Bool, false)

        // A subsequent delete on the reused connection must NOT delete vault-a.
        let delRes = try parseResponse(
            manager.handleRequest(connectionId: "shared-conn", method: "delete", paramsJson: nil)
        )
        XCTAssertEqual(delRes["ok"] as? Bool, true)
        XCTAssertTrue(FileManager.default.fileExists(atPath: vaultAFile))
    }

    func testDynamicSqliteBackendWorksAgainstRealNativeLibraryWhenPresent() throws {
        let sourceUrl = URL(fileURLWithPath: #filePath)
        // packages/app-capacitor/ios/App/TearleadsEngineState/Tests/TearleadsEngineStateTests/TearleadsEngineCoreTests.swift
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

        let backend = try XCTUnwrap(TearleadsNativeDynamicSqliteBackend.resolve(libraryHandle: dlHandle))
        let sqliteDir = tempRoot.appendingPathComponent("real-native-sqlite", isDirectory: true)
        let manager = TearleadsNativeSqliteManager(sqliteDir: sqliteDir, backend: backend)
        let key = Data([UInt8](repeating: 0x42, count: 32)).base64EncodedString()
        let wrongKey = Data([UInt8](repeating: 0x99, count: 32)).base64EncodedString()

        let initParams = "{\"dbName\":\"real-vault\",\"cipher\":\"chacha20\",\"key\":\"\(key)\",\"persistence\":\"opfs-sahpool\"}"
        let open1 = try parseResponse(manager.handleRequest(connectionId: "r1", method: "init", paramsJson: initParams))
        XCTAssertEqual(open1["ok"] as? Bool, true)

        let create = try parseResponse(
            manager.handleRequest(
                connectionId: "r1",
                method: "exec",
                paramsJson: "{\"sql\":\"CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (1, 'secret-note');\"}"
            )
        )
        XCTAssertEqual(create["ok"] as? Bool, true)

        let query = try parseResponse(
            manager.handleRequest(
                connectionId: "r1",
                method: "exec",
                paramsJson: "{\"sql\":\"SELECT id, body FROM notes WHERE id = ?\",\"bind\":[1],\"rowMode\":\"object\"}"
            )
        )
        XCTAssertEqual(query["ok"] as? Bool, true)
        let rows = try XCTUnwrap(query["rows"] as? [[String: Any]])
        XCTAssertEqual(rows.first?["body"] as? String, "secret-note")

        _ = manager.handleRequest(connectionId: "r1", method: "close", paramsJson: nil)

        // Wrong ChaCha20 key must be rejected by real SQLite3MultipleCiphers.
        let wrongParams = "{\"dbName\":\"real-vault\",\"cipher\":\"chacha20\",\"key\":\"\(wrongKey)\",\"persistence\":\"opfs-sahpool\"}"
        let wrongOpen = try parseResponse(
            manager.handleRequest(connectionId: "r2", method: "init", paramsJson: wrongParams)
        )
        XCTAssertEqual(wrongOpen["ok"] as? Bool, false)

        // Correct key reopens and deletes cleanly.
        let reopen = try parseResponse(manager.handleRequest(connectionId: "r3", method: "init", paramsJson: initParams))
        XCTAssertEqual(reopen["ok"] as? Bool, true)
        let delRes = try parseResponse(manager.handleRequest(connectionId: "r3", method: "delete", paramsJson: nil))
        XCTAssertEqual(delRes["ok"] as? Bool, true)
    }
}
