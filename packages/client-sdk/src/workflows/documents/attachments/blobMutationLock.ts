import type { ExecSql } from "../../../data/sqlite/sqlExec";

const BLOB_MUTATION_WEB_LOCK_PREFIX = "tearleads-blob-mutation:";

/**
 * Process-wide queue per blob storage key so sibling SQLite connections in the
 * same runtime (e.g. shared-worker multi-tab harnesses) serialize blob-store
 * writes and orphan reclamation even when each connection has its own `ExecSql`
 * handle.
 */
const mutationQueuesByStorageKey = new Map<string, Promise<void>>();

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

async function runWithCrossTabBlobLock<T>(
  storageKey: string,
  operation: () => Promise<T> | T,
): Promise<T> {
  const navigatorValue = Reflect.get(globalThis, "navigator");
  if (!isObject(navigatorValue)) return operation();
  const locks = Reflect.get(navigatorValue, "locks");
  if (!isObject(locks)) return operation();
  const request = Reflect.get(locks, "request");
  if (typeof request !== "function") return operation();

  // Hold an exclusive Web Lock across browser tabs/workers sharing OPFS bytes.
  const outcome = Promise.withResolvers<T>();
  let settled = false;
  await Promise.resolve(
    Reflect.apply(request, locks, [
      `${BLOB_MUTATION_WEB_LOCK_PREFIX}${storageKey}`,
      async () => {
        const value = await operation();
        settled = true;
        outcome.resolve(value);
      },
    ]),
  );
  if (!settled) {
    throw new Error("Cross-tab blob mutation lock completed without result");
  }
  return outcome.promise;
}

/**
 * Serialize byte-store mutations that address the same document blob key across
 * both sibling SQLite connections in this runtime and other browser tabs via
 * Web Locks when available.
 *
 * Lock order is blob key, then the connection-wide SQL mutation lock. Callers
 * must not acquire this lock from inside `runSerializedSqlMutation`.
 */
export async function runSerializedDocumentBlobMutation<T>(
  _execSql: ExecSql,
  storageKey: string,
  operation: () => Promise<T> | T,
): Promise<T> {
  const previous =
    mutationQueuesByStorageKey.get(storageKey) ?? Promise.resolve();
  let releaseCurrent: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const waitForPrevious = previous.catch(() => undefined);
  const queuedCurrent = waitForPrevious.then(() => current);
  mutationQueuesByStorageKey.set(storageKey, queuedCurrent);
  await waitForPrevious;

  try {
    return await runWithCrossTabBlobLock(storageKey, operation);
  } finally {
    releaseCurrent();
    if (mutationQueuesByStorageKey.get(storageKey) === queuedCurrent) {
      mutationQueuesByStorageKey.delete(storageKey);
    }
  }
}
