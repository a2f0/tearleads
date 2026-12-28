//! Direct Kani bounded model-checking proof harnesses for global trusted
//! identity pins (`trusted_user_identity_pins`), organization-scoped observed
//! identity pins (`organization_observed_identity_pins`), and backup-restore
//! global supersession folds (`backup::anchors_pins`).

use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedPinUpsertDecision, decide_trusted_pin_upsert,
};
use tearleads_client::repos::org_identity_pins::{
    GlobalPinCandidateMatch, OrgObservedPinUpsertDecision, OrgPinGlobalCheckState,
    decide_org_observed_pin_upsert, step_org_pin_global_check,
};

const fn decode_provenance(tag: u8) -> IdentityPinProvenance {
    match tag % 3 {
        0 => IdentityPinProvenance::Observed,
        1 => IdentityPinProvenance::Link,
        _ => IdentityPinProvenance::SelfPin,
    }
}

const fn decode_opt_provenance(tag: u8) -> Option<IdentityPinProvenance> {
    match tag % 4 {
        0 => None,
        1 => Some(IdentityPinProvenance::Observed),
        2 => Some(IdentityPinProvenance::Link),
        _ => Some(IdentityPinProvenance::SelfPin),
    }
}

const fn decode_opt_bool(tag: u8) -> Option<bool> {
    match tag % 3 {
        0 => None,
        1 => Some(false),
        _ => Some(true),
    }
}

const fn decode_global_candidate(bits: u8) -> GlobalPinCandidateMatch {
    GlobalPinCandidateMatch {
        same_domain: (bits & 0x01) != 0,
        same_user: (bits & 0x02) != 0,
        same_signing_key: (bits & 0x04) != 0,
        global_provenance: match (bits >> 3) & 0x03 {
            0 => IdentityPinProvenance::Observed,
            1 => IdentityPinProvenance::Link,
            _ => IdentityPinProvenance::SelfPin,
        },
        in_conflict_scope: (bits & 0x20) != 0,
        keys_match: (bits & 0x40) != 0,
    }
}

const fn is_verified_superseding_row(c: GlobalPinCandidateMatch) -> bool {
    c.same_domain
        && (c.same_user || c.same_signing_key)
        && !matches!(c.global_provenance, IdentityPinProvenance::Observed)
}

const fn is_in_scope_observed_conflict(c: GlobalPinCandidateMatch) -> bool {
    c.same_domain
        && (c.same_user || c.same_signing_key)
        && matches!(c.global_provenance, IdentityPinProvenance::Observed)
        && c.in_conflict_scope
        && (!c.same_user || !c.keys_match)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OutcomeClass {
    NotSuperseded,
    Conflict,
    Superseded,
}

const fn classify_global_check(state: OrgPinGlobalCheckState) -> OutcomeClass {
    match state {
        OrgPinGlobalCheckState::NotSuperseded => OutcomeClass::NotSuperseded,
        OrgPinGlobalCheckState::DeferredSameUserConflict
        | OrgPinGlobalCheckState::DeferredSigningKeyConflict => OutcomeClass::Conflict,
        OrgPinGlobalCheckState::Superseded => OutcomeClass::Superseded,
    }
}

/// Proves monotonic provenance (`Observed < Link < SelfPin`), immutability of
/// verified pins, verified-supersedes-observed replacement/eviction, and
/// org-observed cleanup rules for `decide_trusted_pin_upsert`.
///
/// # Panics
/// Panics if provenance ever regresses, a verified pin is overwritten on key
/// mismatch, an `Observed` candidate evicts or supersedes another pin, or a
/// verified upsert omits clearing superseded org-observed pins.
pub fn prove_trusted_identity_pin_upsert(
    format_version: i64,
    cand_prov_tag: u8,
    existing_tag: u8,
    keys_match: bool,
    other_holder_tag: u8,
) {
    let cand = decode_provenance(cand_prov_tag);
    let existing = decode_opt_provenance(existing_tag).map(|prov| (prov, keys_match));
    let other_holder = decode_opt_provenance(other_holder_tag);
    let cand_verified = cand >= IdentityPinProvenance::Link;

    let decision = decide_trusted_pin_upsert(format_version, cand, existing, other_holder);

    if format_version != 1 {
        assert_eq!(decision, TrustedPinUpsertDecision::InvalidFormatVersion);
        return;
    }

    if let Some((existing_prov, true)) = existing {
        let expected_eff = existing_prov.max(cand);
        assert_eq!(
            decision,
            TrustedPinUpsertDecision::KeepOrUpgradeExisting {
                upgrade_provenance: cand > existing_prov,
                effective_provenance: expected_eff,
                clear_org_observed: expected_eff >= IdentityPinProvenance::Link,
            }
        );
        return;
    }

    if let Some((existing_prov, false)) = existing
        && !(existing_prov == IdentityPinProvenance::Observed && cand_verified)
    {
        assert_eq!(decision, TrustedPinUpsertDecision::EquivocationSameUser);
        return;
    }

    if let Some(other_prov) = other_holder
        && !(other_prov == IdentityPinProvenance::Observed && cand_verified)
    {
        assert_eq!(
            decision,
            TrustedPinUpsertDecision::EquivocationSigningKeyHolder
        );
        return;
    }

    assert_eq!(
        decision,
        TrustedPinUpsertDecision::Insert {
            replace_same_user_observed: existing.is_some(),
            evict_other_observed_key_holders: other_holder.is_some(),
            clear_org_observed: cand_verified,
        }
    );
}

#[cfg(kani)]
#[kani::proof]
#[kani::unwind(4)]
fn kani_trusted_identity_pin_upsert_monotonic_and_equivocation_safe() {
    prove_trusted_identity_pin_upsert(
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
    );
}

/// Proves global-pin precedence, organization-scoped immutability, cross-user
/// signing key uniqueness, and input validation for
/// `decide_org_observed_pin_upsert`.
///
/// # Panics
/// Panics if an org-observed upsert ever duplicates or contradicts a global
/// pin, mutates an existing org pin, or allows cross-user signing key reuse.
#[allow(clippy::fn_params_excessive_bools)]
pub fn prove_org_observed_identity_pin_upsert(
    org_empty: bool,
    format_version: i64,
    cand_prov_tag: u8,
    global_same_tag: u8,
    global_other: bool,
    org_same_tag: u8,
    org_other: bool,
) {
    let cand = decode_provenance(cand_prov_tag);
    let global_same = decode_opt_bool(global_same_tag);
    let org_same = decode_opt_bool(org_same_tag);

    let decision = decide_org_observed_pin_upsert(
        org_empty,
        format_version,
        cand,
        global_same,
        global_other,
        org_same,
        org_other,
    );

    if org_empty {
        assert_eq!(
            decision,
            OrgObservedPinUpsertDecision::InvalidOrganizationId
        );
        return;
    }
    if format_version != 1 {
        assert_eq!(decision, OrgObservedPinUpsertDecision::InvalidFormatVersion);
        return;
    }
    if cand != IdentityPinProvenance::Observed {
        assert_eq!(decision, OrgObservedPinUpsertDecision::InvalidProvenance);
        return;
    }

    // Global pin always takes precedence over org-scoped rows.
    if let Some(matched) = global_same {
        assert_eq!(
            decision,
            if matched {
                OrgObservedPinUpsertDecision::ReuseGlobalPin
            } else {
                OrgObservedPinUpsertDecision::EquivocationGlobalSameUser
            }
        );
        return;
    }
    if global_other {
        assert_eq!(
            decision,
            OrgObservedPinUpsertDecision::EquivocationGlobalSigningKey
        );
        return;
    }
    if let Some(matched) = org_same {
        assert_eq!(
            decision,
            if matched {
                OrgObservedPinUpsertDecision::KeepExistingOrgPin
            } else {
                OrgObservedPinUpsertDecision::EquivocationOrgSameUser
            }
        );
        return;
    }
    if org_other {
        assert_eq!(
            decision,
            OrgObservedPinUpsertDecision::EquivocationOrgSigningKey
        );
        return;
    }
    assert_eq!(decision, OrgObservedPinUpsertDecision::Insert);
}

#[cfg(kani)]
#[kani::proof]
#[kani::unwind(4)]
fn kani_org_observed_identity_pin_upsert_precedence_and_immutability() {
    prove_org_observed_identity_pin_upsert(
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
    );
}

/// Proves verified-global supersession dominance, absorbing `Superseded`,
/// out-of-scope anti-bricking isolation, and order-independence of outcome
/// class (`Superseded` vs `Conflict` vs `NotSuperseded`) for
/// `step_org_pin_global_check`.
///
/// # Panics
/// Panics if a verified global pin fails to supersede an org-observed row, if
/// an unverified global pin supersedes, if an out-of-scope row causes a
/// conflict, or if row ordering alters the supersession/conflict outcome class.
pub fn prove_org_pin_backup_global_supersession(a_bits: u8, b_bits: u8, c_bits: u8) {
    let a = decode_global_candidate(a_bits);
    let b = decode_global_candidate(b_bits);
    let c = decode_global_candidate(c_bits);

    // Absorbing supersession.
    assert_eq!(
        step_org_pin_global_check(OrgPinGlobalCheckState::Superseded, a),
        OrgPinGlobalCheckState::Superseded
    );

    // Out-of-scope observed row never creates a conflict (anti-bricking).
    if matches!(a.global_provenance, IdentityPinProvenance::Observed) && !a.in_conflict_scope {
        assert_eq!(
            step_org_pin_global_check(OrgPinGlobalCheckState::NotSuperseded, a),
            OrgPinGlobalCheckState::NotSuperseded
        );
    }

    let fold3 = |r0, r1, r2| {
        let s1 = step_org_pin_global_check(OrgPinGlobalCheckState::NotSuperseded, r0);
        let s2 = step_org_pin_global_check(s1, r1);
        step_org_pin_global_check(s2, r2)
    };

    let abc = fold3(a, b, c);
    let cba = fold3(c, b, a);
    let bac = fold3(b, a, c);

    let any_verified = is_verified_superseding_row(a)
        || is_verified_superseding_row(b)
        || is_verified_superseding_row(c);
    let any_conflict = is_in_scope_observed_conflict(a)
        || is_in_scope_observed_conflict(b)
        || is_in_scope_observed_conflict(c);

    let expected_class = if any_verified {
        OutcomeClass::Superseded
    } else if any_conflict {
        OutcomeClass::Conflict
    } else {
        OutcomeClass::NotSuperseded
    };

    assert_eq!(classify_global_check(abc), expected_class);
    assert_eq!(classify_global_check(cba), expected_class);
    assert_eq!(classify_global_check(bac), expected_class);
}

#[cfg(kani)]
#[kani::proof]
#[kani::unwind(4)]
fn kani_org_pin_backup_global_supersession_dominance_and_commutativity() {
    prove_org_pin_backup_global_supersession(kani::any(), kani::any(), kani::any());
}

#[cfg(test)]
#[test]
fn kani_predicate_trusted_identity_pin_upsert() {
    for fv in [0, 1, 2] {
        for packed in 0_u8..(3 * 4 * 2 * 4) {
            prove_trusted_identity_pin_upsert(
                fv,
                packed % 3,
                (packed / 3) % 4,
                ((packed / 12) % 2) != 0,
                (packed / 24) % 4,
            );
        }
    }
    bolero::check!()
        .with_type::<(i64, u8, u8, bool, u8)>()
        .for_each(|(fv, cand, ex, matched, other)| {
            prove_trusted_identity_pin_upsert(*fv, *cand, *ex, *matched, *other);
        });
}

#[cfg(test)]
#[test]
fn kani_predicate_org_observed_identity_pin_upsert() {
    for fv in [0, 1, 2] {
        for g_bits in 0_u8..(2 * 3 * 3 * 2) {
            for o_bits in 0_u8..(3 * 2) {
                prove_org_observed_identity_pin_upsert(
                    (g_bits % 2) != 0,
                    fv,
                    (g_bits / 2) % 3,
                    (g_bits / 6) % 3,
                    (g_bits / 18) != 0,
                    o_bits % 3,
                    (o_bits / 3) != 0,
                );
            }
        }
    }
    bolero::check!()
        .with_type::<(bool, i64, u8, u8, bool, u8, bool)>()
        .for_each(|(oe, fv, cand, gs, go, os, oo)| {
            prove_org_observed_identity_pin_upsert(*oe, *fv, *cand, *gs, *go, *os, *oo);
        });
}

#[cfg(test)]
#[test]
fn kani_predicate_org_pin_backup_global_supersession() {
    bolero::check!()
        .with_type::<(u8, u8, u8)>()
        .for_each(|(a, b, c)| prove_org_pin_backup_global_supersession(*a, *b, *c));
}
