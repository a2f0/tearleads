//! The artifacts that travel beside a policy's current state: its encrypted
//! payload and its member envelopes.

use super::super::PrincipalCollectionKind;
use super::super::collection::{RunError, normalize_run, run_text};
use super::entry::PolicyChainEntry;
use super::same_number;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode, refuse, refuse_error};

fn mismatch<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::HashMismatch, message)
}

/// `verifyPrincipalPolicyPayload`: the payload's ciphertext hashes to the
/// state's signed commitment. `ciphertext` is the UTF-8 of the ciphertext's
/// text, and `None` if the payload held no text.
///
/// # Errors
///
/// `hash_mismatch` for another ciphertext than the state commits to, and a
/// plain `Error` for a payload with no text, where the TypeScript hashed
/// whatever its encoder made of the value.
pub fn verify_principal_policy_payload(
    ciphertext: Option<&[u8]>,
    current: &PolicyChainEntry<'_>,
) -> KeyingResult<()> {
    let Some(ciphertext) = ciphertext else {
        return refuse_error("principal policy payload ciphertext must be a string");
    };
    if encode_lower_hex(&sha256_bytes(ciphertext)) != current.state.payload_ciphertext_hash {
        return mismatch("principal policy payload hash does not match current state");
    }
    Ok(())
}

/// `verifyPrincipalPolicyMemberEnvelopes`: the envelopes are of the current
/// state, hash to the root it commits to, and are for exactly the members of
/// its projection.
///
/// # Errors
///
/// In the order the TypeScript checks: `object_mismatch` for envelopes of
/// another principal; `hash_mismatch` for envelopes of another state or key
/// epoch; the refusal of the envelopes' normalizer; and `hash_mismatch` for
/// envelopes the state does not commit to, or for other members than the
/// projection's. A plain `Error` for a value that holds no envelopes, where
/// the TypeScript threw the engine's `TypeError`.
pub fn verify_principal_policy_member_envelopes(
    member_envelopes: JsValue<'_>,
    current: &PolicyChainEntry<'_>,
) -> KeyingResult<()> {
    let Some(given) = member_envelopes.as_record() else {
        return refuse_error("principal policy member envelopes must be an object");
    };
    let state = &current.state;
    let text = |field| given.get(field).well_formed_str();
    if text("principalType") != Some(state.principal_type)
        || text("principalId") != Some(state.principal_id)
    {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "principal policy member envelopes do not match current state principal",
        );
    }
    let same_epoch = given
        .get("epoch")
        .as_number()
        .is_some_and(|epoch| same_number(epoch, state.key_epoch));
    if text("stateHash") != Some(current.state_hash) || !same_epoch {
        return mismatch("principal policy member envelopes do not match current state");
    }
    let kind = PrincipalCollectionKind::MemberEnvelopes;
    let envelopes = match normalize_run(kind, given.get("envelopes"), None, true) {
        Ok(run) => run.items,
        Err(RunError::Refused(refusal)) => return Err(refusal),
        // A whole collection follows nothing, so it is never out of order.
        Err(RunError::OutOfOrder) => return Err(kind.duplicate()),
    };
    if encode_lower_hex(&sha256_bytes(run_text(&envelopes).as_bytes()))
        != state.member_envelopes_root
    {
        return mismatch("principal policy member envelope root does not match current state");
    }
    // Both are in canonical order of their users, and neither names one
    // twice, so they are for the same members when they pair.
    let same_members = envelopes.len() == current.projection.len()
        && envelopes
            .iter()
            .zip(&current.projection)
            .all(|(envelope, member)| envelope.key() == member.user_id);
    if !same_members {
        return mismatch("principal policy member envelopes do not match current projection");
    }
    Ok(())
}
