//! Container hierarchy invariants (cycle freedom, organization scope, and
//! maximum path depth) shared by local moves and move-intent rollbacks.

use tearleads_core::canonical::{StringMap, StringSet};

use crate::ports::{SqlQuery, SqlValue, StoragePort};

use super::containers::{ContainerRecord, list_all_containers};
use super::documents::update_document_projection_container;
use super::intent_ops::{
    AbandonContainerMoveInput, abandon_container_move_intent_cas, get_local_intent,
};
use super::intents::{
    LocalIntentLane, LocalIntentSyncStatus, LocalSyncNoticeRecord, record_local_sync_notice,
    upsert_local_intent,
};
use super::{RepoError, exec_sql};

/// Error message returned when adopted placement forms an unbreakable local cycle.
pub const ADOPTED_PLACEMENT_CYCLE_ERR: &str =
    "adopted container placement forms a cycle with no revertible local move";

/// Maximum container path length (`MAX_CONTAINER_PATH_LENGTH` in `@tearleads/validators`).
pub const MAX_CONTAINER_PATH_LENGTH: usize = 100;

/// Returns the number of nodes in the ancestor chain starting at `start_id`
/// (inclusive), rejecting cycles or chains deeper than `MAX_CONTAINER_PATH_LENGTH`.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] on a detected cycle or depth overrun.
pub fn ancestor_chain_len(
    by_id: &StringMap<ContainerRecord>,
    start_id: &str,
) -> Result<usize, RepoError> {
    let mut visited: StringSet = StringSet::new();
    let mut cursor = Some(start_id);
    let mut len = 0_usize;
    while let Some(cid) = cursor {
        if !visited.insert(cid.to_owned()) {
            return Err(RepoError::InvalidInput(format!(
                "container hierarchy contains a cycle at '{cid}'"
            )));
        }
        len = len.saturating_add(1);
        if len > MAX_CONTAINER_PATH_LENGTH {
            return Err(RepoError::InvalidInput(format!(
                "container path exceeds maximum depth of {MAX_CONTAINER_PATH_LENGTH}"
            )));
        }
        cursor = by_id.get(cid).and_then(|c| c.parent_id.as_deref());
    }
    Ok(len)
}

/// Returns `true` if `potential_ancestor` equals `node_id` or appears in `node_id`'s parent chain.
#[must_use]
pub fn is_ancestor_or_self(
    by_id: &StringMap<ContainerRecord>,
    potential_ancestor: &str,
    node_id: &str,
) -> bool {
    let mut visited: StringSet = StringSet::new();
    let mut cursor = Some(node_id);
    while let Some(cid) = cursor {
        if cid == potential_ancestor {
            return true;
        }
        if !visited.insert(cid.to_owned()) {
            break;
        }
        cursor = by_id.get(cid).and_then(|c| c.parent_id.as_deref());
    }
    false
}

/// Returns the maximum subtree height rooted at `root_id` (1 for a leaf).
#[must_use]
pub fn subtree_max_height(by_id: &StringMap<ContainerRecord>, root_id: &str) -> usize {
    let mut children_by_parent: StringMap<Vec<&str>> = StringMap::new();
    for rec in by_id.values() {
        if let Some(ref pid) = rec.parent_id
            && let Some(kids) = children_by_parent.get_or_insert_default(pid)
        {
            kids.push(rec.id.as_str());
        }
    }
    let mut stack = vec![(root_id, 1_usize)];
    let mut visited: StringSet = StringSet::new();
    let mut max_h = 1_usize;
    while let Some((cid, h)) = stack.pop() {
        if !visited.insert(cid.to_owned()) {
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

/// Validates that reparenting `container_id` under `target_parent_id` preserves
/// existence, organization scope, cycle freedom, and `MAX_CONTAINER_PATH_LENGTH`.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] if either container is missing, orgs differ,
/// reparenting introduces a cycle, or resulting depth exceeds `MAX_CONTAINER_PATH_LENGTH`.
pub fn validate_container_reparent<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    target_parent_id: &str,
) -> Result<(), RepoError> {
    let by_id = StringMap::from_pairs(
        list_all_containers(storage)?
            .into_iter()
            .map(|c| (c.id.clone(), c)),
    );
    let Some(container) = by_id.get(container_id) else {
        return Err(RepoError::InvalidInput(format!(
            "container '{container_id}' not found"
        )));
    };
    let Some(target_parent) = by_id.get(target_parent_id) else {
        return Err(RepoError::InvalidInput(format!(
            "target parent container '{target_parent_id}' not found"
        )));
    };
    if target_parent.organization_id != container.organization_id {
        return Err(RepoError::InvalidInput(format!(
            "cannot reparent container '{container_id}' across organizations"
        )));
    }
    if is_ancestor_or_self(&by_id, container_id, target_parent_id) {
        return Err(RepoError::InvalidInput(format!(
            "cannot reparent container '{container_id}' under itself or descendant '{target_parent_id}'"
        )));
    }
    let target_depth = ancestor_chain_len(&by_id, target_parent_id)?;
    let height = subtree_max_height(&by_id, container_id);
    if target_depth.saturating_add(height) > MAX_CONTAINER_PATH_LENGTH {
        return Err(RepoError::InvalidInput(format!(
            "reparenting '{container_id}' under '{target_parent_id}' exceeds maximum depth of {MAX_CONTAINER_PATH_LENGTH}"
        )));
    }
    Ok(())
}

/// Cleans up `document.placement` intents referencing `container_id`: removes
/// `container_id` from `document_intent_link_targets`, clears matching
/// placement `source_container_id`, repoints surviving multi-target
/// `document.placement` intents away from `container_id`, and deletes any
/// `document.placement` intent left un-repointable or without remaining link
/// targets.
///
/// # Errors
/// Returns [`RepoError::Storage`] on SQLite failure.
pub fn cleanup_document_placement_intents_for_deleted_container<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
) -> Result<(), RepoError> {
    let bind = vec![SqlValue::Text(container_id.to_owned())];
    let touched: Vec<String> = tx
        .exec(&SqlQuery {
            sql: r#"SELECT DISTINCT intent_id FROM "document_intent_link_targets" WHERE container_id = ?1"#
                .to_owned(),
            bindings: bind.clone(),
        })?
        .rows
        .into_iter()
        .filter_map(|r| match r.columns.get("intent_id") {
            Some(SqlValue::Text(id)) => Some(id.clone()),
            _ => None,
        })
        .collect();
    for sql in [
        r#"DELETE FROM "document_intent_link_targets" WHERE container_id = ?1"#,
        r#"UPDATE "local_intents"
           SET source_container_id = NULL
           WHERE lane = 'document.placement' AND source_container_id = ?1"#,
        r#"UPDATE "local_intents"
           SET target_container_id = COALESCE(
             (SELECT container_id FROM "document_intent_link_targets"
              WHERE intent_id = "local_intents".id AND operation IN ('link', 'keep')
              ORDER BY container_id LIMIT 1),
             (SELECT container_id FROM "document_container_projection"
              WHERE document_id = "local_intents".subject_id AND container_id != ?1
              ORDER BY container_id LIMIT 1)
           )
           WHERE lane = 'document.placement' AND target_container_id = ?1
             AND EXISTS (SELECT 1 FROM "document_intent_link_targets" WHERE intent_id = "local_intents".id)
             AND (
               EXISTS (SELECT 1 FROM "document_intent_link_targets" WHERE intent_id = "local_intents".id AND operation IN ('link', 'keep'))
               OR EXISTS (SELECT 1 FROM "document_container_projection" WHERE document_id = "local_intents".subject_id AND container_id != ?1)
             )"#,
        r#"DELETE FROM "document_intent_link_targets"
           WHERE intent_id IN (
             SELECT id FROM "local_intents"
             WHERE lane = 'document.placement' AND target_container_id = ?1
           )"#,
        r#"DELETE FROM "local_intents"
           WHERE lane = 'document.placement' AND target_container_id = ?1"#,
    ] {
        let _ = tx.exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: bind.clone(),
        })?;
    }
    for intent_id in touched {
        let _ = tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "local_intents"
                    WHERE lane = 'document.placement' AND id = ?1
                      AND NOT EXISTS (SELECT 1 FROM "document_intent_link_targets" WHERE intent_id = ?1)"#
                .to_owned(),
            bindings: vec![SqlValue::Text(intent_id)],
        })?;
    }
    Ok(())
}

/// Cleans up local intents referencing `container_id` inside an active
/// container teardown savepoint: deletes container-lane intents whose
/// `subject_id` or `target_container_id` is `container_id`, clears
/// `source_container_id`, and delegates `document.placement` cleanup to
/// [`cleanup_document_placement_intents_for_deleted_container`].
///
/// # Errors
/// Returns [`RepoError::Storage`] on SQLite failure.
pub fn cleanup_intents_for_deleted_container<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
) -> Result<(), RepoError> {
    let bind = vec![SqlValue::Text(container_id.to_owned())];
    for sql in [
        r#"DELETE FROM "document_intent_link_targets"
           WHERE intent_id IN (
             SELECT id FROM "local_intents"
             WHERE lane != 'document.placement' AND (subject_id = ?1 OR target_container_id = ?1)
           )"#,
        r#"DELETE FROM "local_intents"
           WHERE lane != 'document.placement' AND (subject_id = ?1 OR target_container_id = ?1)"#,
        r#"UPDATE "local_intents" SET source_container_id = NULL WHERE source_container_id = ?1"#,
    ] {
        let _ = tx.exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: bind.clone(),
        })?;
    }
    cleanup_document_placement_intents_for_deleted_container(tx, container_id)
}

/// Repoints `document_projection.container_id` and `contact_projection.container_id`
/// for `local_id` to `surviving_container_id` whenever its current primary
/// container is in `removed_containers` (e.g. after unlinking a multi-linked
/// document from a subtree being purged or emptied from Trash).
///
/// # Errors
/// Returns [`RepoError::Storage`] on SQLite failure.
pub fn repoint_unlinked_doc_primary<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    removed_containers: &StringSet,
    surviving_container_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let current = storage
        .exec(&SqlQuery {
            sql: r#"SELECT container_id FROM "document_projection" WHERE local_id = ?1 LIMIT 1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        })?
        .rows
        .first()
        .and_then(|r| match r.columns.get("container_id") {
            Some(SqlValue::Text(c)) => Some(c.clone()),
            _ => None,
        });
    if current
        .as_deref()
        .is_some_and(|c| !removed_containers.contains(c))
    {
        return Ok(());
    }
    let surviving = Some(surviving_container_id);
    update_document_projection_container(storage, local_id, surviving, now_iso)
}

/// Puts a folder under `parent_id` on this device.
///
/// # Errors
/// Returns [`RepoError::Storage`] on SQLite failure.
pub fn set_container_parent<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
    parent_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        tx,
        r#"UPDATE "containers"
           SET parent_id = ?2, local_updated_at = ?3
           WHERE id = ?1"#,
        vec![
            SqlValue::Text(container_id.to_owned()),
            SqlValue::Text(parent_id.to_owned()),
            SqlValue::Text(now_iso.to_owned()),
        ],
    )?;
    let _ = super::intent_cancel_ops::wake_blocked_cancelled_container_moves_in_tx(tx, now_iso)?;
    Ok(())
}

fn cycle_revert_notice(
    by_id: &StringMap<ContainerRecord>,
    intent_id: &str,
    node_id: &str,
    now_iso: &str,
) -> LocalSyncNoticeRecord {
    LocalSyncNoticeRecord {
        id: ["adopt-cycle-", intent_id].concat(),
        kind: "container_move_reverted".to_owned(),
        organization_id: by_id
            .get(node_id)
            .map(|c| c.organization_id.clone())
            .filter(|s| !s.is_empty()),
        object_id: node_id.to_owned(),
        refusal_code: "container_cycle".to_owned(),
        message:
            "Folder move was reverted because moving this folder would create a hierarchy cycle."
                .to_owned(),
        created_at: now_iso.to_owned(),
    }
}

fn try_break_adoption_cycle_edge<S: StoragePort + ?Sized>(
    tx: &mut S,
    by_id: &StringMap<ContainerRecord>,
    container_id: &str,
    node_id: &str,
    now_iso: &str,
) -> Result<bool, RepoError> {
    if let Some(mv) = get_local_intent(tx, LocalIntentLane::ContainerMove, node_id)?
        .filter(|m| !matches!(m.sync_status, LocalIntentSyncStatus::Synced))
        && let Some(ref prev_parent) = mv.source_container_id
        && !prev_parent.is_empty()
        && !is_ancestor_or_self(by_id, container_id, prev_parent)
    {
        let notice = cycle_revert_notice(by_id, &mv.id, node_id, now_iso);
        match abandon_container_move_intent_cas(
            tx,
            &AbandonContainerMoveInput {
                container_id: node_id,
                expected_id: Some(&mv.id),
                expected_updated_at: Some(&mv.updated_at),
                previous_parent_id: prev_parent,
                notice: Some(&notice),
                user_chose_place: false,
                now_iso,
            },
        ) {
            Ok(true) => return Ok(true),
            Ok(false) | Err(RepoError::InvalidInput(_)) => {}
            Err(other) => return Err(other),
        }
    }
    if let Some(mut cr) = get_local_intent(tx, LocalIntentLane::ContainerCreate, node_id)?
        .filter(|c| !matches!(c.sync_status, LocalIntentSyncStatus::Synced))
        && let Some(prev_parent) = cr.source_container_id.take()
        && !prev_parent.is_empty()
        && !is_ancestor_or_self(by_id, container_id, &prev_parent)
    {
        match validate_container_reparent(tx, node_id, &prev_parent) {
            Ok(()) => {
                set_container_parent(tx, node_id, &prev_parent, now_iso)?;
                let notice = cycle_revert_notice(by_id, &cr.id, node_id, now_iso);
                cr.target_container_id = prev_parent;
                now_iso.clone_into(&mut cr.updated_at);
                upsert_local_intent(tx, &cr)?;
                record_local_sync_notice(tx, &notice)?;
                return Ok(true);
            }
            Err(RepoError::InvalidInput(_)) => {}
            Err(other) => return Err(other),
        }
    }
    Ok(false)
}

/// Updates `container_id`'s parent to `parent_id` during create adoption. If
/// `container_id` is locally an ancestor of `parent_id` (e.g. a local move of
/// `Archive` into pending `F` collided with a peer move of `F` into `Archive`),
/// reverts the conflicting local move (whether stored in `container.move` or
/// retargeted on `container.create`, recording a `container_move_reverted`
/// notice with `container_cycle`) first so the local tree stays acyclic.
/// Returns `ADOPTED_PLACEMENT_CYCLE_ERR` if no edge can break the cycle.
pub(super) fn set_adopted_container_parent<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
    parent_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let mut by_id = StringMap::new();
    for ctr in list_all_containers(tx)? {
        by_id.insert(ctr.id.clone(), ctr);
    }
    if is_ancestor_or_self(&by_id, container_id, parent_id) {
        let mut chain = Vec::new();
        let mut cur = Some(parent_id);
        while let Some(id) = cur {
            if id == container_id || chain.len() >= MAX_CONTAINER_PATH_LENGTH {
                break;
            }
            chain.push(id);
            cur = by_id.get(id).and_then(|c| c.parent_id.as_deref());
        }
        let mut broke = false;
        for &node_id in chain.iter().rev() {
            if try_break_adoption_cycle_edge(tx, &by_id, container_id, node_id, now_iso)? {
                broke = true;
                break;
            }
        }
        if !broke {
            return Err(RepoError::InvalidInput(
                ADOPTED_PLACEMENT_CYCLE_ERR.to_owned(),
            ));
        }
    }
    set_container_parent(tx, container_id, parent_id, now_iso)
}
