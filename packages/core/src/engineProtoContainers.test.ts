import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import {
  buildCreateChildContainerRequest,
  buildEnsureSystemContainerRequest,
  buildRenameContainerRequest,
  buildSetContainerIconRequest,
  buildSetPrimaryDocRequest,
} from "./engineProtoContainerMappers";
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

    const withWf = (
      lastWorkflowResult: MessageInitShape<
        typeof SyncStatusSchema
      >["lastWorkflowResult"],
    ) =>
      mapProtoSyncStatus(
        create(SyncStatusSchema, {
          lastWorkflowResult,
          lifecycle: SyncLifecycle.ACTIVE,
          realtimeState: RealtimeState.DISCONNECTED,
        }),
      ).lastWorkflowResult;

    expect(
      withWf({
        result: {
          case: "remoteWorkflow",
          value: {
            error: "conflict",
            errorCode: "conflict",
            kind: RemoteWorkflowKind.CONTAINER_DELETE_PURGE,
            ok: false,
            operation: "purgeContainer",
            requestId: 43n,
            serverMayHaveCommitted: true,
            status: 409,
          },
        },
      }),
    ).toEqual({
      error: "conflict",
      errorCode: "conflict",
      kind: "containerDeletePurge",
      ok: false,
      operation: "purgeContainer",
      requestId: 43,
      serverMayHaveCommitted: true,
      status: 409,
    });

    expect(
      withWf({
        result: {
          case: "documentPullPage",
          value: {
            ok: true,
            requestId: 44n,
            response: {
              contentKeyBundlesJson: ["{}"],
              documentId: "doc-1",
              pullPage: {
                hasMore: true,
                nextCursor: "cur-2",
                throughUpdateCount: 2n,
                throughUpdateId: "upd-2",
              },
              updatesJson: ['{"id":"upd-2"}'],
            },
          },
        },
      }),
    ).toEqual({
      kind: "documentPullPage",
      ok: true,
      requestId: 44,
      response: {
        acceptedOutgoingUpdateIds: [],
        commitLsn: null,
        commitLsnTracked: false,
        contentKeyBundles: [{}],
        documentId: "doc-1",
        pullPage: {
          hasMore: true,
          nextCursor: "cur-2",
          throughUpdateCount: 2,
          throughUpdateId: "upd-2",
        },
        updates: [{ id: "upd-2" }],
      },
    });

    expect(
      withWf({
        result: {
          case: "purgeProofFetch",
          value: {
            documentId: "doc-1",
            error: "missing proof",
            ok: false,
            requestId: 45n,
          },
        },
      }),
    ).toEqual({
      documentId: "doc-1",
      error: "missing proof",
      kind: "purgeProofFetch",
      ok: false,
      requestId: 45,
    });

    expect(
      withWf({
        result: {
          case: "containerProjectionsQuery",
          value: {
            ok: true,
            requestId: 46n,
            results: [
              {
                containerId: "c-1",
                item: {
                  case: "projection",
                  value: { projectionJson: '{"id":"c-1"}' },
                },
              },
            ],
          },
        },
      }),
    ).toEqual({
      kind: "containerProjectionsQuery",
      ok: true,
      requestId: 46,
      results: [
        {
          containerId: "c-1",
          kind: "projection",
          metadataDocument: null,
          metadataDocumentFailure: null,
          projection: { id: "c-1" },
        },
      ],
    });

    expect(
      withWf({
        result: {
          case: "documentAttachmentsList",
          value: {
            attachmentsJson: ['{"blobId":"b-1"}'],
            documentId: "doc-1",
            ok: true,
            requestId: 47n,
          },
        },
      }),
    ).toEqual({
      attachments: [{ blobId: "b-1" }],
      documentId: "doc-1",
      kind: "documentAttachmentsList",
      ok: true,
      requestId: 47,
    });
  });

  test("container mutation request builders always force the host runtimePeerSeed", () => {
    const h = "host-authoritative-seed";
    const c = "caller-injected-seed";
    const seeds = [
      buildSetPrimaryDocRequest({ containerId: "c-1", runtimePeerSeed: c }, h),
      buildCreateChildContainerRequest(
        { name: "Child", parentId: "root", runtimePeerSeed: c },
        h,
      ),
      buildEnsureSystemContainerRequest(
        {
          name: "Trash",
          organizationId: "org-1",
          parentId: "root",
          runtimePeerSeed: c,
          systemSlot: "trash",
        },
        h,
      ),
      buildRenameContainerRequest(
        { containerId: "c-1", name: "Renamed", runtimePeerSeed: c },
        h,
      ),
      buildSetContainerIconRequest(
        { containerId: "c-1", icon: "lucide:star", runtimePeerSeed: c },
        h,
      ),
    ];
    for (const req of seeds) {
      expect(req.runtimePeerSeed).toBe(h);
    }
  });
});
