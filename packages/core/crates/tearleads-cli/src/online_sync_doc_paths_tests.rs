#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_engine::sync::cited_paths::{
    CitedPathFloors, collect_document_chain_genesis_first, record_document_chain_floors,
};

use crate::online_sync_doc_paths::{build_doc_auth_evidence, resolve_document_event_paths};

fn container_entry(
    mh: &str,
    cid: &str,
    epoch: u64,
    prev_mh: Option<&str>,
    parent_cid: Option<&str>,
    parent_mh: Option<&str>,
) -> Value {
    json!({
        "manifestHash": mh,
        "state": {
            "containerId": cid,
            "organizationId": "org-1",
            "epoch": epoch,
            "previousManifestHash": prev_mh,
            "parentContainerId": parent_cid,
            "parentManifestHash": parent_mh,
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

    let root = container_entry(&root_mh, "ctr-root", 1, None, None, None);
    let fam_v2 = container_entry(
        &fam_v2_mh,
        "ctr-family",
        2,
        None,
        Some("ctr-root"),
        Some(&root_mh),
    );
    let fam_v3 = container_entry(
        &fam_v3_mh,
        "ctr-family",
        3,
        Some(&fam_v2_mh),
        Some("ctr-root"),
        Some(&root_mh),
    );
    let health = container_entry(
        &health_mh,
        "ctr-health",
        1,
        None,
        Some("ctr-family"),
        Some(&fam_v2_mh),
    );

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

    let resolved =
        resolve_document_event_paths(&bundle, &verified_paths, &CitedPathFloors::default())
            .unwrap();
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
fn resolve_document_event_paths_assembles_mixed_generation_paths_and_enforces_chain_floors() {
    let root_mh = "a".repeat(64);
    let fam_v1_mh = "1".repeat(64);
    let fam_v2_mh = "2".repeat(64);
    let health_mh = "d".repeat(64);

    let root = container_entry(&root_mh, "ctr-root", 1, None, None, None);
    let fam_v1 = container_entry(
        &fam_v1_mh,
        "ctr-family",
        1,
        None,
        Some("ctr-root"),
        Some(&root_mh),
    );
    let fam_v2 = container_entry(
        &fam_v2_mh,
        "ctr-family",
        2,
        Some(&fam_v1_mh),
        Some("ctr-root"),
        Some(&root_mh),
    );
    let health = container_entry(
        &health_mh,
        "ctr-health",
        1,
        None,
        Some("ctr-family"),
        Some(&fam_v1_mh),
    );

    let verified_paths = vec![vec![root.clone(), fam_v1, health], vec![root, fam_v2]];
    let b1 = doc_bundle(
        &"8".repeat(64),
        None,
        "ctr-health",
        &health_mh,
        &[&root_mh, &fam_v2_mh, &health_mh],
    );
    let resolved =
        resolve_document_event_paths(&b1, &verified_paths, &CitedPathFloors::default()).unwrap();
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

    // Recording b1's floors prevents a subsequent manifest b2 from regressing ctr-family to fam_v1.
    let mut floors_by_cid = BTreeMap::new();
    record_document_chain_floors(&resolved.dependency_paths, &mut floors_by_cid);
    let regressed_b2 = doc_bundle(
        &"9".repeat(64),
        Some(&"8".repeat(64)),
        "ctr-health",
        &health_mh,
        &[&root_mh, &fam_v1_mh, &health_mh],
    );
    let floors = CitedPathFloors {
        floor_manifest_hashes: &[],
        floor_by_container_id: Some(&floors_by_cid),
        container_event_dependencies: None,
    };
    let err = resolve_document_event_paths(&regressed_b2, &verified_paths, &floors)
        .err()
        .expect("expected rollback refusal");
    assert!(err.to_string().contains("Rollback"));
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

    let history = [b2.clone(), b1.clone()];
    let ordered = collect_document_chain_genesis_first(&b3, &history).unwrap();
    let hashes: Vec<&str> = ordered
        .iter()
        .map(|b| b["manifestHash"].as_str().unwrap())
        .collect();
    assert_eq!(hashes, vec![m1.as_str(), m2.as_str(), m3.as_str()]);

    let dup_head = collect_document_chain_genesis_first(&b3, &[b3.clone(), b2.clone(), b1.clone()])
        .unwrap_err();
    assert!(dup_head.to_string().contains("repeats the current head"));

    let extra = doc_bundle(&"f".repeat(64), None, "ctr-root", &ctr, &[&ctr]);
    let unref = collect_document_chain_genesis_first(&b3, &[b2, b1, extra]).unwrap_err();
    assert!(unref.to_string().contains("unreferenced bundle"));

    let missing = collect_document_chain_genesis_first(&b3, &[]).unwrap_err();
    assert!(missing.to_string().contains("missing predecessor"));
}

#[test]
fn fallback_doc_auth_evidence_preserves_referenced_membership_and_floors() {
    let root_mh = "a".repeat(64);
    let root = container_entry(&root_mh, "ctr-root", 1, None, None, None);
    let doc = doc_bundle(&"1".repeat(64), None, "ctr-root", &root_mh, &[&root_mh]);
    let policies = json!({
        "membershipAt": "referenced",
        "policies": [],
    });
    let ev = build_doc_auth_evidence(
        &doc,
        &[],
        &json!({ "documentKeyTargetHash": "2".repeat(64) }),
        &[vec![root]],
        tearleads_core::canonical::StringMap::new(),
        Some(policies),
    )
    .unwrap();
    assert_eq!(ev.floor_manifest_hashes, vec![root_mh]);
    assert_eq!(
        ev.principal_policies
            .as_ref()
            .and_then(|p| p["membershipAt"].as_str()),
        Some("referenced")
    );
}
