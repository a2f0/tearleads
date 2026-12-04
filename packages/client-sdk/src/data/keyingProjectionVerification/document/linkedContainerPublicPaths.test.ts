import { expect, test } from "bun:test";
import {
  type ContainerAccessEventBody,
  computeDocumentContentKeyTargetHash,
  deriveContainerKekWrappingPublicKey,
  KeyingVerificationError,
  unwrapContentKeyFromContainerKek,
} from "@tearleads/crypto";
import {
  createVerifiedContainerAccessEvent,
  createVerifiedDocumentAccessEvent,
} from "@tearleads/crypto/access-event-test-fixtures";
import { fixtureHash } from "@tearleads/crypto/canonical-test-fixtures";
import { createContainerManifestFixture } from "@tearleads/crypto/container-access-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import { createTestExecSql } from "@tearleads/test-utils";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  createScenario,
  grantBy,
  manifestBundle,
  ORGANIZATION_ID,
  ROOT_ID,
  successor,
} from "../../../../test/helpers/data/ancestorCitationScenario";
import { wrapBlobContentKey } from "../../blobs/attachments/projection";
import {
  assertDocumentKekPathsCurrent,
  ContainerKekRepairInaccessibleError,
} from "../../documents/shared/containerKek/containerKekCurrency";
import { buildRotatedDocumentContentKeyBundle } from "../../documents/shared/projection";
import { openPrincipalPolicyBundleReader } from "../../persistence/principalPolicy/principalPolicyBundleRepository";
import { verifyDocumentWriterProjection } from "./documentProjectionVerification";

async function withTestDb<T>(
  name: string,
  run: (
    execSql: Awaited<ReturnType<typeof createTestExecSql>>["execSql"],
  ) => Promise<T>,
): Promise<T> {
  const database = await createTestExecSql(name);
  try {
    return await run(database.execSql);
  } finally {
    database.close();
  }
}

async function createCoLinkedFixture() {
  const scenario = await createScenario();
  const { alice, resolveUserKey, root1, root2 } = scenario;
  const childBKekV1 = crypto.getRandomValues(new Uint8Array(32));
  const childBKekV2 = crypto.getRandomValues(new Uint8Array(32));
  const childBId = "co-linked-folder-b";
  const [childBPkV1, childBPkV2] = await Promise.all([
    deriveContainerKekWrappingPublicKey({
      containerId: childBId,
      keyMaterial: childBKekV1,
    }),
    deriveContainerKekWrappingPublicKey({
      containerId: childBId,
      keyMaterial: childBKekV2,
    }),
  ]);

  // Child B created under root1 (epoch 1) — stale once root advances to root2.
  const childB1Body: ContainerAccessEventBody = {
    containerKeyEpochId: "child-b-key-1",
    containerKeyPublicKey: childBPkV1,
    directGrants: [],
    eventType: "container.create",
    metadataDocumentId: `${childBId}-metadata-document`,
    parentContainerId: ROOT_ID,
    parentManifestHash: root1.manifestHash,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [],
    systemSlot: null,
  };
  const childB1 = await createContainerManifestFixture({
    containerId: childBId,
    containerKeyEpochId: "child-b-key-1",
    containerKeyPublicKey: childBPkV1,
    directGrants: [],
    event: await createVerifiedContainerAccessEvent({
      body: childB1Body,
      dependencyManifestHashes: [root1.manifestHash],
      objectId: childBId,
      organizationId: ORGANIZATION_ID,
      previousManifestHash: null,
      signer: alice.keyPair,
      signerUserId: alice.userId,
    }),
    organizationId: ORGANIZATION_ID,
    parentContainerId: ROOT_ID,
    parentManifestHash: root1.manifestHash,
    signer: alice.keyPair,
    signerUserId: alice.userId,
  });

  // Child B rekeyed under root2 (epoch 2) — KEK-current under root2.
  const childB2 = await successor({
    body: {
      containerKeyEpochId: "child-b-key-2",
      containerKeyPublicKey: childBPkV2,
      eventType: "container.rekey",
      keyringHash: await fixtureHash("child-b-keyring-2"),
      parentManifestHash: root2.manifestHash,
      predecessorBridgeHash: await fixtureHash("child-b-bridge-2"),
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
    },
    cited: [root2.manifestHash],
    previous: childB1,
    signer: alice,
    state: () => ({
      containerKeyEpochId: "child-b-key-2",
      parentManifestHash: root2.manifestHash,
    }),
  });

  // Harmless grant on root2 -> root3 preserving root2's containerKeyEpochId ("root-key-2").
  const root3 = await grantBy({
    cited: [root2.manifestHash],
    previous: root2,
    signer: alice,
    subjectId: "bob",
  });

  const documentId = "doc-co-linked-public-paths";
  const createLinkDoc = async (parent: typeof root1, leaf: typeof childB1) =>
    createDocumentLinkSetManifestFixture({
      documentId,
      epoch: 1,
      event: await createVerifiedDocumentAccessEvent({
        body: {
          blobRewraps: [],
          containerId: childBId,
          containerManifestHash: leaf.manifestHash,
          eventType: "document.link",
        },
        dependencyManifestHashes: [
          parent.manifestHash,
          leaf.manifestHash,
        ].sort(),
        objectId: documentId,
        organizationId: ORGANIZATION_ID,
        previousManifestHash: null,
        signer: alice.keyPair,
        signerUserId: alice.userId,
      }),
      linkedContainerIds: [childBId],
      organizationId: ORGANIZATION_ID,
    });
  const d1 = await createLinkDoc(root1, childB1);

  const buildProjection = async (input: {
    readonly documentManifest?: typeof d1;
    readonly historyBundles: readonly (typeof root1)[];
    readonly publicPath: readonly (typeof root1)[];
    readonly targetEpoch: number;
    readonly targetManifest: typeof childB1;
  }): Promise<DocumentWriterProjectionResponse> => {
    const docManifest = input.documentManifest ?? d1;
    const target = {
      containerId: input.targetManifest.state.containerId,
      containerKeyEpoch: input.targetEpoch,
      containerKeyEpochId:
        input.targetManifest.state.containerKeyEpochId ?? "missing",
      containerManifestHash: input.targetManifest.manifestHash,
    };
    const targetHash = await computeDocumentContentKeyTargetHash([target]);
    return {
      authorizingContainerPaths: [],
      contentKeyBundle: {
        contentKeyCommitment: "c".repeat(64),
        contentKeyEpoch: 1,
        documentId,
        linkSetManifestHash: docManifest.manifestHash,
        targetHash,
        targets: [
          {
            ...target,
            wrappedKey: "A".repeat(64),
            wrappingMetadata: {
              kemCipherText: `${"A".repeat(2091)}=`,
              suite:
                "tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek",
            },
          },
        ],
      },
      contentKeyBundleStale: true,
      documentContainerManifestHistory:
        input.historyBundles.map(manifestBundle),
      documentId,
      documentKekTargets: {
        documentId,
        documentKeyTargetHash: targetHash,
        linkSetManifestHash: docManifest.manifestHash,
        linkedContainerKeyEpochIds: [target.containerKeyEpochId],
        linkedContainerManifestHashes: [target.containerManifestHash],
        targets: [target],
      },
      documentManifest: manifestBundle(docManifest),
      documentManifestContainerPaths: [[root1, childB1].map(manifestBundle)],
      documentManifestHistory: [],
      linkedContainerPublicPaths: [
        {
          containerId: childBId,
          containerKeyEpoch: input.targetEpoch,
          path: input.publicPath.map(manifestBundle),
        },
      ],
      policyEvidence: {
        groups: [],
        organization: null,
        organizationPayloads: [],
      },
    };
  };

  return {
    buildProjection,
    childB1,
    childB2,
    childBId,
    childBKekV1,
    childBKekV2,
    createLinkDoc,
    documentId,
    resolveUserKey,
    root1,
    root2,
    root3,
  };
}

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
    const freshDocDek = crypto.getRandomValues(new Uint8Array(32));
    const rotatedBundle = await buildRotatedDocumentContentKeyBundle({
      contentKey: freshDocDek,
      writerProjection: projection,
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
      secretKey: new Uint8Array(32),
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
      trustedLocalProjection: true,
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
        contentKey: crypto.getRandomValues(new Uint8Array(32)),
        writerProjection: staleProjection,
      }),
    ).rejects.toBeInstanceOf(ContainerKekRepairInaccessibleError);
    await expect(
      wrapBlobContentKey({
        blobId: crypto.randomUUID(),
        contentKey: crypto.getRandomValues(new Uint8Array(32)),
        contentKeyEpoch: 1,
        secretKey: new Uint8Array(32),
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
        trustedLocalProjection: true,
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
