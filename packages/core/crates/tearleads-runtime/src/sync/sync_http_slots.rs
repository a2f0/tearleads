//! Which sync HTTP operations [`WasmSyncRuntime`] may run together: maps each
//! operation to a class of [`tearleads_client::sync::http_slots`] and asks that
//! state machine before starting one.

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::HttpRequest;
use tearleads_client::sync::http_slots::{
    BackgroundPass, HttpSlotClass, HttpSlotRefusal, HttpSlotUse, MAX_FOREGROUND_CONCURRENT_HTTP,
    SessionGate,
};
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_client::sync::workflow_policy::WorkflowExecutionPolicy;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;

use crate::auth::session_renewal::SessionStanding;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::org::commands_remote_org::OrgWorkflowSpec;
use crate::remote::remote_operations::{ContainerOperation, OrgOperation};
use crate::remote::remote_tape::{
    RemoteTapeSpec, RemoteWorkflowOpState, RemoteWorkflowStart, TapeSlot,
};
use crate::sync::sync_effects::PendingHttpOp;
use crate::sync::sync_memberships::load_org_pauses_from_storage;
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;

/// How a background exclusive tape behaves when another HTTP request is in flight.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BusySlot {
    /// Defer without taking a drain lease; for opportunistic quiet passes gated by
    /// `start_background_pass`, which a drain lease would block from re-entering.
    Defer,
    /// Take the exclusive drain lease so in-flight work finishes and gives this
    /// overdue or continuing pass the next turn from `pump_effects`.
    Drain,
}

/// Read-model key of the caller's membership list, which like an organization's
/// read model must not be read twice at once: the older answer could land last.
pub(crate) const MEMBERSHIPS_READ_MODEL: &str = "organization-memberships";

impl RemoteTapeSpec {
    pub(crate) fn read_model_key(&self) -> Option<&str> {
        match self {
            Self::OrgWorkflow(spec) if matches!(**spec, OrgWorkflowSpec::ListUserOrganizations) => {
                Some(MEMBERSHIPS_READ_MODEL)
            }
            _ => None,
        }
    }
}

impl RemoteWorkflowOpState {
    /// Policy of an operation that a caller waits for. A tape has its slot from
    /// [`crate::remote::remote_tape::TapeSlot`] instead.
    fn foreground_policy(&self) -> Option<WorkflowExecutionPolicy> {
        match self {
            Self::Tape(_) | Self::OrganizationCheck(_) => None,
            Self::Answered(st) => Some(st.workflow.policy),
            Self::VerifiedRead(st) => Some(st.workflow.policy),
            Self::PolicyHistorySlot(_) => Some(OrgOperation::LoadPolicyHistoryPage.policy()),
            Self::OrgReadModel(st) => {
                (!st.background).then(|| OrgOperation::SyncReadModel.policy())
            }
            Self::SteppedRead(st) => Some(st.read.operation().policy()),
            Self::RecoverDetachedAttachments(_) => {
                Some(ContainerOperation::RecoverDetachedAttachments.policy())
            }
        }
    }

    fn read_model_key(&self) -> Option<&str> {
        match self {
            Self::Answered(st) => st.workflow.spec.read_model_key(),
            Self::OrgReadModel(st) => Some(st.organization_id.as_str()),
            _ => None,
        }
    }

    const fn background_or_tape_class(&self) -> HttpSlotClass {
        match self {
            Self::Tape(st) => st.slot.class(),
            _ => HttpSlotClass::Background(BackgroundPass::Other),
        }
    }
}

impl PendingHttpOp {
    /// Policy of an operation that a caller waits for, unless it replays.
    pub(crate) fn foreground_policy(&self) -> Option<WorkflowExecutionPolicy> {
        match self.inner() {
            Self::RemoteWorkflow(op) => op.foreground_policy(),
            _ => None,
        }
    }

    pub(crate) fn slot_use(&self) -> HttpSlotUse<'_> {
        let declared = self
            .foreground_policy()
            .and_then(WorkflowExecutionPolicy::slot_class);
        HttpSlotUse {
            class: declared.unwrap_or_else(|| self.undeclared_class()),
            read_model_organization: match self.inner() {
                Self::RemoteWorkflow(op) => op.read_model_key(),
                Self::RefreshOrganizationMemberships { .. } => Some(MEMBERSHIPS_READ_MODEL),
                _ => None,
            },
        }
    }

    /// Class of an operation that no caller's policy covers.
    fn undeclared_class(&self) -> HttpSlotClass {
        match self.inner() {
            Self::IntentReplay(_) => HttpSlotClass::Background(BackgroundPass::IntentReplay),
            Self::ParentLanePage(_) | Self::DocumentLanePage(_) => {
                HttpSlotClass::Background(BackgroundPass::Discovery)
            }
            Self::RemoteWorkflow(op) => op.background_or_tape_class(),
            Self::Logout { .. } => HttpSlotClass::Logout,
            _ => HttpSlotClass::Background(BackgroundPass::Other),
        }
    }

    /// ID by which a foreground caller waits for this operation.
    pub(crate) fn foreground_workflow_id(&self) -> Option<u64> {
        if !matches!(
            self.slot_use().class,
            HttpSlotClass::ForegroundConcurrent | HttpSlotClass::ForegroundExclusive
        ) {
            return None;
        }
        Some(match self.inner() {
            Self::RemoteWorkflow(op) => op.workflow_id(),
            other => other.request_id(),
        })
    }

    /// Whether the operation stops when the session it was sent under is refused.
    /// A workflow that runs alone may be the sign-in that replaces it.
    pub(crate) fn needs_usable_session(&self) -> bool {
        self.foreground_policy().map_or_else(
            || matches!(self.slot_use().class, HttpSlotClass::Background(_)),
            WorkflowExecutionPolicy::requires_session,
        )
    }

    /// Whether finishing this foreground read writes rows that a replayed
    /// workflow reads again at each of its steps.
    pub(crate) fn commits_local_rows(&self) -> bool {
        matches!(
            self.foreground_policy(),
            Some(WorkflowExecutionPolicy::ForegroundConcurrent {
                stores_rows: true,
                ..
            })
        )
    }
}

/// Read-only foreground slot of an operation that reconciles no read model.
pub(crate) const FOREGROUND_READ: HttpSlotUse<'static> = HttpSlotUse {
    class: HttpSlotClass::ForegroundConcurrent,
    read_model_organization: None,
};

/// Slot of a workflow that must run alone.
pub(crate) const EXCLUSIVE_WORKFLOW: HttpSlotUse<'static> = HttpSlotUse {
    class: HttpSlotClass::ForegroundExclusive,
    read_model_organization: None,
};

impl WasmSyncRuntime {
    pub(crate) const fn session_gate(&self) -> SessionGate {
        match self.session_renewal.standing() {
            SessionStanding::Usable { .. } => SessionGate::Usable,
            SessionStanding::Due { .. } | SessionStanding::Renewing { .. } => {
                SessionGate::RenewalPending
            }
            SessionStanding::HostSignInRequired => SessionGate::SignInRequired,
        }
    }

    /// Whether a background pass may start. `read_model` names the read model it
    /// reconciles, if any.
    pub(crate) fn admits_background(
        &self,
        pass: BackgroundPass,
        read_model: Option<&str>,
        now_ms: u64,
    ) -> bool {
        !self.driver.has_released_response()
            && self.admits(
                HttpSlotUse {
                    class: HttpSlotClass::Background(pass),
                    read_model_organization: read_model,
                },
                now_ms,
            )
    }

    /// Whether an authenticated operation may start, without asking for it.
    pub(crate) fn admits(&self, slot: HttpSlotUse<'_>, now_ms: u64) -> bool {
        self.driver
            .admit_slot(slot, true, self.session_gate(), now_ms)
            .is_ok()
    }

    /// Whether a foreground read could start now, for status reports.
    pub(crate) fn can_start_foreground_concurrent(&self) -> bool {
        self.can_start_authenticated(FOREGROUND_READ)
    }

    /// Remaining foreground HTTP slots that a parallel policy-history read may
    /// occupy at `now_ms` without exceeding `MAX_FOREGROUND_CONCURRENT_HTTP` or
    /// violating an active exclusive drain lease.
    pub(crate) fn available_parallel_foreground_slots(&self, now_ms: u64) -> usize {
        if !self.admits(FOREGROUND_READ, now_ms) {
            return 0;
        }
        let fg_count = self
            .driver
            .ops()
            .filter(|op| op.slot_use().class == HttpSlotClass::ForegroundConcurrent)
            .count();
        MAX_FOREGROUND_CONCURRENT_HTTP.saturating_sub(fg_count)
    }

    /// Whether an exclusive workflow could start now, for status reports.
    pub(crate) fn can_start_exclusive(&self) -> bool {
        self.can_start_authenticated(EXCLUSIVE_WORKFLOW)
    }

    fn can_start_authenticated(&self, slot: HttpSlotUse<'_>) -> bool {
        self.engine.lifecycle() == SyncEngineLifecycle::Active
            && self.engine.session().is_some()
            && self.admits(slot, self.driver.last_now_ms())
    }

    /// Asks whether a workflow may go on: before its first step, and again once it
    /// has a request. A refused exclusive workflow holds new work back until it
    /// gets its turn or stops asking.
    pub(crate) fn admit_foreground(
        &mut self,
        policy: WorkflowExecutionPolicy,
        read_model_organization: Option<&str>,
        sends_request: bool,
        now_ms: u64,
    ) -> Result<(), (&'static str, String)> {
        let gate = self.session_gate();
        self.driver
            .request_workflow(policy, read_model_organization, sends_request, gate, now_ms)
            .map_err(slot_refusal)
    }

    /// Checks that a foreground read may use the session, and loads the sync
    /// pauses that decide which documents and containers it may touch.
    pub(crate) fn ensure_read_session<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
    ) -> Result<(), (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(crate::cmd_errors::sync_err)?;
        if self.engine.session().is_none() {
            return Err((
                "sync_unauthenticated",
                "sync session is required before starting HTTP workflows".to_owned(),
            ));
        }
        if matches!(
            self.engine.pause_read_state(),
            OrganizationSyncPauseRead::Unread
        ) {
            let mut storage = HostStoragePort::new(host);
            load_org_pauses_from_storage(&mut storage, &mut self.engine);
        }
        Ok(())
    }

    fn admit_foreground_http(
        &mut self,
        op: PendingHttpOp,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) -> Result<u64, (&'static str, String)> {
        let Some(policy @ WorkflowExecutionPolicy::ForegroundConcurrent { .. }) =
            op.foreground_policy()
        else {
            return Err((
                "sync_error",
                "only a foreground read takes its slot with a request".to_owned(),
            ));
        };
        self.admit_foreground(policy, op.slot_use().read_model_organization, true, now_ms)?;
        let request_id = op.request_id();
        self.driver.transition(DriverEvent::StartHttp(op), effects);
        Ok(request_id)
    }

    /// Like [`Self::start_foreground_http`], returning any outbound
    /// transparency pin-preparation error directly to the caller.
    pub(crate) fn try_start_foreground_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: PendingHttpOp,
        request: HttpRequest,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) -> Result<Result<(), tearleads_engine::sync::SyncError>, (&'static str, String)> {
        let request_id = self.admit_foreground_http(op, now_ms, effects)?;
        Ok(self.try_emit_send_http(host, request_id, request, effects))
    }

    /// Takes a slot for a foreground read and sends its first request. The read
    /// comes here with the request in hand, so one that can answer from local
    /// state never waits for a slot.
    pub(crate) fn start_foreground_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: PendingHttpOp,
        request: HttpRequest,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) -> Result<(), (&'static str, String)> {
        let request_id = self.admit_foreground_http(op, now_ms, effects)?;
        self.emit_send_http(host, request_id, request, effects);
        Ok(())
    }

    /// Admits and starts a background exclusive remote tape according to `on_busy`.
    pub(crate) fn start_background_exclusive_tape<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        spec: RemoteTapeSpec,
        policy: WorkflowExecutionPolicy,
        now_ms: u64,
        on_busy: BusySlot,
    ) -> Option<(Vec<HostEffect>, Option<serde_json::Value>)> {
        if on_busy == BusySlot::Defer && !self.admits(EXCLUSIVE_WORKFLOW, now_ms) {
            return None;
        }
        if self.admit_foreground(policy, None, false, now_ms).is_err() {
            return None;
        }
        Some(self.start_remote_tape(
            host,
            RemoteWorkflowStart {
                spec,
                now_ms,
                now_iso: format_epoch_ms_iso(now_ms),
                claim_token_digest: None,
            },
            TapeSlot::Exclusive,
        ))
    }

    pub(crate) fn session_user_id(&self) -> Option<String> {
        self.engine.session().map(|s| s.user_id.clone())
    }
}

/// Message of a read refused because its read model is already being read. The
/// status still reports that reads can start, so the caller has to know that
/// this one waits for a single request to end.
pub(crate) const READ_MODEL_BUSY_MESSAGE: &str =
    "another sync HTTP operation is already in flight for the same read model";

fn slot_refusal(refusal: HttpSlotRefusal) -> (&'static str, String) {
    let message = match refusal {
        HttpSlotRefusal::Session => "the session is being renewed",
        HttpSlotRefusal::ReadModelBusy => READ_MODEL_BUSY_MESSAGE,
        _ => "another sync HTTP operation is already in flight",
    };
    ("sync_http_busy", message.to_owned())
}
