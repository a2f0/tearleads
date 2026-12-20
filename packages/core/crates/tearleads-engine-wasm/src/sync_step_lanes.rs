//! Live step-driven `DocumentSync` and `AttachmentSync` lane runners for
//! [`WasmSyncRuntime`], executing `tearleads-engine`'s resumable
//! [`DocumentSyncStepMachine`] and [`AttachmentSyncStepMachine`] directly across
//! worker `fetch()` turns with zero HTTP replay.

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError, StoragePort};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::false_deletions::list_contradicted_deletions;
use tearleads_engine::blobs::{BlobStorePort, PureRustBulkCrypto};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::coordinator::AdmittedLane;
use tearleads_engine::sync::false_deletions::DeletionCheckOutcome;
use tearleads_engine::sync::step_attach::{AttachmentSyncStepMachine, MAX_HYDRATE_BLOB_BYTES};
use tearleads_engine::sync::step_doc::DocumentSyncStepMachine;
use tearleads_engine::sync::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};
use tearleads_engine::sync::{DocumentSyncPassOutcome, SyncError};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::session_state::InstalledBlobEncryption;
use crate::sync_download_history::{
    is_content_queued_for_download, record_completed_attachment_downloads,
    record_completed_content_download,
};
use crate::sync_effects::{
    AttachmentSyncOpState, DocumentSyncOpState, MAX_SYNC_HTTP_BLOB_BODY_BYTES, PendingHttpOp,
    StepHttpPort,
};
use crate::sync_lanes::LaneStartOutcome;
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

const LIVE_SYNC_INVALIDATION_SLICES: [&str; 7] = [
    "explorer",
    "favorites",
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

/// Tells the page about a refusal: a refused root folder was shown until now, and
/// System Monitor lists the incident.
pub(crate) fn push_refusal_effect(err: &SyncError, effects: &mut Vec<HostEffect>) {
    if matches!(err, SyncError::Keying(_)) {
        effects.push(HostEffect::InvalidateSlices {
            slice_keys: vec!["containers".to_owned()],
        });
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
    /// Asks for one document per organization: its check settles all the others there.
    pub(crate) fn enqueue_doubtful_deletions<S: StoragePort + ?Sized>(&mut self, storage: &mut S) {
        let mut by_org: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for it in list_contradicted_deletions(storage).unwrap_or_default() {
            by_org
                .entry(it.known_organization_id)
                .or_default()
                .push(it.document_id);
        }
        let mut used_docs = BTreeSet::new();
        for docs in by_org.values() {
            let chosen = docs
                .iter()
                .find(|id| !used_docs.contains(*id))
                .or_else(|| docs.first());
            if let Some(doc_id) = chosen {
                let _ = used_docs.insert(doc_id.clone());
                self.engine
                    .request_document_sync(doc_id.clone(), doc_id.clone());
            }
        }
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
        let ready_lanes = self
            .engine
            .scheduler()
            .peek_ready_doc_lanes(now_ms, document_id, 31);
        let default_app_kind = self.engine.config().app_kind.clone();
        let extra_pull_targets: Vec<(String, String, String)> = ready_lanes
            .iter()
            .map(|(is_meta, lid, did)| {
                let ak = if *is_meta {
                    CONTAINER_METADATA_APP_KIND.to_owned()
                } else {
                    default_app_kind.clone()
                };
                (ak, lid.clone(), did.clone())
            })
            .collect();
        let extra_prefetch_meta =
            self.select_meta_prefetch_targets(host, &app_kind, local_id, document_id, &ready_lanes);
        let extra_prefetch_ids =
            self.select_doc_prefetch_ids(host, &app_kind, local_id, document_id, &ready_lanes);
        let was_queued_for_download = {
            let mut storage = HostStoragePort::new(host);
            match get_document(&mut storage, &app_kind, local_id)
                .ok()
                .flatten()
            {
                Some(rec) => is_content_queued_for_download(&rec),
                None => app_kind == CONTAINER_METADATA_APP_KIND,
            }
        };
        let op = LiveSyncOp::Document(DocumentSyncOpState {
            request_id: 0,
            admitted_key: admitted.key.clone(),
            admitted_token: admitted.token,
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
            was_queued_for_download,
            machine: DocumentSyncStepMachine::new(app_kind, local_id, document_id)
                .with_prefetch_doc_ids(extra_prefetch_ids)
                .with_prefetch_meta_containers(extra_prefetch_meta)
                .with_prefetch_pull_targets(extra_pull_targets),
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

    pub(crate) fn resolve_step_origin_and_token(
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
                .settle_lane(op.admitted_key(), op.admitted_token());
            return LaneStartOutcome::Settled;
        }
        let step_res = self.step_live_machine(host, blob_encryption, now_ms, &mut op, incoming);
        let read_name = match op {
            LiveSyncOp::Document(ref doc_op)
                if doc_op.machine.app_kind() == CONTAINER_METADATA_APP_KIND
                    && !matches!(step_res, Ok(SyncStepProgress::NeedHttp(_))) =>
            {
                Some((doc_op.local_id.clone(), doc_op.document_id.clone()))
            }
            _ => None,
        };
        let outcome = match step_res {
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
                    .settle_lane(op.admitted_key(), op.admitted_token());
                match op {
                    LiveSyncOp::Document(ref doc_op) => {
                        let mut storage = HostStoragePort::new(host);
                        match doc_op.machine.pass_outcome() {
                            DocumentSyncPassOutcome::TerminallyPurged
                            | DocumentSyncPassOutcome::DeletionChecked(
                                DeletionCheckOutcome::Unsettled,
                            ) => {}
                            DocumentSyncPassOutcome::DeletionChecked(
                                DeletionCheckOutcome::Kept,
                            ) => {
                                self.enqueue_doubtful_deletions(&mut storage);
                            }
                            DocumentSyncPassOutcome::DeletionChecked(
                                DeletionCheckOutcome::Reversed,
                            ) => {
                                // A false record was taken back, and folders wait for a listing.
                                self.enqueue_durable_discovery_syncs(&mut storage);
                            }
                            DocumentSyncPassOutcome::Synced => {
                                let app_kind = doc_op.machine.app_kind().to_owned();
                                record_completed_content_download(
                                    &mut self.download_history,
                                    &mut storage,
                                    &app_kind,
                                    &doc_op.local_id,
                                    doc_op.was_queued_for_download,
                                    doc_op.machine.pulled_multiple_pages(),
                                );
                                if app_kind != CONTAINER_METADATA_APP_KIND {
                                    self.enqueue_unhydrated_attachments_for_doc(
                                        &mut storage,
                                        &app_kind,
                                        &doc_op.local_id,
                                        &doc_op.document_id,
                                    );
                                }
                            }
                        }
                    }
                    LiveSyncOp::Attachment(ref mut att_op) => {
                        let downloads = att_op.machine.take_completed_downloads();
                        if !downloads.is_empty() {
                            let mut storage = HostStoragePort::new(host);
                            record_completed_attachment_downloads(
                                &mut self.download_history,
                                &mut storage,
                                &att_op.local_id,
                                &att_op.document_id,
                                downloads,
                            );
                        }
                    }
                }
                LaneStartOutcome::Settled
            }
            Err(err) => {
                if matches!(err, SyncError::Keying(_)) {
                    self.record_live_lane_keying_incident(host, &op, now_ms, &err);
                }
                push_refusal_effect(&err, effects);
                self.fail_live_lane(op.admitted_key(), op.admitted_token(), now_ms, &err);
                LaneStartOutcome::Settled
            }
        };
        if let Some((container_id, document_id)) = read_name {
            self.on_container_name_synced(host, &container_id, &document_id, now_ms);
        }
        outcome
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

    fn record_live_lane_keying_incident<H: EngineHostCallbacks>(
        &self,
        host: &H,
        op: &LiveSyncOp,
        now_ms: u64,
        err: &SyncError,
    ) {
        let mut storage = HostStoragePort::new(host);
        let api_origin = self.engine.config().api_origin.clone();
        let now_iso = format_epoch_ms_iso(now_ms);
        let (operation, obj_kind, obj_id) = match op {
            LiveSyncOp::Document(doc_op)
                if doc_op.machine.app_kind() == CONTAINER_METADATA_APP_KIND =>
            {
                (
                    "container.destination.verify",
                    "container",
                    Some(doc_op.local_id.as_str()),
                )
            }
            LiveSyncOp::Document(doc_op) => (
                "document.sync",
                "document",
                Some(doc_op.document_id.as_str()),
            ),
            LiveSyncOp::Attachment(att_op) => (
                "hydrate_attachment",
                "blob",
                Some(att_op.document_id.as_str()),
            ),
        };
        tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident(
            &mut storage,
            Some(&api_origin),
            operation,
            obj_kind,
            obj_id,
            None,
            err,
            &now_iso,
        );
    }
}
