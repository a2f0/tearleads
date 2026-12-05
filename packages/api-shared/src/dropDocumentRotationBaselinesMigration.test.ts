import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { readJournalMigrations } from "./adapters/migrationHistory";

const DROP_BASELINES_MIGRATION = "0027_drop_document_rotation_baselines";

async function migrateUpTo(client: PGlite, tag: string) {
  const folder = fileURLToPath(new URL("../drizzle", import.meta.url));
  const migrations = readJournalMigrations(folder);
  const runMigration = async (statements: readonly string[]) => {
    await client.transaction(async (tx) => {
      for (const statement of statements) await tx.exec(statement);
    });
  };
  for (const migration of migrations.filter((m) => m.tag < tag)) {
    await runMigration(migration.sql);
  }
  const target = migrations.find((m) => m.tag === tag);
  if (!target) throw new Error(`Missing migration ${tag}`);
  return { runTarget: () => runMigration(target.sql) };
}

test("the drop-baselines migration fails closed and rolls back if any baseline row remains", async () => {
  const client = new PGlite();
  const documentId = crypto.randomUUID();
  const baselineId = crypto.randomUUID();
  const baselineUpdateId = crypto.randomUUID();

  try {
    const { runTarget } = await migrateUpTo(client, DROP_BASELINES_MIGRATION);
    await client.query(
      `INSERT INTO document_updates (
         id, document_id, access_epoch, author_fingerprint, encrypted_data,
         byte_length, partial_start_version_vector, partial_end_version_vector,
         dependency_version_vector, plaintext_hash, baseline_id, baseline_segment_index
       ) VALUES ($1, $2, 2, 'author', 'baseline-ciphertext', 19, 'start', 'end', '', 'plain', $3, 0)`,
      [baselineUpdateId, documentId, baselineId],
    );

    await expect(runTarget()).rejects.toThrow(
      /document_updates_no_rotation_baseline/,
    );

    // Transaction rolled back: baseline_id column and stage tables stay intact.
    const remainingTables = await client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables
       WHERE schemaname = 'public'
         AND tablename = 'document_baseline_stages'`,
    );
    expect(remainingTables.rows).toEqual([
      { tablename: "document_baseline_stages" },
    ]);
  } finally {
    await client.close();
  }
});

test("the drop-baselines migration removes baseline tables, columns, indexes, and restores NOT NULL", async () => {
  const client = new PGlite();
  const documentId = crypto.randomUUID();
  const ordinaryUpdateId = crypto.randomUUID();

  try {
    const { runTarget } = await migrateUpTo(client, DROP_BASELINES_MIGRATION);
    await client.query(
      `INSERT INTO document_updates (
         id, document_id, access_epoch, author_fingerprint, encrypted_data,
         byte_length, partial_start_version_vector, partial_end_version_vector,
         dependency_version_vector, plaintext_hash
       ) VALUES ($1, $2, 1, 'author', 'inline-ciphertext', 17, 'start', 'end', '', 'plain')`,
      [ordinaryUpdateId, documentId],
    );

    await runTarget();

    const updates = await client.query<{
      id: string;
      encrypted_data: string;
    }>("SELECT id, encrypted_data FROM document_updates ORDER BY sequence");
    expect(updates.rows).toEqual([
      { id: ordinaryUpdateId, encrypted_data: "inline-ciphertext" },
    ]);

    const remainingTables = await client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables
       WHERE schemaname = 'public'
         AND tablename IN (
           'document_baseline_stages',
           'document_baseline_segments',
           'document_baseline_segment_spans'
         )`,
    );
    expect(remainingTables.rows).toEqual([]);

    const remainingBaselineColumns = await client.query<{
      column_name: string;
    }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'document_updates'
         AND column_name LIKE 'baseline_%'`,
    );
    expect(remainingBaselineColumns.rows).toEqual([]);

    const encryptedDataColumn = await client.query<{ is_nullable: string }>(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'document_updates'
         AND column_name = 'encrypted_data'`,
    );
    expect(encryptedDataColumn.rows).toEqual([{ is_nullable: "NO" }]);

    const remainingIndexes = await client.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = 'document_updates'
         AND indexname LIKE 'document_updates_baseline%'`,
    );
    expect(remainingIndexes.rows).toEqual([]);

    const remainingConstraints = await client.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
       WHERE conrelid = 'document_updates'::regclass
         AND conname IN (
           'document_updates_payload_by_reference',
           'document_updates_no_rotation_baseline'
         )`,
    );
    expect(remainingConstraints.rows).toEqual([]);
  } finally {
    await client.close();
  }
});
