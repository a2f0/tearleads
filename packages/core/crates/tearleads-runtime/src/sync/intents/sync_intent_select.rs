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
use tearleads_engine::sync::ids::{ContainerId, OrganizationId};
use tearleads_engine::sync::local_root_reconcile::{
    LocalContainerReconcileInput, LocalReconcileTarget, reconcile_local_container,
};
use tearleads_engine::sync::mutations::{
    ContainerCreateReplayOutcome, ContainerMoveReplayOutcome, replay_container_create_intent,
    replay_container_move_intent,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::refused_moves::wake_refused_folder_moves;
use tearleads_engine::sync::session_root::{
    RootAuthority, RootCheck, VerifyOrganizationRootTarget, root_refusal_code,
    verify_organization_root,
};

use crate::host_bridge::EngineHostCallbacks;
pub(crate) use crate::sync::intents::sync_intent_eligible::{
    SelectedIntent, select_next_eligible_intent,
};
use crate::sync::intents::sync_intent_roots::ReplayWorkItem;
use crate::sync::sync_effects::IntentReplayOpState;
use crate::sync::sync_runtime::WasmSyncRuntime;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReplayFollowup {
    Normal,
    AwaitDocCrawl,
    AdoptionRefused,
}

pub(crate) const MAX_INTENT_SCAN: usize = 4_096;

/// Replay result for a folder whose history proves that it is not the target.
fn refused_target(err: &SyncError, target_id: &str) -> Value {
    json_obj! {
        "outcome": "rejected_reconcile_target",
        "rejectedTargetId": target_id,
        "refusalCode": root_refusal_code(err),
    }
}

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
            LocalDocumentPromoteOutcome::Held => json_obj! { "outcome": "parked" },
            LocalDocumentPromoteOutcome::AccessDenied { .. } => {
                json_obj! { "outcome": "access_denied" }
            }
            LocalDocumentPromoteOutcome::CreateConflict { .. } => {
                json_obj! { "outcome": "create_conflict" }
            }
        })
    }

    /// Verifies the root a sign-in or the folder list named. A folder that the
    /// server does not hand out is left alone until the next sign-in or a switch
    /// to its organization, so that it cannot hold up the other work on this lane.
    /// Any other failed read is an error, and the check is repeated.
    fn verify_root(
        &mut self,
        root_id: &str,
        organization_id: &str,
        own: bool,
    ) -> Result<Value, SyncError> {
        let user_id = self.exec.author().signer_user_id.clone();
        let authority = if own {
            RootAuthority::Owner(&user_id)
        } else {
            RootAuthority::FirstVerified
        };
        match verify_organization_root(
            self.exec,
            self.tx,
            self.client,
            self.held,
            VerifyOrganizationRootTarget {
                root_id: ContainerId::new(root_id),
                organization_id: OrganizationId::new(organization_id),
                authority,
                now_iso: self.now_iso,
            },
        ) {
            Ok(RootCheck::Verified) => Ok(json_obj! { "outcome": "verified_root" }),
            Ok(RootCheck::Unavailable) => Ok(json_obj! {
                "outcome": "root_unavailable",
                "rejectedTargetId": root_id,
            }),
            Err(err) if root_refusal_code(&err).is_some() => Ok(refused_target(&err, root_id)),
            Err(err) => Err(err),
        }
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
                let mut ports = tearleads_engine::sync::MutationPorts {
                    exec: self.exec,
                    storage: self.tx,
                    client: self.client,
                    crypto: &PureRustBulkCrypto,
                    rng: self.rng,
                    held: self.held,
                };
                let settled = replay_document_placement_intent(&mut ports, intent, self.now_iso)?;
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
        ReplayWorkItem::VerifyOrganizationRoot {
            root_id,
            organization_id,
            kind,
        } => ctx.verify_root(root_id, organization_id, kind.is_own()),
        ReplayWorkItem::ReconcileLocalRoot {
            local_root_id,
            remote_root_id,
            remote_org_id,
        } => {
            let req = LocalContainerReconcileInput {
                remote_org_id: OrganizationId::new(remote_org_id),
                target: LocalReconcileTarget::Root {
                    local_root_id: ContainerId::new(local_root_id),
                    remote_root_id: ContainerId::new(remote_root_id),
                },
                now_iso: ctx.now_iso,
            };
            match reconcile_local_container(ctx.exec, ctx.tx, ctx.client, ctx.held, &req) {
                Ok(()) => Ok(json_obj! { "outcome": "reconciled_local_root" }),
                Err(err) if root_refusal_code(&err).is_some() => {
                    Ok(refused_target(&err, remote_root_id))
                }
                Err(err) => Err(err),
            }
        }
        ReplayWorkItem::ReconcileLocalSystemContainer {
            local_container_id,
            remote_container_id,
            remote_root_id,
            remote_org_id,
            system_slot,
        } => {
            let req = LocalContainerReconcileInput {
                remote_org_id: OrganizationId::new(remote_org_id),
                target: LocalReconcileTarget::System {
                    local_container_id: ContainerId::new(local_container_id),
                    remote_container_id: ContainerId::new(remote_container_id),
                    remote_root_id: ContainerId::new(remote_root_id),
                    system_slot,
                },
                now_iso: ctx.now_iso,
            };
            match reconcile_local_container(ctx.exec, ctx.tx, ctx.client, ctx.held, &req) {
                Ok(()) => Ok(json_obj! { "outcome": "reconciled_local_system" }),
                Err(err) if root_refusal_code(&err).is_some() => {
                    Ok(refused_target(&err, remote_container_id))
                }
                Err(err) => Err(err),
            }
        }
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
        // A tombstone may have waited for the end of a move.
        self.engine
            .request_held_placements(&mut crate::host_bridge::HostStoragePort::new(host));
        match select_next_eligible_intent(self, host) {
            Ok(SelectedIntent::Run(next) | SelectedIntent::RunAgain { work: next, .. })
                if followup != ReplayFollowup::AwaitDocCrawl =>
            {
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
            // The next run asks for the listing and is then woken by it, also by an empty one.
            Ok(SelectedIntent::WaitParentListing { .. })
                if followup != ReplayFollowup::AwaitDocCrawl =>
            {
                self.engine.request_local_intents_replay();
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
            && self.launch_move_wake == crate::sync::sync_runtime::LaunchMoveWakeState::Pending
        {
            let woken = wake_refused_folder_moves(&mut storage, None, &now_iso)
                .map_err(crate::cmd_errors::repo_err)?;
            self.launch_move_wake = crate::sync::sync_runtime::LaunchMoveWakeState::Done;
            woken
        } else {
            false
        };
        let cleared_backoff = self.clear_adoption_retry_backoff();
        self.engine.scheduler_mut().retry_failed_lanes_first();
        self.engine.realtime_mut().clear_reconnect_backoff();
        if manual_retry {
            self.session_renewal
                .apply(crate::auth::session_renewal::SessionEvent::RetryNow);
            self.enrollment_retry
                .apply(crate::auth::enrollment_retry::EnrollmentRetryEvent::RetryNow);
            self.personal_org_rotation
                .apply(crate::org::personal_org_rotation_retry::PersonalOrgRotationEvent::RetryNow);
            let mut rng = crate::host_bridge::HostRng::new(host);
            self.enqueue_durable_outbound_syncs(&mut storage, &mut rng, false);
        }
        if manual_retry || woken > 0 || woken_moves || cleared_backoff {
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
        let server_id =
            tearleads_client::repos::documents::get_document(&mut storage, app_kind, id)
                .map_err(crate::cmd_errors::repo_err)?
                .and_then(|doc| doc.document_id);
        if let Some(server_id) = server_id.as_deref() {
            self.clear_refused_move_retry(LocalIntentLane::DocumentPlacement, server_id);
        }
        self.failed_tries
            .forget_item(&mut storage, id, server_id.as_deref())
            .map_err(crate::cmd_errors::repo_err)?;
        self.engine.scheduler_mut().clear_backoff("struct:intents");
        self.engine.request_local_intents_replay();
        Ok(())
    }
}
