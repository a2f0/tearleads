import {
  execDatabaseStatement,
  initDatabase,
} from "@tearleads/sqlite-worker/load-sqlite3";
import { createExecSql } from "../../../src/data/sqlite/sqlExec";

/** Opens an encrypted in-memory SQLite database of its own. */
export async function createTestExecSql(key: string) {
  const database = await initDatabase({
    cipher: "chacha20",
    dbName: `/${crypto.randomUUID()}.db`,
    key,
  });
  return {
    close: () => database.close(),
    execSql: createExecSql({
      exec: async (options) => ({
        rows: execDatabaseStatement(database, options),
      }),
    }),
  };
}
