import { expect, test } from "bun:test";
import {
  computeDocumentContentKeyTargetHash,
  DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
  deriveDocumentContentKeyCommitment,
  generateSigningSeedAndKeyPair,
  KeyingVerificationError,
  toFingerprint,
} from "@tearleads/crypto";
import { createVerifiedDocumentAccessEvent } from "@tearleads/crypto/access-event-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import { createTestExecSql } from "@tearleads/test-utils";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  createScenario,
  grantBy,
  manifestBundle,
  ORGANIZATION_ID,
  ROOT_ID,
  type Signer,
} from "../../../../test/helpers/data/ancestorCitationScenario";
import { signEpoch1BundleWithSigner } from "../../../../test/helpers/data/signedContentKeyBundleFixture";
import { createTestTrustedUserIdentity } from "../../../../test/helpers/data/trustedUserIdentity";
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

async function buildProjection(input: {
  readonly authorizingManifestHashes: readonly string[];
  readonly authorizingPath: readonly ReturnType<typeof manifestBundle>[];
  readonly bundleTargetManifest: {
    readonly containerId: string;
    readonly containerKeyEpoch: number;
    readonly containerKeyEpochId: string | null;
    readonly manifestHash: string;
  };
  readonly contentKey?: Uint8Array | undefined;
  readonly documentId: string;
  readonly documentManifest: Awaited<
    ReturnType<typeof createDocumentLinkSetManifestFixture>
  >;
  readonly extraHistory?:
    | readonly ReturnType<typeof manifestBundle>[]
    | undefined;
  readonly extraPaths?:
    | readonly (readonly ReturnType<typeof manifestBundle>[])[]
    | undefined;
  readonly openingManifestHash: string;
  readonly signer: Signer;
}): Promise<DocumentWriterProjectionResponse> {
  const contentKey =
    input.contentKey ?? crypto.getRandomValues(new Uint8Array(32));
  const contentKeyCommitment = await deriveDocumentContentKeyCommitment({
    contentKey,
    contentKeyEpoch: 1,
    documentId: input.documentId,
  });
  const target = {
    containerId: input.bundleTargetManifest.containerId,
    containerKeyEpoch: input.bundleTargetManifest.containerKeyEpoch,
    containerKeyEpochId:
      input.bundleTargetManifest.containerKeyEpochId ?? "missing",
    containerManifestHash: input.bundleTargetManifest.manifestHash,
  };
  const targetHash = await computeDocumentContentKeyTargetHash([target]);
  const signedBundle = await signEpoch1BundleWithSigner({
    authorizingManifestHashes: input.authorizingManifestHashes,
    contentKeyCommitment,
    documentId: input.documentId,
    linkSetManifestHash: input.documentManifest.manifestHash,
    openingContainerManifestHashes: [input.openingManifestHash],
    organizationId: ORGANIZATION_ID,
    signer: input.signer,
  });
  const leaf = input.authorizingPath.at(-1);
  if (!leaf) throw new Error("Expected non-empty authorizing path");
  const leafState = leaf.state as {
    containerId: string;
    containerKeyEpochId: string;
  };
  const leafTarget = {
    containerId: leafState.containerId,
    containerKeyEpoch: input.bundleTargetManifest.containerKeyEpoch,
    containerKeyEpochId: leafState.containerKeyEpochId,
    containerManifestHash: leaf.manifestHash,
  };
  const liveTargetHash = await computeDocumentContentKeyTargetHash([
    leafTarget,
  ]);

  return {
    authorizingContainerPaths: [],
    contentKeyBundle: {
      contentKeyCommitment,
      contentKeyEpoch: 1,
      documentId: input.documentId,
      linkSetManifestHash: input.documentManifest.manifestHash,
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
            suite: DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
          },
        },
      ],
    },
    documentContainerManifestHistory: [...(input.extraHistory ?? [])],
    documentId: input.documentId,
    documentKekTargets: {
      documentId: input.documentId,
      documentKeyTargetHash: liveTargetHash,
      linkSetManifestHash: input.documentManifest.manifestHash,
      linkedContainerKeyEpochIds: [leafTarget.containerKeyEpochId],
      linkedContainerManifestHashes: [leafTarget.containerManifestHash],
      targets: [leafTarget],
    },
    documentManifest: manifestBundle(input.documentManifest),
    documentManifestContainerPaths: [
      [...input.authorizingPath],
      ...(input.extraPaths ?? []).map((entry) => [...entry]),
    ],
    documentManifestHistory: [],
    linkedContainerPublicPaths: [
      {
        containerId: leafState.containerId,
        containerKeyEpoch: input.bundleTargetManifest.containerKeyEpoch,
        path: [...input.authorizingPath],
      },
    ],
    policyEvidence: {
      groups: [],
      organization: null,
      organizationPayloads: [],
    },
  };
}

test("dishonest server cannot plant a forged DEK K' with matching commitment and tampered signature", async () => {
  const scenario = await createScenario();
  const documentId = "forged-dek-doc";
  const docManifest = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 1,
    event: await createVerifiedDocumentAccessEvent({
      body: {
        blobRewraps: [],
        containerId: ROOT_ID,
        containerManifestHash: scenario.root1.manifestHash,
        eventType: "document.link",
      },
      dependencyManifestHashes: [scenario.root1.manifestHash],
      objectId: documentId,
      organizationId: ORGANIZATION_ID,
      previousManifestHash: null,
      signer: scenario.alice.keyPair,
      signerUserId: scenario.alice.userId,
    }),
    linkedContainerIds: [ROOT_ID],
    organizationId: ORGANIZATION_ID,
  });
  const baseProjection = await buildProjection({
    authorizingManifestHashes: [scenario.root1.manifestHash],
    authorizingPath: [manifestBundle(scenario.root1)],
    bundleTargetManifest: {
      containerId: ROOT_ID,
      containerKeyEpoch: 1,
      containerKeyEpochId: scenario.root1.state.containerKeyEpochId,
      manifestHash: scenario.root1.manifestHash,
    },
    documentId,
    documentManifest: docManifest,
    openingManifestHash: scenario.root1.manifestHash,
    signer: scenario.alice,
  });
  // Server substitutes its own chosen DEK K' and matching commitment while
  // keeping Alice's signature over the original DEK's commitment.
  const serverChosenCommitment = await deriveDocumentContentKeyCommitment({
    contentKey: new Uint8Array(32).fill(0xee),
    contentKeyEpoch: 1,
    documentId,
  });
  const forgedProjection: DocumentWriterProjectionResponse = {
    ...baseProjection,
    contentKeyBundle: {
      ...baseProjection.contentKeyBundle,
      contentKeyCommitment: serverChosenCommitment,
      signedBundle: {
        ...baseProjection.contentKeyBundle.signedBundle,
        contentKeyCommitment: serverChosenCommitment,
      },
    },
  };

  await withTestDb("forged-dek-signature", async (execSql) => {
    const error = await verifyDocumentWriterProjection({
      execSql,
      openPrincipalPolicyBundleReader,
      projection: forgedProjection,
      resolveUserKey: scenario.resolveUserKey,
    }).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(KeyingVerificationError);
    expect(error).toMatchObject({
      code: "signature_mismatch",
      message: expect.stringContaining("signature verification failed"),
    });
  });
});

test("read-only member cannot validly sign a document content-key bundle", async () => {
  const scenario = await createScenario();
  const reader: Signer = {
    keyPair: generateSigningSeedAndKeyPair(),
    userId: "carol-readonly",
  };
  const rootWithReader = await grantBy({
    accessLevel: "read",
    cited: [scenario.root1.manifestHash],
    previous: scenario.root1,
    signer: scenario.alice,
    subjectId: reader.userId,
  });
  const readerFp = await toFingerprint(reader.keyPair.signingPublicKey);
  const resolveUserKey: typeof scenario.resolveUserKey = async (userId) => {
    if (userId === reader.userId) {
      return createTestTrustedUserIdentity({
        signingKeyFingerprint: readerFp,
        signingPublicKey: reader.keyPair.signingPublicKey,
        userId: reader.userId,
      });
    }
    return scenario.resolveUserKey(userId);
  };
  const documentId = "readonly-signer-doc";
  const docManifest = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 1,
    event: await createVerifiedDocumentAccessEvent({
      body: {
        blobRewraps: [],
        containerId: ROOT_ID,
        containerManifestHash: rootWithReader.manifestHash,
        eventType: "document.link",
      },
      dependencyManifestHashes: [rootWithReader.manifestHash],
      objectId: documentId,
      organizationId: ORGANIZATION_ID,
      previousManifestHash: null,
      signer: scenario.alice.keyPair,
      signerUserId: scenario.alice.userId,
    }),
    linkedContainerIds: [ROOT_ID],
    organizationId: ORGANIZATION_ID,
  });
  const projection = await buildProjection({
    authorizingManifestHashes: [rootWithReader.manifestHash],
    authorizingPath: [manifestBundle(rootWithReader)],
    bundleTargetManifest: {
      containerId: ROOT_ID,
      containerKeyEpoch: 1,
      containerKeyEpochId: rootWithReader.state.containerKeyEpochId,
      manifestHash: rootWithReader.manifestHash,
    },
    documentId,
    documentManifest: docManifest,
    extraHistory: [manifestBundle(scenario.root1)],
    openingManifestHash: rootWithReader.manifestHash,
    signer: reader,
  });

  await withTestDb("readonly-bundle-signer", async (execSql) => {
    await expect(
      verifyDocumentWriterProjection({
        execSql,
        openPrincipalPolicyBundleReader,
        projection,
        resolveUserKey,
      }),
    ).rejects.toMatchObject({
      code: "unauthorized",
    });
  });
});

test("revoked member cannot pair a pre-revocation signed bundle with a post-revocation KEK target", async () => {
  const scenario = await createScenario();
  const documentId = "revoked-signer-doc";
  const docManifest = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 1,
    event: await createVerifiedDocumentAccessEvent({
      body: {
        blobRewraps: [],
        containerId: ROOT_ID,
        containerManifestHash: scenario.root1.manifestHash,
        eventType: "document.link",
      },
      dependencyManifestHashes: [scenario.root1.manifestHash],
      objectId: documentId,
      organizationId: ORGANIZATION_ID,
      previousManifestHash: null,
      signer: scenario.alice.keyPair,
      signerUserId: scenario.alice.userId,
    }),
    linkedContainerIds: [ROOT_ID],
    organizationId: ORGANIZATION_ID,
  });
  // Mallory (revoked at root2) signs a bundle citing pre-revocation root1 while
  // the dishonest server pairs it with post-revocation root2's KEK target.
  const projection = await buildProjection({
    authorizingManifestHashes: [scenario.root1.manifestHash],
    authorizingPath: [manifestBundle(scenario.root2)],
    bundleTargetManifest: {
      containerId: ROOT_ID,
      containerKeyEpoch: 2,
      containerKeyEpochId: scenario.root2.state.containerKeyEpochId,
      manifestHash: scenario.root2.manifestHash,
    },
    documentId,
    documentManifest: docManifest,
    extraHistory: [manifestBundle(scenario.root1)],
    extraPaths: [[manifestBundle(scenario.root1)]],
    openingManifestHash: scenario.root1.manifestHash,
    signer: scenario.mallory,
  });

  await withTestDb("revoked-bundle-signer", async (execSql) => {
    await expect(
      verifyDocumentWriterProjection({
        execSql,
        openPrincipalPolicyBundleReader,
        projection,
        resolveUserKey: scenario.resolveUserKey,
      }),
    ).rejects.toMatchObject({
      code: "object_mismatch",
    });
  });
});

test("same-KEK container.grant advance is accepted for a writer-signed content-key bundle", async () => {
  const scenario = await createScenario();
  const rootAfterGrant = await grantBy({
    accessLevel: "read",
    cited: [scenario.root1.manifestHash],
    previous: scenario.root1,
    signer: scenario.alice,
    subjectId: "carol-grant",
  });
  const documentId = "same-kek-grant-doc";
  const docManifest = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 1,
    event: await createVerifiedDocumentAccessEvent({
      body: {
        blobRewraps: [],
        containerId: ROOT_ID,
        containerManifestHash: scenario.root1.manifestHash,
        eventType: "document.link",
      },
      dependencyManifestHashes: [scenario.root1.manifestHash],
      objectId: documentId,
      organizationId: ORGANIZATION_ID,
      previousManifestHash: null,
      signer: scenario.alice.keyPair,
      signerUserId: scenario.alice.userId,
    }),
    linkedContainerIds: [ROOT_ID],
    organizationId: ORGANIZATION_ID,
  });
  // Epoch 1 opened at root1; container.grant advanced root1 -> rootAfterGrant
  // keeping the identical containerKeyEpochId.
  const projection = await buildProjection({
    authorizingManifestHashes: [scenario.root1.manifestHash],
    authorizingPath: [manifestBundle(rootAfterGrant)],
    bundleTargetManifest: {
      containerId: ROOT_ID,
      containerKeyEpoch: 1,
      containerKeyEpochId: rootAfterGrant.state.containerKeyEpochId,
      manifestHash: rootAfterGrant.manifestHash,
    },
    documentId,
    documentManifest: docManifest,
    extraHistory: [manifestBundle(scenario.root1)],
    extraPaths: [[manifestBundle(scenario.root1)]],
    openingManifestHash: scenario.root1.manifestHash,
    signer: scenario.alice,
  });

  await withTestDb("same-kek-grant-accepted", async (execSql) => {
    await expect(
      verifyDocumentWriterProjection({
        execSql,
        openPrincipalPolicyBundleReader,
        projection,
        resolveUserKey: scenario.resolveUserKey,
      }),
    ).resolves.toMatchObject({
      manifestHash: docManifest.manifestHash,
    });
  });
});

test("authorizingManifestHashes proves ancestor write grant across later ancestor revocation on a cold device", async () => {
  const scenario = await createScenario();
  // child1 was created under root1 (where mallory was admin), and root2 later
  // revoked mallory without rekeying child1.
  const documentId = "ancestor-grant-revoked-doc";
  const docManifest = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 1,
    event: await createVerifiedDocumentAccessEvent({
      body: {
        blobRewraps: [],
        containerId: scenario.child1.state.containerId,
        containerManifestHash: scenario.child1.manifestHash,
        eventType: "document.link",
      },
      dependencyManifestHashes: [
        scenario.root1.manifestHash,
        scenario.child1.manifestHash,
      ].sort(),
      objectId: documentId,
      organizationId: ORGANIZATION_ID,
      previousManifestHash: null,
      signer: scenario.mallory.keyPair,
      signerUserId: scenario.mallory.userId,
    }),
    linkedContainerIds: [scenario.child1.state.containerId],
    organizationId: ORGANIZATION_ID,
  });
  const projection = await buildProjection({
    authorizingManifestHashes: [
      scenario.root1.manifestHash,
      scenario.child1.manifestHash,
    ],
    authorizingPath: [
      manifestBundle(scenario.root2),
      manifestBundle(scenario.child1),
    ],
    bundleTargetManifest: {
      containerId: scenario.child1.state.containerId,
      containerKeyEpoch: 1,
      containerKeyEpochId: scenario.child1.state.containerKeyEpochId,
      manifestHash: scenario.child1.manifestHash,
    },
    documentId,
    documentManifest: docManifest,
    extraHistory: [manifestBundle(scenario.root1)],
    extraPaths: [
      [manifestBundle(scenario.root1), manifestBundle(scenario.child1)],
    ],
    openingManifestHash: scenario.child1.manifestHash,
    signer: scenario.mallory,
  });

  await withTestDb("ancestor-grant-authorizing-hashes", async (execSql) => {
    await expect(
      verifyDocumentWriterProjection({
        execSql,
        openPrincipalPolicyBundleReader,
        projection,
        resolveUserKey: scenario.resolveUserKey,
      }),
    ).resolves.toMatchObject({
      manifestHash: docManifest.manifestHash,
    });
  });
});
