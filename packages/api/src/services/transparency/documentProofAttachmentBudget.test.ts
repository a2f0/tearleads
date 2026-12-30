import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { db } from "@tearleads/api-shared/postgres";
import {
  documentContentWriteHeaders,
  transparencyLogEntries,
  transparencyLogPendingLeaves,
} from "@tearleads/api-shared/schema";
import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  type WriteHeader,
} from "@tearleads/crypto";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  type QueryDocumentPullsResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import {
  createWitnessedTransparencyRouteApp,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { enqueuePendingTransparencyLeaves } from "../../workflows/transparency/pendingQueue";
import { MAX_ENVELOPE_REQUIRED_LEAVES } from "../../workflows/transparency/proofEnvelope";
import { sequenceTransparencyLogBatch } from "../../workflows/transparency/sequencer";
import { resolveDocumentPullBatchWithIsolation } from "./documentProofAttachment";

function hexTag(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

function makeWriteHeader(
  organizationId: string,
  documentId: string,
  updateId: string,
  nonceDomainHash: string,
): WriteHeader {
  return {
    accessManifestHash: "a".repeat(64),
    ciphertextHash: "e".repeat(64),
    contentKeyEpoch: 1,
    contentRecordId: updateId,
    dependencyManifestHashes: [],
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    metadataHash: "b".repeat(64),
    nonceDomainHash,
    objectId: documentId,
    objectKind: "document",
    organizationId,
    signature: "AA==",
    signedAt: "2026-06-01T00:00:00.000Z",
    targetHash: "f".repeat(64),
    version: 1,
    writerDeviceId: "device:dev-1:hash",
    writerKeyFingerprint: "d".repeat(64),
    writerUserId: documentId,
  };
}

function makePullUpdate(
  documentId: string,
  updateId: string,
  headerHash: string,
  writeHeader: WriteHeader,
) {
  return {
    accessEpoch: 1,
    authorFingerprint: writeHeader.writerKeyFingerprint,
    createdAt: "2026-06-01T00:00:00.000Z",
    dependencyVersionVector: "AA==",
    documentId,
    encryptedData: "AA==",
    id: updateId,
    partialEndVersionVector: "AA==",
    partialStartVersionVector: "AA==",
    plaintextHash: headerHash,
    writeHeader: { ...writeHeader },
  };
}

describe("resolveDocumentPullBatchWithIsolation >1,024 leaf deferral & quarantine isolation", () => {
  test("defers documents past the 1,024-leaf envelope cap and isolates a quarantined content head past the cap on the follow-up batch", async () => {
    const { provisioned, witness } = await createWitnessedTransparencyRouteApp(
      "p5-batch-budget",
      0xd4,
    );
    const orgId = crypto.randomUUID();
    const docCount = 18;
    const updatesPerDoc = 64; // 18 * 64 = 1,152 > MAX_ENVELOPE_REQUIRED_LEAVES (1,024)
    const docIds = Array.from({ length: docCount }, () => crypto.randomUUID());

    const headerRows: (typeof documentContentWriteHeaders.$inferInsert)[] = [];
    const leavesToEnqueue: Parameters<
      typeof enqueuePendingTransparencyLeaves
    >[1]["leaves"][number][] = [];
    const pullResults: QueryDocumentPullsResponse["results"] = [];

    for (let d = 0; d < docCount; d += 1) {
      const documentId = docIds[d] as string;
      const updates = [];
      let prevHash: string | null = null;
      for (let seq = 1; seq <= updatesPerDoc; seq += 1) {
        const updateId = crypto.randomUUID();
        const headerHash = hexTag(`hdr-${documentId}-${seq}`);
        const cvvHash = hexTag(`cvv-${documentId}-${seq}`);
        const nonceDomainHash = hexTag(`nd-${documentId}-${seq}`);
        const writeHeader = makeWriteHeader(
          orgId,
          documentId,
          updateId,
          nonceDomainHash,
        );
        headerRows.push({
          authorizationTargets: [],
          contentKeyEpoch: 1,
          contentRecordId: updateId,
          documentId,
          header: writeHeader,
          headerHash,
          nonceDomainHash,
          organizationId: orgId,
          updateId,
        });
        leavesToEnqueue.push({
          committedVersionVectorHash: cvvHash,
          documentId,
          leafKind: "document_content_head",
          organizationId: orgId,
          prevHash,
          sequence: seq,
          writeHeaderHash: headerHash,
        });
        prevHash = headerHash;
        updates.push(
          makePullUpdate(documentId, updateId, headerHash, writeHeader),
        );
      }
      pullResults.push({
        documentId,
        sync: {
          acceptedOutgoingUpdateCreatedAt: {},
          acceptedOutgoingUpdateIds: [],
          commitLsn: null,
          commitLsnMode: "untracked",
          contentKeyBundles: [],
          documentId,
          pullPage: {
            hasMore: false,
            nextCursor: null,
            throughUpdateCount: updatesPerDoc,
            throughUpdateId: updates[updates.length - 1]?.id ?? null,
          },
          updates,
        },
      });
    }

    await db.insert(documentContentWriteHeaders).values(headerRows);
    await enqueuePendingTransparencyLeaves(db, {
      leaves: leavesToEnqueue,
      logId: provisioned.logId,
    });
    // Drain all 1,152 leaves into committed transparency_log_entries.
    for (let pass = 0; pass < 6; pass += 1) {
      const drained = await sequenceTransparencyLogBatch(db, {
        batchSize: 500,
        logId: provisioned.logId,
      });
      if (drained.status !== "sequenced" || drained.sequencedCount === 0) break;
    }

    // Quarantine doc #18's content heads (past the 1,024-leaf cap of docs #1..#16).
    const quarantinedDocId = docIds[docCount - 1] as string;
    const quarantinedObjKey = `content:${orgId}:${quarantinedDocId}`;
    await db
      .delete(transparencyLogEntries)
      .where(
        and(
          eq(transparencyLogEntries.logId, provisioned.logId),
          eq(transparencyLogEntries.objectKey, quarantinedObjKey),
        ),
      );
    await db
      .update(transparencyLogPendingLeaves)
      .set({
        processedAt: new Date(),
        quarantineReason: "simulated_post_budget_quarantine",
        sequencedLeafIndex: null,
        status: "quarantined",
      })
      .where(
        and(
          eq(transparencyLogPendingLeaves.logId, provisioned.logId),
          eq(transparencyLogPendingLeaves.objectKey, quarantinedObjKey),
        ),
      );

    const runtime = {
      ...createServiceTestRuntime(),
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    };

    // Batch 1: 16 * 64 = 1,024 leaves fit; docs #17 and #18 MUST be deferred
    // (never emitted with unproven contentHeads and never bypassing quarantine isolation).
    const batch1 = await resolveDocumentPullBatchWithIsolation(runtime, {
      response: { results: pullResults },
    });
    const kept1 = batch1.results.filter((r) => "sync" in r);
    const deferred1 = batch1.results.filter(
      (r) => "deferred" in r && r.deferred === true,
    );
    const doc17Id = docIds[16] as string;
    expect(kept1).toHaveLength(16);
    expect(deferred1.map((r) => r.documentId)).toEqual([
      doc17Id,
      quarantinedDocId,
    ]);
    const verified1 = await verifyProofEnvelopeInRust({
      envelope: batch1.transparencyProof,
      minInclusions: MAX_ENVELOPE_REQUIRED_LEAVES,
      provisioned,
      witness,
    });
    expect(verified1.inclusions).toHaveLength(MAX_ENVELOPE_REQUIRED_LEAVES);

    // Batch 2 (client retries deferred docs #17 and #18): doc #17 verifies cleanly
    // while doc #18 is isolated with per-item 409 document_sync_conflict.
    const batch2 = await resolveDocumentPullBatchWithIsolation(runtime, {
      response: { results: pullResults.slice(16) },
    });
    const item17 = batch2.results.find((r) => r.documentId === doc17Id);
    const item18 = batch2.results.find(
      (r) => r.documentId === quarantinedDocId,
    );
    expect(item17 && "sync" in item17).toBe(true);
    expect(item18 && "failure" in item18).toBe(true);
    if (item18 && "failure" in item18) {
      expect(item18.failure.status).toBe(409);
      expect(
        "code" in item18.failure.body ? item18.failure.body.code : null,
      ).toBe(DOCUMENT_SYNC_ERROR_CODES.conflict);
    }
    const verified2 = await verifyProofEnvelopeInRust({
      envelope: batch2.transparencyProof,
      minInclusions: updatesPerDoc,
      provisioned,
      witness,
    });
    expect(verified2.inclusions).toHaveLength(updatesPerDoc);
  });
});
