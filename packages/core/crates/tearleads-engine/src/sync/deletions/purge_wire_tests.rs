#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::SyncError;
use crate::sync::deletions::purge_parse::{
    VerifiedCurrentFolder, parse_purge_selection_continuation, parse_verified_deletion_proof,
};
use crate::sync::deletions::purge_standing::compare_with_verified;
use crate::sync::deletions::purge_wire::{
    CanonicalContainerHead, ParsedPurgeProof, PurgeStandingInput, parse_manifest_identity,
};
use crate::sync::ids::{ContainerId, DocumentId, OrganizationId};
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

    let wrong_doc = ParsedPurgeProof::parse_for_commit(
        &proof,
        DocumentId::new("doc-2"),
        OrganizationId::new("org-1"),
    )
    .unwrap_err();
    assert!(
        matches!(wrong_doc, SyncError::Protocol(ref msg) if msg.contains("wrong document")),
        "got {wrong_doc:?}"
    );

    let wrong_org = ParsedPurgeProof::parse_for_commit(
        &proof,
        DocumentId::new("doc-1"),
        OrganizationId::new("org-2"),
    )
    .unwrap_err();
    assert!(
        matches!(wrong_org, SyncError::Protocol(ref msg) if msg.contains("another organization")),
        "got {wrong_org:?}"
    );

    let mut bad_hash = proof;
    bad_hash["documentManifest"]["manifestHash"] = json!("not-a-sha256-hex");
    let bad_hash_err = ParsedPurgeProof::parse_for_commit(
        &bad_hash,
        DocumentId::new("doc-1"),
        OrganizationId::new("org-1"),
    )
    .unwrap_err();
    assert!(
        matches!(bad_hash_err, SyncError::Protocol(ref msg) if msg.contains("manifestHash")),
        "got {bad_hash_err:?}"
    );
}

#[test]
fn verified_current_folder_truncates_heads_at_target_while_keeping_full_kek_history() {
    let h_root = "1".repeat(64);
    let h_mid = "2".repeat(64);
    let h_leaf = "3".repeat(64);
    let h_prev = "4".repeat(64);
    let projection = json!({
        "path": [
            { "manifestHash": h_root, "state": { "containerId": "root", "organizationId": "org-1", "epoch": 1 } },
            { "manifestHash": h_mid, "state": { "containerId": "mid", "organizationId": "org-1", "epoch": 2 } },
            { "manifestHash": h_leaf, "state": { "containerId": "leaf", "organizationId": "org-1", "epoch": 2 } }
        ],
        "containerKeks": [
            {
                "containerManifestHistory": [
                    {
                        "manifestHash": h_leaf,
                        "state": {
                            "containerId": "leaf",
                            "organizationId": "org-1",
                            "epoch": 2,
                            "previousManifestHash": h_prev
                        }
                    }
                ]
            }
        ]
    });
    let folder =
        VerifiedCurrentFolder::from_verified_projection(&projection, Some(ContainerId::new("mid")))
            .unwrap();
    let head_ids: Vec<&str> = folder
        .heads
        .iter()
        .map(|h| h.container_id().as_str())
        .collect();
    assert_eq!(head_ids, vec!["root", "mid"]);
    assert_eq!(folder.history_bundles.len(), 1);
    assert_eq!(folder.history_links.get(&h_leaf), Some(&(Some(h_prev), 2)));
}

#[test]
fn stale_epoch_with_malformed_predecessor_returns_keying_rollback_not_protocol() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_765_000_000_000).unwrap();
    let pinned = AccessManifestCheckpoint {
        object_kind: "document".to_owned(),
        organization_id: "org-1".to_owned(),
        object_id: "doc-1".to_owned(),
        epoch: 5,
        manifest_hash: "a".repeat(64),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(&mut db, &pinned).unwrap();

    // Hostile proof: rolled-back epoch 2 paired with a malformed predecessor entry.
    let proof = json!({
        "documentManifest": {
            "manifestHash": "b".repeat(64),
            "state": { "documentId": "doc-1", "organizationId": "org-1", "epoch": 2 }
        },
        "documentManifestPredecessors": [
            { "manifestHash": "c".repeat(64), "state": { "documentId": "doc-1" } }
        ]
    });
    let standing = PurgeStandingInput::from_wire(&proof, &[]).unwrap();
    let err = compare_with_verified(&mut db, &standing, DocumentId::new("doc-1")).unwrap_err();
    assert!(
        matches!(
            err,
            SyncError::Keying(ref refusal)
                if refusal.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback)
        ),
        "expected Keying(Rollback), got {err:?}"
    );
}
