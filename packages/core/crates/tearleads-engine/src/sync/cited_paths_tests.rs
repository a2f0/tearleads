#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use super::SyncError;
use super::cited_paths::{
    build_authorization_json_for_dependencies, pack_container_paths,
    reconstruct_cited_container_paths,
};
use super::document_sync_types::DocumentWriteAuthorizationEvidence;

fn path_entry(mh: &str, cid: &str, org: &str, parent_cid: Option<&str>) -> Value {
    json!({
        "manifestHash": mh,
        "state": {
            "containerId": cid,
            "organizationId": org,
            "parentContainerId": parent_cid,
            "parentManifestHash": Value::Null,
            "systemSlot": Value::Null,
            "directGrants": [],
        },
        "principals": [],
    })
}

#[test]
fn reconstruct_cited_paths_uses_cited_ancestor_head_when_current_parent_advanced() {
    let root = path_entry(&"a".repeat(64), "ctr-root", "org-1", None);
    let fam_v2 = path_entry(&"b".repeat(64), "ctr-family", "org-1", Some("ctr-root"));
    let fam_v3 = path_entry(&"c".repeat(64), "ctr-family", "org-1", Some("ctr-root"));
    let health = path_entry(&"d".repeat(64), "ctr-health", "org-1", Some("ctr-family"));

    let mut entries = BTreeMap::new();
    entries.insert(root["manifestHash"].as_str().unwrap(), &root);
    entries.insert(fam_v2["manifestHash"].as_str().unwrap(), &fam_v2);
    entries.insert(fam_v3["manifestHash"].as_str().unwrap(), &fam_v3);
    entries.insert(health["manifestHash"].as_str().unwrap(), &health);

    let deps = [
        root["manifestHash"].as_str().unwrap(),
        fam_v2["manifestHash"].as_str().unwrap(),
        health["manifestHash"].as_str().unwrap(),
    ];
    let paths = reconstruct_cited_container_paths(&deps, &entries).unwrap();
    let health_path = paths
        .iter()
        .find(|p| p.last().and_then(|e| e["manifestHash"].as_str()) == Some(&"d".repeat(64)))
        .expect("expected health path");
    let hashes: Vec<&str> = health_path
        .iter()
        .map(|e| e["manifestHash"].as_str().unwrap())
        .collect();
    assert_eq!(hashes, deps);
}

#[test]
fn reconstruct_cited_paths_refuses_duplicate_container_heads_and_missing_ancestors() {
    let root = path_entry(&"a".repeat(64), "ctr-root", "org-1", None);
    let fam_v2 = path_entry(&"b".repeat(64), "ctr-family", "org-1", Some("ctr-root"));
    let fam_v3 = path_entry(&"c".repeat(64), "ctr-family", "org-1", Some("ctr-root"));
    let cross_org = path_entry(&"e".repeat(64), "ctr-child", "org-2", Some("ctr-root"));

    let mut entries = BTreeMap::new();
    entries.insert(root["manifestHash"].as_str().unwrap(), &root);
    entries.insert(fam_v2["manifestHash"].as_str().unwrap(), &fam_v2);
    entries.insert(fam_v3["manifestHash"].as_str().unwrap(), &fam_v3);
    entries.insert(cross_org["manifestHash"].as_str().unwrap(), &cross_org);

    let dup_err = reconstruct_cited_container_paths(
        &[
            root["manifestHash"].as_str().unwrap(),
            fam_v2["manifestHash"].as_str().unwrap(),
            fam_v3["manifestHash"].as_str().unwrap(),
        ],
        &entries,
    )
    .unwrap_err();
    assert!(matches!(
        dup_err,
        SyncError::Keying(ref r)
            if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::DuplicateEntry))
    ));

    let missing_anc_err =
        reconstruct_cited_container_paths(&[fam_v2["manifestHash"].as_str().unwrap()], &entries)
            .unwrap_err();
    assert!(matches!(
        missing_anc_err,
        SyncError::Keying(ref r)
            if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency))
    ));

    let cross_org_err = reconstruct_cited_container_paths(
        &[
            root["manifestHash"].as_str().unwrap(),
            cross_org["manifestHash"].as_str().unwrap(),
        ],
        &entries,
    )
    .unwrap_err();
    assert!(matches!(
        cross_org_err,
        SyncError::Keying(ref r)
            if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::ObjectMismatch))
    ));
}

#[test]
fn authorization_json_for_dependencies_scopes_paths_to_cited_heads_and_ignores_doc_hash() {
    let root = path_entry(&"a".repeat(64), "ctr-root", "org-1", None);
    let fam_v2 = path_entry(&"b".repeat(64), "ctr-family", "org-1", Some("ctr-root"));
    let fam_v3 = path_entry(&"c".repeat(64), "ctr-family", "org-1", Some("ctr-root"));
    let health = path_entry(&"d".repeat(64), "ctr-health", "org-1", Some("ctr-family"));
    let doc_mh = "9".repeat(64);

    let (mut containers, chains, auth_paths) =
        pack_container_paths(&[vec![root.clone(), fam_v3.clone(), health.clone()]]);
    // Pool holds historical fam_v2 alongside current chain [root, fam_v3, health].
    containers.push(fam_v2.clone());
    let doc_auth = DocumentWriteAuthorizationEvidence {
        document_manifest: json!({
            "manifestHash": doc_mh,
            "state": {
                "documentId": "doc-1",
                "organizationId": "org-1",
                "epoch": 1,
                "linkedContainerIds": ["ctr-health"],
            }
        }),
        document_kek_targets: json!({
            "documentId": "doc-1",
            "linkSetManifestHash": doc_mh,
            "documentKeyTargetHash": "8".repeat(64),
            "targets": [],
        }),
        containers,
        chains,
        authorizing_container_paths: auth_paths,
        principal_policies: None,
        historical: false,
    };

    // Historical write header / attachment.bind citing fam_v2 (+ doc_mh for bind).
    let scoped = build_authorization_json_for_dependencies(
        &doc_auth,
        &[
            &"a".repeat(64),
            &"b".repeat(64),
            &"d".repeat(64),
            doc_mh.as_str(),
        ],
        Some(doc_mh.as_str()),
    )
    .unwrap();
    let scoped_hashes: Vec<&str> = scoped["containers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["manifestHash"].as_str().unwrap())
        .collect();
    assert_eq!(
        scoped_hashes,
        vec![&"a".repeat(64), &"b".repeat(64), &"d".repeat(64)]
    );
    assert!(!scoped_hashes.contains(&"c".repeat(64).as_str()));

    // Unknown hash falls back to current authorization JSON (which omits the unknown hash).
    let fallback =
        build_authorization_json_for_dependencies(&doc_auth, &[&"f".repeat(64)], None).unwrap();
    assert_eq!(fallback, doc_auth.to_authorization_json());
}
