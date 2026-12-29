//! Independent Known Answer Tests (KATs) for RFC 6962 binary trees and all 8
//! canonical `v1` transparency leaf kinds (`#3771` Gate 2).
//!
//! Expected digests below were computed independently with Node/Bun
//! `node:crypto` SHA-256 over the ADR's exact byte frames.

use super::*;
use crate::encode_lower_hex;
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::{KeyingVerificationCode, canonical_text};

pub(super) fn hex64(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

pub(super) fn kat_slot_id_hash() -> String {
    compute_attachment_slot_id_hash("org-1", "doc-1", "cover:primary/v1").unwrap()
}

const RFC6962_KAT_ROOTS: &[(usize, &str)] = &[
    (
        0,
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    ),
    (
        1,
        "6e7a1aa40f71e32783a0ca009c00878a3954c1a353e19fb4c70ac02a595b99eb",
    ),
    (
        2,
        "9a97499308af2973302fc60e1e2eec20d61c1082d3265762785d857c86aeb822",
    ),
    (
        3,
        "b21e50b981f2768cb83416a7d52b441eac332f72e60f559c911e0395bb462e7d",
    ),
    (
        4,
        "0ef537b52b13b3e2c4cdc9937a0635f56961449f050a21440d1967b8d1ded267",
    ),
    (
        5,
        "871a9b25f5d0b41abae48a93071c2bd139a20fba806b29965ed7ea8e3ca6cbf0",
    ),
    (
        6,
        "e7d313c04e94558ef217d1b3f459b0402093b4fb74b2a389e35676fa26746c58",
    ),
    (
        7,
        "caffd55513d1b1ab1745b2ab7de5dad099f4f45c33da8ad07487fbaaf146c057",
    ),
    (
        8,
        "2e5a0b05b721d9cc102eebf510808cc0440e687225fb281debf07bc0cab5bcef",
    ),
    (
        9,
        "8e117f8315970400813832e7da66f21dce2e7c31ab64aa5799d4f8c57cf190de",
    ),
];

#[test]
fn rfc6962_tree_roots_match_independent_vectors_and_stay_disjoint_from_canonical_json() {
    let leaves: Vec<Digest> = (0..9)
        .map(|i| rfc6962_leaf_hash(format!("rfc6962-kat-leaf-{i}").as_bytes()))
        .collect();

    assert_ne!(rfc6962_empty_tree_hash(), empty_tree_hash());
    assert_ne!(
        rfc6962_node_hash(&leaves[0], &leaves[1]),
        node_hash(&leaves[0], &leaves[1])
    );

    for &(count, expected_hex) in RFC6962_KAT_ROOTS {
        let root = rfc6962_merkle_root(&leaves[..count]);
        assert_eq!(encode_lower_hex(&root), expected_hex, "tree size {count}");
    }

    let full_root = rfc6962_merkle_root(&leaves);
    let cp = Checkpoint {
        log_id: "transparency.tearleads.com/v1/prod",
        tree_size: 9,
        root_hash: full_root,
    };
    let audit = rfc6962_create_inclusion_proof(&leaves, 5).unwrap();
    let proof = InclusionProof {
        tree_size: 9,
        leaf_index: 5,
        audit_path: &audit,
    };
    assert_eq!(rfc6962_verify_inclusion(&leaves[5], &cp, &proof), Ok(()));
    assert_eq!(
        verify_inclusion(&leaves[5], &cp, &proof).unwrap_err().code,
        RefusalCode::HashMismatch
    );

    let prev_cp = Checkpoint {
        log_id: cp.log_id,
        tree_size: 5,
        root_hash: rfc6962_merkle_root(&leaves[..5]),
    };
    let consistency_nodes = rfc6962_create_consistency_proof(&leaves, 5).unwrap();
    let consistency = ConsistencyProof {
        previous_tree_size: 5,
        tree_size: 9,
        node_hashes: &consistency_nodes,
    };
    assert_eq!(
        rfc6962_verify_consistency(&prev_cp, &cp, &consistency),
        Ok(())
    );
    assert_eq!(
        verify_consistency(&prev_cp, &cp, &consistency)
            .unwrap_err()
            .code,
        RefusalCode::HashMismatch
    );
}

fn assert_leaf_kat(
    leaf: &TransparencyLeaf,
    expected_key: &str,
    expected_org: Option<&str>,
    expected_digest: &str,
) {
    assert_eq!(leaf.object_key(), expected_key);
    assert_eq!(leaf.organization_id(), expected_org);
    assert_eq!(
        encode_lower_hex(&leaf.leaf_hash().unwrap()),
        expected_digest
    );

    let payload_json = canonical_text(leaf.draft()).unwrap();
    assert_eq!(parse_transparency_leaf(&payload_json).unwrap(), *leaf);

    let frame_bytes = leaf.canonical_frame_bytes().unwrap();
    assert_eq!(parse_transparency_leaf_frame(&frame_bytes).unwrap(), *leaf);

    let mut padded = frame_bytes;
    padded.push(b' ');
    assert_eq!(
        parse_transparency_leaf_frame(&padded)
            .unwrap_err()
            .verification_code(),
        Some(KeyingVerificationCode::InvalidShape)
    );
}

#[test]
fn canonical_v1_identity_and_policy_leaves_match_independent_kat_vectors() {
    assert_leaf_kat(
        &TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
            user_id: "user-1".to_owned(),
            root_signing_key_fingerprint: hex64('1'),
            root_recovery_key_fingerprint: hex64('2'),
            identity_bundle_fingerprint: hex64('3'),
            statement_hash: hex64('4'),
        }),
        "user:user-1",
        None,
        "161ebc2e30a7d3944064bd90ef57ea500e81875b9563b5587e266dd8e9491ae5",
    );
    assert_leaf_kat(
        &TransparencyLeaf::UserDeviceStateHead(UserDeviceStateHeadLeaf {
            user_id: "user-1".to_owned(),
            device_state_version: 1,
            prev_hash: None,
            state_hash: hex64('5'),
            key_epoch: 1,
            user_encryption_key_fingerprint: hex64('6'),
        }),
        "device-chain:user-1",
        None,
        "495284ae5f14a6039eab141df957eb207934165f8afda1782706d1ac0c534873",
    );
    assert_leaf_kat(
        &TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
            organization_id: "org-1".to_owned(),
            principal_type: ManagedPrincipalKind::Organization,
            principal_id: "org-1".to_owned(),
            policy_version: 1,
            prev_hash: None,
            key_epoch: 1,
            state_hash: hex64('7'),
            key_fingerprint: hex64('8'),
        }),
        "principal:organization:org-1:org-1",
        Some("org-1"),
        "57f72990c323af7e64b1c924d80940cc9d42915c0fc56c471872925c17ef1365",
    );
    assert_leaf_kat(
        &TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
            object_kind: TransparencyManifestObjectKind::Document,
            object_id: "doc-1".to_owned(),
            organization_id: "org-1".to_owned(),
            epoch: 1,
            prev_hash: None,
            manifest_hash: hex64('9'),
        }),
        "manifest:document:org-1:doc-1",
        Some("org-1"),
        "8e8322285be12ddff8fe2215847a45fbc0a05fe16e380c7bd934a5c1f78bc33b",
    );
}

#[test]
fn canonical_v1_dek_attachment_purge_and_content_leaves_match_independent_kat_vectors() {
    let slot_id_hash = kat_slot_id_hash();
    assert_eq!(
        slot_id_hash,
        "22534304d3bae36a33caa5eace61e2ab0e30f861d0f1275910e2208aa8296739"
    );
    let slot_key = format!("attachment-slot:org-1:doc-1:{slot_id_hash}");

    assert_leaf_kat(
        &TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
            document_id: "doc-1".to_owned(),
            organization_id: "org-1".to_owned(),
            content_key_epoch: 1,
            prev_hash: None,
            bundle_hash: hex64('a'),
            link_set_manifest_hash: hex64('9'),
            content_key_commitment: hex64('b'),
        }),
        "dek:org-1:doc-1",
        Some("org-1"),
        "50ad4329c7ef84532fcb87501d9b28df1b4c7694837375869b3758a36612be5c",
    );
    assert_leaf_kat(
        &TransparencyLeaf::AttachmentBindingEvent(AttachmentBindingEventLeaf {
            organization_id: "org-1".to_owned(),
            document_id: "doc-1".to_owned(),
            slot_id_hash,
            blob_id: "blob-1".to_owned(),
            binding_id: "bind-1".to_owned(),
            previous_binding_id: None,
            event_type: TransparencyAttachmentEventType::Bind,
            prev_hash: None,
            event_hash: hex64('c'),
            document_manifest_hash: hex64('9'),
        }),
        &slot_key,
        Some("org-1"),
        "c96b2f2dae9cd54005448a9085d932da926089744a7d09d18e1584561d577bab",
    );
    assert_leaf_kat(
        &TransparencyLeaf::PurgeProof(PurgeProofLeaf {
            object_kind: TransparencyManifestObjectKind::Document,
            object_id: "doc-1".to_owned(),
            organization_id: "org-1".to_owned(),
            prev_hash: hex64('9'),
            event_hash: hex64('d'),
            source_container_id: Some("container-1".to_owned()),
        }),
        "manifest:document:org-1:doc-1",
        Some("org-1"),
        "eb021a81b06ce8e9342b83dc4453b91f73b07127932bf92988fb3aef39b36677",
    );
    assert_leaf_kat(
        &TransparencyLeaf::DocumentContentHead(DocumentContentHeadLeaf {
            document_id: "doc-1".to_owned(),
            organization_id: "org-1".to_owned(),
            sequence: 1,
            prev_hash: None,
            write_header_hash: hex64('e'),
            committed_version_vector_hash: hex64('f'),
        }),
        "content:org-1:doc-1",
        Some("org-1"),
        "bcbc688a2a826be4ee702b44265c1ea285940f44b18958dd75550006934fce9e",
    );
}

#[test]
fn leaf_validation_rejects_object_key_tampering_and_invalid_invariants() {
    let valid = TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: "org-1".to_owned(),
        principal_type: ManagedPrincipalKind::Organization,
        principal_id: "org-1".to_owned(),
        policy_version: 1,
        prev_hash: None,
        key_epoch: 1,
        state_hash: hex64('7'),
        key_fingerprint: hex64('8'),
    });
    let tampered_key = canonical_text(valid.draft()).unwrap().replace(
        "principal:organization:org-1:org-1",
        "principal:organization:org-1:org-2",
    );
    assert_eq!(
        parse_transparency_leaf(&tampered_key)
            .unwrap_err()
            .verification_code(),
        Some(KeyingVerificationCode::ObjectMismatch)
    );

    let bad_org = TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: "org-1".to_owned(),
        principal_type: ManagedPrincipalKind::Organization,
        principal_id: "org-2".to_owned(),
        policy_version: 1,
        prev_hash: None,
        key_epoch: 1,
        state_hash: hex64('7'),
        key_fingerprint: hex64('8'),
    });
    assert_eq!(
        bad_org.validate().unwrap_err().verification_code(),
        Some(KeyingVerificationCode::ObjectMismatch)
    );

    let colon_user = TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: "a:b".to_owned(),
        root_signing_key_fingerprint: hex64('1'),
        root_recovery_key_fingerprint: hex64('2'),
        identity_bundle_fingerprint: hex64('3'),
        statement_hash: hex64('4'),
    });
    assert_eq!(
        colon_user.validate().unwrap_err().verification_code(),
        Some(KeyingVerificationCode::InvalidShape)
    );

    let bad_purge = TransparencyLeaf::PurgeProof(PurgeProofLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: "container-1".to_owned(),
        organization_id: "org-1".to_owned(),
        prev_hash: hex64('9'),
        event_hash: hex64('d'),
        source_container_id: Some("container-0".to_owned()),
    });
    assert_eq!(
        bad_purge.validate().unwrap_err().verification_code(),
        Some(KeyingVerificationCode::InvalidShape)
    );
}
