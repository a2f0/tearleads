import Foundation
import XCTest
@testable import TearleadsEngineState

final class StubEngineBackend: TearleadsEngineBackend {
    var nextHandle: UInt64 = 1
    var openedMemoryHandles: [UInt64] = []
    var openedPersistent: [(handle: UInt64, dbFile: String, blobDir: String)] = []
    var closedHandles: [UInt64] = []
    var calledRequests: [(handle: UInt64, request: Data)] = []
    var failInstallBlobKey = false
    var enableSyncResponses: [Data] = [Data("{\"ok\":true,\"epoch\":1}".utf8)]
    var pollResponses: [Data] = [Data("{\"closed\":true,\"epoch\":1,\"events\":[]}".utf8)]
    var backgroundSyncHandler: ((UInt64, Data) throws -> Data)?
    var openPersistentHook: ((UInt64) -> Void)?
    var installBlobKeyHook: ((UInt64) -> Void)?
    var cancelledHandles: [UInt64] = []
    private let lock = NSLock()
    private let cancelCondition = NSCondition()

    func openMemory() throws -> UInt64 {
        lock.lock()
        let handle = nextHandle
        nextHandle += 1
        openedMemoryHandles.append(handle)
        lock.unlock()
        return handle
    }

    func openPersistent(databaseFile: String, key: [UInt8], blobDirectory: String) throws -> UInt64 {
        var isDir: ObjCBool = false
        XCTAssertTrue(FileManager.default.fileExists(atPath: blobDirectory, isDirectory: &isDir))
        XCTAssertTrue(isDir.boolValue)
        lock.lock()
        let handle = nextHandle
        nextHandle += 1
        openedPersistent.append((handle, databaseFile, blobDirectory))
        lock.unlock()
        try Data("encrypted-engine-db".utf8).write(to: URL(fileURLWithPath: databaseFile))
        try Data("ciphertext".utf8).write(
            to: URL(fileURLWithPath: blobDirectory).appendingPathComponent("blob-marker")
        )
        openPersistentHook?(handle)
        return handle
    }

    func callProto(handle: UInt64, requestBytes: Data) throws -> Data {
        lock.lock()
        calledRequests.append((handle, requestBytes))
        let rejectBlobKey = failInstallBlobKey
        lock.unlock()
        let method = decodeProtoRpcMethod(requestBytes)
        if method == installBlobKeyProtoMethod {
            installBlobKeyHook?(handle)
            if rejectBlobKey {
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
        lock.lock()
        closedHandles.append(handle)
        lock.unlock()
    }

    func enableNativeSync(handle: UInt64, configJson: Data) throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        if !enableSyncResponses.isEmpty {
            return enableSyncResponses.removeFirst()
        }
        return Data("{\"ok\":true,\"epoch\":1}".utf8)
    }

    func pollEvents(handle: UInt64, expectedEpoch: UInt64, timeoutMs: UInt32) throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        if !pollResponses.isEmpty {
            return pollResponses.removeFirst()
        }
        return Data("{\"closed\":true,\"epoch\":\(expectedEpoch),\"events\":[]}".utf8)
    }

    func runBackgroundSync(handle: UInt64, requestJson: Data) throws -> Data {
        if let handler = backgroundSyncHandler {
            return try handler(handle, requestJson)
        }
        return Data("{\"ok\":true,\"outcome\":\"settled\",\"invalidatedSlices\":[],\"httpRequestsCompleted\":0}".utf8)
    }

    func cancelCount(for handle: UInt64) -> Int {
        cancelCondition.lock()
        defer { cancelCondition.unlock() }
        return cancelledHandles.filter { $0 == handle }.count
    }

    func waitForCancelCount(for handle: UInt64, atLeast target: Int, timeout: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(max(0, timeout))
        cancelCondition.lock()
        defer { cancelCondition.unlock() }
        while cancelledHandles.filter({ $0 == handle }).count < target {
            if !cancelCondition.wait(until: deadline) {
                return cancelledHandles.filter { $0 == handle }.count >= target
            }
        }
        return true
    }

    @discardableResult
    func cancelBackgroundSync(handle: UInt64) -> Bool {
        cancelCondition.lock()
        cancelledHandles.append(handle)
        cancelCondition.broadcast()
        cancelCondition.unlock()
        return true
    }
}
