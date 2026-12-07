//! `UserDeviceStateService`: a user's signed device chain, its key epochs and
//! keyrings, and device pairing.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{
    DevicePairingCommitmentRequest, DevicePairingCommitmentResponse, UserDeviceStateServiceHandler,
    device_pairing_commitment_response,
};

use crate::CoreError;
use crate::keying::{device, read_artifact};

pub(super) struct UserDeviceStateHandler;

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
}

// Directory names take no underscore here, so the tests sit beside this file.
#[cfg(test)]
#[path = "keying_user_device_tests.rs"]
mod tests;
