//! The artifacts that travel beside a policy's current state: its encrypted
//! payload and its member envelopes.

use super::super::PrincipalCollectionKind;
use super::super::PrincipalStateExternalAuthority;
use super::super::PrincipalStateMember;
use super::super::collection::{RunError, normalize_run, run_text};
use super::super::items::Normalized;
use super::authority::{ExternalAuthority, ExternalAuthorityProgress};
use super::entry::{
    PolicyChainEntry, PolicyChainEntryInput, as_verifier_refusal, normalize_policy_chain_entry,
};
use super::same_number;
use super::verify::PolicyCurrentArtifacts;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::{
    JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse, refuse_error,
};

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

/// Payload commitment verification accepting either inline UTF-8 bytes or a
/// pre-streamed SHA-256 hex digest computed via `HashService.Sha256Stream*`.
pub(super) fn verify_principal_policy_payload_artifact(
    artifacts: &PolicyCurrentArtifacts<'_, '_>,
    current: &PolicyChainEntry<'_>,
) -> KeyingResult<()> {
    if let Some(hash) = artifacts.payload_ciphertext_hash {
        if hash != current.state.payload_ciphertext_hash {
            return mismatch("principal policy payload hash does not match current state");
        }
        return Ok(());
    }
    verify_principal_policy_payload(artifacts.payload_ciphertext, current)
}

fn deferred_refusal(value: JsValue<'_>) -> KeyingResult<Option<KeyingRefusal>> {
    if value.is_undefined() || value.is_null() {
        return Ok(None);
    }
    let Some(record) = value.as_record() else {
        return refuse_error("detached refusal must be an object");
    };
    let Some(message) = record.get("message").well_formed_str() else {
        return refuse_error("detached refusal message is required");
    };
    let code = record.get("code").well_formed_str().and_then(|text| {
        KeyingVerificationCode::ALL
            .into_iter()
            .find(|known| known.as_str() == text)
    });
    Ok(Some(match code {
        Some(code) => KeyingRefusal::verification(code, message),
        None => KeyingRefusal::error(message),
    }))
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
    let detached = given.get("detachedEnvelopes");
    if !detached.is_undefined() && !detached.is_null() {
        let Some(summary) = detached.as_record() else {
            return refuse_error("detached member envelopes summary must be an object");
        };
        if let Some(refusal) = deferred_refusal(summary.get("refused"))? {
            return Err(refusal);
        }
        let (Some(envelopes_root), Some(members_root)) = (
            summary.get("envelopesRoot").well_formed_str(),
            summary.get("membersRoot").well_formed_str(),
        ) else {
            return refuse_error("detached member envelopes roots are required");
        };
        if envelopes_root != state.member_envelopes_root {
            return mismatch("principal policy member envelope root does not match current state");
        }
        if members_root != state.membership_root {
            return mismatch("principal policy member envelopes do not match current projection");
        }
        return Ok(());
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
    // twice, so they are for the same members when they pair (or match the
    // state's committed membership root when projection crossed detached).
    let same_members = if current.is_projection_detached() {
        let members: Vec<Normalized<'_>> = envelopes
            .iter()
            .map(|envelope| {
                Normalized::Member(PrincipalStateMember {
                    user_id: envelope.key(),
                })
            })
            .collect();
        encode_lower_hex(&sha256_bytes(run_text(&members).as_bytes())) == state.membership_root
    } else {
        envelopes.len() == current.projection.len()
            && envelopes
                .iter()
                .zip(&current.projection)
                .all(|(envelope, member)| envelope.key() == member.user_id)
    };
    if !same_members {
        return mismatch("principal policy member envelopes do not match current projection");
    }
    Ok(())
}

/// The head and signature a verified history, or a current policy issued
/// from one, holds for its current state.
#[derive(Debug, Clone, Copy)]
pub struct ExpectedCurrent<'t> {
    /// The state's head, as the verifier that accepted it holds it.
    pub head: JsValue<'t>,
    /// The state's signature text.
    pub signature: JsValue<'t>,
}

/// The next signer of a group's policy, for a mutation.
#[derive(Debug, Clone, Copy)]
pub struct CurrentMutation<'t> {
    /// The user who will sign the group's next state.
    pub signer_user_id: JsValue<'t>,
    /// The external authority the signer may be an admin of, or a falsy
    /// value for none.
    pub external_authority: JsValue<'t>,
    /// The head the policy's history cited last, if it cited one.
    pub latest_authority: Option<JsValue<'t>>,
}

/// What `verifyPrincipalPolicyCurrent` and the verifiers built on it are
/// given.
#[derive(Debug, Clone, Copy)]
pub struct PolicyCurrentInput<'t, 'k> {
    /// The current state with its projection and grants.
    pub entry: PolicyChainEntryInput<'t>,
    /// What the state must be. `None` where its caller has already walked
    /// the state behind its predecessor, as a successor's has.
    pub expected: Option<ExpectedCurrent<'t>>,
    /// Set for `verifyPrincipalPolicyCurrentMutation`.
    pub mutation: Option<CurrentMutation<'t>>,
    /// The payload and the member envelopes beside the state.
    pub artifacts: PolicyCurrentArtifacts<'t, 'k>,
}

/// Evidence of a verifier's own that is not what one holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MalformedCurrent(pub &'static str);

fn is_expected(entry: &PolicyChainEntry<'_>, expected: &ExpectedCurrent<'_>) -> Option<bool> {
    let head = expected.head.as_record()?;
    let text = |field| head.get(field).well_formed_str();
    let number = |field| head.get(field).as_number();
    // Every field is read before any is compared: evidence that is not a
    // head and a signature is malformed whichever field differs first.
    let principal_id = text("principalId")?;
    let principal_type = text("principalType")?;
    let version = number("version")?;
    let state_hash = text("stateHash")?;
    let key_epoch = number("keyEpoch")?;
    let key_fingerprint = text("keyFingerprint")?;
    let signature = expected.signature.well_formed_str()?;
    let state = &entry.state;
    // `principalPolicyStateMatchesReference`, and the signature beside it:
    // the state hash commits the signed header, not its signature bytes.
    Some(
        principal_id == state.principal_id
            && principal_type == state.principal_type
            && same_number(version, state.version)
            && state_hash == entry.state_hash
            && same_number(key_epoch, state.key_epoch)
            && key_fingerprint == state.key_fingerprint
            && Some(signature) == entry.signature,
    )
}

/// The mutation's signer is an admin the current state names, or an admin
/// of an external authority whose head does not go back. A non-text or
/// ill-formed signer matches no admin and is refused as `unauthorized`.
fn check_mutation_signer(
    entry: &PolicyChainEntry<'_>,
    mutation: &CurrentMutation<'_>,
) -> Result<KeyingResult<()>, MalformedCurrent> {
    let signer = mutation.signer_user_id.well_formed_str();
    if signer.is_some_and(|signer| entry.is_admin(signer)) {
        return Ok(Ok(()));
    }
    let latest = mutation
        .latest_authority
        .map(|head| {
            PrincipalStateExternalAuthority::read(head)
                .ok_or(MalformedCurrent("latestAuthority must be a head"))
        })
        .transpose()?;
    let authority = match ExternalAuthority::read(mutation.external_authority) {
        Ok(authority) => authority,
        Err(refusal) => return Ok(Err(refusal)),
    };
    // The head the signer would cite: the authority's current one.
    let cited = mutation
        .external_authority
        .as_record()
        .map(|authority| authority.get("currentHead"))
        .filter(|_| mutation.external_authority.is_truthy());
    let cited = match cited {
        None => None,
        Some(head) => match PrincipalStateExternalAuthority::read(head) {
            Some(head) => Some(head),
            None => {
                return Ok(refuse(
                    KeyingVerificationCode::InvalidShape,
                    "principal policy external authority is invalid",
                ));
            }
        },
    };
    let mut progress = ExternalAuthorityProgress { latest };
    if let Err(refusal) = progress.admit(cited) {
        return Ok(Err(refusal));
    }
    if !signer.is_some_and(|signer| authority.includes_admin_signer(cited.as_ref(), signer)) {
        return Ok(refuse(
            KeyingVerificationCode::Unauthorized,
            "group mutation signer is not an authority admin",
        ));
    }
    Ok(Ok(()))
}

/// `verifyPrincipalPolicyCurrent`, `verifyPrincipalPolicyCurrentMutation`,
/// and the artifacts of `verifyPrincipalPolicyCurrentSuccessor`: the current
/// state with its projection and grants, held to what a verifier accepted
/// and to the payload and member envelopes beside it. No signature is
/// replayed: the state is the one a history verifier accepted, signature and
/// all.
///
/// # Errors
///
/// [`MalformedCurrent`] for evidence of the verifier's own that is not what
/// one holds. Otherwise, in the TypeScript's order: the refusal of the
/// entry's normalizer; `hash_mismatch` for a state or a signature that is
/// not the expected one; for a mutation, `object_mismatch` for a policy that
/// is no group's; the refusals of the payload and of the member envelopes;
/// and, for a mutation whose signer is no admin of the state, the refusal of
/// the external authority, `rollback` for a head behind the one cited last,
/// or `unauthorized`. An error that is no `KeyingVerificationError` is
/// `invalid_shape` with its message.
pub fn verify_policy_current<'t>(
    input: &PolicyCurrentInput<'t, '_>,
) -> Result<KeyingResult<PolicyChainEntry<'t>>, MalformedCurrent> {
    let entry = match normalize_policy_chain_entry(input.entry) {
        Ok(entry) => entry,
        Err(refusal) => return Ok(Err(as_verifier_refusal(refusal))),
    };
    if let Some(expected) = &input.expected {
        let matches = is_expected(&entry, expected).ok_or(MalformedCurrent(
            "expected must be an accepted state's head",
        ))?;
        if !matches {
            return Ok(mismatch(if input.mutation.is_some() {
                "current artifacts differ from issued policy evidence"
            } else {
                "current principal policy does not match verified history"
            }));
        }
    }
    if input.mutation.is_some() && entry.state.principal_type != "group" {
        return Ok(refuse(
            KeyingVerificationCode::ObjectMismatch,
            "group mutation requires a group policy",
        ));
    }
    let artifacts =
        verify_principal_policy_payload_artifact(&input.artifacts, &entry).and_then(|()| {
            verify_principal_policy_member_envelopes(input.artifacts.member_envelopes, &entry)
        });
    if let Err(refusal) = artifacts {
        return Ok(Err(as_verifier_refusal(refusal)));
    }
    if let Some(mutation) = &input.mutation
        && let Err(refusal) = check_mutation_signer(&entry, mutation)?
    {
        return Ok(Err(as_verifier_refusal(refusal)));
    }
    Ok(Ok(entry))
}
