import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  transparencyLogEntries,
  transparencyLogPendingLeaves,
} from "@tearleads/api-shared/schema";
import { computeDocumentContentKeyBundleHash } from "@tearleads/crypto";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isDocumentCreateResponse,
  isDocumentDekLogResponse,
  isDocumentLinkSetMutationResponse,
  isDocumentPurgeProofResponse,
  isDocumentPurgeResponse,
  isDocumentSyncResponse,
  isQueryDocumentPullsResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import {
  buildCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containers/containerCreateRequests";
import { withStoredContainerMutation } from "../../../test/helpers/containers/storedContainerMutation";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
} from "../../../test/helpers/documents/documentLinkMutation";
import { buildDocumentPurgeRequest } from "../../../test/helpers/documents/documentPurge";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocumentRequest,
} from "../../../test/helpers/keyingWriterProjectionKit";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { createRouteApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import {
  computeTransparencyLeafHashFromCanonicalJson,
  prepareCanonicalTransparencyLeaf,
} from "../../workflows/transparency/leafValidate";
import { provisionTestTransparencyLog } from "../../workflows/transparency/sequencerWitness.testFixtures";

type PinnedCheckpoint = { readonly root: string; readonly size: number };

async function deleteLoggedObjectKey(logId: string, objectKey: string) {
  await db
    .delete(transparencyLogEntries)
    .where(
      and(
        eq(transparencyLogEntries.logId, logId),
        eq(transparencyLogEntries.objectKey, objectKey),
      ),
    );
  await db
    .delete(transparencyLogPendingLeaves)
    .where(
      and(
        eq(transparencyLogPendingLeaves.logId, logId),
        eq(transparencyLogPendingLeaves.objectKey, objectKey),
      ),
    );
}

describe("Gate 3 Slice 6b document proof envelopes", () => {
  test("all 8 document routes serve Rust-verified proofs with advancing pins and batch pull 409 isolation", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6b-docs", 0xa1);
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

    // Create a child container inside `app` so link/unlink mutations log cleanly.
    const childId = crypto.randomUUID();
    const childCreated = await postJson(
      "/containers/with-metadata-document",
      await withMetadataDocumentForCreate({
        container: await buildCreateRequest({
          containerId: childId,
          parent: root.bundle,
          parentKekState: root.kekState,
          signer: alice,
        }),
        parent: root.bundle,
        signer: alice,
      }),
    );
    const child = await withStoredContainerMutation(childCreated.container);
    const createLoggedDoc = async () => {
      const req = await createDocumentRequest({ owner: alice, root });
      const created = await postJson("/documents", req);
      expect(isDocumentCreateResponse(created)).toBe(true);
      await verifyAndAdvancePin(created.transparencyProof, 2);
      return withDocumentMutationArtifacts(req, created);
    };

    // 1. POST /documents (doc1 + sibling doc2 for batch pull tests)
    const doc1 = await createLoggedDoc();
    const doc2 = await createLoggedDoc();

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

    // 2. POST /documents/:documentId/link (same-epoch carry proves immutable
    //    `signedBundle.linkSetManifestHash` DEK leaf + epoch-2 manifest leaf).
    const linkReq1 = await buildDocumentLinkRequest({
      child,
      createdDocument: doc1,
      owner: alice,
      root,
    });
    const linked1 = await postJson(`/documents/${doc1.id}/link`, linkReq1);
    expect(isDocumentLinkSetMutationResponse(linked1)).toBe(true);
    await verifyAndAdvancePin(linked1.transparencyProof, 2);
    const linkedDoc1 = withDocumentMutationArtifacts(linkReq1, linked1);

    // 3. POST /documents/:documentId/unlink (rotates DEK to epoch 2, manifest epoch 3).
    const unlinkReq1 = await buildDocumentUnlinkRequest({
      child,
      linkedDocument: linkedDoc1,
      owner: alice,
      root,
    });
    const unlinked1 = await postJson(
      `/documents/${doc1.id}/unlink`,
      unlinkReq1,
    );
    expect(isDocumentLinkSetMutationResponse(unlinked1)).toBe(true);
    await verifyAndAdvancePin(unlinked1.transparencyProof, 2);
    const unlinkedDoc1 = withDocumentMutationArtifacts(unlinkReq1, unlinked1);

    // Link + unlink doc2 too so doc2 also has an epoch-1 historical DEK bundle.
    const linkReq2 = await buildDocumentLinkRequest({
      child,
      createdDocument: doc2,
      owner: alice,
      root,
    });
    const linkedDoc2 = withDocumentMutationArtifacts(
      linkReq2,
      await postJson(`/documents/${doc2.id}/link`, linkReq2),
    );
    const unlinkReq2 = await buildDocumentUnlinkRequest({
      child,
      linkedDocument: linkedDoc2,
      owner: alice,
      root,
    });
    const unlinkedDoc2 = withDocumentMutationArtifacts(
      unlinkReq2,
      await postJson(`/documents/${doc2.id}/unlink`, unlinkReq2),
    );

    // 4. POST /documents/:documentId/sync (read-only pull at epoch 2 returns
    //    epoch-1 historical `contentKeyBundles` and proves that DEK leaf).
    const syncPull = await postJson(`/documents/${doc1.id}/sync`, {
      contentKeyEpoch: unlinkedDoc1.contentKeyEpoch,
      expectedLinkSetManifestHash: unlinkedDoc1.manifestHash,
      expectedTargetHash: unlinkedDoc1.targetHash,
      localVersionVector: null,
      outgoingUpdates: [],
      supportsPullPagination: true,
    });
    expect(isDocumentSyncResponse(syncPull)).toBe(true);
    expect(syncPull.contentKeyBundles).toHaveLength(1);
    await verifyAndAdvancePin(syncPull.transparencyProof, 1);

    // 5. POST /documents/pulls/query (healthy batch proves both docs' epoch-1 DEKs).
    const pullQueryBody = {
      items: [unlinkedDoc1, unlinkedDoc2].map((doc) => ({
        contentKeyEpoch: doc.contentKeyEpoch,
        documentId: doc.id,
        expectedLinkSetManifestHash: doc.manifestHash,
        expectedTargetHash: doc.targetHash,
        localVersionVector: null,
        supportsPullPagination: true as const,
      })),
    };
    const pullBatch = await postJson("/documents/pulls/query", pullQueryBody);
    expect(isQueryDocumentPullsResponse(pullBatch)).toBe(true);
    await verifyAndAdvancePin(pullBatch.transparencyProof, 2);

    // 6. GET /documents/:documentId/dek-log (proves both epochs + their opening manifests,
    //    and attaches cryptographically verifiable canonicalLeafJson preimages).
    const dekLogRes = await app.request(`/documents/${doc1.id}/dek-log`, {
      headers: pinnedHeaders(false),
      method: "GET",
    });
    expect(dekLogRes.status, await dekLogRes.clone().text()).toBe(200);
    const dekLog = await dekLogRes.json();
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
    const unwitLog = await provisionTestTransparencyLog({
      c2spFillByte: 0xa5,
      prefix: "s6b-pulls-503",
    });
    const unwitApp = createRouteApp({
      runtime: {
        ...getDefaultApiServiceRuntime(),
        transparencyLogId: unwitLog.logId,
        transparencySigningKeys: new Map([
          [unwitLog.logId, unwitLog.signingKey],
        ]),
      },
    });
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
    const expectedPurgeLeaf = await prepareCanonicalTransparencyLeaf({
      eventHash: purged.purgeEvent.eventHash,
      leafKind: "purge_proof",
      objectId: doc1.id,
      objectKind: "document",
      organizationId: orgId,
      prevHash: unlinkedDoc1.manifestHash,
      sourceContainerId: null,
    });
    expect(purgeBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedPurgeLeaf.leafHash,
    );

    const purgeProofRes = await app.request(`/documents/${doc1.id}/purge`, {
      headers: pinnedHeaders(false),
      method: "GET",
    });
    expect(purgeProofRes.status, await purgeProofRes.clone().text()).toBe(200);
    const purgeProof = await purgeProofRes.json();
    expect(isDocumentPurgeProofResponse(purgeProof)).toBe(true);
    const getPurgeBundle = await verifyAndAdvancePin(
      purgeProof.transparencyProof,
      5,
    );
    expect(getPurgeBundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedPurgeLeaf.leafHash,
    );
  });
});
