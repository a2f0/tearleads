//! Parent-lane reconciliation helpers for held `slot_taken` and `409 -> 404`
//! `container.create` intents.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_roles::list_claimed_child_roles;
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers};
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, record_local_intent_error_cas, record_local_intent_hold_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};
use tearleads_core::canonical::StringSet;

use crate::sync::intents::sync_intent_select::MAX_INTENT_SCAN;
use crate::sync::recovery::sync_root_refresh_runtime::is_reserved_org_root_folder;

/// Roots that are listed as a reserved organization root (`Organization
/// Metadata` or `Roster Profiles`) whose signed head was not read yet. None of
/// them is the account's own data root.
pub(crate) fn listed_reserved_org_roots<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<StringSet, RepoError> {
    let claims = list_claimed_child_roles(storage, None)?;
    let folders = claims.into_iter().filter(is_reserved_org_root_folder);
    Ok(tearleads_core::canonical::StringSet::from_iter(
        folders.map(|claim| claim.container_id),
    ))
}

/// Whether a listed folder under `parent_id` claims the role of `folder`, which
/// this device has not uploaded yet, and no signed head settled that claim.
/// The sync of the listed folder's name asks for a replay once it did.
pub(crate) fn waits_for_listed_role<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder: &ContainerRecord,
    parent_id: &str,
) -> Result<bool, RepoError> {
    let Some(slot) = folder.system_slot.as_deref() else {
        return Ok(false);
    };
    Ok(folder.server_created_at.is_none()
        && list_claimed_child_roles(storage, Some(parent_id))?
            .iter()
            .any(|claim| claim.system_slot == slot))
}

/// Reconciles `container.create` intents held with `slot_taken` under `parent_id`
/// after `parent_id`'s remote child listing finishes:
/// - If a synced sibling now owns the same `system_slot`, transitions the local
///   duplicate intent to `Blocked` (`system_slot_taken`) so it is visible and
///   discardable instead of silently stuck `Pending`.
/// - If a listed sibling claims the slot and its signed head was not read yet,
///   leaves the hold in place: the sync of that folder's name comes back here.
/// - Otherwise clears the `slot_taken` hold so replay can retry cleanly,
///   returning `true` when at least one intent became retry-eligible.
pub(crate) fn reconcile_slot_taken_intents_for_parent<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_id: &str,
    now_iso: &str,
) -> bool {
    let Ok(intents) = list_local_intents_by_lane_status_bounded(
        storage,
        LocalIntentLane::ContainerCreate,
        LocalIntentSyncStatus::Pending,
        MAX_INTENT_SCAN,
    ) else {
        return false;
    };
    let held_for_parent: Vec<LocalIntentRecord> = intents
        .into_iter()
        .filter(|i| {
            i.target_container_id == parent_id
                && matches!(
                    i.hold,
                    LocalIntentHold::Held { ref kind, .. } if kind == "slot_taken"
                )
        })
        .collect();
    if held_for_parent.is_empty() {
        return false;
    }
    let Ok(all) = list_all_containers(storage) else {
        return false;
    };
    let Ok(claims) = list_claimed_child_roles(storage, Some(parent_id)) else {
        return false;
    };
    let mut should_replay = false;
    for intent in held_for_parent {
        let slot = all
            .iter()
            .find(|c| c.id == intent.subject_id)
            .and_then(|c| c.system_slot.as_deref());
        if slot.is_some_and(|want| claims.iter().any(|claim| claim.system_slot == want)) {
            continue;
        }
        let remote_owns_slot = slot.is_some_and(|want| {
            all.iter().any(|c| {
                c.id != intent.subject_id
                    && c.parent_id.as_deref() == Some(parent_id)
                    && c.server_created_at.is_some()
                    && c.system_slot.as_deref() == Some(want)
            })
        });
        if remote_owns_slot {
            let _ = record_local_intent_error_cas(
                storage,
                &RecordIntentErrorCas {
                    lane: LocalIntentLane::ContainerCreate,
                    subject_id: &intent.subject_id,
                    expected_id: &intent.id,
                    expected_updated_at: &intent.updated_at,
                    sync_status: LocalIntentSyncStatus::Blocked,
                    failure_code: Some("system_slot_taken"),
                    last_error: "A synced folder already owns this system slot under the parent.",
                    hold: Some(&LocalIntentHold::None),
                    now_iso,
                },
            );
        } else if record_local_intent_hold_cas(
            storage,
            LocalIntentLane::ContainerCreate,
            &intent.subject_id,
            &intent.id,
            &intent.updated_at,
            &LocalIntentHold::None,
            now_iso,
        )
        .unwrap_or(false)
        {
            should_replay = true;
        }
    }
    should_replay
}

/// Phase-2 widening for `409 -> 404` parked creates: once a target/source parent
/// lane completes without hydrating or tombstoning the folder, widens once for
/// subjects recorded in `pending_widening` (populated only by `409 -> 404`
/// `ParentCrawlNeeded`) to the remaining cached synced parents in that org.
pub(crate) fn collect_widened_org_parents_for_deleted_creates<S: StoragePort + ?Sized>(
    storage: &mut S,
    finished_parent_id: &str,
    pending_widening: &mut StringSet,
) -> StringSet {
    let mut widened = StringSet::new();
    if pending_widening.is_empty() {
        return widened;
    }
    let Ok(intents) = list_local_intents_by_lane_status_bounded(
        storage,
        LocalIntentLane::ContainerCreate,
        LocalIntentSyncStatus::Unavailable,
        MAX_INTENT_SCAN,
    ) else {
        return widened;
    };
    let mut all_containers = None;
    for intent in intents {
        if intent.failure_code.as_deref() != Some("destination_deleted")
            || !pending_widening.contains(&intent.subject_id)
            || (intent.target_container_id != finished_parent_id
                && intent.source_container_id.as_deref() != Some(finished_parent_id))
        {
            continue;
        }
        let all = if let Some(ref list) = all_containers {
            list
        } else {
            let Ok(list) = list_all_containers(storage) else {
                return widened;
            };
            all_containers.insert(list)
        };
        let find_org = |cid: &str| {
            all.iter()
                .find(|c| c.id == cid && !c.organization_id.is_empty())
                .map(|c| c.organization_id.as_str())
        };
        let Some(org_id) = find_org(&intent.subject_id)
            .or_else(|| find_org(&intent.target_container_id))
            .or_else(|| intent.source_container_id.as_deref().and_then(find_org))
        else {
            continue;
        };
        for ctr in all {
            if ctr.organization_id == org_id
                && ctr.server_created_at.is_some()
                && ctr.id != finished_parent_id
                && ctr.id != intent.subject_id
                && ctr.id != intent.target_container_id
                && Some(ctr.id.as_str()) != intent.source_container_id.as_deref()
            {
                widened.insert(ctr.id.clone());
            }
        }
        pending_widening.remove(&intent.subject_id);
    }
    widened
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
#[path = "tests_create_adoption_reconcile.rs"]
pub(crate) mod tests;

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
#[path = "tests_create_adoption_backoff.rs"]
pub(crate) mod tests_backoff;
