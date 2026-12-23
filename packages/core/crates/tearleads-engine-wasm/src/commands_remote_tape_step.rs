//! Tape-replay HTTP step delivery and transactional savepoint execution for
//! remote workflows on `WasmSyncRuntime`.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError, StoragePort};
use tearleads_engine::admin::shared_org_rotation::ROTATION_OPERATION;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::{OwnDeviceFault, SyncError};
use zeroize::Zeroizing;

use crate::commands_remote_auth_login::AuthRuntimeScratch;
use crate::commands_remote_dispatch::{TapeStepInput, dispatch_tape_spec};
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::commands_remote_rotation_marker::{
    TapePrecommitReplay, YieldPrecommit, clean_up_unfinished_run, cleanup_refused_precommit,
    keep_yield_precommit, read_yield_precommit, refuse_unmarked_request,
    restore_precommit_for_replay,
};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::remote_secrets::{
    RemoteResultMeta, apply_held_citations_delta, encode_step_limit_result,
};
use crate::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, RecordedHttpStep, RemoteStepOutcome, RemoteTapeSpec,
    RemoteWorkflowOpState, TapeWorkflowOpState, encode_diverged_result, encode_sync_error_payload,
    http_request_digest, is_mutating_http_request, outlives_the_run, push_invalidation_effect,
    run_in_remote_savepoint,
};
use crate::sync_effects::{StepHttpPort, TapePhase};
use crate::sync_runtime::WasmSyncRuntime;

/// The body of the newest answer that arrived.
fn last_ok_body(completed: &[RecordedHttpStep]) -> Option<Zeroizing<Vec<u8>>> {
    let answers = completed.iter().rev();
    answers
        .filter_map(|step| step.response.as_ref().ok())
        .map(|response| Zeroizing::new(response.body.clone()))
        .next()
}

impl WasmSyncRuntime {
    pub(crate) fn deliver_tape_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut st: TapeWorkflowOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let kind = st.run.spec.workflow_kind();
        let operation = st.run.spec.operation_name();
        st.run.completed.push(RecordedHttpStep {
            request_digest: st.pending_request_digest,
            mutating: st.pending_request_mutating,
            response,
            answered_at_ms: host.now_ms(),
        });
        if self.engine.session().map(|s| s.user_id.as_str()) != st.session_user_id.as_deref() {
            clean_up_unfinished_run(host, &st.run, effects);
            let committed = st
                .run
                .completed
                .iter()
                .any(RecordedHttpStep::server_may_have_committed);
            return Some(encode_diverged_result(
                kind,
                operation,
                Some(st.workflow_id),
                "remote workflow aborted because active session user changed mid-flight",
                committed,
            ));
        }
        if st.run.completed.len() > MAX_REMOTE_WORKFLOW_STEPS {
            clean_up_unfinished_run(host, &st.run, effects);
            return Some(encode_step_limit_result(
                kind,
                operation,
                st.workflow_id,
                &st.run.completed,
            ));
        }
        let outcome = self.run_workflow_step(host, &mut st.run);
        if !matches!(outcome, RemoteStepOutcome::Yield(_)) {
            st.run.precommit_replay.tell_of_removal(effects);
        }
        match outcome {
            RemoteStepOutcome::Yield(next_request) => {
                if st.run.completed.len() >= MAX_REMOTE_WORKFLOW_STEPS {
                    clean_up_unfinished_run(host, &st.run, effects);
                    return Some(encode_step_limit_result(
                        kind,
                        operation,
                        st.workflow_id,
                        &st.run.completed,
                    ));
                }
                st.request_id = self.driver.alloc_request_id();
                st.pending_request_digest = http_request_digest(&next_request);
                st.pending_request_mutating = is_mutating_http_request(&next_request);
                self.schedule_remote_http(
                    RemoteWorkflowOpState::Tape(Box::new(st)),
                    next_request,
                    effects,
                );
                None
            }
            RemoteStepOutcome::Diverged {
                message,
                server_may_have_committed,
            } => Some(encode_diverged_result(
                kind,
                operation,
                Some(st.workflow_id),
                &message,
                server_may_have_committed,
            )),
            RemoteStepOutcome::Finished {
                ok,
                payload,
                invalidate_slices,
            } => {
                Some(self.finish_tape_workflow(host, &st, ok, payload, &invalidate_slices, effects))
            }
        }
    }

    fn finish_tape_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        st: &TapeWorkflowOpState,
        ok: bool,
        payload: Value,
        invalidate_slices: &[&'static str],
        effects: &mut Vec<HostEffect>,
    ) -> Value {
        push_invalidation_effect(effects, invalidate_slices);
        if invalidate_slices.contains(&"org-manager") {
            self.plan_leave_request_checks(host);
        }
        if ok
            && matches!(
                st.run.spec,
                RemoteTapeSpec::ContainerMutation(_) | RemoteTapeSpec::ContainerDeletePurge(_)
            )
        {
            self.settle_refuted_role_followups(host, host.now_ms(), effects);
        }
        self.sensitive_workflow_results.finalize_result(
            || self.driver.alloc_request_id(),
            RemoteResultMeta {
                kind: st.run.spec.workflow_kind(),
                operation: st.run.spec.operation_name(),
                workflow_id: Some(st.workflow_id),
                claim_token_digest: st.claim_token_digest,
            },
            ok,
            payload,
        )
    }

    pub(crate) fn run_tape_step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        input: &TapeStepInput<'_>,
        completed: &mut Vec<RecordedHttpStep>,
        rng_tape: &mut Zeroizing<Vec<u8>>,
        precommit_replay: &mut TapePrecommitReplay,
    ) -> RemoteStepOutcome {
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(input.now_ms);
        let api_origin = self.engine.config().api_origin.clone();
        let session_snapshot = self.engine.session().cloned();
        let mut held_scratch = input.initial_held.cloned().unwrap_or_default();
        let mut auth_scratch = match input.spec {
            RemoteTapeSpec::AuthWorkflow(spec) => Some(AuthRuntimeScratch::from_runtime(
                self,
                spec.uses_pairing_sessions(),
            )),
            _ => None,
        };
        let last_ok_body = last_ok_body(completed);

        let mut executor_scratch = self.executor_for_step(input);
        let mut kept_err: Option<SyncError> = None;
        let mut precommit = None;
        let mut step_result = run_in_remote_savepoint(&mut storage, |tx| {
            if let Err(err) = restore_precommit_for_replay(tx, precommit_replay) {
                return refuse_unmarked_request(&err, completed);
            }
            let mut http = StepHttpPort::tape(std::mem::take(completed));
            let mut rng = HostRng::with_tape(host, rng_tape);
            let exec_res = dispatch_tape_spec(
                tx,
                &api_origin,
                session_snapshot.as_ref(),
                &mut http,
                clock,
                &mut rng,
                &mut held_scratch,
                executor_scratch.as_mut(),
                auth_scratch.as_mut(),
                input,
                last_ok_body.as_deref().map(Vec::as_slice),
            );
            let (returned_completed, phase) = http.into_tape_parts();
            *completed = returned_completed;
            finish_tape_phase(
                tx,
                &api_origin,
                input.spec,
                completed,
                phase,
                exec_res,
                &mut precommit,
                &mut kept_err,
            )
        });
        if let Some(user_id) = auth_scratch.as_mut().and_then(|s| s.removed_for.take()) {
            self.keep_found_removal(host, &user_id, input.now_iso, precommit_replay);
        }
        if let Some(precommit) = &precommit
            && completed.len() < MAX_REMOTE_WORKFLOW_STEPS
            && let Err(err) = keep_yield_precommit(
                &mut storage,
                &api_origin,
                precommit,
                completed.len(),
                input.now_iso,
                precommit_replay,
            )
        {
            step_result = refuse_unmarked_request(&err, completed);
        }
        if matches!(
            step_result,
            RemoteStepOutcome::Finished { ok: false, .. } | RemoteStepOutcome::Diverged { .. }
        ) {
            let _ = cleanup_refused_precommit(&mut storage, precommit_replay, completed);
        }
        if let Some(SyncError::OwnDevice(OwnDeviceFault::Removed { user_id })) = &kept_err {
            self.remember_own_removal(host, user_id, input.now_iso);
        } else if let Some(ref err) = kept_err {
            record_workflow_keying_incident(
                &mut storage,
                &api_origin,
                input.spec,
                err,
                input.now_iso,
            );
            // Nobody asked for a rotation, so nobody else tells who shows incidents.
            if input.spec.operation_name() == "flushPersonalOrgRotation"
                && let RemoteStepOutcome::Finished {
                    invalidate_slices, ..
                } = &mut step_result
            {
                invalidate_slices.push("system-monitor");
            }
        }

        self.apply_tape_step_outcome(
            host,
            input,
            &mut step_result,
            auth_scratch,
            executor_scratch,
            held_scratch,
        );
        self.drop_copies_after_undone_write(&step_result, completed);
        step_result
    }

    /// The executor, with what it held when the workflow began if that is pinned.
    fn executor_for_step(&self, input: &TapeStepInput<'_>) -> Option<DefaultSyncLaneExecutor> {
        let mut executor = self.executor.clone()?;
        if let Some(pinned) = input.pinned {
            executor.restore_pinned_projections(pinned);
        }
        Some(executor)
    }

    /// Drops the held folders if the workflow failed after it may have written. The server has
    /// newer ones then. This device verified them and forgot them again, so an older copy
    /// would pass for the newest.
    fn drop_copies_after_undone_write(
        &mut self,
        step_result: &RemoteStepOutcome,
        completed: &[RecordedHttpStep],
    ) {
        let is_undone = matches!(
            step_result,
            RemoteStepOutcome::Finished { ok: false, .. } | RemoteStepOutcome::Diverged { .. }
        );
        let wrote = || {
            completed
                .iter()
                .any(RecordedHttpStep::server_may_have_committed)
        };
        if let Some(exec) = self.executor.as_mut().filter(|_| is_undone && wrote()) {
            exec.clear_prefetched_doc_caches();
        }
    }

    fn apply_tape_step_outcome<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        input: &TapeStepInput<'_>,
        step_result: &mut RemoteStepOutcome,
        auth_scratch: Option<AuthRuntimeScratch>,
        executor_scratch: Option<DefaultSyncLaneExecutor>,
        held_scratch: HeldProjectionCitations,
    ) {
        let is_logout = matches!(
            input.spec,
            RemoteTapeSpec::AuthWorkflow(s) if matches!(**s, crate::commands_remote_auth_parse::AuthWorkflowSpec::Logout)
        );
        if is_logout && matches!(step_result, RemoteStepOutcome::Finished { .. }) {
            crate::sync_runtime_events::forget_names_on_logout(host);
        }
        match step_result {
            RemoteStepOutcome::Finished {
                ok: true, payload, ..
            } => {
                if let Some(scratch) = auth_scratch {
                    scratch.commit_to_runtime(self).apply_to_payload(payload);
                }
                if !is_logout && let Some(mut executor) = executor_scratch {
                    if let Some(pinned) = input.pinned {
                        executor.release_pinned_projections(pinned);
                    }
                    self.executor = Some(executor);
                }
                if let Some(initial) = input.initial_held {
                    apply_held_citations_delta(
                        self.engine.held_citations_mut(),
                        initial,
                        held_scratch,
                    );
                }
                if let RemoteTapeSpec::ContainerDeletePurge(spec) = input.spec {
                    let purged_local_id = match &**spec {
                        crate::commands_container_delete_purge::ContainerDeletePurgeSpec::PurgeDocument {
                            local_id,
                            ..
                        } => Some(local_id.as_str()),
                        _ => None,
                    };
                    crate::commands_container_delete_purge::on_remote_container_delete_purge_committed(
                        host,
                        self,
                        purged_local_id,
                        payload,
                    );
                }
                if matches!(
                    input.spec,
                    RemoteTapeSpec::AuthWorkflow(spec)
                        if matches!(
                            **spec,
                            crate::commands_remote_auth_parse::AuthWorkflowSpec::RemoveDevice { .. }
                                | crate::commands_remote_auth_parse::AuthWorkflowSpec::RotateDeviceKeyEpoch { .. }
                                | crate::commands_remote_auth_parse::AuthWorkflowSpec::ApproveDevicePairing { .. }
                                | crate::commands_remote_auth_parse::AuthWorkflowSpec::FinishDevicePairing { .. }
                                | crate::commands_remote_auth_parse::AuthWorkflowSpec::EnrollDevice { .. }
                                | crate::commands_remote_auth_parse::AuthWorkflowSpec::Login {
                                    use_enrolled_device_key: true, ..
                                }
                                | crate::commands_remote_auth_parse::AuthWorkflowSpec::RecoverWithSeedPhrase { .. }
                        )
                ) || matches!(
                    input.spec,
                    RemoteTapeSpec::OrgWorkflow(spec)
                        if matches!(
                            **spec,
                            OrgWorkflowSpec::ProvisionOrganization { .. }
                        ) || matches!(
                            **spec,
                            OrgWorkflowSpec::FlushPersonalOrgRotation(ref flush)
                                if !flush.include_all_members
                        )
                ) {
                    crate::commands_sync_creds::refresh_live_executor_enrollment_keys(host, self);
                    self.note_trust_commit();
                } else if matches!(
                    input.spec,
                    RemoteTapeSpec::OrgWorkflow(spec)
                        if matches!(**spec, OrgWorkflowSpec::FlushPersonalOrgRotation(_))
                ) {
                    self.note_trust_commit();
                }
            }
            RemoteStepOutcome::Finished {
                ok: false,
                invalidate_slices,
                ..
            } if is_logout => {
                // Always clear local credentials on logout even when POST /auth/logout
                // fails (network error, 5xx, etc.) so shared devices never remain signed in.
                self.finalize_remote_logout();
                *invalidate_slices = vec!["runtime", "sync-queues", "system-monitor"];
            }
            _ => {}
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn finish_tape_phase<S: StoragePort + ?Sized>(
    tx: &mut S,
    api_origin: &str,
    spec: &RemoteTapeSpec,
    completed: &[RecordedHttpStep],
    phase: TapePhase,
    exec_res: Result<(Value, Vec<&'static str>), SyncError>,
    precommit: &mut Option<YieldPrecommit>,
    kept_err: &mut Option<SyncError>,
) -> RemoteStepOutcome {
    let may_have_committed = completed
        .iter()
        .any(RecordedHttpStep::server_may_have_committed);
    match phase {
        TapePhase::Captured(captured) => {
            match read_yield_precommit(tx, api_origin, spec, &captured) {
                Ok(written) => {
                    *precommit = written;
                    RemoteStepOutcome::Yield(captured)
                }
                Err(err) => refuse_unmarked_request(&err, completed),
            }
        }
        TapePhase::Replaying { cursor } if cursor >= completed.len() => match exec_res {
            Ok((payload, invalidate_slices)) => RemoteStepOutcome::Finished {
                ok: true,
                payload,
                invalidate_slices,
            },
            Err(err) => {
                let payload = encode_sync_error_payload(&err, may_have_committed);
                let invalidate_slices = refusal_slices(spec, &err);
                if outlives_the_run(&err) {
                    *kept_err = Some(err);
                }
                RemoteStepOutcome::Finished {
                    ok: false,
                    payload,
                    invalidate_slices,
                }
            }
        },
        TapePhase::Diverged | TapePhase::Replaying { .. } => RemoteStepOutcome::Diverged {
            message: "remote workflow aborted because local state changed between HTTP steps"
                .to_owned(),
            server_may_have_committed: may_have_committed,
        },
    }
}

/// The slices that showed a folder until a change of it found that it is refused, or
/// this install as signed in until one found that its device was removed.
fn refusal_slices(spec: &RemoteTapeSpec, err: &SyncError) -> Vec<&'static str> {
    match (spec, err) {
        (
            RemoteTapeSpec::ContainerMutation(_) | RemoteTapeSpec::ContainerDeletePurge(_),
            SyncError::Keying(_),
        ) => vec!["containers"],
        (_, SyncError::OwnDevice(OwnDeviceFault::Removed { .. })) => vec!["runtime"],
        _ => Vec::new(),
    }
}

/// Records a keying refusal of a remote workflow as a security incident.
pub(crate) fn record_workflow_keying_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    spec: &RemoteTapeSpec,
    err: &SyncError,
    now_iso: &str,
) {
    let operation = match spec.operation_name() {
        "revokeGrant" | "revoke" => "principal.grant.revoke",
        "createGrant" => "principal.grant.create",
        "flushPersonalOrgRotation" => ROTATION_OPERATION,
        "commitGroupPolicy" | "loadPolicyHistory" | "syncReadModel" => "principal.policy.recover",
        other => other,
    };
    tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident(
        storage,
        Some(api_origin),
        operation,
        "principal",
        None,
        None,
        err,
        now_iso,
    );
}

#[cfg(test)]
#[path = "tests_remote_tape_refusals.rs"]
mod refusal_tests;
