//! Results for foreground workflows that end without their answer.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_engine::json_obj;

use crate::commands_remote_rotation_marker::clean_up_unfinished_run;
use crate::host_bridge::EngineHostCallbacks;
use crate::remote_tape::RemoteWorkflowOpState;
use crate::sync_effects::PendingHttpOp;
use crate::sync_runtime::WasmSyncRuntime;

/// Why a foreground workflow ends without its answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CancelReason {
    /// Sync went offline or signed out.
    Stopped,
    /// The server refused the session, whose renewal the workflow would delay.
    SessionRefused,
    /// Another user signed in.
    UserChanged,
    /// A backup has replaced the rows that the workflow read.
    Restored,
}

impl CancelReason {
    const fn message(self) -> &'static str {
        match self {
            Self::Stopped => "sync logged out while request was in flight",
            Self::SessionRefused => "the session is being renewed",
            Self::UserChanged => "active session user changed mid-flight",
            Self::Restored => "a backup was restored while the request was in flight",
        }
    }

    const fn error_code(self, server_may_have_committed: bool) -> &'static str {
        match self {
            Self::Stopped if server_may_have_committed => "logout_cancelled_outcome_unknown",
            Self::Stopped => "logout_cancelled",
            Self::SessionRefused => "session_refresh_required",
            Self::UserChanged => "session_user_changed",
            // As for every workflow that finds other rows than it started with.
            Self::Restored if server_may_have_committed => "replay_diverged_outcome_unknown",
            Self::Restored => "replay_diverged",
        }
    }
}

impl PendingHttpOp {
    /// Whether this is a foreground read whose result carries no error code, so
    /// that a refused session has to be told by its message. A read of a
    /// document deleted meanwhile reports the deletion instead.
    pub(crate) const fn reports_refused_session_by_message(&self) -> bool {
        match self {
            Self::DocumentPullPage(op) => !op.cancelled,
            Self::DocumentAttachmentsList(op) => !op.cancelled,
            Self::PurgeProofFetch(_) | Self::ContainerProjectionsQuery(_) => true,
            _ => false,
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
    if let PendingHttpOp::RemoteWorkflow(ref wf) = op
        && let RemoteWorkflowOpState::Tape(st) = wf.as_ref()
    {
        clean_up_unfinished_run(host, &st.run, effects);
    }
    let error = reason.message();
    match op {
        PendingHttpOp::DocumentPullPage(p) => Some(json_obj! {
            "kind": "documentPullPage",
            "requestId": p.request_id,
            "ok": false,
            "error": error,
        }),
        PendingHttpOp::PurgeProofFetch(p) => Some(json_obj! {
            "kind": "purgeProofFetch",
            "requestId": p.request_id,
            "ok": false,
            "documentId": p.document_id,
            "error": error,
        }),
        PendingHttpOp::ContainerProjectionsQuery(p) => Some(json_obj! {
            "kind": "containerProjectionsQuery",
            "requestId": p.workflow_request_id,
            "ok": false,
            "error": error,
        }),
        PendingHttpOp::DocumentAttachmentsList(p) => Some(json_obj! {
            "kind": "documentAttachmentsList",
            "requestId": p.request_id,
            "ok": false,
            "documentId": p.document_id,
            "error": error,
        }),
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
        | PendingHttpOp::Logout { .. } => None,
    }
}

impl WasmSyncRuntime {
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
        self.requeue_interrupted_op(host, op, effects)
            .and_then(|op| cancel_workflow(host, op, CancelReason::SessionRefused, effects))
    }
}
