//! One entry of a policy chain: a signed principal state beside the
//! projection and grants it commits to.

use super::super::collection::{RunError, normalize_run, run_text};
use super::super::items::Normalized;
use super::super::{
    PrincipalCollectionKind, PrincipalContainerGrant, PrincipalProjectionMember, PrincipalState,
    PrincipalStateMember,
};
use super::same_number;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::{
    JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse, refuse_error,
};

/// A chain entry as it is given.
#[derive(Debug, Clone, Copy)]
pub struct PolicyChainEntryInput<'t> {
    /// The signed state: an unsigned state, its `stateHash`, and its
    /// `signature`.
    pub state: JsValue<'t>,
    /// The projection the state commits to.
    pub projection: JsValue<'t>,
    /// The container grants the state commits to.
    pub grants: JsValue<'t>,
}

impl<'t> PolicyChainEntryInput<'t> {
    /// The `state`, `projection`, and `grants` of `entry`.
    ///
    /// # Errors
    ///
    /// A plain `Error` for an entry that is no object, where the TypeScript
    /// threw the engine's `TypeError` or read a property of a primitive.
    pub fn of(entry: JsValue<'t>) -> KeyingResult<Self> {
        let Some(record) = entry.as_record() else {
            return refuse_error("principal policy chain entry must be an object");
        };
        Ok(Self {
            state: record.get("state"),
            projection: record.get("projection"),
            grants: record.get("grants"),
        })
    }
}

/// A chain entry every check of `normalizePrincipalPolicyStateChainEntry`
/// accepted.
#[derive(Debug, Clone, PartialEq)]
pub struct PolicyChainEntry<'t> {
    /// The state, normalized.
    pub state: PrincipalState<'t>,
    /// The bytes the state's signature covers.
    pub frame: Vec<u8>,
    /// The state's hash, as the entry gave it: lowercase hex of the SHA-256
    /// of [`frame`](Self::frame).
    pub state_hash: &'t str,
    /// The state's `signature` text, if it holds well-formed text.
    pub signature: Option<&'t str>,
    /// The projection in canonical order.
    pub projection: Vec<PrincipalProjectionMember<'t>>,
    /// Where each member of [`projection`](Self::projection) stood in the
    /// projection as it was given.
    pub projection_order: Vec<usize>,
    /// The grants in canonical order.
    pub grants: Vec<PrincipalContainerGrant<'t>>,
    /// Where each grant of [`grants`](Self::grants) stood as it was given.
    pub grant_order: Vec<usize>,
}

/// `value` as a count compares with a collection's length.
fn is_count(value: f64, length: usize) -> bool {
    u32::try_from(length).is_ok_and(|length| same_number(f64::from(length), value))
}

fn mismatch<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::HashMismatch, message)
}

fn is_root(root: &str, items: &[Normalized<'_>]) -> bool {
    encode_lower_hex(&sha256_bytes(run_text(items).as_bytes())) == root
}

/// `verifyPrincipalPolicyProjectionCommitments`: the state commits to the
/// projection, to its members, and to how many there are.
fn check_projection(
    kind: PrincipalCollectionKind,
    state: &PrincipalState<'_>,
    projection: &[Normalized<'_>],
) -> KeyingResult<()> {
    // The roots refuse a member given twice, which the normalizer keeps.
    let twice = projection
        .iter()
        .zip(projection.iter().skip(1))
        .any(|(member, next)| member.key() == next.key());
    if twice {
        return Err(kind.duplicate());
    }
    if !is_root(state.projection_root, projection) {
        return mismatch("principal policy projection root does not match projection");
    }
    let members: Vec<Normalized<'_>> = projection
        .iter()
        .map(|member| {
            Normalized::Member(PrincipalStateMember {
                user_id: member.key(),
            })
        })
        .collect();
    if !is_root(state.membership_root, &members) {
        return mismatch("principal policy membership root does not match projection");
    }
    if !is_count(state.member_count, projection.len()) {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "principal policy projection count does not match state member count",
        );
    }
    Ok(())
}

/// One collection of an entry, normalized.
fn normalized(
    kind: PrincipalCollectionKind,
    items: JsValue<'_>,
    refuse_duplicates: bool,
) -> KeyingResult<(Vec<Normalized<'_>>, Vec<usize>)> {
    match normalize_run(kind, items, None, refuse_duplicates) {
        Ok(run) => Ok((run.items, run.order)),
        Err(RunError::Refused(refusal)) => Err(refusal),
        // A whole collection follows nothing, so it is never out of order.
        Err(RunError::OutOfOrder) => Err(kind.duplicate()),
    }
}

/// `normalizePrincipalPolicyStateChainEntry`: the entry, once its state
/// hashes to the hash it is given with and commits to its projection and its
/// grants.
///
/// # Errors
///
/// In the order the TypeScript checks: the refusal of the projection's
/// normalizer; the refusal of the state's; `hash_mismatch` for a state that
/// does not hash to its `stateHash`; a plain `Error` for a member given
/// twice; `hash_mismatch` or `invalid_shape` for a projection the state does
/// not commit to; `invalid_shape`, with the message of the normalizer's
/// refusal, for grants that are not grants; and `hash_mismatch` or
/// `invalid_shape` for grants the state does not commit to.
pub fn normalize_policy_chain_entry(
    input: PolicyChainEntryInput<'_>,
) -> KeyingResult<PolicyChainEntry<'_>> {
    let projection_kind = PrincipalCollectionKind::Projection;
    let (projection, projection_order) = normalized(projection_kind, input.projection, false)?;
    let state = PrincipalState::normalize(input.state)?;
    let frame = state.frame();
    let record = input.state.as_record();
    let state_hash = record
        .and_then(|record| record.get("stateHash").well_formed_str())
        .filter(|given| *given == encode_lower_hex(&sha256_bytes(&frame)));
    let Some(state_hash) = state_hash else {
        return mismatch("principal policy state hash does not match signed state");
    };
    check_projection(projection_kind, &state, &projection)?;

    let grant_kind = PrincipalCollectionKind::Grants;
    let (grants, grant_order) = normalized(grant_kind, input.grants, true).or_else(|refusal| {
        refuse::<(Vec<Normalized<'_>>, Vec<usize>)>(
            KeyingVerificationCode::InvalidShape,
            refusal.message,
        )
    })?;
    if !is_root(state.grant_root, &grants) {
        return mismatch("principal policy grant root does not match grant projection");
    }
    if !is_count(state.grant_count, grants.len()) {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "principal policy grant count does not match grant projection",
        );
    }
    Ok(PolicyChainEntry {
        state,
        frame,
        state_hash,
        signature: record.and_then(|record| record.get("signature").well_formed_str()),
        projection: projection
            .into_iter()
            .filter_map(|item| match item {
                Normalized::Projection(member) => Some(member),
                _ => None,
            })
            .collect(),
        projection_order,
        grants: grants
            .into_iter()
            .filter_map(|item| match item {
                Normalized::Grant(grant) => Some(grant),
                _ => None,
            })
            .collect(),
        grant_order,
    })
}

/// The refusal a verifier that runs under `runVerifier` gives for `refusal`:
/// a `KeyingVerificationError` as it is, and any other error as
/// `invalid_shape` with its message.
#[must_use]
pub fn as_verifier_refusal(refusal: KeyingRefusal) -> KeyingRefusal {
    match refusal.verification_code() {
        Some(_) => refusal,
        None => KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, refusal.message),
    }
}
