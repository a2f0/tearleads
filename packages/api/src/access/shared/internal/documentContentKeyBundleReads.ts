import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  documentContentKeyEpochs,
  documentContentKeyTargets,
} from "@tearleads/api-shared/schema";
import { and, desc, eq } from "drizzle-orm";
import { transactionHoldsLock } from "../../../utils/transactionLocks";
import { accessManifestHeadLockKey } from "./accessManifestHeadLocks";
import {
  type DocumentContentKeyTargetEnvelope,
  type StoredDocumentContentKeyBundle,
  sortTargetEnvelopes,
} from "./documentContentKeyTargets";

/** A stored target envelope, as a read or an insert's `RETURNING` selects it. */
export const documentContentKeyTargetColumns = {
  containerId: documentContentKeyTargets.containerId,
  containerManifestHash: documentContentKeyTargets.containerManifestHash,
  containerKeyEpochId: documentContentKeyTargets.containerKeyEpochId,
  containerKeyEpoch: documentContentKeyTargets.containerKeyEpoch,
  wrappedKey: documentContentKeyTargets.wrappedKey,
  wrappingMetadata: documentContentKeyTargets.wrappingMetadata,
};

export async function loadDocumentContentKeyEpochRow(
  documentId: string,
  contentKeyEpoch: number,
  executor: DatabaseSession,
) {
  const [row] = await executor
    .select()
    .from(documentContentKeyEpochs)
    .where(
      and(
        eq(documentContentKeyEpochs.documentId, documentId),
        eq(documentContentKeyEpochs.contentKeyEpoch, contentKeyEpoch),
      ),
    )
    .limit(1);

  return row ?? null;
}

export async function loadLatestDocumentContentKeyEpochRow(
  documentId: string,
  executor: DatabaseSession,
) {
  const [row] = await executor
    .select()
    .from(documentContentKeyEpochs)
    .where(eq(documentContentKeyEpochs.documentId, documentId))
    .orderBy(desc(documentContentKeyEpochs.contentKeyEpoch))
    .limit(1);

  return row ?? null;
}

/** A document's latest content-key epoch row, selected at most once. */
export interface LatestDocumentContentKeyEpochRead {
  readonly documentId: string;
  readonly row: () => Promise<
    typeof documentContentKeyEpochs.$inferSelect | null
  >;
}

/**
 * The latest epoch row of a document whose head this transaction holds for
 * update, read on first use and kept for the transaction's next reader;
 * `undefined` without that lock. Every writer of a document's epochs holds
 * its head at least shared (a sync, a link-set mutation, a purge), so the row
 * cannot change under the exclusive lock until this transaction writes an
 * epoch itself: pass it only to readers that run before that write.
 */
export function latestDocumentContentKeyEpochUnderHeadLock(
  documentId: string,
  executor: DatabaseSession,
): LatestDocumentContentKeyEpochRead | undefined {
  if (
    !transactionHoldsLock(
      executor,
      accessManifestHeadLockKey("document", documentId),
      "exclusive",
    )
  ) {
    return undefined;
  }
  let row: ReturnType<LatestDocumentContentKeyEpochRead["row"]> | undefined;
  return {
    documentId,
    row: () => {
      row ??= loadLatestDocumentContentKeyEpochRow(documentId, executor);
      return row;
    },
  };
}

export async function loadDocumentContentKeyBundle(
  documentId: string,
  contentKeyEpoch: number,
  executor: DatabaseSession,
): Promise<StoredDocumentContentKeyBundle | null> {
  const rows = await executor
    .select({
      epoch: documentContentKeyEpochs,
      target: documentContentKeyTargetColumns,
    })
    .from(documentContentKeyEpochs)
    .leftJoin(
      documentContentKeyTargets,
      eq(
        documentContentKeyTargets.documentContentKeyEpochId,
        documentContentKeyEpochs.id,
      ),
    )
    .where(
      and(
        eq(documentContentKeyEpochs.documentId, documentId),
        eq(documentContentKeyEpochs.contentKeyEpoch, contentKeyEpoch),
      ),
    );
  const row = rows[0]?.epoch;
  if (!row) return null;
  return {
    documentId: row.documentId,
    contentKeyCommitment: row.contentKeyCommitment,
    contentKeyEpoch: row.contentKeyEpoch,
    linkSetManifestHash: row.linkSetManifestHash,
    targetHash: row.targetHash,
    targets: sortTargetEnvelopes(
      rows.flatMap(({ target }) => (target ? [target] : [])),
    ),
  };
}

async function listDocumentContentKeyTargetRows(
  documentContentKeyEpochId: string,
  executor: DatabaseSession,
): Promise<DocumentContentKeyTargetEnvelope[]> {
  const rows = await executor
    .select(documentContentKeyTargetColumns)
    .from(documentContentKeyTargets)
    .where(
      eq(
        documentContentKeyTargets.documentContentKeyEpochId,
        documentContentKeyEpochId,
      ),
    );

  return sortTargetEnvelopes(rows);
}

/** `storedTargets` are the epoch's target rows when the caller holds them all. */
export async function toStoredBundle(
  row: typeof documentContentKeyEpochs.$inferSelect,
  executor: DatabaseSession,
  storedTargets?: readonly DocumentContentKeyTargetEnvelope[],
): Promise<StoredDocumentContentKeyBundle> {
  return {
    documentId: row.documentId,
    contentKeyCommitment: row.contentKeyCommitment,
    contentKeyEpoch: row.contentKeyEpoch,
    linkSetManifestHash: row.linkSetManifestHash,
    targetHash: row.targetHash,
    targets: storedTargets
      ? sortTargetEnvelopes(storedTargets)
      : await listDocumentContentKeyTargetRows(row.id, executor),
  };
}
