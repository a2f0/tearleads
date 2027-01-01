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
import { createSeededDocumentRequest } from "../../../test/helpers/documents/createDocumentFixtures";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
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
import {
  buildDocumentPullsQueryBody,
  buildReadOnlySyncPullBody,
  createDocumentViaPost,
  postTransparencyJson,
  setupPinnedTransparencyActor,
  stageAndBuildAttachmentBind,
} from "./transparencyRoute.testFixtures";

describe("Phase 5 document_content_head transparency logging & proofs", () => {
  test("sync writes, pulls, and batch pulls chain document_content_head leaves and verify in Rust", async () => {
    const { alice, orgId, postJson, provisioned, root, verifyAndAdvancePin } =
      await setupPinnedTransparencyActor("p5-content-head", 0xb3);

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

    const writeAndVerifyContentHead = async (
      doc: typeof doc1,
      expectedPrevHash: string | null,
      prevSequence: number,
    ) => {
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
      const update = syncReq.request.outgoingUpdates[0];
      expect(update).toBeDefined();
      if (!update) throw new Error("Expected outgoing update");
      const head = syncRes.acceptedOutgoingContentHeads?.[update.id];
      expect(head).toBeDefined();
      expect(head?.prevHash).toBe(expectedPrevHash);
      expect(head?.sequence).toBeGreaterThan(prevSequence);
      const headerHash = await computeKeyingDomainHash(
        "tearleads.keying.write-header",
        readKeyingCanonicalJson(update.writeHeader, "writeHeader"),
      );
      const leaf = await prepareCanonicalTransparencyLeaf({
        committedVersionVectorHash: head?.committedVersionVectorHash ?? "",
        documentId: doc.id,
        leafKind: "document_content_head",
        organizationId: orgId,
        prevHash: expectedPrevHash,
        sequence: head?.sequence ?? prevSequence + 1,
        writeHeaderHash: headerHash,
      });
      const bundle = await verifyAndAdvancePin(syncRes.transparencyProof, 1);
      expect(bundle.inclusions.map((i) => i.leafHash)).toContain(leaf.leafHash);
      return { head, headerHash, leaf };
    };

    // Write update 1 -> genesis (prevHash: null); update 2 -> chains off u1HeaderHash.
    const u1 = await writeAndVerifyContentHead(doc1, null, 0);
    const u2 = await writeAndVerifyContentHead(
      doc1,
      u1.headerHash,
      u1.head?.sequence ?? 0,
    );
    expect(u2.head?.committedVersionVectorHash).not.toBe(
      u1.head?.committedVersionVectorHash,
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
    await verifyAndAdvancePin(doc2SyncRes.transparencyProof, 1);

    // Read-only sync pull on doc1 attaches contentHead on both pulled updates
    // and proves both document_content_head leaves in transparencyProof.
    const pullRes = await postJson(
      `/documents/${doc1.id}/sync`,
      buildReadOnlySyncPullBody(doc1),
    );
    expect(isDocumentSyncResponse(pullRes)).toBe(true);
    expect(pullRes.updates).toHaveLength(2);
    expect(pullRes.updates[0]?.contentHead).toEqual(u1.head);
    expect(pullRes.updates[1]?.contentHead).toEqual(u2.head);
    const pullBundle = await verifyAndAdvancePin(pullRes.transparencyProof, 2);
    const pullHashes = pullBundle.inclusions.map((i) => i.leafHash);
    expect(pullHashes).toContain(u1.leaf.leafHash);
    expect(pullHashes).toContain(u2.leaf.leafHash);

    // Batch pull proves content heads across both documents.
    const batchReq = buildDocumentPullsQueryBody([doc1, doc2]);
    const batchRes = await postJson("/documents/pulls/query", batchReq);
    expect(isQueryDocumentPullsResponse(batchRes)).toBe(true);
    const batchBundle = await verifyAndAdvancePin(
      batchRes.transparencyProof,
      3,
    );
    expect(batchBundle.inclusions.map((i) => i.leafHash)).toContain(
      u1.leaf.leafHash,
    );
    expect(batchBundle.inclusions.map((i) => i.leafHash)).toContain(
      u2.leaf.leafHash,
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
      expect(item1.sync.updates[0]?.contentHead).toEqual(u1.head);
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
    const created = await postTransparencyJson(
      app,
      alice.token,
      "/documents",
      request,
    );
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
    const doc = await createDocumentViaPost({
      owner: alice,
      postJson: (path, body) =>
        postTransparencyJson(app, alice.token, path, body),
      root,
    });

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
    const sync = await createSignedDocumentSyncRequest({
      created: doc,
      owner: alice,
      root,
    });
    const { bind, blobId } = await stageAndBuildAttachmentBind({
      document: doc,
      owner: alice,
      root,
      runtime,
      slotId: "bind-enrich-fail-slot",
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
