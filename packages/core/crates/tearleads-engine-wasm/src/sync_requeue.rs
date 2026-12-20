//! Returns interrupted background sync to its queue, so going offline or
//! losing the session mid-request is never recorded as a refusal.

use tearleads_client::execution::HostEffect;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;

use crate::host_bridge::EngineHostCallbacks;
use crate::remote_tape::RemoteWorkflowOpState;
use crate::session_renewal::SessionEvent;
use crate::sync_effects::PendingHttpOp;
use crate::sync_runtime::WasmSyncRuntime;

impl PendingHttpOp {
    /// Whether a live sync pass was abandoned while its request was in flight.
    pub(crate) const fn is_cancelled(&self) -> bool {
        match self {
            Self::DocumentSync(op) => op.cancelled,
            Self::AttachmentSync(op) => op.cancelled,
            Self::ContainerRestorations(op) => op.cancelled,
            _ => false,
        }
    }
}

impl WasmSyncRuntime {
    /// Requeues `op`, or returns it when a caller is waiting for its result.
    pub(crate) fn requeue_interrupted_op<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: PendingHttpOp,
        effects: &mut Vec<HostEffect>,
    ) -> Option<PendingHttpOp> {
        match op {
            PendingHttpOp::ParentLanePage(page) => {
                self.requeue_parent_lane_page(host, *page, effects);
            }
            PendingHttpOp::DocumentLanePage(page) => {
                for lane in page.lanes {
                    self.engine
                        .scheduler_mut()
                        .settle_interrupted(&lane.admitted_key, lane.admitted_token);
                    self.engine
                        .request_document_lane_crawl(lane.entry.container_id);
                }
            }
            PendingHttpOp::IntentReplay(op) => {
                self.engine
                    .scheduler_mut()
                    .settle_interrupted(&op.admitted_key, op.admitted_token);
                self.engine.request_local_intents_replay();
            }
            PendingHttpOp::DocumentSync(op) => {
                self.engine
                    .scheduler_mut()
                    .settle_interrupted(&op.admitted_key, op.admitted_token);
                if op.machine.app_kind() == CONTAINER_METADATA_APP_KIND {
                    self.engine
                        .request_metadata_document_sync(op.local_id, op.document_id);
                } else {
                    self.engine
                        .request_document_sync(op.local_id, op.document_id);
                }
            }
            PendingHttpOp::AttachmentSync(op) => {
                self.engine
                    .scheduler_mut()
                    .settle_interrupted(&op.admitted_key, op.admitted_token);
                self.engine
                    .request_attachment_sync(op.local_id, op.document_id);
            }
            PendingHttpOp::ContainerRestorations(mut op) => {
                let done = op.machine.take_outcome();
                self.pass_on_restored_containers(host, host.now_ms(), &done, effects);
                self.engine
                    .scheduler_mut()
                    .settle_interrupted(&op.admitted_key, op.admitted_token);
                self.engine.request_container_restorations();
            }
            PendingHttpOp::RefreshOrganizationMemberships { .. } => {
                self.memberships.refresh_pending = true;
            }
            PendingHttpOp::MintWsTicket { .. } | PendingHttpOp::Logout { .. } => {}
            PendingHttpOp::RemoteWorkflow(op) => {
                if self.session_renewal.in_flight_workflow_id() == Some(op.workflow_id()) {
                    self.session_renewal.apply(SessionEvent::Interrupted);
                } else if let RemoteWorkflowOpState::OrgReadModel(st) = *op {
                    if !st.background {
                        return Some(PendingHttpOp::RemoteWorkflow(Box::new(
                            RemoteWorkflowOpState::OrgReadModel(st),
                        )));
                    }
                    self.pending_org_read_model_syncs
                        .insert(st.organization_id, None);
                } else {
                    return Some(PendingHttpOp::RemoteWorkflow(op));
                }
            }
            waiting => return Some(waiting),
        }
        None
    }
}
