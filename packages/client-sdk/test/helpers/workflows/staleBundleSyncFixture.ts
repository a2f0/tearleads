import { computeDocumentContentKeyTargetHash } from "@tearleads/crypto";
import {
  createContainerWriterProjectionFixture,
  createTestExecSql,
} from "@tearleads/test-utils";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { buildMaterializedContainerRekeyPlan } from "../../../src/workflows/containers/child/rekey";
import { getOnlyTarget } from "../data/documentFixtures";
import { createMaterializedSyncFixture } from "./materializedSyncFixture";

/**
 * Simulates a linked container KEK rotating beneath a stored content-key
 * bundle while carrying the container's predecessor KEK keyring, so a writer
 * can unwrap the stale bundle, seal the rotated DEK predecessor bridge and
 * keyring, and heal to the new container epoch.
 */
export async function createStaleBundleSyncFixture() {
  const fixture = await createMaterializedSyncFixture();
  const staleBundle = fixture.writerProjection.contentKeyBundle;
  const setup = await createTestExecSql("stale-bundle-rekey-setup");
  try {
    const rotated = await buildMaterializedContainerRekeyPlan({
      author: fixture.author,
      execSql: setup.execSql,
      previousProjection: fixture.projection,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      targetSecretKey: fixture.secretKey,
    });
    const rotatedProjection = rotated.writerProjection;
    const derivedTarget = getOnlyTarget(rotatedProjection);
    const rotatedTarget = {
      containerId: derivedTarget.containerId,
      containerManifestHash: derivedTarget.containerManifestHash,
      containerKeyEpochId: derivedTarget.containerKeyEpochId,
      containerKeyEpoch: derivedTarget.containerKeyEpoch,
    };
    const staleWriterProjection: DocumentWriterProjectionResponse = {
      ...fixture.writerProjection,
      contentKeyBundleStale: true,
      documentContainerManifestHistory: [
        ...fixture.writerProjection.documentContainerManifestHistory,
        ...rotatedProjection.path,
        ...rotatedProjection.containerKeks.flatMap(
          (kek) => kek.containerManifestHistory,
        ),
      ],
      documentKekTargets: {
        documentId: fixture.writerProjection.documentId,
        documentKeyTargetHash: await computeDocumentContentKeyTargetHash([
          rotatedTarget,
        ]),
        linkSetManifestHash:
          fixture.writerProjection.documentManifest.manifestHash,
        linkedContainerKeyEpochIds: [rotatedTarget.containerKeyEpochId],
        linkedContainerManifestHashes: [rotatedTarget.containerManifestHash],
        targets: [rotatedTarget],
      },
      authorizingContainerPaths: [rotatedProjection],
    };

    return { ...fixture, rotatedTarget, staleBundle, staleWriterProjection };
  } finally {
    setup.close();
  }
}

/**
 * Simulates a stale bundle whose target container KEK epoch predates the
 * current container path with no predecessor KEK bridge, so a read-only sync
 * degrades rather than unwrapping the stale bundle.
 */
export async function createUnbridgedStaleBundleSyncFixture() {
  const fixture = await createMaterializedSyncFixture();
  const staleBundle = fixture.writerProjection.contentKeyBundle;
  const containerId = staleBundle.targets[0]?.containerId;
  if (!containerId) {
    throw new Error("Expected the fixture bundle to carry a container target");
  }
  const rotatedProjection = await createContainerWriterProjectionFixture({
    containerId,
    encapsulationPublicKey: fixture.publicKey,
    organizationId: fixture.author.organizationId,
    signerKeyFingerprint: fixture.author.signerKeyFingerprint,
    signerPrivateKey: fixture.author.signerPrivateKey,
    userId: fixture.author.signerUserId,
  });
  const derivedTarget = getOnlyTarget(rotatedProjection);
  const rotatedTarget = {
    containerId: derivedTarget.containerId,
    containerManifestHash: derivedTarget.containerManifestHash,
    containerKeyEpochId: derivedTarget.containerKeyEpochId,
    containerKeyEpoch: derivedTarget.containerKeyEpoch,
  };
  const staleWriterProjection: DocumentWriterProjectionResponse = {
    ...fixture.writerProjection,
    contentKeyBundleStale: true,
    documentKekTargets: {
      documentId: fixture.writerProjection.documentId,
      documentKeyTargetHash: await computeDocumentContentKeyTargetHash([
        rotatedTarget,
      ]),
      linkSetManifestHash:
        fixture.writerProjection.documentManifest.manifestHash,
      linkedContainerKeyEpochIds: [rotatedTarget.containerKeyEpochId],
      linkedContainerManifestHashes: [rotatedTarget.containerManifestHash],
      targets: [rotatedTarget],
    },
    authorizingContainerPaths: [rotatedProjection],
  };

  return { ...fixture, rotatedTarget, staleBundle, staleWriterProjection };
}
