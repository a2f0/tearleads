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
} from "../../../test/helpers/blobAttachmentKit";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documentAcknowledgementFixture";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocumentRequest,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { stageBlobEnvelopeFixture } from "../../../test/helpers/stagedBlobEnvelope";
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

  test("recoverable attachment listing isolates unprovable rows without short-page truncation while preserving 503 for pending leaves", async () => {
    const { provisioned, witness } = await createWitnessedTransparencyRouteApp(
      "s6b-rec-iso",
      0xd3,
    );
    const runtime = {
      ...createServiceTestRuntime(),
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    };
    const app = createRouteApp({ runtime });
    const noLogApp = createRouteApp({
      runtime: { ...runtime, transparencyLogId: null },
    });
    const noKeyRuntime = {
      ...runtime,
      transparencySigningKeys: new Map(),
    };
    const noKeyApp = createRouteApp({ runtime: noKeyRuntime });

    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const docReq = await createDocumentRequest({ owner: alice, root });
    const docRes = await app.request("/documents", {
      body: JSON.stringify(docReq),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(docRes.status).toBe(200);
    const doc = withDocumentMutationArtifacts(docReq, await docRes.json());

    const bindAndDetach = async (targetApp: typeof app, slotId: string) => {
      const blobId = crypto.randomUUID();
      const staged = await stageBlobEnvelopeFixture(runtime, {
        blobId,
        owner: alice,
      });
      const bind = await buildBind({
        blobId,
        document: doc,
        owner: alice,
        root,
        slotId,
        stagedBlob: { sha256: staged.sha256, stageId: staged.stageId },
      });
      const bindRes = await targetApp.request(
        `/blobs/${blobId}/attachment-bindings`,
        {
          body: JSON.stringify(bind.request),
          headers: transparencyAuthHeaders(alice.token, undefined, true),
          method: "POST",
        },
      );
      expect(bindRes.status, await bindRes.clone().text()).toBe(200);
      const detachReq = await buildDetach({
        binding: bind.binding,
        document: doc,
        owner: alice,
        root,
      });
      const detachRes = await targetApp.request(
        `/blobs/${blobId}/attachment-bindings/${bind.binding.bindingId}/detach`,
        {
          body: JSON.stringify(detachReq),
          headers: transparencyAuthHeaders(alice.token, undefined, true),
          method: "POST",
        },
      );
      expect(detachRes.status, await detachRes.clone().text()).toBe(200);
      return bind.binding.bindingId;
    };

    // Detach order (oldest -> newest): goodOld, badMid (unlogged), goodNew, badNewest (unlogged).
    const goodOld = await bindAndDetach(app, "slot:rec-good-old");
    await bindAndDetach(noLogApp, "slot:rec-bad-mid");
    const goodNew = await bindAndDetach(app, "slot:rec-good-new");
    await bindAndDetach(noLogApp, "slot:rec-bad-newest");

    // 1. `limit=1` lands on `badNewest` first: must NOT fail 409 or return `[]`,
    //    must skip `badNewest` and return `[goodNew]` with a verified proof.
    const page1Res = await app.request(
      `/documents/${doc.id}/attachments/recoverable?limit=1`,
      { headers: transparencyAuthHeaders(alice.token), method: "GET" },
    );
    expect(page1Res.status, await page1Res.clone().text()).toBe(200);
    const page1 = await page1Res.json();
    expect(
      page1.attachments.map((a: { bindingId: string }) => a.bindingId),
    ).toEqual([goodNew]);
    await verifyProofEnvelopeInRust({
      envelope: page1.transparencyProof,
      minInclusions: 2,
      provisioned,
      witness,
    });

    // 2. `limit=2` must skip BOTH `badNewest` and `badMid` and fill the full page
    //    with `[goodNew, goodOld]` so short-page callers never stop prematurely.
    const fullPageRes = await app.request(
      `/documents/${doc.id}/attachments/recoverable?limit=2`,
      { headers: transparencyAuthHeaders(alice.token), method: "GET" },
    );
    expect(fullPageRes.status, await fullPageRes.clone().text()).toBe(200);
    const fullPage = await fullPageRes.json();
    expect(
      fullPage.attachments.map((a: { bindingId: string }) => a.bindingId),
    ).toEqual([goodNew, goodOld]);
    await verifyProofEnvelopeInRust({
      envelope: fullPage.transparencyProof,
      minInclusions: 3,
      provisioned,
      witness,
    });

    // 3. Pending (in-flight) recoverable binding still returns 503 (never dropped).
    const pendingBlobId = crypto.randomUUID();
    const pendingStaged = await stageBlobEnvelopeFixture(runtime, {
      blobId: pendingBlobId,
      owner: alice,
    });
    const pendingBind = await buildBind({
      blobId: pendingBlobId,
      document: doc,
      owner: alice,
      root,
      slotId: "slot:rec-pending",
      stagedBlob: {
        sha256: pendingStaged.sha256,
        stageId: pendingStaged.stageId,
      },
    });
    const pendingBindRes = await noKeyApp.request(
      `/blobs/${pendingBlobId}/attachment-bindings`,
      {
        body: JSON.stringify(pendingBind.request),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(pendingBindRes.status).toBe(503);
    const pendingDetachRes = await noKeyApp.request(
      `/blobs/${pendingBlobId}/attachment-bindings/${pendingBind.binding.bindingId}/detach`,
      {
        body: JSON.stringify(
          await buildDetach({
            binding: pendingBind.binding,
            document: doc,
            owner: alice,
            root,
          }),
        ),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(pendingDetachRes.status).toBe(503);

    const pendingRec503 = await noKeyApp.request(
      `/documents/${doc.id}/attachments/recoverable?limit=1`,
      { headers: transparencyAuthHeaders(alice.token), method: "GET" },
    );
    expect(pendingRec503.status).toBe(503);
  });
});
