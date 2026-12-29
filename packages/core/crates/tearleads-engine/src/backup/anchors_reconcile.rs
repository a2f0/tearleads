//! Merges the 9 security-anchor tables of a backup into this device: its own
//! checkpoints and transparency log pins stay, and the other six are united.
//! Also post-restore document purge reconciliation, and external-content FTS5
//! rebuild helpers.

use tearleads_core::canonical::StringMap;

use tearleads_client::backup::BackupError;
use tearleads_client::backup::anchors::{
    merge_access_manifest_checkpoints, merge_principal_policy_checkpoints,
};
use tearleads_client::backup::anchors_pins::{
    merge_organization_founders, merge_organization_observed_identity_pins,
    merge_principal_grant_retirements, merge_trusted_identity_pins,
};
use tearleads_client::backup::anchors_terminal::{
    merge_document_purge_checkpoints, merge_security_incidents,
};
use tearleads_client::backup::anchors_transparency::merge_transparency_log_pins;
use tearleads_client::backup::table::{BackupTable, is_security_anchor_table_name};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::restored_checkpoints::RestoredCheckpoint;
use tearleads_client::schema::fts5_tables;

use super::EngineBackupError;
use super::database::{
    exec_plain, is_device_local_table_name, is_fts5_virtual_table_sql, list_user_tables,
    quote_sql_identifier, read_table_backup, sql_text,
};

const DOCUMENTS_APP_KIND: &str = "documents";
const REMOTELY_PURGED_BACKUP_PRESERVED_MESSAGE: &str = "This document was permanently deleted remotely. Your backup copy was kept read-only on this device.";

fn unique_table_by_name<'a>(
    tables: &'a [BackupTable],
    target: &str,
) -> Result<Option<&'a BackupTable>, BackupError> {
    let mut found = None;
    for table in tables {
        if table.name.eq_ignore_ascii_case(target) {
            if found.is_some() {
                return Err(BackupError::Invalid(format!(
                    "Backup contains duplicate table {target}"
                )));
            }
            found = Some(table);
        }
    }
    Ok(found)
}

/// What a restore writes.
#[derive(Debug, Clone)]
pub struct MergedTables {
    /// The tables of the file, with the security anchors that this device keeps.
    pub tables: Vec<BackupTable>,
    /// What the file says about the server beyond the checkpoints of this device.
    pub restored_checkpoints: Vec<RestoredCheckpoint>,
}

/// Merges the 9 security anchors of a file with those of this device.
///
/// # Errors
/// Returns [`BackupError::Invalid`] or [`BackupError::PurgeConflict`] when any
/// security anchor detects rollback, equivocation, forgery, or purge conflict.
pub fn merge_all_security_anchors(
    current_anchors: &[BackupTable],
    restored_tables: &[BackupTable],
    now_ms: f64,
) -> Result<MergedTables, BackupError> {
    let pair = |name: &str| -> Result<(Option<&BackupTable>, Option<&BackupTable>), BackupError> {
        Ok((
            unique_table_by_name(current_anchors, name)?,
            unique_table_by_name(restored_tables, name)?,
        ))
    };
    let (cur_access, res_access) = pair("access_manifest_checkpoints")?;
    let merged_access = merge_access_manifest_checkpoints(cur_access, res_access)?;
    let (cur_policy, res_policy) = pair("principal_policy_checkpoints")?;
    let merged_policy = merge_principal_policy_checkpoints(cur_policy, res_policy)?;
    let (cur_identity, res_identity) = pair("trusted_user_identity_pins")?;
    let merged_identity = merge_trusted_identity_pins(cur_identity, res_identity)?;
    let (cur_org_identity, res_org_identity) = pair("organization_observed_identity_pins")?;
    let merged_org_identity = merge_organization_observed_identity_pins(
        cur_org_identity,
        res_org_identity,
        merged_identity.as_ref(),
        res_identity,
    )?;
    let (cur_founder, res_founder) = pair("organization_founders")?;
    let merged_founder = merge_organization_founders(cur_founder, res_founder)?;
    let (cur_purge, res_purge) = pair("document_purge_checkpoints")?;
    let merged_purge = merge_document_purge_checkpoints(cur_purge, res_purge)?;
    let (cur_retire, res_retire) = pair("principal_grant_retirements")?;
    let merged_retire = merge_principal_grant_retirements(cur_retire, res_retire)?;
    let (cur_incident, res_incident) = pair("security_incidents")?;
    let merged_incident = merge_security_incidents(cur_incident, res_incident, now_ms)?;
    let (cur_transparency, res_transparency) = pair("transparency_log_pins")?;
    let merged_transparency = merge_transparency_log_pins(cur_transparency, res_transparency)?;

    let mut out: Vec<BackupTable> = restored_tables
        .iter()
        .filter(|t| !is_security_anchor_table_name(&t.name))
        .cloned()
        .collect();
    for merged in [
        merged_access.own,
        merged_policy.own,
        merged_identity,
        merged_org_identity,
        merged_founder,
        merged_purge,
        merged_retire,
        merged_incident,
        merged_transparency,
    ]
    .into_iter()
    .flatten()
    {
        out.push(merged);
    }
    Ok(MergedTables {
        tables: out,
        restored_checkpoints: [merged_access.from_file, merged_policy.from_file].concat(),
    })
}

/// Side-effect-free security-anchor preflight against live SQLite before any
/// blob writes occur.
///
/// # Errors
/// Returns [`EngineBackupError::Validation`] if any security anchor refuses
/// the merge.
pub fn preflight_security_anchors<S: StoragePort + ?Sized>(
    storage: &mut S,
    restored_tables: &[BackupTable],
    now_ms: f64,
) -> Result<(), EngineBackupError> {
    let current_defs = list_user_tables(storage)?;
    let mut current_anchors = Vec::new();
    for def in &current_defs {
        if is_security_anchor_table_name(&def.name) {
            current_anchors.push(read_table_backup(storage, def)?);
        }
    }
    let filtered: Vec<BackupTable> = restored_tables
        .iter()
        .filter(|t| !is_device_local_table_name(&t.name))
        .cloned()
        .collect();
    let _ = merge_all_security_anchors(&current_anchors, &filtered, now_ms)?;
    Ok(())
}

pub(super) fn reconcile_restored_backup_documents<S: StoragePort + ?Sized>(
    tx: &mut S,
    peer_salt: &str,
    now_iso: &str,
) -> Result<(), EngineBackupError> {
    let tables = list_user_tables(tx)?;
    let has_table = |name: &str| tables.iter().any(|t| t.name == name);
    if !has_table("documents") {
        return Ok(());
    }
    // This device may have written more under its old numbers since the backup. The
    // counts behind them are older now, so it goes on under new ones. One salt is
    // enough for all rows, because the number also depends on the row's name.
    // Edits that wait in the backup keep the number they were written with.
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "documents" SET peer_salt = ?1"#.to_owned(),
        bindings: vec![SqlValue::Text(peer_salt.to_owned())],
    })?;
    let mut purged_by_doc_id: StringMap<String> = StringMap::new();
    if has_table("document_purge_checkpoints") {
        let res = exec_plain(
            tx,
            r#"SELECT document_id, organization_id FROM "document_purge_checkpoints""#,
        )?;
        for row in &res.rows {
            let doc_id = sql_text(row, "document_id");
            let org_id = sql_text(row, "organization_id");
            if !doc_id.is_empty() {
                purged_by_doc_id.insert(doc_id, org_id);
            }
        }
    }

    if !purged_by_doc_id.is_empty() {
        detach_purged_backup_documents(tx, now_iso, &purged_by_doc_id, &has_table)?;
    }

    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "documents"
                SET restored_from_backup = 1
                WHERE app_kind = ?1
                  AND (sync_failure_code IS NULL OR sync_failure_code <> 'remotely_purged')"#
            .to_owned(),
        bindings: vec![SqlValue::Text(DOCUMENTS_APP_KIND.to_owned())],
    })?;
    Ok(())
}

fn detach_purged_backup_documents<S, F>(
    tx: &mut S,
    now_iso: &str,
    purged_by_doc_id: &StringMap<String>,
    has_table: &F,
) -> Result<(), EngineBackupError>
where
    S: StoragePort + ?Sized,
    F: Fn(&str) -> bool,
{
    let remote_rows = tx.exec(&SqlQuery {
        sql: r#"SELECT local_id, document_id FROM "documents" WHERE app_kind = ?1 AND document_id IS NOT NULL"#.to_owned(),
        bindings: vec![SqlValue::Text(DOCUMENTS_APP_KIND.to_owned())],
    })?;
    for row in &remote_rows.rows {
        let local_id = sql_text(row, "local_id");
        let doc_id = sql_text(row, "document_id");
        let Some(org_id) = purged_by_doc_id.get(&doc_id) else {
            continue;
        };
        let _ = tx.exec(&SqlQuery {
            sql: r#"UPDATE "documents"
                    SET sync_failure_code = 'remotely_purged',
                        sync_failure_message = ?1,
                        sync_failure_attempted_at = ?2,
                        restored_from_backup = 0,
                        updated_at = ?2
                    WHERE app_kind = ?3 AND local_id = ?4"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(REMOTELY_PURGED_BACKUP_PRESERVED_MESSAGE.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
                SqlValue::Text(DOCUMENTS_APP_KIND.to_owned()),
                SqlValue::Text(local_id.clone()),
            ],
        })?;
        if has_table("document_projection") {
            let _ = tx.exec(&SqlQuery {
                sql: r#"UPDATE "document_projection"
                        SET container_id = NULL,
                            organization_id = COALESCE(NULLIF(organization_id, ''), ?1),
                            updated_at = ?2
                        WHERE local_id = ?3"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(org_id.clone()),
                    SqlValue::Text(now_iso.to_owned()),
                    SqlValue::Text(local_id.clone()),
                ],
            })?;
        }
        for (tbl, col, val) in [
            (
                "container_document_tombstone_holds",
                "document_id",
                doc_id.as_str(),
            ),
            (
                "document_container_projection",
                "document_id",
                doc_id.as_str(),
            ),
            ("document_search_content", "local_id", local_id.as_str()),
            ("document_calendar_items", "local_id", local_id.as_str()),
            ("document_calendar_index", "local_id", local_id.as_str()),
        ] {
            if has_table(tbl) {
                let _ = tx.exec(&SqlQuery {
                    sql: format!(r#"DELETE FROM "{tbl}" WHERE "{col}" = ?1"#),
                    bindings: vec![SqlValue::Text(val.to_owned())],
                })?;
            }
        }
    }
    Ok(())
}

fn fts5_backing_content_table(create_sql: &str) -> Option<&str> {
    let (_, rest) = create_sql.split_once("content='")?;
    let (name, _) = rest.split_once('\'')?;
    (!name.is_empty()).then_some(name)
}

pub(super) fn rebuild_all_fts5_tables<S: StoragePort + ?Sized>(
    tx: &mut S,
) -> Result<usize, EngineBackupError> {
    // Recreate canonical external-content FTS5 virtual tables whose backing
    // tables were restored: `.tbu` archives skip virtual tables and shadow
    // tables, and `migrate_local_schema` returns early when the restored
    // database is already at the latest migration version.
    let initial_tables = list_user_tables(tx)?;
    let existing_lower = tearleads_core::canonical::StringSet::from_iter(
        initial_tables.iter().map(|t| t.name.to_ascii_lowercase()),
    );
    for fts in fts5_tables() {
        let Some(backing) = fts5_backing_content_table(fts.create_sql) else {
            continue;
        };
        if existing_lower.contains(&backing.to_ascii_lowercase()) {
            let _ = exec_plain(tx, fts.create_sql)?;
        }
    }

    let tables = list_user_tables(tx)?;
    let mut rebuilt = 0;
    for table in &tables {
        if is_fts5_virtual_table_sql(&table.sql) {
            let quoted = quote_sql_identifier(&table.name);
            let _ = exec_plain(
                tx,
                &format!("INSERT INTO {quoted} ({quoted}) VALUES ('rebuild')"),
            )?;
            rebuilt += 1;
        }
    }
    Ok(rebuilt)
}
