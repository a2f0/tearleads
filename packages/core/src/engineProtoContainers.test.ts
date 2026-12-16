import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { mapProtoSyncStatus } from "./engineProtoSyncTypes";
import {
  ContainerTombstoneReason,
  createEngineProtoClients,
  RealtimeState,
  RemoteWorkflowKind,
  SyncHttpMethod,
  SyncLifecycle,
} from "./engineWasm";
import {
  captureCoreErrorCode,
  createBunSqliteAdapter,
  createMemoryBlobStore,
  loadEngineWasmModule,
  openMemoryEngineWasmHost,
} from "./engineWasm.testUtils";
import { EngineWasmHostImpl } from "./engineWasmHostImpl";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import { SyncStatusSchema } from "./generated/tearleads/engine/v1/sync_types_pb";
import { openNativeMemoryEngine } from "./native";

describe("EngineContainerService Protobuf parity and SyncStatus mapping", () => {
  test("WASM gates migrated container JSON methods off while EngineWasmHost and NativeEngineHost match over Protobuf", async () => {
    const { close, host } = await openMemoryEngineWasmHost();
    const native = openNativeMemoryEngine({
      runtimePeerSeed: "ctr-proto-native-seed",
    });
    try {
      for (const engine of [host, native]) {
        engine.migrateSchema();
        const root = engine.bootstrapLocalRootContainer({
          containerId: "root-c1",
          organizationId: "org-c1",
        });
        expect(root).toEqual({ containerId: "root-c1", created: true });

        const created = engine.createChildContainer({
          containerId: "child-c1",
          icon: "lucide:folder",
          name: "Work",
          organizationId: "org-c1",
          parentId: "root-c1",
        });
        expect(created.container.name).toBe("Work");
        expect(created.intentEnqueued).toBe(true);

        const summary = engine.getContainer("child-c1");
        expect(summary?.displayName).toBe("Work");
        expect(summary?.syncState).toBe("pending");
        expect(engine.listContainers("org-c1")).toHaveLength(2);
        expect(engine.listChildContainers("root-c1")).toHaveLength(1);
        expect(engine.searchContainers("Work")).toEqual(["child-c1"]);

        const renamed = engine.renameContainer({
          containerId: "child-c1",
          name: "Team Work",
        });
        expect(renamed.container.name).toBe("Team Work");
        const iconed = engine.setContainerIcon({
          containerId: "child-c1",
          icon: "lucide:star",
        });
        expect(iconed.container.icon).toBe("lucide:star");

        const trash = engine.ensureSystemContainer({
          deferRemoteSync: true,
          name: "Trash",
          organizationId: "org-c1",
          parentId: "root-c1",
          systemSlot: "trash",
        });
        expect(trash.created).toBe(true);

        engine.upsertContainer({
          displayName: "Synced Folder",
          id: "synced-c1",
          metadataDocumentId: "meta-synced-c1",
          organizationId: "org-c1",
          parentId: "root-c1",
          serverCreatedAt: "2026-12-15T00:00:00.000Z",
          serverUpdatedAt: "2026-12-15T00:00:00.000Z",
        });
        const moved = engine.moveContainer("synced-c1", trash.container.id);
        expect(moved.moved).toBe(true);
        const cancelled = engine.cancelContainerMove("synced-c1");
        expect(cancelled.cancelled).toBe(true);
        expect(cancelled.restoredParentId).toBe("root-c1");

        const tomb = engine.recordContainerTombstone(
          "child-c1",
          "access_revoked",
        );
        expect(tomb.reason).toBe("access_revoked");
        expect(tomb.generation).toBe(1);

        expect(engine.listRecoveryFolders()).toEqual([]);
        expect(engine.deleteContainer("child-c1")).toMatchObject({
          containerId: "child-c1",
          deleted: true,
          mode: "local",
        });
        expect(engine.emptyTrash(trash.container.id)).toMatchObject({
          mode: "local",
          rootContainerId: trash.container.id,
        });
        expect(engine.purgeContainer(trash.container.id)).toMatchObject({
          mode: "local",
          rootContainerId: trash.container.id,
        });
      }

      // Lone UTF-16 surrogate rejected client-side before wire dispatch.
      const clients = createEngineProtoClients(host.protoTransport());
      expect(
        captureCoreErrorCode(() =>
          clients.containers.getContainer({ id: "bad\uD800id" }),
        ),
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(
        captureCoreErrorCode(() =>
          clients.containers.recordContainerTombstone({
            containerId: "root-c1",
            reason: ContainerTombstoneReason.UNSPECIFIED,
          }),
        ),
      ).toBe(ErrorCode.INVALID_ARGUMENT);
    } finally {
      native.close();
      close();
    }
  });

  test("wasm32 JSON dispatcher rejects migrated container methods as unknown_method", async () => {
    const wasmModule = await loadEngineWasmModule();
    const db = new Database(":memory:");
    const impl = new EngineWasmHostImpl({
      blobs: createMemoryBlobStore(),
      database: createBunSqliteAdapter(db),
      wasmModule,
    });
    try {
      for (const method of [
        "bootstrapLocalRootContainer",
        "getContainer",
        "listContainers",
        "listChildContainers",
        "upsertContainer",
        "deleteContainers",
        "searchContainers",
        "recordContainerTombstone",
        "setContainerPrimaryDocument",
        "listRecoveryFolders",
        "discardRecoveryFolder",
        "createChildContainer",
        "ensureSystemContainer",
        "renameContainer",
        "setContainerIcon",
        "moveContainer",
        "cancelContainerMove",
        "discardBlockedContainerCreate",
        "deleteContainer",
        "purgeContainer",
        "emptyTrash",
      ]) {
        expect(() => impl.callJson(method, {})).toThrow(/unknown_method/i);
      }
    } finally {
      impl.dispose();
      db.close();
    }
  });

  test("mapProtoSyncStatus decodes all HostEffect variants and SyncWorkflowResult kinds losslessly", () => {
    const rawBody = new Uint8Array([1, 2, 3, 4]);
    const wsBin = new Uint8Array([9, 8, 7]);
    const status = create(SyncStatusSchema, {
      authenticated: true,
      credentialsInstalled: true,
      discoveryHttpInFlight: false,
      effects: [
        {
          effect: {
            case: "sendHttp",
            value: {
              body: rawBody,
              headers: [{ name: "authorization", value: "Bearer tok" }],
              method: SyncHttpMethod.DELETE,
              requestId: 42n,
              url: "https://api.example/containers/c1",
            },
          },
        },
        {
          effect: {
            case: "connectWebSocket",
            value: { url: "wss://api.example/ws" },
          },
        },
        {
          effect: {
            case: "sendWebSocket",
            value: { frame: { case: "text", value: '{"op":"ping"}' } },
          },
        },
        {
          effect: {
            case: "sendWebSocket",
            value: { frame: { case: "binary", value: wsBin } },
          },
        },
        {
          effect: {
            case: "closeWebSocket",
            value: { code: 1000, reason: "done" },
          },
        },
        {
          effect: {
            case: "scheduleTimer",
            value: { delayMs: 250n, timerId: 7n },
          },
        },
        {
          effect: { case: "cancelTimer", value: { timerId: 7n } },
        },
        {
          effect: {
            case: "invalidateSlices",
            value: { sliceKeys: ["explorer", "sync-queues"] },
          },
        },
      ],
      lastLaneErrors: { "doc:d1": "timeout" },
      lastWorkflowResult: {
        result: {
          case: "remoteWorkflow",
          value: {
            dataJson: '{"deleted":true}',
            kind: RemoteWorkflowKind.CONTAINER_DELETE_PURGE,
            ok: true,
            operation: "deleteContainer",
            requestId: 42n,
            sensitiveResultAvailable: true,
          },
        },
      },
      lifecycle: SyncLifecycle.ACTIVE,
      organizationMemberships: [
        {
          isPersonalOrganizationOwner: true,
          leaveRequestedAt: undefined,
          organizationId: "org-1",
          syncPaused: false,
        },
      ],
      organizationMembershipsRevision: "rev-1",
      pendingAttachmentSyncs: [{ documentId: "doc-a", localId: "loc-a" }],
      pendingDocumentSyncs: [{ documentId: "doc-d", localId: "loc-d" }],
      pendingHttpRequestId: 42n,
      primaryAttention: "billing_paused",
      realtimeState: RealtimeState.ACKNOWLEDGED,
      rootListingConfirmed: true,
      rootListingConfirmedAt: "2026-12-16T00:00:00.000Z",
      rootListingConfirmedGeneration: 3n,
      rootRefreshInProgress: false,
      treeReady: true,
    });

    const mapped = mapProtoSyncStatus(status);
    expect(mapped.lifecycle).toBe("active");
    expect(mapped.realtimeState).toBe("acknowledged");
    expect(mapped.pendingHttpRequestId).toBe(42);
    expect(mapped.lastLaneErrors).toEqual({ "doc:d1": "timeout" });
    expect(mapped.effects).toHaveLength(8);
    expect(mapped.effects[0]).toEqual({
      body: rawBody,
      headers: [{ name: "authorization", value: "Bearer tok" }],
      method: "DELETE",
      requestId: 42,
      type: "sendHttp",
      url: "https://api.example/containers/c1",
    });
    expect(mapped.effects[3]).toEqual({
      bytes: wsBin,
      text: null,
      type: "sendWebSocket",
    });
    expect(mapped.lastWorkflowResult).toEqual({
      data: { deleted: true },
      kind: "containerDeletePurge",
      ok: true,
      operation: "deleteContainer",
      requestId: 42,
      sensitiveResultAvailable: true,
    });
  });
});
