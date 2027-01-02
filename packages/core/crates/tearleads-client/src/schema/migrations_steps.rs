//! SQL execution bodies for the canonical local SQLite schema migrations (v2
//! through v44).
//!
//! Note: steps routed through `add_column_if_missing` and
//! `drop_column_if_present` inspect `pragma_table_info` before issuing
//! `ALTER TABLE`, making them defensively idempotent on partially migrated
//! schemas.

use crate::ports::{SqlQuery, StoragePort};

use super::migrations::SchemaError;
use super::migrations_registry::{
    add_column_if_missing, drop_column_if_present, exec_plain, has_table, table_columns,
};
use super::migrations_steps_late::{
    step_26_add_search_type_text, step_30_add_blob_thumbnail_retry_budget,
    step_31_add_leave_request_check_root_keys, step_33_add_organization_policy_directories,
    step_34_add_document_sync_reconcile_lost_ops, step_35_add_container_signed_access,
    step_36_add_document_verified_attribution, step_37_add_transparency_log_pins,
    step_38_add_peer_claim_attribution_and_device_labels,
    step_39_drop_dormant_metadata_sweep_requests,
    step_40_add_blob_and_container_verified_attribution, step_41_drop_attribution_baseline_version,
    step_42_drop_legacy_archive_and_projection_index, step_43_drop_document_discovery_evidence,
    step_44_drop_organization_sync_resume_resets,
};

const DIRECTORY_USERS_TABLE: &str = "organization_read_model_directory_users";

const CALENDAR_ITEMS_COLUMNS: &str = "local_id, item_key, category, title, all_day, start_date, start_time, \
    end_date, end_time, time_zone, location, notes, repeat, repeat_interval, \
    repeat_until, exdates, row_id";

/// Runs one canonical migration step by version number (`2..=44`).
pub(super) fn apply_canonical_step<S: StoragePort + ?Sized>(
    storage: &mut S,
    version: u32,
) -> Result<(), SchemaError> {
    match version {
        2 => step_2_drop_directory_user_public_keys(storage),
        3 => drop_column_if_present(storage, "documents", "sync_failure_status"),
        4 => add_column_if_missing(
            storage,
            "container_sync_watermarks",
            "cursor_format",
            "INTEGER NOT NULL DEFAULT 1",
        ),
        5 => add_column_if_missing(
            storage,
            "document_projection_text",
            "attachment_names",
            "TEXT",
        ),
        6 => add_column_if_missing(
            storage,
            "document_pending_attachments",
            "requeued",
            "INTEGER NOT NULL DEFAULT 0",
        ),
        7 => step_7_drop_document_sync_key_columns(storage),
        8 => add_column_if_missing(storage, "documents", "peer_salt", "TEXT"),
        9 => step_9_count_metadata_listing_updates(storage),
        10 => add_column_if_missing(
            storage,
            "document_loro_windows",
            "kind",
            "TEXT NOT NULL DEFAULT 'read'",
        ),
        11 => step_11_relist_document_lanes_for_owed_reads(storage),
        12 => add_column_if_missing(
            storage,
            DIRECTORY_USERS_TABLE,
            "two_factor_required",
            "INTEGER NOT NULL DEFAULT 0",
        ),
        13 => add_column_if_missing(storage, "documents", "committed_version", "TEXT"),
        14 => step_14_relist_document_lanes_once_for_owed_lanes(storage),
        15 => step_15_drop_queued_baseline_source_version(storage),
        16 => step_16_owe_listing_reads_per_record(storage),
        17 => step_17_type_container_create_intent_holds(storage),
        18 => step_18_add_container_root_lane_member(storage),
        19 => add_column_if_missing(storage, "document_projection", "icon", "TEXT"),
        20 => step_20_add_calendar_item_rowid(storage),
        21 => step_21_drop_legacy_projection_index(storage),
        22 => step_22_drop_document_rotation_baseline_tables(storage),
        23 => step_23_add_sync_refusal_codes(storage),
        24 => step_24_add_local_sync_notices(storage),
        25 => add_column_if_missing(
            storage,
            "documents",
            "restored_from_backup",
            "INTEGER NOT NULL DEFAULT 0",
        ),
        26 => step_26_add_search_type_text(storage),
        27 => add_column_if_missing(
            storage,
            "user_device_chain_checkpoints",
            "verified_progress",
            "TEXT",
        ),
        28 => add_column_if_missing(storage, "documents", "create_target_container_ids", "TEXT"),
        29 => add_column_if_missing(storage, DIRECTORY_USERS_TABLE, "user_key_epoch", "INTEGER"),
        30 => step_30_add_blob_thumbnail_retry_budget(storage),
        31 => step_31_add_leave_request_check_root_keys(storage),
        32 => add_column_if_missing(
            storage,
            "documents",
            "attachment_repair_requested_at",
            "TEXT",
        ),
        33 => step_33_add_organization_policy_directories(storage),
        34 => step_34_add_document_sync_reconcile_lost_ops(storage),
        35 => step_35_add_container_signed_access(storage),
        36 => step_36_add_document_verified_attribution(storage),
        37 => step_37_add_transparency_log_pins(storage),
        38 => step_38_add_peer_claim_attribution_and_device_labels(storage),
        39 => step_39_drop_dormant_metadata_sweep_requests(storage),
        40 => step_40_add_blob_and_container_verified_attribution(storage),
        41 => step_41_drop_attribution_baseline_version(storage),
        42 => step_42_drop_legacy_archive_and_projection_index(storage),
        43 => step_43_drop_document_discovery_evidence(storage),
        44 => step_44_drop_organization_sync_resume_resets(storage),
        other => Err(SchemaError::UnknownMigrationVersion(other)),
    }
}

fn step_2_drop_directory_user_public_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    if !has_table(storage, DIRECTORY_USERS_TABLE)? {
        return Ok(());
    }
    drop_column_if_present(storage, DIRECTORY_USERS_TABLE, "signing_public_key")?;
    drop_column_if_present(storage, DIRECTORY_USERS_TABLE, "encapsulation_public_key")
}

fn step_7_drop_document_sync_key_columns<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    for table in ["document_void_updates", "document_loro_windows"] {
        drop_column_if_present(storage, table, "content_key_epoch")?;
        drop_column_if_present(storage, table, "key_fingerprint")?;
    }
    Ok(())
}

fn step_9_count_metadata_listing_updates<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    add_column_if_missing(
        storage,
        "document_sync_progress",
        "through_update_count",
        "INTEGER",
    )?;
    if !has_table(storage, "container_metadata_revalidations")? {
        return Ok(());
    }
    add_column_if_missing(
        storage,
        "container_metadata_revalidations",
        "advertised_update_count",
        "INTEGER NOT NULL DEFAULT 1",
    )?;
    drop_column_if_present(
        storage,
        "container_metadata_revalidations",
        "advertised_version_vector",
    )?;
    if has_table(storage, "container_sync_watermarks")? {
        exec_plain(
            storage,
            "UPDATE container_sync_watermarks \
             SET watermark_updated_at = NULL, watermark_id = NULL \
             WHERE lane_kind = 'container_parent' \
               AND EXISTS (SELECT 1 FROM container_metadata_revalidations)",
        )?;
    }
    Ok(())
}

fn step_11_relist_document_lanes_for_owed_reads<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    if !has_table(storage, "container_sync_watermarks")? {
        return Ok(());
    }
    exec_plain(
        storage,
        "UPDATE container_sync_watermarks \
         SET watermark_id = NULL, watermark_updated_at = NULL \
         WHERE lane_kind = 'container_documents'",
    )
}

fn step_14_relist_document_lanes_once_for_owed_lanes<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    if !has_table(storage, "container_sync_watermarks")? {
        return Ok(());
    }
    exec_plain(
        storage,
        "UPDATE container_sync_watermarks \
         SET checked_at = NULL \
         WHERE lane_kind = 'container_documents'",
    )
}

fn step_15_drop_queued_baseline_source_version<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    let cols = table_columns(storage, "document_history_updates")?;
    if !cols.contains("source_version_vector") {
        return Ok(());
    }
    let queued = storage.exec(&SqlQuery {
        sql: r#"SELECT 1 FROM "document_history_updates" WHERE "source_version_vector" IS NOT NULL LIMIT 1"#.to_owned(),
        bindings: Vec::new(),
    })?;
    if !queued.rows.is_empty() {
        return Err(SchemaError::MigrationStepFailed {
            version: 15,
            reason: "Local database holds a queued rotation baseline, which is obsolete; reset the local database before continuing".to_owned(),
        });
    }
    exec_plain(
        storage,
        r#"ALTER TABLE "document_history_updates" DROP COLUMN "source_version_vector""#,
    )
}

fn step_16_owe_listing_reads_per_record<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    if !has_table(storage, "document_listing_revalidations")? {
        return Ok(());
    }
    if table_columns(storage, "document_listing_revalidations")?.contains("local_id") {
        return Ok(());
    }
    exec_plain(
        storage,
        r#"CREATE TABLE "document_listing_revalidations_by_record" (
  "local_id" TEXT NOT NULL PRIMARY KEY,
  "document_id" TEXT NOT NULL,
  "advertised_update_count" INTEGER NOT NULL,
  "advertised_access_epoch" INTEGER NOT NULL,
  "revision" TEXT NOT NULL,
  "requested_at" TEXT NOT NULL
)"#,
    )?;
    if has_table(storage, "documents")? {
        exec_plain(
            storage,
            r#"INSERT INTO "document_listing_revalidations_by_record"
  (local_id, document_id, advertised_update_count, advertised_access_epoch, revision, requested_at)
SELECT record.local_id, debt.document_id, debt.advertised_update_count, 0, debt.revision, debt.requested_at
  FROM "document_listing_revalidations" AS debt
  JOIN "documents" AS record
    ON record.app_kind = 'documents'
   AND record.document_id = debt.document_id"#,
        )?;
    }
    exec_plain(storage, r#"DROP TABLE "document_listing_revalidations""#)?;
    exec_plain(
        storage,
        r#"ALTER TABLE "document_listing_revalidations_by_record" RENAME TO "document_listing_revalidations""#,
    )
}

fn step_17_type_container_create_intent_holds<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    if !has_table(storage, "local_intents")? {
        return Ok(());
    }
    add_column_if_missing(storage, "local_intents", "hold_kind", "TEXT")?;
    add_column_if_missing(storage, "local_intents", "hold_since", "TEXT")?;
    exec_plain(
        storage,
        r#"UPDATE "local_intents"
           SET "hold_kind" = 'awaiting_parent_listing',
               "hold_since" = "updated_at",
               "last_error" = NULL
         WHERE "lane" = 'container.create'
           AND "sync_status" = 'pending'
           AND "last_error" = 'Container create waits for a listing of its parent'"#,
    )?;
    exec_plain(
        storage,
        r#"UPDATE "local_intents"
           SET "hold_kind" = 'slot_taken',
               "hold_since" = NULL,
               "last_error" = NULL
         WHERE "lane" = 'container.create'
           AND "sync_status" = 'pending'
           AND "last_error" = 'Container system slot is already taken'"#,
    )?;
    exec_plain(
        storage,
        r#"UPDATE "local_intents"
           SET "hold_kind" = 'path_too_deep',
               "hold_since" = NULL,
               "last_error" = NULL
         WHERE "lane" = 'container.create'
           AND "sync_status" = 'pending'
           AND "last_error" = 'Container path exceeds maximum depth'"#,
    )
}

fn step_18_add_container_root_lane_member<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    if !has_table(storage, "containers")? {
        return Ok(());
    }
    add_column_if_missing(
        storage,
        "containers",
        "root_lane_member",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    exec_plain(
        storage,
        r#"UPDATE "containers" SET "root_lane_member" = 1 WHERE "parent_id" IS NULL"#,
    )
}

fn step_20_add_calendar_item_rowid<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    if !has_table(storage, "document_calendar_items")? {
        return Ok(());
    }
    if table_columns(storage, "document_calendar_items")?.contains("calendar_item_rowid") {
        return Ok(());
    }
    exec_plain(
        storage,
        r#"CREATE TABLE "document_calendar_items_with_rowid" (
  "calendar_item_rowid" INTEGER PRIMARY KEY,
  "local_id" TEXT NOT NULL,
  "item_key" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "title" TEXT NOT NULL DEFAULT '',
  "all_day" INTEGER NOT NULL DEFAULT 1,
  "start_date" TEXT NOT NULL,
  "start_time" TEXT,
  "end_date" TEXT NOT NULL,
  "end_time" TEXT,
  "time_zone" TEXT,
  "location" TEXT NOT NULL DEFAULT '',
  "notes" TEXT NOT NULL DEFAULT '',
  "repeat" TEXT NOT NULL DEFAULT '',
  "repeat_interval" INTEGER NOT NULL DEFAULT 1,
  "repeat_until" TEXT,
  "exdates" TEXT NOT NULL DEFAULT '',
  "row_id" TEXT,
  UNIQUE ("local_id", "item_key")
)"#,
    )?;
    exec_plain(
        storage,
        &format!(
            r#"INSERT INTO "document_calendar_items_with_rowid" ({CALENDAR_ITEMS_COLUMNS})
               SELECT {CALENDAR_ITEMS_COLUMNS} FROM "document_calendar_items""#
        ),
    )?;
    exec_plain(storage, r#"DROP TABLE "document_calendar_items""#)?;
    exec_plain(
        storage,
        r#"ALTER TABLE "document_calendar_items_with_rowid" RENAME TO "document_calendar_items""#,
    )?;
    exec_plain(
        storage,
        r#"CREATE INDEX IF NOT EXISTS "document_calendar_items_repeat_dates_idx" ON "document_calendar_items" ("repeat", "start_date", "end_date")"#,
    )?;
    exec_plain(
        storage,
        r#"CREATE INDEX IF NOT EXISTS "document_calendar_items_category_dates_idx" ON "document_calendar_items" ("category", "start_date")"#,
    )
}

fn step_21_drop_legacy_projection_index<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    if has_table(storage, "document_projection")? {
        exec_plain(
            storage,
            r#"DROP INDEX IF EXISTS "document_projection_container_idx""#,
        )?;
    }
    for kind in [
        "birth_certificate",
        "credit_card",
        "driver_license",
        "passport",
    ] {
        exec_plain(
            storage,
            &format!(r#"DROP TABLE IF EXISTS "{kind}_projection""#),
        )?;
    }
    Ok(())
}

fn step_22_drop_document_rotation_baseline_tables<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    exec_plain(
        storage,
        r#"DROP TABLE IF EXISTS "document_rotation_availability""#,
    )?;
    exec_plain(
        storage,
        r#"DROP TABLE IF EXISTS "document_staged_baseline_uploads""#,
    )?;
    if has_table(storage, "document_loro_windows")? {
        exec_plain(
            storage,
            r#"DELETE FROM "document_loro_windows" WHERE "kind" = 'rotation'"#,
        )?;
    }
    Ok(())
}

fn step_23_add_sync_refusal_codes<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    add_column_if_missing(storage, "documents", "sync_failure_code", "text")?;
    add_column_if_missing(storage, "local_intents", "failure_code", "text")?;
    if has_table(storage, "local_intents")? {
        exec_plain(
            storage,
            r#"UPDATE "local_intents"
               SET "failure_code" = 'foreign_container_create'
             WHERE "lane" = 'container.create'
               AND "failure_code" IS NULL
               AND "last_error" LIKE 'Container create adoption was refused%'"#,
        )?;
    }
    Ok(())
}

fn step_24_add_local_sync_notices<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    exec_plain(
        storage,
        r#"CREATE TABLE IF NOT EXISTS "local_sync_notices" (
  "id" text PRIMARY KEY NOT NULL,
  "kind" text NOT NULL,
  "organization_id" text,
  "object_id" text NOT NULL,
  "refusal_code" text NOT NULL,
  "message" text NOT NULL,
  "created_at" text NOT NULL
)"#,
    )?;
    exec_plain(
        storage,
        r#"CREATE INDEX IF NOT EXISTS "local_sync_notices_created_at_idx" ON "local_sync_notices" ("created_at")"#,
    )
}
