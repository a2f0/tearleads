//! Lineage state-machine, genesis snapshot, purge termination, and
//! ML-DSA-87 `root_identity_pop` tests for `#3771` Gate 2.

use super::kat_tests::{hex64, kat_slot_id_hash};
use super::*;
use crate::identity::derive_identity_key_pairs;
use crate::keying::KeyingVerificationCode;
use crate::keying::enums::ManagedPrincipalKind;

fn assert_refused<T: std::fmt::Debug>(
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
    prev_hash: Option<String>,
    event_hash: String,
) -> TransparencyLeaf {
    TransparencyLeaf::AttachmentBindingEvent(AttachmentBindingEventLeaf {
        organization_id: "org-1".to_owned(),
        document_id: "doc-1".to_owned(),
        slot_id_hash: slot_id_hash.to_owned(),
        blob_id: blob_id.to_owned(),
        binding_id: binding_id.to_owned(),
        previous_binding_id: previous_binding_id.map(str::to_owned),
        event_type,
        prev_hash,
        event_hash,
        document_manifest_hash: hex64('1'),
    })
}

fn seed_doc_with_dek(tracker: &mut TransparencyLineageTracker) {
    tracker
        .apply_leaf(
            0,
            &TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
                object_kind: TransparencyManifestObjectKind::Document,
                object_id: "doc-1".to_owned(),
                organization_id: "org-1".to_owned(),
                epoch: 1,
                prev_hash: None,
                manifest_hash: hex64('1'),
            }),
        )
        .unwrap();
    tracker
        .apply_leaf(
            1,
            &TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
                document_id: "doc-1".to_owned(),
                organization_id: "org-1".to_owned(),
                content_key_epoch: 1,
                prev_hash: None,
                bundle_hash: hex64('2'),
                link_set_manifest_hash: hex64('1'),
                content_key_commitment: hex64('3'),
            }),
        )
        .unwrap();
}

#[test]
fn lineage_enforces_attachment_slot_bind_replace_detach_and_rebind() {
    let slot = kat_slot_id_hash();
    let mut tracker = TransparencyLineageTracker::new(0);
    seed_doc_with_dek(&mut tracker);

    for (idx, leaf) in [
        slot_leaf(
            &slot,
            "blob-1",
            "bind-1",
            None,
            TransparencyAttachmentEventType::Bind,
            None,
            hex64('4'),
        ),
        slot_leaf(
            &slot,
            "blob-2",
            "bind-2",
            Some("bind-1"),
            TransparencyAttachmentEventType::Bind,
            Some(hex64('4')),
            hex64('5'),
        ),
        slot_leaf(
            &slot,
            "blob-2",
            "bind-2",
            None,
            TransparencyAttachmentEventType::Detach,
            Some(hex64('5')),
            hex64('6'),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        tracker.apply_leaf(2 + idx as u64, &leaf).unwrap();
    }

    // Double detach and post-detach re-bind with non-null previousBindingId both fail.
    assert_refused(
        tracker.apply_leaf(
            5,
            &slot_leaf(
                &slot,
                "blob-2",
                "bind-2",
                None,
                TransparencyAttachmentEventType::Detach,
                Some(hex64('6')),
                hex64('7'),
            ),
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
                TransparencyAttachmentEventType::Bind,
                Some(hex64('6')),
                hex64('7'),
            ),
        ),
        KeyingVerificationCode::InvalidShape,
    );

    // Valid post-detach re-bind sets previousBindingId = None.
    tracker
        .apply_leaf(
            5,
            &slot_leaf(
                &slot,
                "blob-3",
                "bind-3",
                None,
                TransparencyAttachmentEventType::Bind,
                Some(hex64('6')),
                hex64('7'),
            ),
        )
        .unwrap();
}

#[test]
fn document_purge_proof_terminates_manifest_dek_and_attachment_slots() {
    let slot = kat_slot_id_hash();
    let mut tracker = TransparencyLineageTracker::new(0);
    seed_doc_with_dek(&mut tracker);
    tracker
        .apply_leaf(
            2,
            &slot_leaf(
                &slot,
                "blob-1",
                "bind-1",
                None,
                TransparencyAttachmentEventType::Bind,
                None,
                hex64('4'),
            ),
        )
        .unwrap();

    let purge = PurgeProofLeaf {
        object_kind: TransparencyManifestObjectKind::Document,
        object_id: "doc-1".to_owned(),
        organization_id: "org-1".to_owned(),
        prev_hash: hex64('1'),
        event_hash: hex64('8'),
        source_container_id: Some("container-1".to_owned()),
    };
    verify_container_delete_metadata_purge(&purge, "container-1", "doc-1", &hex64('8')).unwrap();
    assert_refused(
        verify_container_delete_metadata_purge(&purge, "container-1", "doc-other", &hex64('8')),
        KeyingVerificationCode::ObjectMismatch,
    );
    tracker
        .apply_leaf(3, &TransparencyLeaf::PurgeProof(purge))
        .unwrap();
    assert!(tracker.is_document_purged("org-1", "doc-1"));

    let dek_after_purge =
        TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
            document_id: "doc-1".to_owned(),
            organization_id: "org-1".to_owned(),
            content_key_epoch: 2,
            prev_hash: Some(hex64('2')),
            bundle_hash: hex64('9'),
            link_set_manifest_hash: hex64('1'),
            content_key_commitment: hex64('a'),
        });
    assert_refused(
        tracker.apply_leaf(4, &dek_after_purge),
        KeyingVerificationCode::Unauthorized,
    );

    let slot_after_purge = slot_leaf(
        &slot,
        "blob-2",
        "bind-2",
        Some("bind-1"),
        TransparencyAttachmentEventType::Bind,
        Some(hex64('4')),
        hex64('a'),
    );
    assert_refused(
        tracker.apply_leaf(4, &slot_after_purge),
        KeyingVerificationCode::Unauthorized,
    );
}

#[test]
fn genesis_snapshot_imports_anchors_and_blocks_deleted_group_or_purged_doc_resurrection() {
    let mut tracker = TransparencyLineageTracker::new(2);
    let deleted_group = TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: "org-1".to_owned(),
        principal_type: ManagedPrincipalKind::Group,
        principal_id: "group-deleted".to_owned(),
        policy_version: 4,
        prev_hash: Some(hex64('1')),
        key_epoch: 2,
        state_hash: hex64('2'),
        key_fingerprint: hex64('3'),
    });
    tracker.apply_leaf(0, &deleted_group).unwrap();

    let purged = TransparencyLeaf::PurgeProof(PurgeProofLeaf {
        object_kind: TransparencyManifestObjectKind::Document,
        object_id: "doc-purged".to_owned(),
        organization_id: "org-1".to_owned(),
        prev_hash: hex64('4'),
        event_hash: hex64('5'),
        source_container_id: None,
    });
    tracker.apply_leaf(1, &purged).unwrap();

    let group_replay = TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: "org-1".to_owned(),
        principal_type: ManagedPrincipalKind::Group,
        principal_id: "group-deleted".to_owned(),
        policy_version: 1,
        prev_hash: None,
        key_epoch: 1,
        state_hash: hex64('6'),
        key_fingerprint: hex64('7'),
    });
    assert_refused(
        tracker.apply_leaf(2, &group_replay),
        KeyingVerificationCode::StalePredecessor,
    );

    let doc_replay = TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: TransparencyManifestObjectKind::Document,
        object_id: "doc-purged".to_owned(),
        organization_id: "org-1".to_owned(),
        epoch: 1,
        prev_hash: None,
        manifest_hash: hex64('8'),
    });
    assert_refused(
        tracker.apply_leaf(2, &doc_replay),
        KeyingVerificationCode::Unauthorized,
    );
}

#[test]
fn root_identity_pop_signs_verifies_and_rejects_tampering() {
    let keys = derive_identity_key_pairs(&[0x42; 32]).unwrap();
    let other = derive_identity_key_pairs(&[0x99; 32]).unwrap();
    let unsigned = UnsignedRootIdentityPop::from_root_keys(
        "user-kat-1",
        "tearleads.test",
        &keys.signing_public_key,
        &keys.encapsulation_public_key,
        "2026-12-28T00:00:00.000Z",
    )
    .unwrap();
    let signed = sign_root_identity_pop(unsigned, &keys.signing_secret_key, &[], true).unwrap();
    let json = signed.to_canonical_json().unwrap();

    let verified = verify_root_identity_pop(
        &json,
        &keys.signing_public_key,
        &keys.encapsulation_public_key,
        "tearleads.test",
        Some("user-kat-1"),
    )
    .unwrap();
    let leaf = verified.to_transparency_leaf();
    assert_eq!(leaf.object_key(), "user:user-kat-1");
    assert_eq!(leaf.organization_id(), None);
    assert!(leaf.leaf_hash().is_ok());

    let tampered_time = json.replace("2026-12-28T00:00:00.000Z", "2026-12-28T00:00:01.000Z");
    let bad_time = json.replace("2026-12-28T00:00:00.000Z", "2026-12-28T00:00:00Z");

    for (payload, sign_pk, rec_pk, expected_user, code) in [
        (
            json.as_str(),
            keys.signing_public_key.as_slice(),
            keys.encapsulation_public_key.as_slice(),
            Some("user-other"),
            KeyingVerificationCode::ObjectMismatch,
        ),
        (
            json.as_str(),
            other.signing_public_key.as_slice(),
            keys.encapsulation_public_key.as_slice(),
            Some("user-kat-1"),
            KeyingVerificationCode::SignerMismatch,
        ),
        (
            json.as_str(),
            keys.signing_public_key.as_slice(),
            other.encapsulation_public_key.as_slice(),
            Some("user-kat-1"),
            KeyingVerificationCode::ObjectMismatch,
        ),
        (
            tampered_time.as_str(),
            keys.signing_public_key.as_slice(),
            keys.encapsulation_public_key.as_slice(),
            Some("user-kat-1"),
            KeyingVerificationCode::SignatureMismatch,
        ),
        (
            bad_time.as_str(),
            keys.signing_public_key.as_slice(),
            keys.encapsulation_public_key.as_slice(),
            Some("user-kat-1"),
            KeyingVerificationCode::InvalidShape,
        ),
    ] {
        assert_refused(
            verify_root_identity_pop(payload, sign_pk, rec_pk, "tearleads.test", expected_user),
            code,
        );
    }
}
