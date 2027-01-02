//! `verifyPrincipalPolicyBundle` and `verifyPrincipalPolicySnapshot`: a
//! principal's whole policy chain, from its first state to its current one.

use super::authority::ExternalAuthority;
use super::chain::{PolicyChainPrincipal, PolicyChainWalk};
use super::current::{
    verify_principal_policy_member_envelopes, verify_principal_policy_payload_artifact,
};
use super::entry::{
    PolicyChainEntry, PolicyChainEntryInput, as_verifier_refusal, normalize_policy_chain_entry,
};
use super::reference::{PolicyCheckpoint, PolicyHead, verify_principal_policy_checkpoint};
use super::same_number;
use super::signers::{PolicySignerKeys, require_policy_chain_signatures};
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode, Obligations, refuse};

/// The artifacts a bundle carries beside its current state.
#[derive(Debug, Clone, Copy)]
pub struct PolicyCurrentArtifacts<'t, 'k> {
    /// The UTF-8 of the payload's ciphertext, or `None` if the payload held
    /// no text.
    pub payload_ciphertext: Option<&'k [u8]>,
    /// Core-authenticated detached payload-hash handle from `StepPrincipalPolicy`.
    pub detached_payload_hash: Option<JsValue<'t>>,
    /// `currentMemberEnvelopes`.
    pub member_envelopes: JsValue<'t>,
}

/// What `verifyPrincipalPolicyBundle` and `verifyPrincipalPolicySnapshot`
/// are given.
#[derive(Debug, Clone, Copy)]
pub struct PolicyChainInput<'t, 'k> {
    /// `previousStates`: the chain's entries before its current one.
    pub previous_states: JsValue<'t>,
    /// `currentState`, `currentProjection`, and `currentGrants`.
    pub current: PolicyChainEntryInput<'t>,
    /// The signers: an array of `{ userId, signingKeyFingerprint }`.
    pub signers: JsValue<'t>,
    /// Each signer's public key, at its signer's place.
    pub signer_public_keys: &'k [Vec<u8>],
    /// Detached signer-keys handle from `StepPrincipalPolicy`, mutually
    /// exclusive with `signer_public_keys`.
    pub detached_signer_keys: Option<JsValue<'t>>,
    /// `externalAuthority`.
    pub external_authority: JsValue<'t>,
    /// `expectedReference`.
    pub expected_reference: JsValue<'t>,
    /// `localCheckpoint`. A snapshot has none.
    pub local_checkpoint: JsValue<'t>,
    /// The current artifacts of a bundle. A snapshot has none.
    pub current_artifacts: Option<PolicyCurrentArtifacts<'t, 'k>>,
}

/// A reference or checkpoint as a caller gave it: a field that does not hold
/// what its type declares equals nothing, as `!==` finds it.
struct Cited<'t> {
    principal_type: Option<&'t str>,
    principal_id: Option<&'t str>,
    version: Option<f64>,
    key_epoch: Option<f64>,
    state_hash: Option<&'t str>,
    key_fingerprint: Option<&'t str>,
}

impl<'t> Cited<'t> {
    fn read(value: JsValue<'t>) -> Self {
        let record = value.as_record();
        let text = |field| record.and_then(|record| record.get(field).well_formed_str());
        let number = |field| record.and_then(|record| record.get(field).as_number());
        Self {
            principal_type: text("principalType"),
            principal_id: text("principalId"),
            version: number("version"),
            key_epoch: number("keyEpoch"),
            state_hash: text("stateHash"),
            key_fingerprint: text("keyFingerprint"),
        }
    }

    /// What a caller gave, if anything. It has to be about the principal of `current`,
    /// or `mismatch` refuses it.
    fn of(
        value: JsValue<'t>,
        current: &PolicyChainEntry<'_>,
        mismatch: &str,
    ) -> KeyingResult<Option<Self>> {
        if !value.is_truthy() {
            return Ok(None);
        }
        let cited = Self::read(value);
        if cited.principal_type != Some(current.state.principal_type)
            || cited.principal_id != Some(current.state.principal_id)
        {
            return refuse(KeyingVerificationCode::ObjectMismatch, mismatch);
        }
        Ok(Some(cited))
    }
}

/// `verifyPrincipalPolicyReference`: the chain is of the referenced
/// principal and holds the referenced state.
fn check_reference(
    chain: &[PolicyChainEntry<'_>],
    current: &PolicyChainEntry<'_>,
    expected_reference: JsValue<'_>,
) -> KeyingResult<()> {
    let mismatch = "principal policy bundle does not match referenced principal";
    let Some(cited) = Cited::of(expected_reference, current, mismatch)? else {
        return Ok(());
    };
    let held = chain.iter().any(|entry| {
        let head = PolicyHead::of(entry);
        cited
            .version
            .is_some_and(|version| same_number(version, head.version))
            && cited
                .key_epoch
                .is_some_and(|epoch| same_number(epoch, head.key_epoch))
            && cited.state_hash == Some(head.state_hash)
            && cited.key_fingerprint == Some(head.key_fingerprint)
    });
    if !held {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "principal policy bundle does not match referenced principal head",
        );
    }
    Ok(())
}

/// `verifyPrincipalPolicyCheckpoint`, of a checkpoint as a caller gave it.
fn check_checkpoint(
    chain: &[PolicyChainEntry<'_>],
    current: &PolicyChainEntry<'_>,
    local_checkpoint: JsValue<'_>,
) -> KeyingResult<()> {
    let mismatch = "principal policy checkpoint does not match current principal";
    let Some(cited) = Cited::of(local_checkpoint, current, mismatch)? else {
        return Ok(());
    };
    let state = PolicyCheckpoint {
        principal_type: current.state.principal_type,
        principal_id: current.state.principal_id,
        version: current.state.version,
        state_hash: current.state_hash,
    };
    let checkpoint = PolicyCheckpoint {
        // A version that is no number is neither ahead of the state nor at
        // it nor in the chain. No state has a hash that is not text, and a
        // state's hash is never empty.
        version: cited.version.unwrap_or(f64::NAN),
        state_hash: cited.state_hash.unwrap_or(""),
        ..state
    };
    verify_principal_policy_checkpoint(
        chain
            .iter()
            .map(|entry| (entry.state.version, entry.state_hash)),
        &state,
        Some(&checkpoint),
    )
}

/// `verifyPrincipalPolicyChain`: every entry, each against the one before.
fn verify_chain<'t>(input: &PolicyChainInput<'t, '_>) -> KeyingResult<Vec<PolicyChainEntry<'t>>> {
    let Some(previous) = input.previous_states.as_array() else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "principal policy previous states must be an array",
        );
    };
    let current_state = input.current.state.as_record();
    // `verifyPrincipalPolicyChainShape`, which reads the chain's length
    // before any entry of it.
    let version = current_state.and_then(|state| state.get("version").as_number());
    let complete = u32::try_from(previous.len().saturating_add(1))
        .is_ok_and(|length| version.is_some_and(|version| same_number(version, f64::from(length))));
    if !complete {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "principal policy chain length does not match current state version",
        );
    }
    let authority = ExternalAuthority::read(input.external_authority)?;
    let text = |field| current_state.and_then(|state| state.get(field).well_formed_str());
    let mut walk = PolicyChainWalk::from_genesis(
        PolicyChainPrincipal {
            principal_type: text("principalType"),
            principal_id: text("principalId"),
        },
        &authority,
    );
    let mut chain: Vec<PolicyChainEntry<'t>> = Vec::with_capacity(previous.len().saturating_add(1));
    for entry in previous.iter() {
        if !entry.is_truthy() {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "principal policy chain entry is missing",
            );
        }
        let entry = normalize_policy_chain_entry(PolicyChainEntryInput::of(entry)?)?;
        walk.admit(&entry, chain.last())?;
        chain.push(entry);
    }
    let current = normalize_policy_chain_entry(input.current)?;
    walk.admit(&current, chain.last())?;
    chain.push(current);
    Ok(chain)
}

/// A principal policy chain every check accepted.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedPolicyChain<'t> {
    /// The chain's entries, oldest first. The last is the current one.
    pub entries: Vec<PolicyChainEntry<'t>>,
}

/// `verifyPrincipalPolicyBundle`, or `verifyPrincipalPolicySnapshot` for an
/// input with no current artifacts: the chain, once the signature of each of
/// its states holds.
///
/// No signature is checked here. Each is recorded in `obligations`, and the
/// answer stands only if every one holds. A refusal that records no
/// signature was reached before any was checked; any other was reached
/// after the last.
///
/// # Errors
///
/// As the TypeScript refuses, in its order: the signer keys, the chain's
/// length, the external authority, each entry and its link, a state whose
/// signature cannot be checked, and then, behind
/// the signatures, the expected reference, the local checkpoint, the
/// payload, and the member envelopes. An error that is no
/// `KeyingVerificationError` is `invalid_shape` with its message, as
/// `runVerifier` makes it.
pub fn verify_principal_policy<'t>(
    input: &PolicyChainInput<'t, '_>,
    obligations: &mut Obligations,
) -> KeyingResult<VerifiedPolicyChain<'t>> {
    let before_signatures = || {
        let keys = PolicySignerKeys::read_or_detached(
            input.signers,
            input.signer_public_keys,
            input.detached_signer_keys,
        )?;
        Ok((keys, verify_chain(input)?))
    };
    let (keys, chain) = before_signatures().map_err(as_verifier_refusal)?;
    require_policy_chain_signatures(&chain, &keys, obligations)?;
    let after_signatures = || {
        let Some(current) = chain.last() else {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "principal policy chain is empty",
            );
        };
        check_reference(&chain, current, input.expected_reference)?;
        check_checkpoint(&chain, current, input.local_checkpoint)?;
        if let Some(artifacts) = &input.current_artifacts {
            verify_principal_policy_payload_artifact(artifacts, current)?;
            verify_principal_policy_member_envelopes(artifacts.member_envelopes, current)?;
        }
        Ok(())
    };
    after_signatures().map_err(as_verifier_refusal)?;
    Ok(VerifiedPolicyChain { entries: chain })
}
