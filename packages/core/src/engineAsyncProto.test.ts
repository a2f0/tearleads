import { describe, expect, test } from "bun:test";
import {
  createAsyncEngineHost,
  createAsyncEngineProtoClients,
} from "./engineWasm";
import { unwrapEnvelope } from "./engineWasmDecoders";
import { openNativeMemoryEngine } from "./native";
import { TearleadsCoreError } from "./rpc";

describe("async engine Protobuf transport (CoreAsyncTransport)", () => {
  test("createAsyncEngineHost and createAsyncEngineProtoClients route migrated RPCs over CoreAsyncTransport", async () => {
    const native = openNativeMemoryEngine({
      runtimePeerSeed: "async-proto-seed",
    });
    const jsonMethods: string[] = [];
    let protoCalls = 0;
    try {
      const asyncTransport = {
        async dispatch(reqBytes: Uint8Array) {
          protoCalls += 1;
          return native.callRawProto(reqBytes);
        },
      };
      const asyncClients = createAsyncEngineProtoClients(asyncTransport);
      await expect(
        asyncClients.blobs.writeBlob({
          data: new Uint8Array([1]),
          storageKey: "bad\uD800key",
        }),
      ).rejects.toThrow(TearleadsCoreError);
      expect(protoCalls).toBe(0);

      const asyncHost = createAsyncEngineHost(
        async (method, params) => {
          jsonMethods.push(method);
          return unwrapEnvelope(
            JSON.parse(native.callRawJson(JSON.stringify({ method, params }))),
          );
        },
        "async-proto-seed",
        asyncTransport,
      );

      expect((await asyncHost.version()).tableCount).toBe(76);
      expect((await asyncHost.migrateSchema()).schemaVersion).toBe(27);
      expect((await asyncHost.getDatabaseCharacteristics()).tableCount).toBe(
        native.getDatabaseCharacteristics().tableCount,
      );
      expect((await asyncHost.listSliceRevisions()).length).toBeGreaterThan(0);

      const bytes = new TextEncoder().encode("async-proto-blob");
      expect(await asyncHost.writeBlob("async/blob", bytes)).toEqual({
        byteLength: bytes.byteLength,
      });
      expect(await asyncHost.readBlob("async/blob")).toEqual(bytes);
      expect(
        await asyncHost.recordBlobThumbnail({
          mimeType: "image/webp",
          status: "ready",
          storageKey: "async/blob",
        }),
      ).toEqual({
        mimeType: "image/webp",
        status: "ready",
        storageKey: "async/blob",
      });
      expect(await asyncHost.getBlobThumbnail("async/blob")).not.toBeNull();
      expect(
        (await asyncHost.listBlobsNeedingThumbnails()).totalCount,
      ).toBeGreaterThanOrEqual(0);
      expect((await asyncHost.listBlobInfo()).totalCount).toBe(0);

      const exported = await asyncHost.exportBackup({
        password: "async-backup-pw",
      });
      const inspected = await asyncHost.inspectBackup(
        exported.bytes,
        "async-backup-pw",
      );
      expect(inspected.encrypted).toBe(true);
      expect(await asyncHost.deleteBlobThumbnail("async/blob")).toEqual({
        deleted: true,
        storageKey: "async/blob",
      });
      expect(await asyncHost.getBlobThumbnail("async/blob")).toBeNull();
      const restored = await asyncHost.restoreBackup(exported.bytes, {
        password: "async-backup-pw",
      });
      expect(restored.tableCount).toBeGreaterThan(0);
      await asyncHost.deleteBlob("async/blob");
      expect(await asyncHost.readBlob("async/blob")).toBeNull();

      // Streaming export/restore round-trip over CoreAsyncTransport.
      const beginExp = await asyncHost.beginBackupExport({
        password: "async-stream-pw",
      });
      const expChunks: Uint8Array[] = [];
      for (let i = 0; i < beginExp.chunkCount; i += 1) {
        expChunks.push(
          (await asyncHost.readBackupExportChunk(beginExp.sessionId, i)).bytes,
        );
      }
      expect(
        (await asyncHost.finishBackupExport(beginExp.sessionId)).completed,
      ).toBe(true);
      const beginRes = await asyncHost.beginBackupRestore({
        password: "async-stream-pw",
      });
      for (let i = 0; i < expChunks.length; i += 1) {
        const chunk = expChunks[i];
        if (chunk) {
          await asyncHost.appendBackupRestoreChunk(
            beginRes.sessionId,
            chunk,
            i,
          );
        }
      }
      expect(
        (await asyncHost.finishBackupRestore(beginRes.sessionId)).tableCount,
      ).toBeGreaterThan(0);

      expect(jsonMethods).toEqual([]);
      expect(protoCalls).toBeGreaterThanOrEqual(20);

      // Unmigrated methods continue routing over callJson cleanly.
      expect(await asyncHost.listContainers()).toEqual([]);
      expect(jsonMethods).toEqual(["listContainers"]);
    } finally {
      native.close();
    }
  });
});
