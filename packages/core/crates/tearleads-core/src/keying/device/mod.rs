//! User device keying: a user's signed device chain, its key epochs and
//! keyrings, and device pairing. `UserDeviceStateService` answers from here.
//!
//! - [`state`] reads one signed state in canonical form and hashes it;
//!   [`entry`] holds its parts.
//! - [`transition`] decides whether a state may follow a verified chain.
//! - [`link`] and [`chain`] read links, each a state with the public keys it
//!   introduces, against the chain verified so far, which [`progress`] holds.
//! - [`envelopes`] and [`keyring`] read the artifacts a state commits to, and
//!   [`bundle`] a state with them.
//! - [`head`] reads a chain's head as another artifact cites it, and answers
//!   what a verified chain holds about its own history.
//! - [`pairing`] reads a pairing's token, request, and approval.
//! - [`fields`] holds the readers these share.

pub mod bundle;
pub mod chain;
pub mod entry;
pub mod envelopes;
pub mod fields;
pub mod head;
pub mod keyring;
pub mod link;
pub mod pairing;
pub mod progress;
pub mod state;
pub mod transition;

use super::{Draft, JsValue, KeyingResult, canonical_text, refuse_error};
use crate::hash::sha256_bytes;

const PAIRING_COMMITMENT_DOMAIN: &str = "tearleads.device-pairing.commitment";

/// `computeDevicePairingCommitment`: the commitment that binds a pairing's id
/// to the new device's id and public keys. It travels in the pairing token,
/// out of the server's reach, so the approving device notices a substituted
/// key.
///
/// The commitment is a hash of what the pairing holds and judges none of it,
/// as the TypeScript does not: the request is verified where it is approved.
///
/// # Errors
///
/// The serializer's refusal of the first field that canonical JSON cannot
/// hold, such as one the pairing does not have.
pub fn device_pairing_commitment(pairing: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    let Some(pairing) = pairing.as_record() else {
        return refuse_error("device pairing commitment needs a pairing");
    };
    let message = canonical_text(Draft::object([
        ("domain", PAIRING_COMMITMENT_DOMAIN.into()),
        (
            "payload",
            Draft::object([
                ("version", 1_u32.into()),
                ("pairingId", pairing.get("pairingId").into()),
                ("deviceId", pairing.get("deviceId").into()),
                ("signingPublicKey", pairing.get("signingPublicKey").into()),
                (
                    "encapsulationPublicKey",
                    pairing.get("encapsulationPublicKey").into(),
                ),
            ]),
        ),
    ]))?;
    Ok(sha256_bytes(message.as_bytes()))
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod vector_bundle_tests;
#[cfg(test)]
mod vector_chain;
#[cfg(test)]
mod vector_head_tests;
#[cfg(test)]
pub(crate) mod vector_scene;
#[cfg(test)]
mod vector_tests;
