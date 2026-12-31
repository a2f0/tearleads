import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import { openMemoryEngineWasmHost } from "../engine-wasm/engineWasm.testUtils";
import { encodeBase64 } from "../engine-wasm/engineWasmCodec";
import { createAsyncEngineHost, createEngineProtoClients } from "../engineWasm";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import { createIdentityClient } from "../identityClient";
import { openNativeMemoryEngine } from "../native";
import { createNativeCoreTransport } from "../native/nativeCore";
import { createPqcClient } from "../pqcClient";
import { TearleadsCoreError } from "../rpc";
import { buildSetIdentityAccountBindingRequest } from "./engineProtoOrgMappers";
import {
  buildListAllDocumentsRequest,
  buildSearchDocumentsRequest,
} from "./engineProtoQueryMappers";

function captureCoreErrorCode(fn: () => unknown): ErrorCode | null {
  try {
    fn();
    return null;
  } catch (err) {
    if (err instanceof TearleadsCoreError) {
      return err.code;
    }
    throw err;
  }
}

function runQueryAndOrgSuite(engine: EngineDomainMethods): void {
  engine.migrateSchema();
  const root = engine.bootstrapLocalRootContainer({
    containerId: "root-qo",
    organizationId: "org-qo",
  }).containerId;
  const sub = engine.createChildContainer({
    name: "Projects",
    parentId: root,
  }).container.id;

  engine.saveDocument({
    containerId: root,
    documentKind: "note",
    localId: "doc-alpha",
    organizationId: "org-qo",
    text: "Alpha Design\nQuery proto coverage",
  });
  engine.saveDocument({
    containerId: sub,
    documentKind: "note",
    localId: "doc-beta",
    organizationId: "org-qo",
    text: "Beta Spec\nQuery proto coverage",
  });
  engine.saveDocument({
    containerId: root,
    documentKind: "calendar",
    fields: { color: "#112233", name: "Engineering" },
    localId: "doc-cal",
    organizationId: "org-qo",
    rows: [
      {
        fields: {
          allDay: "true",
          endDate: "2026-08-15",
          startDate: "2026-08-15",
          title: "Release Freeze",
        },
        id: "row-cal-1",
      },
    ],
  });
  engine.saveDocument({
    containerId: root,
    documentKind: "contact",
    fields: {
      firstName: "Grace",
      lastName: "Hopper",
      userId: "user-grace",
    },
    localId: "doc-contact",
    organizationId: "org-qo",
  });

  // EngineQueryService coverage.
  const listed = engine.listAllDocuments({
    documentKind: "note",
    organizationId: "org-qo",
    sort: "title_asc",
  });
  expect(listed.totalCount).toBe(2);
  expect(listed.documents.map((d) => d.localId)).toEqual([
    "doc-alpha",
    "doc-beta",
  ]);
  expect(engine.loadDocumentSummary("doc-alpha")?.title).toBe("Alpha Design");
  expect(engine.loadDocumentSummary("missing-id")).toBeNull();
  expect(engine.findDocumentSummary("doc-beta")?.title).toBe("Beta Spec");
  expect(
    engine.findDocumentSummary("doc-beta", { containerId: sub })?.localId,
  ).toBe("doc-beta");
  expect(
    engine.findDocumentSummary("doc-beta", { containerId: root }),
  ).toBeNull();
  expect(engine.findDocumentSummary("missing-id")).toBeNull();

  // Fingerprints count the same documents, by folder and by shard.
  const folders = engine.digestDocumentFolders();
  expect(
    folders.map(({ containerId, documentCount }) => [
      containerId,
      documentCount,
    ]),
  ).toEqual(
    [
      [root, 3],
      [sub, 1],
    ].sort(),
  );
  expect(new Set(folders.map(({ members }) => members)).size).toBe(2);
  const inSub = engine.digestDocuments({
    containerId: sub,
    documentKind: "note",
  });
  expect(
    inSub.map(({ documentCount, shard }) => [shard, documentCount]),
  ).toEqual([["ta", 1]]);
  const shard = engine.listAllDocuments({
    containerId: sub,
    documentKind: "note",
    shards: ["ta"],
  });
  expect(shard.documents.map(({ localId }) => localId)).toEqual(["doc-beta"]);
  expect(shard.shards).toEqual(inSub);
  expect(engine.listAllDocuments({ shards: [] }).totalCount).toBe(0);

  const window = engine.listItemWindow({
    containerId: root,
    limit: 2,
    offset: 0,
    sort: { direction: "asc", key: "name" },
  });
  expect(window.totalCount).toBe(4);
  expect(window.items).toMatchObject([
    {
      folder: { displayName: "Projects", id: sub },
      kind: "folder",
      syncState: { blocked: false, localOnly: true },
    },
    {
      document: { localId: "doc-alpha", title: "Alpha Design" },
      kind: "document",
      syncState: { localOnly: true, pendingUpdateCount: 1, refusalCode: null },
    },
  ]);
  const nowhere = engine.listItemWindow({
    containerId: null,
    documentKind: "note",
    documentsOnly: true,
    limit: 10,
    offset: 0,
    sort: { direction: "desc", key: "modified" },
  });
  expect(nowhere).toEqual({ items: [], totalCount: 0 });

  expect(engine.searchDocuments("Query proto coverage")).toEqual(
    expect.arrayContaining(["doc-alpha", "doc-beta"]),
  );
  const folderSearch = engine.searchDocumentsDetailed({
    allowEmptyQuery: true,
    includeSubfolders: false,
    query: "",
    scope: { containerId: root, kind: "folder", organizationId: "org-qo" },
    sort: { direction: "asc", key: "name" },
  });
  expect(folderSearch.localIds).not.toContain("doc-beta");
  expect(
    folderSearch.items.some(
      (item) => item.itemKind === "container" && item.id === sub,
    ),
  ).toBe(true);

  const calSimple = engine.queryCalendar("2026-08-01", "2026-08-31");
  expect(calSimple.map((it) => it.title)).toEqual(["Release Freeze"]);
  const calDetailed = engine.queryCalendarDetailed({
    endDate: "2026-08-31",
    organizationId: "org-qo",
    startDate: "2026-08-01",
  });
  expect(calDetailed.sources.map((s) => s.localId)).toEqual(["doc-cal"]);
  expect(engine.listCalendarSources().sources).toHaveLength(1);

  expect(
    engine
      .listContacts(root)
      .map(({ effectiveAccessLevel, firstName }) => [
        firstName,
        effectiveAccessLevel,
      ]),
  ).toEqual([["Grace", "admin"]]);
  expect(
    engine.listContactIdentityCandidates({ alias: "hopper" })[0]?.userId,
  ).toBe("user-grace");
  expect(engine.listContactIdentityCandidates({ localIds: [] })).toEqual([]);

  const pendingWrites = engine.listPendingWrites({ limit: 100 });
  expect(pendingWrites.totalCount).toBeGreaterThanOrEqual(4);
  expect(pendingWrites.items.length).toBeGreaterThan(0);
  for (const { organizationId } of pendingWrites.items) {
    expect(organizationId).toBe("org-qo");
  }
  expect(engine.listPendingDownloads()).toEqual([]);
  expect(engine.listDownloadHistory()).toEqual([]);
  expect(engine.clearDownloadHistory()).toEqual({ cleared: false });
  expect(engine.dismissLocalSyncNotice("missing-notice")).toEqual({
    dismissed: false,
    id: "missing-notice",
  });

  // EngineOrgService coverage.
  const pqc = createPqcClient(createNativeCoreTransport());
  const dsa = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(0x51) });
  const kem = pqc.mlKem1024Keygen({ seed: new Uint8Array(64).fill(0x52) });
  const bound = engine.setIdentityAccountBinding({
    encapsulationPublicKeyBase64: encodeBase64(kem.publicKey),
    identityTrustDomain: "api.example",
    provenance: "self",
    signingPublicKeyBase64: encodeBase64(dsa.publicKey),
    userId: "user-grace",
  });
  expect(bound.bundleFingerprint).toBe(
    createIdentityClient(
      createNativeCoreTransport(),
    ).userIdentityBundleFingerprint({
      encapsulationPublicKey: kem.publicKey,
      identityTrustDomain: "api.example",
      signingPublicKey: dsa.publicKey,
      userId: "user-grace",
    }).fingerprint,
  );
  expect(
    engine.getBoundUserId("api.example", bound.signingKeyFingerprint),
  ).toBe("user-grace");

  expect(engine.listLocalOrganizations()).toEqual([
    { name: null, organizationId: "org-qo", rootContainerId: "root-qo" },
  ]);
  expect(engine.getOrgReadModel("org-qo", "user-grace").organizationId).toBe(
    "org-qo",
  );
  expect(
    engine.getLocalPolicyHistoryPage({
      organizationId: "org-qo",
      pinnedStateHash: "a".repeat(64),
      principalId: "org-qo",
      principalType: "organization",
    }),
  ).toBeNull();

  expect(engine.setOrgSyncPause("org-qo", true)).toEqual({
    organizationId: "org-qo",
    paused: true,
    pausedCount: 1,
  });
  expect(engine.listOrgSyncPauses().pausedOrganizationIds).toEqual(["org-qo"]);
  expect(engine.setOrgSyncPause("org-qo", false, "nonce-1")).toEqual({
    organizationId: "org-qo",
    paused: false,
    pausedCount: 0,
  });
  expect(engine.listOrgSyncPauses().resumeResets).toMatchObject({
    "org-qo": "nonce-1",
  });

  const intents = engine.listLocalIntents();
  expect(intents).toHaveLength(1);
  const firstIntent = intents[0];
  expect(firstIntent).toBeDefined();
  if (firstIntent) {
    expect(
      engine.listLocalIntents({
        lane: firstIntent.lane,
        status: firstIntent.syncStatus,
      }),
    ).toHaveLength(1);
  }
  expect(engine.listLocalSyncNotices()).toEqual([]);

  const recorded = engine.recordSecurityIncident({
    code: "test_incident",
    evidenceHashes: { digest: "sha256:1234" },
    objectId: "doc-alpha",
    objectKind: "document",
    operation: "verify",
    organizationId: "org-qo",
    trustDomain: "api.example",
  });
  expect(recorded?.code).toBe("test_incident");
  expect(recorded?.evidenceHashes).toEqual({ digest: "sha256:1234" });
  expect(engine.listSecurityIncidents(10)).toHaveLength(1);
  expect(engine.listSecurityIncidents(10)[0]?.evidenceHashes).toEqual({
    digest: "sha256:1234",
  });
  expect(engine.getDeviceEnrollment("api.example", "user-grace")).toBeNull();

  const usage = engine.measureOrgDeviceDataUsage("org-qo");
  expect(usage.organizationId).toBe("org-qo");
  expect(usage.documents.documentCount).toBeGreaterThanOrEqual(4);

  const pjPub = new Uint8Array(32).fill(0x77);
  const pjScope = {
    identityTrustDomain: "api.example",
    organizationId: "org-qo",
    signingFingerprint: createHash("sha256").update(pjPub).digest("hex"),
    userId: "user-grace",
  };
  const pjB64 = encodeBase64(pjPub);
  expect(engine.getPolicyJournalStatus(pjScope, pjB64)).toEqual({
    status: "empty",
  });
  expect(
    engine.abandonPolicyJournal({
      acknowledgeUnknownOutcome: true,
      expectedMutation: { groupId: "g-1", kind: "group-create", request: {} },
      scope: pjScope,
      signingPublicKeyBase64: pjB64,
    }),
  ).toEqual({ abandoned: false });
  expect(
    engine.discardUnreadablePolicyJournal({
      acknowledgeUnknownOutcome: true,
      expectedRecordId: "rec-1",
      scope: pjScope,
      signingPublicKeyBase64: pjB64,
    }),
  ).toEqual({ discarded: false });
}

describe("EngineQueryService and EngineOrgService Protobuf parity", () => {
  test("passes full query + org suite on tearleads-engine-wasm (WASM)", async () => {
    const { close, host } = await openMemoryEngineWasmHost({
      runtimePeerSeed: "wasm-qo-seed",
    });
    try {
      runQueryAndOrgSuite(host);
    } finally {
      close();
    }
  });

  test("passes full query + org suite on tearleads-native and exposes typed clients", () => {
    const engine = openNativeMemoryEngine({
      runtimePeerSeed: "native-qo-seed",
    });
    try {
      runQueryAndOrgSuite(engine);
      const clients = createEngineProtoClients(engine.protoTransport());
      expect(clients.queries.listContacts({}).contacts).toHaveLength(1);
      expect(clients.org.listLocalOrganizations({}).organizations).toHaveLength(
        1,
      );
    } finally {
      engine.close();
    }
  });

  test("names the verified root of an organization and the root of this device", async () => {
    // The id of a personal organization is derived from the id of its root.
    const BOBS_ROOT = "ctr-root";
    const BOBS_ORGANIZATION = "3d9cfbe5-3124-4ac6-b8e3-1fb383acd7c8";
    const { close, db, host } = await openMemoryEngineWasmHost({
      runtimePeerSeed: "wasm-root-seed",
    });
    const ask = (organizationId: string | null, ownerUserId: string | null) =>
      host.getOrganizationRoot({
        identityTrustDomain: "api.example",
        organizationId,
        ownerUserId,
      });
    try {
      host.migrateSchema();
      expect(ask(null, null)).toEqual({
        localRootContainerId: null,
        rootContainerId: null,
      });
      const { containerId } = host.bootstrapLocalRootContainer();
      expect(ask(BOBS_ORGANIZATION, null)).toEqual({
        localRootContainerId: containerId,
        rootContainerId: null,
      });

      db.run(
        `INSERT INTO verified_session_roots (
           organization_id, container_id, create_signer_user_id,
           root_container_id, root_create_signer_user_id
         ) VALUES ('${BOBS_ORGANIZATION}', '${BOBS_ROOT}', 'bob', '${BOBS_ROOT}', 'bob'),
                  ('org-club', 'root-club', 'bob', 'root-club', 'bob')`,
      );
      expect(ask(BOBS_ORGANIZATION, null).rootContainerId).toBe(BOBS_ROOT);
      const pqc = createPqcClient(createNativeCoreTransport());
      for (const [seed, userId] of [
        [0x61, "alice"],
        [0x62, "bob"],
      ] as const) {
        const dsa = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(seed) });
        const kem = pqc.mlKem1024Keygen({
          seed: new Uint8Array(64).fill(seed),
        });
        expect(ask(BOBS_ORGANIZATION, userId).rootContainerId).toBeNull();
        host.setIdentityAccountBinding({
          encapsulationPublicKeyBase64: encodeBase64(kem.publicKey),
          identityTrustDomain: "api.example",
          provenance: "self",
          signingPublicKeyBase64: encodeBase64(dsa.publicKey),
          userId,
        });
      }
      expect(ask(BOBS_ORGANIZATION, "bob").rootContainerId).toBe(BOBS_ROOT);
      expect(ask(BOBS_ORGANIZATION, "alice").rootContainerId).toBeNull();
      // Bob founded the club, but its root is not the personal one.
      expect(ask("org-club", null).rootContainerId).toBe("root-club");
      expect(ask("org-club", "bob").rootContainerId).toBeNull();

      const asyncHost = createAsyncEngineHost(
        { dispatch: async (request) => host.callRawProto(request) },
        "wasm-root-seed",
      );
      const input = {
        identityTrustDomain: "api.example",
        organizationId: BOBS_ORGANIZATION,
        ownerUserId: "bob",
      };
      expect(await asyncHost.getOrganizationRoot(input)).toEqual({
        localRootContainerId: containerId,
        rootContainerId: BOBS_ROOT,
      });
      expect(
        captureCoreErrorCode(() =>
          host.getOrganizationRoot({ ...input, identityTrustDomain: "" }),
        ),
      ).toBe(ErrorCode.INVALID_ARGUMENT);
    } finally {
      close();
    }
  });

  test("rejects malformed enum, base64, and lone surrogate inputs fail-closed", () => {
    const badSort = JSON.parse(JSON.stringify({ sort: "bogus" }));
    expect(
      captureCoreErrorCode(() => buildListAllDocumentsRequest(badSort)),
    ).toBe(ErrorCode.INVALID_ARGUMENT);

    const badSearchItemKind = JSON.parse(
      JSON.stringify({ itemKinds: ["bogus"], query: "x" }),
    );
    expect(
      captureCoreErrorCode(() =>
        buildSearchDocumentsRequest(badSearchItemKind),
      ),
    ).toBe(ErrorCode.INVALID_ARGUMENT);

    const badBase64 = {
      encapsulationPublicKeyBase64: "not valid base64!!",
      identityTrustDomain: "api.example",
      signingPublicKeyBase64: "AAAA",
      userId: "u-1",
    };
    expect(
      captureCoreErrorCode(() =>
        buildSetIdentityAccountBindingRequest(badBase64),
      ),
    ).toBe(ErrorCode.INVALID_ARGUMENT);

    const engine = openNativeMemoryEngine({
      runtimePeerSeed: "surrogate-qo-seed",
    });
    try {
      engine.migrateSchema();
      expect(
        captureCoreErrorCode(() =>
          engine.recordSecurityIncident({
            code: "c",
            evidenceHashes: { bad: "lone\uD800surrogate" },
            objectKind: "document",
            operation: "op",
          }),
        ),
      ).toBe(ErrorCode.INVALID_ARGUMENT);
    } finally {
      engine.close();
    }
  });
});
