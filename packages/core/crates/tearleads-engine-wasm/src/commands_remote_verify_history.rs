//! Step-driven remote `verifyDocumentHistory` handler wired onto
//! [`crate::sync_runtime::WasmSyncRuntime`] via
//! [`crate::remote_tape::RemoteWorkflowOpState::VerifyDocumentHistory`].

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_engine::blobs::PureRustBulkCrypto;
#[cfg(test)]
use tearleads_engine::editing::DOCUMENTS_APP_KIND;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::step_doc_verify::VerifyDocumentHistoryStepMachine;
use tearleads_engine::sync::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};

#[cfg(test)]
use crate::commands::{opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::remote_tape::{
    RemoteWorkflowOpState, encode_diverged_result, encode_remote_workflow_result,
    encode_sync_error_payload,
};
use crate::sync_effects::PendingHttpOp;
use crate::sync_runtime::WasmSyncRuntime;

/// Per-page state for step-driven `verifyDocumentHistory` (zero SQLite mutation).
#[derive(Debug)]
pub(crate) struct VerifyDocumentHistoryOpState {
    pub(crate) workflow_id: u64,
    pub(crate) request_id: u64,
    pub(crate) session_user_id: Option<String>,
    pub(crate) machine: VerifyDocumentHistoryStepMachine,
}

impl WasmSyncRuntime {
    pub(crate) fn start_verify_document_history_core<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        local_id: String,
        document_id: String,
        app_kind: String,
    ) -> Result<crate::commands_remote::RemoteTapeRawOutput, (&'static str, String)> {
        self.ensure_remote_session(true)?;
        if self.executor.is_none() {
            return Err(crate::cmd_errors::err_msg(
                "sync_error",
                "verifyDocumentHistory requires installed sync credentials",
            ));
        }
        let workflow_id = self.driver.alloc_request_id();
        let session_user_id = self.engine.session().map(|s| s.user_id.clone());
        let mut st = VerifyDocumentHistoryOpState {
            workflow_id,
            request_id: workflow_id,
            session_user_id,
            machine: VerifyDocumentHistoryStepMachine::new(app_kind, local_id, document_id),
        };
        let now_ms = host.now_ms();
        match self.step_verify_history(host, now_ms, &mut st.machine, None) {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                let mut effects = Vec::new();
                self.start_foreground_http(
                    PendingHttpOp::RemoteWorkflow(Box::new(
                        RemoteWorkflowOpState::VerifyDocumentHistory(Box::new(st)),
                    )),
                    request,
                    now_ms,
                    &mut effects,
                )?;
                Ok((effects, None))
            }
            Ok(SyncStepProgress::Done(payload)) => {
                let wf = encode_remote_workflow_result(
                    "remoteContainerMutation",
                    "verifyDocumentHistory",
                    Some(workflow_id),
                    true,
                    payload,
                );
                Ok((Vec::new(), Some(wf)))
            }
            Err(err) => {
                let wf = encode_remote_workflow_result(
                    "remoteContainerMutation",
                    "verifyDocumentHistory",
                    Some(workflow_id),
                    false,
                    encode_sync_error_payload(&err, false),
                );
                Ok((Vec::new(), Some(wf)))
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn start_verify_document_history<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        params: &Value,
    ) -> Result<crate::commands_remote::RemoteTapeRawOutput, (&'static str, String)> {
        let local_id = req_str(params, "localId")?.to_owned();
        let document_id = req_str(params, "documentId")?.to_owned();
        let app_kind = opt_str(params, "appKind")?
            .unwrap_or(DOCUMENTS_APP_KIND)
            .to_owned();
        self.start_verify_document_history_core(host, local_id, document_id, app_kind)
    }

    pub(crate) fn deliver_verify_document_history<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut st: VerifyDocumentHistoryOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        if self.engine.session().map(|s| s.user_id.as_str()) != st.session_user_id.as_deref() {
            return Some(encode_diverged_result(
                "remoteContainerMutation",
                "verifyDocumentHistory",
                Some(st.workflow_id),
                "history verification aborted because active session user changed mid-flight",
                false,
            ));
        }
        let now_ms = host.now_ms();
        match self.step_verify_history(host, now_ms, &mut st.machine, Some(response)) {
            Ok(SyncStepProgress::NeedHttp(next_request)) => {
                st.request_id = self.driver.alloc_request_id();
                self.schedule_remote_http(
                    RemoteWorkflowOpState::VerifyDocumentHistory(Box::new(st)),
                    next_request,
                    effects,
                );
                None
            }
            Ok(SyncStepProgress::Done(payload)) => Some(encode_remote_workflow_result(
                "remoteContainerMutation",
                "verifyDocumentHistory",
                Some(st.workflow_id),
                true,
                payload,
            )),
            Err(err) => Some(encode_remote_workflow_result(
                "remoteContainerMutation",
                "verifyDocumentHistory",
                Some(st.workflow_id),
                false,
                encode_sync_error_payload(&err, false),
            )),
        }
    }

    fn step_verify_history<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        machine: &mut VerifyDocumentHistoryStepMachine,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        let (api_origin, bearer_token) = self.resolve_step_origin_and_token(now_ms)?;
        let now_iso = format_epoch_ms_iso(now_ms);
        let Some(ref mut exec) = self.executor else {
            return Err(SyncError::Protocol(
                "sync credentials cleared while history verification was in flight".to_owned(),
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
        machine.step(&mut deps, incoming)
    }
}
