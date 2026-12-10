import { expect, test } from "bun:test";
import {
  computeDocumentContentKeyTargetHash,
  generateKemSeedAndKeyPair,
} from "@tearleads/crypto";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { createMutationResponseFromRequest } from "../../../../test/helpers/data/containerFixtures";
import { createAuthor } from "../../../../test/helpers/data/documentFixturePrimitives";
import {
  createPendingUpdateRecord,
  createSyncResponse,
  writerKeyResolver,
} from "../../../../test/helpers/data/documentFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../test/helpers/data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { syncRemoteDocumentWithoutImportValidationForTest as syncRemoteDocument } from "../../../../test/helpers/workflows/documentSync";
import { persistedStateFromProjection } from "../../../../test/helpers/workflows/documentSyncFixtures";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { targetEnvelopeReference } from "../../../data/documents/shared/readers";
import { InvalidDocumentSyncPullContinuationError } from "../../../data/documents/shared/sync/syncPagination";
import { buildMaterializedContainerSharePlan } from "../../containers/child/share/shareMaterialization";
import { buildMaterializedDocumentSyncPlan } from "../syncPlan/syncPlanMaterial";

async function createAdvancedManifestProjection(
  fixture: Awaited<ReturnType<typeof createMaterializedSyncFixture>>,
  execSql: Awaited<ReturnType<typeof createTestExecSql>>["execSql"],
): Promise<{
  projection: DocumentWriterProjectionResponse;
  resolveProjectionUserKey: typeof fixture.resolveProjectionUserKey;
}> {
  const peer = await createAuthor({ userId: "peer-user-2" });
  const peerKem = generateKemSeedAndKeyPair();
  const peerResolver = createTestTrustedUserIdentityResolver({
    encapsulationPublicKey: peerKem.publicKey,
    signingKeyFingerprint: peer.author.signerKeyFingerprint,
    signingPublicKey: peer.signingPublicKey,
    userId: peer.author.signerUserId,
  });
  const userDeviceChain: typeof fixture.resolveProjectionUserKey.userDeviceChain =
    async (identity) =>
      (await fixture.resolveProjectionUserKey.userDeviceChain?.(identity)) ??
      (await peerResolver.userDeviceChain?.(identity)) ??
      null;
  const resolveProjectionUserKey: typeof fixture.resolveProjectionUserKey =
    Object.assign(
      async (userId: string) =>
        (await fixture.resolveProjectionUserKey(userId)) ??
        (await peerResolver(userId)),
      { userDeviceChain },
    );
  const shared = await buildMaterializedContainerSharePlan({
    accessLevel: "write",
    author: fixture.author,
    execSql,
    persistVerificationCheckpoints: false,
    previousProjection: fixture.projection,
    recipient: {
      subjectId: peer.author.signerUserId,
      subjectType: "user",
      userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
        publicKey: peerKem.publicKey,
        userId: peer.author.signerUserId,
      }),
    },
    resolveProjectionUserKey,
    targetSecretKey: fixture.secretKey,
  });
  const sharedResponse = await createMutationResponseFromRequest(
    shared.plan.request,
    fixture.projection,
  );
  const advancedContainerProjection = {
    ...fixture.projection,
    containerKeks: [
      {
        ...sharedResponse.containerKek,
        containerManifestHistory: [
          ...sharedResponse.containerKek.containerManifestHistory,
          ...fixture.projection.path.slice(-1),
        ],
      },
    ],
    path: [sharedResponse.accessManifest],
  };
  const updatedTargets = fixture.writerProjection.contentKeyBundle.targets.map(
    (target) => ({
      ...target,
      containerManifestHash: sharedResponse.accessManifest.manifestHash,
    }),
  );
  const updatedTargetHash = await computeDocumentContentKeyTargetHash(
    updatedTargets.map(targetEnvelopeReference),
  );
  return {
    projection: {
      ...fixture.writerProjection,
      authorizingContainerPaths: [advancedContainerProjection],
      contentKeyBundle: {
        ...fixture.writerProjection.contentKeyBundle,
        targetHash: updatedTargetHash,
        targets: updatedTargets,
      },
      documentContainerManifestHistory: [
        ...fixture.writerProjection.documentContainerManifestHistory,
        sharedResponse.accessManifest,
      ],
      documentKekTargets: {
        ...fixture.writerProjection.documentKekTargets,
        documentKeyTargetHash: updatedTargetHash,
        linkedContainerManifestHashes: [
          sharedResponse.accessManifest.manifestHash,
        ],
        targets: fixture.writerProjection.documentKekTargets.targets.map(
          (target) => ({
            ...target,
            containerManifestHash: sharedResponse.accessManifest.manifestHash,
          }),
        ),
      },
      documentManifestContainerPaths: [
        ...fixture.writerProjection.documentManifestContainerPaths,
        [sharedResponse.accessManifest],
      ],
    },
    resolveProjectionUserKey,
  };
}

test.each([undefined, true] as const)(
  "persisted read-only sync retries against a fresh projection when the container manifest advanced (historyVerification=%s)",
  async (historyVerification) => {
    const fixture = await createMaterializedSyncFixture();
    const { close, execSql } = await createTestExecSql(
      `persisted-plan-mismatch-${String(historyVerification)}`,
    );
    try {
      const initialPlan = await buildMaterializedDocumentSyncPlan({
        author: fixture.author,
        localVersionVector: null,
        pendingUpdates: [createPendingUpdateRecord()],
        targetSecretKey: fixture.secretKey,
        trustedLocalProjection: true,
        writerProjection: fixture.writerProjection,
      });
      const initialResponse = await createSyncResponse(initialPlan.plan, {
        acceptedOutgoingUpdateIds: [],
      });
      const foundingUpdate = initialResponse.updates[0];
      if (!foundingUpdate) {
        throw new Error("Expected founding update");
      }
      const originalTargets =
        fixture.writerProjection.contentKeyBundle.targets.map(
          targetEnvelopeReference,
        );
      const { projection: advancedProjection, resolveProjectionUserKey } =
        await createAdvancedManifestProjection(fixture, execSql);
      expect(advancedProjection.contentKeyBundle.targetHash).not.toBe(
        fixture.writerProjection.contentKeyBundle.targetHash,
      );

      let projectionFetches = 0;
      const submittedTargetHashes: string[] = [];
      const synced = await syncRemoteDocument({
        apiClient: createMockApiClient({
          evictDocumentWriterProjection: () => undefined,
          getDocumentWriterProjection: async () => {
            projectionFetches += 1;
            return advancedProjection;
          },
          syncDocument: async (documentId, request) => {
            submittedTargetHashes.push(request.expectedTargetHash);
            // Match server wire behavior: omit authorizationTargets only when
            // the update's signed targetHash equals request.expectedTargetHash.
            const matchesSubmitted =
              request.expectedTargetHash ===
              fixture.writerProjection.contentKeyBundle.targetHash;
            const { authorizationTargets: _omitted, ...updateWithoutTargets } =
              foundingUpdate;
            return createSyncResponse(
              {
                ...initialPlan.plan,
                documentId,
                expectedTargetHash: request.expectedTargetHash,
                request,
              },
              {
                acceptedOutgoingUpdateIds: [],
                updates: [
                  matchesSubmitted
                    ? updateWithoutTargets
                    : {
                        ...updateWithoutTargets,
                        authorizationTargets: originalTargets,
                      },
                ],
              },
            );
          },
        }),
        author: fixture.author,
        documentId: fixture.writerProjection.documentId,
        execSql,
        historyVerification,
        localVersionVector: null,
        persistedState: persistedStateFromProjection(fixture.writerProjection),
        resolveProjectionUserKey,
        resolveWriterPublicKey: writerKeyResolver(fixture),
        targetSecretKey: fixture.secretKey,
      });

      expect(synced).not.toBeNull();
      expect(synced?.decryptedUpdates).toHaveLength(1);
      expect(synced?.writerProjection).toBe(advancedProjection);
      expect(projectionFetches).toBe(1);
      expect(submittedTargetHashes).toEqual([
        fixture.writerProjection.contentKeyBundle.targetHash,
        advancedProjection.contentKeyBundle.targetHash,
      ]);
    } finally {
      close();
    }
  },
);

test("persisted raw continuation fails closed instead of resubmitting when the projection moved", async () => {
  const fixture = await createMaterializedSyncFixture();
  const { close, execSql } = await createTestExecSql(
    "persisted-plan-mismatch-raw-continuation",
  );
  try {
    const initialPlan = await buildMaterializedDocumentSyncPlan({
      author: fixture.author,
      localVersionVector: null,
      pendingUpdates: [createPendingUpdateRecord()],
      targetSecretKey: fixture.secretKey,
      trustedLocalProjection: true,
      writerProjection: fixture.writerProjection,
    });
    const initialResponse = await createSyncResponse(initialPlan.plan, {
      acceptedOutgoingUpdateIds: [],
    });
    const foundingUpdate = initialResponse.updates[0];
    if (!foundingUpdate) {
      throw new Error("Expected founding update");
    }
    const { projection: advancedProjection, resolveProjectionUserKey } =
      await createAdvancedManifestProjection(fixture, execSql);
    let submissions = 0;

    await expect(
      syncRemoteDocument({
        apiClient: createMockApiClient({
          evictDocumentWriterProjection: () => undefined,
          getDocumentWriterProjection: async () => advancedProjection,
          syncDocument: async (documentId, request) => {
            submissions += 1;
            const { authorizationTargets: _omitted, ...updateWithoutTargets } =
              foundingUpdate;
            return createSyncResponse(
              {
                ...initialPlan.plan,
                documentId,
                expectedTargetHash: request.expectedTargetHash,
                request,
              },
              {
                acceptedOutgoingUpdateIds: [],
                updates: [updateWithoutTargets],
              },
            );
          },
        }),
        author: fixture.author,
        documentId: fixture.writerProjection.documentId,
        execSql,
        historyVerification: true,
        localVersionVector: null,
        persistedState: persistedStateFromProjection(fixture.writerProjection),
        pullContinuation: {
          commitLsn: "0/16B6C50",
          commitLsnMode: "tracked",
          cursor: "raw-page-2",
        },
        resolveProjectionUserKey,
        resolveWriterPublicKey: writerKeyResolver(fixture),
        targetSecretKey: fixture.secretKey,
      }),
    ).rejects.toBeInstanceOf(InvalidDocumentSyncPullContinuationError);
    expect(submissions).toBe(1);
  } finally {
    close();
  }
});

test("persisted read-only sync with a reused mismatched projection refreshes once and retries cleanly", async () => {
  const fixture = await createMaterializedSyncFixture();
  const { close, execSql } = await createTestExecSql(
    "persisted-plan-mismatch-reused-projection",
  );
  try {
    const initialPlan = await buildMaterializedDocumentSyncPlan({
      author: fixture.author,
      localVersionVector: null,
      pendingUpdates: [createPendingUpdateRecord()],
      targetSecretKey: fixture.secretKey,
      trustedLocalProjection: true,
      writerProjection: fixture.writerProjection,
    });
    const initialResponse = await createSyncResponse(initialPlan.plan, {
      acceptedOutgoingUpdateIds: [],
    });
    const foundingUpdate = initialResponse.updates[0];
    if (!foundingUpdate) {
      throw new Error("Expected founding update");
    }
    const originalTargets =
      fixture.writerProjection.contentKeyBundle.targets.map(
        targetEnvelopeReference,
      );
    const { projection: advancedProjection, resolveProjectionUserKey } =
      await createAdvancedManifestProjection(fixture, execSql);
    let projectionEvictions = 0;
    let projectionFetches = 0;
    const submittedTargetHashes: string[] = [];

    const synced = await syncRemoteDocument({
      apiClient: createMockApiClient({
        evictDocumentWriterProjection: () => {
          projectionEvictions += 1;
        },
        getDocumentWriterProjection: async () => {
          projectionFetches += 1;
          return advancedProjection;
        },
        syncDocument: async (documentId, request) => {
          submittedTargetHashes.push(request.expectedTargetHash);
          const matchesSubmitted =
            request.expectedTargetHash ===
            fixture.writerProjection.contentKeyBundle.targetHash;
          const { authorizationTargets: _omitted, ...updateWithoutTargets } =
            foundingUpdate;
          return createSyncResponse(
            {
              ...initialPlan.plan,
              documentId,
              expectedTargetHash: request.expectedTargetHash,
              request,
            },
            {
              acceptedOutgoingUpdateIds: [],
              updates: [
                matchesSubmitted
                  ? updateWithoutTargets
                  : {
                      ...updateWithoutTargets,
                      authorizationTargets: originalTargets,
                    },
              ],
            },
          );
        },
      }),
      author: fixture.author,
      documentId: fixture.writerProjection.documentId,
      execSql,
      localVersionVector: null,
      persistedState: persistedStateFromProjection(fixture.writerProjection),
      resolveProjectionUserKey,
      resolveWriterPublicKey: writerKeyResolver(fixture),
      targetSecretKey: fixture.secretKey,
      writerProjection: advancedProjection,
    });

    expect(synced).not.toBeNull();
    expect(synced?.decryptedUpdates).toHaveLength(1);
    expect(projectionEvictions).toBe(1);
    expect(projectionFetches).toBe(1);
    expect(submittedTargetHashes).toEqual([
      fixture.writerProjection.contentKeyBundle.targetHash,
      advancedProjection.contentKeyBundle.targetHash,
    ]);
  } finally {
    close();
  }
});
