//! Returns interrupted background sync to its queue, so going offline or
//! losing the session mid-request is never recorded as a refusal. Asks again for
//! writes that a waiting move held back.

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::{DocumentSyncFailure, get_document};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::typed_places::has_held_place;
use tearleads_client::repos::waiting_moves::{container_waits_for_move, document_waits_for_move};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;

use crate::auth::enrollment_retry::EnrollmentRetryEvent;
use crate::auth::session_renewal::SessionEvent;
use crate::documents::commands_documents::has_durable_attachment_work;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::org::personal_org_rotation_retry::PersonalOrgRotationEvent;
use crate::remote::remote_tape::RemoteWorkflowOpState;
use crate::sync::sync_effects::{AttachmentSyncOpState, DocumentSyncOpState, PendingHttpOp};
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_runtime::shared_org_rotation_retry::SharedOrgRotationEvent;

impl PendingHttpOp {
    /// Whether a live sync pass was abandoned while its request was in flight.
    pub(crate) fn is_cancelled(&self) -> bool {
        match self.inner() {
            Self::DocumentSync(op) => op.cancelled,
            Self::AttachmentSync(op) => op.cancelled,
            Self::SignedRead(op) => op.cancelled,
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HeldKind {
    Text,
    FolderName,
    Attachments,
}

/// Writes that a pass left unsent because of a waiting move.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct HeldWrites {
    kind: HeldKind,
    local_id: String,
    document_id: String,
}

impl HeldWrites {
    pub(crate) fn of_document(op: &DocumentSyncOpState) -> Option<Self> {
        let kind = if op.machine.app_kind() == CONTAINER_METADATA_APP_KIND {
            HeldKind::FolderName
        } else {
            HeldKind::Text
        };
        op.machine
            .is_held()
            .then(|| Self::new(kind, &op.local_id, &op.document_id))
    }

    pub(crate) fn of_attachments(op: &AttachmentSyncOpState) -> Option<Self> {
        op.machine
            .is_held()
            .then(|| Self::new(HeldKind::Attachments, &op.local_id, &op.document_id))
    }

    fn new(kind: HeldKind, local_id: &str, document_id: &str) -> Self {
        Self {
            kind,
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
        }
    }

    /// A read that fails keeps the writes back.
    fn still_waits<H: EngineHostCallbacks>(
        &self,
        storage: &mut HostStoragePort<'_, H>,
        notes: &str,
    ) -> bool {
        let app_kind = match self.kind {
            HeldKind::FolderName => CONTAINER_METADATA_APP_KIND,
            HeldKind::Text | HeldKind::Attachments => notes,
        };
        match self.kind {
            HeldKind::FolderName => container_waits_for_move(storage, &self.local_id),
            HeldKind::Text | HeldKind::Attachments => {
                document_waits_for_move(storage, &self.local_id, &self.document_id)
            }
        }
        .unwrap_or(true)
            || has_held_place(storage, app_kind, &self.local_id, "").unwrap_or(true)
    }

    /// The note may have been deleted meanwhile.
    fn is_unsent<H: EngineHostCallbacks>(
        &self,
        storage: &mut HostStoragePort<'_, H>,
        notes: &str,
    ) -> bool {
        let app_kind = match self.kind {
            HeldKind::FolderName => CONTAINER_METADATA_APP_KIND,
            HeldKind::Text => notes,
            HeldKind::Attachments => {
                return has_durable_attachment_work(
                    storage,
                    notes,
                    &self.local_id,
                    &self.document_id,
                    &[],
                );
            }
        };
        has_queued_history_updates(storage, app_kind, &self.local_id).unwrap_or(true)
    }
}

impl WasmSyncRuntime {
    pub(crate) fn note_held_writes(&mut self, held: Option<HeldWrites>) {
        if let Some(held) = held
            && !self.held_by_moves.contains(&held)
        {
            self.held_by_moves.push(held);
        }
    }

    /// Asks again for writes whose move is settled, cancelled or gone.
    pub(crate) fn resume_writes_after_moves<H: EngineHostCallbacks>(&mut self, host: &H) {
        if self.held_by_moves.is_empty() {
            return;
        }
        let mut storage = HostStoragePort::new(host);
        let notes = self.engine.config().app_kind.clone();
        for held in std::mem::take(&mut self.held_by_moves) {
            let repair_waiting = held.kind == HeldKind::Attachments
                && self.engine.has_attachment_repair_check(&held.document_id);
            if held.still_waits(&mut storage, &notes) {
                self.held_by_moves.push(held);
            } else if repair_waiting || held.is_unsent(&mut storage, &notes) {
                let HeldWrites {
                    kind,
                    local_id,
                    document_id,
                } = held;
                match kind {
                    HeldKind::Text => self.engine.request_document_sync(local_id, document_id),
                    HeldKind::FolderName => self
                        .engine
                        .request_metadata_document_sync(local_id, document_id),
                    HeldKind::Attachments => {
                        self.engine.request_attachment_sync(local_id, document_id);
                    }
                }
            }
        }
    }

    /// Requeues `op`, or returns it when a caller is waiting for its result.
    pub(crate) fn requeue_interrupted_op<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: PendingHttpOp,
        effects: &mut Vec<HostEffect>,
    ) -> Option<PendingHttpOp> {
        match op.into_inner() {
            PendingHttpOp::ParentLanePage(page) => {
                self.requeue_parent_lane_page(host, *page, effects);
            }
            PendingHttpOp::DocumentLanePage(page) => {
                for lane in page.lanes {
                    self.request_heads_of_hidden_notes(host, &lane);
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
            PendingHttpOp::DocumentSync(mut op) => {
                self.unsettled_deletion_orgs
                    .extend(op.machine.take_unsettled_deletion_orgs());
                if op.cancelled {
                    self.engine.settle_lane(&op.admitted_key, op.admitted_token);
                } else {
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
            }
            PendingHttpOp::AttachmentSync(op) => self.requeue_interrupted_attachment(*op),
            PendingHttpOp::SignedRead(mut op) => {
                let done = op.machine.take_outcome();
                self.pass_on_signed_read(host, host.now_ms(), &done, effects);
                self.engine
                    .scheduler_mut()
                    .settle_interrupted(&op.admitted_key, op.admitted_token);
                self.request_signed_read(op.machine.lane());
            }
            PendingHttpOp::RefreshOrganizationMemberships { .. } => {
                self.memberships.refresh_pending = true;
            }
            PendingHttpOp::MintWsTicket { .. }
            | PendingHttpOp::Logout { .. }
            | PendingHttpOp::TransparencyFollowup(_) => {}
            PendingHttpOp::RemoteWorkflow(op) => {
                if self.session_renewal.in_flight_workflow_id() == Some(op.workflow_id()) {
                    self.session_renewal.apply(SessionEvent::Interrupted);
                } else if self.enrollment_retry.in_flight_workflow_id() == Some(op.workflow_id()) {
                    self.enrollment_retry
                        .apply(EnrollmentRetryEvent::Interrupted);
                } else if self.personal_org_rotation.in_flight_workflow_id()
                    == Some(op.workflow_id())
                {
                    self.personal_org_rotation
                        .apply(PersonalOrgRotationEvent::Interrupted);
                } else if self.shared_org_rotation.in_flight_workflow_id() == Some(op.workflow_id())
                {
                    let _ = self.apply_shared_org_rotation_event(
                        SharedOrgRotationEvent::Interrupted {
                            now_ms: host.now_ms(),
                        },
                        Some(effects),
                    );
                } else {
                    match *op {
                        RemoteWorkflowOpState::OrgReadModel(st) if st.background => {
                            if st.bg_revocation {
                                self.org_read_model_syncs
                                    .enqueue_urgent(&st.organization_id);
                            } else if self.active_organization_id()
                                == Some(st.organization_id.as_str())
                            {
                                self.org_read_model_syncs
                                    .enqueue_hint(&st.organization_id, None);
                            }
                        }
                        RemoteWorkflowOpState::OrganizationCheck(st) => {
                            self.requeue_organization_check(*st);
                        }
                        waiting => {
                            return Some(PendingHttpOp::RemoteWorkflow(Box::new(waiting)));
                        }
                    }
                }
            }
        }
        None
    }

    /// Enqueues an `AttachmentSync` lane for `(local_id, document_id)` when the
    /// synced document still has outbound `document_pending_attachments` rows
    /// and is not blocked by a non-sendable sync failure (preserves backoff).
    pub(crate) fn enqueue_pending_attachments_for_doc<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
    ) {
        let sendable = get_document(storage, app_kind, local_id)
            .ok()
            .flatten()
            .is_some_and(|doc| {
                doc.document_id.as_deref() == Some(document_id)
                    && (matches!(doc.sync_failure, DocumentSyncFailure::None)
                        || doc.sync_failure.is_blob_bytes_missing())
            });
        if !sendable {
            return;
        }
        if list_pending_attachments(storage, local_id).is_ok_and(|rows| !rows.is_empty()) {
            self.engine
                .request_attachment_sync(local_id.to_owned(), document_id.to_owned());
        }
    }

    pub(crate) fn rearm_attachment_repair_if_needed(&mut self, op: &AttachmentSyncOpState) {
        if op.machine.needs_repair_retry() {
            self.engine
                .mark_attachment_repair_check(op.document_id.clone());
        }
    }

    fn requeue_interrupted_attachment(&mut self, op: AttachmentSyncOpState) {
        if op.cancelled {
            self.engine.settle_lane(&op.admitted_key, op.admitted_token);
        } else {
            self.engine
                .scheduler_mut()
                .settle_interrupted(&op.admitted_key, op.admitted_token);
            self.rearm_attachment_repair_if_needed(&op);
            self.engine
                .request_attachment_sync(op.local_id, op.document_id);
        }
    }
}
