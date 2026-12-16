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

type SqliteBindParam = string | number | bigint | Uint8Array | null;

function toSqliteBindings(
  raw: ReadonlyArray<unknown> | undefined,
): SqliteBindParam[] {
  if (!raw || raw.length === 0) {
    return [];
  }
  const out: SqliteBindParam[] = [];
  for (const value of raw) {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint" ||
      value instanceof Uint8Array
    ) {
      out.push(value);
    } else {
      throw new TypeError(`Unsupported SQLite bind value: ${typeof value}`);
    }
  }
  return out;
}

export function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  let lastChanges = 0;
  let totalChanges = 0;
  return {
    changes(total) {
      return total ? totalChanges : lastChanges;
    },
    exec(sql, options) {
      const stmt = db.query(sql);
      const bindings = toSqliteBindings(options?.bind);
      if (stmt.columnNames.length > 0) {
        if (options?.columnNames) {
          options.columnNames.push(...stmt.columnNames);
        }
        const rows = stmt.values(...bindings);
        if (options?.resultRows) {
          for (const row of rows) {
            options.resultRows.push(Array.isArray(row) ? row : [row]);
          }
        }
        lastChanges = 0;
      } else {
        const res = stmt.run(...bindings);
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
