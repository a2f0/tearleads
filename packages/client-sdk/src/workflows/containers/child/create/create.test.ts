import { expect, test } from "bun:test";
import {
  CONTAINER_KEK_MATERIAL_ID_PREFIX,
  computeContainerKekMaterialId,
  deriveContainerKekWrappingPublicKey,
  type KeyingCanonicalJson,
  unwrapContainerKekParentWrap,
  type VerifiedContainerAccessManifest,
  verifyContainerAccessManifest,
  verifyContainerKekState,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import { isContainerMutationRequest } from "@tearleads/validators/request";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import {
  createAuthor,
  createDeepNonCanonicalRecord,
  createParentProjection,
  SIGNED_AT,
} from "../../../../../test/helpers/data/containerFixtures";
import {
  buildContainerCreatePlan,
  buildMaterializedContainerCreatePlan,
} from "../..";

test("buildMaterializedContainerCreatePlan signs a child create and wraps the child KEK to the parent KEK only", async () => {
  const parent = await createParentProjection();
  const { author, signingPublicKey } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });
  const containerKey = crypto.getRandomValues(new Uint8Array(32));
  const containerKeyEpochId = await computeContainerKekMaterialId({
    containerId: "child-container",
    keyEpoch: 1,
    keyMaterial: containerKey,
  });
  const materialized = await buildMaterializedContainerCreatePlan({
    author,
    containerId: "child-container",
    containerKey,
    containerKeyEpochId,
    eventId: "child-container-event-1",
    metadataDocumentId: "child-container-metadata-document",
    parentProjection: parent.projection,
    parentSecretKey: parent.secretKey,
    signedAt: SIGNED_AT,
    trustedLocalProjection: true,
  });
  const { plan } = materialized;
  const parentManifestHash = parent.projection.path[0]?.manifestHash;
  if (!parentManifestHash) {
    throw new Error("Expected parent projection manifest");
  }

  expect(isContainerMutationRequest(plan.request)).toBe(true);
  expect(plan.body).toEqual({
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId: "child-container",
      keyMaterial: containerKey,
    }),
    systemSlot: null,
    eventType: "container.create",
    parentContainerId: parent.projection.containerId,
    parentManifestHash,
    metadataDocumentId: "child-container-metadata-document",
    containerKeyEpochId,
    directGrants: [],
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [],
  });
  expect(plan.request.userRecipientKeys).toEqual([]);
  expect(plan.request.principalPolicyRefs).toEqual([]);
  expect(
    plan.request.parentContainerPathRefs?.map((bundle) => bundle.manifestHash),
  ).toEqual(parent.projection.path.map((bundle) => bundle.manifestHash));
  expect(plan.recipientTargets).toEqual([
    {
      recipientKind: "container",
      recipientId: parent.parentKekState.containerId,
      recipientKeyEpochId: parent.parentKekState.containerKeyEpochId,
      recipientKeyFingerprint: parent.parentKekState.keyEpochHash,
    },
  ]);
  expect(plan.wraps).toHaveLength(1);
  expect(plan.wraps[0]?.recipientKind).toBe("container");

  const verifiedEvent = await verifySignedAccessEvent({
    body: plan.body as unknown as KeyingCanonicalJson,
    event: plan.event,
    signerPublicKey: signingPublicKey,
  });
  expect(verifiedEvent.ok).toBe(true);
  if (!verifiedEvent.ok) {
    throw verifiedEvent.error;
  }
  const verifiedManifest = await verifyContainerAccessManifest({
    event: verifiedEvent.value,
    expectedManifestHash: plan.manifestHash,
    manifest: plan.manifest,
    parentContainerPath: [
      parent.projection.path[0] as unknown as VerifiedContainerAccessManifest,
    ],
  });
  expect(verifiedManifest.ok).toBe(true);
  if (!verifiedManifest.ok) {
    throw verifiedManifest.error;
  }
  const verifiedKek = await verifyContainerKekState({
    containerManifest: verifiedManifest.value,
    keyEpoch: plan.keyEpoch,
    parentKekState: parent.parentKekState,
    parentManifestHistory: [
      parent.projection.path[0] as unknown as VerifiedContainerAccessManifest,
    ],
    wraps: plan.wraps,
  });
  expect(verifiedKek.ok).toBe(true);
  if (!verifiedKek.ok) {
    throw verifiedKek.error;
  }

  const [wrap] = plan.wraps;
  if (!wrap) {
    throw new Error("Expected child container KEK wrap");
  }
  const unwrappedChildKek = await unwrapContainerKekParentWrap({
    parentContainerId: parent.parentKekState.containerId,
    parentKeyMaterial: parent.parentContainerKek,
    kemCipherText: wrap.kemCipherText,
    wrappedKey: wrap.wrappedKey,
  });
  expect(Array.from(unwrappedChildKek)).toEqual(Array.from(containerKey));
  expect(verifiedKek.value.keyTargetHash).toBe(plan.keyTargetHash);
  expect(verifiedKek.value.keyEpochHash).toBe(plan.keyEpochHash);
});

test("buildMaterializedContainerCreatePlan commits generated KEK epoch ids to material", async () => {
  const parent = await createParentProjection();
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });
  const containerId = "committed-child-container";
  const containerKey = crypto.getRandomValues(new Uint8Array(32));
  const materialized = await buildMaterializedContainerCreatePlan({
    author,
    containerId,
    containerKey,
    eventId: "committed-child-container-event",
    parentProjection: parent.projection,
    parentSecretKey: parent.secretKey,
    signedAt: SIGNED_AT,
    trustedLocalProjection: true,
  });

  expect(materialized.plan.containerKeyEpochId).toBe(
    await computeContainerKekMaterialId({
      containerId,
      keyEpoch: 1,
      keyMaterial: containerKey,
    }),
  );
  expect(
    materialized.plan.containerKeyEpochId.startsWith(
      CONTAINER_KEK_MATERIAL_ID_PREFIX,
    ),
  ).toBe(true);
});

test("buildMaterializedContainerCreatePlan rejects a KEK epoch id that does not commit to its material", async () => {
  const parent = await createParentProjection();
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });

  await expect(
    buildMaterializedContainerCreatePlan({
      author,
      containerId: "mismatched-child-container",
      containerKey: crypto.getRandomValues(new Uint8Array(32)),
      containerKeyEpochId: `${CONTAINER_KEK_MATERIAL_ID_PREFIX}${"0".repeat(64)}`,
      parentProjection: parent.projection,
      parentSecretKey: parent.secretKey,
      trustedLocalProjection: true,
    }),
  ).rejects.toThrow(
    "Container key epoch id does not match the committed KEK material",
  );
});

test("buildContainerCreatePlan stamps the child with the parent's organization regardless of the author's", async () => {
  // A member writing under another org's shared root has a different personal
  // org than the parent. The child belongs to the parent's org (not the
  // author's), and the author supplies only the signer identity.
  const parent = await createParentProjection();
  const { author } = await createAuthor({ organizationId: "other-org" });

  const plan = await buildContainerCreatePlan({
    author,
    containerKey: crypto.getRandomValues(new Uint8Array(32)),

    parentProjection: parent.projection,
  });
  expect(plan.state.organizationId).toBe(parent.projection.organizationId);
  expect(plan.event.organizationId).toBe(parent.projection.organizationId);
  expect(plan.event.signerUserId).toBe(author.signerUserId);
});

test("buildContainerCreatePlan rejects stale parent projections and invalid key material", async () => {
  const parent = await createParentProjection();
  const validAuthor = (
    await createAuthor({ organizationId: parent.projection.organizationId })
  ).author;
  await expect(
    buildContainerCreatePlan({
      author: validAuthor,
      containerKey: crypto.getRandomValues(new Uint8Array(32)),

      parentProjection: {
        ...parent.projection,
        containerKeks: [
          {
            ...parent.projection.containerKeks[0],
            accessManifestHash: "stale-parent-manifest-hash",
          } as ContainerWriterProjectionResponse["containerKeks"][number],
        ],
      },
    }),
  ).rejects.toThrow("stale");

  await expect(
    buildContainerCreatePlan({
      author: validAuthor,
      containerKey: crypto.getRandomValues(new Uint8Array(16)),

      parentProjection: parent.projection,
    }),
  ).rejects.toThrow("KEK material");
});

test("buildMaterializedContainerCreatePlan rejects non-canonical parent path records before request construction", async () => {
  const parent = await createParentProjection();
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });

  await expect(
    buildMaterializedContainerCreatePlan({
      author,
      containerKey: crypto.getRandomValues(new Uint8Array(32)),
      parentProjection: {
        ...parent.projection,
        path: parent.projection.path.map((bundle) => ({
          ...bundle,
          state: {
            ...bundle.state,
            wouldBeDroppedByJson: undefined,
          },
        })),
      },
      parentSecretKey: parent.secretKey,
      trustedLocalProjection: true,
    }),
  ).rejects.toThrow("must be canonical JSON");
});

test("buildMaterializedContainerCreatePlan rejects deeply nested non-canonical parent records without overflowing", async () => {
  const parent = await createParentProjection();
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });

  await expect(
    buildMaterializedContainerCreatePlan({
      author,
      containerKey: crypto.getRandomValues(new Uint8Array(32)),
      parentProjection: {
        ...parent.projection,
        // The request cites the path by hash, so the client never re-encodes
        // its event bodies; the state it plans from is still read canonically.
        path: parent.projection.path.map((bundle) => ({
          ...bundle,
          state: {
            ...bundle.state,
            nested: createDeepNonCanonicalRecord(20_000),
          },
        })),
      },
      parentSecretKey: parent.secretKey,
      trustedLocalProjection: true,
    }),
  ).rejects.toThrow("must be canonical JSON");
});
