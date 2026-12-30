#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! What a page of policy history makes of an answer that the server refuses or does
//! not give: a deleted group, a reader who has lost access, a lost connection.

use serde_json::{Value, json};

use super::admin_group_commit_fixtures::{ADMINS, BOB, MEMBERS, TEAM};
use super::admin_policy_history_page_fixtures::{OTHER_TEAM, World, create, grant, new_device};
use super::admin_policy_history_page_tests::{group_change, versions};
use crate::admin::group_commit::GroupCommitChange;
use crate::sync::SyncError;
use crate::test_support::TempTestDir;

fn is_denied(result: &Result<Value, SyncError>) -> bool {
    matches!(result, Err(SyncError::HttpStatus(http)) if http.status == 403)
}

/// The device has synced the last state of Team without its history, and Team was
/// deleted since. An older page names only an earlier state, so the device asks for
/// Team's own policy, which the server keeps to itself. The newest page names the
/// last state, whose history it still serves.
#[test]
fn a_deleted_group_leaves_out_only_its_own_details() {
    let mut world = World::with_team();
    world.commit_to(OTHER_TEAM, "create-other", &create());
    world.commit("regrant", &grant("write"));
    world.commit("delete", &GroupCommitChange::Delete);
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-deleted");
    let mut device = new_device(&dir);
    server.sync_checkpoint(&mut device, TEAM);

    let page = server.read(&mut device, world.read(Some(6))).unwrap();
    let own_policy = format!("/principals/group/{TEAM}/policy");
    let asked = |path: &String| path.starts_with(&own_policy);
    assert!(server.asked.iter().any(asked), "{:?}", server.asked);
    assert_eq!(versions(&page), [5, 4, 3, 2, 1]);
    let entry = |version: usize| &page["entries"][5 - version];
    // What the signed directories say of Team stays.
    for (version, kind) in [(2, "created"), (3, "updated"), (4, "updated")] {
        let team = group_change(entry(version), TEAM);
        assert_eq!(team["changeType"], kind);
        assert_eq!(team["changes"], Value::Null);
        assert_eq!(team["grantChanges"], Value::Null);
    }
    // The other groups on the page lose nothing. A group that is not built in starts
    // without members.
    for (version, group_id, members) in [(1, ADMINS, 1), (1, MEMBERS, 1), (5, OTHER_TEAM, 0)] {
        let change = group_change(entry(version), group_id);
        assert_eq!(change["changeType"], "created");
        assert_eq!(change["changes"].as_array().unwrap().len(), members);
        assert_eq!(change["grantChanges"], json!([]));
    }
}

/// The server names what it asks of the reader, which says nothing about Team.
#[test]
fn a_refusal_with_a_reason_does_not_mean_a_deleted_group() {
    let mut world = World::with_team();
    world.commit("regrant", &grant("write"));
    world.commit("delete", &GroupCommitChange::Delete);
    let mut server = world.server();
    server.denied_code = Some("organization_two_factor_required".to_owned());
    let dir = TempTestDir::new("history-page-two-factor");
    let mut device = new_device(&dir);
    server.sync_checkpoint(&mut device, TEAM);

    let refused = server.read(&mut device, world.read(Some(5)));
    let own_policy = format!("/principals/group/{TEAM}/policy");
    assert!(server.asked.last().unwrap().starts_with(&own_policy));
    assert!(is_denied(&refused), "{refused:?}");
}

#[test]
fn a_reader_who_has_lost_access_is_told_so() {
    let mut world = World::with_team();
    // The page reads Admins first, or Team if the device holds the built-in groups.
    for (before_version, holds_built_in) in [(None, false), (None, true), (Some(4), true)] {
        let mut server = world.server();
        server.denied = Some("/principals/history".to_owned());
        let dir = TempTestDir::new("history-page-lost-access");
        let mut device = new_device(&dir);
        if holds_built_in {
            world.copy_to(&mut device, "group", ADMINS);
            world.copy_to(&mut device, "group", MEMBERS);
        }
        let refused = server.read(&mut device, world.read(before_version));
        assert!(is_denied(&refused), "{refused:?}");
    }
}

/// Admins and Members are never deleted, so their own policy is only refused to a
/// reader who has lost access.
#[test]
fn a_refused_policy_of_a_built_in_group_is_lost_access() {
    for group_id in [ADMINS, MEMBERS] {
        let mut world = World::with_team();
        let read = world.read(None);
        // Bob is in Members from the start.
        let joins = if group_id == ADMINS {
            world.org.bob.addition()
        } else {
            world.org.carol.addition()
        };
        world.commit_to(group_id, "join", &joins);
        let mut server = world.server();
        let own_policy = format!("/principals/group/{group_id}/policy");
        server.denied = Some(own_policy.clone());
        let dir = TempTestDir::new("history-page-built-in-denied");
        let mut device = new_device(&dir);
        // Sync has moved on to the group's newest state, which the page does not name.
        server.sync_checkpoint(&mut device, group_id);

        let refused = server.read(&mut device, read);
        assert!(server.asked.last().unwrap().starts_with(&own_policy));
        assert!(is_denied(&refused), "{group_id}: {refused:?}");
    }
}

/// Bob signed a version of the organization, and this device has never met Bob. If
/// the request for Bob's key fails, that says nothing about what Bob signed.
#[test]
fn a_signer_key_that_gets_no_answer_is_no_false_history() {
    let mut world = World::with_team_of_bob();
    let bobs_key = format!("/auth/user-identity/{BOB}");
    for before_version in [None, Some(4)] {
        let read = world.read(before_version);
        let mut answers = 0;
        let result = loop {
            let mut server = world.server();
            server.answers = answers;
            let dir = TempTestDir::new("history-page-signer");
            let result = server.read(&mut new_device(&dir), read.clone());
            if server.asked.last() == Some(&bobs_key) {
                break result;
            }
            answers += 1;
            assert!(answers < 16, "nobody asked for Bob's key");
        };
        match before_version {
            None => {
                // Unavailable, and not an incident.
                assert_eq!(result.unwrap()["entries"], Value::Null);
            }
            Some(_) => assert!(matches!(result, Err(err) if err.is_transport_failure())),
        }
    }
}

/// The caller renews an expired session and reads again. Bob's key is only missing
/// until then.
#[test]
fn a_session_that_expires_before_a_signer_key_is_no_false_history() {
    let mut world = World::with_team_of_bob();
    let bobs_key = format!("/auth/user-identity/{BOB}");
    for before_version in [None, Some(4)] {
        let mut server = world.server();
        server.denied = Some(bobs_key.clone());
        server.denied_status = 401;
        let dir = TempTestDir::new("history-page-expired");
        let expired = server.read(&mut new_device(&dir), world.read(before_version));
        assert_eq!(server.asked.last(), Some(&bobs_key));
        assert!(
            matches!(expired, Err(SyncError::HttpStatus(ref http)) if http.status == 401),
            "{expired:?}"
        );
    }
}

#[test]
fn persist_verified_organization_directories_propagates_storage_full_on_auto_abort() {
    use crate::admin::persist_verified_organization_directories;
    use crate::admin::policy_history_org::VerifiedOrganizationDirectoryPayload;
    use crate::admin::policy_types::{OrganizationAuthorityDescriptor, PrincipalHeadRef};
    use crate::test_support::AutoAbortOnFullStorage;

    let mut storage = AutoAbortOnFullStorage;
    let verified = [VerifiedOrganizationDirectoryPayload {
        reference: PrincipalHeadRef {
            principal_type: "organization".to_owned(),
            principal_id: "org-1".to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: "a".repeat(64),
            key_fingerprint: "c".repeat(64),
        },
        ciphertext: "ct".to_owned(),
        ciphertext_hash: "b".repeat(64),
        descriptor: OrganizationAuthorityDescriptor {
            organization_id: "org-1".to_owned(),
            admin_group_id: "grp-admin".to_owned(),
            member_group_id: "grp-member".to_owned(),
            group_heads: Vec::new(),
        },
    }];
    let err = persist_verified_organization_directories(&mut storage, &verified)
        .expect_err("SQLITE_FULL auto-abort must propagate instead of returning Ok(())");
    assert!(err.is_storage_full(), "expected StorageFull, got {err:?}");
}
