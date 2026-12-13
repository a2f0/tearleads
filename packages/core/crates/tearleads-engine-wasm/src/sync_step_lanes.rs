//! Live step-driven `DocumentSync` and `AttachmentSync` lane runners for
//! [`WasmSyncRuntime`], executing `tearleads-engine`'s resumable
//! [`DocumentSyncStepMachine`] and [`AttachmentSyncStepMachine`] directly across
//! worker `fetch()` turns with zero HTTP replay.

use std::collections::BTreeSet;

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_engine::blobs::{BlobStorePort, PureRustBulkCrypto};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::AdmittedLane;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::step_attach::{AttachmentSyncStepMachine, MAX_HYDRATE_BLOB_BYTES};
use tearleads_engine::sync::step_doc::DocumentSyncStepMachine;
use tearleads_engine::sync::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::session_state::InstalledBlobEncryption;
use crate::sync_effects::{
    AttachmentSyncOpState, DocumentSyncOpState, MAX_SYNC_HTTP_BLOB_BODY_BYTES, PendingHttpOp,
    StepHttpPort,
};
use crate::sync_lanes::LaneStartOutcome;
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::{DriverEvent, RootListingRefreshEvent};

const LIVE_SYNC_INVALIDATION_SLICES: [&str; 6] = [
    "explorer",
    "document-session",
    "document-history",
    "calendar",
    "contacts",
    "sync-queues",
];

fn live_sync_invalidation_effect() -> HostEffect {
    HostEffect::InvalidateSlices {
        slice_keys: LIVE_SYNC_INVALIDATION_SLICES
            .iter()
            .map(|&s| s.to_owned())
            .collect(),
    }
}

enum LiveSyncOp {
    Document(DocumentSyncOpState),
    Attachment(AttachmentSyncOpState),
}

impl LiveSyncOp {
    const fn cancelled(&self) -> bool {
        match self {
            Self::Document(op) => op.cancelled,
            Self::Attachment(op) => op.cancelled,
        }
    }

    fn admitted_key(&self) -> &str {
        match self {
            Self::Document(op) => &op.admitted_key,
            Self::Attachment(op) => &op.admitted_key,
        }
    }

    const fn admitted_token(&self) -> u64 {
        match self {
            Self::Document(op) => op.admitted_token,
            Self::Attachment(op) => op.admitted_token,
        }
    }

    fn into_pending_http(self, request_id: u64) -> PendingHttpOp {
        match self {
            Self::Document(mut op) => {
                op.request_id = request_id;
                PendingHttpOp::DocumentSync(Box::new(op))
            }
            Self::Attachment(mut op) => {
                op.request_id = request_id;
                PendingHttpOp::AttachmentSync(Box::new(op))
            }
        }
    }
}

impl WasmSyncRuntime {
    pub(crate) fn install_credentials(&mut self, executor: DefaultSyncLaneExecutor) {
        // Cancel any mid-pass live sync op so it restarts cleanly under the new
        // executor instead of mixing cached KEKs/rejected bindings across swaps.
        if let Some((is_att, local_id, document_id)) = self.driver.cancel_inflight_live_sync() {
            if is_att {
                self.engine.request_attachment_sync(local_id, document_id);
            } else {
                self.engine.request_document_sync(local_id, document_id);
            }
        }
        self.executor = Some(executor);
        for (local_id, document_id) in std::mem::take(&mut self.pending_document_syncs) {
            self.engine.request_document_sync(local_id, document_id);
        }
        for (container_id, document_id) in std::mem::take(&mut self.pending_metadata_syncs) {
            self.engine
                .request_metadata_document_sync(container_id, document_id);
        }
        for (local_id, document_id) in std::mem::take(&mut self.pending_attachment_syncs) {
            self.engine.request_attachment_sync(local_id, document_id);
        }
        if self.pending_local_intents {
            self.pending_local_intents = false;
            self.engine.request_local_intents_replay();
        }
    }

    pub(crate) fn admit_metadata_document_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        admitted: &AdmittedLane,
        container_id: &str,
        document_id: &str,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        if self
            .engine
            .is_container_org_blocked(&mut storage, container_id)
            .map_err(|e| ("sync_error", e.to_string()))?
        {
            self.engine
                .park_lane(admitted.key.clone(), admitted.kind.clone());
            self.engine
                .scheduler_mut()
                .settle_success(&admitted.key, admitted.token);
            return Ok(LaneStartOutcome::Settled);
        }
        if self.executor.is_some() {
            return Ok(self.start_live_document_sync(
                host,
                now_ms,
                admitted,
                tearleads_engine::editing::CONTAINER_METADATA_APP_KIND.to_owned(),
                container_id,
                document_id,
                effects,
            ));
        }
        self.pending_metadata_syncs
            .insert((container_id.to_owned(), document_id.to_owned()));
        effects.push(HostEffect::InvalidateSlices {
            slice_keys: vec!["sync-queues".to_owned()],
        });
        self.engine
            .scheduler_mut()
            .settle_success(&admitted.key, admitted.token);
        Ok(LaneStartOutcome::Settled)
    }

    pub(crate) fn on_parent_lane_completed<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        page: &crate::sync_effects::ParentLanePageState,
        now_ms: u64,
    ) {
        if page.outcome.lane_failure.is_some() {
            self.on_parent_lane_failed(page.parent_id.as_deref(), page.started_refresh_epoch);
            return;
        }
        let crawl_discovered = page.parent_id.is_none()
            && self
                .root_listing_refresh
                .should_crawl_discovered_roots_for(page.started_refresh_epoch);
        let discovered_root_ids =
            if page.parent_id.is_none() && !page.outcome.hydrated_container_ids.is_empty() {
                let org_filter = self
                    .root_listing_refresh
                    .organization_filter()
                    .map(str::to_owned);
                let mut storage = HostStoragePort::new(host);
                let mut roots = BTreeSet::new();
                for cid in &page.outcome.hydrated_container_ids {
                    if let Ok(Some(ctr)) =
                        tearleads_client::repos::containers::get_container(&mut storage, cid)
                        && ctr.parent_id.is_none()
                        && org_filter
                            .as_deref()
                            .is_none_or(|o| ctr.organization_id == o)
                    {
                        roots.insert(ctr.id);
                    }
                }
                roots
            } else {
                BTreeSet::new()
            };
        self.transition_root_refresh(RootListingRefreshEvent::ParentLaneSucceeded {
            parent_id: page.parent_id.clone(),
            lane_refresh_epoch: page.started_refresh_epoch,
            discovered_root_ids: discovered_root_ids.clone(),
            confirmed_at: format_epoch_ms_iso(now_ms),
        });
        if crawl_discovered {
            for root_id in discovered_root_ids {
                self.engine.request_container_crawl(Some(root_id));
            }
        }
        if self.intent_replay_waiting_parent_listing {
            self.intent_replay_waiting_parent_listing = false;
            self.engine.request_local_intents_replay();
        }
    }

    pub(crate) fn on_parent_lane_failed(
        &mut self,
        parent_id: Option<&str>,
        lane_refresh_epoch: u64,
    ) {
        self.transition_root_refresh(RootListingRefreshEvent::ParentLaneFailed {
            parent_id: parent_id.map(str::to_owned),
            lane_refresh_epoch,
        });
    }

    pub(crate) fn fail_parent_lane(
        &mut self,
        page: &crate::sync_effects::ParentLanePageState,
        now_ms: u64,
        err: &SyncError,
    ) {
        if let Some(crawl_id) = page.root_crawl_id {
            self.engine.realtime_mut().record_reconnect_crawl_finished(
                crawl_id,
                tearleads_client::subsystems::containers::ReconnectRefreshOutcome::Retry,
                false,
                now_ms,
            );
        }
        self.on_parent_lane_failed(page.parent_id.as_deref(), page.started_refresh_epoch);
        if page.started_refresh_epoch < self.root_refresh_epoch
            && self.root_listing_refresh.is_refresh_in_progress()
        {
            // Superseded pre-refresh crawl failed: release the token without
            // imposing failure backoff on the fresh refresh epoch's crawl.
            self.engine
                .scheduler_mut()
                .settle_success(&page.admitted_key, page.admitted_token);
            self.engine.request_container_crawl(page.parent_id.clone());
            return;
        }
        self.fail_live_lane(&page.admitted_key, page.admitted_token, now_ms, err);
    }

    pub(crate) fn refresh_root_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        confirm_root_child_listing: bool,
        include_active_root_child_lane: bool,
        organization_id: Option<&str>,
    ) -> Result<serde_json::Value, (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(|e| ("sync_error", e.to_string()))?;
        self.engine.request_container_crawl(None);
        let mut known_root_ids = BTreeSet::new();
        if confirm_root_child_listing || include_active_root_child_lane {
            let mut storage = HostStoragePort::new(host);
            let containers = tearleads_client::repos::containers::list_all_containers(&mut storage)
                .map_err(|e| ("repo_error", e.to_string()))?;
            for ctr in containers {
                if ctr.parent_id.is_none()
                    && ctr.server_created_at.is_some()
                    && organization_id.is_none_or(|org| ctr.organization_id == org)
                {
                    known_root_ids.insert(ctr.id.clone());
                    self.engine.request_container_crawl(Some(ctr.id));
                }
            }
        }
        self.root_refresh_epoch = self.root_refresh_epoch.saturating_add(1);
        self.transition_root_refresh(RootListingRefreshEvent::BeginRefresh {
            refresh_epoch: self.root_refresh_epoch,
            confirm_child_listing: confirm_root_child_listing,
            include_child_listing: confirm_root_child_listing || include_active_root_child_lane,
            organization_id: organization_id.map(str::to_owned),
            known_root_ids,
        });
        Ok(self.step(host, blob_encryption))
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn start_live_document_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        admitted: &AdmittedLane,
        app_kind: String,
        local_id: &str,
        document_id: &str,
        effects: &mut Vec<HostEffect>,
    ) -> LaneStartOutcome {
        let op = LiveSyncOp::Document(DocumentSyncOpState {
            request_id: 0,
            admitted_key: admitted.key.clone(),
            admitted_token: admitted.token,
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
            machine: DocumentSyncStepMachine::new(app_kind, local_id, document_id),
            cancelled: false,
        });
        self.advance_live_sync(host, None, now_ms, op, None, effects)
    }

    pub(crate) fn finish_live_document_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: DocumentSyncOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let now_ms = host.now_ms();
        let _ = self.advance_live_sync(
            host,
            None,
            now_ms,
            LiveSyncOp::Document(op),
            Some(response),
            effects,
        );
    }

    pub(crate) fn start_live_attachment_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        admitted: &AdmittedLane,
        local_id: &str,
        document_id: &str,
        effects: &mut Vec<HostEffect>,
    ) -> LaneStartOutcome {
        let now_ms = host.now_ms();
        let max_unranged = u64::try_from(MAX_SYNC_HTTP_BLOB_BODY_BYTES).unwrap_or(u64::MAX);
        let op = LiveSyncOp::Attachment(AttachmentSyncOpState {
            request_id: 0,
            admitted_key: admitted.key.clone(),
            admitted_token: admitted.token,
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
            machine: AttachmentSyncStepMachine::new(local_id, document_id)
                .with_max_download_bytes(MAX_HYDRATE_BLOB_BYTES)
                .with_max_unranged_download_bytes(max_unranged),
            cancelled: false,
        });
        self.advance_live_sync(host, blob_encryption, now_ms, op, None, effects)
    }

    pub(crate) fn finish_live_attachment_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        op: AttachmentSyncOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let now_ms = host.now_ms();
        let _ = self.advance_live_sync(
            host,
            blob_encryption,
            now_ms,
            LiveSyncOp::Attachment(op),
            Some(response),
            effects,
        );
    }

    fn resolve_step_origin_and_token(
        &self,
        now_ms: u64,
    ) -> Result<(String, Option<String>), SyncError> {
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::capture();
        let client = self.engine.http_client(&mut http, &clock)?;
        let api_origin = client.api_origin().to_owned();
        let bearer_token = client.session().map(|s| s.token.clone());
        Ok((api_origin, bearer_token))
    }

    fn advance_live_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        now_ms: u64,
        mut op: LiveSyncOp,
        incoming: Option<Result<HttpResponse, PortError>>,
        effects: &mut Vec<HostEffect>,
    ) -> LaneStartOutcome {
        if op.cancelled() {
            self.engine
                .scheduler_mut()
                .settle_success(op.admitted_key(), op.admitted_token());
            return LaneStartOutcome::Settled;
        }
        let step_res = self.step_live_machine(host, blob_encryption, now_ms, &mut op, incoming);
        match step_res {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                let request_id = self.driver.alloc_request_id();
                self.driver.transition(
                    DriverEvent::StartHttp(op.into_pending_http(request_id)),
                    effects,
                );
                effects.push(HostEffect::SendHttp {
                    request_id,
                    request,
                });
                LaneStartOutcome::PendingHttp
            }
            Ok(SyncStepProgress::Done(())) => {
                effects.push(live_sync_invalidation_effect());
                self.engine
                    .scheduler_mut()
                    .settle_success(op.admitted_key(), op.admitted_token());
                self.engine.record_lane_refusal(op.admitted_key(), None);
                LaneStartOutcome::Settled
            }
            Err(err) => {
                self.fail_live_lane(op.admitted_key(), op.admitted_token(), now_ms, &err);
                LaneStartOutcome::Settled
            }
        }
    }

    fn step_live_machine<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        now_ms: u64,
        op: &mut LiveSyncOp,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        let (api_origin, bearer_token) = self.resolve_step_origin_and_token(now_ms)?;
        let now_iso = format_epoch_ms_iso(now_ms);
        let Some(ref mut exec) = self.executor else {
            return Err(SyncError::Protocol(
                "sync credentials cleared while live sync was in flight".to_owned(),
            ));
        };
        let held_citations = self.engine.held_citations_mut();
        let mut storage = HostStoragePort::new(host);
        let mut rng = HostRng::new(host);
        let needs_blobs = matches!(op, LiveSyncOp::Attachment(_));
        let mut enc_store = if needs_blobs {
            let Some(enc) = blob_encryption else {
                return Err(SyncError::Crypto(
                    "attachment sync requires an installed blob encryption key; call installBlobKey first"
                        .to_owned(),
                ));
            };
            Some(
                enc.open_store(host)
                    .map_err(|(_, msg)| SyncError::Crypto(msg))?,
            )
        } else {
            None
        };
        let blob_store: Option<&mut dyn BlobStorePort> = enc_store
            .as_mut()
            .map(|store| store as &mut dyn BlobStorePort);
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<HostStoragePort<'_, H>, PureRustBulkCrypto, HostRng<'_, H>>,
        > {
            exec,
            storage: &mut storage,
            blob_store,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations,
            env: StepHttpEnv {
                api_origin: &api_origin,
                bearer_token: bearer_token.as_deref(),
                now_ms,
                now_iso: &now_iso,
            },
        };
        match op {
            LiveSyncOp::Document(doc_op) => doc_op.machine.step(&mut deps, incoming),
            LiveSyncOp::Attachment(att_op) => att_op.machine.step(&mut deps, incoming),
        }
    }
}
