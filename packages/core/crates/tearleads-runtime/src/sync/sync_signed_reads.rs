//! Live runner of the lanes that read the signed state behind a listing, for
//! [`WasmSyncRuntime`]: folders that it names again, and notes that it says have
//! left a folder.

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_core::canonical::StringSet;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::container_restorations::{
    ContainerRestorationOutcome, ContainerRestorationStep,
};
use tearleads_engine::sync::coordinator::{AdmittedLane, SyncEngine, SyncLaneKind};
use tearleads_engine::sync::held_placements::HeldPlacementStep;
use tearleads_engine::sync::signed_reads::{SignedReadOutcome, SignedReadStep};
use tearleads_engine::sync::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};

use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::sync::sync_effects::{PendingHttpOp, SignedReadOpState};
use crate::sync::sync_lanes::LaneStartOutcome;
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;
use crate::sync::sync_step_lanes::live_sync_invalidation_effect;

impl WasmSyncRuntime {
    /// Reads what is owed, or parks the lane while no credentials are installed or
    /// the pauses are unread.
    pub(crate) fn start_signed_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        admitted: &AdmittedLane,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
        if self.executor.is_none()
            || !matches!(
                self.engine.pause_read_state(),
                OrganizationSyncPauseRead::Read
            )
        {
            self.engine
                .park_lane(admitted.key.clone(), admitted.kind.clone());
            self.engine.settle_lane(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        let paused_org_ids = self.engine.paused_organization_ids();
        let machine = if matches!(admitted.kind, SyncLaneKind::HeldPlacements) {
            SignedReadStep::Notes(Box::new(HeldPlacementStep::new(paused_org_ids)))
        } else {
            if !self.engine.may_restore_containers(now_ms) {
                self.engine.settle_lane(&admitted.key, admitted.token);
                return Ok(LaneStartOutcome::Settled);
            }
            let mut rng = HostRng::new(host);
            let revision = SyncEngine::next_revalidation_revision(&mut rng)
                .map_err(crate::cmd_errors::rng_err)?;
            let step = ContainerRestorationStep::new(paused_org_ids, revision);
            SignedReadStep::Folders(Box::new(step))
        };
        let op = SignedReadOpState {
            request_id: 0,
            admitted_key: admitted.key.clone(),
            admitted_token: admitted.token,
            machine,
            cancelled: false,
        };
        Ok(self.advance_signed_read(host, now_ms, op, None, effects))
    }

    pub(crate) fn finish_signed_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: SignedReadOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let now_ms = host.now_ms();
        let _ = self.advance_signed_read(host, now_ms, op, Some(response), effects);
    }

    fn advance_signed_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        mut op: SignedReadOpState,
        incoming: Option<Result<HttpResponse, PortError>>,
        effects: &mut Vec<HostEffect>,
    ) -> LaneStartOutcome {
        if op.cancelled {
            let done = op.machine.take_outcome();
            self.pass_on_signed_read(host, now_ms, &done, effects);
            self.engine.settle_lane(&op.admitted_key, op.admitted_token);
            return LaneStartOutcome::Settled;
        }
        match self.step_signed_read(host, now_ms, &mut op, incoming) {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                let request_id = self.driver.alloc_request_id();
                op.request_id = request_id;
                self.driver.transition(
                    DriverEvent::StartHttp(PendingHttpOp::SignedRead(Box::new(op))),
                    effects,
                );
                effects.push(HostEffect::SendHttp {
                    request_id,
                    request,
                });
                LaneStartOutcome::PendingHttp
            }
            Ok(SyncStepProgress::Done(outcome)) => {
                self.settle_signed_read(host, now_ms, &op, outcome, effects);
                LaneStartOutcome::Settled
            }
            Err(err) => {
                let done = op.machine.take_outcome();
                self.pass_on_signed_read(host, now_ms, &done, effects);
                self.fail_live_lane(&op.admitted_key, op.admitted_token, now_ms, &err);
                LaneStartOutcome::Settled
            }
        }
    }

    fn step_signed_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        op: &mut SignedReadOpState,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<SignedReadOutcome>, SyncError> {
        let (api_origin, bearer_token) = self.resolve_step_origin_and_token(now_ms)?;
        let now_iso = format_epoch_ms_iso(now_ms);
        let Some(ref mut exec) = self.executor else {
            return Err(SyncError::ReadDeferred(
                "sync credentials cleared during the read".to_owned(),
            ));
        };
        let mut storage = HostStoragePort::new(host);
        let mut rng = HostRng::new(host);
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<HostStoragePort<'_, H>, PureRustBulkCrypto, HostRng<'_, H>>,
        > {
            exec,
            storage: &mut storage,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: self.engine.held_citations_mut(),
            editing_sessions: None,
            env: StepHttpEnv {
                api_origin: &api_origin,
                bearer_token: bearer_token.as_deref(),
                now_ms,
                now_iso: &now_iso,
            },
        };
        op.machine.step(&mut deps, incoming)
    }

    fn settle_signed_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        op: &SignedReadOpState,
        outcome: SignedReadOutcome,
        effects: &mut Vec<HostEffect>,
    ) {
        self.pass_on_signed_read(host, now_ms, &outcome, effects);
        let is_paused = outcome.is_paused();
        if let Some(why) = outcome.into_retry() {
            let err = SyncError::ReadDeferred(why);
            self.fail_live_lane(&op.admitted_key, op.admitted_token, now_ms, &err);
        } else {
            if is_paused {
                self.engine
                    .park_lane(op.admitted_key.clone(), op.machine.lane());
            }
            self.engine.settle_lane(&op.admitted_key, op.admitted_token);
        }
    }

    /// Asks again for a read that was given up.
    pub(crate) fn request_signed_read(&mut self, lane: SyncLaneKind) {
        if matches!(lane, SyncLaneKind::ContainerRestorations) {
            self.engine.request_container_restorations();
        } else {
            self.engine.scheduler_mut().request_immediate(lane, None);
        }
    }

    /// Shows what a run did and asks for what it owes next. Every run ends with
    /// this, also one that is cut short, because what was read is not read again.
    pub(crate) fn pass_on_signed_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        done: &SignedReadOutcome,
        effects: &mut Vec<HostEffect>,
    ) {
        match done {
            SignedReadOutcome::Folders(done) => {
                self.pass_on_restored_containers(host, now_ms, done, effects);
            }
            SignedReadOutcome::Notes(done) => {
                self.engine.record_held_placements(done, now_ms);
                self.settle_refuted_role_followups(host, now_ms, effects);
                if !done.settled_document_ids.is_empty() {
                    effects.push(live_sync_invalidation_effect());
                }
            }
        }
    }

    fn pass_on_restored_containers<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        done: &ContainerRestorationOutcome,
        effects: &mut Vec<HostEffect>,
    ) {
        self.engine.wake_restored_container_lanes(&done.listed);
        let no_parents = StringSet::new();
        let _ = self.flush_committed_parent_lane_outcome(host, &done.listed, &no_parents, effects);
        self.settle_refuted_role_followups(host, now_ms, effects);
        self.engine.record_container_restorations(done, now_ms);
        // Offline, the connection is about to close, and the next one declares all.
        if self.online && !done.listed.hydrated_container_ids.is_empty() {
            self.declare_tree_interest(host, now_ms, false, effects);
        }
    }
}

#[cfg(test)]
#[path = "tests_held_placements.rs"]
mod tests;
