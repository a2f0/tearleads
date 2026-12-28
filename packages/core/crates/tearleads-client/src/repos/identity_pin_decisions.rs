//! Pure, zero-allocation decision predicates for global trusted identity pins
//! (`trusted_user_identity_pins`), organization-scoped observed identity pins
//! (`organization_observed_identity_pins`), and backup-restore global
//! supersession checks (`backup::anchors_pins`).
//!
//! Sharing these pure predicates across SQLite repositories, `.tbu` v19 backup
//! merges, and Kani CBMC proof harnesses guarantees that live persistence and
//! formal verification exercise the exact same provenance lattice, supersession,
//! and equivocation rules.

use super::identity_pins::IdentityPinProvenance;

/// Pure decision for `upsert_trusted_user_identity_pin`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrustedPinUpsertDecision {
    /// Candidate `format_version` is not `1`.
    InvalidFormatVersion,
    /// Stored same-user pin has matching keys; raise provenance monotonically
    /// when `upgrade_provenance` is true and clear superseded org-observed pins
    /// when `clear_org_observed` is true.
    KeepOrUpgradeExisting {
        /// Whether `UPDATE ... SET provenance = ...` is required.
        upgrade_provenance: bool,
        /// Resulting monotonic provenance (`max(existing, candidate)`).
        effective_provenance: IdentityPinProvenance,
        /// Whether superseded `organization_observed_identity_pins` must be cleared.
        clear_org_observed: bool,
    },
    /// Insert the candidate pin, optionally replacing a superseded same-user
    /// `Observed` pin and/or evicting other users' `Observed` pins that held
    /// the same signing key fingerprint.
    Insert {
        /// Delete conflicting same-user `Observed` pin first.
        replace_same_user_observed: bool,
        /// Delete other users' `Observed` pins holding the same signing key first.
        evict_other_observed_key_holders: bool,
        /// Whether superseded `organization_observed_identity_pins` must be cleared.
        clear_org_observed: bool,
    },
    /// Same user already has a conflicting pin that cannot be superseded.
    EquivocationSameUser,
    /// Another user holds the same signing key with a pin that cannot be evicted.
    EquivocationSigningKeyHolder,
}

/// Evaluates `upsert_trusted_user_identity_pin` without heap allocation.
///
/// - `existing_same_user`: `Some((provenance, keys_match))` when a row already
///   exists for `(identity_trust_domain, user_id)`.
/// - `max_other_key_holder`: highest [`IdentityPinProvenance`] among other
///   users in the same trust domain currently bound to the candidate's
///   `signing_key_fingerprint`.
#[must_use]
pub const fn decide_trusted_pin_upsert(
    format_version: i64,
    candidate_provenance: IdentityPinProvenance,
    existing_same_user: Option<(IdentityPinProvenance, bool)>,
    max_other_key_holder: Option<IdentityPinProvenance>,
) -> TrustedPinUpsertDecision {
    if format_version != 1 {
        return TrustedPinUpsertDecision::InvalidFormatVersion;
    }
    let candidate_verified = !matches!(candidate_provenance, IdentityPinProvenance::Observed);
    let mut replace_same_user_observed = false;
    if let Some((existing_provenance, keys_match)) = existing_same_user {
        if keys_match {
            let upgrade_provenance = (candidate_provenance as u8) > (existing_provenance as u8);
            let effective_provenance = if upgrade_provenance {
                candidate_provenance
            } else {
                existing_provenance
            };
            let clear_org_observed =
                !matches!(effective_provenance, IdentityPinProvenance::Observed);
            return TrustedPinUpsertDecision::KeepOrUpgradeExisting {
                upgrade_provenance,
                effective_provenance,
                clear_org_observed,
            };
        }
        if matches!(existing_provenance, IdentityPinProvenance::Observed) && candidate_verified {
            replace_same_user_observed = true;
        } else {
            return TrustedPinUpsertDecision::EquivocationSameUser;
        }
    }
    let evict_other_observed_key_holders = match max_other_key_holder {
        None => false,
        Some(IdentityPinProvenance::Observed) if candidate_verified => true,
        Some(_) => return TrustedPinUpsertDecision::EquivocationSigningKeyHolder,
    };
    TrustedPinUpsertDecision::Insert {
        replace_same_user_observed,
        evict_other_observed_key_holders,
        clear_org_observed: candidate_verified,
    }
}

/// Pure decision for `upsert_org_observed_identity_pin`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrgObservedPinUpsertDecision {
    /// `organization_id` is empty.
    InvalidOrganizationId,
    /// Candidate `format_version` is not `1`.
    InvalidFormatVersion,
    /// Candidate provenance is not `Observed`.
    InvalidProvenance,
    /// Matching global pin exists; return it without duplicating in the org table.
    ReuseGlobalPin,
    /// Matching same-org observed pin exists; return it unchanged.
    KeepExistingOrgPin,
    /// Insert the new immutable organization-scoped observed pin.
    Insert,
    /// Conflicts with an existing global pin for the same user.
    EquivocationGlobalSameUser,
    /// Signing key is already bound to another user in global pins.
    EquivocationGlobalSigningKey,
    /// Conflicts with an existing same-org observed pin for the same user.
    EquivocationOrgSameUser,
    /// Signing key is already bound to another user in this organization.
    EquivocationOrgSigningKey,
}

/// Evaluates `upsert_org_observed_identity_pin` without heap allocation.
#[must_use]
#[allow(clippy::fn_params_excessive_bools)]
pub const fn decide_org_observed_pin_upsert(
    organization_id_empty: bool,
    format_version: i64,
    candidate_provenance: IdentityPinProvenance,
    global_same_user_keys_match: Option<bool>,
    global_other_user_holds_key: bool,
    org_same_user_keys_match: Option<bool>,
    org_other_user_holds_key: bool,
) -> OrgObservedPinUpsertDecision {
    if organization_id_empty {
        return OrgObservedPinUpsertDecision::InvalidOrganizationId;
    }
    if format_version != 1 {
        return OrgObservedPinUpsertDecision::InvalidFormatVersion;
    }
    if !matches!(candidate_provenance, IdentityPinProvenance::Observed) {
        return OrgObservedPinUpsertDecision::InvalidProvenance;
    }
    if let Some(keys_match) = global_same_user_keys_match {
        return if keys_match {
            OrgObservedPinUpsertDecision::ReuseGlobalPin
        } else {
            OrgObservedPinUpsertDecision::EquivocationGlobalSameUser
        };
    }
    if global_other_user_holds_key {
        return OrgObservedPinUpsertDecision::EquivocationGlobalSigningKey;
    }
    if let Some(keys_match) = org_same_user_keys_match {
        return if keys_match {
            OrgObservedPinUpsertDecision::KeepExistingOrgPin
        } else {
            OrgObservedPinUpsertDecision::EquivocationOrgSameUser
        };
    }
    if org_other_user_holds_key {
        return OrgObservedPinUpsertDecision::EquivocationOrgSigningKey;
    }
    OrgObservedPinUpsertDecision::Insert
}

/// Fold state for checking one `organization_observed_identity_pins` row
/// against `trusted_user_identity_pins` during backup restore merge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrgPinGlobalCheckState {
    /// No verified global supersession and no in-scope conflict observed yet.
    NotSuperseded,
    /// Deferred key mismatch against an in-scope unverified global row for the
    /// same user; may still be overridden if a later verified global row
    /// supersedes the org pin.
    DeferredSameUserConflict,
    /// Deferred signing-key conflict against an in-scope unverified global row
    /// for a different user; may still be overridden by a later verified global
    /// row.
    DeferredSigningKeyConflict,
    /// Absorbing: a verified (`Link`/`SelfPin`) global row supersedes this org
    /// observed pin, dropping it cleanly without conflict.
    Superseded,
}

/// Abstract match summary for one global pin row checked against an
/// organization-scoped observed pin row during backup restore merge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(clippy::struct_excessive_bools)]
pub struct GlobalPinCandidateMatch {
    /// Same `identity_trust_domain`.
    pub same_domain: bool,
    /// Same `user_id`.
    pub same_user: bool,
    /// Same `signing_key_fingerprint`.
    pub same_signing_key: bool,
    /// Provenance of the global row.
    pub global_provenance: IdentityPinProvenance,
    /// Whether this global row is in the active conflict-checking scope.
    pub in_conflict_scope: bool,
    /// Whether all immutable pin fields match (relevant when `same_user`).
    pub keys_match: bool,
}

/// Advances the global-pin supersession/conflict fold by one global row without
/// heap allocation.
#[must_use]
pub const fn step_org_pin_global_check(
    state: OrgPinGlobalCheckState,
    candidate: GlobalPinCandidateMatch,
) -> OrgPinGlobalCheckState {
    if matches!(state, OrgPinGlobalCheckState::Superseded) {
        return OrgPinGlobalCheckState::Superseded;
    }
    if !candidate.same_domain || (!candidate.same_user && !candidate.same_signing_key) {
        return state;
    }
    if !matches!(candidate.global_provenance, IdentityPinProvenance::Observed) {
        return OrgPinGlobalCheckState::Superseded;
    }
    if !matches!(state, OrgPinGlobalCheckState::NotSuperseded) || !candidate.in_conflict_scope {
        return state;
    }
    if candidate.same_user {
        if candidate.keys_match {
            state
        } else {
            OrgPinGlobalCheckState::DeferredSameUserConflict
        }
    } else {
        OrgPinGlobalCheckState::DeferredSigningKeyConflict
    }
}
