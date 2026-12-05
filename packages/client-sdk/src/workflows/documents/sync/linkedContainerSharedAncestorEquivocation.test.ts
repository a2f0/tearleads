import { expect, test } from "bun:test";
import {
  computeDocumentContentKeyTargetHash,
  KeyingVerificationError,
} from "@tearleads/crypto";
import { createVerifiedDocumentAccessEvent } from "@tearleads/crypto/access-event-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import { createTestExecSql } from "@tearleads/test-utils";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { manifestBundle } from "../../../../test/helpers/data/ancestorCitationScenario";
import {
  createParentProjection,
  createParentProjectionUserKeyResolver,
} from "../../../../test/helpers/data/containerFixtures";
import { signEpoch1ContentKeyBundleForFixture } from "../../../../test/helpers/data/signedContentKeyBundleFixture";
import { verifyDocumentWriterProjection } from "../../../data/keyingProjectionVerification/document/documentProjectionVerification";
import { openPrincipalPolicyBundleReader } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import {
  buildMaterializedContainerCreatePlan,
  childContainerWriterProjectionFromCreatePlan,
} from "../../containers/child/create";
import { buildMaterializedContainerRekeyPlan } from "../../containers/child/rekey";

test("cold device accepts consistent shared root and rejects co-linked public path pinned to an older shared root", async () => {
  const root = await createParentProjection();
  const resolveUserKey = createParentProjectionUserKeyResolver(root);
  const setupDb = await createTestExecSql("shared-ancestor-setup");
  try {
    const baseInput = {
      author: root.author,
      execSql: setupDb.execSql,
      persistVerificationCheckpoints: false,
      resolveProjectionUserKey: resolveUserKey,
      targetSecretKey: root.secretKey,
    };

    // 1. Both folderA1 and folderB1 start under root1 (pre-revocation).
    const folderA1Proj = childContainerWriterProjectionFromCreatePlan({
      materializedPlan: await buildMaterializedContainerCreatePlan({
        ...baseInput,
        containerId: "folder-a-shared-root",
        parentProjection: root.projection,
        parentSecretKey: root.secretKey,
      }),
      parentProjection: root.projection,
    });
    const folderB1Proj = childContainerWriterProjectionFromCreatePlan({
      materializedPlan: await buildMaterializedContainerCreatePlan({
        ...baseInput,
        containerId: "folder-b-shared-root",
        parentProjection: root.projection,
        parentSecretKey: root.secretKey,
      }),
      parentProjection: root.projection,
    });

    // 2. Document links folderA1 -> folderB1 while both are under root1.
    //    Document lineage floors therefore only prove root1, folderA1, folderB1.
    const root1Bundle = root.projection.path[0];
    const folderA1Bundle = folderA1Proj.path.at(-1);
    const folderB1Bundle = folderB1Proj.path.at(-1);
    if (!root1Bundle || !folderA1Bundle || !folderB1Bundle) {
      throw new Error("Expected initial container manifest bundles");
    }
    const documentId = "doc-shared-root-equivocation";
    const organizationId = root.author.organizationId;
    const signer = {
      signingPrivateKey: root.author.signerPrivateKey,
      signingPublicKey: root.signingPublicKey,
    };
    const d1 = await createDocumentLinkSetManifestFixture({
      documentId,
      epoch: 1,
      event: await createVerifiedDocumentAccessEvent({
        body: {
          blobRewraps: [],
          containerId: folderA1Proj.containerId,
          containerManifestHash: folderA1Bundle.manifestHash,
          eventType: "document.link",
        },
        dependencyManifestHashes: [
          root1Bundle.manifestHash,
          folderA1Bundle.manifestHash,
        ].sort(),
        objectId: documentId,
        organizationId,
        previousManifestHash: null,
        signer,
        signerUserId: root.userId,
      }),
      linkedContainerIds: [folderA1Proj.containerId],
      organizationId,
    });
    const d2 = await createDocumentLinkSetManifestFixture({
      documentId,
      epoch: 2,
      event: await createVerifiedDocumentAccessEvent({
        body: {
          blobRewraps: [],
          containerId: folderB1Proj.containerId,
          containerManifestHash: folderB1Bundle.manifestHash,
          eventType: "document.link",
        },
        dependencyManifestHashes: [
          root1Bundle.manifestHash,
          folderA1Bundle.manifestHash,
          folderB1Bundle.manifestHash,
        ].sort(),
        objectId: documentId,
        organizationId,
        previousManifestHash: d1.manifestHash,
        signer,
        signerUserId: root.userId,
      }),
      linkedContainerIds: [folderA1Proj.containerId, folderB1Proj.containerId],
      organizationId,
      previousManifestHash: d1.manifestHash,
    });

    // 3. Rotate root1 -> root2, then carry rekeys for both folderA and folderB.
    const rotatedRoot = await buildMaterializedContainerRekeyPlan({
      ...baseInput,
      previousProjection: root.projection,
    });
    const rekeyUnderRoot2 = async (proj: typeof folderA1Proj) =>
      (
        await buildMaterializedContainerRekeyPlan({
          ...baseInput,
          previousProjection: {
            ...proj,
            path: [...rotatedRoot.writerProjection.path, ...proj.path.slice(1)],
            containerKeks: [
              ...rotatedRoot.writerProjection.containerKeks,
              ...proj.containerKeks.slice(1),
            ],
          },
        })
      ).writerProjection;
    const folderA2Proj = await rekeyUnderRoot2(folderA1Proj);
    const folderB2Proj = await rekeyUnderRoot2(folderB1Proj);

    const root2Bundle = rotatedRoot.writerProjection.path[0];
    const folderA2Bundle = folderA2Proj.path.at(-1);
    const folderB2Bundle = folderB2Proj.path.at(-1);
    if (!root2Bundle || !folderA2Bundle || !folderB2Bundle) {
      throw new Error("Expected post-rotation container manifest bundles");
    }

    const buildProjection = async (
      authProj: typeof folderA1Proj,
      publicProj: typeof folderB1Proj,
      publicEpoch: number,
      history: typeof folderB1Proj.path,
    ): Promise<DocumentWriterProjectionResponse> => {
      const authLeaf = authProj.path.at(-1);
      const publicLeaf = publicProj.path.at(-1);
      const publicKek = publicProj.containerKeks.at(-1);
      const aKek = authProj.containerKeks.at(-1);
      if (!authLeaf || !publicLeaf || !publicKek || !aKek) {
        throw new Error("Expected leaf and KEK");
      }
      const targets = [
        {
          containerId: authProj.containerId,
          containerKeyEpoch: aKek.containerKeyEpoch,
          containerKeyEpochId: aKek.containerKeyEpochId,
          containerManifestHash: authLeaf.manifestHash,
        },
        {
          containerId: publicProj.containerId,
          containerKeyEpoch: publicEpoch,
          containerKeyEpochId: publicKek.containerKeyEpochId,
          containerManifestHash: publicLeaf.manifestHash,
        },
      ];
      const targetHash = await computeDocumentContentKeyTargetHash(targets);
      const signedBundle = signEpoch1ContentKeyBundleForFixture({
        author: root.author,
        authorizingManifestHashes: [
          ...authProj.path.map((bundle) => bundle.manifestHash),
        ],
        contentKeyCommitment: "c".repeat(64),
        documentId,
        linkSetManifestHash: d2.manifestHash,
        openingContainerManifestHashes: targets.map(
          (target) => target.containerManifestHash,
        ),
        organizationId,
      });
      return {
        authorizingContainerPaths: [authProj],
        contentKeyBundle: {
          contentKeyCommitment: "c".repeat(64),
          contentKeyEpoch: 1,
          documentId,
          linkSetManifestHash: d2.manifestHash,
          predecessorBridge: null,
          sealedKeyring: null,
          signedBundle,
          targetHash,
          targets: targets.map((target) => ({
            ...target,
            wrappedKey: "A".repeat(64),
            wrappingMetadata: {
              kemCipherText: `${"A".repeat(2091)}=`,
              suite:
                "tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek",
            },
          })),
        },
        contentKeyBundleStale: true,
        documentContainerManifestHistory: history,
        documentId,
        documentKekTargets: {
          documentId,
          documentKeyTargetHash: targetHash,
          linkSetManifestHash: d2.manifestHash,
          linkedContainerKeyEpochIds: targets.map((t) => t.containerKeyEpochId),
          linkedContainerManifestHashes: targets.map(
            (t) => t.containerManifestHash,
          ),
          targets,
        },
        documentManifest: manifestBundle(d2),
        documentManifestContainerPaths: [
          [root1Bundle, folderA1Bundle],
          [root1Bundle, folderB1Bundle],
        ],
        documentManifestHistory: [manifestBundle(d1)],
        linkedContainerPublicPaths: [
          {
            containerId: publicProj.containerId,
            containerKeyEpoch: publicEpoch,
            path: publicProj.path,
          },
        ],
        policyEvidence: root.projection.policyEvidence,
      };
    };

    const history = [root1Bundle, root2Bundle, folderA1Bundle, folderB1Bundle];

    // Positive control: honest [root2, folderB2] paired with [root2, folderA2]
    // verifies cleanly on a brand-new cold DB.
    const honestProjection = await buildProjection(
      folderA2Proj,
      folderB2Proj,
      2,
      history,
    );
    const honestColdDb = await createTestExecSql("shared-ancestor-honest-cold");
    try {
      await verifyDocumentWriterProjection({
        execSql: honestColdDb.execSql,
        openPrincipalPolicyBundleReader,
        projection: honestProjection,
        resolveUserKey,
      });
    } finally {
      honestColdDb.close();
    }

    // Attack 1: fresh authorizing [root2, folderA2] paired with pre-revocation
    // co-linked [root1, folderB1] on a brand-new cold DB.
    const splitRootOlderPublic = await buildProjection(
      folderA2Proj,
      folderB1Proj,
      1,
      history,
    );
    const attackColdDb1 = await createTestExecSql("shared-ancestor-attack-1");
    try {
      await expect(
        verifyDocumentWriterProjection({
          execSql: attackColdDb1.execSql,
          openPrincipalPolicyBundleReader,
          projection: splitRootOlderPublic,
          resolveUserKey,
        }),
      ).rejects.toMatchObject({
        code: "equivocation",
        name: KeyingVerificationError.name,
      });
    } finally {
      attackColdDb1.close();
    }

    // Attack 2: pre-revocation authorizing [root1, folderA1] paired with fresh
    // co-linked [root2, folderB2] on a cold DB (checkpoint monotonicity alone
    // accepts root1 -> root2, so only cross-path shared-ancestor consistency
    // stops the writer from wrapping to pre-revocation folderA1).
    const splitRootOlderAuth = await buildProjection(
      folderA1Proj,
      folderB2Proj,
      2,
      history,
    );
    const attackColdDb2 = await createTestExecSql("shared-ancestor-attack-2");
    try {
      await expect(
        verifyDocumentWriterProjection({
          execSql: attackColdDb2.execSql,
          openPrincipalPolicyBundleReader,
          projection: splitRootOlderAuth,
          resolveUserKey,
        }),
      ).rejects.toMatchObject({
        code: "equivocation",
        name: KeyingVerificationError.name,
      });
    } finally {
      attackColdDb2.close();
    }
  } finally {
    setupDb.close();
  }
});
