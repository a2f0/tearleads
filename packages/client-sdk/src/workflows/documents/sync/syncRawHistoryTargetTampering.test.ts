import { expect, test } from "bun:test";
import { computeDocumentContentKeyTargetHash } from "@tearleads/crypto";
import { sealContentKeyBundle } from "../../../../test/helpers/data/contentKeyBundleSealing";
import {
  createSignedSyncResponseUpdate,
  createSyncResponse,
} from "../../../../test/helpers/data/documentFixtures";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { targetEnvelopeReference } from "../../../data/documents/shared/readers";
import { isDocumentSyncUpdateIsolationError } from "../../../data/documents/shared/sync/documentSyncUpdateIsolation";
import {
  DocumentRawHistoryUnavailableError,
  unwrapDocumentSyncResponseContentKeys,
} from "../syncPlan/syncContentKeys";
import { buildMaterializedDocumentSyncPlan } from "../syncPlan/syncPlanMaterial";

test("tampered unavailable targets remain poison instead of availability", async () => {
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
  const historicalTarget = currentBundle.targets[0];
  if (!historicalTarget) throw new Error("Expected historical target");
  const tamperedTarget = {
    ...historicalTarget,
    containerKeyEpochId: "550e8400-e29b-41d4-a716-446655440498",
  };
  const tamperedBundle = {
    ...currentBundle,
    contentKeyEpoch: 1,
    // Deliberately retain the signed hash while substituting the target list.
    targetHash: currentBundle.targetHash,
    targets: [tamperedTarget],
  };
  const update = {
    ...(await createSignedSyncResponseUpdate({
      accessManifestHash: materializedPlan.plan.expectedLinkSetManifestHash,
      author: fixture.author,
      contentKeyEpoch: 1,
      id: "550e8400-e29b-41d4-a716-446655440467",
      plan: materializedPlan.plan,
      targetHash: tamperedBundle.targetHash,
    })),
    authorizationTargets: [targetEnvelopeReference(tamperedTarget)],
  };
  const response = await createSyncResponse(materializedPlan.plan, {
    acceptedOutgoingUpdateIds: [],
    contentKeyBundles: [tamperedBundle],
    updates: [update],
  });

  const error = await unwrapDocumentSyncResponseContentKeys({
    allowUnavailableEpochKeys: true,
    currentContentKey: materializedPlan.contentKey,
    currentContentKeyBundle: materializedPlan.plan.sourceContentKeyBundle,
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
  expect(error.batchUpdateIds).toEqual([update.id]);
});

for (const mismatchedField of ["targetHash", "linkSetManifestHash"] as const) {
  test(`unavailable bundles with mismatched ${mismatchedField} remain integrity failures`, async () => {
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
    const historicalTarget = currentBundle.targets[0];
    if (!historicalTarget) throw new Error("Expected historical target");
    const substitutedTarget = {
      ...historicalTarget,
      containerKeyEpochId: "550e8400-e29b-41d4-a716-446655440497",
    };
    const substitutedBundle = {
      ...currentBundle,
      contentKeyEpoch: 1,
      linkSetManifestHash:
        mismatchedField === "linkSetManifestHash"
          ? "substituted-manifest-hash"
          : currentBundle.linkSetManifestHash,
      targetHash: await computeDocumentContentKeyTargetHash([
        targetEnvelopeReference(substitutedTarget),
      ]),
      targets: [substitutedTarget],
    };
    const update = {
      ...(await createSignedSyncResponseUpdate({
        accessManifestHash: materializedPlan.plan.expectedLinkSetManifestHash,
        author: fixture.author,
        contentKeyEpoch: 1,
        id: "550e8400-e29b-41d4-a716-446655440468",
        plan: materializedPlan.plan,
        // Keep every other bundle/header field consistent to isolate each check.
        targetHash:
          mismatchedField === "targetHash"
            ? currentBundle.targetHash
            : substitutedBundle.targetHash,
      })),
      authorizationTargets: [
        targetEnvelopeReference(
          mismatchedField === "targetHash"
            ? historicalTarget
            : substitutedTarget,
        ),
      ],
    };
    const response = await createSyncResponse(materializedPlan.plan, {
      acceptedOutgoingUpdateIds: [],
      contentKeyBundles: [substitutedBundle],
      updates: [update],
    });

    const error = await unwrapDocumentSyncResponseContentKeys({
      allowUnavailableEpochKeys: true,
      currentContentKey: materializedPlan.contentKey,
      currentContentKeyBundle: materializedPlan.plan.sourceContentKeyBundle,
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
    expect(error.batchUpdateIds).toEqual([update.id]);
  });
}

test("malformed unavailable encrypted records remain poison", async () => {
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
  const historicalTarget = currentBundle.targets[0];
  if (!historicalTarget) throw new Error("Expected historical target");
  const unavailableTarget = {
    ...historicalTarget,
    containerKeyEpochId: "550e8400-e29b-41d4-a716-446655440495",
  };
  const unavailableBundle = {
    ...currentBundle,
    contentKeyEpoch: 1,
    targetHash: await computeDocumentContentKeyTargetHash([
      targetEnvelopeReference(unavailableTarget),
    ]),
    targets: [unavailableTarget],
  };
  const update = {
    ...(await createSignedSyncResponseUpdate({
      accessManifestHash: materializedPlan.plan.expectedLinkSetManifestHash,
      author: fixture.author,
      contentKeyEpoch: 1,
      id: "550e8400-e29b-41d4-a716-446655440469",
      plan: materializedPlan.plan,
      targetHash: unavailableBundle.targetHash,
    })),
    encryptedData: "not-json",
  };
  const response = await createSyncResponse(materializedPlan.plan, {
    acceptedOutgoingUpdateIds: [],
    contentKeyBundles: [unavailableBundle],
    updates: [update],
  });

  const error = await unwrapDocumentSyncResponseContentKeys({
    allowUnavailableEpochKeys: true,
    currentContentKey: materializedPlan.contentKey,
    currentContentKeyBundle: materializedPlan.plan.sourceContentKeyBundle,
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
  expect(error.stage).toBe("encrypted_record");
  expect(error.updateId).toBe(update.id);
});
