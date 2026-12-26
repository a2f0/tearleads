import { describe, expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  createAsyncEngineHost,
  createAsyncEngineProtoClients,
} from "./engineWasm";
import { runProtocGenTearleads } from "./engineWasm.testUtils";
import {
  ErrorCode,
  RpcResponseSchema,
} from "./generated/tearleads/core/v1/rpc_pb";
import {
  ReadBlobRequestSchema,
  ReadBlobResponseSchema,
} from "./generated/tearleads/engine/v1/blobs_pb";
import { file_tearleads_engine_v1_system } from "./generated/tearleads/engine/v1/system_pb";
import { openNativeMemoryEngine } from "./native";
import { callCoreRpcAsync, TearleadsCoreError } from "./rpc";
import type { CoreAsyncTransport } from "./transport";

describe("async engine Protobuf transport (CoreAsyncTransport)", () => {
  test("createAsyncEngineHost and createAsyncEngineProtoClients route migrated RPCs over CoreAsyncTransport", async () => {
    const native = openNativeMemoryEngine({
      runtimePeerSeed: "async-proto-seed",
    });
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
        asyncTransport,
        "async-proto-seed",
      );

      expect((await asyncHost.version()).tableCount).toBe(89);
      expect((await asyncHost.migrateSchema()).schemaVersion).toBe(30);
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
          rendererVersion: 1,
          status: "ready",
          storageKey: "async/blob",
        }),
      ).toEqual({
        attemptCount: 0,
        mimeType: "image/webp",
        nextRetryAtMs: null,
        rendererVersion: 1,
        status: "ready",
        storageKey: "async/blob",
      });
      expect(await asyncHost.getBlobThumbnail("async/blob")).not.toBeNull();
      expect(await asyncHost.clearBlobThumbnails()).toEqual({
        clearedCount: 1,
      });
      expect(await asyncHost.getBlobThumbnail("async/blob")).toBeNull();
      await asyncHost.recordBlobThumbnail({
        mimeType: "image/webp",
        status: "ready",
        storageKey: "async/blob",
      });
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

      // Container CRUD, search, recovery, and device-first mutations
      // route over binary Protobuf with zero JSON calls.
      const root = await asyncHost.bootstrapLocalRootContainer({
        containerId: "async-root",
        organizationId: "org-async",
      });
      expect(root).toEqual({ containerId: "async-root", created: true });
      const created = await asyncHost.createChildContainer({
        name: "Async Folder",
        organizationId: "org-async",
        parentId: "async-root",
      });
      expect(created.container.name).toBe("Async Folder");
      expect(await asyncHost.listContainers("org-async")).toHaveLength(2);
      const explorer = await asyncHost.getSliceSnapshot("explorer", {
        searchQuery: "Async",
      });
      expect(explorer.state.searchContainerIds).toEqual([created.container.id]);
      const renamed = await asyncHost.renameContainer({
        containerId: created.container.id,
        name: "Renamed Async Folder",
      });
      expect(renamed.container.name).toBe("Renamed Async Folder");
      const iconSet = await asyncHost.setContainerIcon({
        containerId: created.container.id,
        icon: "lucide:folder",
      });
      expect(iconSet.container.icon).toBe("lucide:folder");
      const sysTrash = await asyncHost.ensureSystemContainer({
        deferRemoteSync: true,
        name: "Trash",
        organizationId: "org-async",
        parentId: "async-root",
        systemSlot: "trash",
      });
      expect(sysTrash.created).toBe(true);
      await asyncHost.upsertContainer({
        displayName: "Async Synced",
        id: "async-synced",
        metadataDocumentId: "meta-async-synced",
        organizationId: "org-async",
        parentId: "async-root",
        serverCreatedAt: "2026-12-15T00:00:00.000Z",
        serverUpdatedAt: "2026-12-15T00:00:00.000Z",
      });
      const moved = await asyncHost.moveContainer(
        "async-synced",
        sysTrash.container.id,
      );
      expect(moved.moved).toBe(true);
      const cancelled = await asyncHost.cancelContainerMove("async-synced");
      expect(cancelled.cancelled).toBe(true);
      expect(cancelled.container.parentId).toBe("async-root");
      expect(await asyncHost.listRecoveryFolders()).toEqual([]);
      const deletedLocal = await asyncHost.deleteContainer(
        created.container.id,
      );
      expect(deletedLocal).toMatchObject({ deleted: true, mode: "local" });
      expect(await asyncHost.getContainer(created.container.id)).toBeNull();
      const emptyTrashRes = await asyncHost.emptyTrash(sysTrash.container.id);
      expect(emptyTrashRes).toMatchObject({ mode: "local" });

      // Document & session RPCs also route over CoreAsyncTransport with 0 JSON calls.
      const savedDoc = await asyncHost.saveDocument({
        containerId: "async-root",
        documentKind: "note",
        localId: "async-doc-1",
        organizationId: "org-async",
        text: "Hello async proto",
      });
      expect(savedDoc.title).toBe("Hello async proto");
      expect((await asyncHost.readDocument("async-doc-1")).text).toBe(
        "Hello async proto",
      );
      expect(await asyncHost.listDocuments("async-root")).toHaveLength(1);
      expect(await asyncHost.listDocumentContainerLinks("async-doc-1")).toEqual(
        ["async-root"],
      );
      expect(await asyncHost.listDocumentHistory("async-doc-1")).toHaveLength(
        1,
      );
      const sess = await asyncHost.openDocumentSession({
        localId: "async-doc-1",
      });
      expect(sess.text).toBe("Hello async proto");
      const edited = await asyncHost.applyDocumentSessionEdit({
        edit: { kind: "setText", text: "Updated async proto" },
        localId: "async-doc-1",
      });
      expect(edited.text).toBe("Updated async proto");
      expect(
        (await asyncHost.inspectDocumentHistory({ localId: "async-doc-1" }))
          .stopCount,
      ).toBeGreaterThanOrEqual(1);
      expect(
        (await asyncHost.inspectDocumentBlame({ localId: "async-doc-1" })).blame
          .documentKind,
      ).toBe("note");
      expect((await asyncHost.closeDocumentSession("async-doc-1")).closed).toBe(
        true,
      );
      expect((await asyncHost.runIndexBackfillBatch()).done).toBe(true);
      expect(
        (await asyncHost.loadDocumentSummary("async-doc-1"))?.security,
      ).toMatchObject({ peerPreemptionCount: 0 });
      expect(
        await asyncHost.loadDocumentSyncState("async-doc-1"),
      ).toMatchObject({ pendingUpdateCount: 2, status: "pending" });
      expect(
        (await asyncHost.deleteDocument("async-doc-1", { force: true }))
          .deleted,
      ).toBe(true);

      // Query + Org Protobuf methods also route over CoreAsyncTransport with zero JSON calls.
      expect((await asyncHost.listAllDocuments()).totalCount).toBe(0);
      expect(
        await asyncHost.listItemWindow({
          containerId: null,
          limit: 10,
          offset: 0,
          sort: { direction: "asc", key: "type" },
        }),
      ).toEqual({ items: [], totalCount: 0 });
      expect(await asyncHost.loadDocumentSummary("missing-doc")).toBeNull();
      expect(await asyncHost.findDocumentSummary("missing-doc")).toBeNull();
      expect(await asyncHost.digestDocuments()).toEqual([]);
      expect(await asyncHost.digestDocumentFolders()).toEqual([]);
      expect(await asyncHost.searchDocuments("async")).toEqual([]);
      expect(
        (
          await asyncHost.searchDocumentsDetailed({
            allowEmptyQuery: true,
            query: "",
            scope: "global",
          })
        ).totalCount,
      ).toBeGreaterThanOrEqual(0);
      expect(await asyncHost.queryCalendar("2026-01-01", "2026-12-31")).toEqual(
        [],
      );
      expect(
        (
          await asyncHost.queryCalendarDetailed({
            endDate: "2026-12-31",
            startDate: "2026-01-01",
          })
        ).items,
      ).toEqual([]);
      expect((await asyncHost.listCalendarSources()).sources).toEqual([]);
      expect(await asyncHost.listContacts()).toEqual([]);
      expect(await asyncHost.listContactIdentityCandidates()).toEqual([]);
      expect(
        (await asyncHost.listPendingWrites()).totalCount,
      ).toBeGreaterThanOrEqual(1);
      expect(await asyncHost.listPendingDownloads()).toEqual([]);
      expect(await asyncHost.listDownloadHistory()).toEqual([]);
      expect(await asyncHost.clearDownloadHistory()).toEqual({
        cleared: false,
      });
      expect(await asyncHost.dismissLocalSyncNotice("missing")).toEqual({
        dismissed: false,
        id: "missing",
      });
      expect(await asyncHost.getBoundUserId("api.example", "fp-1")).toBeNull();
      expect(
        (await asyncHost.listLocalOrganizations()).length,
      ).toBeGreaterThanOrEqual(1);
      expect((await asyncHost.getOrgReadModel("org-1")).organizationId).toBe(
        "org-1",
      );
      expect(
        (await asyncHost.listOrgSyncPauses()).pausedOrganizationIds,
      ).toEqual([]);
      expect(await asyncHost.setOrgSyncPause("org-1", true)).toEqual({
        organizationId: "org-1",
        paused: true,
        pausedCount: 1,
      });
      expect(await asyncHost.listLocalIntents()).toMatchObject([
        {
          holdKind: "cancelled",
          lane: "container.move",
          subjectId: "async-synced",
          syncStatus: "pending",
          targetContainerId: "async-root",
        },
      ]);
      expect(await asyncHost.listLocalSyncNotices()).toEqual([]);
      expect(
        await asyncHost.recordSecurityIncident({
          code: "async_test",
          evidenceHashes: { digest: "sha256:abcd" },
          objectId: "doc-1",
          objectKind: "document",
          operation: "verify",
          organizationId: "org-1",
          trustDomain: "api.example",
        }),
      ).toMatchObject({ code: "async_test", organizationId: "org-1" });
      expect(await asyncHost.listSecurityIncidents()).toHaveLength(1);
      expect(
        await asyncHost.getDeviceEnrollment("api.example", "u-1"),
      ).toBeNull();
      expect(
        (await asyncHost.measureOrgDeviceDataUsage("org-1")).organizationId,
      ).toBe("org-1");

      // Slice, sync, and remote workflow methods also route over CoreAsyncTransport with zero JSON calls.
      expect((await asyncHost.getSliceSnapshot("runtime")).slice).toBe(
        "runtime",
      );
      expect((await asyncHost.getSliceSnapshot("contacts")).slice).toBe(
        "contacts",
      );
      const initRes = await asyncHost.syncInit({
        apiOrigin: "https://api.example",
        deviceId: "dev-async",
        userId: "u-async",
      });
      expect(initRes.lifecycle).toBe("active");
      expect(
        (
          await asyncHost.syncSetSession({
            issuedAtMs: 1_775_044_800_000,
            token: "tok-async",
            userId: "u-async",
          })
        ).authenticated,
      ).toBe(true);
      expect((await asyncHost.syncStatus()).authenticated).toBe(true);
      expect(
        (await asyncHost.clearRemoteSyncState({ organizationId: "org-1" }))
          .resetDocumentCount,
      ).toBe(0);
      expect(
        await asyncHost.takeRemoteWorkflowResult(99, "claim-token-00000001"),
      ).toEqual({ found: false, workflowId: 99 });
      expect(
        (await asyncHost.syncLogout({ revokeSession: false })).lifecycle,
      ).toBe("logged_out");

      expect(protoCalls).toBeGreaterThanOrEqual(78);
    } finally {
      native.close();
    }
  });

  test("callCoreRpcAsync zeroes wire buffers after settlement on resolve, reject, RPC error, and malformed wire", async () => {
    const native = openNativeMemoryEngine({
      runtimePeerSeed: "async-zeroize-seed",
    });
    const secretPayload = new TextEncoder().encode("top-secret-async-blob");
    const callReadBlob = (transport: CoreAsyncTransport) =>
      callCoreRpcAsync(
        transport,
        "tearleads.engine.v1.EngineBlobService/ReadBlob",
        ReadBlobRequestSchema,
        ReadBlobResponseSchema,
        { storageKey: "zero/blob" },
      );
    try {
      native.writeBlob("zero/blob", secretPayload);

      // 1. Resolved dispatch: buffers stay live until dispatch settles, then are
      //    zeroized while detached decoded Uint8Array fields remain intact.
      let capturedReq: Uint8Array | undefined;
      let resolveDispatch: ((bytes: Uint8Array) => void) | undefined;
      const pending = callReadBlob({
        dispatch(requestBytes) {
          capturedReq = requestBytes;
          return new Promise<Uint8Array>((resolvePromise) => {
            resolveDispatch = resolvePromise;
          });
        },
      });
      expect(capturedReq?.some((b) => b !== 0)).toBe(true);
      const rawResp = native.callRawProto(capturedReq ?? new Uint8Array(0));
      resolveDispatch?.(rawResp);
      const decoded = await pending;
      expect(decoded.data).toEqual(secretPayload);
      expect(capturedReq?.every((b) => b === 0)).toBe(true);
      expect(rawResp.every((b) => b === 0)).toBe(true);

      // 2-4. Rejected dispatch, RPC error response, and malformed wire response
      //      all zeroize request (and any response) wire buffers on settlement.
      const errorCases: ReadonlyArray<{
        readonly dispatch: () => Promise<Uint8Array>;
        readonly expectedError: string | typeof TearleadsCoreError | undefined;
      }> = [
        {
          dispatch: async () => {
            throw new Error("bridge offline");
          },
          expectedError: "bridge offline",
        },
        {
          dispatch: async () =>
            toBinary(
              RpcResponseSchema,
              create(RpcResponseSchema, {
                result: {
                  case: "error",
                  value: {
                    code: ErrorCode.NOT_FOUND,
                    message: "missing key",
                  },
                },
              }),
            ),
          expectedError: TearleadsCoreError,
        },
        {
          dispatch: async () =>
            new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0x01]),
          expectedError: undefined,
        },
      ];
      for (const testCase of errorCases) {
        let reqBuf: Uint8Array | undefined;
        let respBuf: Uint8Array | undefined;
        const call = callReadBlob({
          async dispatch(requestBytes) {
            reqBuf = requestBytes;
            respBuf = await testCase.dispatch();
            return respBuf;
          },
        });
        if (testCase.expectedError !== undefined) {
          await expect(call).rejects.toThrow(testCase.expectedError);
        } else {
          await expect(call).rejects.toThrow();
        }
        expect(reqBuf?.every((b) => b === 0)).toBe(true);
        if (respBuf !== undefined) {
          expect(respBuf.every((b) => b === 0)).toBe(true);
        }
      }
    } finally {
      native.close();
    }
  });

  test("protocGenTearleads emits AsyncEngine*ServiceClient with async only on guarded methods", () => {
    const content = runProtocGenTearleads(
      file_tearleads_engine_v1_system.proto,
    );
    expect(content).toContain(
      "export interface AsyncEngineSystemServiceClient",
    );
    expect(content).toContain(
      "export function createAsyncEngineSystemServiceClient(transport: CoreAsyncTransport)",
    );
    expect(content).toContain("Promise<GetVersionResponse>");
    expect(content).toContain("callCoreRpcAsync(");
    // Guarded method emits `async` so assertWellFormedString rejects instead of throwing synchronously.
    expect(content).toContain("async installBlobKey(request) {");
    // Unguarded method returns the callCoreRpcAsync Promise directly without redundant `async`.
    expect(content).not.toContain("async getVersion(request)");
  });
});
