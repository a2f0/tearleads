//! Parallel foreground group-verification driver for `loadPolicyHistoryPage`
//! on [`WasmSyncRuntime`].
//!
//! Each active foreground `loadPolicyHistoryPage` workflow lives in
//! `WasmSyncRuntime::parallel_policy_reads`, while each in-flight HTTP GET is a
//! lightweight [`PolicyHistorySlotOpState`] inside `driver.http_ops`. Extra
//! parallel group slots are admitted only within
//! `MAX_FOREGROUND_CONCURRENT_HTTP` (`4`) and never expand concurrency while an
//! exclusive drain lease is held. Progressive `"org-policy-history"`
//! invalidations fire as verified directories and group histories persist.

use std::fmt;

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpHeader, HttpResponse, PortError};
use tearleads_engine::admin::policy_history_page_parallel::{
    ParallelReadSlotId, PolicyHistoryParallelProgress,
};
use tearleads_engine::admin::policy_history_page_step::PolicyHistoryPageReadStep;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::http::DEFAULT_MAX_PREPARATION_ATTEMPTS;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::org::commands_verified_read::ReadNames;
use crate::remote::commands_remote::RemoteTapeRawOutput;
use crate::remote::remote_tape::{
    RemoteWorkflowOpState, encode_diverged_result, push_invalidation_effect,
};
use crate::remote::remote_tape_transparency::run_in_transparency_commit_savepoint;
use crate::sync::sync_effects::PendingHttpOp;
use crate::sync::sync_runtime::WasmSyncRuntime;

/// Non-slice invalidation signal emitted whenever verified local policy history
/// rows, directories, or group histories advance (from foreground parallel
/// verification or background warming) without forcing unrelated `"org-manager"`
/// `ViewModel` slice reloads.
pub(crate) const ORG_POLICY_HISTORY_PROGRESS_KEY: &str = "org-policy-history";

/// One active foreground `loadPolicyHistoryPage` workflow that may hold up to
/// `MAX_PARALLEL_GROUP_READS` concurrent HTTP slots.
pub(crate) struct ParallelPolicyReadWorkflow {
    pub(crate) names: ReadNames,
    pub(crate) session_user_id: Option<String>,
    pub(crate) step: PolicyHistoryPageReadStep,
}

impl fmt::Debug for ParallelPolicyReadWorkflow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ParallelPolicyReadWorkflow")
            .field("operation", &self.names.operation)
            .field("in_flight", &self.step.parallel_in_flight_count())
            .finish_non_exhaustive()
    }
}

/// One in-flight HTTP slot belonging to a [`ParallelPolicyReadWorkflow`].
#[derive(Debug)]
pub(crate) struct PolicyHistorySlotOpState {
    pub(crate) workflow_id: u64,
    pub(crate) request_id: u64,
    pub(crate) slot_id: ParallelReadSlotId,
    pub(crate) path: String,
    pub(crate) headers: Vec<HttpHeader>,
    pub(crate) preparation_attempts: u32,
}

impl WasmSyncRuntime {
    pub(crate) fn start_parallel_policy_history_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        names: ReadNames,
        now_iso: &str,
        mut step: PolicyHistoryPageReadStep,
    ) -> Result<RemoteTapeRawOutput, (&'static str, String)> {
        let now_ms = host.now_ms();
        let api_origin = self.engine.config().api_origin.clone();
        let finish_now = |result| {
            let mut effects = Vec::new();
            let result = names.finished(None, result, &mut effects);
            Ok((effects, Some(result)))
        };
        let progress = {
            let mut storage = HostStoragePort::new(host);
            let has_manifest = step.has_transparency_manifest();
            run_in_transparency_commit_savepoint(&mut storage, has_manifest, |tx| {
                step.step_parallel(tx, &api_origin, now_iso, None, 1)
            })
        };
        let (dispatch, progressed) = match progress {
            Ok(PolicyHistoryParallelProgress::Done { page, .. }) => {
                return finish_now(Ok((page, Vec::new())));
            }
            Ok(PolicyHistoryParallelProgress::Waiting {
                dispatch,
                progressed,
                ..
            }) => (dispatch, progressed),
            Err(err) => {
                let mut storage = HostStoragePort::new(host);
                record_policy_read_incident(&mut storage, &api_origin, now_iso, &err);
                return finish_now(Err(err));
            }
        };
        let Some((slot_id, path)) = dispatch.into_iter().next() else {
            return finish_now(Err(SyncError::protocol(
                "parallel policy history read yielded no initial request",
            )));
        };
        let headers = step.slot_request_headers(slot_id);
        let mut effects = Vec::new();
        let workflow_id = match self.start_initial_admin_get(
            host,
            now_ms,
            &path,
            &headers,
            |workflow_id| {
                RemoteWorkflowOpState::PolicyHistorySlot(Box::new(PolicyHistorySlotOpState {
                    workflow_id,
                    request_id: workflow_id,
                    slot_id,
                    path: path.clone(),
                    headers: headers.clone(),
                    preparation_attempts: 1,
                }))
            },
            &mut effects,
        )? {
            Ok(workflow_id) => workflow_id,
            Err(err) => return finish_now(Err(err)),
        };
        let _ = self.parallel_policy_reads.insert(
            workflow_id,
            ParallelPolicyReadWorkflow {
                names,
                session_user_id: self.session_user_id(),
                step,
            },
        );
        if progressed {
            push_invalidation_effect(&mut effects, &[ORG_POLICY_HISTORY_PROGRESS_KEY]);
        }
        Ok((effects, None))
    }

    pub(crate) fn deliver_policy_history_slot<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut st: PolicyHistorySlotOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let (names, expected_user) = self
            .parallel_policy_reads
            .get(&st.workflow_id)
            .map(|wf| (wf.names, wf.session_user_id.clone()))?;
        if self.engine.session().map(|s| s.user_id.as_str()) != expected_user.as_deref() {
            let _ = self.cancel_parallel_policy_read(st.workflow_id, effects);
            return Some(encode_diverged_result(
                names.kind,
                names.operation,
                Some(st.workflow_id),
                "verified read aborted because active session user changed mid-flight",
                false,
            ));
        }
        let now_ms = host.now_ms();
        let body = self.replay_admin_get(now_ms, &st.path, response);
        if matches!(body, Err(SyncError::PreparationExhausted(_)))
            && st.preparation_attempts < DEFAULT_MAX_PREPARATION_ATTEMPTS
        {
            st.preparation_attempts += 1;
            return match self.capture_verified_read_get(now_ms, &st.path, &st.headers) {
                Ok(request) => {
                    st.request_id = self.driver.alloc_request_id();
                    let wf_id = st.workflow_id;
                    if let Err(err) = self.try_schedule_remote_http(
                        host,
                        RemoteWorkflowOpState::PolicyHistorySlot(Box::new(st)),
                        request,
                        effects,
                    ) {
                        let _ = self.cancel_parallel_policy_read(wf_id, effects);
                        return Some(names.finished(Some(wf_id), Err(err), effects));
                    }
                    None
                }
                Err(err) => {
                    let _ = self.cancel_parallel_policy_read(st.workflow_id, effects);
                    Some(names.finished(Some(st.workflow_id), Err(err), effects))
                }
            };
        }
        self.advance_parallel_policy_read(host, st.workflow_id, Some((st.slot_id, body)), effects)
    }

    /// Tops up any active parallel policy history reads that still have queued
    /// groups whenever foreground HTTP slots become free.
    pub(crate) fn pump_parallel_policy_reads<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let now_ms = host.now_ms();
        if self.available_parallel_foreground_slots(now_ms) == 0 {
            return None;
        }
        let current_user = self.session_user_id();
        let queued_ids: Vec<u64> = self
            .parallel_policy_reads
            .iter()
            .filter_map(|(&wf_id, wf)| {
                (wf_id >= self.first_request_since_restore
                    && wf.session_user_id == current_user
                    && wf.step.has_queued_parallel_groups())
                .then_some(wf_id)
            })
            .collect();
        for wf_id in queued_ids {
            if self.available_parallel_foreground_slots(now_ms) == 0 {
                break;
            }
            if let Some(done) = self.advance_parallel_policy_read(host, wf_id, None, effects) {
                return Some(done);
            }
        }
        None
    }

    fn advance_parallel_policy_read<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        workflow_id: u64,
        incoming: Option<(ParallelReadSlotId, Result<Value, SyncError>)>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let now_ms = host.now_ms();
        let step_now_iso = format_epoch_ms_iso(now_ms);
        let api_origin = self.engine.config().api_origin.clone();
        let free_slots = self.available_parallel_foreground_slots(now_ms);
        let answered = incoming.is_some();
        let mut wf = self.parallel_policy_reads.remove(&workflow_id)?;
        let progress = {
            let mut storage = HostStoragePort::new(host);
            let has_manifest = wf.step.has_transparency_manifest();
            run_in_transparency_commit_savepoint(&mut storage, has_manifest, |tx| {
                wf.step
                    .step_parallel(tx, &api_origin, &step_now_iso, incoming, free_slots)
            })
        };
        if answered && progress.is_ok() {
            self.note_trust_commit();
        }
        match progress {
            Ok(PolicyHistoryParallelProgress::Waiting {
                dispatch,
                progressed,
                reset_siblings,
            }) => {
                if reset_siblings {
                    let _ = self.drop_remote_workflow_removing_effects(workflow_id, effects);
                }
                if progressed {
                    push_invalidation_effect(effects, &[ORG_POLICY_HISTORY_PROGRESS_KEY]);
                }
                for (slot_id, path) in dispatch {
                    let headers = wf.step.slot_request_headers(slot_id);
                    match self.capture_verified_read_get(now_ms, &path, &headers) {
                        Ok(request) => {
                            let request_id = self.driver.alloc_request_id();
                            if let Err(err) = self.try_schedule_remote_http(
                                host,
                                RemoteWorkflowOpState::PolicyHistorySlot(Box::new(
                                    PolicyHistorySlotOpState {
                                        workflow_id,
                                        request_id,
                                        slot_id,
                                        path,
                                        headers,
                                        preparation_attempts: 1,
                                    },
                                )),
                                request,
                                effects,
                            ) {
                                let _ = self
                                    .drop_remote_workflow_removing_effects(workflow_id, effects);
                                return Some(wf.names.finished(
                                    Some(workflow_id),
                                    Err(err),
                                    effects,
                                ));
                            }
                        }
                        Err(err) => {
                            let _ =
                                self.drop_remote_workflow_removing_effects(workflow_id, effects);
                            return Some(wf.names.finished(Some(workflow_id), Err(err), effects));
                        }
                    }
                }
                let _ = self.parallel_policy_reads.insert(workflow_id, wf);
                None
            }
            Ok(PolicyHistoryParallelProgress::Done { page, progressed }) => {
                if progressed {
                    push_invalidation_effect(effects, &[ORG_POLICY_HISTORY_PROGRESS_KEY]);
                }
                let _ = self.drop_remote_workflow_removing_effects(workflow_id, effects);
                Some(
                    wf.names
                        .finished(Some(workflow_id), Ok((page, Vec::new())), effects),
                )
            }
            Err(err) => {
                let mut storage = HostStoragePort::new(host);
                record_policy_read_incident(&mut storage, &api_origin, &step_now_iso, &err);
                let _ = self.drop_remote_workflow_removing_effects(workflow_id, effects);
                Some(wf.names.finished(Some(workflow_id), Err(err), effects))
            }
        }
    }

    /// Atomically cancels an active parallel policy-history read and removes
    /// all of its sibling in-flight HTTP slots and unsent `SendHttp` effects.
    ///
    /// Returns `true` iff `workflow_id` was still active (used to emit at most
    /// one cancelled workflow result per `workflow_id`).
    pub(crate) fn cancel_parallel_policy_read(
        &mut self,
        workflow_id: u64,
        effects: &mut Vec<HostEffect>,
    ) -> bool {
        let _ = self.drop_remote_workflow_removing_effects(workflow_id, effects);
        self.parallel_policy_reads.remove(&workflow_id).is_some()
    }

    /// Returns `true` when `op` should emit a cancelled workflow result.
    ///
    /// Non-`PolicyHistorySlot` ops always return `true`. A `PolicyHistorySlot`
    /// claims its `workflow_id` at most once (optionally dropping all sibling
    /// slots and unsent `SendHttp` effects when `drop_siblings` is `Some`),
    /// returning `false` for subsequent sibling slots so callers never emit
    /// duplicate workflow results.
    pub(crate) fn claim_cancelled_policy_history_slot(
        &mut self,
        op: &PendingHttpOp,
        drop_siblings: Option<&mut Vec<HostEffect>>,
    ) -> bool {
        let PendingHttpOp::RemoteWorkflow(wf) = op.inner() else {
            return true;
        };
        let RemoteWorkflowOpState::PolicyHistorySlot(st) = wf.as_ref() else {
            return true;
        };
        match drop_siblings {
            Some(effects) => self.cancel_parallel_policy_read(st.workflow_id, effects),
            None => self.parallel_policy_reads.remove(&st.workflow_id).is_some(),
        }
    }
}

fn record_policy_read_incident<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    api_origin: &str,
    now_iso: &str,
    err: &SyncError,
) {
    use tearleads_engine::sync::step_projection_checkpoints::{
        KeyingIncidentSubject, record_keying_security_incident,
    };
    record_keying_security_incident(
        storage,
        &KeyingIncidentSubject::principal(Some(api_origin), "principal.policy.recover"),
        err,
        now_iso,
    );
}
