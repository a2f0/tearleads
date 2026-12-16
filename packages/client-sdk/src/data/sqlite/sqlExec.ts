import {
  readUserTimingClock,
  recordUserTimingEntry,
} from "../shared/userTiming";
import {
  hasClientSqlMutationObservers,
  hasClientSqlStatementObservers,
  notifyClientSqlMutation,
  notifyClientSqlStatement,
} from "./observer/sqlObserver";
import {
  beginSqlExecutionTracking,
  finishSqlExecutionTracking,
  hasOpenRawSqlTransaction,
  invalidateAllSqlTableReadCaches,
} from "./readCache/sqlTableReadCache";
import { registerSchemaMemoConnection } from "./schemaMemo/schemaMemoReset";

export type SqlRowValue = string | number | null;
export type SqlRow = Record<string, SqlRowValue>;
export type SqlArrayRow = SqlRowValue[];
export type SqlBind = Record<string, SqlRowValue> | ReadonlyArray<SqlRowValue>;
export type SqlRowMode = "object" | "array";

export interface ExecSql {
  (
    sql: string,
    bind?: SqlBind,
    options?: { rowMode?: "object" },
  ): Promise<SqlRow[]>;
  (
    sql: string,
    bind: SqlBind | undefined,
    options: { rowMode: "array" },
  ): Promise<SqlArrayRow[]>;
  (
    sql: string,
    bind?: SqlBind,
    options?: { rowMode?: SqlRowMode },
  ): Promise<Array<SqlRow | SqlArrayRow>>;
}

export interface ExecSqlClientLike {
  exec(options: {
    sql: string;
    bind?: SqlBind;
    rowMode?: SqlRowMode;
  }): Promise<{ rows: Array<SqlRow | SqlArrayRow> }>;
}

export const unavailableExecSql: ExecSql = async () => {
  throw new Error("Database client is unavailable.");
};

// Tracks the active serialized mutation chain for each canonical SQL executor
// so callers sharing one connection cannot interleave transactional statements.
const sqlMutationQueue = new WeakMap<ExecSql, Promise<void>>();

// Marks executors that already run inside the shared mutation lock so nested
// callers can reuse the current lock instead of queueing a second time.
const serializedSqlExecs = new WeakSet<ExecSql>();

// Reuses one ExecSql adapter per client so all wrappers around the same
// connection share the same serialized mutation queue.
const clientExecSqls = new WeakMap<ExecSqlClientLike, ExecSql>();

// Maps each locked executor back to the canonical executor whose lock it runs
// under, so per-connection caches key on one stable identity no matter which
// wrapper a caller holds.
const serializedSqlExecCanonicals = new WeakMap<ExecSql, ExecSql>();

function resolveCanonicalExecSql(execSql: ExecSql): ExecSql {
  return serializedSqlExecCanonicals.get(execSql) ?? execSql;
}

// A sign-in may retire while a transaction waits on the connection. Its
// executor remains a distinct owner for session caches, but uses the same
// physical writer queue and schema memo as every sign-in on that database.
const scopedExecutors = new WeakMap<
  ExecSql,
  { connection: ExecSql; assertCurrent: () => void }
>();

export function createScopedExecSql(
  execSql: ExecSql,
  assertCurrent: () => void,
): ExecSql {
  // A new sign-in can immediately read from the same physical connection.
  // Wait for any previous owner to commit or roll back first.
  let previous = sqlMutationQueue.get(execSql);
  const scoped = defineExecSql(async (sql, bind, options) => {
    if (previous) {
      await previous;
      previous = undefined;
    }
    assertCurrent();
    const rows = await execSql(sql, bind, options);
    // Preserve the acknowledgement for an accepted transaction boundary. Its
    // caller must know it opened a transaction in order to roll it back.
    if (!/^\s*(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql))
      assertCurrent();
    return rows;
  });
  scopedExecutors.set(scoped, { connection: execSql, assertCurrent });
  return scoped;
}

function connectionOf(execSql: ExecSql): ExecSql {
  const canonical = resolveCanonicalExecSql(execSql);
  return scopedExecutors.get(canonical)?.connection ?? canonical;
}

/** Whether this physical SQLite connection currently has an open transaction. */
function isInOpenSqlTransaction(execSql: ExecSql): boolean {
  return hasOpenRawSqlTransaction(connectionOf(execSql));
}

function resetSingleConnectionSchemaMemo(connection: object): void {
  invalidateAllSqlTableReadCaches(connection);
}

function defineExecSql(
  run: (
    sql: string,
    bind?: SqlBind,
    options?: { rowMode?: SqlRowMode },
  ) => Promise<Array<SqlRow | SqlArrayRow>>,
): ExecSql {
  function execSql(
    sql: string,
    bind?: SqlBind,
    options?: { rowMode?: "object" },
  ): Promise<SqlRow[]>;
  function execSql(
    sql: string,
    bind: SqlBind | undefined,
    options: { rowMode: "array" },
  ): Promise<SqlArrayRow[]>;
  function execSql(
    sql: string,
    bind?: SqlBind,
    options?: { rowMode?: SqlRowMode },
  ): Promise<Array<SqlRow | SqlArrayRow>>;
  async function execSql(
    sql: string,
    bind?: SqlBind,
    options?: { rowMode?: SqlRowMode },
  ): Promise<Array<SqlRow | SqlArrayRow>> {
    return run(sql, bind, options);
  }

  return execSql;
}

// Tracks active serialized mutation statement counts per connection for observers.
const activeMutationStats = new WeakMap<ExecSql, { statements: number }>();

function countBindValues(bind: SqlBind | undefined): number {
  if (bind === undefined) return 0;
  return Array.isArray(bind) ? bind.length : Object.keys(bind).length;
}

async function executeObservedClientSql(
  client: ExecSqlClientLike,
  sql: string,
  bind: SqlBind | undefined,
  options: { rowMode?: SqlRowMode } | undefined,
  inMutationLock: boolean,
): Promise<Array<SqlRow | SqlArrayRow>> {
  const startedAt = readUserTimingClock();
  let failed = true;
  let rowCount = 0;
  try {
    const result = await client.exec({
      sql,
      ...(bind !== undefined ? { bind } : {}),
      ...(options?.rowMode ? { rowMode: options.rowMode } : {}),
    });
    failed = false;
    rowCount = result.rows.length;
    return result.rows;
  } finally {
    notifyClientSqlStatement({
      sql,
      bindCount: countBindValues(bind),
      durationMs: Math.max(0, readUserTimingClock() - startedAt),
      rowCount,
      inMutationLock,
      failed,
    });
  }
}

async function executeClientSql(
  client: ExecSqlClientLike,
  sql: string,
  bind: SqlBind | undefined,
  options: { rowMode?: SqlRowMode } | undefined,
  inMutationLock: boolean,
): Promise<Array<SqlRow | SqlArrayRow>> {
  if (hasClientSqlStatementObservers()) {
    return executeObservedClientSql(client, sql, bind, options, inMutationLock);
  }
  const result = await client.exec({
    sql,
    ...(bind !== undefined ? { bind } : {}),
    ...(options?.rowMode ? { rowMode: options.rowMode } : {}),
  });
  return result.rows;
}

export function createExecSql(client: ExecSqlClientLike): ExecSql {
  const existingExecSql = clientExecSqls.get(client);
  if (existingExecSql) {
    return existingExecSql;
  }

  const execSql = defineExecSql(async (sql, bind, options) => {
    const activeMutation = activeMutationStats.get(execSql);
    if (activeMutation) activeMutation.statements += 1;
    const wasInTransaction = isInOpenSqlTransaction(execSql);
    const tracking = beginSqlExecutionTracking(execSql, sql);
    let succeeded = false;
    try {
      const rows = await executeClientSql(
        client,
        sql,
        bind,
        options,
        activeMutation !== undefined,
      );
      succeeded = true;
      return rows;
    } finally {
      finishSqlExecutionTracking(execSql, tracking, succeeded);
      if (!succeeded && (wasInTransaction || tracking.boundaries.length > 0)) {
        invalidateAllSqlTableReadCaches(execSql);
      }
    }
  });

  registerSchemaMemoConnection(execSql, resetSingleConnectionSchemaMemo);
  clientExecSqls.set(client, execSql);
  return execSql;
}

function isSerializedSqlExec(execSql: ExecSql): boolean {
  return serializedSqlExecs.has(execSql);
}

function createSerializedSqlExec(execSql: ExecSql): ExecSql {
  if (isSerializedSqlExec(execSql)) {
    return execSql;
  }

  const scope = scopedExecutors.get(execSql);
  const serializedExecSql = defineExecSql((sql, bind, options) => {
    if (!isSerializedSqlExec(serializedExecSql))
      throw new Error("SQLite mutation lock has been released");
    // Drizzle rolls back the outer transaction on its locked handle.
    if (scope && sql.trim().toUpperCase() === "ROLLBACK")
      return scope.connection(sql, bind, options);
    return execSql(sql, bind, options);
  });
  serializedSqlExecs.add(serializedExecSql);
  serializedSqlExecCanonicals.set(
    serializedExecSql,
    resolveCanonicalExecSql(execSql),
  );
  return serializedExecSql;
}

// SQLite transactions are scoped to the shared connection, so we must hold a
// connection-level lock across multi-statement mutations to prevent interleaving.
// Nested callers must keep passing the provided locked executor. Re-entering
// with the original canonical executor will wait on the current mutation and
// deadlock.
// Each outermost mutation is drawn on DevTools tracks: time spent queued
// behind another mutation, then time holding the lock.
export async function runSerializedSqlMutation<T>(
  execSql: ExecSql,
  operation: (execSql: ExecSql) => Promise<T> | T,
): Promise<T> {
  if (isSerializedSqlExec(execSql)) {
    return operation(execSql);
  }

  const queuedAtMs = readUserTimingClock();
  const connection = connectionOf(execSql);
  const previous = sqlMutationQueue.get(connection);
  let releaseCurrent = () => {};
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const waitForPrevious = (previous ?? Promise.resolve()).catch(
    () => undefined,
  );
  const queuedCurrent = waitForPrevious.then(() => current);

  sqlMutationQueue.set(connection, queuedCurrent);
  await waitForPrevious;
  const acquiredAtMs = readUserTimingClock();
  if (previous) {
    recordUserTimingEntry({
      endMs: acquiredAtMs,
      name: "SQLite mutation wait",
      startMs: queuedAtMs,
      track: "SQLite mutation queue",
    });
  }

  const locked = createSerializedSqlExec(execSql);
  const mutationStats =
    hasClientSqlMutationObservers() || hasClientSqlStatementObservers()
      ? { statements: 0 }
      : undefined;
  if (mutationStats) activeMutationStats.set(connection, mutationStats);
  let failed = true;
  try {
    scopedExecutors.get(execSql)?.assertCurrent();
    const result = await operation(locked);
    failed = false;
    return result;
  } finally {
    if (mutationStats) activeMutationStats.delete(connection);
    serializedSqlExecs.delete(locked);
    const releasedAtMs = readUserTimingClock();
    releaseCurrent();
    if (sqlMutationQueue.get(connection) === queuedCurrent) {
      sqlMutationQueue.delete(connection);
    }
    if (mutationStats && hasClientSqlMutationObservers()) {
      notifyClientSqlMutation({
        waitMs: Math.max(0, acquiredAtMs - queuedAtMs),
        holdMs: Math.max(0, releasedAtMs - acquiredAtMs),
        statements: mutationStats.statements,
        failed,
      });
    }
    recordUserTimingEntry({
      endMs: releasedAtMs,
      failed,
      name: "SQLite mutation",
      startMs: acquiredAtMs,
      track: "SQLite mutations",
    });
  }
}
