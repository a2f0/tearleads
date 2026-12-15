//! Identity, organization, session, and keyring RPC handlers for
//! `tearleads.client.v1.ClientSubsystemsService`.

use tearleads_proto::client::v1::{
    DeferredEnrollmentRetryEventKind as ProtoRetryEvent,
    DeferredEnrollmentRetryStatus as ProtoRetryStatus, EncryptionKeyScopeMessage,
    HeldHeadEventKind as ProtoHeldHeadEvent, HeldHeadStatus as ProtoHeldHeadStatus,
    OrganizationCreationStatus as ProtoOrgStatus, PairingSessionEventKind as ProtoPairingEvent,
    PairingSessionStatus as ProtoPairingStatus, TransitionDeferredEnrollmentRetryRequest,
    TransitionDeferredEnrollmentRetryResponse, TransitionHeldHeadRequest,
    TransitionHeldHeadResponse, TransitionOrganizationCreationRequest,
    TransitionOrganizationCreationResponse, TransitionPairingSessionRequest,
    TransitionPairingSessionResponse, TransitionUserEncryptionKeysRequest,
    TransitionUserEncryptionKeysResponse, UserEncryptionKeysEventKind as ProtoKeysEvent,
    UserEncryptionKeysStatus as ProtoKeysStatus,
};

use crate::ClientError;
use crate::subsystems::identity::{
    DeferredEnrollmentRetryEvent, DeferredEnrollmentRetryState, HeldHeadStatus,
    OrganizationCreationOutcome, OrganizationCreationStatus, PairingSessionEvent,
    PairingSessionState, transition_deferred_enrollment_retry, transition_held_head,
    transition_organization_creation, transition_pairing_session,
};
use crate::subsystems::keyring::{
    EncryptionKeyScope, UserEncryptionKeysEventKind, UserEncryptionKeysStatus,
    transition_user_encryption_keys,
};

fn invalid(msg: &str) -> ClientError {
    ClientError::InvalidArgument(msg.to_owned())
}

pub(crate) fn handle_held_head(
    req: TransitionHeldHeadRequest,
) -> Result<TransitionHeldHeadResponse, ClientError> {
    let current = match ProtoHeldHeadStatus::try_from(req.status) {
        Ok(ProtoHeldHeadStatus::Disabled) => HeldHeadStatus::Disabled,
        Ok(ProtoHeldHeadStatus::Eligible) => HeldHeadStatus::Eligible,
        Ok(ProtoHeldHeadStatus::HeldSent) => HeldHeadStatus::HeldSent,
        _ => return Err(invalid("invalid HeldHeadStatus")),
    };
    let held_loaded = match ProtoHeldHeadEvent::try_from(req.event_kind) {
        Ok(ProtoHeldHeadEvent::HeldLoaded) => true,
        Ok(ProtoHeldHeadEvent::HeldMissing) => false,
        _ => return Err(invalid("invalid HeldHeadEventKind")),
    };
    let (next, changed) = transition_held_head(current, held_loaded);
    let status = match next {
        HeldHeadStatus::Disabled => ProtoHeldHeadStatus::Disabled,
        HeldHeadStatus::Eligible => ProtoHeldHeadStatus::Eligible,
        HeldHeadStatus::HeldSent => ProtoHeldHeadStatus::HeldSent,
    };
    Ok(TransitionHeldHeadResponse {
        status: status.into(),
        changed,
    })
}

pub(crate) fn handle_organization_creation(
    req: &TransitionOrganizationCreationRequest,
) -> Result<TransitionOrganizationCreationResponse, ClientError> {
    #[cfg(not(feature = "billing"))]
    if req.native_subscription_restore {
        return Err(invalid(
            "native_subscription_restore is unavailable in this build",
        ));
    }
    let current = match ProtoOrgStatus::try_from(req.status) {
        Ok(ProtoOrgStatus::Pending) => OrganizationCreationStatus::Pending,
        Ok(ProtoOrgStatus::Refused) => OrganizationCreationStatus::Refused,
        Ok(ProtoOrgStatus::StaleUserKeyEpoch) => OrganizationCreationStatus::StaleUserKeyEpoch,
        Ok(ProtoOrgStatus::Received) => OrganizationCreationStatus::Received,
        _ => return Err(invalid("invalid OrganizationCreationStatus")),
    };
    let (next, changed) = transition_organization_creation(
        current,
        &OrganizationCreationOutcome {
            same_request: req.same_request,
            has_result: req.has_result,
            result_ok: req.result_ok,
            result_is_http: req.result_is_http,
            http_status: req.http_status,
            error_code: &req.error_code,
            replaces_organization: req.replaces_organization,
            #[cfg(feature = "billing")]
            native_subscription_restore: req.native_subscription_restore,
        },
    );
    let status = match next {
        OrganizationCreationStatus::Pending => ProtoOrgStatus::Pending,
        OrganizationCreationStatus::Refused => ProtoOrgStatus::Refused,
        OrganizationCreationStatus::StaleUserKeyEpoch => ProtoOrgStatus::StaleUserKeyEpoch,
        OrganizationCreationStatus::Received => ProtoOrgStatus::Received,
    };
    Ok(TransitionOrganizationCreationResponse {
        status: status.into(),
        changed,
    })
}

pub(crate) fn handle_deferred_enrollment_retry(
    req: TransitionDeferredEnrollmentRetryRequest,
) -> Result<TransitionDeferredEnrollmentRetryResponse, ClientError> {
    let current = match ProtoRetryStatus::try_from(req.status) {
        Ok(ProtoRetryStatus::Idle) => DeferredEnrollmentRetryState::Idle,
        Ok(ProtoRetryStatus::Waiting) => DeferredEnrollmentRetryState::Waiting {
            attempt: req.current_attempt,
            request_id: req.current_request_id,
            scope_key: req.current_scope_key,
        },
        Ok(ProtoRetryStatus::Retrying) => DeferredEnrollmentRetryState::Retrying {
            attempt: req.current_attempt,
            request_id: req.current_request_id,
            scope_key: req.current_scope_key,
        },
        Ok(ProtoRetryStatus::Disposed) => DeferredEnrollmentRetryState::Disposed,
        _ => return Err(invalid("invalid DeferredEnrollmentRetryStatus")),
    };
    let event = match ProtoRetryEvent::try_from(req.event_kind) {
        Ok(ProtoRetryEvent::Schedule) => DeferredEnrollmentRetryEvent::Schedule {
            max_attempts: req.max_attempts,
            next_request_id: req.next_request_id,
            scope_key: req.event_scope_key,
        },
        Ok(ProtoRetryEvent::TimerFired) => DeferredEnrollmentRetryEvent::TimerFired {
            request_id: req.event_request_id,
        },
        Ok(ProtoRetryEvent::RetrySettled) => DeferredEnrollmentRetryEvent::RetrySettled {
            max_attempts: req.max_attempts,
            next_request_id: req.next_request_id,
            request_id: req.event_request_id,
            retry_again: req.retry_again,
        },
        Ok(ProtoRetryEvent::Reset) => DeferredEnrollmentRetryEvent::Reset,
        Ok(ProtoRetryEvent::Dispose) => DeferredEnrollmentRetryEvent::Dispose,
        _ => return Err(invalid("invalid DeferredEnrollmentRetryEventKind")),
    };
    let (next, changed) = transition_deferred_enrollment_retry(current, event);
    let (status, attempt, request_id, scope_key) = match next {
        DeferredEnrollmentRetryState::Idle => (ProtoRetryStatus::Idle, 0, 0.0, String::new()),
        DeferredEnrollmentRetryState::Waiting {
            attempt,
            request_id,
            scope_key,
        } => (ProtoRetryStatus::Waiting, attempt, request_id, scope_key),
        DeferredEnrollmentRetryState::Retrying {
            attempt,
            request_id,
            scope_key,
        } => (ProtoRetryStatus::Retrying, attempt, request_id, scope_key),
        DeferredEnrollmentRetryState::Disposed => {
            (ProtoRetryStatus::Disposed, 0, 0.0, String::new())
        }
    };
    Ok(TransitionDeferredEnrollmentRetryResponse {
        status: status.into(),
        attempt,
        request_id,
        scope_key,
        changed,
    })
}

pub(crate) fn handle_pairing_session(
    req: TransitionPairingSessionRequest,
) -> Result<TransitionPairingSessionResponse, ClientError> {
    let current = match ProtoPairingStatus::try_from(req.status) {
        Ok(ProtoPairingStatus::Pending) => PairingSessionState::Pending,
        Ok(ProtoPairingStatus::Approved) => PairingSessionState::Approved,
        Ok(ProtoPairingStatus::Finishing) => PairingSessionState::Finishing {
            cancel_requested: req.cancel_requested,
        },
        _ => return Err(invalid("invalid PairingSessionStatus")),
    };
    let event = match ProtoPairingEvent::try_from(req.event_kind) {
        Ok(ProtoPairingEvent::Approve) => PairingSessionEvent::Approve,
        Ok(ProtoPairingEvent::BeginFinish) => PairingSessionEvent::BeginFinish,
        Ok(ProtoPairingEvent::FinishFailed) => PairingSessionEvent::FinishFailed,
        Ok(ProtoPairingEvent::RequestCancel) => PairingSessionEvent::RequestCancel,
        _ => return Err(invalid("invalid PairingSessionEventKind")),
    };
    let (next, use_event_approved, changed) = transition_pairing_session(current, event);
    let (status, cancel_requested) = match next {
        PairingSessionState::Pending => (ProtoPairingStatus::Pending, false),
        PairingSessionState::Approved => (ProtoPairingStatus::Approved, false),
        PairingSessionState::Finishing { cancel_requested } => {
            (ProtoPairingStatus::Finishing, cancel_requested)
        }
    };
    Ok(TransitionPairingSessionResponse {
        status: status.into(),
        cancel_requested,
        use_event_approved,
        changed,
    })
}

fn decode_scope(msg: Option<EncryptionKeyScopeMessage>) -> EncryptionKeyScope {
    msg.map_or_else(EncryptionKeyScope::default, |s| EncryptionKeyScope {
        database_id: s.database_id,
        root_fingerprint: s.root_fingerprint,
        user_id: s.user_id,
    })
}

fn encode_scope(scope: EncryptionKeyScope) -> EncryptionKeyScopeMessage {
    EncryptionKeyScopeMessage {
        database_id: scope.database_id,
        root_fingerprint: scope.root_fingerprint,
        user_id: scope.user_id,
    }
}

pub(crate) fn handle_user_encryption_keys(
    req: TransitionUserEncryptionKeysRequest,
) -> Result<TransitionUserEncryptionKeysResponse, ClientError> {
    let current_status = match ProtoKeysStatus::try_from(req.status) {
        Ok(ProtoKeysStatus::Unhydrated) => UserEncryptionKeysStatus::Unhydrated,
        Ok(ProtoKeysStatus::Unenrolled) => UserEncryptionKeysStatus::Unenrolled,
        Ok(ProtoKeysStatus::Enrolled) => UserEncryptionKeysStatus::Enrolled,
        Ok(ProtoKeysStatus::Removed) => UserEncryptionKeysStatus::Removed,
        Ok(ProtoKeysStatus::Disposed) => UserEncryptionKeysStatus::Disposed,
        _ => return Err(invalid("invalid UserEncryptionKeysStatus")),
    };
    let event_kind = match ProtoKeysEvent::try_from(req.event_kind) {
        Ok(ProtoKeysEvent::SetScope) => UserEncryptionKeysEventKind::SetScope,
        Ok(ProtoKeysEvent::AdoptEnrolled) => UserEncryptionKeysEventKind::AdoptEnrolled,
        Ok(ProtoKeysEvent::MarkUnenrolled) => UserEncryptionKeysEventKind::MarkUnenrolled,
        Ok(ProtoKeysEvent::MarkRemoved) => UserEncryptionKeysEventKind::MarkRemoved,
        Ok(ProtoKeysEvent::Dispose) => UserEncryptionKeysEventKind::Dispose,
        _ => return Err(invalid("invalid UserEncryptionKeysEventKind")),
    };
    let out = transition_user_encryption_keys(
        current_status,
        decode_scope(req.current_scope),
        req.current_key_count,
        event_kind,
        decode_scope(req.event_scope),
        req.event_key_count,
        req.keys_equal,
    );
    let status = match out.status {
        UserEncryptionKeysStatus::Unhydrated => ProtoKeysStatus::Unhydrated,
        UserEncryptionKeysStatus::Unenrolled => ProtoKeysStatus::Unenrolled,
        UserEncryptionKeysStatus::Enrolled => ProtoKeysStatus::Enrolled,
        UserEncryptionKeysStatus::Removed => ProtoKeysStatus::Removed,
        UserEncryptionKeysStatus::Disposed => ProtoKeysStatus::Disposed,
    };
    Ok(TransitionUserEncryptionKeysResponse {
        status: status.into(),
        scope: Some(encode_scope(out.scope)),
        use_event_keys: out.use_event_keys,
        changed: out.changed,
    })
}
