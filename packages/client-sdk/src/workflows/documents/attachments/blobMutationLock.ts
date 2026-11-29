import {
  type ExecSql,
  sqlConnectionIdentity,
} from "../../../data/sqlite/sqlExec";

const BLOB_MUTATION_WEB_LOCK_PREFIX = "tearleads-blob-mutation:";

interface NavigatorWebLocks {
  request<T>(name: string, callback: () => Promise<T> | T): Promise<T>;
}

const mutationQueuesByConnection = new WeakMap<
  object,
  Map<string, Promise<void>>
>();

function getOrCreateBlobMutationQueues(
  execSql: ExecSql,
): Map<string, Promise<void>> {
  const connection = sqlConnectionIdentity(execSql);
  const existing = mutationQueuesByConnection.get(connection);
  if (existing) return existing;
  const created = new Map<string, Promise<void>>();
  mutationQueuesByConnection.set(connection, created);
  return created;
}

function isNavigatorWebLocks(value: unknown): value is NavigatorWebLocks {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "request") === "function"
  );
}

function readNavigatorWebLocks(): NavigatorWebLocks | null {
  const navigatorValue = Reflect.get(globalThis, "navigator");
  if (typeof navigatorValue !== "object" || navigatorValue === null) {
    return null;
  }
  const locks = Reflect.get(navigatorValue, "locks");
  return isNavigatorWebLocks(locks) ? locks : null;
}

async function runWithCrossTabBlobLock<T>(
  storageKey: string,
  operation: () => Promise<T> | T,
): Promise<T> {
  const locks = readNavigatorWebLocks();
  if (!locks) return operation();
  return await locks.request(
    `${BLOB_MUTATION_WEB_LOCK_PREFIX}${storageKey}`,
    operation,
  );
}

/**
 * Serialize byte-store mutations that address the same document blob key within
 * a database connection and across browser tabs sharing OPFS via Web Locks.
 *
 * Lock order is blob key, then the connection-wide SQL mutation lock. Callers
 * must not acquire this lock from inside `runSerializedSqlMutation`.
 */
export async function runSerializedDocumentBlobMutation<T>(
  execSql: ExecSql,
  storageKey: string,
  operation: () => Promise<T> | T,
): Promise<T> {
  const queues = getOrCreateBlobMutationQueues(execSql);
  const previous = queues.get(storageKey) ?? Promise.resolve();
  let releaseCurrent: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const waitForPrevious = previous.catch(() => undefined);
  const queuedCurrent = waitForPrevious.then(() => current);
  queues.set(storageKey, queuedCurrent);
  await waitForPrevious;

  try {
    return await runWithCrossTabBlobLock(storageKey, operation);
  } finally {
    releaseCurrent();
    if (queues.get(storageKey) === queuedCurrent) {
      queues.delete(storageKey);
    }
  }
}
