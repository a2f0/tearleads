//! Unit and error-precedence tests for [`super::VerifiedFolderDeletionRef`] and
//! [`super::super::deletion::compare_deletion`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use super::VerifiedFolderDeletionRef;
use crate::sync::SyncError;
use crate::sync::projections::deletion::{DeletedFolder, compare_deletion};

fn open_test_db() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 0).unwrap();
    db
}

fn folder_fixture(id: &str, organization_id: &str) -> DeletedFolder {
    DeletedFolder {
        id: id.to_owned(),
        organization_id: organization_id.to_owned(),
    }
}

#[test]
fn parse_folder_deletion_extracts_path_links_and_delete_event() {
    let proof = json!({
        "containerId": "sub-1",
        "organizationId": "org-1",
        "path": [
            {
                "manifestHash": "mh-root-1",
                "state": {
                    "containerId": "root-1",
                    "organizationId": "org-1",
                    "epoch": 1,
                }
            },
            {
                "manifestHash": "mh-sub-2",
                "state": {
                    "containerId": "sub-1",
                    "organizationId": "org-1",
                    "epoch": 2,
                    "previousManifestHash": "mh-sub-1",
                }
            }
        ],
        "containerKeks": [
            {
                "containerManifestHistory": [
                    {
                        "manifestHash": "mh-sub-1",
                        "state": {
                            "containerId": "sub-1",
                            "organizationId": "org-1",
                            "epoch": 1,
                        }
                    }
                ]
            }
        ],
        "deletion": {
            "event": {
                "eventHash": "ev-hash-delete-1",
                "event": {
                    "eventId": "ev-id-1",
                    "eventType": "container.delete",
                    "signerUserId": "user-alice",
                    "signerDeviceId": "dev-1",
                    "signerKeyFingerprint": "fp-1",
                    "signedAt": "2026-06-01T00:00:00.000Z",
                    "previousManifestHash": "mh-sub-2",
                },
                "body": {
                    "eventType": "container.delete",
                }
            }
        }
    });

    let folder = folder_fixture("sub-1", "org-1");
    let parsed = VerifiedFolderDeletionRef::from_verified(&proof);
    assert_eq!(parsed.path_len(), 2);
    let root = parsed.path_entry(0).unwrap().unwrap();
    assert_eq!(root.object_id, "root-1");
    assert_eq!(root.organization_id.as_str(), "org-1");
    assert_eq!(root.manifest_hash.as_str(), "mh-root-1");
    assert_eq!(root.epoch, 1);

    let sub = parsed.path_entry(1).unwrap().unwrap();
    assert_eq!(sub.object_id, "sub-1");
    assert_eq!(sub.manifest_hash.as_str(), "mh-sub-2");
    assert_eq!(sub.epoch, 2);
    assert!(parsed.path_entry(2).is_none());

    let links = parsed.collect_links();
    assert_eq!(
        links.get("mh-sub-2"),
        Some(&(Some("mh-sub-1".to_owned()), 2))
    );
    assert_eq!(links.get("mh-sub-1"), Some(&(None, 1)));

    let ev = parsed
        .delete_event(&folder)
        .expect("delete_event must be extracted");
    assert_eq!(ev.event_hash, "ev-hash-delete-1");
    assert_eq!(ev.event_type, "container.delete");
    assert_eq!(ev.signer_user_id, "user-alice");
    assert_eq!(ev.object_id, "sub-1");
    assert_eq!(ev.organization_id, "org-1");
}

#[test]
fn wrong_org_before_malformed_trailing_path_entry_returns_keying_object_mismatch() {
    let mut db = open_test_db();
    let proof = json!({
        "path": [
            {
                "manifestHash": "mh-root-wrong-org",
                "state": {
                    "containerId": "root-1",
                    "organizationId": "other-org",
                    "epoch": 1,
                }
            },
            {
                "state": {
                    "containerId": "sub-1",
                    "organizationId": "expected-org",
                    "epoch": 1,
                }
            }
        ]
    });

    let folder = folder_fixture("sub-1", "expected-org");
    let parsed = VerifiedFolderDeletionRef::from_verified(&proof);
    let err = compare_deletion(&mut db, &folder, parsed, None)
        .expect_err("wrong org on earlier entry must refuse with Keying before trailing parse err");
    match err {
        SyncError::Keying(refusal) => assert_eq!(
            refusal.kind,
            KeyingRefusalKind::Verification(KeyingVerificationCode::ObjectMismatch)
        ),
        other => panic!("expected Keying(ObjectMismatch), got {other:?}"),
    }
}

#[test]
fn ancestor_equivocation_before_malformed_trailing_entry_returns_keying_equivocation() {
    let mut db = open_test_db();
    let known = AccessManifestCheckpoint {
        object_kind: String::from("container"),
        organization_id: String::from("org-1"),
        object_id: String::from("root-1"),
        epoch: 1,
        manifest_hash: String::from("mh-known-root-1"),
        updated_at: String::from("2026-06-01T00:00:00.000Z"),
    };
    advance_access_manifest_checkpoint(&mut db, &known).unwrap();

    let proof = json!({
        "path": [
            {
                "manifestHash": "mh-forked-root-1",
                "state": {
                    "containerId": "root-1",
                    "organizationId": "org-1",
                    "epoch": 1,
                }
            },
            {
                "state": {
                    "containerId": "sub-1",
                    "organizationId": "org-1",
                    "epoch": 1,
                }
            }
        ]
    });

    let folder = folder_fixture("sub-1", "org-1");
    let parsed = VerifiedFolderDeletionRef::from_verified(&proof);
    let err = compare_deletion(&mut db, &folder, parsed, None)
        .expect_err("ancestor equivocation must return Keying before trailing parse err");
    match err {
        SyncError::Keying(refusal) => assert_eq!(
            refusal.kind,
            KeyingRefusalKind::Verification(KeyingVerificationCode::Equivocation)
        ),
        other => panic!("expected Keying(Equivocation), got {other:?}"),
    }
}

#[test]
fn malformed_first_path_entry_returns_unwrapped_protocol_error() {
    let mut db = open_test_db();
    let proof = json!({
        "path": [
            {
                "state": {
                    "containerId": "root-1",
                    "organizationId": "org-1",
                    "epoch": 1,
                }
            }
        ]
    });

    let folder = folder_fixture("sub-1", "org-1");
    let parsed = VerifiedFolderDeletionRef::from_verified(&proof);
    let err = compare_deletion(&mut db, &folder, parsed, None).unwrap_err();
    match err {
        SyncError::Protocol(msg) => {
            assert!(
                !msg.starts_with("protocol error:"),
                "protocol error must not be double-prefixed: {msg}"
            );
            assert!(msg.contains("manifestHash"), "unexpected message: {msg}");
        }
        other => panic!("expected SyncError::Protocol, got {other:?}"),
    }
}
