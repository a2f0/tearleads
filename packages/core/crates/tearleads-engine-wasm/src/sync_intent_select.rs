//! Local-intent eligibility selector and per-lane replay dispatcher for
//! [`super::sync_intent_lanes`].

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::document_discovery::find_document_listing_revalidation;
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::json_obj;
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
use tearleads_engine::sync::refused_moves::wake_refused_folder_moves;

use crate::host_bridge::EngineHostCallbacks;
use crate::sync_effects::IntentReplayOpState;
pub(crate) use crate::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};
use crate::sync_intent_lanes::ReplayWorkItem;
use crate::sync_runtime::WasmSyncRuntime;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReplayFollowup {
    Normal,
    AwaitDocCrawl,
    AdoptionRefused,
}

pub(crate) const MAX_INTENT_SCAN: usize = 4_096;

fn encode_move_replay_outcome(out: ContainerMoveReplayOutcome) -> Value {
    match out {
        ContainerMoveReplayOutcome::ParentCrawlNeeded {
            parent_container_ids,
        } => json_obj! {
            "outcome": "parked",
            "crawlRoot": parent_container_ids.is_empty(),
            "crawlParentContainerIds": parent_container_ids,
        },
        other => {
            let tag = match other {
                ContainerMoveReplayOutcome::Settled => "settled",
                ContainerMoveReplayOutcome::Superseded => "superseded",
                ContainerMoveReplayOutcome::Deferred => "deferred",
                ContainerMoveReplayOutcome::Reverted => "reverted",
                ContainerMoveReplayOutcome::Parked
                | ContainerMoveReplayOutcome::ParentCrawlNeeded { .. } => "parked",
            };
            json_obj! { "outcome": tag }
        }
    }
}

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
        let promoted = self.exec.promote_local_document_with_frozen_seed(
            self.tx,
            self.client,
            self.rng,
            self.held,
            app_kind,
            local_id,
            container_id,
            frozen_seed,
            self.now_iso,
        );
        // An error would roll the corrected role back with everything else.
        let out = match promoted {
            Err(SyncError::FolderRoleRefuted) => return Ok(json_obj! { "outcome": "create_held" }),
            other => other?,
        };
        Ok(match out {
            LocalDocumentPromoteOutcome::Created {
                local_id,
                document_id,
            } => {
                let owes_read =
                    find_document_listing_revalidation(self.tx, &local_id, &document_id)
                        .map_or(true, |owed| owed.is_some());
                let needs_sync = owes_read
                    || has_queued_history_updates(self.tx, app_kind, &local_id).unwrap_or(true);
                json_obj! {
                    "outcome": "settled",
                    "createdDocumentLocalId": local_id,
                    "createdDocumentId": document_id,
                    "createdDocumentNeedsSync": needs_sync,
                }
            }
            LocalDocumentPromoteOutcome::AlreadyExists { container_id, .. } => json_obj! {
                "outcome": "already_exists",
                "crawlDocumentContainerId": container_id,
            },
            LocalDocumentPromoteOutcome::AlreadyAssigned {
                local_id,
                document_id: Some(document_id),
            } => json_obj! {
                "outcome": "already_assigned",
                "createdDocumentLocalId": local_id,
                "createdDocumentId": document_id,
            },
            LocalDocumentPromoteOutcome::AlreadyAssigned {
                document_id: None, ..
            } => json_obj! { "outcome": "skipped" },
            LocalDocumentPromoteOutcome::AccessDenied { .. } => {
                json_obj! { "outcome": "access_denied" }
            }
            LocalDocumentPromoteOutcome::CreateConflict { .. } => {
                json_obj! { "outcome": "create_conflict" }
            }
        })
    }

    fn replay_local_intent(
        &mut self,
        intent: &LocalIntentRecord,
        adopt_hydrated: bool,
    ) -> Result<Value, SyncError> {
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
                    adopt_hydrated,
                    self.now_iso,
                )?;
                Ok(match out {
                    ContainerCreateReplayOutcome::Settled {
                        container_id,
                        metadata_document_id,
                    } if has_queued_history_updates(
                        self.tx,
                        tearleads_engine::editing::CONTAINER_METADATA_APP_KIND,
                        &container_id,
                    )
                    .unwrap_or(true) =>
                    {
                        json_obj! {
                            "outcome": "settled",
                            "metadataContainerId": container_id,
                            "metadataDocumentId": metadata_document_id,
                        }
                    }
                    ContainerCreateReplayOutcome::SlotTaken {
                        parent_container_id,
                    } => json_obj! {
                        "outcome": "slot_taken",
                        "slotTakenParentId": parent_container_id,
                    },
                    ContainerCreateReplayOutcome::ParentCrawlNeeded {
                        parent_container_ids,
                    } => json_obj! {
                        "outcome": "parked",
                        "crawlParentContainerIds": parent_container_ids,
                    },
                    other => {
                        let tag = match other {
                            ContainerCreateReplayOutcome::Settled { .. } => "settled",
                            ContainerCreateReplayOutcome::RetryWithBackoff => "retry_backoff",
                            ContainerCreateReplayOutcome::Deferred => "deferred",
                            ContainerCreateReplayOutcome::Parked
                            | ContainerCreateReplayOutcome::SlotTaken { .. }
                            | ContainerCreateReplayOutcome::ParentCrawlNeeded { .. } => "parked",
                        };
                        json_obj! { "outcome": tag }
                    }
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
                Ok(encode_move_replay_outcome(out))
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
                Ok(json_obj! { "outcome": if settled { "settled" } else { "parked" } })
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
    adopt_hydrated: bool,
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
            Ok(()) => Ok(json_obj! { "outcome": "reconciled_local_root" }),
            Err(SyncError::Crypto(_) | SyncError::Keying(_)) => Ok(json_obj! {
                "outcome": "rejected_reconcile_target",
                "rejectedTargetId": remote_root_id.as_str(),
            }),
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
            Ok(()) => Ok(json_obj! { "outcome": "reconciled_local_system" }),
            Err(SyncError::Crypto(_) | SyncError::Keying(_)) => Ok(json_obj! {
                "outcome": "rejected_reconcile_target",
                "rejectedTargetId": remote_container_id.as_str(),
            }),
            Err(err) => Err(err),
        },
        ReplayWorkItem::Intent(intent) => ctx.replay_local_intent(intent, adopt_hydrated),
        ReplayWorkItem::CreateLocalDocument {
            local_id,
            container_id,
            frozen_seed,
        } => ctx.promote_local_document(app_kind, local_id, container_id, frozen_seed.as_ref()),
    }
}

impl WasmSyncRuntime {
    #[inline(never)]
    pub(crate) fn finish_intent_replay_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &IntentReplayOpState,
        followup: ReplayFollowup,
        effects: &mut Vec<tearleads_client::execution::HostEffect>,
    ) {
        self.engine.settle_lane(&op.admitted_key, op.admitted_token);
        let now_ms = host.now_ms();
        self.settle_refuted_role_followups(host, now_ms, effects);
        match select_next_eligible_intent(self, host) {
            Ok(SelectedIntent::Run(next)) if followup != ReplayFollowup::AwaitDocCrawl => {
                if !(followup == ReplayFollowup::AdoptionRefused
                    && self.defer_or_schedule_refused_adoption(Some(&next), now_ms))
                {
                    self.engine.request_local_intents_replay();
                }
            }
            Ok(
                SelectedIntent::RetryCooldown { retry_at_ms }
                | SelectedIntent::WaitParentListing {
                    cooldown_retry_at: Some(retry_at_ms),
                    ..
                },
            ) => {
                self.engine.request_local_intents_replay_after(retry_at_ms);
            }
            _ if followup == ReplayFollowup::AdoptionRefused => {
                let _ = self.defer_or_schedule_refused_adoption(None, now_ms);
            }
            _ => {}
        }
    }

    pub(crate) fn reset_retry_state_after_session_or_retry<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        manual_retry: bool,
    ) -> Result<(), (&'static str, String)> {
        let now_iso = crate::host_bridge::format_epoch_ms_iso(host.now_ms());
        let mut storage = crate::host_bridge::HostStoragePort::new(host);
        let woken = tearleads_client::repos::intent_ops::wake_two_factor_denied_intents(
            &mut storage,
            &now_iso,
        )
        .map_err(crate::cmd_errors::repo_err)?;
        // Wake refused folder moves once per launch/sign-in (regardless of
        // whether credentials were installed before or after initial
        // `syncSetSession`); renewed sessions keep `LaunchMoveWakeState::Done`
        // so they never resend refused moves.
        let woken_moves = if !manual_retry
            && self.launch_move_wake == crate::sync_runtime::LaunchMoveWakeState::Pending
        {
            let woken = wake_refused_folder_moves(&mut storage, None, &now_iso)
                .map_err(crate::cmd_errors::repo_err)?;
            self.launch_move_wake = crate::sync_runtime::LaunchMoveWakeState::Done;
            woken
        } else {
            false
        };
        self.clear_adoption_retry_backoff();
        self.engine.scheduler_mut().retry_failed_lanes_first();
        self.engine.realtime_mut().clear_reconnect_backoff();
        if manual_retry {
            self.session_renewal
                .apply(crate::session_renewal::SessionEvent::RetryNow);
        }
        if manual_retry || woken > 0 || woken_moves {
            self.engine.request_local_intents_replay();
        }
        Ok(())
    }

    pub(crate) fn wake_item_for_manual_retry<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        id: &str,
    ) -> Result<(), (&'static str, String)> {
        let now_iso = crate::host_bridge::format_epoch_ms_iso(host.now_ms());
        let mut storage = crate::host_bridge::HostStoragePort::new(host);
        let _ = wake_refused_folder_moves(&mut storage, Some(id), &now_iso)
            .map_err(crate::cmd_errors::repo_err)?;
        self.clear_adoption_retry_for(id);
        self.clear_refused_move_retry(LocalIntentLane::ContainerMove, id);
        self.clear_refused_move_retry(LocalIntentLane::DocumentPlacement, id);
        let app_kind = self.engine.config().app_kind.as_str();
        if let Some(doc) =
            tearleads_client::repos::documents::get_document(&mut storage, app_kind, id)
                .map_err(crate::cmd_errors::repo_err)?
            && let Some(server_id) = doc.document_id.as_deref()
        {
            self.clear_refused_move_retry(LocalIntentLane::DocumentPlacement, server_id);
        }
        self.engine.scheduler_mut().clear_backoff("struct:intents");
        self.engine.request_local_intents_replay();
        Ok(())
    }

    pub(crate) fn clear_adoption_retry_backoff(&mut self) {
        self.adoption_retry_state.clear();
        self.refused_move_retry_state.clear();
    }

    pub(crate) fn adoption_retry_until_ms(&self, subject_id: &str) -> Option<u64> {
        self.adoption_retry_state
            .get(subject_id)
            .map(|r| r.retry_at_ms)
    }

    pub(crate) fn record_adoption_retry_backoff(&mut self, subject_id: &str, now_ms: u64) -> u64 {
        let prev = self
            .adoption_retry_state
            .get(subject_id)
            .map_or(0_u8, |r| r.attempts);
        let delay = (2_000_u64 << u32::from(prev.min(5))).min(60_000);
        let retry_at_ms = now_ms.saturating_add(delay);
        self.adoption_retry_state.insert(
            subject_id.to_owned(),
            crate::sync_runtime::AdoptionRetry {
                attempts: prev.saturating_add(1).min(5),
                retry_at_ms,
            },
        );
        retry_at_ms
    }

    pub(crate) fn defer_adoption_retry_until(&mut self, subject_id: &str, min_retry_at_ms: u64) {
        if let Some(entry) = self.adoption_retry_state.get_mut(subject_id) {
            entry.retry_at_ms = entry.retry_at_ms.max(min_retry_at_ms);
        }
    }

    pub(crate) fn earliest_adoption_retry_after(&self) -> Option<u64> {
        self.adoption_retry_state
            .values()
            .map(|r| r.retry_at_ms)
            .min()
    }

    pub(crate) fn clear_adoption_retry_for(&mut self, subject_id: &str) {
        self.adoption_retry_state.remove(subject_id);
    }

    pub(crate) fn defer_or_schedule_refused_adoption(
        &mut self,
        next: Option<&ReplayWorkItem>,
        now_ms: u64,
    ) -> bool {
        let min_retry = now_ms.saturating_add(2_000);
        if let Some(work) = next {
            let Some(next_id) = self.adoption_retry_subject_id(work) else {
                return false;
            };
            self.defer_adoption_retry_until(&next_id, min_retry);
        }
        let wakeup = self
            .earliest_adoption_retry_after()
            .unwrap_or(min_retry)
            .max(min_retry);
        self.engine.request_local_intents_replay_after(wakeup);
        true
    }

    pub(crate) fn adoption_retry_subject_id(&self, work: &ReplayWorkItem) -> Option<String> {
        match work {
            ReplayWorkItem::Intent(i)
                if i.lane == LocalIntentLane::ContainerCreate
                    && self.adoption_retry_state.contains_key(&i.subject_id) =>
            {
                Some(i.subject_id.clone())
            }
            _ => None,
        }
    }
}
