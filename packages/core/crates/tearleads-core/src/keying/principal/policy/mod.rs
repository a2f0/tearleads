//! Principal policies: the chain of signed states that says who a group's
//! or an organization's members and admins are, and what follows from one.
//!
//! [`verify_principal_policy`] is `verifyPrincipalPolicyBundle` and
//! `verifyPrincipalPolicySnapshot`. What it is built from is public, so a
//! verifier of another service that holds policy evidence calls it here
//! instead of crossing into `@tearleads/crypto`.

mod authority;
mod chain;
mod current;
mod entry;
mod reference;
mod signers;
mod stream;
mod stream_chain;
mod stream_store;
mod transition;
mod verify;

use core::cmp::Ordering;

pub use self::authority::{ExternalAuthority, ExternalAuthorityProgress};
pub use self::chain::{
    PolicyChainPrincipal, PolicyChainWalk, check_initial_entry, check_successor_entry,
};
pub use self::current::{
    ExpectedCurrent, MalformedCurrent, PolicyCurrentInput, verify_policy_current,
    verify_principal_policy_member_envelopes, verify_principal_policy_payload,
};
pub use self::entry::{
    EntryGrants, EntryProjection, PolicyChainEntry, PolicyChainEntryInput, as_verifier_refusal,
    normalize_policy_chain_entry,
};
pub use self::reference::{
    MembershipAt, PolicyCheckpoint, PolicyHead, PolicyHeadValue, PrincipalPolicyDirectory,
    ReferencedPolicyEntry, ResolvedPolicyReference, check_principal_policy_member,
    policy_head_matches_value, principal_policy_entry_for_reference,
    resolve_principal_policy_references, verify_principal_policy_checkpoint,
};
pub use self::signers::{PolicySignerKeys, require_policy_chain_signatures};
pub use self::stream::step_principal_policy;
pub use self::transition::TransitionMismatchCode;
#[cfg(test)]
pub use self::transition::principal_policy_transition_mismatch;
pub use self::verify::{
    PolicyChainInput, PolicyCurrentArtifacts, VerifiedPolicyChain, verify_principal_policy,
};

/// `left === right` for two numbers: a number that is not one equals
/// nothing, and the two zeros are one.
pub(super) fn same_number(left: f64, right: f64) -> bool {
    left.partial_cmp(&right) == Some(Ordering::Equal)
}

#[cfg(test)]
mod stream_chain_tests;
#[cfg(test)]
mod stream_fixture;
#[cfg(test)]
mod stream_tests;
#[cfg(test)]
mod tests;
