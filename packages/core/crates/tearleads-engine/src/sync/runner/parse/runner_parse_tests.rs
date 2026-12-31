use serde_json::json;

use super::authz_parse::{
    HistoricalContentKeyBundlesRef, VerifiedPathProjectionRef, canonicalize_target_refs,
};
use super::doc_parse::{
    collect_doc_projection_path_container_ids, parse_adopted_manifest_meta, parse_bundle_epoch,
    parse_linked_container_ids, parse_pull_frontier_expectations, parse_purge_plan_inputs,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;

#[test]
fn doc_parse_extracts_frontier_epoch_links_paths_and_purge_inputs() {
    let proj = json!({
        "documentId": "doc-1",
        "documentManifest": {
            "manifestHash": "mh-2",
            "state": {
                "organizationId": "org-1",
                "epoch": 2,
                "linkedContainerIds": ["ctr-leaf"]
            }
        },
        "documentManifestHistory": [
            { "manifestHash": "mh-1", "state": { "epoch": 1 } }
        ],
        "contentKeyBundle": {
            "contentKeyEpoch": 3,
            "linkSetManifestHash": "mh-1",
            "targetHash": "th-1",
            "targets": [{ "containerId": "ctr-b" }, { "containerId": "ctr-a" }]
        },
        "authorizingContainerPaths": [
            {
                "containerId": "ctr-leaf",
                "path": [
                    { "manifestHash": "cmh-root", "state": { "containerId": "ctr-root" } },
                    { "manifestHash": "cmh-leaf", "state": { "containerId": "ctr-leaf" } }
                ]
            }
        ],
        "linkedContainerPublicPaths": [
            {
                "containerId": "ctr-pub",
                "path": [
                    { "manifestHash": "cmh-pub", "state": { "containerId": "ctr-pub" } }
                ]
            }
        ]
    });
    let head = VerifiedDocumentHeadRef::from_verified(&proj);
    assert_eq!(
        parse_pull_frontier_expectations(head).expect("historical linkSet matches"),
        ("mh-1".to_owned(), "th-1".to_owned())
    );
    assert_eq!(parse_bundle_epoch(head).expect("valid epoch"), 3);
    assert_eq!(parse_linked_container_ids(head), vec!["ctr-leaf"]);
    assert_eq!(
        parse_adopted_manifest_meta(head, "fallback"),
        (vec!["ctr-leaf".to_owned()], 2, Some("mh-2".to_owned()))
    );

    let path_ids = collect_doc_projection_path_container_ids(head);
    assert!(path_ids.contains("ctr-root"));
    assert!(path_ids.contains("ctr-leaf"));
    assert!(path_ids.contains("ctr-pub"));

    let purge = parse_purge_plan_inputs(head).expect("valid single-linked purge plan");
    assert_eq!(purge.organization_id, "org-1");
    assert_eq!(purge.container_id, "ctr-leaf");
    assert_eq!(purge.document_manifest_hash, "mh-2");
    assert_eq!(purge.authorizing_hashes, vec!["cmh-root", "cmh-leaf"]);

    let mut bad_proj = proj.clone();
    bad_proj["contentKeyBundle"]["linkSetManifestHash"] = json!("mh-unverified");
    assert!(
        parse_pull_frontier_expectations(VerifiedDocumentHeadRef::from_verified(&bad_proj))
            .expect_err("unverified linkSetManifestHash must fail")
            .to_string()
            .contains("missing from verified document manifest history")
    );
}

#[test]
fn authz_parse_indexes_bundles_and_canonicalizes_target_refs() {
    let proj = json!({
        "contentKeyBundle": {
            "contentKeyEpoch": 2,
            "targets": [{ "containerId": "ctr-2", "extra": true }]
        }
    });
    let historical = vec![json!({
        "contentKeyEpoch": 1,
        "targets": [{ "containerId": "ctr-1", "containerManifestHash": "m1", "extra": "drop" }]
    })];
    let head = VerifiedDocumentHeadRef::from_verified(&proj);
    let indexed = HistoricalContentKeyBundlesRef::from_slice(&historical).index_by_epoch(head);
    let candidates = indexed.candidate_targets_for(head, 1);
    assert_eq!(candidates.len(), 3);
    let canon = canonicalize_target_refs(candidates[0]);
    assert_eq!(canon.len(), 1);
    assert!(canon[0].get("extra").is_none());
    assert_eq!(
        canon[0].get("containerId").and_then(|v| v.as_str()),
        Some("ctr-1")
    );

    assert!(
        VerifiedPathProjectionRef::from_verified(&json!({}))
            .extract_container_path_json()
            .expect_err("empty projection lacks container path")
            .to_string()
            .contains("missing verified container path")
    );
}
