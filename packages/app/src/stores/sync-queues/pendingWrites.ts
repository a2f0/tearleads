import type { PendingWriteQueueItem } from "@tearleads/client-sdk";

/**
 * Every queued write the items hold, across their operations. Above zero, some
 * local data is not synced yet. Errored and blocked operations count too, so a
 * stuck write is never hidden.
 */
export function countPendingWrites(
  items: ReadonlyArray<PendingWriteQueueItem>,
): number {
  return items
    .flatMap((item) => item.operations)
    .reduce((total, operation) => total + operation.count, 0);
}
