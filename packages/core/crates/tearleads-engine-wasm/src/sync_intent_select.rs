//! Local-intent eligibility selector and per-lane replay dispatcher for
//! [`super::sync_intent_lanes`].

use serde_json::{Value, json};
use tearleads_client::backup::table::parse_iso_timestamp_ms;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{get_container, list_all_containers};
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, record_local_intent_error_cas, record_local_intent_hold_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngine;
use tearleads_engine::sync::document_link_set::replay_document_placement_intent;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    ContainerCreateReplayOutcome, ContainerMoveReplayOutcome, replay_container_create_intent,
    replay_container_move_intent,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

const MAX_INTENT_SCAN: usize = 4_096;

pub(crate) enum SelectedIntent {
    Run(Box<LocalIntentRecord>),
    WaitParentListing { parent_id: String },
    None,
}

fn select_create_intent<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    waiting_parent: &mut Option<String>,
) -> Result<Option<LocalIntentRecord>, SyncError> {
    for intent in list_local_intents_by_lane_status_bounded(
        storage,
        LocalIntentLane::ContainerCreate,
        LocalIntentSyncStatus::Pending,
        MAX_INTENT_SCAN,
    )? {
        if let Some(ctr) = get_container(storage, &intent.subject_id)?
            && engine.is_organization_sync_blocked(&ctr.organization_id)
        {
            continue;
        }
        match &intent.hold {
            LocalIntentHold::Held { kind, .. }
                if kind == "slot_taken" || kind == "path_too_deep" =>
            {
                continue;
            }
            LocalIntentHold::Held { kind, since } if kind == "awaiting_parent_listing" => {
                let lane_id = format!("parent:{}", intent.target_container_id);
                let checked = storage
                    .exec(&SqlQuery {
                        sql: r#"SELECT checked_at FROM "container_sync_watermarks"
                                WHERE lane_kind = 'container_parent' AND lane_id = ?1 LIMIT 1"#
                            .to_owned(),
                        bindings: vec![SqlValue::Text(lane_id)],
                    })?
                    .rows
                    .first()
                    .and_then(|r| match r.columns.get("checked_at") {
                        Some(SqlValue::Text(s)) => Some(s.clone()),
                        _ => None,
                    });
                let checked_before_hold = checked.as_deref().is_none_or(|c| {
                    match (parse_iso_timestamp_ms(c), parse_iso_timestamp_ms(since)) {
                        (Some(cm), Some(sm)) => cm < sm,
                        _ => c < since.as_str(),
                    }
                });
                if checked_before_hold {
                    if waiting_parent.is_none() {
                        *waiting_parent = Some(intent.target_container_id.clone());
                    }
                    continue;
                }
            }
            _ => {}
        }
        if get_container(storage, &intent.target_container_id)?
            .is_some_and(|p| p.server_created_at.is_none())
        {
            continue;
        }
        return Ok(Some(intent));
    }
    Ok(None)
}

pub(crate) fn select_next_eligible_intent<H: EngineHostCallbacks>(
    engine: &SyncEngine,
    host: &H,
) -> Result<SelectedIntent, SyncError> {
    let mut storage = HostStoragePort::new(host);
    let mut waiting_parent: Option<String> = None;

    if let Some(intent) = select_create_intent(engine, &mut storage, &mut waiting_parent)? {
        return Ok(SelectedIntent::Run(Box::new(intent)));
    }
    for intent in list_local_intents_by_lane_status_bounded(
        &mut storage,
        LocalIntentLane::ContainerMove,
        LocalIntentSyncStatus::Pending,
        MAX_INTENT_SCAN,
    )? {
        if let Some(ctr) = get_container(&mut storage, &intent.subject_id)?
            && (engine.is_organization_sync_blocked(&ctr.organization_id)
                || ctr.server_created_at.is_none())
        {
            continue;
        }
        if get_container(&mut storage, &intent.target_container_id)?
            .is_some_and(|dst| dst.server_created_at.is_none())
        {
            continue;
        }
        return Ok(SelectedIntent::Run(Box::new(intent)));
    }
    for intent in list_local_intents_by_lane_status_bounded(
        &mut storage,
        LocalIntentLane::DocumentPlacement,
        LocalIntentSyncStatus::Pending,
        MAX_INTENT_SCAN,
    )? {
        if let Some(dst) = get_container(&mut storage, &intent.target_container_id)?
            && (engine.is_organization_sync_blocked(&dst.organization_id)
                || dst.server_created_at.is_none())
        {
            continue;
        }
        let targets = list_intent_link_targets(&mut storage, std::slice::from_ref(&intent.id))?
            .remove(&intent.id)
            .unwrap_or_default();
        let mut blocked_local = false;
        for t in &targets {
            if t.operation == IntentLinkOperation::Link
                && get_container(&mut storage, &t.container_id)?
                    .is_some_and(|c| c.server_created_at.is_none())
            {
                blocked_local = true;
                break;
            }
        }
        if !blocked_local {
            return Ok(SelectedIntent::Run(Box::new(intent)));
        }
    }
    Ok(waiting_parent.map_or(SelectedIntent::None, |parent_id| {
        SelectedIntent::WaitParentListing { parent_id }
    }))
}

pub(crate) fn dispatch_intent_replay_lane<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    tx: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    match intent.lane {
        LocalIntentLane::ContainerCreate => replay_container_create_intent(
            exec,
            tx,
            client,
            &PureRustBulkCrypto,
            rng,
            held,
            intent,
            now_iso,
        )
        .map(|out| match out {
            ContainerCreateReplayOutcome::Settled {
                container_id,
                metadata_document_id,
            } => json!({
                "outcome": "settled",
                "metadataContainerId": container_id,
                "metadataDocumentId": metadata_document_id,
            }),
            ContainerCreateReplayOutcome::SlotTaken {
                parent_container_id,
            } => json!({
                "outcome": "slot_taken",
                "slotTakenParentId": parent_container_id,
            }),
            ContainerCreateReplayOutcome::Deferred => json!({ "outcome": "deferred" }),
            ContainerCreateReplayOutcome::Parked => json!({ "outcome": "parked" }),
        }),
        LocalIntentLane::ContainerMove => replay_container_move_intent(
            exec,
            tx,
            client,
            &PureRustBulkCrypto,
            rng,
            held,
            intent,
            now_iso,
        )
        .map(|out| {
            let tag = match out {
                ContainerMoveReplayOutcome::Settled => "settled",
                ContainerMoveReplayOutcome::Deferred => "deferred",
                ContainerMoveReplayOutcome::Reverted => "reverted",
                ContainerMoveReplayOutcome::Parked => "parked",
            };
            json!({ "outcome": tag })
        }),
        LocalIntentLane::DocumentPlacement => replay_document_placement_intent(
            exec,
            tx,
            client,
            &PureRustBulkCrypto,
            rng,
            held,
            intent,
            now_iso,
        )
        .map(|settled| json!({ "outcome": if settled { "settled" } else { "parked" } })),
    }
}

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
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
    use tearleads_client::repos::intents::{list_all_local_intents, upsert_local_intent};

    use crate::test_host::NativeCallbackHost;

    fn make_ctr(id: &str, parent_id: &str, slot: &str, synced: bool, now: &str) -> ContainerRecord {
        ContainerRecord {
            id: id.to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: Some(parent_id.to_owned()),
            metadata_document_id: Some(format!("meta-{id}")),
            system_slot: Some(slot.to_owned()),
            display_name: Some("Contacts".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: false,
            local_created_at: now.to_owned(),
            local_updated_at: now.to_owned(),
            server_created_at: synced.then(|| now.to_owned()),
            server_updated_at: synced.then(|| now.to_owned()),
        }
    }

    fn seed_slot_intent(
        storage: &mut HostStoragePort<'_, NativeCallbackHost>,
        id: &str,
        parent_id: &str,
        slot: &str,
    ) {
        let now = "2026-04-07T00:00:00.000Z";
        upsert_container(storage, &make_ctr(id, parent_id, slot, false, now)).unwrap();
        upsert_local_intent(
            storage,
            &LocalIntentRecord {
                id: format!("intent-{id}"),
                lane: LocalIntentLane::ContainerCreate,
                intent_type: "container.create".to_owned(),
                subject_id: id.to_owned(),
                local_id: None,
                target_container_id: parent_id.to_owned(),
                source_container_id: None,
                replace_linked_containers: false,
                remote_container_id: None,
                remote_metadata_document_id: None,
                remote_metadata_access_state_hash: None,
                sync_status: LocalIntentSyncStatus::Pending,
                hold: LocalIntentHold::Held {
                    kind: "slot_taken".to_owned(),
                    since: now.to_owned(),
                },
                failure_code: None,
                last_error: None,
                last_attempted_at: None,
                created_at: now.to_owned(),
                updated_at: now.to_owned(),
            },
        )
        .unwrap();
    }

    #[test]
    fn reconcile_slot_taken_blocks_duplicate_or_releases_transient_hold() {
        let (host, _state) = crate::tests_mutations::setup_local_root();
        let mut storage = HostStoragePort::new(&host);
        let parent = "root-1";
        let now = "2026-04-07T00:01:00.000Z";
        seed_slot_intent(&mut storage, "local-free", parent, "contacts");
        assert!(reconcile_slot_taken_intents_for_parent(
            &mut storage,
            parent,
            now
        ));
        let all = list_all_local_intents(&mut storage, 64).unwrap();
        let released = all.iter().find(|i| i.subject_id == "local-free").unwrap();
        assert_eq!(released.sync_status, LocalIntentSyncStatus::Pending);
        assert_eq!(released.hold, LocalIntentHold::None);

        seed_slot_intent(&mut storage, "local-dup", parent, "contacts");
        upsert_container(
            &mut storage,
            &make_ctr("remote-contacts", parent, "contacts", true, now),
        )
        .unwrap();
        assert!(!reconcile_slot_taken_intents_for_parent(
            &mut storage,
            parent,
            now
        ));
        let all2 = list_all_local_intents(&mut storage, 64).unwrap();
        let blocked = all2.iter().find(|i| i.subject_id == "local-dup").unwrap();
        assert_eq!(blocked.sync_status, LocalIntentSyncStatus::Blocked);
        assert_eq!(blocked.failure_code.as_deref(), Some("system_slot_taken"));
        assert_eq!(blocked.hold, LocalIntentHold::None);
    }
}
