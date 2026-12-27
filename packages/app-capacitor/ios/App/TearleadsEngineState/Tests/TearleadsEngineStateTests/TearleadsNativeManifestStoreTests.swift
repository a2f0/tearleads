import Darwin
import Foundation
import XCTest
@testable import TearleadsEngineState

final class TearleadsNativeManifestStoreTests: XCTestCase {
    private let scopeHash = "709086f343d3a5f10993b132259165d4145ed9f23e89ac59be14e137c4d91734"
    private let secondScopeHash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tearleads-manifest-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func testLoadCreateIfAbsentSaveDeleteAndWipeAll() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let keyringDir = root.appendingPathComponent("keyring", isDirectory: true)
        let store = TearleadsNativeManifestStore(keyringDir: keyringDir)

        XCTAssertNil(try store.load(scopeHash: scopeHash))

        let firstJson = "{\"format\":\"tearleads.local-keyring.manifest\",\"version\":1,\"seq\":1}"
        let secondJson = "{\"format\":\"tearleads.local-keyring.manifest\",\"version\":1,\"seq\":2}"

        let created = try store.createIfAbsent(scopeHash: scopeHash, manifestJson: firstJson)
        XCTAssertTrue(created.created)
        XCTAssertEqual(created.manifestJson, firstJson)
        XCTAssertEqual(try store.load(scopeHash: scopeHash), firstJson)

        // Check permissions and backup exclusion.
        let filePath = keyringDir.appendingPathComponent("\(scopeHash).json")
        let dirAttrs = try FileManager.default.attributesOfItem(atPath: keyringDir.path)
        let fileAttrs = try FileManager.default.attributesOfItem(atPath: filePath.path)
        XCTAssertEqual((dirAttrs[.posixPermissions] as? NSNumber)?.intValue, 0o700)
        XCTAssertEqual((fileAttrs[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        let resourceValues = try filePath.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(resourceValues.isExcludedFromBackup, true)

        // Second createIfAbsent preserves the existing manifest without overwriting.
        let raced = try store.createIfAbsent(scopeHash: scopeHash, manifestJson: secondJson)
        XCTAssertFalse(raced.created)
        XCTAssertEqual(raced.manifestJson, firstJson)
        XCTAssertEqual(try store.load(scopeHash: scopeHash), firstJson)

        // Explicit save replaces atomically.
        try store.save(scopeHash: scopeHash, manifestJson: secondJson)
        XCTAssertEqual(try store.load(scopeHash: scopeHash), secondJson)

        // Delete removes target scope while preserving sibling scopes.
        try store.save(scopeHash: secondScopeHash, manifestJson: firstJson)
        try store.delete(scopeHash: scopeHash)
        XCTAssertNil(try store.load(scopeHash: scopeHash))
        XCTAssertEqual(try store.load(scopeHash: secondScopeHash), firstJson)
        // Deleting an already-absent manifest is an idempotent no-op.
        try store.delete(scopeHash: scopeHash)

        // Wipe removes the entire keyring directory.
        try store.wipeAll()
        XCTAssertFalse(FileManager.default.fileExists(atPath: keyringDir.path))
        XCTAssertNil(try store.load(scopeHash: secondScopeHash))
    }

    func testRejectsInvalidInputsOversizedPayloadsAndSymlinks() throws {
        let root = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let keyringDir = root.appendingPathComponent("keyring", isDirectory: true)
        let store = TearleadsNativeManifestStore(keyringDir: keyringDir)

        XCTAssertThrowsError(try store.load(scopeHash: "../escape"))
        XCTAssertThrowsError(try store.save(scopeHash: "ABCDEF" + String(repeating: "0", count: 58), manifestJson: "{}"))
        XCTAssertThrowsError(try store.save(scopeHash: scopeHash, manifestJson: ""))
        XCTAssertThrowsError(try store.save(scopeHash: scopeHash, manifestJson: "[1,2,3]"))
        XCTAssertThrowsError(try store.save(scopeHash: scopeHash, manifestJson: "not-json"))
        let oversized = "{\"pad\":\"" + String(repeating: "a", count: TearleadsNativeManifestStore.maxManifestBytes) + "\"}"
        XCTAssertThrowsError(try store.save(scopeHash: scopeHash, manifestJson: oversized))

        // Symlinked manifest file must be refused on load, save, and delete.
        try FileManager.default.createDirectory(at: keyringDir, withIntermediateDirectories: true)
        let outsideFile = root.appendingPathComponent("outside.json")
        try Data("{\"secret\":true}".utf8).write(to: outsideFile)
        let symlinkFile = keyringDir.appendingPathComponent("\(scopeHash).json")
        try FileManager.default.createSymbolicLink(at: symlinkFile, withDestinationURL: outsideFile)

        XCTAssertThrowsError(try store.load(scopeHash: scopeHash))
        XCTAssertThrowsError(try store.save(scopeHash: scopeHash, manifestJson: "{\"a\":1}"))
        XCTAssertThrowsError(try store.delete(scopeHash: scopeHash))
        XCTAssertTrue(FileManager.default.fileExists(atPath: outsideFile.path))

        // Symlinked keyring directory must be refused and wipeAll only unlinks the symlink.
        let symlinkRootDir = root.appendingPathComponent("linked-keyring", isDirectory: true)
        let realTargetDir = root.appendingPathComponent("real-target", isDirectory: true)
        try FileManager.default.createDirectory(at: realTargetDir, withIntermediateDirectories: true)
        let sentinel = realTargetDir.appendingPathComponent("keep.txt")
        try Data("keep".utf8).write(to: sentinel)
        try FileManager.default.createSymbolicLink(at: symlinkRootDir, withDestinationURL: realTargetDir)

        let symlinkStore = TearleadsNativeManifestStore(keyringDir: symlinkRootDir)
        XCTAssertThrowsError(try symlinkStore.load(scopeHash: scopeHash))
        XCTAssertThrowsError(try symlinkStore.save(scopeHash: scopeHash, manifestJson: "{\"a\":1}"))
        try symlinkStore.wipeAll()
        XCTAssertTrue(FileManager.default.fileExists(atPath: sentinel.path))
    }
}
