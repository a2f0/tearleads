//! Top-level imperative `SyncEngine` coordinator composing auth, principal
//! policy sync, container discovery, document/attachment lanes, held projection
//! citations, fail-closed organization sync pauses, and realtime WebSocket hints.

use tearleads_core::canonical::{StringMap, StringSet};

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort, WebSocketPort,
};
use tearleads_client::repos::container_restorations::renew_container_restoration_tries;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_client::sync::attention::{SyncRefusalCode, pick_primary_sync_refusal_code};
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_client::sync::reconciliation::{
    OwedDiscoveryResumeEvent, OwedDiscoveryResumeState, transition_owed_discovery_resume,
};

use crate::blobs::BlobStorePort;
use crate::crdt::{encode_base64, get_import_blob_metadata};

use crate::sync::SyncError;
use crate::sync::crawl::container_restorations::coordinator_restorations::RestorationPace;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
pub use crate::sync::transport::coordinator_lanes::{
    AdmittedLane, HELD_BIRTHS_FAILURE_KEY, SyncLaneKind, SyncLaneScheduler,
    claimed_roles_failure_key,
};
use crate::sync::transport::coordinator_types::{LaneFailure, OrganizationPauseGate};
pub use crate::sync::transport::coordinator_types::{
    SyncEngineConfig, SyncEngineDeps, SyncEngineLifecycle, SyncLaneExecutor, SyncStepReport,
    classify_sync_error, load_interest_nodes,
};
use crate::sync::transport::http::SessionContext;
use crate::sync::transport::realtime::RealtimeController;

/// Top-level imperative Tearleads sync engine coordinator.
pub struct SyncEngine {
    pub(in crate::sync) config: SyncEngineConfig,
    pub(in crate::sync) lifecycle: SyncEngineLifecycle,
    pub(in crate::sync) session: Option<SessionContext>,
    pub(in crate::sync) held_citations: HeldProjectionCitations,
    realtime: RealtimeController,
    pub(in crate::sync) scheduler: SyncLaneScheduler,
    pub(in crate::sync) pause_gate: OrganizationPauseGate,
    pub(in crate::sync) owed_resume: OwedDiscoveryResumeState,
    pub(in crate::sync) lane_failures: StringMap<LaneFailure>,
    pub(in crate::sync) purge_hint_document_ids: StringSet,
    pub(in crate::sync) attempted_fenced_root_fallbacks: StringMap<i64>,
    pub(in crate::sync) restored_document_lane_ids: StringSet,
    pub(in crate::sync) attachment_repair_document_ids: StringSet,
    pub(in crate::sync) restoration_pace: RestorationPace,
    pub(in crate::sync) tree_ready: bool,
    pub(in crate::sync) transparency_manifest:
        Option<tearleads_core::transparency::TransparencyTrustManifest>,
}

impl std::fmt::Debug for SyncEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncEngine")
            .field("config", &self.config)
            .field("lifecycle", &self.lifecycle)
            .field("session", &self.session)
            .field("realtime_state", self.realtime.connection_state())
            .field("pause_read", &self.pause_gate.read_state())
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
            pause_gate: OrganizationPauseGate::new(),
            owed_resume: OwedDiscoveryResumeState::AwaitingHydration,
            lane_failures: StringMap::new(),
            purge_hint_document_ids: StringSet::new(),
            attempted_fenced_root_fallbacks: StringMap::new(),
            restored_document_lane_ids: StringSet::new(),
            attachment_repair_document_ids: StringSet::new(),
            restoration_pace: RestorationPace::default(),
            tree_ready: false,
            transparency_manifest: None,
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
            return Err(SyncError::session_actor_changed(
                self.config.user_id.clone(),
                next.user_id,
            ));
        }
        self.attempted_fenced_root_fallbacks.clear();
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

    /// Mutable access to the realtime WebSocket controller (for step-driven drivers).
    pub fn realtime_mut(&mut self) -> &mut RealtimeController {
        &mut self.realtime
    }

    /// Borrowed lane scheduler.
    #[must_use]
    pub const fn scheduler(&self) -> &SyncLaneScheduler {
        &self.scheduler
    }

    /// Mutable access to the deterministic lane scheduler (for step-driven drivers).
    pub fn scheduler_mut(&mut self) -> &mut SyncLaneScheduler {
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
    pub const fn purge_hint_document_ids(&self) -> &StringSet {
        &self.purge_hint_document_ids
    }

    /// Drains and returns queued realtime `document.purge` document IDs.
    pub fn take_purge_hint_document_ids(&mut self) -> StringSet {
        std::mem::take(&mut self.purge_hint_document_ids)
    }

    pub(in crate::sync) fn record_purge_hints(&mut self, ids: &StringSet) {
        self.purge_hint_document_ids.extend(ids.iter().cloned());
    }

    /// Whether local container tree hydration has completed (`tree_ready`).
    #[must_use]
    pub const fn is_tree_ready(&self) -> bool {
        self.tree_ready
    }

    /// Current fail-closed organization sync pause read state.
    #[must_use]
    pub const fn pause_read_state(&self) -> OrganizationSyncPauseRead {
        self.pause_gate.read_state()
    }

    /// Highest-precedence active refusal code across all sync lanes.
    #[must_use]
    pub fn primary_attention_code(&self) -> Option<SyncRefusalCode> {
        pick_primary_sync_refusal_code(
            self.lane_failures
                .values()
                .filter_map(|failure| failure.refusal.map(SyncRefusalCode::as_str)),
        )
    }

    /// Returns `true` when at least one organization is currently paused.
    #[must_use]
    pub fn has_any_paused_organization(&self) -> bool {
        self.pause_gate.has_any_paused()
    }

    /// Returns the set of currently paused organization IDs.
    #[must_use]
    pub fn paused_organization_ids(&self) -> StringSet {
        self.pause_gate.paused_organization_ids()
    }

    /// Already-tried un-clearable `AccessRevoked` fence generations skipped by
    /// quiet warm `idsOnly` sweeps until a realtime invalidation or fence change.
    #[must_use]
    pub const fn attempted_fenced_root_fallbacks(&self) -> &StringMap<i64> {
        &self.attempted_fenced_root_fallbacks
    }

    /// Loads authoritative organization sync pause rows into the disjoint pause map
    /// and replays any lanes that were parked while paused or unreadable.
    pub fn load_organization_pauses(
        &mut self,
        paused: StringSet,
        resume_resets: StringMap<String>,
    ) {
        if self.lifecycle == SyncEngineLifecycle::LoggedOut {
            return;
        }
        self.attempted_fenced_root_fallbacks.clear();
        self.pause_gate.load(paused, resume_resets);
        self.replay_parked_lanes();
    }

    /// Marks the organization pause storage read as failed (fail-closed: blocks all orgs).
    pub fn mark_organization_pauses_read_failed(&mut self) {
        self.pause_gate.mark_read_failed();
    }

    /// Returns `true` when remote sync for `organization_id` must be held
    /// (fail-closed whenever pause rows have not been successfully read yet,
    /// a read failed, or `organization_id` is paused).
    #[must_use]
    pub fn is_organization_sync_blocked(&self, organization_id: &str) -> bool {
        self.pause_gate.is_blocked(organization_id)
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
        if renew_container_restoration_tries(deps.storage)? {
            self.request_container_restorations();
        }
        self.request_held_placements(deps.storage);
        let nodes = load_interest_nodes(deps.storage)?;
        self.realtime.sync_interest(deps.ws, &nodes, true)
    }

    /// Queues a locally authored Loro update and requests immediate document sync.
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
        let meta = get_import_blob_metadata(loro_update_bytes)?;
        let partial = Some(PartialVersionRange {
            start_version_vector: meta.partial_start_version_vector,
            end_version_vector: meta.partial_end_version_vector,
        });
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
                    partial,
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
        let kind = SyncLaneKind::DocumentSync {
            local_id,
            document_id,
        };
        self.scheduler.request_immediate(kind, None);
    }

    /// Requests immediate sync for one `container-metadata` document lane.
    pub fn request_metadata_document_sync(&mut self, container_id: String, document_id: String) {
        let kind = SyncLaneKind::MetadataDocumentSync {
            container_id,
            document_id,
        };
        self.scheduler.request_immediate(kind, None);
    }

    /// Requests replay of queued `local_intents` (`container.create`, `container.move`, `document.placement`).
    pub fn request_local_intents_replay(&mut self) {
        self.scheduler
            .request_immediate(SyncLaneKind::LocalIntents, None);
    }

    /// Schedules delayed replay of queued `local_intents` no earlier than
    /// `not_before_at_ms` without placing the shared lane into `BackingOff`.
    pub fn request_local_intents_replay_after(&mut self, not_before_at_ms: u64) {
        self.scheduler
            .request_after(SyncLaneKind::LocalIntents, not_before_at_ms);
    }

    /// Requests immediate sync for one attachment lane.
    pub fn request_attachment_sync(&mut self, local_id: String, document_id: String) {
        let kind = SyncLaneKind::AttachmentSync {
            local_id,
            document_id,
        };
        self.scheduler.request_immediate(kind, None);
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
        self.attempted_fenced_root_fallbacks.clear();
        let nodes = load_interest_nodes(deps.storage)?;
        self.realtime
            .on_socket_open(deps.ws, &nodes, self.tree_ready)
    }

    /// Handles realtime WebSocket closure and reconnect backoff scheduling.
    pub fn on_ws_close(&mut self, now_ms: u64) {
        self.realtime.on_socket_close(now_ms);
        let (next_owed, _) = transition_owed_discovery_resume(
            self.owed_resume,
            OwedDiscoveryResumeEvent::Runtime {
                acknowledged: false,
                pending_connect_attempt: self.realtime.pending_connect_attempt(),
            },
        );
        self.owed_resume = next_owed;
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

        if self.session.is_none() {
            report.primary_attention = self.primary_attention_code();
            report.has_more_work = self.scheduler.has_runnable_work(now_ms);
            return Ok(report);
        }

        {
            let mut client = self.http_client(deps.http, deps.clock)?;
            match self.realtime.connect_if_due(&mut client, deps.ws, now_ms) {
                Ok(started) => {
                    if started {
                        self.clear_lane_failure("realtime:connect");
                    }
                    report.realtime_connect_started = started;
                }
                Err(err) => {
                    self.record_lane_failure("realtime:connect", &err);
                    report.realtime_connect_error = classify_sync_error(&err);
                }
            }
            self.session = client.session().cloned();
        }
        if self.realtime.poll_reconnect_refresh_retry(now_ms) {
            self.request_container_crawl(None);
        }

        if let Some(admitted) = self.scheduler.admit_next(now_ms) {
            report.executed_lane_key = Some(admitted.key.clone());
            match self.execute_admitted_lane(deps, executor, &admitted, now_iso) {
                Ok(true) => {
                    self.settle_lane(&admitted.key, admitted.token);
                    report.lane_succeeded = Some(true);
                }
                Ok(false) => {
                    self.pause_gate
                        .park(admitted.key.clone(), admitted.kind.clone());
                    self.settle_lane(&admitted.key, admitted.token);
                    report.lane_succeeded = None;
                }
                Err(err) => {
                    self.settle_failed_lane(&admitted.key, admitted.token, now_ms, &err);
                    report.lane_succeeded = Some(false);
                }
            }
        }

        report.primary_attention = self.primary_attention_code();
        report.has_more_work = self.scheduler.has_runnable_work(now_ms);
        Ok(report)
    }
}
