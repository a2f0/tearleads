import { db } from "@tearleads/api/test-runtime";
import type { SQL } from "drizzle-orm";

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
  readonly startValue: string;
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
  query: SQL | string,
): Promise<Row<Column>[]> {
  const result: { rows: Row<Column>[] } = await db.execute(query);
  return result.rows;
}

const schemaList = RESTORED_SCHEMAS.map((schema) => `'${schema}'`).join(", ");

/**
 * Copies every table and sequence position the API database holds now, from
 * one transaction snapshot so a write in flight cannot tear it. The schema
 * name is unique, so snapshots never collide in a database that outlives
 * the process, and each copy is named by its position so no table name can
 * outgrow Postgres's 63-byte identifiers.
 */
export async function snapshotDatabase(): Promise<DatabaseSnapshot> {
  const schema = `chaos_snapshot_${crypto.randomUUID().replaceAll("-", "")}`;
  const tables: SnapshotTable[] = [];
  const sequences: SnapshotSequence[] = [];
  await db.transaction(
    async (tx) => {
      // Sequence positions do not follow the transaction's snapshot, which
      // starts with this first statement. Read here, each position is at
      // least the highest value any copied row holds, so a restored sequence
      // never hands out a value a restored row already has.
      const positioned: {
        rows: Row<"schema" | "name" | "lastValue" | "startValue">[];
      } = await tx.execute(
        `SELECT schemaname AS schema, sequencename AS name,
                last_value::text AS "lastValue",
                start_value::text AS "startValue"
           FROM pg_sequences WHERE schemaname IN (${schemaList})`,
      );
      for (const row of positioned.rows) {
        sequences.push({
          schema: text(row.schema, "sequence schema"),
          name: text(row.name, "sequence name"),
          lastValue:
            row.lastValue === null ? null : text(row.lastValue, "last value"),
          startValue: text(row.startValue, "start value"),
        });
      }
      const listed: { rows: Row<"schema" | "name">[] } = await tx.execute(
        `SELECT table_schema AS schema, table_name AS name
           FROM information_schema.tables
          WHERE table_type = 'BASE TABLE' AND table_schema IN (${schemaList})
          ORDER BY table_schema, table_name`,
      );
      if (listed.rows.length === 0) {
        throw new Error("The API database has no tables to snapshot");
      }
      await tx.execute(`CREATE SCHEMA ${identifier(schema)}`);
      for (const [index, row] of listed.rows.entries()) {
        const source = text(row.schema, "table schema");
        const table = text(row.name, "table name");
        const copy = `t${index}`;
        await tx.execute(
          `CREATE TABLE ${qualified(schema, copy)} AS TABLE ${qualified(source, table)}`,
        );
        tables.push({ schema: source, table, copy });
      }
    },
    { isolationLevel: "repeatable read" },
  );
  return { schema, tables, sequences };
}

/**
 * Puts the database back to `snapshot` in one transaction, as restoring a
 * backup would: every row and sequence position, with triggers and foreign
 * keys held off so restored rows are not stamped or counted again. The API
 * keeps running, and its key-value store, blob store, and realtime hub keep
 * whatever they held, as they would beside a real database restore.
 *
 * The same transaction drops the snapshot's schema, so a database that
 * outlives the process does not collect them; pass `keep` to restore the
 * snapshot again later.
 */
export async function restoreDatabase(
  snapshot: DatabaseSnapshot,
  { keep = false }: { readonly keep?: boolean } = {},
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
    for (const sequence of snapshot.sequences) {
      const name = qualified(sequence.schema, sequence.name);
      // A sequence that had handed out nothing hands out its start next.
      const [value, called] =
        sequence.lastValue === null
          ? [sequence.startValue, false]
          : [sequence.lastValue, true];
      await tx.execute(
        `SELECT setval('${name.replaceAll("'", "''")}', ${BigInt(value)}, ${called})`,
      );
    }
    if (!keep) {
      await tx.execute(`DROP SCHEMA ${identifier(snapshot.schema)} CASCADE`);
    }
  });
}

/** Forgets a snapshot that nothing will be restored from. */
export async function dropSnapshot({
  schema,
}: DatabaseSnapshot): Promise<void> {
  await db.execute(`DROP SCHEMA ${identifier(schema)} CASCADE`);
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
export async function selectValue(query: SQL | string): Promise<unknown> {
  const [row] = await rows<string>(query);
  return row ? Object.values(row)[0] : undefined;
}
