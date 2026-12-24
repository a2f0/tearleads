#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! A group commit around containers that were deleted.

use serde_json::json;
use tearleads_core::canonical::StringSet;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::policy_mutations::PrincipalGrantEntry;
use crate::admin_group_commit_fixtures::{
    Authoring, BOB, CONTAINER, OTHER_CONTAINER, TEAM, request_of,
};
use crate::admin_group_commit_tests::granted_organization;

/// A deleted container that is back may still name the group. Only the container shows it.
#[test]
fn a_container_that_the_policy_does_not_grant_is_read_as_well() {
    let mut org = granted_organization();
    let container_id = OTHER_CONTAINER.to_owned();
    let revoke = GroupCommitChange::RevokeGrant { container_id };
    let commit = org.author("revoke", TEAM, &revoke).unwrap();
    let containers = commit.containers.as_ref().unwrap();
    assert_eq!(containers.grants[0].container_id, CONTAINER);
    assert_eq!(containers.grants[1].container_id, OTHER_CONTAINER);
    assert!(!containers.may_be_deleted.contains(OTHER_CONTAINER));
    assert!(request_of(&commit)["groupPolicy"]["grants"][1].is_null());
}

/// The server refuses a policy that drops a grant and keeps the key.
#[test]
fn a_grant_is_given_up_only_with_a_new_key() {
    let removal = GroupCommitChange::RemoveUser {
        user_id: BOB.to_owned(),
    };
    let grant = GroupCommitChange::SetGrant(PrincipalGrantEntry {
        container_id: OTHER_CONTAINER.to_owned(),
        access_level: "read".to_owned(),
    });
    for (change, is_signed) in [(removal, true), (grant, false)] {
        let mut org = granted_organization();
        let authored = org.author_as("without", TEAM, &change, |org| Authoring {
            without_grant: StringSet::from([CONTAINER.to_owned()]),
            ..org.alice_authors()
        });
        match authored {
            Ok(commit) => {
                assert!(is_signed);
                assert_eq!(request_of(&commit)["groupPolicy"]["grants"], json!([]));
            }
            Err(err) => {
                assert!(!is_signed, "{err}");
                assert!(err.to_string().contains("only with a new key"), "{err}");
            }
        }
    }
}
