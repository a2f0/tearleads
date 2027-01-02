//! Policies of which the first states are already verified: what is refused in the states
//! after them.

#![allow(clippy::unwrap_used)]

use tearleads_client::repos::checkpoints::{PrincipalPolicyCheckpoint, PrincipalPolicyPin};
use tearleads_core::keying::principal::history_index_leaf;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode, read_artifact};

use super::verify_principal_policy_bundle_with_resume;
use crate::admin::policy_history_resume::ResumedVerifiedHistory;
use crate::admin::policy_types::{PrincipalHeadRef, SignedPrincipalPolicyOutput};
use crate::admin::tests::admin_policy_history_tests::{chain_entry, wire_state};
use crate::sync::steps::step_machine_repair_fixture::TestActor;
use crate::sync::trust::organization_admins::{OrganizationAdmins, VerifiedPolicyBundleRef};
use crate::sync::trust::parse::principal_policy_parse::PolicyBundleWire;
use crate::sync::trust::principal_sync::{PrincipalPolicySignerKey, VerifiedPrincipalPolicyHead};
use crate::sync::trust::signed_policy_fixture::{PolicyDraft, served_policy};
use crate::sync::trust::wave8b_policy_tests::organization_of;
use crate::sync::{SyncError, artifact_from_json, hex_lower};

const GROUP: &str = "grp-resumed";

/// A group of three states, of which the first is verified.
struct Resumed {
    alice: TestActor,
    states: [SignedPrincipalPolicyOutput; 3],
    signers: [PrincipalPolicySignerKey; 1],
    admins: Option<OrganizationAdmins>,
    pin: PrincipalPolicyPin,
}

impl Resumed {
    fn new() -> Self {
        let alice = TestActor::new(41, "org-1", "alice", "root");
        let sign = |draft: PolicyDraft<'_>, seed| draft.sign(seed, &alice.author, &alice.target);
        let first = sign(PolicyDraft::first("group", GROUP), 1);
        let second = sign(PolicyDraft::after(&first.head), 2);
        let third = sign(PolicyDraft::after(&second.head), 3);
        Self::with(alice, [first, second, third], None)
    }

    fn with(
        alice: TestActor,
        states: [SignedPrincipalPolicyOutput; 3],
        admins: Option<OrganizationAdmins>,
    ) -> Self {
        let signer = PrincipalPolicySignerKey {
            user_id: "alice".to_owned(),
            signing_key_fingerprint: alice.signer_fp.clone(),
            signing_public_key: alice.author.signer_public_key.clone(),
        };
        Self {
            alice,
            states,
            signers: [signer],
            admins,
            pin: PrincipalPolicyPin::OwnerOnly,
        }
    }

    fn verify(
        &self,
        expected: Option<&PrincipalHeadRef>,
    ) -> Result<VerifiedPrincipalPolicyHead, SyncError> {
        let [first, second, third] = &self.states;
        let state = artifact_from_json(&wire_state(first)).unwrap();
        let leaf = read_artifact(Some(&state), "state", history_index_leaf);
        let cited = &first.request_json["state"]["externalAuthority"];
        let resumed = ResumedVerifiedHistory {
            head: first.head.clone(),
            frontier: Vec::new(),
            latest_authority: PrincipalHeadRef::from_json(cited).ok(),
            leaf_entries: vec![(hex_lower(&leaf.unwrap().unwrap()), chain_entry(first))],
        };
        let checkpoint = PrincipalPolicyCheckpoint {
            principal_type: "group".to_owned(),
            principal_id: GROUP.to_owned(),
            organization_id: "org-1".to_owned(),
            pin: self.pin.clone(),
        };
        verify_principal_policy_bundle_with_resume(
            PolicyBundleWire::from_wire(&served_policy(third, &[first, second])),
            &self.signers,
            self.admins.as_ref(),
            expected,
            &checkpoint,
            Some(&resumed),
        )
    }

    /// The second state, but not the one that is served.
    fn another_second(&self) -> PrincipalHeadRef {
        let second = PolicyDraft::after(&self.states[0].head);
        second.sign(9, &self.alice.author, &self.alice.target).head
    }
}

fn pinned_at(head: &PrincipalHeadRef) -> PrincipalPolicyPin {
    PrincipalPolicyPin::Pinned {
        version: i64::try_from(head.version).unwrap(),
        state_hash: head.state_hash.clone(),
        updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
    }
}

fn assert_code(
    refused: Result<VerifiedPrincipalPolicyHead, SyncError>,
    code: KeyingVerificationCode,
) {
    let refused = refused.unwrap_err();
    assert!(
        matches!(&refused, SyncError::Keying(r) if r.kind == KeyingRefusalKind::Verification(code)),
        "{refused:?}"
    );
}

#[test]
fn later_states_are_accepted_with_what_is_expected_and_pinned_among_them() {
    let mut group = Resumed::new();
    let second = group.states[1].head.clone();
    group.pin = pinned_at(&second);
    let head = group.verify(Some(&second)).unwrap();
    assert_eq!(
        (head.version, head.state_hash),
        (3, group.states[2].head.state_hash.clone())
    );
}

#[test]
fn another_state_than_the_expected_one_is_refused() {
    let group = Resumed::new();
    let refused = group.verify(Some(&group.another_second()));
    assert_code(refused, KeyingVerificationCode::HashMismatch);
}

#[test]
fn another_state_than_the_pinned_one_is_refused() {
    let mut group = Resumed::new();
    group.pin = pinned_at(&group.another_second());
    assert_code(group.verify(None), KeyingVerificationCode::Equivocation);
}

#[test]
fn a_forged_signature_is_named_before_anything_else_that_is_wrong() {
    let mut group = Resumed::new();
    let other = group.states[1].request_json["state"]["signature"].clone();
    group.states[2].request_json["state"]["signature"] = other;
    group.pin = pinned_at(&group.another_second());
    assert_code(
        group.verify(None),
        KeyingVerificationCode::SignatureMismatch,
    );
}

#[test]
fn a_signer_whose_key_is_not_the_named_one_is_refused() {
    let mut group = Resumed::new();
    group.signers[0].signing_key_fingerprint = "a".repeat(64);
    let refused = group.verify(None).unwrap_err();
    let text = "principal policy signer alice fingerprint does not match signing_public_key";
    assert!(
        matches!(&refused, SyncError::Crypto(it) if it == text),
        "{refused:?}"
    );
}

#[test]
fn an_older_authority_than_the_verified_states_cite_is_refused() {
    let alice = TestActor::new(42, "org-1", "alice", "root");
    let sign = |draft: PolicyDraft<'_>, seed| draft.sign(seed, &alice.author, &alice.target);
    let old = sign(PolicyDraft::first("group", "grp-admins"), 1);
    let new = sign(PolicyDraft::after(&old.head), 2);
    let admins_bundle = served_policy(&new, &[&old]);
    let organization = served_policy(&organization_of(&alice, &new.head), &[]);
    let admins = OrganizationAdmins::from_verified_bundles(
        "org-1",
        VerifiedPolicyBundleRef::from_verified_json(&organization),
        VerifiedPolicyBundleRef::from_verified_json(&admins_bundle),
    )
    .unwrap();
    let citing = |authorities: [&PrincipalHeadRef; 3]| {
        let first = PolicyDraft::first("group", GROUP).authorized_by(authorities[0]);
        let first = sign(first, 3);
        let second = PolicyDraft::after(&first.head).authorized_by(authorities[1]);
        let second = sign(second, 4);
        let third = PolicyDraft::after(&second.head).authorized_by(authorities[2]);
        let third = sign(third, 5);
        [first, second, third]
    };
    let (advances, goes_back) = (
        citing([&old.head, &old.head, &new.head]),
        citing([&new.head, &old.head, &old.head]),
    );
    let mut group = Resumed::with(alice, advances, Some(admins));
    assert_eq!(group.verify(None).unwrap().version, 3);
    group.states = goes_back;
    assert_code(group.verify(None), KeyingVerificationCode::Rollback);
}
