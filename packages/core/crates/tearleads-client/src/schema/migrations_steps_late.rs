//! Later canonical local SQLite schema migration steps (v26+).

use crate::ports::StoragePort;

use super::migrations::SchemaError;
use super::migrations_registry::{add_column_if_missing, exec_plain, has_table, table_columns};

const STEP_26_DOCUMENT_FTS_WORD_DDL: &str = r#"CREATE VIRTUAL TABLE IF NOT EXISTS "document_search_fts_word" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  type_text,
  content='document_search_content',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)"#;

const STEP_26_CONTAINER_FTS_WORD_DDL: &str = r#"CREATE VIRTUAL TABLE IF NOT EXISTS "container_search_fts_word" USING fts5(
  name,
  type_text,
  content='container_search_content',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)"#;

pub(super) fn step_26_add_search_type_text<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    let had_doc_word_fts = has_table(storage, "document_search_fts_word")?;
    let had_ctr_word_fts = has_table(storage, "container_search_fts_word")?;
    exec_plain(
        storage,
        r#"DROP TABLE IF EXISTS "document_search_fts_word""#,
    )?;
    exec_plain(
        storage,
        r#"DROP TABLE IF EXISTS "container_search_fts_word""#,
    )?;
    if has_table(storage, "document_search_content")? {
        add_column_if_missing(
            storage,
            "document_search_content",
            "type_text",
            "TEXT NOT NULL DEFAULT ''",
        )?;
        if had_doc_word_fts {
            exec_plain(storage, STEP_26_DOCUMENT_FTS_WORD_DDL)?;
            exec_plain(
                storage,
                r#"INSERT INTO "document_search_fts_word"("document_search_fts_word") VALUES('rebuild')"#,
            )?;
        }
    }
    if has_table(storage, "container_search_content")? {
        add_column_if_missing(
            storage,
            "container_search_content",
            "type_text",
            "TEXT NOT NULL DEFAULT ''",
        )?;
        if had_ctr_word_fts {
            exec_plain(storage, STEP_26_CONTAINER_FTS_WORD_DDL)?;
            exec_plain(
                storage,
                r#"INSERT INTO "container_search_fts_word"("container_search_fts_word") VALUES('rebuild')"#,
            )?;
        }
    }
    Ok(())
}

pub(super) fn step_30_add_blob_thumbnail_retry_budget<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    add_column_if_missing(
        storage,
        "blob_thumbnails",
        "renderer_version",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(
        storage,
        "blob_thumbnails",
        "attempt_count",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(storage, "blob_thumbnails", "next_retry_at_ms", "INTEGER")
}

pub(super) fn step_31_add_leave_request_check_root_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    if !has_table(storage, "organization_leave_request_checks")? {
        return Ok(());
    }
    add_column_if_missing(
        storage,
        "organization_leave_request_checks",
        "root_signing_key_fingerprint",
        "TEXT",
    )?;
    add_column_if_missing(
        storage,
        "organization_leave_request_checks",
        "root_recovery_key_fingerprint",
        "TEXT",
    )?;
    // Pre-v31 device-chain checks lack root-key fingerprints and must be re-checked.
    exec_plain(
        storage,
        r#"DELETE FROM "organization_leave_request_checks"
           WHERE "device_chain_version" IS NOT NULL
             AND ("root_signing_key_fingerprint" IS NULL OR "root_recovery_key_fingerprint" IS NULL)"#,
    )
}

pub(super) fn step_33_add_organization_policy_directories<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    exec_plain(
        storage,
        r#"CREATE TABLE IF NOT EXISTS "organization_policy_directories" (
  "organization_id" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "state_hash" TEXT NOT NULL,
  "payload_ciphertext_hash" TEXT NOT NULL,
  "ciphertext" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "version", "state_hash")
)"#,
    )
}

pub(super) fn step_34_add_document_sync_reconcile_lost_ops<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    for (column, ddl) in [
        ("reconcile_lost_ops", "INTEGER NOT NULL DEFAULT 0"),
        ("own_peer_ids", "TEXT NOT NULL DEFAULT ''"),
    ] {
        add_column_if_missing(storage, "document_sync_progress", column, ddl)?;
    }
    Ok(())
}

pub(super) fn step_35_add_container_signed_access<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    for column in [
        "effective_access_level",
        "direct_access_level",
        "listed_access_level",
    ] {
        add_column_if_missing(storage, "container_signed_places", column, "TEXT")?;
    }
    Ok(())
}

pub(super) fn step_36_add_document_verified_attribution<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    exec_plain(
        storage,
        r#"CREATE TABLE IF NOT EXISTS "document_verified_attribution" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "peer_id" TEXT NOT NULL,
  "start_counter" INTEGER NOT NULL,
  "end_counter" INTEGER NOT NULL,
  "update_id" TEXT NOT NULL,
  "receive_order" INTEGER NOT NULL,
  "writer_user_id" TEXT NOT NULL,
  "writer_device_id" TEXT NOT NULL,
  "writer_key_fingerprint" TEXT NOT NULL,
  "authority_kind" TEXT NOT NULL,
  "signed_at" TEXT NOT NULL,
  "server_created_at" TEXT NOT NULL,
  "transparency_log_id" TEXT,
  "transparency_tree_size" INTEGER,
  "transparency_leaf_index" INTEGER,
  PRIMARY KEY ("app_kind", "local_id", "peer_id", "start_counter")
)"#,
    )?;
    if has_table(storage, "document_history_updates")? {
        add_column_if_missing(
            storage,
            "document_history_updates",
            "push_attempted",
            "INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    if !has_table(storage, "document_sync_progress")? {
        return Ok(());
    }
    add_column_if_missing(
        storage,
        "document_sync_progress",
        "attribution_baseline_version",
        "TEXT",
    )?;
    if !has_table(storage, "documents")? {
        return Ok(());
    }
    backfill_pre_v36_attribution_baseline(storage)
}

fn backfill_pre_v36_attribution_baseline<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    let progress_cols = table_columns(storage, "document_sync_progress")?;
    let doc_cols = table_columns(storage, "documents")?;
    let progress_ready = [
        "app_kind",
        "local_id",
        "document_id",
        "through_update_id",
        "through_version",
    ]
    .iter()
    .all(|col| progress_cols.contains(col));
    let docs_ready = ["app_kind", "local_id", "document_id", "committed_version"]
        .iter()
        .all(|col| doc_cols.contains(col));
    if !progress_ready || !docs_ready {
        return Ok(());
    }
    // Drop any stale progress row left behind from a pre-v36 document rebind so
    // the backfill below never copies a newly bound document's committed version
    // onto an older document_id's progress row (or preserves an old baseline).
    exec_plain(
        storage,
        r#"DELETE FROM "document_sync_progress"
WHERE EXISTS (
  SELECT 1 FROM "documents" d
  WHERE d.app_kind = "document_sync_progress".app_kind
    AND d.local_id = "document_sync_progress".local_id
    AND d.document_id IS NOT NULL
    AND d.document_id <> "document_sync_progress".document_id
)"#,
    )?;
    // Capture pre-v36 committed version vectors for already-synced documents so
    // post-v36 updates cannot steal pre-ledger counters and pre-v36 committed
    // own-peer edits are reported as unknown rather than `local_uncommitted`.
    exec_plain(
        storage,
        r#"UPDATE "document_sync_progress"
SET attribution_baseline_version = COALESCE(
  (SELECT NULLIF(d.committed_version, '') FROM "documents" d
   WHERE d.app_kind = "document_sync_progress".app_kind
     AND d.local_id = "document_sync_progress".local_id),
  NULLIF(through_version, '')
)
WHERE attribution_baseline_version IS NULL
  AND (
    through_update_id IS NOT NULL
    OR NULLIF(through_version, '') IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM "documents" d
      WHERE d.app_kind = "document_sync_progress".app_kind
        AND d.local_id = "document_sync_progress".local_id
        AND NULLIF(d.committed_version, '') IS NOT NULL
    )
  )"#,
    )?;
    exec_plain(
        storage,
        r#"INSERT OR IGNORE INTO "document_sync_progress" (
  app_kind, local_id, document_id, attribution_baseline_version
)
SELECT d.app_kind, d.local_id, d.document_id, d.committed_version
FROM "documents" d
WHERE d.document_id IS NOT NULL
  AND NULLIF(d.committed_version, '') IS NOT NULL"#,
    )
}

pub(super) fn step_37_add_transparency_log_pins<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    exec_plain(storage, super::tables::TRANSPARENCY_LOG_PINS.create_sql)
}

pub(super) fn step_38_add_peer_claim_attribution_and_device_labels<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    if has_table(storage, "document_verified_attribution")? {
        for column in [
            "author_user_id",
            "author_device_id",
            "author_key_fingerprint",
        ] {
            add_column_if_missing(
                storage,
                "document_verified_attribution",
                column,
                "TEXT NOT NULL DEFAULT ''",
            )?;
        }
    }
    exec_plain(storage, super::tables::OWN_DEVICE_LABELS.create_sql)
}

pub(super) fn step_39_drop_dormant_metadata_sweep_requests<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    exec_plain(
        storage,
        r#"DROP TABLE IF EXISTS "dormant_metadata_sweep_requests""#,
    )
}

pub(super) fn step_40_add_blob_and_container_verified_attribution<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    for table in [
        &super::tables::BLOB_VERIFIED_ATTRIBUTION,
        &super::tables::CONTAINER_VERIFIED_ATTRIBUTION,
    ] {
        exec_plain(storage, table.create_sql)?;
        for &index_sql in table.indexes {
            exec_plain(storage, index_sql)?;
        }
    }
    Ok(())
}
