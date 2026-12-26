/**
 * Connection-scoped, write-epoch-guarded read cache for cross-tab-safe
 * immutable/content-addressed client SQLite tables (plus epoch tracking for
 * warm prefix hints). Pure leaf module (no imports from sqlExec or runtime) so
 * dependency direction stays acyclic.
 *
 * Security & cross-tab invariant:
 * Only tables whose positive rows are cryptographically content-addressed or
 * immutable once committed (`principal_history_entries`,
 * `principal_history_nodes`, `organization_founders`) are cached across
 * statements. Mutable security anchors (`trusted_user_identity_pins` whose
 * `observed` rows can be superseded or evicted, `organization_observed_identity_pins`,
 * `principal_policy_checkpoints`, `access_manifest_checkpoints`,
 * `document_discovery_sequence`) and mutable recovery tables are NOT cached so
 * multi-tab / multi-connection writers can never leave stale pins or fences.
 */

import {
  classifySqlTransactionStatement,
  isCreateTriggerStatement,
  isReadOnlyPragma,
  leadingSqlKeyword,
  type SqlTxBoundary,
  splitSqlStatements,
} from "./sqlStatementScan";

export type CachedSqlTable =
  | "principal_history_entries"
  | "principal_history_nodes"
  | "organization_founders"
  | "principal_history_prefixes";

const TRACKED_TABLES: readonly CachedSqlTable[] = [
  "principal_history_entries",
  "principal_history_nodes",
  "organization_founders",
  "principal_history_prefixes",
];

const DEFAULT_MAX_ENTRIES = 512;

type RawTxFrame =
  | { readonly kind: "begin" }
  | { readonly kind: "savepoint"; readonly name: string };

const epochsByConnection = new WeakMap<object, Map<CachedSqlTable, number>>();
const rawTxStackByConnection = new WeakMap<object, RawTxFrame[]>();
const inFlightTxOpsByConnection = new WeakMap<object, number>();
const connectionHasTrigger = new WeakSet<object>();

function epochsFor(connection: object): Map<CachedSqlTable, number> {
  let epochs = epochsByConnection.get(connection);
  if (!epochs) {
    epochs = new Map();
    epochsByConnection.set(connection, epochs);
  }
  return epochs;
}

function bumpTable(
  epochs: Map<CachedSqlTable, number>,
  table: CachedSqlTable,
): void {
  epochs.set(table, (epochs.get(table) ?? 0) + 1);
}

function bumpAllTables(epochs: Map<CachedSqlTable, number>): void {
  for (const table of TRACKED_TABLES) bumpTable(epochs, table);
}

const PURE_READ_KEYWORDS = new Set([
  "SELECT",
  "EXPLAIN",
  "BEGIN",
  "COMMIT",
  "END",
  "SAVEPOINT",
  "RELEASE",
]);

const GLOBAL_INVALIDATION_KEYWORDS = new Set([
  "ROLLBACK",
  "DROP",
  "ALTER",
  "CREATE",
  "ATTACH",
  "DETACH",
  "VACUUM",
]);

const WRITE_DML_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "WITH",
]);

const WRITE_DML_PATTERN = /\b(?:insert|update|delete|replace)\b/i;

function recordSingleStatementMutation(
  connection: object,
  statement: string,
): void {
  if (isCreateTriggerStatement(statement)) {
    connectionHasTrigger.add(connection);
    const epochs = epochsByConnection.get(connection);
    if (epochs) bumpAllTables(epochs);
    return;
  }
  const keyword = leadingSqlKeyword(statement);
  if (PURE_READ_KEYWORDS.has(keyword)) return;
  if (keyword === "PRAGMA" && isReadOnlyPragma(statement)) return;
  const epochs = epochsByConnection.get(connection);
  if (!epochs) return;
  if (
    GLOBAL_INVALIDATION_KEYWORDS.has(keyword) ||
    keyword === "PRAGMA" ||
    !WRITE_DML_KEYWORDS.has(keyword)
  ) {
    bumpAllTables(epochs);
    return;
  }
  if (keyword === "WITH" && !WRITE_DML_PATTERN.test(statement)) return;
  if (connectionHasTrigger.has(connection)) {
    bumpAllTables(epochs);
    return;
  }
  const lower = statement.toLowerCase();
  for (const table of TRACKED_TABLES) {
    if (lower.includes(table)) bumpTable(epochs, table);
  }
}

function findLastSavepointIndex(
  stack: readonly RawTxFrame[],
  name: string,
): number {
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const frame = stack[index];
    if (frame?.kind === "savepoint" && frame.name === name) return index;
  }
  return -1;
}

function applyRawTxBoundary(connection: object, boundary: SqlTxBoundary): void {
  const stack = rawTxStackByConnection.get(connection) ?? [];
  if (boundary.kind === "begin") {
    stack.push({ kind: "begin" });
    rawTxStackByConnection.set(connection, stack);
    return;
  }
  if (boundary.kind === "savepoint") {
    stack.push({ kind: "savepoint", name: boundary.name });
    rawTxStackByConnection.set(connection, stack);
    return;
  }
  if (boundary.kind === "commit" || boundary.kind === "rollback") {
    rawTxStackByConnection.delete(connection);
    return;
  }
  const index = findLastSavepointIndex(stack, boundary.name);
  if (index === -1) return;
  stack.length = boundary.kind === "release" ? index : index + 1;
  if (stack.length === 0) rawTxStackByConnection.delete(connection);
}

export interface SqlExecutionTracking {
  readonly boundaries: readonly SqlTxBoundary[];
  readonly statements: readonly string[];
}

export function beginSqlExecutionTracking(
  connection: object,
  sql: string,
): SqlExecutionTracking {
  const statements = splitSqlStatements(sql);
  const boundaries: SqlTxBoundary[] = [];
  for (const statement of statements) {
    recordSingleStatementMutation(connection, statement);
    const boundary = classifySqlTransactionStatement(statement);
    if (boundary) boundaries.push(boundary);
  }
  if (boundaries.length > 0) {
    inFlightTxOpsByConnection.set(
      connection,
      (inFlightTxOpsByConnection.get(connection) ?? 0) + 1,
    );
  }
  return { boundaries, statements };
}

export function finishSqlExecutionTracking(
  connection: object,
  tracking: SqlExecutionTracking,
  succeeded: boolean,
): void {
  if (tracking.boundaries.length > 0) {
    const remaining = (inFlightTxOpsByConnection.get(connection) ?? 1) - 1;
    if (remaining > 0) inFlightTxOpsByConnection.set(connection, remaining);
    else inFlightTxOpsByConnection.delete(connection);
    if (succeeded) {
      for (const boundary of tracking.boundaries) {
        applyRawTxBoundary(connection, boundary);
      }
    } else if (tracking.boundaries.some((b) => b.kind === "rollback")) {
      rawTxStackByConnection.delete(connection);
    }
  }
  for (const statement of tracking.statements) {
    recordSingleStatementMutation(connection, statement);
  }
}

export function hasOpenRawSqlTransaction(connection: object): boolean {
  return (
    (inFlightTxOpsByConnection.get(connection) ?? 0) > 0 ||
    (rawTxStackByConnection.get(connection)?.length ?? 0) > 0
  );
}

export function invalidateAllSqlTableReadCaches(connection: object): void {
  const epochs = epochsByConnection.get(connection);
  if (!epochs) return;
  bumpAllTables(epochs);
}

export function readSqlTableEpoch(
  connection: object,
  table: CachedSqlTable,
): number {
  return epochsFor(connection).get(table) ?? 0;
}

export type CachedTableLookup<V> =
  | { readonly hit: true; readonly value: V }
  | { readonly hit: false; readonly epoch: number | null };

export interface SqlTableReadCache<V> {
  epoch(connection: object, inTransaction: boolean): number | null;
  get(
    connection: object,
    key: string,
    inTransaction: boolean,
  ): CachedTableLookup<V>;
  set(
    connection: object,
    epoch: number | null,
    key: string,
    value: V,
    inTransaction: boolean,
  ): void;
}

function putLruEntry<V>(
  entries: Map<string, { readonly value: V }>,
  key: string,
  value: V,
  maxEntries: number,
): void {
  if (entries.has(key)) {
    entries.delete(key);
  } else if (entries.size >= maxEntries) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey !== undefined) entries.delete(oldestKey);
  }
  entries.set(key, { value });
}

/** Creates one strongly-typed, bounded LRU read cache for `table`. */
export function createSqlTableReadCache<V>(
  table: CachedSqlTable,
  maxEntries = DEFAULT_MAX_ENTRIES,
): SqlTableReadCache<V> {
  const buckets = new WeakMap<
    object,
    { epoch: number; readonly entries: Map<string, { readonly value: V }> }
  >();

  return {
    epoch(connection, inTransaction) {
      if (inTransaction) return null;
      return epochsFor(connection).get(table) ?? 0;
    },
    get(connection, key, inTransaction) {
      if (inTransaction) return { hit: false, epoch: null };
      const epoch = epochsFor(connection).get(table) ?? 0;
      const bucket = buckets.get(connection);
      if (!bucket || bucket.epoch !== epoch) return { hit: false, epoch };
      const entry = bucket.entries.get(key);
      if (!entry) return { hit: false, epoch };
      bucket.entries.delete(key);
      bucket.entries.set(key, entry);
      return { hit: true, value: entry.value };
    },
    set(connection, epoch, key, value, inTransaction) {
      if (epoch === null || inTransaction) return;
      if ((epochsFor(connection).get(table) ?? 0) !== epoch) return;
      let bucket = buckets.get(connection);
      if (!bucket || bucket.epoch !== epoch) {
        bucket = { epoch, entries: new Map() };
        buckets.set(connection, bucket);
      }
      putLruEntry(bucket.entries, key, value, maxEntries);
    },
  };
}
