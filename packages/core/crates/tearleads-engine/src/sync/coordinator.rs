//! Top-level imperative `SyncEngine` coordinator composing auth, principal
//! policy sync, container discovery, document/attachment lanes, held projection
//! citations, fail-closed organization sync pauses, and realtime WebSocket hints.

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort, WebSocketPort,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_client::sync::attention::{SyncRefusalCode, pick_primary_sync_refusal_code};
use tearleads_client::sync::pauses::{
    OrganizationSyncPauseEntry, OrganizationSyncPauseEvent, OrganizationSyncPauseMap,
    OrganizationSyncPauseRead, OrganizationSyncPauseReadEvent, transition_org_sync_pause_map,
    transition_org_sync_pause_read,
};
use tearleads_client::sync::reconciliation::{
    OwedDiscoveryResumeEvent, OwedDiscoveryResumeState, transition_owed_discovery_resume,
};

use crate::blobs::BlobStorePort;
use crate::crdt::encode_base64;

use super::SyncError;
pub use super::coordinator_lanes::{AdmittedLane, SyncLaneKind, SyncLaneScheduler};
pub use super::coordinator_types::{
    ContainerRestorationVerification, SyncEngineConfig, SyncEngineDeps, SyncEngineLifecycle,
    SyncLaneExecutor, SyncStepReport,
};
use super::coordinator_types::{classify_sync_error, load_interest_nodes};
use super::document_write::random_uuid_v4;
use super::http::{SessionContext, SyncHttpClient};
use super::projections_wire::HeldProjectionCitations;
use super::realtime::RealtimeController;

/// Top-level imperative Tearleads sync engine coordinator.
pub struct SyncEngine {
    config: SyncEngineConfig,
    lifecycle: SyncEngineLifecycle,
    session: Option<SessionContext>,
    held_citations: HeldProjectionCitations,
    realtime: RealtimeController,
    scheduler: SyncLaneScheduler,
    pause_read: OrganizationSyncPauseRead,
    pauses: OrganizationSyncPauseMap,
    owed_resume: OwedDiscoveryResumeState,
    lane_refusals: BTreeMap<String, SyncRefusalCode>,
    parked_paused_lanes: BTreeMap<String, SyncLaneKind>,
    purge_hint_document_ids: BTreeSet<String>,
    tree_ready: bool,
}

impl std::fmt::Debug for SyncEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncEngine")
            .field("config", &self.config)
            .field("lifecycle", &self.lifecycle)
            .field("session", &self.session)
            .field("realtime_state", self.realtime.connection_state())
            .field("pause_read", &self.pause_read)
            .field("tree_ready", &self.tree_ready)
            .finish_non_exhaustive()
    }
}

impl SyncEngine {
    /// Creates a new unauthenticated sync engine for `config`.
    #[must_use]
    pub fn new(config: SyncEngineConfig) -> Self {
        Self {
            config,
            lifecycle: SyncEngineLifecycle::Active,
            session: None,
            held_citations: HeldProjectionCitations::default(),
            realtime: RealtimeController::new(),
            scheduler: SyncLaneScheduler::new(),
            pause_read: OrganizationSyncPauseRead::Unread,
            pauses: OrganizationSyncPauseMap::new(),
            owed_resume: OwedDiscoveryResumeState::AwaitingHydration,
            lane_refusals: BTreeMap::new(),
            parked_paused_lanes: BTreeMap::new(),
            purge_hint_document_ids: BTreeSet::new(),
            tree_ready: false,
        }
    }

    /// Engine configuration.
    #[must_use]
    pub const fn config(&self) -> &SyncEngineConfig {
        &self.config
    }

    /// Closed engine lifecycle state (`Active` or `LoggedOut`).
    #[must_use]
    pub const fn lifecycle(&self) -> SyncEngineLifecycle {
        self.lifecycle
    }

    /// Active authenticated session context, if any.
    #[must_use]
    pub const fn session(&self) -> Option<&SessionContext> {
        self.session.as_ref()
    }

    /// Installs or renews the active session context (enforcing `SessionRetryIdentity.tla`).
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if logged out, or [`SyncError::SessionActorChanged`]
    /// on actor mismatch against `config.user_id` or prior session.
    pub fn set_session(&mut self, next: SessionContext) -> Result<(), SyncError> {
        self.ensure_active()?;
        if next.user_id != self.config.user_id {
            return Err(SyncError::SessionActorChanged {
                expected_user_id: self.config.user_id.clone(),
                actual_user_id: next.user_id,
            });
        }
        if let Some(cur) = self.session.as_mut() {
            cur.apply_renewal(next)
        } else {
            self.session = Some(next);
            Ok(())
        }
    }

    /// Borrowed realtime WebSocket controller.
    #[must_use]
    pub const fn realtime(&self) -> &RealtimeController {
        &self.realtime
    }

    pub(super) fn realtime_mut(&mut self) -> &mut RealtimeController {
        &mut self.realtime
    }

    pub(super) fn ensure_active(&self) -> Result<(), SyncError> {
        match self.lifecycle {
            SyncEngineLifecycle::Active => Ok(()),
            SyncEngineLifecycle::LoggedOut => Err(SyncError::Protocol(
                "sync engine is logged out; create a new engine for a new session".to_owned(),
            )),
        }
    }

    pub(super) fn enter_logged_out(&mut self) {
        self.lifecycle = SyncEngineLifecycle::LoggedOut;
        self.session = None;
        self.parked_paused_lanes.clear();
        self.lane_refusals.clear();
        self.purge_hint_document_ids.clear();
        self.held_citations.bundles.clear();
        self.held_citations.kek_levels.clear();
        self.tree_ready = false;
        self.owed_resume = OwedDiscoveryResumeState::AwaitingHydration;
    }

    /// Borrowed lane scheduler.
    #[must_use]
    pub const fn scheduler(&self) -> &SyncLaneScheduler {
        &self.scheduler
    }

    pub(super) fn scheduler_mut(&mut self) -> &mut SyncLaneScheduler {
        &mut self.scheduler
    }

    /// Borrowed held projection citation cache (`knownCitations`).
    #[must_use]
    pub const fn held_citations(&self) -> &HeldProjectionCitations {
        &self.held_citations
    }

    /// Mutable access to held projection citation cache.
    pub fn held_citations_mut(&mut self) -> &mut HeldProjectionCitations {
        &mut self.held_citations
    }

    /// Document IDs hinted as purged via realtime `document.purge` frames.
    #[must_use]
    pub const fn purge_hint_document_ids(&self) -> &BTreeSet<String> {
        &self.purge_hint_document_ids
    }

    /// Drains and returns queued realtime `document.purge` document IDs.
    pub fn take_purge_hint_document_ids(&mut self) -> BTreeSet<String> {
        std::mem::take(&mut self.purge_hint_document_ids)
    }

    pub(super) fn record_purge_hints(&mut self, ids: &BTreeSet<String>) {
        self.purge_hint_document_ids.extend(ids.iter().cloned());
    }

    pub(super) const fn is_tree_ready(&self) -> bool {
        self.tree_ready
    }

    pub(super) const fn pause_read_state(&self) -> OrganizationSyncPauseRead {
        self.pause_read
    }

    /// Highest-precedence active refusal code across all sync lanes.
    #[must_use]
    pub fn primary_attention_code(&self) -> Option<SyncRefusalCode> {
        pick_primary_sync_refusal_code(self.lane_refusals.values().map(|c| c.as_str()))
    }

    pub(super) fn has_any_paused_organization(&self) -> bool {
        self.pauses
            .values()
            .any(|entry| matches!(entry, OrganizationSyncPauseEntry::Paused))
    }

    pub(super) fn replay_parked_lanes(&mut self) {
        let parked = std::mem::take(&mut self.parked_paused_lanes);
        for (_, kind) in parked {
            self.scheduler.request_immediate(kind, None);
        }
    }

    /// Loads authoritative organization sync pause rows into the disjoint pause map
    /// and replays any lanes that were parked while paused or unreadable.
    pub fn load_organization_pauses(
        &mut self,
        paused: BTreeSet<String>,
        resume_resets: BTreeMap<String, String>,
    ) {
        if self.lifecycle == SyncEngineLifecycle::LoggedOut {
            return;
        }
        self.pause_read =
            transition_org_sync_pause_read(self.pause_read, OrganizationSyncPauseReadEvent::Start);
        self.pauses = transition_org_sync_pause_map(
            &self.pauses,
            &OrganizationSyncPauseEvent::Loaded {
                paused,
                resume_resets,
            },
        );
        self.pause_read = transition_org_sync_pause_read(
            self.pause_read,
            OrganizationSyncPauseReadEvent::Succeed,
        );
        self.replay_parked_lanes();
    }

    /// Marks the organization pause storage read as failed (fail-closed: blocks all orgs).
    pub fn mark_organization_pauses_read_failed(&mut self) {
        self.pause_read =
            transition_org_sync_pause_read(self.pause_read, OrganizationSyncPauseReadEvent::Start);
        self.pause_read =
            transition_org_sync_pause_read(self.pause_read, OrganizationSyncPauseReadEvent::Fail);
    }

    /// Returns `true` when remote sync for `organization_id` must be held
    /// (fail-closed whenever pause rows have not been successfully read yet,
    /// a read failed, or `organization_id` is paused).
    #[must_use]
    pub fn is_organization_sync_blocked(&self, organization_id: &str) -> bool {
        if !matches!(self.pause_read, OrganizationSyncPauseRead::Read) {
            return true;
        }
        matches!(
            self.pauses.get(organization_id),
            Some(OrganizationSyncPauseEntry::Paused)
        )
    }

    /// Signals local container hydration; resumes owed document lanes when
    /// unacknowledged and synchronizes realtime interest.
    ///
    /// # Errors
    /// Returns [`SyncError`] on SQLite or WebSocket send failure.
    pub fn on_local_tree_hydrated<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
    ) -> Result<(), SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        self.ensure_active()?;
        self.tree_ready = true;
        let (next_owed, should_resume) = transition_owed_discovery_resume(
            self.owed_resume,
            OwedDiscoveryResumeEvent::Hydrated {
                acknowledged: self.realtime.is_acknowledged(),
                pending_connect_attempt: self.realtime.pending_connect_attempt(),
            },
        );
        self.owed_resume = next_owed;
        if should_resume {
            for container_id in list_owed_document_lane_containers(deps.storage)? {
                self.request_document_lane_crawl(container_id);
            }
        }
        let nodes = load_interest_nodes(deps.storage)?;
        self.realtime.sync_interest(deps.ws, &nodes, true)
    }

    /// Queues a locally authored Loro update for `(local_id, document_id)` and
    /// requests immediate scheduling of its `DocumentSync` lane.
    ///
    /// # Errors
    /// Returns [`SyncError`] on RNG or SQLite persistence failure.
    pub fn on_local_edit<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        local_id: &str,
        document_id: &str,
        loro_update_bytes: &[u8],
        now_iso: &str,
    ) -> Result<String, SyncError> {
        self.ensure_active()?;
        let update_id = random_uuid_v4(rng)?;
        append_history_updates(
            storage,
            &[DocumentHistoryUpdate {
                id: format!("local:{update_id}"),
                app_kind: self.config.app_kind.clone(),
                local_id: local_id.to_owned(),
                update_data: encode_base64(loro_update_bytes),
                created_at: now_iso.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: update_id.clone(),
                    rekey_count: 0,
                    partial: None,
                },
            }],
        )?;
        self.request_document_sync(local_id.to_owned(), document_id.to_owned());
        Ok(update_id)
    }

    /// Requests a structural parent-lane crawl (`None` = root lane).
    pub fn request_container_crawl(&mut self, parent_id: Option<String>) {
        self.scheduler
            .request_immediate(SyncLaneKind::ContainerParent { parent_id }, None);
    }

    /// Requests a structural container document-lane crawl.
    pub fn request_document_lane_crawl(&mut self, container_id: String) {
        self.scheduler
            .request_immediate(SyncLaneKind::ContainerDocuments { container_id }, None);
    }

    /// Requests immediate sync for one document lane.
    pub fn request_document_sync(&mut self, local_id: String, document_id: String) {
        self.scheduler.request_immediate(
            SyncLaneKind::DocumentSync {
                local_id,
                document_id,
            },
            None,
        );
    }

    /// Requests immediate sync for one attachment lane.
    pub fn request_attachment_sync(&mut self, local_id: String, document_id: String) {
        self.scheduler.request_immediate(
            SyncLaneKind::AttachmentSync {
                local_id,
                document_id,
            },
            None,
        );
    }

    /// Handles the realtime WebSocket opening.
    ///
    /// # Errors
    /// Returns [`SyncError`] if logged out, or on SQLite or WebSocket send failure.
    pub fn on_ws_open<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
    ) -> Result<(), SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        self.ensure_active()?;
        let nodes = load_interest_nodes(deps.storage)?;
        self.realtime
            .on_socket_open(deps.ws, &nodes, self.tree_ready)
    }

    /// Handles realtime WebSocket closure and reconnect backoff scheduling.
    pub fn on_ws_close(
        &mut self,
        code: Option<u16>,
        now_ms: u64,
    ) -> super::realtime::RealtimeEffects {
        let effects = self.realtime.on_socket_close(code, now_ms);
        let (next_owed, _) = transition_owed_discovery_resume(
            self.owed_resume,
            OwedDiscoveryResumeEvent::Runtime {
                acknowledged: false,
                pending_connect_attempt: self.realtime.pending_connect_attempt(),
            },
        );
        self.owed_resume = next_owed;
        effects
    }

    /// Executes one deterministic coordinator tick respecting `StructuralBarrier`,
    /// `DOCUMENT_LANE_CONCURRENCY = 4`, fail-closed org pauses, and local backoff.
    ///
    /// # Errors
    /// Returns [`SyncError`] if logged out or on fatal local client construction errors;
    /// lane HTTP/crypto failures record local backoff and attention codes cleanly.
    pub fn step<S, H, W, B, C, K, R, E>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        executor: &mut E,
        now_iso: &str,
    ) -> Result<SyncStepReport, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
        E: SyncLaneExecutor<S, H, B, C, K, R> + ?Sized,
    {
        self.ensure_active()?;
        let now_ms = deps.clock.now_ms();
        let mut report = SyncStepReport::default();

        if self.session.is_some() {
            let mut client = self.http_client(deps.http, deps.clock)?;
            if let Ok(started) = self.realtime.connect_if_due(&mut client, deps.ws, now_ms) {
                report.realtime_connect_started = started;
            }
            self.session = client.session().cloned();
        }

        if let Some(admitted) = self.scheduler.admit_next(now_ms) {
            report.executed_lane_key = Some(admitted.key.clone());
            match self.execute_admitted_lane(deps, executor, &admitted, now_iso) {
                Ok(true) => {
                    self.scheduler.settle_success(&admitted.key, admitted.token);
                    let _ = self.lane_refusals.remove(&admitted.key);
                    report.lane_succeeded = Some(true);
                }
                Ok(false) => {
                    self.parked_paused_lanes
                        .insert(admitted.key.clone(), admitted.kind.clone());
                    let _ = self.lane_refusals.remove(&admitted.key);
                    self.scheduler.settle_success(&admitted.key, admitted.token);
                    report.lane_succeeded = None;
                }
                Err(err) => {
                    let code = classify_sync_error(&err);
                    self.lane_refusals.insert(admitted.key.clone(), code);
                    self.scheduler
                        .settle_failure(&admitted.key, admitted.token, now_ms, true);
                    report.lane_succeeded = Some(false);
                }
            }
        }

        report.primary_attention = self.primary_attention_code();
        report.has_more_work = self.scheduler.has_runnable_work(now_ms);
        Ok(report)
    }

    pub(super) fn http_client<'a, H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
        &self,
        http: &'a mut H,
        clock: &'a K,
    ) -> Result<SyncHttpClient<'a, H, K>, SyncError> {
        let mut client = SyncHttpClient::new(&self.config.api_origin, http, clock)?;
        if let Some(sess) = self.session.clone() {
            client.set_session(sess)?;
        }
        Ok(client)
    }

    pub(super) fn next_revalidation_revision<R: RngPort + ?Sized>(
        rng: &mut R,
    ) -> Result<String, SyncError> {
        random_uuid_v4(rng)
    }
}
