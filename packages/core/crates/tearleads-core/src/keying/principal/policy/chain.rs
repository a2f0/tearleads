//! A policy chain: the states of one principal, each authorized by the one
//! before it.

use super::super::PrincipalStateExternalAuthority;
use super::authority::{ExternalAuthority, ExternalAuthorityProgress};
use super::entry::PolicyChainEntry;
use super::same_number;
use super::transition::principal_policy_transition_mismatch;
use crate::keying::{KeyingResult, KeyingVerificationCode, refuse, refuse_error};

const CITES_AUTHORITY: &str =
    "directly authorized principal policy state cannot cite external authority";

fn is_admin(entry: &PolicyChainEntry<'_>, user_id: &str) -> bool {
    entry
        .projection
        .iter()
        .any(|member| member.user_id == user_id && member.role == "admin")
}

/// The principal a chain is of, as its current state names it before that
/// state is read: a field that holds no well-formed text names nothing, and
/// no entry matches it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PolicyChainPrincipal<'t> {
    /// The current state's `principalType`.
    pub principal_type: Option<&'t str>,
    /// The current state's `principalId`.
    pub principal_id: Option<&'t str>,
}

/// The walk of a chain: what each entry is checked against besides the
/// entry before it.
#[derive(Debug, Clone, PartialEq)]
pub struct PolicyChainWalk<'t, 'a> {
    principal: PolicyChainPrincipal<'t>,
    authority: &'a ExternalAuthority<'t>,
    progress: ExternalAuthorityProgress<'t>,
    next_version: f64,
}

impl<'t, 'a> PolicyChainWalk<'t, 'a> {
    /// A walk that starts at the chain's first entry.
    #[must_use]
    pub fn from_genesis(
        principal: PolicyChainPrincipal<'t>,
        authority: &'a ExternalAuthority<'t>,
    ) -> Self {
        Self {
            principal,
            authority,
            progress: ExternalAuthorityProgress::default(),
            next_version: 1.0,
        }
    }

    /// A walk that goes on behind entries already admitted, as a history
    /// verifier's next page does: `latest` is the head the last of them that
    /// cited an external authority cited, and `next_version` the version
    /// the next entry must have.
    #[must_use]
    pub const fn resume(
        principal: PolicyChainPrincipal<'t>,
        authority: &'a ExternalAuthority<'t>,
        latest: Option<PrincipalStateExternalAuthority<'t>>,
        next_version: f64,
    ) -> Self {
        Self {
            principal,
            authority,
            progress: ExternalAuthorityProgress { latest },
            next_version,
        }
    }

    /// Admits the chain's next entry. `previous` is the entry admitted
    /// before it, and `None` for the chain's first.
    ///
    /// # Errors
    ///
    /// In the order the TypeScript checks: `object_mismatch` for an entry of
    /// another principal; `stale_predecessor` for one out of place; the
    /// refusal of [`check_initial_entry`] or [`check_successor_entry`]; and
    /// `rollback` for a citation that goes back.
    pub fn admit(
        &mut self,
        entry: &PolicyChainEntry<'t>,
        previous: Option<&PolicyChainEntry<'t>>,
    ) -> KeyingResult<()> {
        if entry.is_detached() || previous.is_some_and(PolicyChainEntry::is_detached) {
            return refuse_error("detached policy entries require streamed chain transitions");
        }
        // `verifyPrincipalPolicyChainEntryIdentity`.
        if Some(entry.state.principal_type) != self.principal.principal_type
            || Some(entry.state.principal_id) != self.principal.principal_id
        {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "principal policy chain entry principal does not match current state",
            );
        }
        if !same_number(entry.state.version, self.next_version) {
            return refuse(
                KeyingVerificationCode::StalePredecessor,
                "principal policy chain entry version is not contiguous",
            );
        }
        match previous {
            Some(previous) => check_successor_entry(self.authority, entry, previous)?,
            None => check_initial_entry(self.authority, entry)?,
        }
        self.progress.admit(entry.state.external_authority)?;
        self.next_version += 1.0;
        Ok(())
    }
}

/// `verifyInitialPrincipalPolicyChainEntry`: a principal's first state is at
/// key epoch one, follows nothing, and is signed by an admin it names, or by
/// an admin of its external authority if it names no member.
///
/// # Errors
///
/// `key_epoch_reuse`, `stale_predecessor`, `invalid_shape`, or
/// `unauthorized`, in that order.
pub fn check_initial_entry(
    authority: &ExternalAuthority<'_>,
    entry: &PolicyChainEntry<'_>,
) -> KeyingResult<()> {
    use super::super::PreviousStateHash;
    let state = &entry.state;
    if !same_number(state.key_epoch, 1.0) {
        return refuse(
            KeyingVerificationCode::KeyEpochReuse,
            "initial principal policy key epoch must be 1",
        );
    }
    if state.prev_state_hash != PreviousStateHash::None {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            "initial principal policy chain entry has a previous state hash",
        );
    }
    if is_admin(entry, state.signer_user_id) {
        if state.external_authority.is_some() {
            return refuse(KeyingVerificationCode::InvalidShape, CITES_AUTHORITY);
        }
        return Ok(());
    }
    if entry.projection.is_empty()
        && authority.includes_admin_signer(state.external_authority.as_ref(), state.signer_user_id)
    {
        return Ok(());
    }
    refuse(
        KeyingVerificationCode::Unauthorized,
        "initial principal policy state signer is not an admin",
    )
}

/// `verifySuccessorPrincipalPolicyChainEntry`: a state follows the one
/// before it, is signed by an admin that one names or by an admin of its
/// external authority, and changes only what a successor may.
///
/// # Errors
///
/// `stale_predecessor`, `unauthorized`, `invalid_shape`, or the refusal of
/// the transition, in that order.
pub fn check_successor_entry(
    authority: &ExternalAuthority<'_>,
    entry: &PolicyChainEntry<'_>,
    previous: &PolicyChainEntry<'_>,
) -> KeyingResult<()> {
    use super::super::PreviousStateHash;
    let state = &entry.state;
    if state.prev_state_hash != PreviousStateHash::Hash(previous.state_hash) {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            "principal policy chain entry previous hash mismatch",
        );
    }
    let direct = is_admin(previous, state.signer_user_id);
    let external =
        authority.includes_admin_signer(state.external_authority.as_ref(), state.signer_user_id);
    if !direct && !external {
        return refuse(
            KeyingVerificationCode::Unauthorized,
            "principal policy state signer is not an admin in previous projection",
        );
    }
    if direct && state.external_authority.is_some() {
        return refuse(KeyingVerificationCode::InvalidShape, CITES_AUTHORITY);
    }
    match principal_policy_transition_mismatch(previous, entry) {
        Some(mismatch) => Err(mismatch.refusal()),
        None => Ok(()),
    }
}
