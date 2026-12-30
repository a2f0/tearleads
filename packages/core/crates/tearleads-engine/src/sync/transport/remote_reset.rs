//! Atomic local SQLite remote-sync reset and purged personal-organization
//! replacement rebind (`clear_remote_sync_state`), porting `remoteReset.ts`.

use tearleads_client::ports::{RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    is_container_binding_superseded, record_superseded_container_binding,
};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::transport::remote_reset_clear::clear_derived_remote_tables;
use crate::sync::transport::remote_reset_plans::{
    build_purge_replacement_id_maps, build_reset_plans, queue_republish_work,
};
use crate::sync::transport::remote_reset_remap::{
    MergedContainerMetadataProjection, MergedIconPatch, find_existing_replacement_container_ids,
    merge_pre_hydrated_replacement_documents, remap_archived_canonical_document_local_ids,
    reset_metadata_rows_with_replacement,
};
use crate::sync::transport::remote_reset_scope::{
    CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND, PurgeReplacementIdMaps,
    RemoteSyncStateSnapshot, ResetContainerRow, load_remote_sync_state_snapshot,
};
pub use crate::sync::transport::remote_reset_scope::{
    ClearRemoteSyncStateResult, RemoteResetInput, RemoteResetReplacement,
};

/// Refuses a replacement that is the organization itself, or one that this device has left.
/// All its folders would count as left, and could never be listed again.
fn refuse_left_replacement<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &RemoteResetInput,
) -> Result<(), SyncError> {
    let Some(new) = input.replacement.as_ref() else {
        return Ok(());
    };
    let is_itself = new.organization_id == input.organization_id;
    let (root, organization) = (&new.root_container_id, &new.organization_id);
    if is_itself || is_container_binding_superseded(storage, root, organization)? {
        return Err(SyncError::protocol(
            "the replacement is an organization that was left",
        ));
    }
    Ok(())
}

/// Clears server-derived sync state for `input.organization_id`, optionally
/// rebinding surviving local containers, documents, and attachments to a fresh
/// replacement organization under deterministic HKDF replacement IDs, and
/// queues all surviving local data for republish inside one SQLite `SAVEPOINT`.
///
/// Trust checkpoints (`principal_policy_checkpoints`, `access_manifest_checkpoints`,
/// `document_purge_checkpoints`, `trusted_user_identity_pins`,
/// `organization_observed_identity_pins`, `transparency_log_pins`) survive reset.
///
/// # Errors
/// Returns [`SyncError`] if the replacement is the organization itself or one that this
/// device has left, on invalid principal cache ownership, ID collision with another
/// organization, CRDT decode failure, RNG failure, or storage error.
pub fn clear_remote_sync_state<S, R>(
    storage: &mut S,
    rng: &mut R,
    input: &RemoteResetInput,
    now_iso: &str,
) -> Result<ClearRemoteSyncStateResult, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    refuse_left_replacement(storage, input)?;
    run_sync_savepoint(storage, "clear_remote_sync_state", |tx| {
        let snapshot = load_remote_sync_state_snapshot(tx, &input.organization_id)?;
        let plans = build_reset_plans(tx, &snapshot.document_rows)?;
        let replacement_ids = input
            .replacement
            .as_ref()
            .map(|r| {
                build_purge_replacement_id_maps(&snapshot.container_ids, &snapshot.document_rows, r)
            })
            .transpose()?;

        clear_derived_remote_tables(tx, &input.organization_id, &snapshot)?;

        let (existing_container_ids, merged_doc_targets) = if let (Some(rep), Some(ids)) =
            (input.replacement.as_ref(), replacement_ids.as_ref())
        {
            let target_cids: Vec<String> = ids.container_ids.values().cloned().collect();
            let existing_cids = if target_cids.is_empty() {
                None
            } else {
                Some(find_existing_replacement_container_ids(
                    tx,
                    &rep.organization_id,
                    &target_cids,
                )?)
            };
            let merged_docs = if ids.document_recovery_ids.is_empty() {
                None
            } else {
                Some(merge_pre_hydrated_replacement_documents(
                    tx,
                    rng,
                    &rep.organization_id,
                    &ids.document_recovery_ids,
                    now_iso,
                )?)
            };
            (existing_cids, merged_docs)
        } else {
            (None, None)
        };

        let target_org_id = input
            .replacement
            .as_ref()
            .map_or(&input.organization_id, |r| &r.organization_id);
        let merged_container_meta = reset_document_server_identity(
            tx,
            rng,
            &snapshot,
            target_org_id,
            replacement_ids.as_ref(),
            existing_container_ids.as_ref(),
            merged_doc_targets.as_ref(),
            now_iso,
        )?;
        reset_container_server_identity(
            tx,
            input,
            &snapshot,
            replacement_ids.as_ref(),
            existing_container_ids.as_ref(),
            &merged_container_meta,
            now_iso,
        )?;

        let effective_doc_targets = if let Some(ids) = replacement_ids
            .as_ref()
            .filter(|m| !m.document_local_id_remaps.is_empty())
        {
            Some(remap_archived_canonical_document_local_ids(
                tx,
                &ids.document_local_id_remaps,
                merged_doc_targets.as_ref(),
            )?)
        } else {
            merged_doc_targets
        };

        let queued_container_create_count = queue_republish_work(
            tx,
            rng,
            input,
            &snapshot,
            &plans,
            replacement_ids.as_ref(),
            existing_container_ids.as_ref(),
            effective_doc_targets.as_ref(),
            now_iso,
        )?;

        Ok(ClearRemoteSyncStateResult {
            cleared_container_create_intent_count: snapshot.cleared_container_create_intent_count,
            cleared_container_move_intent_count: snapshot.cleared_container_move_intent_count,
            cleared_document_move_intent_count: snapshot.cleared_document_move_intent_count,
            cleared_principal_policy_count: snapshot.cleared_principal_policy_count,
            cleared_sync_cursor_count: snapshot.cleared_sync_cursor_count,
            queued_attachment_upload_count: plans.attachment_uploads.len(),
            queued_container_create_count,
            queued_document_update_count: plans.document_updates.len(),
            reset_container_count: snapshot.container_rows.len(),
            reset_document_count: snapshot.document_rows.len(),
        })
    })
}

pub(in crate::sync) const RESET_DOC_COMMON_COLS: &str = r#""access_epoch" = 1, "access_state_hash" = NULL, "committed_version" = NULL, "content_key_bundle" = NULL, "document_id" = NULL, "document_kek_targets" = NULL, "document_manifest_bundle" = NULL, "last_commit_lsn" = NULL, "pull_continuation" = NULL, "sync_failure_code" = NULL, "sync_failure_message" = NULL, "sync_failure_attempted_at" = NULL, "create_target_container_ids" = NULL, "attachment_repair_requested_at" = NULL"#;

#[allow(clippy::too_many_arguments)]
fn reset_document_server_identity<S, R>(
    tx: &mut S,
    rng: &mut R,
    snapshot: &RemoteSyncStateSnapshot,
    target_org_id: &str,
    replacement_ids: Option<&PurgeReplacementIdMaps>,
    existing_container_ids: Option<&StringSet>,
    merged_doc_targets: Option<&StringMap<String>>,
    now_iso: &str,
) -> Result<StringMap<MergedContainerMetadataProjection>, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut by_kind: StringMap<Vec<String>> = StringMap::new();
    for row in &snapshot.document_rows {
        if row.app_kind == DOCUMENTS_APP_KIND
            && merged_doc_targets.is_some_and(|m| m.contains_key(&row.local_id))
        {
            continue;
        }
        if let Some(ids) = by_kind.get_or_insert_default(&row.app_kind) {
            ids.push(row.local_id.clone());
        }
    }
    let mut merged_meta = StringMap::new();
    for (app_kind, local_ids) in by_kind.into_sorted_vec() {
        if app_kind == CONTAINER_METADATA_APP_KIND
            && let Some(rep_ids) = replacement_ids
        {
            merged_meta = reset_metadata_rows_with_replacement(
                tx,
                rng,
                existing_container_ids,
                &local_ids,
                &rep_ids.container_ids,
                now_iso,
            )?;
            continue;
        }
        for lid in &local_ids {
            let (rec_expr, bindings) = if app_kind == DOCUMENTS_APP_KIND
                && let Some(rep_ids) = replacement_ids
            {
                let next_rec = rep_ids.document_recovery_ids.get(lid).cloned();
                let next_salt = random_uuid_v4(rng)?;
                (
                    r#""recovery_document_id" = ?4, "peer_salt" = ?5"#,
                    vec![
                        SqlValue::Text(now_iso.to_owned()),
                        SqlValue::Text(app_kind.clone()),
                        SqlValue::Text(lid.clone()),
                        next_rec.map_or(SqlValue::Null, SqlValue::Text),
                        SqlValue::Text(next_salt),
                    ],
                )
            } else {
                (
                    r#""recovery_document_id" = COALESCE("document_id", "recovery_document_id")"#,
                    vec![
                        SqlValue::Text(now_iso.to_owned()),
                        SqlValue::Text(app_kind.clone()),
                        SqlValue::Text(lid.clone()),
                    ],
                )
            };
            tx.exec(&SqlQuery {
                sql: format!(
                    r#"UPDATE "documents" SET {RESET_DOC_COMMON_COLS}, {rec_expr}, "updated_at" = ?1 WHERE "app_kind" = ?2 AND "local_id" = ?3"#
                ),
                bindings,
            })?;
        }
    }
    reset_document_projection_rows(
        tx,
        snapshot,
        target_org_id,
        replacement_ids,
        merged_doc_targets,
    )?;
    Ok(merged_meta)
}

fn reset_document_projection_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    snapshot: &RemoteSyncStateSnapshot,
    target_org_id: &str,
    replacement_ids: Option<&PurgeReplacementIdMaps>,
    merged_doc_targets: Option<&StringMap<String>>,
) -> Result<(), SyncError> {
    for lid in &snapshot.document_local_ids {
        if merged_doc_targets.is_some_and(|m| m.contains_key(lid)) {
            continue;
        }
        if let Some(rep_ids) = replacement_ids {
            let old_cid = snapshot
                .document_projection_containers
                .get(lid)
                .and_then(|opt| opt.as_deref());
            let next_cid = old_cid.map(|c| {
                rep_ids
                    .container_ids
                    .get(c)
                    .cloned()
                    .unwrap_or_else(|| c.to_owned())
            });
            tx.exec(&SqlQuery {
                sql: r#"UPDATE "document_projection"
                        SET "container_id" = ?1, "document_id" = NULL, "organization_id" = ?2
                        WHERE "local_id" = ?3"#
                    .to_owned(),
                bindings: vec![
                    next_cid.map_or(SqlValue::Null, SqlValue::Text),
                    SqlValue::Text(target_org_id.to_owned()),
                    SqlValue::Text(lid.clone()),
                ],
            })?;
        } else {
            tx.exec(&SqlQuery {
                sql: r#"UPDATE "document_projection"
                        SET "document_id" = NULL, "organization_id" = ?1
                        WHERE "local_id" = ?2"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(target_org_id.to_owned()),
                    SqlValue::Text(lid.clone()),
                ],
            })?;
        }
    }
    Ok(())
}

fn reset_container_server_identity<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &RemoteResetInput,
    snapshot: &RemoteSyncStateSnapshot,
    replacement_ids: Option<&PurgeReplacementIdMaps>,
    existing_container_ids: Option<&StringSet>,
    merged_meta: &StringMap<MergedContainerMetadataProjection>,
    now_iso: &str,
) -> Result<(), SyncError> {
    let Some((rep, rep_ids)) = input.replacement.as_ref().zip(replacement_ids) else {
        for row in &snapshot.container_rows {
            tx.exec(&SqlQuery {
                sql: r#"UPDATE "containers"
                        SET "metadata_document_id" = NULL, "organization_id" = ?1,
                            "server_created_at" = NULL, "server_updated_at" = NULL, "local_updated_at" = ?2
                        WHERE "id" = ?3"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(input.organization_id.clone()),
                    SqlValue::Text(now_iso.to_owned()),
                    SqlValue::Text(row.id.clone()),
                ],
            })?;
        }
        return Ok(());
    };
    // The organization itself counts too, for the folders that this device did not hold.
    for left in snapshot
        .container_ids
        .iter()
        .chain([&input.organization_id])
    {
        record_superseded_container_binding(tx, left, &input.organization_id, now_iso)?;
    }
    let mut remapped_rows: Vec<&ResetContainerRow> = Vec::new();
    for row in &snapshot.container_rows {
        let target_id = rep_ids.container_ids.get(&row.id).unwrap_or(&row.id);
        if existing_container_ids.is_some_and(|set| set.contains(target_id)) {
            tx.exec(&SqlQuery {
                sql: r#"DELETE FROM "containers" WHERE "id" = ?1"#.to_owned(),
                bindings: vec![SqlValue::Text(row.id.clone())],
            })?;
        } else {
            remapped_rows.push(row);
        }
    }
    for batch in remapped_rows.chunks(40) {
        remap_containers_batch(tx, batch, rep, &rep_ids.container_ids, now_iso)?;
    }
    for (cid, proj) in merged_meta {
        if let Some(ref name) = proj.name {
            tx.exec(&SqlQuery {
                sql: r#"UPDATE "containers" SET "display_name" = ?1, "local_updated_at" = ?2 WHERE "id" = ?3"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(name.clone()),
                    SqlValue::Text(now_iso.to_owned()),
                    SqlValue::Text(cid.clone()),
                ],
            })?;
        }
        match &proj.icon {
            MergedIconPatch::Unchanged => {}
            MergedIconPatch::Clear => {
                tx.exec(&SqlQuery {
                    sql: r#"UPDATE "containers" SET "icon" = NULL, "local_updated_at" = ?1 WHERE "id" = ?2"#
                        .to_owned(),
                    bindings: vec![
                        SqlValue::Text(now_iso.to_owned()),
                        SqlValue::Text(cid.clone()),
                    ],
                })?;
            }
            MergedIconPatch::Set(icon_val) => {
                tx.exec(&SqlQuery {
                    sql: r#"UPDATE "containers" SET "icon" = ?1, "local_updated_at" = ?2 WHERE "id" = ?3"#
                        .to_owned(),
                    bindings: vec![
                        SqlValue::Text(icon_val.clone()),
                        SqlValue::Text(now_iso.to_owned()),
                        SqlValue::Text(cid.clone()),
                    ],
                })?;
            }
        }
    }
    Ok(())
}

fn remap_containers_batch<S: StoragePort + ?Sized>(
    tx: &mut S,
    batch: &[&ResetContainerRow],
    replacement: &RemoteResetReplacement,
    rep_container_ids: &StringMap<String>,
    now_iso: &str,
) -> Result<(), SyncError> {
    if batch.is_empty() {
        return Ok(());
    }
    let mut id_cases = Vec::with_capacity(batch.len());
    let mut parent_cases = Vec::with_capacity(batch.len());
    let mut bindings = Vec::with_capacity(batch.len() * 5 + 2);
    for row in batch {
        let next_id = rep_container_ids.get(&row.id).unwrap_or(&row.id);
        let next_parent = match row.parent_id.as_deref() {
            None => replacement.root_container_id.as_str(),
            Some(pid) => rep_container_ids.get(pid).map_or(pid, String::as_str),
        };
        let p_when = bindings.len() + 1;
        bindings.push(SqlValue::Text(row.id.clone()));
        let p_id = bindings.len() + 1;
        bindings.push(SqlValue::Text(next_id.clone()));
        let p_parent = bindings.len() + 1;
        bindings.push(SqlValue::Text(next_parent.to_owned()));
        id_cases.push(format!("WHEN ?{p_when} THEN ?{p_id}"));
        parent_cases.push(format!("WHEN ?{p_when} THEN ?{p_parent}"));
    }
    let p_org = bindings.len() + 1;
    bindings.push(SqlValue::Text(replacement.organization_id.clone()));
    let p_now = bindings.len() + 1;
    bindings.push(SqlValue::Text(now_iso.to_owned()));
    let mut in_parts = Vec::with_capacity(batch.len());
    for row in batch {
        let p = bindings.len() + 1;
        bindings.push(SqlValue::Text(row.id.clone()));
        in_parts.push(format!("?{p}"));
    }
    tx.exec(&SqlQuery {
        sql: format!(
            r#"UPDATE "containers" SET
               "id" = CASE "id" {} ELSE "id" END,
               "parent_id" = CASE "id" {} ELSE "parent_id" END,
               "metadata_document_id" = NULL, "organization_id" = ?{p_org},
               "system_slot" = NULL, "server_created_at" = NULL,
               "server_updated_at" = NULL, "local_updated_at" = ?{p_now}
               WHERE "id" IN ({})"#,
            id_cases.join(" "),
            parent_cases.join(" "),
            in_parts.join(", ")
        ),
        bindings,
    })?;
    Ok(())
}

#[inline(never)]
fn exec_sync_savepoint_sql<S: StoragePort + ?Sized>(
    storage: &mut S,
    prefix: &str,
    name: &str,
) -> Result<(), SyncError> {
    let _ = storage.exec(&SqlQuery {
        sql: format!("{prefix} {name}"),
        bindings: Vec::new(),
    })?;
    Ok(())
}

#[inline(never)]
fn abort_sync_savepoint<S: StoragePort + ?Sized>(storage: &mut S, name: &str) {
    let _ = exec_sync_savepoint_sql(storage, "ROLLBACK TO SAVEPOINT", name);
    let _ = exec_sync_savepoint_sql(storage, "RELEASE SAVEPOINT", name);
}

/// Runs `work`, and undoes all its writes if it fails.
pub(in crate::sync) fn run_sync_savepoint<S, T, F>(
    storage: &mut S,
    name: &str,
    work: F,
) -> Result<T, SyncError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut S) -> Result<T, SyncError>,
{
    exec_sync_savepoint_sql(storage, "SAVEPOINT", name)?;
    match work(storage) {
        Ok(val) => {
            exec_sync_savepoint_sql(storage, "RELEASE SAVEPOINT", name)?;
            Ok(val)
        }
        Err(err) => {
            abort_sync_savepoint(storage, name);
            Err(err)
        }
    }
}
