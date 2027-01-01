//! RPC handler for `tearleads.viewmodels.v1.SliceViewModelService`.

use tearleads_proto::viewmodels::v1 as proto;
use tearleads_proto::{WireEnum, forward_rpcs, read_variant, wire_enums, write_variant};

use super::{invalid, slices_history, slices_queues};
use crate::ViewModelError;
use crate::slices::documents::{
    ContactAddressEvent, ContactAddressState, FieldEntries, transition_contact_address_creation,
};
use crate::slices::org_contacts::{
    OrgRosterNamesEvent, OrgRosterNamesState, RosterBindingsSource, RosterHydrationEvent,
    RosterHydrationState, SelfContactEvent, SelfContactStatus,
    transition_organization_roster_names, transition_roster_profile_hydration,
    transition_self_contact_identity,
};

wire_enums! {
    SelfContactStatus = proto::SelfContactStatus { Pending, Failed, Absent, Ready, Refreshing };
    RosterBindingsSource = proto::RosterBindingsSource { None, KeepState, UseEvent };
}

pub(crate) struct SliceViewModelHandler;

fn from_field_entries(entries: Vec<proto::StringFieldEntry>) -> FieldEntries {
    entries.into_iter().map(|e| (e.key, e.value)).collect()
}

fn to_field_entries(entries: FieldEntries) -> Vec<proto::StringFieldEntry> {
    entries
        .into_iter()
        .map(|(key, value)| proto::StringFieldEntry { key, value })
        .collect()
}

impl proto::SliceViewModelServiceHandler for SliceViewModelHandler {
    type Error = ViewModelError;

    forward_rpcs! {
        proto;
        transition_document_history(TransitionDocumentHistoryRequest)
            -> TransitionDocumentHistoryResponse
            = slices_history::handle_document_history;
        transition_document_history_copy(TransitionDocumentHistoryCopyRequest)
            -> TransitionDocumentHistoryCopyResponse
            = slices_history::handle_document_history_copy;
        transition_document_history_restore(TransitionDocumentHistoryRestoreRequest)
            -> TransitionDocumentHistoryRestoreResponse
            = slices_history::handle_document_history_restore;
        transition_document_history_verification(TransitionDocumentHistoryVerificationRequest)
            -> TransitionDocumentHistoryVerificationResponse
            = slices_history::handle_document_history_verification;
        transition_queue_read(TransitionQueueReadRequest) -> TransitionQueueReadResponse
            = slices_queues::handle_queue_read;
        transition_queue_read_loop(TransitionQueueReadLoopRequest)
            -> TransitionQueueReadLoopResponse
            = |request| slices_queues::handle_queue_read_loop(&request);
        transition_explorer_upload_item(TransitionExplorerUploadItemRequest)
            -> TransitionExplorerUploadItemResponse
            = slices_queues::handle_explorer_upload_item;
        transition_document_summary_load(TransitionDocumentSummaryLoadRequest)
            -> TransitionDocumentSummaryLoadResponse
            = slices_queues::handle_document_summary_load;
        transition_document_summary_directory(TransitionDocumentSummaryDirectoryRequest)
            -> TransitionDocumentSummaryDirectoryResponse
            = slices_queues::handle_document_summary_directory;
    }

    fn transition_contact_address_creation(
        &self,
        req: proto::TransitionContactAddressCreationRequest,
    ) -> Result<proto::TransitionContactAddressCreationResponse, Self::Error> {
        let current = read_variant!(req.status, proto::ContactAddressStatus => ContactAddressState {
            Creating, Refused,
            Unconfirmed { id: req.current_id, fields: from_field_entries(req.current_fields) },
            Identified { id: req.current_id, fields: from_field_entries(req.current_fields) },
            Updating {
                id: req.current_id,
                fields: from_field_entries(req.current_fields),
                patch: from_field_entries(req.current_patch),
            },
        });
        let event = read_variant!(
            req.event_kind,
            proto::ContactAddressEventKind => ContactAddressEvent {
                Refused, Retry,
                Returned { id: req.event_id, fields: from_field_entries(req.event_fields) },
                Reconciled { exists: req.event_exists },
                Edit { fields: from_field_entries(req.event_fields) },
                Saved,
            }
        );
        let (next, changed) = transition_contact_address_creation(current, event);
        let mut reply = proto::TransitionContactAddressCreationResponse {
            changed,
            ..proto::TransitionContactAddressCreationResponse::default()
        };
        write_variant!(reply, next, ContactAddressState => proto::ContactAddressStatus {
            Creating, Refused,
            Unconfirmed { id, fields: to_field_entries(fields) },
            Identified { id, fields: to_field_entries(fields) },
            Updating { id, fields: to_field_entries(fields), patch: to_field_entries(patch) },
        });
        Ok(reply)
    }

    fn transition_self_contact_identity(
        &self,
        req: proto::TransitionSelfContactIdentityRequest,
    ) -> Result<proto::TransitionSelfContactIdentityResponse, Self::Error> {
        let current = SelfContactStatus::from_wire(req.status)?;
        let event = read_variant!(req.event_kind, proto::SelfContactEventKind => SelfContactEvent {
            Started { same_source: req.same_source, preserve: req.preserve },
            Resolved { same_request: req.same_request },
            Failed { same_request: req.same_request },
            Absent,
        });
        let (next, preserve_state_authority, changed) =
            transition_self_contact_identity(current, event);
        let status = next.to_wire();
        Ok(proto::TransitionSelfContactIdentityResponse {
            status,
            preserve_state_authority,
            changed,
        })
    }

    fn transition_organization_roster_names(
        &self,
        req: proto::TransitionOrganizationRosterNamesRequest,
    ) -> Result<proto::TransitionOrganizationRosterNamesResponse, Self::Error> {
        let current = read_variant!(req.status, proto::OrgRosterNamesStatus => OrgRosterNamesState {
            Inactive,
            Loading { scope_key: req.current_scope_key },
            Failed { scope_key: req.current_scope_key },
            Ready { scope_key: req.current_scope_key },
        });
        let event = read_variant!(
            req.event_kind,
            proto::OrgRosterNamesEventKind => OrgRosterNamesEvent {
                ScopeChanged { scope_key: req.event_scope_key },
                Loaded {
                    scope_key: req
                        .event_scope_key
                        .ok_or_else(|| invalid("loaded event requires event_scope_key"))?,
                    has_directory: req.event_has_directory,
                },
                Failed {
                    scope_key: req
                        .event_scope_key
                        .ok_or_else(|| invalid("failed event requires event_scope_key"))?,
                },
            }
        );
        let (next, use_event_payload, changed) =
            transition_organization_roster_names(current, event);
        let mut reply = proto::TransitionOrganizationRosterNamesResponse {
            use_event_payload,
            changed,
            ..proto::TransitionOrganizationRosterNamesResponse::default()
        };
        write_variant!(reply, next, OrgRosterNamesState => proto::OrgRosterNamesStatus {
            Inactive,
            Loading { scope_key },
            Failed { scope_key },
            Ready { scope_key },
        });
        Ok(reply)
    }

    fn transition_roster_profile_hydration(
        &self,
        req: proto::TransitionRosterProfileHydrationRequest,
    ) -> Result<proto::TransitionRosterProfileHydrationResponse, Self::Error> {
        let current = read_variant!(
            req.status,
            proto::RosterHydrationStatus => RosterHydrationState {
                Disabled, Idle, AwaitingContainer,
                Running {
                    attempt: req.current_attempt,
                    containers_changed: req.current_containers_changed,
                },
                WaitingBusy { attempt: req.current_attempt },
                Done,
            }
        );
        let event = read_variant!(
            req.event_kind,
            proto::RosterHydrationEventKind => RosterHydrationEvent {
                ProfilesMissing { has_bindings: req.event_has_bindings },
                ContainersChanged, ContainerMissing, Finished, Busy, BusyPauseEnded,
            }
        );
        let (next, src, changed) = transition_roster_profile_hydration(current, event);
        let bindings_source = src.to_wire();
        let mut reply = proto::TransitionRosterProfileHydrationResponse {
            bindings_source,
            changed,
            ..proto::TransitionRosterProfileHydrationResponse::default()
        };
        write_variant!(reply, next, RosterHydrationState => proto::RosterHydrationStatus {
            Disabled, Idle, AwaitingContainer,
            Running { attempt, containers_changed },
            WaitingBusy { attempt },
            Done,
        });
        Ok(reply)
    }
}
