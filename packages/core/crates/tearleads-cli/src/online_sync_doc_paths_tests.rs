#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use crate::online_sync_doc_paths::{
    collect_document_chain_genesis_first, resolve_document_event_paths,
};

fn container_entry(mh: &str, cid: &str, parent_cid: Option<&str>) -> Value {
    json!({
        "manifestHash": mh,
        "state": {
            "containerId": cid,
            "organizationId": "org-1",
            "parentContainerId": parent_cid,
            "parentManifestHash": Value::Null,
            "systemSlot": Value::Null,
            "directGrants": [],
        },
        "principals": [],
    })
}

fn doc_bundle(
    mh: &str,
    prev_mh: Option<&str>,
    target_cid: &str,
    target_mh: &str,
    deps: &[&str],
) -> Value {
    json!({
        "manifestHash": mh,
        "event": {
            "event": {
                "previousManifestHash": prev_mh,
                "dependencyManifestHashes": deps,
            },
            "body": {
                "containerId": target_cid,
                "containerManifestHash": target_mh,
            },
        },
        "state": {
            "documentId": "doc-1",
            "organizationId": "org-1",
        },
    })
}

#[test]
fn resolve_document_event_paths_prefers_cited_ancestor_head_over_first_current_path() {
    let root_mh = "a".repeat(64);
    let fam_v2_mh = "b".repeat(64);
    let fam_v3_mh = "c".repeat(64);
    let health_mh = "d".repeat(64);

    let root = container_entry(&root_mh, "ctr-root", None);
    let fam_v2 = container_entry(&fam_v2_mh, "ctr-family", Some("ctr-root"));
    let fam_v3 = container_entry(&fam_v3_mh, "ctr-family", Some("ctr-root"));
    let health = container_entry(&health_mh, "ctr-health", Some("ctr-family"));

    // Current authorizingContainerPaths ([root, fam_v3, health]) appears BEFORE
    // historical documentManifestContainerPaths ([root, fam_v2, health]).
    let verified_paths = vec![
        vec![root.clone(), fam_v3, health.clone()],
        vec![root, fam_v2, health],
    ];
    let bundle = doc_bundle(
        &"1".repeat(64),
        None,
        "ctr-health",
        &health_mh,
        &[&root_mh, &fam_v2_mh, &health_mh],
    );

    let resolved = resolve_document_event_paths(&bundle, &verified_paths).unwrap();
    let target_hashes: Vec<&str> = resolved
        .target_path
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["manifestHash"].as_str().unwrap())
        .collect();
    assert_eq!(
        target_hashes,
        vec![root_mh.as_str(), fam_v2_mh.as_str(), health_mh.as_str()]
    );
    assert_eq!(resolved.dependency_paths.len(), 3);
}

#[test]
fn resolve_document_event_paths_assembles_mixed_generation_paths_across_separate_entries() {
    let root_mh = "a".repeat(64);
    let fam_v1_mh = "1".repeat(64);
    let fam_v2_mh = "2".repeat(64);
    let health_mh = "d".repeat(64);

    let root = container_entry(&root_mh, "ctr-root", None);
    let fam_v1 = container_entry(&fam_v1_mh, "ctr-family", Some("ctr-root"));
    let fam_v2 = container_entry(&fam_v2_mh, "ctr-family", Some("ctr-root"));
    let health = container_entry(&health_mh, "ctr-health", Some("ctr-family"));

    // Neither pre-grouped path equals [root, fam_v2, health], yet all three
    // verified manifests are present in verified_paths.
    let verified_paths = vec![vec![root.clone(), fam_v1, health], vec![root, fam_v2]];
    let bundle = doc_bundle(
        &"9".repeat(64),
        None,
        "ctr-health",
        &health_mh,
        &[&root_mh, &fam_v2_mh, &health_mh],
    );

    let resolved = resolve_document_event_paths(&bundle, &verified_paths).unwrap();
    let target_hashes: Vec<&str> = resolved
        .target_path
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["manifestHash"].as_str().unwrap())
        .collect();
    assert_eq!(
        target_hashes,
        vec![root_mh.as_str(), fam_v2_mh.as_str(), health_mh.as_str()]
    );
}

#[test]
fn collect_document_chain_orders_wire_history_genesis_first_and_refuses_tampering() {
    let m1 = "1".repeat(64);
    let m2 = "2".repeat(64);
    let m3 = "3".repeat(64);
    let ctr = "a".repeat(64);

    let b1 = doc_bundle(&m1, None, "ctr-root", &ctr, &[&ctr]);
    let b2 = doc_bundle(&m2, Some(&m1), "ctr-root", &ctr, &[&ctr]);
    let b3 = doc_bundle(&m3, Some(&m2), "ctr-root", &ctr, &[&ctr]);

    // API wire order is newest-first: [m2, m1].
    let history = [b2.clone(), b1.clone()];
    let ordered = collect_document_chain_genesis_first(&b3, &history).unwrap();
    let hashes: Vec<&str> = ordered
        .iter()
        .map(|b| b["manifestHash"].as_str().unwrap())
        .collect();
    assert_eq!(hashes, vec![m1.as_str(), m2.as_str(), m3.as_str()]);

    // Repeating head in history is refused.
    let dup_head = collect_document_chain_genesis_first(&b3, &[b3.clone(), b2.clone(), b1.clone()])
        .unwrap_err();
    assert!(dup_head.to_string().contains("repeats the current head"));

    // Unreferenced history entry is refused.
    let extra = doc_bundle(&"f".repeat(64), None, "ctr-root", &ctr, &[&ctr]);
    let unref = collect_document_chain_genesis_first(&b3, &[b2, b1, extra]).unwrap_err();
    assert!(unref.to_string().contains("unreferenced bundle"));

    // Missing predecessor is refused.
    let missing = collect_document_chain_genesis_first(&b3, &[]).unwrap_err();
    assert!(missing.to_string().contains("missing predecessor"));
}
