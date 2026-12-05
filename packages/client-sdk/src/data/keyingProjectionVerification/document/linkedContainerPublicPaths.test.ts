import { expect, test } from "bun:test";
import {
  deriveContainerKekWrappingPublicKey,
  KeyingVerificationError,
  unwrapContentKeyFromContainerKek,
} from "@tearleads/crypto";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  manifestBundle,
  ORGANIZATION_ID,
  ROOT_ID,
} from "../../../../test/helpers/data/ancestorCitationScenario";
import {
  createCoLinkedFixture,
  withCoLinkedTestDb as withTestDb,
} from "../../../../test/helpers/data/coLinkedPublicPathFixture";
import { wrapBlobContentKey } from "../../blobs/attachments/projection";
import {
  assertDocumentKekPathsCurrent,
  ContainerKekRepairInaccessibleError,
} from "../../documents/shared/containerKek/containerKekCurrency";
import { buildRotatedDocumentContentKeyBundle } from "../../documents/shared/projection";
import { openPrincipalPolicyBundleReader } from "../../persistence/principalPolicy/principalPolicyBundleRepository";
import { verifyDocumentWriterProjection } from "./documentProjectionVerification";

test("current co-linked public path verifies across parent grants and wraps document and blob keys", async () => {
  const f = await createCoLinkedFixture();
  // childB2 pins root2; root3 only added a grant, keeping root2's KEK epoch.
  const projection = await f.buildProjection({
    historyBundles: [f.root1, f.root2, f.childB1],
    publicPath: [f.root3, f.childB2],
    targetEpoch: 2,
    targetManifest: f.childB2,
  });
  await withTestDb("public-path-current-wrap", async (execSql) => {
    await verifyDocumentWriterProjection({
      execSql,
      openPrincipalPolicyBundleReader,
      persistVerificationCheckpoints: true,
      projection,
      resolveUserKey: f.resolveUserKey,
    });
    expect(() => assertDocumentKekPathsCurrent(projection)).not.toThrow();

    // Document DEK rotation wraps cleanly to childB2's verified ML-KEM public key.
    // Supply a synthetic authorizing path for the root so bundle signing has
    // an authorizing path ref while childB2 stays strictly public-only.
    const freshDocDek = crypto.getRandomValues(new Uint8Array(32));
    const rotatedBundle = await buildRotatedDocumentContentKeyBundle({
      author: f.aliceAuthor,
      contentKey: freshDocDek,
      organizationId: ORGANIZATION_ID,
      priorContentKey: f.priorContentKey,
      signedAt: "2026-12-04T00:00:00.000Z",
      writerProjection: {
        ...projection,
        authorizingContainerPaths: [
          {
            containerId: ROOT_ID,
            containerKeks: [
              {
                accessManifestHash: f.root3.manifestHash,
                containerId: ROOT_ID,
                containerKeyEpoch: 2,
                containerKeyEpochId:
                  f.root3.state.containerKeyEpochId ?? "root-key-2",
                containerManifestHistory: [],
                keyEpoch: {},
                keyEpochHash: "a".repeat(64),
                keyTargetHash: "b".repeat(64),
                keyring: null,
                parentContainerKeyEpochId: null,
                recipientTargets: [],
                wraps: [],
              },
            ],
            organizationId: ORGANIZATION_ID,
            path: [manifestBundle(f.root3)],
          },
        ],
      },
    });
    const [docEnvelope] = rotatedBundle.targets;
    if (!docEnvelope) throw new Error("Expected document envelope");
    const docBinding = {
      containerId: f.childBId,
      containerKeyEpochId: docEnvelope.containerKeyEpochId,
      contentKeyEpoch: rotatedBundle.contentKeyEpoch,
      kind: "Document" as const,
      objectId: f.documentId,
    };
    expect(
      await unwrapContentKeyFromContainerKek({
        binding: docBinding,
        containerKek: f.childBKekV2,
        envelope: docEnvelope,
      }),
    ).toEqual(freshDocDek);
    // Revoked epoch 1 KEK cannot open epoch 2 wrap.
    await expect(
      unwrapContentKeyFromContainerKek({
        binding: docBinding,
        containerKek: f.childBKekV1,
        envelope: docEnvelope,
      }),
    ).rejects.toThrow();

    // Blob key wraps cleanly to childB2's verified ML-KEM public key too.
    const blobId = crypto.randomUUID();
    const freshBlobDek = crypto.getRandomValues(new Uint8Array(32));
    const [blobEnvelope] = await wrapBlobContentKey({
      blobId,
      contentKey: freshBlobDek,
      contentKeyEpoch: 1,
      targets: [
        {
          bindingId: "binding-1",
          containerId: f.childBId,
          containerKeyEpoch: 2,
          containerKeyEpochId: "child-b-key-2",
          containerManifestHash: f.childB2.manifestHash,
          documentId: f.documentId,
        },
      ],
      writerProjection: projection,
    });
    if (!blobEnvelope) throw new Error("Expected blob envelope");
    expect(
      await unwrapContentKeyFromContainerKek({
        binding: {
          containerId: f.childBId,
          containerKeyEpochId: blobEnvelope.containerKeyEpochId,
          contentKeyEpoch: 1,
          kind: "Blob",
          objectId: blobId,
        },
        containerKek: f.childBKekV2,
        envelope: blobEnvelope,
      }),
    ).toEqual(freshBlobDek);
  });
});

test("stale co-linked public path allows verification for reads but refuses wraps before encryption", async () => {
  const f = await createCoLinkedFixture();
  // childB1 still pins root1 ("root-key-1") while current parent is root2 ("root-key-2").
  const staleProjection = await f.buildProjection({
    historyBundles: [f.root1],
    publicPath: [f.root2, f.childB1],
    targetEpoch: 1,
    targetManifest: f.childB1,
  });
  await withTestDb("public-path-stale-refusal", async (execSql) => {
    // Verification itself passes so read-only pulls are not blocked.
    await verifyDocumentWriterProjection({
      execSql,
      openPrincipalPolicyBundleReader,
      projection: staleProjection,
      resolveUserKey: f.resolveUserKey,
    });

    // Any wrap or currency check fails closed with ContainerKekRepairInaccessibleError.
    expect(() => assertDocumentKekPathsCurrent(staleProjection)).toThrow(
      ContainerKekRepairInaccessibleError,
    );
    await expect(
      buildRotatedDocumentContentKeyBundle({
        author: f.aliceAuthor,
        contentKey: crypto.getRandomValues(new Uint8Array(32)),
        organizationId: ORGANIZATION_ID,
        priorContentKey: f.priorContentKey,
        signedAt: "2026-12-04T00:00:00.000Z",
        writerProjection: staleProjection,
      }),
    ).rejects.toBeInstanceOf(ContainerKekRepairInaccessibleError);
    await expect(
      wrapBlobContentKey({
        blobId: crypto.randomUUID(),
        contentKey: crypto.getRandomValues(new Uint8Array(32)),
        contentKeyEpoch: 1,
        targets: [
          {
            bindingId: "binding-1",
            containerId: f.childBId,
            containerKeyEpoch: 1,
            containerKeyEpochId: "child-b-key-1",
            containerManifestHash: f.childB1.manifestHash,
            documentId: f.documentId,
          },
        ],
        writerProjection: staleProjection,
      }),
    ).rejects.toBeInstanceOf(ContainerKekRepairInaccessibleError);
  });
});

test("dishonest server rolling back a co-linked container behind a local checkpoint is rejected", async () => {
  const f = await createCoLinkedFixture();
  const currentProjection = await f.buildProjection({
    historyBundles: [f.root1, f.childB1],
    publicPath: [f.root2, f.childB2],
    targetEpoch: 2,
    targetManifest: f.childB2,
  });
  const rolledBackProjection = await f.buildProjection({
    historyBundles: [f.root1],
    publicPath: [f.root2, f.childB1],
    targetEpoch: 1,
    targetManifest: f.childB1,
  });
  await withTestDb("public-path-checkpoint-rollback", async (execSql) => {
    await verifyDocumentWriterProjection({
      execSql,
      openPrincipalPolicyBundleReader,
      persistVerificationCheckpoints: true,
      projection: currentProjection,
      resolveUserKey: f.resolveUserKey,
    });
    await expect(
      verifyDocumentWriterProjection({
        execSql,
        openPrincipalPolicyBundleReader,
        projection: rolledBackProjection,
        resolveUserKey: f.resolveUserKey,
      }),
    ).rejects.toMatchObject({ code: "rollback" });
  });
});

test("cold device with no local checkpoints rejects co-linked container rolled back behind document lineage floor", async () => {
  const f = await createCoLinkedFixture();
  const dAtChildB2 = await f.createLinkDoc(f.root2, f.childB2);
  // Dishonest server serves childB1 as current public path on a brand-new cold DB.
  const rolledBack = await f.buildProjection({
    documentManifest: dAtChildB2,
    historyBundles: [f.root1, f.root2, f.childB1, f.childB2],
    publicPath: [f.root2, f.childB1],
    targetEpoch: 1,
    targetManifest: f.childB1,
  });
  rolledBack.documentManifestContainerPaths = [
    [f.root2, f.childB2].map(manifestBundle),
  ];

  await withTestDb("public-path-cold-floor-rollback", async (execSql) => {
    await expect(
      verifyDocumentWriterProjection({
        execSql,
        openPrincipalPolicyBundleReader,
        projection: rolledBack,
        resolveUserKey: f.resolveUserKey,
      }),
    ).rejects.toMatchObject({ code: "rollback" });
  });
});

test("dishonest server substituting containerKeyPublicKey or duplicating container fails closed", async () => {
  const f = await createCoLinkedFixture();
  const base = await f.buildProjection({
    historyBundles: [f.root1, f.childB1],
    publicPath: [f.root2, f.childB2],
    targetEpoch: 2,
    targetManifest: f.childB2,
  });
  const substitutedPk = await deriveContainerKekWrappingPublicKey({
    containerId: f.childBId,
    keyMaterial: crypto.getRandomValues(new Uint8Array(32)),
  });
  const tamperedLeaf = manifestBundle(f.childB2);
  tamperedLeaf.state = {
    ...tamperedLeaf.state,
    containerKeyPublicKey: substitutedPk,
  };
  const substitutedProjection: DocumentWriterProjectionResponse = {
    ...base,
    linkedContainerPublicPaths: [
      {
        containerId: f.childBId,
        containerKeyEpoch: 2,
        path: [manifestBundle(f.root2), tamperedLeaf],
      },
    ],
  };
  await withTestDb("public-path-substituted-pk", async (execSql) => {
    await expect(
      verifyDocumentWriterProjection({
        execSql,
        openPrincipalPolicyBundleReader,
        projection: substitutedProjection,
        resolveUserKey: f.resolveUserKey,
      }),
    ).rejects.toBeInstanceOf(KeyingVerificationError);

    const duplicated: DocumentWriterProjectionResponse = {
      ...base,
      linkedContainerPublicPaths: [
        ...(base.linkedContainerPublicPaths ?? []),
        ...(base.linkedContainerPublicPaths ?? []),
      ],
    };
    await expect(
      verifyDocumentWriterProjection({
        execSql,
        openPrincipalPolicyBundleReader,
        projection: duplicated,
        resolveUserKey: f.resolveUserKey,
      }),
    ).rejects.toMatchObject({ code: "duplicate_entry" });
  });
});
