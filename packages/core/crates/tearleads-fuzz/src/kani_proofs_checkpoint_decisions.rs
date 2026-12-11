//! Direct Kani bounded model-checking proof harnesses for `tearleads-client`'s
//! pure, zero-allocation checkpoint transition helpers shared by SQLite
//! checkpoint repositories (`repos::checkpoints`) and `.tbu` v19 backup
//! security-anchor merges (`backup::anchors`, `backup::anchors_terminal`).

use std::cmp::Ordering;

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpointDecision, DocumentPurgeCheckpointDecision, DocumentPurgeCheckpointRef,
    PrincipalPolicyCheckpointDecision, PrincipalPolicyPinRef, PrincipalPolicyStateRef,
    decide_access_manifest_checkpoint_transition, decide_document_purge_checkpoint_transition,
    decide_principal_policy_checkpoint_transition,
};

// Compact distinct hash tokens keep CBMC `memcmp` unrolling shallow while
// exercising the exact symbolic equality paths of the decision helpers.
const HASH_CP: &str = "h0";
const HASH_MID: &str = "h1";
const HASH_CUR: &str = "h2";
const HASH_FORK: &str = "h3";

/// Proves anti-rollback, same-epoch equivocation refusal, idempotence, and
/// monotonic merge commutativity of `decide_access_manifest_checkpoint_transition`.
///
/// # Panics
/// Panics if checkpoint transition classification or merge commutativity fails.
pub fn prove_access_manifest_checkpoint_transition(
    has_existing: bool,
    stored_epoch: i64,
    candidate_epoch: i64,
    same_hash: bool,
) {
    let cand_hash = if same_hash { HASH_CP } else { HASH_FORK };
    let existing = has_existing.then_some((stored_epoch, HASH_CP));
    let decision =
        decide_access_manifest_checkpoint_transition(existing, candidate_epoch, cand_hash);

    if candidate_epoch < 1 {
        assert_eq!(decision, AccessManifestCheckpointDecision::InvalidEpoch);
        return;
    }
    if !has_existing {
        assert_eq!(decision, AccessManifestCheckpointDecision::Advance);
        return;
    }

    match candidate_epoch.cmp(&stored_epoch) {
        Ordering::Less => assert_eq!(
            decision,
            AccessManifestCheckpointDecision::Rollback {
                stored_epoch,
                candidate_epoch,
            }
        ),
        Ordering::Equal if same_hash => {
            assert_eq!(decision, AccessManifestCheckpointDecision::KeepExisting);
        }
        Ordering::Equal => assert_eq!(
            decision,
            AccessManifestCheckpointDecision::Equivocation {
                epoch: stored_epoch,
            }
        ),
        Ordering::Greater => assert_eq!(decision, AccessManifestCheckpointDecision::Advance),
    }

    if stored_epoch >= 1 {
        let rev = decide_access_manifest_checkpoint_transition(
            Some((candidate_epoch, cand_hash)),
            stored_epoch,
            HASH_CP,
        );
        let winner = |a_ep: i64, a_h: &'static str, b_ep: i64, b_h: &'static str, d| match d {
            AccessManifestCheckpointDecision::Advance => Some((b_ep, b_h)),
            AccessManifestCheckpointDecision::KeepExisting
            | AccessManifestCheckpointDecision::Rollback { .. } => Some((a_ep, a_h)),
            AccessManifestCheckpointDecision::Equivocation { .. }
            | AccessManifestCheckpointDecision::InvalidEpoch => None,
        };
        assert_eq!(
            winner(stored_epoch, HASH_CP, candidate_epoch, cand_hash, decision),
            winner(candidate_epoch, cand_hash, stored_epoch, HASH_CP, rev),
        );
    }
}

/// Proves immutable organization ownership, `OwnerOnly -> Pinned` promotion
/// (never demotion), anti-rollback, and same-version equivocation refusal for
/// `decide_principal_policy_checkpoint_transition`.
///
/// # Panics
/// Panics if ownership immutability, anti-rollback, or equivocation rules fail.
pub fn prove_principal_policy_checkpoint_transition(
    existing_mode: u8,
    stored_version: i64,
    candidate_version: i64,
    flags: u8,
) {
    let candidate_pinned = (flags & 0x01) != 0;
    let same_org = (flags & 0x02) != 0;
    let same_hash = (flags & 0x04) != 0;

    let existing = match existing_mode % 3 {
        0 => None,
        1 => Some(PrincipalPolicyStateRef {
            organization_id: "org-1",
            pin: PrincipalPolicyPinRef::OwnerOnly,
        }),
        _ => Some(PrincipalPolicyStateRef {
            organization_id: "org-1",
            pin: PrincipalPolicyPinRef::Pinned {
                version: stored_version,
                state_hash: HASH_CP,
            },
        }),
    };
    let candidate = PrincipalPolicyStateRef {
        organization_id: if same_org { "org-1" } else { "org-2" },
        pin: if candidate_pinned {
            PrincipalPolicyPinRef::Pinned {
                version: candidate_version,
                state_hash: if same_hash { HASH_CP } else { HASH_FORK },
            }
        } else {
            PrincipalPolicyPinRef::OwnerOnly
        },
    };

    let decision = decide_principal_policy_checkpoint_transition(existing, candidate);

    if candidate_pinned && candidate_version < 1 {
        assert_eq!(decision, PrincipalPolicyCheckpointDecision::InvalidVersion);
        return;
    }
    let Some(stored) = existing else {
        assert_eq!(decision, PrincipalPolicyCheckpointDecision::Advance);
        return;
    };
    if !same_org {
        assert_eq!(
            decision,
            PrincipalPolicyCheckpointDecision::OwnershipMismatch
        );
        return;
    }
    if !candidate_pinned {
        assert_eq!(decision, PrincipalPolicyCheckpointDecision::KeepExisting);
        return;
    }
    match stored.pin {
        PrincipalPolicyPinRef::OwnerOnly => {
            assert_eq!(decision, PrincipalPolicyCheckpointDecision::Advance);
        }
        PrincipalPolicyPinRef::Pinned { version: sv, .. } => match candidate_version.cmp(&sv) {
            Ordering::Less => assert_eq!(
                decision,
                PrincipalPolicyCheckpointDecision::Rollback {
                    stored_version: sv,
                    candidate_version,
                }
            ),
            Ordering::Equal if same_hash => {
                assert_eq!(decision, PrincipalPolicyCheckpointDecision::KeepExisting);
            }
            Ordering::Equal => assert_eq!(
                decision,
                PrincipalPolicyCheckpointDecision::Equivocation { version: sv }
            ),
            Ordering::Greater => assert_eq!(decision, PrincipalPolicyCheckpointDecision::Advance),
        },
    }
}

/// Proves immutability and idempotence of terminal document purge checkpoints.
///
/// # Panics
/// Panics if a conflicting terminal purge pin is accepted or an identical one
/// is refused.
pub fn prove_document_purge_checkpoint_transition(flags: u8) {
    let has_existing = (flags & 0x01) != 0;
    let same_org = (flags & 0x02) != 0;
    let same_manifest_hash = (flags & 0x04) != 0;
    let same_purge_hash = (flags & 0x08) != 0;

    let existing = has_existing.then_some(DocumentPurgeCheckpointRef {
        organization_id: "org-1",
        document_manifest_hash: HASH_CP,
        purge_event_hash: HASH_MID,
    });
    let candidate = DocumentPurgeCheckpointRef {
        organization_id: if same_org { "org-1" } else { "org-2" },
        document_manifest_hash: if same_manifest_hash {
            HASH_CP
        } else {
            HASH_FORK
        },
        purge_event_hash: if same_purge_hash { HASH_MID } else { HASH_CUR },
    };

    let decision = decide_document_purge_checkpoint_transition(existing, candidate);
    if !has_existing {
        assert_eq!(decision, DocumentPurgeCheckpointDecision::Record);
    } else if same_org && same_manifest_hash && same_purge_hash {
        assert_eq!(decision, DocumentPurgeCheckpointDecision::KeepExisting);
    } else {
        assert_eq!(decision, DocumentPurgeCheckpointDecision::Equivocation);
    }
}

#[cfg(kani)]
mod kani_harnesses {
    use super::*;

    #[kani::proof]
    #[kani::unwind(10)]
    fn kani_access_manifest_checkpoint_transition() {
        prove_access_manifest_checkpoint_transition(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }

    #[kani::proof]
    #[kani::unwind(10)]
    fn kani_principal_policy_checkpoint_transition() {
        prove_principal_policy_checkpoint_transition(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }

    #[kani::proof]
    #[kani::unwind(10)]
    fn kani_document_purge_checkpoint_transition() {
        prove_document_purge_checkpoint_transition(kani::any());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kani_predicate_access_manifest_checkpoint_transition() {
        for (stored, cand) in [
            (1, 0),
            (1, 1),
            (1, 2),
            (i64::MAX, i64::MIN),
            (i64::MAX, i64::MAX),
        ] {
            prove_access_manifest_checkpoint_transition(true, stored, cand, true);
            prove_access_manifest_checkpoint_transition(true, stored, cand, false);
        }
        bolero::check!()
            .with_type::<(bool, i64, i64, bool)>()
            .for_each(|(has_ex, stored, cand, same)| {
                prove_access_manifest_checkpoint_transition(*has_ex, *stored, *cand, *same);
            });
    }

    #[test]
    fn kani_predicate_principal_policy_checkpoint_transition() {
        bolero::check!()
            .with_type::<(u8, i64, i64, u8)>()
            .for_each(|(mode, sv, cv, flags)| {
                prove_principal_policy_checkpoint_transition(*mode, *sv, *cv, *flags);
            });
    }

    #[test]
    fn kani_predicate_document_purge_checkpoint_transition() {
        for flags in 0..16_u8 {
            prove_document_purge_checkpoint_transition(flags);
        }
        bolero::check!()
            .with_type::<u8>()
            .for_each(|flags| prove_document_purge_checkpoint_transition(*flags));
    }
}
