//! Unit tests for [`super`] link-set JSON parsing and wire projection updates.
#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;

use super::{
    authorizing_path_refs_for_link_set, container_path_refs, for_each_folder_write_group,
    parse_doc_link_state, parse_link_set_rewind_bundle,
};
use crate::sync::SyncError;
use crate::sync::documents::document_link_set::DocumentLinkSetOp;
use crate::sync::documents::document_link_set::submit::UpdatedDocProjectionInput;
use crate::sync::documents::document_link_set_wire::build_updated_doc_projection_raw;
use crate::sync::ids::{ContainerId, DocumentId, ManifestHash};

fn sample_folder_path(cid: &str, mh: &str) -> serde_json::Value {
    json!({
        "path": [{
            "manifestHash": mh,
            "state": {
                "containerId": cid,
                "directGrants": [
                    { "subjectType": "group", "subjectId": "grp-w", "accessLevel": "write" },
                    { "subjectType": "group", "subjectId": "grp-r", "accessLevel": "read" },
                    { "subjectType": "user", "subjectId": "usr-a", "accessLevel": "admin" },
                    { "subjectType": "group", "subjectId": "grp-a", "accessLevel": "admin" },
                ]
            }
        }]
    })
}

fn sample_doc_projection() -> serde_json::Value {
    json!({
        "documentId": "doc-1",
        "documentManifest": {
            "manifestHash": "dm-1",
            "state": {
                "epoch": 2,
                "organizationId": "org-1",
                "linkedContainerIds": ["ctr-1", "ctr-2"],
            }
        },
        "authorizingContainerPaths": [
            sample_folder_path("ctr-1", "mh-1"),
            sample_folder_path("ctr-2", "mh-2"),
        ],
        "linkedContainerPublicPaths": [
            { "containerId": "ctr-3", "path": [] }
        ],
        "contentKeyBundle": {
            "contentKeyEpoch": 3,
            "contentKeyCommitment": "comm-3",
            "sealedKeyring": { "iv": "kiv", "sealed": "ks" },
            "signedBundle": { "organizationId": "org-1" },
        }
    })
}

#[test]
fn parse_doc_link_state_validates_fields_and_rejects_zero_epochs() {
    let proj = sample_doc_projection();
    let parsed = parse_doc_link_state(&proj).unwrap();
    assert_eq!(parsed.prev_manifest_hash, "dm-1");
    assert_eq!(parsed.prev_manifest_epoch.get(), 2);
    assert_eq!(parsed.org_id, "org-1");
    assert_eq!(parsed.current_linked, vec!["ctr-1", "ctr-2"]);
    assert_eq!(parsed.current_ck_epoch, 3);
    assert_eq!(parsed.current_commitment, "comm-3");

    let mut zero_doc_epoch = proj.clone();
    zero_doc_epoch["documentManifest"]["state"]["epoch"] = json!(0);
    assert!(matches!(
        parse_doc_link_state(&zero_doc_epoch),
        Err(SyncError::Protocol(_))
    ));

    let mut zero_ck_epoch = proj;
    zero_ck_epoch["contentKeyBundle"]["contentKeyEpoch"] = json!(0);
    assert!(matches!(
        parse_doc_link_state(&zero_ck_epoch),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn path_refs_and_unlink_filtering_and_write_group_enumeration() {
    let proj = sample_doc_projection();
    let folder = sample_folder_path("ctr-1", "mh-1");
    let parsed_path = container_path_refs(&folder).unwrap();
    assert_eq!(parsed_path.dep_hashes, vec!["mh-1"]);
    assert_eq!(parsed_path.refs.len(), 1);

    let (link_refs, link_hashes) =
        authorizing_path_refs_for_link_set(&proj, DocumentLinkSetOp::Link, "ctr-3").unwrap();
    assert_eq!(link_refs.len(), 2);
    assert_eq!(link_hashes, vec!["mh-1", "mh-2"]);

    let (unlink_refs, unlink_hashes) =
        authorizing_path_refs_for_link_set(&proj, DocumentLinkSetOp::Unlink, "ctr-2").unwrap();
    assert_eq!(unlink_refs.len(), 1);
    assert_eq!(unlink_hashes, vec!["mh-1"]);

    let mut seen_groups = Vec::new();
    for_each_folder_write_group(&folder, |grant| {
        seen_groups.push(grant.group_id.to_owned());
    });
    assert_eq!(seen_groups, vec!["grp-w", "grp-a"]);
}

#[test]
fn parse_link_set_rewind_bundle_uses_bridge_or_fallback_and_rejects_epoch_one_without_bridge() {
    let with_bridge = json!({
        "contentKeyEpoch": 4,
        "predecessorBridge": {
            "predecessorEpoch": 2,
            "predecessorCommitment": "comm-2",
        },
        "signedBundle": { "organizationId": "org-1" },
    });
    let parsed = parse_link_set_rewind_bundle(&with_bridge).unwrap();
    assert_eq!(parsed.server_epoch, 2);
    assert_eq!(parsed.org_id, Some("org-1"));
    assert_eq!(parsed.prev_commitment, Some("comm-2"));

    let fallback = json!({ "contentKeyEpoch": 3 });
    let parsed_fb = parse_link_set_rewind_bundle(&fallback).unwrap();
    assert_eq!(parsed_fb.server_epoch, 2);
    assert_eq!(parsed_fb.org_id, None);
    assert_eq!(parsed_fb.prev_commitment, None);

    assert!(parse_link_set_rewind_bundle(&json!({ "contentKeyEpoch": 1 })).is_none());
}

#[test]
fn build_updated_doc_projection_carries_bundle_fields_and_updates_paths() {
    let prev = sample_doc_projection();
    let target = sample_folder_path("ctr-3", "mh-3");
    let next_manifest = json!({ "manifestHash": "dm-2" });
    let req_bundle = json!({
        "contentKeyEpoch": 3,
        "targetHash": "th-next",
        "targets": [],
    });
    let linked = build_updated_doc_projection_raw(
        &UpdatedDocProjectionInput {
            document_id: DocumentId::new("doc-1"),
            target_container_id: ContainerId::new("ctr-3"),
            op: DocumentLinkSetOp::Link,
            next_manifest_hash: ManifestHash::new("dm-2"),
            next_targets: &[],
        },
        &prev,
        &target,
        &next_manifest,
        &req_bundle,
    );
    assert_eq!(linked["documentManifest"]["manifestHash"], "dm-2");
    assert_eq!(
        linked["documentManifestHistory"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        linked["authorizingContainerPaths"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        linked["linkedContainerPublicPaths"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(linked["contentKeyBundle"]["documentId"], "doc-1");
    assert_eq!(linked["contentKeyBundle"]["sealedKeyring"]["iv"], "kiv");
    assert_eq!(
        linked["documentKekTargets"]["documentKeyTargetHash"],
        "th-next"
    );
}

#[test]
fn build_updated_doc_projection_unlinks_and_formats_next_targets() {
    let prev = sample_doc_projection();
    let next_target = crate::sync::documents::document_stale_heal_parse::VerifiedDocWrapTarget {
        id: "ctr-1".to_owned(),
        manifest_hash: "mh-1".to_owned(),
        key_epoch_id: "ke-1".to_owned(),
        key_epoch: 1,
        public_key: crate::sync::folders::folder_key_currency::FolderPublicKey::from_verified_path(
            "pk-1", None,
        ),
    };
    let rotated_bundle = json!({
        "contentKeyEpoch": 4,
        "targetHash": "th-unlink",
        "sealedKeyring": { "iv": "kiv-new" },
        "signedBundle": { "sig": "sb-new" },
        "targets": [],
    });
    let unlinked = build_updated_doc_projection_raw(
        &UpdatedDocProjectionInput {
            document_id: DocumentId::new("doc-1"),
            target_container_id: ContainerId::new("ctr-2"),
            op: DocumentLinkSetOp::Unlink,
            next_manifest_hash: ManifestHash::new("dm-3"),
            next_targets: &[next_target],
        },
        &prev,
        &sample_folder_path("ctr-2", "mh-2"),
        &json!({ "manifestHash": "dm-3" }),
        &rotated_bundle,
    );
    let auth_after = unlinked["authorizingContainerPaths"].as_array().unwrap();
    assert_eq!(auth_after.len(), 1);
    assert_eq!(auth_after[0]["path"][0]["state"]["containerId"], "ctr-1");
    assert_eq!(
        unlinked["contentKeyBundle"]["sealedKeyring"]["iv"],
        "kiv-new"
    );
    assert_eq!(
        unlinked["contentKeyBundle"]["signedBundle"]["sig"],
        "sb-new"
    );
    assert_eq!(
        unlinked["documentKekTargets"]["targets"],
        json!([{
            "containerId": "ctr-1",
            "containerKeyEpochId": "ke-1",
            "containerKeyEpoch": 1,
            "containerManifestHash": "mh-1",
        }])
    );
}

#[test]
fn epoch_parsers_reject_values_above_u32() {
    let mut overflow_content = sample_doc_projection();
    overflow_content["contentKeyBundle"]["contentKeyEpoch"] = json!(u64::from(u32::MAX) + 1);
    let err = parse_doc_link_state(&overflow_content)
        .err()
        .expect("expected contentKeyEpoch overflow");
    assert!(matches!(err, SyncError::Protocol(ref m) if m.contains("contentKeyEpoch exceeds u32")));

    let overflow_container = json!({
        "linkedContainerPublicPaths": [{
            "containerId": "ctr-pub",
            "containerKeyEpoch": u64::from(u32::MAX) + 1,
            "path": [],
        }]
    });
    let err = crate::sync::documents::document_heads_parse::collect_verified_container_heads(
        &overflow_container,
    )
    .unwrap_err();
    assert!(
        matches!(err, SyncError::Protocol(ref m) if m.contains("containerKeyEpoch exceeds u32"))
    );
}
