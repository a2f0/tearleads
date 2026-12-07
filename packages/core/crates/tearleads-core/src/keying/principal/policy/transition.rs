//! What a principal state may change from the state before it.

use core::cmp::Ordering;

use super::super::{PreviousStateHash, PrincipalContainerGrant, PrincipalProjectionMember};
use super::entry::PolicyChainEntry;
use super::same_number;
use crate::canonical::compare_canonical_strings;
use crate::keying::{KeyingRefusal, KeyingVerificationCode};

/// `PrincipalPolicyTransitionMismatchCode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransitionMismatchCode {
    /// The key epoch advanced and the key did not change.
    EpochAdvanceWithoutKeyMaterial,
    /// A container grant was dropped at the same key epoch.
    GrantRemovalWithoutKeyRotation,
    /// The key changed at the same key epoch.
    KeyChangeWithoutEpoch,
    /// The key epoch went back.
    KeyEpochDecrease,
    /// The key epoch advanced by more than one.
    KeyEpochJump,
    /// A continuing member has another identity.
    MemberIdentityChanged,
    /// The state does not name the state before as its predecessor.
    PreviousHashMismatch,
    /// The states are of two principals.
    PrincipalMismatch,
    /// A member was dropped or demoted without a new key epoch and key.
    ShrinkWithoutKeyRotation,
    /// The state's version is not the next.
    VersionNotContiguous,
}

impl TransitionMismatchCode {
    /// The code as `@tearleads/crypto` spells it.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::EpochAdvanceWithoutKeyMaterial => "epoch_advance_without_key_material",
            Self::GrantRemovalWithoutKeyRotation => "grant_removal_without_key_rotation",
            Self::KeyChangeWithoutEpoch => "key_change_without_epoch",
            Self::KeyEpochDecrease => "key_epoch_decrease",
            Self::KeyEpochJump => "key_epoch_jump",
            Self::MemberIdentityChanged => "member_identity_changed",
            Self::PreviousHashMismatch => "previous_hash_mismatch",
            Self::PrincipalMismatch => "principal_mismatch",
            Self::ShrinkWithoutKeyRotation => "shrink_without_key_rotation",
            Self::VersionNotContiguous => "version_not_contiguous",
        }
    }

    /// The transition's message.
    #[must_use]
    pub const fn message(self) -> &'static str {
        match self {
            Self::EpochAdvanceWithoutKeyMaterial => {
                "Principal policy key epoch advance requires new key material"
            }
            Self::GrantRemovalWithoutKeyRotation => {
                "Principal policy grant removal requires a new key epoch"
            }
            Self::KeyChangeWithoutEpoch => "Principal policy key change requires a new key epoch",
            Self::KeyEpochDecrease => "Principal policy key epoch cannot decrease",
            Self::KeyEpochJump => "Principal policy key epoch must advance by exactly one",
            Self::MemberIdentityChanged => {
                "Principal policy continuing member identity cannot change"
            }
            Self::PreviousHashMismatch => "Principal policy transition previous hash mismatch",
            Self::PrincipalMismatch => "Principal policy transition principal mismatch",
            Self::ShrinkWithoutKeyRotation => {
                "Principal policy shrink requires a new key epoch and key material"
            }
            Self::VersionNotContiguous => "Principal policy transition version is not contiguous",
        }
    }

    /// `throwPrincipalPolicyTransitionError`: the refusal a chain verifier
    /// gives for the mismatch. `key_epoch_reuse` classifies every violation
    /// of epoch and key material continuity.
    #[must_use]
    pub fn refusal(self) -> KeyingRefusal {
        let code = match self {
            Self::EpochAdvanceWithoutKeyMaterial
            | Self::GrantRemovalWithoutKeyRotation
            | Self::KeyChangeWithoutEpoch
            | Self::KeyEpochDecrease
            | Self::KeyEpochJump
            | Self::ShrinkWithoutKeyRotation => KeyingVerificationCode::KeyEpochReuse,
            Self::MemberIdentityChanged => KeyingVerificationCode::HashMismatch,
            Self::PreviousHashMismatch => KeyingVerificationCode::StalePredecessor,
            Self::PrincipalMismatch | Self::VersionNotContiguous => {
                KeyingVerificationCode::InvalidShape
            }
        };
        KeyingRefusal::verification(code, self.message())
    }
}

/// The member a `Map` keyed by user id holds for `user_id`: the last of
/// `projection`, which is in canonical order, with that id.
pub(in crate::keying::principal) fn member_of<'p, 't>(
    projection: &'p [PrincipalProjectionMember<'t>],
    user_id: &str,
) -> Option<&'p PrincipalProjectionMember<'t>> {
    let after = projection.partition_point(|member| {
        compare_canonical_strings(member.user_id, user_id) != Ordering::Greater
    });
    projection
        .get(after.checked_sub(1)?)
        .filter(|member| member.user_id == user_id)
}

fn role_rank(role: &str) -> u8 {
    if role == "admin" { 2 } else { 1 }
}

/// `hasPrincipalPolicyProjectionShrink`: a member is gone, or has a lesser
/// role.
fn shrinks(
    previous: &[PrincipalProjectionMember<'_>],
    current: &[PrincipalProjectionMember<'_>],
) -> bool {
    previous.iter().any(|before| {
        member_of(current, before.user_id)
            .is_none_or(|now| role_rank(now.role) < role_rank(before.role))
    })
}

/// `hasPrincipalPolicyGrantRemoval`: a container is no longer granted.
/// Container KEK wraps sealed to a group's key stay stored after the group
/// loses a grant, so dropping a container needs a new key, as a shrink does.
fn drops_a_grant(
    previous: &[PrincipalContainerGrant<'_>],
    current: &[PrincipalContainerGrant<'_>],
) -> bool {
    // The grants are in canonical order of their containers.
    previous.iter().any(|before| {
        current
            .binary_search_by(|now| {
                compare_canonical_strings(now.container_id, before.container_id)
            })
            .is_err()
    })
}

/// `getPrincipalMemberIdentityMismatch`: identity is immutable even when
/// roles or the principal's own key change.
fn changes_an_identity(
    previous: &[PrincipalProjectionMember<'_>],
    current: &[PrincipalProjectionMember<'_>],
) -> bool {
    current.iter().any(|now| {
        member_of(previous, now.user_id).is_some_and(|before| {
            before.identity_bundle_fingerprint != now.identity_bundle_fingerprint
        })
    })
}

/// `getPrincipalPolicyTransitionMismatch`: why `current` may not follow
/// `previous`, or `None` if it may.
#[must_use]
pub fn principal_policy_transition_mismatch(
    previous: &PolicyChainEntry<'_>,
    current: &PolicyChainEntry<'_>,
) -> Option<TransitionMismatchCode> {
    use TransitionMismatchCode as Code;
    let (before, now) = (&previous.state, &current.state);
    if now.principal_type != before.principal_type || now.principal_id != before.principal_id {
        return Some(Code::PrincipalMismatch);
    }
    if !same_number(now.version, before.version + 1.0) {
        return Some(Code::VersionNotContiguous);
    }
    if now.prev_state_hash != PreviousStateHash::Hash(previous.state_hash) {
        return Some(Code::PreviousHashMismatch);
    }
    if now.key_epoch < before.key_epoch {
        return Some(Code::KeyEpochDecrease);
    }
    if now.key_epoch > before.key_epoch + 1.0 {
        return Some(Code::KeyEpochJump);
    }
    let key_changed = now.encapsulation_public_key != before.encapsulation_public_key
        || now.key_fingerprint != before.key_fingerprint;
    let same_epoch = same_number(now.key_epoch, before.key_epoch);
    if same_epoch && key_changed {
        return Some(Code::KeyChangeWithoutEpoch);
    }
    if now.key_epoch > before.key_epoch && !key_changed {
        return Some(Code::EpochAdvanceWithoutKeyMaterial);
    }
    let not_rotated = now.key_epoch <= before.key_epoch;
    if shrinks(&previous.projection, &current.projection) && (not_rotated || !key_changed) {
        return Some(Code::ShrinkWithoutKeyRotation);
    }
    if drops_a_grant(&previous.grants, &current.grants) && not_rotated {
        return Some(Code::GrantRemovalWithoutKeyRotation);
    }
    changes_an_identity(&previous.projection, &current.projection)
        .then_some(Code::MemberIdentityChanged)
}
