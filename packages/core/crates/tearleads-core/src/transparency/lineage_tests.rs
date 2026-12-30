//! Lineage state-machine, counter/key-epoch, genesis snapshot, and purge
//! termination tests for `#3771` Gate 2.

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

pub(super) fn slot_leaf(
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

pub(super) fn manifest_leaf(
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

pub(super) fn dek_leaf(
    doc_id: &str,
    epoch: u64,
    prev: Option<char>,
    hash: char,
) -> TransparencyLeaf {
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

fn device_leaf(
    version: u64,
    prev: Option<char>,
    hash: char,
    key_epoch: u64,
    key_fp: char,
) -> TransparencyLeaf {
    TransparencyLeaf::UserDeviceStateHead(UserDeviceStateHeadLeaf {
        user_id: "user-1".to_owned(),
        device_state_version: version,
        prev_hash: prev.map(hex64),
        state_hash: hex64(hash),
        key_epoch,
        user_encryption_key_fingerprint: hex64(key_fp),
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

pub(super) fn seed_doc_with_dek(tracker: &mut TransparencyLineageTracker) {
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
fn lineage_blocks_root_pop_substitution_counter_and_key_epoch_violations() {
    let mut tracker = TransparencyLineageTracker::new(0);
    let pop1 = TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: "user-1".to_owned(),
        root_signing_key_fingerprint: hex64('1'),
        root_recovery_key_fingerprint: hex64('2'),
        identity_bundle_fingerprint: hex64('3'),
        statement_hash: hex64('4'),
    });
    tracker.apply_leaf(0, &pop1).unwrap();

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

    tracker
        .apply_leaf(1, &device_leaf(1, None, '5', 1, '6'))
        .unwrap();
    // Same-epoch version bump (e.g., adding a device without rotation) is valid.
    tracker
        .apply_leaf(2, &device_leaf(2, Some('5'), '7', 1, '6'))
        .unwrap();
    // Jump (1 -> 3 at version 3, passing keyEpoch <= version) is caught by continuity.
    assert_refused(
        tracker.apply_leaf(3, &device_leaf(3, Some('7'), '8', 3, 'a')),
        KeyingVerificationCode::KeyEpochReuse,
    );
    tracker
        .apply_leaf(3, &device_leaf(3, Some('7'), '8', 2, '9'))
        .unwrap();

    assert_refused(
        tracker.apply_leaf(4, &device_leaf(3, Some('8'), '9', 2, '9')),
        KeyingVerificationCode::Rollback,
    );
    assert_refused(
        tracker.apply_leaf(4, &device_leaf(5, Some('8'), '9', 2, '9')),
        KeyingVerificationCode::StalePredecessor,
    );
    // Decrease, same-epoch key change, and epoch advance without key change all fail.
    for (epoch, fp) in [(1, '6'), (2, 'a'), (3, '9')] {
        assert_refused(
            tracker.apply_leaf(4, &device_leaf(4, Some('8'), '9', epoch, fp)),
            KeyingVerificationCode::KeyEpochReuse,
        );
    }

    tracker
        .apply_leaf(4, &content_leaf("doc-live", 5, None, 'd'))
        .unwrap();
    assert_refused(
        tracker.apply_leaf(5, &content_leaf("doc-live", 5, Some('d'), 'f')),
        KeyingVerificationCode::Rollback,
    );
}

#[test]
fn lineage_blocks_invalid_first_post_genesis_and_non_dense_leaves() {
    let mut tracker = TransparencyLineageTracker::new(0);

    // Unseen keys must reach the first-post-genesis guards (not prior-tip prevHash).
    for (leaf, expected_substr) in [
        (dek_leaf("doc-fresh", 2, Some('1'), '2'), "must start at 1"),
        (
            content_leaf("doc-fresh", 5, Some('1'), '2'),
            "must have null prevHash",
        ),
    ] {
        let err = tracker.apply_leaf(0, &leaf).unwrap_err();
        assert_eq!(
            err.verification_code(),
            Some(KeyingVerificationCode::StalePredecessor)
        );
        assert!(err.message.contains(expected_substr), "{}", err.message);
    }

    // Non-dense index, unseen first slot detach, and unseen orphan purge_proof all fail.
    let slot = kat_slot_id_hash();
    for (idx, leaf, code) in [
        (
            99,
            device_leaf(1, None, '1', 1, '6'),
            KeyingVerificationCode::InvalidShape,
        ),
        (
            0,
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
            0,
            TransparencyLeaf::PurgeProof(purge_proof(
                TransparencyManifestObjectKind::Document,
                "doc-unknown",
                '1',
                '2',
                None,
            )),
            KeyingVerificationCode::MissingDependency,
        ),
    ] {
        assert_refused(tracker.apply_leaf(idx, &leaf), code);
    }
}

#[test]
fn genesis_snapshot_blocks_duplicates_mixed_live_and_purge_and_resurrection() {
    use TransparencyManifestObjectKind::Document;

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

    let group_head = group_leaf(4, Some('1'), '2');
    let mut dup = TransparencyLineageTracker::new(2);
    dup.apply_leaf(0, &group_head).unwrap();
    assert_refused(
        dup.apply_leaf(1, &group_head),
        KeyingVerificationCode::DuplicateEntry,
    );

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

#[test]
fn lineage_blocks_key_epoch_exceeding_version_and_historical_key_reuse() {
    let policy_bad = |version: u64, prev: Option<char>, key_epoch: u64| {
        TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
            organization_id: "org-1".to_owned(),
            principal_type: ManagedPrincipalKind::Group,
            principal_id: "group-1".to_owned(),
            policy_version: version,
            prev_hash: prev.map(hex64),
            key_epoch,
            state_hash: hex64('2'),
            key_fingerprint: hex64('3'),
        })
    };

    // Stateless validation rejects keyEpoch > version for both initial and genesis leaves.
    for invalid in [
        device_leaf(1, None, '1', 5, '6'),
        device_leaf(2, Some('1'), '2', 3, '7'),
        policy_bad(1, None, 5),
        policy_bad(2, Some('1'), 3),
    ] {
        assert_refused(invalid.validate(), KeyingVerificationCode::InvalidShape);
        assert_refused(
            TransparencyLineageTracker::new(0).apply_leaf(0, &invalid),
            KeyingVerificationCode::InvalidShape,
        );
        assert_refused(
            TransparencyLineageTracker::new(1).apply_leaf(0, &invalid),
            KeyingVerificationCode::InvalidShape,
        );
    }

    // Historical key reuse across epochs (A -> B -> A) is refused as KeyEpochReuse.
    let mut tracker = TransparencyLineageTracker::new(0);
    tracker
        .apply_leaf(0, &device_leaf(1, None, '1', 1, 'a'))
        .unwrap();
    tracker
        .apply_leaf(1, &device_leaf(2, Some('1'), '2', 2, 'b'))
        .unwrap();
    assert_refused(
        tracker.apply_leaf(2, &device_leaf(3, Some('2'), '3', 3, 'a')),
        KeyingVerificationCode::KeyEpochReuse,
    );
    tracker
        .apply_leaf(2, &device_leaf(3, Some('2'), '3', 3, 'c'))
        .unwrap();
}

#[test]
fn skip_opaque_leaf_preserves_dense_indexing_genesis_boundary_and_visible_lineage() {
    // Genesis occupies [0, 2): index 0 opaque, index 1 visible genesis device leaf v4.
    let mut tracker = TransparencyLineageTracker::new(2);
    assert_refused(
        tracker.skip_opaque_leaf(1),
        KeyingVerificationCode::InvalidShape,
    );
    tracker.skip_opaque_leaf(0).unwrap();
    tracker
        .apply_leaf(1, &device_leaf(4, Some('0'), '4', 2, 'a'))
        .unwrap();
    // Post-genesis index 2 opaque; index 3 visible device leaf v5 must chain and keep keyEpoch rules.
    tracker.skip_opaque_leaf(2).unwrap();
    assert_refused(
        tracker.apply_leaf(3, &device_leaf(5, Some('4'), '5', 2, 'b')),
        KeyingVerificationCode::KeyEpochReuse,
    );
    tracker
        .apply_leaf(3, &device_leaf(5, Some('4'), '5', 3, 'b'))
        .unwrap();
    assert_eq!(tracker.tree_size(), 4);
}
