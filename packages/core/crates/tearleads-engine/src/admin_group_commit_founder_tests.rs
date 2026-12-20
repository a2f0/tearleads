//! The founder is the only admin that Members ever has: whoever joins later is a
//! plain member. The organization's admins can remove the founder all the same.
//! That Admins keeps its last admin is in [`crate::admin_group_commit_tests`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use crate::admin::group_commit::GroupCommitChange;
use crate::admin_group_commit_fixtures::{
    ADMINS, ALICE, Authoring, BOB, CAROL, MEMBERS, Organization, request_of,
};

fn bob_authors(org: &Organization) -> Authoring<'_> {
    Authoring {
        signer: &org.bob,
        caller_keys: org.bob.caller_keys(),
        ..org.alice_authors()
    }
}

fn users_of(policy: &serde_json::Value, list: &str) -> Vec<String> {
    let entries = policy[list].as_array().unwrap();
    let users = entries.iter().map(|entry| entry["userId"].as_str());
    users.map(|user| user.unwrap().to_owned()).collect()
}

#[test]
fn an_admin_removes_the_founder_from_admins_and_from_members() {
    let mut org = Organization::registered();
    let (bob, carol) = (org.bob.addition(), org.carol.addition());
    for (step, group_id) in [("bob-joins", MEMBERS), ("bob-is-admin", ADMINS)] {
        let joined = org.author(step, group_id, &bob).unwrap();
        org.apply(&joined);
    }
    let leaves = GroupCommitChange::RemoveUser {
        user_id: ALICE.to_owned(),
    };
    for (step, group_id) in [("alice-is-no-admin", ADMINS), ("alice-leaves", MEMBERS)] {
        let before = org.served_group(group_id)["currentState"]["keyEpoch"].clone();
        let left = org.author_as(step, group_id, &leaves, bob_authors).unwrap();
        let policy = &request_of(&left)["groupPolicy"];
        assert_eq!(users_of(policy, "projection"), [BOB]);
        assert_eq!(users_of(policy, "memberEnvelopes"), [BOB]);
        let after = policy["state"]["keyEpoch"].as_u64();
        assert_eq!(after, before.as_u64().map(|epoch| epoch + 1));
        org.apply(&left);
    }

    // Nobody in Members is its admin now, and it can still be changed.
    let joined = org
        .author_as("carol-joins", MEMBERS, &carol, bob_authors)
        .unwrap();
    let members = &request_of(&joined)["groupPolicy"];
    assert_eq!(users_of(members, "projection"), [BOB, CAROL]);
}
