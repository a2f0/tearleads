//! Atomic `container.create` settlement, post-adoption placement reconciliation,
//! and quarantined-create cleanup repositories for `local_intents`.

use crate::ports::{SqlValue, StoragePort};

use super::container_access_docs::CONTAINER_METADATA_APP_KIND;
use super::container_hierarchy::set_adopted_container_parent;
use super::container_reconcile::{
    DormantContainerMetadata, clear_dormant_container_metadata, retain_dormant_container_metadata,
};
use super::containers::get_container;
use super::documents::{delete_document_local_records, get_document};
use super::history::list_queued_history_updates;
use super::intent_ops::{cas_intent_binds, delete_local_intent_by_lane_subject, get_local_intent};
use super::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    RESTORED_CREATE_TYPE, upsert_local_intent,
};
use super::search::delete_container_search_entry;
use super::{RepoError, exec_sql, run_in_savepoint};

/// Verified remote placement details carried during `container.create` conflict
/// adoption (`ContainerCreateAdoption.tla`).
#[derive(Debug, Clone)]
pub struct AdoptionPlacementInput<'a> {
    /// Verified epoch-1 `container.create` birth parent id (`CreatedParent`).
    pub birth_parent_id: &'a str,
    /// Verified current remote head parent id (`remoteParent`).
    pub remote_parent_id: &'a str,
    /// Desired local parent recorded on the pending create intent (`desired`).
    pub desired_parent_id: &'a str,
    /// Fresh `UUIDv4` for an owed `container.move` intent when local moves moved
    /// the folder before hydration.
    pub owed_move_intent_id: Option<&'a str>,
}

/// Parameters for atomic CAS settlement of a `container.create` intent.
#[derive(Debug, Clone)]
pub struct SettleContainerCreateInput<'a> {
    /// Container id (`subject_id`).
    pub container_id: &'a str,
    /// Expected intent revision id.
    pub expected_id: &'a str,
    /// Expected `updated_at` timestamp.
    pub expected_updated_at: &'a str,
    /// Accepted remote container id.
    pub remote_container_id: &'a str,
    /// Accepted remote metadata document id.
    pub remote_metadata_document_id: &'a str,
    /// Accepted remote metadata access state hash.
    pub remote_metadata_access_state_hash: &'a str,
    /// Server timestamp (`created_at` / `updated_at`).
    pub server_timestamp: &'a str,
    /// Local ISO-8601 settlement timestamp.
    pub now_iso: &'a str,
    /// Verified placement reconciliation data when settling via conflict adoption
    /// (`None` on a freshly accepted create).
    pub adoption_placement: Option<AdoptionPlacementInput<'a>>,
}

/// Builds a `container.move` [`LocalIntentRecord`] with canonical defaults.
#[must_use]
pub fn new_container_move_intent(
    id: String,
    subject_id: &str,
    target_container_id: &str,
    source_container_id: String,
    target_is_local_only: bool,
    created_at: String,
    updated_at: &str,
) -> LocalIntentRecord {
    LocalIntentRecord {
        id,
        lane: LocalIntentLane::ContainerMove,
        intent_type: "container.move".to_owned(),
        subject_id: subject_id.to_owned(),
        local_id: None,
        target_container_id: target_container_id.to_owned(),
        source_container_id: Some(source_container_id),
        replace_linked_containers: false,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: if target_is_local_only {
            LocalIntentSyncStatus::Blocked
        } else {
            LocalIntentSyncStatus::Pending
        },
        hold: LocalIntentHold::None,
        failure_code: None,
        last_error: None,
        last_attempted_at: None,
        created_at,
        updated_at: updated_at.to_owned(),
    }
}

fn reconcile_adopted_create_placement<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &SettleContainerCreateInput<'_>,
    placement: &AdoptionPlacementInput<'_>,
) -> Result<(), RepoError> {
    let existing_move = get_local_intent(tx, LocalIntentLane::ContainerMove, input.container_id)?
        .filter(|m| !matches!(m.sync_status, LocalIntentSyncStatus::Synced));
    if let Some(mv) = existing_move {
        if mv.target_container_id == placement.remote_parent_id {
            let _ = delete_local_intent_by_lane_subject(
                tx,
                LocalIntentLane::ContainerMove,
                input.container_id,
            )?;
            set_adopted_container_parent(
                tx,
                input.container_id,
                placement.remote_parent_id,
                input.now_iso,
            )?;
        } else {
            let _ = super::intent_ops::exec_sql_text3(
                tx,
                r#"UPDATE "local_intents"
                   SET source_container_id = ?2, updated_at = ?3
                   WHERE lane = 'container.move'
                     AND subject_id = ?1
                     AND sync_status <> 'synced'"#,
                input.container_id,
                placement.remote_parent_id,
                input.now_iso,
            )?;
        }
        return Ok(());
    }

    // A backup can call any folder new, so a create out of one moves nothing.
    let is_restored = get_local_intent(tx, LocalIntentLane::ContainerCreate, input.container_id)?
        .is_some_and(|create| create.intent_type == RESTORED_CREATE_TYPE);
    if is_restored
        || placement.desired_parent_id == placement.birth_parent_id
        || placement.desired_parent_id == placement.remote_parent_id
    {
        set_adopted_container_parent(
            tx,
            input.container_id,
            placement.remote_parent_id,
            input.now_iso,
        )?;
        return Ok(());
    }

    let target_is_local_only = get_container(tx, placement.desired_parent_id)?
        .is_none_or(|desired| desired.server_created_at.is_none());
    let Some(owed_id) = placement.owed_move_intent_id else {
        return Err(RepoError::InvalidInput(
            "owed_move_intent_id is required when adoption placement diverges from birth and remote parents"
                .to_owned(),
        ));
    };
    let owed_move = new_container_move_intent(
        owed_id.to_owned(),
        input.container_id,
        placement.desired_parent_id,
        placement.remote_parent_id.to_owned(),
        target_is_local_only,
        input.now_iso.to_owned(),
        input.now_iso,
    );
    upsert_local_intent(tx, &owed_move)?;
    Ok(())
}

/// Atomically settles a `container.create` intent once accepted/adopted on the
/// server, binding `containers.metadata_document_id`, `containers.server_*`,
/// and the `container-metadata` document row, reconciling adopted placement,
/// and unblocking dependent intents.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn settle_container_create_intent_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SettleContainerCreateInput<'_>,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "settle_container_create", |tx| {
        let updated = exec_sql(
            tx,
            r#"UPDATE "local_intents"
               SET sync_status = 'synced',
                   remote_container_id = ?4,
                   remote_metadata_document_id = ?5,
                   remote_metadata_access_state_hash = ?6,
                   hold_kind = NULL,
                   hold_since = NULL,
                   failure_code = NULL,
                   last_error = NULL,
                   last_attempted_at = ?7,
                   updated_at = ?7
               WHERE lane = 'container.create'
                 AND subject_id = ?1
                 AND id = ?2
                 AND updated_at = ?3"#,
            vec![
                SqlValue::Text(input.container_id.to_owned()),
                SqlValue::Text(input.expected_id.to_owned()),
                SqlValue::Text(input.expected_updated_at.to_owned()),
                SqlValue::Text(input.remote_container_id.to_owned()),
                SqlValue::Text(input.remote_metadata_document_id.to_owned()),
                SqlValue::Text(input.remote_metadata_access_state_hash.to_owned()),
                SqlValue::Text(input.now_iso.to_owned()),
            ],
        )?;
        if updated.rows_affected == 0 {
            return Ok(false);
        }
        let _ = exec_sql(
            tx,
            r#"UPDATE "containers"
               SET metadata_document_id = ?2,
                   server_created_at = COALESCE(server_created_at, ?3),
                   server_updated_at = ?3,
                   local_updated_at = ?4
               WHERE id = ?1"#,
            vec![
                SqlValue::Text(input.container_id.to_owned()),
                SqlValue::Text(input.remote_metadata_document_id.to_owned()),
                SqlValue::Text(input.server_timestamp.to_owned()),
                SqlValue::Text(input.now_iso.to_owned()),
            ],
        )?;
        let _ = exec_sql(
            tx,
            r#"UPDATE "documents"
               SET document_id = ?2,
                   access_state_hash = ?3,
                   updated_at = ?4
               WHERE app_kind = 'container-metadata' AND local_id = ?1"#,
            vec![
                SqlValue::Text(input.container_id.to_owned()),
                SqlValue::Text(input.remote_metadata_document_id.to_owned()),
                SqlValue::Text(input.remote_metadata_access_state_hash.to_owned()),
                SqlValue::Text(input.now_iso.to_owned()),
            ],
        )?;
        if let Some(ref placement) = input.adoption_placement {
            reconcile_adopted_create_placement(tx, input, placement)?;
        }
        // Unblock dependent child/move/placement intents parked awaiting this parent create.
        let _ = exec_sql(
            tx,
            r#"UPDATE "local_intents"
               SET sync_status = 'pending', updated_at = ?2
               WHERE sync_status = 'blocked'
                 AND failure_code IS NULL
                 AND (
                   target_container_id = ?1
                   OR id IN (
                     SELECT intent_id FROM "document_intent_link_targets" WHERE container_id = ?1
                   )
                 )"#,
            vec![
                SqlValue::Text(input.container_id.to_owned()),
                SqlValue::Text(input.now_iso.to_owned()),
            ],
        )?;
        Ok(true)
    })
}

/// Resets a parked intent back to `pending` (clearing `failure_code`,
/// `last_error`, and any hold) via CAS once discovery confirms its target is live.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn reset_local_intent_to_pending_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: LocalIntentLane,
    subject_id: &str,
    expected_id: &str,
    expected_updated_at: &str,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let mut binds = cas_intent_binds(lane, subject_id, expected_id, expected_updated_at);
    binds.push(SqlValue::Text(now_iso.to_owned()));
    let res = exec_sql(
        storage,
        r#"UPDATE "local_intents"
           SET sync_status = 'pending',
               failure_code = NULL,
               last_error = NULL,
               hold_kind = NULL,
               hold_since = NULL,
               updated_at = ?5
           WHERE lane = ?1 AND subject_id = ?2 AND id = ?3 AND updated_at = ?4"#,
        binds,
    )?;
    Ok(res.rows_affected > 0)
}

/// Atomically settles a `container.create` intent whose `containers` row is
/// already absent (quarantined by a `deleted` tombstone or deleted ancestor):
/// - When `retain_birth_seed` is `true` (e.g. a local-only child quarantined
///   under a peer-deleted ancestor, or a foreign create collision) OR the
///   unlinked `container-metadata` document holds extra offline edits (`> 1`
///   queued updates), resolves its organization id (from `known_organization_id`
///   captured before quarantine or the surviving parent row) BEFORE touching
///   `local_intents`. If no organization id can be resolved, keeps the intent
///   intact so offline edits are never stranded without a Recovery Folders row.
/// - Deletes the `container.create` intent via CAS.
/// - Removes an unedited birth metadata seed (`!retain_birth_seed && count <= 1`)
///   and its search entry, or retains `dormant_container_metadata`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn settle_quarantined_container_create_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    known_organization_id: Option<&str>,
    retain_birth_seed: bool,
    now_iso: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "settle_quarantined_create", |tx| {
        if get_container(tx, &intent.subject_id)?.is_some() {
            return Ok(false);
        }
        let meta_state = match get_document(tx, CONTAINER_METADATA_APP_KIND, &intent.subject_id)? {
            Some(meta_doc) => Some((
                meta_doc.committed_version.is_some(),
                list_queued_history_updates(tx, CONTAINER_METADATA_APP_KIND, &intent.subject_id)?
                    .len(),
            )),
            None => None,
        };
        let should_retain_dormant = meta_state.is_some_and(|(has_committed, count)| {
            (retain_birth_seed && count > 0) || count > 1 || (has_committed && count > 0)
        });
        let dormant_org_id = if should_retain_dormant {
            let resolved = match known_organization_id.filter(|s| !s.is_empty()) {
                Some(org) => Some(org.to_owned()),
                None => get_container(tx, &intent.target_container_id)?
                    .map(|parent| parent.organization_id)
                    .filter(|s| !s.is_empty()),
            };
            let Some(org_id) = resolved else {
                return Ok(false);
            };
            Some(org_id)
        } else {
            None
        };
        let deleted = exec_sql(
            tx,
            r#"DELETE FROM "local_intents"
               WHERE lane = 'container.create'
                 AND subject_id = ?1
                 AND id = ?2
                 AND updated_at = ?3"#,
            vec![
                SqlValue::Text(intent.subject_id.clone()),
                SqlValue::Text(intent.id.clone()),
                SqlValue::Text(intent.updated_at.clone()),
            ],
        )?;
        if deleted.rows_affected == 0 {
            return Ok(false);
        }
        match meta_state {
            Some(_) if should_retain_dormant => {
                if let Some(org_id) = dormant_org_id {
                    retain_dormant_container_metadata(
                        tx,
                        &[DormantContainerMetadata {
                            container_id: intent.subject_id.clone(),
                            organization_id: org_id,
                            retained_at: now_iso.to_owned(),
                        }],
                    )?;
                }
            }
            Some(_) => {
                let _ = delete_document_local_records(
                    tx,
                    CONTAINER_METADATA_APP_KIND,
                    &intent.subject_id,
                )?;
                let _ = delete_container_search_entry(tx, &intent.subject_id)?;
                let _ =
                    clear_dormant_container_metadata(tx, std::slice::from_ref(&intent.subject_id))?;
            }
            None => {
                let _ =
                    clear_dormant_container_metadata(tx, std::slice::from_ref(&intent.subject_id))?;
            }
        }
        Ok(true)
    })
}

/// Resets non-terminal parked `container.create` intents (`Unavailable`,
/// `Blocked`, or `Denied`, excluding terminal `foreign_container_create`) back
/// to `Pending` inside the caller's parent-lane savepoint once discovery
/// hydrates those containers (or hydrates a missing target parent).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn wake_hydrated_container_creates_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    hydrated_ids: &[String],
    now_iso: &str,
) -> Result<bool, RepoError> {
    let mut woken = false;
    for cid in hydrated_ids {
        if let Some(intent) = get_local_intent(tx, LocalIntentLane::ContainerCreate, cid)?
            && !matches!(
                intent.sync_status,
                LocalIntentSyncStatus::Pending | LocalIntentSyncStatus::Synced
            )
            && intent.failure_code.as_deref() != Some("foreign_container_create")
            && reset_local_intent_to_pending_cas(
                tx,
                LocalIntentLane::ContainerCreate,
                cid,
                &intent.id,
                &intent.updated_at,
                now_iso,
            )?
        {
            woken = true;
        }
        let child_woken = exec_sql(
            tx,
            r#"UPDATE "local_intents"
               SET sync_status = 'pending',
                   failure_code = NULL,
                   last_error = NULL,
                   hold_kind = NULL,
                   hold_since = NULL,
                   updated_at = ?2
               WHERE lane = 'container.create'
                 AND target_container_id = ?1
                 AND sync_status = 'unavailable'
                 AND failure_code = 'missing_local_container'"#,
            vec![
                SqlValue::Text(cid.clone()),
                SqlValue::Text(now_iso.to_owned()),
            ],
        )?;
        if child_woken.rows_affected > 0 {
            woken = true;
        }
    }
    if !hydrated_ids.is_empty()
        && super::intent_cancel_ops::wake_blocked_cancelled_container_moves_in_tx(tx, now_iso)? > 0
    {
        woken = true;
    }
    Ok(woken)
}

/// Resets retryable parked `container.create` intents (`revalidation_refused`
/// or non-foreign parked intents on already-hydrated containers) back to
/// `pending` on cold startup so parked creates recover without waiting for a
/// server parent re-listing. Terminal `foreign_container_create` stays blocked
/// (greenfield deployments have no pre-lineage-adoption DBs).
///
/// # Errors
/// Returns [`RepoError::Storage`] on SQLite failure.
pub fn wake_hydrated_parked_container_creates_on_startup<S: StoragePort + ?Sized>(
    storage: &mut S,
    now_iso: &str,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "local_intents"
           SET sync_status = 'pending',
               failure_code = NULL,
               last_error = NULL,
               hold_kind = NULL,
               hold_since = NULL,
               updated_at = ?1
           WHERE lane = 'container.create'
             AND (
                 (sync_status = 'blocked' AND failure_code = 'revalidation_refused')
                 OR (
                     sync_status IN ('unavailable', 'blocked', 'denied')
                     AND COALESCE(failure_code, '') <> 'foreign_container_create'
                     AND EXISTS (
                         SELECT 1 FROM "containers" c
                         WHERE c.id = "local_intents".subject_id
                           AND c.server_created_at IS NOT NULL
                     )
                 )
             )"#,
        vec![SqlValue::Text(now_iso.to_owned())],
    )?;
    let woken_moves =
        super::intent_cancel_ops::wake_blocked_cancelled_container_moves_in_tx(storage, now_iso)?;
    Ok(res.rows_affected.saturating_add(woken_moves))
}
