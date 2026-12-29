//! Lineage state-machine, genesis snapshot, and purge termination tests for
//! `#3771` Gate 2.

use super::kat_tests::{hex64, kat_slot_id_hash};
use super::*;
use crate::keying::KeyingVerificationCode;
use crate::keying::enums::ManagedPrincipalKind;

pub(super) fn assert_refused<T: std::fmt::Debug>(
    result: crate::keying::KeyingResult<T>,
    expected: KeyingVerificationCode,
) {
    assert_eq!(result.unwrap_err().verification_code(), Some(expected));
}

fn slot_leaf(
    slot_id_hash: &str,
    blob_id: &str,
    binding_id: &str,
    previous_binding_id: Option<&str>,
    event_type: TransparencyAttachmentEventType,
    prev_hash: Option<char>,
    event_hash: char,
) -> TransparencyLeaf {
    TransparencyLeaf::AttachmentBindingEvent(AttachmentBindingEventLeaf {
        organization_id: "org-1".to_owned(),
        document_id: "doc-1".to_owned(),
        slot_id_hash: slot_id_hash.to_owned(),
        blob_id: blob_id.to_owned(),
        binding_id: binding_id.to_owned(),
        previous_binding_id: previous_binding_id.map(str::to_owned),
        event_type,
        prev_hash: prev_hash.map(hex64),
        event_hash: hex64(event_hash),
        document_manifest_hash: hex64('1'),
    })
}

fn manifest_leaf(
    object_kind: TransparencyManifestObjectKind,
    object_id: &str,
    epoch: u64,
    prev: Option<char>,
    hash: char,
) -> TransparencyLeaf {
    TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind,
        object_id: object_id.to_owned(),
        organization_id: "org-1".to_owned(),
        epoch,
        prev_hash: prev.map(hex64),
        manifest_hash: hex64(hash),
    })
}

fn dek_leaf(doc_id: &str, epoch: u64, prev: Option<char>, hash: char) -> TransparencyLeaf {
    TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
        document_id: doc_id.to_owned(),
        organization_id: "org-1".to_owned(),
        content_key_epoch: epoch,
        prev_hash: prev.map(hex64),
        bundle_hash: hex64(hash),
        link_set_manifest_hash: hex64('1'),
        content_key_commitment: hex64('3'),
    })
}

fn device_leaf(version: u64, prev: Option<char>, hash: char) -> TransparencyLeaf {
    TransparencyLeaf::UserDeviceStateHead(UserDeviceStateHeadLeaf {
        user_id: "user-1".to_owned(),
        device_state_version: version,
        prev_hash: prev.map(hex64),
        state_hash: hex64(hash),
        key_epoch: 1,
        user_encryption_key_fingerprint: hex64('6'),
    })
}

fn group_leaf(version: u64, prev: Option<char>, hash: char) -> TransparencyLeaf {
    TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: "org-1".to_owned(),
        principal_type: ManagedPrincipalKind::Group,
        principal_id: "group-deleted".to_owned(),
        policy_version: version,
        prev_hash: prev.map(hex64),
        key_epoch: 1,
        state_hash: hex64(hash),
        key_fingerprint: hex64('3'),
    })
}

fn content_leaf(doc_id: &str, seq: u64, prev: Option<char>, hash: char) -> TransparencyLeaf {
    TransparencyLeaf::DocumentContentHead(DocumentContentHeadLeaf {
        document_id: doc_id.to_owned(),
        organization_id: "org-1".to_owned(),
        sequence: seq,
        prev_hash: prev.map(hex64),
        write_header_hash: hex64(hash),
        committed_version_vector_hash: hex64('e'),
    })
}

fn purge_proof(
    kind: TransparencyManifestObjectKind,
    object_id: &str,
    prev: char,
    event_hash: char,
    source_container_id: Option<&str>,
) -> PurgeProofLeaf {
    PurgeProofLeaf {
        object_kind: kind,
        object_id: object_id.to_owned(),
        organization_id: "org-1".to_owned(),
        prev_hash: hex64(prev),
        event_hash: hex64(event_hash),
        source_container_id: source_container_id.map(str::to_owned),
    }
}

fn seed_doc_with_dek(tracker: &mut TransparencyLineageTracker) {
    tracker
        .apply_leaf(
            0,
            &manifest_leaf(
                TransparencyManifestObjectKind::Document,
                "doc-1",
                1,
                None,
                '1',
            ),
        )
        .unwrap();
    tracker
        .apply_leaf(1, &dek_leaf("doc-1", 1, None, '2'))
        .unwrap();
}

#[test]
fn lineage_enforces_attachment_slot_bind_replace_detach_and_rebind() {
    use TransparencyAttachmentEventType::{Bind, Detach};

    let slot = kat_slot_id_hash();
    let mut tracker = TransparencyLineageTracker::new(0);
    seed_doc_with_dek(&mut tracker);

    tracker
        .apply_leaf(
            2,
            &slot_leaf(&slot, "blob-1", "bind-1", None, Bind, None, '4'),
        )
        .unwrap();

    // Replacement citing wrong previousBindingId and detach of non-active bindingId both fail.
    assert_refused(
        tracker.apply_leaf(
            3,
            &slot_leaf(
                &slot,
                "blob-2",
                "bind-2",
                Some("bind-wrong"),
                Bind,
                Some('4'),
                '5',
            ),
        ),
        KeyingVerificationCode::StalePredecessor,
    );
    assert_refused(
        tracker.apply_leaf(
            3,
            &slot_leaf(&slot, "blob-1", "bind-wrong", None, Detach, Some('4'), '5'),
        ),
        KeyingVerificationCode::ObjectMismatch,
    );

    tracker
        .apply_leaf(
            3,
            &slot_leaf(
                &slot,
                "blob-2",
                "bind-2",
                Some("bind-1"),
                Bind,
                Some('4'),
                '5',
            ),
        )
        .unwrap();
    tracker
        .apply_leaf(
            4,
            &slot_leaf(&slot, "blob-2", "bind-2", None, Detach, Some('5'), '6'),
        )
        .unwrap();

    // Double detach and post-detach re-bind with non-null previousBindingId both fail.
    assert_refused(
        tracker.apply_leaf(
            5,
            &slot_leaf(&slot, "blob-2", "bind-2", None, Detach, Some('6'), '7'),
        ),
        KeyingVerificationCode::StalePredecessor,
    );
    assert_refused(
        tracker.apply_leaf(
            5,
            &slot_leaf(
                &slot,
                "blob-3",
                "bind-3",
                Some("bind-2"),
                Bind,
                Some('6'),
                '7',
            ),
        ),
        KeyingVerificationCode::InvalidShape,
    );

    // Post-detach re-bind reusing the detached bindingId must fail with Equivocation.
    assert_refused(
        tracker.apply_leaf(
            5,
            &slot_leaf(&slot, "blob-3", "bind-2", None, Bind, Some('6'), '7'),
        ),
        KeyingVerificationCode::Equivocation,
    );

    tracker
        .apply_leaf(
            5,
            &slot_leaf(&slot, "blob-3", "bind-3", None, Bind, Some('6'), '7'),
        )
        .unwrap();
}

#[test]
fn document_and_container_purge_proofs_terminate_all_child_lineages() {
    use TransparencyAttachmentEventType::Bind;
    use TransparencyManifestObjectKind::{Container, Document};

    let slot = kat_slot_id_hash();
    let mut tracker = TransparencyLineageTracker::new(0);
    seed_doc_with_dek(&mut tracker);
    tracker
        .apply_leaf(
            2,
            &slot_leaf(&slot, "blob-1", "bind-1", None, Bind, None, '4'),
        )
        .unwrap();

    let purge = purge_proof(Document, "doc-1", '1', '8', Some("container-1"));
    let event_hex = hex64('8');
    let wrong_event_hex = hex64('9');
    verify_container_delete_metadata_purge(&purge, "org-1", "container-1", "doc-1", &event_hex)
        .unwrap();
    for (org, cid, doc, ev, code) in [
        (
            "org-other",
            "container-1",
            "doc-1",
            event_hex.as_str(),
            KeyingVerificationCode::ObjectMismatch,
        ),
        (
            "org-1",
            "container-other",
            "doc-1",
            event_hex.as_str(),
            KeyingVerificationCode::ObjectMismatch,
        ),
        (
            "org-1",
            "container-1",
            "doc-other",
            event_hex.as_str(),
            KeyingVerificationCode::ObjectMismatch,
        ),
        (
            "org-1",
            "container-1",
            "doc-1",
            wrong_event_hex.as_str(),
            KeyingVerificationCode::HashMismatch,
        ),
    ] {
        assert_refused(
            verify_container_delete_metadata_purge(&purge, org, cid, doc, ev),
            code,
        );
    }
    assert_refused(
        verify_container_delete_metadata_purge(
            &purge_proof(Container, "container-1", 'd', 'e', None),
            "org-1",
            "container-1",
            "doc-1",
            &hex64('e'),
        ),
        KeyingVerificationCode::ObjectMismatch,
    );
    tracker
        .apply_leaf(3, &TransparencyLeaf::PurgeProof(purge))
        .unwrap();
    assert!(tracker.is_document_purged("org-1", "doc-1"));

    // Document purge terminates dek:, attachment-slot:*, and content: keys.
    for blocked in [
        dek_leaf("doc-1", 2, Some('2'), '9'),
        slot_leaf(
            &slot,
            "blob-2",
            "bind-2",
            Some("bind-1"),
            Bind,
            Some('4'),
            'a',
        ),
        content_leaf("doc-1", 1, None, 'b'),
    ] {
        assert_refused(
            tracker.apply_leaf(4, &blocked),
            KeyingVerificationCode::Unauthorized,
        );
    }

    // Container purge_proof terminates container manifest lineage.
    tracker
        .apply_leaf(4, &manifest_leaf(Container, "container-1", 1, None, 'd'))
        .unwrap();
    tracker
        .apply_leaf(
            5,
            &TransparencyLeaf::PurgeProof(purge_proof(Container, "container-1", 'd', 'e', None)),
        )
        .unwrap();
    assert_refused(
        tracker.apply_leaf(
            6,
            &manifest_leaf(Container, "container-1", 2, Some('e'), 'f'),
        ),
        KeyingVerificationCode::Unauthorized,
    );
}

#[test]
fn lineage_blocks_root_pop_substitution_counter_rollback_and_counter_gaps() {
    let mut tracker = TransparencyLineageTracker::new(0);
    let pop1 = TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: "user-1".to_owned(),
        root_signing_key_fingerprint: hex64('1'),
        root_recovery_key_fingerprint: hex64('2'),
        identity_bundle_fingerprint: hex64('3'),
        statement_hash: hex64('4'),
    });
    tracker.apply_leaf(0, &pop1).unwrap();

    // Second root_identity_pop for the same user must fail.
    let pop2 = TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: "user-1".to_owned(),
        root_signing_key_fingerprint: hex64('9'),
        root_recovery_key_fingerprint: hex64('a'),
        identity_bundle_fingerprint: hex64('b'),
        statement_hash: hex64('c'),
    });
    assert_refused(
        tracker.apply_leaf(1, &pop2),
        KeyingVerificationCode::Unauthorized,
    );

    tracker.apply_leaf(1, &device_leaf(1, None, '5')).unwrap();
    tracker
        .apply_leaf(2, &device_leaf(2, Some('5'), '7'))
        .unwrap();

    assert_refused(
        tracker.apply_leaf(3, &device_leaf(2, Some('7'), '8')),
        KeyingVerificationCode::Rollback,
    );
    assert_refused(
        tracker.apply_leaf(3, &device_leaf(4, Some('7'), '8')),
        KeyingVerificationCode::StalePredecessor,
    );

    tracker
        .apply_leaf(3, &content_leaf("doc-live", 5, None, 'd'))
        .unwrap();
    assert_refused(
        tracker.apply_leaf(4, &content_leaf("doc-live", 5, Some('d'), 'f')),
        KeyingVerificationCode::Rollback,
    );

    // Non-dense index, first counter > 1, first slot detach, and orphan purge_proof all fail.
    let slot = kat_slot_id_hash();
    let fresh_cases = [
        (
            99,
            device_leaf(1, None, '1'),
            KeyingVerificationCode::InvalidShape,
        ),
        (
            4,
            device_leaf(2, Some('1'), '2'),
            KeyingVerificationCode::StalePredecessor,
        ),
        (
            4,
            slot_leaf(
                &slot,
                "blob-9",
                "bind-9",
                None,
                TransparencyAttachmentEventType::Detach,
                Some('1'),
                '2',
            ),
            KeyingVerificationCode::StalePredecessor,
        ),
        (
            4,
            TransparencyLeaf::PurgeProof(purge_proof(
                TransparencyManifestObjectKind::Document,
                "doc-unknown",
                '1',
                '2',
                None,
            )),
            KeyingVerificationCode::MissingDependency,
        ),
    ];
    for (idx, leaf, code) in fresh_cases {
        assert_refused(tracker.apply_leaf(idx, &leaf), code);
    }
}

#[test]
fn genesis_snapshot_blocks_duplicates_mixed_live_and_purge_and_resurrection() {
    use TransparencyManifestObjectKind::Document;

    // Mixing live document leaves with a terminal purge_proof in genesis fails.
    let mut mixed = TransparencyLineageTracker::new(2);
    mixed
        .apply_leaf(0, &dek_leaf("doc-mix", 3, Some('1'), '2'))
        .unwrap();
    assert_refused(
        mixed.apply_leaf(
            1,
            &TransparencyLeaf::PurgeProof(purge_proof(Document, "doc-mix", '3', '5', None)),
        ),
        KeyingVerificationCode::Equivocation,
    );

    // Duplicate objectKey inside genesis fails.
    let group_head = group_leaf(4, Some('1'), '2');
    let mut dup = TransparencyLineageTracker::new(2);
    dup.apply_leaf(0, &group_head).unwrap();
    assert_refused(
        dup.apply_leaf(1, &group_head),
        KeyingVerificationCode::DuplicateEntry,
    );

    // Imported deleted-group terminal head & purge_proof block post-genesis resurrection.
    let mut tracker = TransparencyLineageTracker::new(2);
    tracker.apply_leaf(0, &group_head).unwrap();
    tracker
        .apply_leaf(
            1,
            &TransparencyLeaf::PurgeProof(purge_proof(Document, "doc-purged", '4', '5', None)),
        )
        .unwrap();

    assert_refused(
        tracker.apply_leaf(2, &group_leaf(1, None, '6')),
        KeyingVerificationCode::StalePredecessor,
    );
    assert_refused(
        tracker.apply_leaf(2, &manifest_leaf(Document, "doc-purged", 1, None, '8')),
        KeyingVerificationCode::Unauthorized,
    );
}
