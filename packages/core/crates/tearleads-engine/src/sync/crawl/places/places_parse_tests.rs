#![allow(clippy::unwrap_used)]

use serde_json::json;

use super::places_parse::{
    SignedFolderPath, SignedGrantRef, SignedPlaceLevelSpan, SignedProjectionPlaces,
    VerifiedParentPathSummary, parse_doc_projection_head_epoch, parse_folder_direct_group_grants,
    parse_folder_path_for_merge, parse_signed_child_projection_places,
    parse_signed_projection_places, parse_state_direct_grants, parse_verified_parent_path_summary,
};
use crate::sync::SyncError;
use crate::sync::crawl::signed_places::encode_signed_places_json;

#[test]
fn signed_projection_places_rejects_empty_and_slash_ids() {
    let slash_id = json!({
        "path": [
            { "state": { "containerId": "root//", "directGrants": [] } },
            { "state": { "containerId": "plans", "directGrants": [] } }
        ]
    });
    assert!(matches!(
        parse_signed_projection_places(&slash_id, None),
        Err(SyncError::Protocol(_))
    ));

    let empty_id = json!({
        "path": [{ "state": { "containerId": "", "directGrants": [] } }]
    });
    assert!(matches!(
        parse_signed_projection_places(&empty_id, None),
        Err(SyncError::Protocol(_))
    ));

    let honest = json!({
        "path": [{ "state": { "containerId": "plans", "directGrants": [] } }]
    });
    for bad_prefix in ["", "sub/root"] {
        assert!(
            matches!(
                parse_signed_projection_places(&honest, Some(bad_prefix)),
                Err(SyncError::Protocol(_))
            ),
            "expected protocol error for child_prefix={bad_prefix:?}"
        );
    }
}

#[test]
fn signed_projection_places_reads_authorizing_linked_and_direct_paths() {
    let doc_proj = json!({
        "authorizingContainerPaths": [
            {
                "path": [
                    {
                        "state": {
                            "containerId": "root",
                            "directGrants": [
                                { "subjectType": "user", "subjectId": "alice", "accessLevel": "admin" },
                                { "subjectType": "user" }
                            ]
                        }
                    }
                ]
            }
        ],
        "linkedContainerPublicPaths": [
            { "path": [] },
            {
                "path": [
                    { "state": { "containerId": "shared", "directGrants": [] } }
                ]
            }
        ]
    });
    let parsed = parse_signed_projection_places(&doc_proj, None).unwrap();
    assert_eq!(parsed.child_prefix, None);
    assert_eq!(parsed.path_ends, vec![1, 2]);
    assert_eq!(
        parsed.levels,
        vec![
            SignedPlaceLevelSpan {
                container_id: "root",
                grant_start: 0,
                grant_end: 1,
            },
            SignedPlaceLevelSpan {
                container_id: "shared",
                grant_start: 1,
                grant_end: 1,
            },
        ]
    );
    assert_eq!(
        parsed.grants,
        vec![SignedGrantRef {
            subject_type: "user",
            subject_id: "alice",
            access_level: Some("admin"),
        }]
    );
    assert_eq!(
        parse_state_direct_grants(&doc_proj["authorizingContainerPaths"][0]["path"][0]["state"]),
        vec![SignedGrantRef {
            subject_type: "user",
            subject_id: "alice",
            access_level: Some("admin"),
        }]
    );
}

#[test]
fn merge_path_parser_fails_closed_on_missing_fields_and_preserves_malformed_grants() {
    assert_eq!(parse_folder_path_for_merge(&json!({})), None);
    assert_eq!(parse_folder_path_for_merge(&json!({ "path": [] })), None);
    assert_eq!(
        parse_folder_path_for_merge(&json!({
            "path": [{ "state": { "containerId": "root" } }]
        })),
        None
    );
    assert_eq!(
        parse_folder_path_for_merge(&json!({
            "path": [{ "state": { "directGrants": [] } }]
        })),
        None
    );

    let malformed_grant = json!({
        "path": [{
            "state": {
                "containerId": "root",
                "directGrants": [
                    { "subjectType": "user", "subjectId": "alice" },
                    { "unexpected": true }
                ]
            }
        }]
    });
    let path = parse_folder_path_for_merge(&malformed_grant).unwrap();
    assert_eq!(
        path,
        SignedFolderPath {
            levels: vec![SignedPlaceLevelSpan {
                container_id: "root",
                grant_start: 0,
                grant_end: 2,
            }],
            grants: vec![
                SignedGrantRef {
                    subject_type: "user",
                    subject_id: "alice",
                    access_level: None,
                },
                SignedGrantRef {
                    subject_type: "",
                    subject_id: "",
                    access_level: None,
                },
            ],
        }
    );
}

#[test]
fn parses_direct_group_grants_parent_summary_and_head_epoch() {
    let folder = json!({
        "path": [
            {
                "manifestHash": "mh-root",
                "state": {
                    "containerId": "root",
                    "organizationId": "org-1",
                    "parentContainerId": null,
                    "metadataDocumentId": "meta-root",
                    "containerKeyPublicKey": "pk-root",
                    "epoch": 1,
                    "directGrants": [
                        { "subjectType": "user", "subjectId": "alice", "accessLevel": "admin" },
                        { "subjectType": "group", "subjectId": "g-read", "accessLevel": "read" }
                    ]
                }
            },
            {
                "manifestHash": "mh-child",
                "state": {
                    "containerId": "child",
                    "organizationId": "org-1",
                    "parentContainerId": "root",
                    "metadataDocumentId": "meta-child",
                    "containerKeyPublicKey": "pk-child",
                    "epoch": 2,
                    "directGrants": [
                        { "subjectType": "group", "subjectId": "g-write", "accessLevel": "write" }
                    ]
                }
            }
        ],
        "containerKeks": [
            { "containerKeyEpoch": 1, "containerKeyEpochId": "ep-root-1" },
            { "containerKeyEpoch": 2, "containerKeyEpochId": "ep-child-2" }
        ]
    });
    assert_eq!(
        parse_folder_direct_group_grants(&folder),
        vec![
            SignedGrantRef {
                subject_type: "group",
                subject_id: "g-read",
                access_level: Some("read"),
            },
            SignedGrantRef {
                subject_type: "group",
                subject_id: "g-write",
                access_level: Some("write"),
            },
        ]
    );
    assert_eq!(
        parse_verified_parent_path_summary(&folder).unwrap(),
        VerifiedParentPathSummary {
            parent_id: Some("root"),
            path_container_ids: vec!["root", "child"],
        }
    );
    assert!(matches!(
        parse_verified_parent_path_summary(&json!({ "path": [] })),
        Err(SyncError::Protocol(_))
    ));
    assert_eq!(
        parse_doc_projection_head_epoch(&json!({
            "documentManifest": { "state": { "epoch": 7 } }
        })),
        Some(7)
    );
    assert_eq!(parse_doc_projection_head_epoch(&json!({})), None);
}

#[test]
fn parses_child_places_and_encodes_single_path() {
    let parent = json!({
        "path": [{ "state": { "containerId": "root", "directGrants": [] } }]
    });
    let child = parse_signed_child_projection_places(&parent, "child-1").unwrap();
    assert_eq!(child.child_id().as_str(), "child-1");
    assert_eq!(child.as_places().child_prefix, Some("child-1"));
    assert!(parse_signed_child_projection_places(&parent, "bad/id").is_err());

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
}

#[test]
fn encodes_multi_path_spans_and_rejects_out_of_range_spans() {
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
