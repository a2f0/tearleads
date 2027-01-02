//! `UserDeviceStateService`: a user's signed device chain, its key epochs and
//! keyrings, and device pairing.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{self as proto, UserDeviceStateServiceHandler};

use self::wire::{chain_advance, state_value, trusted_chain};
use crate::CoreError;
use crate::handlers::answer::{respond, respond_owing};
use crate::handlers::methods::methods;
use crate::handlers::request::{carried_bytes, invalid};
use crate::keying::device::chain::{ChainMode, ChainRun, RootIdentity};
use crate::keying::device::state::UserDeviceState;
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
fn assert_links_fit_one_request(links: &[proto::ArtifactJson]) -> Result<(), CoreError> {
    let carried = links.iter().fold(0_usize, |bytes, link| {
        bytes.saturating_add(carried_bytes(link))
    });
    let notes = links
        .iter()
        .fold(0_usize, |sum, link| sum.saturating_add(link.notes.len()));
    if carried > MAX_KEYING_ARTIFACT_JSON_BYTES
        || notes > MAX_KEYING_ARTIFACT_NOTES
        || links.len() > USER_DEVICE_CHAIN_PAGE_LIMIT as usize
    {
        return Err(invalid("links are larger than a keying request may carry"));
    }
    Ok(())
}

impl UserDeviceStateServiceHandler for UserDeviceStateHandler {
    type Error = CoreError;

    methods! {
        device_pairing_commitment(DevicePairingCommitmentRequest { pairing })
            -> DevicePairingCommitmentResponse = device::device_pairing_commitment;
        format_device_pairing_token(FormatDevicePairingTokenRequest)
            -> FormatDevicePairingTokenResponse = pairing::format_device_pairing_token_rpc;
        verify_device_pairing_request(VerifyDevicePairingRequestRequest)
            -> VerifyDevicePairingRequestResponse = pairing::verify_device_pairing_request_rpc;
        device_pairing_approval_tag(DevicePairingApprovalTagRequest)
            -> DevicePairingApprovalTagResponse = pairing::device_pairing_approval_tag_rpc;
        normalize_user_key_envelopes(NormalizeUserKeyEnvelopesRequest)
            -> NormalizeUserKeyEnvelopesResponse = bundle::normalize_user_key_envelopes_rpc;
        normalize_sealed_user_keyring(NormalizeSealedUserKeyringRequest)
            -> NormalizeSealedUserKeyringResponse = bundle::normalize_sealed_user_keyring_rpc;
        normalize_user_device_state_bundle(NormalizeUserDeviceStateBundleRequest)
            -> NormalizeUserDeviceStateBundleResponse = bundle::normalize_user_device_state_bundle_rpc;
    }

    fn parse_device_pairing_token(
        &self,
        request: proto::ParseDevicePairingTokenRequest,
    ) -> Result<proto::ParseDevicePairingTokenResponse, Self::Error> {
        Ok(pairing::parse_device_pairing_token_rpc(&request))
    }

    fn format_device_pairing_sas_code(
        &self,
        request: proto::FormatDevicePairingSasCodeRequest,
    ) -> Result<proto::FormatDevicePairingSasCodeResponse, Self::Error> {
        Ok(pairing::format_device_pairing_sas_code_rpc(&request))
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

    fn normalize_user_device_state(
        &self,
        request: proto::NormalizeUserDeviceStateRequest,
    ) -> Result<proto::NormalizeUserDeviceStateResponse, Self::Error> {
        read_artifact(request.state.as_ref(), "state", |state| {
            let (state, signature) = if request.signed {
                let (state, signature) = UserDeviceState::normalize_signed(state)?;
                (state, Some(signature))
            } else {
                (UserDeviceState::normalize(state)?, None)
            };
            Ok(proto::UserDeviceStateNormalized {
                state_hash: state.hash()?.to_vec(),
                signing_bytes: state.signing_bytes()?,
                // A signature with a lone surrogate is no text a response can
                // hold; the caller keeps the one it sent.
                signature: signature
                    .and_then(JsValue::well_formed_str)
                    .map(str::to_owned),
                state: Some(state_value(state)),
            })
        })
        .map(respond)
    }

    fn verify_user_device_chain(
        &self,
        request: proto::VerifyUserDeviceChainRequest,
    ) -> Result<proto::VerifyUserDeviceChainResponse, Self::Error> {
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
        let advance = run.and_then(ChainRun::finish).map(chain_advance);
        Ok(respond_owing(advance, obligations))
    }
}

// Directory names take no underscore here, so the tests sit beside this file.
#[cfg(test)]
#[path = "keying_user_device_chain_tests.rs"]
mod chain_tests;

#[cfg(test)]
#[path = "keying_user_device_bundle_tests.rs"]
mod bundle_tests;

#[cfg(test)]
#[path = "keying_user_device_artifact_tests.rs"]
mod artifact_tests;
