import { describe, expect, test } from "bun:test";
import { createEngineClient } from "../../engine/engineClient";
import type { EngineClient } from "../../engine/engineClientTypes";
import { createWorkerEngineTransport } from "../../engine/workerEngineTransport";
import {
  LocalBroadcastHub,
  TestLockManager,
} from "./coLocatedEngine.testUtils";
import { createCoLocatedRustEngineCoordinator } from "./coLocatedRustEngineCoordinator";
import { createInMemoryEngineBlobStore } from "./coLocatedRustEngineWorker";
import type { CoLocatedRustWorkerRequest } from "./coLocatedRustWorkerProtocol";
import {
  compileEngineWasm,
  createSharedDatabaseBackend,
  InProcessRustEngineWorker,
} from "./inProcessRustEngineWorker.testUtils";

const STREAM_CHUNK_BYTES = 256 * 1024;
const BLOB_SIZE_BYTES = 1_536 * 1024; // 1.5 MiB x 2 = 3 MiB incompressible payload (>= 12 chunks)

function sha256Hex(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

function makeIncompressibleBytes(
  length: number,
  seed: number,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i += 4) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const value = state >>> 0;
    out[i] = value & 0xff;
    if (i + 1 < length) out[i + 1] = (value >>> 8) & 0xff;
    if (i + 2 < length) out[i + 2] = (value >>> 16) & 0xff;
    if (i + 3 < length) out[i + 3] = (value >>> 24) & 0xff;
  }
  return out;
}

function createTrackedBlobStore() {
  const inner = createInMemoryEngineBlobStore();
  const keys = new Set<string>();
  return {
    keyCount: () => keys.size,
    store: {
      clear() {
        keys.clear();
        inner.clear();
      },
      deleteBlob(storageKey: string) {
        keys.delete(storageKey);
        inner.deleteBlob(storageKey);
      },
      readBlob(storageKey: string) {
        return inner.readBlob(storageKey);
      },
      writeBlob(storageKey: string, bytes: Uint8Array) {
        keys.add(storageKey);
        inner.writeBlob(storageKey, bytes);
      },
    },
  };
}

class TrackingRustWorker extends InProcessRustEngineWorker {
  transferredRawProtoRequests = 0;

  override postMessage(
    posted: CoLocatedRustWorkerRequest,
    transfer?: Transferable[],
  ): void {
    if (posted.method === "rawProto" && (transfer?.length ?? 0) > 0) {
      this.transferredRawProtoRequests += 1;
    }
    super.postMessage(posted, transfer);
  }
}

async function openWorkerClient(
  wasmModule: WebAssembly.Module,
  dbName: string,
  keyChar: string,
): Promise<{
  readonly blobs: ReturnType<typeof createTrackedBlobStore>;
  readonly client: EngineClient;
  readonly getTransferredRawProtoCount: () => number;
}> {
  const blobs = createTrackedBlobStore();
  const hub = new LocalBroadcastHub();
  const locks = new TestLockManager();
  const backend = createSharedDatabaseBackend();
  const workers: TrackingRustWorker[] = [];

  const coordinator = createCoLocatedRustEngineCoordinator({
    createBroadcastChannel: (name) => hub.create(name),
    createWorker: () => {
      const worker = new TrackingRustWorker(wasmModule, backend, blobs.store);
      workers.push(worker);
      return worker;
    },
    locks,
    openOptions: {
      cipher: "chacha20",
      dbName,
      key: keyChar.repeat(64),
      persistence: "memory",
      runtimePeerSeed: `seed-${dbName}`,
      scopeKey: `scope-${dbName}`,
    },
    tabId: `tab-${dbName}`,
  });

  const client = createEngineClient(
    createWorkerEngineTransport(coordinator, {
      closeCoordinatorOnClose: true,
    }),
  );
  const migrated = await client.dispatch({ method: "migrateSchema" });
  expect(migrated.kind).toBe("migrated");
  return {
    blobs,
    client,
    getTransferredRawProtoCount: () =>
      workers.reduce((sum, w) => sum + w.transferredRawProtoRequests, 0),
  };
}

describe("co-located browser Rust engine worker streaming .tbu v19 backup/restore", () => {
  test("streams multi-megabyte encrypted backup export and restore across transferable rawProto worker frames with SHA-256 integrity", async () => {
    const wasmModule = await compileEngineWasm();
    const source = await openWorkerClient(wasmModule, "stream-backup-src", "a");
    const target = await openWorkerClient(wasmModule, "stream-backup-dst", "b");

    try {
      const blobA = makeIncompressibleBytes(BLOB_SIZE_BYTES, 0x1234_5678);
      const blobB = makeIncompressibleBytes(BLOB_SIZE_BYTES, 0x9abc_def0);
      const shaA = sha256Hex(blobA);
      const shaB = sha256Hex(blobB);

      expect(
        (
          await source.client.dispatch({
            method: "upsertContainer",
            params: {
              displayName: "Large Vault",
              id: "ctr-stream",
              organizationId: "org-stream",
            },
          })
        ).kind,
      ).toBe("containerUpserted");

      for (const [storageKey, bytes] of [
        ["blob-stream-a", blobA],
        ["blob-stream-b", blobB],
      ] as const) {
        const written = await source.client.dispatch({
          bytes,
          method: "writeBlob",
          storageKey,
        });
        expect(written.kind).toBe("blobWritten");
      }

      const savedDoc = await source.client.dispatch({
        method: "saveDocument",
        params: {
          attachments: [
            {
              blobId: "att-a",
              byteLength: blobA.byteLength,
              contentSha256: shaA,
              mimeType: "application/octet-stream",
              name: "part-a.bin",
              slotId: "slot-a",
              storageKey: "blob-stream-a",
            },
            {
              blobId: "att-b",
              byteLength: blobB.byteLength,
              contentSha256: shaB,
              mimeType: "application/octet-stream",
              name: "part-b.bin",
              slotId: "slot-b",
              storageKey: "blob-stream-b",
            },
          ],
          containerId: "ctr-stream",
          documentKind: "note",
          localId: "doc-stream",
          organizationId: "org-stream",
          text: "Streaming Backup Note\n\nCarries two 1.5 MiB incompressible blobs.",
        },
      });
      expect(savedDoc.kind).toBe("documentSaved");

      const sourceBlobsBeforeExport = source.blobs.keyCount();
      expect(sourceBlobsBeforeExport).toBe(2);

      // 1) Stream encrypted backup export out of source worker in 256 KiB chunks.
      const rawBeforeExport = source.getTransferredRawProtoCount();
      const beginExport = await source.client.dispatch({
        method: "beginBackupExport",
        options: {
          chunkSizeBytes: STREAM_CHUNK_BYTES,
          includeBlobs: true,
          kdfIterations: 1_000,
          password: "correct-horse-battery-staple",
          signingFingerprint: "fp-worker-stream-test",
        },
      });
      if (beginExport.kind !== "backupExportStarted") {
        throw new Error(
          `Unexpected beginBackupExport kind: ${beginExport.kind}`,
        );
      }
      const {
        chunkCount,
        sessionId: exportSessionId,
        totalBytes,
      } = beginExport.result;
      expect(chunkCount).toBeGreaterThanOrEqual(12);
      expect(totalBytes).toBeGreaterThan(BLOB_SIZE_BYTES * 2);
      expect(source.blobs.keyCount()).toBeGreaterThan(sourceBlobsBeforeExport);

      const exportedChunks: Uint8Array[] = [];
      let totalExported = 0;
      for (let i = 0; i < chunkCount; i += 1) {
        const readRes = await source.client.dispatch({
          chunkIndex: i,
          method: "readBackupExportChunk",
          sessionId: exportSessionId,
        });
        if (readRes.kind !== "backupExportChunk") {
          throw new Error(`Unexpected chunk response: ${readRes.kind}`);
        }
        expect(readRes.result.chunkIndex).toBe(i);
        expect(readRes.result.done).toBe(i === chunkCount - 1);
        totalExported += readRes.result.bytes.byteLength;
        exportedChunks.push(readRes.result.bytes);
      }
      expect(totalExported).toBe(totalBytes);

      const finishedExport = await source.client.dispatch({
        method: "finishBackupExport",
        sessionId: exportSessionId,
      });
      expect(finishedExport.kind).toBe("backupExportFinished");
      // All staged export chunks + index were reclaimed.
      expect(source.blobs.keyCount()).toBe(sourceBlobsBeforeExport);
      // Every streaming export command traveled over transferred binary rawProto frames.
      expect(
        source.getTransferredRawProtoCount() - rawBeforeExport,
      ).toBeGreaterThanOrEqual(chunkCount + 2);

      // 2) Stream the exact exported chunks into the fresh target worker.
      const rawBeforeRestore = target.getTransferredRawProtoCount();
      const beginRestore = await target.client.dispatch({
        method: "beginBackupRestore",
        options: {
          password: "correct-horse-battery-staple",
          totalBytes,
          trustDomain: "https://api.tearleads.test",
        },
      });
      if (beginRestore.kind !== "backupRestoreStarted") {
        throw new Error(
          `Unexpected beginBackupRestore kind: ${beginRestore.kind}`,
        );
      }
      const restoreSessionId = beginRestore.result.sessionId;

      for (const [chunkIndex, chunkBytes] of exportedChunks.entries()) {
        const appended = await target.client.dispatch({
          bytes: chunkBytes,
          chunkIndex,
          method: "appendBackupRestoreChunk",
          sessionId: restoreSessionId,
        });
        expect(appended.kind).toBe("backupRestoreChunkAppended");
      }

      const finishedRestore = await target.client.dispatch({
        method: "finishBackupRestore",
        sessionId: restoreSessionId,
      });
      if (finishedRestore.kind !== "backupRestored") {
        throw new Error(
          `Unexpected finishBackupRestore kind: ${finishedRestore.kind}`,
        );
      }
      expect(finishedRestore.result.restoredBlobCount).toBe(2);
      expect(finishedRestore.result.rowCount).toBeGreaterThan(0);
      expect(target.blobs.keyCount()).toBe(2);
      expect(
        target.getTransferredRawProtoCount() - rawBeforeRestore,
      ).toBeGreaterThanOrEqual(chunkCount + 2);

      // 3) Verify restored blobs and document content byte-for-byte.
      for (const [storageKey, expectedSha] of [
        ["blob-stream-a", shaA],
        ["blob-stream-b", shaB],
      ] as const) {
        const readBlob = await target.client.dispatch({
          method: "readBlob",
          storageKey,
        });
        if (readBlob.kind !== "blobRead" || readBlob.bytes === null) {
          throw new Error(`Missing restored blob ${storageKey}`);
        }
        expect(sha256Hex(readBlob.bytes)).toBe(expectedSha);
      }

      const restoredContainers = await target.client.dispatch({
        method: "listContainers",
        organizationId: "org-stream",
      });
      if (restoredContainers.kind !== "containers") {
        throw new Error("Expected restored containers");
      }
      expect(restoredContainers.containers.map((c) => c.id)).toEqual([
        "ctr-stream",
      ]);

      const restoredDocs = await target.client.dispatch({
        containerId: "ctr-stream",
        method: "listDocuments",
      });
      if (restoredDocs.kind !== "documents") {
        throw new Error("Expected restored documents");
      }
      expect(restoredDocs.documents.map((d) => d.localId)).toEqual([
        "doc-stream",
      ]);
    } finally {
      await source.client.close();
      await target.client.close();
    }
  });

  test("abortBackupSession mid-stream reclaims staged worker chunks and rejects subsequent reads", async () => {
    const wasmModule = await compileEngineWasm();
    const source = await openWorkerClient(
      wasmModule,
      "stream-backup-abort",
      "c",
    );

    try {
      const payload = makeIncompressibleBytes(600 * 1024, 0x4242_4242);
      expect(
        (
          await source.client.dispatch({
            method: "upsertContainer",
            params: {
              displayName: "Abort Vault",
              id: "ctr-abort",
              organizationId: "org-abort",
            },
          })
        ).kind,
      ).toBe("containerUpserted");
      expect(
        (
          await source.client.dispatch({
            bytes: payload,
            method: "writeBlob",
            storageKey: "blob-abort",
          })
        ).kind,
      ).toBe("blobWritten");
      expect(
        (
          await source.client.dispatch({
            method: "saveDocument",
            params: {
              attachments: [
                {
                  blobId: "att-abort",
                  byteLength: payload.byteLength,
                  contentSha256: sha256Hex(payload),
                  mimeType: "application/octet-stream",
                  name: "abort.bin",
                  slotId: "slot-abort",
                  storageKey: "blob-abort",
                },
              ],
              containerId: "ctr-abort",
              documentKind: "note",
              localId: "doc-abort",
              organizationId: "org-abort",
              text: "Abort Stream Note",
            },
          })
        ).kind,
      ).toBe("documentSaved");
      const beforeCount = source.blobs.keyCount();

      const started = await source.client.dispatch({
        method: "beginBackupExport",
        options: {
          allowUnencrypted: true,
          chunkSizeBytes: STREAM_CHUNK_BYTES,
          includeBlobs: true,
          signingFingerprint: "fp-abort-test",
        },
      });
      if (started.kind !== "backupExportStarted") {
        throw new Error(`Unexpected beginBackupExport kind: ${started.kind}`);
      }
      expect(started.result.chunkCount).toBeGreaterThanOrEqual(2);
      expect(source.blobs.keyCount()).toBeGreaterThan(beforeCount);

      // Read only chunk 0, then abort mid-stream.
      const chunk0 = await source.client.dispatch({
        chunkIndex: 0,
        method: "readBackupExportChunk",
        sessionId: started.result.sessionId,
      });
      expect(chunk0.kind).toBe("backupExportChunk");

      const aborted = await source.client.dispatch({
        method: "abortBackupSession",
        sessionId: started.result.sessionId,
      });
      expect(aborted.kind).toBe("backupSessionAborted");
      expect(source.blobs.keyCount()).toBe(beforeCount);

      await expect(
        source.client.dispatch({
          chunkIndex: 1,
          method: "readBackupExportChunk",
          sessionId: started.result.sessionId,
        }),
      ).rejects.toThrow();
    } finally {
      await source.client.close();
    }
  });
});
