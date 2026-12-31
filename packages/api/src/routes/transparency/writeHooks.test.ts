import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userRootIdentityPops, users } from "@tearleads/api-shared/schema";
import { serializeKeyingCanonicalJson } from "@tearleads/crypto";
import {
  signRootIdentityPop,
  verifyRootIdentityPop,
} from "@tearleads/crypto/transparency";
import {
  isUserIdentityResponse,
  TransparencyProofEnvelopeSchema,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { buildRegistrationRequest } from "../../../test/helpers/auth/registrationFixtures";
import { authenticateKey } from "../../../test/helpers/auth/sessionAuthFixtures";
import {
  bindForTest,
  buildBind,
  buildDetach,
  detachForTest,
  stageBlob,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import {
  buildContainerDeleteRequest,
  postContainerDelete,
} from "../../../test/helpers/containers/containerDelete";
import { createReciteScenario } from "../../../test/helpers/containers/containerRecite";
import {
  buildDocumentUnlinkRequest,
  commitDocumentLinkSet,
  linkDocumentToChild,
  rootDocumentWithChild,
} from "../../../test/helpers/documents/documentLinkMutation";
import { postDocumentPurge } from "../../../test/helpers/documents/documentPurge";
import {
  asVerifiedContainerManifest,
  registeredRootDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import {
  expectChainedLeafKind,
  sequenceVerifyAllKindsAndLoadEntries,
  withWitnessedActiveTransparencyLog,
} from "../../../test/helpers/transparency/writeHooks";
import { createRouteApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { sequenceAndSignTransparencyLog } from "../../workflows/transparency/checkpointSigner";
import {
  createTestWitnessTarget,
  provisionTestTransparencyLog,
  witnessCurrentFrontierForTest,
} from "../../workflows/transparency/sequencerWitness.testFixtures";

describe("Gate 2 root_identity_pop and write-path transparency hooks", () => {
  test("verifies, stores, serves, and logs root_identity_pop on POST /auth/register and GET /auth/user-identity/:userId", async () => {
    const provisioned = await provisionTestTransparencyLog({
      prefix: "hooks-reg",
    });
    const app = createRouteApp({
      runtime: {
        ...getDefaultApiServiceRuntime(),
        transparencyLogId: provisioned.logId,
        transparencySigningKeys: new Map([
          [provisioned.logId, provisioned.signingKey],
        ]),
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

    // Omitting rootIdentityPop is refused with 400 and creates neither a user
    // nor a root-identity PoP row.
    const { rootIdentityPop: _omittedPop, ...bodyWithoutPop } = reg.body;
    const missingPopRes = await app.request("/auth/register", {
      body: JSON.stringify(bodyWithoutPop),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    expect(missingPopRes.status).toBe(400);
    expect(
      await db.select().from(users).where(eq(users.id, reg.body.userId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(userRootIdentityPops)
        .where(eq(userRootIdentityPops.userId, reg.body.userId)),
    ).toEqual([]);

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

    // Uppercase userId in rootIdentityPop is refused with 400 so Postgres uuid
    // normalization can never silently invalidate a stored signature.
    const upperRes = await app.request("/auth/register", {
      body: JSON.stringify({
        ...reg.body,
        rootIdentityPop: {
          ...validPop,
          userId: reg.body.userId.toUpperCase(),
        },
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    expect(upperRes.status).toBe(400);

    // Valid rootIdentityPop commits registration and persists the PoP row, then
    // fails closed with 503 while the active transparency log is unwitnessed.
    const okRes = await app.request("/auth/register", {
      body: JSON.stringify({ ...reg.body, rootIdentityPop: validPop }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    expect(okRes.status, await okRes.clone().text()).toBe(503);

    const [storedPop] = await db
      .select()
      .from(userRootIdentityPops)
      .where(eq(userRootIdentityPops.userId, reg.body.userId));
    expect(storedPop?.statementHash).toBe(signedPop.statementHash);

    const token = await authenticateKey(reg);
    // Before the active transparency log has a witnessed checkpoint, serving
    // an identity proof fails closed with 503.
    const unwitnessedRes = await app.request(
      `/auth/user-identity/${reg.body.userId.toUpperCase()}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        method: "GET",
      },
    );
    expect(unwitnessedRes.status).toBe(503);

    const entries = await sequenceVerifyAllKindsAndLoadEntries(provisioned, {
      minLeafKinds: 5,
    });

    const witness = createTestWitnessTarget("w-hooks.example/v1", 0x67);
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T12:05:00.000Z"),
    );

    // Once witnessed, subsequent POST /auth/register requests return 200 with a
    // valid inline transparencyProof covering the registered root_identity_pop.
    const reg2 = await buildRegistrationRequest();
    const signedPop2 = await signRootIdentityPop({
      identityTrustDomain: trustDomain,
      rootRecoveryPublicKey: reg2.publicKey,
      rootSigningPublicKey: reg2.signingPublicKey,
      rootSigningSecretKey: reg2.signingPrivateKey,
      signedAt: "2026-12-29T12:06:00.000Z",
      userId: reg2.body.userId,
    });
    const witnessedRegRes = await app.request("/auth/register", {
      body: JSON.stringify({
        ...reg2.body,
        rootIdentityPop: JSON.parse(signedPop2.signedJson),
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    expect(witnessedRegRes.status, await witnessedRegRes.clone().text()).toBe(
      200,
    );
    const witnessedRegBody = await witnessedRegRes.json();
    expect(
      TransparencyProofEnvelopeSchema.safeParse(
        witnessedRegBody.transparencyProof,
      ).success,
    ).toBe(true);
    expect(
      witnessedRegBody.transparencyProof.logs[0]?.inclusions,
    ).toContainEqual(
      expect.objectContaining({ leafHash: signedPop2.rfc6962LeafHash }),
    );

    // Query with an uppercase UUID path parameter to verify rootIdentityPop.userId
    // comes from the stored canonical lowercase row, still verifies cleanly, and
    // carries a valid transparencyProof envelope for the root_identity_pop leaf.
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
    expect(
      TransparencyProofEnvelopeSchema.safeParse(identityBody.transparencyProof)
        .success,
    ).toBe(true);
    expect(identityBody.transparencyProof.logs[0]?.inclusions).toEqual([
      expect.objectContaining({
        leafHash: signedPop.rfc6962LeafHash,
      }),
    ]);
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
    } = await withWitnessedActiveTransparencyLog(provisioned, async () => {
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

    const entries = await sequenceVerifyAllKindsAndLoadEntries(provisioned, {
      minLeafKinds: 6,
    });

    expectChainedLeafKind(entries, {
      expected: [1, 2, 3],
      kind: "access_manifest_head",
      objectId: linkedDocId,
      objectKind: "document",
      organizationId: linkedDocOrgId,
    });
    expectChainedLeafKind(entries, {
      documentId: linkedDocId,
      expected: [1, 2],
      kind: "document_content_key_bundle",
      organizationId: linkedDocOrgId,
    });

    const attachmentEntries = entries.filter(
      (entry) => entry.leafKind === "attachment_binding_event",
    );
    expect(attachmentEntries).toHaveLength(4);

    const purgeEntries = entries
      .filter((entry) => entry.leafKind === "purge_proof")
      .map((entry) => ({
        leaf: JSON.parse(entry.canonicalLeafJson) as {
          readonly sourceContainerId: string | null;
        },
        objectKey: entry.objectKey,
      }));
    expect(
      purgeEntries.find(
        (e) => e.objectKey === `manifest:document:${docOrgId}:${docId}`,
      )?.leaf.sourceContainerId,
    ).toBeNull();
    expect(
      purgeEntries.find(
        (e) => e.objectKey === `manifest:container:${childOrgId}:${childId}`,
      )?.leaf.sourceContainerId,
    ).toBeNull();
    expect(
      purgeEntries.find(
        (e) =>
          e.objectKey ===
          `manifest:document:${childOrgId}:${childMetadataDocId}`,
      )?.leaf.sourceContainerId,
    ).toBe(childId);
  });
});
