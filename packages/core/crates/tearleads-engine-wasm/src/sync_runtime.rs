//! Step-driven Sans-I/O sync coordinator wrapping `tearleads-engine`'s
//! [`SyncEngine`] inside `tearleads-engine-wasm` so browser Dedicated Workers
//! execute `fetch()`, `WebSocket`, and `setTimeout()` asynchronously without
//! blocking local SQLite UI queries or using synchronous XHR / `SharedArrayBuffer`.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::org_read_model::load_applied_org_read_model_cursor;
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_core::canonical::StringMap;
use tearleads_engine::auth::PrimedBootstrapProjections;
use tearleads_engine::auth::device_pairing::{DevicePairingCandidate, InitiatorPairingSession};
use tearleads_engine::sync::coordinator::{SyncEngine, SyncEngineConfig, SyncEngineLifecycle};
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::{LoginWsTicket, SessionContext};

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::remote_secrets::SensitiveWorkflowStash;
use crate::session_state::InstalledBlobEncryption;
use crate::sync_download_history::CompletedDownloadHistory;
use crate::sync_effects::{EffectWebSocketPort, PendingHttpOp};
use crate::sync_memberships::{OrganizationMembershipsState, load_org_pauses_from_storage};
use crate::sync_state::{
    DriverEvent, IntentReplayWaitState, RootListingRefreshEvent, RootListingRefreshState,
    WasmSyncDriverState, transition_root_listing_refresh,
};

/// Explicit per-intent completion-time backoff state for recoverable
/// `container.create` adoption read refusals.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AdoptionRetry {
    pub(crate) attempts: u8,
    pub(crate) retry_at_ms: u64,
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
    pub(crate) intent_replay_wait: IntentReplayWaitState,
    pub(crate) root_refresh_epoch: u64,
    pub(crate) root_listing_refresh: RootListingRefreshState,
    pub(crate) primary_doc_cache_dirty: bool,
    pub(crate) sensitive_workflow_results: SensitiveWorkflowStash,
    pub(crate) initiator_pairings: StringMap<InitiatorPairingSession>,
    pub(crate) inspected_pairings: StringMap<DevicePairingCandidate>,
    /// Optional `(user_id, organization_id, root_container_id)` hint from login/recovery/pairing
    /// used only as a candidate selector; local root folding still requires cryptographic
    /// epoch-1 `container.create` verification.
    pub(crate) session_root_binding: Option<(String, String, String)>,
    /// Container IDs rejected by cryptographic creator verification in this session.
    pub(crate) rejected_reconcile_targets: BTreeSet<String>,
    /// Subject IDs of `409 -> 404` parked creates awaiting one-time org-wide
    /// parent widening; removed once widened.
    pub(crate) pending_deleted_create_widening: BTreeSet<String>,
    /// Explicit per-intent completion-time backoff for recoverable adoption read refusals.
    pub(crate) adoption_retry_state: StringMap<AdoptionRetry>,
    /// Unused login WebSocket ticket carried across pre-auth -> authenticated `syncInit`.
    pub(crate) pending_login_ws_ticket: Option<(String, String, LoginWsTicket)>,
    /// Locally authored writer projections & KEKs from `register_user` awaiting `syncInstallCredentials`.
    pub(crate) primed_bootstrap: Option<(String, PrimedBootstrapProjections)>,
    /// Already-demanded organizations needing background read-model reconciliation after WS hints
    /// (`Some(cursor)` skips if already applied locally; `None` forces reconciliation on revoke).
    pub(crate) pending_org_read_model_syncs: StringMap<Option<String>>,
    /// Whether network connectivity is enabled for background sync & WebSocket connections.
    pub(crate) online: bool,
    /// Deferred durable discovery recovery waiting for initial WS `known_containers_ack`
    /// (`RestartProbeConvergence.tla`).
    pub(crate) pending_ack_discovery_recovery: bool,
    /// Background `GET /organization-memberships` refresh state and last applied list.
    pub(crate) memberships: OrganizationMembershipsState,
    /// Session-scoped bounded history of completed content and attachment downloads.
    pub(crate) download_history: CompletedDownloadHistory,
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
            intent_replay_wait: IntentReplayWaitState::Idle,
            root_refresh_epoch: 0,
            root_listing_refresh: RootListingRefreshState::Idle,
            primary_doc_cache_dirty: false,
            sensitive_workflow_results: SensitiveWorkflowStash::default(),
            initiator_pairings: StringMap::new(),
            inspected_pairings: StringMap::new(),
            session_root_binding: None,
            rejected_reconcile_targets: BTreeSet::new(),
            pending_deleted_create_widening: BTreeSet::new(),
            adoption_retry_state: StringMap::new(),
            pending_login_ws_ticket: None,
            primed_bootstrap: None,
            pending_org_read_model_syncs: StringMap::new(),
            online: true,
            pending_ack_discovery_recovery: false,
            memberships: OrganizationMembershipsState::default(),
            download_history: CompletedDownloadHistory::default(),
        }
    }

    pub(crate) fn set_session(
        &mut self,
        session: SessionContext,
    ) -> Result<(), (&'static str, String)> {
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
            self.transition_root_refresh(RootListingRefreshEvent::Reset);
            self.rejected_reconcile_targets.clear();
            self.pending_deleted_create_widening.clear();
            self.clear_adoption_retry_backoff();
            self.pending_org_read_model_syncs.clear();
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
        let mut ignored = Vec::new();
        self.driver
            .transition(DriverEvent::SessionUpdated, &mut ignored);
        Ok(())
    }

    pub(crate) fn clear_adoption_retry_backoff(&mut self) {
        self.adoption_retry_state.clear();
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
            AdoptionRetry {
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
        next: Option<&crate::sync_intent_lanes::ReplayWorkItem>,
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

    pub(crate) fn adoption_retry_subject_id(
        &self,
        work: &crate::sync_intent_lanes::ReplayWorkItem,
    ) -> Option<String> {
        match work {
            crate::sync_intent_lanes::ReplayWorkItem::Intent(i)
                if i.lane == tearleads_client::repos::intents::LocalIntentLane::ContainerCreate
                    && self.adoption_retry_state.contains_key(&i.subject_id) =>
            {
                Some(i.subject_id.clone())
            }
            _ => None,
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
            .request_metadata_document_sync(container_id, document_id);
    }

    pub(crate) fn request_local_intents_replay(&mut self) {
        self.engine.request_local_intents_replay();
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

    pub(crate) fn request_attachment_sync(&mut self, local_id: String, document_id: String) {
        self.engine.request_attachment_sync(local_id, document_id);
    }

    pub(crate) fn step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
    ) -> Vec<HostEffect> {
        let mut effects = Vec::new();
        self.pump_effects(host, blob_encryption, &mut effects);
        effects
    }

    pub(crate) fn on_timer<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        timer_id: u64,
    ) -> Vec<HostEffect> {
        if !self.driver.consume_fired_timer(timer_id) {
            return Vec::new();
        }
        let mut effects = Vec::new();
        self.pump_effects(host, blob_encryption, &mut effects);
        effects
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
        blob_encryption: Option<&InstalledBlobEncryption>,
        request_id: u64,
        response: Result<HttpResponse, PortError>,
    ) -> (Vec<HostEffect>, Option<Value>) {
        let Some(op) = self.driver.take_matching_http(request_id) else {
            return (Vec::new(), None);
        };
        let mut effects = Vec::new();
        let workflow_result = match op {
            PendingHttpOp::MintWsTicket { .. } => {
                self.finish_mint_ws_ticket(host, response, &mut effects);
                None
            }
            PendingHttpOp::ParentLanePage(page) => {
                self.finish_parent_lane_page(host, *page, response, &mut effects);
                None
            }
            PendingHttpOp::DocumentLanePage(page) => {
                self.finish_document_lane_page(host, *page, response, &mut effects);
                None
            }
            PendingHttpOp::IntentReplay(op) => {
                self.finish_intent_replay(host, *op, response, &mut effects);
                None
            }
            PendingHttpOp::DocumentSync(doc_op) => {
                self.finish_live_document_sync(host, *doc_op, response, &mut effects);
                None
            }
            PendingHttpOp::AttachmentSync(att_op) => {
                self.finish_live_attachment_sync(
                    host,
                    blob_encryption,
                    *att_op,
                    response,
                    &mut effects,
                );
                None
            }
            PendingHttpOp::DocumentPullPage(op) => {
                Some(self.finish_document_pull_page(host, &op, response))
            }
            PendingHttpOp::PurgeProofFetch(op) => {
                Some(self.finish_purge_proof_fetch(host, &op, response))
            }
            PendingHttpOp::ContainerProjectionsQuery(op) => {
                self.finish_container_projections_query(host, &op, response, &mut effects)
            }
            PendingHttpOp::DocumentAttachmentsList(op) => {
                Some(self.finish_document_attachments_list(host, &op, response))
            }
            PendingHttpOp::RemoteWorkflow(op) => {
                self.deliver_remote_workflow(host, blob_encryption, *op, response, &mut effects)
            }
            PendingHttpOp::RefreshOrganizationMemberships {
                session_user_id, ..
            } => {
                self.finish_background_memberships_refresh(
                    host,
                    session_user_id.as_deref(),
                    response,
                    &mut effects,
                );
                None
            }
            PendingHttpOp::Logout { .. } => None,
        };
        if self.engine.lifecycle() == SyncEngineLifecycle::Active {
            self.pump_effects(host, blob_encryption, &mut effects);
        }
        (effects, workflow_result)
    }

    pub(crate) fn pump_effects<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        effects: &mut Vec<HostEffect>,
    ) {
        let now_ms = host.now_ms();
        if !self.online
            || self.engine.lifecycle() != SyncEngineLifecycle::Active
            || self.engine.session().is_none()
        {
            self.reconcile_wakeup_timer(now_ms, effects);
            return;
        }
        if matches!(
            self.engine.pause_read_state(),
            OrganizationSyncPauseRead::Unread
        ) {
            let mut storage = HostStoragePort::new(host);
            load_org_pauses_from_storage(&mut storage, &mut self.engine);
        }
        if !self.driver.is_http_in_flight() {
            if !self.driver.ws_reauth_required() {
                self.try_start_realtime_connect(now_ms, effects);
            }
            if !self.driver.is_http_in_flight() {
                if self
                    .engine
                    .realtime_mut()
                    .poll_reconnect_refresh_retry(now_ms)
                {
                    self.engine.request_container_crawl(None);
                }
                while let Some((org_id, expected_cursor)) =
                    self.pending_org_read_model_syncs.pop_first()
                {
                    if let (Some(cursor), Some(uid)) = (
                        expected_cursor.as_deref(),
                        self.engine.session().map(|s| s.user_id.as_str()),
                    ) {
                        let mut org_storage = HostStoragePort::new(host);
                        if load_applied_org_read_model_cursor(&mut org_storage, &org_id, uid)
                            .ok()
                            .flatten()
                            .as_deref()
                            == Some(cursor)
                        {
                            continue;
                        }
                    }
                    self.try_start_background_org_read_model_sync(host, org_id, now_ms, effects);
                    if self.driver.is_http_in_flight() {
                        break;
                    }
                }
                if self.memberships.refresh_pending && !self.driver.is_http_in_flight() {
                    self.memberships.refresh_pending = false;
                    self.try_start_background_memberships_refresh(now_ms, effects);
                }
                if !self.driver.is_http_in_flight() {
                    self.try_admit_next_lane(host, blob_encryption, now_ms, effects);
                }
            }
        } else if self.driver.has_only_intent_replay_in_flight() {
            self.try_admit_discovery_lane(host, now_ms, effects);
        }
        self.reconcile_wakeup_timer(now_ms, effects);
    }
}
