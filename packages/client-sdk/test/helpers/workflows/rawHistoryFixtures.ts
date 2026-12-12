import { expect } from "bun:test";
import {
  computeDocumentContentKeyTargetHash,
  verifyDocumentContentKeyKeyringEntry,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportAllUpdates,
  getUpdateVersionVectors,
} from "@tearleads/loro";
import { asContainerMutationFixture } from "@tearleads/test-utils";
import type {
  DocumentContentKeyBundleResponse,
  DocumentSyncResponse,
} from "@tearleads/validators/response";
import { sealRotatedDocumentContentKeyBundleArtifacts } from "../../../src/data/documents/shared/documentDek";
import { buildRotatedDocumentContentKeyBundle } from "../../../src/data/documents/shared/projection";
import { targetEnvelopeReference } from "../../../src/data/documents/shared/readers";
import { deriveDocumentContentKeyCommitment } from "../../../src/data/documents/shared/sync/contentKeyCommitment";
import { isDocumentSyncUpdateIsolationError } from "../../../src/data/documents/shared/sync/documentSyncUpdateIsolation";
import type { DocumentCreateAuthor } from "../../../src/data/documents/shared/types";
import { sqlDocumentsPersistence } from "../../../src/data/persistence/documents/documentsPersistence";
import type { ExecSql } from "../../../src/data/sqlite/sqlSchema";
import type { createRemoteHistoryFixture } from "../../../src/stores/documents/documentStore/documentStore.testFixtures";
import { validateDecryptableRawHistorySiblings } from "../../../src/workflows/documents/sync/syncResponseResult";
import {
  DocumentRawHistoryUnavailableError,
  unwrapDocumentSyncResponseContentKeys,
} from "../../../src/workflows/documents/syncPlan/syncContentKeys";
import { buildMaterializedDocumentSyncPlan } from "../../../src/workflows/documents/syncPlan/syncPlanMaterial";
import { createMutationResponseFromRequest } from "../data/containerFixtures";
import { sealContentKeyBundle } from "../data/contentKeyBundleSealing";
import {
  createPendingUpdateRecord,
  createSignedSyncResponseUpdate,
  createSyncResponse,
} from "../data/documentFixtures";
import { createContainerMutationServiceFixture } from "./containerMutationServiceFixture";
import { createMaterializedSyncFixture } from "./materializedSyncFixture";
import { persistFullHistoryDocument } from "./remoteHistoryRuntime";

type RemoteHistoryFixture = Awaited<
  ReturnType<typeof createRemoteHistoryFixture>
>;

/**
 * A forged update whose history reuses the honest writer's operation
 * ids, at the honest history's version, with other content.
 */
export async function createForgedHistoryUpdate(
  fixture: RemoteHistoryFixture,
  updateId: string,
) {
  const forgedDocument = await createDocument("rotation-recovery-remote");
  forgedDocument.getText("text").update("forged value");
  forgedDocument.commit();
  forgedDocument.getText("text").update("forged value hidden!!");
  forgedDocument.commit();
  expect(encodeVersionVector(forgedDocument)).toBe(
    encodeVersionVector(fixture.remoteDocument),
  );
  const update = exportAllUpdates(forgedDocument);
  const plan = await buildMaterializedDocumentSyncPlan({
    author: fixture.author,
    localVersionVector: null,
    pendingUpdates: [
      createPendingUpdateRecord({
        id: updateId,
        updateData: bytesToBase64(update),
        ...getUpdateVersionVectors(update),
      }),
    ],
    targetSecretKey: fixture.secretKey,
    trustedLocalProjection: true,
    writerProjection: fixture.writerProjection,
  });
  return {
    document: forgedDocument,
    response: await createSyncResponse(plan.plan, {
      acceptedOutgoingUpdateIds: [],
    }),
  };
}

/**
 * Replaces a rotated bundle's sealed keyring and signed bundle with a valid
 * writer-signed keyring carrying a synthetic non-matching epoch-1 entry so
 * raw-history fallback tests exercise `response.contentKeyBundles` rather than
 * short-circuiting through the current epoch's O(1) DEK keyring.
 */
async function withNonMatchingKeyringForRawHistoryFallback(input: {
  readonly author: DocumentCreateAuthor;
  readonly bundle: DocumentContentKeyBundleResponse;
  readonly contentKey: Uint8Array;
}): Promise<DocumentContentKeyBundleResponse> {
  const syntheticPriorKey = crypto.getRandomValues(new Uint8Array(32));
  const syntheticCommitment = await deriveDocumentContentKeyCommitment({
    contentKey: syntheticPriorKey,
    contentKeyEpoch: 1,
    documentId: input.bundle.documentId,
  });
  const syntheticEntry = await verifyDocumentContentKeyKeyringEntry({
    documentId: input.bundle.documentId,
    entry: {
      contentKeyCommitment: syntheticCommitment,
      contentKeyEpoch: 1,
      keyMaterial: syntheticPriorKey,
    },
    expectedCommitment: syntheticCommitment,
  });
  const artifacts = await sealRotatedDocumentContentKeyBundleArtifacts({
    author: input.author,
    authorizingManifestHashes:
      input.bundle.signedBundle.authorizingManifestHashes,
    documentId: input.bundle.documentId,
    linkSetManifestHash: input.bundle.signedBundle.linkSetManifestHash,
    openingContainerManifestHashes:
      input.bundle.signedBundle.openingContainerManifestHashes,
    organizationId: input.author.organizationId,
    priorEntries: [syntheticEntry],
    signedAt: input.bundle.signedBundle.signedAt,
    successorContentKey: input.contentKey,
    successorEpoch: input.bundle.contentKeyEpoch,
  });
  return {
    ...input.bundle,
    contentKeyCommitment: artifacts.contentKeyCommitment,
    predecessorBridge: artifacts.predecessorBridge,
    sealedKeyring: artifacts.sealedKeyring,
    signedBundle: {
      ...artifacts.signedBundle,
      authorizingManifestHashes: [
        ...artifacts.signedBundle.authorizingManifestHashes,
      ],
      openingContainerManifestHashes: [
        ...artifacts.signedBundle.openingContainerManifestHashes,
      ],
    },
  };
}

/**
 * The fixture after a content-key rotation whose retained predecessor bundle
 * the server serves malformed: one target's wrapped key is not a key.
 */
export async function createMalformedHistoricalBundleFixture(
  fixture: RemoteHistoryFixture,
) {
  const rotatedKey = crypto.getRandomValues(new Uint8Array(32));
  const currentContentKeyBundle =
    await withNonMatchingKeyringForRawHistoryFallback({
      author: fixture.author,
      bundle: await buildRotatedDocumentContentKeyBundle({
        author: fixture.author,
        contentKey: rotatedKey,
        organizationId: fixture.author.organizationId,
        priorContentKey: fixture.contentKey,
        signedAt: "2026-12-04T00:00:00.000Z",
        writerProjection: fixture.writerProjection,
      }),
      contentKey: rotatedKey,
    });
  const [historicalTarget, ...otherHistoricalTargets] =
    fixture.writerProjection.contentKeyBundle.targets;
  if (!historicalTarget) {
    throw new Error("Expected historical content-key target");
  }
  const malformedHistoricalBundle = {
    ...fixture.writerProjection.contentKeyBundle,
    targets: [
      {
        ...historicalTarget,
        wrappedKey: bytesToBase64(new Uint8Array([1, 2, 3])),
      },
      ...otherHistoricalTargets,
    ],
  };
  return {
    ...fixture,
    response: {
      ...fixture.response,
      contentKeyBundles: [malformedHistoricalBundle],
    },
    writerProjection: {
      ...fixture.writerProjection,
      contentKeyBundle: currentContentKeyBundle,
    },
  };
}

/**
 * Persists the fixture's remote document as `localId`, then rekeys its
 * container and rotates its content key so that the predecessor epoch's
 * bundle is served and verified but its key is out of this device's reach:
 * the current container KEK carries no keyring.
 */
export async function createUnreachableEpochFixture(input: {
  readonly execSql: ExecSql;
  readonly fixture: RemoteHistoryFixture;
  readonly localId: string;
}) {
  const { execSql, fixture, localId } = input;
  await persistFullHistoryDocument({
    doc: fixture.remoteDocument,
    documentId: fixture.writerProjection.documentId,
    execSql,
    localId,
  });
  const stored = await sqlDocumentsPersistence.loadDocument(execSql, localId);
  if (!stored) throw new Error("Expected a persisted document fixture");
  await sqlDocumentsPersistence.saveDocument(execSql, {
    ...stored,
    contentKeyBundle: JSON.stringify(fixture.writerProjection.contentKeyBundle),
    documentKekTargets: JSON.stringify(
      fixture.writerProjection.documentKekTargets,
    ),
    documentManifestBundle: JSON.stringify(
      fixture.writerProjection.documentManifest,
    ),
  });
  const previousKek = fixture.projection.containerKeks.at(-1);
  if (!previousKek) throw new Error("Expected a container KEK fixture");
  const rekeyed = await createContainerMutationServiceFixture({
    reportSecurityIncident: async () => {},
    api: {
      reciteContainer: async () => null,
      getContainerWriterProjection: async () => fixture.projection,
      rekeyContainer: async (_containerId, request) =>
        createMutationResponseFromRequest(request, previousKek),
    },
    execSql,
    encapsulationSecretKey: fixture.secretKey,
  }).rekeyRemoteContainer({
    author: fixture.author,
    containerId: fixture.projection.containerId,
    resolveProjectionUserKey: fixture.resolveProjectionUserKey,
  });
  if (!rekeyed) throw new Error("Expected the container rekey to succeed");
  const mutation = asContainerMutationFixture(rekeyed.response);
  const currentTarget = {
    containerId: mutation.containerKek.containerId,
    containerKeyEpoch: mutation.containerKek.containerKeyEpoch,
    containerKeyEpochId: mutation.containerKek.containerKeyEpochId,
    containerManifestHash: mutation.accessManifest.manifestHash,
  };
  const documentKekTargets = {
    ...fixture.writerProjection.documentKekTargets,
    documentKeyTargetHash: await computeDocumentContentKeyTargetHash([
      currentTarget,
    ]),
    linkedContainerKeyEpochIds: [currentTarget.containerKeyEpochId],
    linkedContainerManifestHashes: [currentTarget.containerManifestHash],
    targets: [currentTarget],
  };
  const rotatedProjection = {
    ...fixture.writerProjection,
    authorizingContainerPaths: [
      {
        ...fixture.projection,
        containerKeks: [
          {
            ...mutation.containerKek,
            containerManifestHistory: [...fixture.projection.path],
            keyring: null,
          },
        ],
        path: [mutation.accessManifest],
      },
    ],
    documentKekTargets,
  };
  const rotatedKey = crypto.getRandomValues(new Uint8Array(32));
  const currentContentKeyBundle =
    await withNonMatchingKeyringForRawHistoryFallback({
      author: fixture.author,
      bundle: await buildRotatedDocumentContentKeyBundle({
        author: fixture.author,
        contentKey: rotatedKey,
        organizationId: fixture.author.organizationId,
        priorContentKey: fixture.contentKey,
        signedAt: "2026-12-04T00:00:00.000Z",
        writerProjection: rotatedProjection,
      }),
      contentKey: rotatedKey,
    });
  return {
    ...fixture,
    response: {
      ...fixture.response,
      contentKeyBundle: currentContentKeyBundle,
      contentKeyBundles: [fixture.writerProjection.contentKeyBundle],
      documentKekTargets,
    },
    writerProjection: {
      ...rotatedProjection,
      contentKeyBundle: currentContentKeyBundle,
    },
  };
}

type MaterializedSyncFixture = Awaited<
  ReturnType<typeof createMaterializedSyncFixture>
>;

/**
 * The materialized fixture with its content key sealed again at epoch 3, so
 * a served epoch-1 bundle is history this reader may be unable to open.
 */
export async function createEpochThreeHistoryFixture() {
  const fixture = await createMaterializedSyncFixture();
  const currentBundle = await sealContentKeyBundle({
    ...fixture,
    bundle: fixture.writerProjection.contentKeyBundle,
    contentKeyEpoch: 3,
  });
  const historicalTarget = currentBundle.targets[0];
  if (!historicalTarget) {
    throw new Error("Expected a historical content-key target");
  }
  return {
    ...fixture,
    currentBundle,
    currentWriterProjection: {
      ...fixture.writerProjection,
      contentKeyBundle: currentBundle,
    },
    historicalTarget,
  };
}

/**
 * That fixture with a history-verifying plan and nothing pending. Given
 * `execSql`, the plan verifies the projection there instead of trusting it.
 */
export async function createEpochThreeHistoryPlan(execSql?: ExecSql) {
  const fixture = await createEpochThreeHistoryFixture();
  const materializedPlan = await buildMaterializedDocumentSyncPlan({
    author: fixture.author,
    historyVerification: true,
    localVersionVector: null,
    pendingUpdates: [],
    targetSecretKey: fixture.secretKey,
    writerProjection: fixture.currentWriterProjection,
    ...(execSql
      ? { execSql, resolveProjectionUserKey: fixture.resolveProjectionUserKey }
      : { trustedLocalProjection: true }),
  });
  return { ...fixture, materializedPlan };
}

type EpochThreeHistoryPlan = Pick<
  Awaited<ReturnType<typeof createEpochThreeHistoryPlan>>,
  "currentWriterProjection" | "materializedPlan" | "secretKey"
>;

/** An update the fixture's author signed against its plan's link set. */
export function signHistoryUpdate(
  fixture: Pick<MaterializedSyncFixture, "author"> &
    Pick<EpochThreeHistoryPlan, "materializedPlan">,
  update: { contentKeyEpoch: number; id: string; targetHash: string },
) {
  return createSignedSyncResponseUpdate({
    accessManifestHash:
      fixture.materializedPlan.plan.expectedLinkSetManifestHash,
    author: fixture.author,
    plan: fixture.materializedPlan.plan,
    ...update,
  });
}

/**
 * `bundle` served as epoch 1 with one target moved to a container key epoch
 * this reader never held, under that target list's own hash.
 */
export async function unavailableEpochOneBundle(
  bundle: DocumentContentKeyBundleResponse,
  historicalTarget: DocumentContentKeyBundleResponse["targets"][number],
  containerKeyEpochId: string,
) {
  const target = { ...historicalTarget, containerKeyEpochId };
  return {
    bundle: {
      ...bundle,
      contentKeyEpoch: 1,
      targetHash: await computeDocumentContentKeyTargetHash([
        targetEnvelopeReference(target),
      ]),
      targets: [target],
    },
    target,
  };
}

/**
 * Unwraps `response`'s content keys while allowing unavailable epochs and
 * settles to what it threw, or null. Given `execSql`, decryptable siblings
 * are validated there before raw-history availability can win.
 */
export function unwrapAllowingUnavailableEpochs(
  fixture: EpochThreeHistoryPlan,
  response: DocumentSyncResponse,
  execSql?: ExecSql,
): Promise<unknown> {
  const { plan } = fixture.materializedPlan;
  return unwrapDocumentSyncResponseContentKeys({
    allowUnavailableEpochKeys: true,
    currentContentKey: fixture.materializedPlan.contentKey,
    currentContentKeyBundle: plan.sourceContentKeyBundle,
    ...(execSql
      ? {
          execSql,
          onRawHistoryUnavailable: ({ contentKeysByEpoch, updates }) =>
            validateDecryptableRawHistorySiblings({
              contentKeysByEpoch,
              documentId: plan.documentId,
              organizationId: plan.organizationId,
              response,
              updates,
            }),
        }
      : {}),
    response,
    targetSecretKey: fixture.secretKey,
    trustedLocalProjection: true,
    writerProjection: fixture.currentWriterProjection,
  }).then(
    () => null,
    (thrown: unknown) => thrown,
  );
}

/** Asserts poison isolation rather than raw-history unavailability. */
export function expectPoisonIsolation(error: unknown) {
  expect(isDocumentSyncUpdateIsolationError(error)).toBe(true);
  expect(error).not.toBeInstanceOf(DocumentRawHistoryUnavailableError);
  if (!isDocumentSyncUpdateIsolationError(error)) {
    throw new Error("Expected a poison-isolation error");
  }
  return error;
}
