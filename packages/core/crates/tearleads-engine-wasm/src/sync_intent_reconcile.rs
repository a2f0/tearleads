//! Parent-lane reconciliation helpers for held `slot_taken` and
//! `destination_deleted` / tombstoned `container.create` intents.

use std::collections::BTreeSet;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{get_container, list_all_containers};
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, record_local_intent_error_cas, record_local_intent_hold_cas,
    reset_local_intent_to_pending_cas, settle_quarantined_container_create_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};
use tearleads_core::canonical::StringMap;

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

/// Reconciles `container.create` intents after any parent-lane discovery pass:
/// - Any `Pending` or `Unavailable(destination_deleted | container_not_found)`
///   intent explicitly named by a `deleted` parent-lane tombstone whose
///   `containers` row is absent is settled atomically (dropping an unedited
///   birth metadata seed or retaining >1 offline edits in
///   `dormant_container_metadata` using the pre-deletion organization id).
///   `access_revoked` tombstones and pure descendant cascades are NOT cleared
///   here (`ContainerTombstoneRecovery.tla::LocalWorkSurvives`).
/// - Any `Unavailable(destination_deleted | container_not_found)` intent whose
///   container was JUST hydrated on this parent lane (`hydrated_container_ids`)
///   with `server_created_at.is_some()` is reset to `Pending` so the next
///   `LocalIntents` pass adopts it through verified birth-lineage check.
///
/// Returns `true` when at least one intent was reset to `Pending` and needs replay.
#[inline(never)]
pub(crate) fn reconcile_deleted_create_intents_after_parent_lane<S: StoragePort + ?Sized>(
    storage: &mut S,
    explicit_deleted_containers: &[(String, Option<String>)],
    hydrated_container_ids: &[String],
    now_iso: &str,
) -> bool {
    let explicit_deleted: StringMap<Option<&str>> = StringMap::from_pairs(
        explicit_deleted_containers
            .iter()
            .map(|(cid, org)| (cid.clone(), org.as_deref())),
    );
    let hydrated: BTreeSet<&str> = hydrated_container_ids.iter().map(String::as_str).collect();
    if explicit_deleted.is_empty() && hydrated.is_empty() {
        return false;
    }
    let mut should_replay = false;

    if let Ok(unavailable) = list_local_intents_by_lane_status_bounded(
        storage,
        LocalIntentLane::ContainerCreate,
        LocalIntentSyncStatus::Unavailable,
        MAX_INTENT_SCAN,
    ) {
        for intent in unavailable {
            if !matches!(
                intent.failure_code.as_deref(),
                Some("destination_deleted" | "container_not_found")
            ) {
                continue;
            }
            if let Some(known_org) = explicit_deleted.get(intent.subject_id.as_str()).copied() {
                if matches!(get_container(storage, &intent.subject_id), Ok(None)) {
                    let _ = settle_quarantined_container_create_cas(
                        storage, &intent, known_org, now_iso,
                    );
                }
                continue;
            }
            if hydrated.contains(intent.subject_id.as_str())
                && matches!(
                    get_container(storage, &intent.subject_id),
                    Ok(Some(ref ctr)) if ctr.server_created_at.is_some()
                )
                && reset_local_intent_to_pending_cas(
                    storage,
                    LocalIntentLane::ContainerCreate,
                    &intent.subject_id,
                    &intent.id,
                    &intent.updated_at,
                    now_iso,
                )
                .unwrap_or(false)
            {
                should_replay = true;
            }
        }
    }

    if !explicit_deleted.is_empty()
        && let Ok(pending) = list_local_intents_by_lane_status_bounded(
            storage,
            LocalIntentLane::ContainerCreate,
            LocalIntentSyncStatus::Pending,
            MAX_INTENT_SCAN,
        )
    {
        for intent in pending {
            let Some(known_org) = explicit_deleted.get(intent.subject_id.as_str()).copied() else {
                continue;
            };
            if matches!(get_container(storage, &intent.subject_id), Ok(None)) {
                let _ =
                    settle_quarantined_container_create_cas(storage, &intent, known_org, now_iso);
            }
        }
    }

    should_replay
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
#[path = "tests_create_adoption_reconcile.rs"]
mod tests;
