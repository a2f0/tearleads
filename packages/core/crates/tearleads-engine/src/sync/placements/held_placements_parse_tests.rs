//! Unit tests for [`super::VerifiedDocumentHeadRef`], [`super::KnownHoldsHead`],
//! and [`super::note_known_holds`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::tombstone_holds::ContainerDocumentTombstoneHold;

use super::{KNOWN_HOLDS, KnownHoldsHead, VerifiedDocumentHeadRef, note_known_holds};
use crate::sync::SyncError;

fn hold(
    document_id: &str,
    container_id: &str,
    tombstoned_at: &str,
    attempts: i64,
    hidden: bool,
    updated_at: &str,
) -> ContainerDocumentTombstoneHold {
    ContainerDocumentTombstoneHold {
        document_id: document_id.to_owned(),
        container_id: container_id.to_owned(),
        tombstoned_at: tombstoned_at.to_owned(),
        attempts,
        hidden,
        updated_at: updated_at.to_owned(),
    }
}

#[test]
fn verified_document_head_ref_extracts_manifest_fields_and_links() {
    let raw = json!({
        "documentId": "doc-1",
        "documentManifest": {
            "manifestHash": "mh-doc-7",
            "state": {
                "organizationId": "org-1",
                "documentId": "doc-1",
                "epoch": 7,
                "linkedContainerIds": ["folder-a", "folder-b", 42],
            }
        }
    });

    let head = VerifiedDocumentHeadRef::from_verified(&raw);
    assert_eq!(head.manifest_hash().unwrap(), "mh-doc-7");
    assert_eq!(head.manifest_epoch().unwrap().get(), 7);
    assert_eq!(head.epoch(), Some(7));
    assert!(head.has_linked_containers());
    assert!(head.links_container("folder-a"));
    assert!(head.links_container("folder-b"));
    assert!(!head.links_container("folder-c"));
    assert!(!head.links_container("42"));
}

#[test]
fn verified_document_head_ref_handles_missing_manifest_and_empty_links() {
    let empty = json!({
        "documentId": "doc-2",
        "documentManifest": {
            "state": {
                "linkedContainerIds": [],
            }
        }
    });
    let head = VerifiedDocumentHeadRef::from_verified(&empty);
    assert!(!head.has_linked_containers());
    assert!(!head.links_container("folder-a"));
    assert_eq!(head.epoch(), None);
    assert!(matches!(head.manifest_hash(), Err(SyncError::Protocol(_))));

    let missing_manifest = json!({ "documentId": "doc-3" });
    let missing = VerifiedDocumentHeadRef::from_verified(&missing_manifest);
    assert!(matches!(
        missing.manifest_hash(),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn note_known_holds_filters_by_document_and_controls_may_answer() {
    let mut head = json!({ "documentId": "doc-1" });
    let h_same = hold(
        "doc-1",
        "folder-a",
        "2026-06-01T00:00:00.000Z",
        0,
        true,
        "2026-06-01T00:00:00.000Z",
    );
    let h_other_doc = hold(
        "doc-2",
        "folder-a",
        "2026-06-01T00:00:00.000Z",
        0,
        true,
        "2026-06-01T00:00:00.000Z",
    );
    let h_changed = hold(
        "doc-1",
        "folder-a",
        "2026-06-01T00:00:00.000Z",
        1,
        true,
        "2026-06-01T00:05:00.000Z",
    );
    let h_claim = hold(
        "doc-1",
        "folder-b",
        "",
        0,
        false,
        "2026-06-01T00:00:00.000Z",
    );

    assert!(!KnownHoldsHead::from_verified(&head).may_answer(&h_same));
    assert!(KnownHoldsHead::from_verified(&head).may_answer(&h_claim));

    note_known_holds(&mut head, &[h_other_doc]);
    assert!(
        head.get(KNOWN_HOLDS).is_none(),
        "holds for other documents must not create knownHolds array"
    );

    note_known_holds(&mut head, std::slice::from_ref(&h_same));
    let noted = KnownHoldsHead::from_verified(&head);
    assert!(noted.may_answer(&h_same));
    assert!(!noted.may_answer(&h_changed));
    assert!(noted.may_answer(&h_claim));
}
