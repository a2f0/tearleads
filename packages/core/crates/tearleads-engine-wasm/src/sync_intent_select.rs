//! Local-intent eligibility selector and per-lane replay dispatcher for
//! [`super::sync_intent_lanes`].

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpMethod, HttpPort, HttpRequest, RngPort, StoragePort};
use tearleads_client::repos::containers::list_all_containers;
use tearleads_client::repos::documents::record_document_create_target;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, record_local_intent_error_cas, record_local_intent_hold_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::document_link_set::replay_document_placement_intent;
use tearleads_engine::sync::executor::{DefaultSyncLaneExecutor, LocalDocumentPromoteOutcome};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::local_root_reconcile::{
    reconcile_local_root_container, reconcile_local_system_container,
};
use tearleads_engine::sync::mutations::{
    ContainerCreateReplayOutcome, ContainerMoveReplayOutcome, replay_container_create_intent,
    replay_container_move_intent,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

pub(crate) use crate::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};
use crate::sync_intent_lanes::ReplayWorkItem;

pub(crate) const MAX_INTENT_SCAN: usize = 4_096;

struct IntentReplayCtx<'a, 'c, S, H, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    exec: &'a mut DefaultSyncLaneExecutor,
    tx: &'a mut S,
    client: &'a mut SyncHttpClient<'c, H, K>,
    rng: &'a mut R,
    held: &'a mut HeldProjectionCitations,
    now_iso: &'a str,
}

impl<S, H, K, R> IntentReplayCtx<'_, '_, S, H, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    fn promote_local_document(
        &mut self,
        app_kind: &str,
        local_id: &str,
        container_id: &str,
        frozen_seed: Option<&tearleads_engine::sync::document_push::FrozenInitialSeed>,
    ) -> Result<Value, SyncError> {
        let out = self.exec.promote_local_document_with_frozen_seed(
            self.tx,
            self.client,
            self.rng,
            self.held,
            app_kind,
            local_id,
            container_id,
            frozen_seed,
            self.now_iso,
        )?;
        Ok(match out {
            LocalDocumentPromoteOutcome::Created {
                local_id,
                document_id,
            } => {
                let needs_sync = list_queued_history_updates(self.tx, app_kind, &local_id)
                    .map_or(true, |q| !q.is_empty());
                json!({
                    "outcome": "settled",
                    "createdDocumentLocalId": local_id,
                    "createdDocumentId": document_id,
                    "createdDocumentNeedsSync": needs_sync,
                })
            }
            LocalDocumentPromoteOutcome::AlreadyExists { container_id, .. } => json!({
                "outcome": "already_exists",
                "crawlDocumentContainerId": container_id,
            }),
            LocalDocumentPromoteOutcome::AlreadyAssigned {
                local_id,
                document_id: Some(document_id),
            } => json!({
                "outcome": "already_assigned",
                "createdDocumentLocalId": local_id,
                "createdDocumentId": document_id,
            }),
            LocalDocumentPromoteOutcome::AlreadyAssigned {
                document_id: None, ..
            } => json!({ "outcome": "skipped" }),
            LocalDocumentPromoteOutcome::AccessDenied { .. } => {
                json!({ "outcome": "access_denied" })
            }
        })
    }

    fn replay_local_intent(&mut self, intent: &LocalIntentRecord) -> Result<Value, SyncError> {
        match intent.lane {
            LocalIntentLane::ContainerCreate => {
                let out = replay_container_create_intent(
                    self.exec,
                    self.tx,
                    self.client,
                    &PureRustBulkCrypto,
                    self.rng,
                    self.held,
                    intent,
                    self.now_iso,
                )?;
                Ok(match out {
                    ContainerCreateReplayOutcome::Settled {
                        container_id,
                        metadata_document_id,
                    } => {
                        let needs_sync = list_queued_history_updates(
                            self.tx,
                            tearleads_engine::editing::CONTAINER_METADATA_APP_KIND,
                            &container_id,
                        )
                        .map_or(true, |q| !q.is_empty());
                        if needs_sync {
                            json!({
                                "outcome": "settled",
                                "metadataContainerId": container_id,
                                "metadataDocumentId": metadata_document_id,
                            })
                        } else {
                            json!({ "outcome": "settled" })
                        }
                    }
                    ContainerCreateReplayOutcome::SlotTaken {
                        parent_container_id,
                    } => json!({
                        "outcome": "slot_taken",
                        "slotTakenParentId": parent_container_id,
                    }),
                    ContainerCreateReplayOutcome::Deferred => json!({ "outcome": "deferred" }),
                    ContainerCreateReplayOutcome::Parked => json!({ "outcome": "parked" }),
                })
            }
            LocalIntentLane::ContainerMove => {
                let out = replay_container_move_intent(
                    self.exec,
                    self.tx,
                    self.client,
                    &PureRustBulkCrypto,
                    self.rng,
                    self.held,
                    intent,
                    self.now_iso,
                )?;
                let tag = match out {
                    ContainerMoveReplayOutcome::Settled => "settled",
                    ContainerMoveReplayOutcome::Deferred => "deferred",
                    ContainerMoveReplayOutcome::Reverted => "reverted",
                    ContainerMoveReplayOutcome::Parked => "parked",
                };
                Ok(json!({ "outcome": tag }))
            }
            LocalIntentLane::DocumentPlacement => {
                let settled = replay_document_placement_intent(
                    self.exec,
                    self.tx,
                    self.client,
                    &PureRustBulkCrypto,
                    self.rng,
                    self.held,
                    intent,
                    self.now_iso,
                )?;
                Ok(json!({ "outcome": if settled { "settled" } else { "parked" } }))
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn dispatch_intent_replay_lane<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    tx: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    app_kind: &str,
    work: &ReplayWorkItem,
    now_iso: &str,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut ctx = IntentReplayCtx {
        exec,
        tx,
        client,
        rng,
        held,
        now_iso,
    };
    match work {
        ReplayWorkItem::ReconcileLocalRoot {
            local_root_id,
            remote_root_id,
            remote_org_id,
        } => match reconcile_local_root_container(
            ctx.exec,
            ctx.tx,
            ctx.client,
            ctx.held,
            local_root_id,
            remote_root_id,
            remote_org_id,
            ctx.now_iso,
        ) {
            Ok(()) => Ok(json!({ "outcome": "reconciled_local_root" })),
            Err(SyncError::Crypto(_) | SyncError::Keying(_)) => Ok(json!({
                "outcome": "rejected_reconcile_target",
                "rejectedTargetId": remote_root_id,
            })),
            Err(err) => Err(err),
        },
        ReplayWorkItem::ReconcileLocalSystemContainer {
            local_container_id,
            remote_container_id,
            remote_root_id,
            remote_org_id,
            system_slot,
        } => match reconcile_local_system_container(
            ctx.exec,
            ctx.tx,
            ctx.client,
            ctx.held,
            local_container_id,
            remote_container_id,
            remote_root_id,
            remote_org_id,
            system_slot,
            ctx.now_iso,
        ) {
            Ok(()) => Ok(json!({ "outcome": "reconciled_local_system" })),
            Err(SyncError::Crypto(_) | SyncError::Keying(_)) => Ok(json!({
                "outcome": "rejected_reconcile_target",
                "rejectedTargetId": remote_container_id,
            })),
            Err(err) => Err(err),
        },
        ReplayWorkItem::Intent(intent) => ctx.replay_local_intent(intent),
        ReplayWorkItem::CreateLocalDocument {
            local_id,
            container_id,
            frozen_seed,
        } => ctx.promote_local_document(app_kind, local_id, container_id, frozen_seed.as_ref()),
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

pub(crate) fn record_create_target_if_posting_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    work: &ReplayWorkItem,
    req: &HttpRequest,
) {
    if let ReplayWorkItem::CreateLocalDocument {
        local_id,
        container_id,
        ..
    } = work
        && matches!(req.method, HttpMethod::Post)
        && req
            .url
            .split(['?', '#'])
            .next()
            .is_some_and(|p| p.ends_with("/documents"))
    {
        let _ = record_document_create_target(storage, app_kind, local_id, container_id);
    }
}

pub(crate) fn record_intent_keying_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    work: &ReplayWorkItem,
    err: &SyncError,
    now_iso: &str,
) {
    let (operation, obj_kind, obj_id) = match work {
        ReplayWorkItem::CreateLocalDocument { local_id, .. } => {
            ("document.sync", "document", Some(local_id.as_str()))
        }
        _ => ("container.destination.verify", "container", None),
    };
    tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident(
        storage,
        Some(api_origin),
        operation,
        obj_kind,
        obj_id,
        None,
        err,
        now_iso,
    );
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
    use tearleads_client::repos::intents::{list_all_local_intents, upsert_local_intent};

    use crate::host_bridge::HostStoragePort;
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
