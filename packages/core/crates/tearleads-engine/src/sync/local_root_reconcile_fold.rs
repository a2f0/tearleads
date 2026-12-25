//! Atomic SQLite local-container folding and verified root/system container
//! reconciliation entry points for [`super::local_root_reconcile`].

use std::collections::VecDeque;
use tearleads_core::canonical::StringSet;

use tearleads_client::ports::{ClockPort, HttpPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, VerifiedSessionRoot, list_all_containers, upsert_verified_session_root,
};
use tearleads_client::repos::documents::{
    delete_document_local_records, find_document_by_server_id,
};
use tearleads_client::repos::merged_places::follow_merged_folder;
use tearleads_client::repos::search::delete_container_search_entry;
use tearleads_client::repos::watermarks::{ContainerSyncLane, delete_container_sync_watermark};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::auth::derive_stable_document_id;
use crate::editing::{CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND};

use self::merged_places::place_that_only_the_user_reads;
use super::SyncError;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_doc_adopt_cleanup::discard_unedited_auto_self_contact_duplicate;
use super::executor_trust::fetch_and_verify_container_projection;
use super::http::SyncHttpClient;
use super::local_root_reconcile::{
    require_personal_root, verify_root_reconciliation_target, verify_system_reconciliation_target,
};
use super::projections_wire::HeldProjectionCitations;
use super::session_root::proof::record_personal_root_proof_if_root;
use super::session_root::require_own_identity_pin;

#[path = "merged_places.rs"]
mod merged_places;

fn collect_local_descendant_ids(
    all: &[ContainerRecord],
    root_id: &str,
) -> (Vec<String>, Vec<String>) {
    let mut children_by_parent: tearleads_core::canonical::StringMap<Vec<&ContainerRecord>> =
        tearleads_core::canonical::StringMap::new();
    for ctr in all {
        if let Some(ref pid) = ctr.parent_id
            && let Some(kids) = children_by_parent.get_or_insert_default(pid)
        {
            kids.push(ctr);
        }
    }
    let mut direct_children = Vec::new();
    let mut all_local_descendants = Vec::new();
    let mut visited: StringSet =
        tearleads_core::canonical::StringSet::from_iter([root_id.to_owned()]);
    let mut queue = VecDeque::from([root_id]);
    while let Some(cur) = queue.pop_front() {
        let Some(kids) = children_by_parent.get(cur) else {
            continue;
        };
        for kid in kids {
            if !visited.insert(kid.id.clone()) {
                continue;
            }
            if cur == root_id {
                direct_children.push(kid.id.clone());
            }
            if kid.server_created_at.is_none() {
                all_local_descendants.push(kid.id.clone());
            }
            queue.push_back(kid.id.as_str());
        }
    }
    (direct_children, all_local_descendants)
}

/// Atomically reparents children, reassigns documents/contacts/intents, and
/// deletes `local_container_id` inside the caller's active savepoint.
///
/// # Errors
/// Returns [`SyncError`] on SQLite failure.
pub fn reconcile_local_container_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_container_id: &str,
    remote_container_id: &str,
    remote_org_id: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    if local_container_id == remote_container_id {
        return Ok(());
    }
    reparent_local_container_descendants(
        tx,
        local_container_id,
        remote_container_id,
        remote_org_id,
        now_iso,
    )?;
    rehome_local_container_intents(tx, local_container_id, remote_container_id, now_iso)?;
    prune_local_auto_self_contact_duplicates(tx, local_container_id, remote_container_id)?;
    reassign_local_container_projections(
        tx,
        local_container_id,
        remote_container_id,
        remote_org_id,
        now_iso,
    )?;
    delete_folded_local_container_records(tx, local_container_id)
}

fn reparent_local_container_descendants<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_container_id: &str,
    remote_container_id: &str,
    remote_org_id: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    let all = list_all_containers(tx)?;
    let (direct_children, all_local_descendants) =
        collect_local_descendant_ids(&all, local_container_id);
    for desc_id in &all_local_descendants {
        let _ = tx.exec(&SqlQuery {
            sql: r#"UPDATE "containers"
                    SET organization_id = ?2, local_updated_at = ?3
                    WHERE id = ?1 AND server_created_at IS NULL"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(desc_id.clone()),
                SqlValue::Text(remote_org_id.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
            ],
        })?;
    }
    for child_id in &direct_children {
        let _ = tx.exec(&SqlQuery {
            sql: r#"UPDATE "containers"
                    SET parent_id = ?2, organization_id = ?3, local_updated_at = ?4
                    WHERE id = ?1"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(child_id.clone()),
                SqlValue::Text(remote_container_id.to_owned()),
                SqlValue::Text(remote_org_id.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
            ],
        })?;
    }
    Ok(())
}

fn rehome_local_container_intents<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_container_id: &str,
    remote_container_id: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    // Re-home queued local intents targeting the folded local container.
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "local_intents"
                SET target_container_id = ?2,
                    failure_code = CASE WHEN failure_code = 'foreign_container_create' THEN failure_code ELSE NULL END,
                    last_error = CASE WHEN failure_code = 'foreign_container_create' THEN last_error ELSE NULL END,
                    hold_kind = NULL,
                    hold_since = NULL,
                    sync_status = CASE WHEN failure_code = 'foreign_container_create' THEN sync_status ELSE 'pending' END,
                    updated_at = ?3
                WHERE target_container_id = ?1"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_container_id.to_owned()),
            SqlValue::Text(remote_container_id.to_owned()),
            SqlValue::Text(now_iso.to_owned()),
        ],
    })?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"INSERT OR IGNORE INTO "document_intent_link_targets"
                  (intent_id, container_id, operation)
                SELECT intent_id, ?2, operation
                FROM "document_intent_link_targets"
                WHERE container_id = ?1"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_container_id.to_owned()),
            SqlValue::Text(remote_container_id.to_owned()),
        ],
    })?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"DELETE FROM "document_intent_link_targets" WHERE container_id = ?1"#.to_owned(),
        bindings: vec![SqlValue::Text(local_container_id.to_owned())],
    })?;
    Ok(())
}

fn prune_local_auto_self_contact_duplicates<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_container_id: &str,
    remote_container_id: &str,
) -> Result<(), SyncError> {
    // Prune any unedited local-only auto self-contact duplicate whose canonical
    // remote document already lives in `remote_container_id`.
    let local_self_rows = tx.exec(&SqlQuery {
        sql: r#"SELECT d.local_id
                FROM "documents" d
                LEFT JOIN "document_projection" p ON p.local_id = d.local_id
                WHERE d.app_kind = ?1
                  AND d.document_id IS NULL
                  AND d.local_id LIKE 'self_contact_v1_%'
                  AND (
                    p.container_id = ?2
                    OR EXISTS (
                      SELECT 1 FROM "document_container_projection" l
                      WHERE l.document_id = d.local_id AND l.container_id = ?2
                    )
                  )"#
        .to_owned(),
        bindings: vec![
            SqlValue::Text(DOCUMENTS_APP_KIND.to_owned()),
            SqlValue::Text(local_container_id.to_owned()),
        ],
    })?;
    for row in &local_self_rows.rows {
        let Some(SqlValue::Text(local_self_id)) = row.columns.get("local_id") else {
            continue;
        };
        let planned_id = derive_stable_document_id(local_self_id);
        if let Some(existing_remote) =
            find_document_by_server_id(tx, DOCUMENTS_APP_KIND, &planned_id)?
            && existing_remote.local_id != *local_self_id
        {
            let _ = discard_unedited_auto_self_contact_duplicate(
                tx,
                DOCUMENTS_APP_KIND,
                local_self_id,
                &existing_remote,
                remote_container_id,
            )?;
        }
    }
    Ok(())
}

fn reassign_local_container_projections<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_container_id: &str,
    remote_container_id: &str,
    remote_org_id: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    // Reassign documents and contacts linked to the folded local container.
    let _ = tx.exec(&SqlQuery {
        sql: r#"INSERT OR IGNORE INTO "document_container_projection"
                  (document_id, container_id, updated_at)
                SELECT document_id, ?2, ?3
                FROM "document_container_projection"
                WHERE container_id = ?1"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_container_id.to_owned()),
            SqlValue::Text(remote_container_id.to_owned()),
            SqlValue::Text(now_iso.to_owned()),
        ],
    })?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"DELETE FROM "document_container_projection" WHERE container_id = ?1"#.to_owned(),
        bindings: vec![SqlValue::Text(local_container_id.to_owned())],
    })?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "document_projection"
                SET container_id = ?2, organization_id = ?3, updated_at = ?4
                WHERE container_id = ?1"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_container_id.to_owned()),
            SqlValue::Text(remote_container_id.to_owned()),
            SqlValue::Text(remote_org_id.to_owned()),
            SqlValue::Text(now_iso.to_owned()),
        ],
    })?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "contact_projection"
                SET container_id = ?2, updated_at = ?3
                WHERE container_id = ?1"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_container_id.to_owned()),
            SqlValue::Text(remote_container_id.to_owned()),
            SqlValue::Text(now_iso.to_owned()),
        ],
    })?;
    Ok(())
}

fn delete_folded_local_container_records<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_container_id: &str,
) -> Result<(), SyncError> {
    // Remove the folded local-only container, its local intents, watermarks,
    // search entry, and local-only metadata document rows.
    let _ = tx.exec(&SqlQuery {
        sql: r#"DELETE FROM "local_intents"
                WHERE lane IN ('container.create', 'container.move')
                  AND subject_id = ?1"#
            .to_owned(),
        bindings: vec![SqlValue::Text(local_container_id.to_owned())],
    })?;
    let _ = delete_container_sync_watermark(
        tx,
        &ContainerSyncLane::Parent(Some(local_container_id.to_owned())),
    )?;
    let _ = delete_container_sync_watermark(
        tx,
        &ContainerSyncLane::Documents(local_container_id.to_owned()),
    )?;
    delete_container_search_entry(tx, local_container_id)?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"DELETE FROM "containers" WHERE id = ?1"#.to_owned(),
        bindings: vec![SqlValue::Text(local_container_id.to_owned())],
    })?;
    let _ = delete_document_local_records(tx, CONTAINER_METADATA_APP_KIND, local_container_id)?;
    Ok(())
}

/// The folder that takes in a folder of this device.
pub(crate) struct FoldTarget<'a> {
    pub(crate) container_id: &'a str,
    pub(crate) organization_id: &'a str,
    /// What was verified for it, to be recorded in the same step.
    pub(crate) verified: Option<&'a VerifiedSessionRoot>,
    /// What was written in the other folder goes along without a question if this is set:
    /// see `place_that_only_the_user_reads`.
    pub(crate) place: Option<&'a str>,
}

/// Folds `local_container_id` into `into` in one step.
///
/// # Errors
/// Returns [`SyncError`] on SQLite failure. Nothing has changed then.
pub(crate) fn fold_local_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_container_id: &str,
    into: &FoldTarget<'_>,
    now_iso: &str,
) -> Result<(), SyncError> {
    let mut inner_err: Option<SyncError> = None;
    let sp = run_in_savepoint(storage, "reconcile_local_container", |tx| {
        if let Some(verified) = into.verified {
            upsert_verified_session_root(tx, verified)?;
        }
        let merged = reconcile_local_container_in_tx(
            tx,
            local_container_id,
            into.container_id,
            into.organization_id,
            now_iso,
        )
        .and_then(|()| {
            if let Some(place) = into.place {
                follow_merged_folder(tx, local_container_id, into.container_id, place)?;
            }
            Ok(())
        });
        if let Err(err) = merged {
            let msg = err.to_string();
            inner_err = Some(err);
            return Err(RepoError::InvalidInput(msg));
        }
        Ok(())
    });
    match sp {
        Ok(()) => Ok(()),
        Err(repo_err) => Err(inner_err.unwrap_or_else(|| SyncError::from(repo_err))),
    }
}

#[allow(clippy::too_many_arguments)]
fn reconcile_verified_target<S, H, K, F>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    local_id: &str,
    remote_id: &str,
    now_iso: &str,
    verify: F,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    F: FnOnce(&serde_json::Value, &str) -> Result<VerifiedSessionRoot, SyncError>,
{
    let user_id = exec.author().signer_user_id.clone();
    require_own_identity_pin(storage, client.api_origin(), &user_id)?;
    let proj =
        fetch_and_verify_container_projection(exec, storage, client, held, remote_id, now_iso)?;
    let verified = verify(&proj, &user_id)?;
    let place = place_that_only_the_user_reads(&proj, &user_id, exec.group_policies());
    let into = FoldTarget {
        container_id: &verified.container_id,
        organization_id: &verified.organization_id,
        verified: Some(&verified),
        place: place.as_deref(),
    };
    fold_local_container(storage, local_id, &into, now_iso)?;
    record_personal_root_proof_if_root(
        storage,
        client.api_origin(),
        &proj,
        &verified,
        &user_id,
        now_iso,
    )
}

/// Fetches & cryptographically verifies `remote_root_id`, enforces that the
/// session user signed its epoch-1 `container.create` and that it is the root of a
/// personal organization, records `verified_session_roots`, and folds
/// `local_root_id` into `remote_root_id` atomically inside a SQLite `SAVEPOINT`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] when creator/topology verification rejects
/// `remote_root_id`, or [`SyncError`] on transport/storage failure.
#[allow(clippy::too_many_arguments)]
pub fn reconcile_local_root_container<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    local_root_id: &str,
    remote_root_id: &str,
    remote_org_id: &str,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    reconcile_verified_target(
        exec,
        storage,
        client,
        held,
        local_root_id,
        remote_root_id,
        now_iso,
        |proj, user_id| {
            require_personal_root(remote_org_id, remote_root_id)?;
            verify_root_reconciliation_target(proj, remote_root_id, remote_org_id, user_id)
        },
    )
}

/// Fetches & cryptographically verifies `remote_container_id`, enforces that
/// the session user created both `remote_root_id`, the root of a personal
/// organization, and `remote_container_id` on `system_slot`, records
/// `verified_session_roots`, and folds `local_container_id` into
/// `remote_container_id` atomically inside a SQLite `SAVEPOINT`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] when creator/topology verification rejects
/// `remote_container_id`, or [`SyncError`] on transport/storage failure.
#[allow(clippy::too_many_arguments)]
pub fn reconcile_local_system_container<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    local_container_id: &str,
    remote_container_id: &str,
    remote_root_id: &str,
    remote_org_id: &str,
    system_slot: &str,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    reconcile_verified_target(
        exec,
        storage,
        client,
        held,
        local_container_id,
        remote_container_id,
        now_iso,
        |proj, user_id| {
            require_personal_root(remote_org_id, remote_root_id)?;
            verify_system_reconciliation_target(
                proj,
                remote_container_id,
                remote_root_id,
                remote_org_id,
                system_slot,
                user_id,
            )
        },
    )
}
