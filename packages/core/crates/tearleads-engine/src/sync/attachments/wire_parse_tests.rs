//! Unit tests for attachment wire JSON parsers (`wire_parse`).

use serde_json::json;

use super::{parse_container_manifest_chains, parse_write_header_dependency_hashes};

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
