//! Step-driven remote `recoverDetachedAttachments` handler wired onto
//! [`crate::sync::sync_runtime::WasmSyncRuntime`] via
//! [`crate::remote::remote_tape::RemoteWorkflowOpState::RecoverDetachedAttachments`].

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_engine::blobs::{BlobStorePort, PureRustBulkCrypto};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::step_attach::MAX_HYDRATE_BLOB_BYTES;
use tearleads_engine::sync::step_attach_recover::{
    RecoverDetachedAttachmentsResult, RecoverDetachedAttachmentsStepMachine, RecoverDetachedSource,
    RecoverDetachedTargetSlot,
};
use tearleads_engine::sync::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};

#[cfg(test)]
use crate::commands::{opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::remote::remote_operations::ContainerOperation;
use crate::remote::remote_tape::{
    RemoteWorkflowOpState, encode_diverged_result, encode_remote_workflow_result,
    encode_sync_error_payload, push_invalidation_effect,
};
use crate::session_state::InstalledBlobEncryption;
use crate::sync::sync_effects::MAX_SYNC_HTTP_BLOB_BODY_BYTES;
use crate::sync::sync_runtime::WasmSyncRuntime;

pub(crate) const MAX_RECOVER_TARGETS_PER_CALL: usize = 256;
const RECOVER_INVALIDATION_SLICES: [&str; 4] = [
    "explorer",
    "document-session",
    "sync-queues",
    "system-monitor",
];

/// Per-step state for `remoteContainerMutation` (`operation: "recoverDetachedAttachments"`).
#[derive(Debug)]
pub(crate) struct RecoverDetachedAttachmentsOpState {
    pub(crate) workflow_id: u64,
    pub(crate) request_id: u64,
    pub(crate) session_user_id: Option<String>,
    pub(crate) local_id: String,
    pub(crate) document_id: String,
    pub(crate) machine: RecoverDetachedAttachmentsStepMachine,
}

#[cfg(test)]
fn parse_recover_targets(
    params: &Value,
) -> Result<Vec<RecoverDetachedTargetSlot>, (&'static str, String)> {
    let raw = params
        .get("attachments")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            crate::cmd_errors::err_msg(
                "invalid_params",
                "recoverDetachedAttachments requires an 'attachments' array",
            )
        })?;
    if raw.len() > MAX_RECOVER_TARGETS_PER_CALL {
        return Err((
            "invalid_params",
            format!(
                "recoverDetachedAttachments accepts at most {MAX_RECOVER_TARGETS_PER_CALL} attachments"
            ),
        ));
    }
    let mut targets = Vec::with_capacity(raw.len());
    for entry in raw {
        let slot_id = req_str(entry, "slotId")?.to_owned();
        let name = req_str(entry, "name")?.to_owned();
        let mime_type = opt_str(entry, "mimeType")?.map(str::to_owned);
        let byte_length = entry
            .get("byteLength")
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                crate::cmd_errors::err_msg(
                    "invalid_params",
                    "attachment target missing non-negative integer 'byteLength'",
                )
            })?;
        let content_sha256 = req_str(entry, "contentSha256")?.to_owned();
        targets.push(RecoverDetachedTargetSlot {
            slot_id,
            name,
            mime_type,
            byte_length,
            content_sha256,
        });
    }
    Ok(targets)
}

fn encode_recover_result(res: &RecoverDetachedAttachmentsResult) -> Value {
    let recovered: Vec<Value> = res
        .recovered
        .iter()
        .map(|item| {
            tearleads_engine::json_obj! {
                "slotId": &item.slot_id,
                "storageKey": &item.storage_key,
                "source": match item.source {
                    RecoverDetachedSource::Local => "local",
                    RecoverDetachedSource::Remote => "remote",
                },
                "sourceBlobId": &item.source_blob_id,
            }
        })
        .collect();
    tearleads_engine::json_obj! {
        "recovered": recovered,
        "unrecoveredSlotIds": &res.unrecovered_slot_ids,
    }
}

impl WasmSyncRuntime {
    pub(crate) fn start_recover_detached_attachments_core<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        local_id: String,
        document_id: String,
        targets: Vec<RecoverDetachedTargetSlot>,
    ) -> Result<crate::remote::commands_remote::RemoteTapeRawOutput, (&'static str, String)> {
        self.ensure_remote_session(true)?;
        if self.executor.is_none() {
            return Err(crate::cmd_errors::err_msg(
                "sync_error",
                "recoverDetachedAttachments requires installed sync credentials",
            ));
        }
        if blob_encryption.is_none() {
            return Err(crate::cmd_errors::err_msg(
                "blob_key_not_installed",
                "recoverDetachedAttachments requires an installed blob encryption key; call installBlobKey first",
            ));
        }
        // Its first step may already store files that are still on this device.
        let policy = ContainerOperation::RecoverDetachedAttachments.policy();
        self.admit_foreground(policy, None, false, host.now_ms())?;
        let workflow_id = self.driver.alloc_request_id();
        let session_user_id = self.engine.session().map(|s| s.user_id.clone());
        let max_unranged = u64::try_from(MAX_SYNC_HTTP_BLOB_BODY_BYTES).unwrap_or(u64::MAX);
        let machine = RecoverDetachedAttachmentsStepMachine::new(&local_id, &document_id, targets)
            .with_max_download_bytes(MAX_HYDRATE_BLOB_BYTES)
            .with_max_unranged_download_bytes(max_unranged);
        let mut st = RecoverDetachedAttachmentsOpState {
            workflow_id,
            request_id: workflow_id,
            session_user_id,
            local_id,
            document_id,
            machine,
        };
        let now_ms = host.now_ms();
        match self.step_recover_detached(host, blob_encryption, now_ms, &mut st.machine, None) {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                let mut effects = Vec::new();
                self.schedule_remote_http(
                    host,
                    RemoteWorkflowOpState::RecoverDetachedAttachments(Box::new(st)),
                    request,
                    &mut effects,
                );
                Ok((effects, None))
            }
            Ok(SyncStepProgress::Done(res)) => {
                let mut effects = Vec::new();
                if !res.recovered.is_empty() {
                    self.request_attachment_sync(st.local_id, st.document_id);
                    push_invalidation_effect(&mut effects, &RECOVER_INVALIDATION_SLICES);
                }
                let wf = encode_remote_workflow_result(
                    "remoteContainerMutation",
                    "recoverDetachedAttachments",
                    Some(workflow_id),
                    true,
                    encode_recover_result(&res),
                );
                Ok((effects, Some(wf)))
            }
            Err(err) => {
                let wf = encode_remote_workflow_result(
                    "remoteContainerMutation",
                    "recoverDetachedAttachments",
                    Some(workflow_id),
                    false,
                    encode_sync_error_payload(&err, false),
                );
                Ok((Vec::new(), Some(wf)))
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn start_recover_detached_attachments<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        params: &Value,
    ) -> Result<crate::remote::commands_remote::RemoteTapeRawOutput, (&'static str, String)> {
        let local_id = req_str(params, "localId")?.to_owned();
        let document_id = req_str(params, "documentId")?.to_owned();
        let targets = parse_recover_targets(params)?;
        self.start_recover_detached_attachments_core(
            host,
            blob_encryption,
            local_id,
            document_id,
            targets,
        )
    }

    pub(crate) fn deliver_recover_detached_attachments<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        mut st: RecoverDetachedAttachmentsOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        if self.engine.session().map(|s| s.user_id.as_str()) != st.session_user_id.as_deref() {
            return Some(encode_diverged_result(
                "remoteContainerMutation",
                "recoverDetachedAttachments",
                Some(st.workflow_id),
                "detached attachment recovery aborted because active session user changed mid-flight",
                false,
            ));
        }
        let now_ms = host.now_ms();
        match self.step_recover_detached(
            host,
            blob_encryption,
            now_ms,
            &mut st.machine,
            Some(response),
        ) {
            Ok(SyncStepProgress::NeedHttp(next_request)) => {
                st.request_id = self.driver.alloc_request_id();
                self.schedule_remote_http(
                    host,
                    RemoteWorkflowOpState::RecoverDetachedAttachments(Box::new(st)),
                    next_request,
                    effects,
                );
                None
            }
            Ok(SyncStepProgress::Done(res)) => {
                if !res.recovered.is_empty() {
                    self.request_attachment_sync(st.local_id, st.document_id);
                    push_invalidation_effect(effects, &RECOVER_INVALIDATION_SLICES);
                }
                Some(encode_remote_workflow_result(
                    "remoteContainerMutation",
                    "recoverDetachedAttachments",
                    Some(st.workflow_id),
                    true,
                    encode_recover_result(&res),
                ))
            }
            Err(err) => Some(encode_remote_workflow_result(
                "remoteContainerMutation",
                "recoverDetachedAttachments",
                Some(st.workflow_id),
                false,
                encode_sync_error_payload(&err, false),
            )),
        }
    }

    fn step_recover_detached<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        now_ms: u64,
        machine: &mut RecoverDetachedAttachmentsStepMachine,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<RecoverDetachedAttachmentsResult>, SyncError> {
        let (api_origin, bearer_token) = self.resolve_step_origin_and_token(now_ms)?;
        let now_iso = format_epoch_ms_iso(now_ms);
        let Some(ref mut exec) = self.executor else {
            return Err(SyncError::Protocol(
                "sync credentials cleared while detached attachment recovery was in flight"
                    .to_owned(),
            ));
        };
        let Some(enc) = blob_encryption else {
            return Err(SyncError::Crypto(
                "detached attachment recovery requires an installed blob encryption key".to_owned(),
            ));
        };
        let mut enc_store = enc
            .open_store(host)
            .map_err(|(_, msg)| SyncError::Crypto(msg))?;
        let held_citations = self.engine.held_citations_mut();
        let mut storage = HostStoragePort::new(host);
        let mut rng = HostRng::new(host);
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<HostStoragePort<'_, H>, PureRustBulkCrypto, HostRng<'_, H>>,
        > {
            exec,
            storage: &mut storage,
            blob_store: Some(&mut enc_store as &mut dyn BlobStorePort),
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
