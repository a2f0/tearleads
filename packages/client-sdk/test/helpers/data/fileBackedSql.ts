import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createExecSql,
  type ExecSqlClientLike,
  type SqlArrayRow,
  type SqlRow,
} from "../../../src/data/sqlite/sqlSchema";

function execOnDatabase(
  database: Database,
  options: Parameters<ExecSqlClientLike["exec"]>[0],
): Array<SqlRow | SqlArrayRow> {
  const { sql, bind, rowMode } = options;
  if (bind === undefined && /;\s*\S/.test(sql.trim().replace(/;\s*$/, ""))) {
    database.exec(sql);
    return [];
  }
  const parameters = Array.isArray(bind)
    ? [...bind]
    : bind === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(bind).map(([key, value]) => [
            /^[$:@]/.test(key) ? key : `$${key}`,
            value,
          ]),
        );
  const statement = database.query(sql);
  try {
    return (
      rowMode === "array"
        ? parameters === undefined
          ? statement.values()
          : statement.values(parameters as never)
        : parameters === undefined
          ? statement.all()
          : statement.all(parameters as never)
    ) as Array<SqlRow | SqlArrayRow>;
  } finally {
    statement.finalize();
  }
}

export async function openFileBackedSql(path: string) {
  const database = new Database(path);
  const statements: string[] = [];
  const client: ExecSqlClientLike = {
    async exec(options) {
      statements.push(options.sql);
      return { rows: execOnDatabase(database, options) };
    },
  };
  return {
    execSql: createExecSql(client),
    statements,
    async close() {
      database.close();
    },
  };
}

export async function createFileBackedSql() {
  const directory = await mkdtemp(join(tmpdir(), "atomic-edit-"));
  const path = join(directory, "document.sqlite");
  const connection = await openFileBackedSql(path);
  return {
    ...connection,
    path,
    remove: () => rm(directory, { recursive: true, force: true }),
  };
}
