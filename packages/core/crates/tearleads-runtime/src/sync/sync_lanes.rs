//! Step-driven lane admission and container parent-lane crawl handlers for
//! [`super::sync_runtime::WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::{get_container_tombstone, list_all_containers};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::{
    ParentLaneBatchEntry, ParentLaneCrawlOutcome, ParentLaneMode, ROOT_MEMBERSHIP_LANE_ID,
    RootMembershipSweep, SyncWatermarkWire, step_container_parent_lanes_batch,
};
use tearleads_engine::sync::coordinator::{AdmittedLane, SyncEngine, SyncLaneKind};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::session_state::SyncHostDeps;
use crate::sync::recovery::sync_false_deletions::DoubtfulAdmission;
use crate::sync::recovery::sync_root_membership::{
    ParentLaneAdmittedEntry, ParentLanePageState, ParentLaneSlotKind, RootDeltaLaneState,
    RootSweepPairing, WasmRootMembershipState, WasmSweepLifecycle,
};
use crate::sync::sync_effects::{PendingHttpOp, StepHttpPort};
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;

const MAX_PARENT_LANE_BATCH_SIZE: usize = 32;

pub(crate) enum LaneStartOutcome {
    PendingHttp,
    Settled,
}

struct BuiltParentLaneBatch {
    lanes: Vec<ParentLaneAdmittedEntry>,
    root_membership: Option<WasmRootMembershipState>,
}

impl WasmSyncRuntime {
    pub(crate) fn try_admit_next_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        loop {
            // Each time, since a move can settle without a request.
            self.resume_writes_after_moves(host);
            let Some(admitted) = self.engine.scheduler_mut().admit_next(now_ms) else {
                return;
            };
            let outcome =
                match self.start_admitted_lane(host, sync_deps, now_ms, &admitted, effects) {
                    Ok(outcome) => outcome,
                    Err((code, msg)) => {
                        let err = SyncError::Protocol(format!("{code}: {msg}"));
                        let (key, token) = (&admitted.key, admitted.token);
                        self.fail_shown_lane(key, token, now_ms, &err, effects);
                        LaneStartOutcome::Settled
                    }
                };
            if matches!(outcome, LaneStartOutcome::PendingHttp) {
                return;
            }
        }
    }

    #[inline(never)]
    pub(crate) fn try_admit_discovery_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        if let Some(admitted) = self
            .engine
            .scheduler_mut()
            .admit_ready_container_documents(now_ms, 1)
            .into_iter()
            .next()
        {
            if let SyncLaneKind::ContainerDocuments { container_id } = admitted.kind.clone()
                && let Err((code, msg)) =
                    self.start_document_lane(host, now_ms, &admitted, &container_id, effects)
            {
                let err = SyncError::Protocol(format!("{code}: {msg}"));
                self.fail_admitted_lane(&admitted, now_ms, &err);
            }
            return;
        }
        if let Some(admitted) = self
            .engine
            .scheduler_mut()
            .admit_ready_container_parents(now_ms, 1)
            .into_iter()
            .next()
            && let SyncLaneKind::ContainerParent { parent_id } = admitted.kind.clone()
            && let Err((code, msg)) =
                self.start_parent_lane(host, now_ms, &admitted, parent_id.as_deref(), effects)
        {
            let err = SyncError::Protocol(format!("{code}: {msg}"));
            self.fail_admitted_lane(&admitted, now_ms, &err);
        }
    }

    pub(crate) fn fail_live_lane(
        &mut self,
        admitted_key: &str,
        admitted_token: u64,
        now_ms: u64,
        err: &SyncError,
    ) {
        if let SyncError::TransparencyWitnessFreshnessExpired(msg) = err {
            self.transparency_freshness.note_expired_lane_error(msg);
        }
        self.engine
            .settle_failed_lane(admitted_key, admitted_token, now_ms, err);
    }

    fn fail_admitted_lane(&mut self, admitted: &AdmittedLane, now_ms: u64, err: &SyncError) {
        self.fail_live_lane(&admitted.key, admitted.token, now_ms, err);
    }

    fn start_admitted_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        now_ms: u64,
        admitted: &AdmittedLane,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
        match &admitted.kind {
            SyncLaneKind::ContainerParent { parent_id } => {
                self.start_parent_lane(host, now_ms, admitted, parent_id.as_deref(), effects)
            }
            SyncLaneKind::ContainerDocuments { container_id } => {
                self.start_document_lane(host, now_ms, admitted, container_id, effects)
            }
            SyncLaneKind::ContainerRestorations | SyncLaneKind::HeldPlacements => {
                self.start_signed_read(host, now_ms, admitted, effects)
            }
            SyncLaneKind::LocalIntents => {
                self.start_local_intents_lane(host, now_ms, admitted, effects)
            }
            SyncLaneKind::MetadataDocumentSync {
                container_id,
                document_id,
            } => self.admit_metadata_document_sync(
                host,
                sync_deps,
                now_ms,
                admitted,
                container_id,
                document_id,
                effects,
            ),
            SyncLaneKind::DocumentSync {
                local_id,
                document_id,
            } => self.admit_document_or_attachment_lane(
                host,
                sync_deps,
                now_ms,
                admitted,
                local_id,
                document_id,
                false,
                effects,
            ),
            SyncLaneKind::AttachmentSync {
                local_id,
                document_id,
            } => self.admit_document_or_attachment_lane(
                host,
                sync_deps,
                now_ms,
                admitted,
                local_id,
                document_id,
                true,
                effects,
            ),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn admit_document_or_attachment_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        now_ms: u64,
        admitted: &AdmittedLane,
        local_id: &str,
        document_id: &str,
        is_attachment: bool,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        let mut doubtful_orgs = None;
        let org_blocked = if get_document_purge_checkpoint(&mut storage, document_id)
            .map_err(crate::cmd_errors::repo_err)?
            .is_some()
        {
            match self.resolve_doubtful_deletion_orgs(&mut storage, document_id, is_attachment)? {
                DoubtfulAdmission::NotDoubtful => {
                    self.engine.settle_lane(&admitted.key, admitted.token);
                    return Ok(LaneStartOutcome::Settled);
                }
                DoubtfulAdmission::AllPaused => true,
                DoubtfulAdmission::Check(orgs) => {
                    doubtful_orgs = Some(orgs);
                    false
                }
            }
        } else if !is_attachment && local_id.is_empty() {
            // Synthetic deletion-check lane whose purge checkpoint was already cleared.
            self.engine.settle_lane(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        } else {
            self.engine
                .is_document_keys_org_blocked(&mut storage, local_id, document_id)
                .map_err(crate::cmd_errors::sync_err)?
        };
        if org_blocked {
            self.engine
                .park_lane(admitted.key.clone(), admitted.kind.clone());
            self.engine.settle_lane(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        if self.executor.is_some() {
            return Ok(if is_attachment {
                self.start_live_attachment_sync(
                    host,
                    sync_deps,
                    admitted,
                    local_id,
                    document_id,
                    effects,
                )
            } else {
                let app_kind = self.engine.config().app_kind.clone();
                self.start_live_document_sync(
                    host,
                    sync_deps,
                    now_ms,
                    admitted,
                    app_kind,
                    local_id,
                    document_id,
                    doubtful_orgs,
                    effects,
                )
            });
        }
        let pair_key = format!("{local_id}\0{document_id}");
        if is_attachment {
            self.pending_attachment_syncs
                .insert(pair_key, (local_id.to_owned(), document_id.to_owned()));
        } else {
            self.pending_document_syncs
                .insert(pair_key, (local_id.to_owned(), document_id.to_owned()));
        }
        effects.push(HostEffect::InvalidateSlices {
            slice_keys: vec!["sync-queues".to_owned()],
        });
        self.engine.settle_lane(&admitted.key, admitted.token);
        Ok(LaneStartOutcome::Settled)
    }

    fn enqueue_existing_container_crawls<H: EngineHostCallbacks>(&mut self, host: &H) {
        let mut storage = HostStoragePort::new(host);
        if let Ok(all) = list_all_containers(&mut storage) {
            for ctr in all {
                if ctr.server_created_at.is_some()
                    && !self
                        .engine
                        .is_organization_sync_blocked(&ctr.organization_id)
                    && get_container_tombstone(&mut storage, &ctr.id)
                        .ok()
                        .flatten()
                        .is_none_or(|t| t.cleared)
                {
                    self.engine.request_container_crawl(Some(ctr.id));
                }
            }
        }
    }

    fn build_active_parent_lanes<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        batch_admitted: &[(AdmittedLane, Option<String>)],
        settled: &mut [bool],
    ) -> Result<BuiltParentLaneBatch, (&'static str, String)> {
        let mut rng = HostRng::new(host);
        let revalidation_revision =
            SyncEngine::next_revalidation_revision(&mut rng).map_err(crate::cmd_errors::rng_err)?;

        let mut storage = HostStoragePort::new(host);
        let mut active_lanes = Vec::with_capacity(batch_admitted.len() + 1);
        let refresh_epoch = self.root_refresh_epoch;
        let paused_org_ids = self.engine.paused_organization_ids();
        let mut root_membership: Option<WasmRootMembershipState> = None;
        let mut append_ids_only_lane = false;
        for (idx, (lane_admitted, pid)) in batch_admitted.iter().enumerate() {
            if let Some(p) = pid.as_deref() {
                let blocked = self
                    .engine
                    .is_container_org_blocked(&mut storage, p)
                    .map_err(crate::cmd_errors::sync_err)?;
                let tombstoned = !blocked
                    && get_container_tombstone(&mut storage, p)
                        .map_err(crate::cmd_errors::repo_err)?
                        .is_some_and(|t| !t.cleared);
                if blocked || tombstoned {
                    if blocked {
                        self.engine
                            .park_lane(lane_admitted.key.clone(), lane_admitted.kind.clone());
                    }
                    self.on_parent_lane_failed(Some(p), refresh_epoch);
                    self.engine
                        .settle_lane(&lane_admitted.key, lane_admitted.token);
                    if let Some(slot) = settled.get_mut(idx) {
                        *slot = true;
                    }
                    continue;
                }
            }
            let lane_key = ContainerSyncLane::Parent(pid.clone());
            let watermark = get_container_sync_watermark(&mut storage, &lane_key)
                .map_err(crate::cmd_errors::repo_err)?
                .map(|wm| SyncWatermarkWire {
                    id: wm.watermark_id,
                    updated_at: wm.watermark_updated_at,
                });
            let lane_id = pid
                .as_deref()
                .map_or_else(|| "root".to_owned(), |p| format!("parent:{p}"));
            if pid.is_none() {
                let pairing = if watermark.is_some() {
                    RootSweepPairing::WarmPairedIds
                } else {
                    RootSweepPairing::ColdFull
                };
                root_membership = Some(WasmRootMembershipState {
                    sweep: WasmSweepLifecycle::Active(RootMembershipSweep::new()),
                    pairing,
                    revalidation_revision: revalidation_revision.clone(),
                    delta_state: RootDeltaLaneState::Running,
                    accumulated_outcome: ParentLaneCrawlOutcome::default(),
                });
                append_ids_only_lane = pairing == RootSweepPairing::WarmPairedIds;
            }
            active_lanes.push(ParentLaneAdmittedEntry {
                kind: ParentLaneSlotKind::Admitted {
                    admitted_key: lane_admitted.key.clone(),
                    admitted_token: lane_admitted.token,
                    root_crawl_id: None,
                },
                started_refresh_epoch: refresh_epoch,
                entry: ParentLaneBatchEntry::new(
                    pid.clone(),
                    lane_id,
                    watermark,
                    revalidation_revision.clone(),
                    paused_org_ids.clone(),
                ),
            });
        }
        if append_ids_only_lane {
            let mut membership_entry = ParentLaneBatchEntry::new(
                None,
                ROOT_MEMBERSHIP_LANE_ID.to_owned(),
                None,
                revalidation_revision,
                paused_org_ids,
            );
            membership_entry.mode = ParentLaneMode::MembershipIds;
            active_lanes.push(ParentLaneAdmittedEntry {
                kind: ParentLaneSlotKind::Membership,
                started_refresh_epoch: refresh_epoch,
                entry: membership_entry,
            });
        }
        Ok(BuiltParentLaneBatch {
            lanes: active_lanes,
            root_membership,
        })
    }

    fn start_parent_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        admitted: &AdmittedLane,
        parent_id: Option<&str>,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
        if !matches!(
            self.engine.pause_read_state(),
            OrganizationSyncPauseRead::Read
        ) {
            self.engine
                .park_lane(admitted.key.clone(), admitted.kind.clone());
            self.engine.settle_lane(&admitted.key, admitted.token);
            self.on_parent_lane_not_admitted(parent_id, now_ms);
            return Ok(LaneStartOutcome::Settled);
        }

        if parent_id.is_none() {
            self.enqueue_existing_container_crawls(host);
        }

        let mut batch_admitted = Vec::with_capacity(MAX_PARENT_LANE_BATCH_SIZE);
        batch_admitted.push((admitted.clone(), parent_id.map(str::to_owned)));
        // Reserve one slot so pairing synthetic `"root:membership"` stays within
        // `MAX_PARENT_LANE_BATCH_SIZE` (32) whenever `"root"` is in the batch.
        let max_extras = MAX_PARENT_LANE_BATCH_SIZE.saturating_sub(2);
        let extras = self
            .engine
            .scheduler_mut()
            .admit_ready_container_parents(now_ms, max_extras);
        for extra in extras {
            if let SyncLaneKind::ContainerParent { parent_id: pid } = extra.kind.clone() {
                batch_admitted.push((extra, pid));
            }
        }

        let mut settled = vec![false; batch_admitted.len()];
        let BuiltParentLaneBatch {
            lanes: mut active_lanes,
            root_membership,
        } = match self.build_active_parent_lanes(host, &batch_admitted, &mut settled) {
            Ok(batch) => batch,
            Err(err) => {
                return self.handle_unbuilt_parent_batch(&batch_admitted, &settled, now_ms, err);
            }
        };
        self.note_batch_root_crawl_started(&batch_admitted, &mut active_lanes, now_ms);
        if active_lanes.is_empty() {
            return Ok(LaneStartOutcome::Settled);
        }
        let request = match self.capture_parent_lanes_request(host, now_ms, &mut active_lanes) {
            Ok(req) => req,
            Err((code, msg)) => {
                let err = SyncError::Protocol(format!("{code}: {msg}"));
                self.fail_parent_lanes(&active_lanes, now_ms, &err);
                return Ok(LaneStartOutcome::Settled);
            }
        };
        let request_id = self.driver.alloc_request_id();
        self.driver.transition(
            DriverEvent::StartHttp(PendingHttpOp::ParentLanePage(Box::new(
                ParentLanePageState {
                    request_id,
                    lanes: active_lanes,
                    root_membership,
                },
            ))),
            effects,
        );
        self.emit_send_http(host, request_id, request, effects);
        Ok(LaneStartOutcome::PendingHttp)
    }

    pub(crate) fn capture_parent_lanes_request<H: EngineHostCallbacks>(
        &self,
        host: &H,
        now_ms: u64,
        lanes: &mut [ParentLaneAdmittedEntry],
    ) -> Result<HttpRequest, (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(crate::cmd_errors::sync_err)?;
        let mut scratch: Vec<ParentLaneBatchEntry> =
            lanes.iter().map(|l| l.entry.clone()).collect();
        let now_iso = format_epoch_ms_iso(now_ms);
        let _ =
            step_container_parent_lanes_batch(&mut storage, &mut client, &now_iso, &mut scratch);
        drop(client);
        // The answer is judged by what this device knew when it asked.
        for (lane, asked) in lanes.iter_mut().zip(scratch) {
            lane.entry.removals_at_request = asked.removals_at_request;
        }
        http.take_captured().ok_or_else(|| {
            (
                "sync_error",
                "failed to capture parent lane HTTP request".to_owned(),
            )
        })
    }
}
