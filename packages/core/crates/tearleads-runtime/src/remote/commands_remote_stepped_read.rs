//! Reads of `remoteContainerMutation` that go step by step on
//! [`crate::sync::sync_runtime::WasmSyncRuntime`]: the check of a note's signed history, and who can
//! open a folder.
//!
//! Each answer takes a read one step further and nothing is replayed, so a read may run
//! beside background sync.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::json_obj;
use tearleads_engine::provenance::ExportProvenanceBundleStepMachine;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::current_folder::document_access::ReadDocumentAccessStepMachine;
use tearleads_engine::sync::current_folder::folder_access::ReadFolderAccessStepMachine;
use tearleads_engine::sync::http::DEFAULT_MAX_PREPARATION_ATTEMPTS;
use tearleads_engine::sync::http_preparation::is_preparation_pending;
use tearleads_engine::sync::step_doc_verify::VerifyDocumentHistoryStepMachine;
use tearleads_engine::sync::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};

use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::remote::commands_remote::RemoteTapeRawOutput;
use crate::remote::remote_operations::ContainerOperation;
use crate::remote::remote_tape::{
    RemoteWorkflowOpState, encode_diverged_result, encode_remote_workflow_result,
    encode_sync_error_payload,
};
use crate::sync::sync_effects::PendingHttpOp;
use crate::sync::sync_runtime::WasmSyncRuntime;

const KIND: &str = "remoteContainerMutation";

/// What is read, and how far the read has come.
pub(crate) enum SteppedRead {
    /// Verifies signed history and backfills verified attribution when matched.
    DocumentHistory(Box<VerifyDocumentHistoryStepMachine>),
    /// Exports and self-verifies a strict-witnessed `.tlproof` v1 provenance bundle.
    DocumentProvenance(Box<ExportProvenanceBundleStepMachine>),
    FolderAccess(Box<ReadFolderAccessStepMachine>),
    DocumentAccess(Box<ReadDocumentAccessStepMachine>),
}

impl SteppedRead {
    pub(crate) const fn operation(&self) -> ContainerOperation {
        match self {
            Self::DocumentHistory(_) => ContainerOperation::VerifyDocumentHistory,
            Self::DocumentProvenance(_) => ContainerOperation::ExportDocumentProvenance,
            Self::FolderAccess(_) => ContainerOperation::ReadFolderAccess,
            Self::DocumentAccess(_) => ContainerOperation::ReadDocumentAccess,
        }
    }

    fn invalidate_if_verified_history(&self, payload: &Value, effects: &mut Vec<HostEffect>) {
        if matches!(self, Self::DocumentHistory(_))
            && payload.get("status").and_then(Value::as_str) == Some("verified")
        {
            effects.push(HostEffect::InvalidateSlices {
                slice_keys: vec!["document-session".to_owned(), "document-history".to_owned()],
            });
        }
    }

    fn finished(&self, workflow_id: u64, ok: bool, payload: Value) -> Value {
        let operation = self.operation().wire_name();
        encode_remote_workflow_result(KIND, operation, Some(workflow_id), ok, payload)
    }

    fn refused(&self, workflow_id: u64, err: &SyncError) -> Value {
        self.finished(workflow_id, false, encode_sync_error_payload(err, false))
    }
}

/// A read whose request is in flight.
pub(crate) struct SteppedReadOpState {
    pub(crate) workflow_id: u64,
    pub(crate) request_id: u64,
    pub(crate) read: SteppedRead,
    session_user_id: Option<String>,
    /// The request, and how often it went out.
    asked: HttpRequest,
    attempts: u32,
}

impl WasmSyncRuntime {
    pub(crate) fn start_stepped_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut read: SteppedRead,
    ) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
        self.ensure_read_session(host)?;
        if let Some(paused) = self
            .paused_folder(host, &read)
            .map_err(crate::cmd_errors::sync_err)?
        {
            return Err(("org_sync_paused", paused));
        }
        if self.executor.is_none() {
            let operation = read.operation().wire_name();
            return Err((
                "sync_error",
                format!("{operation} requires installed sync credentials"),
            ));
        }
        let workflow_id = self.driver.alloc_request_id();
        let now_ms = host.now_ms();
        let mut effects = Vec::new();
        let request = match self.step_read(host, now_ms, &mut read, None) {
            Ok(SyncStepProgress::NeedHttp(request)) => request,
            Ok(SyncStepProgress::Done(payload)) => {
                read.invalidate_if_verified_history(&payload, &mut effects);
                self.settle_refuted_role_followups(host, now_ms, &mut effects);
                return Ok((effects, Some(read.finished(workflow_id, true, payload))));
            }
            Err(err) => {
                self.settle_refuted_role_followups(host, now_ms, &mut effects);
                return Ok((effects, Some(read.refused(workflow_id, &err))));
            }
        };
        let op = RemoteWorkflowOpState::SteppedRead(Box::new(SteppedReadOpState {
            workflow_id,
            request_id: workflow_id,
            read,
            session_user_id: self.session_user_id(),
            asked: request.clone(),
            attempts: 1,
        }));
        self.start_foreground_http(
            host,
            PendingHttpOp::RemoteWorkflow(Box::new(op)),
            request,
            now_ms,
            &mut effects,
        )?;
        Ok((effects, None))
    }

    pub(crate) fn deliver_stepped_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut st: SteppedReadOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let workflow_id = st.workflow_id;
        if self.session_user_id() != st.session_user_id {
            return Some(encode_diverged_result(
                KIND,
                st.read.operation().wire_name(),
                Some(workflow_id),
                "read aborted because active session user changed mid-flight",
                false,
            ));
        }
        match self.paused_folder(host, &st.read) {
            Ok(None) => {}
            Ok(Some(paused)) => {
                let refusal = json_obj! { "error": paused, "errorCode": "org_sync_paused" };
                return Some(st.read.finished(workflow_id, false, refusal));
            }
            Err(err) => return Some(st.read.refused(workflow_id, &err)),
        }
        let now_ms = host.now_ms();
        let is_pending = response.as_ref().is_ok_and(is_preparation_pending);
        let next = if is_pending && st.attempts < DEFAULT_MAX_PREPARATION_ATTEMPTS {
            st.attempts += 1;
            self.ask_again(now_ms, st.asked.clone())
        } else {
            st.attempts = 1;
            self.step_read(host, now_ms, &mut st.read, Some(response))
        };
        match next {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                st.request_id = self.driver.alloc_request_id();
                st.asked = request.clone();
                let op = RemoteWorkflowOpState::SteppedRead(Box::new(st));
                self.schedule_remote_http(host, op, request, effects);
                None
            }
            Ok(SyncStepProgress::Done(payload)) => {
                st.read.invalidate_if_verified_history(&payload, effects);
                self.settle_refuted_role_followups(host, now_ms, effects);
                Some(st.read.finished(workflow_id, true, payload))
            }
            Err(err) => {
                self.settle_refuted_role_followups(host, now_ms, effects);
                Some(st.read.refused(workflow_id, &err))
            }
        }
    }

    /// Why a folder or document is not read: the sync of its organization is paused.
    fn paused_folder<H: EngineHostCallbacks>(
        &self,
        host: &H,
        read: &SteppedRead,
    ) -> Result<Option<String>, SyncError> {
        let mut storage = HostStoragePort::new(host);
        match read {
            SteppedRead::DocumentHistory(_) | SteppedRead::DocumentProvenance(_) => Ok(None),
            SteppedRead::FolderAccess(folder) => {
                let id = folder.container_id();
                let is_paused = self.engine.is_container_org_blocked(&mut storage, id)?;
                Ok(is_paused.then(|| format!("sync is paused for container '{id}'")))
            }
            SteppedRead::DocumentAccess(doc) => {
                let id = doc.document_id();
                let is_paused = self
                    .engine
                    .is_document_keys_org_blocked(&mut storage, id, id)?;
                Ok(is_paused.then(|| format!("sync is paused for document '{id}'")))
            }
        }
    }

    /// Repeats a request that the server was not ready to answer, in the session as it is now.
    fn ask_again(
        &self,
        now_ms: u64,
        mut request: HttpRequest,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        let (_, token) = self.resolve_step_origin_and_token(now_ms)?;
        let token = token.map(|token| format!("Bearer {token}"));
        let mut headers = request.headers.iter_mut();
        if let Some(header) = headers.find(|header| header.name == "Authorization")
            && let Some(token) = token
        {
            header.value = token;
        }
        Ok(SyncStepProgress::NeedHttp(request))
    }

    fn step_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        read: &mut SteppedRead,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        let (api_origin, bearer_token) = self.resolve_step_origin_and_token(now_ms)?;
        let now_iso = format_epoch_ms_iso(now_ms);
        let Some(ref mut exec) = self.executor else {
            return Err(SyncError::Protocol(
                "sync credentials cleared while the read was in flight".to_owned(),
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
            editing_sessions: None,
            env: StepHttpEnv {
                api_origin: &api_origin,
                bearer_token: bearer_token.as_deref(),
                now_ms,
                now_iso: &now_iso,
            },
        };
        match read {
            SteppedRead::DocumentHistory(machine) => machine.step(&mut deps, incoming),
            SteppedRead::DocumentProvenance(machine) => machine.step(&mut deps, incoming),
            SteppedRead::FolderAccess(machine) => machine.step(&mut deps, incoming),
            SteppedRead::DocumentAccess(machine) => machine.step(&mut deps, incoming),
        }
    }
}
