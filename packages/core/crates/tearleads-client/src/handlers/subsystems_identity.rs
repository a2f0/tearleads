//! Identity, organization, session, and keyring RPC handlers for
//! `tearleads.client.v1.ClientSubsystemsService`.

use tearleads_proto::client::v1 as proto;
use tearleads_proto::{WireEnum, read_variant, wire_enums, write_variant};

#[cfg(not(feature = "billing"))]
use super::invalid;
use crate::ClientError;
use crate::subsystems::identity::{
    HeldHeadStatus, OrganizationCreationOutcome, OrganizationCreationStatus, PairingSessionEvent,
    PairingSessionState, transition_held_head, transition_organization_creation,
    transition_pairing_session,
};
use crate::subsystems::keyring::{
    EncryptionKeyScope, UserEncryptionKeysEventKind, UserEncryptionKeysStatus,
    transition_user_encryption_keys,
};

wire_enums! {
    HeldHeadStatus = proto::HeldHeadStatus { Disabled, Eligible, HeldSent };
    OrganizationCreationStatus = proto::OrganizationCreationStatus {
        Pending, Refused, StaleUserKeyEpoch, Received,
    };
    UserEncryptionKeysStatus = proto::UserEncryptionKeysStatus {
        Unhydrated, Unenrolled, Enrolled, Removed, Disposed,
    };
    UserEncryptionKeysEventKind = proto::UserEncryptionKeysEventKind {
        SetScope, AdoptEnrolled, MarkUnenrolled, MarkRemoved, Dispose,
    };
}

pub(crate) fn handle_held_head(
    req: proto::TransitionHeldHeadRequest,
) -> Result<proto::TransitionHeldHeadResponse, ClientError> {
    let current = HeldHeadStatus::from_wire(req.status)?;
    let held_loaded = read_variant!(req.event_kind, proto::HeldHeadEventKind {
        HeldLoaded => true,
        HeldMissing => false,
    });
    let (next, changed) = transition_held_head(current, held_loaded);
    let status = next.to_wire();
    Ok(proto::TransitionHeldHeadResponse { status, changed })
}

pub(crate) fn handle_organization_creation(
    req: &proto::TransitionOrganizationCreationRequest,
) -> Result<proto::TransitionOrganizationCreationResponse, ClientError> {
    #[cfg(not(feature = "billing"))]
    if req.native_subscription_restore {
        return Err(invalid(
            "native_subscription_restore is unavailable in this build",
        ));
    }
    let current = OrganizationCreationStatus::from_wire(req.status)?;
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
    let status = next.to_wire();
    Ok(proto::TransitionOrganizationCreationResponse { status, changed })
}

pub(crate) fn handle_pairing_session(
    req: proto::TransitionPairingSessionRequest,
) -> Result<proto::TransitionPairingSessionResponse, ClientError> {
    let current = read_variant!(req.status, proto::PairingSessionStatus => PairingSessionState {
        Pending, Approved,
        Finishing { cancel_requested: req.cancel_requested },
    });
    let event = read_variant!(
        req.event_kind,
        proto::PairingSessionEventKind => PairingSessionEvent {
            Approve, BeginFinish, FinishFailed, RequestCancel,
        }
    );
    let (next, use_event_approved, changed) = transition_pairing_session(current, event);
    let mut reply = proto::TransitionPairingSessionResponse {
        use_event_approved,
        changed,
        ..proto::TransitionPairingSessionResponse::default()
    };
    write_variant!(reply, next, PairingSessionState => proto::PairingSessionStatus {
        Pending, Approved,
        Finishing { cancel_requested },
    });
    Ok(reply)
}

fn decode_scope(msg: Option<proto::EncryptionKeyScopeMessage>) -> EncryptionKeyScope {
    msg.map_or_else(EncryptionKeyScope::default, |s| EncryptionKeyScope {
        database_id: s.database_id,
        root_fingerprint: s.root_fingerprint,
        user_id: s.user_id,
    })
}

fn encode_scope(scope: EncryptionKeyScope) -> proto::EncryptionKeyScopeMessage {
    proto::EncryptionKeyScopeMessage {
        database_id: scope.database_id,
        root_fingerprint: scope.root_fingerprint,
        user_id: scope.user_id,
    }
}

pub(crate) fn handle_user_encryption_keys(
    req: proto::TransitionUserEncryptionKeysRequest,
) -> Result<proto::TransitionUserEncryptionKeysResponse, ClientError> {
    let current_status = UserEncryptionKeysStatus::from_wire(req.status)?;
    let event_kind = UserEncryptionKeysEventKind::from_wire(req.event_kind)?;
    let out = transition_user_encryption_keys(
        current_status,
        decode_scope(req.current_scope),
        req.current_key_count,
        event_kind,
        decode_scope(req.event_scope),
        req.event_key_count,
        req.keys_equal,
    );
    let status = out.status.to_wire();
    Ok(proto::TransitionUserEncryptionKeysResponse {
        status,
        scope: Some(encode_scope(out.scope)),
        use_event_keys: out.use_event_keys,
        changed: out.changed,
    })
}
