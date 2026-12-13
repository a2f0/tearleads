//! Container move, move cancellation, and blocked-create discard mutations
//! (`moveContainer`, `cancelContainerMove`, `discardBlockedContainerCreate`)
//! plus shared hierarchy validation and intent-builder helpers.

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::ports::{RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container, list_all_containers};
use tearleads_client::repos::intent_ops::{
    AbandonContainerMoveInput, abandon_container_move_intent_cas,
    delete_local_intent_by_lane_subject, discard_blocked_local_container_create, get_local_intent,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_client::repos::run_in_savepoint;

use crate::sync::document_write::random_uuid_v4;
use crate::sync::mutations::wire_types::MAX_CONTAINER_PATH_LENGTH;

use super::error::EditingError;
use super::local_projection_queries::{ProjectionContainerNode, container_node_from_record};
use super::session_types::{can_write_effective_access_level, normalize_effective_access_level};

/// Output of [`move_container`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MoveContainerResult {
    /// Updated container projection node.
    pub container: ProjectionContainerNode,
    /// Previous parent id before the move.
    pub previous_parent_id: String,
    /// Whether a change was applied (`false` when already under `target_parent_id`).
    pub moved: bool,
    /// Whether a durable `container.move` (or updated `container.create`) intent is queued.
    pub intent_enqueued: bool,
}

/// Output of [`cancel_container_move`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CancelContainerMoveResult {
    /// Restored container projection node.
    pub container: ProjectionContainerNode,
    /// Whether an active `container.move` intent was cancelled and reverted.
    pub cancelled: bool,
    /// Parent id restored onto `containers.parent_id`.
    pub restored_parent_id: Option<String>,
}

pub(super) fn ancestor_chain_len(
    by_id: &BTreeMap<String, ContainerRecord>,
    start_id: &str,
) -> Result<usize, EditingError> {
    let mut visited = BTreeSet::new();
    let mut cursor = Some(start_id);
    let mut len = 0_usize;
    while let Some(cid) = cursor {
        if !visited.insert(cid) {
            return Err(EditingError::InvalidInput(format!(
                "container hierarchy contains a cycle at '{cid}'"
            )));
        }
        len = len.saturating_add(1);
        if len > MAX_CONTAINER_PATH_LENGTH {
            return Err(EditingError::InvalidInput(format!(
                "container path exceeds maximum depth of {MAX_CONTAINER_PATH_LENGTH}"
            )));
        }
        cursor = by_id.get(cid).and_then(|c| c.parent_id.as_deref());
    }
    Ok(len)
}

fn is_ancestor_or_self(
    by_id: &BTreeMap<String, ContainerRecord>,
    potential_ancestor: &str,
    node_id: &str,
) -> bool {
    let mut visited = BTreeSet::new();
    let mut cursor = Some(node_id);
    while let Some(cid) = cursor {
        if cid == potential_ancestor {
            return true;
        }
        if !visited.insert(cid) {
            break;
        }
        cursor = by_id.get(cid).and_then(|c| c.parent_id.as_deref());
    }
    false
}

fn subtree_max_height(by_id: &BTreeMap<String, ContainerRecord>, root_id: &str) -> usize {
    let mut children_by_parent: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for rec in by_id.values() {
        if let Some(ref pid) = rec.parent_id {
            children_by_parent
                .entry(pid.as_str())
                .or_default()
                .push(rec.id.as_str());
        }
    }
    let mut stack = vec![(root_id, 1_usize)];
    let mut visited = BTreeSet::new();
    let mut max_h = 1_usize;
    while let Some((cid, h)) = stack.pop() {
        if !visited.insert(cid) {
            continue;
        }
        if h > max_h {
            max_h = h;
        }
        if let Some(kids) = children_by_parent.get(cid) {
            for &kid in kids {
                stack.push((kid, h.saturating_add(1)));
            }
        }
    }
    max_h
}

pub(super) fn build_create_intent(
    intent_id: String,
    container_id: &str,
    parent_id: &str,
    await_parent_listing: bool,
    now_iso: &str,
) -> LocalIntentRecord {
    let hold = if await_parent_listing {
        LocalIntentHold::Held {
            kind: "awaiting_parent_listing".to_owned(),
            since: now_iso.to_owned(),
        }
    } else {
        LocalIntentHold::None
    };
    LocalIntentRecord {
        id: intent_id,
        lane: LocalIntentLane::ContainerCreate,
        intent_type: "container.create".to_owned(),
        subject_id: container_id.to_owned(),
        local_id: None,
        target_container_id: parent_id.to_owned(),
        source_container_id: None,
        replace_linked_containers: false,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: LocalIntentSyncStatus::Pending,
        hold,
        failure_code: None,
        last_error: None,
        last_attempted_at: None,
        created_at: now_iso.to_owned(),
        updated_at: now_iso.to_owned(),
    }
}

struct PersistMoveSpec<'a> {
    container_id: &'a str,
    old_parent_id: &'a str,
    target_parent_id: &'a str,
    is_local_only: bool,
    target_is_local_only: bool,
    next_intent_id: String,
    now_iso: &'a str,
}

fn persist_container_move_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    spec: PersistMoveSpec<'_>,
) -> Result<bool, EditingError> {
    Ok(run_in_savepoint(storage, "move_container", |tx| {
        let _ = tx.exec(&SqlQuery {
            sql: r#"UPDATE "containers" SET parent_id = ?2, local_updated_at = ?3 WHERE id = ?1"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(spec.container_id.to_owned()),
                SqlValue::Text(spec.target_parent_id.to_owned()),
                SqlValue::Text(spec.now_iso.to_owned()),
            ],
        })?;
        if spec.is_local_only {
            if let Some(mut create_intent) =
                get_local_intent(tx, LocalIntentLane::ContainerCreate, spec.container_id)?
            {
                create_intent.id = spec.next_intent_id;
                spec.target_parent_id
                    .clone_into(&mut create_intent.target_container_id);
                create_intent.sync_status = LocalIntentSyncStatus::Pending;
                create_intent.hold = LocalIntentHold::None;
                create_intent.failure_code = None;
                create_intent.last_error = None;
                spec.now_iso.clone_into(&mut create_intent.updated_at);
                upsert_local_intent(tx, &create_intent)?;
                return Ok(true);
            }
            return Ok(false);
        }
        let existing_move =
            get_local_intent(tx, LocalIntentLane::ContainerMove, spec.container_id)?;
        let original_source = existing_move
            .as_ref()
            .and_then(|m| m.source_container_id.clone())
            .unwrap_or_else(|| spec.old_parent_id.to_owned());
        if original_source == spec.target_parent_id {
            let _ = delete_local_intent_by_lane_subject(
                tx,
                LocalIntentLane::ContainerMove,
                spec.container_id,
            )?;
            return Ok(false);
        }
        let move_intent = LocalIntentRecord {
            id: spec.next_intent_id,
            lane: LocalIntentLane::ContainerMove,
            intent_type: "container.move".to_owned(),
            subject_id: spec.container_id.to_owned(),
            local_id: None,
            target_container_id: spec.target_parent_id.to_owned(),
            source_container_id: Some(original_source),
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: if spec.target_is_local_only {
                LocalIntentSyncStatus::Blocked
            } else {
                LocalIntentSyncStatus::Pending
            },
            hold: LocalIntentHold::None,
            failure_code: None,
            last_error: None,
            last_attempted_at: None,
            created_at: existing_move.map_or_else(|| spec.now_iso.to_owned(), |m| m.created_at),
            updated_at: spec.now_iso.to_owned(),
        };
        upsert_local_intent(tx, &move_intent)?;
        Ok(true)
    })?)
}

/// Moves a non-root, non-system container to `target_parent_id`, validating
/// cycle freedom, organization scope, admin/write access, and path depth, and
/// recording a durable `container.move` intent (or updating `container.create`
/// for local-only folders).
///
/// # Errors
/// Returns [`EditingError`] on validation/permission refusal or SQLite error.
pub fn move_container<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    container_id: &str,
    target_parent_id: &str,
    now_iso: &str,
) -> Result<MoveContainerResult, EditingError> {
    let all = list_all_containers(storage)?;
    let by_id: BTreeMap<String, ContainerRecord> =
        all.into_iter().map(|c| (c.id.clone(), c)).collect();
    let container = by_id
        .get(container_id)
        .ok_or_else(|| EditingError::ContainerNotFound(container_id.to_owned()))?;
    let Some(ref old_parent_id) = container.parent_id else {
        return Err(EditingError::InvalidInput(format!(
            "cannot move root container '{container_id}'"
        )));
    };
    if container.system_slot.is_some() {
        return Err(EditingError::InvalidInput(format!(
            "cannot move system container '{container_id}'"
        )));
    }
    if normalize_effective_access_level(&container.effective_access_level) != "admin" {
        return Err(EditingError::ReadOnlyAccess(container_id.to_owned()));
    }
    let target_parent = by_id
        .get(target_parent_id)
        .ok_or_else(|| EditingError::ContainerNotFound(target_parent_id.to_owned()))?;
    if target_parent.organization_id != container.organization_id {
        return Err(EditingError::InvalidInput(format!(
            "cannot move container '{container_id}' across organizations"
        )));
    }
    if !can_write_effective_access_level(&target_parent.effective_access_level) {
        return Err(EditingError::ReadOnlyAccess(target_parent_id.to_owned()));
    }
    if old_parent_id == target_parent_id {
        let node = container_node_from_record(storage, container)?;
        return Ok(MoveContainerResult {
            container: node,
            previous_parent_id: old_parent_id.clone(),
            moved: false,
            intent_enqueued: false,
        });
    }
    if is_ancestor_or_self(&by_id, container_id, target_parent_id) {
        return Err(EditingError::InvalidInput(format!(
            "cannot move container '{container_id}' into itself or a descendant '{target_parent_id}'"
        )));
    }
    let target_depth = ancestor_chain_len(&by_id, target_parent_id)?;
    let height = subtree_max_height(&by_id, container_id);
    if target_depth.saturating_add(height) > MAX_CONTAINER_PATH_LENGTH {
        return Err(EditingError::InvalidInput(format!(
            "moving '{container_id}' under '{target_parent_id}' exceeds maximum depth of {MAX_CONTAINER_PATH_LENGTH}"
        )));
    }

    let intent_enqueued = persist_container_move_savepoint(
        storage,
        PersistMoveSpec {
            container_id,
            old_parent_id,
            target_parent_id,
            is_local_only: container.server_created_at.is_none(),
            target_is_local_only: target_parent.server_created_at.is_none(),
            next_intent_id: random_uuid_v4(rng)?,
            now_iso,
        },
    )?;

    let updated = get_container(storage, container_id)?
        .ok_or_else(|| EditingError::ContainerNotFound(container_id.to_owned()))?;
    Ok(MoveContainerResult {
        container: container_node_from_record(storage, &updated)?,
        previous_parent_id: old_parent_id.clone(),
        moved: true,
        intent_enqueued,
    })
}

/// Cancels an active `container.move` local intent and restores `containers.parent_id`
/// to the move intent's recorded `source_container_id` atomically.
///
/// # Errors
/// Returns [`EditingError`] if the container is missing or the move intent lacks a source parent.
pub fn cancel_container_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    now_iso: &str,
) -> Result<CancelContainerMoveResult, EditingError> {
    let container = get_container(storage, container_id)?
        .ok_or_else(|| EditingError::ContainerNotFound(container_id.to_owned()))?;
    let Some(intent) = get_local_intent(storage, LocalIntentLane::ContainerMove, container_id)?
    else {
        return Ok(CancelContainerMoveResult {
            container: container_node_from_record(storage, &container)?,
            cancelled: false,
            restored_parent_id: None,
        });
    };
    let Some(ref prev_parent) = intent.source_container_id else {
        return Err(EditingError::InvalidInput(format!(
            "container.move intent for '{container_id}' has no recorded previous parent"
        )));
    };
    let abandoned = abandon_container_move_intent_cas(
        storage,
        &AbandonContainerMoveInput {
            container_id,
            expected_id: Some(&intent.id),
            expected_updated_at: Some(&intent.updated_at),
            previous_parent_id: prev_parent,
            notice: None,
            now_iso,
        },
    )?;
    let updated = get_container(storage, container_id)?
        .ok_or_else(|| EditingError::ContainerNotFound(container_id.to_owned()))?;
    Ok(CancelContainerMoveResult {
        container: container_node_from_record(storage, &updated)?,
        cancelled: abandoned,
        restored_parent_id: abandoned.then(|| prev_parent.clone()),
    })
}

/// Discards an uncommitted, blocked/held/errored local-only container create and
/// cleans up its container row, metadata doc, search index, and create intent.
///
/// # Errors
/// Returns [`EditingError`] on refusal (synced container, non-empty, or referenced) or SQLite error.
pub fn discard_blocked_container_create<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<bool, EditingError> {
    Ok(discard_blocked_local_container_create(
        storage,
        container_id,
    )?)
}
