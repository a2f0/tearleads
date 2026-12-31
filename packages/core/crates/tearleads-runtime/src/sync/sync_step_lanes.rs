//! Live step-driven `DocumentSync` and `AttachmentSync` lane runners for
//! [`WasmSyncRuntime`], executing `tearleads-engine`'s resumable
//! [`DocumentSyncStepMachine`] and [`AttachmentSyncStepMachine`] directly across
//! worker `fetch()` turns with zero HTTP replay.

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::documents::get_document;
use tearleads_engine::blobs::{BlobStorePort, PureRustBulkCrypto};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::coordinator::AdmittedLane;
use tearleads_engine::sync::false_deletions::DeletionCheckOutcome;
use tearleads_engine::sync::step_attach::{AttachmentSyncStepMachine, MAX_HYDRATE_BLOB_BYTES};
use tearleads_engine::sync::step_doc::DocumentSyncStepMachine;
use tearleads_engine::sync::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};
use tearleads_engine::sync::step_projection_checkpoints::keying_incident_code;
use tearleads_engine::sync::{DocumentSyncPassOutcome, SyncError};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::session_state::SyncHostDeps;
use crate::sync::recovery::sync_requeue::HeldWrites;
use crate::sync::sync_download_history::{
    is_content_queued_for_download, record_completed_attachment_downloads,
    record_completed_content_download,
};
use crate::sync::sync_effects::{
    AttachmentSyncOpState, DocumentSyncOpState, MAX_SYNC_HTTP_BLOB_BODY_BYTES, PendingHttpOp,
    StepHttpPort,
};
use crate::sync::sync_lanes::LaneStartOutcome;
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;
use crate::sync::sync_step_setup::LaneAdmitCtx;

pub(crate) struct LiveDocSyncTarget<'a> {
    pub(crate) app_kind: String,
    pub(crate) local_id: &'a str,
    pub(crate) document_id: &'a str,
    pub(crate) doubtful_orgs: Option<Vec<String>>,
}

pub(crate) fn live_sync_invalidation_effect() -> HostEffect {
    let keys = [
        "explorer",
        "favorites",
        "document-session",
        "document-history",
        "calendar",
        "contacts",
        "sync-queues",
    ];
    HostEffect::InvalidateSlices {
        slice_keys: keys.into_iter().map(str::to_owned).collect(),
    }
}

/// Tells the page about a refusal: a refused root folder was shown until now, and
/// System Monitor lists the incident.
pub(crate) fn push_refusal_effect(err: &SyncError, effects: &mut Vec<HostEffect>) {
    if keying_incident_code(err).is_some() || err.is_transparency_violation() {
        effects.push(HostEffect::InvalidateSlices {
            slice_keys: crate::slice_dirty::CONTAINER_SLICES
                .into_iter()
                .map(str::to_owned)
                .collect(),
        });
    }
}

pub(crate) enum LiveSyncOp {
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

    fn admitted(&self) -> (&str, u64) {
        match self {
            Self::Document(op) => (&op.admitted_key, op.admitted_token),
            Self::Attachment(op) => (&op.admitted_key, op.admitted_token),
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
    pub(crate) fn start_live_document_sync<H: EngineHostCallbacks>(
        &mut self,
        ctx: &mut LaneAdmitCtx<'_, '_, H>,
        admitted: &AdmittedLane,
        target: LiveDocSyncTarget<'_>,
    ) -> LaneStartOutcome {
        let LiveDocSyncTarget {
            app_kind,
            local_id,
            document_id,
            doubtful_orgs,
        } = target;
        let prefetches = if doubtful_orgs.is_some() {
            crate::sync::sync_step_setup::DocSyncPrefetches::default()
        } else {
            self.select_doc_sync_prefetches(ctx.host, ctx.now_ms, &app_kind, local_id, document_id)
        };
        let (extra_pull_targets, extra_prefetch_meta, extra_prefetch_ids) = (
            prefetches.pull_targets,
            prefetches.meta_containers,
            prefetches.doc_ids,
        );
        let (was_queued_for_download, was_refused) = {
            let mut storage = HostStoragePort::new(ctx.host);
            match get_document(&mut storage, &app_kind, local_id)
                .ok()
                .flatten()
            {
                Some(rec) => (
                    is_content_queued_for_download(&rec),
                    rec.sync_failure.is_write_access_denied(),
                ),
                None => (app_kind == CONTAINER_METADATA_APP_KIND, false),
            }
        };
        let mut machine = DocumentSyncStepMachine::new(app_kind, local_id, document_id)
            .with_prefetch_doc_ids(extra_prefetch_ids)
            .with_prefetch_meta_containers(extra_prefetch_meta)
            .with_prefetch_pull_targets(extra_pull_targets);
        if let Some(orgs) = doubtful_orgs {
            machine = machine.with_doubtful_deletion_orgs(orgs);
        }
        let op = LiveSyncOp::Document(DocumentSyncOpState {
            request_id: 0,
            admitted_key: admitted.key.clone(),
            admitted_token: admitted.token,
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
            was_queued_for_download,
            was_refused,
            machine,
            cancelled: false,
        });
        self.advance_live_sync(ctx.host, ctx.sync_deps, ctx.now_ms, op, None, ctx.effects)
    }

    pub(crate) fn finish_live_document_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        op: DocumentSyncOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let _ = self.advance_live_sync(
            host,
            sync_deps,
            host.now_ms(),
            LiveSyncOp::Document(op),
            Some(response),
            effects,
        );
    }

    pub(crate) fn start_live_attachment_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        admitted: &AdmittedLane,
        local_id: &str,
        document_id: &str,
        effects: &mut Vec<HostEffect>,
    ) -> LaneStartOutcome {
        let now_ms = host.now_ms();
        let max_unranged = u64::try_from(MAX_SYNC_HTTP_BLOB_BODY_BYTES).unwrap_or(u64::MAX);
        let check_repair = self.engine.take_attachment_repair_check(document_id);
        let op = LiveSyncOp::Attachment(AttachmentSyncOpState {
            request_id: 0,
            admitted_key: admitted.key.clone(),
            admitted_token: admitted.token,
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
            machine: AttachmentSyncStepMachine::new(local_id, document_id)
                .with_check_repair(check_repair)
                .with_max_download_bytes(MAX_HYDRATE_BLOB_BYTES)
                .with_max_unranged_download_bytes(max_unranged),
            cancelled: false,
        });
        self.advance_live_sync(host, sync_deps, now_ms, op, None, effects)
    }

    pub(crate) fn finish_live_attachment_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        op: AttachmentSyncOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let _ = self.advance_live_sync(
            host,
            sync_deps,
            host.now_ms(),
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
        Ok((
            client.api_origin().to_owned(),
            client.session().map(|s| s.token.clone()),
        ))
    }

    fn advance_live_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        now_ms: u64,
        mut op: LiveSyncOp,
        incoming: Option<Result<HttpResponse, PortError>>,
        effects: &mut Vec<HostEffect>,
    ) -> LaneStartOutcome {
        if op.cancelled() {
            let (key, token) = op.admitted();
            self.engine.settle_lane(key, token);
            return LaneStartOutcome::Settled;
        }
        if incoming.is_none() {
            self.follow_announcements();
        }
        let step_res = self.step_live_machine(host, sync_deps, now_ms, &mut op, incoming);
        let read_name = match op {
            LiveSyncOp::Document(ref doc_op)
                if doc_op.machine.app_kind() == CONTAINER_METADATA_APP_KIND
                    && !matches!(step_res, Ok(SyncStepProgress::NeedHttp(_)))
                    && !matches!(
                        doc_op.machine.pass_outcome(),
                        DocumentSyncPassOutcome::DeletionChecked(DeletionCheckOutcome::Reversed)
                    ) =>
            {
                Some((doc_op.local_id.clone(), doc_op.document_id.clone()))
            }
            _ => None,
        };
        let sync_succeeded = matches!(step_res, Ok(SyncStepProgress::Done(())));
        let outcome = match step_res {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                let request_id = self.driver.alloc_request_id();
                self.driver.transition(
                    DriverEvent::StartHttp(op.into_pending_http(request_id)),
                    effects,
                );
                self.emit_send_http(host, request_id, request, effects);
                LaneStartOutcome::PendingHttp
            }
            Ok(SyncStepProgress::Done(())) => {
                effects.push(live_sync_invalidation_effect());
                let (key, token) = op.admitted();
                self.engine.settle_lane(key, token);
                match op {
                    LiveSyncOp::Document(ref mut doc_op) => {
                        self.finish_completed_document_sync(host, doc_op, effects);
                    }
                    LiveSyncOp::Attachment(ref mut att_op) => {
                        self.rearm_attachment_repair_if_needed(att_op);
                        self.note_held_writes(HeldWrites::of_attachments(att_op));
                        let _ = self.record_live_attachment_downloads(host, att_op);
                    }
                }
                LaneStartOutcome::Settled
            }
            Err(err) => {
                self.record_failed_live_sync_side_effects(host, &mut op, effects);
                self.record_live_lane_keying_incident(host, &op, now_ms, &err);
                push_refusal_effect(&err, effects);
                let (key, token) = op.admitted();
                self.fail_shown_lane(key, token, now_ms, &err, effects);
                LaneStartOutcome::Settled
            }
        };
        if let Some((container_id, document_id)) = read_name
            && self.on_container_name_synced(
                host,
                &container_id,
                &document_id,
                sync_succeeded,
                now_ms,
            )
        {
            effects.push(live_sync_invalidation_effect());
        }
        if !matches!(outcome, LaneStartOutcome::PendingHttp) {
            self.settle_refuted_role_followups(host, now_ms, effects);
        }
        outcome
    }

    pub(crate) fn record_live_attachment_downloads<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        att_op: &mut AttachmentSyncOpState,
    ) -> bool {
        let downloads = att_op.machine.take_completed_downloads();
        if downloads.is_empty() {
            return false;
        }
        let mut storage = HostStoragePort::new(host);
        record_completed_attachment_downloads(
            &mut self.download_history,
            &mut storage,
            &att_op.local_id,
            &att_op.document_id,
            downloads,
        );
        true
    }

    fn finish_completed_document_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        doc_op: &mut DocumentSyncOpState,
        effects: &mut Vec<HostEffect>,
    ) {
        self.note_held_writes(HeldWrites::of_document(doc_op));
        let mut storage = HostStoragePort::new(host);
        if doc_op.machine.recorded_content_key_rewind()
            && !matches!(
                doc_op.machine.pass_outcome(),
                DocumentSyncPassOutcome::DeletionChecked(_)
            )
        {
            effects.push(HostEffect::InvalidateSlices {
                slice_keys: vec!["system-monitor".to_owned()],
            });
        }
        match doc_op.machine.pass_outcome() {
            DocumentSyncPassOutcome::TerminallyPurged => {}
            DocumentSyncPassOutcome::DeletionChecked(outcome) => {
                effects.push(HostEffect::InvalidateSlices {
                    slice_keys: vec!["system-monitor".to_owned()],
                });
                self.finish_deletion_check(&mut storage, doc_op, outcome);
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
                    if !doc_op.machine.is_held() {
                        self.enqueue_pending_attachments_for_doc(
                            &mut storage,
                            &app_kind,
                            &doc_op.local_id,
                            &doc_op.document_id,
                        );
                    }
                    if doc_op.was_refused {
                        // Its own files may be sent again too.
                        let _ = self.engine.wake_recovered_attachments(
                            &mut storage,
                            &app_kind,
                            &doc_op.local_id,
                            &doc_op.document_id,
                        );
                    }
                }
            }
        }
    }

    fn step_live_machine<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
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
        let mut enc_store = if matches!(op, LiveSyncOp::Attachment(_)) {
            let Some(enc) = sync_deps.blob_encryption else {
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
            editing_sessions: Some(sync_deps.editing_sessions),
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
        use tearleads_engine::sync::step_projection_checkpoints::{
            KeyingIncidentSubject, record_keying_security_incident,
        };
        let (mut storage, now_iso) = (HostStoragePort::new(host), format_epoch_ms_iso(now_ms));
        let (op_name, kind, id) = match op {
            LiveSyncOp::Document(d) if d.machine.app_kind() == CONTAINER_METADATA_APP_KIND => (
                "container.destination.verify",
                "container",
                d.local_id.as_str(),
            ),
            LiveSyncOp::Document(d) => ("document.sync", "document", d.document_id.as_str()),
            LiveSyncOp::Attachment(a) => ("hydrate_attachment", "blob", a.document_id.as_str()),
        };
        let origin = self.engine.config().api_origin.clone();
        let subject = KeyingIncidentSubject {
            trust_domain: Some(&origin),
            operation: op_name,
            object_kind: kind,
            object_id: Some(id),
            organization_id: None,
        };
        record_keying_security_incident(&mut storage, &subject, err, &now_iso);
    }
}
