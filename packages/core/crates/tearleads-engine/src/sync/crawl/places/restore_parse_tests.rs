#![allow(clippy::unwrap_used)]

use serde_json::json;

use super::restore_parse::{
    ParsedRestoredFolderLeaf, answer_about, parse_path_group_refs, parse_restored_folder,
    parse_watermark_opt,
};
use crate::sync::SyncError;
use crate::sync::crawl::container_restorations::container_restore_answer::Queried;
use crate::sync::crawl::containers_types::SyncWatermarkWire;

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
fn parses_restored_folder_leaf_and_path_group_refs() {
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
    let parsed = parse_restored_folder(&proj).unwrap();
    assert_eq!(
        parsed.leaf,
        ParsedRestoredFolderLeaf {
            container_id: Some("ctr-1"),
            organization_id: Some("org-1"),
            parent_id: Some("root"),
            metadata_document_id: Some("meta-1"),
            system_slot: Some("sys_v1_contacts"),
        }
    );
    assert_eq!(parse_path_group_refs(&proj).len(), 1);
    assert!(parse_restored_folder(&json!({ "path": [] })).is_err());
}
