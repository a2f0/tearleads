#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use super::SyncError;
use super::cited_paths::build_authorization_json_for_dependencies;
use super::crypto_dek_wrap::compute_document_content_key_target_hash;
use super::document_sync_types::DocumentSyncUpdateWire;
use super::executor_authz::build_document_write_authorizations_for_updates;

fn ctr_bundle(
    mh: &str,
    cid: &str,
    epoch: u64,
    prev_mh: Option<&str>,
    parent_cid: Option<&str>,
    parent_mh: Option<&str>,
    deps: &[&str],
) -> Value {
    json!({
        "manifestHash": mh,
        "event": { "event": { "dependencyManifestHashes": deps } },
        "state": {
            "containerId": cid,
            "organizationId": "org-1",
            "epoch": epoch,
            "previousManifestHash": prev_mh,
            "parentContainerId": parent_cid,
            "parentManifestHash": parent_mh,
            "referencedPrincipalHeads": [],
        },
    })
}

fn make_sync_update(
    id: &str,
    doc_mh: &str,
    target_hash: &str,
    deps: &[&str],
    authorization_targets: Option<Vec<Value>>,
) -> DocumentSyncUpdateWire {
    DocumentSyncUpdateWire {
        id: id.to_owned(),
        document_id: "doc-1".to_owned(),
        access_epoch: 1,
        author_fingerprint: "a".repeat(64),
        created_at: "2026-04-07T00:00:00.000Z".to_owned(),
        dependency_version_vector: String::new(),
        partial_start_version_vector: String::new(),
        partial_end_version_vector: String::new(),
        plaintext_hash: "b".repeat(64),
        encrypted_data: "{}".to_owned(),
        write_header: json!({
            "version": 1,
            "accessManifestHash": doc_mh,
            "targetHash": target_hash,
            "dependencyManifestHashes": deps,
        }),
        authorization_targets,
    }
}

fn single_path_doc_projection(
    doc_mh: &str,
    doc_deps: &[&str],
    linked_cid: &str,
    target_hash: &str,
    target_obj: &Value,
    path_bundles: &[Value],
    kek_histories: Vec<Vec<Value>>,
) -> Value {
    let container_keks: Vec<Value> = kek_histories
        .into_iter()
        .map(|hist| json!({ "containerManifestHistory": hist }))
        .collect();
    let target_mh = target_obj["containerManifestHash"].as_str().unwrap();
    let target_ep = target_obj["containerKeyEpochId"].as_str().unwrap();
    json!({
        "documentId": "doc-1",
        "documentManifest": {
            "manifestHash": doc_mh,
            "event": {
                "event": {
                    "previousManifestHash": Value::Null,
                    "dependencyManifestHashes": doc_deps,
                },
            },
            "state": {
                "documentId": "doc-1",
                "organizationId": "org-1",
                "epoch": 1,
                "previousManifestHash": Value::Null,
                "linkedContainerIds": [linked_cid],
            },
        },
        "documentManifestHistory": [],
        "documentKekTargets": {
            "documentId": "doc-1",
            "linkSetManifestHash": doc_mh,
            "documentKeyTargetHash": target_hash,
            "linkedContainerManifestHashes": [target_mh],
            "linkedContainerKeyEpochIds": [target_ep],
            "targets": [target_obj],
        },
        "contentKeyBundle": { "contentKeyEpoch": 1, "targets": [target_obj] },
        "authorizingContainerPaths": [{
            "path": path_bundles,
            "containerKeks": container_keks,
        }],
    })
}

#[test]
fn header_citing_pre_revocation_ancestor_head_is_refused_as_rollback() {
    let root_mh = "1".repeat(64);
    let fam_v1_mh = "2".repeat(64);
    let fam_v2_mh = "3".repeat(64);
    let health_mh = "4".repeat(64);
    let doc_mh = "5".repeat(64);
    let target_obj = json!({
        "containerId": "ctr-health",
        "containerManifestHash": health_mh,
        "containerKeyEpochId": "ep-health-1",
        "containerKeyEpoch": 1,
    });
    let target_hash = compute_document_content_key_target_hash(&json!([target_obj])).unwrap();

    let root_b = ctr_bundle(&root_mh, "ctr-root", 1, None, None, None, &[]);
    let fam_v1_b = ctr_bundle(
        &fam_v1_mh,
        "ctr-family",
        1,
        None,
        Some("ctr-root"),
        Some(&root_mh),
        &[&root_mh],
    );
    let fam_v2_b = ctr_bundle(
        &fam_v2_mh,
        "ctr-family",
        2,
        Some(&fam_v1_mh),
        Some("ctr-root"),
        Some(&root_mh),
        &[&root_mh, &fam_v1_mh],
    );
    let health_b = ctr_bundle(
        &health_mh,
        "ctr-health",
        1,
        None,
        Some("ctr-family"),
        Some(&fam_v2_mh),
        &[&root_mh, &fam_v2_mh],
    );
    let doc_proj = single_path_doc_projection(
        &doc_mh,
        &[&root_mh, &fam_v2_mh, &health_mh],
        "ctr-health",
        &target_hash,
        &target_obj,
        &[root_b, fam_v2_b, health_b],
        vec![vec![], vec![fam_v1_b], vec![]],
    );
    let forged = make_sync_update(
        "u-rollback",
        &doc_mh,
        &target_hash,
        &[&root_mh, &fam_v1_mh, &health_mh],
        None,
    );

    let map = build_document_write_authorizations_for_updates(
        &doc_proj,
        &[],
        &[forged],
        &BTreeMap::new(),
    )
    .unwrap();
    let mut evidence = map[&(doc_mh, target_hash)].clone();
    let floor_err = build_authorization_json_for_dependencies(
        &evidence,
        &[root_mh.as_str(), fam_v1_mh.as_str(), health_mh.as_str()],
        None,
    )
    .unwrap_err();
    assert!(
        matches!(
            floor_err,
            SyncError::Keying(ref r)
                if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback))
        ),
        "expected Rollback refusal from lineage floors, got {floor_err:?}"
    );

    // Even with floor_manifest_hashes cleared, assert_cited_ancestors_do_not_regress
    // still refuses fam_v1 because Health pins/cites post-revocation fam_v2.
    evidence.floor_manifest_hashes.clear();
    let anc_err = build_authorization_json_for_dependencies(
        &evidence,
        &[root_mh.as_str(), fam_v1_mh.as_str(), health_mh.as_str()],
        None,
    )
    .unwrap_err();
    assert!(
        matches!(
            anc_err,
            SyncError::Keying(ref r)
                if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback))
        ),
        "expected Rollback refusal from child ancestor non-regression, got {anc_err:?}"
    );
}

#[test]
fn second_update_sharing_key_with_tampered_targets_is_refused() {
    let root_mh = "1".repeat(64);
    let doc_mh = "5".repeat(64);
    let good_target = json!({
        "containerId": "ctr-root",
        "containerManifestHash": root_mh,
        "containerKeyEpochId": "ep-root-1",
        "containerKeyEpoch": 1,
    });
    let tampered_target = json!({
        "containerId": "ctr-root",
        "containerManifestHash": "f".repeat(64),
        "containerKeyEpochId": "ep-root-1",
        "containerKeyEpoch": 1,
    });
    let expected_target_hash =
        compute_document_content_key_target_hash(&json!([good_target])).unwrap();

    let root_b = ctr_bundle(&root_mh, "ctr-root", 1, None, None, None, &[]);
    let doc_proj = single_path_doc_projection(
        &doc_mh,
        &[&root_mh],
        "ctr-root",
        &expected_target_hash,
        &good_target,
        &[root_b],
        vec![vec![]],
    );

    // Two updates share the already-present (doc_mh, expected_target_hash) key;
    // the second carries tampered authorizationTargets.
    let first = make_sync_update(
        "u-1",
        &doc_mh,
        &expected_target_hash,
        &[&root_mh],
        Some(vec![good_target]),
    );
    let second_tampered = make_sync_update(
        "u-2-tampered",
        &doc_mh,
        &expected_target_hash,
        &[&root_mh],
        Some(vec![tampered_target]),
    );
    let err = build_document_write_authorizations_for_updates(
        &doc_proj,
        &[],
        &[first, second_tampered],
        &BTreeMap::new(),
    )
    .unwrap_err();
    assert!(
        err.to_string()
            .contains("authorizationTargets hash disagrees with writeHeader targetHash"),
        "expected tampered target refusal on second duplicate-key update, got {err}"
    );
}
