#![allow(clippy::unwrap_used)]

use std::collections::BTreeMap;

use serde_json::json;

use tearleads_core::canonical::{StringMap, StringSet};

use super::{
    CitedContainerBundlesWireRef, CitedContainerEntryRef, CitedDocumentBundleRef,
    container_path_entry_from_bundle, intern_container_path_entry, read_dependency_hash_strs,
};

#[test]
fn parses_container_and_document_entry_views_and_falls_back_cleanly() {
    let entry = json!({
        "manifestHash": "mh-2",
        "state": {
            "containerId": "ctr-child",
            "organizationId": "org-1",
            "parentContainerId": "ctr-root",
            "parentManifestHash": "mh-root",
            "previousManifestHash": "mh-1",
            "epoch": 2
        },
        "event": {
            "event": {
                "dependencyManifestHashes": ["mh-root", "", 42, "mh-1"]
            }
        }
    });
    let view = CitedContainerEntryRef::from_verified(&entry);
    assert_eq!(view.manifest_hash(), Some("mh-2"));
    assert_eq!(view.state_str("containerId").unwrap(), "ctr-child");
    assert_eq!(view.container_id(), Some("ctr-child"));
    assert_eq!(view.parent_container_id(), Some("ctr-root"));
    assert_eq!(view.parent_manifest_hash(), Some("mh-root"));
    assert_eq!(view.previous_manifest_hash(), Some("mh-1"));
    assert_eq!(view.epoch(), Some(2));
    let mut raw_map = StringMap::new();
    let _ = raw_map.insert("mh-2".to_owned(), &entry);
    assert_eq!(
        CitedContainerBundlesWireRef::from_wire(&raw_map)
            .collect_event_dependencies()
            .get("mh-2"),
        Some(&vec!["mh-root".to_owned(), "mh-1".to_owned()])
    );
    assert!(
        CitedContainerEntryRef::from_verified(&json!({ "state": { "containerId": "" } }))
            .state_str("containerId")
            .is_err()
    );

    let doc = json!({
        "manifestHash": "doc-2",
        "state": { "previousManifestHash": "doc-state-prev" },
        "event": {
            "event": {
                "previousManifestHash": "doc-event-prev",
                "dependencyManifestHashes": ["mh-2", ""]
            }
        }
    });
    let doc_view = CitedDocumentBundleRef::from_verified(&doc);
    assert_eq!(
        doc_view.previous_manifest_hash_state_first(),
        Some("doc-state-prev")
    );
    assert_eq!(
        doc_view.previous_manifest_hash_event_only(),
        Some("doc-event-prev")
    );
    assert_eq!(
        doc_view.previous_manifest_hash_event_first(),
        Some("doc-event-prev")
    );
    let mut deps = StringSet::new();
    doc_view.insert_dependency_hashes(&mut deps);
    assert_eq!(deps, StringSet::from(["mh-2".to_owned()]));

    let doc_state_only_prev = json!({
        "manifestHash": "doc-3",
        "state": { "previousManifestHash": "doc-state-only" },
        "event": { "event": {} }
    });
    let state_only = CitedDocumentBundleRef::from_verified(&doc_state_only_prev);
    assert_eq!(state_only.previous_manifest_hash_event_only(), None);
    assert_eq!(
        state_only.previous_manifest_hash_event_first(),
        Some("doc-state-only")
    );

    let doc_empty_event_prev = json!({
        "manifestHash": "doc-4",
        "state": { "previousManifestHash": "doc-state-only" },
        "event": { "event": { "previousManifestHash": "" } }
    });
    let empty_event = CitedDocumentBundleRef::from_verified(&doc_empty_event_prev);
    assert_eq!(empty_event.previous_manifest_hash_event_only(), None);
    assert_eq!(empty_event.previous_manifest_hash_event_first(), None);
}

#[test]
fn packs_and_interns_container_path_entries_and_reads_dependency_hashes() {
    assert_eq!(
        read_dependency_hash_strs(&json!({ "dependencyManifestHashes": ["a", "", 7, "b"] })),
        vec!["a", "b"]
    );
    assert_eq!(read_dependency_hash_strs(&json!({})), Vec::<&str>::new());

    let bundle = json!({
        "manifestHash": "mh-1",
        "state": { "containerId": "ctr-1", "referencedPrincipalHeads": "not-an-array" }
    });
    let packed = container_path_entry_from_bundle(&bundle).unwrap();
    assert_eq!(packed["manifestHash"], json!("mh-1"));
    assert_eq!(packed["principals"], json!([]));
    assert!(container_path_entry_from_bundle(&json!({ "manifestHash": "mh-1" })).is_err());

    let mut containers = Vec::new();
    let mut index = BTreeMap::new();
    assert_eq!(
        intern_container_path_entry(&bundle, &mut containers, &mut index).unwrap(),
        0
    );
    assert_eq!(
        intern_container_path_entry(&bundle, &mut containers, &mut index).unwrap(),
        0
    );
    assert_eq!(containers.len(), 1);
}
