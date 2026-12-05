import { db } from "@tearleads/api/test-runtime";

/** Every schema a restore brings back: application tables and the
 * migration-owned `drizzle` schema, which holds the discovery cursor key and
 * publication counter. */
const RESTORED_SCHEMAS = ["public", "drizzle"] as const;

type Row<Column extends string> = Readonly<Record<Column, unknown>>;

interface SnapshotTable {
  readonly schema: string;
  readonly table: string;
  readonly copy: string;
}

interface SnapshotSequence {
  readonly schema: string;
  readonly name: string;
  /** Null for a sequence that has not handed out a value yet. */
  readonly lastValue: string | null;
}

/**
 * A logical copy of the in-process API database, as a backup taken at one
 * moment would hold it. Rows live in a private schema of the same database,
 * so a snapshot works on PGlite and Postgres alike.
 */
export interface DatabaseSnapshot {
  readonly schema: string;
  readonly tables: readonly SnapshotTable[];
  readonly sequences: readonly SnapshotSequence[];
}

let snapshots = 0;

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function qualified(schema: string, name: string): string {
  return `${identifier(schema)}.${identifier(name)}`;
}

function text(value: unknown, column: string): string {
  if (typeof value !== "string") throw new Error(`Expected ${column} text`);
  return value;
}

async function rows<Column extends string>(
  query: string,
): Promise<Row<Column>[]> {
  const result: { rows: Row<Column>[] } = await db.execute(query);
  return result.rows;
}

const schemaList = RESTORED_SCHEMAS.map((schema) => `'${schema}'`).join(", ");

/** Copies every table and sequence position the API database holds now. */
export async function snapshotDatabase(): Promise<DatabaseSnapshot> {
  snapshots += 1;
  const schema = `chaos_snapshot_${snapshots}`;
  const listed = await rows<"schema" | "name">(
    `SELECT table_schema AS schema, table_name AS name
       FROM information_schema.tables
      WHERE table_type = 'BASE TABLE' AND table_schema IN (${schemaList})
      ORDER BY table_schema, table_name`,
  );
  await db.execute(`CREATE SCHEMA ${identifier(schema)}`);
  const tables: SnapshotTable[] = [];
  for (const row of listed) {
    const source = text(row.schema, "table schema");
    const table = text(row.name, "table name");
    const copy = `${source}__${table}`;
    await db.execute(
      `CREATE TABLE ${qualified(schema, copy)} AS TABLE ${qualified(source, table)}`,
    );
    tables.push({ schema: source, table, copy });
  }
  const sequences = (
    await rows<"schema" | "name" | "lastValue">(
      `SELECT schemaname AS schema, sequencename AS name,
              last_value::text AS "lastValue"
         FROM pg_sequences WHERE schemaname IN (${schemaList})`,
    )
  ).map((row) => ({
    schema: text(row.schema, "sequence schema"),
    name: text(row.name, "sequence name"),
    lastValue:
      row.lastValue === null ? null : text(row.lastValue, "last value"),
  }));
  return { schema, tables, sequences };
}

/**
 * Puts the database back to `snapshot` in one transaction, as restoring a
 * backup would: every row and sequence position, with triggers and foreign
 * keys held off so restored rows are not stamped or counted again. The API
 * keeps running, and its key-value store, blob store, and realtime hub keep
 * whatever they held, as they would beside a real database restore.
 */
export async function restoreDatabase(
  snapshot: DatabaseSnapshot,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute("SET LOCAL session_replication_role = replica");
    await tx.execute(
      `TRUNCATE ${snapshot.tables
        .map(({ schema, table }) => qualified(schema, table))
        .join(", ")}`,
    );
    for (const { schema, table, copy } of snapshot.tables) {
      await tx.execute(
        `INSERT INTO ${qualified(schema, table)} OVERRIDING SYSTEM VALUE
           SELECT * FROM ${qualified(snapshot.schema, copy)}`,
      );
    }
    for (const { schema, name, lastValue } of snapshot.sequences) {
      const sequence = `'${qualified(schema, name).replaceAll("'", "''")}'`;
      await tx.execute(
        lastValue === null
          ? `SELECT setval(${sequence}, 1, false)`
          : `SELECT setval(${sequence}, ${BigInt(lastValue)}, true)`,
      );
    }
  });
}

/** Rows a table holds now, for checking a restore. */
export async function countRows(
  schema: string,
  table: string,
): Promise<number> {
  const [row] = await rows<"count">(
    `SELECT count(*)::int AS count FROM ${qualified(schema, table)}`,
  );
  return Number(row?.count ?? 0);
}

/** One column of one row, for checking a restore. */
export async function selectValue(query: string): Promise<unknown> {
  const [row] = await rows<string>(query);
  return row ? Object.values(row)[0] : undefined;
}
