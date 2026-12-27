import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  attachmentBindings,
  blobs,
  containers,
  documents,
} from "@tearleads/api-shared/schema";
import { and, eq, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { uniqueSortedStrings } from "../../utils/array";
import { isSerializationFailure } from "../../utils/databaseErrors";
import { resolveMissingContainerAncestorPaths } from "../containers/containerAncestorPaths";

const MISSING_BLOB_RENOTIFY_INTERVAL_MS = 5_000;
const MAX_SERIALIZATION_RETRIES = 3;

async function withSerializationRetry<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (
        attempt >= MAX_SERIALIZATION_RETRIES ||
        !isSerializationFailure(error)
      ) {
        throw error;
      }
    }
  }
}

export interface MissingBlobRepairNotification {
  readonly containerIds: readonly string[];
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly documentId: string;
}

async function loadDocumentContainers(
  tx: DatabaseTransaction,
  documentIds: readonly string[],
) {
  const linkRows = await tx
    .select({
      containerId: accessManifestDocumentLinkProjection.containerId,
      documentId: accessManifestDocumentLinkProjection.documentId,
    })
    .from(accessManifestDocumentLinkProjection)
    .innerJoin(
      accessManifestHeads,
      and(
        eq(accessManifestHeads.objectKind, "document"),
        eq(
          accessManifestHeads.objectId,
          accessManifestDocumentLinkProjection.documentId,
        ),
        eq(
          accessManifestHeads.manifestHash,
          accessManifestDocumentLinkProjection.manifestHash,
        ),
      ),
    )
    .where(
      inArray(accessManifestDocumentLinkProjection.documentId, documentIds),
    );
  const containersByDocumentId = new Map<string, string[]>();
  const allContainerIds = new Set<string>();
  for (const { containerId, documentId } of linkRows) {
    const list = containersByDocumentId.get(documentId);
    if (list) list.push(containerId);
    else containersByDocumentId.set(documentId, [containerId]);
    allContainerIds.add(containerId);
  }
  return {
    allContainerIds: uniqueSortedStrings([...allContainerIds]),
    containersByDocumentId,
  };
}

async function touchAndBuildNotifications(
  tx: DatabaseTransaction,
  documentIds: readonly string[],
  now: Date,
): Promise<readonly MissingBlobRepairNotification[]> {
  const { allContainerIds, containersByDocumentId } =
    await loadDocumentContainers(tx, documentIds);
  if (allContainerIds.length === 0) {
    return [];
  }
  const ancestorPaths = await resolveMissingContainerAncestorPaths({
    containerIds: allContainerIds,
    executor: tx,
  });
  const notifications: MissingBlobRepairNotification[] = [];
  const touchedDocumentIds: string[] = [];
  for (const documentId of uniqueSortedStrings(documentIds)) {
    const linkedContainerIds = uniqueSortedStrings(
      containersByDocumentId.get(documentId) ?? [],
    );
    if (linkedContainerIds.length === 0) continue;
    touchedDocumentIds.push(documentId);
    const containerPaths: Record<string, readonly string[]> = {};
    for (const containerId of linkedContainerIds) {
      const path = ancestorPaths[containerId];
      if (path) containerPaths[containerId] = path;
    }
    notifications.push({
      containerIds: linkedContainerIds,
      containerPaths,
      documentId,
    });
  }
  // Touch all documents in sorted order first, then all containers in sorted
  // order, so blobs shared across documents never acquire `doc -> ctr -> doc`
  // locks in an order that can deadlock with concurrent document writes.
  for (const documentId of touchedDocumentIds) {
    await tx
      .update(documents)
      .set({ updatedAt: now })
      .where(eq(documents.id, documentId));
  }
  for (const containerId of allContainerIds) {
    await tx
      .update(containers)
      .set({ updatedAt: now })
      .where(eq(containers.id, containerId));
  }
  return notifications;
}

/**
 * Records that a committed blob's object-store bytes were verified absent and
 * touches every actively bound document (plus its linked containers) so both
 * online holders (via realtime wakeup) and offline/reconnecting holders (via
 * incremental container document listings) discover the repair need.
 *
 * Throttles re-notification to at most once per `renotifyAfterMs` per blob so
 * repeated 409/report calls cannot storm writes or realtime fan-out.
 */
export async function runMarkBlobBytesMissingWorkflow(
  db: ApiDatabase,
  blobId: string,
  options: { readonly renotifyAfterMs?: number } = {},
): Promise<readonly MissingBlobRepairNotification[]> {
  const now = new Date();
  const cutoff = new Date(
    now.getTime() -
      (options.renotifyAfterMs ?? MISSING_BLOB_RENOTIFY_INTERVAL_MS),
  );

  // Commit the single-row `blobs` mark before touching documents/containers so
  // this workflow never holds a `blobs` row lock while acquiring `documents`
  // and `containers` locks (preventing deadlocks with binds/detaches carrying
  // `containerRekeys` and link rewraps that lock containers before blobs).
  const documentIds = await withSerializationRetry(() =>
    db.transaction(async (tx) => {
      const activeBindings = await tx
        .select({ documentId: attachmentBindings.documentId })
        .from(attachmentBindings)
        .where(
          and(
            eq(attachmentBindings.blobId, blobId),
            isNull(attachmentBindings.detachedAt),
          ),
        );
      const ids = uniqueSortedStrings(
        activeBindings.map((row) => row.documentId),
      );
      if (ids.length === 0) {
        return null;
      }

      const [marked] = await tx
        .update(blobs)
        .set({ bytesMissingAt: now })
        .where(
          and(
            eq(blobs.id, blobId),
            or(isNull(blobs.bytesMissingAt), lt(blobs.bytesMissingAt, cutoff)),
          ),
        )
        .returning({ id: blobs.id });
      return marked ? ids : null;
    }),
  );
  if (!documentIds) {
    return [];
  }

  return withSerializationRetry(() =>
    db.transaction((tx) => touchAndBuildNotifications(tx, documentIds, now)),
  );
}

/**
 * Clears `bytesMissingAt` once object-store bytes for `blobId` are observed
 * present again.
 */
export async function runClearBlobBytesMissingWorkflow(
  db: ApiDatabase,
  blobId: string,
): Promise<void> {
  await db
    .update(blobs)
    .set({ bytesMissingAt: null })
    .where(and(eq(blobs.id, blobId), isNotNull(blobs.bytesMissingAt)));
}
