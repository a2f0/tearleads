import { expect, test } from "bun:test";
import {
  computeDocumentContentKeyTargetHash,
  KeyingVerificationError,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestExecSql } from "@tearleads/test-utils";
import type { DocumentSyncResponse } from "@tearleads/validators/response";
import { sealContentKeyBundle } from "../../../../test/helpers/data/contentKeyBundleSealing";
import {
  createPendingUpdateRecord,
  createSignedSyncResponseUpdate,
  createSyncResponse,
  writerKeyResolver,
} from "../../../../test/helpers/data/documentFixtures";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { DocumentHistoryUnavailableError } from "../../../data/documents/shared/projection";
import { targetEnvelopeReference } from "../../../data/documents/shared/readers";
import { isDocumentSyncUpdateIsolationError } from "../../../data/documents/shared/sync/documentSyncUpdateIsolation";
import { emptyDocumentSyncImportVerdicts } from "../../../data/documents/shared/sync/documentUpdateVerdict";
import { syncRemoteDocumentResultFromResponse } from "../sync/syncResponseResult";
import {
  DocumentRawHistoryUnavailableError,
  throwDocumentSyncContentKeyFailure,
  unwrapDocumentSyncResponseContentKeys,
} from "./syncContentKeys";
import { buildMaterializedDocumentSyncPlan } from "./syncPlanMaterial";

type SyncResponseUpdate = DocumentSyncResponse["updates"][number];

function responseUpdate(id: string, writerUserId: string): SyncResponseUpdate {
  return {
    id,
    writeHeader: { contentKeyEpoch: 3, writerUserId },
  } as unknown as SyncResponseUpdate;
}

test("content-key epoch failures do not blame one of multiple writers", () => {
  const updateIds = [
    "550e8400-e29b-41d4-a716-4466554400aa",
    "550e8400-e29b-41d4-a716-4466554400ab",
  ];
  const updates = [
    responseUpdate(updateIds[0] ?? "missing", "writer-a"),
    responseUpdate(updateIds[1] ?? "missing", "writer-b"),
  ];

  let isolated: unknown;
  try {
    throwDocumentSyncContentKeyFailure({
      cause: new Error("Content-key epoch could not be unwrapped"),
      updates,
    });
  } catch (error) {
    isolated = error;
  }

  expect(isDocumentSyncUpdateIsolationError(isolated)).toBe(true);
  if (!isDocumentSyncUpdateIsolationError(isolated)) return;
  expect(isolated.attribution).toBe("batch");
  expect(isolated.batchUpdateIds).toEqual(updateIds);
  expect(isolated.stage).toBe("content_key");
  expect(isolated.updateId).toBeNull();
  expect(isolated.writerUserId).toBeNull();
});

test("damaged predecessor history preserves its nested verification error", () => {
  const verificationError = new KeyingVerificationError(
    "missing_dependency",
    "Damaged predecessor keyring omitted a committed epoch",
  );
  const historyError = new DocumentHistoryUnavailableError(verificationError);

  let thrown: unknown;
  try {
    throwDocumentSyncContentKeyFailure({
      cause: historyError,
      updates: [
        responseUpdate("550e8400-e29b-41d4-a716-4466554400aa", "writer-a"),
      ],
    });
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBe(verificationError);
});

test("raw history reports the lowest unavailable epoch regardless of response order", async () => {
  const fixture = await createMaterializedSyncFixture();
  const materializedPlan = await buildMaterializedDocumentSyncPlan({
    author: fixture.author,
    localVersionVector: null,
    pendingUpdates: [
      createPendingUpdateRecord({
        id: "550e8400-e29b-41d4-a716-446655440451",
      }),
      createPendingUpdateRecord({
        id: "550e8400-e29b-41d4-a716-446655440452",
      }),
    ],
    targetSecretKey: fixture.secretKey,
    trustedLocalProjection: true,
    writerProjection: fixture.writerProjection,
  });
  const response = await createSyncResponse(materializedPlan.plan);
  const plannedBundle = materializedPlan.plan.sourceContentKeyBundle;
  const currentBundle = {
    ...plannedBundle,
    contentKeyEpoch: 3,
  };
  const target = plannedBundle.targets[0];
  if (!target) throw new Error("Expected a content-key target");
  const unavailableTarget = {
    ...target,
    containerKeyEpochId: "550e8400-e29b-41d4-a716-446655440499",
  };
  const unavailableTargetHash = await computeDocumentContentKeyTargetHash([
    targetEnvelopeReference(unavailableTarget),
  ]);
  const epochTwoUpdate = await createSignedSyncResponseUpdate({
    accessManifestHash: materializedPlan.plan.expectedLinkSetManifestHash,
    author: fixture.author,
    contentKeyEpoch: 2,
    id: "550e8400-e29b-41d4-a716-446655440451",
    plan: materializedPlan.plan,
    targetHash: unavailableTargetHash,
  });
  const epochOneUpdate = await createSignedSyncResponseUpdate({
    accessManifestHash: materializedPlan.plan.expectedLinkSetManifestHash,
    author: fixture.author,
    contentKeyEpoch: 1,
    id: "550e8400-e29b-41d4-a716-446655440452",
    plan: materializedPlan.plan,
    targetHash: unavailableTargetHash,
  });
  const reversedEpochResponse = {
    ...response,
    contentKeyBundles: [
      {
        ...plannedBundle,
        contentKeyEpoch: 1,
        targetHash: unavailableTargetHash,
        targets: [unavailableTarget],
      },
      {
        ...plannedBundle,
        contentKeyEpoch: 2,
        targetHash: unavailableTargetHash,
        targets: [unavailableTarget],
      },
    ],
    updates: [epochTwoUpdate, epochOneUpdate],
  };

  const error = await unwrapDocumentSyncResponseContentKeys({
    allowUnavailableEpochKeys: true,
    currentContentKey: fixture.contentKey,
    currentContentKeyBundle: currentBundle,
    response: reversedEpochResponse,
    targetSecretKey: fixture.secretKey,
    trustedLocalProjection: true,
    writerProjection: fixture.writerProjection,
  }).then(
    () => null,
    (thrown: unknown) => thrown,
  );

  expect(error).toBeInstanceOf(DocumentRawHistoryUnavailableError);
  expect((error as DocumentRawHistoryUnavailableError).contentKeyEpoch).toBe(1);
});

test("a missing bundle outranks an earlier unavailable epoch", async () => {
  const fixture = await createMaterializedSyncFixture();
  const materializedPlan = await buildMaterializedDocumentSyncPlan({
    author: fixture.author,
    localVersionVector: null,
    pendingUpdates: [
      createPendingUpdateRecord({
        id: "550e8400-e29b-41d4-a716-446655440455",
      }),
      createPendingUpdateRecord({
        id: "550e8400-e29b-41d4-a716-446655440456",
      }),
    ],
    targetSecretKey: fixture.secretKey,
    trustedLocalProjection: true,
    writerProjection: fixture.writerProjection,
  });
  const response = await createSyncResponse(materializedPlan.plan);
  const [epochOneUpdate, epochTwoUpdate] = response.updates;
  const plannedBundle = materializedPlan.plan.sourceContentKeyBundle;
  const target = plannedBundle.targets[0];
  if (!epochOneUpdate || !epochTwoUpdate || !target) {
    throw new Error("Expected two updates and one content-key target");
  }
  const currentBundle = {
    ...plannedBundle,
    contentKeyEpoch: 3,
  };
  const unavailableTarget = {
    ...target,
    containerKeyEpochId: "550e8400-e29b-41d4-a716-446655440498",
  };
  const unavailableTargetHash = await computeDocumentContentKeyTargetHash([
    targetEnvelopeReference(unavailableTarget),
  ]);
  const mixedResponse = {
    ...response,
    contentKeyBundles: [
      {
        ...plannedBundle,
        contentKeyEpoch: 1,
        targetHash: unavailableTargetHash,
        targets: [unavailableTarget],
      },
    ],
    updates: [
      {
        ...epochOneUpdate,
        writeHeader: { ...epochOneUpdate.writeHeader, contentKeyEpoch: 1 },
      },
      {
        ...epochTwoUpdate,
        writeHeader: { ...epochTwoUpdate.writeHeader, contentKeyEpoch: 2 },
      },
    ],
  };

  const error = await unwrapDocumentSyncResponseContentKeys({
    allowUnavailableEpochKeys: true,
    currentContentKey: fixture.contentKey,
    currentContentKeyBundle: currentBundle,
    response: mixedResponse,
    targetSecretKey: fixture.secretKey,
    trustedLocalProjection: true,
    writerProjection: fixture.writerProjection,
  }).then(
    () => null,
    (thrown: unknown) => thrown,
  );

  expect(isDocumentSyncUpdateIsolationError(error)).toBe(true);
  expect(error).not.toBeInstanceOf(DocumentRawHistoryUnavailableError);
  if (!isDocumentSyncUpdateIsolationError(error)) return;
  expect(error.batchUpdateIds).toEqual([epochTwoUpdate.id]);
  expect(error.stage).toBe("content_key");
});

test("a forged old-epoch header cannot bypass poison isolation through a missing bundle", async () => {
  const { close, execSql } = await createTestExecSql(
    "raw-history-forged-missing-bundle",
  );
  try {
    const fixture = await createMaterializedSyncFixture();
    const currentBundle = await sealContentKeyBundle({
      author: fixture.author,
      bundle: fixture.writerProjection.contentKeyBundle,
      contentKey: fixture.contentKey,
      contentKeyEpoch: 3,
      projection: fixture.projection,
      secretKey: fixture.secretKey,
    });
    const currentWriterProjection = {
      ...fixture.writerProjection,
      contentKeyBundle: currentBundle,
    };
    const materializedPlan = await buildMaterializedDocumentSyncPlan({
      author: fixture.author,
      historyVerification: true,
      localVersionVector: null,
      pendingUpdates: [],
      targetSecretKey: fixture.secretKey,
      trustedLocalProjection: true,
      writerProjection: currentWriterProjection,
    });
    const signedUpdate = await createSignedSyncResponseUpdate({
      accessManifestHash: materializedPlan.plan.expectedLinkSetManifestHash,
      author: fixture.author,
      contentKeyEpoch: 1,
      id: "550e8400-e29b-41d4-a716-446655440459",
      plan: materializedPlan.plan,
      targetHash: currentBundle.targetHash,
    });
    const forgedUpdate = {
      ...signedUpdate,
      writeHeader: {
        ...signedUpdate.writeHeader,
        signature: bytesToBase64(new Uint8Array(64).fill(7)),
      },
    };
    const response = await createSyncResponse(materializedPlan.plan, {
      acceptedOutgoingUpdateIds: [],
      contentKeyBundles: [],
      updates: [forgedUpdate],
    });

    const error = await syncRemoteDocumentResultFromResponse({
      execSql,
      materializedPlan,
      recoveryPendingUpdatesById: new Map(),
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      resolveWriterPublicKey: writerKeyResolver(fixture),
      response,
      targetSecretKey: fixture.secretKey,
      validateIncomingUpdates: emptyDocumentSyncImportVerdicts,
      writerProjection: currentWriterProjection,
    }).then(
      () => null,
      (thrown: unknown) => thrown,
    );

    expect(isDocumentSyncUpdateIsolationError(error)).toBe(true);
    expect(error).not.toBeInstanceOf(DocumentRawHistoryUnavailableError);
    if (!isDocumentSyncUpdateIsolationError(error)) return;
    expect(error.stage).toBe("content_key");
    expect(error.batchUpdateIds).toEqual([forgedUpdate.id]);
  } finally {
    close();
  }
});

test("a malformed later epoch outranks raw-history unavailability", async () => {
  const fixture = await createMaterializedSyncFixture();
  const currentBundle = await sealContentKeyBundle({
    author: fixture.author,
    bundle: fixture.writerProjection.contentKeyBundle,
    contentKey: fixture.contentKey,
    contentKeyEpoch: 3,
    projection: fixture.projection,
    secretKey: fixture.secretKey,
  });
  const currentWriterProjection = {
    ...fixture.writerProjection,
    contentKeyBundle: currentBundle,
  };
  const materializedPlan = await buildMaterializedDocumentSyncPlan({
    author: fixture.author,
    historyVerification: true,
    localVersionVector: null,
    pendingUpdates: [],
    targetSecretKey: fixture.secretKey,
    trustedLocalProjection: true,
    writerProjection: currentWriterProjection,
  });
  const historicalTarget = fixture.writerProjection.contentKeyBundle.targets[0];
  if (!historicalTarget) {
    throw new Error("Expected a historical content-key target");
  }
  const unavailableEpochOneTargets = [
    {
      ...historicalTarget,
      containerKeyEpochId: "550e8400-e29b-41d4-a716-446655440497",
    },
  ];
  const unavailableEpochOneBundle = {
    ...fixture.writerProjection.contentKeyBundle,
    contentKeyEpoch: 1,
    targetHash: await computeDocumentContentKeyTargetHash(
      unavailableEpochOneTargets.map(targetEnvelopeReference),
    ),
    targets: unavailableEpochOneTargets,
  };
  const malformedEpochTwoBundle = {
    ...fixture.writerProjection.contentKeyBundle,
    contentKeyEpoch: 2,
    targets: [
      {
        ...historicalTarget,
        wrappedKey: bytesToBase64(new Uint8Array([1, 2, 3])),
      },
    ],
  };
  const epochOneUpdate = await createSignedSyncResponseUpdate({
    accessManifestHash: materializedPlan.plan.expectedLinkSetManifestHash,
    author: fixture.author,
    contentKeyEpoch: 1,
    id: "550e8400-e29b-41d4-a716-446655440461",
    plan: materializedPlan.plan,
    targetHash: unavailableEpochOneBundle.targetHash,
  });
  const epochTwoUpdate = await createSignedSyncResponseUpdate({
    accessManifestHash: materializedPlan.plan.expectedLinkSetManifestHash,
    author: fixture.author,
    contentKeyEpoch: 2,
    id: "550e8400-e29b-41d4-a716-446655440462",
    plan: materializedPlan.plan,
    targetHash: malformedEpochTwoBundle.targetHash,
  });
  const response = await createSyncResponse(materializedPlan.plan, {
    acceptedOutgoingUpdateIds: [],
    contentKeyBundles: [unavailableEpochOneBundle, malformedEpochTwoBundle],
    updates: [epochOneUpdate, epochTwoUpdate],
  });

  const error = await unwrapDocumentSyncResponseContentKeys({
    allowUnavailableEpochKeys: true,
    currentContentKey: fixture.contentKey,
    currentContentKeyBundle: currentBundle,
    response,
    targetSecretKey: fixture.secretKey,
    trustedLocalProjection: true,
    writerProjection: currentWriterProjection,
  }).then(
    () => null,
    (thrown: unknown) => thrown,
  );

  expect(isDocumentSyncUpdateIsolationError(error)).toBe(true);
  expect(error).not.toBeInstanceOf(DocumentRawHistoryUnavailableError);
  if (!isDocumentSyncUpdateIsolationError(error)) return;
  expect(error.stage).toBe("content_key");
  expect(error.batchUpdateIds).toEqual([epochTwoUpdate.id]);
});

test("raw response validation poison-isolates a future content-key epoch", async () => {
  const { close, execSql } = await createTestExecSql(
    "raw-history-future-content-key-epoch",
  );
  try {
    const fixture = await createMaterializedSyncFixture();
    const currentBundle = await sealContentKeyBundle({
      author: fixture.author,
      bundle: fixture.writerProjection.contentKeyBundle,
      contentKey: fixture.contentKey,
      contentKeyEpoch: 3,
      projection: fixture.projection,
      secretKey: fixture.secretKey,
    });
    const currentWriterProjection = {
      ...fixture.writerProjection,
      contentKeyBundle: currentBundle,
    };
    const materializedPlan = await buildMaterializedDocumentSyncPlan({
      author: fixture.author,
      historyVerification: true,
      localVersionVector: null,
      pendingUpdates: [],
      targetSecretKey: fixture.secretKey,
      trustedLocalProjection: true,
      writerProjection: currentWriterProjection,
    });
    const futureUpdate = await createSignedSyncResponseUpdate({
      accessManifestHash: materializedPlan.plan.expectedLinkSetManifestHash,
      author: fixture.author,
      contentKeyEpoch: 4,
      id: "550e8400-e29b-41d4-a716-446655440471",
      plan: materializedPlan.plan,
      targetHash: currentBundle.targetHash,
    });
    const response = await createSyncResponse(materializedPlan.plan, {
      acceptedOutgoingUpdateIds: [],
      contentKeyBundles: [],
      updates: [futureUpdate],
    });

    const error = await syncRemoteDocumentResultFromResponse({
      execSql,
      materializedPlan,
      recoveryPendingUpdatesById: new Map(),
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      resolveWriterPublicKey: writerKeyResolver(fixture),
      response,
      targetSecretKey: fixture.secretKey,
      validateIncomingUpdates: emptyDocumentSyncImportVerdicts,
      writerProjection: currentWriterProjection,
    }).then(
      () => null,
      (thrown: unknown) => thrown,
    );

    expect(isDocumentSyncUpdateIsolationError(error)).toBe(true);
    if (!isDocumentSyncUpdateIsolationError(error)) return;
    expect(error.stage).toBe("content_key");
    expect(error.batchUpdateIds).toEqual([futureUpdate.id]);
  } finally {
    close();
  }
});
