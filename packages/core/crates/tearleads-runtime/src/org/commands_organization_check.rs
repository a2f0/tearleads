//! Runs what sync checks about an organization in the background, beside its
//! directory: leave requests, and the names of its groups.
//!
//! Like the workflows in [`crate::remote::commands_answered_workflow`], a check runs from
//! the start with the answers it has so far. It stores each result as soon as it
//! has one, so that a later run leaves it out.

use std::fmt;

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError, TransparencyTapeSnapshot};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::step_projection_checkpoints::{
    KeyingIncidentSubject, keying_incident_code, record_keying_security_incident,
};
use tearleads_engine::sync::verified_read::{MAX_VERIFIED_READ_RESTARTS, is_rollback_refusal};

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort, format_epoch_ms_iso};
use crate::org::commands_verified_read::policy_parallel::ORG_POLICY_HISTORY_PROGRESS_KEY;
use crate::remote::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, RecordedHttpStep, RemoteWorkflowOpState, http_request_digest,
    push_invalidation_effect,
};
use crate::sync::sync_effects::StepHttpPort;
use crate::sync::sync_group_names::{NamesPass, WantedGroupNames};
use crate::sync::sync_org_policy_warm::{ActiveOrgPolicyWarmer, PolicyWarmOutcome};
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::transparency::freshness_state::TransparencyFreshnessTracker;

/// What is checked about an organization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OrganizationCheck {
    /// Whether the members signed the leave requests that the directory holds.
    LeaveRequests,
    /// What its custom groups are called, in the pass with this number.
    GroupNames { pass: u64 },
    /// Low-priority background warming of the active organization's policy history.
    OrgPolicyWarm { pass: u64 },
}

impl OrganizationCheck {
    /// The operation that a security incident of it is recorded under.
    const fn operation(self) -> &'static str {
        match self {
            Self::LeaveRequests => "organization.leave_request.verify",
            Self::GroupNames { .. } | Self::OrgPolicyWarm { .. } => "principal.policy.recover",
        }
    }

    /// What it is called while its request is in flight.
    const fn name(self) -> &'static str {
        match self {
            Self::LeaveRequests => "checkLeaveRequests",
            Self::GroupNames { .. } => "readGroupNames",
            Self::OrgPolicyWarm { .. } => "warmOrgPolicyHistory",
        }
    }
}

/// What is to be checked for the user who is signed in.
#[derive(Debug, Default)]
pub(crate) struct OrganizationChecks {
    /// Organizations whose directory holds a leave request that is due for a check.
    pub(crate) leave_requests: StringSet,
    /// Last `trust_epoch()` at which unchecked leave requests were planned.
    pub(crate) leave_trust_epoch: Option<u64>,
    /// Organizations whose group names the host shows.
    pub(crate) group_names: WantedGroupNames,
    /// Active-organization low-priority background policy warmer.
    pub(crate) org_policy_warm: ActiveOrgPolicyWarmer,
}

impl OrganizationChecks {
    /// Forgets what was to be checked for the user who was signed in.
    pub(crate) fn clear(&mut self) {
        self.leave_requests.clear();
        self.leave_trust_epoch = None;
        self.group_names.clear();
        self.org_policy_warm.clear();
    }
}

/// What one run of a check came to, with the answers it had.
#[derive(Debug, Default)]
pub(crate) struct CheckReport {
    /// How many results it stored.
    pub(crate) settled: usize,
    /// The refusals of what the server sent, and the principal that each is about.
    pub(crate) refusals: Vec<(String, SyncError)>,
    /// The pass over the group names, if that was the check.
    pub(crate) names: Option<NamesPass>,
    /// The background policy warm pass outcome, if that was the check.
    pub(crate) warm: Option<PolicyWarmOutcome>,
}

/// The HTTP client of a run.
pub(crate) type CheckClient<'a> = SyncHttpClient<'a, StepHttpPort, FixedClock>;

/// One check of one organization and the answers it has so far.
pub(crate) struct OrganizationCheckRun {
    check: OrganizationCheck,
    pub(crate) organization_id: String,
    session_user_id: Option<String>,
    pub(crate) now_ms: u64,
    pub(crate) now_iso: String,
    answers: Vec<RecordedHttpStep>,
    transparency_snapshots: Vec<TransparencyTapeSnapshot>,
    settled: usize,
    /// Trust epoch when the first of `answers` was asked for.
    asked_at_epoch: u64,
    restarts: u8,
}

#[cfg(test)]
impl OrganizationCheckRun {
    pub(crate) const fn for_test(
        check: OrganizationCheck,
        organization_id: String,
        session_user_id: Option<String>,
        now_ms: u64,
        now_iso: String,
        asked_at_epoch: u64,
    ) -> Self {
        Self {
            check,
            organization_id,
            session_user_id,
            now_ms,
            now_iso,
            answers: Vec::new(),
            transparency_snapshots: Vec::new(),
            settled: 0,
            asked_at_epoch,
            restarts: 0,
        }
    }
}

/// A check whose request is in flight.
pub(crate) struct OrganizationCheckOpState {
    pub(crate) workflow_id: u64,
    pub(crate) request_id: u64,
    request_digest: [u8; 32],
    run: OrganizationCheckRun,
}

impl OrganizationCheckOpState {
    pub(crate) const fn operation_name(&self) -> &'static str {
        self.run.check.name()
    }
}

impl fmt::Debug for OrganizationCheckOpState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OrganizationCheckOpState")
            .field("request_id", &self.request_id)
            .field("check", &self.run.check)
            .field("organization_id", &self.run.organization_id)
            .field("answers", &self.run.answers.len())
            .finish_non_exhaustive()
    }
}

impl WasmSyncRuntime {
    /// Starts a check. One with nothing to check sends nothing.
    pub(crate) fn start_organization_check<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        check: OrganizationCheck,
        organization_id: String,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let run = OrganizationCheckRun {
            check,
            organization_id,
            session_user_id: self.session_user_id(),
            now_ms,
            now_iso: format_epoch_ms_iso(now_ms),
            answers: Vec::new(),
            transparency_snapshots: Vec::new(),
            settled: 0,
            asked_at_epoch: self.trust_epoch(),
            restarts: 0,
        };
        self.continue_organization_check(host, None, run, effects);
    }

    pub(crate) fn deliver_organization_check<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        st: OrganizationCheckOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        if self.session_user_id() != st.run.session_user_id {
            match st.run.check {
                OrganizationCheck::GroupNames { pass } => {
                    self.checks
                        .group_names
                        .interrupt(&st.run.organization_id, pass);
                }
                OrganizationCheck::OrgPolicyWarm { pass } => {
                    self.checks
                        .org_policy_warm
                        .interrupt(&st.run.organization_id, pass);
                }
                OrganizationCheck::LeaveRequests => {}
            }
            return;
        }
        if let OrganizationCheck::OrgPolicyWarm { pass } = st.run.check
            && (self
                .engine
                .is_organization_sync_blocked(&st.run.organization_id)
                || !self
                    .checks
                    .org_policy_warm
                    .is_current(&st.run.organization_id, pass))
        {
            self.checks
                .org_policy_warm
                .interrupt(&st.run.organization_id, pass);
            return;
        }
        let mut run = st.run;
        run.answers.push(RecordedHttpStep {
            request_digest: st.request_digest,
            mutating: false,
            response,
            answered_at_ms: host.now_ms(),
        });
        self.continue_organization_check(host, Some(st.workflow_id), run, effects);
    }

    /// Has a check that was interrupted start over later.
    pub(crate) fn requeue_organization_check(&mut self, st: OrganizationCheckOpState) {
        self.check_again(st.run);
    }

    /// Settles a background organization check whose HTTP response failed transparency verification.
    pub(crate) fn fail_organization_check_transparency(
        &mut self,
        st: &OrganizationCheckOpState,
        now_ms: u64,
    ) {
        self.finish_names(&st.run, None, now_ms);
        self.finish_warm(&st.run, Some(&PolicyWarmOutcome::Retry), now_ms);
    }

    fn check_again(&mut self, run: OrganizationCheckRun) {
        match run.check {
            OrganizationCheck::LeaveRequests => {
                let _ = self.checks.leave_requests.insert(run.organization_id);
            }
            OrganizationCheck::GroupNames { pass } => {
                let organization_id = &run.organization_id;
                self.checks.group_names.interrupt(organization_id, pass);
            }
            OrganizationCheck::OrgPolicyWarm { pass } => {
                self.checks
                    .org_policy_warm
                    .interrupt(&run.organization_id, pass);
            }
        }
    }

    fn continue_organization_check<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        workflow_id: Option<u64>,
        mut run: OrganizationCheckRun,
        effects: &mut Vec<HostEffect>,
    ) {
        let Some((request, found)) = self.run_organization_check(host, &mut run, effects) else {
            return;
        };
        if run.answers.len() >= MAX_REMOTE_WORKFLOW_STEPS {
            // What has a result is out of the way, so another pass gets further.
            if self.note_refused_names(host, &run, found, effects) || run.settled > 0 {
                self.check_again(run);
            } else {
                self.finish_names(&run, None, host.now_ms());
                self.finish_warm(&run, Some(&PolicyWarmOutcome::Retry), host.now_ms());
            }
            return;
        }
        let request_id = self.driver.alloc_request_id();
        let op = RemoteWorkflowOpState::OrganizationCheck(Box::new(OrganizationCheckOpState {
            workflow_id: workflow_id.unwrap_or(request_id),
            request_id,
            request_digest: http_request_digest(&request),
            run,
        }));
        self.schedule_remote_http(host, op, request, effects);
    }

    /// Runs the check with the answers it has. Returns the request it needs next, and what it
    /// has found so far.
    fn run_organization_check<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        run: &mut OrganizationCheckRun,
        effects: &mut Vec<HostEffect>,
    ) -> Option<(HttpRequest, CheckReport)> {
        loop {
            let clock = FixedClock(host.now_ms());
            let mut storage = HostStoragePort::new(host);
            let prior_expired = TransparencyFreshnessTracker::capture_taped_expired_slots(
                &run.transparency_snapshots,
            );
            let mut http = StepHttpPort::answered_with_transparency(
                std::mem::take(&mut run.answers),
                std::mem::take(&mut run.transparency_snapshots),
            );
            let report = self
                .build_step_sync_client(&mut http, &clock)
                .and_then(|client| match run.check {
                    OrganizationCheck::LeaveRequests => {
                        Self::check_leave_requests(&mut storage, client, run)
                    }
                    OrganizationCheck::GroupNames { .. } => {
                        self.read_names(&mut storage, client, run)
                    }
                    OrganizationCheck::OrgPolicyWarm { .. } => {
                        self.run_org_policy_warm(&mut storage, client, run)
                    }
                })
                .unwrap_or_else(|err| CheckReport {
                    refusals: vec![(run.organization_id.clone(), err)],
                    ..CheckReport::default()
                });
            let (answers, transparency_snapshots, wanted) = http.into_answers_with_transparency();
            self.transparency_freshness
                .note_new_taped_expirations(&prior_expired, &transparency_snapshots);
            run.answers = answers;
            run.transparency_snapshots = transparency_snapshots;
            if report.settled > 0 {
                run.settled += report.settled;
                let slice = match run.check {
                    OrganizationCheck::OrgPolicyWarm { .. } => ORG_POLICY_HISTORY_PROGRESS_KEY,
                    _ => "org-manager",
                };
                push_invalidation_effect(effects, &[slice]);
                self.note_shared_org_rotation_wanted(
                    Some(run.organization_id.clone()),
                    host.now_ms(),
                );
            }
            // By another operation, which may have verified something newer than these answers.
            let is_overtaken = self.trust_epoch() != run.asked_at_epoch;
            if report.names.as_ref().is_some_and(NamesPass::kept_policies)
                || (matches!(run.check, OrganizationCheck::OrgPolicyWarm { .. })
                    && (!run.answers.is_empty() || report.settled > 0))
            {
                self.note_trust_commit();
                if !is_overtaken {
                    run.asked_at_epoch = self.trust_epoch();
                }
            }
            if let Some(request) = wanted {
                return Some((request, report));
            }
            let mut refusals = report.refusals.iter();
            if is_overtaken
                && run.restarts < MAX_VERIFIED_READ_RESTARTS
                && refusals.any(|(_, err)| is_rollback_refusal(err))
            {
                run.restarts += 1;
                run.answers.clear();
                run.transparency_snapshots.clear();
                run.asked_at_epoch = self.trust_epoch();
                continue;
            }
            for (object_id, err) in &report.refusals {
                self.record_check_refusal(&mut storage, run, object_id, err, effects);
            }
            self.finish_names(run, report.names.as_ref(), host.now_ms());
            self.finish_warm(run, report.warm.as_ref(), host.now_ms());
            return None;
        }
    }

    /// Keeps which names are refused in a pass that has to stop. Returns whether there were
    /// any.
    fn note_refused_names<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        run: &OrganizationCheckRun,
        report: CheckReport,
        effects: &mut Vec<HostEffect>,
    ) -> bool {
        let (OrganizationCheck::GroupNames { pass }, Some(found)) = (run.check, report.names)
        else {
            return false;
        };
        // No later pass comes across the reason, unless it is one to ask again.
        let storage = &mut HostStoragePort::new(host);
        for (group_id, err) in &report.refusals {
            if found.has_refused(group_id) {
                self.record_check_refusal(storage, run, group_id, err, effects);
            }
        }
        let names = &mut self.checks.group_names;
        names.note_refused(&run.organization_id, pass, &found, host.now_ms())
    }

    /// Ends a pass over the names. What it missed waits from `now_ms` on, as the pass itself
    /// may have waited long for an answer.
    fn finish_names(&mut self, run: &OrganizationCheckRun, found: Option<&NamesPass>, now_ms: u64) {
        if let OrganizationCheck::GroupNames { pass } = run.check {
            let names = &mut self.checks.group_names;
            names.finish(&run.organization_id, pass, found, now_ms);
        }
    }

    fn finish_warm(
        &mut self,
        run: &OrganizationCheckRun,
        outcome: Option<&PolicyWarmOutcome>,
        now_ms: u64,
    ) {
        if let OrganizationCheck::OrgPolicyWarm { pass } = run.check {
            let effective = match outcome {
                Some(PolicyWarmOutcome::Unpinned { org_state_hash, .. }) => {
                    PolicyWarmOutcome::Unpinned {
                        org_state_hash: org_state_hash.clone(),
                        trust_epoch: self.trust_epoch(),
                    }
                }
                Some(other) => other.clone(),
                None => PolicyWarmOutcome::Retry,
            };
            let accepted =
                self.checks
                    .org_policy_warm
                    .finish(&run.organization_id, pass, &effective, now_ms);
            if accepted
                && matches!(
                    effective,
                    PolicyWarmOutcome::Settled {
                        want_group_names: true,
                        ..
                    }
                )
            {
                self.checks.group_names.want(&run.organization_id);
            }
        }
    }

    fn record_check_refusal<H: EngineHostCallbacks>(
        &self,
        storage: &mut HostStoragePort<'_, H>,
        run: &OrganizationCheckRun,
        object_id: &str,
        err: &SyncError,
        effects: &mut Vec<HostEffect>,
    ) {
        let api_origin = &self.engine.config().api_origin;
        if keying_incident_code(err).is_some() {
            let subject = KeyingIncidentSubject {
                trust_domain: Some(api_origin),
                operation: run.check.operation(),
                object_kind: "principal",
                object_id: Some(object_id),
                organization_id: Some(&run.organization_id),
            };
            record_keying_security_incident(storage, &subject, err, &run.now_iso);
        } else if matches!(err, SyncError::Crypto(_)) {
            let _ = append_security_incident(
                storage,
                &SecurityIncidentWrite {
                    trust_domain: Some(api_origin.clone()),
                    code: "crypto_verification_failed".to_owned(),
                    operation: run.check.operation().to_owned(),
                    object_kind: "principal".to_owned(),
                    object_id: Some(object_id.to_owned()),
                    organization_id: Some(run.organization_id.clone()),
                    evidence_hashes: StringMap::new(),
                    detected_at: run.now_iso.clone(),
                    last_detected_at: run.now_iso.clone(),
                    occurrence_count: 1,
                },
            );
        } else if matches!(err, SyncError::TransparencySecurityViolation(_)) {
            // Incident already recorded durably by enforce_transparency_proof_with_commit.
        } else {
            return;
        }
        push_invalidation_effect(effects, &["system-monitor"]);
    }
}
