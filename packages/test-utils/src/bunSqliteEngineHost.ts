import type { Database } from "bun:sqlite";

export type BunSqliteBinding = string | number | bigint | Uint8Array | null;

interface BunSqliteExecOptions {
  readonly bind?: ReadonlyArray<BunSqliteBinding>;
  readonly columnNames?: string[];
  readonly resultRows?: unknown[][];
}

/**
 * Runs the WASM engine's SQL on a `bun:sqlite` database, which the test can
 * query beside the engine.
 */
export function createBunSqliteAdapter(db: Database) {
  const counts = { last: 0, total: 0 };
  return {
    changes: (total?: boolean) => (total ? counts.total : counts.last),
    exec(sql: string, options?: BunSqliteExecOptions): void {
      const statement = db.query<unknown, BunSqliteBinding[]>(sql);
      const bindings = options?.bind ?? [];
      if (statement.columnNames.length === 0) {
        counts.last = Number(statement.run(...bindings).changes);
        counts.total += counts.last;
        return;
      }
      counts.last = 0;
      options?.columnNames?.push(...statement.columnNames);
      for (const row of statement.values(...bindings)) {
        options?.resultRows?.push(row);
      }
    },
  };
}

/** Keeps the WASM engine's blobs in `blobs`, which the test can read. */
export function createMemoryEngineBlobStore(
  blobs: Map<string, Uint8Array> = new Map(),
) {
  return {
    deleteBlob: (key: string): void => {
      blobs.delete(key);
    },
    readBlob: (key: string): Uint8Array | null => blobs.get(key) ?? null,
    writeBlob: (key: string, bytes: Uint8Array): void => {
      blobs.set(key, bytes.slice());
    },
  };
}
