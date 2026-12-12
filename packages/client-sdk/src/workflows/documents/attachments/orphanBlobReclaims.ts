import type { DocumentsPersistence } from "../../../data/persistence/documents/types";
import { errorMessage } from "../../../data/shared/errorMessage";
import {
  type ExecSql,
  resolveCanonicalExecSql,
  runOncePerConnection,
  runSerializedSqlMutation,
} from "../../../data/sqlite/sqlSchema";
import { defaultDocumentsPersistence } from "../persistence";
import type { DocumentsWorkflowRuntimeGroups } from "../runtime";
import { deleteAttachmentThumbnails } from "./attachmentThumbnails";
import { runSerializedDocumentBlobMutation } from "./blobMutationLock";
import {
  type OrphanBlobReclaimState,
  orphanBlobReclaimState,
} from "./orphanBlobReclaimState";

const ORPHAN_BLOB_RECLAIM_BATCH_SIZE = 16;
const ORPHAN_BLOB_RECLAIM_TIME_BUDGET_MS = 250;
const ORPHAN_BLOB_RECLAIM_RETRY_DELAY_MS = 30_000;
const ORPHAN_BLOB_RECLAIM_LOG_SAMPLE_SIZE = 3;
const ORPHAN_BLOB_RECLAIM_YIELD_MS = 16;

type DocumentOrphanBlobReclaimRuntime = Pick<
  DocumentsWorkflowRuntimeGroups,
  "infra" | "util"
>;

function clearExpiredDeferredStorageKeys(
  deferredStorageKeys: Map<string, number>,
  now: number,
): void {
  for (const [storageKey, retryAt] of deferredStorageKeys) {
    if (retryAt <= now) deferredStorageKeys.delete(storageKey);
  }
}

function waitForMaintenanceYield(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ORPHAN_BLOB_RECLAIM_YIELD_MS);
  });
}

async function sweepAgedDocumentOrphans(
  execSql: ExecSql,
  persistence: DocumentsPersistence,
  state: OrphanBlobReclaimState,
): Promise<boolean> {
  let swept = false;
  await runOncePerConnection(execSql, state.sweepKey, async () => {
    swept = true;
    while (await persistence.orphanBlobs.sweep(execSql)) {
      await waitForMaintenanceYield();
    }
  });
  return swept;
}

async function reclaimQueuedBlobs(
  runtime: DocumentOrphanBlobReclaimRuntime,
  persistence: DocumentsPersistence,
  state: OrphanBlobReclaimState,
): Promise<boolean> {
  const execSql = runtime.infra.execSql;
  await persistence.ensureSchema(execSql);

  const startedAt = Date.now();
  const { deferredStorageKeys } = state;
  const failedStorageKeys: string[] = [];
  let warmedBlobStore = false;
  let sweptAgedOrphans = false;

  while (true) {
    clearExpiredDeferredStorageKeys(deferredStorageKeys, Date.now());
    const queuedStorageKeys = await persistence.orphanBlobs.list(
      execSql,
      ORPHAN_BLOB_RECLAIM_BATCH_SIZE + deferredStorageKeys.size,
    );
    const storageKeys = queuedStorageKeys
      .filter((storageKey) => !deferredStorageKeys.has(storageKey))
      .slice(0, ORPHAN_BLOB_RECLAIM_BATCH_SIZE);
    if (storageKeys.length === 0) {
      // Explicit delete paths get priority. Once their queue is drained, sweep
      // crash residue once per connection and immediately drain what it queues.
      if (
        !sweptAgedOrphans &&
        (await sweepAgedDocumentOrphans(execSql, persistence, state))
      ) {
        sweptAgedOrphans = true;
        continue;
      }
      break;
    }

    const firstStorageKey = storageKeys[0];
    if (!warmedBlobStore && firstStorageKey) {
      // Initialize lazy keyring/OPFS-backed stores before taking any blob-key
      // lock. A failed preview is harmless: deletion can still reclaim the key.
      await runtime.infra.blobStore
        .openByteSource(firstStorageKey)
        .catch(() => undefined);
      warmedBlobStore = true;
    }

    for (const storageKey of storageKeys) {
      await runSerializedDocumentBlobMutation(execSql, storageKey, async () => {
        const shouldDelete = await runSerializedSqlMutation(
          execSql,
          async (lockedExecSql) => {
            if (
              await persistence.orphanBlobs.isReferenced(
                lockedExecSql,
                storageKey,
              )
            ) {
              await persistence.orphanBlobs.acknowledge(
                lockedExecSql,
                storageKey,
              );
              return false;
            }
            return true;
          },
        );
        if (!shouldDelete) return;
        try {
          await deleteThumbnailsBestEffort(runtime, storageKey);
          await runtime.infra.blobStore.deleteBytes(storageKey);
          await runSerializedSqlMutation(execSql, (lockedExecSql) =>
            persistence.orphanBlobs.acknowledge(lockedExecSql, storageKey),
          );
        } catch {
          failedStorageKeys.push(storageKey);
          deferredStorageKeys.set(
            storageKey,
            Date.now() + ORPHAN_BLOB_RECLAIM_RETRY_DELAY_MS,
          );
        }
      });
      if (Date.now() - startedAt >= ORPHAN_BLOB_RECLAIM_TIME_BUDGET_MS) {
        // Out of time: report what failed and let the caller run another pass.
        logDeferredReclaims(runtime, failedStorageKeys);
        return true;
      }
    }
  }

  logDeferredReclaims(runtime, failedStorageKeys);
  return false;
}

/**
 * Thumbnails are a cache, so failing to delete them never holds up reclaiming
 * the source. What is left has no source and is cleared with the cache.
 */
async function deleteThumbnailsBestEffort(
  runtime: DocumentOrphanBlobReclaimRuntime,
  storageKey: string,
): Promise<void> {
  try {
    await deleteAttachmentThumbnails({
      execSql: runtime.infra.execSql,
      storageKey,
      thumbnails: runtime.infra.thumbnails,
    });
  } catch (error) {
    runtime.util.log(
      `Thumbnails: could not delete ${storageKey}'s: ${errorMessage(error)}`,
    );
  }
}

function logDeferredReclaims(
  runtime: DocumentOrphanBlobReclaimRuntime,
  failedStorageKeys: readonly string[],
): void {
  if (failedStorageKeys.length === 0) return;
  const sample = failedStorageKeys
    .slice(0, ORPHAN_BLOB_RECLAIM_LOG_SAMPLE_SIZE)
    .join(", ");
  runtime.util.log(
    `Documents: orphan maintenance deferred ${failedStorageKeys.length} blob(s): ${sample}`,
  );
}

function runDocumentOrphanReclaims(
  runtime: DocumentOrphanBlobReclaimRuntime,
  persistence: DocumentsPersistence = defaultDocumentsPersistence,
): Promise<void> {
  if (runtime.infra.dbStatus !== "ready") {
    return Promise.resolve();
  }
  const state = orphanBlobReclaimState(
    persistence.orphanBlobs,
    resolveCanonicalExecSql(runtime.infra.execSql),
  );
  if (state.running) {
    state.rerun = true;
    return state.running;
  }

  const reclaim = (async () => {
    try {
      let hasMore: boolean;
      do {
        state.rerun = false;
        hasMore = false;
        try {
          hasMore = await reclaimQueuedBlobs(runtime, persistence, state);
        } catch (error) {
          const message = errorMessage(error);
          runtime.util.log(`Documents: orphan maintenance failed: ${message}`);
        }
        if (hasMore || state.rerun) await waitForMaintenanceYield();
      } while (hasMore || state.rerun);
    } finally {
      state.running = undefined;
      state.rerun = false;
    }
  })();
  state.running = reclaim;
  return reclaim;
}

/** Await all requested batches; maintenance failures never fail committed writes. */
export async function reclaimDocumentOrphanBlobs(
  runtime: DocumentOrphanBlobReclaimRuntime,
  persistence: DocumentsPersistence = defaultDocumentsPersistence,
): Promise<void> {
  try {
    await runDocumentOrphanReclaims(runtime, persistence);
  } catch (error) {
    runtime.util.log(
      `Documents: orphan maintenance failed: ${errorMessage(error)}`,
    );
  }
}
