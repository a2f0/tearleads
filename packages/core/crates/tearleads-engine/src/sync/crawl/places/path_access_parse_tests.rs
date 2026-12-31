#![allow(clippy::unwrap_used)]

use serde_json::json;
use tearleads_core::canonical::StringMap;

use super::{
    VerifiedContainerPathSlice, build_current_group_path_evidence, verified_projection_access_paths,
};
use crate::sync::SyncError;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::trust::served_organization::ServedProjectionRef;

fn policy(
    group_id: &str,
    version: u64,
    state_hash: &str,
    members: &[&str],
) -> GroupPrincipalPolicyRef {
    GroupPrincipalPolicyRef {
        principal_id: group_id.to_owned(),
        version,
        key_epoch: 1,
        key_fingerprint: "fp-1".to_owned(),
        state_hash: state_hash.to_owned(),
        encapsulation_public_key_b64: String::new(),
        member_user_ids: members.iter().map(|&m| m.to_owned()).collect(),
        member_identities: StringMap::new(),
        historical_heads: Vec::new(),
    }
}

#[test]
fn detects_unloaded_or_stale_group_policies_and_builds_path_evidence() {
    let bundle = json!({
        "manifestHash": "mh-1",
        "state": {
            "containerId": "ctr-1",
            "organizationId": "org-1",
            "directGrants": [{ "subjectType": "group", "subjectId": "grp-1", "accessLevel": "write" }],
            "referencedPrincipalHeads": [{
                "principalType": "group",
                "principalId": "grp-1",
                "version": 2,
                "stateHash": "sh-2"
            }]
        }
    });
    let slice = VerifiedContainerPathSlice::from_verified(std::slice::from_ref(&bundle));
    assert!(slice.all_bundles_have_manifest_hash());
    assert_eq!(slice.container_ids(), vec![Some("ctr-1".to_owned())]);
    assert!(slice.has_unloaded_granted_group(&StringMap::new()));

    let mut stale = StringMap::new();
    let _ = stale.insert("grp-1".to_owned(), policy("grp-1", 1, "sh-1", &["alice"]));
    assert!(slice.has_unloaded_granted_group(&stale));

    let mut current = StringMap::new();
    let _ = current.insert("grp-1".to_owned(), policy("grp-1", 2, "sh-2", &["alice"]));
    assert!(!slice.has_unloaded_granted_group(&current));

    let evidence = build_current_group_path_evidence(
        slice.as_slice(),
        "alice",
        Some("org-1"),
        current.values(),
    )
    .unwrap();
    assert_eq!(evidence.len(), 1);
    assert_eq!(evidence[0]["principals"], json!([["group", "grp-1", true]]));

    let mismatch = build_current_group_path_evidence(
        slice.as_slice(),
        "alice",
        Some("org-2"),
        current.values(),
    )
    .unwrap_err();
    assert!(matches!(mismatch, SyncError::Keying(_)));
}

#[test]
fn filters_projection_access_paths_by_signature_set() {
    let bundle = json!({ "manifestHash": "mh-1", "state": { "containerId": "ctr-1" } });
    let doc_proj = json!({
        "documentManifest": {},
        "authorizingContainerPaths": [{ "path": [bundle.clone()] }]
    });
    let ctr_proj = json!({ "path": [bundle] });
    assert_eq!(
        verified_projection_access_paths(ServedProjectionRef::from_wire(&doc_proj), None).len(),
        1
    );
    assert_eq!(
        verified_projection_access_paths(ServedProjectionRef::from_wire(&ctr_proj), None).len(),
        1
    );
    let empty_sigs = Signatures::of_no_folder();
    assert_eq!(
        verified_projection_access_paths(
            ServedProjectionRef::from_wire(&doc_proj),
            Some(&empty_sigs)
        )
        .len(),
        0
    );
    assert_eq!(
        verified_projection_access_paths(
            ServedProjectionRef::from_wire(&ctr_proj),
            Some(&empty_sigs)
        )
        .len(),
        0
    );
}
