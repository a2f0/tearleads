import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { EngineDomainMethods } from "./engineCommandTypes";
import {
  buildSeedLocalContinuityRequest,
  buildSeedLocalSyncRefusalsRequest,
} from "./engineProtoRemoteMappers";
import { buildSyncInstallCredentialsRequest } from "./engineProtoSyncMappers";
import type { EngineSliceMethods } from "./engineSliceTypes";
import { createAsyncEngineHost } from "./engineWasm";
import {
  createBunSqliteAdapter,
  createMemoryBlobStore,
  loadEngineWasmModule,
  openMemoryEngineWasmHost,
} from "./engineWasm.testUtils";
import { encodeBase64 } from "./engineWasmCodec";
import { EngineWasmHostImpl } from "./engineWasmHostImpl";
import type { EngineWasmSyncMethods } from "./engineWasmSyncTypes";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import { openNativeMemoryEngine } from "./native";
import { createNativeCoreTransport } from "./nativeCore";
import { createPqcClient } from "./pqcClient";
import { TearleadsCoreError } from "./rpc";

type FullSyncHost = EngineDomainMethods &
  EngineSliceMethods &
  EngineWasmSyncMethods;

function generateMlDsaKeypair(): {
  readonly publicKeyBase64: string;
  readonly secretKeyBase64: string;
} {
  const pqc = createPqcClient(createNativeCoreTransport());
  const kp = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(0x5a) });
  return {
    publicKeyBase64: encodeBase64(kp.publicKey),
    secretKeyBase64: encodeBase64(kp.secretKey),
  };
}

function runAllTenSliceSnapshots(engine: FullSyncHost): void {
  engine.migrateSchema();
  const root = engine.bootstrapLocalRootContainer({
    containerId: "root-sr",
    organizationId: "org-sr",
  }).containerId;
  engine.saveDocument({
    containerId: root,
    documentKind: "note",
    localId: "doc-sr",
    organizationId: "org-sr",
    text: "Slice Proto Coverage\nBody line",
  });

  const rt = engine.getSliceSnapshot("runtime");
  expect(rt.slice).toBe("runtime");
  expect(rt.state.tableCount).toBe(76);

  const ex = engine.getSliceSnapshot("explorer", {
    containerId: root,
    limit: 20,
    organizationId: "org-sr",
    searchQuery: "Coverage",
  });
  expect(ex.slice).toBe("explorer");
  expect(ex.state.containers).toHaveLength(1);
  expect(ex.state.documents).toHaveLength(1);
  expect(ex.state.searchDocumentIds).toEqual(["doc-sr"]);

  const ds = engine.getSliceSnapshot("document-session", { localId: "doc-sr" });
  expect(ds.state.document?.localId).toBe("doc-sr");
  expect(ds.state.containerIds).toEqual([root]);

  const dh = engine.getSliceSnapshot("document-history", {
    includePayloads: false,
    limit: 10,
    localId: "doc-sr",
  });
  expect(dh.state.localId).toBe("doc-sr");
  expect(dh.state.updates).toHaveLength(1);

  expect(
    engine.getSliceSnapshot("calendar", {
      endDate: "2026-12-31",
      startDate: "2026-01-01",
    }).state.items,
  ).toEqual([]);
  expect(engine.getSliceSnapshot("sync-queues").state.intents).toEqual([]);
  expect(
    engine.getSliceSnapshot("org-manager", { organizationId: "org-sr" }).state
      .readModel?.organizationId,
  ).toBe("org-sr");
  const fav = engine.getSliceSnapshot("favorites", {
    containerIds: [root],
    documentLocalIds: ["doc-sr"],
  });
  expect(fav.state.containers).toHaveLength(1);
  expect(fav.state.documents).toHaveLength(1);
  expect(engine.getSliceSnapshot("contacts").state.contacts).toEqual([]);
  expect(engine.getSliceSnapshot("system-monitor").state.tableCount).toBe(76);
}

function drainPendingHttp(engine: FullSyncHost): void {
  for (let i = 0; i < 8; i += 1) {
    const reqId = engine.syncStatus().pendingHttpRequestId;
    if (reqId === null) return;
    engine.syncDeliverHttpError(reqId, "abort");
  }
}

function runSyncAndRemoteWorkflows(
  engine: FullSyncHost,
  keys: { readonly publicKeyBase64: string; readonly secretKeyBase64: string },
): void {
  const init = engine.syncInit({
    apiOrigin: "https://api.example",
    appKind: "documents",
    deviceId: "dev-sr",
    userId: "alice",
  });
  expect(init.lifecycle).toBe("active");
  const sess = engine.syncSetSession({
    issuedAtMs: 1_775_044_800_000,
    loginWsTicket: { issuedAtMs: 1_775_044_800_000, ticket: "ws-sr" },
    token: "tok-sr",
    userId: "alice",
  });
  expect(sess.authenticated).toBe(true);

  const creds = engine.syncInstallCredentials({
    author: {
      organizationId: "org-sr",
      signerDeviceId: "dev-sr",
      signerPublicKeyBase64: keys.publicKeyBase64,
      signerSecretKeyBase64: keys.secretKeyBase64,
      signerUserId: "alice",
    },
    knownKeks: { "epoch-1": encodeBase64(new Uint8Array(32).fill(0x42)) },
  });
  expect(creds.credentialsInstalled).toBe(true);

  drainPendingHttp(engine);
  const pull = engine.syncPullDocumentPage({
    contentKeyEpoch: 1,
    documentId: "srv-doc-sr",
    expectedLinkSetManifestHash: "a".repeat(64),
    expectedTargetHash: "b".repeat(64),
  });
  expect(pull.pendingHttpRequestId).not.toBeNull();
  drainPendingHttp(engine);

  expect(
    engine.syncFetchPurgeProof("srv-doc-sr").pendingHttpRequestId,
  ).not.toBeNull();
  drainPendingHttp(engine);

  expect(
    engine.syncListDocumentAttachments("srv-doc-sr").pendingHttpRequestId,
  ).not.toBeNull();
  drainPendingHttp(engine);

  expect(
    engine.syncQueryContainerProjections(["root-sr"], false, true)
      .pendingHttpRequestId,
  ).not.toBeNull();
  drainPendingHttp(engine);

  const authWf = engine.remoteAuthWorkflow({ operation: "twoFactorStatus" });
  expect(authWf.pendingHttpRequestId).not.toBeNull();
  drainPendingHttp(engine);

  const rootWf = engine.remoteRootAdmin({
    isRoot: true,
    operation: "listJobs",
  });
  expect(rootWf.pendingHttpRequestId).not.toBeNull();
  drainPendingHttp(engine);

  expect(engine.syncRequestCrawl().lifecycle).toBe("active");
  expect(
    engine.syncRefreshRootLane({ confirmRootChildListing: true }).lifecycle,
  ).toBe("active");
  expect(
    engine.syncRequestDocumentSync("doc-sr", "srv-doc-sr", false).lifecycle,
  ).toBe("active");
  expect(
    engine.syncRequestAttachmentSync("doc-sr", "srv-doc-sr").lifecycle,
  ).toBe("active");
  expect(engine.syncStatus().credentialsInstalled).toBe(true);
  expect(engine.syncStep().lifecycle).toBe("active");
  expect(
    engine.syncDeliverHttpResponse(999, {
      body: new Uint8Array([0x7b, 0x7d]),
      headers: [{ name: "content-type", value: "application/json" }],
      status: 200,
    }).lifecycle,
  ).toBe("active");
  expect(engine.syncDeliverHttpError(999, "offline").lifecycle).toBe("active");
  expect(engine.syncOnWsOpen().lifecycle).toBe("active");
  expect(engine.syncOnWsFrame("{}").lifecycle).toBe("active");
  expect(engine.syncOnWsClose(1000).lifecycle).toBe("active");
  expect(engine.syncOnTimer(1).lifecycle).toBe("active");
  expect(engine.syncSetOnline(false).lifecycle).toBe("active");
  expect(engine.syncSetOnline(true).lifecycle).toBe("active");

  expect(engine.takeRemoteWorkflowResult(42, "claim-token-00000001")).toEqual({
    found: false,
    workflowId: 42,
  });
  expect(
    engine.clearRemoteSyncState({ organizationId: "org-sr" })
      .resetDocumentCount,
  ).toBeGreaterThanOrEqual(0);
  expect(() =>
    engine.unwrapContainerKeks({ projection: { invalid: true } }),
  ).toThrow(TearleadsCoreError);

  // Local seeding is opt-in via allowLocalSeeding: true.
  const seeded = engine.seedLocalSyncRefusals({
    includeLocalSyncNotice: true,
    organizationId: "org-sr",
    rootId: "root-sr",
    signingPrivateKeyBase64: keys.secretKeyBase64,
  });
  expect(seeded.fixtureCount).toBeGreaterThan(0);
  expect(seeded.noticeId).not.toBeNull();

  expect(engine.syncLogout({ revokeSession: false }).lifecycle).toBe(
    "logged_out",
  );
}

describe("EngineSliceService/GetSliceSnapshot, EngineSyncService, and EngineRemoteWorkflowService", () => {
  const keys = generateMlDsaKeypair();

  test("WASM host executes all slice, sync, and remote RPCs over Protobuf", async () => {
    const { close, host } = await openMemoryEngineWasmHost({
      allowLocalSeeding: true,
    });
    try {
      runAllTenSliceSnapshots(host);
      runSyncAndRemoteWorkflows(host, keys);
    } finally {
      close();
    }
  });

  test("Native host executes all slice, sync, and remote RPCs over Protobuf", () => {
    const engine = openNativeMemoryEngine({ allowLocalSeeding: true });
    try {
      runAllTenSliceSnapshots(engine);
      runSyncAndRemoteWorkflows(engine, keys);
    } finally {
      engine.close();
    }
  });

  test("Async host routes all slice, sync, remote, and seed RPCs over CoreAsyncTransport with 0 JSON calls", async () => {
    const native = openNativeMemoryEngine({
      allowLocalSeeding: true,
      runtimePeerSeed: "async-sr-seed",
    });
    const jsonCalls: string[] = [];
    let protoCalls = 0;
    try {
      const host = createAsyncEngineHost(
        async (method) => {
          jsonCalls.push(method);
          throw new Error(`unexpected JSON call: ${method}`);
        },
        "async-sr-seed",
        {
          async dispatch(req) {
            protoCalls += 1;
            return native.callRawProto(req);
          },
        },
      );
      await host.migrateSchema();
      await host.bootstrapLocalRootContainer({
        containerId: "root-asr",
        organizationId: "org-asr",
      });
      expect((await host.getSliceSnapshot("explorer")).slice).toBe("explorer");
      expect((await host.getSliceSnapshot("sync-queues")).slice).toBe(
        "sync-queues",
      );
      expect(
        (
          await host.syncInit({
            apiOrigin: "https://api.example",
            deviceId: "dev-asr",
            userId: "alice",
          })
        ).lifecycle,
      ).toBe("active");
      expect(
        (
          await host.syncSetSession({
            issuedAtMs: 1_775_044_800_000,
            token: "tok-asr",
            userId: "alice",
          })
        ).authenticated,
      ).toBe(true);
      const seeded = await host.seedLocalSyncRefusals({
        organizationId: "org-asr",
        rootId: "root-asr",
        signingPrivateKeyBase64: keys.secretKeyBase64,
      });
      expect(seeded.fixtureCount).toBeGreaterThan(0);
      expect(jsonCalls).toEqual([]);
      expect(protoCalls).toBeGreaterThanOrEqual(7);
    } finally {
      native.close();
    }
  });

  test("wasm32 rejects all legacy JSON command methods via EngineWasmHostImpl.callJson", async () => {
    const wasmModule = await loadEngineWasmModule();
    const db = new Database(":memory:");
    const impl = new EngineWasmHostImpl({
      blobs: createMemoryBlobStore(),
      database: createBunSqliteAdapter(db),
      wasmModule,
    });
    try {
      const retiredJsonMethods = [
        "version",
        "listAllDocuments",
        "searchDocuments",
        "queryCalendar",
        "listContacts",
        "getOrgReadModel",
        "listLocalIntents",
        "getPolicyJournalStatus",
        "getSliceSnapshot",
        "syncInit",
        "syncStatus",
        "syncDeliverHttpResponse",
        "clearRemoteSyncState",
        "unwrapContainerKeks",
        "remoteAuthWorkflow",
        "takeRemoteWorkflowResult",
        "seedLocalContinuity",
        "seedLocalSyncRefusals",
        "seedVerifyLocal",
      ];
      for (const method of retiredJsonMethods) {
        expect(() => impl.callJson(method, {})).toThrow(/unknown_method/i);
      }
    } finally {
      impl.dispose();
      db.close();
    }
  });

  test("mappers reject mismatched blob override and non-canonical secret keys cleanly", () => {
    expect(() =>
      buildSeedLocalContinuityRequest({
        assets: {},
        blobKeyBase64: encodeBase64(new Uint8Array(32).fill(1)),
        organizationId: "org-1",
        rootId: "root-1",
        signingPrivateKeyBase64: keys.secretKeyBase64,
        writerUserId: "alice",
      }),
    ).toThrow(TearleadsCoreError);

    expect(() =>
      buildSeedLocalSyncRefusalsRequest({
        organizationId: "org-1",
        rootId: "root-1",
        signingPrivateKeyBase64: "not-valid-b64!",
      }),
    ).toThrow(TearleadsCoreError);

    try {
      buildSyncInstallCredentialsRequest(
        {
          author: {
            organizationId: "org-1",
            signerDeviceId: "dev-1",
            signerPublicKeyBase64: keys.publicKeyBase64,
            signerSecretKeyBase64: "bad!",
            signerUserId: "alice",
          },
        },
        "seed",
      );
      expect.unreachable("expected invalid base64 rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(TearleadsCoreError);
      if (err instanceof TearleadsCoreError) {
        expect(err.code).toBe(ErrorCode.INVALID_ARGUMENT);
      }
    }

    // Runtime `{ useEnrolledDeviceSigner: false, ...explicitKeys }` must not drop explicit keys.
    const explicitWithFalseFlag = JSON.parse(
      JSON.stringify({
        organizationId: "org-1",
        signerDeviceId: "dev-1",
        signerPublicKeyBase64: keys.publicKeyBase64,
        signerSecretKeyBase64: keys.secretKeyBase64,
        signerUserId: "alice",
        useEnrolledDeviceSigner: false,
      }),
    );
    const built = buildSyncInstallCredentialsRequest(
      { author: explicitWithFalseFlag },
      "seed",
    );
    try {
      expect(built.request.author.useEnrolledDeviceSigner).toBe(false);
      expect(built.request.author.signerPublicKey?.byteLength).toBeGreaterThan(
        0,
      );
      expect(built.request.author.signerSecretKey?.byteLength).toBeGreaterThan(
        0,
      );
    } finally {
      for (const s of built.secrets) s.fill(0);
    }
  });
});
