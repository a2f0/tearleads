#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::pqc::ml_dsa87_keygen;

use crate::sync::SyncError;
use crate::sync::deletions::purge_parse::{
    parse_purge_selection_continuation, parse_verified_deletion_proof,
};
use crate::sync::deletions::purge_wire::{
    CanonicalContainerHead, ParsedPurgeProof, parse_manifest_identity,
};
use crate::sync::ids::{DocumentId, OrganizationId};
use crate::sync::tests::sync_projections_verify_tests::build_signed_root_container_bundle;

fn valid_root_container_bundle() -> Value {
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x11_u8; 32]).unwrap();
    let grants = json!([{
        "subjectType": "user",
        "subjectId": "alice",
        "accessLevel": "admin"
    }]);
    build_signed_root_container_bundle("folder-1", "org-1", &grants, "alice", &pub_k, &priv_k)
}

#[test]
fn parse_manifest_identity_extracts_typed_fields_and_rejects_missing_epoch() {
    let valid = json!({
        "manifestHash": "a".repeat(64),
        "state": { "containerId": "folder-1", "organizationId": "org-1", "epoch": 3 }
    });
    let ident = parse_manifest_identity(&valid, "containerId").unwrap();
    assert_eq!(ident.object_id, "folder-1");
    assert_eq!(ident.organization_id, OrganizationId::new("org-1"));
    assert_eq!(ident.manifest_hash.as_str(), "a".repeat(64));
    assert_eq!(ident.epoch, 3);

    let missing_epoch = json!({
        "manifestHash": "a".repeat(64),
        "state": { "containerId": "folder-1", "organizationId": "org-1" }
    });
    assert!(matches!(
        parse_manifest_identity(&missing_epoch, "containerId"),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn canonical_container_head_accepts_valid_bundle_and_rejects_forged_manifest_hash() {
    let mut bundle = valid_root_container_bundle();
    let head = CanonicalContainerHead::from_wire_bundle(&bundle).unwrap();
    assert_eq!(head.container_id().as_str(), "folder-1");
    assert_eq!(head.organization_id(), OrganizationId::new("org-1"));

    bundle["manifestHash"] = json!("0".repeat(64));
    let err = CanonicalContainerHead::from_wire_bundle(&bundle).unwrap_err();
    assert!(
        matches!(
            err,
            SyncError::Keying(ref k) if k.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
        ),
        "expected Keying(HashMismatch), got {err:?}"
    );
}

#[test]
fn parse_purge_selection_continuation_validates_target_and_non_empty_ids() {
    let raw = json!({
        "rootId": "trash",
        "keepRoot": true,
        "parentId": "root",
        "trashId": null,
        "scope": ["trash", "child"],
        "documents": ["doc-1"],
        "folders": ["child"],
        "unlinkCount": 2
    })
    .to_string();
    let parsed = parse_purge_selection_continuation(&raw, "trash", true).unwrap();
    assert_eq!(parsed.parent_id.as_deref(), Some("root"));
    assert_eq!(parsed.trash_id, None);
    assert_eq!(parsed.documents, vec!["doc-1"]);
    assert_eq!(parsed.folders, vec!["child"]);
    assert_eq!(parsed.unlink_count, 2);
    assert!(parsed.scope.contains("child"));

    assert!(parse_purge_selection_continuation(&raw, "other", true).is_err());
    assert!(parse_purge_selection_continuation(&raw, "trash", false).is_err());

    let empty_doc = json!({
        "rootId": "trash",
        "keepRoot": true,
        "parentId": null,
        "trashId": null,
        "scope": ["trash"],
        "documents": [""],
        "folders": [],
        "unlinkCount": 0
    })
    .to_string();
    assert!(parse_purge_selection_continuation(&empty_doc, "trash", true).is_err());
}

#[test]
fn parse_verified_deletion_proof_reads_signer_and_rejects_bad_path_hash() {
    let mut bundle = valid_root_container_bundle();
    let ok = json!({
        "deletion": { "event": { "event": { "signerUserId": "alice" } } },
        "path": [&bundle]
    });
    let parsed = parse_verified_deletion_proof(&ok).unwrap();
    assert_eq!(parsed.signer_user_id.as_deref(), Some("alice"));
    assert_eq!(parsed.path.len(), 1);
    assert_eq!(parsed.path[0].container_id().as_str(), "folder-1");

    bundle["manifestHash"] = json!("f".repeat(64));
    let bad = json!({
        "deletion": { "event": { "event": { "signerUserId": "alice" } } },
        "path": [bundle]
    });
    let err = parse_verified_deletion_proof(&bad).unwrap_err();
    assert!(
        matches!(
            err,
            SyncError::Keying(ref k) if k.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
        ),
        "expected Keying(HashMismatch), got {err:?}"
    );
}

#[test]
fn parsed_purge_proof_rejects_wrong_document_org_or_hash() {
    let valid_hash = "b".repeat(64);
    let proof = json!({
        "documentId": "doc-1",
        "purgeEvent": { "event": {}, "body": {} },
        "documentManifest": {
            "manifestHash": valid_hash,
            "state": { "documentId": "doc-1", "organizationId": "org-1", "epoch": 2 }
        },
        "reclaimedBlobStorageKeys": ["blob-a"]
    });
    let parsed = ParsedPurgeProof::parse_for_commit(
        &proof,
        DocumentId::new("doc-1"),
        OrganizationId::new("org-1"),
    )
    .unwrap();
    assert_eq!(parsed.doc_epoch, 2);
    assert_eq!(parsed.reclaimed_blob_storage_keys, vec!["blob-a"]);

    assert!(
        ParsedPurgeProof::parse_for_commit(
            &proof,
            DocumentId::new("doc-2"),
            OrganizationId::new("org-1"),
        )
        .is_err()
    );
    assert!(
        ParsedPurgeProof::parse_for_commit(
            &proof,
            DocumentId::new("doc-1"),
            OrganizationId::new("org-2"),
        )
        .is_err()
    );

    let mut bad_hash = proof;
    bad_hash["documentManifest"]["manifestHash"] = json!("not-a-sha256-hex");
    assert!(
        ParsedPurgeProof::parse_for_commit(
            &bad_hash,
            DocumentId::new("doc-1"),
            OrganizationId::new("org-1"),
        )
        .is_err()
    );
}
