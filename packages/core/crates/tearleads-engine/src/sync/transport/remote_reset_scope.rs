//! Scope loading and deterministic HKDF replacement-ID derivation for
//! [`crate::sync::transport::remote_reset::clear_remote_sync_state`].

use tearleads_client::binds;
use tearleads_client::ports::{SqlRow, SqlValue, StoragePort, exec_sql};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use crate::sync::SyncError;

pub(in crate::sync) const SELF_CONTACT_DOCUMENT_ID_PREFIX: &str = "self_contact_v1_";
pub(in crate::sync) const DOCUMENTS_APP_KIND: &str = "documents";
pub(in crate::sync) const CONTAINER_METADATA_APP_KIND: &str = "container-metadata";
pub(in crate::sync) const CONTAINER_PARENT_LANE: &str = "container_parent";
/// The rows of one document in a table that is keyed by the kind of app.
pub(in crate::sync) const OF_DOCUMENT: &str = r#""app_kind" = ?1 AND "local_id" = ?2"#;
pub(in crate::sync) const ROOT_LANE_ID: &str = "root";
pub(in crate::sync) const PARENT_LANE_PREFIX: &str = "parent:";
pub(in crate::sync) const CONTAINER_ID_LANES: &[&str] = &[
    "container_documents",
    "container_restoration",
    "container_quarantine_parent",
];

/// Purged personal-organization replacement destination for [`RemoteResetInput`].
#[derive(Debug)]
pub struct RemoteResetReplacement {
    /// Fresh replacement organization UUID.
    pub organization_id: String,
    /// Fresh replacement root container UUID.
    pub root_container_id: String,
    /// User's epoch-1 key secret (`user_device_enrollments.key_epoch_secrets[0]`).
    pub id_derivation_secret: Zeroizing<[u8; 32]>,
}

/// Inputs for [`crate::sync::transport::remote_reset::clear_remote_sync_state`].
#[derive(Debug)]
pub struct RemoteResetInput {
    /// Organization whose remote sync state is being cleared.
    pub organization_id: String,
    /// Optional replacement organization for billing-purge recovery.
    pub replacement: Option<RemoteResetReplacement>,
}

/// Summary counters returned by [`crate::sync::transport::remote_reset::clear_remote_sync_state`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClearRemoteSyncStateResult {
    /// Cleared container-create local intents.
    pub cleared_container_create_intent_count: usize,
    /// Cleared container-move local intents.
    pub cleared_container_move_intent_count: usize,
    /// Cleared document-placement local intents.
    pub cleared_document_move_intent_count: usize,
    /// Cleared current principal policy cache rows.
    pub cleared_principal_policy_count: usize,
    /// Cleared sync cursor watermark rows.
    pub cleared_sync_cursor_count: usize,
    /// Attachments re-queued for upload.
    pub queued_attachment_upload_count: usize,
    /// Containers queued for re-creation.
    pub queued_container_create_count: usize,
    /// Document update segments queued for republish.
    pub queued_document_update_count: usize,
    /// Containers whose server identity was reset.
    pub reset_container_count: usize,
    /// Documents whose server identity was reset.
    pub reset_document_count: usize,
}

#[derive(Debug, Clone)]
pub(in crate::sync) struct ResetContainerRow {
    pub(in crate::sync) id: String,
    pub(in crate::sync) parent_id: Option<String>,
}

#[derive(Debug, Clone)]
pub(in crate::sync) struct ResetDocumentRow {
    pub(in crate::sync) app_kind: String,
    pub(in crate::sync) local_id: String,
    pub(in crate::sync) document_id: Option<String>,
    pub(in crate::sync) recovery_document_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::sync) struct ResetPrincipalKey {
    pub(in crate::sync) principal_type: String,
    pub(in crate::sync) principal_id: String,
}

#[derive(Debug, Clone)]
pub(in crate::sync) struct RemoteSyncStateSnapshot {
    pub(in crate::sync) cleared_container_create_intent_count: usize,
    pub(in crate::sync) cleared_container_move_intent_count: usize,
    pub(in crate::sync) cleared_document_move_intent_count: usize,
    pub(in crate::sync) cleared_principal_policy_count: usize,
    pub(in crate::sync) cleared_sync_cursor_count: usize,
    pub(in crate::sync) container_ids: Vec<String>,
    pub(in crate::sync) container_rows: Vec<ResetContainerRow>,
    pub(in crate::sync) document_local_ids: Vec<String>,
    pub(in crate::sync) document_projection_containers: StringMap<Option<String>>,
    pub(in crate::sync) document_rows: Vec<ResetDocumentRow>,
    pub(in crate::sync) old_document_ids: Vec<String>,
    pub(in crate::sync) principal_keys: Vec<ResetPrincipalKey>,
}

#[derive(Debug, Clone)]
pub(in crate::sync) struct PurgeReplacementIdMaps {
    pub(in crate::sync) container_ids: StringMap<String>,
    pub(in crate::sync) document_local_id_remaps: StringMap<String>,
    pub(in crate::sync) document_recovery_ids: StringMap<String>,
}

/// Shared snapshot, replacement-ID maps, and wall-clock timestamp threaded
/// across remote-reset document/container rebind and republish steps.
pub(in crate::sync) struct ResetExecutionContext<'a> {
    pub(in crate::sync) snapshot: &'a RemoteSyncStateSnapshot,
    pub(in crate::sync) replacement_ids: Option<&'a PurgeReplacementIdMaps>,
    pub(in crate::sync) existing_container_ids: Option<&'a StringSet>,
    pub(in crate::sync) doc_targets: Option<&'a StringMap<String>>,
    pub(in crate::sync) now_iso: &'a str,
}

pub(in crate::sync) fn col_text(row: &SqlRow, col: &str) -> Option<String> {
    match row.columns.get(col) {
        Some(SqlValue::Text(s)) => Some(s.clone()),
        _ => None,
    }
}

/// Deletes the rows that meet `condition` from each of `tables`.
pub(in crate::sync) fn delete_from<S: StoragePort + ?Sized>(
    tx: &mut S,
    tables: &[&str],
    condition: &str,
    values: &[&str],
) -> Result<(), SyncError> {
    for table in tables {
        let sql = format!(r#"DELETE FROM "{table}" WHERE {condition}"#);
        exec_sql(
            tx,
            &sql,
            values.iter().copied().map(SqlValue::from).collect(),
        )?;
    }
    Ok(())
}

pub(in crate::sync) fn col_i64(row: &SqlRow, col: &str) -> Option<i64> {
    match row.columns.get(col) {
        Some(SqlValue::Integer(n)) => Some(*n),
        _ => None,
    }
}

pub(in crate::sync) fn is_remote_reset_sync_cursor(
    container_ids: &StringSet,
    lane_kind: &str,
    lane_id: &str,
) -> bool {
    if CONTAINER_ID_LANES.contains(&lane_kind) {
        return container_ids.contains(lane_id);
    }
    if lane_kind != CONTAINER_PARENT_LANE {
        return false;
    }
    if lane_id == ROOT_LANE_ID {
        return true;
    }
    lane_id
        .strip_prefix(PARENT_LANE_PREFIX)
        .is_some_and(|cid| container_ids.contains(cid))
}

fn load_container_scope<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
) -> Result<(Vec<String>, Vec<ResetContainerRow>), SyncError> {
    let live = exec_sql(
        tx,
        r#"SELECT "id", "parent_id" FROM "containers" WHERE "organization_id" = ?1"#,
        binds![organization_id],
    )?;
    let mut container_rows = Vec::with_capacity(live.rows.len());
    let mut id_set = StringSet::new();
    for row in &live.rows {
        if let Some(id) = col_text(row, "id").filter(|s| !s.is_empty()) {
            let parent_id = col_text(row, "parent_id").filter(|s| !s.is_empty());
            let _ = id_set.insert(id.clone());
            container_rows.push(ResetContainerRow { id, parent_id });
        }
    }
    let dormant = exec_sql(
        tx,
        r#"SELECT "container_id" FROM "dormant_container_metadata" WHERE "organization_id" = ?1"#,
        binds![organization_id],
    )?;
    for row in &dormant.rows {
        if let Some(id) = col_text(row, "container_id").filter(|s| !s.is_empty()) {
            let _ = id_set.insert(id);
        }
    }
    Ok((id_set.into_iter().collect(), container_rows))
}

struct LoadedDocumentScope {
    document_local_ids: Vec<String>,
    document_projection_containers: StringMap<Option<String>>,
    document_rows: Vec<ResetDocumentRow>,
    old_document_ids: Vec<String>,
}

fn load_document_scope<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
    container_id_set: &StringSet,
) -> Result<LoadedDocumentScope, SyncError> {
    let placements = exec_sql(
        tx,
        r#"SELECT "container_id", "document_id" FROM "document_container_projection""#,
        Vec::new(),
    )?;
    let mut linked_doc_ids = StringSet::new();
    for row in &placements.rows {
        if let (Some(cid), Some(did)) =
            (col_text(row, "container_id"), col_text(row, "document_id"))
            && container_id_set.contains(&cid)
        {
            let _ = linked_doc_ids.insert(did);
        }
    }
    let projections = exec_sql(
        tx,
        r#"SELECT "local_id", "document_id", "container_id", "organization_id" FROM "document_projection""#,
        Vec::new(),
    )?;
    let mut projected_local_ids = StringSet::new();
    let mut proj_containers_all: StringMap<Option<String>> = StringMap::new();
    for row in &projections.rows {
        let Some(local_id) = col_text(row, "local_id").filter(|s| !s.is_empty()) else {
            continue;
        };
        let doc_id = col_text(row, "document_id");
        let cid = col_text(row, "container_id");
        let oid = col_text(row, "organization_id");
        let in_scope = cid.as_deref().is_some_and(|c| container_id_set.contains(c))
            || oid.as_deref() == Some(organization_id)
            || doc_id
                .as_deref()
                .is_some_and(|d| linked_doc_ids.contains(d));
        if in_scope {
            let _ = projected_local_ids.insert(local_id.clone());
        }
        let _ = proj_containers_all.insert(local_id, cid);
    }
    let docs = exec_sql(
        tx,
        r#"SELECT "app_kind", "local_id", "document_id", "recovery_document_id" FROM "documents""#,
        Vec::new(),
    )?;
    let mut document_rows = Vec::new();
    let mut local_id_set = StringSet::new();
    let mut old_doc_set = StringSet::new();
    for row in &docs.rows {
        let (Some(app_kind), Some(local_id)) =
            (col_text(row, "app_kind"), col_text(row, "local_id"))
        else {
            continue;
        };
        let document_id = col_text(row, "document_id");
        let recovery_document_id = col_text(row, "recovery_document_id");
        let in_scope = (app_kind == CONTAINER_METADATA_APP_KIND
            && container_id_set.contains(&local_id))
            || (app_kind == DOCUMENTS_APP_KIND && projected_local_ids.contains(&local_id))
            || document_id
                .as_deref()
                .is_some_and(|d| linked_doc_ids.contains(d));
        if !in_scope {
            continue;
        }
        if app_kind == DOCUMENTS_APP_KIND {
            let _ = local_id_set.insert(local_id.clone());
        }
        if let Some(ref did) = document_id {
            let _ = old_doc_set.insert(did.clone());
        }
        document_rows.push(ResetDocumentRow {
            app_kind,
            local_id,
            document_id,
            recovery_document_id,
        });
    }
    let mut document_projection_containers = StringMap::new();
    for lid in &local_id_set {
        if let Some(cid) = proj_containers_all.get(lid) {
            let _ = document_projection_containers.insert(lid.clone(), cid.clone());
        }
    }
    Ok(LoadedDocumentScope {
        document_local_ids: local_id_set.into_iter().collect(),
        document_projection_containers,
        document_rows,
        old_document_ids: old_doc_set.into_iter().collect(),
    })
}

fn load_principal_scope<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
) -> Result<(usize, Vec<ResetPrincipalKey>), SyncError> {
    let ownership = exec_sql(
        tx,
        r#"SELECT "principal_type", "principal_id", "organization_id" FROM "principal_policy_checkpoints""#,
        Vec::new(),
    )?;
    let mut owners: StringMap<StringMap<String>> = StringMap::new();
    let mut keys: StringMap<StringSet> = StringMap::new();
    if let Some(org_keys) = keys.get_or_insert_default("organization") {
        let _ = org_keys.insert_str(organization_id);
    }
    for row in &ownership.rows {
        let (Some(ptype), Some(pid)) = (
            col_text(row, "principal_type"),
            col_text(row, "principal_id"),
        ) else {
            continue;
        };
        if ptype != "group" && ptype != "organization" {
            return Err(SyncError::protocol(
                "Principal policy cache ownership has an invalid principal type",
            ));
        }
        let oid = col_text(row, "organization_id")
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SyncError::protocol(
                    "Principal policy cache ownership requires a local database reset",
                )
            })?;
        if let Some(by_id) = owners.get_or_insert_default(&ptype) {
            let _ = by_id.insert(pid.clone(), oid.clone());
        }
        if oid == organization_id
            && let Some(by_id) = keys.get_or_insert_default(&ptype)
        {
            let _ = by_id.insert(pid);
        }
    }

    let current_policies = exec_sql(
        tx,
        r#"SELECT "principal_type", "principal_id" FROM "principal_policy_bundles" WHERE "is_current" = 1"#,
        Vec::new(),
    )?;
    let mut current_pairs = Vec::with_capacity(current_policies.rows.len());
    for row in &current_policies.rows {
        if let (Some(pt), Some(pid)) = (
            col_text(row, "principal_type"),
            col_text(row, "principal_id"),
        ) {
            assert_policy_cache_owned(&pt, &pid, owners.get(&pt).and_then(|m| m.get(&pid)))?;
            current_pairs.push((pt, pid));
        }
    }
    for sql in [
        r#"SELECT DISTINCT "principal_type", "principal_id" FROM "principal_policy_bundles""#,
        r#"SELECT DISTINCT "principal_type", "principal_id" FROM "principal_policy_bundle_references""#,
    ] {
        let res = exec_sql(tx, sql, Vec::new())?;
        for row in &res.rows {
            if let (Some(pt), Some(pid)) = (
                col_text(row, "principal_type"),
                col_text(row, "principal_id"),
            ) {
                assert_policy_cache_owned(&pt, &pid, owners.get(&pt).and_then(|m| m.get(&pid)))?;
            }
        }
    }
    let cleared_policy_count = current_pairs
        .iter()
        .filter(|(pt, pid)| keys.get(pt).is_some_and(|ids| ids.contains(pid)))
        .count();
    let mut key_vec = Vec::new();
    for (principal_type, ids) in keys.into_sorted_vec() {
        for principal_id in ids.into_vec() {
            key_vec.push(ResetPrincipalKey {
                principal_type: principal_type.clone(),
                principal_id,
            });
        }
    }
    Ok((cleared_policy_count, key_vec))
}

fn assert_policy_cache_owned(
    principal_type: &str,
    principal_id: &str,
    owner: Option<&String>,
) -> Result<(), SyncError> {
    if principal_type == "group" && owner.is_none() {
        return Err(SyncError::protocol(
            "Unowned group policy cache requires a local database reset before organization purge",
        ));
    }
    if principal_type != "group" && principal_type != "organization" {
        return Err(SyncError::protocol(
            "Principal policy cache has an invalid principal type",
        ));
    }
    if principal_type == "organization" && owner.is_some_and(|o| o != principal_id) {
        return Err(SyncError::protocol(
            "Organization policy cache ownership does not match its identity",
        ));
    }
    Ok(())
}

pub(in crate::sync) fn load_remote_sync_state_snapshot<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
) -> Result<RemoteSyncStateSnapshot, SyncError> {
    let (container_ids, container_rows) = load_container_scope(tx, organization_id)?;
    let container_id_set: StringSet =
        tearleads_core::canonical::StringSet::from_iter(container_ids.iter().cloned());
    let doc_scope = load_document_scope(tx, organization_id, &container_id_set)?;
    let doc_local_set: StringSet = tearleads_core::canonical::StringSet::from_iter(
        doc_scope.document_local_ids.iter().cloned(),
    );
    let (cleared_principal_policy_count, principal_keys) =
        load_principal_scope(tx, organization_id)?;

    let intents = exec_sql(
        tx,
        r#"SELECT "lane", "subject_id", "local_id" FROM "local_intents""#,
        Vec::new(),
    )?;
    let mut cleared_create = 0_usize;
    let mut cleared_move = 0_usize;
    let mut cleared_doc_move = 0_usize;
    for row in &intents.rows {
        let Some(lane) = col_text(row, "lane") else {
            continue;
        };
        let subject_id = col_text(row, "subject_id").unwrap_or_default();
        let local_id = col_text(row, "local_id");
        match lane.as_str() {
            "container.create" if container_id_set.contains(&subject_id) => cleared_create += 1,
            "container.move" if container_id_set.contains(&subject_id) => cleared_move += 1,
            "document.placement"
                if local_id
                    .as_deref()
                    .is_some_and(|l| doc_local_set.contains(l)) =>
            {
                cleared_doc_move += 1;
            }
            _ => {}
        }
    }

    let cursors = exec_sql(
        tx,
        r#"SELECT "lane_kind", "lane_id" FROM "container_sync_watermarks""#,
        Vec::new(),
    )?;
    let cleared_sync_cursor_count = cursors
        .rows
        .iter()
        .filter(|row| {
            let (Some(k), Some(l)) = (col_text(row, "lane_kind"), col_text(row, "lane_id")) else {
                return false;
            };
            is_remote_reset_sync_cursor(&container_id_set, &k, &l)
        })
        .count();

    Ok(RemoteSyncStateSnapshot {
        cleared_container_create_intent_count: cleared_create,
        cleared_container_move_intent_count: cleared_move,
        cleared_document_move_intent_count: cleared_doc_move,
        cleared_principal_policy_count,
        cleared_sync_cursor_count,
        container_ids,
        container_rows,
        document_local_ids: doc_scope.document_local_ids,
        document_projection_containers: doc_scope.document_projection_containers,
        document_rows: doc_scope.document_rows,
        old_document_ids: doc_scope.old_document_ids,
        principal_keys,
    })
}
