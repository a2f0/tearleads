//! Step-driven Sans-I/O sync coordinator wrapping `tearleads-engine`'s
//! [`SyncEngine`] inside `tearleads-engine-wasm` so browser Dedicated Workers
//! execute `fetch()`, `WebSocket`, and `setTimeout()` asynchronously without
//! blocking local SQLite UI queries or using synchronous XHR / `SharedArrayBuffer`.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::transparency::TransparencyTrustManifest;
use tearleads_engine::auth::PrimedBootstrapProjections;
use tearleads_engine::auth::device_pairing::{DevicePairingCandidate, InitiatorPairingSession};
use tearleads_engine::sync::coordinator::{SyncEngine, SyncEngineConfig};
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::{LoginWsTicket, SessionContext};
use tearleads_engine::transparency::{TransparencyInFlight, VerifiedTransparencyCoordsCache};

use crate::auth::enrollment_retry::EnrollmentRetry;
use crate::auth::session_renewal::SessionRenewal;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::org::commands_organization_check::OrganizationChecks;
use crate::org::commands_verified_read::policy_parallel::ParallelPolicyReadWorkflow;
use crate::org::personal_org_rotation_retry::{PersonalOrgRotationEvent, PersonalOrgRotationRetry};
use crate::remote::remote_secrets::SensitiveWorkflowStash;
use crate::session_state::SyncHostDeps;
use crate::sync::intents::sync_failed_tries::FailedTries;
use crate::sync::recovery::sync_loro_lifetime::SyncLoroLifetimeHostConfig;
use crate::sync::recovery::sync_requeue::HeldWrites;
use crate::sync::recovery::sync_root_refresh_runtime::policy_cache_clear::PendingPolicyCacheClear;
use crate::sync::recovery::sync_unacknowledged_catch_up::UnacknowledgedCatchUpDriver;
use crate::sync::sync_background::{DroppedHttpPump, UnusedFilesSchedule};
use crate::sync::sync_download_history::CompletedDownloadHistory;
use crate::sync::sync_effects::EffectWebSocketPort;
use crate::sync::sync_memberships::OrganizationMembershipsState;
use crate::sync::sync_org_realtime::OrgReadModelSyncQueue;
use crate::sync::sync_state::{
    DriverEvent, IntentReplayWaitState, RootListingRefreshEvent, RootListingRefreshState,
    WasmSyncDriverState, transition_root_listing_refresh,
};
use crate::transparency::freshness_state::TransparencyFreshnessTracker;

#[path = "sync_after_restore.rs"]
mod after_restore;
#[path = "sync_runtime_http.rs"]
mod http;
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
    /// Explicit per-organization background read-model sync queue and backoff.
    pub(crate) org_read_model_syncs: OrgReadModelSyncQueue,
    /// What sync checks about organizations beside their directories.
    pub(crate) checks: OrganizationChecks,
    /// Whether network connectivity is enabled for background sync and realtime.
    pub(crate) online: bool,
    /// Deferred durable discovery recovery waiting for initial WS `known_containers_ack`
    /// (`RestartProbeConvergence.tla`).
    pub(crate) pending_ack_discovery_recovery: bool,
    /// Periodic 60-second watermarked catch-up state while online without an
    /// acknowledged realtime connection (`DiscoveryLaneResumption.tla`).
    pub(crate) unacknowledged_catch_up: UnacknowledgedCatchUpDriver,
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
    /// Rotating `(app_kind, local_id)` cursor for paging `reconcile_lost_ops = 1`
    /// startup scans so blocked documents cannot starve relayable ones.
    pub(crate) lost_ops_reconcile_cursor: Option<(String, String)>,
    /// Untrusted realtime `user_key_epoch_changed` hints observed on the active
    /// connection (`user_id -> max hinted key_epoch`), cleared on disconnect.
    pub(crate) hinted_user_key_epochs: StringMap<u32>,
    /// Active foreground parallel `loadPolicyHistoryPage` workflows keyed by `workflow_id`.
    pub(crate) parallel_policy_reads: BTreeMap<u64, ParallelPolicyReadWorkflow>,
    /// Host-supplied Loro crash-window policy, stable lifetime ID, and confirmed-visible lifetimes.
    pub(crate) loro_lifetime: SyncLoroLifetimeHostConfig,
    /// Outbound HTTP requests on transparency-wired routes awaiting proof verification.
    pub(crate) transparency_in_flight: BTreeMap<u64, TransparencyInFlight>,
    /// Verified DEK inclusion coordinates cached across verified sync responses.
    pub(crate) verified_transparency_coords: VerifiedTransparencyCoordsCache,
    /// Per-`logId` degraded/expired transparency witness freshness state (`#3771`).
    pub(crate) transparency_freshness: TransparencyFreshnessTracker,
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
            org_read_model_syncs: OrgReadModelSyncQueue::default(),
            checks: OrganizationChecks::default(),
            online: true,
            pending_ack_discovery_recovery: false,
            unacknowledged_catch_up: UnacknowledgedCatchUpDriver::default(),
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
            lost_ops_reconcile_cursor: None,
            hinted_user_key_epochs: StringMap::new(),
            parallel_policy_reads: BTreeMap::new(),
            loro_lifetime: SyncLoroLifetimeHostConfig::default(),
            transparency_in_flight: BTreeMap::new(),
            verified_transparency_coords: VerifiedTransparencyCoordsCache::default(),
            transparency_freshness: TransparencyFreshnessTracker::default(),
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
            self.unacknowledged_catch_up.stop();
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
            self.org_read_model_syncs.clear();
            self.hinted_user_key_epochs.clear();
            self.transparency_in_flight.clear();
            self.verified_transparency_coords = VerifiedTransparencyCoordsCache::default();
            self.transparency_freshness.clear();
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

    pub(crate) fn sync_declared_organization<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        organization_id: Option<&str>,
        effects: &mut Vec<HostEffect>,
    ) {
        let effective_org = organization_id
            .filter(|id| !id.is_empty() && !self.engine.is_organization_sync_blocked(id));
        let cursor = effective_org.and_then(|org_id| {
            let uid = self.engine.session().map(|s| s.user_id.as_str())?;
            let mut storage = HostStoragePort::new(host);
            tearleads_client::repos::org_read_model::load_applied_org_read_model_cursor(
                &mut storage,
                org_id,
                uid,
            )
            .ok()
            .flatten()
        });
        let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
        let _ = self
            .engine
            .realtime_mut()
            .set_desired_organization_with_cursor(&mut ws, effective_org, cursor.as_deref());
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
            .or_else(|| self.finish_released_reads(host, sync_deps, &mut effects))
            .or_else(|| self.pump_parallel_policy_reads(host, &mut effects));
        self.pump_effects(host, sync_deps, &mut effects);
        (effects, workflow_result)
    }

    pub(crate) fn transition_root_refresh(&mut self, event: RootListingRefreshEvent) {
        let prev = std::mem::take(&mut self.root_listing_refresh);
        self.root_listing_refresh = transition_root_listing_refresh(prev, event);
    }

    pub(crate) fn record_hinted_user_key_epoch(&mut self, user_id: &str, key_epoch: u32) -> bool {
        tearleads_engine::sync::executor::insert_hinted_user_key_epoch(
            &mut self.hinted_user_key_epochs,
            user_id,
            key_epoch,
        )
    }

    pub(crate) fn clear_hinted_user_key_epochs(&mut self) {
        self.hinted_user_key_epochs.clear();
    }

    pub(crate) fn take_primary_doc_cache_dirty(&mut self) -> bool {
        std::mem::take(&mut self.primary_doc_cache_dirty)
    }

    pub(crate) fn transparency_manifest(&self) -> Option<&TransparencyTrustManifest> {
        self.engine.transparency_manifest().or_else(|| {
            self.executor
                .as_ref()
                .and_then(DefaultSyncLaneExecutor::transparency_manifest)
        })
    }

    pub(crate) fn set_transparency_manifest(
        &mut self,
        manifest: Option<TransparencyTrustManifest>,
    ) {
        if self.transparency_manifest() != manifest.as_ref() {
            self.transparency_freshness.clear();
        }
        self.engine.set_transparency_manifest(manifest.clone());
        if let Some(executor) = self.executor.as_mut() {
            executor.set_transparency_manifest(manifest);
        }
    }

    pub(crate) fn request_container_crawl(&mut self, parent_id: Option<String>) {
        self.engine.request_container_crawl(parent_id);
    }

    pub(crate) fn request_document_lane_crawl(&mut self, container_id: String) {
        self.engine.request_document_lane_crawl(container_id);
    }

    pub(crate) fn request_document_sync(&mut self, local_id: String, document_id: String) {
        self.engine
            .scheduler_mut()
            .clear_backoff(&format!("doc:{document_id}"));
        self.engine.request_document_sync(local_id, document_id);
    }

    pub(crate) fn request_metadata_document_sync(
        &mut self,
        container_id: String,
        document_id: String,
    ) {
        self.engine
            .scheduler_mut()
            .clear_backoff(&["meta:", &container_id, ":", &document_id].concat());
        self.engine
            .request_metadata_document_sync(container_id, document_id);
    }

    pub(crate) fn request_local_intents_replay(&mut self) {
        self.engine.request_local_intents_replay();
    }

    /// The page asks for the attachments of a note, so its lost files are tried
    /// once more. The page asks by itself only once for each lost file.
    pub(crate) fn retry_attachment_sync(&mut self, local_id: String, document_id: String) {
        if let Some(executor) = self.executor.as_mut() {
            executor.retry_lost_files(&local_id);
        }
        self.request_attachment_sync_immediately(local_id, document_id);
    }

    pub(crate) fn request_attachment_sync_immediately(
        &mut self,
        local_id: String,
        document_id: String,
    ) {
        self.engine
            .scheduler_mut()
            .clear_backoff(&format!("blob:{document_id}"));
        self.request_attachment_sync(local_id, document_id);
    }

    pub(crate) fn request_attachment_sync(&mut self, local_id: String, document_id: String) {
        self.engine.request_attachment_sync(local_id, document_id);
    }
}
