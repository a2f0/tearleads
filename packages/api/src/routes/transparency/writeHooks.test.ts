import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  transparencyLogEntries,
  userRootIdentityPops,
} from "@tearleads/api-shared/schema";
import { serializeKeyingCanonicalJson } from "@tearleads/crypto";
import {
  signRootIdentityPop,
  verifyRootIdentityPop,
  verifyTransparencyCheckpoint,
} from "@tearleads/crypto/transparency";
import { isUserIdentityResponse } from "@tearleads/validators/response";
import { asc, eq } from "drizzle-orm";
import { buildRegistrationRequest } from "../../../test/helpers/auth/registrationFixtures";
import { authenticateKey } from "../../../test/helpers/auth/sessionAuthFixtures";
import {
  bindForTest,
  buildBind,
  buildDetach,
  detachForTest,
  stageBlob,
} from "../../../test/helpers/blobAttachmentKit";
import {
  buildContainerDeleteRequest,
  postContainerDelete,
} from "../../../test/helpers/containerDelete";
import { createReciteScenario } from "../../../test/helpers/containerRecite";
import {
  buildDocumentUnlinkRequest,
  commitDocumentLinkSet,
  linkDocumentToChild,
  rootDocumentWithChild,
} from "../../../test/helpers/documentLinkMutation";
import { postDocumentPurge } from "../../../test/helpers/documentPurge";
import {
  asVerifiedContainerManifest,
  registeredRootDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { createRouteApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { withActiveTransparencyLogId } from "../../workflows/transparency/activeLog";
import { sequenceAndSignTransparencyLog } from "../../workflows/transparency/checkpointSigner";
import {
  runGetTransparencyCheckpointWorkflow,
  runGetTransparencyInclusionProofWorkflow,
} from "../../workflows/transparency/readLog";
import { provisionTestTransparencyLog } from "../../workflows/transparency/sequencerWitness.testFixtures";
import { verifyRfc6962InclusionProof } from "../../workflows/transparency/tileEngine.testFixtures";

describe("Gate 2 root_identity_pop and write-path transparency hooks", () => {
  test("verifies, stores, serves, and logs root_identity_pop on POST /auth/register and GET /auth/user-identity/:userId", async () => {
    const provisioned = await provisionTestTransparencyLog({
      prefix: "hooks-reg",
    });
    const app = createRouteApp({
      runtime: {
        ...getDefaultApiServiceRuntime(),
        transparencyLogId: provisioned.logId,
      },
    });
    const trustDomain = "http://localhost";
    const reg = await buildRegistrationRequest();
    const signedPop = await signRootIdentityPop({
      identityTrustDomain: trustDomain,
      rootRecoveryPublicKey: reg.publicKey,
      rootSigningPublicKey: reg.signingPublicKey,
      rootSigningSecretKey: reg.signingPrivateKey,
      signedAt: "2026-12-29T12:00:00.000Z",
      userId: reg.body.userId,
    });
    const validPop = JSON.parse(signedPop.signedJson) as Record<
      string,
      unknown
    >;

    // Wrong identityTrustDomain is refused with 400 before creating the user.
    const wrongDomainPop = JSON.parse(
      (
        await signRootIdentityPop({
          identityTrustDomain: "https://wrong-domain.example",
          rootRecoveryPublicKey: reg.publicKey,
          rootSigningPublicKey: reg.signingPublicKey,
          rootSigningSecretKey: reg.signingPrivateKey,
          signedAt: "2026-12-29T12:00:00.000Z",
          userId: reg.body.userId,
        })
      ).signedJson,
    );
    const badRes = await app.request("/auth/register", {
      body: JSON.stringify({ ...reg.body, rootIdentityPop: wrongDomainPop }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    expect(badRes.status).toBe(400);

    // Valid rootIdentityPop registers cleanly, persists, and is returned on GET /auth/user-identity/:userId.
    const okRes = await app.request("/auth/register", {
      body: JSON.stringify({ ...reg.body, rootIdentityPop: validPop }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    expect(okRes.status, await okRes.clone().text()).toBe(200);

    const [storedPop] = await db
      .select()
      .from(userRootIdentityPops)
      .where(eq(userRootIdentityPops.userId, reg.body.userId));
    expect(storedPop?.statementHash).toBe(signedPop.statementHash);

    const token = await authenticateKey(reg);
    // Query with an uppercase UUID path parameter to verify rootIdentityPop.userId
    // comes from the stored canonical lowercase row and still verifies cleanly.
    const idRes = await app.request(
      `/auth/user-identity/${reg.body.userId.toUpperCase()}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        method: "GET",
      },
    );
    expect(idRes.status).toBe(200);
    const identityBody = await idRes.json();
    expect(isUserIdentityResponse(identityBody)).toBe(true);
    expect(identityBody.rootIdentityPop).toEqual(validPop);
    const verifiedServedPop = await verifyRootIdentityPop({
      expectedIdentityTrustDomain: trustDomain,
      expectedUserId: reg.body.userId,
      rootRecoveryPublicKey: reg.publicKey,
      rootSigningPublicKey: reg.signingPublicKey,
      signedJson: serializeKeyingCanonicalJson(identityBody.rootIdentityPop),
    });
    expect(verifiedServedPop.ok).toBe(true);
    if (verifiedServedPop.ok) {
      expect(verifiedServedPop.value.statementHash).toBe(
        signedPop.statementHash,
      );
    }

    // Sequencer drains every emitted registration leaf with zero quarantines.
    const seqOutcome = await sequenceAndSignTransparencyLog(db, {
      logId: provisioned.logId,
      signingKey: provisioned.signingKey,
    });
    expect(seqOutcome.quarantinedEvents).toEqual([]);
    expect(seqOutcome.signResult.status).toBe("signed");

    const entries = await db
      .select({
        leafHash: transparencyLogEntries.leafHash,
        leafIndex: transparencyLogEntries.leafIndex,
        leafKind: transparencyLogEntries.leafKind,
        objectKey: transparencyLogEntries.objectKey,
      })
      .from(transparencyLogEntries)
      .where(eq(transparencyLogEntries.logId, provisioned.logId))
      .orderBy(asc(transparencyLogEntries.leafIndex));

    const kinds = new Set(entries.map((entry) => entry.leafKind));
    expect(kinds.has("root_identity_pop")).toBe(true);
    expect(kinds.has("user_device_state_head")).toBe(true);
    expect(kinds.has("principal_policy_head")).toBe(true);
    expect(kinds.has("access_manifest_head")).toBe(true);
    expect(kinds.has("document_content_key_bundle")).toBe(true);

    const popEntry = entries.find(
      (entry) => entry.leafKind === "root_identity_pop",
    );
    expect(popEntry?.leafHash).toBe(signedPop.rfc6962LeafHash);
    expect(popEntry?.objectKey).toBe(`user:${reg.body.userId}`);
  });

  test("emits valid lineage-chained link/unlink DEK rotation, attachment slot, and purge_proof leaves with zero quarantines", async () => {
    const provisioned = await provisionTestTransparencyLog({
      prefix: "hooks-muts",
    });

    const {
      childId,
      childMetadataDocId,
      childOrgId,
      docId,
      docOrgId,
      linkedDocId,
      linkedDocOrgId,
    } = await withActiveTransparencyLogId(provisioned.logId, async () => {
      // 1. Document link (epoch 2 manifest) + unlink (epoch 3 manifest + epoch 2 DEK rotation).
      const linkFixture = await rootDocumentWithChild();
      const { linkedDocument } = await linkDocumentToChild(linkFixture);
      const unlinkRequest = await buildDocumentUnlinkRequest({
        child: linkFixture.child,
        linkedDocument,
        owner: linkFixture.owner,
        root: linkFixture.root,
      });
      await commitDocumentLinkSet({
        documentId: linkFixture.createdDocument.id,
        operation: "unlink",
        owner: linkFixture.owner,
        request: unlinkRequest,
      });

      // 2. Document creation + attachment bind -> replace -> detach -> sequence -> re-bind + document.purge.
      const { created, owner, root } = await registeredRootDocument();
      const slotId = "hooks-slot:primary";
      const blob1 = crypto.randomUUID();
      const blob2 = crypto.randomUUID();
      const blob3 = crypto.randomUUID();
      const stage1 = await stageBlob(owner, blob1);
      const stage2 = await stageBlob(owner, blob2);
      const stage3 = await stageBlob(owner, blob3);

      const bind1 = await buildBind({
        blobId: blob1,
        document: created,
        owner,
        root,
        slotId,
        stagedBlob: stage1,
      });
      await bindForTest({ blobId: blob1, owner, request: bind1.request });

      const bind2 = await buildBind({
        blobId: blob2,
        document: created,
        expectedBindingId: bind1.binding.bindingId,
        owner,
        root,
        slotId,
        stagedBlob: stage2,
      });
      await bindForTest({ blobId: blob2, owner, request: bind2.request });

      const detachReq = await buildDetach({
        binding: bind2.binding,
        document: created,
        owner,
        root,
      });
      await detachForTest({
        binding: bind2.binding,
        blobId: blob2,
        owner,
        request: detachReq,
      });

      // Sequence before re-binding so the post-detach re-bind proves the
      // transparency_log_object_tips fallback when the pending queue is empty.
      const midSeq = await sequenceAndSignTransparencyLog(db, {
        logId: provisioned.logId,
        signingKey: provisioned.signingKey,
      });
      expect(midSeq.quarantinedEvents).toEqual([]);

      const bind3 = await buildBind({
        blobId: blob3,
        document: created,
        owner,
        root,
        slotId,
        stagedBlob: stage3,
      });
      await bindForTest({ blobId: blob3, owner, request: bind3.request });

      const purgeRes = await postDocumentPurge({
        documentId: created.id,
        documentManifestHash: created.manifestHash,
        owner,
        root,
        token: owner.token,
      });
      expect(purgeRes.status).toBe(200);

      // 3. Container create + container.delete (emits container + paired metadata document purge_proofs).
      const {
        child,
        owner: delOwner,
        root: delRoot,
      } = await createReciteScenario();
      const childMetadataDocId = asVerifiedContainerManifest(
        child.accessManifest,
      ).state.metadataDocumentId;
      const delReq = await buildContainerDeleteRequest({
        path: [delRoot.bundle, child.accessManifest],
        signer: delOwner,
      });
      const delRes = await postContainerDelete(
        child.containerId,
        delOwner,
        delReq,
      );
      expect(delRes.status, await delRes.clone().text()).toBe(200);

      return {
        childId: child.containerId,
        childMetadataDocId,
        childOrgId: asVerifiedContainerManifest(delRoot.bundle).state
          .organizationId,
        docId: created.id,
        docOrgId: asVerifiedContainerManifest(root.bundle).state.organizationId,
        linkedDocId: linkFixture.createdDocument.id,
        linkedDocOrgId: asVerifiedContainerManifest(linkFixture.root.bundle)
          .state.organizationId,
      };
    });

    const seqOutcome = await sequenceAndSignTransparencyLog(db, {
      logId: provisioned.logId,
      signingKey: provisioned.signingKey,
    });
    expect(seqOutcome.quarantinedEvents).toEqual([]);
    expect(seqOutcome.signResult.status).toBe("signed");

    const entries = await db
      .select({
        canonicalLeafJson: transparencyLogEntries.canonicalLeafJson,
        leafHash: transparencyLogEntries.leafHash,
        leafIndex: transparencyLogEntries.leafIndex,
        leafKind: transparencyLogEntries.leafKind,
        objectKey: transparencyLogEntries.objectKey,
      })
      .from(transparencyLogEntries)
      .where(eq(transparencyLogEntries.logId, provisioned.logId))
      .orderBy(asc(transparencyLogEntries.leafIndex));

    // Verify document link/unlink manifest chain (epochs 1 -> 2 -> 3) and DEK rotation (epochs 1 -> 2).
    const linkedDocManifests = entries
      .filter(
        (e) =>
          e.leafKind === "access_manifest_head" &&
          e.objectKey === `manifest:document:${linkedDocOrgId}:${linkedDocId}`,
      )
      .map(
        (e) =>
          JSON.parse(e.canonicalLeafJson) as {
            readonly epoch: number;
            readonly manifestHash: string;
            readonly prevHash: string | null;
          },
      );
    expect(linkedDocManifests.map((m) => m.epoch)).toEqual([1, 2, 3]);
    expect(linkedDocManifests[0]?.prevHash).toBeNull();
    expect(linkedDocManifests[1]?.prevHash).toBe(
      linkedDocManifests[0]?.manifestHash,
    );
    expect(linkedDocManifests[2]?.prevHash).toBe(
      linkedDocManifests[1]?.manifestHash,
    );

    const rotatedDeks = entries
      .filter(
        (e) =>
          e.leafKind === "document_content_key_bundle" &&
          e.objectKey === `dek:${linkedDocOrgId}:${linkedDocId}`,
      )
      .map(
        (e) =>
          JSON.parse(e.canonicalLeafJson) as {
            readonly bundleHash: string;
            readonly contentKeyEpoch: number;
            readonly prevHash: string | null;
          },
      );
    expect(rotatedDeks.map((d) => d.contentKeyEpoch)).toEqual([1, 2]);
    expect(rotatedDeks[0]?.prevHash).toBeNull();
    expect(rotatedDeks[1]?.prevHash).toBe(rotatedDeks[0]?.bundleHash);

    const attachmentEntries = entries.filter(
      (entry) => entry.leafKind === "attachment_binding_event",
    );
    expect(attachmentEntries).toHaveLength(4);

    const purgeEntries = entries
      .filter((entry) => entry.leafKind === "purge_proof")
      .map((entry) => ({
        leaf: JSON.parse(entry.canonicalLeafJson) as {
          readonly objectId: string;
          readonly objectKind: string;
          readonly sourceContainerId: string | null;
        },
        leafHash: entry.leafHash,
        leafIndex: entry.leafIndex,
        objectKey: entry.objectKey,
      }));
    const docPurge = purgeEntries.find(
      (e) => e.objectKey === `manifest:document:${docOrgId}:${docId}`,
    );
    expect(docPurge?.leaf.sourceContainerId).toBeNull();
    const containerPurge = purgeEntries.find(
      (e) => e.objectKey === `manifest:container:${childOrgId}:${childId}`,
    );
    expect(containerPurge?.leaf.sourceContainerId).toBeNull();
    const metadataPurge = purgeEntries.find(
      (e) =>
        e.objectKey === `manifest:document:${childOrgId}:${childMetadataDocId}`,
    );
    expect(metadataPurge?.leaf.sourceContainerId).toBe(childId);

    // Verify signed checkpoint and inclusion proof for every emitted leaf kind.
    const cp = await runGetTransparencyCheckpointWorkflow(
      db,
      provisioned.logId,
    );
    if (!cp.signedCheckpoint || !provisioned.c2spKeyPair) {
      throw new Error("expected signed checkpoint");
    }
    const verifiedCp = await verifyTransparencyCheckpoint({
      c2spEd25519PublicKey: provisioned.c2spKeyPair.publicKey,
      checkpointJson: JSON.stringify(cp.signedCheckpoint),
      logMlDsa87PublicKey: provisioned.signingKey.mlDsa87PublicKey,
    });
    expect(verifiedCp.ok).toBe(true);

    for (const sample of [attachmentEntries[3], purgeEntries[0]]) {
      if (!sample) throw new Error("expected sample entry");
      const proof = await runGetTransparencyInclusionProofWorkflow(db, {
        leafIndex: sample.leafIndex,
        logId: provisioned.logId,
        treeSize: cp.signedTreeSize,
      });
      expect(
        verifyRfc6962InclusionProof({
          auditPath: proof.auditPath,
          expectedRoot: cp.signedCheckpoint.logRoot,
          leafHash: sample.leafHash,
          leafIndex: sample.leafIndex,
          treeSize: cp.signedTreeSize,
        }),
      ).toBe(true);
    }
  });
});
