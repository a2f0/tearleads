//! RPC handler for `tearleads.viewmodels.v1.SliceViewModelService`.

use tearleads_proto::viewmodels::v1::{
    AttributionPreviousSource as ProtoAttrPrevSource, AttributionReadEventKind as ProtoAttrEvent,
    AttributionReadStatus as ProtoAttrStatus, ContactAddressEventKind as ProtoAddrEvent,
    ContactAddressStatus as ProtoAddrStatus, OrgRosterNamesEventKind as ProtoRosterEvent,
    OrgRosterNamesStatus as ProtoRosterStatus, RosterBindingsSource as ProtoBindingsSource,
    RosterHydrationEventKind as ProtoHydrEvent, RosterHydrationStatus as ProtoHydrStatus,
    SelfContactEventKind as ProtoSelfEvent, SelfContactStatus as ProtoSelfStatus,
    SliceViewModelServiceHandler, StringFieldEntry, TransitionAttributionReadRequest,
    TransitionAttributionReadResponse, TransitionContactAddressCreationRequest,
    TransitionContactAddressCreationResponse, TransitionDocumentHistoryCopyRequest,
    TransitionDocumentHistoryCopyResponse, TransitionDocumentHistoryRequest,
    TransitionDocumentHistoryResponse, TransitionDocumentHistoryRestoreRequest,
    TransitionDocumentHistoryRestoreResponse, TransitionDocumentHistoryVerificationRequest,
    TransitionDocumentHistoryVerificationResponse, TransitionDocumentSummaryDirectoryRequest,
    TransitionDocumentSummaryDirectoryResponse, TransitionDocumentSummaryLoadRequest,
    TransitionDocumentSummaryLoadResponse, TransitionExplorerUploadItemRequest,
    TransitionExplorerUploadItemResponse, TransitionOrganizationRosterNamesRequest,
    TransitionOrganizationRosterNamesResponse, TransitionQueueReadLoopRequest,
    TransitionQueueReadLoopResponse, TransitionQueueReadRequest, TransitionQueueReadResponse,
    TransitionRosterProfileHydrationRequest, TransitionRosterProfileHydrationResponse,
    TransitionSelfContactIdentityRequest, TransitionSelfContactIdentityResponse,
};

use super::{slices_history, slices_queues};
use crate::ViewModelError;
use crate::slices::documents::{
    AttributionPreviousSource, AttributionReadEvent, AttributionReadState, ContactAddressEvent,
    ContactAddressState, FieldEntries, transition_attribution_read,
    transition_contact_address_creation,
};
use crate::slices::org_contacts::{
    OrgRosterNamesEvent, OrgRosterNamesState, RosterBindingsSource, RosterHydrationEvent,
    RosterHydrationState, SelfContactEvent, SelfContactStatus,
    transition_organization_roster_names, transition_roster_profile_hydration,
    transition_self_contact_identity,
};

pub(crate) struct SliceViewModelHandler;

fn invalid(msg: &str) -> ViewModelError {
    ViewModelError::InvalidArgument(msg.to_owned())
}

fn from_field_entries(entries: Vec<StringFieldEntry>) -> FieldEntries {
    entries.into_iter().map(|e| (e.key, e.value)).collect()
}

fn to_field_entries(entries: FieldEntries) -> Vec<StringFieldEntry> {
    entries
        .into_iter()
        .map(|(key, value)| StringFieldEntry { key, value })
        .collect()
}

impl SliceViewModelServiceHandler for SliceViewModelHandler {
    type Error = ViewModelError;

    fn transition_document_history(
        &self,
        request: TransitionDocumentHistoryRequest,
    ) -> Result<TransitionDocumentHistoryResponse, Self::Error> {
        slices_history::handle_document_history(request)
    }

    fn transition_document_history_copy(
        &self,
        request: TransitionDocumentHistoryCopyRequest,
    ) -> Result<TransitionDocumentHistoryCopyResponse, Self::Error> {
        slices_history::handle_document_history_copy(request)
    }

    fn transition_document_history_restore(
        &self,
        request: TransitionDocumentHistoryRestoreRequest,
    ) -> Result<TransitionDocumentHistoryRestoreResponse, Self::Error> {
        slices_history::handle_document_history_restore(request)
    }

    fn transition_document_history_verification(
        &self,
        request: TransitionDocumentHistoryVerificationRequest,
    ) -> Result<TransitionDocumentHistoryVerificationResponse, Self::Error> {
        slices_history::handle_document_history_verification(request)
    }

    fn transition_queue_read(
        &self,
        request: TransitionQueueReadRequest,
    ) -> Result<TransitionQueueReadResponse, Self::Error> {
        slices_queues::handle_queue_read(request)
    }

    fn transition_queue_read_loop(
        &self,
        request: TransitionQueueReadLoopRequest,
    ) -> Result<TransitionQueueReadLoopResponse, Self::Error> {
        slices_queues::handle_queue_read_loop(&request)
    }

    fn transition_explorer_upload_item(
        &self,
        request: TransitionExplorerUploadItemRequest,
    ) -> Result<TransitionExplorerUploadItemResponse, Self::Error> {
        slices_queues::handle_explorer_upload_item(request)
    }

    fn transition_document_summary_load(
        &self,
        request: TransitionDocumentSummaryLoadRequest,
    ) -> Result<TransitionDocumentSummaryLoadResponse, Self::Error> {
        slices_queues::handle_document_summary_load(request)
    }

    fn transition_document_summary_directory(
        &self,
        request: TransitionDocumentSummaryDirectoryRequest,
    ) -> Result<TransitionDocumentSummaryDirectoryResponse, Self::Error> {
        slices_queues::handle_document_summary_directory(request)
    }

    fn transition_attribution_read(
        &self,
        req: TransitionAttributionReadRequest,
    ) -> Result<TransitionAttributionReadResponse, Self::Error> {
        let current = match ProtoAttrStatus::try_from(req.status) {
            Ok(ProtoAttrStatus::Idle) => AttributionReadState::Idle,
            Ok(ProtoAttrStatus::Loading) => AttributionReadState::Loading {
                prior_settled: req.current_prior_settled,
            },
            Ok(ProtoAttrStatus::Unavailable) => AttributionReadState::Unavailable,
            Ok(ProtoAttrStatus::Ready) => AttributionReadState::Ready,
            _ => return Err(invalid("invalid AttributionReadStatus")),
        };
        let event = match ProtoAttrEvent::try_from(req.event_kind) {
            Ok(ProtoAttrEvent::Request) => AttributionReadEvent::Request {
                has_request: req.event_has_request,
                same_scope: req.event_same_scope,
            },
            Ok(ProtoAttrEvent::Failed) => AttributionReadEvent::Failed {
                same_request: req.event_same_request,
                same_scope: req.event_same_scope,
            },
            Ok(ProtoAttrEvent::Loaded) => AttributionReadEvent::Loaded {
                same_request: req.event_same_request,
            },
            _ => return Err(invalid("invalid AttributionReadEventKind")),
        };
        let tr = transition_attribution_read(current, event);
        let (status, next_prior_settled) = match tr.state {
            AttributionReadState::Idle => (ProtoAttrStatus::Idle, false),
            AttributionReadState::Loading { prior_settled } => {
                (ProtoAttrStatus::Loading, prior_settled)
            }
            AttributionReadState::Unavailable => (ProtoAttrStatus::Unavailable, false),
            AttributionReadState::Ready => (ProtoAttrStatus::Ready, false),
        };
        let previous_source = match tr.previous_source {
            AttributionPreviousSource::None => ProtoAttrPrevSource::None,
            AttributionPreviousSource::StateResult => ProtoAttrPrevSource::StateResult,
            AttributionPreviousSource::StatePrevious => ProtoAttrPrevSource::StatePrevious,
        };
        Ok(TransitionAttributionReadResponse {
            status: status.into(),
            next_prior_settled,
            previous_source: previous_source.into(),
            use_event_request: tr.use_event_request,
            use_event_result: tr.use_event_result,
            changed: tr.changed,
        })
    }

    fn transition_contact_address_creation(
        &self,
        req: TransitionContactAddressCreationRequest,
    ) -> Result<TransitionContactAddressCreationResponse, Self::Error> {
        let current = match ProtoAddrStatus::try_from(req.status) {
            Ok(ProtoAddrStatus::Creating) => ContactAddressState::Creating,
            Ok(ProtoAddrStatus::Refused) => ContactAddressState::Refused,
            Ok(ProtoAddrStatus::Unconfirmed) => ContactAddressState::Unconfirmed {
                id: req.current_id,
                fields: from_field_entries(req.current_fields),
            },
            Ok(ProtoAddrStatus::Identified) => ContactAddressState::Identified {
                id: req.current_id,
                fields: from_field_entries(req.current_fields),
            },
            Ok(ProtoAddrStatus::Updating) => ContactAddressState::Updating {
                id: req.current_id,
                fields: from_field_entries(req.current_fields),
                patch: from_field_entries(req.current_patch),
            },
            _ => return Err(invalid("invalid ContactAddressStatus")),
        };
        let event = match ProtoAddrEvent::try_from(req.event_kind) {
            Ok(ProtoAddrEvent::Refused) => ContactAddressEvent::Refused,
            Ok(ProtoAddrEvent::Retry) => ContactAddressEvent::Retry,
            Ok(ProtoAddrEvent::Returned) => ContactAddressEvent::Returned {
                id: req.event_id,
                fields: from_field_entries(req.event_fields),
            },
            Ok(ProtoAddrEvent::Reconciled) => ContactAddressEvent::Reconciled {
                exists: req.event_exists,
            },
            Ok(ProtoAddrEvent::Edit) => ContactAddressEvent::Edit {
                fields: from_field_entries(req.event_fields),
            },
            Ok(ProtoAddrEvent::Saved) => ContactAddressEvent::Saved,
            _ => return Err(invalid("invalid ContactAddressEventKind")),
        };
        let (next, changed) = transition_contact_address_creation(current, event);
        let (status, id, fields, patch) = match next {
            ContactAddressState::Creating => (
                ProtoAddrStatus::Creating,
                String::new(),
                Vec::new(),
                Vec::new(),
            ),
            ContactAddressState::Refused => (
                ProtoAddrStatus::Refused,
                String::new(),
                Vec::new(),
                Vec::new(),
            ),
            ContactAddressState::Unconfirmed { id, fields } => {
                (ProtoAddrStatus::Unconfirmed, id, fields, Vec::new())
            }
            ContactAddressState::Identified { id, fields } => {
                (ProtoAddrStatus::Identified, id, fields, Vec::new())
            }
            ContactAddressState::Updating { id, fields, patch } => {
                (ProtoAddrStatus::Updating, id, fields, patch)
            }
        };
        Ok(TransitionContactAddressCreationResponse {
            status: status.into(),
            id,
            fields: to_field_entries(fields),
            patch: to_field_entries(patch),
            changed,
        })
    }

    fn transition_self_contact_identity(
        &self,
        req: TransitionSelfContactIdentityRequest,
    ) -> Result<TransitionSelfContactIdentityResponse, Self::Error> {
        let current = match ProtoSelfStatus::try_from(req.status) {
            Ok(ProtoSelfStatus::Pending) => SelfContactStatus::Pending,
            Ok(ProtoSelfStatus::Failed) => SelfContactStatus::Failed,
            Ok(ProtoSelfStatus::Absent) => SelfContactStatus::Absent,
            Ok(ProtoSelfStatus::Ready) => SelfContactStatus::Ready,
            Ok(ProtoSelfStatus::Refreshing) => SelfContactStatus::Refreshing,
            _ => return Err(invalid("invalid SelfContactStatus")),
        };
        let event = match ProtoSelfEvent::try_from(req.event_kind) {
            Ok(ProtoSelfEvent::Started) => SelfContactEvent::Started {
                same_source: req.same_source,
                preserve: req.preserve,
            },
            Ok(ProtoSelfEvent::Resolved) => SelfContactEvent::Resolved {
                same_request: req.same_request,
            },
            Ok(ProtoSelfEvent::Failed) => SelfContactEvent::Failed {
                same_request: req.same_request,
            },
            Ok(ProtoSelfEvent::Absent) => SelfContactEvent::Absent,
            _ => return Err(invalid("invalid SelfContactEventKind")),
        };
        let (next, preserve_state_authority, changed) =
            transition_self_contact_identity(current, event);
        let status = match next {
            SelfContactStatus::Pending => ProtoSelfStatus::Pending,
            SelfContactStatus::Failed => ProtoSelfStatus::Failed,
            SelfContactStatus::Absent => ProtoSelfStatus::Absent,
            SelfContactStatus::Ready => ProtoSelfStatus::Ready,
            SelfContactStatus::Refreshing => ProtoSelfStatus::Refreshing,
        };
        Ok(TransitionSelfContactIdentityResponse {
            status: status.into(),
            preserve_state_authority,
            changed,
        })
    }

    fn transition_organization_roster_names(
        &self,
        req: TransitionOrganizationRosterNamesRequest,
    ) -> Result<TransitionOrganizationRosterNamesResponse, Self::Error> {
        let current = match ProtoRosterStatus::try_from(req.status) {
            Ok(ProtoRosterStatus::Inactive) => OrgRosterNamesState::Inactive,
            Ok(ProtoRosterStatus::Loading) => OrgRosterNamesState::Loading {
                scope_key: req.current_scope_key,
            },
            Ok(ProtoRosterStatus::Failed) => OrgRosterNamesState::Failed {
                scope_key: req.current_scope_key,
            },
            Ok(ProtoRosterStatus::Ready) => OrgRosterNamesState::Ready {
                scope_key: req.current_scope_key,
            },
            _ => return Err(invalid("invalid OrgRosterNamesStatus")),
        };
        let event = match ProtoRosterEvent::try_from(req.event_kind) {
            Ok(ProtoRosterEvent::ScopeChanged) => OrgRosterNamesEvent::ScopeChanged {
                scope_key: req.event_scope_key,
            },
            Ok(ProtoRosterEvent::Loaded) => OrgRosterNamesEvent::Loaded {
                scope_key: req
                    .event_scope_key
                    .ok_or_else(|| invalid("loaded event requires event_scope_key"))?,
                has_directory: req.event_has_directory,
            },
            Ok(ProtoRosterEvent::Failed) => OrgRosterNamesEvent::Failed {
                scope_key: req
                    .event_scope_key
                    .ok_or_else(|| invalid("failed event requires event_scope_key"))?,
            },
            _ => return Err(invalid("invalid OrgRosterNamesEventKind")),
        };
        let (next, use_event_payload, changed) =
            transition_organization_roster_names(current, event);
        let (status, scope_key) = match next {
            OrgRosterNamesState::Inactive => (ProtoRosterStatus::Inactive, String::new()),
            OrgRosterNamesState::Loading { scope_key } => (ProtoRosterStatus::Loading, scope_key),
            OrgRosterNamesState::Failed { scope_key } => (ProtoRosterStatus::Failed, scope_key),
            OrgRosterNamesState::Ready { scope_key } => (ProtoRosterStatus::Ready, scope_key),
        };
        Ok(TransitionOrganizationRosterNamesResponse {
            status: status.into(),
            scope_key,
            use_event_payload,
            changed,
        })
    }

    fn transition_roster_profile_hydration(
        &self,
        req: TransitionRosterProfileHydrationRequest,
    ) -> Result<TransitionRosterProfileHydrationResponse, Self::Error> {
        let current = match ProtoHydrStatus::try_from(req.status) {
            Ok(ProtoHydrStatus::Disabled) => RosterHydrationState::Disabled,
            Ok(ProtoHydrStatus::Idle) => RosterHydrationState::Idle,
            Ok(ProtoHydrStatus::AwaitingContainer) => RosterHydrationState::AwaitingContainer,
            Ok(ProtoHydrStatus::Running) => RosterHydrationState::Running {
                attempt: req.current_attempt,
                containers_changed: req.current_containers_changed,
            },
            Ok(ProtoHydrStatus::WaitingBusy) => RosterHydrationState::WaitingBusy {
                attempt: req.current_attempt,
            },
            Ok(ProtoHydrStatus::Done) => RosterHydrationState::Done,
            _ => return Err(invalid("invalid RosterHydrationStatus")),
        };
        let event = match ProtoHydrEvent::try_from(req.event_kind) {
            Ok(ProtoHydrEvent::ProfilesMissing) => RosterHydrationEvent::ProfilesMissing {
                has_bindings: req.event_has_bindings,
            },
            Ok(ProtoHydrEvent::ContainersChanged) => RosterHydrationEvent::ContainersChanged,
            Ok(ProtoHydrEvent::ContainerMissing) => RosterHydrationEvent::ContainerMissing,
            Ok(ProtoHydrEvent::Finished) => RosterHydrationEvent::Finished,
            Ok(ProtoHydrEvent::Busy) => RosterHydrationEvent::Busy,
            Ok(ProtoHydrEvent::BusyPauseEnded) => RosterHydrationEvent::BusyPauseEnded,
            _ => return Err(invalid("invalid RosterHydrationEventKind")),
        };
        let (next, src, changed) = transition_roster_profile_hydration(current, event);
        let (status, attempt, containers_changed) = match next {
            RosterHydrationState::Disabled => (ProtoHydrStatus::Disabled, 0.0, false),
            RosterHydrationState::Idle => (ProtoHydrStatus::Idle, 0.0, false),
            RosterHydrationState::AwaitingContainer => {
                (ProtoHydrStatus::AwaitingContainer, 0.0, false)
            }
            RosterHydrationState::Running {
                attempt,
                containers_changed,
            } => (ProtoHydrStatus::Running, attempt, containers_changed),
            RosterHydrationState::WaitingBusy { attempt } => {
                (ProtoHydrStatus::WaitingBusy, attempt, false)
            }
            RosterHydrationState::Done => (ProtoHydrStatus::Done, 0.0, false),
        };
        let bindings_source = match src {
            RosterBindingsSource::None => ProtoBindingsSource::None,
            RosterBindingsSource::KeepState => ProtoBindingsSource::KeepState,
            RosterBindingsSource::UseEvent => ProtoBindingsSource::UseEvent,
        };
        Ok(TransitionRosterProfileHydrationResponse {
            status: status.into(),
            attempt,
            containers_changed,
            bindings_source: bindings_source.into(),
            changed,
        })
    }
}
