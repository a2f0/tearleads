#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! What a group commit refuses to build on, and what it tells the container
//! batch that follows it.

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};

use crate::admin::group_commit::{GrantedContainers, GroupCommitChange, directory_group_policies};
use crate::admin::policy_mutations::{
    OrganizationAuthorityDescriptor, PrincipalGrantEntry, SignPrincipalPolicyInput,
    SignedPrincipalPolicyOutput, compute_authored_policy_head,
    encode_organization_authority_descriptor, parse_organization_authority_descriptor,
    sign_principal_policy_request,
};
use crate::admin_group_commit_fixtures::{
    ADMINS, ALICE, Authoring, BOB, CAROL, CONTAINER, LabelRng, MEMBERS, ORG, OTHER_CONTAINER,
    Organization, SIGNED_AT, TEAM, request_of,
};
use crate::admin_policy_tests::snapshot_from_output;
use crate::sync::SyncError;
use crate::sync::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use crate::sync::mutations::CallerUnwrapKeys;

fn create() -> GroupCommitChange {
    GroupCommitChange::Create {
        payload_ciphertext: "team-payload".to_owned(),
    }
}

fn remove(user_id: &str) -> GroupCommitChange {
    GroupCommitChange::RemoveUser {
        user_id: user_id.to_owned(),
    }
}

fn grant(container_id: &str) -> GroupCommitChange {
    GroupCommitChange::SetGrant(PrincipalGrantEntry {
        container_id: container_id.to_owned(),
        access_level: "write".to_owned(),
    })
}

const OTHER_ORG: &str = "99999999-9999-4999-8999-999999999999";

/// Bob is in Team and Members, and both groups open the container.
fn granted_organization() -> Organization {
    let mut org = Organization::new();
    for (step, group_id, change) in [
        ("create", TEAM, create()),
        ("add", TEAM, org.bob.addition()),
        ("grant", TEAM, grant(CONTAINER)),
        ("grant-members", MEMBERS, grant(CONTAINER)),
    ] {
        let commit = org.author(step, group_id, &change).unwrap();
        org.apply(&commit);
    }
    org
}

fn refusal(org: &mut Organization, group_id: &str, change: &GroupCommitChange) -> String {
    org.author("refused", group_id, change)
        .unwrap_err()
        .to_string()
}

/// Rewrites one column of the group's cached policy.
fn tamper(org: &mut Organization, group_id: &str, column: &str, edit: impl FnOnce(&mut Value)) {
    let mut exec = |statement: String, mut bindings: Vec<SqlValue>| {
        bindings.insert(0, SqlValue::Text(group_id.to_owned()));
        let sql = format!("{statement} WHERE principal_id = ?1 AND is_current = 1");
        org.storage.exec(&SqlQuery { sql, bindings }).unwrap().rows
    };
    let rows = exec(
        format!("SELECT {column} FROM principal_policy_bundles"),
        Vec::new(),
    );
    let Some(SqlValue::Text(stored)) = rows[0].columns.get(column) else {
        panic!("{column} is not text");
    };
    let mut value: Value = serde_json::from_str(stored).unwrap();
    edit(&mut value);
    let _ = exec(
        format!("UPDATE principal_policy_bundles SET {column} = ?2"),
        vec![SqlValue::Text(value.to_string())],
    );
}

#[test]
fn refuses_a_cached_policy_that_its_signed_state_does_not_cover() {
    type Edit = fn(&mut Value);
    let tampered: [(&str, Edit, &str); 5] = [
        (
            "current_projection_json",
            |v| v[0]["userId"] = json!(CAROL),
            "membershipRoot",
        ),
        (
            "current_projection_json",
            |v| v[0]["role"] = json!("admin"),
            "projectionRoot",
        ),
        (
            "current_grants_json",
            |v| v[0]["accessLevel"] = json!("admin"),
            "grantRoot",
        ),
        (
            "current_payload_json",
            |v| v["ciphertext"] = json!("another-payload"),
            "payloadCiphertextHash",
        ),
        (
            "current_member_envelopes_json",
            |v| v[0]["userKeyEpoch"] = json!(2),
            "memberEnvelopesRoot",
        ),
    ];
    for (column, edit, field) in tampered {
        let mut org = granted_organization();
        tamper(&mut org, TEAM, column, edit);
        let error = refusal(&mut org, TEAM, &remove(BOB));
        assert!(error.contains(field), "{column}: {error}");
    }
}

#[test]
fn refuses_a_cached_state_that_does_not_hash_to_its_name() {
    let mut org = granted_organization();
    tamper(&mut org, TEAM, "current_state_json", |state| {
        state["keyEpoch"] = json!(1);
    });
    let error = refusal(&mut org, TEAM, &remove(BOB));
    assert!(error.contains("does not match its hash"), "{error}");
}

#[test]
fn refuses_to_build_on_a_policy_the_directory_does_not_name() {
    let mut org = granted_organization();
    let current = org.state_hash.clone();

    // A newer Team policy the directory does not list yet.
    let commit = org.author("remove", TEAM, &remove(BOB)).unwrap();
    org.cache(&request_of(&commit)["groupPolicy"]);
    let error = refusal(&mut org, TEAM, &remove(BOB));
    assert!(
        error.contains("group policy of") && error.contains("stale"),
        "{error}"
    );

    // A directory that has since been replaced.
    org.apply(&commit);
    org.state_hash = current;
    let error = refusal(&mut org, TEAM, &remove(BOB));
    assert!(
        error.contains("organization policy of") && error.contains("stale"),
        "{error}"
    );
}

/// Replaces the first directory with a signed one whose descriptor `edit`
/// changed: its successor, or the first policy of another `principal_id`.
fn forge_directory(
    org: &mut Organization,
    principal_id: &str,
    edit: impl FnOnce(&mut OrganizationAuthorityDescriptor),
) {
    let request = org.first_directory.clone();
    let mut descriptor = parse_organization_authority_descriptor(
        request["encryptedPayload"]["ciphertext"].as_str().unwrap(),
    )
    .unwrap();
    edit(&mut descriptor);
    let payload_ciphertext = encode_organization_authority_descriptor(&descriptor).unwrap();
    let directory = snapshot_from_output(
        &SignedPrincipalPolicyOutput {
            head: compute_authored_policy_head(&request).unwrap(),
            request_json: request,
            principal_secret_key: None,
        },
        vec![org.alice.member("admin")],
        Vec::new(),
    );
    let succeeds = principal_id == ORG;
    let forged = sign_principal_policy_request(
        &mut LabelRng::new("forged"),
        &org.alice.signer(),
        &SignPrincipalPolicyInput {
            principal_type: "organization",
            principal_id,
            version: if succeeds {
                directory.head.version + 1
            } else {
                1
            },
            prev_state_hash: succeeds.then_some(directory.head.state_hash.as_str()),
            key_epoch: directory.head.key_epoch,
            encapsulation_public_key: &directory.encapsulation_public_key,
            key_fingerprint: &directory.head.key_fingerprint,
            payload_ciphertext: &payload_ciphertext,
            external_authority: None,
            signed_at: SIGNED_AT,
            projection: &directory.projection,
            grants: &[],
            member_envelopes: &directory.member_envelopes,
            container_mutations: None,
        },
        None,
    )
    .unwrap();
    org.cache(&forged.request_json);
    org.state_hash = forged.head.state_hash;
}

#[test]
fn refuses_a_cached_policy_of_another_principal() {
    let mut org = Organization::new();
    // Another organization's own policy, describing this one, in its place.
    forge_directory(&mut org, OTHER_ORG, |_| {});
    for (sql, ids) in [
        (
            "DELETE FROM principal_policy_bundles WHERE principal_id = ?1",
            vec![ORG],
        ),
        (
            "UPDATE principal_policy_bundles SET principal_id = ?1 WHERE principal_id = ?2",
            vec![ORG, OTHER_ORG],
        ),
    ] {
        let bindings = ids
            .iter()
            .map(|id| SqlValue::Text((*id).to_owned()))
            .collect();
        let sql = sql.to_owned();
        let _ = org.storage.exec(&SqlQuery { sql, bindings }).unwrap();
    }
    let error = refusal(&mut org, TEAM, &create());
    assert!(error.contains("belongs to another principal"), "{error}");
}

#[test]
fn refuses_to_wrap_a_group_key_to_a_key_that_is_not_the_members() {
    let mut org = Organization::new();
    let commit = org.author("create", TEAM, &create()).unwrap();
    org.apply(&commit);
    let carol = org.carol.target.clone();
    let mut carols_key = org.bob.target.clone();
    carols_key.public_key.clone_from(&carol.public_key);
    let bob = org.bob.addition();
    for target in [carol, carols_key] {
        let error = org
            .author_as("refused", TEAM, &bob, |org| {
                let mut authoring = org.alice_authors();
                let _ = authoring.targets.insert(BOB.to_owned(), target);
                authoring
            })
            .unwrap_err()
            .to_string();
        assert!(error.contains("does not match"), "{error}");
    }
}

#[test]
fn refuses_a_directory_that_names_another_organization() {
    let mut org = Organization::new();
    forge_directory(&mut org, ORG, |descriptor| {
        descriptor.organization_id = OTHER_ORG.to_owned();
    });
    let error = refusal(&mut org, TEAM, &create());
    assert!(error.contains("names another organization"), "{error}");
}

#[test]
fn refuses_a_directory_that_describes_a_group_wrongly() {
    let mut org = Organization::new();
    forge_directory(&mut org, ORG, |descriptor| {
        for head in &mut descriptor.group_heads {
            head.version += u64::from(head.principal_id == ADMINS);
        }
    });
    let error = refusal(&mut org, TEAM, &create());
    assert!(error.contains("does not match its policy"), "{error}");
}

#[test]
fn refuses_a_change_that_does_not_apply_to_the_group() {
    let mut org = granted_organization();
    let bob = org.bob.addition();
    let unknown = "77777777-7777-4777-8777-777777777777";
    for (group_id, change, expected) in [
        (TEAM, create(), "already exists"),
        (unknown, GroupCommitChange::Delete, "does not exist"),
        (unknown, bob.clone(), "not in the organization directory"),
        (TEAM, bob, "already a group member"),
        (TEAM, remove(CAROL), "not a group member"),
        (ADMINS, remove(ALICE), "last group admin"),
        (ADMINS, GroupCommitChange::Delete, "must include Admins"),
        (MEMBERS, GroupCommitChange::Delete, "must include Admins"),
    ] {
        let error = refusal(&mut org, group_id, &change);
        assert!(error.contains(expected), "{group_id} {change:?}: {error}");
    }
}

#[test]
fn refuses_a_change_to_admins_by_someone_who_is_not_one() {
    let mut org = granted_organization();
    let carol = org.carol.addition();
    let error = org
        .author_as("refused", ADMINS, &carol, |org| Authoring {
            signer: &org.bob,
            caller_keys: org.bob.caller_keys(),
            ..org.alice_authors()
        })
        .unwrap_err()
        .to_string();
    assert!(error.contains("external principal authority"), "{error}");
}

#[test]
fn refuses_to_wrap_a_key_for_a_user_without_a_verified_target() {
    let mut org = granted_organization();
    let carol = org.carol.addition();
    let error = org
        .author_as("refused", TEAM, &carol, |org| {
            let mut authoring = org.alice_authors();
            let _ = authoring.targets.remove(BOB);
            authoring
        })
        .unwrap_err();
    assert!(matches!(error, SyncError::Protocol(message) if message.contains(BOB)));
}

fn containers_of(
    org: &mut Organization,
    group_id: &str,
    change: &GroupCommitChange,
) -> GrantedContainers {
    org.author("containers", group_id, change)
        .unwrap()
        .containers
        .expect("the group grants a container")
}

fn holds_key(keys: &CallerUnwrapKeys, group_id: &str, key_epoch: u64, hash: &str) -> bool {
    let epoch_id = derive_principal_recipient_key_epoch_id("group", group_id, key_epoch, hash);
    keys.group_secret_keys_by_epoch_id.contains_key(&epoch_id)
}

#[test]
fn the_directory_opens_every_group_key_the_caller_holds() {
    let mut org = granted_organization();
    let mut keys = org.alice.caller_keys();
    let groups = directory_group_policies(&mut org.storage, ORG, &org.state_hash, &mut keys)
        .unwrap()
        .policies;
    assert_eq!(groups.len(), 3);
    // Alice is in Admins and in Members, but not in Team.
    for (group_id, held) in [(ADMINS, true), (MEMBERS, true), (TEAM, false)] {
        let group = groups.get(group_id).unwrap();
        let found = holds_key(&keys, group_id, group.key_epoch, &group.state_hash);
        assert_eq!(found, held, "{group_id}");
    }
}

#[test]
fn a_commit_without_grants_rewrites_no_containers() {
    let mut org = Organization::new();
    let created = org.author("create", TEAM, &create()).unwrap();
    assert!(created.containers.is_none());
    org.apply(&created);
    let bob = org.bob.addition();
    assert!(org.author("add", TEAM, &bob).unwrap().containers.is_none());
}

#[test]
fn an_added_user_changes_the_containers_of_both_groups() {
    let mut org = granted_organization();
    let before = org.author("peek", MEMBERS, &remove(BOB)).unwrap();
    let before = &request_of(&before)["groupPolicy"]["state"]["prevStateHash"];
    let carol = org.carol.addition();
    let containers = containers_of(&mut org, TEAM, &carol);

    assert!(containers.key_rotated);
    assert_eq!(containers.revoked_container_id, None);
    assert_eq!(containers.grants.len(), 1);
    let team = containers.group_policies.get(TEAM).unwrap();
    assert_eq!(team.member_user_ids, [BOB, CAROL]);
    let members = containers.group_policies.get(MEMBERS).unwrap();
    assert_eq!(members.member_user_ids, [ALICE, BOB, CAROL]);
    assert_eq!(
        members.historical_heads[0].state_hash,
        before.as_str().unwrap()
    );
    let admins = containers.group_policies.get(ADMINS).unwrap();
    assert_eq!(admins.member_user_ids, [ALICE]);

    let member = containers.member.as_ref().unwrap();
    assert_eq!(member.group_id, MEMBERS);
    assert_eq!(member.grants.len(), 1);
    assert!(member.key_rotated);
    // The server enrolls first, while Team still has its old head.
    assert_eq!(
        containers.group_before_commit.state_hash,
        team.historical_heads[0].state_hash
    );
    assert_eq!(containers.group_before_commit.member_user_ids, [BOB]);
    assert_eq!(member.before_commit.member_user_ids, [ALICE, BOB]);
    // Alice opens the Admins and Members keys, but is not in Team.
    let keys = &containers.caller_keys;
    let old = &team.historical_heads[0];
    assert!(holds_key(
        keys,
        ADMINS,
        admins.key_epoch,
        &admins.state_hash
    ));
    assert!(!holds_key(keys, TEAM, old.key_epoch, &old.state_hash));
}

#[test]
fn a_kept_group_key_is_filed_under_every_state_that_has_it() {
    let mut org = granted_organization();
    let first = org.author("first", ADMINS, &grant(CONTAINER)).unwrap();
    org.apply(&first);
    let containers = containers_of(&mut org, ADMINS, &grant(OTHER_CONTAINER));
    assert!(!containers.key_rotated);
    let admins = containers.group_policies.get(ADMINS).unwrap();
    let earlier = &admins.historical_heads;
    assert_eq!(earlier.len(), 2);
    for hash in [
        &admins.state_hash,
        &earlier[0].state_hash,
        &earlier[1].state_hash,
    ] {
        let keys = &containers.caller_keys;
        assert!(holds_key(keys, ADMINS, admins.key_epoch, hash));
    }
}

#[test]
fn an_enrolment_rewrites_the_members_containers_of_a_group_without_grants() {
    let mut org = Organization::new();
    for (step, group_id, change) in [
        ("create", TEAM, create()),
        ("grant-members", MEMBERS, grant(CONTAINER)),
    ] {
        let commit = org.author(step, group_id, &change).unwrap();
        org.apply(&commit);
    }
    let bob = org.bob.addition();
    let containers = containers_of(&mut org, TEAM, &bob);
    assert_eq!(containers.grants.len(), 0);
    let member = containers.member.as_ref().unwrap();
    assert_eq!(member.group_id, MEMBERS);
    assert_eq!(member.grants.len(), 1);
}

#[test]
fn a_rotated_group_key_is_not_claimed_under_the_new_head() {
    let mut org = granted_organization();
    let containers = containers_of(&mut org, MEMBERS, &remove(BOB));
    let members = containers.group_policies.get(MEMBERS).unwrap();
    let old = &members.historical_heads[0];
    let (keys, new) = (&containers.caller_keys, members);
    assert!(holds_key(keys, MEMBERS, old.key_epoch, &old.state_hash));
    assert!(!holds_key(keys, MEMBERS, new.key_epoch, &new.state_hash));
}

#[test]
fn a_revoked_grant_still_names_its_container() {
    let mut org = granted_organization();
    let revoke = GroupCommitChange::RevokeGrant {
        container_id: CONTAINER.to_owned(),
    };
    let commit = org.author("revoke", TEAM, &revoke).unwrap();
    let containers = commit.containers.as_ref().unwrap();
    assert!(containers.key_rotated);
    assert_eq!(containers.revoked_container_id.as_deref(), Some(CONTAINER));
    assert_eq!(containers.grants.len(), 1);
    assert_eq!(request_of(&commit)["groupPolicy"]["grants"], json!([]));
    assert_eq!(
        commit.group_head,
        Some(compute_authored_policy_head(&request_of(&commit)["groupPolicy"]).unwrap())
    );
}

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
