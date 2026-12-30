//! Nothing signs a folder listing, so it cannot downgrade or inflate the
//! `effective_access_level` of a folder whose signed path has been verified
//! (`#4105` Entry 15).

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::listed_places::{find_listed_access, find_signed_access};
use tearleads_core::canonical::{StringMap, StringSet};

use super::super::container_roles_tests::{
    NOW, folder, list_page, list_under, listed, open_db, read_name,
};
use super::super::{
    accept_held_name, confirm_signed_container, confirm_signed_container_path_access,
    confirm_signed_projection_access,
};
use super::container_role_listed_place_tests::{NAME, open_signed_db, owes_read};
use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::sync::crawl::containers_membership::needs_full_root_fallback_for_ids_item;
use crate::sync::crawl::containers_types::ContainerParentIdItemWire;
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

#[test]
fn a_listing_cannot_downgrade_or_inflate_verified_folder_access_level() {
    let mut db = open_signed_db();
    let no_groups = StringMap::new();
    let root_bundle = signed_path_bundle("root", None, &[("alice", "read")], &[]);
    let write_bundle = signed_path_bundle("folder", Some("root"), &[("alice", "write")], &[]);
    let _ = confirm_signed_container_path_access(
        &mut db,
        &[root_bundle.clone(), write_bundle.clone()],
        "alice",
        &no_groups,
        None,
        NOW,
    )
    .unwrap();
    assert_eq!(folder(&mut db).effective_access_level, "write");
    assert_eq!(
        find_signed_access(&mut db, "folder").unwrap(),
        Some("write")
    );

    // Dishonest listing downgrading to "read" or inflating to "admin" is refused
    // and owes a signed-head read.
    for fake in ["read", "admin"] {
        let mut item = listed(None, NAME);
        fake.clone_into(&mut item.effective_access_level);
        let asked = list_under(&mut db, "root", item);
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
            None,
            NOW,
        )
        .unwrap()
        .0
        .is_none()
    );
    // Settling metadata read does not clear debt while server still disagrees.
    settle_listed_document_read(
        &mut db,
        CONTAINER_METADATA_APP_KIND,
        "folder",
        NAME,
        &json!({}),
    )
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
            None,
            NOW,
        )
        .unwrap()
        .0
        .is_some()
    );
    assert_eq!(folder(&mut db).effective_access_level, "admin");
    assert_eq!(find_listed_access(&mut db, "folder").unwrap(), None);
    settle_listed_document_read(
        &mut db,
        CONTAINER_METADATA_APP_KIND,
        "folder",
        NAME,
        &json!({}),
    )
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
    let _ = confirm_signed_projection_access(
        &mut db,
        &proj,
        "alice",
        &group_policy("grp-1", &["alice"]),
        None,
        None,
        NOW,
    )
    .unwrap();
    assert_eq!(folder(&mut db).effective_access_level, "write");
    let _ = confirm_signed_projection_access(
        &mut db,
        &proj,
        "alice",
        &group_policy("grp-1", &[]),
        None,
        None,
        NOW,
    )
    .unwrap();
    assert_eq!(folder(&mut db).effective_access_level, "read");
}

#[test]
fn unloaded_or_stale_group_policy_is_not_persisted_as_verified_lower_access() {
    let mut db = open_signed_db();
    let mut item = listed(None, NAME);
    "write".clone_into(&mut item.effective_access_level);
    let _ = list_under(&mut db, "root", item);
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
    let _ = confirm_signed_projection_access(
        &mut db,
        &proj,
        "alice",
        &StringMap::new(),
        None,
        None,
        NOW,
    )
    .unwrap();
    assert_eq!(find_signed_access(&mut db, "folder").unwrap(), None);
    assert_eq!(folder(&mut db).effective_access_level, "write");

    // A stale cached policy (v1 when the folder cites v2) must also be skipped.
    let stale = group_policy("grp-unread", &[]);
    let _ =
        confirm_signed_projection_access(&mut db, &proj, "alice", &stale, None, None, NOW).unwrap();
    assert_eq!(find_signed_access(&mut db, "folder").unwrap(), None);
    assert_eq!(folder(&mut db).effective_access_level, "write");

    // Once a policy covering the cited head (v2) is loaded, "read" IS recorded.
    let mut current = stale;
    let pol = current.get_mut("grp-unread").unwrap();
    pol.version = 2;
    pol.state_hash = "g".repeat(64);
    let _ = confirm_signed_projection_access(&mut db, &proj, "alice", &current, None, None, NOW)
        .unwrap();
    assert_eq!(find_signed_access(&mut db, "folder").unwrap(), Some("read"));
    assert_eq!(folder(&mut db).effective_access_level, "read");
}

#[test]
fn repeated_roster_admin_promotions_use_distinct_revalidation_revisions() {
    use tearleads_client::repos::containers::{get_container, upsert_container};
    use tearleads_client::repos::watermarks::{
        get_document_lane_revalidation, settle_document_lane_revalidation,
    };

    let mut db = open_signed_db();
    let mut ctr = get_container(&mut db, "folder").unwrap().unwrap();
    ctr.system_slot = Some(
        tearleads_core::keying::container::derive_organization_roster_profile_container_system_slot(
            &ctr.organization_id,
        )
        .unwrap(),
    );
    "read".clone_into(&mut ctr.effective_access_level);
    upsert_container(&mut db, &ctr).unwrap();

    let root = signed_path_bundle("root", None, &[("alice", "read")], &[]);
    let read_f = signed_path_bundle("folder", Some("root"), &[("alice", "read")], &[]);
    let admin_f = signed_path_bundle("folder", Some("root"), &[("alice", "admin")], &[]);
    let no_groups = StringMap::new();

    let _ = confirm_signed_container_path_access(
        &mut db,
        &[root.clone(), admin_f.clone()],
        "alice",
        &no_groups,
        None,
        NOW,
    )
    .unwrap();
    let rev1 = get_document_lane_revalidation(&mut db, "folder")
        .unwrap()
        .unwrap()
        .revision;

    // Demote then re-promote at the same timestamp while rev1 is still unsettled.
    let _ = confirm_signed_container_path_access(
        &mut db,
        &[root.clone(), read_f],
        "alice",
        &no_groups,
        None,
        NOW,
    )
    .unwrap();
    let _ = confirm_signed_container_path_access(
        &mut db,
        &[root, admin_f],
        "alice",
        &no_groups,
        None,
        NOW,
    )
    .unwrap();
    let rev2 = get_document_lane_revalidation(&mut db, "folder")
        .unwrap()
        .unwrap()
        .revision;
    assert_ne!(rev1, rev2);
    assert!(!settle_document_lane_revalidation(&mut db, "folder", &rev1).unwrap());
    assert!(settle_document_lane_revalidation(&mut db, "folder", &rev2).unwrap());
}

#[test]
fn ids_sweep_fallback_and_cold_start_correction_verify_listed_access() {
    let mut db = open_db();
    let mut cold = listed(None, NAME);
    "read".clone_into(&mut cold.effective_access_level);
    let _ = list_under(&mut db, "root", cold);
    assert_eq!(folder(&mut db).effective_access_level, "read");
    read_name(&mut db, NAME);

    // First verified signed path corrects a cold-start lying "read" listing to "write".
    let root_bundle = signed_path_bundle("root", None, &[("alice", "read")], &[]);
    let write_bundle = signed_path_bundle("folder", Some("root"), &[("alice", "write")], &[]);
    confirm_signed_container(&mut db, &write_bundle["state"], NOW).unwrap();
    let _ = confirm_signed_container_path_access(
        &mut db,
        &[root_bundle, write_bundle],
        "alice",
        &StringMap::new(),
        None,
        NOW,
    )
    .unwrap();
    assert_eq!(folder(&mut db).effective_access_level, "write");

    // idsOnly sweep only requests fallback on an unseen access discrepancy or withdrawal.
    let mut is_news = |level: &str| {
        let item = ContainerParentIdItemWire {
            id: "folder".to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: Some("root".to_owned()),
            effective_access_level: level.to_owned(),
            system_slot: None,
        };
        let fallback = needs_full_root_fallback_for_ids_item(
            &mut db,
            &item,
            &StringSet::new(),
            &StringMap::new(),
        )
        .unwrap();
        let mut wire = listed(None, NAME);
        level.clone_into(&mut wire.effective_access_level);
        let _ = list_page(&mut db, "root", wire, true);
        fallback
    };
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
        &doc_proj,
        "alice",
        &StringMap::new(),
        Some(&empty_sigs),
        None,
        NOW,
    )
    .unwrap();
    assert!(effects.is_empty());
    assert_eq!(find_signed_access(&mut db, "folder").unwrap(), None);
    assert_eq!(folder(&mut db).effective_access_level, "admin");
}
