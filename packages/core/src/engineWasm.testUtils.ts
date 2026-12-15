import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import type {
  EngineWasmBlobStore,
  EngineWasmSqliteDatabase,
} from "./engineWasm";

export const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../pkg/engine/tearleads_engine_wasm.wasm",
);

export function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  let lastChanges = 0;
  let totalChanges = 0;
  return {
    changes(total) {
      return total ? totalChanges : lastChanges;
    },
    exec(sql, options) {
      const stmt = db.query(sql);
      const rawBindings = (options?.bind ?? []) as ReadonlyArray<
        string | number | bigint | Uint8Array | null
      >;
      if (stmt.columnNames.length > 0) {
        if (options?.columnNames) {
          options.columnNames.push(...stmt.columnNames);
        }
        const rows = stmt.values(...rawBindings);
        if (options?.resultRows) {
          for (const row of rows) {
            options.resultRows.push(row as unknown[]);
          }
        }
        lastChanges = 0;
      } else {
        const res = stmt.run(...rawBindings);
        lastChanges = Number(res.changes);
        totalChanges += lastChanges;
      }
    },
  };
}

export function createMemoryBlobStore(): EngineWasmBlobStore {
  const map = new Map<string, Uint8Array>();
  return {
    deleteBlob(key) {
      map.delete(key);
    },
    readBlob(key) {
      return map.get(key) ?? null;
    },
    writeBlob(key, bytes) {
      map.set(key, bytes.slice());
    },
  };
}
