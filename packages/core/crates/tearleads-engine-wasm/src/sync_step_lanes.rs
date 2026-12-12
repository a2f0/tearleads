//! Live step-driven `DocumentSync` and `AttachmentSync` lane runners for
//! [`WasmSyncRuntime`], executing `tearleads-engine`'s resumable
//! [`DocumentSyncStepMachine`] and [`AttachmentSyncStepMachine`] directly across
//! worker `fetch()` turns with zero HTTP replay.

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_engine::blobs::{BlobStorePort, PureRustBulkCrypto};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::AdmittedLane;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::step_attach::AttachmentSyncStepMachine;
use tearleads_engine::sync::step_doc::DocumentSyncStepMachine;
use tearleads_engine::sync::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort, format_epoch_ms_iso,
};
use crate::session_state::InstalledBlobEncryption;
use crate::sync_effects::{
    AttachmentSyncOpState, DocumentSyncOpState, PendingHttpOp, StepHttpPort,
};
use crate::sync_lanes::LaneStartOutcome;
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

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

impl WasmSyncRuntime {
    pub(crate) fn install_credentials(&mut self, executor: DefaultSyncLaneExecutor) {
        self.executor = Some(executor);
        for (local_id, document_id) in std::mem::take(&mut self.pending_document_syncs) {
            self.engine.request_document_sync(local_id, document_id);
        }
        for (local_id, document_id) in std::mem::take(&mut self.pending_attachment_syncs) {
            self.engine.request_attachment_sync(local_id, document_id);
        }
    }

    pub(crate) fn start_live_document_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        admitted: &AdmittedLane,
        local_id: &str,
        document_id: &str,
        effects: &mut Vec<HostEffect>,
    ) -> LaneStartOutcome {
        let app_kind = self.engine.config().app_kind.clone();
        let op = DocumentSyncOpState {
            request_id: 0,
            admitted_key: admitted.key.clone(),
            admitted_token: admitted.token,
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
            machine: DocumentSyncStepMachine::new(app_kind, local_id, document_id),
            cancelled: false,
        };
        self.advance_live_document_sync(host, now_ms, op, None, effects)
    }

    pub(crate) fn finish_live_document_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: DocumentSyncOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let now_ms = host.now_ms();
        let _ = self.advance_live_document_sync(host, now_ms, op, Some(response), effects);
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
        let op = AttachmentSyncOpState {
            request_id: 0,
            admitted_key: admitted.key.clone(),
            admitted_token: admitted.token,
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
            machine: AttachmentSyncStepMachine::new(local_id, document_id),
            cancelled: false,
        };
        self.advance_live_attachment_sync(host, blob_encryption, now_ms, op, None, effects)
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
        let _ = self.advance_live_attachment_sync(
            host,
            blob_encryption,
            now_ms,
            op,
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

    fn advance_live_document_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        mut op: DocumentSyncOpState,
        incoming: Option<Result<HttpResponse, PortError>>,
        effects: &mut Vec<HostEffect>,
    ) -> LaneStartOutcome {
        if op.cancelled {
            self.engine
                .scheduler_mut()
                .settle_success(&op.admitted_key, op.admitted_token);
            return LaneStartOutcome::Settled;
        }
        let step_res = self.step_document_machine(host, now_ms, &mut op.machine, incoming);
        match step_res {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                let request_id = self.driver.alloc_request_id();
                op.request_id = request_id;
                self.driver.transition(
                    DriverEvent::StartHttp(PendingHttpOp::DocumentSync(Box::new(op))),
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
                    .settle_success(&op.admitted_key, op.admitted_token);
                self.engine.record_lane_refusal(&op.admitted_key, None);
                LaneStartOutcome::Settled
            }
            Err(err) => {
                self.fail_live_lane(&op.admitted_key, op.admitted_token, now_ms, &err);
                LaneStartOutcome::Settled
            }
        }
    }

    fn advance_live_attachment_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        now_ms: u64,
        mut op: AttachmentSyncOpState,
        incoming: Option<Result<HttpResponse, PortError>>,
        effects: &mut Vec<HostEffect>,
    ) -> LaneStartOutcome {
        if op.cancelled {
            self.engine
                .scheduler_mut()
                .settle_success(&op.admitted_key, op.admitted_token);
            return LaneStartOutcome::Settled;
        }
        let step_res =
            self.step_attachment_machine(host, blob_encryption, now_ms, &mut op.machine, incoming);
        match step_res {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                let request_id = self.driver.alloc_request_id();
                op.request_id = request_id;
                self.driver.transition(
                    DriverEvent::StartHttp(PendingHttpOp::AttachmentSync(Box::new(op))),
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
                    .settle_success(&op.admitted_key, op.admitted_token);
                self.engine.record_lane_refusal(&op.admitted_key, None);
                LaneStartOutcome::Settled
            }
            Err(err) => {
                self.fail_live_lane(&op.admitted_key, op.admitted_token, now_ms, &err);
                LaneStartOutcome::Settled
            }
        }
    }

    fn step_document_machine<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        machine: &mut DocumentSyncStepMachine,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        let (api_origin, bearer_token) = self.resolve_step_origin_and_token(now_ms)?;
        let now_iso = format_epoch_ms_iso(now_ms);
        let Some(ref mut exec) = self.executor else {
            return Err(SyncError::Protocol(
                "sync credentials cleared while document sync was in flight".to_owned(),
            ));
        };
        let held_citations = self.engine.held_citations_mut();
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
            held_citations,
            env: StepHttpEnv {
                api_origin: &api_origin,
                bearer_token: bearer_token.as_deref(),
                now_ms,
                now_iso: &now_iso,
            },
        };
        machine.step(&mut deps, incoming)
    }

    fn step_attachment_machine<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        now_ms: u64,
        machine: &mut AttachmentSyncStepMachine,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        let (api_origin, bearer_token) = self.resolve_step_origin_and_token(now_ms)?;
        let now_iso = format_epoch_ms_iso(now_ms);
        let Some(ref mut exec) = self.executor else {
            return Err(SyncError::Protocol(
                "sync credentials cleared while attachment sync was in flight".to_owned(),
            ));
        };
        let held_citations = self.engine.held_citations_mut();
        let mut storage = HostStoragePort::new(host);
        let mut rng = HostRng::new(host);
        let mut enc_store = match blob_encryption {
            Some(enc) => Some(
                enc.open_store(host)
                    .map_err(|(_, msg)| SyncError::Crypto(msg))?,
            ),
            None => None,
        };
        let mut raw_store = HostBlobStore::new(host);
        let blob_store: &mut dyn BlobStorePort = match enc_store.as_mut() {
            Some(store) => store,
            None => &mut raw_store,
        };
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<HostStoragePort<'_, H>, PureRustBulkCrypto, HostRng<'_, H>>,
        > {
            exec,
            storage: &mut storage,
            blob_store: Some(blob_store),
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
        machine.step(&mut deps, incoming)
    }
}
