//! Local-intent eligibility selector and per-lane replay dispatcher for
//! [`super::sync_intent_lanes`].

use serde_json::{Value, json};
use tearleads_client::backup::table::parse_iso_timestamp_ms;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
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

const MAX_INTENT_SCAN: usize = 64;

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
