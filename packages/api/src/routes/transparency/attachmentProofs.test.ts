import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  transparencyLogEntries,
  transparencyLogPendingLeaves,
} from "@tearleads/api-shared/schema";
import {
  isBlobAttachmentBindResponse,
  isBlobAttachmentDetachResponse,
  isDocumentCreateResponse,
  isListDocumentAttachmentsResponse,
  ListRecoverableDocumentAttachmentsResponseSchema,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import {
  buildBind,
  buildDetach,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import { stageBlobEnvelopeFixture } from "../../../test/helpers/blobs/stagedBlobEnvelope";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocumentRequest,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { createRouteApp } from "../../routeApp";
import { bindBlobAttachment } from "../../services/blobs/blobMutations";
import {
  computeAttachmentSlotIdHash,
  withActiveTransparencyLogId,
} from "../../workflows/transparency/activeLog";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";

type PinnedCheckpoint = { readonly root: string; readonly size: number };

describe("Gate 3 Slice 6b attachment proof envelopes", () => {
  test("all 4 attachment routes serve Rust-verified proofs across bind, replace, detach, re-bind, active list, and recoverable list", async () => {
    const { provisioned, witness } = await createWitnessedTransparencyRouteApp(
      "s6b-attach",
      0xb1,
    );
    const runtime = {
      ...createServiceTestRuntime(),
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    };
    const app = createRouteApp({ runtime });
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;

    let pinnedSeen: PinnedCheckpoint | undefined;
    let pinnedWitnessed: PinnedCheckpoint | undefined;
    const pinnedHeaders = (jsonBody: boolean) =>
      transparencyAuthHeaders(
        alice.token,
        pinnedSeen && pinnedWitnessed
          ? {
              [provisioned.logId]: {
                seenTreeSize: pinnedSeen.size,
                witnessedTreeSize: pinnedWitnessed.size,
              },
            }
          : undefined,
        jsonBody,
      );
    const postJson = async (path: string, body: unknown) => {
      const res = await app.request(path, {
        body: JSON.stringify(body),
        headers: pinnedHeaders(true),
        method: "POST",
      });
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
      return res.json();
    };
    const verifyAndAdvancePin = async (
      envelope: unknown,
      minInclusions: number,
    ) => {
      const bundle = await verifyProofEnvelopeInRust({
        envelope,
        minInclusions,
        pinnedSeen,
        pinnedWitnessed,
        provisioned,
        witness,
      });
      pinnedSeen = {
        root: bundle.currentCheckpoint.logRoot,
        size: bundle.currentCheckpoint.treeSize,
      };
      pinnedWitnessed = {
        root: bundle.witnessedCheckpoint.logRoot,
        size: bundle.witnessedCheckpoint.treeSize,
      };
      return bundle;
    };

    const docReq = await createDocumentRequest({ owner: alice, root });
    const docRes = await postJson("/documents", docReq);
    expect(isDocumentCreateResponse(docRes)).toBe(true);
    const doc = withDocumentMutationArtifacts(docReq, docRes);

    const stage = async (blobId: string) => {
      const staged = await stageBlobEnvelopeFixture(runtime, {
        blobId,
        owner: alice,
      });
      return { sha256: staged.sha256, stageId: staged.stageId };
    };
    const slotId = "slot:proof-test";
    const slotIdHash = computeAttachmentSlotIdHash(orgId, doc.id, slotId);
    const slotObjectKey = `attachment-slot:${orgId}:${doc.id}:${slotIdHash}`;

    // 1. Initial bind -> proves initial attachment.bind leaf (prevHash: null).
    const blob1 = crypto.randomUUID();
    const bind1 = await buildBind({
      blobId: blob1,
      document: doc,
      owner: alice,
      root,
      slotId,
      stagedBlob: await stage(blob1),
    });
    const bind1Res = await postJson(
      `/blobs/${blob1}/attachment-bindings`,
      bind1.request,
    );
    expect(isBlobAttachmentBindResponse(bind1Res)).toBe(true);
    const bind1Bundle = await verifyAndAdvancePin(
      bind1Res.transparencyProof,
      1,
    );
    const expectedBind1Leaf = await prepareCanonicalTransparencyLeaf({
      bindingId: bind1.binding.bindingId,
      blobId: blob1,
      documentId: doc.id,
      documentManifestHash: doc.manifestHash,
      eventHash: bind1Res.eventHash,
      eventType: "attachment.bind",
      leafKind: "attachment_binding_event",
      organizationId: orgId,
      prevHash: null,
      previousBindingId: null,
      slotIdHash,
    });
    expect(bind1Bundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedBind1Leaf.leafHash,
    );

    // 2. Replacement bind -> chains prevHash off bind1's eventHash.
    const blob2 = crypto.randomUUID();
    const bind2 = await buildBind({
      blobId: blob2,
      document: doc,
      expectedBindingId: bind1.binding.bindingId,
      owner: alice,
      root,
      slotId,
      stagedBlob: await stage(blob2),
    });
    const bind2Res = await postJson(
      `/blobs/${blob2}/attachment-bindings`,
      bind2.request,
    );
    expect(isBlobAttachmentBindResponse(bind2Res)).toBe(true);
    await verifyAndAdvancePin(bind2Res.transparencyProof, 1);

    // 3. Detach bind2 -> proves attachment.detach leaf.
    const detachReq = await buildDetach({
      binding: bind2.binding,
      document: doc,
      owner: alice,
      root,
    });
    const detachRes = await postJson(
      `/blobs/${blob2}/attachment-bindings/${bind2.binding.bindingId}/detach`,
      detachReq,
    );
    expect(isBlobAttachmentDetachResponse(detachRes)).toBe(true);
    await verifyAndAdvancePin(detachRes.transparencyProof, 1);

    // 4. Post-detach re-bind -> chains prevHash off detach eventHash via object_tips!
    const blob3 = crypto.randomUUID();
    const bind3 = await buildBind({
      blobId: blob3,
      document: doc,
      owner: alice,
      root,
      slotId,
      stagedBlob: await stage(blob3),
    });
    const bind3Res = await postJson(
      `/blobs/${blob3}/attachment-bindings`,
      bind3.request,
    );
    expect(isBlobAttachmentBindResponse(bind3Res)).toBe(true);
    const bind3Bundle = await verifyAndAdvancePin(
      bind3Res.transparencyProof,
      1,
    );
    expect(bind3Bundle.inclusions).toHaveLength(1);

    // 5. GET /documents/:documentId/attachments -> `{ attachments, transparencyProof }`
    //    covers both attachment_binding_event (bind3) and documentManifestHash.
    const listRes = await app.request(`/documents/${doc.id}/attachments`, {
      headers: pinnedHeaders(false),
      method: "GET",
    });
    expect(listRes.status, await listRes.clone().text()).toBe(200);
    const listed = await listRes.json();
    expect(isListDocumentAttachmentsResponse(listed)).toBe(true);
    expect(listed.attachments).toHaveLength(1);
    expect(listed.attachments[0].blobId).toBe(blob3);
    const listBundle = await verifyAndAdvancePin(listed.transparencyProof, 2);
    const bind3LeafHash = bind3Bundle.inclusions[0]?.leafHash;
    expect(bind3LeafHash).toBeDefined();
    if (bind3LeafHash) {
      expect(listBundle.inclusions.map((i) => i.leafHash)).toContain(
        bind3LeafHash,
      );
    }

    // 6. GET /documents/:documentId/attachments/recoverable -> `{ attachments, transparencyProof }`
    //    covers detached bindings (bind2, bind1) + documentManifestHash.
    const recRes = await app.request(
      `/documents/${doc.id}/attachments/recoverable`,
      {
        headers: pinnedHeaders(false),
        method: "GET",
      },
    );
    expect(recRes.status, await recRes.clone().text()).toBe(200);
    const recoverable = await recRes.json();
    expect(
      ListRecoverableDocumentAttachmentsResponseSchema.safeParse(recoverable)
        .success,
    ).toBe(true);
    expect(recoverable.attachments).toHaveLength(2);
    await verifyAndAdvancePin(recoverable.transparencyProof, 3);

    // 7. Read-your-writes drain on pending attachment bind leaf + 503 when
    //    signing key is absent while leaf sits pending.
    const blob4 = crypto.randomUUID();
    const bind4 = await buildBind({
      blobId: blob4,
      document: doc,
      owner: alice,
      root,
      slotId: "slot:pending-read",
      stagedBlob: await stage(blob4),
    });
    const noKeyRuntime = {
      ...runtime,
      transparencySigningKeys: new Map(),
    };
    const noKeyApp = createRouteApp({ runtime: noKeyRuntime });
    // Commit bind4 under active log without draining (via no-key runtime -> 503 after commit).
    await expect(
      withActiveTransparencyLogId(provisioned.logId, () =>
        bindBlobAttachment(noKeyRuntime, {
          blobId: blob4,
          fingerprint: alice.fingerprint,
          request: bind4.request,
          sessionId: "pending-test-session",
          userId: alice.userId,
        }),
      ),
    ).rejects.toThrow();

    // Reading attachments with no signing key sees the pending leaf -> 503 (never 409).
    const pending503 = await noKeyApp.request(
      `/documents/${doc.id}/attachments`,
      {
        headers: transparencyAuthHeaders(alice.token),
        method: "GET",
      },
    );
    expect(pending503.status).toBe(503);

    // Reading attachments with the signing key drains the pending leaf and proves both!
    const drainedRes = await app.request(`/documents/${doc.id}/attachments`, {
      headers: pinnedHeaders(false),
      method: "GET",
    });
    expect(drainedRes.status, await drainedRes.clone().text()).toBe(200);
    const drained = await drainedRes.json();
    expect(drained.attachments).toHaveLength(2);
    await verifyAndAdvancePin(drained.transparencyProof, 3);

    // 8. Negative control: missing/tampered attachment log entry returns 409.
    await db
      .delete(transparencyLogEntries)
      .where(
        and(
          eq(transparencyLogEntries.logId, provisioned.logId),
          eq(transparencyLogEntries.objectKey, slotObjectKey),
        ),
      );
    await db
      .delete(transparencyLogPendingLeaves)
      .where(
        and(
          eq(transparencyLogPendingLeaves.logId, provisioned.logId),
          eq(transparencyLogPendingLeaves.objectKey, slotObjectKey),
        ),
      );
    const missing409 = await app.request(`/documents/${doc.id}/attachments`, {
      headers: transparencyAuthHeaders(alice.token),
      method: "GET",
    });
    expect(missing409.status).toBe(409);
  });
});
