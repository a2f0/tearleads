/**
 * Connection-scoped, write-epoch-guarded read cache for hot client SQLite
 * tables. Pure leaf module (no imports from sqlExec or runtime) so dependency
 * direction stays acyclic.
 *
 * Correctness invariants:
 * 1. Every mutating statement (`INSERT`/`UPDATE`/`DELETE`/`REPLACE`/DDL/
 *    `ROLLBACK`) executed on a physical connection bumps the write epoch of
 *    affected tables both before and after execution.
 * 2. Reads inside an open SQLite transaction (`inTransaction === true`) bypass
 *    the cache completely — they neither read from nor write to it — preserving
 *    transaction visibility and rollback isolation.
 * 3. A read outside a transaction captures `epochBefore` before querying SQLite
 *    and populates the cache only if the table epoch is still `epochBefore` and
 *    no transaction is open when the query completes, preventing a stale read
 *    from overwriting a concurrent write.
 */

export type CachedSqlTable =
  | "trusted_user_identity_pins"
  | "principal_policy_checkpoints"
  | "access_manifest_checkpoints"
  | "principal_history_entries"
  | "principal_history_nodes"
  | "principal_history_stages"
  | "principal_history_prefixes"
  | "document_discovery_sequence"
  | "organization_founders";

const TRACKED_TABLES: readonly CachedSqlTable[] = [
  "trusted_user_identity_pins",
  "principal_policy_checkpoints",
  "access_manifest_checkpoints",
  "principal_history_entries",
  "principal_history_nodes",
  "principal_history_stages",
  "principal_history_prefixes",
  "document_discovery_sequence",
  "organization_founders",
];

const DEFAULT_MAX_ENTRIES = 512;

const epochsByConnection = new WeakMap<object, Map<CachedSqlTable, number>>();
const rawTxDepthByConnection = new WeakMap<object, number>();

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

function leadingKeyword(sql: string): string {
  const trimmed = sql.trimStart();
  if (trimmed.startsWith("--") || trimmed.startsWith("/*")) return "";
  let end = 0;
  while (end < trimmed.length && trimmed.charCodeAt(end) > 32) {
    const ch = trimmed.charCodeAt(end);
    if (ch === 40 || ch === 59) break;
    end += 1;
  }
  return trimmed.slice(0, end).toUpperCase();
}

const READ_ONLY_KEYWORDS = new Set([
  "SELECT",
  "EXPLAIN",
  "PRAGMA",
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

const WRITE_DML_PATTERN = /\b(?:insert|update|delete|replace)\b/i;
const RAW_BEGIN_PATTERN = /^\s*BEGIN\b/i;
const RAW_COMMIT_PATTERN = /^\s*(?:COMMIT|END)\b/i;
const RAW_ROLLBACK_PATTERN = /^\s*ROLLBACK\b(?!\s+TO\b)/i;

export function classifyRawSqlTransaction(
  sql: string,
): "begin" | "commit" | "rollback" | null {
  if (RAW_BEGIN_PATTERN.test(sql)) return "begin";
  if (RAW_COMMIT_PATTERN.test(sql)) return "commit";
  if (RAW_ROLLBACK_PATTERN.test(sql)) return "rollback";
  return null;
}

export function adjustRawSqlTransactionDepth(
  connection: object,
  delta: 1 | -1,
): void {
  const next = (rawTxDepthByConnection.get(connection) ?? 0) + delta;
  if (next > 0) rawTxDepthByConnection.set(connection, next);
  else rawTxDepthByConnection.delete(connection);
}

export function hasOpenRawSqlTransaction(connection: object): boolean {
  return (rawTxDepthByConnection.get(connection) ?? 0) > 0;
}

/**
 * Bumps write epochs on `connection` for any tracked table potentially modified
 * by `sql`. Fast-paths pure `SELECT` and transaction-control reads.
 */
export function recordSqlTableMutation(connection: object, sql: string): void {
  const keyword = leadingKeyword(sql);
  if (READ_ONLY_KEYWORDS.has(keyword)) return;
  const epochs = epochsByConnection.get(connection);
  if (!epochs) return;
  if (GLOBAL_INVALIDATION_KEYWORDS.has(keyword)) {
    bumpAllTables(epochs);
    return;
  }
  if (keyword === "WITH" && !WRITE_DML_PATTERN.test(sql)) return;
  const lower = sql.toLowerCase();
  let matched = false;
  for (const table of TRACKED_TABLES) {
    if (lower.includes(table)) {
      bumpTable(epochs, table);
      matched = true;
    }
  }
  if (
    !matched &&
    keyword !== "INSERT" &&
    keyword !== "UPDATE" &&
    keyword !== "DELETE" &&
    keyword !== "REPLACE" &&
    keyword !== "WITH"
  ) {
    bumpAllTables(epochs);
  }
}

export function invalidateAllSqlTableReadCaches(connection: object): void {
  const epochs = epochsByConnection.get(connection);
  if (!epochs) return;
  bumpAllTables(epochs);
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
