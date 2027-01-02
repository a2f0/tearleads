//! Canonical local SQLite migration registry (v2 through v44) and shared SQL
//! introspection helpers for migration steps and schema verification.

use crate::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_core::canonical::StringSet;

use super::migrations::SchemaError;

/// Static declaration of one append-only local SQLite schema migration step.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalMigrationSpec {
    /// Positive consecutive migration version number starting at `2`.
    pub version: u32,
    /// Lowercase `snake_case` migration name recorded in `local_schema_migrations`.
    pub name: &'static str,
}

/// Canonical append-only migration registry (v2 through v44).
pub const CANONICAL_LOCAL_SCHEMA_MIGRATIONS: &[LocalMigrationSpec] = &[
    LocalMigrationSpec {
        version: 2,
        name: "drop_directory_user_public_keys",
    },
    LocalMigrationSpec {
        version: 3,
        name: "drop_document_sync_failure_status",
    },
    LocalMigrationSpec {
        version: 4,
        name: "replay_commit_ordered_discovery",
    },
    LocalMigrationSpec {
        version: 5,
        name: "project_document_attachment_names",
    },
    LocalMigrationSpec {
        version: 6,
        name: "mark_requeued_pending_attachments",
    },
    LocalMigrationSpec {
        version: 7,
        name: "drop_document_sync_key_columns",
    },
    LocalMigrationSpec {
        version: 8,
        name: "add_document_peer_salt",
    },
    LocalMigrationSpec {
        version: 9,
        name: "count_metadata_listing_updates",
    },
    LocalMigrationSpec {
        version: 10,
        name: "add_loro_window_kind",
    },
    LocalMigrationSpec {
        version: 11,
        name: "relist_document_lanes_for_owed_reads",
    },
    LocalMigrationSpec {
        version: 12,
        name: "add_directory_two_factor_required",
    },
    LocalMigrationSpec {
        version: 13,
        name: "add_document_committed_version",
    },
    LocalMigrationSpec {
        version: 14,
        name: "relist_document_lanes_once_for_owed_lanes",
    },
    LocalMigrationSpec {
        version: 15,
        name: "drop_queued_baseline_source_version",
    },
    LocalMigrationSpec {
        version: 16,
        name: "owe_listing_reads_per_record",
    },
    LocalMigrationSpec {
        version: 17,
        name: "type_container_create_intent_holds",
    },
    LocalMigrationSpec {
        version: 18,
        name: "add_container_root_lane_member",
    },
    LocalMigrationSpec {
        version: 19,
        name: "add_document_projection_icon",
    },
    LocalMigrationSpec {
        version: 20,
        name: "add_calendar_item_rowid",
    },
    LocalMigrationSpec {
        version: 21,
        name: "drop_legacy_document_projection_container_index",
    },
    LocalMigrationSpec {
        version: 22,
        name: "drop_document_rotation_baseline_tables",
    },
    LocalMigrationSpec {
        version: 23,
        name: "add_sync_refusal_codes",
    },
    LocalMigrationSpec {
        version: 24,
        name: "add_local_sync_notices",
    },
    LocalMigrationSpec {
        version: 25,
        name: "add_document_restored_from_backup",
    },
    LocalMigrationSpec {
        version: 26,
        name: "add_search_type_text",
    },
    LocalMigrationSpec {
        version: 27,
        name: "add_device_chain_progress",
    },
    LocalMigrationSpec {
        version: 28,
        name: "add_document_create_target_container_ids",
    },
    LocalMigrationSpec {
        version: 29,
        name: "add_directory_user_key_epoch",
    },
    LocalMigrationSpec {
        version: 30,
        name: "add_blob_thumbnail_retry_budget",
    },
    LocalMigrationSpec {
        version: 31,
        name: "add_leave_request_check_root_keys",
    },
    LocalMigrationSpec {
        version: 32,
        name: "add_document_attachment_repair_requested_at",
    },
    LocalMigrationSpec {
        version: 33,
        name: "add_organization_policy_directories",
    },
    LocalMigrationSpec {
        version: 34,
        name: "add_document_sync_reconcile_lost_ops",
    },
    LocalMigrationSpec {
        version: 35,
        name: "add_container_signed_access",
    },
    LocalMigrationSpec {
        version: 36,
        name: "add_document_verified_attribution",
    },
    LocalMigrationSpec {
        version: 37,
        name: "add_transparency_log_pins",
    },
    LocalMigrationSpec {
        version: 38,
        name: "add_peer_claim_attribution_and_device_labels",
    },
    LocalMigrationSpec {
        version: 39,
        name: "drop_dormant_metadata_sweep_requests",
    },
    LocalMigrationSpec {
        version: 40,
        name: "add_blob_and_container_verified_attribution",
    },
    LocalMigrationSpec {
        version: 41,
        name: "drop_attribution_baseline_version",
    },
    LocalMigrationSpec {
        version: 42,
        name: "drop_legacy_archive_and_projection_index",
    },
    LocalMigrationSpec {
        version: 43,
        name: "drop_document_discovery_evidence",
    },
    LocalMigrationSpec {
        version: 44,
        name: "drop_organization_sync_resume_resets",
    },
];

/// Highest local SQLite schema version supported by this build (`44`).
pub const LOCAL_SCHEMA_LATEST_VERSION: u32 = 44;

pub(super) fn exec_plain<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
) -> Result<(), SchemaError> {
    let _ = storage.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    })?;
    Ok(())
}

pub(super) fn has_table<S: StoragePort + ?Sized>(
    storage: &mut S,
    name: &str,
) -> Result<bool, SchemaError> {
    let result = storage.exec(&SqlQuery {
        sql: "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND lower(name) = lower(?1)".to_owned(),
        bindings: vec![SqlValue::Text(name.to_owned())],
    })?;
    Ok(!result.rows.is_empty())
}

pub(super) fn table_columns<S: StoragePort + ?Sized>(
    storage: &mut S,
    table: &str,
) -> Result<StringSet, SchemaError> {
    let result = storage.exec(&SqlQuery {
        sql: "SELECT name FROM pragma_table_info(?1)".to_owned(),
        bindings: vec![SqlValue::Text(table.to_owned())],
    })?;
    let mut columns = StringSet::new();
    for row in result.rows {
        if let Some(SqlValue::Text(name)) = row.columns.get("name") {
            columns.insert(name.to_ascii_lowercase());
        }
    }
    Ok(columns)
}

pub(super) fn add_column_if_missing<S: StoragePort + ?Sized>(
    storage: &mut S,
    table: &str,
    column: &str,
    ddl_suffix: &str,
) -> Result<(), SchemaError> {
    if !has_table(storage, table)? {
        return Ok(());
    }
    let cols = table_columns(storage, table)?;
    if cols.contains(&column.to_ascii_lowercase()) {
        return Ok(());
    }
    exec_plain(
        storage,
        &format!(r#"ALTER TABLE "{table}" ADD COLUMN "{column}" {ddl_suffix}"#),
    )
}

pub(super) fn drop_column_if_present<S: StoragePort + ?Sized>(
    storage: &mut S,
    table: &str,
    column: &str,
) -> Result<(), SchemaError> {
    let cols = table_columns(storage, table)?;
    if !cols.contains(&column.to_ascii_lowercase()) {
        return Ok(());
    }
    exec_plain(
        storage,
        &format!(r#"ALTER TABLE "{table}" DROP COLUMN "{column}""#),
    )
}
