#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::folders::folder_key_currency::FolderPublicKey;
use crate::sync::folders::folder_key_parse::{
    FolderShareProjection, extract_target_container, groups_with_a_newer_key_in_state,
    outdated_levels_in_keks,
};
use crate::sync::ids::OrganizationId;
use crate::sync::mutations::{GroupPrincipalPolicyRef, UserEncryptionTarget};

#[test]
fn groups_with_a_newer_key_in_state_extracts_entries_and_rejects_malformed_shapes() {
    let policy = |id: &str, version, key_epoch| {
        (
            id.to_owned(),
            GroupPrincipalPolicyRef {
                principal_id: id.to_owned(),
                version,
                key_epoch,
                state_hash: "a".repeat(64),
                key_fingerprint: "b".repeat(64),
                encapsulation_public_key_b64: String::new(),
                member_user_ids: Vec::new(),
                member_identities: StringMap::new(),
                historical_heads: Vec::new(),
            },
        )
    };
    let groups = StringMap::from_pairs([policy("admins", 2, 3), policy("members", 5, 5)]);
    let leaf = json!({
        "referencedPrincipalHeads": [
            { "principalId": "admins", "keyEpoch": 2 },
            { "principalId": "members", "keyEpoch": 5 }
        ]
    });
    let checked = groups_with_a_newer_key_in_state(&leaf, &groups).unwrap();
    assert_eq!(checked.outdated, vec!["admins"]);
    assert_eq!(checked.unread, Vec::<&str>::new());

    let missing_epoch = json!({
        "referencedPrincipalHeads": [{ "principalId": "admins" }]
    });
    assert!(matches!(
        groups_with_a_newer_key_in_state(&missing_epoch, &groups),
        Err(SyncError::Protocol(ref msg)) if msg.contains("does not name the groups")
    ));
    assert!(matches!(
        groups_with_a_newer_key_in_state(&json!({}), &groups),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn outdated_levels_in_keks_detects_parent_epoch_mismatch_in_root_order() {
    let raw = vec![
        json!({ "containerId": "root", "containerKeyEpochId": "ep-2" }),
        json!({
            "containerId": "child",
            "containerKeyEpochId": "child-1",
            "parentContainerKeyEpochId": "ep-1"
        }),
        json!({
            "containerId": "leaf",
            "containerKeyEpochId": "leaf-1",
            "parentContainerKeyEpochId": "child-1"
        }),
    ];
    let outdated: Vec<&str> = outdated_levels_in_keks(&raw).collect();
    assert_eq!(outdated, vec!["child"]);
}

#[test]
fn folder_public_key_of_path_rejects_length_and_epoch_mismatch() {
    let path = vec![json!({
        "state": {
            "containerKeyEpochId": "ep-state",
            "containerKeyPublicKey": "pk-1"
        }
    })];
    let mismatched_keks = vec![json!({ "containerKeyEpochId": "ep-other" })];
    let err = FolderPublicKey::of_path(&path, &mismatched_keks).unwrap_err();
    assert!(
        matches!(err, SyncError::Protocol(ref msg) if msg.contains("disagrees with its key level")),
        "got {err:?}"
    );

    let empty_err = FolderPublicKey::of_path(&[], &mismatched_keks).unwrap_err();
    assert!(matches!(
        empty_err,
        SyncError::Protocol(ref msg) if msg.contains("empty")
    ));

    let longer_keks = vec![
        json!({ "containerKeyEpochId": "ep-root" }),
        json!({ "containerKeyEpochId": "ep-state" }),
    ];
    let len_err = FolderPublicKey::of_path(&path, &longer_keks).unwrap_err();
    assert!(
        matches!(len_err, SyncError::Protocol(ref msg) if msg.contains("length must match path")),
        "got {len_err:?}"
    );
}

#[test]
fn extract_target_container_parses_typed_target_and_dependency_hashes() {
    let projection = json!({
        "path": [
            {
                "manifestHash": "mh-root",
                "state": { "containerId": "root", "organizationId": "org-1" }
            },
            {
                "manifestHash": "mh-leaf",
                "state": {
                    "containerId": "leaf",
                    "organizationId": "org-1",
                    "containerKeyEpochId": "ep-leaf-2",
                    "containerKeyPublicKey": "pk-leaf-2"
                }
            }
        ],
        "containerKeks": [
            { "containerId": "root", "containerKeyEpochId": "ep-root-1", "containerKeyEpoch": 1 },
            {
                "containerId": "leaf",
                "containerKeyEpochId": "ep-leaf-2",
                "parentContainerKeyEpochId": "ep-root-1",
                "containerKeyEpoch": 2
            }
        ]
    });
    let target = extract_target_container(&projection).unwrap();
    assert_eq!(target.org_id, "org-1");
    assert_eq!(target.ctr_mh, "mh-leaf");
    assert_eq!(target.ctr_ke_id, "ep-leaf-2");
    assert_eq!(target.ctr_ke, 2);
    assert_eq!(target.dep_hashes, vec!["mh-root", "mh-leaf"]);
    assert_eq!(target.public_key.for_wrapping().unwrap(), "pk-leaf-2");
}

#[test]
fn folder_share_projection_inspects_older_user_key_and_access_lowering() {
    let user = UserEncryptionTarget {
        user_id: "bob".to_owned(),
        user_key_epoch: 3,
        user_device_state_hash: "h-3".to_owned(),
        key_fingerprint: "fp-3".to_owned(),
        public_key: Vec::new(),
    };
    let projection = json!({
        "path": [{
            "state": {
                "containerId": "sub",
                "organizationId": "org-1",
                "directGrants": [{ "subjectType": "user", "subjectId": "bob", "accessLevel": "admin" }],
                "referencedUserDeviceHeads": [{
                    "userId": "bob",
                    "userKeyEpoch": 2,
                    "userDeviceStateHash": "h-2"
                }]
            }
        }]
    });
    let inspected = FolderShareProjection::inspect(&projection, &user, "read");
    assert_eq!(
        inspected.organization_id().map(OrganizationId::as_str),
        Some("org-1")
    );
    assert!(inspected.leaf_names_older_key());
    assert!(inspected.lowers_access());

    let same_level = FolderShareProjection::inspect(&projection, &user, "admin");
    assert!(!same_level.lowers_access());
}
