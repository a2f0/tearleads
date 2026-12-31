#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::crawl::cited_paths::{
    CitedContainerEntriesRef, CitedPathFloors, build_authorization_json_for_dependencies,
    index_all_verified_projection_manifests, index_verified_projection_manifests,
    pack_container_paths, reconstruct_cited_container_paths,
};
use crate::sync::documents::document_sync_types::DocumentWriteAuthorizationEvidence;
use crate::sync::held_placements::VerifiedDocumentHeadRef;

fn path_entry(
    mh: &str,
    cid: &str,
    org: &str,
    epoch: u64,
    prev_mh: Option<&str>,
    parent_cid: Option<&str>,
    parent_mh: Option<&str>,
) -> Value {
    json!({
        "manifestHash": mh,
        "state": {
            "containerId": cid,
            "organizationId": org,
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

struct FamilyHealthFixture {
    root_mh: String,
    fam_v2_mh: String,
    fam_v3_mh: String,
    health_mh: String,
    root: Value,
    fam_v2: Value,
    fam_v3: Value,
    health: Value,
}

fn family_health_fixture() -> FamilyHealthFixture {
    let root_mh = "a".repeat(64);
    let fam_v2_mh = "b".repeat(64);
    let fam_v3_mh = "c".repeat(64);
    let health_mh = "d".repeat(64);
    let root = path_entry(&root_mh, "ctr-root", "org-1", 1, None, None, None);
    let fam_v2 = path_entry(
        &fam_v2_mh,
        "ctr-family",
        "org-1",
        2,
        None,
        Some("ctr-root"),
        Some(&root_mh),
    );
    let fam_v3 = path_entry(
        &fam_v3_mh,
        "ctr-family",
        "org-1",
        3,
        Some(&fam_v2_mh),
        Some("ctr-root"),
        Some(&root_mh),
    );
    let health = path_entry(
        &health_mh,
        "ctr-health",
        "org-1",
        1,
        None,
        Some("ctr-family"),
        Some(&fam_v2_mh),
    );
    FamilyHealthFixture {
        root_mh,
        fam_v2_mh,
        fam_v3_mh,
        health_mh,
        root,
        fam_v2,
        fam_v3,
        health,
    }
}

#[test]
fn reconstruct_cited_paths_uses_cited_ancestor_head_when_current_parent_advanced() {
    let fx = family_health_fixture();
    let entries = tearleads_core::canonical::StringMap::from_pairs([
        (fx.root_mh.clone(), &fx.root),
        (fx.fam_v2_mh.clone(), &fx.fam_v2),
        (fx.fam_v3_mh.clone(), &fx.fam_v3),
        (fx.health_mh.clone(), &fx.health),
    ]);
    let floor_hashes = vec![
        fx.root_mh.clone(),
        fx.fam_v2_mh.clone(),
        fx.health_mh.clone(),
    ];
    let floors = CitedPathFloors {
        floor_manifest_hashes: &floor_hashes,
        floor_by_container_id: None,
        container_event_dependencies: None,
    };

    for expected in [
        [
            fx.root_mh.as_str(),
            fx.fam_v2_mh.as_str(),
            fx.health_mh.as_str(),
        ],
        [
            fx.root_mh.as_str(),
            fx.fam_v3_mh.as_str(),
            fx.health_mh.as_str(),
        ],
    ] {
        let paths = reconstruct_cited_container_paths(
            &expected,
            CitedContainerEntriesRef::from_verified(&entries),
            &floors,
        )
        .unwrap();
        let health_path = paths
            .iter()
            .find(|p| {
                p.last().and_then(|e| e["manifestHash"].as_str()) == Some(fx.health_mh.as_str())
            })
            .expect("expected health path");
        let hashes: Vec<&str> = health_path
            .iter()
            .map(|e| e["manifestHash"].as_str().unwrap())
            .collect();
        assert_eq!(hashes, expected);
    }
}

#[test]
fn reconstruct_cited_paths_refuses_duplicate_heads_missing_ancestors_and_cross_org() {
    let fx = family_health_fixture();
    let cross_mh = "e".repeat(64);
    let cross_org = path_entry(
        &cross_mh,
        "ctr-child",
        "org-2",
        1,
        None,
        Some("ctr-root"),
        Some(&fx.root_mh),
    );
    let entries = tearleads_core::canonical::StringMap::from_pairs([
        (fx.root_mh.clone(), &fx.root),
        (fx.fam_v2_mh.clone(), &fx.fam_v2),
        (fx.fam_v3_mh.clone(), &fx.fam_v3),
        (cross_mh.clone(), &cross_org),
    ]);
    let empty_floors = CitedPathFloors::default();

    let entries_ref = CitedContainerEntriesRef::from_verified(&entries);
    let dup_err = reconstruct_cited_container_paths(
        &[
            fx.root_mh.as_str(),
            fx.fam_v2_mh.as_str(),
            fx.fam_v3_mh.as_str(),
        ],
        entries_ref,
        &empty_floors,
    )
    .unwrap_err();
    assert!(matches!(
        dup_err,
        SyncError::Keying(ref r)
            if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::DuplicateEntry))
    ));

    let missing_anc_err =
        reconstruct_cited_container_paths(&[fx.fam_v2_mh.as_str()], entries_ref, &empty_floors)
            .unwrap_err();
    assert!(matches!(
        missing_anc_err,
        SyncError::Keying(ref r)
            if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency))
    ));

    let cross_org_err = reconstruct_cited_container_paths(
        &[fx.root_mh.as_str(), cross_mh.as_str()],
        entries_ref,
        &empty_floors,
    )
    .unwrap_err();
    assert!(matches!(
        cross_org_err,
        SyncError::Keying(ref r)
            if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::ObjectMismatch))
    ));
}

#[test]
fn authorization_json_for_dependencies_scopes_paths_and_refuses_unknown_hash() {
    let fx = family_health_fixture();
    let doc_mh = "9".repeat(64);

    let (mut containers, chains, auth_paths) =
        pack_container_paths(&[vec![fx.root, fx.fam_v3, fx.health]]);
    containers.push(fx.fam_v2);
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
        floor_manifest_hashes: vec![
            fx.root_mh.clone(),
            fx.fam_v2_mh.clone(),
            fx.health_mh.clone(),
        ],
        container_event_dependencies: StringMap::new(),
    };

    let scoped = build_authorization_json_for_dependencies(
        &doc_auth,
        &[
            fx.root_mh.as_str(),
            fx.fam_v2_mh.as_str(),
            fx.health_mh.as_str(),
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
        vec![
            fx.root_mh.as_str(),
            fx.fam_v2_mh.as_str(),
            fx.health_mh.as_str()
        ]
    );
    assert!(!scoped_hashes.contains(&fx.fam_v3_mh.as_str()));

    let missing_err =
        build_authorization_json_for_dependencies(&doc_auth, &[&"f".repeat(64)], None).unwrap_err();
    assert!(matches!(
        missing_err,
        SyncError::Keying(ref r)
            if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency))
    ));
}

#[test]
fn the_index_for_key_bundles_adds_public_paths_and_what_events_cite() {
    let state = |hash: &str, previous: Option<&str>, cited: &[&str]| {
        json!({
            "manifestHash": hash,
            "event": {
                "event": { "previousManifestHash": previous, "dependencyManifestHashes": cited },
            },
        })
    };
    let projection = json!({
        "documentManifest": {
            "manifestHash": "doc-2",
            "state": { "previousManifestHash": "doc-1" },
            "event": { "event": { "dependencyManifestHashes": ["open"] } },
        },
        "documentManifestHistory": [{
            "manifestHash": "doc-1",
            "state": { "previousManifestHash": null },
            "event": { "event": { "dependencyManifestHashes": ["historical"] } },
        }],
        "authorizingContainerPaths": [{ "path": [state("open", None, &["cited"])] }],
        "linkedContainerPublicPaths": [{ "path": [state("public", Some("earlier"), &[])] }],
        "documentContainerManifestHistory": [
            state("cited", None, &[]),
            state("earlier", None, &[]),
            state("historical", None, &[]),
            state("stray", None, &[]),
        ],
    });
    let hashes = |index: StringMap<&Value>| {
        let mut hashes: Vec<String> = index.iter().map(|(hash, _)| hash.clone()).collect();
        hashes.sort();
        hashes
    };
    let head = VerifiedDocumentHeadRef::from_verified(&projection);
    let (_, all) = index_all_verified_projection_manifests(head);
    assert_eq!(
        hashes(all),
        ["cited", "earlier", "historical", "open", "public"]
    );
    let (_, opened) = index_verified_projection_manifests(head);
    assert_eq!(hashes(opened), ["open"]);
}
