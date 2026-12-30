import { createHash } from "node:crypto";
import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  documentUpdateSpans,
  transparencyLogObjectTips,
  transparencyLogPendingLeaves,
} from "@tearleads/api-shared/schema";
import {
  compareCanonicalStrings,
  serializeKeyingCanonicalJson,
} from "@tearleads/crypto";
import { decodeVersionVector } from "@tearleads/loro";
import { and, desc, eq, max } from "drizzle-orm";
import { resolveActiveTransparencyLogId } from "./activeLog";
import {
  type CanonicalTransparencyLeaf,
  TRANSPARENCY_LEAF_VERSION,
} from "./leafTypes";
import { enqueuePendingTransparencyLeaves } from "./pendingQueue";

const CONTENT_VERSION_VECTOR_FRAME_PREFIX =
  '{"domain":"tearleads.keying.transparency-content-version-vector","payload":';

export type DocumentContentHeadLeaf = Extract<
  CanonicalTransparencyLeaf,
  { readonly leafKind: "document_content_head" }
>;

/**
 * Computes the domain-separated 64-character lowercase hex
 * `committedVersionVectorHash` matching
 * `tearleads-core::transparency::compute_committed_version_vector_hash`.
 */
function computeCommittedVersionVectorHash(input: {
  readonly documentId: string;
  readonly frontier: ReadonlyMap<string, number>;
  readonly organizationId: string;
}): string {
  const { documentId, frontier, organizationId } = input;
  if (
    organizationId.length === 0 ||
    organizationId.includes(":") ||
    documentId.length === 0 ||
    documentId.includes(":")
  ) {
    throw new Error(
      "Invalid document scope for transparency committed version vector hash",
    );
  }
  const peers = [...frontier.entries()]
    .filter(([, endCounter]) => endCounter > 0)
    .sort(([left], [right]) => compareCanonicalStrings(left, right))
    .map(([peerId, endCounter]) => {
      if (peerId.length === 0) {
        throw new Error(
          "Empty peerId in transparency committed version vector",
        );
      }
      return [peerId, endCounter] as const;
    });
  const canonicalPayload = serializeKeyingCanonicalJson({
    documentId,
    organizationId,
    peers,
    version: TRANSPARENCY_LEAF_VERSION,
  });
  return createHash("sha256")
    .update(
      `${CONTENT_VERSION_VECTOR_FRAME_PREFIX}${canonicalPayload}}`,
      "utf8",
    )
    .digest("hex");
}

/**
 * Reads the document's current `(peerId -> max(endCounter))` committed
 * frontier before inserting new spans, only when transparency logging is active.
 */
export async function readDocumentCommittedPeerFrontier(
  tx: DatabaseTransaction,
  documentId: string,
): Promise<Map<string, number>> {
  const rows = await tx
    .select({
      committedEndCounter: max(documentUpdateSpans.endCounter),
      peerId: documentUpdateSpans.peerId,
    })
    .from(documentUpdateSpans)
    .where(eq(documentUpdateSpans.documentId, documentId))
    .groupBy(documentUpdateSpans.peerId);
  const frontier = new Map<string, number>();
  for (const row of rows) {
    if (row.committedEndCounter !== null && row.committedEndCounter > 0) {
      frontier.set(row.peerId, row.committedEndCounter);
    }
  }
  return frontier;
}

async function resolvePriorDocumentContentHeadHash(
  tx: DatabaseTransaction,
  logId: string,
  objectKey: string,
): Promise<string | null> {
  const [latestPending] = await tx
    .select({
      canonicalLeafJson: transparencyLogPendingLeaves.canonicalLeafJson,
    })
    .from(transparencyLogPendingLeaves)
    .where(
      and(
        eq(transparencyLogPendingLeaves.logId, logId),
        eq(transparencyLogPendingLeaves.objectKey, objectKey),
        eq(transparencyLogPendingLeaves.status, "pending"),
      ),
    )
    .orderBy(desc(transparencyLogPendingLeaves.pendingSeq))
    .limit(1);

  if (latestPending) {
    const parsed: unknown = JSON.parse(latestPending.canonicalLeafJson);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "writeHeaderHash" in parsed &&
      typeof parsed.writeHeaderHash === "string"
    ) {
      return parsed.writeHeaderHash;
    }
  }

  const [tip] = await tx
    .select({ latestLineageHash: transparencyLogObjectTips.latestLineageHash })
    .from(transparencyLogObjectTips)
    .where(
      and(
        eq(transparencyLogObjectTips.logId, logId),
        eq(transparencyLogObjectTips.objectKey, objectKey),
      ),
    )
    .limit(1);
  return tip?.latestLineageHash ?? null;
}

export interface EnqueueCommittedUpdatesContentHeadsInput {
  readonly acceptedHeaderHashes: ReadonlyMap<
    string,
    { readonly headerHash: string }
  >;
  readonly documentId: string;
  readonly documentInsertedInTransaction: boolean;
  readonly initialFrontier: ReadonlyMap<string, number>;
  readonly insertedSequenceById: ReadonlyMap<string, number>;
  readonly newUpdates: readonly {
    readonly id: string;
    readonly partialEndVersionVector: string;
  }[];
  readonly organizationId: string;
}

/**
 * Collects newly inserted updates with verified write-header hashes and
 * enqueues their canonical `document_content_head` transparency leaves.
 */
export async function enqueueCommittedDocumentUpdatesContentHeads(
  tx: DatabaseTransaction,
  input: EnqueueCommittedUpdatesContentHeadsInput,
): Promise<readonly DocumentContentHeadLeaf[]> {
  if (input.insertedSequenceById.size === 0) return [];
  const insertedUpdates = input.newUpdates.flatMap((update) => {
    const sequence = input.insertedSequenceById.get(update.id);
    if (sequence === undefined) return [];
    const headerHash = input.acceptedHeaderHashes.get(update.id)?.headerHash;
    if (headerHash === undefined) {
      throw new Error(
        `Committed document update ${update.id} (sequence ${sequence}) is missing an accepted writeHeaderHash`,
      );
    }
    return [
      {
        partialEndVersionVector: update.partialEndVersionVector,
        sequence,
        writeHeaderHash: headerHash,
      },
    ];
  });
  return enqueueDocumentContentHeadTransparencyLeaves(tx, {
    documentId: input.documentId,
    documentInsertedInTransaction: input.documentInsertedInTransaction,
    initialFrontier: input.initialFrontier,
    insertedUpdates,
    organizationId: input.organizationId,
  });
}

export interface InsertedDocumentContentUpdate {
  readonly partialEndVersionVector: string;
  readonly sequence: number;
  readonly writeHeaderHash: string;
}

/**
 * Enqueues canonical `document_content_head` transparency leaves for every
 * newly committed document update in ascending `sequence` order.
 */
async function enqueueDocumentContentHeadTransparencyLeaves(
  tx: DatabaseTransaction,
  input: {
    readonly documentId: string;
    readonly documentInsertedInTransaction: boolean;
    readonly initialFrontier: ReadonlyMap<string, number>;
    readonly insertedUpdates: readonly InsertedDocumentContentUpdate[];
    readonly organizationId: string;
  },
): Promise<readonly DocumentContentHeadLeaf[]> {
  const logId = resolveActiveTransparencyLogId();
  if (logId === null || input.insertedUpdates.length === 0) {
    return [];
  }
  const objectKey = `content:${input.organizationId}:${input.documentId}`;
  let prevHash = input.documentInsertedInTransaction
    ? null
    : await resolvePriorDocumentContentHeadHash(tx, logId, objectKey);
  const frontier = new Map(input.initialFrontier);
  const ordered = [...input.insertedUpdates].sort(
    (left, right) => left.sequence - right.sequence,
  );
  const leaves: DocumentContentHeadLeaf[] = [];
  for (const update of ordered) {
    for (const [peerId, endCounter] of decodeVersionVector(
      update.partialEndVersionVector,
    ).toJSON()) {
      if (endCounter > (frontier.get(peerId) ?? 0)) {
        frontier.set(peerId, endCounter);
      }
    }
    const committedVersionVectorHash = computeCommittedVersionVectorHash({
      documentId: input.documentId,
      frontier,
      organizationId: input.organizationId,
    });
    leaves.push({
      committedVersionVectorHash,
      documentId: input.documentId,
      leafKind: "document_content_head",
      organizationId: input.organizationId,
      prevHash,
      sequence: update.sequence,
      writeHeaderHash: update.writeHeaderHash,
    });
    prevHash = update.writeHeaderHash;
  }
  await enqueuePendingTransparencyLeaves(tx, { leaves, logId });
  return leaves;
}
