//! Checks pending leave requests in the background, after an organization's
//! directory was read. The directory shows a request only once this found it
//! genuine, so a server cannot make one up.
//!
//! Like the workflows in [`crate::commands_answered_workflow`], a check runs from
//! the start with the answers it has so far. It stores each result as soon as it
//! has one, moves no trust checkpoint, and pins nobody.

use std::fmt;

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::leave_request_checks::list_organizations_with_unchecked_leave_requests;
use tearleads_client::sync::http_slots::BackgroundPass;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::leave_request_check::{
    LeaveRequestCheckReport, check_pending_leave_requests,
};
use tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident;
use tearleads_engine::sync::verified_read::{MAX_VERIFIED_READ_RESTARTS, is_rollback_refusal};

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort, format_epoch_ms_iso};
use crate::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, RecordedHttpStep, RemoteWorkflowOpState, http_request_digest,
    push_invalidation_effect,
};
use crate::sync_effects::StepHttpPort;
use crate::sync_runtime::WasmSyncRuntime;

/// The check of one organization's leave requests and the answers it has so far.
struct LeaveRequestCheckRun {
    organization_id: String,
    session_user_id: Option<String>,
    now_iso: String,
    answers: Vec<RecordedHttpStep>,
    settled: usize,
    /// Trust epoch when the first of `answers` was asked for.
    asked_at_epoch: u64,
    restarts: u8,
}

/// A check whose request is in flight.
pub(crate) struct LeaveRequestCheckOpState {
    pub(crate) workflow_id: u64,
    pub(crate) request_id: u64,
    request_digest: [u8; 32],
    run: LeaveRequestCheckRun,
}

impl LeaveRequestCheckOpState {
    pub(crate) fn into_organization_id(self) -> String {
        self.run.organization_id
    }
}

impl fmt::Debug for LeaveRequestCheckOpState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LeaveRequestCheckOpState")
            .field("request_id", &self.request_id)
            .field("organization_id", &self.run.organization_id)
            .field("answers", &self.run.answers.len())
            .finish_non_exhaustive()
    }
}

impl WasmSyncRuntime {
    /// Plans a check wherever the directory holds a leave request without one. Runs
    /// after a directory may have arrived, also with the answer to a change.
    pub(crate) fn plan_leave_request_checks<H: EngineHostCallbacks>(&mut self, host: &H) {
        let mut storage = HostStoragePort::new(host);
        if let Ok(due) = list_organizations_with_unchecked_leave_requests(&mut storage) {
            self.pending_leave_request_checks.extend(due);
        }
    }

    /// Starts the checks that are due. One with nothing to check sends nothing.
    pub(crate) fn start_pending_leave_request_checks<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        while self.admits_background(BackgroundPass::Other, None, now_ms) {
            let Some(organization_id) = self.pending_leave_request_checks.pop_first() else {
                return;
            };
            let run = LeaveRequestCheckRun {
                organization_id,
                session_user_id: self.session_user_id(),
                now_iso: format_epoch_ms_iso(now_ms),
                answers: Vec::new(),
                settled: 0,
                asked_at_epoch: self.trust_epoch(),
                restarts: 0,
            };
            self.continue_leave_request_check(host, None, run, effects);
        }
    }

    pub(crate) fn deliver_leave_request_check<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        st: LeaveRequestCheckOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let mut run = st.run;
        if self.session_user_id() != run.session_user_id {
            return;
        }
        run.answers.push(RecordedHttpStep {
            request_digest: st.request_digest,
            mutating: false,
            response,
        });
        self.continue_leave_request_check(host, Some(st.workflow_id), run, effects);
    }

    fn continue_leave_request_check<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        workflow_id: Option<u64>,
        mut run: LeaveRequestCheckRun,
        effects: &mut Vec<HostEffect>,
    ) {
        let Some(request) = self.run_leave_request_check(host, &mut run, effects) else {
            return;
        };
        if run.answers.len() >= MAX_REMOTE_WORKFLOW_STEPS {
            // What has a result is out of the way, so another pass gets further.
            if run.settled > 0 {
                let _ = self
                    .pending_leave_request_checks
                    .insert(run.organization_id);
            }
            return;
        }
        let request_id = self.driver.alloc_request_id();
        let op = RemoteWorkflowOpState::LeaveRequestCheck(Box::new(LeaveRequestCheckOpState {
            workflow_id: workflow_id.unwrap_or(request_id),
            request_id,
            request_digest: http_request_digest(&request),
            run,
        }));
        self.schedule_remote_http(op, request, effects);
    }

    /// Runs the check with the answers it has. Returns the request it needs next.
    fn run_leave_request_check<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        run: &mut LeaveRequestCheckRun,
        effects: &mut Vec<HostEffect>,
    ) -> Option<HttpRequest> {
        loop {
            let clock = FixedClock(host.now_ms());
            let mut storage = HostStoragePort::new(host);
            let mut http = StepHttpPort::answered(std::mem::take(&mut run.answers));
            let report = self
                .build_step_sync_client(&mut http, &clock)
                .and_then(|client| {
                    check_pending_leave_requests(
                        &mut storage,
                        &mut AdminHttpClient::from_sync_client(client),
                        &run.organization_id,
                        &run.now_iso,
                    )
                })
                .unwrap_or_else(|err| LeaveRequestCheckReport {
                    settled: 0,
                    refusal: Some(err),
                });
            let (answers, wanted) = http.into_answers();
            run.answers = answers;
            if report.settled > 0 {
                run.settled += report.settled;
                push_invalidation_effect(effects, &["org-manager"]);
            }
            if wanted.is_some() {
                return wanted;
            }
            let err = report.refusal?;
            if is_rollback_refusal(&err)
                && self.trust_epoch() != run.asked_at_epoch
                && run.restarts < MAX_VERIFIED_READ_RESTARTS
            {
                // Another operation verified something newer than these answers.
                run.restarts += 1;
                run.answers.clear();
                run.asked_at_epoch = self.trust_epoch();
                continue;
            }
            record_keying_security_incident(
                &mut storage,
                Some(&self.engine.config().api_origin),
                "organization.leave_request.verify",
                "principal",
                Some(&run.organization_id),
                Some(&run.organization_id),
                &err,
                &run.now_iso,
            );
            return None;
        }
    }
}
