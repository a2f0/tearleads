import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  documentContentKeyEpochs,
  documentContentKeyTargets,
} from "@tearleads/api-shared/schema";
import type { DocumentContentKeyKeyring } from "@tearleads/crypto";
import { and, asc, desc, eq, gt, inArray, or } from "drizzle-orm";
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

/** Epoch columns excluding the O(epoch)-sized `sealedKeyring` blob. */
const documentContentKeyEpochMetadataColumns = {
  bundleHash: documentContentKeyEpochs.bundleHash,
  contentKeyCommitment: documentContentKeyEpochs.contentKeyCommitment,
  contentKeyEpoch: documentContentKeyEpochs.contentKeyEpoch,
  documentId: documentContentKeyEpochs.documentId,
  id: documentContentKeyEpochs.id,
  linkSetManifestHash: documentContentKeyEpochs.linkSetManifestHash,
  predecessorBridge: documentContentKeyEpochs.predecessorBridge,
  signedBundle: documentContentKeyEpochs.signedBundle,
  targetHash: documentContentKeyEpochs.targetHash,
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

type DocumentContentKeyEpochRow = typeof documentContentKeyEpochs.$inferSelect;

const latestEpochRowsByTransaction = new WeakMap<
  DatabaseSession,
  Map<string, Promise<DocumentContentKeyEpochRow | null>>
>();

async function selectLatestDocumentContentKeyEpochRow(
  documentId: string,
  executor: DatabaseSession,
): Promise<DocumentContentKeyEpochRow | null> {
  const [row] = await executor
    .select()
    .from(documentContentKeyEpochs)
    .where(eq(documentContentKeyEpochs.documentId, documentId))
    .orderBy(desc(documentContentKeyEpochs.contentKeyEpoch))
    .limit(1);

  return row ?? null;
}

/**
 * A document's latest content-key epoch row. A transaction that holds the
 * document's head for update reads it once and keeps it until it writes an
 * epoch row itself: every writer of a document's epochs holds that head at
 * least shared (a sync, a link-set mutation, a purge), so no other
 * transaction can change the row under the exclusive lock, and each epoch
 * write in this module's callers runs `forgetLatestDocumentContentKeyEpochs`
 * first. Without that lock, and on the root executor, every call selects.
 */
export async function loadLatestDocumentContentKeyEpochRow(
  documentId: string,
  executor: DatabaseSession,
): Promise<DocumentContentKeyEpochRow | null> {
  if (
    !transactionHoldsLock(
      executor,
      accessManifestHeadLockKey("document", documentId),
      "exclusive",
    )
  ) {
    return selectLatestDocumentContentKeyEpochRow(documentId, executor);
  }
  let rows = latestEpochRowsByTransaction.get(executor);
  if (!rows) {
    rows = new Map();
    latestEpochRowsByTransaction.set(executor, rows);
  }
  let row = rows.get(documentId);
  if (!row) {
    row = selectLatestDocumentContentKeyEpochRow(documentId, executor);
    rows.set(documentId, row);
  }
  try {
    // A copy per caller: nothing one reader does to its row reaches the next.
    const kept = await row;
    return kept && { ...kept };
  } catch (error) {
    // A failed read is not kept: the next reader selects again.
    if (rows.get(documentId) === row) rows.delete(documentId);
    throw error;
  }
}

/**
 * Call before a transaction inserts, updates, or deletes rows of
 * `document_content_key_epochs`: its kept latest rows are stale from then on.
 */
export function forgetLatestDocumentContentKeyEpochs(
  executor: DatabaseSession,
): void {
  latestEpochRowsByTransaction.delete(executor);
}

export async function loadDocumentContentKeyBundle(
  documentId: string,
  contentKeyEpoch: number,
  executor: DatabaseSession,
  options?: { readonly includeSealedKeyring?: boolean | undefined },
): Promise<StoredDocumentContentKeyBundle | null> {
  const includeKeyring = options?.includeSealedKeyring ?? true;
  if (!includeKeyring) {
    const rows = await executor
      .select({
        epoch: documentContentKeyEpochMetadataColumns,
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
      bundleHash: row.bundleHash,
      documentId: row.documentId,
      contentKeyCommitment: row.contentKeyCommitment,
      contentKeyEpoch: row.contentKeyEpoch,
      linkSetManifestHash: row.linkSetManifestHash,
      predecessorBridge: row.predecessorBridge,
      sealedKeyring: null,
      signedBundle: row.signedBundle,
      targetHash: row.targetHash,
      targets: sortTargetEnvelopes(
        rows.flatMap(({ target }) => (target ? [target] : [])),
      ),
    };
  }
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
    bundleHash: row.bundleHash,
    documentId: row.documentId,
    contentKeyCommitment: row.contentKeyCommitment,
    contentKeyEpoch: row.contentKeyEpoch,
    linkSetManifestHash: row.linkSetManifestHash,
    predecessorBridge: row.predecessorBridge,
    sealedKeyring: row.sealedKeyring,
    signedBundle: row.signedBundle,
    targetHash: row.targetHash,
    targets: sortTargetEnvelopes(
      rows.flatMap(({ target }) => (target ? [target] : [])),
    ),
  };
}

export function documentContentKeyBundleCacheKey(
  documentId: string,
  contentKeyEpoch: number,
): string {
  return `${documentId}:${contentKeyEpoch}`;
}

export async function loadDocumentContentKeyBundles(
  requests: ReadonlyArray<{
    readonly contentKeyEpoch: number;
    readonly documentId: string;
  }>,
  executor: DatabaseSession,
): Promise<Map<string, StoredDocumentContentKeyBundle>> {
  const validRequests = requests.filter(
    (req) =>
      Number.isSafeInteger(req.contentKeyEpoch) && req.contentKeyEpoch > 0,
  );
  if (validRequests.length === 0) return new Map();
  const docIdsByEpoch = new Map<number, Set<string>>();
  for (const req of validRequests) {
    let docIds = docIdsByEpoch.get(req.contentKeyEpoch);
    if (!docIds) {
      docIds = new Set();
      docIdsByEpoch.set(req.contentKeyEpoch, docIds);
    }
    docIds.add(req.documentId);
  }
  const epochClauses = [...docIdsByEpoch.entries()].map(([epoch, docIds]) =>
    and(
      eq(documentContentKeyEpochs.contentKeyEpoch, epoch),
      inArray(documentContentKeyEpochs.documentId, [...docIds]),
    ),
  );
  const whereClause =
    epochClauses.length === 1 ? epochClauses[0] : or(...epochClauses);
  const rows = await executor
    .select({
      epoch: documentContentKeyEpochMetadataColumns,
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
    .where(whereClause);
  const grouped = new Map<
    string,
    {
      readonly epoch: Omit<DocumentContentKeyEpochRow, "sealedKeyring">;
      readonly targets: DocumentContentKeyTargetEnvelope[];
    }
  >();
  for (const row of rows) {
    const key = documentContentKeyBundleCacheKey(
      row.epoch.documentId,
      row.epoch.contentKeyEpoch,
    );
    let entry = grouped.get(key);
    if (!entry) {
      entry = { epoch: row.epoch, targets: [] };
      grouped.set(key, entry);
    }
    if (row.target) entry.targets.push(row.target);
  }
  const bundles = new Map<string, StoredDocumentContentKeyBundle>();
  for (const [key, { epoch, targets }] of grouped) {
    bundles.set(key, {
      bundleHash: epoch.bundleHash,
      documentId: epoch.documentId,
      contentKeyCommitment: epoch.contentKeyCommitment,
      contentKeyEpoch: epoch.contentKeyEpoch,
      linkSetManifestHash: epoch.linkSetManifestHash,
      predecessorBridge: epoch.predecessorBridge,
      sealedKeyring: null,
      signedBundle: epoch.signedBundle,
      targetHash: epoch.targetHash,
      targets: sortTargetEnvelopes(targets),
    });
  }
  return bundles;
}

export async function listDocumentContentKeyEpochPage(
  input: {
    readonly afterKeyEpoch: number;
    readonly documentId: string;
    readonly limit: number;
  },
  executor: DatabaseSession,
): Promise<{
  readonly epochs: Omit<DocumentContentKeyEpochRow, "sealedKeyring">[];
  readonly hasMore: boolean;
}> {
  const rows = await executor
    .select(documentContentKeyEpochMetadataColumns)
    .from(documentContentKeyEpochs)
    .where(
      and(
        eq(documentContentKeyEpochs.documentId, input.documentId),
        gt(documentContentKeyEpochs.contentKeyEpoch, input.afterKeyEpoch),
      ),
    )
    .orderBy(asc(documentContentKeyEpochs.contentKeyEpoch))
    .limit(input.limit + 1);
  return {
    epochs: rows.slice(0, input.limit),
    hasMore: rows.length > input.limit,
  };
}

export async function getDocumentContentKeyEpochKeyring(
  epochId: string,
  executor: DatabaseSession,
): Promise<DocumentContentKeyKeyring | null> {
  const [row] = await executor
    .select({ sealedKeyring: documentContentKeyEpochs.sealedKeyring })
    .from(documentContentKeyEpochs)
    .where(eq(documentContentKeyEpochs.id, epochId))
    .limit(1);
  return row?.sealedKeyring ?? null;
}

/** Each epoch's targets; `scope` keeps only those of the given containers. */
export async function listDocumentContentKeyTargetsByEpochIds(
  epochIds: readonly string[],
  executor: DatabaseSession,
  scope?: { readonly containerIds: readonly string[] },
): Promise<Map<string, DocumentContentKeyTargetEnvelope[]>> {
  if (epochIds.length === 0 || scope?.containerIds.length === 0) {
    return new Map();
  }
  const rows = await executor
    .select({
      epochId: documentContentKeyTargets.documentContentKeyEpochId,
      target: documentContentKeyTargetColumns,
    })
    .from(documentContentKeyTargets)
    .where(
      and(
        inArray(documentContentKeyTargets.documentContentKeyEpochId, epochIds),
        scope &&
          inArray(documentContentKeyTargets.containerId, scope.containerIds),
      ),
    );
  const byEpochId = new Map<string, DocumentContentKeyTargetEnvelope[]>();
  for (const row of rows) {
    let list = byEpochId.get(row.epochId);
    if (!list) {
      list = [];
      byEpochId.set(row.epochId, list);
    }
    list.push(row.target);
  }
  for (const [epochId, targets] of byEpochId) {
    byEpochId.set(epochId, sortTargetEnvelopes(targets));
  }
  return byEpochId;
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
  row: DocumentContentKeyEpochRow,
  executor: DatabaseSession,
  storedTargets?: readonly DocumentContentKeyTargetEnvelope[],
): Promise<StoredDocumentContentKeyBundle> {
  return {
    bundleHash: row.bundleHash,
    documentId: row.documentId,
    contentKeyCommitment: row.contentKeyCommitment,
    contentKeyEpoch: row.contentKeyEpoch,
    linkSetManifestHash: row.linkSetManifestHash,
    predecessorBridge: row.predecessorBridge,
    sealedKeyring: row.sealedKeyring,
    signedBundle: row.signedBundle,
    targetHash: row.targetHash,
    targets: storedTargets
      ? sortTargetEnvelopes(storedTargets)
      : await listDocumentContentKeyTargetRows(row.id, executor),
  };
}
