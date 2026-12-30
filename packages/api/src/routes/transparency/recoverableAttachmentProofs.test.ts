import { describe, expect, test } from "bun:test";
import {
  buildBind,
  buildDetach,
} from "../../../test/helpers/blobAttachmentKit";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documentAcknowledgementFixture";
import {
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
});
