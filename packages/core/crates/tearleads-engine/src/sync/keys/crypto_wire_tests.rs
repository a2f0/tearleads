#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;

use crate::sync::hex_lower;
use crate::sync::ids::{DocumentId, ManifestHash, OrganizationId};
use crate::sync::keys::crypto_dek_wrap::{
    DocumentContentKeyTargetEnvelopeWire, UnsignedDocumentContentKeyBundle,
};
use crate::sync::keys::crypto_wire::{
    compute_document_content_key_target_hash, sign_document_content_key_bundle,
};
use crate::test_support::TestRng;

#[test]
fn unsigned_bundle_typed_sign_matches_hand_written_wire_json() {
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x31_u8; 32]).unwrap();
    let fp = hex_lower(&sha256_bytes(&pub_k));
    let link_mh = "a".repeat(64);
    let open_mh = "b".repeat(64);
    let auth_mh = "1".repeat(64);
    let commit = "c".repeat(64);
    let bridge_hash = "2".repeat(64);
    let keyring_hash = "3".repeat(64);
    let opening = [open_mh.clone()];
    let auth = [auth_mh.clone(), open_mh.clone()];

    let typed = UnsignedDocumentContentKeyBundle {
        document_id: DocumentId::new("doc-1"),
        organization_id: OrganizationId::new("org-1"),
        link_set_manifest_hash: ManifestHash::new(&link_mh),
        opening_container_manifest_hashes: &opening,
        authorizing_manifest_hashes: &auth,
        content_key_epoch: 2,
        content_key_commitment: &commit,
        predecessor_bridge_hash: Some(&bridge_hash),
        sealed_keyring_hash: Some(&keyring_hash),
        signer_user_id: "alice",
        signer_device_id: "dev-1",
        signer_key_fingerprint: &fp,
        signed_at: "2026-04-01T00:00:00.000Z",
    };

    let expected_wire = json!({
        "version": 1,
        "documentId": "doc-1",
        "organizationId": "org-1",
        "linkSetManifestHash": link_mh,
        "openingContainerManifestHashes": [open_mh],
        "authorizingManifestHashes": [auth_mh, open_mh],
        "contentKeyEpoch": 2,
        "contentKeyCommitment": commit,
        "predecessorBridgeHash": bridge_hash,
        "sealedKeyringHash": keyring_hash,
        "signerUserId": "alice",
        "signerDeviceId": "dev-1",
        "signerKeyFingerprint": fp,
        "signedAt": "2026-04-01T00:00:00.000Z",
    });
    assert_eq!(typed.to_json(), expected_wire);

    let mut rng_a = TestRng(0x44);
    let mut rng_b = TestRng(0x44);
    let res_typed = typed.sign(&mut rng_a, &priv_k).unwrap();
    let res_wire = sign_document_content_key_bundle(&mut rng_b, &expected_wire, &priv_k).unwrap();
    assert_eq!(res_typed, res_wire);
    assert_eq!(res_typed.bundle_hash.len(), 64);
}

#[test]
fn target_envelope_slice_hash_matches_wire_target_refs() {
    let env = DocumentContentKeyTargetEnvelopeWire {
        container_id: "ctr-1".to_owned(),
        container_manifest_hash: "d".repeat(64),
        container_key_epoch_id: "tearleads.container-kek.v2.sha256:".to_owned() + &"e".repeat(64),
        container_key_epoch: 1,
        wrapped_key: "AAAA".to_owned(),
        wrapping_metadata: json!({ "suite": "s", "kemCipherText": "BBBB" }),
    };
    let typed_hash =
        DocumentContentKeyTargetEnvelopeWire::compute_target_hash(std::slice::from_ref(&env))
            .unwrap();
    let wire_hash =
        compute_document_content_key_target_hash(&Value::Array(vec![env.target_ref_json()]))
            .unwrap();
    assert_eq!(typed_hash, wire_hash);
}
