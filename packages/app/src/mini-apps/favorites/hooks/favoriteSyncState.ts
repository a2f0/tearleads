import {
  createContainerDocumentObjectSyncState,
  type PendingWriteQueueItem,
} from "@tearleads/client-sdk";
import type { FavoriteDocumentRow } from "../model/favoritesItemModel";

/** The queue names a note by its local id, or only by the id that the server gave it. */
function isQueuedFor(
  row: FavoriteDocumentRow,
  item: PendingWriteQueueItem,
): boolean {
  return (
    item.objectKind === "document" &&
    (item.localId === row.localId ||
      (row.documentId !== null && item.remoteId === row.documentId))
  );
}

function withQueuedSyncState(
  row: FavoriteDocumentRow,
  items: ReadonlyArray<PendingWriteQueueItem>,
): FavoriteDocumentRow {
  const operations = items.flatMap((item) => item.operations);
  const attachments = operations.filter(({ kind }) => kind === "attachment");
  const updates = operations.filter(({ kind }) => kind === "update");
  // The note's own refusal comes before that of a folder move it only waits for.
  const leadingItem =
    items.find(
      (item) =>
        item.primaryRefusalCode !== null &&
        item.primaryRefusalCode !== "folder_move_refused",
    ) ??
    items.find((item) => item.primaryRefusalCode !== null) ??
    null;
  const refusalCode = leadingItem?.primaryRefusalCode ?? null;
  const category = leadingItem?.category ?? null;
  return {
    ...row,
    syncState: createContainerDocumentObjectSyncState({
      blocked:
        refusalCode !== null ||
        items.some(({ status }) => status !== "pending"),
      category,
      hasPendingIntent: true,
      lastError:
        operations.find(
          (item) => item.lastError !== null && item.refusalCode === refusalCode,
        )?.lastError ?? null,
      localOnly: row.documentId === null,
      pendingAttachmentBytes: attachments.reduce(
        (sum, { byteLength }) => sum + byteLength,
        0,
      ),
      pendingAttachmentCount: attachments.length,
      pendingUpdateCount: updates.reduce((sum, { count }) => sum + count, 0),
      refusalCode,
    }),
  };
}

/**
 * The notes with the state of their unsent work, as Explorer shows it. The
 * engine's `"favorites"` slice says only whether the server has a note, not
 * whether edits to it wait or were refused.
 */
export function withQueuedSyncStates(
  rows: ReadonlyMap<string, FavoriteDocumentRow>,
  queue: ReadonlyArray<PendingWriteQueueItem>,
): ReadonlyMap<string, FavoriteDocumentRow> {
  if (queue.length === 0) return rows;
  return new Map(
    Array.from(rows, ([localId, row]) => {
      const items = queue.filter((item) => isQueuedFor(row, item));
      return [
        localId,
        items.length > 0 ? withQueuedSyncState(row, items) : row,
      ];
    }),
  );
}
