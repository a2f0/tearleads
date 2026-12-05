import {
  type ContainerAccessEventBody,
  computeDocumentContentKeyTargetHash,
  deriveContainerKekWrappingPublicKey,
  deriveDocumentContentKeyCommitment,
  toFingerprint,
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
} from "./ancestorCitationScenario";
import { signEpoch1BundleWithSigner } from "./signedContentKeyBundleFixture";

export async function withCoLinkedTestDb<T>(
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

export async function createCoLinkedFixture() {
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

  const priorContentKey = crypto.getRandomValues(new Uint8Array(32));
  const priorContentKeyCommitment = await deriveDocumentContentKeyCommitment({
    contentKey: priorContentKey,
    contentKeyEpoch: 1,
    documentId,
  });
  const aliceAuthor = {
    organizationId: ORGANIZATION_ID,
    signerDeviceId: "test-device",
    signerKeyFingerprint: await toFingerprint(alice.keyPair.signingPublicKey),
    signerPrivateKey: alice.keyPair.signingPrivateKey,
    signerUserId: alice.userId,
  };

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
    const signedBundle = await signEpoch1BundleWithSigner({
      authorizingManifestHashes: input.publicPath.map(
        (node) => node.manifestHash,
      ),
      contentKeyCommitment: priorContentKeyCommitment,
      documentId,
      linkSetManifestHash: docManifest.manifestHash,
      openingContainerManifestHashes: [target.containerManifestHash],
      organizationId: ORGANIZATION_ID,
      signer: alice,
    });
    return {
      authorizingContainerPaths: [],
      contentKeyBundle: {
        contentKeyCommitment: priorContentKeyCommitment,
        contentKeyEpoch: 1,
        documentId,
        linkSetManifestHash: docManifest.manifestHash,
        predecessorBridge: null,
        sealedKeyring: null,
        signedBundle,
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
    aliceAuthor,
    buildProjection,
    childB1,
    childB2,
    childBId,
    childBKekV1,
    childBKekV2,
    createLinkDoc,
    documentId,
    priorContentKey,
    resolveUserKey,
    root1,
    root2,
    root3,
  };
}
