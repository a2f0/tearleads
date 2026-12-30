import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  documentContentWriteHeaders,
  transparencyLogEntries,
  transparencyLogPendingLeaves,
} from "@tearleads/api-shared/schema";
import type {
  DocumentContentHeadResponse,
  DocumentCreateResponse,
  DocumentCreateSeedResponse,
  DocumentPullBatchResultItem,
  DocumentSyncResponse,
  DocumentSyncUpdateResponse,
} from "@tearleads/validators/response";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DocumentContentHeadLeaf } from "../../workflows/transparency/contentHeadLeaf";
import { parseCanonicalTransparencyLeaf } from "../../workflows/transparency/leafParser";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";

export type { CanonicalTransparencyLeaf, DocumentContentHeadLeaf };

import type { ApiServiceRuntime } from "../runtime";
import {
  resolveCommittedLeafHashesOrThrow,
  uniqueOrderedStrings,
} from "./objectLeafLoaders";
import {
  resolveRuntimeActiveTransparencyLogId,
  wrapPostCommitProofError,
} from "./proofAttachment";

export interface LoadedDocumentContentHeads {
  readonly byUpdateId: ReadonlyMap<string, DocumentContentHeadLeaf>;
  readonly leaves: readonly DocumentContentHeadLeaf[];
}

function toDocumentContentHeadResponse(
  leaf: DocumentContentHeadLeaf,
): DocumentContentHeadResponse {
  return {
    committedVersionVectorHash: leaf.committedVersionVectorHash,
    prevHash: leaf.prevHash,
    sequence: leaf.sequence,
  };
}

function parseContentHeadRow(
  canonicalLeafJson: string,
): DocumentContentHeadLeaf | null {
  const parsed = parseCanonicalTransparencyLeaf(canonicalLeafJson);
  if (!parsed.ok || parsed.value.leafKind !== "document_content_head") {
    return null;
  }
  return parsed.value;
}

function contentHeadKey(
  organizationId: string,
  documentId: string,
  writeHeaderHash: string,
): string {
  return `${organizationId}:${documentId}:${writeHeaderHash}`;
}

async function queryCommittedContentHeadRows(
  db: ApiDatabase,
  logId: string,
  objectKeys: readonly string[],
  headerHashes: readonly string[],
): Promise<
  readonly {
    readonly canonicalLeafJson: string;
    readonly lineageHash: string;
  }[]
> {
  return db
    .select({
      canonicalLeafJson: transparencyLogEntries.canonicalLeafJson,
      lineageHash: transparencyLogEntries.lineageHash,
    })
    .from(transparencyLogEntries)
    .where(
      and(
        eq(transparencyLogEntries.logId, logId),
        eq(transparencyLogEntries.leafKind, "document_content_head"),
        inArray(transparencyLogEntries.objectKey, objectKeys),
        inArray(transparencyLogEntries.lineageHash, headerHashes),
      ),
    );
}

async function queryPendingQueueContentHeadRows(
  db: ApiDatabase,
  logId: string,
  status: "pending" | "quarantined",
  objectKeys: readonly string[],
  missingHashes: readonly string[],
): Promise<readonly { readonly canonicalLeafJson: string }[]> {
  return db
    .select({
      canonicalLeafJson: transparencyLogPendingLeaves.canonicalLeafJson,
    })
    .from(transparencyLogPendingLeaves)
    .where(
      and(
        eq(transparencyLogPendingLeaves.logId, logId),
        eq(transparencyLogPendingLeaves.status, status),
        eq(transparencyLogPendingLeaves.leafKind, "document_content_head"),
        inArray(transparencyLogPendingLeaves.objectKey, objectKeys),
        inArray(
          sql<string>`(${transparencyLogPendingLeaves.canonicalLeafJson}::jsonb ->> 'writeHeaderHash')`,
          missingHashes,
        ),
      ),
    )
    .limit(missingHashes.length * 2);
}

function recordFoundContentHeadHashes(
  rows: readonly { readonly canonicalLeafJson: string }[],
  foundHashes: Set<string>,
): void {
  for (const row of rows) {
    const leaf = parseContentHeadRow(row.canonicalLeafJson);
    if (leaf) {
      foundHashes.add(leaf.writeHeaderHash);
    }
  }
}

async function queryContentHeadLeafRows(
  db: ApiDatabase,
  logId: string,
  objectKeys: readonly string[],
  headerHashes: readonly string[],
): Promise<readonly { readonly canonicalLeafJson: string }[]> {
  const committedRows = await queryCommittedContentHeadRows(
    db,
    logId,
    objectKeys,
    headerHashes,
  );
  const foundHashes = new Set(committedRows.map((row) => row.lineageHash));
  const missingAfterCommitted = headerHashes.filter(
    (hash) => !foundHashes.has(hash),
  );
  if (missingAfterCommitted.length === 0) {
    return committedRows;
  }

  // Query pending and quarantined separately so PostgreSQL uses the partial
  // (log_id, object_key, pending_seq) indexes without scanning sequenced rows.
  const pendingRows = await queryPendingQueueContentHeadRows(
    db,
    logId,
    "pending",
    objectKeys,
    missingAfterCommitted,
  );
  recordFoundContentHeadHashes(pendingRows, foundHashes);
  const missingAfterPending = missingAfterCommitted.filter(
    (hash) => !foundHashes.has(hash),
  );
  if (missingAfterPending.length === 0) {
    return [...committedRows, ...pendingRows];
  }

  const quarantinedRows = await queryPendingQueueContentHeadRows(
    db,
    logId,
    "quarantined",
    objectKeys,
    missingAfterPending,
  );
  recordFoundContentHeadHashes(quarantinedRows, foundHashes);
  const stillMissing = missingAfterPending.filter(
    (hash) => !foundHashes.has(hash),
  );
  if (stillMissing.length === 0) {
    return [...committedRows, ...pendingRows, ...quarantinedRows];
  }

  // Close the concurrent sequencing race: if a leaf transitioned from
  // pending -> sequenced into transparency_log_entries between the first read
  // and the pending-queue lookup, re-check transparency_log_entries directly.
  const recheckedCommitted = await queryCommittedContentHeadRows(
    db,
    logId,
    objectKeys,
    stillMissing,
  );
  return [
    ...committedRows,
    ...pendingRows,
    ...quarantinedRows,
    ...recheckedCommitted,
  ];
}

/**
 * Resolves committed or pending `document_content_head` leaves for `updateIds`
 * via `document_content_write_headers` -> `transparency_log_entries` /
 * `transparency_log_pending_leaves`, preserving `updateIds` order.
 */
export async function loadContentHeadsByUpdateIds(
  db: ApiDatabase,
  logId: string,
  updateIds: readonly string[],
): Promise<LoadedDocumentContentHeads> {
  const uniqueIds = uniqueOrderedStrings(updateIds);
  if (uniqueIds.length === 0) {
    return { byUpdateId: new Map(), leaves: [] };
  }
  const headerRows = await db
    .select({
      documentId: documentContentWriteHeaders.documentId,
      headerHash: documentContentWriteHeaders.headerHash,
      organizationId: documentContentWriteHeaders.organizationId,
      updateId: documentContentWriteHeaders.updateId,
    })
    .from(documentContentWriteHeaders)
    .where(inArray(documentContentWriteHeaders.updateId, uniqueIds));
  if (headerRows.length === 0) {
    return { byUpdateId: new Map(), leaves: [] };
  }

  const objectKeys = uniqueOrderedStrings(
    headerRows.map((row) => `content:${row.organizationId}:${row.documentId}`),
  );
  const headerHashes = uniqueOrderedStrings(
    headerRows.map((row) => row.headerHash),
  );
  const rows = await queryContentHeadLeafRows(
    db,
    logId,
    objectKeys,
    headerHashes,
  );
  const headerHashSet = new Set(headerHashes);
  const leafByKey = new Map<string, DocumentContentHeadLeaf>();
  for (const row of rows) {
    const leaf = parseContentHeadRow(row.canonicalLeafJson);
    if (!leaf || !headerHashSet.has(leaf.writeHeaderHash)) continue;
    const key = contentHeadKey(
      leaf.organizationId,
      leaf.documentId,
      leaf.writeHeaderHash,
    );
    if (!leafByKey.has(key)) {
      leafByKey.set(key, leaf);
    }
  }

  const headerByUpdateId = new Map(
    headerRows.map((row) => [row.updateId, row]),
  );
  const byUpdateId = new Map<string, DocumentContentHeadLeaf>();
  const leaves: DocumentContentHeadLeaf[] = [];
  const emittedKeys = new Set<string>();
  for (const updateId of uniqueIds) {
    const header = headerByUpdateId.get(updateId);
    if (!header) continue;
    const key = contentHeadKey(
      header.organizationId,
      header.documentId,
      header.headerHash,
    );
    const leaf = leafByKey.get(key);
    if (!leaf) continue;
    byUpdateId.set(updateId, leaf);
    if (!emittedKeys.has(key)) {
      emittedKeys.add(key);
      leaves.push(leaf);
    }
  }
  return { byUpdateId, leaves };
}

function attachContentHeadsToUpdates(
  updates: readonly DocumentSyncUpdateResponse[],
  byUpdateId: ReadonlyMap<string, DocumentContentHeadLeaf>,
): DocumentSyncUpdateResponse[] {
  if (byUpdateId.size === 0 || updates.length === 0) {
    return [...updates];
  }
  return updates.map((update) => {
    const leaf = byUpdateId.get(update.id);
    if (!leaf) return update;
    return {
      ...update,
      contentHead: toDocumentContentHeadResponse(leaf),
    };
  });
}

function buildAcceptedOutgoingContentHeads(
  acceptedOutgoingUpdateIds: readonly string[],
  byUpdateId: ReadonlyMap<string, DocumentContentHeadLeaf>,
): Record<string, DocumentContentHeadResponse> | undefined {
  if (byUpdateId.size === 0 || acceptedOutgoingUpdateIds.length === 0) {
    return undefined;
  }
  const out: Record<string, DocumentContentHeadResponse> = {};
  let count = 0;
  for (const updateId of acceptedOutgoingUpdateIds) {
    const leaf = byUpdateId.get(updateId);
    if (leaf) {
      out[updateId] = toDocumentContentHeadResponse(leaf);
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export async function enrichDocumentSeedWithContentHeads(
  runtime: ApiServiceRuntime,
  seed: DocumentCreateSeedResponse,
  options?: { readonly postCommit?: boolean },
): Promise<{
  readonly leaves: readonly DocumentContentHeadLeaf[];
  readonly seed: DocumentCreateSeedResponse;
}> {
  const activeLogId = resolveRuntimeActiveTransparencyLogId(runtime);
  if (activeLogId === null) {
    return { leaves: [], seed };
  }
  try {
    const seedHeads = await loadContentHeadsByUpdateIds(
      runtime.db,
      activeLogId,
      seed.acceptedOutgoingUpdateIds,
    );
    const acceptedOutgoingContentHeads = buildAcceptedOutgoingContentHeads(
      seed.acceptedOutgoingUpdateIds,
      seedHeads.byUpdateId,
    );
    return {
      leaves: seedHeads.leaves,
      seed: acceptedOutgoingContentHeads
        ? { ...seed, acceptedOutgoingContentHeads }
        : seed,
    };
  } catch (error) {
    if (options?.postCommit) {
      throw wrapPostCommitProofError(error);
    }
    throw error;
  }
}

export async function enrichDocumentCreateWithContentHeads(
  runtime: ApiServiceRuntime,
  response: DocumentCreateResponse,
): Promise<{
  readonly leaves: readonly DocumentContentHeadLeaf[];
  readonly response: DocumentCreateResponse;
}> {
  if (!response.initialSync) {
    return { leaves: [], response };
  }
  const enriched = await enrichDocumentSeedWithContentHeads(
    runtime,
    response.initialSync,
    { postCommit: true },
  );
  return {
    leaves: enriched.leaves,
    response: { ...response, initialSync: enriched.seed },
  };
}

export async function enrichDocumentSyncWithContentHeads(
  runtime: ApiServiceRuntime,
  response: DocumentSyncResponse,
  postCommit = false,
): Promise<{
  readonly leaves: readonly DocumentContentHeadLeaf[];
  readonly response: DocumentSyncResponse;
}> {
  const activeLogId = resolveRuntimeActiveTransparencyLogId(runtime);
  if (activeLogId === null) {
    return { leaves: [], response };
  }
  try {
    const contentHeads = await loadContentHeadsByUpdateIds(
      runtime.db,
      activeLogId,
      [
        ...response.acceptedOutgoingUpdateIds,
        ...response.updates.map((update) => update.id),
      ],
    );
    const acceptedOutgoingContentHeads = buildAcceptedOutgoingContentHeads(
      response.acceptedOutgoingUpdateIds,
      contentHeads.byUpdateId,
    );
    return {
      leaves: contentHeads.leaves,
      response: {
        ...response,
        ...(acceptedOutgoingContentHeads
          ? { acceptedOutgoingContentHeads }
          : {}),
        updates: attachContentHeadsToUpdates(
          response.updates,
          contentHeads.byUpdateId,
        ),
      },
    };
  } catch (error) {
    if (postCommit) {
      throw wrapPostCommitProofError(error);
    }
    throw error;
  }
}

export async function resolveCommittedContentHeadHashes(
  runtime: ApiServiceRuntime,
  activeLogId: string,
  leaves: readonly DocumentContentHeadLeaf[],
): Promise<ReadonlySet<string>> {
  if (leaves.length === 0) {
    return new Set<string>();
  }
  const prepared = await Promise.all(
    leaves.map(async (leaf) => ({
      headerHash: leaf.writeHeaderHash,
      leafHash: (await prepareCanonicalTransparencyLeaf(leaf)).leafHash,
    })),
  );
  const committed = await resolveCommittedLeafHashesOrThrow(
    runtime,
    activeLogId,
    prepared.map((entry) => entry.leafHash),
  );
  return new Set(
    prepared
      .filter((entry) => committed.has(entry.leafHash))
      .map((entry) => entry.headerHash),
  );
}

export function collectKeptContentHeadLeaves(
  results: readonly DocumentPullBatchResultItem[],
  contentHeadsByUpdateId: ReadonlyMap<string, DocumentContentHeadLeaf>,
): DocumentContentHeadLeaf[] {
  const seen = new Set<string>();
  const leaves: DocumentContentHeadLeaf[] = [];
  for (const item of results) {
    if (!("sync" in item)) continue;
    for (const update of item.sync.updates) {
      const leaf = contentHeadsByUpdateId.get(update.id);
      if (leaf && !seen.has(leaf.writeHeaderHash)) {
        seen.add(leaf.writeHeaderHash);
        leaves.push(leaf);
      }
    }
  }
  return leaves;
}

export function enrichPullBatchResults(
  currentResults: readonly DocumentPullBatchResultItem[],
  byUpdateId: ReadonlyMap<string, DocumentContentHeadLeaf>,
): DocumentPullBatchResultItem[] {
  return currentResults.map((item) => {
    if (!("sync" in item) || byUpdateId.size === 0) {
      return item;
    }
    return {
      ...item,
      sync: {
        ...item.sync,
        updates: attachContentHeadsToUpdates(item.sync.updates, byUpdateId),
      },
    };
  });
}
