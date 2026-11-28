import {
  type ExecSql,
  isInOpenSqlTransaction,
  isSqlTableCacheTracked,
  sqlConnectionIdentity,
} from "../sqlExec";
import {
  type CachedSqlTable,
  type CachedTableLookup,
  createSqlTableReadCache,
  readSqlTableEpoch,
} from "./sqlTableReadCache";

export interface ExecSqlTableReadCache<V> {
  epoch(execSql: ExecSql): number | null;
  get(execSql: ExecSql, key: string): CachedTableLookup<V>;
  set(execSql: ExecSql, epoch: number | null, key: string, value: V): void;
}

function isCacheBypassed(execSql: ExecSql): boolean {
  return !isSqlTableCacheTracked(execSql) || isInOpenSqlTransaction(execSql);
}

/** Reads the connection's current mutation epoch for `table`, or null if untracked. */
export function currentSqlTableEpoch(
  execSql: ExecSql,
  table: CachedSqlTable,
): number | null {
  if (!isSqlTableCacheTracked(execSql)) return null;
  return readSqlTableEpoch(sqlConnectionIdentity(execSql), table);
}

/** Binds a strongly-typed table read cache to `ExecSql` connection identities. */
export function createExecSqlTableReadCache<V>(
  table: CachedSqlTable,
  maxEntries?: number,
): ExecSqlTableReadCache<V> {
  const cache = createSqlTableReadCache<V>(table, maxEntries);
  return {
    epoch(execSql) {
      return cache.epoch(
        sqlConnectionIdentity(execSql),
        isCacheBypassed(execSql),
      );
    },
    get(execSql, key) {
      return cache.get(
        sqlConnectionIdentity(execSql),
        key,
        isCacheBypassed(execSql),
      );
    },
    set(execSql, epoch, key, value) {
      cache.set(
        sqlConnectionIdentity(execSql),
        epoch,
        key,
        value,
        isCacheBypassed(execSql),
      );
    },
  };
}
