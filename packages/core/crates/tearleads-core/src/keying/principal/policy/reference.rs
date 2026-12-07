//! What already verified policy evidence is asked: whether a state is the
//! one a reference cites, which entry of a policy a reference cites, and
//! whether a chain extends a local checkpoint.
//!
//! The evidence is typed: these are the fields another verifier accepted,
//! without the signatures and keys they were accepted with.

use super::entry::PolicyChainEntry;
use super::same_number;
use crate::keying::{KeyingResult, KeyingVerificationCode, refuse};

/// `ReferencedPrincipalHead`: the head of a principal state.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PolicyHead<'e> {
    /// `group` or `organization`.
    pub principal_type: &'e str,
    /// The principal.
    pub principal_id: &'e str,
    /// The state's version.
    pub version: f64,
    /// The principal's key epoch at the state.
    pub key_epoch: f64,
    /// The state's hash.
    pub state_hash: &'e str,
    /// The fingerprint of the principal's key at the state.
    pub key_fingerprint: &'e str,
}

impl<'e> PolicyHead<'e> {
    /// The head of a chain entry.
    #[must_use]
    pub const fn of(entry: &PolicyChainEntry<'e>) -> Self {
        Self {
            principal_type: entry.state.principal_type,
            principal_id: entry.state.principal_id,
            version: entry.state.version,
            key_epoch: entry.state.key_epoch,
            state_hash: entry.state_hash,
            key_fingerprint: entry.state.key_fingerprint,
        }
    }

    /// `principalPolicyStateMatchesReference`: every field of the head is
    /// the reference's.
    #[must_use]
    pub fn matches(&self, reference: &PolicyHead<'_>) -> bool {
        self == reference
    }
}

/// Which entry of a policy a reference cites.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReferencedPolicyEntry {
    /// The policy's current state.
    Current,
    /// The entry at this place in the policy's history: its retained
    /// history if it has one, and otherwise its full history.
    History(usize),
}

/// `principalPolicyEntryForReference`: the entry of a policy that
/// `reference` cites. `current` is the head of the policy's current state
/// and `history` the heads of the history a lookup reads.
#[must_use]
pub fn principal_policy_entry_for_reference(
    current: &PolicyHead<'_>,
    history: &[PolicyHead<'_>],
    reference: &PolicyHead<'_>,
) -> Option<ReferencedPolicyEntry> {
    if current.matches(reference) {
        return Some(ReferencedPolicyEntry::Current);
    }
    history
        .iter()
        .position(|head| head.matches(reference))
        .map(ReferencedPolicyEntry::History)
}

/// `PrincipalPolicyCheckpoint`: the state of a principal a device has
/// accepted. A policy's current state is compared as one.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PolicyCheckpoint<'e> {
    /// `group` or `organization`.
    pub principal_type: &'e str,
    /// The principal.
    pub principal_id: &'e str,
    /// The state's version.
    pub version: f64,
    /// The state's hash.
    pub state_hash: &'e str,
}

/// `verifyPrincipalPolicyCheckpoint`: `current`, the current state of a
/// chain, is not behind `local_checkpoint`, does not conflict with it, and
/// extends it. `chain` is the version and hash of each state of the chain.
///
/// # Errors
///
/// `object_mismatch` for a checkpoint of another principal; `rollback` for a
/// state behind it; `equivocation` for another state at its version; and
/// `stale_predecessor` for a chain that does not hold the checkpoint's
/// state.
pub fn verify_principal_policy_checkpoint<'e>(
    chain: impl IntoIterator<Item = (f64, &'e str)>,
    current: &PolicyCheckpoint<'_>,
    local_checkpoint: Option<&PolicyCheckpoint<'_>>,
) -> KeyingResult<()> {
    let Some(checkpoint) = local_checkpoint else {
        return Ok(());
    };
    if checkpoint.principal_type != current.principal_type
        || checkpoint.principal_id != current.principal_id
    {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "principal policy checkpoint does not match current principal",
        );
    }
    if current.version < checkpoint.version {
        return refuse(
            KeyingVerificationCode::Rollback,
            "principal policy state is older than the local checkpoint",
        );
    }
    // Two numbers are neither behind nor ahead and still not equal when one
    // is not a number: the chain is then searched, and holds no such state.
    if same_number(current.version, checkpoint.version) {
        if current.state_hash != checkpoint.state_hash {
            return refuse(
                KeyingVerificationCode::Equivocation,
                "principal policy state conflicts with the local checkpoint",
            );
        }
        return Ok(());
    }
    let held = chain
        .into_iter()
        .find(|(version, _)| same_number(*version, checkpoint.version));
    match held {
        Some((_, state_hash)) if state_hash == checkpoint.state_hash => Ok(()),
        _ => refuse(
            KeyingVerificationCode::StalePredecessor,
            "principal policy chain does not extend the local checkpoint",
        ),
    }
}
