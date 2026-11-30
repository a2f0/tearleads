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
import {
  broadcastSchemaMemoReset,
  registerSchemaMemoConnection,
} from "./schemaMemo/schemaMemoReset";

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

export function resolveCanonicalExecSql(execSql: ExecSql): ExecSql {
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

/** Identity only: coordination spanning sign-ins must share one physical lock. */
export function sqlConnectionIdentity(execSql: ExecSql): object {
  return connectionOf(execSql);
}

// Completed once-per-connection keys (schema ensures).
// Only COMPLETED runs are recorded — never in-flight promises — so two lock
// contexts racing the same key both run the (idempotent) work instead of one
// awaiting a promise that can only settle after the lock the other context is
// already holding.
const completedConnectionOnceKeys = new WeakMap<object, Set<string>>();

// Keys first completed inside each open transaction scope on a connection,
// innermost scope last. A rolled-back scope undid that schema work, so it
// forgets exactly its own keys; a committed savepoint hands its keys to the
// enclosing scope, whose rollback would undo them too.
const transactionSchemaMemoScopes = new WeakMap<ExecSql, Set<string>[]>();

export function hasCompletedConnectionOnce(
  execSql: ExecSql,
  key: string,
): boolean {
  return (
    completedConnectionOnceKeys.get(connectionOf(execSql))?.has(key) ?? false
  );
}

export function markCompletedConnectionOnce(
  execSql: ExecSql,
  key: string,
): void {
  const canonical = connectionOf(execSql);
  registerSchemaMemoConnection(canonical, resetSingleConnectionSchemaMemo);
  const keys = completedConnectionOnceKeys.get(canonical) ?? new Set<string>();
  if (keys.has(key)) return;
  keys.add(key);
  completedConnectionOnceKeys.set(canonical, keys);
  transactionSchemaMemoScopes.get(canonical)?.at(-1)?.add(key);
}

/**
 * Start recording the once-per-connection keys completed inside a transaction
 * scope (a transaction or one of its savepoints). Every open must be paired
 * with exactly one `closeTransactionSchemaMemoScope`.
 */
export function openTransactionSchemaMemoScope(execSql: ExecSql): void {
  const canonical = connectionOf(execSql);
  const scopes = transactionSchemaMemoScopes.get(canonical) ?? [];
  scopes.push(new Set<string>());
  transactionSchemaMemoScopes.set(canonical, scopes);
}

/**
 * Close the innermost transaction scope. A rollback forgets only the keys
 * completed inside it, so the next query re-ensures exactly the schema the
 * rollback undid; a commit keeps them, handing them to the enclosing scope.
 */
export function closeTransactionSchemaMemoScope(
  execSql: ExecSql,
  committed: boolean,
): void {
  const canonical = connectionOf(execSql);
  const scopes = transactionSchemaMemoScopes.get(canonical);
  const scopeKeys = scopes?.pop();
  if (!scopes || !scopeKeys) {
    throw new Error("No open transaction schema memo scope to close");
  }
  if (scopes.length === 0) transactionSchemaMemoScopes.delete(canonical);
  if (committed) {
    const parent = scopes.at(-1);
    for (const key of scopeKeys) parent?.add(key);
    return;
  }
  const completed = completedConnectionOnceKeys.get(canonical);
  for (const key of scopeKeys) completed?.delete(key);
}

// Completion is recorded as soon as `run` resolves. Inside a runtime
// transaction the key joins the open schema memo scope, so a later ROLLBACK
// forgets it; an explicit transaction outside the runtime must instead call
// `resetConnectionSchemaMemo` after rolling back.
export async function runOncePerConnection(
  execSql: ExecSql,
  key: string,
  run: () => Promise<void>,
): Promise<void> {
  if (hasCompletedConnectionOnce(execSql, key)) {
    return;
  }
  await run();
  markCompletedConnectionOnce(execSql, key);
}

// Connections created by `createExecSql`, whose statements all pass through
// `recordSqlTableMutation` and raw transaction depth tracking.
const trackedSqlConnections = new WeakSet<ExecSql>();

export function isSqlTableCacheTracked(execSql: ExecSql): boolean {
  return trackedSqlConnections.has(connectionOf(execSql));
}

/** Whether this physical SQLite connection currently has an open transaction. */
export function isInOpenSqlTransaction(execSql: ExecSql): boolean {
  const connection = connectionOf(execSql);
  return (
    (transactionSchemaMemoScopes.get(connection)?.length ?? 0) > 0 ||
    hasOpenRawSqlTransaction(connection)
  );
}

/**
 * Forget every completed once-per-connection key and SQL table read-cache
 * epoch for this connection, sibling connections in this realm, and sibling
 * tabs listening on the schema-reset channel. Required after an operation that
 * rebuilds the schema out from under the runtime (such as a local backup
 * restore) so subsequent queries re-run their schema ensures.
 */
function resetSingleConnectionSchemaMemo(connection: object): void {
  completedConnectionOnceKeys.delete(connection);
  invalidateAllSqlTableReadCaches(connection);
}

export function resetConnectionSchemaMemo(execSql: ExecSql): void {
  const connection = connectionOf(execSql);
  resetSingleConnectionSchemaMemo(connection);
  broadcastSchemaMemoReset(resetSingleConnectionSchemaMemo);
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

  trackedSqlConnections.add(execSql);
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

/** Unwind an open savepoint even after its owning sign-in expired. Only
 * release it after rollback succeeded: a standalone RELEASE would commit. */
export async function rollbackSqlSavepoint(
  locked: ExecSql,
  name:
    | "local_schema_migration"
    | "sql_table_schema_migrate"
    | `runtime_transaction_sp_${number}`,
): Promise<void> {
  if (!isSerializedSqlExec(locked))
    throw new Error("Savepoint requires the mutation lock");
  const connection = connectionOf(locked);
  await connection(`ROLLBACK TO SAVEPOINT ${name}`);
  await connection(`RELEASE SAVEPOINT ${name}`);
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
