//! Command-bus entry points and `WasmSyncRuntime` step driver for remote
//! workflows (`remoteContainerMutation`, `remoteAuthWorkflow`,
//! `remoteOrgWorkflow`, `remoteRootAdmin`).

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::sync::workflow_policy::WorkflowExecutionPolicy;
use tearleads_engine::provenance::{
    ExportProvenanceBundleParams, ExportProvenanceBundleStepMachine,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::current_folder::document_access::ReadDocumentAccessStepMachine;
use tearleads_engine::sync::current_folder::folder_access::ReadFolderAccessStepMachine;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::step_doc_verify::VerifyDocumentHistoryStepMachine;
use zeroize::Zeroizing;

use crate::auth::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::containers::proto_remote_containers::DecodedRemoteContainerMutation;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort, format_epoch_ms_iso};
use crate::org::commands_remote_org::OrgWorkflowSpec;
use crate::org::commands_verified_read::VerifiedReadRequest;
use crate::org::proto_remote_org::DecodedRemoteOrgWorkflow;
use crate::remote::commands_remote_stepped_read::SteppedRead;
#[cfg(test)]
pub(crate) use crate::remote::commands_remote_test_json::{
    cmd_remote_auth_workflow, cmd_remote_container_mutation, cmd_remote_org_workflow,
};
use crate::remote::remote_secrets::{RemoteResultMeta, validate_claim_token_for_spec};
use crate::remote::remote_tape::{
    RemoteStepOutcome, RemoteTapeSpec, RemoteWorkflowOpState, RemoteWorkflowStart, TapeRun,
    TapeSlot, TapeWorkflowOpState, encode_diverged_result, http_request_digest,
    is_mutating_http_request, push_invalidation_effect,
};
use crate::session_state::{InstalledBlobEncryption, WasmEngineState};
use crate::sync::sync_effects::{PendingHttpOp, StepHttpPort};
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;

fn require_sync(
    state: &mut WasmEngineState,
) -> Result<&mut WasmSyncRuntime, (&'static str, String)> {
    state.require_sync_mut()
}

fn split_sync_and_blob_mut(
    state: &mut WasmEngineState,
) -> Result<(&mut WasmSyncRuntime, Option<&InstalledBlobEncryption>), (&'static str, String)> {
    let WasmEngineState {
        ref blob_encryption,
        ref mut sync,
        ..
    } = *state;
    let runtime = sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })?;
    Ok((runtime, blob_encryption.as_ref()))
}

pub(crate) fn start_container_mutation_decoded_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    decoded: DecodedRemoteContainerMutation,
    now_iso: Option<&str>,
    claim_token: Option<&str>,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    match decoded {
        DecodedRemoteContainerMutation::Mutation(spec) => start_tape_spec_raw(
            host,
            state,
            RemoteTapeSpec::ContainerMutation(spec),
            now_iso,
            claim_token,
        ),
        DecodedRemoteContainerMutation::VerifyDocumentHistory {
            local_id,
            document_id,
            app_kind,
        } => {
            let check = VerifyDocumentHistoryStepMachine::new(app_kind, local_id, document_id);
            require_sync(state)?
                .start_stepped_read(host, SteppedRead::DocumentHistory(Box::new(check)))
        }
        DecodedRemoteContainerMutation::ReadFolderAccess { container_id } => {
            let read = Box::new(ReadFolderAccessStepMachine::new(container_id));
            require_sync(state)?.start_stepped_read(host, SteppedRead::FolderAccess(read))
        }
        DecodedRemoteContainerMutation::ReadDocumentAccess { document_id } => {
            let read = Box::new(ReadDocumentAccessStepMachine::new(document_id));
            require_sync(state)?.start_stepped_read(host, SteppedRead::DocumentAccess(read))
        }
        DecodedRemoteContainerMutation::ExportDocumentProvenance {
            document_id,
            trust_manifest_json,
        } => {
            let export = Box::new(ExportProvenanceBundleStepMachine::new(
                ExportProvenanceBundleParams {
                    document_id,
                    trust_manifest_json,
                },
            ));
            require_sync(state)?.start_stepped_read(host, SteppedRead::DocumentProvenance(export))
        }
        DecodedRemoteContainerMutation::RecoverDetachedAttachments {
            local_id,
            document_id,
            targets,
        } => {
            let (runtime, blob_encryption) = split_sync_and_blob_mut(state)?;
            runtime.start_recover_detached_attachments_core(
                host,
                blob_encryption,
                local_id,
                document_id,
                targets,
            )
        }
    }
}

fn resolve_opt_now_iso(
    now_iso: Option<&str>,
    now_ms: u64,
) -> Result<String, (&'static str, String)> {
    match now_iso {
        None => Ok(format_epoch_ms_iso(now_ms)),
        Some("") => Err((
            "invalid_params",
            "optional field 'nowIso' must not be empty".to_owned(),
        )),
        Some(s) => Ok(s.to_owned()),
    }
}

pub(crate) fn start_auth_spec_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    parsed: AuthWorkflowSpec,
    now_iso: Option<&str>,
    claim_token: Option<&str>,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    if matches!(parsed, AuthWorkflowSpec::ListDevices(_)) {
        let resolved_now_iso = resolve_opt_now_iso(now_iso, host.now_ms())?;
        return require_sync(state)?.start_verified_read(
            host,
            VerifiedReadRequest::Auth(Box::new(parsed)),
            &resolved_now_iso,
        );
    }
    let spec = RemoteTapeSpec::AuthWorkflow(Box::new(parsed));
    start_tape_spec_raw(host, state, spec, now_iso, claim_token)
}

pub(crate) fn start_org_workflow_decoded_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    decoded: DecodedRemoteOrgWorkflow,
    now_iso: Option<&str>,
    claim_token: Option<&str>,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    match decoded {
        DecodedRemoteOrgWorkflow::SyncReadModel {
            organization_id,
            requester_user_id,
        } => {
            let resolved_now_iso = resolve_opt_now_iso(now_iso, host.now_ms())?;
            let effects = require_sync(state)?.start_org_read_model_sync(
                host,
                &organization_id,
                &requester_user_id,
                resolved_now_iso,
            )?;
            Ok((effects, None))
        }
        DecodedRemoteOrgWorkflow::Spec(parsed) => {
            if matches!(
                *parsed,
                OrgWorkflowSpec::ImportVerifiedUser(_) | OrgWorkflowSpec::LoadPolicyHistoryPage(_)
            ) {
                let resolved_now_iso = resolve_opt_now_iso(now_iso, host.now_ms())?;
                return require_sync(state)?.start_verified_read(
                    host,
                    VerifiedReadRequest::Org(parsed),
                    &resolved_now_iso,
                );
            }
            start_tape_spec_raw(
                host,
                state,
                RemoteTapeSpec::OrgWorkflow(parsed),
                now_iso,
                claim_token,
            )
        }
    }
}

pub(crate) fn start_tape_spec_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    spec: RemoteTapeSpec,
    now_iso: Option<&str>,
    claim_token: Option<&str>,
) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
    let now_ms = host.now_ms();
    let resolved_now_iso = resolve_opt_now_iso(now_iso, now_ms)?;
    let claim_token_digest = validate_claim_token_for_spec(&spec, claim_token)?;
    require_sync(state)?.start_remote_workflow(
        host,
        RemoteWorkflowStart {
            spec,
            now_ms,
            now_iso: resolved_now_iso,
            claim_token_digest,
        },
    )
}

pub(crate) type RemoteTapeRawOutput = (Vec<HostEffect>, Option<Value>);

impl WasmSyncRuntime {
    /// Checks that the engine runs and, if needed, has a session.
    pub(crate) fn ensure_remote_session(
        &self,
        requires_session: bool,
    ) -> Result<(), (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(crate::cmd_errors::sync_err)?;
        if requires_session && self.engine.session().is_none() {
            return Err((
                "sync_unauthenticated",
                "sync session required for authenticated remote workflows".to_owned(),
            ));
        }
        Ok(())
    }

    pub(crate) fn build_step_sync_client<'a>(
        &self,
        http: &'a mut StepHttpPort,
        clock: &'a FixedClock,
    ) -> Result<SyncHttpClient<'a, StepHttpPort, FixedClock>, SyncError> {
        let mut client = SyncHttpClient::new(&self.engine.config().api_origin, http, clock)?;
        client.set_transparency_manifest(self.transparency_manifest().cloned());
        if let Some(session) = self.engine.session() {
            client.set_session(session.clone())?;
        }
        Ok(client)
    }

    /// Starts a remote workflow the way its policy says.
    pub(crate) fn start_remote_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut start: RemoteWorkflowStart,
    ) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
        let policy = start.spec.execution_policy();
        let slot = match policy {
            WorkflowExecutionPolicy::LocalOnly
            | WorkflowExecutionPolicy::ForegroundConcurrent { .. } => {
                return self.start_answered_workflow(host, start, policy);
            }
            WorkflowExecutionPolicy::ForegroundExclusive { .. } => TapeSlot::Exclusive,
            WorkflowExecutionPolicy::PreemptAll => TapeSlot::Logout,
        };
        self.ensure_remote_session(policy.requires_session())?;
        // The first step of a replay may already write local rows, so it waits
        // for its slot before it runs.
        self.admit_foreground(policy, None, false, start.now_ms)?;
        if let RemoteTapeSpec::AuthWorkflow(spec) = &mut start.spec {
            spec.keep_pairing(&self.initiator_pairings);
        }
        Ok(self.start_remote_tape(host, start, slot))
    }

    /// Runs the first step of a workflow that replays its requests, in the slot
    /// the caller already holds.
    pub(crate) fn start_remote_tape<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        start: RemoteWorkflowStart,
        slot: TapeSlot,
    ) -> RemoteTapeRawOutput {
        let RemoteWorkflowStart {
            mut spec,
            now_ms,
            now_iso,
            claim_token_digest,
        } = start;
        if let RemoteTapeSpec::ContainerMutation(change) = &mut spec {
            change.keep_read_model_cursor(&mut HostStoragePort::new(host));
        }
        let mut effects = Vec::new();
        if slot == TapeSlot::Logout {
            self.cancel_inflight_http(host, &mut effects);
        }
        self.follow_announcements();
        let kind = spec.workflow_kind();
        let operation = spec.operation_name();
        let initial_held_citations = (matches!(
            &spec,
            RemoteTapeSpec::ContainerMutation(_)
                | RemoteTapeSpec::ContainerDeletePurge(_)
                | RemoteTapeSpec::OrgWorkflow(_)
        ) || matches!(
            &spec,
            RemoteTapeSpec::AuthWorkflow(auth)
                if matches!(**auth, crate::auth::commands_remote_auth_parse::AuthWorkflowSpec::RemoveDevice(_))
        ))
        .then(|| Box::new(self.engine.held_citations_mut().clone()));
        // ContainerDeletePurge runs in an exclusive slot with no concurrent
        // workflow, so pinning the cache at start preserves replay stability
        // while `release_pinned_projections` replays any realtime evictions.
        let pinned_projections = self
            .executor
            .as_ref()
            .filter(|_| matches!(&spec, RemoteTapeSpec::ContainerDeletePurge(_)))
            .map(|executor| Box::new(executor.pin_projections()));
        let mut run = TapeRun {
            spec,
            now_ms,
            now_iso,
            completed: Vec::new(),
            rng_tape: Zeroizing::new(Vec::new()),
            recite_snapshots: Vec::new(),
            transparency_snapshots: Vec::new(),
            initial_held_citations,
            pinned_projections,
            hinted_user_key_epochs: self.hinted_user_key_epochs.clone(),
            precommit_replay:
                crate::org::commands_remote_rotation_marker::TapePrecommitReplay::default(),
            has_recorded_refusal: false,
            enrollment_deadline_ms: None,
            removal_rotation_deadline_ms: None,
        };
        match self.run_workflow_step(host, &mut run) {
            RemoteStepOutcome::Yield(request) => {
                let workflow_id = self.driver.alloc_request_id();
                let st = Box::new(TapeWorkflowOpState {
                    slot,
                    workflow_id,
                    request_id: workflow_id,
                    session_user_id: self.engine.session().map(|s| s.user_id.clone()),
                    claim_token_digest,
                    pending_request_digest: http_request_digest(&request),
                    pending_request_mutating: is_mutating_http_request(&request),
                    run,
                });
                let aborted = self.schedule_tape_http(host, st, request, &mut effects);
                (effects, aborted)
            }
            RemoteStepOutcome::Diverged {
                message,
                server_may_have_committed,
            } => {
                let wf = encode_diverged_result(
                    kind,
                    operation,
                    None,
                    &message,
                    server_may_have_committed,
                );
                (effects, Some(wf))
            }
            RemoteStepOutcome::Finished {
                ok,
                payload,
                invalidate_slices,
            } => {
                push_invalidation_effect(&mut effects, &invalidate_slices);
                let wf = self.sensitive_workflow_results.finalize_result(
                    || self.driver.alloc_request_id(),
                    RemoteResultMeta {
                        kind,
                        operation,
                        workflow_id: None,
                        claim_token_digest,
                    },
                    ok,
                    payload,
                );
                (effects, Some(wf))
            }
        }
    }

    pub(crate) fn schedule_tape_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        st: Box<TapeWorkflowOpState>,
        request: HttpRequest,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let mut storage = HostStoragePort::new(host);
        let cfg = self.engine.config();
        if let Err(err) =
            crate::sync::intents::sync_intent_eligible::record_link_set_rewind_if_posting_request(
                &mut storage,
                &cfg.api_origin,
                &cfg.app_kind,
                &request,
                &st.run.now_iso,
            )
        {
            crate::org::commands_remote_rotation_marker::clean_up_unfinished_run(
                host, &st.run, effects,
            );
            let may_have_committed =
                self.clear_prefetched_doc_caches_if_committed(&st.run.completed);
            let payload =
                crate::remote::remote_tape::encode_sync_error_payload(&err, may_have_committed);
            return Some(self.finish_tape_workflow(host, &st, false, payload, &[], effects));
        }
        self.schedule_remote_http(host, RemoteWorkflowOpState::Tape(st), request, effects);
        None
    }

    pub(crate) fn try_schedule_remote_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: RemoteWorkflowOpState,
        request: HttpRequest,
        effects: &mut Vec<HostEffect>,
    ) -> Result<(), SyncError> {
        let request_id = op.request_id();
        self.driver.transition(
            DriverEvent::StartHttp(PendingHttpOp::RemoteWorkflow(Box::new(op))),
            effects,
        );
        self.try_emit_send_http(host, request_id, request, effects)
    }

    pub(crate) fn schedule_remote_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: RemoteWorkflowOpState,
        request: HttpRequest,
        effects: &mut Vec<HostEffect>,
    ) {
        let request_id = op.request_id();
        self.driver.transition(
            DriverEvent::StartHttp(PendingHttpOp::RemoteWorkflow(Box::new(op))),
            effects,
        );
        self.emit_send_http(host, request_id, request, effects);
    }

    /// Resumes an in-flight remote workflow with one delivered HTTP response/error.
    /// Returns `Some(workflow_result)` when finished or `None` if another HTTP
    /// step was scheduled into `self.driver` and `effects`.
    pub(crate) fn deliver_remote_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        op: RemoteWorkflowOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        match op {
            RemoteWorkflowOpState::Tape(st) => {
                self.deliver_tape_workflow(host, *st, response, effects)
            }
            RemoteWorkflowOpState::OrgReadModel(st) => {
                self.deliver_org_read_model_page(host, *st, response, effects)
            }
            RemoteWorkflowOpState::SteppedRead(st) => {
                self.deliver_stepped_read(host, *st, response, effects)
            }
            RemoteWorkflowOpState::VerifiedRead(st) => {
                self.deliver_verified_read(host, *st, response, effects)
            }
            RemoteWorkflowOpState::PolicyHistorySlot(st) => {
                self.deliver_policy_history_slot(host, *st, response, effects)
            }
            RemoteWorkflowOpState::Answered(st) => {
                self.deliver_answered_workflow(host, *st, response, effects)
            }
            RemoteWorkflowOpState::OrganizationCheck(st) => {
                self.deliver_organization_check(host, *st, response, effects);
                None
            }
            RemoteWorkflowOpState::RecoverDetachedAttachments(st) => self
                .deliver_recover_detached_attachments(
                    host,
                    blob_encryption,
                    *st,
                    response,
                    effects,
                ),
        }
    }
}
