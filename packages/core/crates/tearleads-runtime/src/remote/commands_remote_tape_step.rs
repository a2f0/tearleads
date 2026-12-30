//! Tape-replay HTTP step delivery and transactional savepoint execution for
//! remote workflows on `WasmSyncRuntime`.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{
    HttpResponse, PortError, ReciteCandidateSnapshot, TransparencyTapeSnapshot,
};
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::{OwnDeviceFault, SyncError};
use zeroize::Zeroizing;

use crate::auth::commands_remote_auth_login::AuthRuntimeScratch;
use crate::auth::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::containers::commands_container_delete_purge::{
    ContainerDeletePurgeSpec, on_remote_container_delete_purge_committed,
};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::org::commands_remote_rotation_marker::{
    TapePrecommitReplay, YieldPrecommit, cleanup_refused_precommit, keep_yield_precommit,
    refuse_unmarked_request, restore_precommit_for_replay,
};
use crate::remote::commands_remote_dispatch::{
    TapeStepInput, dispatch_tape_spec, note_committed_auth_or_org_effects,
};
pub(crate) use crate::remote::remote_operations::record_workflow_keying_incident;
use crate::remote::remote_secrets::{RemoteResultMeta, apply_held_citations_delta};
use crate::remote::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, RecordedHttpStep, RemoteStepOutcome, RemoteTapeSpec,
    TapeWorkflowOpState, encode_diverged_result, http_request_digest, is_mutating_http_request,
    push_invalidation_effect,
};
use crate::remote::remote_tape_transparency::{
    finish_tape_phase, has_taped_security_violation, run_in_transparency_savepoint,
    settle_rolled_back_taped_violations,
};
use crate::sync::sync_effects::StepHttpPort;
#[cfg(test)]
use crate::sync::sync_effects::TapePhase;
use crate::sync::sync_runtime::WasmSyncRuntime;

/// Mutable replay buffers threaded through one `run_tape_step` pass.
pub(crate) struct TapeStepBuffers<'a> {
    pub(crate) completed: &'a mut Vec<RecordedHttpStep>,
    pub(crate) rng_tape: &'a mut Zeroizing<Vec<u8>>,
    pub(crate) precommit_replay: &'a mut TapePrecommitReplay,
    pub(crate) recite_snapshots: &'a mut Vec<ReciteCandidateSnapshot>,
    pub(crate) transparency_snapshots: &'a mut Vec<TransparencyTapeSnapshot>,
}

struct TapePostSavepoint<'a> {
    api_origin: &'a str,
    input: &'a TapeStepInput<'a>,
    completed: &'a [RecordedHttpStep],
    precommit_replay: &'a mut TapePrecommitReplay,
    precommit: Option<&'a YieldPrecommit>,
    kept_err: Option<SyncError>,
    auth_scratch: Option<&'a mut AuthRuntimeScratch>,
    transparency_snapshots: &'a mut [TransparencyTapeSnapshot],
}

/// The body of the newest answer that arrived.
fn last_ok_body(completed: &[RecordedHttpStep]) -> Option<Zeroizing<Vec<u8>>> {
    completed
        .iter()
        .rev()
        .find_map(|s| s.response.as_ref().ok())
        .map(|r| Zeroizing::new(r.body.clone()))
}

/// Whether what a run has stored ahead of its requests may have been refused.
fn has_failed(step: &RemoteStepOutcome, auth: Option<&AuthRuntimeScratch>) -> bool {
    match step {
        RemoteStepOutcome::Yield(_) => false,
        // A sign-in stands without its enrollment.
        RemoteStepOutcome::Finished { ok: true, .. } => {
            auth.is_some_and(AuthRuntimeScratch::lacks_enrollment)
        }
        RemoteStepOutcome::Finished { .. } | RemoteStepOutcome::Diverged { .. } => true,
    }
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
            crate::org::commands_remote_rotation_marker::clean_up_unfinished_run(
                host, &st.run, effects,
            );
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
            return Some(self.abort_tape_step_limit(host, &st, effects));
        }
        let outcome = self.run_workflow_step(host, &mut st.run);
        if !matches!(outcome, RemoteStepOutcome::Yield(_)) {
            st.run.precommit_replay.tell_of_removal(effects);
        }
        match outcome {
            RemoteStepOutcome::Yield(next_request) => {
                if st.run.completed.len() >= MAX_REMOTE_WORKFLOW_STEPS {
                    if let Some(settled) =
                        self.settle_step_limit_removal(host, &mut st, &next_request, effects)
                    {
                        return Some(settled);
                    }
                    return Some(self.abort_tape_step_limit(host, &st, effects));
                }
                st.request_id = self.driver.alloc_request_id();
                st.pending_request_digest = http_request_digest(&next_request);
                st.pending_request_mutating = is_mutating_http_request(&next_request);
                self.schedule_tape_http(host, Box::new(st), next_request, effects)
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

    pub(crate) fn finish_tape_workflow<H: EngineHostCallbacks>(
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
            self.plan_organization_checks(host);
            let is_shared_rotation = matches!(
                &st.run.spec,
                RemoteTapeSpec::OrgWorkflow(org)
                    if matches!(
                        **org,
                        crate::org::commands_remote_org_local::OrgWorkflowSpec::FlushPersonalOrgRotation(
                            ref flush
                        ) if flush.include_all_members
                    )
            );
            if !is_shared_rotation {
                self.note_shared_org_rotation_wanted(None, host.now_ms());
            }
        }
        if ok
            && matches!(
                st.run.spec,
                RemoteTapeSpec::ContainerMutation(_)
                    | RemoteTapeSpec::ContainerDeletePurge(_)
                    | RemoteTapeSpec::OrgWorkflow(_)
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
        buffers: TapeStepBuffers<'_>,
    ) -> RemoteStepOutcome {
        let TapeStepBuffers {
            completed,
            rng_tape,
            precommit_replay,
            recite_snapshots,
            transparency_snapshots,
        } = buffers;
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
        let (mut kept_err, mut precommit) = (None, None);
        let may_have_committed = crate::remote::remote_tape::steps_may_have_committed(completed);
        let has_manifest = input.transparency_manifest.is_some();
        let mut step_result = run_in_transparency_savepoint(
            &mut storage,
            true,
            may_have_committed,
            has_manifest,
            |tx| {
                if let Err(err) = restore_precommit_for_replay(tx, precommit_replay) {
                    return refuse_unmarked_request(&err, completed);
                }
                let mut http = StepHttpPort::tape_with_snapshots(
                    std::mem::take(completed),
                    std::mem::take(recite_snapshots),
                    std::mem::take(transparency_snapshots),
                );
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
                let (ret_completed, ret_recite, ret_transparency, phase) =
                    http.into_tape_parts_with_snapshots();
                *completed = ret_completed;
                *recite_snapshots = ret_recite;
                *transparency_snapshots = ret_transparency;
                let finished =
                    finish_tape_phase(tx, &api_origin, input.spec, completed, phase, exec_res);
                precommit = finished.precommit;
                kept_err = finished.kept_err;
                finished.outcome
            },
        );
        self.settle_tape_post_savepoint(
            host,
            &mut storage,
            TapePostSavepoint {
                api_origin: &api_origin,
                input,
                completed,
                precommit_replay,
                precommit: precommit.as_ref(),
                kept_err,
                auth_scratch: auth_scratch.as_mut(),
                transparency_snapshots,
            },
            &mut step_result,
        );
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

    fn settle_tape_post_savepoint<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        storage: &mut HostStoragePort<'_, H>,
        mut settle: TapePostSavepoint<'_>,
        step_result: &mut RemoteStepOutcome,
    ) {
        let api_origin = settle.api_origin;
        let input = settle.input;
        let completed = settle.completed;
        settle_rolled_back_taped_violations(
            storage,
            api_origin,
            crate::remote::remote_operations::incident_operation(input.spec.operation_name()),
            input.now_iso,
            matches!(step_result, RemoteStepOutcome::Finished { ok: true, .. }),
            settle.transparency_snapshots,
            settle.kept_err.as_mut(),
        );
        if let Some(user_id) = settle
            .auth_scratch
            .as_mut()
            .and_then(|s| s.removed_for.take())
        {
            self.keep_found_removal(host, &user_id, input.now_iso, settle.precommit_replay);
        }
        if let Some(precommit) = settle.precommit
            && completed.len() < MAX_REMOTE_WORKFLOW_STEPS
            && let Err(err) = keep_yield_precommit(
                storage,
                api_origin,
                precommit,
                completed.len(),
                input.now_iso,
                settle.precommit_replay,
            )
        {
            *step_result = refuse_unmarked_request(&err, completed);
        }
        if has_failed(step_result, settle.auth_scratch.as_deref()) {
            let _ = cleanup_refused_precommit(storage, settle.precommit_replay, completed);
        }
        let mut recorded_rotation_incident = false;
        if let Some(SyncError::OwnDevice(OwnDeviceFault::Removed { user_id })) = &settle.kept_err {
            self.remember_own_removal(host, user_id, input.now_iso);
        } else if let Some(ref err) = settle.kept_err {
            record_workflow_keying_incident(storage, api_origin, input.spec, err, input.now_iso);
            recorded_rotation_incident = true;
        }
        // Nobody asked for a rotation, so nobody else tells who shows incidents.
        if input.spec.operation_name() == "flushPersonalOrgRotation"
            && (recorded_rotation_incident
                || has_taped_security_violation(settle.transparency_snapshots))
            && let RemoteStepOutcome::Finished {
                invalidate_slices, ..
            } = step_result
            && !invalidate_slices.contains(&"system-monitor")
        {
            invalidate_slices.push("system-monitor");
        }
    }

    /// The executor, with what it held when the workflow began.
    fn executor_for_step(&self, input: &TapeStepInput<'_>) -> Option<DefaultSyncLaneExecutor> {
        let mut executor = self.executor.clone()?;
        if let Some(pinned) = input.pinned {
            executor.restore_pinned_projections(pinned);
        }
        if let Some(hinted) = input.hinted_user_key_epochs {
            executor.replace_hinted_user_key_epochs(hinted.clone());
        }
        Some(executor)
    }

    /// Clears prefetched doc caches when any prior HTTP step may have committed.
    pub(crate) fn clear_prefetched_doc_caches_if_committed(
        &mut self,
        completed: &[RecordedHttpStep],
    ) -> bool {
        let wrote = completed
            .iter()
            .any(RecordedHttpStep::server_may_have_committed);
        if wrote && let Some(exec) = self.executor.as_mut() {
            exec.clear_prefetched_doc_caches();
        }
        wrote
    }

    /// Drops held folders when a workflow failed after it may have written.
    fn drop_copies_after_undone_write(
        &mut self,
        step_result: &RemoteStepOutcome,
        completed: &[RecordedHttpStep],
    ) {
        if matches!(
            step_result,
            RemoteStepOutcome::Finished { ok: false, .. } | RemoteStepOutcome::Diverged { .. }
        ) {
            let _ = self.clear_prefetched_doc_caches_if_committed(completed);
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
            RemoteTapeSpec::AuthWorkflow(s) if matches!(**s, AuthWorkflowSpec::Logout)
        );
        if is_logout && matches!(step_result, RemoteStepOutcome::Finished { .. }) {
            crate::sync::sync_runtime_events::forget_names_on_logout(host);
        }
        match step_result {
            RemoteStepOutcome::Finished {
                ok: true, payload, ..
            } => {
                if let Some(scratch) = auth_scratch {
                    let outcome = scratch.commit_to_runtime(self, host.now_ms());
                    outcome.apply_to_payload(payload);
                }
                if !is_logout && let Some(mut executor) = executor_scratch {
                    if let Some(pinned) = input.pinned {
                        executor.release_pinned_projections(pinned);
                    }
                    executor.replace_hinted_user_key_epochs(self.hinted_user_key_epochs.clone());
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
                    let id = match &**spec {
                        ContainerDeletePurgeSpec::PurgeDocument { local_id, .. } => {
                            Some(local_id.as_str())
                        }
                        _ => None,
                    };
                    on_remote_container_delete_purge_committed(host, self, id, payload);
                }
                note_committed_auth_or_org_effects(self, host, input.spec);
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
            RemoteStepOutcome::Finished { payload, .. } => {
                let may_have_committed = payload
                    .get("serverMayHaveCommitted")
                    .and_then(Value::as_bool)
                    == Some(true);
                self.arm_unanswered_removal_rotation(
                    host,
                    input.spec,
                    may_have_committed,
                    host.now_ms(),
                );
                self.end_old_session(host, auth_scratch.as_ref());
            }
            RemoteStepOutcome::Diverged {
                server_may_have_committed,
                ..
            } => {
                self.arm_unanswered_removal_rotation(
                    host,
                    input.spec,
                    *server_may_have_committed,
                    host.now_ms(),
                );
                self.end_old_session(host, auth_scratch.as_ref());
            }
            RemoteStepOutcome::Yield(_) => {}
        }
    }
}

#[cfg(test)]
#[path = "tests_remote_tape_refusals.rs"]
mod refusal_tests;
