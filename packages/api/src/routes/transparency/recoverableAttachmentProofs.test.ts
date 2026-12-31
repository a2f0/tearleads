import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobContentKeyEpochs,
  blobContentKeyTargets,
} from "@tearleads/api-shared/schema";
import {
  buildBind,
  buildDetach,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import { stageBlobEnvelopeFixture } from "../../../test/helpers/blobs/stagedBlobEnvelope";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  insertFixtureBlobRow,
  insertFixtureBlobWriteHeader,
  insertSignedAttachmentBindEvent,
} from "../../../test/helpers/documents/recoverableAttachmentFixtures";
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
import { resolveCurrentBlobKekTargets } from "../../access/read/blobKekTargets";
import { createRouteApp } from "../../routeApp";
import { listRecoverableDocumentAttachments } from "../../services/documents/listDocumentAttachments";

describe("Gate 3 Slice 6b recoverable attachment transparency isolation", () => {
  test("isolates >10 unprovable rows at limit=1 without short-page truncation, reports omissions, and preserves 503 for pending leaves", async () => {
    const { provisioned, witness } = await createWitnessedTransparencyRouteApp(
      "s6b-rec-iso",
      0xd3,
    );
    const reportedOmissions: string[] = [];
    const runtime = {
      ...createServiceTestRuntime(),
      reportTransparencyFailure: (error: unknown) => {
        reportedOmissions.push(
          error instanceof Error ? error.message : String(error),
        );
      },
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    };
    const app = createRouteApp({ runtime });
    const noLogApp = createRouteApp({
      runtime: { ...runtime, transparencyLogId: null },
    });
    const noKeyApp = createRouteApp({
      runtime: { ...runtime, transparencySigningKeys: new Map() },
    });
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

    const postMutation = (targetApp: typeof app, path: string, body: unknown) =>
      targetApp.request(path, {
        body: JSON.stringify(body),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      });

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
      expect(
        (
          await postMutation(
            targetApp,
            `/blobs/${blobId}/attachment-bindings`,
            bind.request,
          )
        ).status,
      ).toBe(200);
      const detachReq = await buildDetach({
        binding: bind.binding,
        document: doc,
        owner: alice,
        root,
      });
      expect(
        (
          await postMutation(
            targetApp,
            `/blobs/${blobId}/attachment-bindings/${bind.binding.bindingId}/detach`,
            detachReq,
          )
        ).status,
      ).toBe(200);
      return bind.binding.bindingId;
    };

    // Detach order (oldest -> newest): goodOld, badMid (unlogged), goodNew,
    // plus 11 newer unlogged rows (>10 scans if scanning at limit=1).
    const goodOld = await bindAndDetach(app, "slot:rec-good-old");
    await bindAndDetach(noLogApp, "slot:rec-bad-mid");
    const goodNew = await bindAndDetach(app, "slot:rec-good-new");
    for (let index = 0; index < 11; index += 1) {
      await bindAndDetach(noLogApp, `slot:rec-bad-newest-${index}`);
    }

    // 1. `limit=1` lands on 11 newer unprovable rows: fixed 100-row chunk scan
    //    skips all 11, reports omissions, and returns `[goodNew]` with proof.
    const page1Res = await app.request(
      `/documents/${doc.id}/attachments/recoverable?limit=1`,
      { headers: transparencyAuthHeaders(alice.token), method: "GET" },
    );
    expect(page1Res.status, await page1Res.clone().text()).toBe(200);
    const page1 = await page1Res.json();
    expect(
      page1.attachments.map((a: { bindingId: string }) => a.bindingId),
    ).toEqual([goodNew]);
    expect(
      reportedOmissions.some((msg) =>
        msg.includes("unprovable recoverable attachment"),
      ),
    ).toBe(true);
    await verifyProofEnvelopeInRust({
      envelope: page1.transparencyProof,
      minInclusions: 2,
      provisioned,
      witness,
    });

    // 2. `limit=2` skips all newer/middle unprovable rows and fills `[goodNew, goodOld]`.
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
    expect(
      (
        await postMutation(
          noKeyApp,
          `/blobs/${pendingBlobId}/attachment-bindings`,
          pendingBind.request,
        )
      ).status,
    ).toBe(503);
    expect(
      (
        await postMutation(
          noKeyApp,
          `/blobs/${pendingBlobId}/attachment-bindings/${pendingBind.binding.bindingId}/detach`,
          await buildDetach({
            binding: pendingBind.binding,
            document: doc,
            owner: alice,
            root,
          }),
        )
      ).status,
    ).toBe(503);

    const pendingRec503 = await noKeyApp.request(
      `/documents/${doc.id}/attachments/recoverable?limit=1`,
      { headers: transparencyAuthHeaders(alice.token), method: "GET" },
    );
    expect(pendingRec503.status).toBe(503);
  });

  test("scans past >100 unprovable rows across chunks and returns 503 when scan cap exhausts before a provable row", async () => {
    const { provisioned, witness } = await createWitnessedTransparencyRouteApp(
      "s6b-rec-chunk",
      0xd5,
    );
    const runtime = {
      ...createServiceTestRuntime(),
      reportTransparencyFailure: () => {},
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    };
    const app = createRouteApp({ runtime });
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const organizationId = asVerifiedContainerManifest(root.bundle).state
      .organizationId;
    const docReq = await createDocumentRequest({ owner: alice, root });
    const docRes = await app.request("/documents", {
      body: JSON.stringify(docReq),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(docRes.status).toBe(200);
    const doc = withDocumentMutationArtifacts(docReq, await docRes.json());

    // 1. Seed one honest, logged, detached recoverable binding (oldest).
    const goodBlobId = crypto.randomUUID();
    const staged = await stageBlobEnvelopeFixture(runtime, {
      blobId: goodBlobId,
      owner: alice,
    });
    const goodBind = await buildBind({
      blobId: goodBlobId,
      document: doc,
      owner: alice,
      root,
      slotId: "slot:rec-chunk-good",
      stagedBlob: { sha256: staged.sha256, stageId: staged.stageId },
    });
    expect(
      (
        await app.request(`/blobs/${goodBlobId}/attachment-bindings`, {
          body: JSON.stringify(goodBind.request),
          headers: transparencyAuthHeaders(alice.token, undefined, true),
          method: "POST",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          `/blobs/${goodBlobId}/attachment-bindings/${goodBind.binding.bindingId}/detach`,
          {
            body: JSON.stringify(
              await buildDetach({
                binding: goodBind.binding,
                document: doc,
                owner: alice,
                root,
              }),
            ),
            headers: transparencyAuthHeaders(alice.token, undefined, true),
            method: "POST",
          },
        )
      ).status,
    ).toBe(200);

    // 2. Bulk-insert 105 NEWER unlogged recoverable bindings (>100 fixed chunk).
    const noiseBlob = await insertFixtureBlobRow({
      byteLength: 10,
      organizationId,
      sha256: "d".repeat(64),
    });
    const templateBindingId = crypto.randomUUID();
    const signedAt = "2026-06-01T00:00:00.000Z";
    const { eventHash, signerKeyFingerprint } =
      await insertSignedAttachmentBindEvent({
        bindingId: templateBindingId,
        blobId: noiseBlob.id,
        documentId: doc.id,
        documentManifestHash: doc.manifestHash,
        organizationId,
        owner: alice,
        signedAt,
        slotId: "slot:rec-chunk-noise",
      });
    await db.insert(attachmentBindings).values({
      attachmentEventHash: eventHash,
      blobId: noiseBlob.id,
      documentId: doc.id,
      documentManifestHash: doc.manifestHash,
      id: templateBindingId,
      slotId: "slot:rec-chunk-noise",
    });
    const currentTargets = await resolveCurrentBlobKekTargets(noiseBlob.id, db);
    const [epoch] = await db
      .insert(blobContentKeyEpochs)
      .values({
        blobId: noiseBlob.id,
        contentKeyEpoch: 1,
        targetHash: currentTargets.blobKeyTargetHash,
      })
      .returning({ id: blobContentKeyEpochs.id });
    const templateTarget = currentTargets.targets[0];
    if (!epoch || !templateTarget) {
      throw new Error("Expected fixture blob epoch & target");
    }
    const noiseIds = Array.from({ length: 105 }, () => crypto.randomUUID());
    const futureBaseMs = Date.now() + 60_000;
    await db.insert(attachmentBindings).values(
      noiseIds.map((id, index) => ({
        attachmentEventHash: eventHash,
        blobId: noiseBlob.id,
        detachedAt: new Date(futureBaseMs + (105 - index) * 1000),
        documentId: doc.id,
        documentManifestHash: doc.manifestHash,
        id,
        slotId: "slot:rec-chunk-noise",
      })),
    );
    await db.insert(blobContentKeyTargets).values(
      noiseIds.map((bindingId) => ({
        ...templateTarget,
        ...contentKeyEnvelopeFixture("Blob", `wrapped:${bindingId}`),
        bindingId,
        blobContentKeyEpochId: epoch.id,
        bundleTargetHash: currentTargets.blobKeyTargetHash,
      })),
    );
    await insertFixtureBlobWriteHeader({
      blobId: noiseBlob.id,
      ciphertextHash: "d".repeat(64),
      currentTargets,
      organizationId,
      owner: alice,
      signedAt,
      signerKeyFingerprint,
    });

    // Multi-chunk HTTP scan crosses chunk 1 (100 unprovable rows) into chunk 2
    // and returns the honest older binding with a Rust-verified proof.
    const multiChunkRes = await app.request(
      `/documents/${doc.id}/attachments/recoverable?limit=1`,
      { headers: transparencyAuthHeaders(alice.token), method: "GET" },
    );
    expect(multiChunkRes.status, await multiChunkRes.clone().text()).toBe(200);
    const multiChunkBody = await multiChunkRes.json();
    expect(
      multiChunkBody.attachments.map((a: { bindingId: string }) => a.bindingId),
    ).toEqual([goodBind.binding.bindingId]);
    await verifyProofEnvelopeInRust({
      envelope: multiChunkBody.transparencyProof,
      minInclusions: 2,
      provisioned,
      witness,
    });

    // Exhausting the scan cap before reaching a provable row fails closed with 503.
    await expect(
      listRecoverableDocumentAttachments(runtime, {
        documentId: doc.id,
        limit: 1,
        maxIsolationScans: 1,
        userId: alice.userId,
      }),
    ).rejects.toMatchObject({ status: 503 });
  });
});
