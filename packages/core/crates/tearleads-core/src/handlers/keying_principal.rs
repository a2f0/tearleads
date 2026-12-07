//! `PrincipalKeyingService`: principal states, principal policies and their
//! history, and organization authorizations.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{
    NormalizePrincipalStateRequest, NormalizePrincipalStateResponse,
    OrganizationLeaveRequestFrameRequest, OrganizationLeaveRequestFrameResponse,
    OrganizationReplacementFrameRequest, OrganizationReplacementFrameResponse,
    OrganizationReplacementVerified, PrincipalHistoryIndexLeafRequest,
    PrincipalHistoryIndexLeafResponse, PrincipalKeyingServiceHandler, PrincipalStateHashRequest,
    PrincipalStateHashResponse, VerifyOrganizationReplacementRequest,
    VerifyOrganizationReplacementResponse, VerifySignedPrincipalStateRequest,
    VerifySignedPrincipalStateResponse, normalize_principal_state_response,
    organization_leave_request_frame_response, organization_replacement_frame_response,
    principal_history_index_leaf_response, principal_state_hash_response,
    verify_organization_replacement_response, verify_signed_principal_state_response,
};

use crate::CoreError;
use crate::keying::principal::{self, PrincipalState};
use crate::keying::{Obligations, read_artifact};

pub(super) struct PrincipalKeyingHandler;

impl PrincipalKeyingServiceHandler for PrincipalKeyingHandler {
    type Error = CoreError;

    fn principal_history_index_leaf(
        &self,
        request: PrincipalHistoryIndexLeafRequest,
    ) -> Result<PrincipalHistoryIndexLeafResponse, Self::Error> {
        use principal_history_index_leaf_response::Outcome;
        let answer = read_artifact(
            request.state.as_ref(),
            "state",
            principal::history_index_leaf,
        )?;
        Ok(PrincipalHistoryIndexLeafResponse {
            outcome: Some(match answer {
                Ok(digest) => Outcome::Digest(digest.to_vec()),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn normalize_principal_state(
        &self,
        request: NormalizePrincipalStateRequest,
    ) -> Result<NormalizePrincipalStateResponse, Self::Error> {
        use normalize_principal_state_response::Outcome;
        let answer = read_artifact(request.state.as_ref(), "state", |state| {
            PrincipalState::normalize(state).map(|state| state.frame())
        })?;
        Ok(NormalizePrincipalStateResponse {
            outcome: Some(match answer {
                Ok(frame) => Outcome::Frame(frame),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn principal_state_hash(
        &self,
        request: PrincipalStateHashRequest,
    ) -> Result<PrincipalStateHashResponse, Self::Error> {
        use principal_state_hash_response::Outcome;
        let answer = read_artifact(request.state.as_ref(), "state", |state| {
            PrincipalState::normalize(state).map(|state| state.hash())
        })?;
        Ok(PrincipalStateHashResponse {
            outcome: Some(match answer {
                Ok(digest) => Outcome::Digest(digest.to_vec()),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn verify_signed_principal_state(
        &self,
        request: VerifySignedPrincipalStateRequest,
    ) -> Result<VerifySignedPrincipalStateResponse, Self::Error> {
        use verify_signed_principal_state_response::Outcome;
        let mut obligations = Obligations::new();
        let answer = read_artifact(request.state.as_ref(), "state", |state| {
            principal::verify_signed_principal_state(state, &request.public_key, &mut obligations)
                .map(|_| ())
        })?;
        // The value is the state's frame, which its one obligation holds.
        let frame = obligations
            .as_slice()
            .first()
            .map(|obligation| obligation.message.clone());
        let outcome = match (answer, frame) {
            (Ok(()), Some(frame)) => Outcome::Value(frame),
            (Ok(()), None) => {
                return Err(CoreError::InvalidArgument(
                    "a principal state was accepted without its signature".to_owned(),
                ));
            }
            (Err(refusal), _) => Outcome::Refusal(refusal.into()),
        };
        Ok(VerifySignedPrincipalStateResponse {
            obligations: obligations.into_wire(),
            outcome: Some(outcome),
        })
    }

    fn organization_replacement_frame(
        &self,
        request: OrganizationReplacementFrameRequest,
    ) -> Result<OrganizationReplacementFrameResponse, Self::Error> {
        use organization_replacement_frame_response::Outcome;
        let answer = read_artifact(
            request.payload.as_ref(),
            "payload",
            principal::organization_replacement_frame,
        )?;
        Ok(OrganizationReplacementFrameResponse {
            outcome: Some(match answer {
                Ok(frame) => Outcome::Frame(frame),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn verify_organization_replacement(
        &self,
        request: VerifyOrganizationReplacementRequest,
    ) -> Result<VerifyOrganizationReplacementResponse, Self::Error> {
        use verify_organization_replacement_response::Outcome;
        let mut obligations = Obligations::new();
        let answer = read_artifact(request.authorization.as_ref(), "authorization", |value| {
            principal::verify_organization_replacement(value, &request.public_key, &mut obligations)
        })?;
        Ok(VerifyOrganizationReplacementResponse {
            obligations: obligations.into_wire(),
            outcome: Some(match answer {
                Ok(()) => Outcome::Value(OrganizationReplacementVerified {}),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn organization_leave_request_frame(
        &self,
        request: OrganizationLeaveRequestFrameRequest,
    ) -> Result<OrganizationLeaveRequestFrameResponse, Self::Error> {
        use organization_leave_request_frame_response::Outcome;
        let answer = read_artifact(
            request.payload.as_ref(),
            "payload",
            principal::organization_leave_request_frame,
        )?;
        Ok(OrganizationLeaveRequestFrameResponse {
            outcome: Some(match answer {
                Ok(frame) => Outcome::Frame(frame),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }
}

// Directory names take no underscore here, so the tests sit beside this file.
#[cfg(test)]
#[path = "keying_principal_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "keying_principal_port_tests.rs"]
mod port_tests;
