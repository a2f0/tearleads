//! Nothing signs a folder listing, so it cannot downgrade or inflate the
//! `effective_access_level` of a folder whose signed path has been verified
//! (`#4105` Entry 15).

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::listed_places::{find_listed_access, find_signed_access};
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use super::super::container_roles_tests::{NOW, folder, list_under, open_db, read_name};
use super::super::{
    VerifiedAccessProjectionRef, accept_held_name, confirm_signed_container,
    confirm_signed_container_path_access, confirm_signed_projection_access,
    parse_signed_container_state,
};
use super::container_role_listed_place_tests::{
    NAME, is_news, listed_with, open_signed_db, owes_read,
};
use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::sync::crawl::container_path_access::VerifiedContainerPathSlice;
use crate::sync::crawl::listing_reads::settle_listed_document_read;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;

pub(super) fn signed_path_bundle(
    container_id: &str,
    parent_id: Option<&str>,
    user_grants: &[(&str, &str)],
    group_grants: &[(&str, &str)],
) -> Value {
    let mut grants: Vec<Value> = user_grants
        .iter()
        .map(|&(uid, level)| {
            json!({
                "subjectType": "user",
                "subjectId": uid,
                "accessLevel": level,
            })
        })
        .collect();
    let mut refs: Vec<Value> = Vec::new();
    for &(gid, level) in group_grants {
        grants.push(json!({
            "subjectType": "group",
            "subjectId": gid,
            "accessLevel": level,
        }));
        refs.push(json!({
            "principalType": "group",
            "principalId": gid,
            "version": 1,
            "stateHash": "h".repeat(64),
        }));
    }
    let root_hash = "a".repeat(64);
    let (manifest_hash, parent_manifest_hash) = if parent_id.is_some() {
        ("b".repeat(64), Value::String(root_hash))
    } else {
        (root_hash, Value::Null)
    };
    json!({
        "manifestHash": manifest_hash,
        "state": {
            "containerId": container_id,
            "organizationId": "org-1",
            "parentContainerId": parent_id,
            "parentManifestHash": parent_manifest_hash,
            "metadataDocumentId": NAME,
            "systemSlot": null,
            "epoch": 1,
            "directGrants": grants,
            "referencedPrincipalHeads": refs,
        }
    })
}

pub(super) fn group_policy(group_id: &str, members: &[&str]) -> StringMap<GroupPrincipalPolicyRef> {
    let mut map = StringMap::new();
    let _ = map.insert(
        group_id.to_owned(),
        GroupPrincipalPolicyRef {
            principal_id: group_id.to_owned(),
            version: 1,
            key_epoch: 1,
            key_fingerprint: "fp-1".to_owned(),
            state_hash: "h".repeat(64),
            encapsulation_public_key_b64: String::new(),
            member_user_ids: members.iter().map(|&m| m.to_owned()).collect(),
            member_identities: StringMap::new(),
            historical_heads: Vec::new(),
        },
    );
    map
}

/// Gives alice the role that the signed `projection` gives, with these groups.
pub(super) fn confirm_access(
    db: &mut NativeSqliteConnection,
    projection: &Value,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) {
    let projection = VerifiedAccessProjectionRef::from_verified(projection);
    let _ = confirm_signed_projection_access(db, projection, "alice", groups, None, NOW).unwrap();
}

/// The same for the path to a folder that is shared with no group.
pub(super) fn confirm_path(db: &mut NativeSqliteConnection, path: &[Value]) {
    let (path, groups) = (
        VerifiedContainerPathSlice::from_verified(path),
        StringMap::new(),
    );
    let _ = confirm_signed_container_path_access(db, path, "alice", &groups, NOW).unwrap();
}

#[test]
fn a_listing_cannot_downgrade_or_inflate_verified_folder_access_level() {
    let mut db = open_signed_db();
    let no_groups = StringMap::new();
    let root_bundle = signed_path_bundle("root", None, &[("alice", "read")], &[]);
    let write_bundle = signed_path_bundle("folder", Some("root"), &[("alice", "write")], &[]);
    confirm_path(&mut db, &[root_bundle.clone(), write_bundle.clone()]);
    assert_eq!(folder(&mut db).effective_access_level, "write");
    assert_eq!(
        find_signed_access(&mut db, "folder").unwrap(),
        Some("write")
    );

    // Dishonest listing downgrading to "read" or inflating to "admin" is refused
    // and owes a signed-head read.
    for fake in ["read", "admin"] {
        let asked = list_under(&mut db, "root", listed_with(fake));
        assert_eq!(asked, [("folder".to_owned(), NAME.to_owned())], "{fake}");
        assert_eq!(folder(&mut db).effective_access_level, "write", "{fake}");
        assert_eq!(find_listed_access(&mut db, "folder").unwrap(), Some(fake));
        assert!(owes_read(&mut db), "{fake}");
    }

    // Stale cached projection granting "write" cannot stand in while listed_access_level is "admin".
    let stale_copy = json!({
        "documentManifest": {},
        "authorizingContainerPaths": [{ "path": [root_bundle.clone(), write_bundle] }],
    });
    assert!(
        accept_held_name(
            &mut db,
            Some(stale_copy),
            "folder",
            NAME,
            "alice",
            &no_groups,
            NOW,
        )
        .unwrap()
        .0
        .is_none()
    );
    // Settling metadata read does not clear debt while server still disagrees.
    settle_listed_document_read(&mut db, CONTAINER_METADATA_APP_KIND, "folder", NAME, None)
        .unwrap();
    assert!(owes_read(&mut db));

    // Honest admin upgrade confirmed by signed path settles the listed "admin" claim.
    let admin_bundle = signed_path_bundle("folder", Some("root"), &[("alice", "admin")], &[]);
    let admin_copy = json!({
        "documentManifest": {},
        "authorizingContainerPaths": [{ "path": [root_bundle.clone(), admin_bundle] }],
    });
    assert!(
        accept_held_name(
            &mut db,
            Some(admin_copy),
            "folder",
            NAME,
            "alice",
            &no_groups,
            NOW,
        )
        .unwrap()
        .0
        .is_some()
    );
    assert_eq!(folder(&mut db).effective_access_level, "admin");
    assert_eq!(find_listed_access(&mut db, "folder").unwrap(), None);
    settle_listed_document_read(&mut db, CONTAINER_METADATA_APP_KIND, "folder", NAME, None)
        .unwrap();
    assert!(!owes_read(&mut db));
}

#[test]
fn current_group_membership_governs_verified_folder_access() {
    let mut db = open_signed_db();
    let root_bundle = signed_path_bundle("root", None, &[("alice", "read")], &[]);
    let group_bundle = signed_path_bundle(
        "folder",
        Some("root"),
        &[("alice", "read")],
        &[("grp-1", "write")],
    );
    let proj = json!({ "path": [root_bundle, group_bundle] });
    confirm_access(&mut db, &proj, &group_policy("grp-1", &["alice"]));
    assert_eq!(folder(&mut db).effective_access_level, "write");
    confirm_access(&mut db, &proj, &group_policy("grp-1", &[]));
    assert_eq!(folder(&mut db).effective_access_level, "read");
}

#[test]
fn unloaded_or_stale_group_policy_is_not_persisted_as_verified_lower_access() {
    let mut db = open_signed_db();
    let _ = list_under(&mut db, "root", listed_with("write"));
    assert_eq!(folder(&mut db).effective_access_level, "write");

    let root_bundle = signed_path_bundle("root", None, &[("alice", "read")], &[]);
    let mut group_bundle = signed_path_bundle(
        "folder",
        Some("root"),
        &[("alice", "read")],
        &[("grp-unread", "write")],
    );
    group_bundle["state"]["referencedPrincipalHeads"][0]["version"] = json!(2);
    group_bundle["state"]["referencedPrincipalHeads"][0]["stateHash"] = json!("g".repeat(64));
    let child_bundle = signed_path_bundle("child", Some("folder"), &[], &[]);
    let proj = json!({ "path": [root_bundle, group_bundle, child_bundle] });

    // Without grp-unread's policy loaded, folder and its descendants must not be saved as "read".
    confirm_access(&mut db, &proj, &StringMap::new());
    assert_eq!(find_signed_access(&mut db, "folder").unwrap(), None);
    assert_eq!(folder(&mut db).effective_access_level, "write");

    // A stale cached policy (v1 when the folder cites v2) must also be skipped.
    let stale = group_policy("grp-unread", &[]);
    confirm_access(&mut db, &proj, &stale);
    assert_eq!(find_signed_access(&mut db, "folder").unwrap(), None);
    assert_eq!(folder(&mut db).effective_access_level, "write");

    // Once a policy covering the cited head (v2) is loaded, "read" IS recorded.
    let mut current = stale;
    let pol = current.get_mut("grp-unread").unwrap();
    pol.version = 2;
    pol.state_hash = "g".repeat(64);
    confirm_access(&mut db, &proj, &current);
    assert_eq!(find_signed_access(&mut db, "folder").unwrap(), Some("read"));
    assert_eq!(folder(&mut db).effective_access_level, "read");
}

#[test]
fn ids_sweep_fallback_and_cold_start_correction_verify_listed_access() {
    let mut db = open_db();
    let _ = list_under(&mut db, "root", listed_with("read"));
    assert_eq!(folder(&mut db).effective_access_level, "read");
    read_name(&mut db, NAME);

    // First verified signed path corrects a cold-start lying "read" listing to "write".
    let root_bundle = signed_path_bundle("root", None, &[("alice", "read")], &[]);
    let write_bundle = signed_path_bundle("folder", Some("root"), &[("alice", "write")], &[]);
    confirm_signed_container(
        &mut db,
        &parse_signed_container_state(&write_bundle["state"]).unwrap(),
        NOW,
    )
    .unwrap();
    confirm_path(&mut db, &[root_bundle, write_bundle]);
    assert_eq!(folder(&mut db).effective_access_level, "write");

    // idsOnly sweep only requests fallback on an unseen access discrepancy or withdrawal.
    let mut is_news = |level: &str| is_news(&mut db, "root", level);
    assert!(!is_news("write"));
    assert!(is_news("read"));
    assert!(!is_news("read"));
    assert!(is_news("write"));
    assert!(!is_news("write"));
}

#[test]
fn unreferenced_authorizing_path_is_skipped_by_confirm_signed_projection_access() {
    use crate::sync::mutations::projection_signers::Signatures;

    let mut db = open_signed_db();
    assert_eq!(folder(&mut db).effective_access_level, "admin");
    let root = signed_path_bundle("root", None, &[("alice", "read")], &[]);
    let child = signed_path_bundle("folder", Some("root"), &[("alice", "read")], &[]);
    let doc_proj = json!({
        "documentManifest": {},
        "authorizingContainerPaths": [{ "path": [root, child] }],
    });
    let empty_sigs = Signatures::of_no_folder();
    let effects = confirm_signed_projection_access(
        &mut db,
        VerifiedAccessProjectionRef::from_verified(&doc_proj),
        "alice",
        &StringMap::new(),
        Some(&empty_sigs),
        NOW,
    )
    .unwrap();
    assert!(effects.is_empty());
    assert_eq!(find_signed_access(&mut db, "folder").unwrap(), None);
    assert_eq!(folder(&mut db).effective_access_level, "admin");
}
