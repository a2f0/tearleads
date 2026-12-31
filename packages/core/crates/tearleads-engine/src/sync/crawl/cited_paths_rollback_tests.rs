#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::crawl::cited_paths::build_authorization_json_for_dependencies;
use crate::sync::documents::document_pull::document_authorization_key;
use crate::sync::documents::document_sync_types::{
    DocumentSyncUpdateWire, DocumentWriteAuthorizationEvidence,
};
use crate::sync::keys::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::runner::executor_authz::build_document_write_authorizations_for_updates;

fn build_authz_for_updates(
    doc_proj: &Value,
    updates: &[DocumentSyncUpdateWire],
) -> Result<StringMap<DocumentWriteAuthorizationEvidence>, SyncError> {
    build_document_write_authorizations_for_updates(
        crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(doc_proj),
        crate::sync::runner::parse::HistoricalContentKeyBundlesRef::from_slice(&[]),
        updates,
        &StringMap::new(),
    )
}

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

fn health_target(health_mh: &str) -> (Value, String) {
    let target_obj = json!({
        "containerId": "ctr-health",
        "containerManifestHash": health_mh,
        "containerKeyEpochId": "ep-health-1",
        "containerKeyEpoch": 1,
    });
    let target_hash = compute_document_content_key_target_hash(&json!([target_obj])).unwrap();
    (target_obj, target_hash)
}

fn assert_keying_code(err: &SyncError, expected: KeyingVerificationCode) {
    assert!(
        matches!(
            err,
            SyncError::Keying(r)
                if matches!(r.kind, KeyingRefusalKind::Verification(code) if code == expected)
        ),
        "expected {expected:?} refusal, got {err:?}"
    );
}

fn make_family_bundle(mh: &str, epoch: u64, prev_mh: Option<&str>, root_mh: &str) -> Value {
    let mut deps = vec![root_mh];
    if let Some(p) = prev_mh {
        deps.push(p);
    }
    ctr_bundle(
        mh,
        "ctr-family",
        epoch,
        prev_mh,
        Some("ctr-root"),
        Some(root_mh),
        &deps,
    )
}

fn make_health_bundle(mh: &str, root_mh: &str, fam_mh: &str) -> Value {
    ctr_bundle(
        mh,
        "ctr-health",
        1,
        None,
        Some("ctr-family"),
        Some(fam_mh),
        &[root_mh, fam_mh],
    )
}

#[test]
fn header_citing_pre_revocation_ancestor_head_is_refused_as_rollback() {
    let root_mh = "1".repeat(64);
    let fam_v1_mh = "2".repeat(64);
    let fam_v2_mh = "3".repeat(64);
    let health_mh = "4".repeat(64);
    let doc_mh = "5".repeat(64);
    let (target_obj, target_hash) = health_target(&health_mh);

    let root_b = ctr_bundle(&root_mh, "ctr-root", 1, None, None, None, &[]);
    let fam_v1_b = make_family_bundle(&fam_v1_mh, 1, None, &root_mh);
    let fam_v2_b = make_family_bundle(&fam_v2_mh, 2, Some(&fam_v1_mh), &root_mh);
    let health_b = make_health_bundle(&health_mh, &root_mh, &fam_v2_mh);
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

    let map = build_authz_for_updates(&doc_proj, &[forged]).unwrap();
    let mut evidence = map
        .get(&document_authorization_key(&doc_mh, &target_hash))
        .unwrap()
        .clone();
    let floor_err = build_authorization_json_for_dependencies(
        &evidence,
        &[root_mh.as_str(), fam_v1_mh.as_str(), health_mh.as_str()],
        None,
    )
    .unwrap_err();
    assert_keying_code(&floor_err, KeyingVerificationCode::Rollback);

    // Even with floor_manifest_hashes cleared, assert_cited_ancestors_do_not_regress
    // still refuses fam_v1 because Health pins/cites post-revocation fam_v2.
    evidence.floor_manifest_hashes.clear();
    let anc_err = build_authorization_json_for_dependencies(
        &evidence,
        &[root_mh.as_str(), fam_v1_mh.as_str(), health_mh.as_str()],
        None,
    )
    .unwrap_err();
    assert_keying_code(&anc_err, KeyingVerificationCode::Rollback);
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
    let err = build_authz_for_updates(&doc_proj, &[first, second_tampered]).unwrap_err();
    assert!(
        err.to_string()
            .contains("authorizationTargets hash disagrees with writeHeader targetHash"),
        "expected tampered target refusal on second duplicate-key update, got {err}"
    );
}

#[test]
fn header_citing_unverified_stray_history_bundle_is_refused_as_missing_dependency() {
    let root_mh = "1".repeat(64);
    let fam_v2_mh = "2".repeat(64);
    let fam_forged_doc_hist_mh = "9".repeat(64);
    let fam_forged_kek_hist_mh = "8".repeat(64);
    let health_mh = "4".repeat(64);
    let doc_mh = "5".repeat(64);
    let (target_obj, target_hash) = health_target(&health_mh);

    let root_b = ctr_bundle(&root_mh, "ctr-root", 1, None, None, None, &[]);
    let fam_v2_b = make_family_bundle(&fam_v2_mh, 2, None, &root_mh);
    // Forged unsigned container bundles smuggled into documentContainerManifestHistory
    // and containerKeks[].containerManifestHistory, each pointing previousManifestHash
    // at real floor fam_v2 so they would pass descent if admitted without reachability.
    let fam_forged_doc_b =
        make_family_bundle(&fam_forged_doc_hist_mh, 3, Some(&fam_v2_mh), &root_mh);
    let fam_forged_kek_b =
        make_family_bundle(&fam_forged_kek_hist_mh, 3, Some(&fam_v2_mh), &root_mh);
    let health_b = make_health_bundle(&health_mh, &root_mh, &fam_v2_mh);
    let mut doc_proj = single_path_doc_projection(
        &doc_mh,
        &[&root_mh, &fam_v2_mh, &health_mh],
        "ctr-health",
        &target_hash,
        &target_obj,
        &[root_b, fam_v2_b, health_b],
        vec![vec![], vec![fam_forged_kek_b], vec![]],
    );
    doc_proj["documentContainerManifestHistory"] = json!([fam_forged_doc_b]);

    let forged_update = make_sync_update(
        "u-forged-stray",
        &doc_mh,
        &target_hash,
        &[&root_mh, &fam_forged_doc_hist_mh, &health_mh],
        None,
    );
    let map = build_authz_for_updates(&doc_proj, &[forged_update]).unwrap();
    let evidence = map
        .get(&document_authorization_key(&doc_mh, &target_hash))
        .unwrap();
    for stray_mh in [&fam_forged_doc_hist_mh, &fam_forged_kek_hist_mh] {
        let err = build_authorization_json_for_dependencies(
            evidence,
            &[root_mh.as_str(), stray_mh.as_str(), health_mh.as_str()],
            None,
        )
        .unwrap_err();
        assert_keying_code(&err, KeyingVerificationCode::MissingDependency);
    }
}
