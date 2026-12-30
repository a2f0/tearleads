//! Results for foreground workflows that end without their answer.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_engine::json_obj;

use crate::host_bridge::EngineHostCallbacks;
use crate::org::commands_remote_rotation_marker::clean_up_unfinished_run;
use crate::remote::remote_tape::RemoteWorkflowOpState;
use crate::sync::sync_effects::PendingHttpOp;
use crate::sync::sync_runtime::WasmSyncRuntime;

/// Why a foreground workflow ends without its answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CancelReason {
    /// Sync went offline or signed out.
    Stopped,
    /// The server refused the session, whose renewal the workflow would delay.
    SessionRefused,
    /// A backup has replaced the rows that the workflow read.
    Restored,
}

impl CancelReason {
    const fn message(self) -> &'static str {
        match self {
            Self::Stopped => "sync logged out while request was in flight",
            Self::SessionRefused => "the session is being renewed",
            Self::Restored => "a backup was restored while the request was in flight",
        }
    }

    const fn error_code(self, server_may_have_committed: bool) -> &'static str {
        match self {
            Self::Stopped if server_may_have_committed => "logout_cancelled_outcome_unknown",
            Self::Stopped => "logout_cancelled",
            Self::SessionRefused => "session_refresh_required",
            // As for every workflow that finds other rows than it started with.
            Self::Restored if server_may_have_committed => "replay_diverged_outcome_unknown",
            Self::Restored => "replay_diverged",
        }
    }
}

/// Failed result of a foreground workflow that ends without its answer, or
/// `None` for background work.
///
/// Also cleans up any clearly refused pre-committed device enrollment state on
/// a cancelled tape workflow; pre-commits whose `PUT` is still in flight or may
/// have been committed are left intact.
pub(crate) fn cancel_workflow<H: EngineHostCallbacks>(
    host: &H,
    op: PendingHttpOp,
    reason: CancelReason,
    effects: &mut Vec<HostEffect>,
) -> Option<Value> {
    let op = op.into_inner();
    if let PendingHttpOp::RemoteWorkflow(ref wf) = op
        && let RemoteWorkflowOpState::Tape(st) = wf.as_ref()
    {
        clean_up_unfinished_run(host, &st.run, effects);
    }
    let error = reason.message();
    match op {
        PendingHttpOp::RemoteWorkflow(r) if r.is_background() => None,
        PendingHttpOp::RemoteWorkflow(r) => {
            let committed = r.server_may_have_committed();
            Some(json_obj! {
                "kind": r.workflow_kind(),
                "operation": r.operation_name(),
                "requestId": r.workflow_id(),
                "ok": false,
                "error": error,
                "errorCode": reason.error_code(committed),
                "serverMayHaveCommitted": committed,
            })
        }
        PendingHttpOp::MintWsTicket { .. }
        | PendingHttpOp::ParentLanePage(_)
        | PendingHttpOp::DocumentLanePage(_)
        | PendingHttpOp::IntentReplay(_)
        | PendingHttpOp::DocumentSync(_)
        | PendingHttpOp::AttachmentSync(_)
        | PendingHttpOp::SignedRead(_)
        | PendingHttpOp::RefreshOrganizationMemberships { .. }
        | PendingHttpOp::Logout { .. }
        | PendingHttpOp::TransparencyFollowup(_) => None,
    }
}

impl WasmSyncRuntime {
    /// Removes the first matching in-flight HTTP operation and evicts any
    /// captured `transparency_in_flight` request state bound to it.
    pub(crate) fn take_http_op_where(
        &mut self,
        pred: impl FnMut(&PendingHttpOp) -> bool,
    ) -> Option<PendingHttpOp> {
        let op = self.driver.take_http_where(pred)?;
        let _ = self.transparency_in_flight.remove(&op.request_id());
        Some(op)
    }

    /// Stops an operation that wants another request while the session waits for
    /// its renewal, since the server would refuse it. `first_id` is the first
    /// request ID this turn could have handed out.
    pub(crate) fn stop_refused_follow_up<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        first_id: u64,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let op = self.driver.take_refused_follow_up(
            self.session_renewal.is_pending(),
            first_id,
            effects,
        )?;
        let _ = self.transparency_in_flight.remove(&op.request_id());
        if !self.claim_cancelled_policy_history_slot(&op, Some(effects)) {
            return None;
        }
        self.requeue_interrupted_op(host, op, effects)
            .and_then(|op| cancel_workflow(host, op, CancelReason::SessionRefused, effects))
    }
}
