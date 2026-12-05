import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { readJournalMigrations } from "./adapters/migrationHistory";

const DROP_BASELINES_MIGRATION = "0027_drop_document_rotation_baselines";

test("the drop-baselines migration backfills staged payloads and removes baseline artifacts", async () => {
  const client = new PGlite();
  const folder = fileURLToPath(new URL("../drizzle", import.meta.url));
  const documentId = crypto.randomUUID();
  const baselineId = crypto.randomUUID();
  const ordinaryUpdateId = crypto.randomUUID();
  const stagedUpdateId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  const ownerUserId = crypto.randomUUID();
  const runMigration = async (statements: readonly string[]) => {
    await client.transaction(async (tx) => {
      for (const statement of statements) await tx.exec(statement);
    });
  };

  try {
    const migrations = readJournalMigrations(folder);
    for (const migration of migrations.filter(
      (m) => m.tag < DROP_BASELINES_MIGRATION,
    )) {
      await runMigration(migration.sql);
    }

    await client.query(
      `INSERT INTO document_baseline_stages (
         document_id, id, organization_id, owner_user_id,
         content_key_epoch, content_key_commitment, next_segment_index,
         segments_digest, staged_bytes, staged_spans, expires_at
       ) VALUES ($1, $2, $3, $4, 2, 'commit', 1, 'digest', 12, 1, now())`,
      [documentId, baselineId, organizationId, ownerUserId],
    );
    await client.query(
      `INSERT INTO document_baseline_segments (
         update_id, document_id, baseline_id, segment_index,
         encrypted_data, byte_length, partial_start_version_vector,
         partial_end_version_vector, dependency_version_vector, plaintext_hash,
         header, header_hash, content_record_id, nonce_domain_hash, authorization_hash
       ) VALUES (
         $1, $2, $3, 0, 'staged-ciphertext', 17, 'start', 'end', '', 'plain',
         '{}'::jsonb, 'header-hash', 'record-1', 'nonce-1', 'auth-1'
       )`,
      [stagedUpdateId, documentId, baselineId],
    );
    await client.query(
      `INSERT INTO document_baseline_segment_spans (
         document_id, baseline_id, update_id, peer_id, start_counter, end_counter
       ) VALUES ($1, $2, $3, '1', 0, 2)`,
      [documentId, baselineId, stagedUpdateId],
    );
    await client.query(
      `INSERT INTO document_updates (
         id, document_id, access_epoch, author_fingerprint, encrypted_data,
         byte_length, partial_start_version_vector, partial_end_version_vector,
         dependency_version_vector, plaintext_hash
       ) VALUES ($1, $2, 1, 'author', 'inline-ciphertext', 17, 'start', 'end', '', 'plain')`,
      [ordinaryUpdateId, documentId],
    );
    await client.query(
      `INSERT INTO document_updates (
         id, document_id, access_epoch, author_fingerprint, encrypted_data,
         byte_length, partial_start_version_vector, partial_end_version_vector,
         dependency_version_vector, plaintext_hash, baseline_id, baseline_segment_index
       ) VALUES ($1, $2, 2, 'author', NULL, 17, 'start', 'end', '', 'plain', $3, 0)`,
      [stagedUpdateId, documentId, baselineId],
    );

    for (const migration of migrations.filter(
      (m) => m.tag === DROP_BASELINES_MIGRATION,
    )) {
      await runMigration(migration.sql);
    }

    const updates = await client.query<{
      id: string;
      encrypted_data: string;
    }>("SELECT id, encrypted_data FROM document_updates ORDER BY sequence");
    expect(updates.rows).toEqual([
      { id: ordinaryUpdateId, encrypted_data: "inline-ciphertext" },
      { id: stagedUpdateId, encrypted_data: "staged-ciphertext" },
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
         AND indexname IN (
           'document_updates_baseline_idx',
           'document_updates_baseline_segment_idx'
         )`,
    );
    expect(remainingIndexes.rows).toEqual([]);

    const remainingConstraints = await client.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
       WHERE conname = 'document_updates_payload_by_reference'`,
    );
    expect(remainingConstraints.rows).toEqual([]);
  } finally {
    await client.close();
  }
});
