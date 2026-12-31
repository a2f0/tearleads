import { describe, expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  transparencyLogEntries,
  transparencyLogPendingLeaves,
} from "@tearleads/api-shared/schema";
import {
  computeKeyingDomainHash,
  readKeyingCanonicalJson,
} from "@tearleads/crypto";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isDocumentCreateResponse,
  isDocumentSyncResponse,
  isQueryDocumentPullsResponse,
} from "@tearleads/validators/response";
import { and, eq, sql } from "drizzle-orm";
import { buildBind } from "../../../test/helpers/blobs/blobAttachmentKit";
import { stageBlobEnvelopeFixture } from "../../../test/helpers/blobs/stagedBlobEnvelope";
import { createSeededDocumentRequest } from "../../../test/helpers/documents/createDocumentFixtures";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documents/documentAcknowledgementFixture";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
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
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { createRouteApp } from "../../routeApp";
import * as contentHeadLeaves from "../../services/transparency/contentHeadLeaves";
import { loadContentHeadsByUpdateIds } from "../../services/transparency/contentHeadLeaves";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";

type PinnedCheckpoint = { readonly root: string; readonly size: number };

describe("Phase 5 document_content_head transparency logging & proofs", () => {
  test("sync writes, pulls, and batch pulls chain document_content_head leaves and verify in Rust", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("p5-content-head", 0xb3);
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;

    let pinnedSeen: PinnedCheckpoint | undefined;
    let pinnedWitnessed: PinnedCheckpoint | undefined;
    const postJson = async (path: string, body: unknown) => {
      const res = await app.request(path, {
        body: JSON.stringify(body),
        headers: transparencyAuthHeaders(
          alice.token,
          pinnedSeen && pinnedWitnessed
            ? {
                [provisioned.logId]: {
                  seenTreeSize: pinnedSeen.size,
                  witnessedTreeSize: pinnedWitnessed.size,
                },
              }
            : undefined,
          true,
        ),
        method: "POST",
      });
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
      return res.json();
    };
    const verifyAndAdvance = async (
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

    const createDoc = async () => {
      const req = await createDocumentRequest({ owner: alice, root });
      const created = await postJson("/documents", req);
      expect(isDocumentCreateResponse(created)).toBe(true);
      await verifyAndAdvance(created.transparencyProof, 2);
      return withDocumentMutationArtifacts(req, created);
    };

    const doc1 = await createDoc();
    const doc2 = await createDoc();

    // Write update 1 to doc1 -> logs genesis document_content_head (prevHash: null).
    const sync1Req = await createSignedDocumentSyncRequest({
      created: doc1,
      owner: alice,
      root,
    });
    const sync1Res = await postJson(
      `/documents/${doc1.id}/sync`,
      sync1Req.request,
    );
    expect(isDocumentSyncResponse(sync1Res)).toBe(true);
    const u1 = sync1Req.request.outgoingUpdates[0];
    expect(u1).toBeDefined();
    if (!u1) return;
    const u1Head = sync1Res.acceptedOutgoingContentHeads?.[u1.id];
    expect(u1Head).toBeDefined();
    expect(u1Head?.prevHash).toBeNull();
    expect(u1Head?.sequence).toBeGreaterThanOrEqual(1);
    const u1HeaderHash = await computeKeyingDomainHash(
      "tearleads.keying.write-header",
      readKeyingCanonicalJson(u1.writeHeader, "writeHeader"),
    );
    const u1Leaf = await prepareCanonicalTransparencyLeaf({
      committedVersionVectorHash: u1Head?.committedVersionVectorHash ?? "",
      documentId: doc1.id,
      leafKind: "document_content_head",
      organizationId: orgId,
      prevHash: null,
      sequence: u1Head?.sequence ?? 1,
      writeHeaderHash: u1HeaderHash,
    });
    const sync1Bundle = await verifyAndAdvance(sync1Res.transparencyProof, 1);
    expect(sync1Bundle.inclusions.map((i) => i.leafHash)).toContain(
      u1Leaf.leafHash,
    );

    // Write update 2 to doc1 -> chains prevHash == u1HeaderHash and advances sequence.
    const sync2Req = await createSignedDocumentSyncRequest({
      created: doc1,
      owner: alice,
      root,
    });
    const sync2Res = await postJson(
      `/documents/${doc1.id}/sync`,
      sync2Req.request,
    );
    expect(isDocumentSyncResponse(sync2Res)).toBe(true);
    const u2 = sync2Req.request.outgoingUpdates[0];
    expect(u2).toBeDefined();
    if (!u2) return;
    const u2Head = sync2Res.acceptedOutgoingContentHeads?.[u2.id];
    expect(u2Head).toBeDefined();
    expect(u2Head?.prevHash).toBe(u1HeaderHash);
    expect(u2Head?.sequence).toBeGreaterThan(u1Head?.sequence ?? 0);
    expect(u2Head?.committedVersionVectorHash).not.toBe(
      u1Head?.committedVersionVectorHash,
    );
    const u2HeaderHash = await computeKeyingDomainHash(
      "tearleads.keying.write-header",
      readKeyingCanonicalJson(u2.writeHeader, "writeHeader"),
    );
    const u2Leaf = await prepareCanonicalTransparencyLeaf({
      committedVersionVectorHash: u2Head?.committedVersionVectorHash ?? "",
      documentId: doc1.id,
      leafKind: "document_content_head",
      organizationId: orgId,
      prevHash: u1HeaderHash,
      sequence: u2Head?.sequence ?? 2,
      writeHeaderHash: u2HeaderHash,
    });
    const sync2Bundle = await verifyAndAdvance(sync2Res.transparencyProof, 1);
    expect(sync2Bundle.inclusions.map((i) => i.leafHash)).toContain(
      u2Leaf.leafHash,
    );

    // Also write update 1 to doc2 for batch pull verification.
    const doc2SyncReq = await createSignedDocumentSyncRequest({
      created: doc2,
      owner: alice,
      root,
    });
    const doc2SyncRes = await postJson(
      `/documents/${doc2.id}/sync`,
      doc2SyncReq.request,
    );
    expect(isDocumentSyncResponse(doc2SyncRes)).toBe(true);
    await verifyAndAdvance(doc2SyncRes.transparencyProof, 1);

    // Read-only sync pull on doc1 attaches contentHead on both pulled updates
    // and proves both document_content_head leaves in transparencyProof.
    const pullRes = await postJson(`/documents/${doc1.id}/sync`, {
      contentKeyEpoch: doc1.contentKeyEpoch,
      expectedLinkSetManifestHash: doc1.manifestHash,
      expectedTargetHash: doc1.targetHash,
      localVersionVector: null,
      outgoingUpdates: [],
      supportsPullPagination: true,
    });
    expect(isDocumentSyncResponse(pullRes)).toBe(true);
    expect(pullRes.updates).toHaveLength(2);
    expect(pullRes.updates[0]?.contentHead).toEqual(u1Head);
    expect(pullRes.updates[1]?.contentHead).toEqual(u2Head);
    const pullBundle = await verifyAndAdvance(pullRes.transparencyProof, 2);
    const pullHashes = pullBundle.inclusions.map((i) => i.leafHash);
    expect(pullHashes).toContain(u1Leaf.leafHash);
    expect(pullHashes).toContain(u2Leaf.leafHash);

    // Batch pull proves content heads across both documents.
    const batchReq = {
      items: [doc1, doc2].map((doc) => ({
        contentKeyEpoch: doc.contentKeyEpoch,
        documentId: doc.id,
        expectedLinkSetManifestHash: doc.manifestHash,
        expectedTargetHash: doc.targetHash,
        localVersionVector: null,
        supportsPullPagination: true as const,
      })),
    };
    const batchRes = await postJson("/documents/pulls/query", batchReq);
    expect(isQueryDocumentPullsResponse(batchRes)).toBe(true);
    const batchBundle = await verifyAndAdvance(batchRes.transparencyProof, 3);
    expect(batchBundle.inclusions.map((i) => i.leafHash)).toContain(
      u1Leaf.leafHash,
    );
    expect(batchBundle.inclusions.map((i) => i.leafHash)).toContain(
      u2Leaf.leafHash,
    );

    // Quarantining doc2's content-head leaf (removed from committed
    // transparency_log_entries and marked status="quarantined" in pending queue)
    // isolates doc2 with per-item 409 conflict while leaving doc1 verifiable.
    const doc2ObjectKey = `content:${orgId}:${doc2.id}`;
    await db
      .delete(transparencyLogEntries)
      .where(
        and(
          eq(transparencyLogEntries.logId, provisioned.logId),
          eq(transparencyLogEntries.objectKey, doc2ObjectKey),
        ),
      );
    await db
      .update(transparencyLogPendingLeaves)
      .set({
        processedAt: new Date(),
        quarantineReason: "simulated_quarantine",
        sequencedLeafIndex: null,
        status: "quarantined",
      })
      .where(
        and(
          eq(transparencyLogPendingLeaves.logId, provisioned.logId),
          eq(transparencyLogPendingLeaves.objectKey, doc2ObjectKey),
        ),
      );
    const afterDrop = await postJson("/documents/pulls/query", batchReq);
    expect(isQueryDocumentPullsResponse(afterDrop)).toBe(true);
    const item1 = afterDrop.results.find(
      (entry: { documentId: string }) => entry.documentId === doc1.id,
    );
    const item2 = afterDrop.results.find(
      (entry: { documentId: string }) => entry.documentId === doc2.id,
    );
    expect(item1 && "sync" in item1).toBe(true);
    if (item1 && "sync" in item1) {
      expect(item1.sync.updates[0]?.contentHead).toEqual(u1Head);
    }
    expect(item2 && "failure" in item2).toBe(true);
    if (item2 && "failure" in item2) {
      expect(item2.failure.status).toBe(409);
      expect(item2.failure.body.code).toBe(DOCUMENT_SYNC_ERROR_CODES.conflict);
    }
  });

  test("seeded POST /documents create attaches initialSync.acceptedOutgoingContentHeads and verifies its proof in Rust", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("p5-seeded-create", 0xb4);
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;

    const { documentId, request, updateId } = await createSeededDocumentRequest(
      {
        owner: alice,
        root,
      },
    );
    const res = await app.request("/documents", {
      body: JSON.stringify(request),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const created = await res.json();
    expect(isDocumentCreateResponse(created)).toBe(true);
    expect(created.id).toBe(documentId);
    const seedHead =
      created.initialSync?.acceptedOutgoingContentHeads?.[updateId];
    expect(seedHead).toBeDefined();
    expect(seedHead?.prevHash).toBeNull();
    expect(seedHead?.sequence).toBeGreaterThan(0);

    const seedUpdate = request.initialSync?.outgoingUpdates[0];
    expect(seedUpdate).toBeDefined();
    if (!seedUpdate || !seedHead) return;
    const headerHash = await computeKeyingDomainHash(
      "tearleads.keying.write-header",
      readKeyingCanonicalJson(seedUpdate.writeHeader, "writeHeader"),
    );
    const leaf = await prepareCanonicalTransparencyLeaf({
      committedVersionVectorHash: seedHead.committedVersionVectorHash,
      documentId,
      leafKind: "document_content_head",
      organizationId: orgId,
      prevHash: null,
      sequence: seedHead.sequence,
      writeHeaderHash: headerHash,
    });
    const verified = await verifyProofEnvelopeInRust({
      envelope: created.transparencyProof,
      minInclusions: 3,
      provisioned,
      witness,
    });
    expect(verified.inclusions.map((inc) => inc.leafHash)).toContain(
      leaf.leafHash,
    );

    // Sequencing race regression test: if a leaf is absent from
    // transparency_log_entries on the initial read and transitions to committed
    // ("sequenced") before the pending fallback runs, the committed re-check
    // recovers it without scanning sequenced rows.
    const objectKey = `content:${orgId}:${documentId}`;
    const [committedEntry] = await db
      .select()
      .from(transparencyLogEntries)
      .where(
        and(
          eq(transparencyLogEntries.logId, provisioned.logId),
          eq(transparencyLogEntries.objectKey, objectKey),
        ),
      );
    expect(committedEntry).toBeDefined();
    if (!committedEntry) return;
    await db
      .delete(transparencyLogEntries)
      .where(
        and(
          eq(transparencyLogEntries.logId, provisioned.logId),
          eq(transparencyLogEntries.objectKey, objectKey),
        ),
      );
    let simulatedRace = false;
    let selectCall = 0;
    const raceDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "select") return Reflect.get(target, prop, receiver);
        return (...args: Parameters<typeof db.select>) => {
          selectCall += 1;
          const builder = target.select(...args);
          if (selectCall !== 3) return builder;
          const origFrom = builder.from.bind(builder);
          builder.from = ((...fa: Parameters<typeof origFrom>) => {
            const q = origFrom(...fa);
            const origWhere = q.where.bind(q);
            q.where = ((...wa: Parameters<typeof origWhere>) => {
              const wq = origWhere(...wa);
              const origLimit = wq.limit.bind(wq);
              wq.limit = ((...la: Parameters<typeof origLimit>) => {
                simulatedRace = true;
                return db
                  .insert(transparencyLogEntries)
                  .values(committedEntry)
                  .then(() => origLimit(...la)) as ReturnType<typeof origLimit>;
              }) as typeof wq.limit;
              return wq;
            }) as typeof q.where;
            return q;
          }) as typeof builder.from;
          return builder;
        };
      },
    });
    const loadedDuringRace = await loadContentHeadsByUpdateIds(
      raceDb,
      provisioned.logId,
      [updateId],
    );
    expect(simulatedRace).toBe(true);
    expect(loadedDuringRace.byUpdateId.get(updateId)?.writeHeaderHash).toBe(
      headerHash,
    );
    expect(loadedDuringRace.leaves).toHaveLength(1);

    // Verify PostgreSQL uses partial pending/quarantined indexes (zero Seq Scan).
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const cases = [
        [
          "pending",
          /transparency_log_pending_leaves_(object_pending|drain)_idx/,
        ],
        ["quarantined", /transparency_log_pending_leaves_quarantined_idx/],
      ] as const;
      for (const [status, pattern] of cases) {
        const plan = JSON.stringify(
          await tx.execute(
            sql`EXPLAIN (FORMAT JSON) SELECT canonical_leaf_json FROM transparency_log_pending_leaves
              WHERE log_id = ${provisioned.logId} AND status = ${status} AND leaf_kind = 'document_content_head'
                AND object_key = ${objectKey} AND (canonical_leaf_json::jsonb ->> 'writeHeaderHash') = ${headerHash} LIMIT 2`,
          ),
        );
        expect(plan).not.toContain('"Seq Scan"');
        expect(pattern.test(plan)).toBe(true);
      }
    });
  });

  test("attachment bind with documentSync publishes realtime events and returns 503 if post-commit content-head enrichment fails", async () => {
    const { app, provisioned } = await createWitnessedTransparencyRouteApp(
      "p5-bind-enrich-503",
      0xb5,
    );
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const docReq = await createDocumentRequest({ owner: alice, root });
    const createRes = await app.request("/documents", {
      body: JSON.stringify(docReq),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(createRes.status).toBe(200);
    const doc = withDocumentMutationArtifacts(docReq, await createRes.json());

    const published: PublishedRealtimeEvent[] = [];
    const runtime = {
      ...createServiceTestRuntime(),
      eventPublisher: {
        publish: async (event: PublishedRealtimeEvent) => {
          published.push(event);
        },
      },
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    };
    const blobId = crypto.randomUUID();
    const staged = await stageBlobEnvelopeFixture(runtime, {
      blobId,
      owner: alice,
    });
    const sync = await createSignedDocumentSyncRequest({
      created: doc,
      owner: alice,
      root,
    });
    const bind = await buildBind({
      blobId,
      document: doc,
      owner: alice,
      root,
      slotId: "bind-enrich-fail-slot",
      stagedBlob: { sha256: staged.sha256, stageId: staged.stageId },
    });
    const enrichSpy = spyOn(
      contentHeadLeaves,
      "enrichDocumentSeedWithContentHeads",
    ).mockRejectedValueOnce(new Error("simulated content-head read failure"));
    try {
      const bindApp = createRouteApp({ runtime });
      const res = await bindApp.request(
        `/blobs/${blobId}/attachment-bindings`,
        {
          body: JSON.stringify({
            ...bind.request,
            documentSync: {
              ...sync.request,
              localVersionVector:
                sync.request.outgoingUpdates[0]?.partialEndVersionVector,
            },
          }),
          headers: transparencyAuthHeaders(alice.token, undefined, true),
          method: "POST",
        },
      );
      expect(res.status).toBe(503);
      expect(published.length).toBeGreaterThan(0);
    } finally {
      enrichSpy.mockRestore();
    }
  });
});
