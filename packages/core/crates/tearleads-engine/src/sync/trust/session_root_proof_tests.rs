#![allow(clippy::unwrap_used, clippy::expect_used)]

use crate::auth::derive_registration_organization_id;
use serde_json::{Value, json};
use tearleads_client::repos::containers::PersonalRootProof;
use tearleads_core::canonical::parse_canonical_json;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::container::access::{
    UnsignedAccessEvent, access_event_body_hash, access_event_signing_bytes,
};
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign};

use super::verify_personal_root_proof;
use crate::sync::{artifact_from_json, hex_lower};

const USER_ID: &str = "user-alice";
const ROOT_ID: &str = "10000000-0000-4000-8000-000000000001";
const NOW: &str = "2026-06-01T00:00:00.000Z";

fn build_signed_proof(
    pk: &[u8],
    sk: &[u8],
    mutate_event: impl FnOnce(&mut Value),
    mutate_body: impl FnOnce(&mut Value),
) -> PersonalRootProof {
    let org_id = derive_registration_organization_id(ROOT_ID);
    let fp = hex_lower(&sha256_bytes(pk));
    let mut body = json!({
        "eventType": "container.create",
        "parentContainerId": null,
        "parentManifestHash": null,
        "systemSlot": null,
        "metadataDocumentId": ROOT_ID,
    });
    mutate_body(&mut body);
    let body_raw = serde_json::to_string(&body).unwrap();
    let body_canon = parse_canonical_json(&body_raw).unwrap();
    let body_hash = hex_lower(&access_event_body_hash(&body_canon));
    let mut event = json!({
        "version": 1,
        "eventId": "evt-root-create-1",
        "eventType": "container.create",
        "objectKind": "container",
        "objectId": ROOT_ID,
        "organizationId": org_id,
        "previousManifestHash": null,
        "dependencyManifestHashes": [],
        "bodyHash": body_hash,
        "signerUserId": USER_ID,
        "signerDeviceId": format!("signing-key:{fp}"),
        "signerKeyFingerprint": fp,
        "signedAt": NOW,
    });
    mutate_event(&mut event);
    let art = artifact_from_json(&event).unwrap();
    let sign_bytes = read_artifact(Some(&art), "unsignedAccessEvent", |v| {
        let ev = UnsignedAccessEvent::normalize(v)?;
        access_event_signing_bytes(&ev)
    })
    .unwrap()
    .unwrap();
    let sig = ml_dsa87_sign(&sign_bytes, sk, &[0x2A_u8; 32], &[], false).unwrap();
    event["signature"] = json!(encode_canonical_base64(&sig));
    PersonalRootProof {
        organization_id: org_id,
        container_id: ROOT_ID.to_owned(),
        signer_user_id: USER_ID.to_owned(),
        signer_key_fingerprint: fp,
        event_json: serde_json::to_string(&event).unwrap(),
        body_json: body_raw,
        updated_at: NOW.to_owned(),
    }
}

/// Every topology, signer-identity, and signature guard in `verify_personal_root_proof`
/// must independently reject a proof that is otherwise validly signed by the victim's own
/// root ML-DSA-87 keypair for `(derive_registration_organization_id(ROOT_ID), ROOT_ID)`.
#[test]
fn verify_personal_root_proof_enforces_every_topology_signer_and_sig_guard() {
    let (pk, sk) = ml_dsa87_keygen(&[0x11_u8; 32]).unwrap();
    let valid = build_signed_proof(&pk, &sk, |_| {}, |_| {});
    assert_eq!(
        verify_personal_root_proof(&valid, &pk).as_deref(),
        Some(USER_ID)
    );

    // 1. parentContainerId != null (child folder pretending to be a root).
    let with_parent = build_signed_proof(
        &pk,
        &sk,
        |_| {},
        |body| body["parentContainerId"] = json!("20000000-0000-4000-8000-000000000002"),
    );
    assert_eq!(verify_personal_root_proof(&with_parent, &pk), None);

    // 2. parentManifestHash != null.
    let with_parent_hash = build_signed_proof(
        &pk,
        &sk,
        |_| {},
        |body| body["parentManifestHash"] = json!("a".repeat(64)),
    );
    assert_eq!(verify_personal_root_proof(&with_parent_hash, &pk), None);

    // 3. systemSlot != null (metadata root or system container pretending to be user root).
    let with_slot = build_signed_proof(
        &pk,
        &sk,
        |_| {},
        |body| body["systemSlot"] = json!("b".repeat(64)),
    );
    assert_eq!(verify_personal_root_proof(&with_slot, &pk), None);

    // 4. previousManifestHash != null (non-epoch-1 event).
    let with_prev = build_signed_proof(
        &pk,
        &sk,
        |ev| ev["previousManifestHash"] = json!("c".repeat(64)),
        |_| {},
    );
    assert_eq!(verify_personal_root_proof(&with_prev, &pk), None);

    // 5. signerDeviceId is a device signer (same root keypair, valid signature!).
    let device_signer_id = format!(
        "device:11111111-1111-4111-8111-111111111111:{}",
        "d".repeat(64)
    );
    let device_signed = build_signed_proof(
        &pk,
        &sk,
        |ev| ev["signerDeviceId"] = json!(device_signer_id),
        |_| {},
    );
    assert_eq!(verify_personal_root_proof(&device_signed, &pk), None);

    // 6. signerDeviceId has signing-key:<wrong-fp> prefix (same root keypair!).
    let wrong_prefix = build_signed_proof(
        &pk,
        &sk,
        |ev| ev["signerDeviceId"] = json!(format!("signing-key:{}", "e".repeat(64))),
        |_| {},
    );
    assert_eq!(verify_personal_root_proof(&wrong_prefix, &pk), None);

    // 7. Flipped 1 byte of the ML-DSA-87 signature (valid canonical length).
    let mut bad_sig = valid;
    let mut ev: Value = serde_json::from_str(&bad_sig.event_json).unwrap();
    let mut sig = decode_canonical_base64(ev["signature"].as_str().unwrap()).unwrap();
    sig[0] ^= 0x01;
    ev["signature"] = json!(encode_canonical_base64(&sig));
    bad_sig.event_json = serde_json::to_string(&ev).unwrap();
    assert_eq!(verify_personal_root_proof(&bad_sig, &pk), None);
}
