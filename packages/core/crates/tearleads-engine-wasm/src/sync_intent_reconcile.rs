//! Parent-lane reconciliation helpers for held `slot_taken` `container.create`
//! intents.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::list_all_containers;
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, record_local_intent_error_cas, record_local_intent_hold_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};

use crate::sync_intent_select::MAX_INTENT_SCAN;

/// Reconciles `container.create` intents held with `slot_taken` under `parent_id`
/// after `parent_id`'s remote child listing finishes:
/// - If a synced sibling now owns the same `system_slot`, transitions the local
///   duplicate intent to `Blocked` (`system_slot_taken`) so it is visible and
///   discardable instead of silently stuck `Pending`.
/// - Otherwise clears the `slot_taken` hold so replay can retry cleanly,
///   returning `true` when at least one intent became retry-eligible.
#[inline(never)]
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
    let mut should_replay = false;
    for intent in held_for_parent {
        let slot = all
            .iter()
            .find(|c| c.id == intent.subject_id)
            .and_then(|c| c.system_slot.as_deref());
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
#[path = "tests_create_adoption_reconcile.rs"]
pub(crate) mod tests;
