//! Step-driven Sans-I/O sync coordinator wrapping `tearleads-engine`'s
//! [`SyncEngine`] inside `tearleads-engine-wasm` so browser Dedicated Workers
//! execute `fetch()`, `WebSocket`, and `setTimeout()` asynchronously without
//! blocking local SQLite UI queries or using synchronous XHR / `SharedArrayBuffer`.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::auth::PrimedBootstrapProjections;
use tearleads_engine::auth::device_pairing::{DevicePairingCandidate, InitiatorPairingSession};
use tearleads_engine::sync::coordinator::{SyncEngine, SyncEngineConfig, SyncEngineLifecycle};
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::{LoginWsTicket, SessionContext};

use crate::commands_organization_check::OrganizationChecks;
use crate::enrollment_retry::EnrollmentRetry;
use crate::host_bridge::EngineHostCallbacks;
use crate::personal_org_rotation_retry::{PersonalOrgRotationEvent, PersonalOrgRotationRetry};
use crate::remote_secrets::SensitiveWorkflowStash;
use crate::session_renewal::SessionRenewal;
use crate::session_state::SyncHostDeps;
use crate::sync_background::{DroppedHttpPump, UnusedFilesSchedule};
use crate::sync_cancelled_workflows::{CancelReason, cancel_workflow};
use crate::sync_download_history::CompletedDownloadHistory;
use crate::sync_effects::{EffectWebSocketPort, PendingHttpOp};
use crate::sync_failed_tries::FailedTries;
use crate::sync_memberships::OrganizationMembershipsState;
use crate::sync_requeue::HeldWrites;
use crate::sync_root_refresh_runtime::policy_cache_clear::PendingPolicyCacheClear;
use crate::sync_state::{
    DriverEvent, IntentReplayWaitState, RootListingRefreshEvent, RootListingRefreshState,
    WasmSyncDriverState, transition_root_listing_refresh,
};

#[path = "sync_after_restore.rs"]
mod after_restore;
#[path = "shared_org_rotation_retry.rs"]
pub(crate) mod shared_org_rotation_retry;

use shared_org_rotation_retry::SharedOrgRotationRetry;

/// Explicit per-intent completion-time backoff state for recoverable
/// `container.create` adoption read refusals and for refused moves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AdoptionRetry {
    pub(crate) attempts: u8,
    pub(crate) retry_at_ms: u64,
}

/// Closed once-per-launch refused-folder-move wake state for a session lifetime.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum LaunchMoveWakeState {
    #[default]
    Pending,
    Done,
}

/// Persistent per-instance step-driven sync runtime stored in `WasmEngineState`.
#[derive(Debug)]
pub(crate) struct WasmSyncRuntime {
    pub(crate) engine: SyncEngine,
    pub(crate) driver: WasmSyncDriverState,
    pub(crate) executor: Option<DefaultSyncLaneExecutor>,
    pub(crate) pending_document_syncs: StringMap<(String, String)>,
    pub(crate) pending_metadata_syncs: StringMap<(String, String)>,
    pub(crate) pending_attachment_syncs: StringMap<(String, String)>,
    /// Passes that left writes unsent because of a waiting move.
    pub(crate) held_by_moves: Vec<HeldWrites>,
    pub(crate) intent_replay_wait: IntentReplayWaitState,
    pub(crate) root_refresh_epoch: u64,
    pub(crate) root_listing_refresh: RootListingRefreshState,
    pub(crate) pending_policy_cache_clear: PendingPolicyCacheClear,
    pub(crate) primary_doc_cache_dirty: bool,
    pub(crate) sensitive_workflow_results: SensitiveWorkflowStash,
    pub(crate) initiator_pairings: StringMap<InitiatorPairingSession>,
    pub(crate) inspected_pairings: StringMap<DevicePairingCandidate>,
    /// Optional `(user_id, organization_id, root_container_id)` hint from login/recovery/pairing
    /// used only as a candidate selector; local root folding still requires cryptographic
    /// epoch-1 `container.create` verification.
    pub(crate) session_root_binding: Option<(String, String, String)>,
    /// The organization and the container that verification rejected in this
    /// session, and whether they had to be the user's own.
    pub(crate) rejected_reconcile_targets: Vec<(String, String, bool)>,
    /// Organizations whose contradicted deletion check ended unsettled in this session.
    pub(crate) unsettled_deletion_orgs: StringSet,
    /// Subject IDs of `409 -> 404` parked creates awaiting one-time org-wide
    /// parent widening; removed once widened.
    pub(crate) pending_deleted_create_widening: StringSet,
    /// Folders whose listed role waits for their signed head. A create of the
    /// same system folder is held back until then.
    pub(crate) claimed_role_ids: StringSet,
    /// Explicit completion-time backoff by folder id, for recoverable adoption
    /// read refusals and for checks of listed roots that got no verdict.
    pub(crate) adoption_retry_state: StringMap<AdoptionRetry>,
    pub(crate) failed_tries: FailedTries,
    /// Per-(lane, subject) backoff for refused moves, tagged with active intent id.
    pub(crate) refused_move_retry_state: StringMap<(String, AdoptionRetry)>,
    /// Unused login WebSocket ticket carried across pre-auth -> authenticated `syncInit`.
    pub(crate) pending_login_ws_ticket: Option<(String, String, LoginWsTicket)>,
    /// Locally authored writer projections & KEKs from `register_user` awaiting `syncInstallCredentials`.
    pub(crate) primed_bootstrap: Option<(String, PrimedBootstrapProjections)>,
    /// Already-demanded organizations needing background read-model reconciliation after WS hints
    /// (`Some(cursor)` skips if already applied locally; `None` forces reconciliation on revoke).
    pub(crate) pending_org_read_model_syncs: StringMap<Option<String>>,
    /// What sync checks about organizations beside their directories.
    pub(crate) checks: OrganizationChecks,
    /// Whether network connectivity is enabled for background sync and realtime.
    pub(crate) online: bool,
    /// Deferred durable discovery recovery waiting for initial WS `known_containers_ack`
    /// (`RestartProbeConvergence.tla`).
    pub(crate) pending_ack_discovery_recovery: bool,
    /// Background `GET /organization-memberships` refresh state and last applied list.
    pub(crate) memberships: OrganizationMembershipsState,
    /// Bounded session history of finished content and attachment downloads.
    pub(crate) download_history: CompletedDownloadHistory,
    /// Verified reads finished so far, which may have moved trust checkpoints.
    pub(crate) verified_read_commits: u64,
    /// Results of the foreground workflows that the current command cancelled.
    pub(crate) cancelled_workflow_results: Vec<Value>,
    /// Standing of the installed session and its automatic replacement.
    pub(crate) session_renewal: SessionRenewal,
    /// The enrollment that the last sign-in left open.
    pub(crate) enrollment_retry: EnrollmentRetry,
    /// Engine-driven personal-organization key rotation retries and stale-key checks.
    pub(crate) personal_org_rotation: PersonalOrgRotationRetry,
    /// Shared-org key looks and retained group key refusals.
    pub(crate) shared_org_rotation: SharedOrgRotationRetry,
    /// Late HTTP response of a dropped workflow still pumps waiting lanes.
    pub(crate) dropped_http_pump: DroppedHttpPump,
    /// Reset on logout, so that a fresh sign-in wakes once.
    pub(crate) launch_move_wake: LaunchMoveWakeState,
    /// When unused attachment files are deleted next.
    pub(crate) unused_files: UnusedFilesSchedule,
    /// Requests with a lower ID were sent before the last restore of a backup.
    pub(crate) first_request_since_restore: u64,
    /// Personal roots whose proof backfill outcome (`Stored`, `NotRootKeySigned`,
    /// or one network check) is already settled for this session.
    pub(crate) attempted_root_proof_backfills: std::cell::RefCell<StringSet>,
}

impl WasmSyncRuntime {
    pub(crate) fn new(config: SyncEngineConfig) -> Self {
        Self {
            engine: SyncEngine::new(config),
            driver: WasmSyncDriverState::new(),
            executor: None,
            pending_document_syncs: StringMap::new(),
            pending_metadata_syncs: StringMap::new(),
            pending_attachment_syncs: StringMap::new(),
            held_by_moves: Vec::new(),
            intent_replay_wait: IntentReplayWaitState::Idle,
            root_refresh_epoch: 0,
            root_listing_refresh: RootListingRefreshState::Idle,
            pending_policy_cache_clear: PendingPolicyCacheClear::Idle,
            primary_doc_cache_dirty: false,
            sensitive_workflow_results: SensitiveWorkflowStash::default(),
            initiator_pairings: StringMap::new(),
            inspected_pairings: StringMap::new(),
            session_root_binding: None,
            rejected_reconcile_targets: Vec::new(),
            unsettled_deletion_orgs: StringSet::new(),
            pending_deleted_create_widening: StringSet::new(),
            claimed_role_ids: StringSet::new(),
            adoption_retry_state: StringMap::new(),
            failed_tries: FailedTries::default(),
            refused_move_retry_state: StringMap::new(),
            pending_login_ws_ticket: None,
            primed_bootstrap: None,
            pending_org_read_model_syncs: StringMap::new(),
            checks: OrganizationChecks::default(),
            online: true,
            pending_ack_discovery_recovery: false,
            memberships: OrganizationMembershipsState::default(),
            download_history: CompletedDownloadHistory::default(),
            verified_read_commits: 0,
            cancelled_workflow_results: Vec::new(),
            session_renewal: SessionRenewal::default(),
            enrollment_retry: EnrollmentRetry::Idle,
            personal_org_rotation: PersonalOrgRotationRetry::default(),
            shared_org_rotation: SharedOrgRotationRetry::default(),
            dropped_http_pump: DroppedHttpPump::Idle,
            launch_move_wake: LaunchMoveWakeState::Pending,
            unused_files: UnusedFilesSchedule::default(),
            first_request_since_restore: 0,
            attempted_root_proof_backfills: std::cell::RefCell::new(StringSet::new()),
        }
    }

    pub(crate) fn set_session(
        &mut self,
        session: SessionContext,
    ) -> Result<(), (&'static str, String)> {
        if self
            .sensitive_workflow_results
            .handover_replaced(&session.token)
        {
            // A host that has not collected the renewed session yet must not
            // put back the token the server refused.
            return Ok(());
        }
        let same_token = self
            .engine
            .session()
            .is_some_and(|prev| prev.token == session.token);
        let prev_user = self.engine.session().map(|prev| prev.user_id.clone());
        let session_actor_changed = prev_user.as_deref() != Some(session.user_id.as_str());
        let switched_authenticated_user = prev_user
            .as_deref()
            .is_some_and(|prev| prev != session.user_id.as_str());
        let executor_mismatched = self
            .executor
            .as_ref()
            .is_some_and(|exec| exec.author().signer_user_id != session.user_id);
        self.engine
            .set_session(session)
            .map_err(crate::cmd_errors::sync_err)?;
        if session_actor_changed {
            // Wipe unclaimed sensitive workflow results across any session actor transition.
            self.sensitive_workflow_results.clear();
        }
        if switched_authenticated_user || executor_mismatched {
            // Preserve credentials pre-installed for the same user before the
            // initial syncSetSession, but wipe on any user switch or mismatch.
            self.executor = None;
        }
        if switched_authenticated_user {
            self.end_enrollment_retry();
            self.end_personal_org_rotation();
            let _ = self.end_shared_org_rotation();
            self.launch_move_wake = LaunchMoveWakeState::Pending;
            self.transition_root_refresh(RootListingRefreshEvent::Reset);
            self.pending_policy_cache_clear = PendingPolicyCacheClear::Idle;
            self.rejected_reconcile_targets.clear();
            self.attempted_root_proof_backfills.get_mut().clear();
            self.unsettled_deletion_orgs.clear();
            self.pending_deleted_create_widening.clear();
            self.held_by_moves.clear();
            self.claimed_role_ids.clear();
            let _ = self.clear_adoption_retry_backoff();
            self.pending_org_read_model_syncs.clear();
            self.checks.clear();
            self.memberships.clear();
            let _ = self.download_history.clear();
            self.engine
                .realtime_mut()
                .set_applied_memberships_revision(None);
            if self
                .session_root_binding
                .as_ref()
                .is_some_and(|(uid, _, _)| uid != self.engine.config().user_id.as_str())
            {
                self.session_root_binding = None;
            }
            if self
                .primed_bootstrap
                .as_ref()
                .is_some_and(|(uid, _)| uid != self.engine.config().user_id.as_str())
            {
                self.primed_bootstrap = None;
            }
        }
        if !same_token {
            self.on_session_token_replaced();
            self.personal_org_rotation
                .apply(PersonalOrgRotationEvent::LocalCheckWanted);
        }
        Ok(())
    }

    pub(crate) fn sync_declared_organization(
        &mut self,
        organization_id: Option<&str>,
        effects: &mut Vec<HostEffect>,
    ) {
        let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
        let _ = self
            .engine
            .realtime_mut()
            .set_desired_organization(&mut ws, organization_id);
        let (ws_state, ws_effects) = ws.into_parts();
        self.driver
            .transition(DriverEvent::WsStateChanged(ws_state), effects);
        effects.extend(ws_effects);
    }

    pub(crate) fn on_timer<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        timer_id: u64,
    ) -> (Vec<HostEffect>, Option<Value>) {
        if !self.driver.consume_fired_timer(timer_id) {
            return (Vec::new(), None);
        }
        let mut effects = Vec::new();
        let workflow_result = self
            .expire_stalled_login_enrollment(host, &mut effects)
            .or_else(|| self.expire_stalled_removal_rotation(host, &mut effects))
            .or_else(|| self.finish_released_reads(host, sync_deps, &mut effects));
        self.pump_effects(host, sync_deps, &mut effects);
        (effects, workflow_result)
    }

    pub(crate) fn transition_root_refresh(&mut self, event: RootListingRefreshEvent) {
        let prev = std::mem::take(&mut self.root_listing_refresh);
        self.root_listing_refresh = transition_root_listing_refresh(prev, event);
    }

    pub(crate) fn take_primary_doc_cache_dirty(&mut self) -> bool {
        std::mem::take(&mut self.primary_doc_cache_dirty)
    }

    pub(crate) fn deliver_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        request_id: u64,
        response: Result<HttpResponse, PortError>,
    ) -> (Vec<HostEffect>, Option<Value>) {
        let Some(response) = self.driver.hold_response(request_id, response) else {
            return (Vec::new(), None);
        };
        let Some(op) = self.driver.take_matching_http(request_id) else {
            let mut effects = Vec::new();
            if self.dropped_http_pump == DroppedHttpPump::Needed
                && self.engine.lifecycle() == SyncEngineLifecycle::Active
            {
                self.pump_effects(host, sync_deps, &mut effects);
            }
            return (effects, None);
        };
        let mut effects = Vec::new();
        let first_id = self.driver.next_request_id();
        let mut workflow_result = self
            .finish_http_op(host, sync_deps, op, response, &mut effects)
            .or_else(|| self.stop_refused_follow_up(host, first_id, &mut effects));
        if workflow_result.is_none() {
            workflow_result = self.finish_released_reads(host, sync_deps, &mut effects);
        }
        if self.engine.lifecycle() == SyncEngineLifecycle::Active {
            self.pump_effects(host, sync_deps, &mut effects);
        }
        (effects, workflow_result)
    }

    /// Finishes reads held back by a local-intent replay that has ended, up to
    /// the first one a caller waits for. A status carries one result, so a timer
    /// brings the runtime back for the rest.
    fn finish_released_reads<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        while let Some((op, response)) = self.driver.take_released_response() {
            let first_id = self.driver.next_request_id();
            let result = self
                .finish_http_op(host, sync_deps, op, response, effects)
                .or_else(|| self.stop_refused_follow_up(host, first_id, effects));
            if result.is_some() {
                return result;
            }
        }
        None
    }

    fn finish_http_op<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        op: PendingHttpOp,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let session_refused = self.note_session_refusal(op.request_id(), &response, host.now_ms());
        let renews_session = matches!(&op, PendingHttpOp::RemoteWorkflow(wf)
            if self.session_renewal.in_flight_workflow_id() == Some(wf.workflow_id()));
        if !renews_session && self.is_outdated_by_restore(&op) {
            let op = self.requeue_interrupted_op(host, op, effects)?;
            return cancel_workflow(host, op, CancelReason::Restored, effects);
        }
        let op = if session_refused && !renews_session && !op.is_cancelled() {
            self.requeue_interrupted_op(host, op, effects)?
        } else {
            op
        };
        match op {
            PendingHttpOp::MintWsTicket { .. } => {
                self.finish_mint_ws_ticket(host, response, effects);
                None
            }
            PendingHttpOp::ParentLanePage(page) => {
                self.finish_parent_lane_page(host, *page, response, effects);
                None
            }
            PendingHttpOp::DocumentLanePage(page) => {
                self.finish_document_lane_page(host, *page, response, effects);
                None
            }
            PendingHttpOp::IntentReplay(op) => {
                self.finish_intent_replay(host, *op, response, effects);
                None
            }
            PendingHttpOp::DocumentSync(doc_op) => {
                self.finish_live_document_sync(host, sync_deps, *doc_op, response, effects);
                None
            }
            PendingHttpOp::AttachmentSync(att_op) => {
                self.finish_live_attachment_sync(host, sync_deps, *att_op, response, effects);
                None
            }
            PendingHttpOp::SignedRead(op) => {
                self.finish_signed_read(host, *op, response, effects);
                None
            }
            PendingHttpOp::RemoteWorkflow(op) => {
                self.deliver_workflow(host, sync_deps.blob_encryption, *op, response, effects)
            }
            PendingHttpOp::RefreshOrganizationMemberships {
                session_user_id, ..
            } => {
                self.finish_background_memberships_refresh(
                    host,
                    session_user_id.as_deref(),
                    response,
                    effects,
                );
                None
            }
            PendingHttpOp::Logout { .. } => None,
        }
    }
}
