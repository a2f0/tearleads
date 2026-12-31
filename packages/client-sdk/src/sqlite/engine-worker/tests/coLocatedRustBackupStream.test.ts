import { describe, expect, test } from "bun:test";
import { createEngineClient } from "../../../engine/engineClient";
import type { EngineClient } from "../../../engine/engineClientTypes";
import { createWorkerEngineTransport } from "../../../engine/workerEngineTransport";
import { createCoLocatedRustEngineCoordinator } from "../coLocatedRustEngineCoordinator";
import { createInMemoryEngineBlobStore } from "../coLocatedRustEngineWorker";
import type { CoLocatedRustWorkerRequest } from "../coLocatedRustWorkerProtocol";
import {
  LocalBroadcastHub,
  TestLockManager,
} from "./coLocatedEngine.testUtils";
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
  const words = new Uint32Array(out.buffer, 0, Math.floor(length / 4));
  let state = seed >>> 0;
  for (let i = 0; i < words.length; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    words[i] = state >>> 0;
  }
  return out;
}

function createTrackedBlobStore() {
  const inner = createInMemoryEngineBlobStore();
  const keys = new Set<string>();
  return {
    keyCount: () => keys.size,
    store: {
      clear: () => {
        keys.clear();
        inner.clear();
      },
      deleteBlob: (k: string) => {
        keys.delete(k);
        inner.deleteBlob(k);
      },
      readBlob: (k: string) => inner.readBlob(k),
      writeBlob: (k: string, b: Uint8Array) => {
        keys.add(k);
        inner.writeBlob(k, b);
      },
    },
  };
}

class TrackingRustWorker extends InProcessRustEngineWorker {
  transferredRawProtoRequests = 0;
  transferredRawProtoResponses = 0;

  constructor(
    wasmModule: WebAssembly.Module,
    backend: ReturnType<typeof createSharedDatabaseBackend>,
    blobs: ReturnType<typeof createTrackedBlobStore>["store"],
  ) {
    super(wasmModule, backend, blobs, (posted, transfer) => {
      if (
        "ok" in posted &&
        posted.ok &&
        posted.payload.kind === "rawProto" &&
        (transfer?.length ?? 0) > 0
      ) {
        this.transferredRawProtoResponses += 1;
      }
    });
  }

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
) {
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
    createWorkerEngineTransport(coordinator, { closeCoordinatorOnClose: true }),
  );
  expect((await client.dispatch({ method: "migrateSchema" })).kind).toBe(
    "migrated",
  );
  return {
    blobs,
    client,
    getTransferredRawProtoCounts: () => ({
      requests: workers.reduce((s, w) => s + w.transferredRawProtoRequests, 0),
      responses: workers.reduce(
        (s, w) => s + w.transferredRawProtoResponses,
        0,
      ),
    }),
  };
}

function expectRawProtoDelta(
  before: { readonly requests: number; readonly responses: number },
  after: { readonly requests: number; readonly responses: number },
  minCount: number,
): void {
  expect(after.requests - before.requests).toBeGreaterThanOrEqual(minCount);
  expect(after.responses - before.responses).toBeGreaterThanOrEqual(minCount);
}

async function seedVaultWithBlobs(
  client: EngineClient,
  input: {
    readonly blobs: ReadonlyArray<{
      readonly blobId: string;
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly name: string;
      readonly slotId: string;
      readonly storageKey: string;
    }>;
    readonly containerId: string;
    readonly docId: string;
    readonly orgId: string;
    readonly text: string;
  },
): Promise<void> {
  expect(
    (
      await client.dispatch({
        method: "upsertContainer",
        params: {
          displayName: "Streaming Vault",
          id: input.containerId,
          organizationId: input.orgId,
        },
      })
    ).kind,
  ).toBe("containerUpserted");

  for (const blob of input.blobs) {
    const written = await client.dispatch({
      bytes: blob.bytes,
      method: "writeBlob",
      storageKey: blob.storageKey,
    });
    expect(written.kind).toBe("blobWritten");
  }

  const savedDoc = await client.dispatch({
    method: "saveDocument",
    params: {
      attachments: input.blobs.map((blob) => ({
        blobId: blob.blobId,
        byteLength: blob.bytes.byteLength,
        contentSha256: sha256Hex(blob.bytes),
        mimeType: "application/octet-stream",
        name: blob.name,
        slotId: blob.slotId,
        storageKey: blob.storageKey,
      })),
      containerId: input.containerId,
      documentKind: "note",
      localId: input.docId,
      organizationId: input.orgId,
      text: input.text,
    },
  });
  expect(savedDoc.kind).toBe("documentSaved");
}

describe("co-located browser Rust engine worker streaming .tbu v19 backup/restore", () => {
  test("streams multi-megabyte encrypted backup export and restore across transferable rawProto worker frames with SHA-256 integrity", async () => {
    const wasmModule = await compileEngineWasm();
    let source: Awaited<ReturnType<typeof openWorkerClient>> | null = null;
    let target: Awaited<ReturnType<typeof openWorkerClient>> | null = null;

    try {
      source = await openWorkerClient(wasmModule, "stream-backup-src", "a");
      target = await openWorkerClient(wasmModule, "stream-backup-dst", "b");

      const blobA = makeIncompressibleBytes(BLOB_SIZE_BYTES, 0x1234_5678);
      const blobB = makeIncompressibleBytes(BLOB_SIZE_BYTES, 0x9abc_def0);
      const shaA = sha256Hex(blobA);
      const shaB = sha256Hex(blobB);
      const noteText =
        "Streaming Backup Note\n\nCarries two 1.5 MiB incompressible blobs.";

      await seedVaultWithBlobs(source.client, {
        blobs: [
          {
            blobId: "att-a",
            bytes: blobA,
            name: "part-a.bin",
            slotId: "slot-a",
            storageKey: "blob-stream-a",
          },
          {
            blobId: "att-b",
            bytes: blobB,
            name: "part-b.bin",
            slotId: "slot-b",
            storageKey: "blob-stream-b",
          },
        ],
        containerId: "ctr-stream",
        docId: "doc-stream",
        orgId: "org-stream",
        text: noteText,
      });

      const sourceBlobsBeforeExport = source.blobs.keyCount();
      expect(sourceBlobsBeforeExport).toBe(2);

      // 1) Stream encrypted backup export out of source worker in 256 KiB chunks.
      const rawBeforeExport = source.getTransferredRawProtoCounts();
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
      // Both tab->worker requests AND worker->tab chunk responses used transferable rawProto frames.
      expectRawProtoDelta(
        rawBeforeExport,
        source.getTransferredRawProtoCounts(),
        chunkCount + 2,
      );

      // 2) Stream the exact exported chunks into the fresh target worker.
      const rawBeforeRestore = target.getTransferredRawProtoCounts();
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
      expectRawProtoDelta(
        rawBeforeRestore,
        target.getTransferredRawProtoCounts(),
        chunkCount + 2,
      );

      // 3) Verify restored blobs, container, document text, and attachments byte-for-byte.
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

      const readDoc = await target.client.dispatch({
        localId: "doc-stream",
        method: "readDocument",
      });
      if (readDoc.kind !== "documentRead" || readDoc.document === null) {
        throw new Error(`Expected documentRead payload, got ${readDoc.kind}`);
      }
      expect(readDoc.document.text).toBe(noteText);
      expect(
        readDoc.document.attachments
          .map((a) => [a.slotId, a.name, a.byteLength, a.contentSha256])
          .sort(),
      ).toEqual([
        ["slot-a", "part-a.bin", BLOB_SIZE_BYTES, shaA],
        ["slot-b", "part-b.bin", BLOB_SIZE_BYTES, shaB],
      ]);
    } finally {
      await Promise.allSettled([
        source?.client.close(),
        target?.client.close(),
      ]);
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
      await seedVaultWithBlobs(source.client, {
        blobs: [
          {
            blobId: "att-abort",
            bytes: payload,
            name: "abort.bin",
            slotId: "slot-abort",
            storageKey: "blob-abort",
          },
        ],
        containerId: "ctr-abort",
        docId: "doc-abort",
        orgId: "org-abort",
        text: "Abort Stream Note",
      });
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
      ).rejects.toThrow(/no active backup export session/u);
    } finally {
      await source.client.close();
    }
  });
});
