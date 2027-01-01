import { describe, expect, test } from "bun:test";
import { computeDocumentContentKeyBundleHash } from "@tearleads/crypto";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isDocumentDekLogResponse,
  isDocumentLinkSetMutationResponse,
  isDocumentPurgeProofResponse,
  isDocumentPurgeResponse,
  isDocumentSyncResponse,
  isQueryDocumentPullsResponse,
} from "@tearleads/validators/response";
import { withStoredContainerMutation } from "../../../test/helpers/containers/storedContainerMutation";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
} from "../../../test/helpers/documents/documentLinkMutation";
import { buildDocumentPurgeRequest } from "../../../test/helpers/documents/documentPurge";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { preparePurgeProofLeafHash } from "../../../test/helpers/transparency/transparencyLogFixtures";
import {
  createUnwitnessedTransparencyRouteApp,
  transparencyAuthHeaders,
} from "../../../test/helpers/transparencyProofFixtures";
import { computeTransparencyLeafHashFromCanonicalJson } from "../../workflows/transparency/leafValidate";
import {
  buildDocumentPullsQueryBody,
  buildReadOnlySyncPullBody,
  createChildContainerWithMetadata,
  createDocumentViaPost,
  deleteLoggedObjectKey,
  setupPinnedTransparencyActor,
} from "./transparencyRoute.testFixtures";

describe("Gate 3 Slice 6b document proof envelopes", () => {
  test("all 8 document routes serve Rust-verified proofs with advancing pins and batch pull 409 isolation", async () => {
    const {
      alice,
      getJson,
      orgId,
      postJson,
      provisioned,
      root,
      verifyAndAdvancePin,
    } = await setupPinnedTransparencyActor("s6b-docs", 0xa1);

    // Create a child container inside `app` so link/unlink mutations log cleanly.
    const childCreated = await createChildContainerWithMetadata({
      actor: alice,
      postJson,
      root,
    });
    const child = await withStoredContainerMutation(
      childCreated.created.container,
    );

    // 1. POST /documents (doc1 + sibling doc2 for batch pull tests)
    const doc1 = await createDocumentViaPost({
      owner: alice,
      postJson,
      root,
      verifyAndAdvancePin,
    });
    const doc2 = await createDocumentViaPost({
      owner: alice,
      postJson,
      root,
      verifyAndAdvancePin,
    });

    // Write an epoch-1 update to BOTH docs so later pulls after DEK rotation
    // return historical `contentKeyBundles` for epoch 1.
    for (const doc of [doc1, doc2]) {
      const syncReq = await createSignedDocumentSyncRequest({
        created: doc,
        owner: alice,
        root,
      });
      const syncRes = await postJson(
        `/documents/${doc.id}/sync`,
        syncReq.request,
      );
      expect(isDocumentSyncResponse(syncRes)).toBe(true);
    }

    const postLinkSetMutation = async (
      documentId: string,
      action: "link" | "unlink",
      request: Parameters<typeof withDocumentMutationArtifacts>[0],
    ) => {
      const response = await postJson(
        `/documents/${documentId}/${action}`,
        request,
      );
      return {
        mutated: withDocumentMutationArtifacts(request, response),
        response,
      };
    };

    const linkDocument = async (createdDocument: typeof doc1) =>
      postLinkSetMutation(
        createdDocument.id,
        "link",
        await buildDocumentLinkRequest({
          child,
          createdDocument,
          owner: alice,
          root,
        }),
      );

    const unlinkDocument = async (linkedDocument: typeof doc1) =>
      postLinkSetMutation(
        linkedDocument.id,
        "unlink",
        await buildDocumentUnlinkRequest({
          child,
          linkedDocument,
          owner: alice,
          root,
        }),
      );

    // 2. POST /documents/:documentId/link (same-epoch carry proves immutable
    //    `signedBundle.linkSetManifestHash` DEK leaf + epoch-2 manifest leaf).
    const { mutated: linkedDoc1, response: linked1 } = await linkDocument(doc1);
    expect(isDocumentLinkSetMutationResponse(linked1)).toBe(true);
    await verifyAndAdvancePin(linked1.transparencyProof, 2);

    // 3. POST /documents/:documentId/unlink (rotates DEK to epoch 2, manifest epoch 3).
    const { mutated: unlinkedDoc1, response: unlinked1 } =
      await unlinkDocument(linkedDoc1);
    expect(isDocumentLinkSetMutationResponse(unlinked1)).toBe(true);
    await verifyAndAdvancePin(unlinked1.transparencyProof, 2);

    // Link + unlink doc2 too so doc2 also has an epoch-1 historical DEK bundle.
    const { mutated: linkedDoc2 } = await linkDocument(doc2);
    const { mutated: unlinkedDoc2 } = await unlinkDocument(linkedDoc2);

    // 4. POST /documents/:documentId/sync (read-only pull at epoch 2 returns
    //    epoch-1 historical `contentKeyBundles` and proves that DEK leaf).
    const syncPull = await postJson(
      `/documents/${doc1.id}/sync`,
      buildReadOnlySyncPullBody(unlinkedDoc1),
    );
    expect(isDocumentSyncResponse(syncPull)).toBe(true);
    expect(syncPull.contentKeyBundles).toHaveLength(1);
    await verifyAndAdvancePin(syncPull.transparencyProof, 1);

    // 5. POST /documents/pulls/query (healthy batch proves both docs' epoch-1 DEKs).
    const pullQueryBody = buildDocumentPullsQueryBody([
      unlinkedDoc1,
      unlinkedDoc2,
    ]);
    const pullBatch = await postJson("/documents/pulls/query", pullQueryBody);
    expect(isQueryDocumentPullsResponse(pullBatch)).toBe(true);
    await verifyAndAdvancePin(pullBatch.transparencyProof, 2);

    // 6. GET /documents/:documentId/dek-log (proves both epochs + their opening manifests,
    //    and attaches cryptographically verifiable canonicalLeafJson preimages).
    const dekLog = await getJson(`/documents/${doc1.id}/dek-log`);
    expect(isDocumentDekLogResponse(dekLog)).toBe(true);
    expect(dekLog.epochs).toHaveLength(2);
    const dekLogBundle = await verifyAndAdvancePin(dekLog.transparencyProof, 4);
    const epoch1BundleHash = await computeDocumentContentKeyBundleHash(
      dekLog.epochs[0].signedBundle,
    );
    const epoch2BundleHash = await computeDocumentContentKeyBundleHash(
      dekLog.epochs[1].signedBundle,
    );
    interface ParsedDekLeaf {
      readonly bundleHash?: string;
      readonly prevHash?: string | null;
    }
    const parsedDekLeaves = await Promise.all(
      dekLogBundle.inclusions.map(async (entry) => {
        expect(typeof entry.canonicalLeafJson).toBe("string");
        const raw = entry.canonicalLeafJson ?? "";
        expect(await computeTransparencyLeafHashFromCanonicalJson(raw)).toBe(
          entry.leafHash,
        );
        return JSON.parse(raw) as ParsedDekLeaf;
      }),
    );
    expect(
      parsedDekLeaves.find((leaf) => leaf.bundleHash === epoch1BundleHash)
        ?.prevHash,
    ).toBeNull();
    expect(
      parsedDekLeaves.find((leaf) => leaf.bundleHash === epoch2BundleHash)
        ?.prevHash,
    ).toBe(epoch1BundleHash);

    // 6b. Idempotent retry of a DEK-carrying POST /documents/:documentId/sync
    //     (where epochCreated === false after an earlier 503) still attaches
    //     the requested contentKeyBundle leaf proof.
    const carriedSyncReq = await createSignedDocumentSyncRequest({
      created: unlinkedDoc1,
      includeContentKeyBundle: true,
      owner: alice,
      root,
    });
    const carriedSyncRetry = await postJson(
      `/documents/${doc1.id}/sync`,
      carriedSyncReq.request,
    );
    expect(isDocumentSyncResponse(carriedSyncRetry)).toBe(true);
    const carriedBundle = await verifyAndAdvancePin(
      carriedSyncRetry.transparencyProof,
      1,
    );
    expect(
      carriedBundle.inclusions.some((i) => {
        const parsed = JSON.parse(i.canonicalLeafJson ?? "{}") as ParsedDekLeaf;
        return parsed.bundleHash === epoch2BundleHash;
      }),
    ).toBe(true);

    // 7. POST /documents/pulls/query per-item 409 isolation: drop doc2's DEK
    //    log entries so doc2 isolates as per-item 409 `document_sync_conflict`
    //    while doc1 still succeeds with a Rust-verified proof.
    await deleteLoggedObjectKey(provisioned.logId, `dek:${orgId}:${doc2.id}`);
    const mixedBatch = await postJson("/documents/pulls/query", pullQueryBody);
    expect(isQueryDocumentPullsResponse(mixedBatch)).toBe(true);
    const item1 = mixedBatch.results.find(
      (entry: { documentId: string }) => entry.documentId === doc1.id,
    );
    const item2 = mixedBatch.results.find(
      (entry: { documentId: string }) => entry.documentId === doc2.id,
    );
    expect("sync" in item1).toBe(true);
    expect(item2.failure).toMatchObject({
      body: { code: DOCUMENT_SYNC_ERROR_CODES.conflict },
      status: 409,
    });
    await verifyAndAdvancePin(mixedBatch.transparencyProof, 1);

    // Unwitnessed log returns 503 for the entire batch pull (never per-item 409).
    const { app: unwitApp } = await createUnwitnessedTransparencyRouteApp(
      "s6b-pulls-503",
      0xa5,
    );
    const unwitPullRes = await unwitApp.request("/documents/pulls/query", {
      body: JSON.stringify(pullQueryBody),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(unwitPullRes.status).toBe(503);

    // 8 & 9. POST /documents/:documentId/purge & GET /documents/:documentId/purge
    const purgeReq = await buildDocumentPurgeRequest({
      documentId: doc1.id,
      documentManifestHash: unlinkedDoc1.manifestHash,
      owner: alice,
      root,
    });
    const purged = await postJson(`/documents/${doc1.id}/purge`, purgeReq);
    expect(isDocumentPurgeResponse(purged)).toBe(true);
    const purgeBundle = await verifyAndAdvancePin(purged.transparencyProof, 4);
    const expectedPurgeLeafHash = await preparePurgeProofLeafHash({
      eventHash: purged.purgeEvent.eventHash,
      objectId: doc1.id,
      objectKind: "document",
      organizationId: orgId,
      prevHash: unlinkedDoc1.manifestHash,
    });
    expect(purgeBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedPurgeLeafHash,
    );

    const purgeProof = await getJson(`/documents/${doc1.id}/purge`);
    expect(isDocumentPurgeProofResponse(purgeProof)).toBe(true);
    const getPurgeBundle = await verifyAndAdvancePin(
      purgeProof.transparencyProof,
      5,
    );
    expect(getPurgeBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedPurgeLeafHash,
    );
  });
});
