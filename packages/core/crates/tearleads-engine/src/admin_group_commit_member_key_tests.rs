//! A member who removed a device has a new key. The removed device can still open
//! the group's key, so adding a member may not keep that key once this device knows.
//! Sharing a folder with the group still does.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::policy_member_keys::members_with_an_older_key;
use crate::admin::policy_mutations::{
    MemberEncryptionTarget, SignedPrincipalPolicyOutput, compute_authored_policy_head,
};
use crate::admin_group_commit_fixtures::{
    ADMINS, Authoring, BOB, MEMBERS, Organization, SIGNED_AT, TEAM, User, request_of, targets_of,
};
use crate::admin_policy_tests::snapshot_from_output;
use crate::sync::SyncError;
use crate::sync::recipient_checkpoints::{Recipient, RecipientCheckpoints};

/// This device has verified that Bob removed a device, and that `now` has his new key.
fn bob_removed_a_device(org: &mut Organization, now: &User) {
    let checkpoint = UserDeviceChainCheckpoint {
        identity_trust_domain: "https://api.test".to_owned(),
        user_id: BOB.to_owned(),
        root_signing_key_fingerprint: "a".repeat(64),
        root_recovery_key_fingerprint: "b".repeat(64),
        version: 2,
        state_hash: now.target.user_device_state_hash.clone(),
        updated_at: SIGNED_AT.to_owned(),
    };
    let _ = advance_user_device_chain_checkpoint(&mut org.storage, &checkpoint).unwrap();
}

/// An organization with Bob in `group`.
fn with_bob_in(group: &str) -> Organization {
    let mut org = Organization::registered();
    let joined = org.author("bob", group, &org.bob.addition()).unwrap();
    org.apply(&joined);
    org
}

fn is_behind(err: &SyncError) -> bool {
    matches!(err, SyncError::RecipientBehind(Recipient::User(id)) if id == BOB)
}

/// Every commit signs the directory, whose key the admins hold. One that adds a
/// member may also keep the group's own key, which its members hold.
#[test]
fn no_key_is_kept_for_a_member_who_removed_a_device() {
    for (bobs_group, changed, policy) in [
        (MEMBERS, MEMBERS, "groupPolicy"),
        (ADMINS, TEAM, "organizationPolicy"),
    ] {
        for (removed, read_again) in [(false, false), (true, false), (true, true)] {
            let case = format!("{policy}, removed: {removed}, read again: {read_again}");
            let mut org = with_bob_in(bobs_group);
            let now = User::new(BOB, 2);
            if removed {
                bob_removed_a_device(&mut org, &now);
            }
            let change = if changed == TEAM {
                GroupCommitChange::Create {
                    payload_ciphertext: "sealed-name".to_owned(),
                }
            } else {
                org.carol.addition()
            };
            let commit = org.author_as("next", changed, &change, |org| Authoring {
                signer: &org.alice,
                targets: targets_of(&[
                    &org.alice,
                    if read_again { &now } else { &org.bob },
                    &org.carol,
                ]),
                caller_keys: org.alice.caller_keys(),
            });
            if removed && !read_again {
                assert!(commit.as_ref().is_err_and(is_behind), "{case}: {commit:?}");
                continue;
            }
            let signed = &request_of(commit.as_ref().unwrap())[policy];
            let bobs_key = if read_again { &now } else { &org.bob };
            let envelopes: Vec<&Value> = signed["memberEnvelopes"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|envelope| envelope["userId"] == BOB)
                .map(|envelope| &envelope["memberKeyFingerprint"])
                .collect();
            let epoch = if read_again { 2 } else { 1 };
            assert_eq!(signed["state"]["keyEpoch"], epoch, "{case}");
            assert_eq!(
                envelopes,
                [&json!(bobs_key.target.key_fingerprint)],
                "{case}"
            );
        }
    }
}

/// Any caller can ask this of a group, whether it has read the members' keys or not.
#[test]
fn names_the_members_whose_key_has_changed() {
    let mut org = Organization::registered();
    let joined = org.author("bob", MEMBERS, &org.bob.addition()).unwrap();
    let request_json = request_of(&joined)["groupPolicy"].clone();
    let signed = SignedPrincipalPolicyOutput {
        head: compute_authored_policy_head(&request_json).unwrap(),
        request_json,
        principal_secret_key: None,
    };
    let group = &snapshot_from_output(&signed, Vec::new(), Vec::new());
    let now = User::new(BOB, 2);
    let (before, after) = (org.bob.member_target(), now.member_target());

    let unaware = RecipientCheckpoints::load(&mut org.storage).unwrap();
    let ask = |targets: &[_], known: &_| members_with_an_older_key(group, targets, known);
    let nobody: [&str; 0] = [];
    assert_eq!(ask(&[], &unaware).unwrap(), nobody);
    assert_eq!(
        ask(std::slice::from_ref(&before), &unaware).unwrap(),
        nobody
    );
    // Either difference alone is enough.
    let newer_epoch = MemberEncryptionTarget {
        user_key_epoch: after.user_key_epoch,
        ..before.clone()
    };
    let other_key = MemberEncryptionTarget {
        public_key: after.public_key.clone(),
        ..before.clone()
    };
    assert_eq!(ask(&[newer_epoch], &unaware).unwrap(), [BOB]);
    assert_eq!(ask(&[other_key], &unaware).unwrap(), [BOB]);

    bob_removed_a_device(&mut org, &now);
    let aware = RecipientCheckpoints::load(&mut org.storage).unwrap();
    assert!(ask(&[], &aware).is_err_and(|err| is_behind(&err)));
    assert!(ask(&[before], &aware).is_err_and(|err| is_behind(&err)));
    assert_eq!(ask(&[after], &aware).unwrap(), [BOB]);
}
