//! Unit tests for attachment wire JSON parsers (`wire_parse`).

use serde_json::json;

use super::{
    parse_blob_kek_targets_wire, parse_container_manifest_chains,
    parse_write_header_dependency_hashes,
};
use crate::sync::SyncError;

#[test]
fn parse_container_manifest_chains_discards_chains_with_missing_leaf_or_bad_index() {
    let doc_auth = json!({
        "containers": [
            { "manifestHash": "h-root" },
            { "manifestHash": "h-leaf" },
            { "state": {} }
        ],
        "chains": [
            [0, 1],
            [0, 99],
            [0, 2],
            ["bad", 1]
        ]
    });
    assert_eq!(
        parse_container_manifest_chains(&doc_auth),
        vec![vec!["h-root".to_owned(), "h-leaf".to_owned()]]
    );
}

#[test]
fn parse_write_header_dependency_hashes_rejects_malformed_entries() {
    assert!(parse_write_header_dependency_hashes(&json!({})).is_err());
    assert!(
        parse_write_header_dependency_hashes(&json!({ "dependencyManifestHashes": "not-array" }))
            .is_err()
    );
    assert!(
        parse_write_header_dependency_hashes(&json!({ "dependencyManifestHashes": ["a", 1] }))
            .is_err()
    );
    assert!(
        parse_write_header_dependency_hashes(&json!({ "dependencyManifestHashes": ["a", ""] }))
            .is_err()
    );
    assert_eq!(
        parse_write_header_dependency_hashes(&json!({ "dependencyManifestHashes": ["a", "b"] }))
            .ok(),
        Some(vec!["a", "b"])
    );
}

/// An incident is recorded for a `Crypto` error only.
#[test]
fn evidence_that_cannot_be_read_counts_as_a_failed_check() {
    let evidence = json!({
        "blobId": "blob-1",
        "organizationId": "org-1",
        "activeBindingIds": ["binding-1"],
        "documentManifestHashes": ["doc-hash"],
        "linkedContainerManifestHashes": ["folder-hash"],
        "linkedContainerKeyEpochIds": ["epoch-1"],
        "blobKeyTargetHash": "target-hash",
        "blobAccessManifestHash": "access-hash",
        "targets": [{
            "bindingId": "binding-1",
            "documentId": "doc-1",
            "containerId": "folder-1",
            "containerManifestHash": "folder-hash",
            "containerKeyEpochId": "epoch-1",
            "containerKeyEpoch": 1,
        }],
    });
    assert!(parse_blob_kek_targets_wire(&evidence).is_ok());

    let fields = evidence.as_object().unwrap().keys();
    let target_fields = evidence["targets"][0].as_object().unwrap().keys();
    let in_target = target_fields.map(|field| format!("/targets/0/{field}"));
    for place in fields.map(|field| format!("/{field}")).chain(in_target) {
        let mut damaged = evidence.clone();
        *damaged.pointer_mut(&place).unwrap() = json!(null);
        let refused = parse_blob_kek_targets_wire(&damaged);
        assert!(matches!(refused, Err(SyncError::Crypto(_))), "{place}");
    }
    let header = json!({});
    let refused = parse_write_header_dependency_hashes(&header);
    assert!(matches!(refused, Err(SyncError::Crypto(_))));
}
