//! `UserDeviceStateService`: a user's signed device chain, its key epochs and
//! keyrings, and device pairing.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{
    self as proto, ArtifactJson, CheckUserDeviceStateSignatureRequest,
    CheckUserDeviceStateSignatureResponse, DevicePairingCommitmentRequest,
    DevicePairingCommitmentResponse, NormalizeUserDeviceStateRequest,
    NormalizeUserDeviceStateResponse, UserDeviceStateNormalized, UserDeviceStateServiceHandler,
    UserDeviceStateTransitionRequest, UserDeviceStateTransitionResponse,
    VerifyUserDeviceChainRequest, VerifyUserDeviceChainResponse,
    check_user_device_state_signature_response, device_pairing_commitment_response,
    normalize_user_device_state_response, verify_user_device_chain_response,
};

use self::wire::{chain_advance, state_value, trusted_chain, trusted_state};
use crate::CoreError;
use crate::keying::device::chain::{ChainMode, ChainRun, RootIdentity};
use crate::keying::device::state::UserDeviceState;
use crate::keying::device::transition::transition_mismatch;
use crate::keying::limits::{
    MAX_KEYING_ARTIFACT_JSON_BYTES, MAX_KEYING_ARTIFACT_NOTES, USER_DEVICE_CHAIN_PAGE_LIMIT,
};
use crate::keying::{JsValue, Obligations, device, read_artifact};

#[path = "keying_user_device_bundle.rs"]
mod bundle;
#[path = "keying_user_device_pairing.rs"]
mod pairing;
#[path = "keying_user_device_wire.rs"]
mod wire;

pub(super) struct UserDeviceStateHandler;

/// Holds the links of one request, together, to what one artifact may be:
/// its text and what its notes carry, its notes, and no more links than one
/// page of a chain. Each link is held to the bound of one artifact where it is
/// read; without this a request of many links would grow the core, which
/// never gives memory back, many times further than a request of one may.
fn assert_links_fit_one_request(links: &[ArtifactJson]) -> Result<(), CoreError> {
    let carried = links.iter().fold(0_usize, |bytes, link| {
        let noted = link.notes.iter().fold(0_usize, |sum, note| {
            let path = note
                .path
                .iter()
                .fold(0_usize, |sum, segment| sum.saturating_add(segment.len()));
            sum.saturating_add(path).saturating_add(note.utf16.len())
        });
        bytes.saturating_add(link.json.len()).saturating_add(noted)
    });
    let notes = links
        .iter()
        .fold(0_usize, |sum, link| sum.saturating_add(link.notes.len()));
    if carried > MAX_KEYING_ARTIFACT_JSON_BYTES
        || notes > MAX_KEYING_ARTIFACT_NOTES
        || links.len() > USER_DEVICE_CHAIN_PAGE_LIMIT as usize
    {
        return Err(CoreError::InvalidArgument(
            "links are larger than a keying request may carry".to_owned(),
        ));
    }
    Ok(())
}

impl UserDeviceStateServiceHandler for UserDeviceStateHandler {
    type Error = CoreError;

    fn device_pairing_commitment(
        &self,
        request: DevicePairingCommitmentRequest,
    ) -> Result<DevicePairingCommitmentResponse, Self::Error> {
        use device_pairing_commitment_response::Outcome;
        let answer = read_artifact(
            request.pairing.as_ref(),
            "pairing",
            device::device_pairing_commitment,
        )?;
        Ok(DevicePairingCommitmentResponse {
            outcome: Some(match answer {
                Ok(digest) => Outcome::Digest(digest.to_vec()),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn parse_device_pairing_token(
        &self,
        request: proto::ParseDevicePairingTokenRequest,
    ) -> Result<proto::ParseDevicePairingTokenResponse, Self::Error> {
        Ok(pairing::parse_device_pairing_token_rpc(&request))
    }

    fn format_device_pairing_token(
        &self,
        request: proto::FormatDevicePairingTokenRequest,
    ) -> Result<proto::FormatDevicePairingTokenResponse, Self::Error> {
        pairing::format_device_pairing_token_rpc(&request)
    }

    fn format_device_pairing_sas_code(
        &self,
        request: proto::FormatDevicePairingSasCodeRequest,
    ) -> Result<proto::FormatDevicePairingSasCodeResponse, Self::Error> {
        Ok(pairing::format_device_pairing_sas_code_rpc(&request))
    }

    fn verify_device_pairing_request(
        &self,
        request: proto::VerifyDevicePairingRequestRequest,
    ) -> Result<proto::VerifyDevicePairingRequestResponse, Self::Error> {
        pairing::verify_device_pairing_request_rpc(&request)
    }

    fn device_pairing_approval_tag(
        &self,
        request: proto::DevicePairingApprovalTagRequest,
    ) -> Result<proto::DevicePairingApprovalTagResponse, Self::Error> {
        pairing::device_pairing_approval_tag_rpc(&request)
    }

    fn normalize_user_key_envelopes(
        &self,
        request: proto::NormalizeUserKeyEnvelopesRequest,
    ) -> Result<proto::NormalizeUserKeyEnvelopesResponse, Self::Error> {
        bundle::normalize_user_key_envelopes_rpc(&request)
    }

    fn normalize_sealed_user_keyring(
        &self,
        request: proto::NormalizeSealedUserKeyringRequest,
    ) -> Result<proto::NormalizeSealedUserKeyringResponse, Self::Error> {
        bundle::normalize_sealed_user_keyring_rpc(&request)
    }

    fn verify_user_device_head_artifacts(
        &self,
        request: proto::VerifyUserDeviceHeadArtifactsRequest,
    ) -> Result<proto::VerifyUserDeviceHeadArtifactsResponse, Self::Error> {
        bundle::verify_user_device_head_artifacts_rpc(request)
    }

    fn verify_user_device_state_bundle(
        &self,
        request: proto::VerifyUserDeviceStateBundleRequest,
    ) -> Result<proto::VerifyUserDeviceStateBundleResponse, Self::Error> {
        bundle::verify_user_device_state_bundle_rpc(request)
    }

    fn normalize_user_device_state_bundle(
        &self,
        request: proto::NormalizeUserDeviceStateBundleRequest,
    ) -> Result<proto::NormalizeUserDeviceStateBundleResponse, Self::Error> {
        bundle::normalize_user_device_state_bundle_rpc(&request)
    }

    fn normalize_user_device_state(
        &self,
        request: NormalizeUserDeviceStateRequest,
    ) -> Result<NormalizeUserDeviceStateResponse, Self::Error> {
        use normalize_user_device_state_response::Outcome;
        let answer = read_artifact(request.state.as_ref(), "state", |state| {
            let (state, signature) = if request.signed {
                let (state, signature) = UserDeviceState::normalize_signed(state)?;
                (state, Some(signature))
            } else {
                (UserDeviceState::normalize(state)?, None)
            };
            Ok(UserDeviceStateNormalized {
                state_hash: state.hash()?.to_vec(),
                signing_bytes: state.signing_bytes()?,
                // A signature with a lone surrogate is no text a response can
                // hold; the caller keeps the one it sent.
                signature: signature
                    .and_then(JsValue::well_formed_str)
                    .map(str::to_owned),
                state: Some(state_value(state)),
            })
        })?;
        Ok(NormalizeUserDeviceStateResponse {
            outcome: Some(match answer {
                Ok(value) => Outcome::Value(value),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn check_user_device_state_signature(
        &self,
        request: CheckUserDeviceStateSignatureRequest,
    ) -> Result<CheckUserDeviceStateSignatureResponse, Self::Error> {
        use check_user_device_state_signature_response::Outcome;
        let mut obligations = Obligations::new();
        let answer = read_artifact(request.state.as_ref(), "state", |state| {
            let (state, signature) = UserDeviceState::normalize_signed(state)?;
            state.require_signature(signature, &request.signer_public_key, &mut obligations)
        })?;
        Ok(CheckUserDeviceStateSignatureResponse {
            obligations: obligations.into_wire(),
            outcome: Some(match answer {
                Ok(()) => Outcome::Value(true),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn user_device_state_transition(
        &self,
        request: UserDeviceStateTransitionRequest,
    ) -> Result<UserDeviceStateTransitionResponse, Self::Error> {
        let previous = request.previous.map(trusted_chain);
        let next = trusted_state(request.next, "next")?;
        let mismatch = transition_mismatch(previous.as_ref(), &next);
        Ok(UserDeviceStateTransitionResponse {
            mismatch: mismatch.map_or_else(String::new, |mismatch| mismatch.as_str().to_owned()),
        })
    }

    fn verify_user_device_chain(
        &self,
        request: VerifyUserDeviceChainRequest,
    ) -> Result<VerifyUserDeviceChainResponse, Self::Error> {
        use verify_user_device_chain_response::Outcome;
        assert_links_fit_one_request(&request.links)?;
        let identity = RootIdentity::new(
            &request.user_id,
            &request.root_signing_public_key,
            &request.root_recovery_public_key,
        );
        let mode = if request.whole_chain {
            ChainMode::Chain
        } else {
            ChainMode::Link
        };
        let mut obligations = Obligations::new();
        let mut run = ChainRun::start(&identity, request.progress.map(trusted_chain), mode);
        for link in &request.links {
            // A refused link ends the run: nothing after it is read.
            let Ok(reading) = run.as_mut() else { break };
            let read = read_artifact(Some(link), "links", |link| {
                reading.advance(link, &mut obligations)
            })?;
            if let Err(refusal) = read {
                run = Err(refusal);
            }
        }
        let outcome = match run.and_then(ChainRun::finish) {
            Ok(advance) => Outcome::Value(chain_advance(advance)),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        };
        Ok(VerifyUserDeviceChainResponse {
            obligations: obligations.into_wire(),
            outcome: Some(outcome),
        })
    }
}

// Directory names take no underscore here, so the tests sit beside this file.
#[cfg(test)]
#[path = "keying_user_device_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "keying_user_device_chain_tests.rs"]
mod chain_tests;

#[cfg(test)]
#[path = "keying_user_device_bundle_tests.rs"]
mod bundle_tests;

#[cfg(test)]
#[path = "keying_user_device_artifact_tests.rs"]
mod artifact_tests;
