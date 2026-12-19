#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Holds [`author_group_commit`](crate::admin::group_commit::author_group_commit)
//! to the commits the TypeScript builders signed from the same entropy: every
//! byte, envelopes and signatures included.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};
use tearleads_core::hash::sha256_bytes;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::group_metadata::{GroupMetadataKey, encrypt_group_metadata};
use crate::admin::policy_mutations::PrincipalGrantEntry;
use crate::admin_group_commit_fixtures::{
    ADMINS, ALICE, Authoring, BOB, CAROL, CONTAINER, LabelRng, MEMBERS, ORG, OTHER_CONTAINER,
    Organization, TEAM, User, no_caller_keys, request_of, targets_of,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::hex_lower;

const VECTORS: &str = include_str!("admin/vectors/group_commits.jsonl");

struct Vectors(BTreeMap<String, Value>);

impl Vectors {
    fn load() -> Self {
        Self(
            VECTORS
                .lines()
                .filter(|line| !line.starts_with('#'))
                .map(|line| {
                    let vector: Value = serde_json::from_str(line).unwrap();
                    (
                        vector["name"].as_str().unwrap().to_owned(),
                        vector["commit"].clone(),
                    )
                })
                .collect(),
        )
    }

    fn take(&mut self, name: &str) -> Value {
        self.0
            .remove(name)
            .unwrap_or_else(|| panic!("no vector named {name}"))
    }
}

/// Stores a long string as its digest, as the fixture does.
fn digest_long_strings(value: &Value) -> Value {
    match value {
        Value::String(text) if text.len() > 100 => {
            json!(format!(
                "sha256:{}",
                hex_lower(&sha256_bytes(text.as_bytes()))
            ))
        }
        Value::Array(items) => items.iter().map(digest_long_strings).collect(),
        Value::Object(fields) => fields
            .iter()
            .map(|(key, item)| (key.clone(), digest_long_strings(item)))
            .collect::<Map<String, Value>>()
            .into(),
        other => other.clone(),
    }
}

fn grant(container_id: &str, access_level: &str) -> GroupCommitChange {
    GroupCommitChange::SetGrant(PrincipalGrantEntry {
        container_id: container_id.to_owned(),
        access_level: access_level.to_owned(),
    })
}

/// `create-group` encrypts the group's name first, from the same entropy.
fn create_team(rng: &mut LabelRng) -> GroupCommitChange {
    let epoch_id = format!("container:{CONTAINER}:1");
    GroupCommitChange::Create {
        payload_ciphertext: encrypt_group_metadata(
            &PureRustBulkCrypto,
            rng,
            &GroupMetadataKey {
                organization_id: ORG,
                container_id: CONTAINER,
                container_key_epoch_id: &epoch_id,
                key_material: &sha256_bytes(b"metadata-key"),
            },
            TEAM,
            "  Family Care  ",
        )
        .unwrap(),
    }
}

fn as_alice(org: &Organization) -> Authoring<'_> {
    org.alice_authors()
}

struct Case {
    name: &'static str,
    /// The vectors applied, in order, before this one.
    after: Vec<(&'static str, &'static str, GroupCommitChange)>,
    group_id: &'static str,
    change: GroupCommitChange,
    authoring: fn(&Organization) -> Authoring<'_>,
}

fn cases() -> Vec<Case> {
    let bob = User::new(BOB, 1).addition();
    let carol = User::new(CAROL, 1).addition();
    let remove_bob = GroupCommitChange::RemoveUser {
        user_id: BOB.to_owned(),
    };
    let bob_in_team = ("add-user-enrolls-member", TEAM, bob.clone());
    let bob_in_admins = ("add-admin-keeps-key", ADMINS, bob.clone());
    let first_grant = ("set-grant", TEAM, grant(CONTAINER, "write"));
    let second_grant = ("set-second-grant", TEAM, grant(OTHER_CONTAINER, "read"));
    let granted = [&bob_in_team, &first_grant];
    let granted_twice = [&bob_in_team, &first_grant, &second_grant];
    let case = |name, after: &[&_], group_id, change: &GroupCommitChange| Case {
        name,
        after: after.iter().copied().cloned().collect(),
        group_id,
        change: change.clone(),
        authoring: as_alice,
    };
    vec![
        case("add-user-enrolls-member", &[], TEAM, &bob),
        case("add-user-already-member", &[&bob_in_team], ADMINS, &bob),
        case("add-user-to-members", &[&bob_in_team], MEMBERS, &carol),
        case("add-admin-keeps-key", &[], ADMINS, &bob),
        Case {
            authoring: |org| Authoring {
                caller_keys: no_caller_keys(),
                ..org.alice_authors()
            },
            ..case("add-admin-without-key-rotates", &[], ADMINS, &bob)
        },
        Case {
            authoring: |org| Authoring {
                targets: targets_of(&[&User::new(ALICE, 2), &org.bob, &org.carol]),
                ..org.alice_authors()
            },
            ..case("add-admin-stale-epoch-rotates", &[], ADMINS, &bob)
        },
        case("remove-user", &[&bob_in_team], TEAM, &remove_bob),
        case("remove-admin", &[&bob_in_admins], ADMINS, &remove_bob),
        Case {
            authoring: |org| Authoring {
                signer: &org.bob,
                caller_keys: org.bob.caller_keys(),
                ..org.alice_authors()
            },
            ..case("admin-acts-after-growth", &[&bob_in_admins], TEAM, &carol)
        },
        case(
            "set-grant",
            &[&bob_in_team],
            TEAM,
            &grant(CONTAINER, "write"),
        ),
        case(
            "set-second-grant",
            &granted,
            TEAM,
            &grant(OTHER_CONTAINER, "read"),
        ),
        case(
            "change-grant",
            &granted_twice,
            TEAM,
            &grant(OTHER_CONTAINER, "admin"),
        ),
        case(
            "revoke-grant",
            &granted_twice,
            TEAM,
            &GroupCommitChange::RevokeGrant {
                container_id: CONTAINER.to_owned(),
            },
        ),
        case(
            "delete-group",
            &granted_twice,
            TEAM,
            &GroupCommitChange::Delete,
        ),
    ]
}

#[test]
fn authors_the_same_commits_as_the_typescript_builders() {
    let mut vectors = Vectors::load();

    let mut create_rng = LabelRng::new("commit/create-group");
    let create = create_team(&mut create_rng);
    let created = Organization::new()
        .author_with(&mut create_rng, TEAM, &create, as_alice)
        .unwrap();
    let mut request = request_of(&created).clone();
    let _ = request.as_object_mut().unwrap().remove("groupId");
    assert_eq!(digest_long_strings(&request), vectors.take("create-group"));

    // Its group did not exist yet when this one was recorded.
    let admins_grant = Organization::new()
        .author("set-admins-grant", ADMINS, &grant(CONTAINER, "admin"))
        .unwrap();
    assert_eq!(
        digest_long_strings(request_of(&admins_grant)),
        vectors.take("set-admins-grant")
    );

    for case in cases() {
        let mut org = Organization::new();
        org.apply(&created);
        for (step, group_id, change) in &case.after {
            let commit = org.author(step, group_id, change).unwrap();
            org.apply(&commit);
        }
        let commit = org
            .author_as(case.name, case.group_id, &case.change, case.authoring)
            .unwrap();
        assert_eq!(
            digest_long_strings(request_of(&commit)),
            vectors.take(case.name),
            "{}",
            case.name
        );
    }
    assert!(vectors.0.is_empty(), "unchecked: {:?}", vectors.0.keys());
}
