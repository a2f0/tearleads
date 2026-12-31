#![allow(clippy::unwrap_used)]

use serde_json::json;

use super::lineage_parse::{
    parse_container_lineage_bundle, parse_container_projection_lineage, parse_lineage_bundle_map,
};
use super::places_parse::{
    SignedGrantRef, SignedPlaceLevelSpan, SignedProjectionPlaces,
    parse_signed_child_projection_places,
};
use super::restore_parse::{
    VerifiedRestoredFolderLeaf, answer_about, parse_path_group_refs,
    parse_verified_restored_folder, parse_watermark_opt,
};
use super::roles_parse::{
    SignedNameStatus, VerifiedProjectionKind, parse_signed_container_state,
    parse_signed_name_status, parse_signed_path_naming, projection_kind,
    signed_metadata_document_id,
};
use crate::sync::SyncError;
use crate::sync::crawl::container_restorations::container_restore_answer::Queried;
use crate::sync::crawl::containers_types::SyncWatermarkWire;
use crate::sync::crawl::signed_places::encode_signed_places_json;
use tearleads_core::canonical::StringMap;

#[test]
fn parses_watermarks_and_rejects_incomplete_objects() {
    assert_eq!(parse_watermark_opt(None, "p").unwrap(), None);
    assert_eq!(parse_watermark_opt(Some(&json!(null)), "p").unwrap(), None);
    assert_eq!(
        parse_watermark_opt(
            Some(&json!({ "id": "c-1", "updatedAt": "2026-06-01T00:00:00.000Z" })),
            "p",
        )
        .unwrap(),
        Some(SyncWatermarkWire {
            id: "c-1".to_owned(),
            updated_at: "2026-06-01T00:00:00.000Z".to_owned(),
        })
    );
    assert!(parse_watermark_opt(Some(&json!({ "id": "" })), "p").is_err());
    assert!(parse_watermark_opt(Some(&json!({ "id": "c-1" })), "p").is_err());
}

#[test]
fn splits_batch_answer_filtering_unrelated_bundles_and_refusing_duplicates() {
    let answer = json!({
        "results": [
            { "containerId": "c-1", "leafHash": "h-1" },
            { "containerId": "c-2", "failure": { "status": 404, "code": "container_not_found", "error": "gone" } }
        ],
        "bundles": { "h-1": { "ok": 1 }, "h-2": { "ok": 2 } },
        "omittedBundles": ["h-old"]
    });
    let part = answer_about(&answer, Queried::Folders, "c-1").unwrap();
    let decoded: serde_json::Value = serde_json::from_slice(&part.body).unwrap();
    assert_eq!(decoded["results"].as_array().unwrap().len(), 1);
    assert_eq!(decoded["omittedBundles"], json!([]));
    assert!(decoded["bundles"].get("h-1").is_some());
    assert!(decoded["bundles"].get("h-2").is_none());

    let refused = answer_about(&answer, Queried::Folders, "c-2").unwrap_err();
    assert!(matches!(refused, SyncError::HttpStatus(ref h) if h.status == 404));

    let dup = json!({
        "results": [
            { "containerId": "c-1" },
            { "containerId": "c-1" }
        ]
    });
    assert!(matches!(
        answer_about(&dup, Queried::Folders, "c-1"),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn parses_restored_folder_leaf_group_refs_and_child_places() {
    let proj = json!({
        "path": [{
            "state": {
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "parentContainerId": "root",
                "metadataDocumentId": "meta-1",
                "systemSlot": "sys_v1_contacts",
                "directGrants": [],
                "referencedPrincipalHeads": [{
                    "principalType": "group",
                    "principalId": "g-1",
                    "version": 2,
                    "keyEpoch": 1,
                    "keyFingerprint": "fp",
                    "stateHash": "sh-2"
                }]
            }
        }]
    });
    let parsed = parse_verified_restored_folder(&proj).unwrap();
    assert_eq!(
        parsed.leaf,
        VerifiedRestoredFolderLeaf {
            container_id: Some("ctr-1"),
            organization_id: Some("org-1"),
            parent_id: Some("root"),
            metadata_document_id: Some("meta-1"),
            system_slot: Some("sys_v1_contacts"),
        }
    );
    assert_eq!(parse_path_group_refs(&proj).len(), 1);
    assert!(parse_verified_restored_folder(&json!({ "path": [] })).is_err());

    let child = parse_signed_child_projection_places(&proj, "child-1").unwrap();
    assert_eq!(child.child_id().as_str(), "child-1");
    assert_eq!(child.as_places().child_prefix, Some("child-1"));
    assert!(parse_signed_child_projection_places(&proj, "bad/id").is_err());
}

#[test]
fn classifies_roles_metadata_names_and_projection_lineage() {
    let state = json!({
        "containerId": "ctr-1",
        "organizationId": "org-1",
        "parentContainerId": "root",
        "metadataDocumentId": "meta-1",
        "systemSlot": null,
        "directGrants": [{ "subjectType": "user", "subjectId": "alice" }]
    });
    let parsed_state = parse_signed_container_state(&state).unwrap();
    assert_eq!(parsed_state.identity.container_id, "ctr-1");
    assert_eq!(parsed_state.direct_grants.len(), 1);
    assert!(parse_signed_container_state(&json!({ "containerId": "ctr-1" })).is_none());

    let doc_proj = json!({
        "documentManifest": { "manifestHash": "dm-1" },
        "authorizingContainerPaths": [{ "path": [{ "state": state }] }]
    });
    assert_eq!(projection_kind(&doc_proj), VerifiedProjectionKind::Document);
    assert_eq!(
        parse_signed_name_status(&doc_proj, "ctr-1", "meta-1"),
        SignedNameStatus::MatchesDocument
    );
    assert_eq!(
        parse_signed_name_status(&doc_proj, "ctr-1", "meta-other"),
        SignedNameStatus::Unmatched
    );
    assert!(parse_signed_path_naming(&doc_proj, "ctr-1", "meta-1").is_some());

    let ctr_proj = json!({
        "path": [{
            "manifestHash": "mh-1",
            "state": {
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "parentContainerId": null,
                "metadataDocumentId": "meta-2",
                "systemSlot": null,
                "epoch": 1
            },
            "event": { "event": { "eventType": "container.create", "signerUserId": "alice" } }
        }],
        "containerKeks": []
    });
    assert_eq!(
        projection_kind(&ctr_proj),
        VerifiedProjectionKind::Container
    );
    assert_eq!(signed_metadata_document_id(&ctr_proj), Some("meta-2"));
    assert_eq!(
        parse_signed_name_status(&ctr_proj, "ctr-1", "meta-1"),
        SignedNameStatus::ContainerNamesOtherDocument
    );

    let lineage = parse_container_projection_lineage(&ctr_proj);
    let path = lineage.path.as_deref().unwrap();
    assert_eq!(path.len(), 1);
    assert_eq!(path[0].signer_user_id, Some("alice"));
    assert!(lineage.bundles_by_hash.contains_key("mh-1"));

    let mut raw_map = StringMap::new();
    let _ = raw_map.insert("mh-1".to_owned(), ctr_proj["path"][0].clone());
    let parsed_map = parse_lineage_bundle_map(&raw_map);
    assert_eq!(
        parse_container_lineage_bundle(&ctr_proj["path"][0]).manifest_hash,
        parsed_map.get("mh-1").and_then(|b| b.manifest_hash)
    );
}

#[test]
fn encodes_single_and_multi_path_signed_places_and_rejects_bad_spans() {
    let single = SignedProjectionPlaces {
        child_prefix: Some("sub"),
        path_ends: vec![2],
        levels: vec![
            SignedPlaceLevelSpan {
                container_id: "root",
                grant_start: 0,
                grant_end: 1,
            },
            SignedPlaceLevelSpan {
                container_id: "plans",
                grant_start: 1,
                grant_end: 2,
            },
        ],
        grants: vec![
            SignedGrantRef {
                subject_type: "user",
                subject_id: "alice",
                access_level: Some("admin"),
            },
            SignedGrantRef {
                subject_type: "group",
                subject_id: "team",
                access_level: Some("write"),
            },
        ],
    };
    assert_eq!(
        encode_signed_places_json(&single).unwrap(),
        r#"[["sub","sub/plans/root//",["group:team","user:alice"]]]"#
    );

    let two_paths = SignedProjectionPlaces {
        child_prefix: None,
        path_ends: vec![2, 3],
        levels: vec![
            SignedPlaceLevelSpan {
                container_id: "root",
                grant_start: 0,
                grant_end: 1,
            },
            SignedPlaceLevelSpan {
                container_id: "work",
                grant_start: 1,
                grant_end: 2,
            },
            SignedPlaceLevelSpan {
                container_id: "shared",
                grant_start: 2,
                grant_end: 3,
            },
        ],
        grants: vec![
            SignedGrantRef {
                subject_type: "user",
                subject_id: "alice",
                access_level: Some("admin"),
            },
            SignedGrantRef {
                subject_type: "group",
                subject_id: "eng",
                access_level: Some("write"),
            },
            SignedGrantRef {
                subject_type: "user",
                subject_id: "bob",
                access_level: Some("read"),
            },
        ],
    };
    assert_eq!(
        encode_signed_places_json(&two_paths).unwrap(),
        r#"[["work","work/root//",["group:eng","user:alice"]],["shared","shared//",["user:bob"]]]"#
    );

    let bad_path_span = SignedProjectionPlaces {
        child_prefix: None,
        path_ends: vec![5],
        levels: Vec::new(),
        grants: Vec::new(),
    };
    assert!(matches!(
        encode_signed_places_json(&bad_path_span),
        Err(SyncError::Protocol(_))
    ));

    let bad_grant_span = SignedProjectionPlaces {
        child_prefix: None,
        path_ends: vec![1],
        levels: vec![SignedPlaceLevelSpan {
            container_id: "root",
            grant_start: 0,
            grant_end: 2,
        }],
        grants: Vec::new(),
    };
    assert!(matches!(
        encode_signed_places_json(&bad_grant_span),
        Err(SyncError::Protocol(_))
    ));
}
