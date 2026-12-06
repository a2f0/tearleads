import { expect, test } from "bun:test";
import { computeDocumentContentKeyTargetHash } from "@tearleads/crypto";
import {
  createContainerWriterProjectionFixture,
  createTestExecSql,
} from "@tearleads/test-utils";
import { isDocumentLinkSetMutationRequest } from "@tearleads/validators/request";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import {
  deriveDocumentTargetFromProjection,
  unwrapContainerKekPath,
  unwrapDocumentContentKeyTarget,
} from "../../../data/documents/shared/projection";
import { documentContainerProjections } from "../../../data/keyingProjectionVerification/document/documentContainerProjections";
import { buildMaterializedContainerRekeyPlan } from "../../containers/child/rekey";
import { buildMaterializedDocumentLinkSetMutationPlan } from "./index";

test("linking a document with a stale content-key bundle rotates epoch 1 -> 2 and wraps all current heads", async () => {
  const { close, execSql } = await createTestExecSql("link-set-stale-heal");
  try {
    const fixture = await createMaterializedSyncFixture();
    const targetContainerProjection =
      await createContainerWriterProjectionFixture({
        containerId: "sibling-folder",
        encapsulationPublicKey: fixture.publicKey,
        organizationId: fixture.author.organizationId,
        signerDeviceId: fixture.author.signerDeviceId,
        signerKeyFingerprint: fixture.author.signerKeyFingerprint,
        signerPrivateKey: fixture.author.signerPrivateKey,
        userId: fixture.author.signerUserId,
      });

    // Rotate the document's existing container KEK so its content-key bundle
    // becomes stale (`contentKeyBundleStale: true`).
    const previousProjection = documentContainerProjections(
      fixture.writerProjection,
    )[0];
    if (!previousProjection)
      throw new Error("Expected existing container path");
    const rotated = await buildMaterializedContainerRekeyPlan({
      author: fixture.author,
      execSql,
      previousProjection,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      targetSecretKey: fixture.secretKey,
    });
    const rotatedTarget = deriveDocumentTargetFromProjection(
      rotated.writerProjection,
    );
    const staleWriterProjection: DocumentWriterProjectionResponse = {
      ...fixture.writerProjection,
      authorizingContainerPaths: [rotated.writerProjection],
      contentKeyBundleStale: true,
      documentContainerManifestHistory: [
        ...fixture.writerProjection.documentContainerManifestHistory,
        ...previousProjection.path,
      ],
      documentKekTargets: {
        ...fixture.writerProjection.documentKekTargets,
        documentKeyTargetHash: await computeDocumentContentKeyTargetHash([
          rotatedTarget,
        ]),
        linkedContainerKeyEpochIds: [rotatedTarget.containerKeyEpochId],
        linkedContainerManifestHashes: [rotatedTarget.containerManifestHash],
        targets: [{ ...rotatedTarget }],
      },
    };

    const materialized = await buildMaterializedDocumentLinkSetMutationPlan({
      author: fixture.author,
      execSql,
      operation: "link",
      prepareBlobRewraps: async () => [],
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      targetContainerProjection,
      targetSecretKey: fixture.secretKey,
      writerProjection: staleWriterProjection,
    });

    expect(materialized.contentKeyRotated).toBe(true);
    expect(materialized.plan.contentKeyEpoch).toBe(2);
    expect(isDocumentLinkSetMutationRequest(materialized.plan.request)).toBe(
      true,
    );
    expect(
      materialized.plan.request.contentKeyBundle.signedBundle,
    ).toBeDefined();
    expect(
      materialized.plan.request.contentKeyBundle.predecessorBridge,
    ).not.toBeNull();
    expect(
      materialized.plan.request.contentKeyBundle.sealedKeyring,
    ).not.toBeNull();

    // Both the rotated existing container and the newly linked container hold
    // fresh wraps of the rotated epoch-2 DEK under their current KEKs.
    const bundleTargets = materialized.plan.request.contentKeyBundle.targets;
    expect(bundleTargets).toHaveLength(2);
    const rotatedEnvelope = bundleTargets.find(
      (entry) => entry.containerId === rotatedTarget.containerId,
    );
    const siblingEnvelope = bundleTargets.find(
      (entry) => entry.containerId === targetContainerProjection.containerId,
    );
    expect(rotatedEnvelope?.containerKeyEpochId).toBe(
      rotatedTarget.containerKeyEpochId,
    );
    expect(siblingEnvelope?.containerKeyEpochId).toBe(
      targetContainerProjection.containerKeks.at(-1)?.containerKeyEpochId,
    );
    if (!rotatedEnvelope || !siblingEnvelope) {
      throw new Error("Expected both rotated and sibling target envelopes");
    }

    const rotatedKeks = await unwrapContainerKekPath({
      execSql,
      projection: rotated.writerProjection,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      secretKey: fixture.secretKey,
    });
    const siblingKeks = await unwrapContainerKekPath({
      execSql,
      projection: targetContainerProjection,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
      secretKey: fixture.secretKey,
    });
    const rotatedKek = rotatedKeks.get(rotatedEnvelope.containerKeyEpochId);
    const siblingKek = siblingKeks.get(siblingEnvelope.containerKeyEpochId);
    if (!rotatedKek || !siblingKek) {
      throw new Error("Expected unwrapped container KEKs");
    }

    expect(
      await unwrapDocumentContentKeyTarget({
        containerKek: rotatedKek,
        contentKeyEpoch: 2,
        documentId: fixture.writerProjection.documentId,
        envelope: rotatedEnvelope,
      }),
    ).toEqual(materialized.contentKey);
    expect(
      await unwrapDocumentContentKeyTarget({
        containerKek: siblingKek,
        contentKeyEpoch: 2,
        documentId: fixture.writerProjection.documentId,
        envelope: siblingEnvelope,
      }),
    ).toEqual(materialized.contentKey);
  } finally {
    close();
  }
});
