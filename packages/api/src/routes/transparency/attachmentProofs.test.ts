import { describe, expect, test } from "bun:test";
import {
  isBlobAttachmentBindResponse,
  isBlobAttachmentDetachResponse,
  isListDocumentAttachmentsResponse,
  ListRecoverableDocumentAttachmentsResponseSchema,
} from "@tearleads/validators/response";
import { buildDetach } from "../../../test/helpers/blobs/blobAttachmentKit";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { transparencyAuthHeaders } from "../../../test/helpers/transparencyProofFixtures";
import { createRouteApp } from "../../routeApp";
import { bindBlobAttachment } from "../../services/blobs/blobMutations";
import {
  computeAttachmentSlotIdHash,
  withActiveTransparencyLogId,
} from "../../workflows/transparency/activeLog";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import {
  createDocumentViaPost,
  deleteLoggedObjectKey,
  setupPinnedTransparencyActor,
  stageAndBuildAttachmentBind,
} from "./transparencyRoute.testFixtures";

describe("Gate 3 Slice 6b attachment proof envelopes", () => {
  test("all 4 attachment routes serve Rust-verified proofs across bind, replace, detach, re-bind, active list, and recoverable list", async () => {
    const {
      alice,
      app,
      getJson,
      orgId,
      postJson,
      provisioned,
      root,
      runtime,
      verifyAndAdvancePin,
    } = await setupPinnedTransparencyActor("s6b-attach", 0xb1, {
      baseRuntime: createServiceTestRuntime(),
    });

    const doc = await createDocumentViaPost({
      owner: alice,
      postJson,
      root,
    });

    const slotId = "slot:proof-test";
    const slotIdHash = computeAttachmentSlotIdHash(orgId, doc.id, slotId);
    const slotObjectKey = `attachment-slot:${orgId}:${doc.id}:${slotIdHash}`;

    const bindAndVerify = async (expectedBindingId?: string) => {
      const { bind, blobId } = await stageAndBuildAttachmentBind({
        document: doc,
        ...(expectedBindingId !== undefined ? { expectedBindingId } : {}),
        owner: alice,
        root,
        runtime,
        slotId,
      });
      const res = await postJson(
        `/blobs/${blobId}/attachment-bindings`,
        bind.request,
      );
      expect(isBlobAttachmentBindResponse(res)).toBe(true);
      const bundle = await verifyAndAdvancePin(res.transparencyProof, 1);
      return { bind, blobId, bundle, res };
    };

    // 1. Initial bind -> proves initial attachment.bind leaf (prevHash: null).
    const {
      bind: bind1,
      blobId: blob1,
      bundle: bind1Bundle,
      res: bind1Res,
    } = await bindAndVerify();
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
    const { bind: bind2, blobId: blob2 } = await bindAndVerify(
      bind1.binding.bindingId,
    );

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
    const { blobId: blob3, bundle: bind3Bundle } = await bindAndVerify();
    expect(bind3Bundle.inclusions).toHaveLength(1);

    // 5. GET /documents/:documentId/attachments -> `{ attachments, transparencyProof }`
    //    covers both attachment_binding_event (bind3) and documentManifestHash.
    const listed = await getJson(`/documents/${doc.id}/attachments`);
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
    const recoverable = await getJson(
      `/documents/${doc.id}/attachments/recoverable`,
    );
    expect(
      ListRecoverableDocumentAttachmentsResponseSchema.safeParse(recoverable)
        .success,
    ).toBe(true);
    expect(recoverable.attachments).toHaveLength(2);
    await verifyAndAdvancePin(recoverable.transparencyProof, 3);

    // 7. Read-your-writes drain on pending attachment bind leaf + 503 when
    //    signing key is absent while leaf sits pending.
    const { bind: bind4, blobId: blob4 } = await stageAndBuildAttachmentBind({
      document: doc,
      owner: alice,
      root,
      runtime,
      slotId: "slot:pending-read",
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
    const drained = await getJson(`/documents/${doc.id}/attachments`);
    expect(drained.attachments).toHaveLength(2);
    await verifyAndAdvancePin(drained.transparencyProof, 3);

    // 8. Negative control: missing/tampered attachment log entry returns 409.
    await deleteLoggedObjectKey(provisioned.logId, slotObjectKey);
    const missing409 = await app.request(`/documents/${doc.id}/attachments`, {
      headers: transparencyAuthHeaders(alice.token),
      method: "GET",
    });
    expect(missing409.status).toBe(409);
  });
});
